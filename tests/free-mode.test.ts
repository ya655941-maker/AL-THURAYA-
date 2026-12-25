import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';

const PORT = 3400 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;

async function waitForHealth(child: ReturnType<typeof spawn>) {
  for (let i = 0; i < 80; i += 1) {
    if (child.exitCode !== null) throw new Error(`Server exited early with code ${child.exitCode}`);
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return (await res.json()) as Record<string, unknown>;
    } catch {
      // server still starting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Server did not become healthy');
}

async function jsonRequest(pathname: string, options: RequestInit & { token?: string } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(options.headers as Record<string, string> || {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const res = await fetch(`${BASE}${pathname}`, { ...options, headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${pathname} failed ${res.status}: ${JSON.stringify(body)}`);
  return body as Record<string, any>;
}

async function signup(phone: string, displayName: string) {
  const otp = await jsonRequest('/api/auth/request-otp', {
    method: 'POST',
    body: JSON.stringify({ phone, channel: 'sms' }),
  });
  assert.equal(otp.deliveryMode, 'sandbox');
  assert.match(String(otp.sandboxOtp), /^\d{6}$/);
  const verified = await jsonRequest('/api/auth/verify-otp', {
    method: 'POST',
    body: JSON.stringify({ challengeId: otp.challengeId, code: otp.sandboxOtp, displayName }),
  });
  return { token: verified.token as string, userId: verified.user.id as string };
}

test('free local mode: health, auth, chat, websocket message, signed attachment', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thuraya-free-'));
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR: dataDir,
      NODE_ENV: 'production',
      DATABASE_URL: '',
      SUPABASE_URL: '',
      SUPABASE_SERVICE_ROLE_KEY: '',
      SESSION_SECRET: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout?.on('data', (d) => { logs += d.toString(); });
  child.stderr?.on('data', (d) => { logs += d.toString(); });

  try {
    const health = await waitForHealth(child);
    assert.equal(health.ok, true);
    assert.equal(health.database, 'local-sqlite');
    assert.equal(health.mode, 'free-local');

    const alice = await signup('+967770000001', 'أليس');
    const bob = await signup('+967770000002', 'بوب');
    assert.ok(alice.token && alice.userId && bob.token && bob.userId);

    const chat = await jsonRequest('/api/chats/direct', {
      method: 'POST', token: alice.token, body: JSON.stringify({ targetUserId: bob.userId }),
    });
    assert.ok(chat.chatId);

    const ticket = await jsonRequest('/api/ws-ticket', { method: 'POST', token: bob.token, body: '{}' });
    const received = new Promise<Record<string, any>>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?ticket=${ticket.ticket}`);
      const timer = setTimeout(() => { ws.close(); reject(new Error('WebSocket timeout')); }, 10_000);
      ws.on('open', async () => {
        try {
          const sent = await jsonRequest(`/api/chats/${chat.chatId}/messages`, {
            method: 'POST', token: alice.token, body: JSON.stringify({ content: 'مرحبا من الثريا', type: 'text' }),
          });
          console.log('DEBUG_SENT', JSON.stringify(sent));
          assert.ok(sent.message?.id);
        } catch (error) {
          clearTimeout(timer);
          reject(error);
        }
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.event === 'message:new') {
          clearTimeout(timer);
          ws.close();
          resolve(msg);
        }
      });
      ws.on('error', (error) => { clearTimeout(timer); reject(error); });
    });
    const event = await received;
    assert.equal(event.event, 'message:new');
    assert.equal(event.payload.content, 'مرحبا من الثريا');
    assert.equal(event.payload.chatId, chat.chatId);

    const history = await jsonRequest(`/api/chats/${chat.chatId}/messages`, { token: bob.token });
    assert.ok(history.messages.some((m: any) => m.content === 'مرحبا من الثريا'));

    const form = new FormData();
    form.append('file', new Blob(['thuraya-private-file'], { type: 'text/plain' }), 'note.txt');
    const uploadRes = await fetch(`${BASE}/api/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${alice.token}` },
      body: form,
    });
    assert.equal(uploadRes.status, 200);
    const upload = await uploadRes.json() as Record<string, any>;
    assert.ok(upload.storagePath.startsWith(`${alice.userId}/`));
    const fileRes = await fetch(`${BASE}${upload.url}`);
    assert.equal(fileRes.status, 200);
    assert.equal(await fileRes.text(), 'thuraya-private-file');
    const forbidden = await fetch(`${BASE}${String(upload.url).replace(/sig=[^&]+/, 'sig=wrong')}`);
    assert.equal(forbidden.status, 403);

    const persistentDb = path.join(dataDir, 'thuraya.db');
    assert.ok(fs.existsSync(persistentDb));
    assert.ok(fs.statSync(persistentDb).size > 0);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n--- server logs ---\n${logs}`);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    child.kill('SIGKILL');
  }
});
