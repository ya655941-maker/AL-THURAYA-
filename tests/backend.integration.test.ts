import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createClient } from '@libsql/client';
import WebSocket from 'ws';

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

test('Turso, B2 uploads, OTP login, messaging, statuses, and WebSocket events work end to end', {
  timeout: 60_000,
}, async (t) => {
  const testDir = await mkdtemp(path.join(os.tmpdir(), 'thuraya-backend-'));
  t.after(() => rm(testDir, { recursive: true, force: true }));
  const databaseUrl = `file:${path.join(testDir, 'thuraya.db')}`;
  const migration = await readFile(new URL('../turso/migrations/0001_initial_schema.sql', import.meta.url), 'utf8');
  const database = createClient({ url: databaseUrl });
  await database.executeMultiple(migration);
  database.close();

  const storageRequests: string[] = [];
  const storedObjects = new Map<string, Buffer>();
  const storage = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    storageRequests.push(`${req.method} ${url.pathname}`);
    if (url.pathname.replace(/\/$/, '') === '/thuraya-test-bucket' && req.method === 'HEAD') {
      res.statusCode = 200;
      res.end();
      return;
    }
    if (url.pathname.startsWith('/thuraya-test-bucket/') && req.method === 'PUT') {
      const key = decodeURIComponent(url.pathname.slice('/thuraya-test-bucket/'.length));
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        storedObjects.set(key, Buffer.concat(chunks));
        res.statusCode = 200;
        res.setHeader('ETag', '"test-object"');
        res.end();
      });
      return;
    }
    if (url.pathname.startsWith('/thuraya-test-bucket/') && req.method === 'GET') {
      const key = decodeURIComponent(url.pathname.slice('/thuraya-test-bucket/'.length));
      const body = storedObjects.get(key);
      if (!body) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.end(body);
      return;
    }
    if (url.pathname.startsWith('/thuraya-test-bucket/') && req.method === 'DELETE') {
      res.statusCode = 204;
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end();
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
      TURSO_DATABASE_URL: databaseUrl,
      B2_KEY_ID: 'integration-test-key-id',
      B2_APPLICATION_KEY: 'integration-test-application-key',
      B2_BUCKET: 'thuraya-test-bucket',
      B2_REGION: 'us-west-004',
      B2_ENDPOINT: `http://127.0.0.1:${storageAddress.port}`,
      SESSION_SECRET: 'integration-test-session-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output: string[] = [];
  appProcess.stdout?.on('data', (chunk) => output.push(String(chunk)));
  appProcess.stderr?.on('data', (chunk) => output.push(String(chunk)));
  t.after(async () => {
    if (appProcess.exitCode === null) {
      appProcess.kill('SIGTERM');
      await Promise.race([once(appProcess, 'exit'), new Promise((resolve) => setTimeout(resolve, 3_000))]);
    }
    await new Promise<void>((resolve) => storage.close(() => resolve()));
  });

  const origin = `http://127.0.0.1:${port}`;
  let health: Response | undefined;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (appProcess.exitCode !== null) {
      assert.fail(`Server exited during startup: ${output.join('')} B2 requests: ${storageRequests.join(', ')}`);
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
  assert.equal(healthBody.database, 'turso-libsql');
  assert.equal(healthBody.attachments, 'backblaze-b2');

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
  assert.match(uploaded.url, /\/thuraya-test-bucket\/.*X-Amz-Signature=/);
  const downloadResponse = await fetch(uploaded.url);
  await assertStatus(downloadResponse);
  assert.equal(await downloadResponse.text(), 'private integration attachment');

  for (const [mime, filename] of [
    ['video/mp4', 'test.mp4'],
    ['audio/mpeg', 'test.mp3'],
    ['application/pdf', 'test.pdf'],
  ]) {
    const mediaForm = new FormData();
    mediaForm.append('file', new Blob(['media integration attachment'], { type: mime }), filename);
    const mediaUpload = await fetch(`${origin}/api/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${login.token}` },
      body: mediaForm,
    });
    await assertStatus(mediaUpload);
    const media = await mediaUpload.json() as { mime: string; storagePath: string; url: string };
    assert.equal(media.mime, mime);
    assert.ok(media.storagePath.startsWith(`${login.user.id}/`));
    assert.match(media.url, /X-Amz-Signature=/);
  }

  const messageResponse = await fetch(`${origin}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ type: 'image', mediaUrl: uploaded.storagePath, mediaName: 'test.jpg' }),
  });
  await assertStatus(messageResponse);
  const messageBody = await messageResponse.json() as { message: { mediaUrl: string } };
  assert.match(messageBody.message.mediaUrl, /\/thuraya-test-bucket\/.*X-Amz-Signature=/);
  const selfChatMessages = await fetch(`${origin}/api/chats/${chatId}/messages`, { headers: authHeaders });
  await assertStatus(selfChatMessages);
  const messageList = await selfChatMessages.json() as { messages: Array<{ type: string; mediaUrl: string }> };
  assert.equal(messageList.messages.length, 1);
  assert.equal(messageList.messages[0].type, 'image');
  assert.match(messageList.messages[0].mediaUrl, /X-Amz-Signature=/);

  const statusResponse = await fetch(`${origin}/api/statuses`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ type: 'image', mediaUrl: uploaded.storagePath }),
  });
  await assertStatus(statusResponse);
  const statusesResponse = await fetch(`${origin}/api/statuses`, { headers: authHeaders });
  assert.equal(statusesResponse.status, 200);
  const statuses = await statusesResponse.json() as { statuses: Array<{ mediaUrl: string }> };
  assert.match(statuses.statuses[0].mediaUrl, /X-Amz-Signature=/);

  const ticketResponse = await fetch(`${origin}/api/ws-ticket`, { method: 'POST', headers: authHeaders });
  assert.equal(ticketResponse.status, 200);
  const { ticket } = await ticketResponse.json() as { ticket: string };
  const firstSocket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(ticket)}`);
  await once(firstSocket, 'open');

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
  const searchResponse = await fetch(
    `${origin}/api/users/search?q=${encodeURIComponent(secondPhone.slice(-4))}`,
    { headers: authHeaders }
  );
  await assertStatus(searchResponse);
  const searchResults = await searchResponse.json() as { users: Array<{ id: string }> };
  assert.ok(searchResults.users.some((user) => user.id === secondLogin.user.id));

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

  const typingUpdate = waitForWsEvent(secondSocket, 'typing:start');
  firstSocket.send(JSON.stringify({ event: 'typing:start', payload: { chatId: peerChat.chatId } }));
  assert.equal((await typingUpdate).userId, login.user.id);

  const newMessageEvent = waitForWsEvent(secondSocket, 'message:new');
  const peerMessageResponse = await fetch(`${origin}/api/chats/${peerChat.chatId}/messages`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ type: 'text', content: 'hello from the integration test' }),
  });
  await assertStatus(peerMessageResponse);
  const peerMessage = await peerMessageResponse.json() as { message: { content: string } };
  assert.equal(peerMessage.message.content, 'hello from the integration test');
  assert.equal((await newMessageEvent).content, 'hello from the integration test');
  const searchedMessagesResponse = await fetch(
    `${origin}/api/chats/${peerChat.chatId}/messages?q=${encodeURIComponent('hello from')}`,
    { headers: authHeaders }
  );
  await assertStatus(searchedMessagesResponse);
  const searchedMessages = await searchedMessagesResponse.json() as { messages: Array<{ content: string }> };
  assert.equal(searchedMessages.messages[0]?.content, 'hello from the integration test');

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
