// Twilio Verify integration: Twilio generates and delivers the OTP code
// (SMS by default; OTP_CHANNEL may be 'call' or 'whatsapp') and checks it via
// the Verify API. Our database still tracks the auth challenge (resend delay,
// attempt limits, expiry) exactly like the other providers.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Twilio = require('twilio');

export function isTwilioVerifyConfigured(): boolean {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID?.trim() &&
      process.env.TWILIO_AUTH_TOKEN?.trim() &&
      process.env.TWILIO_VERIFY_SERVICE_SID?.trim()
  );
}

// Normalize Yemeni/international numbers to E.164:
// 077xxxxxxx / 7xxxxxxxx / 9677xxxxxxxx / +9677xxxxxxxx -> +9677xxxxxxxx
export function formatE164(phone: string): string {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0')) digits = `967${digits.slice(1)}`;
  else if (digits.length === 9 && digits.startsWith('7')) digits = `967${digits}`;
  return `+${digits}`;
}

function twilioErrorMessage(err: unknown): string {
  const e = err as { code?: number | string; message?: string } | undefined;
  const code = Number(e?.code ?? 0);
  const known: Record<number, string> = {
    20003: 'بيانات اعتماد Twilio غير صحيحة على الخادم',
    20404: 'خدمة التحقق غير موجودة في حساب Twilio. تحقق من TWILIO_VERIFY_SERVICE_SID',
    21211: 'رقم الهاتف غير صحيح. تأكد من إدخال الرقم كاملاً بالصيغة الدولية',
    21408: 'إرسال الرسائل إلى هذا البلد غير مفعّل في حساب Twilio. فعّل إذن الإرسال إلى اليمن من لوحة تحكم Twilio',
    21608: 'رقم الهاتف غير موثّق في حساب Twilio التجريبي: الحسابات التجريبية لا تُرسل إلا إلى أرقام موثّقة. وثّق الرقم من لوحة Twilio أو رقِّ الحساب إلى مدفوع لإرسال لأي رقم',
    21610: 'هذا الرقم محظور من استلام الرسائل النصية',
    21614: 'هذا الرقم ليس رقم هاتف جوّال',
    60200: 'رمز التحقق غير صحيح',
    60202: 'تم تجاوز عدد المحاولات المسموح لهذا الرمز. اطلب رمزاً جديداً',
    60203: 'انتهت صلاحية رمز التحقق. اطلب رمزاً جديداً',
  };
  if (known[code]) return `${known[code]} (${code})`;
  const text = e?.message || 'خطأ غير معروف';
  return code ? `${text} (${code})` : text;
}

let client: any = null;

function getTwilioClient(): any {
  if (client) return client;
  const accountSid = process.env.TWILIO_ACCOUNT_SID?.trim() || '';
  const authToken = process.env.TWILIO_AUTH_TOKEN?.trim() || '';
  const baseUrl = (process.env.TWILIO_VERIFY_BASE_URL?.trim() || 'https://verify.twilio.com').replace(/\/+$/, '');
  client = new Twilio(accountSid, authToken, {
    httpClient: {
      async request(opts: any) {
        const url = new URL(opts.uri);
        if (baseUrl) {
          const base = new URL(baseUrl);
          url.protocol = base.protocol;
          url.host = base.host;
        }
        const headers: Record<string, string> = {
          ...(opts.headers || {}),
          'Content-Type': 'application/x-www-form-urlencoded',
        };
        const basicUser = opts.auth?.username || accountSid;
        const basicPass = opts.auth?.password || authToken;
        if (basicUser && basicPass) {
          headers.Authorization = `Basic ${Buffer.from(`${basicUser}:${basicPass}`).toString('base64')}`;
        }
        const body = opts.data ? new URLSearchParams(opts.data).toString() : undefined;
        const resp = await fetch(url.toString(), { method: opts.method, headers, body });
        const text = await resp.text();
        let parsed: unknown = text;
        try {
          parsed = JSON.parse(text);
        } catch {
          // Non-JSON response body: pass through as text.
        }
        return { statusCode: resp.status, body: parsed };
      },
    } as never,
  });
  return client;
}

export async function sendTwilioVerification(phone: string, channel: string): Promise<void> {
  const serviceSid = process.env.TWILIO_VERIFY_SERVICE_SID?.trim();
  if (!isTwilioVerifyConfigured() || !serviceSid) {
    throw new Error('خدمة Twilio Verify غير مهيأة على الخادم');
  }
  try {
    await getTwilioClient().verify.v2.services(serviceSid).verifications.create({
      to: formatE164(phone),
      channel: channel as 'sms' | 'call' | 'whatsapp',
    });
  } catch (err) {
    throw new Error(`فشل إرسال رمز التحقق عبر Twilio Verify: ${twilioErrorMessage(err)}`);
  }
}

export async function checkTwilioVerification(phone: string, code: string): Promise<boolean> {
  const serviceSid = process.env.TWILIO_VERIFY_SERVICE_SID?.trim();
  if (!isTwilioVerifyConfigured() || !serviceSid) {
    throw new Error('خدمة Twilio Verify غير مهيأة على الخادم');
  }
  try {
    const check = await getTwilioClient().verify.v2.services(serviceSid).verificationChecks.create({
      to: formatE164(phone),
      code,
    });
    return check.status === 'approved';
  } catch (err) {
    const twilioCode = Number((err as { code?: unknown })?.code ?? 0);
    if (twilioCode === 60200) return false;
    if (twilioCode === 60202) {
      throw new Error('تم تجاوز عدد المحاولات المسموح لهذا الرمز. اطلب رمزاً جديداً.');
    }
    if (twilioCode === 60203) {
      throw new Error('انتهت صلاحية رمز التحقق. اطلب رمزاً جديداً.');
    }
    throw new Error(`فشل التحقق من الرمز عبر Twilio Verify: ${twilioErrorMessage(err)}`);
  }
}
