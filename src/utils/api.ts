// Backend origin resolution:
// 1. Explicit build-time VITE_API_ORIGIN if set.
// 2. Inside the native APK shell only: a saved custom server URL (advanced
//    self-hosting), otherwise DEFAULT_APK_BACKEND_ORIGIN.
// 3. On normal web/PWA hosts: ALWAYS same-origin (''). A stale saved URL in
//    the browser (e.g. from an old deployment) must never hijack the public
//    web app — it is purged on sight. This was the root cause of the broken
//    althuraya.xyz/web experience ("cannot reach backend" at boot).
export const DEFAULT_APK_BACKEND_ORIGIN = 'https://althuraya.xyz';
const SERVER_URL_STORAGE_KEY = 'thuraya_server_url';

const ARABIC_INDIC_MAP: Record<string, string> = {
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
  '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
  '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
};

export function normalizeDigits(raw: string): string {
  return String(raw || '').replace(/[٠-٩۰-۹]/g, (ch) => ARABIC_INDIC_MAP[ch] || ch);
}

export function isNativeApkShell(): boolean {
  if (typeof window === 'undefined') return false;
  const { protocol, hostname, port } = window.location;
  if (protocol === 'capacitor:' || protocol === 'ionic:' || protocol === 'file:') return true;
  if (hostname === 'appassets.androidplatform.net') return true;
  // Capacitor Android serves the app from https://localhost (no port);
  // a browser on localhost:<dev-port> is a web origin and must stay same-origin.
  if ((hostname === 'localhost' || hostname === '127.0.0.1') && port === '') return true;
  if ((hostname === 'localhost' || hostname === '127.0.0.1') && port === '8080') return true;
  return false;
}

