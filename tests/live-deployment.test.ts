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

  const suffix = String(Date.now()).slice(-7);
  const alice = await signup(LIVE_URL, `+9677${suffix}1`, 'أليس');
  const bob = await signup(LIVE_URL, `+9677${suffix}2`, 'بوب');
  assert.ok(alice.token && alice.userId && bob.token && bob.userId);

  const chat = await jsonRequest(LIVE_URL, '/api/chats/direct', {
    method: 'POST', token: alice.token, body: JSON.stringify({ targetUserId: bob.userId }),
  });
  assert.ok(chat.chatId);

  const messageEvents: Record<string, any>[] = [];
  let ws: WebSocket | null = null;
  let sseAbort: AbortController | null = null;
  let transport: 'websocket' | 'sse' = 'websocket';
  const ticket = await jsonRequest(LIVE_URL, '/api/ws-ticket', { method: 'POST', token: bob.token, body: '{}' });
  const wsUrl = `${LIVE_URL.replace(/^http/, 'ws')}/ws?ticket=${encodeURIComponent(ticket.ticket)}`;
  try {
    const candidate = new WebSocket(wsUrl);
    ws = candidate;
    candidate.on('message', (raw) => {
      messageEvents.push(JSON.parse(raw.toString()));
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket handshake timeout')), 5000);
      candidate.once('open', () => { clearTimeout(timer); resolve(); });
      candidate.once('error', (err) => { clearTimeout(timer); reject(err); });
    });
  } catch (wsError) {
    console.warn(`WebSocket upgrade unavailable (${(wsError as Error).message}); testing SSE+HTTP realtime fallback`);
    ws?.close();
    ws = null;
    transport = 'sse';
    const sseTicket = await jsonRequest(LIVE_URL, '/api/ws-ticket', { method: 'POST', token: bob.token, body: '{}' });
    const controller = new AbortController();
    sseAbort = controller;
    const streamRes = await fetch(`${LIVE_URL}/api/realtime/stream?ticket=${encodeURIComponent(sseTicket.ticket)}`, {
      headers: { Accept: 'text/event-stream' },
      signal: controller.signal,
    });
    assert.equal(streamRes.status, 200);
    assert.match(String(streamRes.headers.get('content-type')), /text\/event-stream/);
    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary = buffer.indexOf('\n\n');
          while (boundary !== -1) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            for (const line of block.split('\n')) {
              if (!line.startsWith('data:')) continue;
              const raw = line.slice(5).trim();
              if (!raw) continue;
              try { messageEvents.push(JSON.parse(raw)); } catch { /* ignore keep-alive */ }
            }
            boundary = buffer.indexOf('\n\n');
          }
        }
      } catch {
        // aborted at end of test
      }
    })();
    await new Promise((r) => setTimeout(r, 300));
  }

  const content = `مرحبا من الثريا - تحقق حي ${suffix}`;
  const sent = await jsonRequest(LIVE_URL, `/api/chats/${chat.chatId}/messages`, {
    method: 'POST', token: alice.token, body: JSON.stringify({ content, type: 'text' }),
  });
  assert.ok(sent.message?.id);
  for (let i = 0; i < 80 && !messageEvents.some((m) => m.event === 'message:new'); i += 1) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const event = messageEvents.find((m) => m.event === 'message:new');
  assert.ok(event, `${transport} did not deliver message:new`);
  assert.equal(event.payload.content, content);
  assert.equal(event.payload.chatId, chat.chatId);

  if (transport === 'sse') {
    const ack = await jsonRequest(LIVE_URL, '/api/realtime/event', {
      method: 'POST', token: bob.token,
      body: JSON.stringify({ event: 'receipt:delivered', payload: { messageId: sent.message.id } }),
    });
    assert.equal(ack.ok, true);
  } else {
    const wsAck = new Promise<Record<string, any>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket receipt timeout')), 5000);
      ws!.once('message', (raw) => {
        const parsed = JSON.parse(raw.toString());
        if (parsed.event === 'receipt:delivered') { clearTimeout(timer); resolve(parsed); }
      });
    });
    ws!.send(JSON.stringify({ event: 'receipt:delivered', payload: { messageId: sent.message.id } }));
    await wsAck;
  }
  ws?.close();
  sseAbort?.abort();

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
