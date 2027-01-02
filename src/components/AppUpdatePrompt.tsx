import React, { useCallback, useEffect, useRef, useState } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import { Download, RefreshCw, X } from 'lucide-react';
import type { Language } from '../types';
import {
  APP_UPDATE_CHECK_EVENT,
  APP_UPDATE_SHOW_EVENT,
  checkForAndroidUpdate,
  dismissAppUpdate,
  isNativeAndroidApp,
  openAppUpdateDownload,
  type AppUpdateCheckResult,
} from '../utils/appUpdate';

interface AppUpdatePromptProps {
  lang: Language;
}

// Shown inside the installed Android app when /api/app/latest reports a build
// newer than the installed versionCode. Checks on launch, on resume, and when
// Settings asks for a manual re-check. Dismissed versions stay dismissed
// unless the release is mandatory.
export const AppUpdatePrompt: React.FC<AppUpdatePromptProps> = ({ lang }) => {
  const [result, setResult] = useState<AppUpdateCheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [opening, setOpening] = useState(false);
  const checkingRef = useRef(false);

  const runCheck = useCallback(async (force = false) => {
    if (checkingRef.current || !isNativeAndroidApp()) return;
    checkingRef.current = true;
    setChecking(true);
    try {
      const check = await checkForAndroidUpdate(force);
      if (check?.updateAvailable) setResult(check);
      else if (force) setResult(null);
    } catch {
      // Offline or server unreachable: fail silently, retry on next resume.
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void runCheck(false);

    const handleManualCheck = () => {
      void runCheck(true);
    };
    const handleShow = (event: Event) => {
      const detail = (event as CustomEvent<AppUpdateCheckResult>).detail;
      if (detail?.updateAvailable) setResult(detail);
    };
    window.addEventListener(APP_UPDATE_CHECK_EVENT, handleManualCheck);
    window.addEventListener(APP_UPDATE_SHOW_EVENT, handleShow);

    let listenerHandle: { remove: () => Promise<void> } | undefined;
    let cancelled = false;
    if (isNativeAndroidApp()) {
      CapacitorApp.addListener('appStateChange', ({ isActive }) => {
        if (isActive) void runCheck(false);
      })
        .then((handle) => {
          if (cancelled) void handle.remove();
          else listenerHandle = handle;
        })
        .catch(() => {});
    }

    return () => {
      cancelled = true;
      window.removeEventListener(APP_UPDATE_CHECK_EVENT, handleManualCheck);
      window.removeEventListener(APP_UPDATE_SHOW_EVENT, handleShow);
      void listenerHandle?.remove();
    };
  }, [runCheck]);

  if (!result) return null;
  const { installed, latest, mandatory } = result;
  const notes = lang === 'ar' ? latest.releaseNotes.ar : latest.releaseNotes.en;

  const handleLater = () => {
    dismissAppUpdate(latest.versionCode);
    setResult(null);
  };

  const handleUpdate = async () => {
    setOpening(true);
    try {
      await openAppUpdateDownload(latest);
    } finally {
      setOpening(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[110] bg-black/65 backdrop-blur-sm flex items-end sm:items-center justify-center p-4" role="dialog" aria-modal="true">
      <div className="w-full max-w-md rounded-3xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 shadow-2xl p-6 space-y-4 max-h-[92vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-12 h-12 rounded-2xl bg-[#0D5C54] text-white flex items-center justify-center shrink-0">
              <RefreshCw className={`w-6 h-6 ${checking ? 'animate-spin' : ''}`} />
            </div>
            <div className="min-w-0">
              <h3 className="font-bold text-base leading-snug">
                {lang === 'ar' ? 'يتوفر تحديث جديد للتطبيق' : 'A new app update is available'}
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                {lang === 'ar' ? 'النسخة الحالية' : 'Current version'}: <span className="font-mono-tabular" dir="ltr">{installed.versionName || installed.versionCode}</span>
                {' ← '}
                {lang === 'ar' ? 'الأحدث' : 'Latest'}: <span className="font-mono-tabular font-semibold text-[#0D5C54] dark:text-[#1F9D8B]" dir="ltr">{latest.versionName} ({latest.versionCode})</span>
              </p>
            </div>
          </div>
          {!mandatory && (
            <button
              type="button"
              onClick={handleLater}
              className="min-h-[40px] min-w-[40px] rounded-xl flex items-center justify-center hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
              aria-label={lang === 'ar' ? 'لاحقاً' : 'Later'}
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
          {mandatory
            ? lang === 'ar'
              ? 'هذه النسخة مطلوبة لمتابعة استخدام التطبيق بأمان. حدّث التطبيق الآن.'
              : 'This version is required to keep using the app securely. Please update now.'
            : lang === 'ar'
              ? 'ننصح بتحديث التطبيق للحصول على أحدث المزايا وإصلاحات الأمان.'
              : 'We recommend updating to get the latest features and security fixes.'}
        </p>

        {notes.length > 0 && (
          <ul className="rounded-2xl bg-slate-50 dark:bg-[#0B1114] border border-slate-200 dark:border-slate-800 p-4 space-y-1.5 text-sm text-slate-600 dark:text-slate-300 leading-relaxed list-disc ps-8">
            {notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        )}

        <button
          type="button"
          disabled={opening}
          onClick={() => void handleUpdate()}
          className="w-full min-h-[50px] rounded-xl bg-[#0D5C54] hover:bg-[#0A4A43] disabled:opacity-60 text-white font-semibold text-sm flex items-center justify-center gap-2"
        >
          <Download className="w-4 h-4" />
          <span>{opening ? (lang === 'ar' ? 'جارٍ الفتح...' : 'Opening...') : lang === 'ar' ? 'تحديث الآن' : 'Update Now'}</span>
        </button>
        {!mandatory && (
          <button
            type="button"
            onClick={handleLater}
            className="w-full min-h-[44px] rounded-xl border border-slate-300 dark:border-slate-700 text-sm font-medium"
          >
            {lang === 'ar' ? 'لاحقاً — تذكيري عند فتح التطبيق مجدداً' : 'Later — remind me next time'}
          </button>
        )}
      </div>
    </div>
  );
};
