import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  Globe,
  KeyRound,
  Lock,
  Mail,
  Moon,
  Copy,
  ExternalLink,
  Phone,
  PhoneCall,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import { WORLD_COUNTRIES, type CountryDialOption } from '../i18n/countries';
import { t } from '../i18n/translations';
import {
  apiRequest,
  DEFAULT_APK_BACKEND_ORIGIN,
  getActiveBackendOrigin,
  getSavedServerUrl,
  isNativeApkShell,
  normalizeDigits,
  setAuthToken,
  setSavedServerUrl,
  testServerHealth,
} from '../utils/api';
import {
  consumeGoogleRedirectResult,
  GoogleSignInClientError,
  signInWithGoogleUnified,
  signOutGoogleSafely,
} from '../lib/firebase';
import type { Language, ThemeMode, TwoFaMethods, UserProfile } from '../types';
import { AppLogo, PWAInstallButton } from './BrandMark';

interface AuthScreenProps {
  lang: Language;
  theme: ThemeMode;
  initialRequires2FA?: boolean;
  initialTwoFaMethods?: TwoFaMethods;
  initialHasRecoveryEmail?: boolean;
  onToggleLang: () => void;
  onToggleTheme: () => void;
  onAuthenticated: (user: UserProfile) => void;
}

type AuthStep = 'phone' | 'otp' | '2fa' | 'recover_account' | 'recover_pin';

