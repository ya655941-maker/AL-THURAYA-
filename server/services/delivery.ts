// Sandbox codes are returned to the caller only outside production, or when the
// owner explicitly opts in for a closed test server. Returning the code in
// production lets anyone sign in as any phone number, so it is off by default.
function sandboxCodesAllowed(): boolean {
  if (process.env.NODE_ENV !== 'production') return true;
  return process.env.THURAYA_ALLOW_SANDBOX_OTP?.trim().toLowerCase() === 'true';
}

export interface DeliveryResult {
  mode: 'textbee' | 'twilio' | 'resend' | 'sandbox';
  channel: 'sms' | 'voice' | 'email';
  delivered: boolean;
  sandboxCode?: string;
}

export async function sendSmsOtp(phone: string, code: string): Promise<DeliveryResult> {
  // Prefer TextBee so the production app no longer depends on a Twilio trial account.
  const textbeeKey = process.env.TEXTBEE_API_KEY?.trim();
  const textbeeDeviceId = process.env.TEXTBEE_DEVICE_ID?.trim();

  if (textbeeKey) {
    const payload: { recipients: string[]; message: string; deviceId?: string } = {
      recipients: [phone],
      message: `رمز التحقق الخاص بك في تطبيق الثريا (AL THURAYA): ${code}\nصالح لمدة 5 دقائق. لا تشاركه مع أي شخص.`,
    };
    if (textbeeDeviceId) payload.deviceId = textbeeDeviceId;

    const resp = await fetch('https://api.textbee.dev/api/v1/gateway/send-sms', {
      method: 'POST',
      headers: {
        'x-api-key': textbeeKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });
    if (!resp.ok) {
      const errText = (await resp.text()).slice(0, 500);
      throw new Error(`فشل إرسال رمز SMS عبر TextBee (${resp.status}): ${errText}`);
    }
    const result = await resp.json().catch(() => null) as { data?: { success?: boolean; message?: string } } | null;
    if (result?.data?.success === false) {
      throw new Error(result.data.message || 'رفض TextBee طلب إرسال رسالة التحقق.');
    }
    return { mode: 'textbee', channel: 'sms', delivered: true };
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

  if (!sandboxCodesAllowed()) {
    throw new Error('خدمة إرسال SMS غير مهيأة. اضبط TEXTBEE_API_KEY وTEXTBEE_DEVICE_ID على السيرفر، أو بيانات Twilio.');
  }
  return {
    mode: 'sandbox',
    channel: 'sms',
    delivered: false,
    sandboxCode: code,
  };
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

  if (!sandboxCodesAllowed()) {
    throw new Error('خدمة المكالمة الصوتية غير مهيأة. اضبط بيانات Twilio قبل تشغيل التحقق الصوتي في الإنتاج.');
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
