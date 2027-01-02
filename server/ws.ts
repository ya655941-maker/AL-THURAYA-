import type { Server as HttpServer, IncomingMessage } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { db, hasSharedChat, isBlockedBetween } from './db.ts';
import { generateId, generateToken, sha256Hex } from './crypto.ts';
import { sendPushInBackground } from './push.ts';

interface AuthedSocket extends WebSocket {
  userId?: string;
  sessionId?: string;
  isAlive?: boolean;
}

export interface RealtimeStreamClient {
  userId: string;
  sessionId: string;
  send: (serialized: string) => void;
  close: () => void;
}

const userSockets = new Map<string, Set<AuthedSocket>>();
const userStreams = new Map<string, Set<RealtimeStreamClient>>();
const wsTickets = new Map<string, { userId: string; sessionId: string; expiresAt: number }>();
// Ringing calls kept briefly so a callee who opens the app from a push
// notification still receives the invite (single server instance).
const RING_TIMEOUT_MS = 45_000;
const pendingCalls = new Map<string, { calleeId: string; expiresAt: number; payload: Record<string, unknown>; ice: unknown[] }>();

function replayPendingCalls(userId: string, send: (serialized: string) => void): void {
  const now = Date.now();
  for (const [callId, pending] of pendingCalls) {
    if (pending.expiresAt <= now) {
      pendingCalls.delete(callId);
      continue;
    }
    if (pending.calleeId !== userId) continue;
    send(JSON.stringify({ event: 'call:incoming', payload: pending.payload }));
    for (const ice of pending.ice) send(JSON.stringify({ event: 'call:ice', payload: ice }));
  }
}

export function cancelPendingCall(callId: string): void {
  pendingCalls.delete(callId);
}

export function getPendingCallForUser(
  userId: string
): { payload: Record<string, unknown>; ice: unknown[] } | null {
  const now = Date.now();
  for (const [callId, pending] of pendingCalls) {
    if (pending.expiresAt <= now) {
      pendingCalls.delete(callId);
      continue;
    }
    if (pending.calleeId === userId) return { payload: pending.payload, ice: pending.ice };
  }
  return null;
}

export function issueWsTicket(userId: string, sessionId: string): string {
  const ticket = generateToken();
  wsTickets.set(ticket, {
    userId,
    sessionId,
    expiresAt: Date.now() + 30_000,
  });
  return ticket;
}

export function broadcastToUser(userId: string, event: string, payload: unknown): void {
  const serialized = JSON.stringify({ event, payload });
  const sockets = userSockets.get(userId);
  if (sockets) {
    for (const ws of sockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(serialized);
      }
    }
  }
  const streams = userStreams.get(userId);
  if (streams) {
    for (const stream of streams) {
      try {
        stream.send(serialized);
      } catch {
        // stream cleanup is handled by its close listener
      }
    }
  }
}

export async function dispatchRealtimeEvent(
  userId: string,
  event: string,
  payload: Record<string, unknown>
): Promise<void> {
  await processRealtimeEvent(userId, event, payload);
}

export function disconnectSessionSockets(sessionId: string): void {
  for (const [, sockets] of userSockets) {
    for (const ws of sockets) {
      if (ws.sessionId === sessionId) {
        ws.close(4001, 'Session revoked');
      }
    }
  }
  for (const [, streams] of userStreams) {
    for (const stream of streams) {
      if (stream.sessionId === sessionId) {
        stream.close();
      }
    }
  }
}

export function getOnlineUserIds(): string[] {
  return Array.from(new Set([...userSockets.keys(), ...userStreams.keys()]));
}

function hasLiveConnection(userId: string): boolean {
  return (userSockets.get(userId)?.size || 0) > 0 || (userStreams.get(userId)?.size || 0) > 0;
}

export function getActiveConnectionsCount(): number {
  let count = 0;
  for (const sockets of userSockets.values()) count += sockets.size;
  for (const streams of userStreams.values()) count += streams.size;
  return count;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  if (!header) return map;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = decodeURIComponent(part.slice(idx + 1).trim());
      map[k] = v;
    }
  }
  return map;
}

