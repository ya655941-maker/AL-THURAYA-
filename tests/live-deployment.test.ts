import assert from 'node:assert/strict';
import test from 'node:test';
import WebSocket from 'ws';

const LIVE_URL = (process.env.LIVE_URL || '').replace(/\/+$/, '');

async function jsonRequest(base: string, pathname: string, options: RequestInit & { token?: string } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(options.headers as Record<string, string> || {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const res = await fetch(`${base}${pathname}`, { ...options, headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${pathname} failed ${res.status}: ${JSON.stringify(body)}`);
  return body as Record<string, any>;
}

async function signup(base: string, phone: string, displayName: string) {
  const otp = await jsonRequest(base, '/api/auth/request-otp', {
    method: 'POST',
    body: JSON.stringify({ phone, channel: 'sms' }),
  });
  assert.equal(otp.deliveryMode, 'sandbox');
  assert.match(String(otp.sandboxOtp), /^\d{6}$/);
  const verified = await jsonRequest(base, '/api/auth/verify-otp', {
    method: 'POST',
    body: JSON.stringify({ challengeId: otp.challengeId, code: otp.sandboxOtp, displayName }),
  });
  return { token: verified.token as string, userId: verified.user.id as string };
}

test('deployed Thuraya server: health, auth, chat, WebSocket message, history, signed attachment', { skip: !LIVE_URL }, async () => {
  const health = await jsonRequest(LIVE_URL, '/api/health');
  assert.equal(health.ok, true);
  assert.equal(health.database, 'local-sqlite');
  assert.equal(health.mode, 'free-local');

  const suffix = String(Date.now()).slice(-7) + String(Math.floor(Math.random() * 90) + 10);
  const alice = await signup(LIVE_URL, `+9677${suffix}1`, 'أليس');
  const bob = await signup(LIVE_URL, `+9677${suffix}2`, 'بوب');
  assert.ok(alice.token && alice.userId && bob.token && bob.userId);

  const chat = await jsonRequest(LIVE_URL, '/api/chats/direct', {
    method: 'POST', token: alice.token, body: JSON.stringify({ targetUserId: bob.userId }),
  });
  assert.ok(chat.chatId);

  const ticket = await jsonRequest(LIVE_URL, '/api/ws-ticket', { method: 'POST', token: bob.token, body: '{}' });
  const wsUrl = `${LIVE_URL.replace(/^http/, 'ws')}/ws?ticket=${encodeURIComponent(ticket.ticket)}`;
  const ws = new WebSocket(wsUrl);
  const messageEvents: Record<string, any>[] = [];
  ws.on('message', (raw) => {
    messageEvents.push(JSON.parse(raw.toString()));
  });
  await new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('error', reject);
  });

  const content = `مرحبا من الثريا - تحقق حي ${suffix}`;
  const sent = await jsonRequest(LIVE_URL, `/api/chats/${chat.chatId}/messages`, {
    method: 'POST', token: alice.token, body: JSON.stringify({ content, type: 'text' }),
  });
  assert.ok(sent.message?.id);
  for (let i = 0; i < 50 && !messageEvents.some((m) => m.event === 'message:new'); i += 1) {
    await new Promise((r) => setTimeout(r, 100));
  }
  ws.close();
  const event = messageEvents.find((m) => m.event === 'message:new');
  assert.ok(event, 'WebSocket did not deliver message:new');
  assert.equal(event.payload.content, content);
  assert.equal(event.payload.chatId, chat.chatId);

  const history = await jsonRequest(LIVE_URL, `/api/chats/${chat.chatId}/messages`, { token: bob.token });
  assert.ok(history.messages.some((m: any) => m.content === content));

  const form = new FormData();
  form.append('file', new Blob(['thuraya-live-attachment'], { type: 'text/plain' }), 'live.txt');
  const uploadRes = await fetch(`${LIVE_URL}/api/upload`, {
    method: 'POST', headers: { Authorization: `Bearer ${alice.token}` }, body: form,
  });
  assert.equal(uploadRes.status, 200);
  const upload = await uploadRes.json() as Record<string, any>;
  assert.ok(upload.storagePath.startsWith(`${alice.userId}/`));
  const fileRes = await fetch(`${LIVE_URL}${upload.url}`);
  assert.equal(fileRes.status, 200);
  assert.equal(await fileRes.text(), 'thuraya-live-attachment');
});
