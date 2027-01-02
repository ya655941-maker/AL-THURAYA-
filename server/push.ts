import crypto from 'node:crypto';
import { db } from './db.ts';
import { sendWebPushToUser } from './webpush.ts';

// Firebase Cloud Messaging (HTTP v1) sender. Free with any Firebase project.
// Configure FIREBASE_SERVICE_ACCOUNT_JSON (raw JSON or base64 of it) in the
// hosting provider's secret manager. Without it, push is disabled and the
// rest of the app keeps working over WebSocket/SSE.

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

let cachedAccount: ServiceAccount | null | undefined;
let cachedToken: { value: string; expiresAt: number } | null = null;

function loadServiceAccount(): ServiceAccount | null {
  if (cachedAccount !== undefined) return cachedAccount;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (!raw) {
    cachedAccount = null;
    return null;
  }
  try {
    const text = raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    const parsed = JSON.parse(text) as Partial<ServiceAccount>;
    if (!parsed.project_id || !parsed.client_email || !parsed.private_key) throw new Error('incomplete');
    cachedAccount = {
      project_id: parsed.project_id,
      client_email: parsed.client_email,
      private_key: parsed.private_key.replace(/\\n/g, '\n'),
    };
  } catch {
    console.error('FIREBASE_SERVICE_ACCOUNT_JSON is invalid; push notifications are disabled.');
    cachedAccount = null;
  }
  return cachedAccount;
}

export function isPushConfigured(): boolean {
  return loadServiceAccount() !== null;
}

async function getAccessToken(account: ServiceAccount): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const claims = Buffer.from(JSON.stringify({
    iss: account.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  })).toString('base64url');
  const signature = crypto.createSign('RSA-SHA256').update(`${header}.${claims}`).sign(account.private_key).toString('base64url');
  const resp = await fetch(OAUTH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${header}.${claims}.${signature}`,
    }).toString(),
  });
  if (!resp.ok) throw new Error(`FCM auth failed (${resp.status})`);
  const data = await resp.json() as { access_token: string; expires_in: number };
  cachedToken = { value: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return data.access_token;
}

export interface PushPayload {
  title: string;
  body: string;
  channel: 'messages' | 'calls' | 'statuses';
  data: Record<string, string>;
}

export async function registerPushToken(userId: string, token: string, platform: string): Promise<void> {
  const now = Date.now();
  await db.prepare('DELETE FROM push_tokens WHERE token = ? AND user_id != ?').run(token, userId);
  await db.prepare(
    `INSERT INTO push_tokens (token, user_id, platform, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(token) DO UPDATE SET user_id = excluded.user_id, platform = excluded.platform, updated_at = excluded.updated_at`
  ).run(token, userId, platform, now, now);
}

export async function unregisterPushToken(userId: string, token: string): Promise<void> {
  await db.prepare('DELETE FROM push_tokens WHERE token = ? AND user_id = ?').run(token, userId);
}

// Automated tests point these at a local mock; ignored outside NODE_ENV=test.
const testMode = process.env.NODE_ENV === 'test';
const OAUTH_URL = (testMode && process.env.FCM_TEST_OAUTH_URL) || 'https://oauth2.googleapis.com/token';
const FCM_BASE = (testMode && process.env.FCM_TEST_API_BASE) || 'https://fcm.googleapis.com';

// Android notification channels (created by the app/native layer with custom
// sounds). V2 ids force the new sounds on upgraded installs because Android
// channels are immutable after creation.
const CHANNEL_META: Record<PushPayload['channel'], { channelId: string; sound: string }> = {
  messages: { channelId: 'thuraya_messages_v2', sound: 'thuraya_alert' },
  calls: { channelId: 'thuraya_calls_v2', sound: 'thuraya_ring' },
  statuses: { channelId: 'thuraya_statuses', sound: 'default' },
};

export async function sendPushToUser(userId: string, payload: PushPayload): Promise<number> {
  const account = loadServiceAccount();
  if (!account) return 0;
  const tokens = await db.prepare('SELECT token FROM push_tokens WHERE user_id = ?').all(userId) as Array<{ token: string }>;
  if (tokens.length === 0) return 0;
  let sent = 0;
  const accessToken = await getAccessToken(account);
  for (const { token } of tokens) {
    const isCall = payload.channel === 'calls';
    const resp = await fetch(`${FCM_BASE}/v1/projects/${account.project_id}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: {
          token,
          notification: { title: payload.title, body: payload.body },
          data: { ...payload.data, channel: payload.channel },
          android: {
            priority: 'high',
            ttl: isCall ? '45s' : '86400s',
            notification: {
              channel_id: CHANNEL_META[payload.channel].channelId,
              sound: CHANNEL_META[payload.channel].sound,
              tag: payload.data.chatId || payload.data.callId || undefined,
              visibility: payload.channel === 'calls' ? 'public' : 'private',
            },
          },
        },
      }),
    });
    if (resp.ok) {
      sent += 1;
      continue;
    }
    const text = await resp.text();
    if (resp.status === 404 || /UNREGISTERED|INVALID_ARGUMENT/.test(text)) {
      await db.prepare('DELETE FROM push_tokens WHERE token = ?').run(token);
    } else {
      console.warn(`FCM send failed (${resp.status})`);
    }
  }
  return sent;
}

export function sendPushInBackground(userId: string, payload: PushPayload): void {
  void sendPushToUser(userId, payload).catch(() => console.warn('FCM send error'));
  // Browsers/PWA receive the same alert over Web Push independently of FCM.
  void sendWebPushToUser(userId, payload).catch(() => console.warn('Web push send error'));
}
