import React, { useState } from 'react';
import { KeyRound } from 'lucide-react';
import { apiRequest, normalizeDigits } from '../utils/api';
import type { Language } from '../types';

export const PeriodicPinModal: React.FC<{
  lang: Language;
  hasPin?: boolean;
  hasTotp?: boolean;
  onConfirmed: () => void;
  onLater: () => void;
}> = ({ lang, hasPin = true, hasTotp = false, onConfirmed, onLater }) => {
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      await apiRequest('/api/2fa/periodic-confirm', { method: 'POST', body: { pin } });
      onConfirmed();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const titleText =
    lang === 'ar'
      ? hasTotp && !hasPin
        ? 'تذكير دوري برمز Google Authenticator'
        : 'تذكير دوري بالتحقق بخطوتين'
      : hasTotp && !hasPin
        ? 'Periodic Google Authenticator Check'
        : 'Periodic 2FA Verification';

  const descText =
    lang === 'ar'
      ? hasPin && hasTotp
        ? 'أدخل رمز PIN (6 أرقام) أو رمز تطبيق Google Authenticator'
        : hasTotp
          ? 'أدخل الرمز المكون من 6 أرقام من تطبيق Google Authenticator'
          : 'لضمان عدم نسيان رمز التحقق بخطوتين'
      : hasPin && hasTotp
        ? 'Enter your 6-digit PIN or Google Authenticator code'
        : hasTotp
          ? 'Enter the 6-digit code from Google Authenticator'
          : 'Helps you remember your 6-digit 2FA PIN';

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-6 space-y-4 shadow-xl">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[#0D5C54]/10 text-[#0D5C54] dark:text-[#1F9D8B] flex items-center justify-center">
            <KeyRound className="w-5 h-5" />
          </div>
          <div>
            <h3 className="font-bold text-base text-slate-900 dark:text-white">{titleText}</h3>
            <p className="text-xs text-slate-500">{descText}</p>
          </div>
        </div>

        {error && <div className="text-xs text-red-500">{error}</div>}

        <form onSubmit={handleSubmit} className="space-y-3">
          <input
            type={hasTotp && !hasPin ? 'text' : 'password'}
            inputMode="numeric"
            maxLength={6}
            value={pin}
            onChange={(e) => setPin(normalizeDigits(e.target.value).replace(/\D/g, '').slice(0, 6))}
            placeholder="••••••"
            dir="ltr"
            className="w-full min-h-[48px] text-center text-xl tracking-[0.45em] font-mono-tabular rounded-xl bg-slate-50 dark:bg-[#0B1114] border border-slate-200 dark:border-slate-700"
          />
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={loading || pin.length !== 6}
              className="flex-1 min-h-[44px] rounded-xl bg-[#0D5C54] text-white text-sm font-medium disabled:opacity-50"
            >
              {lang === 'ar' ? 'تأكيد' : 'Confirm'}
            </button>
            <button
              type="button"
              onClick={onLater}
              className="min-h-[44px] px-4 rounded-xl border border-slate-200 dark:border-slate-700 text-sm"
            >
              {lang === 'ar' ? 'لاحقاً' : 'Later'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
