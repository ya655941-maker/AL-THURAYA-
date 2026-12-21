import crypto from 'node:crypto';

export const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'al-thuraya-1ac21';
export const GOOGLE_WEB_CLIENT_ID =
  process.env.GOOGLE_WEB_CLIENT_ID?.trim() ||
  process.env.GOOGLE_CLIENT_ID?.trim() ||
  '634313832888-9q5nunop3an97tvd969hed9nhi50k2rh.apps.googleusercontent.com';

const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const GOOGLE_OAUTH_CERTS_URL = 'https://www.googleapis.com/oauth2/v1/certs';

interface CertCache {
  certs: Record<string, string>;
  expiresAt: number;
}

const certCaches: Record<string, CertCache> = {};

export class GoogleAuthVerifyError extends Error {
  code: string;
  status: number;

  constructor(code: string, message: string, status = 401) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export interface VerifiedGoogleIdentity {
  canonicalUid: string;
  firebaseUid: string | null;
  googleSub: string | null;
  email: string | null;
  emailVerified: boolean;
  displayName: string;
  photoUrl: string;
  provider: 'firebase' | 'google';
}

function parseMaxAgeSeconds(cacheControl: string | null): number {
  if (!cacheControl) return 3600;
  const match = cacheControl.match(/max-age=(\d+)/i);
  if (!match) return 3600;
  const sec = Number(match[1]);
  return Number.isFinite(sec) && sec > 60 ? sec : 3600;
}

async function fetchCerts(url: string, forceRefresh = false): Promise<Record<string, string>> {
  const now = Date.now();
  const cached = certCaches[url];
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return cached.certs;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const json = (await resp.json()) as Record<string, string>;
    if (!json || typeof json !== 'object') {
      throw new Error('Invalid certificate response');
    }
    const maxAgeSec = parseMaxAgeSeconds(resp.headers.get('cache-control'));
    certCaches[url] = {
      certs: json,
      expiresAt: now + maxAgeSec * 1000,
    };
    return json;
  } catch (err) {
    if (cached) {
      return cached.certs;
    }
    throw new GoogleAuthVerifyError(
      'GOOGLE_CERTS_UNAVAILABLE',
      'تعذر التحقق من شهادة Google في الوقت الحالي، يرجى المحاولة لاحقاً',
      503
    );
  } finally {
    clearTimeout(timeout);
  }
}

function decodeBase64UrlJson<T = Record<string, unknown>>(segment: string): T {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const raw = Buffer.from(padded, 'base64').toString('utf8');
  return JSON.parse(raw) as T;
}