export async function authenticateRealtimeRequest(
  req: Pick<IncomingMessage, 'url' | 'headers'>
): Promise<{ userId: string; sessionId: string } | null> {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const ticket = url.searchParams.get('ticket');
    if (ticket) {
      const entry = wsTickets.get(ticket);
      wsTickets.delete(ticket);
      if (entry && entry.expiresAt > Date.now()) {
        const session = await db
          .prepare('SELECT id, user_id, is_verified_2fa, revoked_at FROM sessions WHERE id = ?')
          .get(entry.sessionId) as { id: string; user_id: string; is_verified_2fa: number; revoked_at: number | null } | undefined;
        if (session && !session.revoked_at && session.is_verified_2fa === 1) {
          return { userId: session.user_id, sessionId: session.id };
        }
      }
    }

    const cookies = parseCookies(req.headers.cookie);
    const token = cookies['thuraya_session'];
    if (!token) return null;
    const tokenHash = sha256Hex(token);
    const session = await db
      .prepare(
        `SELECT s.id, s.user_id, s.is_verified_2fa, s.revoked_at, u.is_banned
         FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ?`
      )
      .get(tokenHash) as
      | { id: string; user_id: string; is_verified_2fa: number; revoked_at: number | null; is_banned: number }
      | undefined;
    if (!session || session.revoked_at || session.is_verified_2fa !== 1 || session.is_banned === 1) {
      return null;
    }
    return { userId: session.user_id, sessionId: session.id };
  } catch {
    return null;
  }
}

async function broadcastPresence(userId: string, online: boolean): Promise<void> {
  const peerRows = await db
    .prepare(
      `SELECT DISTINCT cm2.user_id
       FROM chat_members cm1
       JOIN chat_members cm2 ON cm1.chat_id = cm2.chat_id
       WHERE cm1.user_id = ? AND cm2.user_id != ?`
    )
    .all(userId, userId) as Array<{ user_id: string }>;

  let user: { privacy_last_seen: string; privacy_online?: string; last_seen_at: number } | undefined;
  try {
    user = await db.prepare('SELECT privacy_last_seen, privacy_online, last_seen_at FROM users WHERE id = ?').get(userId) as typeof user;
  } catch {
    user = await db.prepare('SELECT privacy_last_seen, last_seen_at FROM users WHERE id = ?').get(userId) as typeof user;
  }
  if (!user || user.privacy_last_seen === 'nobody') return;

  for (const peer of peerRows) {
    if (!await isBlockedBetween(userId, peer.user_id)) {
      const onlineSetting = String(user.privacy_online || user.privacy_last_seen || 'everyone');
      const onlineVisible =
        onlineSetting === 'everyone' || (onlineSetting === 'contacts' && (await hasSharedChat(peer.user_id, userId)));
      broadcastToUser(peer.user_id, 'presence:update', {
        userId,
        online: online && onlineVisible,
        lastSeenAt: user.last_seen_at,
      });
    }
  }
}

/**
 * Registers a long-lived SSE stream for a signed-in user and returns an
 * idempotent cleanup callback that updates presence when the last live
 * connection for that user goes away.
 */
export async function registerRealtimeStream(client: RealtimeStreamClient): Promise<() => void> {
  if (!userStreams.has(client.userId)) {
    userStreams.set(client.userId, new Set());
  }
  userStreams.get(client.userId)!.add(client);

  await db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(Date.now(), client.userId);
  await broadcastPresence(client.userId, true);
  replayPendingCalls(client.userId, (serialized) => client.send(serialized));

  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    const set = userStreams.get(client.userId);
    if (set) {
      set.delete(client);
      if (set.size === 0) userStreams.delete(client.userId);
    }
    if (!hasLiveConnection(client.userId)) {
      void (async () => {
        await db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(Date.now(), client.userId);
        await broadcastPresence(client.userId, false);
      })().catch(() => {
        // ignore presence cleanup errors
      });
    }
  };
}

