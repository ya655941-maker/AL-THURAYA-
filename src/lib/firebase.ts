import { Capacitor, registerPlugin } from '@capacitor/core';
import { getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  type Auth,
} from 'firebase/auth';
import type { Language } from '../types';
import { isNativeApkShell } from '../utils/api';

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || '',
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || 'al-thuraya-1ac21.firebaseapp.com',
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || 'al-thuraya-1ac21',
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || 'al-thuraya-1ac21.firebasestorage.app',
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || '634313832888',
  appId: import.meta.env.VITE_FIREBASE_APP_ID || '1:634313832888:android:8ab6979376bb785d08b74d',
};

let cachedApp: FirebaseApp | null = null;
let cachedAuth: Auth | null = null;

export function getFirebaseAuth(): Auth {
  if (!cachedApp) {
    cachedApp = getApps().length > 0 ? getApps()[0] : initializeApp(firebaseConfig);
  }
  if (!cachedAuth) {
    cachedAuth = getAuth(cachedApp);
  }
  return cachedAuth;
}

interface NativeGoogleBridge {
  isAvailable?: () => boolean;
  signIn?: () => void;
  signOut?: () => void;
}

interface NativeGooglePayload {
  ok: boolean;
  idToken?: string;
  email?: string;
  displayName?: string;
  photoUrl?: string;
  error?: string;
  code?: number;
}

interface ThurayaGooglePluginInterface {
  signIn(): Promise<NativeGooglePayload>;
  signOut(): Promise<void>;
}

const ThurayaGoogleAuthPlugin = registerPlugin<ThurayaGooglePluginInterface>('ThurayaGoogleAuth');

declare global {
  interface Window {
    ThurayaGoogleAuth?: NativeGoogleBridge;
    __thurayaResolveGoogleAuth?: (jsonPayload: string) => void;
  }
}

export interface UnifiedGoogleSignInResult {
  idToken: string;
  email: string;
  displayName: string;
  photoUrl: string;
  source: 'android' | 'web';
}

export class GoogleSignInClientError extends Error {
  code: string;
  hostname?: string;

  constructor(code: string, message: string, hostname?: string) {
    super(message);
    this.code = code;
    this.hostname = hostname;
  }
}

function isEmbeddedAndroidWebView(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /\bwv\b|; wv\)/i.test(ua);
}

async function isCurrentDomainAuthorizedInFirebase(hostname: string): Promise<boolean | null> {
  if (!hostname) return null;
  try {
    const resp = await fetch(
      `https://www.googleapis.com/identitytoolkit/v3/relyingparty/getProjectConfig?key=${encodeURIComponent(firebaseConfig.apiKey)}`,
      { cache: 'no-store' }
    );
    if (!resp.ok) return null;
    const data = (await resp.json()) as { authorizedDomains?: string[] };
    if (!Array.isArray(data.authorizedDomains)) return null;
    const target = hostname.toLowerCase();
    return data.authorizedDomains.some((d) => {
      const dom = String(d || '').toLowerCase();
      return dom && (target === dom || target.endsWith('.' + dom));
    });
  } catch {
    return null;
  }
}

function mapNativeGoogleError(code: number | string | undefined, rawMsg: string | undefined, lang: Language): string {
  const numCode = Number(code);
  if (numCode === 12501) {
    return lang === 'ar' ? 'تم إلغاء تسجيل الدخول عبر Google' : 'Google Sign-In was cancelled';
  }
  if (numCode === 7) {
    return lang === 'ar' ? 'تعذر الاتصال بخدمات Google، تحقق من الإنترنت' : 'Network error connecting to Google';
  }
  if (numCode === 10) {
    return lang === 'ar'
      ? 'خطأ في بصمة SHA-1 أو إعداد Google OAuth (رمز 10): تأكد من إعادة بناء APK بملف google-services.json وبصمة SHA-1 الصحيحة'
      : 'Google OAuth / SHA-1 mismatch (code 10). Rebuild APK with updated google-services.json.';
  }
  if (numCode === 12500) {
    return lang === 'ar'
      ? 'تأكد من تفعيل مزوّد Google في Firebase Authentication وتحديد بريد الدعم في Project Settings'
      : 'Enable Google Sign-In provider and support email in Firebase Console';
  }
  return rawMsg || (lang === 'ar' ? 'تعذر إتمام تسجيل الدخول عبر Google' : 'Google Sign-In failed');
}

