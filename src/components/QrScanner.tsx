import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { apiRequest } from '../utils/api';
import type { Language } from '../types';

interface QrScannerProps {
  lang: Language;
  onClose: () => void;
  notify: (msg: string, isError?: boolean) => void;
}

// Phone-side scanner for QR linked login: scan the code shown in a desktop
// browser, then confirm with the already-authenticated phone session.
// Manual token entry is always available as a camera fallback.
export const QrScanner: React.FC<QrScannerProps> = ({ lang, onClose, notify }) => {
  const scannerRef = useRef<{ stop: () => Promise<void> } | null>(null);
  const doneRef = useRef(false);
  const [manualToken, setManualToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState('');

  const confirmToken = async (raw: string) => {
    if (doneRef.current || busy) return;
    let token = String(raw || '').trim();
    try {
      const parsed = JSON.parse(token) as { token?: string; qrToken?: string };
      if (parsed && typeof parsed === 'object') token = String(parsed.token || parsed.qrToken || token).trim();
    } catch {
      // Raw token string.
    }
    if (!token) return;
    doneRef.current = true;
    setBusy(true);
    setErrorText('');
    try {
      await apiRequest('/api/auth/qr/confirm', { method: 'POST', body: { qrToken: token } });
      notify(lang === 'ar' ? 'تم ربط المتصفح بنجاح' : 'Browser linked successfully');
      onClose();
    } catch (err) {
      doneRef.current = false;
      setBusy(false);
      setErrorText((err as Error).message);
    }
  };

  useEffect(() => {
    let cancelled = false;
    let scanner: (typeof scannerRef)['current'] = null;
    (async () => {
      try {
        const { Html5Qrcode } = await import('html5-qrcode');
        if (cancelled) return;
        const instance = new Html5Qrcode('thuraya-qr-reader');
        scanner = instance as unknown as (typeof scannerRef)['current'];
        scannerRef.current = scanner;
        await instance.start(
          { facingMode: 'environment' },
          { fps: 10, qrbox: { width: 240, height: 240 } },
          (decoded: string) => {
            void confirmToken(decoded);
          },
          () => {
            // Per-frame scan errors are expected; ignore.
          }
        );
      } catch {
        if (!cancelled) {
          setErrorText(
            lang === 'ar'
              ? 'تعذّر فتح الكاميرا. اسمح بصلاحية الكاميرا أو استخدم إدخال الرمز يدوياً بالأسفل.'
              : 'Could not open the camera. Allow camera permission or use manual code entry below.'
          );
        }
      }
    })();
    return () => {
      cancelled = true;
      scanner
        ?.stop()
        .catch(() => {})
        .finally(() => {
          scannerRef.current = null;
        });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleClose = async () => {
    try {
      await scannerRef.current?.stop();
    } catch {
      // Scanner may already be stopped.
    }
    onClose();
  };

  return (
    <div className="fixed inset-0 z-[80] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4" role="dialog" aria-modal="true">
      <div className="w-full max-w-md rounded-3xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-5 space-y-4 max-h-[92vh] overflow-y-auto shadow-2xl">
        <div className="flex items-center justify-between">
          <h3 className="font-bold text-base">
            {lang === 'ar' ? 'ربط متصفح عبر QR' : 'Link Browser via QR'}
          </h3>
          <button type="button" onClick={() => void handleClose()} className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800" aria-label={lang === 'ar' ? 'إغلاق' : 'Close'}>
            <X className="w-5 h-5" />
          </button>
        </div>
        <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed">
          {lang === 'ar'
            ? 'وجّه الكاميرا نحو رمز QR الذي يظهر في متصفح الحاسوب، وسيتم تسجيل الدخول هناك بحسابك فوراً دون كلمة مرور.'
            : 'Point the camera at the QR code shown in your computer browser to sign in there instantly, no password needed.'}
        </p>
        <div id="thuraya-qr-reader" className="w-full overflow-hidden rounded-2xl bg-black min-h-[260px]" />
        {errorText && (
          <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 text-red-700 dark:text-red-300 text-sm">
            {errorText}
          </div>
        )}
        <div className="space-y-2">
          <label className="block text-xs font-medium text-slate-500 dark:text-slate-400">
            {lang === 'ar' ? 'أو الصق رمز الربط يدوياً' : 'Or paste the linking code manually'}
          </label>
          <div className="flex gap-2">
            <input
              type="text"
              value={manualToken}
              onChange={(e) => setManualToken(e.target.value)}
              placeholder="thuraya qr token"
              dir="ltr"
              className="flex-1 min-w-0 min-h-[44px] px-3 rounded-xl bg-slate-50 dark:bg-[#0B1114] border border-slate-200 dark:border-slate-700 text-xs font-mono-tabular"
            />
            <button
              type="button"
              disabled={busy || !manualToken.trim()}
              onClick={() => void confirmToken(manualToken)}
              className="min-h-[44px] px-4 rounded-xl bg-[#0D5C54] text-white text-sm font-semibold disabled:opacity-60 shrink-0"
            >
              {lang === 'ar' ? 'تأكيد الربط' : 'Confirm'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
