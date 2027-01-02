import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { db } from '../db.ts';
import { newId } from '../admin/util.ts';

/**
 * Althuraya Authority — authentication core.
 * Phone + password only (no SMS/TextBee), isolated sessions, CSRF double-submit,
 * step-up re-auth, scrypt via the existing admin util (single hash format).
 */

export interface AuthorityAccount {
  id: string;
  user_id: string | null;
  phone_e164: string;
  display_name: string | null;
  title_ar: string | null;
  title_en: string | null;
  role_key: string;
  password_hash: string;
  must_change_password: number;
  status: string;
  totp_secret_enc: string | null;
  totp_enabled: number;
  recovery_hashes: string | null;
  token_version: number;
  failed_attempts: number;
  locked_until: number | null;
  last_login_at: number | null;
  last_login_ip: string | null;
  created_at: number;
  updated_at: number;
}

export interface AuthoritySession {
  id: string;
  account_id: string;
  token_hash: string;
  csrf_hash: string;
  device_label: string | null;
  ip: string | null;
  user_agent: string | null;
  trusted: number;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  step_up_at: number | null;
  revoked_at: number | null;
  token_version: number;
}

export interface AuthorityPrincipal {
  account: AuthorityAccount;
  session: AuthoritySession;
  permissions: Set<string>;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      authority?: AuthorityPrincipal;
    }
  }
}

export const SESSION_COOKIE = 'thuraya_authority_sid';
export const CSRF_COOKIE = 'thuraya_authority_csrf';
export const STEP_UP_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_SESSION_MS = 12 * 60 * 60 * 1000;
const TRUSTED_SESSION_MS = 30 * 24 * 60 * 60 * 1000;

