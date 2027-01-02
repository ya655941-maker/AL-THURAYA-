import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  Camera,
  Copy,
  Download,
  ExternalLink,
  Fingerprint,
  Globe,
  KeyRound,
  Laptop,
  Lock,
  LogOut,
  Mail,
  Moon,
  Monitor,
  Phone,
  Smartphone,
  RefreshCw,
  QrCode,
  Shield,
  Sun,
  Trash2,
  Database,
} from 'lucide-react';
import { t } from '../i18n/translations';
import type { Language, PrivacyLevel, SessionItem, ThemeMode, UserProfile } from '../types';
import { apiRequest, normalizeDigits, resolveApiUrl, uploadMediaFile } from '../utils/api';
import { clearMediaCache, initLocalDb, localDbStats, mediaCacheStats } from '../lib/localdb';
import { getSoundPref, setSoundPref, playReceiveSound } from '../lib/sounds';
import { initWebPush, initNativePush } from '../lib/push';
import {
  nativeCanUseFullScreenIntent,
  nativeIsIgnoringBatteryOptimizations,
  nativeOpenFullScreenIntentSettings,
  nativeRequestIgnoreBatteryOptimizations,
} from '../lib/nativeBridge';
import { sha256Client } from './AppLockGate';
import { authenticateNativeBiometric, hasNativeBiometric } from '../utils/biometric';
import { BrandAvatar, PWAInstallButton } from './BrandMark';
import { QrScanner } from './QrScanner';
import {
  APP_UPDATE_SHOW_EVENT,
  checkForAndroidUpdate,
  getInstalledAppVersion,
  isNativeAndroidApp,
} from '../utils/appUpdate';

