import React, { useState } from 'react';
import { Download, Smartphone } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';
import type { Language } from '../types';
import { resolveApiUrl } from '../utils/api';

export const BrandAvatar: React.FC<{
  src?: string;
  name: string;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  online?: boolean;
}> = ({ src, name, size = 'md', online }) => {
  const [failed, setFailed] = useState(false);
  const sizeClass =
    size === 'sm'
      ? 'w-9 h-9 text-xs'
      : size === 'lg'
        ? 'w-14 h-14 text-lg'
        : size === 'xl'
          ? 'w-20 h-20 text-2xl'
          : 'w-11 h-11 text-sm';

  const initials = (name || 'ث')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0])
    .join('')
    .toUpperCase();

  return (
    <div className={`relative shrink-0 ${sizeClass}`}>
      {src && !failed ? (
        <img
          src={resolveApiUrl(src)}
          alt={name}
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className="w-full h-full rounded-full object-cover border border-slate-200 dark:border-slate-700"
        />
      ) : (
        <div className="w-full h-full rounded-full bg-gradient-to-br from-[#0D5C54] to-[#083B36] text-[#F3D999] font-semibold flex items-center justify-center border border-[#0D5C54]/40">
          {initials}
        </div>
      )}
      {online && (
        <span
          aria-label="Online"
          className="absolute bottom-0 end-0 w-3 h-3 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-[#121B20]"
        />
      )}
    </div>
  );
};

export const AppLogo: React.FC<{ className?: string }> = ({ className = 'w-11 h-11' }) => {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <div className={`${className} rounded-2xl bg-[#0D5C54] flex items-center justify-center text-[#F3D999] font-bold`}>
        ث
      </div>
    );
  }
  return (
    <img
      src="/src/assets/images/thuraya_app_icon_1795733872029.jpg"
      alt="AL THURAYA"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={`${className} rounded-2xl object-cover shadow-sm border border-[#B48A3E]/30`}
    />
  );
};

export const PWAInstallButton: React.FC<{ lang: Language; compact?: boolean }> = ({ lang, compact }) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  if (isInstalled) return null;

  if (isInstallable) {
    return (
      <button
        type="button"
        onClick={install}
        className="min-h-[44px] px-4 py-2 rounded-xl bg-[#0D5C54] hover:bg-[#0A4A43] text-white text-sm font-medium flex items-center gap-2 transition-colors whitespace-nowrap shrink-0"
      >
        <Download className="w-4 h-4" />
        <span>{compact ? (lang === 'ar' ? 'تثبيت' : 'Install') : lang === 'ar' ? 'تثبيت التطبيق على الهاتف' : 'Install App'}</span>
      </button>
    );
  }

  if (isIOS) {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowIOSGuide(true)}
          className="min-h-[44px] px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 text-sm font-medium flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
        >
          <Smartphone className="w-4 h-4" />
          <span>{lang === 'ar' ? 'تثبيت على iPhone' : 'Install on iOS'}</span>
        </button>
        {showIOSGuide && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
            <div className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-6 shadow-xl">
              <h3 className="text-lg font-bold text-slate-900 dark:text-white">
                {lang === 'ar' ? 'تثبيت الثريا على iPhone' : 'Install AL THURAYA on iPhone'}
              </h3>
              <p className="mt-3 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                {lang === 'ar'
                  ? '1. اضغط على زر المشاركة (Share) في شريط Safari بالأسفل.\n2. اختر "إضافة إلى الشاشة الرئيسية" (Add to Home Screen).'
                  : '1. Tap the Share icon in Safari.\n2. Choose "Add to Home Screen".'}
              </p>
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className="mt-5 w-full min-h-[44px] rounded-xl bg-[#0D5C54] text-white text-sm font-medium"
              >
                {lang === 'ar' ? 'حسناً' : 'Close'}
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
};
