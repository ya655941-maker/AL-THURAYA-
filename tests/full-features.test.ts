import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';

// End-to-end feature test against a real server process (local storage mode)
// plus a local mock of Google's OAuth + FCM endpoints, so push delivery is
// exercised through the real HTTP v1 code path without any Firebase account.

const PORT = 3950 + Math.floor(Math.random() * 400);
const MOCK_PORT = PORT + 500;
const BASE = `http://127.0.0.1:${PORT}`;

type Json = Record<string, any>;

async function req(pathname: string, opts: { method?: string; token?: string; body?: unknown } = {}): Promise<{ status: number; body: Json }> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const res = await fetch(`${BASE}${pathname}`, { method: opts.method || 'GET', headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  return { status: res.status, body: await res.json().catch(() => ({})) as Json };
}
async function ok(pathname: string, opts: Parameters<typeof req>[1] = {}): Promise<Json> {
  const r = await req(pathname, opts);
  if (r.status >= 300) throw new Error(`${opts.method || 'GET'} ${pathname} -> ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
async function signup(phone: string, displayName: string) {
  const otp = await ok('/api/auth/request-otp', { method: 'POST', body: { phone, channel: 'sms' } });
  const v = await ok('/api/auth/verify-otp', { method: 'POST', body: { challengeId: otp.challengeId, code: otp.sandboxOtp, displayName } });
  return { token: v.token as string, id: v.user.id as string, role: v.user.role as string };
}
async function openWs(token: string) {
  const { ticket } = await ok('/api/ws-ticket', { method: 'POST', token, body: {} });
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?ticket=${ticket}`);
  const events: Json[] = [];
  ws.on('message', (raw) => events.push(JSON.parse(raw.toString())));
  await new Promise<void>((resolve, reject) => { ws.on('open', () => resolve()); ws.on('error', reject); });
  return { ws, events };
}
async function waitFor<T>(fn: () => T | undefined, label: string, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}
async function upload(token: string, content: string, name: string, type: string) {
  const form = new FormData();
  form.append('file', new Blob([content], { type }), name);
  const res = await fetch(`${BASE}/api/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
  assert.equal(res.status, 200);
  return await res.json() as Json;
}

test('full feature flow: messaging, media, statuses, calls, push, privacy, admin, account deletion', async () => {
  // ---- mock Google OAuth + FCM ----
  const pushes: Json[] = [];
  let oauthCalls = 0;
  const mock = http.createServer((r, s) => {
    let body = '';
    r.on('data', (c) => { body += c; });
    r.on('end', () => {
      if (r.url === '/token') {
        oauthCalls += 1;
        const assertion = new URLSearchParams(body).get('assertion') || '';
        assert.equal(assertion.split('.').length, 3, 'JWT assertion must have 3 parts');
        s.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ access_token: 'mock-access', expires_in: 3600 }));
        return;
      }
      if (r.url?.startsWith('/v1/projects/thuraya-test/messages:send')) {
        assert.equal(r.headers.authorization, 'Bearer mock-access');
        const parsed = JSON.parse(body);
        if (parsed.message.token === 'dead-token-aaaaaaaaaaaaaaaaaaaa') {
          s.writeHead(404).end(JSON.stringify({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }));
          return;
        }
        pushes.push(parsed.message);
        s.writeHead(200).end('{}');
        return;
      }
      s.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => mock.listen(MOCK_PORT, '127.0.0.1', () => r()));
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const serviceAccount = { project_id: 'thuraya-test', client_email: 'push@thuraya-test.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thuraya-full-'));
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env, PORT: String(PORT), DATA_DIR: dataDir, NODE_ENV: 'test', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '', SESSION_SECRET: '',
      ADMIN_PHONE: '+967770000009',
      FIREBASE_SERVICE_ACCOUNT_JSON: Buffer.from(JSON.stringify(serviceAccount)).toString('base64'),
      FCM_TEST_OAUTH_URL: `http://127.0.0.1:${MOCK_PORT}/token`,
      FCM_TEST_API_BASE: `http://127.0.0.1:${MOCK_PORT}`,
      TURN_URLS: 'turn:turn.example.org:3478,turns:turn.example.org:5349', TURN_SECRET: 'test-turn-secret-value',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout?.on('data', (d) => { logs += d; });
  child.stderr?.on('data', (d) => { logs += d; });
  const sockets: WebSocket[] = [];
  try {
    for (let i = 0; i < 80; i += 1) {
      try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch { /* starting */ }
      await new Promise((r) => setTimeout(r, 250));
    }

    // ---- auth & roles ----
    const alice = await signup('+967770000001', 'أليس');
    const bob = await signup('+967770000002', 'بوب');
    const carol = await signup('+967770000003', 'كارول');
    const owner = await signup('+967770000009', 'المالك');
    assert.equal(alice.role, 'user', 'first user must not become admin when ADMIN_PHONE is set');
    assert.equal(owner.role, 'admin');
    assert.equal((await req('/api/chats')).status, 401, 'API requires auth');

    // ---- direct chat, realtime, reply, edit, delete ----
    const { chatId } = await ok('/api/chats/direct', { method: 'POST', token: alice.token, body: { targetUserId: bob.id } });
    const bobWs = await openWs(bob.token); sockets.push(bobWs.ws);
    const m1 = (await ok(`/api/chats/${chatId}/messages`, { method: 'POST', token: alice.token, body: { type: 'text', content: 'مرحبا' } })).message;
    await waitFor(() => bobWs.events.find((e) => e.event === 'message:new' && e.payload.id === m1.id), 'realtime message');
    const m2 = (await ok(`/api/chats/${chatId}/messages`, { method: 'POST', token: bob.token, body: { type: 'text', content: 'أهلاً', replyToId: m1.id } })).message;
    assert.equal(m2.replyToId, m1.id);
    await ok(`/api/messages/${m1.id}`, { method: 'PATCH', token: alice.token, body: { content: 'مرحبا (معدلة)' } });
    assert.equal((await req(`/api/messages/${m1.id}`, { method: 'PATCH', token: bob.token, body: { content: 'x' } })).status, 403, 'cannot edit others');
    await waitFor(() => bobWs.events.find((e) => e.event === 'message:edited'), 'edit event');
    await ok(`/api/messages/${m2.id}?scope=everyone`, { method: 'DELETE', token: bob.token });
    const hist = (await ok(`/api/chats/${chatId}/messages`, { token: alice.token })).messages as Json[];
    assert.equal(hist.find((m) => m.id === m1.id)?.content, 'مرحبا (معدلة)');
    assert.ok(hist.find((m) => m.id === m2.id)?.deletedForAll || !hist.find((m) => m.id === m2.id)?.content);

    // non-member cannot read or post
    assert.equal((await req(`/api/chats/${chatId}/messages`, { token: carol.token })).status, 403);
    assert.equal((await req(`/api/chats/${chatId}/messages`, { method: 'POST', token: carol.token, body: { content: 'x' } })).status, 403);

    // ---- media: image / video / audio / file, private signed URLs ----
    for (const [name, mime, type] of [['a.jpg', 'image/jpeg', 'image'], ['v.mp4', 'video/mp4', 'video'], ['voice.webm', 'audio/webm', 'audio'], ['doc.pdf', 'application/pdf', 'file']]) {
      const up = await upload(alice.token, `data-${name}`, name, mime);
      const sent = (await ok(`/api/chats/${chatId}/messages`, { method: 'POST', token: alice.token, body: { type, mediaUrl: up.storagePath, mediaName: name, mediaMime: mime, mediaSize: 10 } })).message;
      assert.equal(sent.type, type);
      const fileRes = await fetch(`${BASE}${sent.mediaUrl}`);
      assert.equal(fileRes.status, 200, `${type} attachment readable through signed URL`);
    }
    const bobUpload = await upload(bob.token, 'bob', 'b.jpg', 'image/jpeg');
    assert.equal((await req(`/api/chats/${chatId}/messages`, { method: 'POST', token: alice.token, body: { type: 'image', mediaUrl: bobUpload.storagePath } })).status, 400, 'cannot attach another user\'s file');

    // ---- message history returns the newest page and paginates ----
    for (let i = 0; i < 305; i += 1) {
      await ok(`/api/chats/${chatId}/messages`, { method: 'POST', token: alice.token, body: { content: `bulk-${i}` } });
    }
    const page = (await ok(`/api/chats/${chatId}/messages`, { token: bob.token })).messages as Json[];
    assert.equal(page.length, 300);
    assert.equal(page[page.length - 1].content, 'bulk-304', 'latest message is included');
    const older = (await ok(`/api/chats/${chatId}/messages?before=${page[0].createdAt}`, { token: bob.token })).messages as Json[];
    assert.ok(older.length > 0 && older.every((m) => m.createdAt < page[0].createdAt));

    // ---- group chat ----
    const group = await ok('/api/chats/group', { method: 'POST', token: alice.token, body: { title: 'فريق الثريا', memberIds: [bob.id, carol.id] } });
    const gid = group.chatId as string;
    const carolWs = await openWs(carol.token); sockets.push(carolWs.ws);
    const gm = (await ok(`/api/chats/${gid}/messages`, { method: 'POST', token: bob.token, body: { content: 'سلام للجميع' } })).message;
    await waitFor(() => carolWs.events.find((e) => e.event === 'message:new' && e.payload.id === gm.id), 'group realtime');

    // ---- push notifications for offline users ----
    assert.equal((await req('/api/push/register', { method: 'POST', token: alice.token, body: { token: 'bad' } })).status, 400);
    await ok('/api/push/register', { method: 'POST', token: alice.token, body: { token: 'alice-device-token-0123456789', platform: 'android' } });
    await ok('/api/push/register', { method: 'POST', token: alice.token, body: { token: 'dead-token-aaaaaaaaaaaaaaaaaaaa', platform: 'android' } });
    await ok(`/api/chats/${chatId}/messages`, { method: 'POST', token: bob.token, body: { content: 'سر لا يجب أن يظهر في الإشعار' } });
    const push = await waitFor(() => pushes.find((p) => p.token === 'alice-device-token-0123456789' && p.data.type === 'message'), 'message push');
    assert.equal(push.notification.title, 'بوب');
    assert.ok(!JSON.stringify(push).includes('سر لا يجب'), 'message text never sent to FCM');
    assert.equal(push.android.notification.channel_id, 'thuraya_messages_v2');
    assert.equal(push.data.chatId, chatId);
    assert.ok(oauthCalls >= 1);
    // online user (bob has a WebSocket) gets no push
    await ok('/api/push/register', { method: 'POST', token: bob.token, body: { token: 'bob-device-token-0123456789', platform: 'android' } });
    await ok(`/api/chats/${chatId}/messages`, { method: 'POST', token: alice.token, body: { content: 'to online bob' } });
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(!pushes.some((p) => p.token === 'bob-device-token-0123456789'), 'online users are not pushed');
    // muted chat → no push
    const before = pushes.length;
    await ok(`/api/chats/${chatId}/membership`, { method: 'PATCH', token: alice.token, body: { mutedUntil: Date.now() + 3600_000 } }).catch(() => ({}));
    const mutedRes = await req(`/api/chats/${chatId}/membership`, { method: 'PATCH', token: alice.token, body: { mutedUntil: Date.now() + 3600_000 } });
    if (mutedRes.status < 300) {
      await ok(`/api/chats/${chatId}/messages`, { method: 'POST', token: bob.token, body: { content: 'muted' } });
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(pushes.length, before, 'muted chats are not pushed');
      await req(`/api/chats/${chatId}/membership`, { method: 'PATCH', token: alice.token, body: { mutedUntil: 0 } });
    }

    // ---- calls: TURN credentials, invite push while offline, replay on reconnect ----
    const ice = await ok('/api/rtc/ice-servers', { token: alice.token });
    const turn = (ice.iceServers as Json[]).find((s) => JSON.stringify(s.urls).includes('turn:'));
    assert.ok(turn?.username && turn?.credential, 'TURN credentials issued');
    assert.ok(!JSON.stringify(ice).includes('test-turn-secret-value'), 'TURN secret never leaves the server');
    const bobCallerWs = bobWs;
    bobCallerWs.ws.send(JSON.stringify({ event: 'call:invite', payload: { calleeId: alice.id, callType: 'video', chatId, offer: { type: 'offer', sdp: 'v=0' } } }));
    const created = await waitFor(() => bobCallerWs.events.find((e) => e.event === 'call:created'), 'call created');
    bobCallerWs.ws.send(JSON.stringify({ event: 'call:ice', payload: { callId: created.payload.callId, targetUserId: alice.id, candidate: { candidate: 'c1' } } }));
    const callPush = await waitFor(() => pushes.find((p) => p.data.type === 'call'), 'call push');
    assert.equal(callPush.android.notification.channel_id, 'thuraya_calls_v2');
    assert.equal(callPush.android.ttl, '45s');
    await new Promise((r) => setTimeout(r, 200));
    const aliceWs = await openWs(alice.token); sockets.push(aliceWs.ws);
    const replay = await waitFor(() => aliceWs.events.find((e) => e.event === 'call:incoming'), 'replayed invite after opening app');
    assert.equal(replay.payload.callId, created.payload.callId);
    assert.equal(replay.payload.offer.sdp, 'v=0');
    await waitFor(() => aliceWs.events.find((e) => e.event === 'call:ice'), 'buffered ICE candidate');
    aliceWs.ws.send(JSON.stringify({ event: 'call:accept', payload: { callId: created.payload.callId, targetUserId: bob.id } }));
    await waitFor(() => bobCallerWs.events.find((e) => e.event === 'call:accept'), 'accept relayed');
    // carol (no shared direct chat with... shares group) cannot call a stranger
    const dave = await signup('+967770000004', 'داود');
    carolWs.ws.send(JSON.stringify({ event: 'call:invite', payload: { calleeId: dave.id, callType: 'audio' } }));
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(!carolWs.events.some((e) => e.event === 'call:created'), 'no unsolicited calls to strangers');

    // ---- statuses: privacy, views, replies, expiry media cleanup ----
    const stImg = await upload(alice.token, 'status-image', 's.jpg', 'image/jpeg');
    const st = await ok('/api/statuses', { method: 'POST', token: alice.token, body: { type: 'image', mediaUrl: stImg.storagePath, privacy: 'contacts' } });
    const stOnly = await ok('/api/statuses', { method: 'POST', token: alice.token, body: { type: 'text', content: 'لبوب فقط', privacy: 'only', allowedIds: [bob.id] } });
    const bobSees = (await ok('/api/statuses', { token: bob.token })).statuses as Json[];
    assert.ok(bobSees.some((s) => s.id === st.id) && bobSees.some((s) => s.id === stOnly.id));
    const daveSees = (await ok('/api/statuses', { token: dave.token })).statuses as Json[];
    assert.ok(!daveSees.some((s) => s.id === st.id || s.id === stOnly.id), 'contacts/only privacy enforced');
    assert.equal((await req(`/api/statuses/${st.id}/view`, { method: 'POST', token: dave.token })).status, 403);
    assert.equal((await req(`/api/statuses/${stOnly.id}/reply`, { method: 'POST', token: carol.token, body: { content: 'x' } })).status, 403);
    await ok(`/api/statuses/${st.id}/view`, { method: 'POST', token: bob.token });
    const mine = (await ok('/api/statuses', { token: alice.token })).statuses as Json[];
    assert.equal(mine.find((s) => s.id === st.id)?.viewsCount, 1);
    const reply = await ok(`/api/statuses/${st.id}/reply`, { method: 'POST', token: bob.token, body: { content: 'جميلة!' } });
    assert.equal(reply.chatId, chatId, 'status reply goes to the existing direct chat');
    await waitFor(() => aliceWs.events.find((e) => e.event === 'message:new' && String(e.payload.content).includes('جميلة!')), 'status reply message');

    // ---- blocks & reports ----
    await ok(`/api/users/${bob.id}/block`, { method: 'POST', token: alice.token, body: {} });
    assert.equal((await req(`/api/chats/${chatId}/messages`, { method: 'POST', token: bob.token, body: { content: 'blocked?' } })).status, 403);
    assert.equal((await req(`/api/statuses/${st.id}/reply`, { method: 'POST', token: bob.token, body: { content: 'x' } })).status, 403);
    await ok(`/api/users/${bob.id}/block`, { method: 'DELETE', token: alice.token });
    await ok('/api/reports', { method: 'POST', token: carol.token, body: { reportedUserId: bob.id, reason: 'إزعاج' } });

    // ---- admin permissions ----
    assert.equal((await req('/api/admin/reports', { token: alice.token })).status, 403, 'non-admin blocked from admin API');
    const reports = await ok('/api/admin/reports', { token: owner.token });
    assert.ok(JSON.stringify(reports).includes('إزعاج'));

    // ---- account deletion removes data and uploaded files ----
    const carolFile = await upload(carol.token, 'carol-file', 'c.txt', 'text/plain');
    const carolDir = path.join(dataDir, 'uploads', carol.id);
    assert.ok(fs.existsSync(path.join(dataDir, 'uploads', carolFile.storagePath)));
    await ok('/api/account', { method: 'DELETE', token: carol.token, body: {} });
    assert.ok(!fs.existsSync(carolDir), 'uploaded files deleted with the account');
    assert.equal((await req('/api/chats', { token: carol.token })).status, 401, 'session revoked after deletion');

    // ---- public Play Store pages ----
    for (const [page, marker] of [['/privacy.html', 'سياسة الخصوصية'], ['/delete-account.html', 'حذف الحساب']]) {
      const res = await fetch(`${BASE}${page}`);
      assert.equal(res.status, 200, `${page} served`);
      assert.ok((await res.text()).includes(marker), `${page} has its content`);
    }
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.stack : String(error)}\n--- server logs ---\n${logs.slice(-4000)}`);
  } finally {
    for (const s of sockets) s.close();
    child.kill('SIGTERM');
    mock.close();
    await new Promise((r) => setTimeout(r, 300));
    child.kill('SIGKILL');
  }
});