/** Normalize common phone spellings (00967 / 967 / +967 / local 7xx) to E.164. */
export function normalizePhoneE164(raw: unknown): string | null {
  let s = String(raw ?? '').trim().replace(/[\s().-]/g, '');
  if (!s) return null;
  if (s.startsWith('00')) s = `+${s.slice(2)}`;
  else if (/^\d+$/.test(s)) {
    if (s.startsWith('967') && s.length === 12) s = `+${s}`;
    else if (s.startsWith('7') && s.length === 9) s = `+967${s}`;
    else s = `+${s}`;
  }
  return /^\+[1-9]\d{7,14}$/.test(s) ? s : null;
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// --- Secret encryption (TOTP secrets / recovery material) -------------------
function secretKey(): Buffer {
  const secret = process.env.AUTHORITY_SESSION_SECRET?.trim() || process.env.SESSION_SECRET?.trim() || '';
  if (secret.length < 32) {
    throw new Error('AUTHORITY_SESSION_SECRET (or SESSION_SECRET) must be set (32+ chars)');
  }
  return crypto.createHash('sha256').update(`authority-enc:${secret}`).digest();
}

export function encryptSecret(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secretKey(), iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

export function decryptSecret(payload: string | null | undefined): string | null {
  if (!payload?.startsWith('v1:')) return null;
  try {
    const [, ivB64, tagB64, dataB64] = payload.split(':');
    const decipher = crypto.createDecipheriv('aes-256-gcm', secretKey(), Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function sessionSigningSecret(): string {
  const secret = process.env.AUTHORITY_SESSION_SECRET?.trim() || process.env.SESSION_SECRET?.trim() || '';
  return secret.length >= 32 ? secret : '';
}

// --- Client IP (Cloudflare header only trusted from local proxy)ulations --
export function authorityClientIp(req: Request, getClientIp: (r: Request) => string): string {
  const direct = getClientIp(req) || '';
  const loopback = direct === '127.0.0.1' || direct === '::1' || direct === '::ffff:127.0.0.1';
  if (loopback) {
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    if (/^[0-9a-fA-F:.]{3,45}$/.test(cf)) return cf;
  }
  return direct || 'unknown';
}

// --- Login rate limiting ------------------------------------------------------
interface AttemptState { count: number; resetAt: number; lockedUntil: number }
const loginAttempts = new Map<string, AttemptState>();

export function loginRateKey(ip: string, phoneE164: string): string {
  return `${ip}|${phoneE164}`;
}

export function checkLoginAllowed(key: string): { allowed: boolean; retryAfterMs: number } {
  const now = Date.now();
  const hit = loginAttempts.get(key);
  if (!hit) return { allowed: true, retryAfterMs: 0 };
  if (hit.lockedUntil > now) return { allowed: false, retryAfterMs: hit.lockedUntil - now };
  if (hit.resetAt <= now) {
    loginAttempts.delete(key);
    return { allowed: true, retryAfterMs: 0 };
  }
  return { allowed: true, retryAfterMs: 0 };
}

export function recordLoginFailure(key: string): number {
  const now = Date.now();
  const hit = loginAttempts.get(key) || { count: 0, resetAt: now + 15 * 60_000, lockedUntil: 0 };
  hit.count += 1;
  if (hit.count >= 5) hit.lockedUntil = now + 15 * 60_000;
  loginAttempts.set(key, hit);
  return hit.count;
}

export function recordLoginSuccess(key: string): void {
  loginAttempts.delete(key);
}

/** Progressive delay after repeated failures (ms). */
export function loginFailureDelayMs(count: number): number {
  if (count <= 2) return 0;
  return Math.min(2000, (count - 2) * 400);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- Central audit (reuses THURAYA CONTROL's admin_audit_logs) ---------------
function sanitizeMeta(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (/pass|secret|token|hash|totp|code/i.test(k)) continue;
    out[k] = typeof v === 'string' ? v.slice(0, 200) : v;
  }
  return out;
}

export async function writeAuthorityAudit(args: {
  account: Pick<AuthorityAccount, 'id' | 'phone_e164' | 'role_key'> | null;
  ip: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  result: string;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  try {
    await db.prepare(
      `INSERT INTO admin_audit_logs (id, admin_id, admin_username, role_key, action, target_type, target_id, result, metadata_json, ip, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId('adm'), args.account?.id || null, args.account?.phone_e164 || null, args.account?.role_key || null,
      args.action, args.targetType, args.targetId, args.result,
      JSON.stringify(sanitizeMeta(args.metadata || {})), args.ip, Date.now(),
    );
  } catch { /* audit must never break the request path */ }
}

// --- Sessions ------------------------------------------------------------------
export interface CreatedSession { token: string; csrfToken: string; sessionId: string; expiresAt: number }

export async function createAuthoritySession(account: AuthorityAccount, meta: {
  ip: string; userAgent: string | null; deviceLabel: string | null; trusted: boolean;
}): Promise<CreatedSession> {
  const now = Date.now();
  const token = crypto.randomBytes(32).toString('base64url');
  const csrfToken = crypto.randomBytes(24).toString('base64url');
  const sessionId = newId('aus');
  const expiresAt = now + (meta.trusted ? TRUSTED_SESSION_MS : DEFAULT_SESSION_MS);
  await db.prepare(
    `INSERT INTO authority_sessions (id, account_id, token_hash, csrf_hash, device_label, ip, user_agent, trusted, created_at, last_seen_at, expires_at, step_up_at, revoked_at, token_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
  ).run(sessionId, account.id, sha256Hex(token), sha256Hex(csrfToken), meta.deviceLabel, meta.ip, meta.userAgent,
    meta.trusted ? 1 : 0, now, now, expiresAt, Number(account.token_version || 1));
  return { token, csrfToken, sessionId, expiresAt };
}

export async function revokeSession(sessionId: string): Promise<void> {
  await db.prepare('UPDATE authority_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
    .run(Date.now(), sessionId);
}

export async function revokeAccountSessions(accountId: string, exceptSessionId?: string): Promise<number> {
  const now = Date.now();
  if (exceptSessionId) {
    const r = await db.prepare('UPDATE authority_sessions SET revoked_at = ? WHERE account_id = ? AND id != ? AND revoked_at IS NULL')
      .run(now, accountId, exceptSessionId) as { changes?: number };
    return Number(r?.changes || 0);
  }
  const r = await db.prepare('UPDATE authority_sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL')
    .run(now, accountId) as { changes?: number };
  return Number(r?.changes || 0);
}

export async function loadPrincipalByToken(token: string): Promise<AuthorityPrincipal | null> {
  if (!token) return null;
  const row = await db.prepare(
    `SELECT s.*, a.token_version AS acct_token_version, a.status AS acct_status
     FROM authority_sessions s JOIN authority_accounts a ON a.id = s.account_id
     WHERE s.token_hash = ?`,
  ).get(sha256Hex(token)) as (AuthoritySession & { acct_token_version: number; acct_status: string }) | undefined;
  if (!row || row.revoked_at || row.expires_at <= Date.now()) return null;
  if (row.acct_status !== 'active') return null;
  if (Number(row.token_version) !== Number(row.acct_token_version)) return null;
  const account = await db.prepare('SELECT * FROM authority_accounts WHERE id = ?').get(row.account_id) as AuthorityAccount | undefined;
  if (!account || account.status !== 'active') return null;
  const permissions = await effectivePermissions(account);
  // Sliding idle touch (cheap, throttled by agreement with last_seen check).
  if (Date.now() - Number(row.last_seen_at || 0) > 60_000) {
    void db.prepare('UPDATE authority_sessions SET last_seen_at = ? WHERE id = ?').run(Date.now(), row.id).catch(() => undefined);
  }
  return { account, session: row, permissions };
}

export async function effectivePermissions(account: AuthorityAccount): Promise<Set<string>> {
  const perms = new Set<string>();
  if (account.role_key === 'OWNER') {
    perms.add('*');
    return perms;
  }
  const roleRows = await db.prepare('SELECT permission_key FROM authority_role_permissions WHERE role_key = ?')
    .all(account.role_key) as Array<{ permission_key: string }>;
  for (const r of roleRows) perms.add(r.permission_key);
  const extra = await db.prepare('SELECT permission_key, effect FROM authority_account_permissions WHERE account_id = ?')
    .all(account.id) as Array<{ permission_key: string; effect: string }>;
  for (const r of extra) {
    if (r.effect === 'grant') perms.add(r.permission_key);
    else if (r.effect === 'deny') perms.delete(r.permission_key);
  }
  return perms;
}

export function hasPermission(principal: AuthorityPrincipal, key: string): boolean {
  return principal.permissions.has('*') || principal.permissions.has(key);
}

// --- Cookies / CSRF -------------------------------------------------------------
export function setSessionCookies(res: Response, created: CreatedSession): void {
  const maxAge = Math.max(0, Math.floor((created.expiresAt - Date.now()) / 1000));
  res.cookie(SESSION_COOKIE, created.token, {
    httpOnly: true, secure: true, sameSite: 'strict', path: '/api/authority', maxAge: maxAge * 1000,
  });
  res.cookie(CSRF_COOKIE, created.csrfToken, {
    httpOnly: false, secure: true, sameSite: 'strict', path: '/api/authority', maxAge: maxAge * 1000,
  });
}

export function clearSessionCookies(res: Response): void {
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, secure: true, sameSite: 'strict', path: '/api/authority' });
  res.clearCookie(CSRF_COOKIE, { httpOnly: false, secure: true, sameSite: 'strict', path: '/api/authority' });
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

export function csrfValid(req: Request): boolean {
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[CSRF_COOKIE] || '';
  const headerToken = String(req.headers['x-csrf-token'] || '');
  if (!cookieToken || !headerToken || !timingSafeEqualStr(cookieToken, headerToken)) return false;
  const principal = req.authority;
  if (principal && !timingSafeEqualStr(sha256Hex(headerToken), principal.session.csrf_hash)) return false;
  return true;
}

export function originValid(req: Request): boolean {
  const origin = String(req.headers.origin || req.headers.referer || '');
  if (!origin) return true; // non-browser clients: CSRF double-submit still applies
  try {
    const url = new URL(origin);
    const host = url.hostname.toLowerCase();
    return host === 'althuraya.xyz' || host.endsWith('.althuraya.xyz') || host === String(req.headers.host || '').split(':')[0].toLowerCase();
  } catch {
    return false;
  }
}

// --- TOTP (RFC 6238, SHA-1) -----------------------------------------------------
const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += B32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(text: string): Buffer {
  const clean = text.toUpperCase().replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = B32_ALPHABET.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function totpCode(secretBase32: string, timeMs = Date.now()): string {
  const counter = Math.floor(timeMs / 30_000);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', base32Decode(secretBase32)).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = ((hmac[offset] & 0x7f) << 24) | ((hmac[offset + 1] & 0xff) << 16) | ((hmac[offset + 2] & 0xff) << 8) | (hmac[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

export function verifyTotp(secretBase32: string, code: string): boolean {
  const clean = String(code || '').replace(/\D/g, '');
  if (clean.length !== 6) return false;
  const now = Date.now();
  for (const step of [-1, 0, 1]) {
    if (timingSafeEqualStr(totpCode(secretBase32, now + step * 30_000), clean)) return true;
  }
  return false;
}

export function newTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

export function otpauthUri(secretBase32: string, phoneE164: string): string {
  return `otpauth://totp/Althuraya%20Authority:${encodeURIComponent(phoneE164)}?secret=${secretBase32}&issuer=Althuraya%20Authority&digits=6&period=30`;
}

export function hashRecoveryCode(code: string): string {
  return sha256Hex(code);
}

export function generateRecoveryCodes(count = 8): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i += 1) {
    codes.push(crypto.randomBytes(6).toString('hex').toUpperCase());
  }
  return codes;
}

// --- Middleware factories ---------------------------------------------------------
export type AuthorityMiddleware = (req: Request, res: Response, next: NextFunction) => Promise<void> | void;

export function fail(res: Response, status: number, error: string, message?: string): void {
  res.status(status).json(message ? { error, message } : { error });
}

export function requireAuthority(getClientIp: (r: Request) => string): AuthorityMiddleware {
  return async (req, res, next) => {
    try {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies[SESSION_COOKIE] || '';
      const principal = token ? await loadPrincipalByToken(token) : null;
      if (!principal) {
        fail(res, 401, 'UNAUTHORIZED', 'جلسة الإدارة غير صالحة أو منتهية');
        return;
      }
      req.authority = principal;
      // Mutation CSRF (login is not behind this middleware).
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
        if (!originValid(req) || !csrfValid(req)) {
          fail(res, 403, 'CSRF_INVALID', 'رمز الحماية من CSRF مفقود أو غير صالح');
          return;
        }
      }
      // Forced password change gate: only change-password / logout / me allowed.
      if (Number(principal.account.must_change_password) === 1) {
        const path = req.path || '';
        const allowed = path.endsWith('/auth/change-password') || path.endsWith('/auth/logout') || path.endsWith('/auth/me');
        if (!allowed) {
          fail(res, 403, 'PASSWORD_CHANGE_REQUIRED', 'يجب تغيير كلمة المرور المؤقتة أولاً');
          return;
        }
      }
      next();
    } catch (err) {
      console.error('[authority] auth middleware', (err as Error).name);
      if (!res.headersSent) fail(res, 500, 'INTERNAL_ERROR', 'حدث خطأ داخلي');
    }
  };
}

export function requirePermission(key: string): AuthorityMiddleware {
  return (req, res, next) => {
    if (!req.authority) {
      fail(res, 401, 'UNAUTHORIZED');
      return;
    }
    if (!hasPermission(req.authority, key)) {
      fail(res, 403, 'FORBIDDEN', 'صلاحيات غير كافية لهذا الإجراء');
      return;
    }
    next();
  };
}

export function requireStepUp(): AuthorityMiddleware {
  return (req, res, next) => {
    const stepUpAt = req.authority?.session.step_up_at;
    if (!stepUpAt || Date.now() - Number(stepUpAt) > STEP_UP_WINDOW_MS) {
      fail(res, 403, 'STEPUP_REQUIRED', 'أعد إدخال كلمة المرور للتأكيد قبل تنفيذ هذا الإجراء الحساس');
      return;
    }
    next();
  };
}

/** Hard ownership guards (defense in depth beyond permissions). */
export function isOwnerAccount(account: Pick<AuthorityAccount, 'role_key'> | null | undefined): boolean {
  return Boolean(account && account.role_key === 'OWNER');
}

export const GOLDEN_BADGE_TYPES = ['founder', 'tech_admin'] as const;

export function isGoldenBadgeType(type: string | null | undefined): boolean {
  return Boolean(type && (GOLDEN_BADGE_TYPES as readonly string[]).includes(type));
}
