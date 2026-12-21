import React, { useState } from 'react';
import { Fingerprint, Lock } from 'lucide-react';
import type { Language } from '../types';
import { AppLogo } from './BrandMark';

interface AppLockGateProps {
  lang: Language;
  expectedPinHash: string;
  biometricCredentialId: string | null;
  onUnlock: () => void;
}

export async function sha256Client(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export const AppLockGate: React.FC<AppLockGateProps> = ({
  lang,
  expectedPinHash,
  biometricCredentialId,
  onUnlock,
}) => {
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);

  const handlePinSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const h = await sha256Client(pin);
    if (h === expectedPinHash) {
      onUnlock();
    } else {
      setError(lang === 'ar' ? 'رمز قفل التطبيق غير صحيح' : 'Incorrect app lock PIN');
      setPin('');
    }
  };

  const handleBiometric = async () => {
    if (!biometricCredentialId || !window.PublicKeyCredential) return;
    try {
      setError(null);
      const rawId = Uint8Array.from(atob(biometricCredentialId), (c) => c.charCodeAt(0));
      await navigator.credentials.get({
        publicKey: {
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          allowCredentials: [{ id: rawId, type: 'public-key' }],
          userVerification: 'required',
          timeout: 60000,
        },
      });
      onUnlock();
    } catch {
      setError(lang === 'ar' ? 'تعذر التحقق بالبصمة، استخدم رمز القفل' : 'Biometric failed, use PIN');
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-[#0B1114] text-white flex items-center justify-center p-4">
      <div className="w-full max-w-sm rounded-3xl bg-[#121B20] border border-slate-800 p-7 text-center space-y-5">
        <div className="flex justify-center">
          <AppLogo className="w-16 h-16" />
        </div>
        <div>
          <h2 className="text-xl font-bold">{lang === 'ar' ? 'التطبيق مقفل' : 'AL THURAYA Locked'}</h2>
          <p className="text-xs text-slate-400 mt-1">
            {lang === 'ar' ? 'أدخل رمز قفل التطبيق للمتابعة' : 'Enter your app lock PIN to continue'}
          </p>
        </div>

        {error && <div className="text-xs text-red-400">{error}</div>}

        <form onSubmit={handlePinSubmit} className="space-y-4">
          <input
            type="password"
            inputMode="numeric"
            maxLength={6}
            value={pin}
            onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
            placeholder="••••"
            dir="ltr"
            className="w-full min-h-[50px] text-center text-2xl tracking-[0.45em] font-mono-tabular rounded-xl bg-[#0B1114] border border-slate-700 focus:outline-none focus:ring-2 focus:ring-[#1F9D8B]"
          />
          <button
            type="submit"
            className="w-full min-h-[46px] rounded-xl bg-[#0D5C54] hover:bg-[#0A4A43] font-semibold text-sm flex items-center justify-center gap-2"
          >
            <Lock className="w-4 h-4" />
            <span>{lang === 'ar' ? 'فتح القفل' : 'Unlock'}</span>
          </button>
        </form>

        {biometricCredentialId && (
          <button
            type="button"
            onClick={handleBiometric}
            className="w-full min-h-[44px] rounded-xl border border-slate-700 hover:bg-slate-800 text-sm flex items-center justify-center gap-2 text-[#F3D999]"
          >
            <Fingerprint className="w-4 h-4" />
            <span>{lang === 'ar' ? 'فتح ببصمة الجهاز' : 'Unlock with Biometrics'}</span>
          </button>
        )}
      </div>
    </div>
  );
};
