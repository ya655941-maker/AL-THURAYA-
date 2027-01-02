import { sendTwilioVerification } from './twilioVerify.ts';
import { sendSmsOtpRouted } from '../admin/sms.ts';

// Sandbox codes are returned to the caller only outside production, or when the
// owner explicitly opts in for a closed test server. Returning the code in
// production lets anyone sign in as any phone number, so it is off by default.
function sandboxCodesAllowed(): boolean {
  if (process.env.NODE_ENV !== 'production') return true;
  if (process.env.OTP_MODE?.trim().toLowerCase() === 'sandbox') return true;
  return process.env.THURAYA_ALLOW_SANDBOX_OTP?.trim().toLowerCase() === 'true';
}

// --- Infobip provider (alternative to Twilio) ---
// SMS is sent through Infobip's REST SMS API while the verification code itself
// stays in our database challenges (resend delays, attempt limits and expiry are
// enforced by the app, exactly like the Twilio path).
function infobipConfig(): { apiKey: string; baseUrl: string; smsFrom: string } | null {
  const apiKey = process.env.INFOBIP_API_KEY?.trim();
  if (!apiKey) return null;
  const baseUrl = (process.env.INFOBIP_BASE_URL?.trim() || 'https://api.infobip.com').replace(/\/+$/, '');
  const smsFrom = process.env.INFOBIP_SMS_FROM?.trim() || process.env.INFOBIP_FROM?.trim() || 'AL THURAYA';
  return { apiKey, baseUrl, smsFrom };
}

export function isInfobipSmsConfigured(): boolean {
  return Boolean(infobipConfig());
}

export function isInfobipVoiceConfigured(): boolean {
  return Boolean(infobipConfig() && process.env.INFOBIP_VOICE_FROM?.trim());
}

// --- SMS.to provider (budget aggregator with Yemen routes) ---
// Like Infobip, the code itself stays in our database challenges; SMS.to only
// delivers the text. Yemen Mobile and MTN need a registered sender ID
// (SMS_TO_SENDER_ID); other Yemeni networks replace it with a long code.
function smsToConfig(): { apiKey: string; baseUrl: string; senderId: string } | null {
  const apiKey = process.env.SMSTO_API_KEY?.trim() || process.env.SMS_TO_API_KEY?.trim();
  if (!apiKey) return null;
  const baseUrl = (process.env.SMS_TO_BASE_URL?.trim() || 'https://api.sms.to').replace(/\/+$/, '');
  const senderId = process.env.SMS_TO_SENDER_ID?.trim() || process.env.SMS_SENDER_ID?.trim() || 'AlThuraya';
  return { apiKey, baseUrl, senderId };
}

export function isSmsToConfigured(): boolean {
  return Boolean(smsToConfig());
}

// --- TextBee provider (SMS sent from an Android phone's SIM) ---
// The registered phone must stay online in the TextBee app. The code still
// lives in our database challenges; TextBee only delivers the text.
function textbeeConfig(): { apiKey: string; baseUrl: string; deviceId?: string } | null {
  const apiKey = process.env.TEXTBEE_API_KEY?.trim();
  if (!apiKey) return null;
  const baseUrl = (process.env.TEXTBEE_BASE_URL?.trim() || 'https://api.textbee.dev/api/v1').replace(/\/+$/, '');
  const deviceId = process.env.TEXTBEE_DEVICE_ID?.trim() || undefined;
  return { apiKey, baseUrl, deviceId };
}

export function isTextbeeConfigured(): boolean {
  return Boolean(textbeeConfig());
}

function infobipHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `App ${apiKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
}

export interface DeliveryResult {
  mode: 'twilio' | 'infobip' | 'smsto' | 'textbee' | 'resend' | 'sandbox';
  channel: 'sms' | 'voice' | 'email';
  delivered: boolean;
  sandboxCode?: string;
}

export async function sendSmsOtp(phone: string, code: string): Promise<DeliveryResult> {
  const routed = await sendSmsOtpRouted(phone, code).catch(() => null);
  if (routed) {
    if (routed.delivered) return { mode: 'textbee', channel: 'sms', delivered: true };
    throw new Error(routed.error || 'فشل إرسال رمز التحقق عبر أجهزة SMS المدارة');
  }
  const textbee = textbeeConfig();
  if (textbee) {
    const to = phone.startsWith('+') ? phone : `+${phone.replace(/\D/g, '')}`;
    const textbeeResp = await fetch(`${textbee.baseUrl}/gateway/send-sms`, {
      method: 'POST',
      headers: {
        'x-api-key': textbee.apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        recipients: [to],
        message: `رمز التحقق الخاص بك في تطبيق الثريا (AL THURAYA): ${code}\nصالح لمدة 5 دقائق. لا تشاركه مع أي شخص.`,
        ...(textbee.deviceId ? { deviceId: textbee.deviceId } : {}),
      }),
    });
    const textbeeData = (await textbeeResp.json().catch(() => null)) as {
      data?: { success?: boolean; smsBatchId?: string };
      message?: string;
    } | null;
    if (!textbeeResp.ok || textbeeData?.data?.success !== true || !textbeeData?.data?.smsBatchId) {
      const detail =
        textbeeResp.status === 401
          ? 'مفتاح TextBee غير صحيح على الخادم'
          : textbeeResp.status === 429
            ? 'تم تجاوز حدود خطة TextBee اليومية/الشهرية'
            : textbeeData?.message || 'استجابة غير متوقعة من TextBee';
      throw new Error(`فشل إرسال رسالة SMS عبر TextBee (${textbeeResp.status}): ${detail}`);
    }
    return { mode: 'textbee', channel: 'sms', delivered: true };
  }

  const smsTo = smsToConfig();
  if (smsTo) {
    const to = phone.startsWith('+') ? phone : `+${phone.replace(/\D/g, '')}`;
    const smsToResp = await fetch(`${smsTo.baseUrl}/sms/send`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${smsTo.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        to,
        sender_id: smsTo.senderId,
        message: `رمز التحقق الخاص بك في تطبيق الثريا (AL THURAYA): ${code}\nصالح لمدة 5 دقائق. لا تشاركه مع أي شخص.`,
      }),
    });
    const smsToData = (await smsToResp.json().catch(() => null)) as {
      success?: boolean;
      message_id?: string;
      message?: string;
    } | null;
    if (!smsToResp.ok || smsToData?.success !== true || !smsToData?.message_id) {
      throw new Error(`فشل إرسال رسالة SMS عبر SMS.to (${smsToResp.status}): ${smsToData?.message || 'استجابة غير متوقعة من SMS.to'}`);
    }
    return { mode: 'smsto', channel: 'sms', delivered: true };
  }

  const infobip = infobipConfig();
  if (infobip) {
    const to = phone.replace(/\D/g, '');
    const infobipResp = await fetch(`${infobip.baseUrl}/sms/2/text/advanced`, {
      method: 'POST',
      headers: infobipHeaders(infobip.apiKey),
      body: JSON.stringify({
        messages: [
          {
            destinations: [{ to }],
            from: infobip.smsFrom,
            text: `رمز التحقق الخاص بك في تطبيق الثريا (AL THURAYA): ${code}\nصالح لمدة 5 دقائق. لا تشاركه مع أي شخص.`,
          },
        ],
      }),
    });
    if (!infobipResp.ok) {
      const errText = await infobipResp.text();
      throw new Error(`فشل إرسال رسالة SMS عبر Infobip (${infobipResp.status}): ${errText}`);
    }
    const infobipData = (await infobipResp.json().catch(() => null)) as {
      messages?: Array<{ messageId?: string; status?: { groupId?: number; groupName?: string; description?: string } }>;
    } | null;
    const infobipFirst = infobipData?.messages?.[0];
    if (!infobipFirst?.messageId || infobipFirst.status?.groupId === 1 || infobipFirst.status?.groupName === 'REJECTED') {
      throw new Error(`فشل إرسال رسالة SMS عبر Infobip: ${infobipFirst?.status?.description || 'استجابة غير متوقعة من Infobip'}`);
    }
    return { mode: 'infobip', channel: 'sms', delivered: true };
  }

  const sid = process.env.TWILIO_ACCOUNT_SID?.trim();
  const token = process.env.TWILIO_AUTH_TOKEN?.trim();
  const from = process.env.TWILIO_PHONE_NUMBER?.trim();

  if (sid && token && from) {
    const body = new URLSearchParams({
      To: phone,
      From: from,
      Body: `رمز التحقق الخاص بك في تطبيق الثريا (AL THURAYA): ${code}\nصالح لمدة 5 دقائق. لا تشاركه مع أي شخص.`,
    });
    const auth = Buffer.from(`${sid}:${token}`).toString('base64');
    const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`فشل إرسال رسالة SMS عبر Twilio (${resp.status}): ${errText}`);
    }
    return { mode: 'twilio', channel: 'sms', delivered: true };
  }

  // Without an SMS provider the code is returned to the caller only when
  // sandboxCodesAllowed(); production servers need real Twilio credentials.
  if (!sandboxCodesAllowed()) {
    throw new Error('خدمة إرسال رمز التحقق غير مهيأة. اضبط بيانات Twilio Verify (TWILIO_VERIFY_SERVICE_SID) أو إعدادات TextBee (TEXTBEE_API_KEY) أو مفتاح SMS.to (SMSTO_API_KEY) أو مفاتيح Infobip/Twilio قبل تشغيل تسجيل الهاتف في الإنتاج.');
  }
  return {
    mode: 'sandbox',
    channel: 'sms',
    delivered: false,
    sandboxCode: code,
  };
}

export async function sendVerifyOtp(phone: string, channel: 'sms' | 'voice'): Promise<DeliveryResult> {
  const configured = process.env.OTP_CHANNEL?.trim().toLowerCase();
  const smsChannel = configured === 'call' || configured === 'whatsapp' || configured === 'sms' ? configured : 'sms';
  const twilioChannel = channel === 'voice' ? 'call' : smsChannel;
  await sendTwilioVerification(phone, twilioChannel);
  return { mode: 'twilio', channel, delivered: true };
}

export async function sendVoiceOtp(phone: string, code: string): Promise<DeliveryResult> {
  const sid = process.env.TWILIO_ACCOUNT_SID?.trim();
  const token = process.env.TWILIO_AUTH_TOKEN?.trim();
  const from = process.env.TWILIO_PHONE_NUMBER?.trim();
  const cleanDigits = code.replace(/\D/g, '').split('').join(', ');

  if (sid && token && from) {
    const twiml = `<Response><Pause length="1"/><Say language="en-US">Welcome to AL THURAYA. Your verification code is: ${cleanDigits}. I repeat, your verification code is: ${cleanDigits}.</Say></Response>`;
    const body = new URLSearchParams({
      To: phone,
      From: from,
      Twiml: twiml,
    });
    const auth = Buffer.from(`${sid}:${token}`).toString('base64');
    const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`فشل إجراء المكالمة الصوتية عبر Twilio (${resp.status}): ${errText}`);
    }
    return { mode: 'twilio', channel: 'voice', delivered: true };
  }

  const infobipVoice = infobipConfig();
  const infobipVoiceFrom = process.env.INFOBIP_VOICE_FROM?.trim();
  if (infobipVoice && infobipVoiceFrom) {
    const infobipResp = await fetch(`${infobipVoice.baseUrl}/tts/3/single`, {
      method: 'POST',
      headers: infobipHeaders(infobipVoice.apiKey),
      body: JSON.stringify({
        text: `Welcome to AL THURAYA. Your verification code is: ${cleanDigits}. I repeat, your verification code is: ${cleanDigits}.`,
        language: 'en',
        voice: { name: 'Joanna', gender: 'female' },
        from: infobipVoiceFrom,
        to: phone.replace(/\D/g, ''),
      }),
    });
    if (!infobipResp.ok) {
      const errText = await infobipResp.text();
      throw new Error(`فشل إجراء المكالمة الصوتية عبر Infobip (${infobipResp.status}): ${errText}`);
    }
    return { mode: 'infobip', channel: 'voice', delivered: true };
  }

  if (!sandboxCodesAllowed()) {
    throw new Error('خدمة المكالمة الصوتية غير مهيأة. اضبط بيانات Twilio أو INFOBIP_VOICE_FROM مع Infobip قبل تشغيل التحقق الصوتي في الإنتاج.');
  }
  return {
    mode: 'sandbox',
    channel: 'voice',
    delivered: false,
    sandboxCode: code,
  };
}

export async function sendRecoveryEmail(email: string, code: string, purpose: string): Promise<DeliveryResult> {
  const resendKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.EMAIL_FROM?.trim() || 'AL THURAYA <noreply@thuraya.app>';

  if (resendKey) {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [email],
        subject: 'AL THURAYA – رمز الاستعادة والتحقق',
        html: `<div dir="rtl" style="font-family:sans-serif;padding:24px;">
          <h2>تطبيق الثريا – AL THURAYA</h2>
          <p>رمز التحقق (${purpose}):</p>
          <p style="font-size:28px;font-weight:bold;letter-spacing:4px;color:#0D5C54;">${code}</p>
          <p>صالح لمدة 10 دقائق.</p>
        </div>`,
      }),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Resend Email failed (${resp.status}): ${errText}`);
    }
    return { mode: 'resend', channel: 'email', delivered: true };
  }

  if (!sandboxCodesAllowed()) {
    throw new Error('خدمة البريد غير مهيأة. اضبط RESEND_API_KEY وEMAIL_FROM قبل تشغيل استعادة الحساب في الإنتاج.');
  }
  return {
    mode: 'sandbox',
    channel: 'email',
    delivered: false,
    sandboxCode: code,
  };
}