async function processRealtimeEvent(
  userId: string,
  event: string,
  payload: Record<string, unknown>
): Promise<void> {
  if (event === 'typing:start' || event === 'typing:stop' || event === 'recording:start' || event === 'recording:stop') {
    const chatId = String(payload.chatId || '');
    if (!chatId) return;
    const isMember = await db
      .prepare('SELECT 1 FROM chat_members WHERE chat_id = ? AND user_id = ?')
      .get(chatId, userId);
    if (!isMember) return;
    const senderPrefs = await db
      .prepare('SELECT typing_visibility, voice_indicator_enabled FROM users WHERE id = ?')
      .get(userId) as { typing_visibility?: number; voice_indicator_enabled?: number } | undefined;
    if (event.startsWith('typing:') && senderPrefs && Number(senderPrefs.typing_visibility) === 0) return;
    if (event.startsWith('recording:') && senderPrefs && Number(senderPrefs.voice_indicator_enabled) === 0) return;
    const members = await db
      .prepare('SELECT user_id FROM chat_members WHERE chat_id = ? AND user_id != ?')
      .all(chatId, userId) as Array<{ user_id: string }>;
    for (const m of members) {
      if (!await isBlockedBetween(userId, m.user_id)) {
        broadcastToUser(m.user_id, event, { chatId, userId });
      }
    }
    return;
  }

  if (event === 'receipt:delivered') {
    const messageId = String(payload.messageId || '');
    if (!messageId) return;
    const msg = await db
      .prepare('SELECT id, chat_id, sender_id FROM messages WHERE id = ?')
      .get(messageId) as { id: string; chat_id: string; sender_id: string } | undefined;
    if (!msg || msg.sender_id === userId) return;
    const isMember = await db
      .prepare('SELECT 1 FROM chat_members WHERE chat_id = ? AND user_id = ?')
      .get(msg.chat_id, userId);
    if (!isMember) return;
    const ts = Date.now();
    await db.prepare(
      `INSERT INTO message_receipts (message_id, user_id, delivered_at)
       VALUES (?, ?, ?)
       ON CONFLICT(message_id, user_id) DO UPDATE SET delivered_at = COALESCE(delivered_at, excluded.delivered_at)`
    ).run(messageId, userId, ts);
    broadcastToUser(msg.sender_id, 'receipt:update', {
      messageId,
      chatId: msg.chat_id,
      userId,
      deliveredAt: ts,
    });
    return;
  }

  if (event === 'call:invite') {
    const calleeId = String(payload.calleeId || '');
    const callType = payload.callType === 'video' ? 'video' : 'audio';
    const chatId = payload.chatId ? String(payload.chatId) : null;
    if (!calleeId || calleeId === userId || await isBlockedBetween(userId, calleeId)) return;

    const callee = await db
      .prepare('SELECT id, is_banned FROM users WHERE id = ?')
      .get(calleeId) as { id: string; is_banned: number } | undefined;
    if (!callee || callee.is_banned === 1) return;

    if (chatId) {
      const callerMember = await db.prepare('SELECT 1 FROM chat_members WHERE chat_id = ? AND user_id = ?').get(chatId, userId);
      const calleeMember = await db.prepare('SELECT 1 FROM chat_members WHERE chat_id = ? AND user_id = ?').get(chatId, calleeId);
      if (!callerMember || !calleeMember) return;
    } else if (!await hasSharedChat(userId, calleeId)) {
      // Calls without a chat are allowed only between users who already share a chat.
      return;
    }

    const callId = generateId('call');
    const startedAt = Date.now();
    await db.prepare(
      `INSERT INTO calls (id, caller_id, callee_id, chat_id, call_type, status, started_at)
       VALUES (?, ?, ?, ?, ?, 'ringing', ?)`
    ).run(callId, userId, calleeId, chatId, callType, startedAt);

    const caller = await db
      .prepare('SELECT id, display_name, avatar_url FROM users WHERE id = ?')
      .get(userId) as { id: string; display_name: string; avatar_url: string } | undefined;

    broadcastToUser(userId, 'call:created', { callId, calleeId, callType, startedAt });
    const incomingPayload = {
      callId,
      callerId: userId,
      callerName: caller?.display_name || 'User',
      callerAvatar: caller?.avatar_url || '',
      callType,
      chatId,
      offer: payload.offer,
    };
    pendingCalls.set(callId, { calleeId, expiresAt: startedAt + RING_TIMEOUT_MS, payload: incomingPayload, ice: [] });
    broadcastToUser(calleeId, 'call:incoming', incomingPayload);
    if (!hasLiveConnection(calleeId)) {
      const prefs = await db.prepare('SELECT notif_calls FROM users WHERE id = ?').get(calleeId) as { notif_calls: number } | undefined;
      if (!prefs || Number(prefs.notif_calls) === 1) {
        sendPushInBackground(calleeId, {
          title: caller?.display_name || 'الثريا',
          body: callType === 'video' ? '📹 مكالمة فيديو واردة' : '📞 مكالمة صوتية واردة',
          channel: 'calls',
          data: { type: 'call', callId, callerId: userId, callType, chatId: chatId || '' },
        });
      }
    }
    return;
  }

  if (
    event === 'call:accept' ||
    event === 'call:decline' ||
    event === 'call:offer' ||
    event === 'call:answer' ||
    event === 'call:ice' ||
    event === 'call:end'
  ) {
    const callId = String(payload.callId || '');
    const targetUserId = String(payload.targetUserId || '');
    if (!callId || !targetUserId) return;

    const call = await db
      .prepare('SELECT * FROM calls WHERE id = ? AND (caller_id = ? OR callee_id = ?)')
      .get(callId, userId, userId) as
      | { id: string; caller_id: string; callee_id: string; started_at: number; status: string }
      | undefined;
    if (!call) return;

    const expectedPeerId = call.caller_id === userId ? call.callee_id : call.caller_id;
    if (targetUserId !== expectedPeerId || await isBlockedBetween(userId, expectedPeerId)) return;

    if (event === 'call:accept' || event === 'call:decline' || event === 'call:end') {
      pendingCalls.delete(callId);
    }
    if (event === 'call:accept') {
      await db.prepare("UPDATE calls SET status = 'active' WHERE id = ?").run(callId);
    } else if (event === 'call:decline') {
      await db.prepare("UPDATE calls SET status = 'declined', ended_at = ? WHERE id = ?").run(Date.now(), callId);
    } else if (event === 'call:end') {
      const endedAt = Date.now();
      const durationSec = call.status === 'active' ? Math.max(1, Math.round((endedAt - call.started_at) / 1000)) : 0;
      const nextStatus = call.status === 'ringing' ? 'missed' : 'ended';
      await db.prepare('UPDATE calls SET status = ?, ended_at = ?, duration_sec = ? WHERE id = ?').run(
        nextStatus,
        endedAt,
        durationSec,
        callId
      );
    }

    const relayed = { ...payload, fromUserId: userId };
    const pending = pendingCalls.get(callId);
    if (event === 'call:ice' && pending && pending.calleeId === expectedPeerId && !hasLiveConnection(expectedPeerId) && pending.ice.length < 50) {
      pending.ice.push(relayed);
    }
    broadcastToUser(expectedPeerId, event, relayed);
  }
}