interface SettingsViewProps {
  lang: Language;
  theme: ThemeMode;
  user: UserProfile;
  appLockEnabled: boolean;
  hasBiometricLock: boolean;
  onConfigureAppLock: (pinHash: string | null, biometricCredId: string | null) => void;
  onUserUpdated: (user: UserProfile) => void;
  onToggleLang: () => void;
  onToggleTheme: () => void;
  onLogout: () => void;
  onTriggerPeriodicPin: () => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  lang,
  theme,
  user,
  appLockEnabled,
  hasBiometricLock,
  onConfigureAppLock,
  onUserUpdated,
  onToggleLang,
  onToggleTheme,
  onLogout,
  onTriggerPeriodicPin,
}) => {
  const dict = t(lang);
  const [displayName, setDisplayName] = useState(user.display_name);
  const [bio, setBio] = useState(user.bio);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [downloadingZip, setDownloadingZip] = useState(false);

  // 2FA PIN forms
  const [newPin, setNewPin] = useState('');
  const [recEmailInput, setRecEmailInput] = useState(user.recovery_email || '');
  const [currentPin, setCurrentPin] = useState('');
  const [nextPin, setNextPin] = useState('');

  // Google Authenticator (TOTP) forms
  const [totpSetup, setTotpSetup] = useState<{
    secretBase32: string;
    otpauthUri: string;
    qrDataUrl: string;
  } | null>(null);
  const [totpConfirmCode, setTotpConfirmCode] = useState('');
  const [totpDisableCode, setTotpDisableCode] = useState('');
  const [totpBusy, setTotpBusy] = useState(false);
  const [emailVerifyChallenge, setEmailVerifyChallenge] = useState('');
  const [emailVerifyCode, setEmailVerifyCode] = useState('');
  const [sandboxEmailCode, setSandboxEmailCode] = useState<string | null>(null);

  // Phone change
  const [newPhone, setNewPhone] = useState('');
  const [phonePin, setPhonePin] = useState('');
  const [phoneChallengeId, setPhoneChallengeId] = useState('');
  const [phoneOtp, setPhoneOtp] = useState('');
  const [sandboxPhoneOtp, setSandboxPhoneOtp] = useState<string | null>(null);

  // App lock setup
  const [localLockPin, setLocalLockPin] = useState('');

  // Linked devices & blocks
  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [storageStats, setStorageStats] = useState<{ backend: string; messages: number; outbox: number; approxBytes: number; mediaCount: number; mediaBytes: number } | null>(null);
  const fmtBytes = (n: number): string => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
  const refreshStorageStats = async () => {
    await initLocalDb(user.id).catch(() => undefined);
    const [db, media] = await Promise.all([localDbStats().catch(() => null), mediaCacheStats().catch(() => null)]);
    if (db) {
      setStorageStats({ backend: db.backend, messages: db.messages, outbox: db.outbox, approxBytes: db.approxBytes, mediaCount: media?.count ?? 0, mediaBytes: media?.bytes ?? 0 });
    }
  };
  useEffect(() => { void refreshStorageStats(); }, []);
  const [soundSendOn, setSoundSendOn] = useState<boolean>(() => getSoundPref('send'));
  const [soundReceiveOn, setSoundReceiveOn] = useState<boolean>(() => getSoundPref('receive'));
  const [ignoringBattery, setIgnoringBattery] = useState(false);
  const [canFullScreenCall, setCanFullScreenCall] = useState(false);
  useEffect(() => {
    if (!isNativeAndroidApp()) return;
    setIgnoringBattery(nativeIsIgnoringBatteryOptimizations());
    setCanFullScreenCall(nativeCanUseFullScreenIntent());
  }, []);
  const [qrScannerOpen, setQrScannerOpen] = useState(false);
  const [checkingAppUpdate, setCheckingAppUpdate] = useState(false);
  const [installedAppVersionLabel, setInstalledAppVersionLabel] = useState('');
  const [blocks, setBlocks] = useState<Array<{ id: string; display_name: string }>>([]);

  // Delete account
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deletePin, setDeletePin] = useState('');

  const avatarInputRef = useRef<HTMLInputElement | null>(null);

  const notify = (msg: string, isErr = false) => {
    if (isErr) {
      setErrorMsg(msg);
      setStatusMsg(null);
    } else {
      setStatusMsg(msg);
      setErrorMsg(null);
    }
  };

  const loadSessionsAndBlocks = async () => {
    const [sesRes, blkRes] = await Promise.all([
      apiRequest<{ sessions: SessionItem[] }>('/api/sessions'),
      apiRequest<{ blocks: Array<{ id: string; display_name: string }> }>('/api/blocks'),
    ]);
    setSessions(sesRes.sessions);
    setBlocks(blkRes.blocks);
  };

  useEffect(() => {
    loadSessionsAndBlocks().catch(() => {});
  }, []);

  useEffect(() => {
    if (!isNativeAndroidApp()) return;
    getInstalledAppVersion()
      .then((info) => {
        if (info?.versionName) setInstalledAppVersionLabel(info.versionName);
        else if (info) setInstalledAppVersionLabel(String(info.versionCode));
      })
      .catch(() => {});
  }, []);

  const handleCheckForUpdates = async () => {
    setCheckingAppUpdate(true);
    try {
      const result = await checkForAndroidUpdate(true);
      if (!result) {
        notify(lang === 'ar' ? 'التحديثات تتوفر تلقائياً في نسخة المتصفح' : 'Updates are automatic in the browser version');
      } else if (result.updateAvailable) {
        window.dispatchEvent(new CustomEvent(APP_UPDATE_SHOW_EVENT, { detail: result }));
        notify(lang === 'ar' ? 'يتوفر تحديث جديد — أكمل التحديث من النافذة الظاهرة' : 'A new update is available — complete it from the popup');
      } else {
        notify(
          lang === 'ar'
            ? `أنت على أحدث نسخة (${result.latest.versionName})`
            : `You are on the latest version (${result.latest.versionName})`
        );
      }
    } catch {
      notify(lang === 'ar' ? 'تعذّر التحقق من التحديثات. تحقق من الإنترنت ثم حاول مجدداً.' : 'Could not check for updates. Check your connection and try again.', true);
    } finally {
      setCheckingAppUpdate(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiRequest<{ user: UserProfile }>('/api/profile', {
        method: 'PATCH',
        body: { displayName, bio },
      });
      onUserUpdated(res.user);
      notify(lang === 'ar' ? 'تم حفظ الملف الشخصي' : 'Profile saved');
    } catch (err) {
      notify((err as Error).message, true);
    }
  };

  const handleAvatarUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const up = await uploadMediaFile(file);
      const res = await apiRequest<{ user: UserProfile }>('/api/profile', {
        method: 'PATCH',
        body: { avatarUrl: up.storagePath },
      });
      onUserUpdated(res.user);
      notify(lang === 'ar' ? 'تم تحديث الصورة الشخصية' : 'Avatar updated');
    } catch (err) {
      notify((err as Error).message, true);
    }
  };

  const handlePatchPrivacy = async (patch: Record<string, unknown>) => {
    try {
      const res = await apiRequest<{ user: UserProfile }>('/api/profile', {
        method: 'PATCH',
        body: patch,
      });
      onUserUpdated(res.user);
      notify(lang === 'ar' ? 'تم تحديث الإعدادات' : 'Settings updated');
    } catch (err) {
      notify((err as Error).message, true);
    }
  };

  const handleEnable2FA = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiRequest<{ user: UserProfile }>('/api/2fa/enable', {
        method: 'POST',
        body: { pin: newPin, recoveryEmail: recEmailInput },
      });
      onUserUpdated(res.user);
      setNewPin('');
      notify(lang === 'ar' ? 'تم تفعيل التحقق بخطوتين وحفظ PIN بأمان على الخادم' : '2FA PIN enabled securely');
    } catch (err) {
      notify((err as Error).message, true);
    }
  };

  const handleChange2FA = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiRequest('/api/2fa/change', { method: 'POST', body: { currentPin, newPin: nextPin } });
      setCurrentPin('');
      setNextPin('');
      notify(lang === 'ar' ? 'تم تغيير رمز PIN بنجاح' : '2FA PIN changed');
    } catch (err) {
      notify((err as Error).message, true);
    }
  };

  const handleDisable2FA = async () => {
    try {
      const res = await apiRequest<{ user: UserProfile }>('/api/2fa/disable', {
        method: 'POST',
        body: { currentPin },
      });
      onUserUpdated(res.user);
      setCurrentPin('');
      notify(lang === 'ar' ? 'تم تعطيل التحقق بخطوتين' : '2FA disabled');
    } catch (err) {
      notify((err as Error).message, true);
    }
  };

  const handleSetupTotp = async () => {
    setTotpBusy(true);
    try {
      const res = await apiRequest<{ secretBase32: string; otpauthUri: string; qrDataUrl: string }>(
        '/api/2fa/totp/setup',
        { method: 'POST' }
      );
      setTotpSetup(res);
      setTotpConfirmCode('');
    } catch (err) {
      notify((err as Error).message, true);
    } finally {
      setTotpBusy(false);
    }
  };

  const handleConfirmTotp = async (e: React.FormEvent) => {
    e.preventDefault();
    setTotpBusy(true);
    try {
      const res = await apiRequest<{ user: UserProfile }>('/api/2fa/totp/confirm', {
        method: 'POST',
        body: { code: totpConfirmCode.trim() },
      });
      onUserUpdated(res.user);
      setTotpSetup(null);
      setTotpConfirmCode('');
      notify(lang === 'ar' ? 'تم تفعيل التحقق بخطوتين عبر Google Authenticator بنجاح' : 'Google Authenticator enabled');
    } catch (err) {
      notify((err as Error).message, true);
    } finally {
      setTotpBusy(false);
    }
  };

  const handleDisableTotp = async (e: React.FormEvent) => {
    e.preventDefault();
    setTotpBusy(true);
    try {
      const res = await apiRequest<{ user: UserProfile }>('/api/2fa/totp/disable', {
        method: 'POST',
        body: { code: totpDisableCode.trim() },
      });
      onUserUpdated(res.user);
      setTotpDisableCode('');
      notify(lang === 'ar' ? 'تم تعطيل Google Authenticator' : 'Google Authenticator disabled');
    } catch (err) {
      notify((err as Error).message, true);
    } finally {
      setTotpBusy(false);
    }
  };

  const handleRequestEmailVerify = async () => {
    try {
      const res = await apiRequest<{ challengeId: string; sandboxCode?: string }>('/api/2fa/recovery-email/request', {
        method: 'POST',
        body: { email: recEmailInput },
      });
      setEmailVerifyChallenge(res.challengeId);
      setSandboxEmailCode(res.sandboxCode || null);
      notify(lang === 'ar' ? 'تم إرسال رمز توثيق البريد' : 'Verification code sent to email');
    } catch (err) {
      notify((err as Error).message, true);
    }
  };

  const handleConfirmEmailVerify = async () => {
    try {
      const res = await apiRequest<{ user: UserProfile }>('/api/2fa/recovery-email/verify', {
        method: 'POST',
        body: { challengeId: emailVerifyChallenge, code: emailVerifyCode },
      });
      onUserUpdated(res.user);
      setEmailVerifyChallenge('');
      setEmailVerifyCode('');
      setSandboxEmailCode(null);
      notify(lang === 'ar' ? 'تم توثيق بريد الاستعادة بنجاح' : 'Recovery email verified');
    } catch (err) {
      notify((err as Error).message, true);
    }
  };

  const handleRequestPhoneChange = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiRequest<{ challengeId: string; sandboxOtp?: string }>('/api/profile/phone/request', {
        method: 'POST',
        body: { newPhone, pin: phonePin },
      });
      setPhoneChallengeId(res.challengeId);
      setSandboxPhoneOtp(res.sandboxOtp || null);
      notify(lang === 'ar' ? 'تم إرسال رمز التحقق للرقم الجديد' : 'OTP sent to new phone');
    } catch (err) {
      notify((err as Error).message, true);
    }
  };

  const handleConfirmPhoneChange = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiRequest<{ user: UserProfile }>('/api/profile/phone/confirm', {
        method: 'POST',
        body: { challengeId: phoneChallengeId, code: phoneOtp },
      });
      onUserUpdated(res.user);
      setPhoneChallengeId('');
      setNewPhone('');
      setPhoneOtp('');
      setPhonePin('');
      setSandboxPhoneOtp(null);
      notify(lang === 'ar' ? 'تم تحديث رقم الهاتف بنجاح' : 'Phone number updated');
    } catch (err) {
      notify((err as Error).message, true);
    }
  };

  const handleEnableAppLock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!/^\d{4,6}$/.test(localLockPin)) {
      notify(lang === 'ar' ? 'أدخل رمزاً من 4 إلى 6 أرقام' : 'Enter a 4-6 digit PIN', true);
      return;
    }
    const h = await sha256Client(localLockPin);
    onConfigureAppLock(h, null);
    setLocalLockPin('');
    notify(lang === 'ar' ? 'تم تفعيل قفل التطبيق' : 'App Lock enabled');
  };

  const handleEnrollBiometric = async () => {
    if (!hasNativeBiometric()) {
      notify(lang === 'ar' ? 'لم يتم العثور على بصمة أو قفل حيوي مدعوم في الهاتف' : 'No supported device biometric is available', true);
      return;
    }
    const verified = await authenticateNativeBiometric();
    if (!verified) {
      notify(lang === 'ar' ? 'لم ينجح التحقق بالبصمة. حاول مرة أخرى.' : 'Biometric verification was not completed', true);
      return;
    }
    const existingHash = localStorage.getItem('thuraya_app_lock_hash');
    onConfigureAppLock(existingHash, 'native-biometric-v1');
    notify(lang === 'ar' ? 'تم تفعيل بصمة الهاتف بنجاح' : 'Device biometrics enabled');
  };

  const friendlySessionOs = (s: SessionItem): string => {
    const hay = `${s.device_os || ''} ${s.device_name || ''}`.toLowerCase();
    if (hay.includes('android')) return 'Android';
    if (hay.includes('iphone') || hay.includes('ipad') || hay.includes('ios')) return 'iOS';
    if (hay.includes('windows')) return 'Windows';
    if (hay.includes('macintosh') || hay.includes('mac os') || hay.includes('macos')) return 'macOS';
    if (hay.includes('linux')) return 'Linux';
    return s.device_os || '';
  };

  const handleRevokeSession = async (id: string) => {
    await apiRequest(`/api/sessions/${id}`, { method: 'DELETE' });
    await loadSessionsAndBlocks();
  };

  const handleLogoutOthers = async () => {
    await apiRequest('/api/auth/logout-all', { method: 'POST' });
    await loadSessionsAndBlocks();
    notify(lang === 'ar' ? 'تم إنهاء جميع الجلسات الأخرى' : 'All other sessions terminated');
  };

  const handleDeleteAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiRequest('/api/account', { method: 'DELETE', body: { pin: deletePin } });
      onLogout();
    } catch (err) {
      notify((err as Error).message, true);
    }
  };

  const handleDownloadZip = async () => {
    setDownloadingZip(true);
    try {
      const resp = await fetch(resolveApiUrl('/api/export/project.zip'), { credentials: 'include' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'al-thuraya-source-android.zip';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      notify(lang === 'ar' ? 'بدأ تنزيل ملف المشروع (al-thuraya-source-android.zip)' : 'Project ZIP download started');
    } catch (err) {
      notify((err as Error).message, true);
    } finally {
      setDownloadingZip(false);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto p-4 sm:p-8 max-w-4xl mx-auto w-full space-y-6 pb-24">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <h2 className="text-2xl font-bold text-slate-900 dark:text-white">{dict.settings}</h2>
        <div className="flex items-center gap-2">
          <PWAInstallButton lang={lang} />
          {user.role === 'admin' && (
          <button
            type="button"
            disabled={downloadingZip}
            onClick={handleDownloadZip}
            className="min-h-[44px] px-4 py-2 rounded-xl border border-[#0D5C54] text-[#0D5C54] dark:text-[#1F9D8B] dark:border-[#1F9D8B] text-sm font-medium flex items-center gap-2 hover:bg-[#0D5C54]/10 disabled:opacity-60"
          >
            <Download className="w-4 h-4" />
            <span>{downloadingZip ? (lang === 'ar' ? 'جارٍ التجهيز...' : 'Preparing...') : dict.downloadZip}</span>
          </button>
          )}
        </div>
      </div>

      {statusMsg && (
        <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 text-sm">
          {statusMsg}
        </div>
      )}
      {errorMsg && (
        <div className="p-3.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 text-sm">
          {errorMsg}
        </div>
      )}

      {/* 1. Profile Section */}
      <section className="rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-6 space-y-5">
        <div className="flex items-center gap-4">
          <div className="relative">
            <BrandAvatar src={user.avatar_url} name={user.display_name} size="xl" />
            <button
              type="button"
              onClick={() => avatarInputRef.current?.click()}
              className="absolute -bottom-1 -end-1 w-9 h-9 rounded-full bg-[#0D5C54] text-white flex items-center justify-center shadow-md"
              aria-label="Upload avatar"
            >
              <Camera className="w-4 h-4" />
            </button>
            <input ref={avatarInputRef} type="file" accept="image/*" className="hidden" onChange={handleAvatarUpload} />
          </div>
          <div>
            <div className="text-lg font-bold">{user.display_name}</div>
            <div className="text-sm text-slate-500 font-mono-tabular" dir="ltr">
              {user.phone.startsWith('google:')
                ? user.google_email || (lang === 'ar' ? 'حساب Google' : 'Google Account')
                : user.phone}
            </div>
          </div>
        </div>

        <form onSubmit={handleSaveProfile} className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-500 mb-1">
              {lang === 'ar' ? 'الاسم الشخصي' : 'Display Name'}
            </label>
            <input
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              className="w-full min-h-[44px] px-3.5 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-500 mb-1">
              {lang === 'ar' ? 'النبذة التعريفية' : 'Bio'}
            </label>
            <input
              type="text"
              value={bio}
              onChange={(e) => setBio(e.target.value)}
              className="w-full min-h-[44px] px-3.5 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm"
            />
          </div>
          <div className="sm:col-span-2">
            <button type="submit" className="min-h-[44px] px-6 rounded-xl bg-[#0D5C54] text-white text-sm font-medium">
              {dict.save}
            </button>
          </div>
        </form>

      </section>

      {/* 2. Two-Step Verification (Google Authenticator TOTP + 6-Digit PIN) */}
      <section className="rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-6 space-y-5">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-3">
            <KeyRound className="w-5 h-5 text-[#0D5C54] dark:text-[#1F9D8B]" />
            <div>
              <h3 className="font-bold text-base">
                {lang === 'ar' ? 'التحقق بخطوتين (Google Authenticator + PIN)' : 'Two-Step Verification (Google Authenticator & PIN)'}
              </h3>
              <p className="text-xs text-slate-500">
                {user.totp_enabled === 1 || user.two_fa_enabled === 1
                  ? lang === 'ar'
                    ? 'الحماية مفعّلة — يُطلب الرمز عند تسجيل الدخول من أي جهاز جديد'
                    : 'Protection active — required on every new device login'
                  : lang === 'ar'
                    ? 'غير مفعّل حالياً — يُنصح بتفعيل Google Authenticator أو رمز PIN لحماية حسابك'
                    : 'Currently disabled — enable Google Authenticator or 6-digit PIN'}
              </p>
            </div>
          </div>
          {(user.two_fa_enabled === 1 || user.totp_enabled === 1) && (
            <button
              type="button"
              onClick={onTriggerPeriodicPin}
              className="min-h-[40px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium"
            >
              {lang === 'ar' ? 'اختبار التحقق الدوري' : 'Test Periodic Check'}
            </button>
          )}
        </div>

        {/* Google Authenticator (TOTP) 2FA - Primary Card */}
        <div className="p-4 sm:p-5 rounded-2xl bg-[#0D5C54]/5 dark:bg-[#1F9D8B]/10 border border-[#0D5C54]/20 dark:border-[#1F9D8B]/25 space-y-4">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2.5">
              <QrCode className="w-5 h-5 text-[#0D5C54] dark:text-[#1F9D8B] shrink-0" />
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h4 className="font-bold text-sm text-slate-900 dark:text-white">
                    {lang === 'ar' ? 'التحقق بخطوتين عبر تطبيق Google Authenticator' : 'Google Authenticator (TOTP 2FA)'}
                  </h4>
                  <span
                    className={`px-2 py-0.5 rounded-md text-[11px] font-semibold ${
                      user.totp_enabled === 1
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                    }`}
                  >
                    {user.totp_enabled === 1
                      ? lang === 'ar'
                        ? 'مفعّل'
                        : 'Enabled'
                      : lang === 'ar'
                        ? 'غير مفعّل'
                        : 'Not enabled'}
                  </span>
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
                  {user.totp_enabled === 1
                    ? lang === 'ar'
                      ? 'حسابك محمي برموز Google Authenticator المتجددة كل 30 ثانية (يعمل بدون إنترنت أو SMS).'
                      : 'Protected with rotating 30-second Google Authenticator codes (works offline without SMS).'
                    : lang === 'ar'
                      ? 'مجاني ويعمل على نفس هاتف Android دون الحاجة لرسائل SMS مدفوعة.'
                      : 'Free, offline-capable 6-digit codes right on your Android phone.'}
                </p>
              </div>
            </div>
            {user.totp_enabled !== 1 && !totpSetup && (
              <button
                type="button"
                disabled={totpBusy}
                onClick={handleSetupTotp}
                className="min-h-[42px] px-4 rounded-xl bg-[#0D5C54] hover:bg-[#0A4A43] text-white text-xs font-semibold disabled:opacity-60"
              >
                {totpBusy ? '...' : lang === 'ar' ? 'تفعيل Google Authenticator' : 'Setup Google Authenticator'}
              </button>
            )}
          </div>

          {totpSetup && user.totp_enabled !== 1 && (
            <div className="p-4 rounded-xl bg-white dark:bg-[#0B1114] border border-slate-200 dark:border-slate-800 space-y-4">
              <div className="flex flex-col sm:flex-row items-center gap-4">
                <img
                  src={totpSetup.qrDataUrl}
                  alt="Google Authenticator QR"
                  className="w-40 h-40 rounded-xl bg-white p-2 border border-slate-200 shrink-0"
                />
                <div className="flex-1 space-y-2.5 w-full">
                  <div className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed space-y-1">
                    <p className="font-semibold text-slate-900 dark:text-white">
                      {lang === 'ar' ? 'خطوات الربط على نفس الهاتف:' : 'Steps on the same Android phone:'}
                    </p>
                    <p>
                      {lang === 'ar'
                        ? '1. اضغط "فتح في Google Authenticator" أو انسخ المفتاح السري وأدخله يدوياً داخل تطبيق Google Authenticator.'
                        : '1. Tap "Open in Google Authenticator" or copy the setup key into Google Authenticator manually.'}
                    </p>
                    <p>
                      {lang === 'ar'
                        ? '2. ارجع هنا وأدخل الرمز المكون من 6 أرقام الظاهر داخل تطبيق Google Authenticator ثم اضغط تأكيد.'
                        : '2. Return here, enter the 6-digit code shown in Google Authenticator, and tap Verify & Enable.'}
                    </p>
                  </div>
                  <div className="flex items-center gap-2" dir="ltr">
                    <code className="flex-1 px-3 py-2 rounded-lg bg-slate-100 dark:bg-[#121B20] border border-slate-200 dark:border-slate-700 text-xs font-mono-tabular break-all select-all">
                      {totpSetup.secretBase32}
                    </code>
                    <button
                      type="button"
                      onClick={() => {
                        if (navigator.clipboard?.writeText) {
                          navigator.clipboard
                            .writeText(totpSetup.secretBase32)
                            .then(() => notify(lang === 'ar' ? 'تم نسخ مفتاح Google Authenticator' : 'Key copied'))
                            .catch(() => notify(lang === 'ar' ? 'انسخ المفتاح يدوياً من المربع' : 'Copy manually from box', true));
                        }
                      }}
                      className="min-h-[38px] px-3 rounded-lg border border-slate-300 dark:border-slate-700 text-xs flex items-center gap-1 shrink-0"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      <span>{lang === 'ar' ? 'نسخ' : 'Copy'}</span>
                    </button>
                  </div>
                  <div className="flex items-center gap-3 flex-wrap">
                    <a
                      href={totpSetup.otpauthUri}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#0D5C54]/10 text-[#0D5C54] dark:bg-[#1F9D8B]/15 dark:text-[#1F9D8B] text-xs font-semibold hover:underline"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>{lang === 'ar' ? 'فتح مباشرة في تطبيق Google Authenticator' : 'Open in Google Authenticator App'}</span>
                    </a>
                    <button
                      type="button"
                      onClick={() => setTotpSetup(null)}
                      className="text-xs text-slate-500 hover:underline"
                    >
                      {dict.cancel}
                    </button>
                  </div>
                </div>
              </div>

              <form onSubmit={handleConfirmTotp} className="flex gap-2 flex-wrap">
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  required
                  value={totpConfirmCode}
                  onChange={(e) => setTotpConfirmCode(normalizeDigits(e.target.value).replace(/\D/g, '').slice(0, 6))}
                  placeholder={lang === 'ar' ? 'أدخل الرمز الظاهر في Google Authenticator (6 أرقام)' : 'Enter 6-digit code'}
                  dir="ltr"
                  className="flex-1 min-h-[42px] px-3 rounded-xl bg-slate-100 dark:bg-[#121B20] border border-slate-200 dark:border-slate-700 text-sm font-mono-tabular"
                />
                <button
                  type="submit"
                  disabled={totpBusy || totpConfirmCode.length !== 6}
                  className="min-h-[42px] px-5 rounded-xl bg-[#0D5C54] text-white text-xs font-semibold disabled:opacity-60"
                >
                  {lang === 'ar' ? 'تأكيد وتفعيل' : 'Verify & Enable'}
                </button>
              </form>
            </div>
          )}

          {user.totp_enabled === 1 && (
            <form onSubmit={handleDisableTotp} className="flex gap-2 flex-wrap">
              <input
                type="text"
                inputMode="numeric"
                maxLength={6}
                required
                value={totpDisableCode}
                onChange={(e) => setTotpDisableCode(normalizeDigits(e.target.value).replace(/\D/g, '').slice(0, 6))}
                placeholder={lang === 'ar' ? 'رمز Google Authenticator لتأكيد التعطيل' : '6-digit code to disable'}
                dir="ltr"
                className="flex-1 min-h-[42px] px-3 rounded-xl bg-white dark:bg-[#0B1114] border border-slate-200 dark:border-slate-700 text-sm font-mono-tabular"
              />
              <button
                type="submit"
                disabled={totpBusy || totpDisableCode.length !== 6}
                className="min-h-[42px] px-4 rounded-xl border border-red-300 dark:border-red-800 text-red-600 dark:text-red-400 text-xs font-semibold disabled:opacity-60"
              >
                {lang === 'ar' ? 'تعطيل Google Authenticator' : 'Disable Google 2FA'}
              </button>
            </form>
          )}
        </div>

        {/* 6-Digit Server PIN & Recovery Email */}
        <div className="pt-2 space-y-4">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h4 className="font-bold text-sm">
              {lang === 'ar' ? 'رمز PIN المستقل (6 أرقام) وبريد الاستعادة' : 'Independent 6-Digit PIN & Recovery Email'}
            </h4>
            <span
              className={`px-2 py-0.5 rounded-md text-[11px] font-semibold ${
                user.two_fa_enabled === 1
                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
              }`}
            >
              {user.two_fa_enabled === 1 ? (lang === 'ar' ? 'PIN مفعّل' : 'PIN Enabled') : lang === 'ar' ? 'PIN غير مفعّل' : 'PIN Disabled'}
            </span>
          </div>

          <div className="p-4 rounded-xl bg-slate-50 dark:bg-[#0B1114] border border-slate-200 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
            <strong className="block text-slate-900 dark:text-white mb-1">{dict.otpVs2faTitle}</strong>
            {dict.otpVs2faBody}
          </div>

          {!user.two_fa_enabled ? (
            <form onSubmit={handleEnable2FA} className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                required
                value={newPin}
                onChange={(e) => setNewPin(normalizeDigits(e.target.value).replace(/\D/g, '').slice(0, 6))}
                placeholder={lang === 'ar' ? 'رمز PIN (6 أرقام)' : '6-digit PIN'}
                dir="ltr"
                className="min-h-[44px] px-3.5 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm font-mono-tabular"
              />
              <input
                type="email"
                value={recEmailInput}
                onChange={(e) => setRecEmailInput(e.target.value)}
                placeholder={lang === 'ar' ? 'بريد استعادة اختياري' : 'Optional recovery email'}
                className="min-h-[44px] px-3.5 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm"
              />
              <button type="submit" className="sm:col-span-2 min-h-[44px] rounded-xl bg-[#0D5C54] text-white text-sm font-medium">
                {lang === 'ar' ? 'تفعيل رمز PIN (6 أرقام)' : 'Enable 6-Digit PIN'}
              </button>
            </form>
          ) : (
            <div className="space-y-4">
              <form onSubmit={handleChange2FA} className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <input
                  type="password"
                  maxLength={6}
                  required
                  value={currentPin}
                  onChange={(e) => setCurrentPin(normalizeDigits(e.target.value).replace(/\D/g, '').slice(0, 6))}
                  placeholder={lang === 'ar' ? 'PIN الحالي' : 'Current PIN'}
                  dir="ltr"
                  className="min-h-[44px] px-3.5 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm font-mono-tabular"
                />
                <input
                  type="password"
                  maxLength={6}
                  required
                  value={nextPin}
                  onChange={(e) => setNextPin(normalizeDigits(e.target.value).replace(/\D/g, '').slice(0, 6))}
                  placeholder={lang === 'ar' ? 'PIN الجديد' : 'New PIN'}
                  dir="ltr"
                  className="min-h-[44px] px-3.5 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm font-mono-tabular"
                />
                <div className="flex gap-2">
                  <button type="submit" className="flex-1 min-h-[44px] rounded-xl bg-[#0D5C54] text-white text-xs font-medium">
                    {lang === 'ar' ? 'تغيير PIN' : 'Change PIN'}
                  </button>
                  <button
                    type="button"
                    onClick={handleDisable2FA}
                    className="min-h-[44px] px-3 rounded-xl border border-red-300 dark:border-red-800 text-red-600 dark:text-red-400 text-xs font-medium"
                  >
                    {lang === 'ar' ? 'تعطيل' : 'Disable'}
                  </button>
                </div>
              </form>

              {/* Recovery Email Binding & Verification */}
              <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold flex items-center gap-1.5">
                    <Mail className="w-4 h-4" />
                    <span>{lang === 'ar' ? 'بريد الاستعادة الاحتياطي' : 'Recovery Email'}</span>
                  </span>
                  <span className={user.recovery_email_verified ? 'text-emerald-600' : 'text-amber-600'}>
                    {user.recovery_email_verified
                      ? lang === 'ar'
                        ? `موثق (${user.recovery_email})`
                        : `Verified (${user.recovery_email})`
                      : lang === 'ar'
                        ? 'غير موثق'
                        : 'Not verified'}
                  </span>
                </div>
                <div className="flex gap-2 flex-wrap">
                  <input
                    type="email"
                    value={recEmailInput}
                    onChange={(e) => setRecEmailInput(e.target.value)}
                    placeholder="name@example.com"
                    className="flex-1 min-h-[42px] px-3 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm"
                  />
                  <button
                    type="button"
                    onClick={handleRequestEmailVerify}
                    className="min-h-[42px] px-4 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-medium"
                  >
                    {lang === 'ar' ? 'إرسال رمز التوثيق' : 'Verify Email'}
                  </button>
                </div>
                {emailVerifyChallenge && (
                  <div className="space-y-2">
                    {sandboxEmailCode && (
                      <div className="text-xs text-amber-600 dark:text-amber-300 font-mono-tabular">
                        Sandbox Code: <strong>{sandboxEmailCode}</strong>
                      </div>
                    )}
                    <div className="flex gap-2">
                      <input
                        type="text"
                        maxLength={6}
                        value={emailVerifyCode}
                        onChange={(e) => setEmailVerifyCode(normalizeDigits(e.target.value).replace(/\D/g, '').slice(0, 6))}
                        placeholder={lang === 'ar' ? 'رمز التوثيق (6 أرقام)' : '6-digit code'}
                        className="flex-1 min-h-[42px] px-3 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm font-mono-tabular"
                      />
                      <button
                        type="button"
                        onClick={handleConfirmEmailVerify}
                        className="min-h-[42px] px-4 rounded-xl bg-[#0D5C54] text-white text-xs font-medium"
                      >
                        {dict.confirm}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* 3. Privacy, App Lock & Biometrics */}
      <section className="rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-6 space-y-5">
        <div className="flex items-center gap-2.5">
          <Shield className="w-5 h-5 text-[#0D5C54] dark:text-[#1F9D8B]" />
          <h3 className="font-bold text-base">{lang === 'ar' ? 'الخصوصية وقفل التطبيق' : 'Privacy & App Lock'}</h3>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {(
            [
              ['privacyAvatar', lang === 'ar' ? 'من يرى الصورة الشخصية' : 'Profile Photo', user.privacy_avatar],
              ['privacyStatus', lang === 'ar' ? 'من يرى النبذة والحالة' : 'Bio & Status', user.privacy_status],
              ['privacyLastSeen', lang === 'ar' ? 'من يرى آخر ظهور' : 'Last Seen', user.privacy_last_seen],
              ['privacyOnline', lang === 'ar' ? 'من يرى حالة الاتصال (متصل الآن)' : 'Who can see you are online', user.privacy_online || 'everyone'],
              ['privacyGroups', lang === 'ar' ? 'من يضيفني للمجموعات' : 'Group Invites', user.privacy_groups],
            ] as Array<[string, string, PrivacyLevel]>
          ).map(([field, label, val]) => (
            <div key={field}>
              <label className="block text-xs font-medium text-slate-500 mb-1">{label}</label>
              <select
                value={val}
                onChange={(e) => handlePatchPrivacy({ [field]: e.target.value })}
                className="w-full min-h-[42px] px-3 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm"
              >
                <option value="everyone">{lang === 'ar' ? 'الجميع' : 'Everyone'}</option>
                <option value="contacts">{lang === 'ar' ? 'جهات الاتصال فقط' : 'Contacts only'}</option>
                <option value="nobody">{lang === 'ar' ? 'لا أحد' : 'Nobody'}</option>
              </select>
            </div>
          ))}
        </div>

        <div className="space-y-2.5 pt-1">
          {([
            ['readReceiptsEnabled', lang === 'ar' ? 'إرسال تأكيدات القراءة' : 'Send read receipts', user.read_receipts_enabled !== 0, lang === 'ar' ? 'عند الإيقاف لن تصل علامة «مقروء» للآخرين، ولن ترى مقروءَ رسائلهم' : 'When off, others will not see your reads — and you will not see theirs'],
            ['typingVisibility', lang === 'ar' ? 'إظهار مؤشر «يكتب الآن»' : 'Show “typing…” indicator', user.typing_visibility !== 0, ''],
            ['voiceIndicatorEnabled', lang === 'ar' ? 'إظهار مؤشر «يسجّل صوتياً»' : 'Show “recording…” indicator', user.voice_indicator_enabled !== 0, ''],
          ] as Array<[string, string, boolean, string]>).map(([key, label, checked, hint]) => (
            <label key={key} className="flex items-center justify-between gap-3 text-sm py-1 cursor-pointer">
              <span>
                {label}
                {hint ? <span className="block text-[11px] text-slate-500 mt-0.5">{hint}</span> : null}
              </span>
              <input
                type="checkbox"
                checked={checked}
                onChange={(e) => handlePatchPrivacy({ [key]: e.target.checked })}
                className="w-4 h-4 accent-[#0D5C54] shrink-0"
              />
            </label>
          ))}
        </div>

        {/* App Lock & Biometrics */}
        <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold flex items-center gap-2">
              <Lock className="w-4 h-4" />
              <span>{lang === 'ar' ? 'قفل التطبيق وبصمة الجهاز' : 'App Lock & Device Biometrics'}</span>
            </span>
            {appLockEnabled && (
              <button
                type="button"
                onClick={() => onConfigureAppLock(null, null)}
                className="text-xs text-red-500 hover:underline"
              >
                {lang === 'ar' ? 'إلغاء القفل' : 'Disable Lock'}
              </button>
            )}
          </div>
          <form onSubmit={handleEnableAppLock} className="flex gap-2 flex-wrap">
            <input
              type="password"
              inputMode="numeric"
              maxLength={6}
              value={localLockPin}
              onChange={(e) => setLocalLockPin(normalizeDigits(e.target.value).replace(/\D/g, '').slice(0, 6))}
              placeholder={lang === 'ar' ? 'رمز قفل التطبيق (4-6 أرقام)' : 'App Lock PIN (4-6 digits)'}
              dir="ltr"
              className="flex-1 min-h-[42px] px-3 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm font-mono-tabular"
            />
            <button type="submit" className="min-h-[42px] px-4 rounded-xl bg-[#0D5C54] text-white text-xs font-medium">
              {appLockEnabled ? (lang === 'ar' ? 'تحديث القفل' : 'Update Lock') : lang === 'ar' ? 'تفعيل القفل' : 'Set Lock'}
            </button>
            <button
              type="button"
              onClick={handleEnrollBiometric}
              className="min-h-[42px] px-4 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-medium flex items-center gap-1.5"
            >
              <Fingerprint className="w-4 h-4 text-[#B48A3E]" />
              <span>{hasBiometricLock ? (lang === 'ar' ? 'البصمة مفعلة' : 'Biometrics Active') : lang === 'ar' ? 'ربط البصمة' : 'Link Biometrics'}</span>
            </button>
          </form>
        </div>

        {/* Blocked Users */}
        {blocks.length > 0 && (
          <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-2">
            <div className="text-xs font-semibold text-slate-500">
              {lang === 'ar' ? 'المستخدمون المحظورون' : 'Blocked Users'}
            </div>
            {blocks.map((b) => (
              <div key={b.id} className="flex items-center justify-between text-sm py-1">
                <span>{b.display_name}</span>
                <button
                  type="button"
                  onClick={async () => {
                    await apiRequest(`/api/users/${b.id}/block`, { method: 'DELETE' });
                    await loadSessionsAndBlocks();
                  }}
                  className="text-xs text-[#0D5C54] dark:text-[#1F9D8B] hover:underline"
                >
                  {dict.unblockUser}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 4. Linked Devices & Sessions */}
      <section className="rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-6 space-y-4">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2.5">
            <Laptop className="w-5 h-5 text-[#0D5C54] dark:text-[#1F9D8B]" />
            <h3 className="font-bold text-base">{lang === 'ar' ? 'الأجهزة والجلسات المسجلة' : 'Linked Devices & Sessions'}</h3>
          </div>
          <button
            type="button"
            onClick={handleLogoutOthers}
            className="min-h-[38px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium"
          >
            {lang === 'ar' ? 'إنهاء جميع الجلسات الأخرى' : 'Terminate Other Sessions'}
          </button>
        </div>

        <div className="rounded-xl bg-[#0D5C54]/5 dark:bg-[#1F9D8B]/10 border border-[#0D5C54]/15 dark:border-[#1F9D8B]/20 p-3.5 flex items-center justify-between gap-3 flex-wrap">
          <div className="min-w-0">
            <div className="text-sm font-semibold flex items-center gap-2">
              <QrCode className="w-4 h-4 text-[#0D5C54] dark:text-[#1F9D8B]" />
              <span>{lang === 'ar' ? 'ربط متصفح عبر QR' : 'Link a Browser via QR'}</span>
            </div>
            <div className="text-xs text-slate-500 mt-0.5 leading-relaxed">
              {lang === 'ar'
                ? 'امسح رمز QR الذي يظهر في متصفح الحاسوب لتسجيل الدخول هناك بحسابك نفسه بأمان ودون كلمة مرور.'
                : 'Scan the QR code shown in your computer browser to sign in there with your account, securely and without a password.'}
            </div>
          </div>
          <button
            type="button"
            onClick={() => setQrScannerOpen(true)}
            className="min-h-[42px] px-4 rounded-xl bg-[#0D5C54] hover:bg-[#0A4A43] text-white text-xs font-semibold shrink-0"
          >
            {lang === 'ar' ? 'مسح رمز QR' : 'Scan QR Code'}
          </button>
        </div>

        {qrScannerOpen && <QrScanner lang={lang} onClose={() => setQrScannerOpen(false)} notify={notify} />}

        <div className="divide-y divide-slate-100 dark:divide-slate-800">
          {sessions.map((s) => {
            const osLabel = friendlySessionOs(s);
            const SessionIcon = osLabel === 'Android' || osLabel === 'iOS' ? Smartphone : Monitor;
            const showOs = Boolean(osLabel) && osLabel !== s.device_name;
            return (
              <div key={s.id} className="py-3.5 flex items-center gap-3">
                <div className="w-11 h-11 rounded-2xl bg-[#0D5C54]/10 dark:bg-[#1F9D8B]/15 flex items-center justify-center shrink-0">
                  <SessionIcon className="w-5 h-5 text-[#0D5C54] dark:text-[#1F9D8B]" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold truncate">{s.device_name || osLabel}</span>
                    {s.isCurrent && (
                      <span className="shrink-0 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-600/10 text-emerald-700 dark:text-emerald-300 border border-emerald-600/25">
                        {lang === 'ar' ? 'الجهاز الحالي' : 'This device'}
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-slate-500 mt-0.5 truncate">
                    {showOs ? `${osLabel} · ` : ''}
                    {lang === 'ar' ? 'آخر ظهور' : 'Last active'}:{' '}
                    {new Date(s.last_active_at).toLocaleString(lang === 'ar' ? 'ar-SA' : 'en-US', {
                      dateStyle: 'medium',
                      timeStyle: 'short',
                    })}
                  </div>
                </div>
                {!s.isCurrent && (
                  <button
                    type="button"
                    onClick={() => handleRevokeSession(s.id)}
                    className="min-h-[38px] px-3 rounded-xl text-xs text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30 shrink-0"
                  >
                    {lang === 'ar' ? 'إنهاء' : 'Revoke'}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* 5. Change Phone Number */}
      <section className="rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-6 space-y-4">
        <div className="flex items-center gap-2.5">
          <Phone className="w-5 h-5 text-[#0D5C54] dark:text-[#1F9D8B]" />
          <h3 className="font-bold text-base">
            {user.phone.startsWith('google:')
              ? lang === 'ar'
                ? 'ربط رقم هاتف بالحساب'
                : 'Link Phone Number'
              : lang === 'ar'
                ? 'تعديل رقم الهاتف'
                : 'Change Phone Number'}
          </h3>
        </div>
        {!phoneChallengeId ? (
          <form onSubmit={handleRequestPhoneChange} className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <input
              type="tel"
              required
              value={newPhone}
              onChange={(e) => setNewPhone(normalizeDigits(e.target.value))}
              placeholder="+967771234567"
              dir="ltr"
              className="min-h-[42px] px-3 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm font-mono-tabular"
            />
            {(user.two_fa_enabled === 1 || user.totp_enabled === 1) && (
              <input
                type="password"
                maxLength={6}
                required
                value={phonePin}
                onChange={(e) => setPhonePin(normalizeDigits(e.target.value).replace(/\D/g, '').slice(0, 6))}
                placeholder={
                  user.two_fa_enabled === 1
                    ? lang === 'ar'
                      ? 'رمز PIN أو Google 2FA'
                      : 'PIN or Google 2FA code'
                    : lang === 'ar'
                      ? 'رمز Google Authenticator'
                      : 'Google Authenticator code'
                }
                dir="ltr"
                className="min-h-[42px] px-3 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm font-mono-tabular"
              />
            )}
            <button type="submit" className="min-h-[42px] px-4 rounded-xl bg-[#0D5C54] text-white text-xs font-medium">
              {lang === 'ar' ? 'إرسال رمز التحقق' : 'Send OTP'}
            </button>
          </form>
        ) : (
          <form onSubmit={handleConfirmPhoneChange} className="space-y-3">
            {sandboxPhoneOtp && (
              <div className="text-xs text-amber-600 dark:text-amber-300 font-mono-tabular">
                Sandbox OTP: <strong>{sandboxPhoneOtp}</strong>
              </div>
            )}
            <div className="flex gap-2">
              <input
                type="text"
                maxLength={6}
                required
                value={phoneOtp}
                onChange={(e) => setPhoneOtp(normalizeDigits(e.target.value).replace(/\D/g, '').slice(0, 6))}
                placeholder="OTP (6 digits)"
                className="flex-1 min-h-[42px] px-3 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm font-mono-tabular"
              />
              <button type="submit" className="min-h-[42px] px-5 rounded-xl bg-[#0D5C54] text-white text-xs font-medium">
                {dict.confirm}
              </button>
            </div>
          </form>
        )}
      </section>

      {/* 6. Language, Theme, Notifications & Storage */}
      <section className="rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-6 space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <button
            type="button"
            onClick={onToggleLang}
            className="min-h-[46px] px-4 rounded-xl border border-slate-200 dark:border-slate-700 flex items-center justify-between text-sm"
          >
            <span className="flex items-center gap-2">
              <Globe className="w-4 h-4 text-[#0D5C54]" />
              <span>{lang === 'ar' ? 'اللغة' : 'Language'}</span>
            </span>
            <span className="font-semibold">{lang === 'ar' ? 'العربية' : 'English'}</span>
          </button>
          <button
            type="button"
            onClick={onToggleTheme}
            className="min-h-[46px] px-4 rounded-xl border border-slate-200 dark:border-slate-700 flex items-center justify-between text-sm"
          >
            <span className="flex items-center gap-2">
              {theme === 'dark' ? <Moon className="w-4 h-4 text-[#D4AF63]" /> : <Sun className="w-4 h-4 text-amber-500" />}
              <span>{lang === 'ar' ? 'المظهر' : 'Theme'}</span>
            </span>
            <span className="font-semibold">{theme === 'dark' ? (lang === 'ar' ? 'الوضع الليلي' : 'Dark') : lang === 'ar' ? 'الوضع النهاري' : 'Light'}</span>
          </button>
        </div>

        <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
          <div className="text-sm font-semibold flex items-center gap-2">
            <Bell className="w-4 h-4 text-[#0D5C54]" />
            <span>{lang === 'ar' ? 'إدارة الإشعارات' : 'Notification Controls'}</span>
          </div>
          {(
            [
              ['notifMessages', lang === 'ar' ? 'إشعارات الرسائل' : 'Message Notifications', user.notif_messages === 1],
              ['notifGroups', lang === 'ar' ? 'إشعارات المجموعات' : 'Group Notifications', (user.notif_groups ?? 1) === 1],
              ['notifCalls', lang === 'ar' ? 'إشعارات المكالمات الواردة' : 'Incoming Call Alerts', user.notif_calls === 1],
              ['notifStatuses', lang === 'ar' ? 'إشعارات الحالات' : 'Status Updates', user.notif_statuses === 1],
            ] as Array<[string, string, boolean]>
          ).map(([key, label, checked]) => (
            <label key={key} className="flex items-center justify-between text-sm py-1 cursor-pointer">
              <span>{label}</span>
              <input
                type="checkbox"
                checked={checked}
                onChange={(e) => handlePatchPrivacy({ [key]: e.target.checked })}
                className="w-4 h-4 accent-[#0D5C54]"
              />
            </label>
          ))}
          {(
            <button
              type="button"
              onClick={() => {
                if (isNativeAndroidApp()) {
                  void initNativePush(() => {});
                  notify(lang === 'ar' ? 'طلبنا تفعيل إشعارات الهاتف. أكّد السماح إذا ظهرت نافذة النظام.' : 'Notification permission requested. Allow it in the system prompt.');
                } else if (typeof Notification !== 'undefined') {
                  Notification.requestPermission().then((perm) => {
                    if (perm === 'granted') {
                      notify(lang === 'ar' ? 'تم تفعيل إشعارات الجهاز' : 'Device notifications enabled');
                      void initWebPush();
                    } else notify(lang === 'ar' ? 'لم يسمح المتصفح بالإشعارات' : 'Notifications were not allowed', true);
                  }).catch(() => notify(lang === 'ar' ? 'تعذر طلب إذن الإشعارات' : 'Could not request notification permission', true));
                }
              }}
              className="mt-1 min-h-[38px] px-3 rounded-xl border border-[#0D5C54]/40 text-[#0D5C54] dark:text-[#1F9D8B] text-xs font-semibold hover:bg-[#0D5C54]/10 transition-colors"
            >
              {lang === 'ar' ? 'تفعيل / إعادة تفعيل إشعارات الهاتف' : 'Enable / Re-enable device notifications'}
            </button>
          )}
          <button type="button" onClick={() => playReceiveSound()} className="w-full min-h-[42px] rounded-xl bg-gradient-to-r from-[#0D5C54] to-[#168A78] text-white text-xs font-extrabold flex items-center justify-center gap-2 shadow-sm">
            <Bell className="w-4 h-4" />
            {lang === 'ar' ? 'تجربة نغمة إشعار الثريا' : 'Preview AL THURAYA notification tone'}
          </button>
          <label className="flex items-center justify-between text-sm py-1 cursor-pointer">
            <span>{lang === 'ar' ? 'صوت إرسال الرسائل' : 'Sent-message sound'}</span>
            <input
              type="checkbox"
              checked={soundSendOn}
              onChange={(e) => {
                setSoundSendOn(e.target.checked);
                setSoundPref('send', e.target.checked);
              }}
              className="w-4 h-4 accent-[#0D5C54]"
            />
          </label>
          <label className="flex items-center justify-between text-sm py-1 cursor-pointer">
            <span>{lang === 'ar' ? 'صوت استلام الرسائل' : 'Received-message sound'}</span>
            <input
              type="checkbox"
              checked={soundReceiveOn}
              onChange={(e) => {
                setSoundReceiveOn(e.target.checked);
                setSoundPref('receive', e.target.checked);
              }}
              className="w-4 h-4 accent-[#0D5C54]"
            />
          </label>
          {isNativeAndroidApp() && (
            <div className="space-y-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  nativeRequestIgnoreBatteryOptimizations();
                  window.setTimeout(() => setIgnoringBattery(nativeIsIgnoringBatteryOptimizations()), 900);
                }}
                className="w-full min-h-[38px] px-3 rounded-xl border border-[#0D5C54]/40 text-[#0D5C54] dark:text-[#1F9D8B] text-xs font-semibold hover:bg-[#0D5C54]/10 transition-colors"
              >
                {ignoringBattery
                  ? lang === 'ar'
                    ? 'إشعارات موثوقة مفعّلة (مستثنى من البطارية)'
                    : 'Reliable notifications on (battery exempt)'
                  : lang === 'ar'
                    ? 'تفعيل إشعارات موثوقة عند إغلاق التطبيق'
                    : 'Enable reliable notifications when app is closed'}
              </button>
              <button
                type="button"
                onClick={() => nativeOpenFullScreenIntentSettings()}
                className="w-full min-h-[38px] px-3 rounded-xl border border-[#0D5C54]/40 text-[#0D5C54] dark:text-[#1F9D8B] text-xs font-semibold hover:bg-[#0D5C54]/10 transition-colors"
              >
                {canFullScreenCall
                  ? lang === 'ar'
                    ? 'شاشة مكالمة كاملة مفعّلة'
                    : 'Full-screen call screen enabled'
                  : lang === 'ar'
                    ? 'تفعيل شاشة المكالمة فوق التطبيقات الأخرى'
                    : 'Enable full-screen incoming call display'}
              </button>
            </div>
          )}
        </div>

      </section>

      {isNativeAndroidApp() && (
        <section className="rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-6 space-y-4">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="min-w-0">
              <h3 className="font-bold text-base flex items-center gap-2">
                <RefreshCw className="w-4 h-4 text-[#0D5C54] dark:text-[#1F9D8B]" />
                <span>{lang === 'ar' ? 'نسخة التطبيق والتحديثات' : 'App Version & Updates'}</span>
              </h3>
              <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                {lang === 'ar'
                  ? 'يتحقق التطبيق تلقائياً عند فتحه من وجود نسخة أحدث، ويمكنك التحقق يدوياً الآن.'
                  : 'The app automatically checks for a newer version when opened. You can also check manually now.'}
                {installedAppVersionLabel && (
                  <>
                    {' '}
                    {lang === 'ar' ? 'النسخة المثبتة:' : 'Installed version:'}{' '}
                    <span className="font-mono-tabular font-semibold" dir="ltr">{installedAppVersionLabel}</span>
                  </>
                )}
              </p>
            </div>
            <button
              type="button"
              disabled={checkingAppUpdate}
              onClick={() => void handleCheckForUpdates()}
              className="min-h-[42px] px-4 rounded-xl bg-[#0D5C54] hover:bg-[#0A4A43] text-white text-xs font-semibold disabled:opacity-60 shrink-0"
            >
              {checkingAppUpdate ? '...' : lang === 'ar' ? 'التحقق من وجود تحديث' : 'Check for Update'}
            </button>
          </div>
        </section>
      )}

      {/* 6b. Local Storage (this device) */}
      <section className="rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-6 space-y-4">
        <div className="flex items-center gap-2.5">
          <Database className="w-5 h-5 text-[#0D5C54] dark:text-[#1F9D8B]" />
          <h3 className="font-bold text-base">{lang === 'ar' ? 'التخزين على هذا الجهاز' : 'Storage on this device'}</h3>
        </div>
        {storageStats ? (
          <div className="space-y-1.5 text-sm">
            <div className="flex items-center justify-between"><span className="text-slate-500">{lang === 'ar' ? 'قاعدة البيانات المحلية' : 'Local database'}</span><span className="font-medium">{storageStats.backend === 'sqlite' ? (lang === 'ar' ? 'SQLite على الجهاز' : 'On-device SQLite') : storageStats.backend === 'indexeddb' ? (lang === 'ar' ? 'IndexedDB في المتصفح' : 'Browser IndexedDB') : lang === 'ar' ? 'ذاكرة مؤقتة (غير دائمة)' : 'Temporary memory'}</span></div>
            <div className="flex items-center justify-between"><span className="text-slate-500">{lang === 'ar' ? 'الرسائل المحفوظة محلياً' : 'Messages stored locally'}</span><span className="font-medium">{storageStats.messages}</span></div>
            <div className="flex items-center justify-between"><span className="text-slate-500">{lang === 'ar' ? 'رسائل بانتظار الإرسال' : 'Messages waiting to send'}</span><span className="font-medium">{storageStats.outbox}</span></div>
            <div className="flex items-center justify-between"><span className="text-slate-500">{lang === 'ar' ? 'حجم قاعدة البيانات التقريبي' : 'Approx. database size'}</span><span className="font-medium">{fmtBytes(storageStats.approxBytes)}</span></div>
            <div className="flex items-center justify-between"><span className="text-slate-500">{lang === 'ar' ? 'وسائط محفوظة على الجهاز' : 'Media saved on device'}</span><span className="font-medium">{storageStats.mediaCount} · {fmtBytes(storageStats.mediaBytes)}</span></div>
          </div>
        ) : (
          <p className="text-sm text-slate-500">...</p>
        )}
        <div className="text-xs text-slate-500 space-y-1.5 leading-relaxed">
          <p>{lang === 'ar' ? 'القاعدة المحلية للعرض والمزامنة على هذا الجهاز فقط، وليست نسخة احتياطية. النسخ الاحتياطية الحقيقية على الخادم.' : 'The local database is for display/sync on this device only — it is not a backup. Real backups live on the server.'}</p>
          <p>{lang === 'ar' ? 'وسائط الخادم مؤقتة: تُحذف بعد تنزيل المستلم وتأكيده الحفظ على جهازه، أو بعد انتهاء مهلة الاحتفاظ إن لم ينزّلها أحد. في هذه المرحلة تبقى النصوص على الخادم.' : 'Server media is temporary: deleted after the recipient downloads it and confirms saving on their device, or after the retention period if nobody downloads it. In this phase message text remains on the server.'}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => void refreshStorageStats()} className="min-h-[40px] px-4 rounded-xl border border-[#0D5C54]/40 text-[#0D5C54] dark:text-[#1F9D8B] text-xs font-semibold hover:bg-[#0D5C54]/10 transition-colors">
            {lang === 'ar' ? 'تحديث الأرقام' : 'Refresh numbers'}
          </button>
          <button
            type="button"
            onClick={() => {
              void clearMediaCache().then(() => {
                void refreshStorageStats();
                notify(lang === 'ar' ? 'تم مسح كاش الوسائط المحلي — المحادثات والنصوص كما هي' : 'Local media cache cleared — chats untouched');
              });
            }}
            className="min-h-[40px] px-4 rounded-xl border border-red-300 dark:border-red-900 text-red-600 dark:text-red-400 text-xs font-semibold hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors"
          >
            {lang === 'ar' ? 'مسح كاش الوسائط فقط' : 'Clear media cache only'}
          </button>
        </div>
        <p className="text-[11px] text-slate-400">
          {lang === 'ar' ? 'مسح الكاش يحذف النسخ المحلية من الوسائط على هذا الجهاز فقط، ولا يحذف الرسائل أو المحادثات، ولا يؤثر في نسخ المستلمين.' : 'Clearing the cache removes local media copies on this device only; it does not delete messages or chats, nor recipients’ copies.'}
        </p>
      </section>

      {/* 7. Logout & Delete Account */}
      <section className="rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-6 flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={onLogout}
          className="min-h-[44px] px-5 rounded-xl border border-slate-300 dark:border-slate-700 text-sm font-medium flex items-center gap-2"
        >
          <LogOut className="w-4 h-4" />
          <span>{dict.logout}</span>
        </button>
        <button
          type="button"
          onClick={() => setDeleteConfirmOpen(true)}
          className="min-h-[44px] px-5 rounded-xl bg-red-600/10 text-red-600 dark:text-red-400 text-sm font-medium flex items-center gap-2"
        >
          <Trash2 className="w-4 h-4" />
          <span>{lang === 'ar' ? 'حذف الحساب نهائياً' : 'Delete Account'}</span>
        </button>
      </section>

      {deleteConfirmOpen && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <form
            onSubmit={handleDeleteAccount}
            className="w-full max-w-md rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-6 space-y-4"
          >
            <div className="flex items-center gap-3 text-red-600">
              <AlertTriangle className="w-6 h-6 shrink-0" />
              <h3 className="font-bold text-base">{lang === 'ar' ? 'تأكيد حذف الحساب' : 'Confirm Account Deletion'}</h3>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              {lang === 'ar'
                ? 'سيؤدي حذف الحساب إلى إزالة ملفك الشخصي، رسائلك، حالاتك، جلساتك، وإعدادات التحقق بخطوتين نهائياً ولا يمكن التراجع عن ذلك.'
                : 'Deleting your account permanently erases your profile, messages, statuses, sessions, and 2FA settings. This cannot be undone.'}
            </p>
            {(user.two_fa_enabled === 1 || user.totp_enabled === 1) && (
              <input
                type="password"
                maxLength={6}
                required
                value={deletePin}
                onChange={(e) => setDeletePin(normalizeDigits(e.target.value).replace(/\D/g, '').slice(0, 6))}
                placeholder={
                  user.two_fa_enabled === 1
                    ? lang === 'ar'
                      ? 'أدخل رمز PIN أو Google Authenticator للتأكيد'
                      : 'Enter PIN or Google 2FA code'
                    : lang === 'ar'
                      ? 'أدخل رمز Google Authenticator للتأكيد'
                      : 'Enter Google Authenticator code'
                }
                dir="ltr"
                className="w-full min-h-[44px] px-3 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm font-mono-tabular"
              />
            )}
            <div className="flex gap-2">
              <button type="submit" className="flex-1 min-h-[44px] rounded-xl bg-red-600 text-white text-sm font-semibold">
                {lang === 'ar' ? 'حذف الحساب الآن' : 'Delete Forever'}
              </button>
              <button
                type="button"
                onClick={() => setDeleteConfirmOpen(false)}
                className="min-h-[44px] px-4 rounded-xl border border-slate-200 dark:border-slate-700 text-sm"
              >
                {dict.cancel}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