export function normalizeServerUrl(url: string): string {
  let clean = String(url || '')
    .replace(/[\u200e\u200f\u202a-\u202e\ufeff"'`]/g, '')
    .trim()
    .replace(/\/+$/, '');
  if (!clean) return '';
  clean = clean.replace(/\/api(\/health)?$/i, '').replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(clean)) {
    const isLocal = /^(localhost|127\.0\.0\.1|10\.|192\.168\.)/i.test(clean);
    clean = `${isLocal ? 'http' : 'https'}://${clean}`;
  }
  return clean;
}

export function getSavedServerUrl(): string {
  if (typeof window === 'undefined') return '';
  return normalizeServerUrl(window.localStorage.getItem(SERVER_URL_STORAGE_KEY) || '');
}

export function setSavedServerUrl(url: string): string {
  if (typeof window === 'undefined') return '';
  const clean = normalizeServerUrl(url);
  if (clean) {
    window.localStorage.setItem(SERVER_URL_STORAGE_KEY, clean);
  } else {
    window.localStorage.removeItem(SERVER_URL_STORAGE_KEY);
  }
  return clean;
}

function detectApiOrigin(): string {
  const envOrigin = normalizeServerUrl(import.meta.env.VITE_API_ORIGIN || '');
  if (envOrigin) return envOrigin;

  if (isNativeApkShell()) {
    const saved = getSavedServerUrl();
    if (saved) return saved;
    return DEFAULT_APK_BACKEND_ORIGIN;
  }

  // Web/PWA: purge any stale saved backend URL so it can never override the
  // same-origin API again (self-healing for browsers poisoned by old builds).
  try {
    if (window.localStorage.getItem(SERVER_URL_STORAGE_KEY)) {
      window.localStorage.removeItem(SERVER_URL_STORAGE_KEY);
    }
  } catch { /* storage unavailable */ }
  return '';
}

export function getActiveBackendOrigin(): string {
  return detectApiOrigin() || (typeof window !== 'undefined' ? window.location.origin : '');
}

export const API_ORIGIN = detectApiOrigin();

export function resolveApiUrl(pathOrUrl: string): string {
  if (!pathOrUrl) return pathOrUrl;
  const origin = detectApiOrigin();
  if (origin && pathOrUrl.startsWith('/')) {
    return `${origin}${pathOrUrl}`;
  }
  return pathOrUrl;
}

export function resolveWsOrigin(): string {
  const origin = detectApiOrigin();
  if (origin) {
    try {
      const parsed = new URL(origin);
      const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${wsProto}//${parsed.host}`;
    } catch {
      // fall through to window.location
    }
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}`;
}

export async function testServerHealth(customOrigin?: string): Promise<{
  ok: boolean;
  smsMode?: string;
  voiceMode?: string;
  emailMode?: string;
  error?: string;
}> {
  const base = normalizeServerUrl(customOrigin !== undefined ? customOrigin : detectApiOrigin());
  if (base) {
    let parsed: URL;
    try {
      parsed = new URL(base);
    } catch {
      return { ok: false, error: 'صيغة رابط الخادم غير صحيحة. استخدم رابط https:// كامل ينتهي بـ .run.app أو .onrender.com.' };
    }
    const host = parsed.hostname.toLowerCase();
    if (host === 'ai.studio' || host.endsWith('.ai.studio')) {
      return {
        ok: false,
        error: 'هذا رابط صفحة العرض في AI Studio وليس رابط خادم Cloud Run. استخدم رابط الخادم الذي ينتهي بـ .run.app بعد النشر.',
      };
    }
    if (host.includes('example.com')) {
      return {
        ok: false,
        error: 'أدخل رابط خادمك الحقيقي (مثل رابط Cloud Run الذي ينتهي بـ .run.app) وليس رابطاً مثالياً.',
      };
    }
  }
  const target = base ? `${base}/api/health` : '/api/health';
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = controller ? window.setTimeout(() => controller.abort(), 12000) : null;
  try {
    const resp = await fetch(target, {
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      cache: 'no-store',
      signal: controller?.signal,
    });
    const text = await resp.text();
    if (!resp.ok) {
      if (resp.status === 404) {
        return {
          ok: false,
          error: 'الرابط يصل إلى Google Cloud Run ولكن الخدمة غير منشورة بعد (404). أكمل Publish / Deploy ثم أعد الفحص.',
        };
      }
      return { ok: false, error: `HTTP ${resp.status}` };
    }
    if (text.trim().startsWith('<')) {
      return {
        ok: false,
        error: 'الخادم أعاد صفحة دخول/HTML بدلاً من API (غالباً استخدمت رابط التطوير ais-dev من خارج AI Studio).',
      };
    }
    const json = JSON.parse(text) as { ok?: boolean; smsMode?: string; voiceMode?: string; emailMode?: string };
    if (json.ok) {
      return { ok: true, smsMode: json.smsMode, voiceMode: json.voiceMode, emailMode: json.emailMode };
    }
    return { ok: false, error: 'استجابة غير صالحة من الخادم' };
  } catch (err) {
    const rawMsg = (err as Error).message || '';
    const isAbort = (err as Error).name === 'AbortError';
    const friendly = isAbort
      ? 'انتهت مهلة الاتصال بالخادم (DNS أو شبكة الهاتف بطيئة). تحقق من الإنترنت وحاول مجدداً.'
      : /failed to fetch|networkerror|load failed/i.test(rawMsg)
        ? 'تعذر الوصول إلى الخادم أو حل عنوانه (DNS). تأكد من اتصال الإنترنت وصحة رابط Cloud Run العام الذي ينتهي بـ .run.app.'
        : rawMsg || 'تعذر الوصول إلى الخادم';
    return { ok: false, error: friendly };
  } finally {
    if (timeoutId !== null) window.clearTimeout(timeoutId);
  }
}

// In-memory session token (never stored in localStorage/sessionStorage per security guidelines).
// Persistence across page reloads is handled seamlessly by the HttpOnly session cookie.
let inMemoryToken: string | null = null;

export function setAuthToken(token: string | null) {
  inMemoryToken = token;
}

export function getAuthToken(): string | null {
  return inMemoryToken;
}

export class ApiError extends Error {
  status: number;
  code: string;
  data: Record<string, unknown>;
  constructor(status: number, code: string, message: string, data: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export async function apiRequest<T = Record<string, unknown>>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
  } = {}
): Promise<T> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'XMLHttpRequest',
  };
  if (inMemoryToken) {
    headers['Authorization'] = `Bearer ${inMemoryToken}`;
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  let resp: Response;
  try {
    resp = await fetch(resolveApiUrl(path), {
      method: options.method || 'GET',
      headers,
      credentials: 'include',
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    throw new ApiError(
      0,
      'SERVER_UNREACHABLE',
      'تعذر الاتصال بالخادم. تحقق من اتصالك بالإنترنت ثم حاول مجدداً — سيتم الاتصال تلقائياً عند عودة الشبكة.'
    );
  }

  const text = await resp.text();
  let json: Record<string, unknown> = {};
  let parsedAsJson = false;
  try {
    json = text ? JSON.parse(text) : {};
    parsedAsJson = true;
  } catch {
    json = {};
  }

  if (!resp.ok || (!parsedAsJson && text.trim().startsWith('<'))) {
    const isHtmlOr404 = !parsedAsJson || resp.status === 404;
    const defaultMsg = isHtmlOr404
      ? 'الخادم غير متاح مؤقتاً (404). تحقق من اتصالك بالإنترنت وحاول مجدداً بعد قليل.'
      : `Request failed (${resp.status})`;
    throw new ApiError(
      resp.status,
      String(json.error || (isHtmlOr404 ? 'SERVER_UNAVAILABLE' : 'REQUEST_FAILED')),
      String(json.message || defaultMsg),
      json
    );
  }

  return json as T;
}

export async function uploadMediaFile(file: File | Blob, filename?: string): Promise<{
  url: string;
  storagePath: string;
  name: string;
  size: number;
  mime: string;
}> {
  const form = new FormData();
  if (filename) {
    form.append('file', file, filename);
  } else {
    form.append('file', file);
  }

  const headers: Record<string, string> = {
    'X-Requested-With': 'XMLHttpRequest',
  };
  if (inMemoryToken) {
    headers['Authorization'] = `Bearer ${inMemoryToken}`;
  }

  let resp: Response;
  try {
    resp = await fetch(resolveApiUrl('/api/upload'), {
      method: 'POST',
      headers,
      credentials: 'include',
      body: form,
    });
  } catch {
    throw new ApiError(0, 'SERVER_UNREACHABLE', 'تعذر رفع الملف بسبب انقطاع الاتصال بالخادم.');
  }

  const json = await resp.json();
  if (!resp.ok) {
    throw new ApiError(resp.status, json.error || 'UPLOAD_FAILED', json.message || 'فشل رفع الملف');
  }
  return json;
}
