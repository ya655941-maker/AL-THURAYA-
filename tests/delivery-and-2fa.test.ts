import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendSmsOtp } from '../server/services/delivery.ts';
import { generateTotpAtCounter, generateTotpSecretBase32, verifyTotpCode } from '../server/crypto.ts';

test('Twilio SMS delivery uses configured credentials and sends the OTP to the requested number', async () => {
  const previous = {
    sid: process.env.TWILIO_ACCOUNT_SID,
    token: process.env.TWILIO_AUTH_TOKEN,
    from: process.env.TWILIO_PHONE_NUMBER,
    nodeEnv: process.env.NODE_ENV,
    fetch: globalThis.fetch,
  };
  let requestUrl = '';
  let requestInit: RequestInit | undefined;
  try {
    process.env.TWILIO_ACCOUNT_SID = 'AC_TEST_ACCOUNT';
    process.env.TWILIO_AUTH_TOKEN = 'test-auth-token';
    process.env.TWILIO_PHONE_NUMBER = '+15005550006';
    process.env.NODE_ENV = 'production';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requestUrl = String(input);
      requestInit = init;
      return new Response(JSON.stringify({ sid: 'SM_TEST_MESSAGE' }), { status: 201 });
    }) as typeof fetch;

    const result = await sendSmsOtp('+967771234567', '123456');
    assert.deepEqual(result, { mode: 'twilio', channel: 'sms', delivered: true });
    assert.equal(requestUrl, 'https://api.twilio.com/2010-04-01/Accounts/AC_TEST_ACCOUNT/Messages.json');
    assert.match(String((requestInit?.headers as Record<string, string>)?.Authorization), /^Basic /);
    const body = new URLSearchParams(String(requestInit?.body));
    assert.equal(body.get('To'), '+967771234567');
    assert.equal(body.get('From'), '+15005550006');
    assert.match(body.get('Body') || '', /123456/);
  } finally {
    if (previous.sid === undefined) delete process.env.TWILIO_ACCOUNT_SID; else process.env.TWILIO_ACCOUNT_SID = previous.sid;
    if (previous.token === undefined) delete process.env.TWILIO_AUTH_TOKEN; else process.env.TWILIO_AUTH_TOKEN = previous.token;
    if (previous.from === undefined) delete process.env.TWILIO_PHONE_NUMBER; else process.env.TWILIO_PHONE_NUMBER = previous.from;
    if (previous.nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.nodeEnv;
    globalThis.fetch = previous.fetch;
  }
});

test('Twilio rejection is surfaced and never falls back to a fake OTP in production', async () => {
  const previous = {
    sid: process.env.TWILIO_ACCOUNT_SID,
    token: process.env.TWILIO_AUTH_TOKEN,
    from: process.env.TWILIO_PHONE_NUMBER,
    nodeEnv: process.env.NODE_ENV,
    sandbox: process.env.THURAYA_ALLOW_SANDBOX_OTP,
    fetch: globalThis.fetch,
  };
  try {
    process.env.TWILIO_ACCOUNT_SID = 'AC_TEST_ACCOUNT';
    process.env.TWILIO_AUTH_TOKEN = 'test-auth-token';
    process.env.TWILIO_PHONE_NUMBER = '+15005550006';
    process.env.NODE_ENV = 'production';
    delete process.env.THURAYA_ALLOW_SANDBOX_OTP;
    globalThis.fetch = (async () => new Response('Rejected by test gateway', { status: 400 })) as typeof fetch;
    await assert.rejects(() => sendSmsOtp('+967771234567', '123456'), /فشل إرسال رسالة SMS عبر Twilio/);
  } finally {
    if (previous.sid === undefined) delete process.env.TWILIO_ACCOUNT_SID; else process.env.TWILIO_ACCOUNT_SID = previous.sid;
    if (previous.token === undefined) delete process.env.TWILIO_AUTH_TOKEN; else process.env.TWILIO_AUTH_TOKEN = previous.token;
    if (previous.from === undefined) delete process.env.TWILIO_PHONE_NUMBER; else process.env.TWILIO_PHONE_NUMBER = previous.from;
    if (previous.nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.nodeEnv;
    if (previous.sandbox === undefined) delete process.env.THURAYA_ALLOW_SANDBOX_OTP; else process.env.THURAYA_ALLOW_SANDBOX_OTP = previous.sandbox;
    globalThis.fetch = previous.fetch;
  }
});

test('Google Authenticator TOTP accepts the current six-digit code and rejects malformed codes', () => {
  const secret = generateTotpSecretBase32();
  const counter = Math.floor(Date.now() / 1000 / 30);
  const currentCode = generateTotpAtCounter(secret, counter);
  assert.equal(verifyTotpCode(secret, currentCode), true);
  assert.equal(verifyTotpCode(secret, '12AB56'), false);
  assert.equal(verifyTotpCode(secret, '12345'), false);
});