function decodeBase64UrlBuffer(segment: string): Buffer {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

async function verifySignatureAgainstUrl(
  signingInput: string,
  signatureBuf: Buffer,
  kid: string,
  certsUrl: string
): Promise<boolean> {
  let certs = await fetchCerts(certsUrl, false);
  let pem = certs[kid];
  if (!pem) {
    certs = await fetchCerts(certsUrl, true);
    pem = certs[kid];
  }
  if (!pem || typeof pem !== 'string') {
    return false;
  }
  try {
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(signingInput);
    verifier.end();
    return verifier.verify(pem, signatureBuf);
  } catch {
    return false;
  }
}

export async function verifyGoogleOrFirebaseIdToken(idToken: string): Promise<VerifiedGoogleIdentity> {
  if (typeof idToken !== 'string') {
    throw new GoogleAuthVerifyError('INVALID_TOKEN', 'رمز التحقق من Google غير صالح', 400);
  }
  const trimmed = idToken.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 3 || parts.some((p) => !p)) {
    throw new GoogleAuthVerifyError('INVALID_TOKEN', 'صيغة رمز التحقق من Google غير صالحة', 400);
  }

  let header: { alg?: string; kid?: string };
  let payload: Record<string, unknown>;
  try {
    header = decodeBase64UrlJson(parts[0]);
    payload = decodeBase64UrlJson(parts[1]);
  } catch {
    throw new GoogleAuthVerifyError('INVALID_TOKEN', 'تعذر قراءة بيانات رمز التحقق', 400);
  }

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw new GoogleAuthVerifyError('INVALID_TOKEN_HEADER', 'خوارزمية التوقيع غير مدعومة', 401);
  }

  const iss = typeof payload.iss === 'string' ? payload.iss : '';
  const aud = typeof payload.aud === 'string' ? payload.aud : '';
  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';

  const expectedFirebaseIssuer = `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`;
  const isFirebaseToken = iss === expectedFirebaseIssuer && aud === FIREBASE_PROJECT_ID;
  const isGoogleOAuthToken =
    (iss === 'https://accounts.google.com' || iss === 'accounts.google.com') && aud === GOOGLE_WEB_CLIENT_ID;

  if (!isFirebaseToken && !isGoogleOAuthToken) {
    throw new GoogleAuthVerifyError(
      'TOKEN_PROJECT_MISMATCH',
      'رمز Google لا ينتمي إلى مشروع AL THURAYA المعتمد',
      401
    );
  }

  if (!sub || sub.length > 128) {
    throw new GoogleAuthVerifyError('INVALID_TOKEN_SUBJECT', 'معرّف المستخدم في الرمز غير صالح', 401);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const exp = typeof payload.exp === 'number' ? payload.exp : Number(payload.exp);
  const iat = typeof payload.iat === 'number' ? payload.iat : Number(payload.iat);
  if (!Number.isFinite(exp) || exp <= nowSec - 30) {
    throw new GoogleAuthVerifyError('TOKEN_EXPIRED', 'انتهت صلاحية جلسة Google، أعد المحاولة', 401);
  }
  if (!Number.isFinite(iat) || iat > nowSec + 300) {
    throw new GoogleAuthVerifyError('INVALID_TOKEN_TIME', 'توقيت رمز التحقق غير صالح', 401);
  }

  const signingInput = `${parts[0]}.${parts[1]}`;
  const signatureBuf = decodeBase64UrlBuffer(parts[2]);
  const certsUrl = isFirebaseToken ? FIREBASE_CERTS_URL : GOOGLE_OAUTH_CERTS_URL;

  const signatureOk = await verifySignatureAgainstUrl(signingInput, signatureBuf, header.kid, certsUrl);
  if (!signatureOk) {
    throw new GoogleAuthVerifyError('INVALID_TOKEN_SIGNATURE', 'فشل التحقق من التوقيع الرقمي لحساب Google', 401);
  }

  if (isFirebaseToken) {
    const authTime = typeof payload.auth_time === 'number' ? payload.auth_time : Number(payload.auth_time);
    if (Number.isFinite(authTime) && authTime > nowSec + 300) {
      throw new GoogleAuthVerifyError('INVALID_TOKEN_TIME', 'توقيت مصادقة Firebase غير صالح', 401);
    }
    const firebaseClaim =
      payload.firebase && typeof payload.firebase === 'object'
        ? (payload.firebase as {
            sign_in_provider?: string;
            identities?: Record<string, unknown>;
          })
        : null;
    if (firebaseClaim?.sign_in_provider && firebaseClaim.sign_in_provider !== 'google.com') {
      throw new GoogleAuthVerifyError('UNSUPPORTED_PROVIDER', 'يُسمح فقط بتسجيل الدخول عبر Google', 401);
    }

    const googleIdentities = firebaseClaim?.identities?.['google.com'];
    const googleSub =
      Array.isArray(googleIdentities) && typeof googleIdentities[0] === 'string' && googleIdentities[0]
        ? googleIdentities[0].trim()
        : null;

    const emailRaw = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : null;
    const emailVerified = payload.email_verified === true;
    const displayName = typeof payload.name === 'string' ? payload.name.trim() : '';
    const photoUrl = typeof payload.picture === 'string' ? payload.picture.trim() : '';

    return {
      canonicalUid: googleSub || sub,
      firebaseUid: sub,
      googleSub,
      email: emailRaw,
      emailVerified,
      displayName,
      photoUrl,
      provider: 'firebase',
    };
  }

  const emailRaw = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : null;
  const emailVerified = payload.email_verified === true || payload.email_verified === 'true';
  const displayName = typeof payload.name === 'string' ? payload.name.trim() : '';
  const photoUrl = typeof payload.picture === 'string' ? payload.picture.trim() : '';

  return {
    canonicalUid: sub,
    firebaseUid: null,
    googleSub: sub,
    email: emailRaw,
    emailVerified,
    displayName,
    photoUrl,
    provider: 'google',
  };
}
