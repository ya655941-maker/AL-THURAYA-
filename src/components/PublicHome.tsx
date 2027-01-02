import React, { useEffect, useState } from 'react';
import {
  Download,
  Globe,
  MessageSquare,
  Monitor,
  Moon,
  PhoneCall,
  QrCode,
  ShieldCheck,
  Smartphone,
  Sun,
  Users,
  Video,
} from 'lucide-react';
import type { Language, ThemeMode } from '../types';
import { resolveApiUrl } from '../utils/api';
import { fetchLatestAppVersion, type LatestAppVersion } from '../utils/appUpdate';
import { AppLogo } from './BrandMark';

interface PublicHomeProps {
  lang: Language;
  theme: ThemeMode;
  hasSession: boolean;
  onToggleLang: () => void;
  onToggleTheme: () => void;
}

// Public website home page (browser visitors at "/"). The messenger itself
// lives on the separate /web page and requires QR linking from the phone app.
export const PublicHome: React.FC<PublicHomeProps> = ({ lang, theme, hasSession, onToggleLang, onToggleTheme }) => {
  const ar = lang === 'ar';
  const [latest, setLatest] = useState<LatestAppVersion | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchLatestAppVersion()
      .then((value) => {
        if (!cancelled && value.versionCode > 0) setLatest(value);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const apkUrl = latest ? resolveApiUrl(latest.apkUrl) : '/al-thuraya.apk';
  const webAppLabel = hasSession
    ? ar ? 'فتح تطبيق الويب' : 'Open the Web App'
    : ar ? 'تسجيل الدخول الآمن عبر QR' : 'Secure Sign-In via QR';

  const features = [
    {
      icon: MessageSquare,
      title: ar ? 'مراسلة فورية' : 'Instant messaging',
      text: ar
        ? 'محادثات فردية ومجموعات، وحالات تنتهي تلقائياً بعد 24 ساعة.'
        : 'One-to-one and group chats, plus statuses that expire after 24 hours.',
    },
    {
      icon: Video,
      title: ar ? 'مكالمات صوت ومرئية' : 'Voice & video calls',
      text: ar
        ? 'مكالمات صوتية ومرئية مباشرة بينك وبين جهات اتصالك، مع سجل مكالمات منظم وإشعارات فورية.'
        : 'Direct audio and video calls with your contacts, organized call history, and instant notifications.',
    },
    {
      icon: PhoneCall,
      title: ar ? 'دخول برقم الهاتف فقط' : 'Phone-number sign-in only',
      text: ar
        ? 'لا بريد إلكتروني ولا حسابات اجتماعية: رقمك ورمز SMS يثبتان ملكيتك، مع محاولتين فقط وقفل على الجهاز ضد الإساءة.'
        : 'No email or social accounts: your number and an SMS code prove ownership, with only 2 attempts and a per-device lock against abuse.',
    },
    {
      icon: QrCode,
      title: ar ? 'متصفح مرتبط بهاتفك' : 'Browser linked to your phone',
      text: ar
        ? 'نافذة المتصفح لا تعمل وحدها؛ سجّل دخولها من هاتفك عبر QR مثل WhatsApp Web، وألغِ ربطها في أي وقت.'
        : 'The browser never works standalone; link it from your phone via QR like WhatsApp Web, and unlink anytime.',
    },
    {
      icon: Users,
      title: ar ? 'أرقامك بأسماء جهاتك' : 'Numbers with your contact names',
      text: ar
        ? 'تظهر المحادثات برقم الهاتف، أو بالاسم المحفوظ لذلك الرقم في جهات اتصال هاتفك — خصوصيتك محفوظة على جهازك.'
        : 'Chats show the phone number, or the name saved for that number in your phone contacts — kept privately on your device.',
    },
    {
      icon: ShieldCheck,
      title: ar ? 'تحقق بخطوتين وقفل التطبيق' : 'Two-step verification & app lock',
      text: ar
        ? 'PIN مستقل وتطبيق مصادقة لحماية حسابك من أي جهاز جديد، إضافة إلى قفل بصمة/رمز لفتح التطبيق على هاتفك.'
        : 'Independent PIN and authenticator protection for every new-device login, plus a fingerprint/PIN app lock on your phone.',
    },
  ];

  const steps = [
    {
      title: ar ? '1 — ثبّت التطبيق على هاتفك' : '1 — Install the app on your phone',
      text: ar ? 'حمّل APK من البطاقة أعلاه وسجّل الدخول برقم هاتفك ورمز SMS.' : 'Download the APK above and sign in with your phone number and SMS code.',
    },
    {
      title: ar ? '2 — افتح صفحة المتصفح' : '2 — Open the browser page',
      text: ar ? 'انتقل إلى صفحة «استخدام التطبيق عبر المتصفح» وسيظهر رمز QR مؤقت.' : 'Go to the browser page and a temporary QR code will appear.',
    },
    {
      title: ar ? '3 — امسح وأكّد من الهاتف' : '3 — Scan and confirm on your phone',
      text: ar ? 'من التطبيق: الإعدادات ← الأجهزة والجلسات ← ربط متصفح عبر QR ثم امسح الرمز.' : 'In the app: Settings → Linked Devices → Link a Browser via QR, then scan the code.',
    },
  ];

  return (
    <div className="min-h-screen w-full bg-[#F6F8F8] dark:bg-[#0B1114] text-slate-900 dark:text-slate-100 flex flex-col">
      <header className="sticky top-0 z-40 border-b border-slate-200 dark:border-slate-800/80 bg-white/85 dark:bg-[#121B20]/85 backdrop-blur-md">
        <div className="w-full max-w-6xl mx-auto px-4 sm:px-6 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <AppLogo className="w-11 h-11 shrink-0" />
            <div className="min-w-0">
              <div className="font-bold text-lg leading-tight truncate">AL THURAYA <span className="text-[#B48A3E] text-sm font-semibold">الثريا</span></div>
              <div className="text-[11px] text-slate-500 truncate">{ar ? 'مراسلة آمنة برقم الهاتف' : 'Secure messaging by phone number'}</div>
            </div>
          </div>
          <nav className="hidden md:flex items-center gap-5 text-sm font-medium text-slate-600 dark:text-slate-300">
            <a href="#features" className="hover:text-[#0D5C54] dark:hover:text-[#1F9D8B]">{ar ? 'المزايا' : 'Features'}</a>
            <a href="#how" className="hover:text-[#0D5C54] dark:hover:text-[#1F9D8B]">{ar ? 'كيف يعمل؟' : 'How it works'}</a>
            <a href="#download" className="hover:text-[#0D5C54] dark:hover:text-[#1F9D8B]">{ar ? 'التحميل' : 'Download'}</a>
            <a href="/privacy.html" className="hover:text-[#0D5C54] dark:hover:text-[#1F9D8B]">{ar ? 'سياسة الخصوصية' : 'Privacy Policy'}</a>
          </nav>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onToggleLang}
              className="min-h-[44px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-sm font-medium flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <Globe className="w-4 h-4 text-[#0D5C54] dark:text-[#1F9D8B]" />
              <span>{ar ? 'EN' : 'عربي'}</span>
            </button>
            <button
              type="button"
              onClick={onToggleTheme}
              aria-label="Toggle theme"
              className="min-h-[44px] min-w-[44px] rounded-xl border border-slate-200 dark:border-slate-700 flex items-center justify-center hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              {theme === 'dark' ? <Sun className="w-4 h-4 text-slate-700" /> : <Moon className="w-4 h-4 text-slate-700" />}
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 w-full max-w-6xl mx-auto px-4 sm:px-6 py-10 sm:py-14 space-y-14">
        <section className="text-center space-y-4 max-w-3xl mx-auto">
          <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-[#0D5C54]/10 dark:bg-[#1F9D8B]/15 border border-[#0D5C54]/20 text-xs font-semibold text-[#0D5C54] dark:text-[#1F9D8B]">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>{ar ? 'التطبيق على هاتفك أولاً — المتصفح يرتبط به عبر QR' : 'Phone app first — the browser links to it via QR'}</span>
          </div>
          <h1 className="text-3xl sm:text-5xl font-extrabold leading-tight">
            {ar ? 'الثريا — مراسلة فورية آمنة برقم هاتفك فقط' : 'AL THURAYA — secure instant messaging with just your phone number'}
          </h1>
          <p className="text-base sm:text-lg text-slate-600 dark:text-slate-300 leading-relaxed">
            {ar
              ? 'تطبيق مراسلة ومكالمات عربي بالكامل، مصمم للهاتف: سجّل برقمك ورمز SMS، راسل أرقام جهات اتصالك بأسمائها المحفوظة على جهازك، واستخدم المتصفح لاحقاً بعد ربطه بأمان من هاتفك.'
              : 'A fully Arabic messaging and calling app designed for your phone: sign in with your number and an SMS code, chat with your contacts under the names saved on your device, and use the browser later after securely linking it from your phone.'}
          </p>
        </section>

        <section id="download" className="grid md:grid-cols-2 gap-5 scroll-mt-24">
          <article className="rounded-3xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-6 sm:p-7 shadow-sm flex flex-col gap-4">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-2xl bg-[#0D5C54] text-white flex items-center justify-center shrink-0">
                <Smartphone className="w-6 h-6" />
              </div>
              <div>
                <h2 className="font-bold text-lg leading-tight">{ar ? 'تحميل التطبيق إلى الهاتف' : 'Download the Phone App'}</h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  {ar ? 'Android APK — التثبيت المباشر' : 'Android APK — direct install'}
                  {latest?.versionName && (
                    <> · <span className="font-mono-tabular" dir="ltr">{latest.versionName} (build {latest.versionCode})</span></>
                  )}
                </p>
              </div>
            </div>
            <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
              {ar
                ? 'الطريقة الرسمية لاستخدام الثريا: ثبّت التطبيق على هاتف Android وسجّل الدخول برقم هاتفك. سيتحقق التطبيق نفسه من وجود تحديثات جديدة ويعرض تنبيهاً عند صدور نسخة أحدث.'
                : 'The official way to use AL THURAYA: install the app on your Android phone and sign in with your number. The app itself checks for newer releases and prompts you when an update is available.'}
            </p>
            <a
              href={apkUrl}
              download="al-thuraya.apk"
              className="mt-auto min-h-[52px] px-5 rounded-2xl bg-[#0D5C54] hover:bg-[#0A4A43] text-white font-semibold text-sm flex items-center justify-center gap-2"
            >
              <Download className="w-5 h-5" />
              <span>{ar ? 'تنزيل تطبيق Android (APK)' : 'Download Android App (APK)'}</span>
            </a>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              {ar
                ? 'عند التثبيت قد يطلب الهاتف السماح بـ«التثبيت من مصادر غير معروفة» لهذا الملف مرة واحدة.'
                : 'Your phone may ask once to allow installs from unknown sources for this file.'}
            </p>
          </article>

          <article className="rounded-3xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-6 sm:p-7 shadow-sm flex flex-col gap-4">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-2xl bg-[#B48A3E] text-white flex items-center justify-center shrink-0">
                <Monitor className="w-6 h-6" />
              </div>
              <div>
                <h2 className="font-bold text-lg leading-tight">{ar ? 'استخدام التطبيق عبر المتصفح' : 'Use the App in Your Browser'}</h2>
                <p className="text-xs text-slate-500 mt-0.5">{ar ? 'تسجيل الدخول الآمن عبر QR — من هاتفك' : 'Secure QR sign-in — from your phone'}</p>
              </div>
            </div>
            <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
              {ar
                ? 'صفحة المتصفح لا تُستخدم وحدها ولا تنشئ حسابات: تعرض رمز QR تمسحه بتطبيق الثريا في هاتفك لتسجيل الدخول هنا بحسابك نفسه، ويمكنك إلغاء ربط المتصفح من الإعدادات في أي وقت.'
                : 'The browser page never works standalone and cannot create accounts: it shows a QR code you scan with AL THURAYA on your phone to sign in here with the same account, and you can unlink the browser anytime in Settings.'}
            </p>
            <a
              href="/web"
              className="mt-auto min-h-[52px] px-5 rounded-2xl border-2 border-[#B48A3E] text-[#8F6A25] dark:text-[#F3D999] hover:bg-[#B48A3E]/10 font-semibold text-sm flex items-center justify-center gap-2"
            >
              <QrCode className="w-5 h-5" />
              <span>{webAppLabel}</span>
            </a>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              {ar
                ? 'تحتاج أولاً إلى حساب مسجل في تطبيق الهاتف برقم هاتفك.'
                : 'You first need an account registered in the phone app with your number.'}
            </p>
          </article>
        </section>

        <section id="features" className="space-y-6 scroll-mt-24">
          <div className="text-center space-y-2">
            <h2 className="text-2xl sm:text-3xl font-extrabold">{ar ? 'مواصفات التطبيق ومزاياه' : 'App features'}</h2>
            <p className="text-sm text-slate-500 max-w-2xl mx-auto leading-relaxed">
              {ar ? 'كل ما تحتاجه للتواصل اليومي، بهوية واحدة: رقم هاتفك.' : 'Everything you need for daily communication, with one identity: your phone number.'}
            </p>
          </div>
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {features.map((feature) => (
              <article key={feature.title} className="rounded-3xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-5 space-y-3">
                <div className="w-11 h-11 rounded-2xl bg-[#0D5C54]/10 dark:bg-[#1F9D8B]/15 text-[#0D5C54] dark:text-[#1F9D8B] flex items-center justify-center">
                  <feature.icon className="w-5 h-5" />
                </div>
                <h3 className="font-bold text-base">{feature.title}</h3>
                <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">{feature.text}</p>
              </article>
            ))}
          </div>
        </section>

        <section id="how" className="space-y-6 scroll-mt-24">
          <h2 className="text-2xl sm:text-3xl font-extrabold text-center">{ar ? 'كيف تصل من الهاتف إلى المتصفح؟' : 'How to go from phone to browser'}</h2>
          <div className="grid md:grid-cols-3 gap-4">
            {steps.map((step) => (
              <article key={step.title} className="rounded-3xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-5 space-y-2">
                <h3 className="font-bold text-base text-[#0D5C54] dark:text-[#1F9D8B]">{step.title}</h3>
                <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">{step.text}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="rounded-3xl bg-[#0D5C54] text-white p-6 sm:p-8 space-y-4">
          <div className="flex items-center gap-3">
            <ShieldCheck className="w-8 h-8 shrink-0" />
            <h2 className="text-xl sm:text-2xl font-extrabold">{ar ? 'خصوصيتك محمية بوضوح' : 'Your privacy, clearly protected'}</h2>
          </div>
          <p className="text-sm sm:text-base text-white/85 leading-relaxed max-w-3xl">
            {ar
              ? 'لا إعلانات ولا بيع بيانات. رسائلك تُحفظ على خوادمنا لتظهر على جميع أجهزتك، وأسماء جهات الاتصال المحلية لا تغادر هاتفك، وحذف الحساب من داخل التطبيق يزيل بياناتك نهائياً.'
              : 'No ads and no data selling. Your messages are stored on our servers so they appear on all your devices, local contact names never leave your phone, and deleting your account in the app permanently removes your data.'}
          </p>
          <div className="flex flex-wrap gap-3">
            <a href="/privacy.html" className="min-h-[48px] px-5 rounded-2xl bg-white text-[#0D5C54] font-semibold text-sm flex items-center justify-center gap-2">
              <ShieldCheck className="w-4 h-4" />
              <span>{ar ? 'قراءة سياسة الخصوصية' : 'Read the Privacy Policy'}</span>
            </a>
            <a href="/delete-account.html" className="min-h-[48px] px-5 rounded-2xl border border-white/50 text-white font-semibold text-sm flex items-center justify-center hover:bg-white/10">
              {ar ? 'حذف الحساب وبياناتك' : 'Delete your account & data'}
            </a>
          </div>
        </section>
      </main>

      <footer className="border-t border-slate-200 dark:border-slate-800">
        <div className="w-full max-w-6xl mx-auto px-4 sm:px-6 py-6 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-500">
          <span>© AL THURAYA — {ar ? 'جميع الحقوق محفوظة' : 'All rights reserved'}</span>
          <div className="flex flex-wrap items-center gap-4 font-medium">
            <a href={apkUrl} download="al-thuraya.apk" className="hover:text-[#0D5C54] dark:hover:text-[#1F9D8B]">{ar ? 'تحميل التطبيق' : 'Download App'}</a>
            <a href="/web" className="hover:text-[#0D5C54] dark:hover:text-[#1F9D8B]">{ar ? 'تطبيق الويب (QR)' : 'Web App (QR)'}</a>
            <a href="/privacy.html" className="hover:text-[#0D5C54] dark:hover:text-[#1F9D8B]">{ar ? 'سياسة الخصوصية' : 'Privacy Policy'}</a>
            <a href="/delete-account.html" className="hover:text-[#0D5C54] dark:hover:text-[#1F9D8B]">{ar ? 'حذف الحساب' : 'Delete Account'}</a>
          </div>
        </div>
      </footer>
    </div>
  );
};
