import webPush from 'web-push';
import { db } from './db.ts';

// Web Push (RFC 8030) sender for browsers/PWA. Complements FCM (Android app):
// a user may have the native app on their phone and a browser subscription on
// desktop, so both transports are attempted independently. Requires a VAPID
// key pair in the server environment (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY /
// VAPID_SUBJECT). Without it, web push is disabled and the app keeps working.

export interface WebPushPayload {
  title: string;
  body: string;
  channel: 'messages' | 'calls' | 'statuses';
  data: Record<string, string>;
}

let vapidConfigured = false;
let schemaReady = false;

function ensureSchema(): void {
  if (schemaReady) return;
  schemaReady = true;
  db.prepare(
    `CREATE TABLE IF NOT EXISTS web_push_subscriptions (
       endpoint TEXT PRIMARY KEY,
       user_id TEXT NOT NULL,
       p256dh TEXT NOT NULL,
       auth TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`
  ).run();
  db.prepare('CREATE INDEX IF NOT EXISTS idx_webpush_user ON web_push_subscriptions(user_id)').run();
}

function ensureVapid(): boolean {
  if (vapidConfigured) return true;
  const publicKey = process.env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = process.env.VAPID_PRIVATE_KEY?.trim();
  if (!publicKey || !privateKey) return false;
  const subject = process.env.VAPID_SUBJECT?.trim() || 'mailto:support@althuraya.xyz';
  try {
    webPush.setVapidDetails(subject, publicKey, privateKey);
    vapidConfigured = true;
    return true;
  } catch {
    console.warn('Invalid VAPID configuration; web push disabled.');
    return false;
  }
}

export function isWebPushConfigured(): boolean {
  return Boolean(process.env.VAPID_PUBLIC_KEY?.trim() && process.env.VAPID_PRIVATE_KEY?.trim());
}

export function getVapidPublicKey(): string | null {
  return isWebPushConfigured() ? (process.env.VAPID_PUBLIC_KEY as string).trim() : null;
}

export async function subscribeWebPush(
  userId: string,
  sub: { endpoint: string; p256dh: string; auth: string }
): Promise<boolean> {
  const endpoint = String(sub.endpoint || '').trim();
  const p256dh = String(sub.p256dh || '').trim();
  const auth = String(sub.auth || '').trim();
  if (!endpoint.startsWith('https://') || endpoint.length > 2048) return false;
  if (p256dh.length < 40 || p256dh.length > 512 || auth.length < 10 || auth.length > 512) return false;
  ensureSchema();
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO web_push_subscriptions (endpoint, user_id, p256dh, auth, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, updated_at = excluded.updated_at`
    )
    .run(endpoint, userId, p256dh, auth, now, now);
  return true;
}

export async function unsubscribeWebPush(userId: string, endpoint: string): Promise<void> {
  ensureSchema();
  await db.prepare('DELETE FROM web_push_subscriptions WHERE endpoint = ? AND user_id = ?').run(endpoint, userId);
}

export async function sendWebPushToUser(userId: string, payload: WebPushPayload): Promise<number> {
  if (!ensureVapid()) return 0;
  ensureSchema();
  const rows = (await db
    .prepare('SELECT endpoint, p256dh, auth FROM web_push_subscriptions WHERE user_id = ?')
    .all(userId)) as Array<{ endpoint: string; p256dh: string; auth: string }>;
  if (rows.length === 0) return 0;

  const isCall = payload.channel === 'calls';
  const body = JSON.stringify({
    title: payload.title,
    body: payload.body,
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag: payload.data.chatId || payload.data.callId || payload.channel,
    requireInteraction: isCall,
    data: payload.data,
  });

  let sent = 0;
  for (const row of rows) {
    try {
      await webPush.sendNotification(
        { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
        body,
        { TTL: isCall ? 45 : 86400, urgency: isCall ? 'high' : 'normal' }
      );
      sent += 1;
    } catch (err) {
      const status = (err as { statusCode?: number })?.statusCode;
      if (status === 404 || status === 410) {
        await db.prepare('DELETE FROM web_push_subscriptions WHERE endpoint = ?').run(row.endpoint);
      } else {
        console.warn(`Web push send failed (${status || 'unknown'})`);
      }
    }
  }
  return sent;
}