export function setupWebSocketServer(server: HttpServer): void {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', async (req, socket, head) => {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;
    if (pathname !== '/ws') {
      return; // Let Vite or other handlers manage non-/ws upgrades if any
    }

    const auth = await authenticateRealtimeRequest(req);
    if (!auth) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const authed = ws as AuthedSocket;
      authed.userId = auth.userId;
      authed.sessionId = auth.sessionId;
      authed.isAlive = true;
      wss.emit('connection', authed, req);
    });
  });

  wss.on('connection', async (ws: AuthedSocket) => {
    const userId = ws.userId!;
    if (!userSockets.has(userId)) {
      userSockets.set(userId, new Set());
    }
    userSockets.get(userId)!.add(ws);

    const now = Date.now();
    await db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(now, userId);
    await broadcastPresence(userId, true);
    replayPendingCalls(userId, (serialized) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(serialized);
    });

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', async (rawData) => {
      try {
        const parsed = JSON.parse(rawData.toString()) as { event?: string; payload?: Record<string, unknown> };
        if (parsed.event) {
          await processRealtimeEvent(userId, parsed.event, parsed.payload || {});
        }
      } catch {
        // Ignore malformed WS payloads
      }
    });

    ws.on('close', async () => {
      const set = userSockets.get(userId);
      if (set) {
        set.delete(ws);
        if (set.size === 0) {
          userSockets.delete(userId);
        }
      }
      if (!hasLiveConnection(userId)) {
        await db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(Date.now(), userId);
        await broadcastPresence(userId, false);
      }
    });
  });

  const interval = setInterval(() => {
    for (const client of wss.clients) {
      const authed = client as AuthedSocket;
      if (authed.isAlive === false) {
        authed.terminate();
        continue;
      }
      authed.isAlive = false;
      authed.ping();
    }
  }, 30_000);

  wss.on('close', () => clearInterval(interval));
}
