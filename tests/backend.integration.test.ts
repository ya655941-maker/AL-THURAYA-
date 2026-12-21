import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import WebSocket from 'ws';

const enabled = process.env.RUN_BACKEND_INTEGRATION === '1' && Boolean(process.env.TEST_DATABASE_URL);

async function assertStatus(response: Response, expectedStatus = 200): Promise<void> {
  if (response.status !== expectedStatus) {
    assert.fail(`Expected HTTP ${expectedStatus}, received ${response.status}: ${await response.text()}`);
  }
}

function waitForWsEvent(socket: WebSocket, event: string): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const handler = (data: WebSocket.RawData) => {
      const message = JSON.parse(String(data)) as { event?: string; payload?: Record<string, unknown> };
      if (message.event !== event) return;
      socket.off('message', handler);
      resolve(message.payload || {});
    };
    socket.on('message', handler);
  });
}

test('OTP auth, private upload, messaging, statuses, and WebSocket ticket work with PostgreSQL', {
  skip: !enabled,
  timeout: 60_000,
}, async (t) => {
  const storage = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && url.pathname === '/storage/v1/bucket/thuraya-attachments') {
      res.end(JSON.stringify({ id: 'thuraya-attachments', name: 'thuraya-attachments', public: false }));
      return;
    }
    if (req.method === 'POST' && url.pathname.includes('/object/sign/')) {
      const key = url.pathname.split('/object/sign/thuraya-attachments/')[1] || '';
      res.end(JSON.stringify({ signedURL: `/storage/v1/object/sign/thuraya-attachments/${key}?token=test` }));
      return;
    }
    if (req.method === 'POST' && url.pathname.includes('/object/thuraya-attachments/')) {
      res.end(JSON.stringify({ Key: url.pathname.split('/object/thuraya-attachments/')[1] || '' }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ message: 'not found' }));
  });
  storage.listen(0, '127.0.0.1');
  await once(storage, 'listening');
  const storageAddress = storage.address();
  assert.ok(storageAddress && typeof storageAddress !== 'string');

  const portServer = createServer();
  portServer.listen(0, '127.0.0.1');
  await once(portServer, 'listening');
  const address = portServer.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>((resolve) => portServer.close(() => resolve()));

  const appProcess: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(port),
      DATABASE_URL: process.env.TEST_DATABASE_URL,
      DATABASE_SSL: 'false',
      SUPABASE_URL: `http://127.0.0.1:${storageAddress.port}`,
      SUPABASE_SERVICE_ROLE_KEY: 'integration-test-only',
      SESSION_SECRET: 'integration-test-session-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output: string[] = [];
  appProcess.stdout?.on('data', (chunk) => output.push(String(chunk)));
  appProcess.stderr?.on('data', (chunk) => output.push(String(chunk)));
  t.after(async () => {
    appProcess.kill('SIGTERM');
    await Promise.race([once(appProcess, 'exit'), new Promise((resolve) => setTimeout(resolve, 3_000))]);
    await new Promise<void>((resolve) => storage.close(() => resolve()));
  });

  const origin = `http://127.0.0.1:${port}`;
  let health: Response | undefined;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (appProcess.exitCode !== null) {
      assert.fail(`Server exited during startup: ${output.join('')}`);
    }
    try {
      health = await fetch(`${origin}/api/health`);
      if (health.ok) break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  assert.equal(health?.status, 200, output.join(''));
  const healthBody = await health!.json() as Record<string, unknown>;
  assert.equal(healthBody.database, 'supabase-postgres');
  assert.equal(healthBody.attachments, 'supabase-private');

  const phone = `+9677${String(Date.now()).slice(-8)}`;
  const otpResponse = await fetch(`${origin}/api/auth/request-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone }),
  });
  await assertStatus(otpResponse);
  const otpBody = await otpResponse.json() as { challengeId: string; sandboxOtp: string };
  assert.match(otpBody.sandboxOtp, /^\d{6}$/);

  const loginResponse = await fetch(`${origin}/api/auth/verify-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challengeId: otpBody.challengeId, code: otpBody.sandboxOtp }),
  });
  await assertStatus(loginResponse);
  const login = await loginResponse.json() as { token: string; user: { id: string } };
  const authHeaders = { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' };

  const meResponse = await fetch(`${origin}/api/auth/me`, { headers: authHeaders });
  assert.equal(meResponse.status, 200);

  const chatResponse = await fetch(`${origin}/api/chats/direct`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ targetUserId: login.user.id }),
  });
  await assertStatus(chatResponse);
  const { chatId } = await chatResponse.json() as { chatId: string };

  const form = new FormData();
  form.append('file', new Blob(['private integration attachment'], { type: 'image/jpeg' }), 'test.jpg');
  const uploadResponse = await fetch(`${origin}/api/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${login.token}` },
    body: form,
  });
  await assertStatus(uploadResponse);
  const uploaded = await uploadResponse.json() as { storagePath: string; url: string };
  assert.ok(uploaded.storagePath.startsWith(`${login.user.id}/`));
  assert.match(uploaded.url, /\/storage\/v1\/object\/sign\//);

  const messageResponse = await fetch(`${origin}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ type: 'image', mediaUrl: uploaded.storagePath, mediaName: 'test.jpg' }),
  });
  await assertStatus(messageResponse);
  const messageBody = await messageResponse.json() as { message: { mediaUrl: string } };
  assert.match(messageBody.message.mediaUrl, /\/storage\/v1\/object\/sign\//);

  const statusResponse = await fetch(`${origin}/api/statuses`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ type: 'image', mediaUrl: uploaded.storagePath }),
  });
  await assertStatus(statusResponse);
  const statusesResponse = await fetch(`${origin}/api/statuses`, { headers: authHeaders });
  assert.equal(statusesResponse.status, 200);
  const statuses = await statusesResponse.json() as { statuses: Array<{ mediaUrl: string }> };
  assert.match(statuses.statuses[0].mediaUrl, /\/storage\/v1\/object\/sign\//);

  const ticketResponse = await fetch(`${origin}/api/ws-ticket`, { method: 'POST', headers: authHeaders });
  assert.equal(ticketResponse.status, 200);
  const { ticket } = await ticketResponse.json() as { ticket: string };
  const firstSocket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(ticket)}`);
  await once(firstSocket, 'open');
  firstSocket.send(JSON.stringify({ event: 'typing:start', payload: { chatId } }));

  const secondPhone = `+9677${String(Date.now() + 1).slice(-8)}`;
  const secondOtpResponse = await fetch(`${origin}/api/auth/request-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: secondPhone }),
  });
  await assertStatus(secondOtpResponse);
  const secondOtp = await secondOtpResponse.json() as { challengeId: string; sandboxOtp: string };
  const secondLoginResponse = await fetch(`${origin}/api/auth/verify-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challengeId: secondOtp.challengeId, code: secondOtp.sandboxOtp }),
  });
  await assertStatus(secondLoginResponse);
  const secondLogin = await secondLoginResponse.json() as { token: string; user: { id: string } };
  const secondAuthHeaders = { Authorization: `Bearer ${secondLogin.token}`, 'Content-Type': 'application/json' };
  const peerChatResponse = await fetch(`${origin}/api/chats/direct`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ targetUserId: secondLogin.user.id }),
  });
  await assertStatus(peerChatResponse);
  const peerChat = await peerChatResponse.json() as { chatId: string };

  const secondTicketResponse = await fetch(`${origin}/api/ws-ticket`, { method: 'POST', headers: secondAuthHeaders });
  await assertStatus(secondTicketResponse);
  const { ticket: secondTicket } = await secondTicketResponse.json() as { ticket: string };
  const secondSocket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(secondTicket)}`);
  await once(secondSocket, 'open');

  const createdCall = waitForWsEvent(firstSocket, 'call:created');
  const incomingCall = waitForWsEvent(secondSocket, 'call:incoming');
  firstSocket.send(JSON.stringify({
    event: 'call:invite',
    payload: { calleeId: secondLogin.user.id, callType: 'audio', chatId: peerChat.chatId },
  }));
  const created = await createdCall as { callId: string };
  const incoming = await incomingCall as { callId: string };
  assert.equal(incoming.callId, created.callId);

  const acceptedCall = waitForWsEvent(firstSocket, 'call:accept');
  secondSocket.send(JSON.stringify({
    event: 'call:accept',
    payload: { callId: incoming.callId, targetUserId: login.user.id },
  }));

  await acceptedCall;
  const endedCall = waitForWsEvent(secondSocket, 'call:end');
  firstSocket.send(JSON.stringify({
    event: 'call:end',
    payload: { callId: incoming.callId, targetUserId: secondLogin.user.id },
  }));
  await endedCall;

  const socketClosures = [once(firstSocket, 'close'), once(secondSocket, 'close')];
  firstSocket.close();
  secondSocket.close();
  await Promise.all(socketClosures);
});