export const AuthScreen: React.FC<AuthScreenProps> = ({
  lang,
  theme,
  initialRequires2FA = false,
  initialTwoFaMethods = { pin: false, totp: false },
  initialHasRecoveryEmail = false,
  onToggleLang,
  onToggleTheme,
  onAuthenticated,
}) => {
  const dict = t(lang);
  const [step, setStep] = useState<AuthStep>(initialRequires2FA ? '2fa' : 'phone');

  // Phone + OTP state (Default: Yemen +967)
  const [selectedCountry, setSelectedCountry] = useState<CountryDialOption>(WORLD_COUNTRIES[0]);
  const [countryDropdownOpen, setCountryDropdownOpen] = useState(false);
  const [countrySearch, setCountrySearch] = useState('');
  const [phoneInput, setPhoneInput] = useState('');
  const countryCode = selectedCountry.code;
  const [displayName, setDisplayName] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [otpChannel, setOtpChannel] = useState<'sms' | 'voice'>('sms');
  const [otpDeliveryMode, setOtpDeliveryMode] = useState<'twilio' | 'sandbox' | null>(null);
  const [sandboxOtp, setSandboxOtp] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const [voiceCooldown, setVoiceCooldown] = useState(0);

  // Server connection & APK diagnostics state
  const [serverPanelOpen, setServerPanelOpen] = useState(() => isNativeApkShell());
  const [serverUrlInput, setServerUrlInput] = useState(() => getSavedServerUrl() || getActiveBackendOrigin());
  const [serverHealth, setServerHealth] = useState<{
    checked: boolean;
    ok: boolean;
    smsMode?: string;
    voiceMode?: string;
    error?: string;
  }>({ checked: false, ok: true });

  // 2FA gate state (PIN + Google Authenticator TOTP + Voice Call fallback)
  const [pin, setPin] = useState('');
  const [twoFaMethods, setTwoFaMethods] = useState<TwoFaMethods>(initialTwoFaMethods);
  const [twoFaMode, setTwoFaMode] = useState<'pin' | 'totp' | 'call'>(() =>
    !initialTwoFaMethods.pin && initialTwoFaMethods.totp
      ? 'totp'
      : !initialTwoFaMethods.pin && !initialTwoFaMethods.totp && initialTwoFaMethods.phoneCall
        ? 'call'
        : 'pin'
  );
  const [twoFaCallChallengeId, setTwoFaCallChallengeId] = useState('');
  const [twoFaCallMaskedPhone, setTwoFaCallMaskedPhone] = useState('');
  const [twoFaCallSandboxOtp, setTwoFaCallSandboxOtp] = useState<string | null>(null);
  const [twoFaCallDeliveryMode, setTwoFaCallDeliveryMode] = useState<'twilio' | 'sandbox' | null>(null);
  const [twoFaCallCooldown, setTwoFaCallCooldown] = useState(0);
  const [twoFaCallRequesting, setTwoFaCallRequesting] = useState(false);
  const [hasRecoveryEmail, setHasRecoveryEmail] = useState(initialHasRecoveryEmail);

  // Recovery states
  const [recEmail, setRecEmail] = useState('');
  const [recPhone, setRecPhone] = useState('');
  const [recChallengeId, setRecChallengeId] = useState('');
  const [recCode, setRecCode] = useState('');
  const [recNewPhone, setRecNewPhone] = useState('');
  const [recNewPin, setRecNewPin] = useState('');
  const [sandboxRecCode, setSandboxRecCode] = useState<string | null>(null);

  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [unauthorizedDomain, setUnauthorizedDomain] = useState<string | null>(null);
  const [iframePopupBlocked, setIframePopupBlocked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  useEffect(() => {
    if (initialRequires2FA) {
      setStep('2fa');
      setTwoFaMethods(initialTwoFaMethods);
      setTwoFaMode(
        !initialTwoFaMethods.pin && initialTwoFaMethods.totp
          ? 'totp'
          : !initialTwoFaMethods.pin && !initialTwoFaMethods.totp && initialTwoFaMethods.phoneCall
            ? 'call'
            : 'pin'
      );
      setHasRecoveryEmail(initialHasRecoveryEmail);
    }
  }, [initialRequires2FA, initialTwoFaMethods, initialHasRecoveryEmail]);

  useEffect(() => {
    testServerHealth().then(async (res) => {
      if (!res.ok && !isNativeApkShell() && getSavedServerUrl()) {
        setSavedServerUrl('');
        const localRes = await testServerHealth('');
        if (localRes.ok) {
          setServerUrlInput(window.location.origin);
          setServerHealth({
            checked: true,
            ok: true,
            smsMode: localRes.smsMode,
            voiceMode: localRes.voiceMode,
          });
          setServerPanelOpen(false);
          return;
        }
      }
      setServerHealth({ checked: true, ok: res.ok, smsMode: res.smsMode, voiceMode: res.voiceMode, error: res.error });
      if (!res.ok) setServerPanelOpen(true);
    });
  }, []);

  const exchangeGoogleTokenWithServer = async (idToken: string, source: 'android' | 'web') => {
    const res = await apiRequest<{
      token: string;
      requires2FA: boolean;
      twoFaMethods?: TwoFaMethods;
      user: UserProfile & { hasRecoveryEmail?: boolean };
    }>('/api/auth/google', {
      method: 'POST',
      body: {
        idToken,
        deviceName: navigator.userAgent.includes('Android')
          ? 'Android Mobile'
          : navigator.userAgent.includes('iPhone')
            ? 'iPhone'
            : 'Desktop Web',
        deviceOs: source === 'android' ? 'Android APK' : navigator.platform || 'Web',
      },
    });
    setAuthToken(res.token);
    if (res.requires2FA) {
      const methods = res.twoFaMethods || { pin: true, totp: false, phoneCall: false };
      setTwoFaMethods(methods);
      setTwoFaMode(
        !methods.pin && methods.totp
          ? 'totp'
          : !methods.pin && !methods.totp && methods.phoneCall
            ? 'call'
            : 'pin'
      );
      setTwoFaCallChallengeId('');
      setTwoFaCallSandboxOtp(null);
      setHasRecoveryEmail(!!res.user.hasRecoveryEmail);
      setPin('');
      setStep('2fa');
    } else {
      onAuthenticated(res.user);
    }
  };

  useEffect(() => {
    let active = true;
    consumeGoogleRedirectResult(lang)
      .then(async (redirectRes) => {
        if (!active || !redirectRes) return;
        setGoogleLoading(true);
        try {
          await exchangeGoogleTokenWithServer(redirectRes.idToken, redirectRes.source);
        } finally {
          if (active) setGoogleLoading(false);
        }
      })
      .catch((err) => {
        if (!active) return;
        if (err instanceof GoogleSignInClientError && err.code === 'UNAUTHORIZED_DOMAIN' && err.hostname) {
          setUnauthorizedDomain(err.hostname);
        }
        setError((err as Error).message);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (cooldown <= 0) return;
    const id = setInterval(() => {
      setCooldown((c) => (c <= 1 ? 0 : c - 1));
    }, 1000);
    return () => clearInterval(id);
  }, [cooldown]);

  useEffect(() => {
    if (voiceCooldown <= 0) return;
    const id = setInterval(() => {
      setVoiceCooldown((c) => (c <= 1 ? 0 : c - 1));
    }, 1000);
    return () => clearInterval(id);
  }, [voiceCooldown]);

  useEffect(() => {
    if (twoFaCallCooldown <= 0) return;
    const id = setInterval(() => {
      setTwoFaCallCooldown((c) => (c <= 1 ? 0 : c - 1));
    }, 1000);
    return () => clearInterval(id);
  }, [twoFaCallCooldown]);

  const fullPhone = () => {
    let normalized = normalizeDigits(phoneInput).replace(/[\s\-()]/g, '');
    if (normalized.startsWith('00')) {
      normalized = `+${normalized.slice(2)}`;
    }
    if (normalized.startsWith('+')) {
      const codeDigits = countryCode.replace('+', '');
      if (normalized.startsWith(`+${codeDigits}0`)) {
        normalized = `+${codeDigits}${normalized.slice(codeDigits.length + 2).replace(/^0+/, '')}`;
      }
      return normalized;
    }
    return `${countryCode}${normalized.replace(/^0+/, '')}`;
  };

  const requestOtp = async (channel: 'sms' | 'voice' = 'sms') => {
    setError(null);
    setInfo(null);
    if (!normalizeDigits(phoneInput).replace(/\D/g, '')) {
      setError(lang === 'ar' ? 'يرجى إدخال رقم الهاتف أولاً' : 'Please enter your phone number first');
      return;
    }
    setLoading(true);
    try {
      const res = await apiRequest<{
        challengeId: string;
        resendWaitSeconds: number;
        voiceFallbackWaitSeconds?: number;
        deliveryMode: string;
        channel?: 'sms' | 'voice';
        sandboxOtp?: string;
      }>('/api/auth/request-otp', {
        method: 'POST',
        body: { phone: fullPhone(), channel },
      });
      setChallengeId(res.challengeId);
      setOtpChannel(res.channel || channel);
      setOtpDeliveryMode(res.deliveryMode === 'twilio' ? 'twilio' : 'sandbox');
      setSandboxOtp(res.sandboxOtp || null);
      if (channel === 'voice') {
        setVoiceCooldown(res.resendWaitSeconds || 60);
        setInfo(
          res.deliveryMode === 'twilio'
            ? dict.voiceOtpSent
            : lang === 'ar'
              ? 'تم تجهيز رمز المكالمة الصوتية في الوضع التجريبي الآمن (لعدم ربط Twilio المدفوع بعد)'
              : 'Voice OTP prepared in Safe Sandbox Mode (Twilio not configured)'
        );
      } else {
        setCooldown(res.resendWaitSeconds || 60);
        setVoiceCooldown(res.voiceFallbackWaitSeconds ?? 0);
      }
      setStep('otp');
    } catch (err) {
      const eObj = err as Error & { code?: string; data?: { waitSeconds?: number } };
      if (eObj.data?.waitSeconds) {
        if (channel === 'voice') {
          setVoiceCooldown(Number(eObj.data.waitSeconds));
        } else {
          setCooldown(Number(eObj.data.waitSeconds));
        }
      }
      if (eObj.code === 'SERVER_UNREACHABLE' || eObj.code === 'SERVER_UNAVAILABLE') {
        setServerPanelOpen(true);
      }
      setError(eObj.message);
    } finally {
      setLoading(false);
    }
  };

  const handleRequestOtp = async (e?: React.FormEvent) => {
    e?.preventDefault();
    await requestOtp('sms');
  };

  const handleGoogleSignIn = async () => {
    setError(null);
    setInfo(null);
    setUnauthorizedDomain(null);
    setIframePopupBlocked(false);
    setGoogleLoading(true);
    try {
      const googleRes = await signInWithGoogleUnified(lang);
      if (!googleRes) {
        // Redirecting to Google in mobile browser / PWA
        return;
      }
      await exchangeGoogleTokenWithServer(googleRes.idToken, googleRes.source);
    } catch (err) {
      const eObj = err as Error & { code?: string; hostname?: string };
      if (eObj.code === 'UNAUTHORIZED_DOMAIN' && eObj.hostname) {
        setUnauthorizedDomain(eObj.hostname);
      } else if (eObj.code === 'IFRAME_POPUP_BLOCKED') {
        setIframePopupBlocked(true);
      }
      if (eObj.code === 'SERVER_UNREACHABLE' || eObj.code === 'SERVER_UNAVAILABLE') {
        setServerPanelOpen(true);
      }
      setError(eObj.message);
    } finally {
      setGoogleLoading(false);
    }
  };

  const handleSaveAndTestServer = async (overrideUrl?: string) => {
    setError(null);
    setInfo(null);
    const targetUrl = overrideUrl !== undefined ? overrideUrl : serverUrlInput;
    const normalized = setSavedServerUrl(targetUrl);
    if (normalized) setServerUrlInput(normalized);
    const res = await testServerHealth(normalized);
    setServerHealth({ checked: true, ok: res.ok, smsMode: res.smsMode, voiceMode: res.voiceMode, error: res.error });
    if (res.ok) {
      setInfo(
        lang === 'ar'
          ? `الخادم متصل بنجاح (${res.smsMode === 'twilio' ? 'خدمة SMS + مكالمات Twilio مفعلة' : 'تنبيه: مفاتيح Twilio غير مضافة — يعمل بالوضع التجريبي'})`
          : `Server connected (${res.smsMode === 'twilio' ? 'Twilio Live' : 'Sandbox OTP'})`
      );
    } else {
      setError(
        lang === 'ar'
          ? `تعذر الاتصال بالخادم: ${res.error || 'غير متاح'}`
          : `Server unreachable (${res.error || '404'})`
      );
    }
  };

  const handleResetServerUrl = async () => {
    setSavedServerUrl('');
    const fallback = isNativeApkShell() ? DEFAULT_APK_BACKEND_ORIGIN : window.location.origin;
    setServerUrlInput(fallback);
    await handleSaveAndTestServer(isNativeApkShell() ? DEFAULT_APK_BACKEND_ORIGIN : '');
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await apiRequest<{
        token: string;
        requires2FA: boolean;
        twoFaMethods?: TwoFaMethods;
        user: UserProfile & { hasRecoveryEmail?: boolean };
      }>('/api/auth/verify-otp', {
        method: 'POST',
        body: {
          challengeId,
          code: otpCode.trim(),
          displayName: displayName.trim(),
          deviceName: navigator.userAgent.includes('Android')
            ? 'Android Mobile'
            : navigator.userAgent.includes('iPhone')
              ? 'iPhone'
              : 'Desktop Web',
          deviceOs: navigator.platform || 'Web',
        },
      });
      setAuthToken(res.token);
      if (res.requires2FA) {
        const methods = res.twoFaMethods || { pin: true, totp: false, phoneCall: true };
        setTwoFaMethods(methods);
        setTwoFaMode(
          !methods.pin && methods.totp
            ? 'totp'
            : !methods.pin && !methods.totp && methods.phoneCall
              ? 'call'
              : 'pin'
        );
        setTwoFaCallChallengeId('');
        setTwoFaCallSandboxOtp(null);
        setHasRecoveryEmail(!!res.user.hasRecoveryEmail);
        setPin('');
        setStep('2fa');
      } else {
        onAuthenticated(res.user);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const handleRequestTwoFaCall = async () => {
    setError(null);
    setInfo(null);
    setTwoFaMode('call');
    setPin('');
    setTwoFaCallRequesting(true);
    try {
      const res = await apiRequest<{
        challengeId: string;
        maskedPhone: string;
        deliveryMode: string;
        resendWaitSeconds: number;
        sandboxOtp?: string;
      }>('/api/2fa/call/request', {
        method: 'POST',
      });
      setTwoFaCallChallengeId(res.challengeId);
      setTwoFaCallMaskedPhone(res.maskedPhone || '');
      setTwoFaCallDeliveryMode(res.deliveryMode === 'twilio' ? 'twilio' : 'sandbox');
      setTwoFaCallSandboxOtp(res.sandboxOtp || null);
      setTwoFaCallCooldown(res.resendWaitSeconds || 45);
      setInfo(
        res.deliveryMode === 'twilio'
          ? lang === 'ar'
            ? `جارٍ الاتصال بهاتفك (${res.maskedPhone}) لقراءة رمز التحقق بخطوتين`
            : `Calling your phone (${res.maskedPhone}) with your 2FA code`
          : lang === 'ar'
            ? 'تم إنشاء رمز التحقق عبر المكالمة في الوضع التجريبي المجاني (لعدم تفعيل Twilio بعد)'
            : 'Voice 2FA code generated in Free Sandbox Mode (Twilio not configured)'
      );
    } catch (err) {
      const eObj = err as Error & { data?: { waitSeconds?: number } };
      if (eObj.data?.waitSeconds) {
        setTwoFaCallCooldown(Number(eObj.data.waitSeconds));
      }
      setError(eObj.message);
    } finally {
      setTwoFaCallRequesting(false);
    }
  };

  const handleVerify2FA = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      if (twoFaMode === 'call') {
        if (!twoFaCallChallengeId) {
          throw new Error(lang === 'ar' ? 'اضغط أولاً على طلب مكالمة صوتية للحصول على الرمز' : 'Request a voice call first');
        }
        const res = await apiRequest<{ ok: boolean; user: UserProfile }>('/api/2fa/call/verify', {
          method: 'POST',
          body: { challengeId: twoFaCallChallengeId, code: pin.trim() },
        });
        onAuthenticated(res.user);
        return;
      }
      const body = twoFaMode === 'totp' ? { totpCode: pin.trim() } : { pin: pin.trim() };
      const res = await apiRequest<{ ok: boolean; user: UserProfile }>('/api/2fa/verify', {
        method: 'POST',
        body,
      });
      onAuthenticated(res.user);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const handleRequestPinReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await apiRequest<{ challengeId: string; sandboxCode?: string }>('/api/2fa/recover/request', {
        method: 'POST',
        body: { email: recEmail.trim() },
      });
      setRecChallengeId(res.challengeId);
      setSandboxRecCode(res.sandboxCode || null);
      setInfo(lang === 'ar' ? 'تم إرسال رمز إعادة التعيين إلى بريدك' : 'Reset code sent to your email');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const handleConfirmPinReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await apiRequest<{ user: UserProfile }>('/api/2fa/recover/confirm', {
        method: 'POST',
        body: { challengeId: recChallengeId, code: recCode.trim(), newPin: recNewPin.trim() },
      });
      onAuthenticated(res.user);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const handleRequestAccountRecover = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await apiRequest<{ challengeId: string; sandboxCode?: string }>('/api/auth/recover/request', {
        method: 'POST',
        body: { phone: recPhone.trim(), email: recEmail.trim() },
      });
      setRecChallengeId(res.challengeId);
      setSandboxRecCode(res.sandboxCode || null);
      setInfo(lang === 'ar' ? 'تم إرسال رمز استعادة الحساب' : 'Account recovery code sent');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const handleConfirmAccountRecover = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await apiRequest<{
        token: string;
        requires2FA: boolean;
        twoFaMethods?: TwoFaMethods;
        user: UserProfile & { hasRecoveryEmail?: boolean };
      }>('/api/auth/recover/confirm', {
        method: 'POST',
        body: {
          challengeId: recChallengeId,
          code: normalizeDigits(recCode).trim(),
          newPhone: recNewPhone.trim() ? normalizeDigits(recNewPhone).trim() : undefined,
        },
      });
      setAuthToken(res.token);
      if (res.requires2FA) {
        const methods = res.twoFaMethods || { pin: true, totp: false, phoneCall: true };
        setTwoFaMethods(methods);
        setTwoFaMode(
          !methods.pin && methods.totp
            ? 'totp'
            : !methods.pin && !methods.totp && methods.phoneCall
              ? 'call'
              : 'pin'
        );
        setTwoFaCallChallengeId('');
        setTwoFaCallSandboxOtp(null);
        setHasRecoveryEmail(!!res.user.hasRecoveryEmail);
        setPin('');
        setStep('2fa');
      } else {
        onAuthenticated(res.user);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const handleSwitchAccount = async () => {
    await apiRequest('/api/auth/logout', { method: 'POST' }).catch(() => {});
    await signOutGoogleSafely().catch(() => {});
    setAuthToken(null);
    setPin('');
    setTwoFaCallChallengeId('');
    setTwoFaCallSandboxOtp(null);
    setTwoFaCallCooldown(0);
    setStep('phone');
  };

  return (
    <div className="min-h-screen w-full bg-[#F6F8F8] dark:bg-[#0B1114] text-slate-900 dark:text-slate-100 flex flex-col">
      {/* Top Bar */}
      <header className="w-full border-b border-slate-200 dark:border-slate-800/80 bg-white/80 dark:bg-[#121B20]/80 backdrop-blur-md px-4 sm:px-8 py-3 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <AppLogo className="w-10 h-10 shrink-0" />
          <div className="truncate">
            <h1 className="text-lg font-bold tracking-tight text-slate-900 dark:text-white leading-tight truncate">
              {dict.appName} <span className="text-[#B48A3E] font-semibold text-sm">{dict.appSubtitle}</span>
            </h1>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <PWAInstallButton lang={lang} compact />
          <button
            type="button"
            onClick={onToggleLang}
            className="min-h-[44px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-sm font-medium flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            <Globe className="w-4 h-4 text-[#0D5C54] dark:text-[#1F9D8B]" />
            <span>{lang === 'ar' ? 'EN' : 'عربي'}</span>
          </button>
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label="Toggle theme"
            className="min-h-[44px] min-w-[44px] rounded-xl border border-slate-200 dark:border-slate-700 flex items-center justify-center hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            {theme === 'dark' ? <Sun className="w-4 h-4 text-[#D4AF63]" /> : <Moon className="w-4 h-4 text-slate-700" />}
          </button>
        </div>
      </header>

      {/* Main Split Content */}
      <main className="flex-1 w-full max-w-6xl mx-auto px-4 sm:px-6 py-8 grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
        {/* Auth Card */}
        <section className="lg:col-span-6 bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 rounded-3xl p-6 sm:p-8 flex flex-col justify-between shadow-sm">
          <div>
            {error && (
              <div className="mb-5 p-3.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-red-700 dark:text-red-300 text-sm space-y-2.5">
                <div>{error}</div>
                {unauthorizedDomain && (
                  <div className="p-2.5 rounded-lg bg-white/80 dark:bg-[#0B1114] border border-red-200/70 dark:border-red-900/40 text-xs text-slate-800 dark:text-slate-200 space-y-2">
                    <div className="font-semibold">
                      {lang === 'ar'
                        ? 'انسخ هذا النطاق وأضفه في Firebase Console -> Authentication -> Settings -> Authorized domains:'
                        : 'Copy this domain and add it in Firebase Console -> Authentication -> Settings -> Authorized domains:'}
                    </div>
                    <div className="flex items-center gap-2" dir="ltr">
                      <code className="flex-1 px-2.5 py-1.5 rounded bg-slate-100 dark:bg-[#121B20] font-mono-tabular text-[11px] break-all">
                        {unauthorizedDomain}
                      </code>
                      <button
                        type="button"
                        onClick={() => {
                          if (navigator.clipboard?.writeText) {
                            navigator.clipboard
                              .writeText(unauthorizedDomain)
                              .then(() => setInfo(lang === 'ar' ? 'تم نسخ النطاق بنجاح' : 'Domain copied'))
                              .catch(() => {});
                          }
                        }}
                        className="min-h-[34px] px-2.5 rounded-lg bg-[#0D5C54] text-white text-[11px] font-semibold flex items-center gap-1 shrink-0"
                      >
                        <Copy className="w-3.5 h-3.5" />
                        <span>{lang === 'ar' ? 'نسخ' : 'Copy'}</span>
                      </button>
                    </div>
                  </div>
                )}
                {iframePopupBlocked && typeof window !== 'undefined' && (
                  <a
                    href={window.location.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0D5C54] text-white text-xs font-semibold"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>{lang === 'ar' ? 'فتح التطبيق في تبويب مستقل' : 'Open App in New Tab'}</span>
                  </a>
                )}
              </div>
            )}
            {info && (
              <div className="mb-5 p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900/60 text-emerald-800 dark:text-emerald-200 text-sm">
                {info}
              </div>
            )}

            {step === 'phone' && (
              <form onSubmit={handleRequestOtp} className="space-y-5">
                <div>
                  <h2 className="text-2xl font-bold text-slate-900 dark:text-white">{dict.phoneAuthTitle}</h2>
                  <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400">{dict.tagline}</p>
                </div>

                <div className="relative">
                  <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                    {dict.countryCode}
                  </label>
                  <button
                    type="button"
                    onClick={() => setCountryDropdownOpen((o) => !o)}
                    className="w-full min-h-[46px] px-3.5 rounded-xl bg-slate-50 dark:bg-[#0B1114] border border-slate-200 dark:border-slate-700 text-sm flex items-center justify-between gap-2 focus:outline-none focus:ring-2 focus:ring-[#0D5C54]"
                  >
                    <span className="flex items-center gap-2.5 truncate">
                      <span className="text-lg leading-none">{selectedCountry.flag}</span>
                      <span className="font-medium truncate">
                        {lang === 'ar' ? selectedCountry.nameAr : selectedCountry.nameEn}
                      </span>
                      <span className="text-slate-500 font-mono-tabular" dir="ltr">
                        ({selectedCountry.code})
                      </span>
                    </span>
                    <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
                  </button>

                  {countryDropdownOpen && (
                    <div className="absolute start-0 end-0 top-[76px] z-30 rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-700 shadow-xl overflow-hidden">
                      <div className="p-2.5 border-b border-slate-200 dark:border-slate-800 relative">
                        <Search className="w-4 h-4 text-slate-400 absolute top-1/2 -translate-y-1/2 start-5" />
                        <input
                          type="text"
                          autoFocus
                          value={countrySearch}
                          onChange={(e) => setCountrySearch(e.target.value)}
                          placeholder={lang === 'ar' ? 'ابحث باسم الدولة أو الرمز (+967)...' : 'Search country or code (+967)...'}
                          className="w-full min-h-[38px] ps-9 pe-3 rounded-lg bg-slate-100 dark:bg-[#0B1114] text-sm focus:outline-none focus:ring-2 focus:ring-[#0D5C54]"
                        />
                      </div>
                      <div className="max-h-60 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800/60">
                        {WORLD_COUNTRIES.filter((c) => {
                          const q = countrySearch.trim().toLowerCase();
                          if (!q) return true;
                          return (
                            c.nameAr.includes(q) ||
                            c.nameEn.toLowerCase().includes(q) ||
                            c.code.includes(q) ||
                            c.code.replace('+', '').includes(q) ||
                            c.iso.toLowerCase().includes(q)
                          );
                        }).map((c) => (
                          <button
                            key={c.iso}
                            type="button"
                            onClick={() => {
                              setSelectedCountry(c);
                              setCountryDropdownOpen(false);
                              setCountrySearch('');
                            }}
                            className={`w-full px-3.5 py-2.5 text-sm flex items-center justify-between gap-3 text-start hover:bg-slate-50 dark:hover:bg-[#1A262D] ${
                              selectedCountry.iso === c.iso ? 'bg-[#0D5C54]/10 dark:bg-[#1F9D8B]/15 font-semibold' : ''
                            }`}
                          >
                            <span className="flex items-center gap-2.5 truncate">
                              <span className="text-lg leading-none">{c.flag}</span>
                              <span className="truncate">{lang === 'ar' ? c.nameAr : c.nameEn}</span>
                            </span>
                            <span className="text-xs text-slate-500 font-mono-tabular shrink-0" dir="ltr">
                              {c.code}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                    {dict.phoneNumber}
                  </label>
                  <div className="flex items-center gap-2" dir="ltr">
                    <span className="min-h-[46px] px-3.5 rounded-xl bg-slate-100 dark:bg-[#1A262D] border border-slate-200 dark:border-slate-700 flex items-center text-sm font-mono-tabular">
                      {countryCode}
                    </span>
                    <input
                      type="tel"
                      required
                      value={phoneInput}
                      onChange={(e) => setPhoneInput(e.target.value)}
                      placeholder={countryCode === '+967' ? '771234567' : '501234567'}
                      className="flex-1 min-h-[46px] px-4 rounded-xl bg-slate-50 dark:bg-[#0B1114] border border-slate-200 dark:border-slate-700 text-sm font-mono-tabular focus:outline-none focus:ring-2 focus:ring-[#0D5C54]"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                    {dict.displayName}
                  </label>
                  <input
                    type="text"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder={lang === 'ar' ? 'مثال: أحمد المنصور' : 'e.g. Ahmad Al-Mansoor'}
                    className="w-full min-h-[46px] px-4 rounded-xl bg-slate-50 dark:bg-[#0B1114] border border-slate-200 dark:border-slate-700 text-sm focus:outline-none focus:ring-2 focus:ring-[#0D5C54]"
                  />
                </div>

                <button
                  type="submit"
                  disabled={loading || googleLoading}
                  className="w-full min-h-[48px] rounded-xl bg-[#0D5C54] hover:bg-[#0A4A43] disabled:opacity-60 text-white font-semibold text-sm flex items-center justify-center gap-2 transition-colors"
                >
                  <Phone className="w-4 h-4" />
                  <span>{loading ? '...' : dict.sendOtp}</span>
                </button>

                <button
                  type="button"
                  disabled={loading || googleLoading}
                  onClick={() => requestOtp('voice')}
                  className="w-full min-h-[44px] rounded-xl border border-[#B48A3E]/50 bg-[#B48A3E]/10 hover:bg-[#B48A3E]/20 disabled:opacity-60 text-[#8F6A25] dark:text-[#F3D999] font-semibold text-xs flex items-center justify-center gap-2 transition-colors"
                >
                  <PhoneCall className="w-4 h-4" />
                  <span>
                    {lang === 'ar'
                      ? 'أو التحقق عبر مكالمة صوتية فورية (إذا لم تصل SMS)'
                      : 'Or verify via instant Voice Call'}
                  </span>
                </button>

                <div className="flex items-center gap-3">
                  <div className="flex-1 h-px bg-slate-200 dark:bg-slate-800" />
                  <span className="text-xs text-slate-400 font-medium">{dict.orSeparator}</span>
                  <div className="flex-1 h-px bg-slate-200 dark:bg-slate-800" />
                </div>

                <button
                  type="button"
                  disabled={loading || googleLoading}
                  onClick={handleGoogleSignIn}
                  className="w-full min-h-[48px] rounded-xl bg-white dark:bg-[#0B1114] border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-[#1A262D] disabled:opacity-60 text-slate-800 dark:text-slate-100 font-semibold text-sm flex items-center justify-center gap-2.5 transition-colors"
                >
                  <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                    <path
                      fill="#4285F4"
                      d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
                    />
                    <path
                      fill="#34A853"
                      d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
                    />
                    <path
                      fill="#FBBC05"
                      d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
                    />
                    <path
                      fill="#EA4335"
                      d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
                    />
                  </svg>
                  <span>{googleLoading ? '...' : dict.continueWithGoogle}</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setRecChallengeId('');
                    setStep('recover_account');
                  }}
                  className="w-full min-h-[44px] text-sm font-medium text-[#0D5C54] dark:text-[#1F9D8B] hover:underline"
                >
                  {dict.lostPhoneRecover}
                </button>

                <div className="pt-2 border-t border-slate-200 dark:border-slate-800">
                  <button
                    type="button"
                    onClick={() => setServerPanelOpen((v) => !v)}
                    className="w-full min-h-[38px] text-xs font-medium text-slate-600 dark:text-slate-400 flex items-center justify-between gap-2"
                  >
                    <span className="flex items-center gap-1.5">
                      <Server className="w-3.5 h-3.5" />
                      <span>
                        {lang === 'ar' ? 'إعداد اتصال الخادم وخدمة الإرسال' : 'Server & SMS Delivery Status'}
                      </span>
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-md text-[11px] font-semibold ${
                        !serverHealth.checked
                          ? 'bg-slate-200 dark:bg-slate-800 text-slate-600'
                          : serverHealth.ok
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : 'bg-red-500/15 text-red-600 dark:text-red-300'
                      }`}
                    >
                      {!serverHealth.checked
                        ? '...'
                        : serverHealth.ok
                          ? serverHealth.smsMode === 'twilio'
                            ? lang === 'ar'
                              ? 'متصل (SMS فعلي)'
                              : 'Connected (SMS Live)'
                            : lang === 'ar'
                              ? 'متصل (وضع تجريبي)'
                              : 'Connected (Sandbox)'
                          : lang === 'ar'
                            ? 'غير متصل'
                            : 'Offline'}
                    </span>
                  </button>

                  {serverPanelOpen && (
                    <div className="mt-2.5 p-3 rounded-xl bg-slate-50 dark:bg-[#0B1114] border border-slate-200 dark:border-slate-800 space-y-2.5 text-xs">
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="text-slate-600 dark:text-slate-400">
                          {lang === 'ar' ? 'حالة الخادم:' : 'Server:'}{' '}
                          <strong className={serverHealth.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-500'}>
                            {serverHealth.ok ? (lang === 'ar' ? 'متصل' : 'Connected') : lang === 'ar' ? 'غير متصل' : 'Offline'}
                          </strong>
                        </span>
                        <span className="text-slate-600 dark:text-slate-400">
                          {lang === 'ar' ? 'بوابة SMS:' : 'SMS Gateway:'}{' '}
                          <strong className={serverHealth.smsMode === 'twilio' ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}>
                            {serverHealth.smsMode === 'twilio'
                              ? 'Twilio Live'
                              : lang === 'ar'
                                ? 'غير مربوط (Sandbox)'
                                : 'Sandbox'}
                          </strong>
                        </span>
                      </div>
                      {!serverHealth.ok && serverHealth.error && (
                        <div className="p-2 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 text-red-700 dark:text-red-300 text-[11px]">
                          {serverHealth.error}
                        </div>
                      )}
                      <div className="flex gap-2" dir="ltr">
                        <input
                          type="url"
                          value={serverUrlInput}
                          onChange={(e) => setServerUrlInput(e.target.value)}
                          placeholder={DEFAULT_APK_BACKEND_ORIGIN}
                          className="flex-1 min-h-[38px] px-2.5 rounded-lg bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-700 text-xs font-mono-tabular"
                        />
                        <button
                          type="button"
                          onClick={() => handleSaveAndTestServer()}
                          className="min-h-[38px] px-3 rounded-lg bg-[#0D5C54] text-white font-semibold shrink-0"
                        >
                          {lang === 'ar' ? 'حفظ وفحص' : 'Save & Test'}
                        </button>
                      </div>
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <button
                          type="button"
                          onClick={handleResetServerUrl}
                          className="text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 underline"
                        >
                          {lang === 'ar' ? 'استعادة الرابط الافتراضي' : 'Reset Default URL'}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleSaveAndTestServer(isNativeApkShell() ? serverUrlInput : '')}
                          className="text-[#0D5C54] dark:text-[#1F9D8B] font-semibold flex items-center gap-1"
                        >
                          <RefreshCw className="w-3 h-3" />
                          <span>{lang === 'ar' ? 'فحص الآن' : 'Re-check'}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </form>
            )}

            {step === 'otp' && (
              <form onSubmit={handleVerifyOtp} className="space-y-5">
                <div className="flex items-center justify-between">
                  <h2 className="text-xl font-bold text-slate-900 dark:text-white">{dict.verifyOtpTitle}</h2>
                  <button
                    type="button"
                    onClick={() => setStep('phone')}
                    className="min-h-[40px] px-3 text-xs font-medium text-slate-600 dark:text-slate-300 hover:underline flex items-center gap-1"
                  >
                    {lang === 'ar' ? <ArrowRight className="w-3.5 h-3.5" /> : <ArrowLeft className="w-3.5 h-3.5" />}
                    <span>{dict.changePhone}</span>
                  </button>
                </div>

                <p className="text-sm text-slate-600 dark:text-slate-400 font-mono-tabular" dir="ltr">
                  {fullPhone()}
                </p>

                {sandboxOtp && (
                  <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 text-amber-900 dark:text-amber-200 text-xs leading-relaxed space-y-2">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="font-semibold mb-1">
                          {otpChannel === 'voice'
                            ? lang === 'ar'
                              ? 'رمز المكالمة الصوتية (الوضع التجريبي المجاني):'
                              : 'Free Sandbox Voice Call OTP:'
                            : lang === 'ar'
                              ? 'رمز التحقق (الوضع التجريبي المجاني):'
                              : 'Free Sandbox OTP:'}
                        </div>
                        <div className="font-mono-tabular text-base font-bold tracking-widest">{sandboxOtp}</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setOtpCode(sandboxOtp)}
                        className="min-h-[38px] px-3 rounded-lg bg-amber-600 text-white text-xs font-medium shrink-0"
                      >
                        {lang === 'ar' ? 'إدخال تلقائي' : 'Auto-fill'}
                      </button>
                    </div>
                    {otpDeliveryMode === 'sandbox' && (
                      <div className="text-[11px] text-amber-800/90 dark:text-amber-300/90 border-t border-amber-200/70 dark:border-amber-800/50 pt-1.5">
                        {lang === 'ar'
                          ? 'ملاحظة: خدمة Twilio للاتصال والرسائل الدولية المدفوعة غير مفعلة حالياً، لذلك يعرض الخادم الرمز لك هنا مباشرة دون رسوم.'
                          : 'Note: Twilio paid SMS/Voice is not configured yet, so the server displays the code directly here at zero cost.'}
                      </div>
                    )}
                  </div>
                )}

                <div>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    required
                    value={otpCode}
                    onChange={(e) => setOtpCode(normalizeDigits(e.target.value).replace(/\D/g, '').slice(0, 6))}
                    placeholder="••••••"
                    dir="ltr"
                    className="w-full min-h-[54px] text-center text-2xl tracking-[0.5em] font-mono-tabular rounded-xl bg-slate-50 dark:bg-[#0B1114] border border-slate-200 dark:border-slate-700 focus:outline-none focus:ring-2 focus:ring-[#0D5C54]"
                  />
                </div>

                <button
                  type="submit"
                  disabled={loading || otpCode.length !== 6}
                  className="w-full min-h-[48px] rounded-xl bg-[#0D5C54] hover:bg-[#0A4A43] disabled:opacity-50 text-white font-semibold text-sm transition-colors"
                >
                  {loading ? '...' : dict.verifyCode}
                </button>

                <div className="flex flex-col items-center gap-1.5">
                  {cooldown > 0 ? (
                    <span className="text-xs text-slate-500 font-mono-tabular">
                      {dict.resendIn} {cooldown}s
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() => requestOtp('sms')}
                      className="min-h-[42px] px-4 text-sm font-medium text-[#0D5C54] dark:text-[#1F9D8B] flex items-center gap-1.5 hover:underline"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>{dict.resendOtp}</span>
                    </button>
                  )}

                  {voiceCooldown > 0 ? (
                    <span className="text-xs text-slate-500 font-mono-tabular">
                      {dict.voiceOtpCooldown} {voiceCooldown}s
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() => requestOtp('voice')}
                      className="min-h-[42px] px-4 rounded-xl border border-[#B48A3E]/40 bg-[#B48A3E]/10 text-[#8F6A25] dark:text-[#F3D999] text-xs font-semibold flex items-center gap-1.5 hover:bg-[#B48A3E]/20 transition-colors"
                    >
                      <PhoneCall className="w-3.5 h-3.5" />
                      <span>{dict.sendVoiceOtp}</span>
                    </button>
                  )}
                </div>
              </form>
            )}

            {step === '2fa' && (
              <form onSubmit={handleVerify2FA} className="space-y-5">
                <div className="flex items-center gap-3">
                  <div className="w-11 h-11 rounded-2xl bg-[#0D5C54]/10 dark:bg-[#1F9D8B]/15 text-[#0D5C54] dark:text-[#1F9D8B] flex items-center justify-center">
                    {twoFaMode === 'call' ? <PhoneCall className="w-5 h-5" /> : <KeyRound className="w-5 h-5" />}
                  </div>
                  <div>
                    <h2 className="text-xl font-bold text-slate-900 dark:text-white">{dict.twoFaGateTitle}</h2>
                    <p className="text-xs text-slate-600 dark:text-slate-400">
                      {twoFaMode === 'totp'
                        ? lang === 'ar'
                          ? 'أدخل الرمز المكون من 6 أرقام من تطبيق Google Authenticator'
                          : 'Enter the 6-digit code from Google Authenticator'
                        : twoFaMode === 'call'
                          ? lang === 'ar'
                            ? 'أدخل رمز التحقق المكون من 6 أرقام الذي استلمته عبر المكالمة الصوتية'
                            : 'Enter the 6-digit code delivered via phone call'
                          : dict.twoFaGateDesc}
                    </p>
                  </div>
                </div>

                {(twoFaMethods.pin || twoFaMethods.totp) && (
                  <div
                    className={`grid gap-1.5 p-1 rounded-xl bg-slate-100 dark:bg-[#0B1114] ${
                      twoFaMethods.pin && twoFaMethods.totp && twoFaMethods.phoneCall !== false
                        ? 'grid-cols-3'
                        : (twoFaMethods.pin && twoFaMethods.totp) || twoFaMethods.phoneCall !== false
                          ? 'grid-cols-2'
                          : 'grid-cols-1'
                    }`}
                  >
                    {twoFaMethods.pin && (
                      <button
                        type="button"
                        onClick={() => {
                          setError(null);
                          setTwoFaMode('pin');
                          setPin('');
                        }}
                        className={`min-h-[38px] px-2 rounded-lg text-xs font-semibold ${
                          twoFaMode === 'pin'
                            ? 'bg-white dark:bg-[#121B20] text-[#0D5C54] dark:text-[#1F9D8B] shadow-sm'
                            : 'text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        {lang === 'ar' ? 'رمز PIN' : '6-Digit PIN'}
                      </button>
                    )}
                    {twoFaMethods.totp && (
                      <button
                        type="button"
                        onClick={() => {
                          setError(null);
                          setTwoFaMode('totp');
                          setPin('');
                        }}
                        className={`min-h-[38px] px-2 rounded-lg text-xs font-semibold ${
                          twoFaMode === 'totp'
                            ? 'bg-white dark:bg-[#121B20] text-[#0D5C54] dark:text-[#1F9D8B] shadow-sm'
                            : 'text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        Google Authenticator
                      </button>
                    )}
                    {twoFaMethods.phoneCall !== false && (
                      <button
                        type="button"
                        onClick={() => {
                          setError(null);
                          setTwoFaMode('call');
                          setPin('');
                          if (!twoFaCallChallengeId && twoFaCallCooldown === 0) {
                            handleRequestTwoFaCall();
                          }
                        }}
                        className={`min-h-[38px] px-2 rounded-lg text-xs font-semibold flex items-center justify-center gap-1 ${
                          twoFaMode === 'call'
                            ? 'bg-white dark:bg-[#121B20] text-[#8F6A25] dark:text-[#F3D999] shadow-sm'
                            : 'text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        <PhoneCall className="w-3.5 h-3.5 shrink-0" />
                        <span>{lang === 'ar' ? 'اتصال هاتفي' : 'Phone Call'}</span>
                      </button>
                    )}
                  </div>
                )}

                {twoFaMode === 'call' && (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-2 p-3 rounded-xl bg-slate-50 dark:bg-[#0B1114] border border-slate-200 dark:border-slate-700">
                      <div className="text-xs text-slate-600 dark:text-slate-300">
                        {twoFaCallMaskedPhone
                          ? lang === 'ar'
                            ? `الهاتف المسجل: ${twoFaCallMaskedPhone}`
                            : `Phone: ${twoFaCallMaskedPhone}`
                          : lang === 'ar'
                            ? 'اطلب مكالمة صوتية لاستلام رمز التحقق بخطوتين'
                            : 'Request a voice call for your 2FA code'}
                      </div>
                      <button
                        type="button"
                        disabled={twoFaCallRequesting || twoFaCallCooldown > 0}
                        onClick={handleRequestTwoFaCall}
                        className="min-h-[36px] px-3 rounded-lg bg-[#B48A3E] hover:bg-[#9D7733] disabled:opacity-50 text-white text-xs font-semibold shrink-0 flex items-center gap-1.5"
                      >
                        <PhoneCall className="w-3.5 h-3.5" />
                        <span>
                          {twoFaCallRequesting
                            ? '...'
                            : twoFaCallCooldown > 0
                              ? `${twoFaCallCooldown}s`
                              : twoFaCallChallengeId
                                ? lang === 'ar'
                                  ? 'إعادة الاتصال'
                                  : 'Call Again'
                                : lang === 'ar'
                                  ? 'اطلب اتصال الآن'
                                  : 'Call Now'}
                        </span>
                      </button>
                    </div>

                    {twoFaCallSandboxOtp && (
                      <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 text-amber-900 dark:text-amber-200 text-xs leading-relaxed space-y-2">
                        <div className="flex items-center justify-between gap-3">
                          <div>
                            <div className="font-semibold mb-1">
                              {lang === 'ar'
                                ? 'رمز المكالمة (الوضع التجريبي المجاني):'
                                : 'Free Sandbox Call Code:'}
                            </div>
                            <div className="font-mono-tabular text-base font-bold tracking-widest">
                              {twoFaCallSandboxOtp}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => setPin(twoFaCallSandboxOtp)}
                            className="min-h-[38px] px-3 rounded-lg bg-amber-600 text-white text-xs font-medium shrink-0"
                          >
                            {lang === 'ar' ? 'إدخال تلقائي' : 'Auto-fill'}
                          </button>
                        </div>
                        {twoFaCallDeliveryMode === 'sandbox' && (
                          <div className="text-[11px] text-amber-800/90 dark:text-amber-300/90 border-t border-amber-200/70 dark:border-amber-800/50 pt-1.5">
                            {lang === 'ar'
                              ? 'ملاحظة: خدمة Twilio للمكالمات المدفوعة غير مفعلة حالياً، لذلك يعرض الخادم رمز الاتصال هنا مباشرة مجاناً.'
                              : 'Note: Paid Twilio Voice is not configured yet, so the code is shown here for free.'}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <input
                  type={twoFaMode === 'totp' || twoFaMode === 'call' ? 'text' : 'password'}
                  inputMode="numeric"
                  maxLength={6}
                  required
                  value={pin}
                  onChange={(e) => setPin(normalizeDigits(e.target.value).replace(/\D/g, '').slice(0, 6))}
                  placeholder="••••••"
                  dir="ltr"
                  className="w-full min-h-[54px] text-center text-2xl tracking-[0.5em] font-mono-tabular rounded-xl bg-slate-50 dark:bg-[#0B1114] border border-slate-200 dark:border-slate-700 focus:outline-none focus:ring-2 focus:ring-[#0D5C54]"
                />

                <button
                  type="submit"
                  disabled={loading || pin.length !== 6 || (twoFaMode === 'call' && !twoFaCallChallengeId)}
                  className="w-full min-h-[48px] rounded-xl bg-[#0D5C54] hover:bg-[#0A4A43] disabled:opacity-50 text-white font-semibold text-sm transition-colors"
                >
                  {loading ? '...' : dict.confirm}
                </button>

                {twoFaMode !== 'call' && twoFaMethods.phoneCall !== false && (
                  <button
                    type="button"
                    disabled={twoFaCallRequesting}
                    onClick={handleRequestTwoFaCall}
                    className="w-full min-h-[42px] rounded-xl border border-[#B48A3E]/40 bg-[#B48A3E]/10 hover:bg-[#B48A3E]/20 text-[#8F6A25] dark:text-[#F3D999] text-xs font-semibold flex items-center justify-center gap-2 transition-colors"
                  >
                    <PhoneCall className="w-3.5 h-3.5" />
                    <span>
                      {lang === 'ar'
                        ? 'لم يصلك الرمز أو نسيته؟ التحقق عبر اتصال هاتفي الآن'
                        : "Didn't receive code? Verify via phone call now"}
                    </span>
                  </button>
                )}

                <div className="flex items-center justify-between pt-1">
                  {hasRecoveryEmail ? (
                    <button
                      type="button"
                      onClick={() => {
                        setError(null);
                        setRecChallengeId('');
                        setStep('recover_pin');
                      }}
                      className="min-h-[40px] text-xs font-medium text-[#0D5C54] dark:text-[#1F9D8B] hover:underline"
                    >
                      {dict.forgotPin}
                    </button>
                  ) : (
                    <span className="text-xs text-slate-500">
                      {lang === 'ar' ? 'لا يوجد بريد استعادة مربوط' : 'No recovery email linked'}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={handleSwitchAccount}
                    className="min-h-[40px] text-xs font-medium text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                  >
                    {dict.logout}
                  </button>
                </div>
              </form>
            )}

            {step === 'recover_pin' && (
              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-lg font-bold">{lang === 'ar' ? 'استعادة رمز PIN' : 'Reset 2FA PIN'}</h2>
                  <button type="button" onClick={() => setStep('2fa')} className="text-xs text-slate-500 hover:underline">
                    {dict.cancel}
                  </button>
                </div>
                {!recChallengeId ? (
                  <form onSubmit={handleRequestPinReset} className="space-y-4">
                    <input
                      type="email"
                      required
                      value={recEmail}
                      onChange={(e) => setRecEmail(e.target.value)}
                      placeholder={lang === 'ar' ? 'أدخل بريد الاستعادة الموثق' : 'Enter verified recovery email'}
                      className="w-full min-h-[46px] px-4 rounded-xl bg-slate-50 dark:bg-[#0B1114] border border-slate-200 dark:border-slate-700 text-sm"
                    />
                    <button
                      type="submit"
                      disabled={loading}
                      className="w-full min-h-[46px] rounded-xl bg-[#0D5C54] text-white text-sm font-semibold"
                    >
                      {lang === 'ar' ? 'إرسال رمز الاستعادة' : 'Send Reset Code'}
                    </button>
                  </form>
                ) : (
                  <form onSubmit={handleConfirmPinReset} className="space-y-4">
                    {sandboxRecCode && (
                      <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-xs">
                        Sandbox Email Code: <strong className="font-mono-tabular">{sandboxRecCode}</strong>
                      </div>
                    )}
                    <input
                      type="text"
                      maxLength={6}
                      required
                      value={recCode}
                      onChange={(e) => setRecCode(normalizeDigits(e.target.value).replace(/\D/g, '').slice(0, 6))}
                      placeholder={lang === 'ar' ? 'رمز البريد (6 أرقام)' : '6-digit email code'}
                      className="w-full min-h-[46px] px-4 rounded-xl bg-slate-50 dark:bg-[#0B1114] border border-slate-200 dark:border-slate-700 text-sm font-mono-tabular"
                    />
                    <input
                      type="password"
                      maxLength={6}
                      required
                      value={recNewPin}
                      onChange={(e) => setRecNewPin(normalizeDigits(e.target.value).replace(/\D/g, '').slice(0, 6))}
                      placeholder={lang === 'ar' ? 'رمز PIN الجديد (6 أرقام)' : 'New 6-digit PIN'}
                      className="w-full min-h-[46px] px-4 rounded-xl bg-slate-50 dark:bg-[#0B1114] border border-slate-200 dark:border-slate-700 text-sm font-mono-tabular"
                    />
                    <button
                      type="submit"
                      disabled={loading}
                      className="w-full min-h-[46px] rounded-xl bg-[#0D5C54] text-white text-sm font-semibold"
                    >
                      {lang === 'ar' ? 'تحديث PIN والدخول' : 'Reset PIN & Sign In'}
                    </button>
                  </form>
                )}
              </div>
            )}

            {step === 'recover_account' && (
              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-lg font-bold">{lang === 'ar' ? 'استعادة الحساب المفقود' : 'Recover Lost Account'}</h2>
                  <button type="button" onClick={() => setStep('phone')} className="text-xs text-slate-500 hover:underline">
                    {dict.cancel}
                  </button>
                </div>
                {!recChallengeId ? (
                  <form onSubmit={handleRequestAccountRecover} className="space-y-4">
                    <input
                      type="tel"
                      required
                      value={recPhone}
                      onChange={(e) => setRecPhone(e.target.value)}
                      placeholder="+966501234567"
                      dir="ltr"
                      className="w-full min-h-[46px] px-4 rounded-xl bg-slate-50 dark:bg-[#0B1114] border border-slate-200 dark:border-slate-700 text-sm font-mono-tabular"
                    />
                    <input
                      type="email"
                      required
                      value={recEmail}
                      onChange={(e) => setRecEmail(e.target.value)}
                      placeholder={lang === 'ar' ? 'بريد الاستعادة الموثق' : 'Verified recovery email'}
                      className="w-full min-h-[46px] px-4 rounded-xl bg-slate-50 dark:bg-[#0B1114] border border-slate-200 dark:border-slate-700 text-sm"
                    />
                    <button
                      type="submit"
                      disabled={loading}
                      className="w-full min-h-[46px] rounded-xl bg-[#0D5C54] text-white text-sm font-semibold flex items-center justify-center gap-2"
                    >
                      <Mail className="w-4 h-4" />
                      <span>{lang === 'ar' ? 'إرسال رمز الاستعادة' : 'Send Recovery Code'}</span>
                    </button>
                  </form>
                ) : (
                  <form onSubmit={handleConfirmAccountRecover} className="space-y-4">
                    {sandboxRecCode && (
                      <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-xs">
                        Sandbox Email Code: <strong className="font-mono-tabular">{sandboxRecCode}</strong>
                      </div>
                    )}
                    <input
                      type="text"
                      maxLength={6}
                      required
                      value={recCode}
                      onChange={(e) => setRecCode(normalizeDigits(e.target.value).replace(/\D/g, '').slice(0, 6))}
                      placeholder={lang === 'ar' ? 'رمز البريد (6 أرقام)' : '6-digit code'}
                      className="w-full min-h-[46px] px-4 rounded-xl bg-slate-50 dark:bg-[#0B1114] border border-slate-200 dark:border-slate-700 text-sm font-mono-tabular"
                    />
                    <input
                      type="tel"
                      value={recNewPhone}
                      onChange={(e) => setRecNewPhone(e.target.value)}
                      placeholder={lang === 'ar' ? 'رقم الهاتف الجديد (اختياري)' : 'New phone number (optional)'}
                      dir="ltr"
                      className="w-full min-h-[46px] px-4 rounded-xl bg-slate-50 dark:bg-[#0B1114] border border-slate-200 dark:border-slate-700 text-sm font-mono-tabular"
                    />
                    <button
                      type="submit"
                      disabled={loading}
                      className="w-full min-h-[46px] rounded-xl bg-[#0D5C54] text-white text-sm font-semibold"
                    >
                      {lang === 'ar' ? 'استعادة الحساب وإنهاء الجلسات القديمة' : 'Recover & Revoke Old Sessions'}
                    </button>
                  </form>
                )}
              </div>
            )}
          </div>

          <div className="mt-8 pt-5 border-t border-slate-200 dark:border-slate-800 flex items-start gap-3">
            <ShieldCheck className="w-5 h-5 text-[#0D5C54] dark:text-[#1F9D8B] shrink-0 mt-0.5" />
            <div className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              <strong className="text-slate-900 dark:text-slate-200 block mb-1">{dict.otpVs2faTitle}</strong>
              {dict.otpVs2faBody}
            </div>
          </div>
        </section>

        {/* Visual Showcase & Security Architecture Panel */}
        <section className="lg:col-span-6 relative rounded-3xl overflow-hidden border border-slate-200 dark:border-slate-800 min-h-[340px] flex flex-col justify-end">
          <img
            src="/src/assets/images/thuraya_celestial_backdrop_1795733872586.jpg"
            alt="AL THURAYA Security"
            referrerPolicy="no-referrer"
            className="absolute inset-0 w-full h-full object-cover"
          />
          <div className="absolute inset-0 bg-gradient-to-t from-[#061619]/95 via-[#061619]/65 to-[#061619]/30" />
          <div className="relative z-10 p-6 sm:p-8 text-white space-y-5">
            <div className="flex items-center gap-3">
              <AppLogo className="w-14 h-14" />
              <div>
                <h3 className="text-2xl font-bold">{dict.appName}</h3>
                <p className="text-sm text-[#F3D999] font-medium">com.thuraya.messenger</p>
              </div>
            </div>
            <p className="text-sm text-slate-200 leading-relaxed max-w-lg">
              {lang === 'ar'
                ? 'منصة مراسلة ومكالمات صوتية ومرئية فورية مع تشفير طرف لطرف (ECDH P-256 + AES-GCM)، وحماية خادم مستقلة لرمز التحقق بخطوتين (scrypt).'
                : 'Real-time encrypted messaging and WebRTC audio/video calling with ECDH P-256 + AES-GCM end-to-end encryption and server-enforced 2FA PIN protection.'}
            </p>
            <div className="grid grid-cols-2 gap-3 pt-2 border-t border-white/15 text-xs text-slate-200">
              <div className="flex items-center gap-2">
                <Lock className="w-4 h-4 text-[#F3D999] shrink-0" />
                <span>{lang === 'ar' ? 'تشفير طرف لطرف حقيقي' : 'Real E2EE Messaging'}</span>
              </div>
              <div className="flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-[#F3D999] shrink-0" />
                <span>{lang === 'ar' ? 'تحقق بخطوتين غير قابل للتجاوز' : 'Server-Enforced 2FA PIN'}</span>
              </div>
            </div>
          </div>
        </section>
      </main>
    </div>
  );
};