function buildFirebaseWebError(err: unknown, lang: Language): GoogleSignInClientError {
  const e = err as { code?: string; message?: string };
  const hostname = typeof window !== 'undefined' ? window.location.hostname : '';
  switch (e?.code) {
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return new GoogleSignInClientError(
        'POPUP_CLOSED',
        lang === 'ar' ? 'تم إغلاق نافذة تسجيل الدخول عبر Google قبل إكمالها' : 'Google sign-in popup was closed',
        hostname
      );
    case 'auth/popup-blocked':
      return new GoogleSignInClientError(
        'POPUP_BLOCKED',
        lang === 'ar'
          ? 'المتصفح حجب نافذة Google المنبثقة — افتح التطبيق في تبويب مستقل أو اسمح بالنوافذ المنبثقة'
          : 'Popup blocked by browser. Open the app in a separate tab or allow popups.',
        hostname
      );
    case 'auth/unauthorized-domain':
      return new GoogleSignInClientError(
        'UNAUTHORIZED_DOMAIN',
        lang === 'ar'
          ? `هذا النطاق (${hostname}) غير مضاف بعد في Firebase Console -> Authentication -> Settings -> Authorized domains`
          : `Add (${hostname}) to Firebase Console -> Authentication -> Settings -> Authorized domains`,
        hostname
      );
    case 'auth/operation-not-allowed':
      return new GoogleSignInClientError(
        'OPERATION_NOT_ALLOWED',
        lang === 'ar'
          ? 'مزوّد Google غير مفعّل في Firebase Console -> Authentication -> Sign-in method'
          : 'Enable Google provider in Firebase Console -> Authentication -> Sign-in method',
        hostname
      );
    case 'auth/network-request-failed':
      return new GoogleSignInClientError(
        'NETWORK_ERROR',
        lang === 'ar' ? 'فشل الاتصال بخدمة Google Authentication' : 'Network error contacting Google Authentication',
        hostname
      );
    default:
      return new GoogleSignInClientError(
        String(e?.code || 'GOOGLE_SIGNIN_FAILED'),
        e?.message || (lang === 'ar' ? 'فشل تسجيل الدخول عبر Google' : 'Google Sign-In failed'),
        hostname
      );
  }
}

export async function consumeGoogleRedirectResult(lang: Language = 'ar'): Promise<UnifiedGoogleSignInResult | null> {
  if (typeof window === 'undefined' || Capacitor.isNativePlatform() || !firebaseConfig.apiKey) {
    return null;
  }
  try {
    const auth = getFirebaseAuth();
    const res = await getRedirectResult(auth);
    if (!res?.user) return null;
    const idToken = await res.user.getIdToken();
    return {
      idToken,
      email: res.user.email || '',
      displayName: res.user.displayName || '',
      photoUrl: res.user.photoURL || '',
      source: 'web',
    };
  } catch (err) {
    throw buildFirebaseWebError(err, lang);
  }
}


async function signInWithAndroidBridge(
  bridge: NativeGoogleBridge,
  lang: Language
): Promise<UnifiedGoogleSignInResult> {
  return await new Promise<UnifiedGoogleSignInResult>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      window.__thurayaResolveGoogleAuth = undefined;
      reject(new GoogleSignInClientError(
        'TIMEOUT',
        lang === 'ar' ? 'انتهت مهلة تسجيل الدخول عبر Google' : 'Google Sign-In timed out'
      ));
    }, 60_000);

    window.__thurayaResolveGoogleAuth = (jsonStr: string) => {
      window.clearTimeout(timer);
      window.__thurayaResolveGoogleAuth = undefined;
      try {
        const parsed = JSON.parse(jsonStr) as NativeGooglePayload;
        if (!parsed.ok || !parsed.idToken) {
          reject(new GoogleSignInClientError(
            'NATIVE_GOOGLE_ERROR',
            mapNativeGoogleError(parsed.code, parsed.error, lang)
          ));
          return;
        }
        resolve({
          idToken: parsed.idToken,
          email: parsed.email || '',
          displayName: parsed.displayName || '',
          photoUrl: parsed.photoUrl || '',
          source: 'android',
        });
      } catch {
        reject(new GoogleSignInClientError(
          'INVALID_RESPONSE',
          lang === 'ar' ? 'استجابة Google غير صالحة' : 'Invalid Google Sign-In response'
        ));
      }
    };

    try {
      bridge.signIn!();
    } catch (err) {
      window.clearTimeout(timer);
      window.__thurayaResolveGoogleAuth = undefined;
      reject(err instanceof Error ? err : new Error('Google Sign-In launch failed'));
    }
  });
}

export async function signInWithGoogleUnified(lang: Language = 'ar'): Promise<UnifiedGoogleSignInResult | null> {
  // 1. Dedicated Capacitor Native Plugin (registered before WebView load)
  if (Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('ThurayaGoogleAuth')) {
    try {
      const res = await ThurayaGoogleAuthPlugin.signIn();
      if (!res?.ok || !res.idToken) {
        throw new GoogleSignInClientError(
          'NATIVE_GOOGLE_ERROR',
          mapNativeGoogleError(res?.code, res?.error, lang)
        );
      }
      return {
        idToken: res.idToken,
        email: res.email || '',
        displayName: res.displayName || '',
        photoUrl: res.photoUrl || '',
        source: 'android',
      };
    } catch (err) {
      const legacyBridge = typeof window !== 'undefined' ? window.ThurayaGoogleAuth : undefined;
      if (
        legacyBridge &&
        typeof legacyBridge.isAvailable === 'function' &&
        legacyBridge.isAvailable() &&
        typeof legacyBridge.signIn === 'function'
      ) {
        return await signInWithAndroidBridge(legacyBridge, lang);
      }
      if (err instanceof GoogleSignInClientError) throw err;
      const e = err as { code?: string | number; message?: string };
      throw new GoogleSignInClientError(
        'NATIVE_GOOGLE_ERROR',
        mapNativeGoogleError(e?.code, e?.message, lang)
      );
    }
  }

  // 2. Legacy Android WebView JavascriptInterface fallback
  const bridge = typeof window !== 'undefined' ? window.ThurayaGoogleAuth : undefined;
  if (bridge && typeof bridge.isAvailable === 'function' && bridge.isAvailable() && typeof bridge.signIn === 'function') {
    return await signInWithAndroidBridge(bridge, lang);
  }

  // 3. Guard: Android APK / embedded WebView without native bridge cannot run Google Web OAuth (triggers white page / 403 disallowed_useragent)
  if (Capacitor.isNativePlatform() || isNativeApkShell() || isEmbeddedAndroidWebView()) {
    throw new GoogleSignInClientError(
      'NATIVE_PLUGIN_MISSING',
      lang === 'ar'
        ? 'هذا التطبيق يعمل داخل WebView بدون وحدة تسجيل دخول Google الأصلية. أعد بناء APK من حزمة Android الكاملة المحدّثة أو افتح الرابط في متصفح Chrome، أو سجّل الدخول برقم الهاتف.'
        : 'Running inside an Android WebView without the native Google Sign-In bridge. Rebuild the APK from the full Android ZIP, open in Chrome, or use Phone OTP.'
    );
  }

  // 4. Pre-check Firebase authorizedDomains BEFORE opening popup/redirect so an unauthorized domain NEVER redirects to a blank white page
  const hostname = typeof window !== 'undefined' ? window.location.hostname : '';
  const authorized = await isCurrentDomainAuthorizedInFirebase(hostname);
  if (authorized === false) {
    throw new GoogleSignInClientError(
      'UNAUTHORIZED_DOMAIN',
      lang === 'ar'
        ? `لم يتم فتح نافذة Google لأن النطاق الحالي (${hostname}) غير مضاف بعد في قائمة النطاقات المسموحة داخل Firebase Console.`
        : `Domain (${hostname}) is not authorized in Firebase Console -> Authentication -> Settings -> Authorized domains.`,
      hostname
    );
  }

  // 5. Web / Mobile Browser / PWA
  const auth = getFirebaseAuth();
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });

  try {
    const credential = await signInWithPopup(auth, provider);
    const idToken = await credential.user.getIdToken();
    return {
      idToken,
      email: credential.user.email || '',
      displayName: credential.user.displayName || '',
      photoUrl: credential.user.photoURL || '',
      source: 'web',
    };
  } catch (err) {
    const code = (err as { code?: string })?.code;
    const isTopLevelWindow = typeof window !== 'undefined' && window.self === window.top;
    if (
      isTopLevelWindow &&
      authorized === true &&
      (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment')
    ) {
      await signInWithRedirect(auth, provider);
      return null;
    }
    if (!isTopLevelWindow && (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment')) {
      throw new GoogleSignInClientError(
        'IFRAME_POPUP_BLOCKED',
        lang === 'ar'
          ? 'المتصفح منع النافذة المنبثقة داخل إطار المعاينة — افتح التطبيق في تبويب مستقل ثم اضغط تسجيل الدخول عبر Google'
          : 'Browser blocked popup inside preview iframe. Open the app in a new tab and try again.',
        hostname
      );
    }
    throw buildFirebaseWebError(err, lang);
  }
}

export async function signOutGoogleSafely(): Promise<void> {
  try {
    if (Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('ThurayaGoogleAuth')) {
      await ThurayaGoogleAuthPlugin.signOut();
    }
  } catch {
    // ignore
  }
  try {
    window.ThurayaGoogleAuth?.signOut?.();
  } catch {
    // ignore
  }
  try {
    if (getApps().length > 0) {
      await signOut(getFirebaseAuth());
    }
  } catch {
    // ignore
  }
}
