import 'dotenv/config';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import JSZip from 'jszip';
import QRCode from 'qrcode';
import {
  db,
  SAFE_USER_COLUMNS,
  logAudit,
  isBlockedBetween,
  hasSharedChat,
  createDbBackupSnapshot,
  restoreDbBackupSnapshot,
  prepareTransaction,
  ensureLocalSessionSecret,
  isLocalMode,
} from './server/db.ts';
import { getAppSetting } from './server/admin/settings.ts';
import { registerControlRoutes, registerAdminStatic } from './server/admin/routes.ts';
import { registerAuthorityRoutes } from './server/authority/routes.ts';
import { checkAttachmentStorage, deletePrivateAttachments, deleteUserAttachments, LOCAL_UPLOAD_DIR, signAttachmentIfStored, uploadPrivateAttachment, verifyLocalAttachmentUrl } from './server/storage.ts';
import { isPushConfigured, registerPushToken, sendPushInBackground, unregisterPushToken } from './server/push.ts';
import { getVapidPublicKey, isWebPushConfigured, subscribeWebPush, unsubscribeWebPush } from './server/webpush.ts';
import { buildIceServers, buildIceConfig } from './server/ice.ts';
import { ownedAttachmentKey } from './server/storage-paths.ts';
import {
  buildOtpAuthUri,
  decryptAtRest,
  encryptAtRest,
  generateId,
  generateOtpCode,
  generateToken,
  generateTotpSecretBase32,
  hashSecret,
  isValidPin,
  maskPhone,
  normalizeDigits,
  normalizePhone,
  sha256Hex,
  verifySecret,
  verifyTotpCode,
} from './server/crypto.ts';
import { isInfobipSmsConfigured, isInfobipVoiceConfigured, isSmsToConfigured, isTextbeeConfigured, sendRecoveryEmail, sendSmsOtp, sendVerifyOtp, sendVoiceOtp } from './server/services/delivery.ts';
import { checkTwilioVerification, isTwilioVerifyConfigured } from './server/services/twilioVerify.ts';
import { GoogleAuthVerifyError, verifyGoogleOrFirebaseIdToken } from './server/googleAuth.ts';
import {
  authenticateRealtimeRequest,
  broadcastToUser,
  cancelPendingCall,
  disconnectSessionSockets,
  dispatchRealtimeEvent,
  getActiveConnectionsCount,
  getOnlineUserIds,
  getPendingCallForUser,
  issueWsTicket,
  registerRealtimeStream,
  setupWebSocketServer,
} from './server/ws.ts';

const PORT = Number(process.env.PORT || 3000);

// Rate limiter store
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
function checkRateLimit(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (bucket.count >= max) return false;
  bucket.count += 1;
  return true;
}

const ALLOWED_MIME_PREFIXES = ['image/', 'video/', 'audio/'];
const ALLOWED_EXACT_MIMES = new Set([
  'application/pdf',
  'text/plain',
  'application/zip',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const mime = file.mimetype.toLowerCase();
    if (mime === 'image/svg+xml' || mime === 'text/html' || mime === 'application/xhtml+xml') {
      cb(new Error('Unsupported file type'));
      return;
    }
    if (ALLOWED_MIME_PREFIXES.some((p) => mime.startsWith(p)) || ALLOWED_EXACT_MIMES.has(mime)) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported file type'));
    }
  },
});

function asyncHandler(handler: RequestHandler): RequestHandler {
  return (req, res, next) => {
    try {
      Promise.resolve(handler(req, res, next)).catch(next);
    } catch (error) {
      next(error);
    }
  };
}

interface SessionContext {
  sessionId: string;
  userId: string;
  isVerified2fa: boolean;
  user: Record<string, unknown>;
}

declare global {
  namespace Express {
    interface Request {
      auth?: SessionContext;
    }
  }
}

function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0].trim();
  }
  return req.socket.remoteAddress || '';
}

function parseCookies(header: string | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  if (!header) return map;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      map[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return map;
}

function setSessionCookie(res: Response, req: Request, token: string): void {
  const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const parts = [
    `thuraya_session=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${30 * 24 * 60 * 60}`,
  ];
  if (isSecure) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res: Response, req: Request): void {
  const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const parts = ['thuraya_session=', 'Path=/', 'HttpOnly', 'Max-Age=0'];
  if (isSecure) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function extractSessionToken(req: Request): { token: string | null; viaCookie: boolean } {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const tok = authHeader.slice(7).trim();
    if (tok) return { token: tok, viaCookie: false };
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies['thuraya_session']) {
    return { token: cookies['thuraya_session'], viaCookie: true };
  }
  return { token: null, viaCookie: false };
}

const NATIVE_COOKIE_ORIGINS = new Set([
  'https://localhost',
  'http://localhost',
  'capacitor://localhost',
  'ionic://localhost',
  'https://appassets.androidplatform.net',
  'http://appassets.androidplatform.net',
]);

function isNativeCookieOrigin(origin: string): boolean {
  return NATIVE_COOKIE_ORIGINS.has(origin) || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
}

async function resolveAuthSession(req: Request): Promise<SessionContext | null> {
  const { token, viaCookie } = extractSessionToken(req);
  if (!token) return null;

  // CSRF Origin verification for cookie-authenticated mutating requests
  if (viaCookie && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const origin = req.headers.origin;
    const host = (req.headers['x-forwarded-host'] as string) || req.headers.host;
    if (origin && host) {
      try {
        const originHost = new URL(origin).host;
        const isNativeWithHeader =
          isNativeCookieOrigin(origin) && req.headers['x-requested-with'] === 'XMLHttpRequest';
        if (originHost !== host && !isNativeWithHeader) {
          return null;
        }
      } catch {
        return null;
      }
    }
  }

  const tokenHash = sha256Hex(token);
  const row = await db
    .prepare(
      `SELECT s.id AS session_id, s.user_id, s.is_verified_2fa, s.revoked_at
       FROM sessions s WHERE s.token_hash = ?`
    )
    .get(tokenHash) as { session_id: string; user_id: string; is_verified_2fa: number; revoked_at: number | null } | undefined;

  if (!row || row.revoked_at) return null;

  const user = await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = ?`).get(row.user_id);
  if (!user || Number(user.is_banned) === 1) return null;

  await db.prepare('UPDATE sessions SET last_active_at = ? WHERE id = ?').run(Date.now(), row.session_id);

  return {
    sessionId: row.session_id,
    userId: row.user_id,
    isVerified2fa: row.is_verified_2fa === 1,
    user,
  };
}

async function requireAnySession(req: Request, res: Response, next: NextFunction): Promise<void> {
  const ctx = await resolveAuthSession(req);
  if (!ctx) {
    res.status(401).json({ error: 'UNAUTHENTICATED', message: 'يجب تسجيل الدخول أولاً' });
    return;
  }
  req.auth = ctx;
  next();
}

async function requireVerifiedAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const ctx = await resolveAuthSession(req);
  if (!ctx) {
    res.status(401).json({ error: 'UNAUTHENTICATED', message: 'يجب تسجيل الدخول أولاً' });
    return;
  }
  if (!ctx.isVerified2fa) {
    res.status(403).json({
      error: 'TWO_FA_REQUIRED',
      message: 'مطلوب إدخال رمز التحقق بخطوتين (PIN) لإكمال الجلسة',
    });
    return;
  }
  req.auth = ctx;
  next();
}

async function requireAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  await requireVerifiedAuth(req, res, () => {
    if (req.auth?.user.role !== 'admin') {
      res.status(403).json({ error: 'FORBIDDEN', message: 'صلاحيات الإدارة مطلوبة' });
      return;
    }
    next();
  });
}

async function projectUserForViewer(target: Record<string, unknown>, viewerId: string, revealPhone = false) {
  const targetId = String(target.id);
  const isSelf = targetId === viewerId;
  const shared = isSelf ? true : await hasSharedChat(viewerId, targetId);
  const blocked = isSelf ? false : await isBlockedBetween(viewerId, targetId);

  const canSee = (setting: unknown) => {
    if (isSelf) return true;
    if (blocked) return false;
    if (setting === 'everyone') return true;
    if (setting === 'contacts') return shared;
    return false;
  };

  const rawPhone = String(target.phone || '');
  const isGooglePlaceholder = rawPhone.startsWith('google:');
  const rawEmail = String(target.google_email || '');
  const maskedEmail = (() => {
    const parts = rawEmail.split('@');
    if (parts.length !== 2 || !parts[0]) return '';
    return `${parts[0].slice(0, 2)}***@${parts[1]}`;
  })();
  const safePhone = isGooglePlaceholder
    ? isSelf
      ? rawEmail
      : maskedEmail || 'Google'
    : isSelf || revealPhone
      ? rawPhone
      : maskPhone(rawPhone);

  return {
    id: targetId,
    displayName: String(target.display_name || ''),
    phone: safePhone,
    avatarUrl: canSee(target.privacy_avatar) ? await signAttachmentIfStored(target.avatar_url) : '',
    bio: canSee(target.privacy_status) ? String(target.bio || '') : '',
    lastSeenAt: canSee(target.privacy_last_seen) ? Number(target.last_seen_at || 0) : null,
    publicKeyJwk: target.public_key_jwk ? String(target.public_key_jwk) : null,
    privacyGroups: String(target.privacy_groups || 'everyone'),
    privacyOnline: String(target.privacy_online || target.privacy_last_seen || 'everyone'),
    isOnline: canSee(target.privacy_online ?? target.privacy_last_seen) ? getOnlineUserIds().includes(targetId) : false,
  };
}

function requireDatabaseRow<T extends Record<string, unknown>>(row: T | undefined): T {
  if (!row) throw new Error('Expected database row was not returned.');
  return row;
}

async function signUserAvatar<T extends Record<string, unknown>>(user: T): Promise<T> {
  return { ...user, avatar_url: await signAttachmentIfStored(user.avatar_url) };
}

async function formatMessageRow(row: Record<string, unknown>, viewerId: string) {
  const msgId = String(row.id);
  const receipts = await db
    .prepare('SELECT user_id, delivered_at, read_at FROM message_receipts WHERE message_id = ?')
    .all(msgId) as Array<{ user_id: string; delivered_at: number | null; read_at: number | null }>;

  let reactionRows: Array<{ emoji: string; user_id: string }> = [];
  try {
    reactionRows = await db.prepare('SELECT emoji, user_id FROM message_reactions WHERE message_id = ?').all(msgId) as Array<{ emoji: string; user_id: string }>;
  } catch { reactionRows = []; }
  const reactionMap = new Map<string, { emoji: string; count: number; mine: boolean }>();
  for (const r of reactionRows) {
    const cur = reactionMap.get(r.emoji) || { emoji: r.emoji, count: 0, mine: false };
    cur.count += 1;
    if (r.user_id === viewerId) cur.mine = true;
    reactionMap.set(r.emoji, cur);
  }

  let replyPreview: Record<string, unknown> | null = null;
  if (row.reply_to_id) {
    const r = await db
      .prepare(
        `SELECT m.id, m.content, m.type, m.is_encrypted, m.deleted_for_all, m.sender_id, u.display_name AS sender_name
         FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ? AND m.chat_id = ?`
      )
      .get(row.reply_to_id, row.chat_id);
    if (r) {
      replyPreview = {
        id: r.id,
        senderId: r.sender_id,
        isEncrypted: Number(r.is_encrypted) === 1,
        content: Number(r.deleted_for_all) === 1 ? 'تم حذف الرسالة' : r.content,
        type: r.type,
        senderName: r.sender_name,
      };
    }
  }

  let senderAvatarUrl = '';
  if (String(row.sender_id) === viewerId) {
    senderAvatarUrl = await signAttachmentIfStored(row.sender_avatar);
  } else {
    const srow = await db.prepare('SELECT privacy_avatar FROM users WHERE id = ?').get(row.sender_id) as { privacy_avatar?: string } | undefined;
    const avSetting = String(srow?.privacy_avatar || 'everyone');
    const avVisible = avSetting === 'everyone' || (avSetting === 'contacts' && await hasSharedChat(viewerId, String(row.sender_id)));
    senderAvatarUrl = avVisible && !(await isBlockedBetween(viewerId, String(row.sender_id))) ? await signAttachmentIfStored(row.sender_avatar) : '';
  }
  let receiptsOut = receipts.filter((rc) => rc.user_id !== viewerId || row.sender_id !== viewerId);
  if (String(row.sender_id) === viewerId) {
    const vrow = await db.prepare('SELECT read_receipts_enabled FROM users WHERE id = ?').get(viewerId) as { read_receipts_enabled?: number } | undefined;
    if (vrow && Number(vrow.read_receipts_enabled) === 0) {
      receiptsOut = receiptsOut.map((rc) => ({ ...rc, read_at: null }));
    }
  }

  return {
    id: msgId,
    chatId: row.chat_id,
    senderId: row.sender_id,
    senderName: row.sender_name,
    senderAvatar: senderAvatarUrl,
    replyToId: row.reply_to_id || null,
    replyPreview,
    forwardedFromId: row.forwarded_from_id || null,
    type: row.type,
    content: Number(row.deleted_for_all) === 1 ? '' : row.content,
    isEncrypted: Number(row.is_encrypted) === 1,
    mediaUrl: Number(row.deleted_for_all) === 1 || row.media_deleted_at ? '' : await signAttachmentIfStored(row.media_url),
    mediaName: row.media_name,
    mediaSize: Number(row.media_size || 0),
    mediaMime: row.media_mime,
    mediaDeleted: row.media_deleted_at ? Number(row.media_deleted_at) : null,
    mediaExpiresAt: row.media_expires_at ? Number(row.media_expires_at) : null,
    clientId: row.client_id || null,
    lat: row.lat,
    lng: row.lng,
    locationLabel: row.location_label,
    isEdited: Number(row.is_edited) === 1,
    deletedForAll: Number(row.deleted_for_all) === 1,
    createdAt: Number(row.created_at),
    editedAt: row.edited_at ? Number(row.edited_at) : null,
    receipts: receiptsOut,
    reactions: [...reactionMap.values()],
    senderBadge: await (async () => {
      try {
        const b = await db.prepare(
          "SELECT badge_type, label_ar, label_en, description_ar, description_en, color_hex, icon_key, version, updated_at FROM verified_badges WHERE user_id = ? AND status = 'active'"
        ).get(row.sender_id) as Record<string, unknown> | undefined;
        return b ? {
          badgeType: b.badge_type, labelAr: b.label_ar, labelEn: b.label_en,
          descriptionAr: b.description_ar, descriptionEn: b.description_en,
          colorHex: b.color_hex, iconKey: b.icon_key,
          version: Number(b.version || 1), updatedAt: Number(b.updated_at || 0),
        } : null;
      } catch { return null; }
    })(),
  };
}


async function ensurePublicDevSchema(): Promise<void> {
  const addCols = async (table: string, cols: Array<[string, string]>) => {
    const existing = await db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    const names = new Set(existing.map((c) => String(c.name)));
    for (const [col, def] of cols) {
      if (!names.has(col)) await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`).run();
    }
  };
  await addCols('users', [
    ['privacy_online', "TEXT NOT NULL DEFAULT 'everyone'"],
    ['read_receipts_enabled', 'INTEGER NOT NULL DEFAULT 1'],
    ['typing_visibility', 'INTEGER NOT NULL DEFAULT 1'],
    ['voice_indicator_enabled', 'INTEGER NOT NULL DEFAULT 1'],
    ['notif_groups', 'INTEGER NOT NULL DEFAULT 1'],
  ]);
  await addCols('messages', [
    ['client_id', 'TEXT'],
    ['deleted_at', 'BIGINT'],
    ['media_expires_at', 'BIGINT'],
    ['media_deleted_at', 'BIGINT'],
  ]);
  await db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_sender_client ON messages(sender_id, client_id)').run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS media_download_acks (
     message_id TEXT NOT NULL, user_id TEXT NOT NULL, acked_at BIGINT NOT NULL,
     PRIMARY KEY (message_id, user_id))`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS message_reactions (
     message_id TEXT NOT NULL, user_id TEXT NOT NULL, emoji TEXT NOT NULL, created_at BIGINT NOT NULL,
     PRIMARY KEY (message_id, user_id, emoji))`).run();
}

async function mediaRetentionDays(): Promise<number> {
  try {
    const v = await getAppSetting<number>('media_retention_days', Number(process.env.MEDIA_RETENTION_DAYS || 7));
    const n = Number(v);
    if (Number.isFinite(n) && n >= 1 && n <= 3650) return Math.trunc(n);
  } catch { /* fall through to env/default */ }
  const envN = Number(process.env.MEDIA_RETENTION_DAYS || 7);
  return Number.isFinite(envN) && envN >= 1 ? Math.trunc(envN) : 7;
}

/**
 * Deletes temporary media copies once every recipient device has acknowledged
 * the download, or once the retention TTL expired. Runs after each ack and
 * periodically. Never touches rows still referenced by live statuses.
 */
async function tryCleanupDeliveredMedia(): Promise<number> {
  let deletedKeys = 0;
  try {
    const now = Date.now();
    const rows = await db.prepare(
      `SELECT DISTINCT media_url FROM messages
       WHERE media_url IS NOT NULL AND media_url <> '' AND deleted_for_all = 0 AND media_deleted_at IS NULL`,
    ).all() as Array<{ media_url: string }>;
    for (const r of rows) {
      const key = String(r.media_url);
      const msgs = await db.prepare(
        'SELECT id, chat_id, sender_id, media_expires_at FROM messages WHERE media_url = ? AND deleted_for_all = 0 AND media_deleted_at IS NULL',
      ).all(key) as Array<{ id: string; chat_id: string; sender_id: string; media_expires_at: number | null }>;
      let eligible = msgs.length > 0;
      for (const m of msgs) {
        if (m.media_expires_at != null && Number(m.media_expires_at) <= now) continue;
        const memberCnt = Number(((await db.prepare('SELECT COUNT(*) AS cnt FROM chat_members WHERE chat_id = ?').get(m.chat_id)) as { cnt: number }).cnt);
        const ackCnt = Number(((await db.prepare('SELECT COUNT(*) AS cnt FROM media_download_acks WHERE message_id = ?').get(m.id)) as { cnt: number }).cnt);
        if (memberCnt < 2 || ackCnt < memberCnt - 1) { eligible = false; break; }
      }
      if (!eligible) continue;
      const statusRef = await db.prepare('SELECT 1 AS one FROM statuses WHERE media_url = ? AND expires_at > ? LIMIT 1').get(key, now).catch(() => undefined);
      if (statusRef) continue;
      await deletePrivateAttachments([key]);
      const upd = await db.prepare('UPDATE messages SET media_deleted_at = ? WHERE media_url = ? AND media_deleted_at IS NULL').run(now, key) as { changes?: number };
      if (Number(upd?.changes || 0) > 0) deletedKeys++;
    }
  } catch (err) {
    console.error('[media-retention] cleanup failed:', (err as Error).message);
  }
  return deletedKeys;
}

async function signAvatarForViewer(userRow: Record<string, unknown>, viewerId: string): Promise<string> {
  const ownerId = String(userRow.id || '');
  if (!ownerId || ownerId === viewerId) return signAttachmentIfStored(userRow.avatar_url);
  const setting = String(userRow.privacy_avatar || 'everyone');
  if (setting === 'nobody') return '';
  if (setting === 'contacts' && !(await hasSharedChat(viewerId, ownerId))) return '';
  if (await isBlockedBetween(viewerId, ownerId)) return '';
  return signAttachmentIfStored(userRow.avatar_url);
}

async function startServer() {
  // Free local mode generates and persists its own secret on first boot;
  // Supabase/production deployments keep requiring an explicit secret.
  ensureLocalSessionSecret();
  await ensurePublicDevSchema().catch((e) => console.error('[schema] ensurePublicDevSchema failed:', (e as Error).message));
  void tryCleanupDeliveredMedia();
  if (process.env.NODE_ENV === 'production' && (process.env.SESSION_SECRET?.trim().length || 0) < 32) {
    throw new Error('Production requires a SESSION_SECRET with at least 32 characters.');
  }
  await db.healthCheck();
  await checkAttachmentStorage();

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(self), microphone=(self)');
    if (process.env.NODE_ENV === 'production' && (req.secure || req.headers['x-forwarded-proto'] === 'https')) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // Allow Capacitor / AppMama / Android WebView origins and same-origin requests
  const ALLOWED_NATIVE_ORIGINS = new Set([
    'https://localhost',
    'http://localhost',
    'capacitor://localhost',
    'ionic://localhost',
    'https://appassets.androidplatform.net',
    'http://appassets.androidplatform.net',
    'file://',
  ]);
  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    const host = (req.headers['x-forwarded-host'] as string) || req.headers.host;

    if (req.path === '/api/health') {
      res.setHeader('Access-Control-Allow-Origin', origin || '*');
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      if (req.method === 'OPTIONS') {
        res.sendStatus(204);
        return;
      }
      next();
      return;
    }

    let isAllowedOrigin = false;
    let allowCreds = true;
    if (origin) {
      if (ALLOWED_NATIVE_ORIGINS.has(origin) || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
        isAllowedOrigin = true;
      } else if (origin === 'null') {
        // Android file:// WebViews send Origin: null; allow token-based API calls without exposing cookies
        isAllowedOrigin = true;
        allowCreds = false;
      } else if (host) {
        try {
          if (new URL(origin).host === host) isAllowedOrigin = true;
        } catch {
          isAllowedOrigin = false;
        }
      }
    }
    if (origin && isAllowedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      if (allowCreds) {
        res.setHeader('Access-Control-Allow-Credentials', 'true');
      }
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.sendStatus(204);
      return;
    }
    next();
  });

  app.use(express.json({ limit: '6mb' }));

  // Telemetry & error monitoring middleware for Admin console
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    const start = Date.now();
    res.on('finish', async () => {
      try {
        if (req.path.startsWith('/admin/overview')) return;
        const duration = Date.now() - start;
        await db.prepare(
          'INSERT INTO server_metrics (id, route, method, status_code, duration_ms, error_message, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(generateId('m'), req.path, req.method, res.statusCode, duration, '', Date.now());
      } catch {
        console.warn('Server metric write failed');
      }
    });
    next();
  });

  // Signed private attachments served locally when no Supabase storage is configured.
  // Links are HMAC-signed with an expiry and are never publicly listable.
  app.get('/api/uploads/*', (req: Request, res: Response) => {
    if (!isLocalMode) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }
    const rawKey = String((req.params as Record<string, string>)[0] || '');
    let key = '';
    try {
      key = decodeURIComponent(rawKey);
    } catch {
      res.status(400).json({ error: 'INVALID_ATTACHMENT' });
      return;
    }
    if (!verifyLocalAttachmentUrl(key, req.query.exp, req.query.sig)) {
      res.status(403).json({ error: 'INVALID_OR_EXPIRED_LINK' });
      return;
    }
    const filePath = path.resolve(LOCAL_UPLOAD_DIR, key);
    if (!filePath.startsWith(path.resolve(LOCAL_UPLOAD_DIR) + path.sep) || !fs.existsSync(filePath)) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(filePath);
  });

  // Health endpoint
  app.get('/api/health', asyncHandler(async (_req, res) => {
    const twilioReady = Boolean(
      process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_PHONE_NUMBER
    );
    const infobipSmsReady = isInfobipSmsConfigured();
    const smsToReady = isSmsToConfigured();
    const textbeeReady = isTextbeeConfigured();
    const infobipVoiceReady = isInfobipVoiceConfigured();
    try {
      await db.healthCheck();
      await checkAttachmentStorage();
    } catch {
      res.status(503).json({
        ok: false,
        app: 'AL THURAYA',
        packageId: 'com.thuraya.messenger',
        database: 'unavailable',
        attachments: 'unavailable',
      });
      return;
    }
    res.json({
      ok: true,
      app: 'AL THURAYA',
      packageId: 'com.thuraya.messenger',
      database: isLocalMode ? 'local-sqlite' : 'supabase-postgres',
      attachments: isLocalMode ? 'local-private-signed' : 'supabase-private',
      mode: isLocalMode ? 'free-local' : 'supabase',
      smsMode: isTwilioVerifyConfigured() ? 'twilio-verify' : textbeeReady ? 'textbee' : smsToReady ? 'smsto' : infobipSmsReady ? 'infobip' : twilioReady ? 'twilio' : 'sandbox',
      voiceMode: twilioReady || isTwilioVerifyConfigured() ? 'twilio' : infobipVoiceReady ? 'infobip' : 'sandbox',
      twilioVerifyConfigured: isTwilioVerifyConfigured(),
      smsToConfigured: isSmsToConfigured(),
      textbeeConfigured: isTextbeeConfigured(),
      emailMode: process.env.RESEND_API_KEY ? 'resend' : 'sandbox',
    });
  }));

  // Latest Android release manifest (public). The installed APK polls this
  // endpoint on launch/resume and prompts the user when a newer build exists.
  // Update app-update.json (versionCode/versionName/apkUrl) for every APK release;
  // keep it in sync with android/app/build.gradle defaults.
  const APP_UPDATE_MANIFEST_CANDIDATES = [
    process.env.APP_UPDATE_MANIFEST_PATH,
    path.resolve(process.cwd(), 'app-update.json'),
    '/var/lib/althuraya/app-update.json',
  ].filter((candidate): candidate is string => Boolean(candidate));
  const FALLBACK_APP_UPDATE = {
    versionCode: 7,
    versionName: '1.2.3',
    apkUrl: '/al-thuraya.apk?v=7',
    mandatory: false,
    minSupportedVersionCode: 1,
    publishedAt: '2026-12-29',
    releaseNotes: { ar: [] as string[], en: [] as string[] },
  };
  app.get('/api/app/version', asyncHandler(async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    for (const manifestPath of APP_UPDATE_MANIFEST_CANDIDATES) {
      try {
        if (!fs.existsSync(manifestPath)) continue;
        const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
        const versionCode = Number(parsed.versionCode);
        if (!Number.isFinite(versionCode) || versionCode <= 0) continue;
        res.json({
          versionCode,
          versionName: String(parsed.versionName || FALLBACK_APP_UPDATE.versionName),
          apkUrl: String(parsed.apkUrl || FALLBACK_APP_UPDATE.apkUrl),
          mandatory: parsed.mandatory === true,
          minSupportedVersionCode: Number(parsed.minSupportedVersionCode || 1),
          publishedAt: String(parsed.publishedAt || ''),
        });
        return;
      } catch { /* try the next candidate / fallback below */ }
    }
    res.json(FALLBACK_APP_UPDATE);
  }));

  app.get('/api/app/latest', asyncHandler(async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    for (const manifestPath of APP_UPDATE_MANIFEST_CANDIDATES) {
      try {
        if (!fs.existsSync(manifestPath)) continue;
        const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
        const versionCode = Number(parsed.versionCode);
        if (!Number.isFinite(versionCode) || versionCode <= 0) continue;
        const releaseNotes = (parsed.releaseNotes && typeof parsed.releaseNotes === 'object')
          ? parsed.releaseNotes as Record<string, unknown>
          : {};
        res.json({
          versionCode,
          versionName: String(parsed.versionName || FALLBACK_APP_UPDATE.versionName),
          apkUrl: String(parsed.apkUrl || FALLBACK_APP_UPDATE.apkUrl),
          mandatory: parsed.mandatory === true,
          minSupportedVersionCode: Number(parsed.minSupportedVersionCode || 1),
          publishedAt: String(parsed.publishedAt || ''),
          releaseNotes: {
            ar: Array.isArray(releaseNotes.ar) ? releaseNotes.ar.map(String) : [],
            en: Array.isArray(releaseNotes.en) ? releaseNotes.en.map(String) : [],
          },
        });
        return;
      } catch {
        // Try the next candidate / fallback below.
      }
    }
    res.json(FALLBACK_APP_UPDATE);
  }));

  // ------------------------------------------------------------------
  // 1. AUTHENTICATION & PHONE OTP
  // ------------------------------------------------------------------
  // OTP anti-abuse: lockout is keyed by the requesting device (deviceId sent
  // by the app) or IP — never by the target phone number, so entering someone
  // else's number cannot lock them out. Codes allow only 2 attempts.
  const OTP_LOCK_MS = 10 * 60 * 60 * 1000;
  const OTP_MAX_ATTEMPTS = 2;

  function sanitizeDeviceId(raw: unknown): string {
    const value = String(raw || '').trim();
    return /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(value) ? value : '';
  }

  function otpLockKey(req: Request, deviceIdRaw: unknown): string {
    const deviceId = sanitizeDeviceId(deviceIdRaw);
    if (deviceId) return `dev:${deviceId}`;
    return `ip:${getClientIp(req) || 'unknown'}`;
  }

  async function getOtpLockUntil(lockKey: string): Promise<number> {
    const row = (await db
      .prepare('SELECT locked_until FROM otp_locks WHERE lock_key = ?')
      .get(lockKey)) as { locked_until: number } | undefined;
    return Number(row?.locked_until || 0);
  }

  async function lockOtp(lockKey: string, until: number, reason: string): Promise<void> {
    await db
      .prepare(
        `INSERT INTO otp_locks (lock_key, locked_until, reason, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(lock_key) DO UPDATE SET locked_until = EXCLUDED.locked_until, reason = EXCLUDED.reason, created_at = EXCLUDED.created_at`
      )
      .run(lockKey, until, reason, Date.now());
  }

  app.post('/api/auth/request-otp', asyncHandler(async (req: Request, res: Response) => {
    try {
      const ip = getClientIp(req);
      const phone = normalizePhone(String(req.body?.phone || ''));
      const channel: 'sms' | 'voice' = req.body?.channel === 'voice' ? 'voice' : 'sms';
      const deviceId = sanitizeDeviceId(req.body?.deviceId);
      const lockKey = otpLockKey(req, deviceId);
      if (!phone) {
        res.status(400).json({
          error: 'INVALID_PHONE',
          message: 'يرجى إدخال رقم هاتف صحيح بالصيغة الدولية (مثال لليمن: +967771234567)',
        });
        return;
      }

      if (!checkRateLimit(`otp_ip_${ip}`, 25, 15 * 60_000) || !checkRateLimit(`otp_phone_${phone}`, 5, 60 * 60_000) || !checkRateLimit(`otp_lock_${lockKey}`, 10, 60 * 60_000)) {
        res.status(429).json({ error: 'RATE_LIMITED', message: 'تم تجاوز الحد المسموح لطلبات التحقق. يرجى الانتظار 15 دقيقة.' });
        return;
      }

      // Locked devices/IPs (failed/expired code within the last 10 hours)
      // cannot request a new code until the lock expires.
      const lockNow = Date.now();
      let lockedUntil = await getOtpLockUntil(lockKey);
      if (!lockedUntil) {
        const lastAuthChallenge = (await db
          .prepare(
            `SELECT expires_at FROM otp_challenges
             WHERE purpose = 'auth' AND consumed_at IS NULL AND (device_id = ? OR ip = ?)
             ORDER BY created_at DESC LIMIT 1`
          )
          .get(deviceId || '', ip)) as { expires_at: number } | undefined;
        if (lastAuthChallenge && Number(lastAuthChallenge.expires_at) < lockNow) {
          lockedUntil = Number(lastAuthChallenge.expires_at) + OTP_LOCK_MS;
          await lockOtp(lockKey, lockedUntil, 'expired_code');
        }
      }
      if (lockedUntil > lockNow) {
        const waitSeconds = Math.ceil((lockedUntil - lockNow) / 1000);
        const waitHours = Math.ceil(waitSeconds / 3600);
        res.status(429).json({
          error: 'OTP_LOCKED',
          waitSeconds,
          message: `تم إيقاف هذا الجهاز مؤقتاً بسبب محاولات تحقق فاشلة. لا يمكن طلب رمز جديد من هذا الجهاز إلا بعد ${waitHours} ساعة.`,
        });
        return;
      }
      if (lockedUntil) {
        await db.prepare('DELETE FROM otp_locks WHERE lock_key = ?').run(lockKey);
      }

      const existingSameChannel = await db
        .prepare(
          `SELECT resend_after FROM otp_challenges
           WHERE phone = ? AND purpose = 'auth' AND channel = ? AND consumed_at IS NULL
           ORDER BY created_at DESC LIMIT 1`
        )
        .get(phone, channel) as { resend_after: number } | undefined;

      const now = Date.now();
      if (existingSameChannel && existingSameChannel.resend_after > now) {
        const waitSec = Math.ceil((existingSameChannel.resend_after - now) / 1000);
        res.status(429).json({
          error: 'RESEND_COOLDOWN',
          waitSeconds: waitSec,
          message:
            channel === 'voice'
              ? `يرجى الانتظار ${waitSec} ثانية قبل طلب مكالمة صوتية أخرى`
              : `يرجى الانتظار ${waitSec} ثانية قبل إعادة إرسال الرسالة`,
        });
        return;
      }

      if (!(await getAppSetting<boolean>('registration_enabled', true))) {
        const existingUserRow = await db.prepare('SELECT id FROM users WHERE phone = ?').get(phone);
        if (!existingUserRow) {
          res.status(403).json({ error: 'REGISTRATION_DISABLED', message: 'التسجيل مغلق حالياً من لوحة التحكم' });
          return;
        }
      }

      const code = generateOtpCode();
      const challengeId = generateId('otp');
      const resendAfter = now + 60_000;
      const expiresAt = now + 5 * 60_000;

      await db.prepare(
        `INSERT INTO otp_challenges (id, phone, purpose, channel, code_hash, expires_at, attempts, resend_after, created_at, ip, device_id)
         VALUES (?, ?, 'auth', ?, ?, ?, 0, ?, ?, ?, ?)`
      ).run(challengeId, phone, channel, hashSecret(code), expiresAt, resendAfter, now, ip, deviceId || null);

      const delivery = isTwilioVerifyConfigured()
        ? await sendVerifyOtp(phone, channel)
        : channel === 'voice'
          ? await sendVoiceOtp(phone, code)
          : await sendSmsOtp(phone, code);
      await logAudit(null, 'OTP_REQUESTED', `phone=${maskPhone(phone)} channel=${channel} mode=${delivery.mode}`, ip);

      res.json({
        challengeId,
        expiresAt,
        resendWaitSeconds: 60,
        voiceFallbackWaitSeconds: 0,
        deliveryMode: delivery.mode,
        channel,
        sandboxOtp: delivery.sandboxCode,
      });
    } catch (err) {
      res.status(502).json({ error: 'OTP_SEND_FAILED', message: (err as Error).message });
    }
  }));

  app.post('/api/auth/verify-otp', asyncHandler(async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    const deviceId = sanitizeDeviceId(req.body?.deviceId);
    const lockKey = otpLockKey(req, deviceId);
    const challengeId = String(req.body?.challengeId || '');
    const code = normalizeDigits(String(req.body?.code || '')).trim();
    const displayNameInput = String(req.body?.displayName || '').trim();
    const deviceName = String(req.body?.deviceName || 'Web Browser').slice(0, 80);
    const deviceOs = String(req.body?.deviceOs || 'Web / PWA').slice(0, 40);

    if (!challengeId || !/^\d{6}$/.test(code)) {
      res.status(400).json({ error: 'INVALID_INPUT', message: 'يرجى إدخال رمز التحقق المكون من 6 أرقام' });
      return;
    }

    const challenge = await db
      .prepare('SELECT * FROM otp_challenges WHERE id = ? AND purpose = ?')
      .get(challengeId, 'auth') as Record<string, unknown> | undefined;

    if (!challenge || challenge.consumed_at) {
      res.status(400).json({ error: 'INVALID_CHALLENGE', message: 'انتهت صلاحية جلسة التحقق، اطلب رمزاً جديداً' });
      return;
    }

    const now = Date.now();
    if (Number(challenge.expires_at) < now) {
      await db.prepare('UPDATE otp_challenges SET consumed_at = ? WHERE id = ?').run(now, challengeId);
      await lockOtp(lockKey, now + OTP_LOCK_MS, 'expired_code');
      await logAudit(null, 'OTP_PHONE_LOCKED', `phone=${maskPhone(String(challenge.phone))} reason=expired_code`, ip);
      res.status(400).json({
        error: 'OTP_EXPIRED',
        lockedHours: 10,
        message: 'انتهت صلاحية رمز التحقق (5 دقائق). تم إيقاف هذا الجهاز عن طلب رموز جديدة لمدة 10 ساعات.',
      });
      return;
    }

    if (Number(challenge.attempts) >= OTP_MAX_ATTEMPTS) {
      await db.prepare('UPDATE otp_challenges SET consumed_at = ? WHERE id = ?').run(now, challengeId);
      await lockOtp(lockKey, now + OTP_LOCK_MS, 'max_attempts');
      await logAudit(null, 'OTP_PHONE_LOCKED', `phone=${maskPhone(String(challenge.phone))} reason=max_attempts`, ip);
      res.status(429).json({ error: 'OTP_MAX_ATTEMPTS', lockedHours: 10, message: 'تم تجاوز عدد المحاولات المسموحة لهذا الرمز. تم إيقاف هذا الجهاز عن طلب رموز جديدة لمدة 10 ساعات.' });
      return;
    }

    let codeValid: boolean;
    if (isTwilioVerifyConfigured()) {
      try {
        codeValid = await checkTwilioVerification(String(challenge.phone), code);
      } catch (verifyErr) {
        res.status(400).json({ error: 'VERIFY_FAILED', message: (verifyErr as Error).message });
        return;
      }
    } else {
      codeValid = verifySecret(code, String(challenge.code_hash));
    }

    if (!codeValid) {
      const newAttempts = Number(challenge.attempts) + 1;
      await db.prepare('UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = ?').run(challengeId);
      const remaining = OTP_MAX_ATTEMPTS - newAttempts;
      if (remaining <= 0) {
        await db.prepare('UPDATE otp_challenges SET consumed_at = ? WHERE id = ?').run(now, challengeId);
        await lockOtp(lockKey, now + OTP_LOCK_MS, 'max_attempts');
        await logAudit(null, 'OTP_PHONE_LOCKED', `phone=${maskPhone(String(challenge.phone))} reason=max_attempts`, ip);
        res.status(429).json({
          error: 'OTP_MAX_ATTEMPTS',
          lockedHours: 10,
          message: 'رمز التحقق غير صحيح وتم استنفاد المحاولتين. تم إيقاف هذا الجهاز عن طلب رموز جديدة لمدة 10 ساعات.',
        });
        return;
      }
      res.status(400).json({
        error: 'WRONG_OTP',
        remainingAttempts: remaining,
        message: `رمز التحقق غير صحيح. المحاولات المتبقية: ${remaining}`,
      });
      return;
    }

    await db.prepare('UPDATE otp_challenges SET consumed_at = ? WHERE id = ?').run(now, challengeId);
    await db.prepare('DELETE FROM otp_locks WHERE lock_key = ?').run(lockKey);

    const phone = String(challenge.phone);
    let user = await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE phone = ?`).get(phone);
    let isNewUser = false;

    if (!user) {
      isNewUser = true;
      const totalUsersRow = await db.prepare('SELECT COUNT(*) AS cnt FROM users').get() as { cnt: number };
      const adminPhoneEnv = process.env.ADMIN_PHONE ? normalizePhone(process.env.ADMIN_PHONE) : null;
      // When ADMIN_PHONE is configured only that number becomes admin; otherwise the very first account does.
      const role = adminPhoneEnv ? (adminPhoneEnv === phone ? 'admin' : 'user') : (Number(totalUsersRow.cnt) === 0 ? 'admin' : 'user');
      const userId = generateId('usr');
      const fallbackName = displayNameInput || `مستخدم ${phone.slice(-4)}`;

      await db.prepare(
        `INSERT INTO users (id, phone, display_name, role, last_seen_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(userId, phone, fallbackName, role, now, now);

      user = requireDatabaseRow(await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = ?`).get(userId));
    } else if (Number(user.is_banned) === 1) {
      res.status(403).json({ error: 'ACCOUNT_BANNED', message: 'تم إيقاف هذا الحساب من قبل الإدارة' });
      return;
    }

    const token = generateToken();
    const sessionId = generateId('ses');
    const hasPin = Number(user.two_fa_enabled) === 1;
    const hasTotp = Number(user.totp_enabled) === 1;
    const twoFaEnabled = hasPin || hasTotp;
    const isVerified2fa = twoFaEnabled ? 0 : 1;

    await db.prepare(
      `INSERT INTO sessions (id, user_id, token_hash, device_name, device_os, ip_address, is_verified_2fa, last_active_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(sessionId, user.id, sha256Hex(token), deviceName, deviceOs, ip, isVerified2fa, now, now);

    setSessionCookie(res, req, token);
    await logAudit(String(user.id), 'LOGIN_OTP_VERIFIED', `session=${sessionId} twoFa=${twoFaEnabled}`, ip);

    res.json({
      token,
      sessionId,
      isNewUser,
      requires2FA: twoFaEnabled,
      twoFaMethods: {
        pin: hasPin,
        totp: hasTotp,
        phoneCall: !String(user.phone || '').startsWith('google:'),
      },
      user: twoFaEnabled
        ? { id: user.id, displayName: user.display_name, hasRecoveryEmail: Number(user.recovery_email_verified) === 1 }
        : await signUserAvatar(user),
    });
  }));

  // ------------------------------------------------------------------
  // QR LINKED LOGIN (WhatsApp-Web style): the browser shows a QR code, the
  // phone app scans it and confirms with its authenticated session, then the
  // browser polls once to receive its own session token.
  // ------------------------------------------------------------------
  const QR_LINK_TTL_MS = 60 * 1000;

  app.post('/api/auth/qr/start', asyncHandler(async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (!checkRateLimit(`qr_start_ip_${ip}`, 20, 15 * 60_000)) {
      res.status(429).json({ error: 'RATE_LIMITED', message: 'تم تجاوز الحد المسموح. يرجى الانتظار قليلاً ثم حاول مرة أخرى.' });
      return;
    }
    const now = Date.now();
    await db.prepare('DELETE FROM qr_login_links WHERE expires_at < ?').run(now - 5 * 60_000);
    const linkId = generateId('qrl');
    const qrToken = generateToken();
    const pollSecret = generateToken();
    const expiresAt = now + QR_LINK_TTL_MS;
    await db.prepare(
      `INSERT INTO qr_login_links (id, token_hash, poll_secret_hash, status, expires_at, created_at)
       VALUES (?, ?, ?, 'pending', ?, ?)`
    ).run(linkId, sha256Hex(qrToken), sha256Hex(pollSecret), expiresAt, now);
    res.json({ linkId, qrToken, pollSecret, expiresAt });
  }));

  app.post('/api/auth/qr/poll', asyncHandler(async (req: Request, res: Response) => {
    const linkId = String(req.body?.linkId || '');
    const pollSecret = String(req.body?.pollSecret || '');
    if (!linkId || !pollSecret) {
      res.status(400).json({ error: 'INVALID_INPUT', message: 'بيانات الربط غير مكتملة' });
      return;
    }
    const link = (await db.prepare('SELECT * FROM qr_login_links WHERE id = ?').get(linkId)) as Record<string, unknown> | undefined;
    if (!link || sha256Hex(pollSecret) !== String(link.poll_secret_hash)) {
      res.status(400).json({ error: 'INVALID_LINK', message: 'رابط الربط غير صالح' });
      return;
    }
    const now = Date.now();
    if (String(link.status) === 'pending' && Number(link.expires_at) < now) {
      res.json({ status: 'expired' });
      return;
    }
    if (String(link.status) === 'denied') {
      res.json({ status: 'denied' });
      return;
    }
    if (String(link.status) !== 'approved' || !link.session_token_raw) {
      res.json({ status: 'pending' });
      return;
    }
    const rawToken = String(link.session_token_raw);
    const sessionId = String(link.session_id || '');
    await db.prepare('UPDATE qr_login_links SET session_token_raw = NULL, status = ? WHERE id = ?').run('consumed', linkId);
    const user = await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = ?`).get(String(link.user_id));
    if (!user) {
      res.status(400).json({ error: 'INVALID_LINK', message: 'لم يعد الحساب موجوداً' });
      return;
    }
    const hasPin = Number(user.two_fa_enabled) === 1;
    const hasTotp = Number(user.totp_enabled) === 1;
    const twoFaEnabled = hasPin || hasTotp;
    res.json({
      status: 'approved',
      token: rawToken,
      sessionId,
      requires2FA: twoFaEnabled,
      twoFaMethods: {
        pin: hasPin,
        totp: hasTotp,
        phoneCall: !String(user.phone || '').startsWith('google:'),
      },
      user: twoFaEnabled
        ? { id: user.id, displayName: user.display_name, hasRecoveryEmail: Number(user.recovery_email_verified) === 1 }
        : await signUserAvatar(user),
    });
  }));

  app.post('/api/auth/qr/confirm', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    const qrToken = String(req.body?.qrToken || req.body?.token || '').trim();
    if (!qrToken) {
      res.status(400).json({ error: 'INVALID_INPUT', message: 'رمز QR غير صالح' });
      return;
    }
    const link = (await db.prepare('SELECT * FROM qr_login_links WHERE token_hash = ?').get(sha256Hex(qrToken))) as Record<string, unknown> | undefined;
    const now = Date.now();
    if (!link || String(link.status) !== 'pending' || Number(link.expires_at) < now) {
      res.status(400).json({ error: 'INVALID_LINK', message: 'انتهت صلاحية رمز QR أو تم استخدامه. اطلب رمزاً جديداً من المتصفح.' });
      return;
    }
    const userId = req.auth!.userId;
    const user = await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = ?`).get(userId);
    if (!user || Number(user.is_banned) === 1) {
      res.status(403).json({ error: 'ACCOUNT_BANNED', message: 'تم إيقاف هذا الحساب من قبل الإدارة' });
      return;
    }
    const twoFaEnabled = Number(user.two_fa_enabled) === 1 || Number(user.totp_enabled) === 1;
    const token = generateToken();
    const sessionId = generateId('ses');
    await db.prepare(
      `INSERT INTO sessions (id, user_id, token_hash, device_name, device_os, ip_address, is_verified_2fa, last_active_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(sessionId, userId, sha256Hex(token), 'Web Browser (QR Linked)', 'Web', ip, twoFaEnabled ? 0 : 1, now, now);
    await db.prepare(
      `UPDATE qr_login_links SET status = 'approved', user_id = ?, session_id = ?, session_token_raw = ?, decided_at = ? WHERE id = ?`
    ).run(userId, sessionId, token, now, String(link.id));
    await logAudit(userId, 'LOGIN_QR_CONFIRMED', `session=${sessionId} link=${String(link.id)}`, ip);
    res.json({ ok: true });
  }));

  app.post('/api/auth/qr/reject', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const qrToken = String(req.body?.qrToken || req.body?.token || '').trim();
    if (!qrToken) {
      res.status(400).json({ error: 'INVALID_INPUT', message: 'رمز QR غير صالح' });
      return;
    }
    await db.prepare(
      `UPDATE qr_login_links SET status = 'denied', decided_at = ? WHERE token_hash = ? AND status = 'pending'`
    ).run(Date.now(), sha256Hex(qrToken));
    res.json({ ok: true });
  }));

  app.post('/api/auth/google', asyncHandler(async (req: Request, res: Response) => {
    try {
      const ip = getClientIp(req);
      if (!checkRateLimit(`google_ip_${ip}`, 30, 15 * 60_000)) {
        res.status(429).json({ error: 'RATE_LIMITED', message: 'تم تجاوز الحد المسموح لمحاولات الدخول، حاول بعد 15 دقيقة' });
        return;
      }

      const idToken = String(req.body?.idToken || '').trim();
      const deviceName = String(req.body?.deviceName || 'Android / Web').slice(0, 80);
      const deviceOs = String(req.body?.deviceOs || 'Web / Android').slice(0, 40);

      if (!idToken) {
        res.status(400).json({ error: 'MISSING_TOKEN', message: 'رمز التحقق من Google مطلوب' });
        return;
      }

      const verified = await verifyGoogleOrFirebaseIdToken(idToken);
      const now = Date.now();
      const verifiedEmail = verified.email && verified.emailVerified ? verified.email : null;

      let user = verified.firebaseUid
        ? await db
            .prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE google_uid = ? OR google_uid = ? LIMIT 1`)
            .get(verified.canonicalUid, verified.firebaseUid)
        : await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE google_uid = ? LIMIT 1`).get(verified.canonicalUid);

      if (!user && verifiedEmail) {
        user = await db
          .prepare(
            `SELECT ${SAFE_USER_COLUMNS} FROM users
             WHERE LOWER(google_email) = LOWER(?)
                OR (LOWER(recovery_email) = LOWER(?) AND recovery_email_verified = 1)
             LIMIT 1`
          )
          .get(verifiedEmail, verifiedEmail);
      }

      let isNewUser = false;
      if (!user) {
        isNewUser = true;
        const totalUsersRow = await db.prepare('SELECT COUNT(*) AS cnt FROM users').get() as { cnt: number };
        const role = !process.env.ADMIN_PHONE && Number(totalUsersRow.cnt) === 0 ? 'admin' : 'user';
        const userId = generateId('usr');
        const placeholderPhone = `google:${verified.canonicalUid}`;
        const fallbackName = (
          verified.displayName ||
          (verifiedEmail ? verifiedEmail.split('@')[0] : '') ||
          'مستخدم الثريا'
        ).slice(0, 60);
        const safeAvatar = verified.photoUrl.startsWith('https://') ? verified.photoUrl.slice(0, 500) : '';

        await db.prepare(
          `INSERT INTO users (
             id, phone, google_uid, google_email, display_name, avatar_url, role,
             recovery_email, recovery_email_verified, last_seen_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          userId,
          placeholderPhone,
          verified.canonicalUid,
          verifiedEmail,
          fallbackName,
          safeAvatar,
          role,
          verifiedEmail,
          verifiedEmail ? 1 : 0,
          now,
          now
        );

        user = requireDatabaseRow(await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = ?`).get(userId));
      } else {
        if (Number(user.is_banned) === 1) {
          res.status(403).json({ error: 'ACCOUNT_BANNED', message: 'تم إيقاف هذا الحساب من قبل الإدارة' });
          return;
        }
        const safeAvatar = verified.photoUrl.startsWith('https://') ? verified.photoUrl.slice(0, 500) : '';
        await db.prepare(
          `UPDATE users
           SET google_uid = ?,
               google_email = COALESCE(?, google_email),
               avatar_url = CASE WHEN avatar_url = '' AND ? != '' THEN ? ELSE avatar_url END,
               recovery_email = CASE WHEN recovery_email IS NULL AND ? IS NOT NULL THEN ? ELSE recovery_email END,
               recovery_email_verified = CASE WHEN recovery_email IS NULL AND ? IS NOT NULL THEN 1 ELSE recovery_email_verified END,
               last_seen_at = ?
           WHERE id = ?`
        ).run(
          verified.canonicalUid,
          verifiedEmail,
          safeAvatar,
          safeAvatar,
          verifiedEmail,
          verifiedEmail,
          verifiedEmail,
          now,
          user.id
        );
        user = requireDatabaseRow(await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = ?`).get(user.id));
      }

      const token = generateToken();
      const sessionId = generateId('ses');
      const hasPin = Number(user.two_fa_enabled) === 1;
      const hasTotp = Number(user.totp_enabled) === 1;
      const twoFaEnabled = hasPin || hasTotp;
      const isVerified2fa = twoFaEnabled ? 0 : 1;

      await db.prepare(
        `INSERT INTO sessions (id, user_id, token_hash, device_name, device_os, ip_address, is_verified_2fa, last_active_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(sessionId, user.id, sha256Hex(token), deviceName, deviceOs, ip, isVerified2fa, now, now);

      setSessionCookie(res, req, token);
      await logAudit(
        String(user.id),
        'LOGIN_GOOGLE_VERIFIED',
        `provider=${verified.provider} session=${sessionId} twoFa=${twoFaEnabled}`,
        ip
      );

      res.json({
        token,
        sessionId,
        isNewUser,
        requires2FA: twoFaEnabled,
        twoFaMethods: {
          pin: hasPin,
          totp: hasTotp,
          phoneCall: !String(user.phone || '').startsWith('google:'),
        },
        user: twoFaEnabled
          ? { id: user.id, displayName: user.display_name, hasRecoveryEmail: Number(user.recovery_email_verified) === 1 }
          : await signUserAvatar(user),
      });
    } catch (err) {
      if (err instanceof GoogleAuthVerifyError) {
        res.status(err.status).json({ error: err.code, message: err.message });
        return;
      }
      res.status(500).json({ error: 'GOOGLE_AUTH_FAILED', message: 'تعذر إتمام تسجيل الدخول عبر Google' });
    }
  }));

  app.get('/api/auth/me', asyncHandler(requireAnySession), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    if (!auth.isVerified2fa) {
      res.json({
        authenticated: true,
        requires2FA: true,
        twoFaMethods: {
          pin: Number(auth.user.two_fa_enabled) === 1,
          totp: Number(auth.user.totp_enabled) === 1,
          phoneCall: !String(auth.user.phone || '').startsWith('google:'),
        },
        sessionId: auth.sessionId,
        user: {
          id: auth.user.id,
          displayName: auth.user.display_name,
          hasRecoveryEmail: Number(auth.user.recovery_email_verified) === 1,
        },
      });
      return;
    }

    const twoFaEnabled = Number(auth.user.two_fa_enabled) === 1 || Number(auth.user.totp_enabled) === 1;
    const lastVerified = Number(auth.user.pin_last_verified_at || 0);
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    const periodicPinDue = twoFaEnabled && lastVerified > 0 && Date.now() - lastVerified > sevenDaysMs;

    res.json({
      authenticated: true,
      requires2FA: false,
      periodicPinDue,
      sessionId: auth.sessionId,
      user: await signUserAvatar(auth.user),
    });
  }));

  app.post('/api/auth/logout', asyncHandler(requireAnySession), asyncHandler(async (req: Request, res: Response) => {
    const sessionId = req.auth!.sessionId;
    await db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?').run(Date.now(), sessionId);
    disconnectSessionSockets(sessionId);
    clearSessionCookie(res, req);
    res.json({ ok: true });
  }));

  app.post('/api/auth/logout-all', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const userId = req.auth!.userId;
    const currentId = req.auth!.sessionId;
    const others = await db
      .prepare('SELECT id FROM sessions WHERE user_id = ? AND id != ? AND revoked_at IS NULL')
      .all(userId, currentId) as Array<{ id: string }>;
    await db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id != ?').run(Date.now(), userId, currentId);
    for (const o of others) disconnectSessionSockets(o.id);
    res.json({ ok: true, revokedCount: others.length });
  }));

  // Account recovery via verified recovery email when user lost access to phone/SIM
  app.post('/api/auth/recover/request', asyncHandler(async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    const phone = normalizePhone(String(req.body?.phone || ''));
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!phone || !email) {
      res.status(400).json({ error: 'INVALID_INPUT', message: 'أدخل رقم الهاتف المسجل وبريد الاستعادة' });
      return;
    }
    if (!checkRateLimit(`acct_rec_${ip}`, 10, 15 * 60_000)) {
      res.status(429).json({ error: 'RATE_LIMITED', message: 'تم تجاوز الحد المسموح، حاول لاحقاً' });
      return;
    }
    const user = await db
      .prepare('SELECT id, recovery_email, recovery_email_verified FROM users WHERE phone = ?')
      .get(phone) as { id: string; recovery_email: string | null; recovery_email_verified: number } | undefined;

    if (!user || user.recovery_email_verified !== 1 || (user.recovery_email || '').toLowerCase() !== email) {
      res.status(400).json({ error: 'RECOVERY_MISMATCH', message: 'لا يوجد بريد استعادة موثق مطابق لهذا الرقم' });
      return;
    }

    const code = generateOtpCode();
    const challengeId = generateId('rec');
    const now = Date.now();
    await db.prepare(
      `INSERT INTO email_challenges (id, user_id, email, purpose, code_hash, expires_at, created_at)
       VALUES (?, ?, ?, 'account_recovery', ?, ?, ?)`
    ).run(challengeId, user.id, email, hashSecret(code), now + 10 * 60_000, now);

    try {
      const delivery = await sendRecoveryEmail(email, code, 'استعادة الحساب');
      res.json({ challengeId, deliveryMode: delivery.mode, sandboxCode: delivery.sandboxCode });
    } catch (err) {
      await logAudit(user.id, 'ACCOUNT_RECOVERY_DELIVERY_FAILED', (err as Error).message, ip);
      res.status(503).json({
        error: 'RECOVERY_DELIVERY_UNAVAILABLE',
        message: 'خدمة إرسال رمز الاستعادة غير متاحة حالياً. لم يتم إرسال أي رمز؛ يرجى المحاولة لاحقاً.',
      });
    }
  }));

  app.post('/api/auth/recover/confirm', asyncHandler(async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (!checkRateLimit(`acct_rec_conf_${ip}`, 15, 15 * 60_000)) {
      res.status(429).json({ error: 'RATE_LIMITED', message: 'محاولات كثيرة، يرجى الانتظار لاحقاً' });
      return;
    }
    const challengeId = String(req.body?.challengeId || '');
    const code = normalizeDigits(String(req.body?.code || '')).trim();
    const newPhoneRaw = String(req.body?.newPhone || '').trim();
    const newPhone = newPhoneRaw ? normalizePhone(newPhoneRaw) : null;

    if (newPhoneRaw && !newPhone) {
      res.status(400).json({ error: 'INVALID_PHONE', message: 'رقم الهاتف الجديد غير صالح بالصيغة الدولية' });
      return;
    }

    if (!challengeId || !/^\d{6}$/.test(code)) {
      res.status(400).json({ error: 'INVALID_INPUT', message: 'أدخل رمز الاستعادة المكون من 6 أرقام' });
      return;
    }

    const ch = await db
      .prepare("SELECT * FROM email_challenges WHERE id = ? AND purpose = 'account_recovery'")
      .get(challengeId) as Record<string, unknown> | undefined;
    if (!ch || ch.consumed_at || Number(ch.expires_at) < Date.now() || Number(ch.attempts) >= 5) {
      res.status(400).json({ error: 'INVALID_CHALLENGE', message: 'انتهت صلاحية رمز الاستعادة' });
      return;
    }

    if (!verifySecret(code, String(ch.code_hash))) {
      await db.prepare('UPDATE email_challenges SET attempts = attempts + 1 WHERE id = ?').run(challengeId);
      res.status(400).json({ error: 'WRONG_CODE', message: 'رمز الاستعادة غير صحيح' });
      return;
    }

    const userId = String(ch.user_id);
    if (newPhone) {
      const taken = await db.prepare('SELECT id FROM users WHERE phone = ? AND id != ?').get(newPhone, userId);
      if (taken) {
        res.status(409).json({ error: 'PHONE_TAKEN', message: 'رقم الهاتف الجديد مستخدم بالفعل' });
        return;
      }
      await db.prepare('UPDATE users SET phone = ? WHERE id = ?').run(newPhone, userId);
    }

    const now = Date.now();
    await db.prepare('UPDATE email_challenges SET consumed_at = ? WHERE id = ?').run(now, challengeId);
    // Revoke old sessions for safety on account recovery
    const oldSessions = await db.prepare('SELECT id FROM sessions WHERE user_id = ? AND revoked_at IS NULL').all(userId) as Array<{ id: string }>;
    await db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ?').run(now, userId);
    for (const s of oldSessions) disconnectSessionSockets(s.id);

    const user = requireDatabaseRow(await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = ?`).get(userId));
    const token = generateToken();
    const sessionId = generateId('ses');
    const hasPin = Number(user.two_fa_enabled) === 1;
    const hasTotp = Number(user.totp_enabled) === 1;
    const twoFaEnabled = hasPin || hasTotp;

    await db.prepare(
      `INSERT INTO sessions (id, user_id, token_hash, device_name, device_os, ip_address, is_verified_2fa, last_active_at, created_at)
       VALUES (?, ?, ?, 'Recovered Device', 'Web / PWA', ?, ?, ?, ?)`
    ).run(sessionId, userId, sha256Hex(token), ip, twoFaEnabled ? 0 : 1, now, now);

    setSessionCookie(res, req, token);
    await logAudit(userId, 'ACCOUNT_RECOVERED', `newPhone=${newPhone ? maskPhone(newPhone) : 'unchanged'}`, ip);

    res.json({
      token,
      sessionId,
      requires2FA: twoFaEnabled,
      twoFaMethods: {
        pin: hasPin,
        totp: hasTotp,
        phoneCall: !String(user.phone || '').startsWith('google:'),
      },
      user: twoFaEnabled
        ? { id: user.id, displayName: user.display_name, hasRecoveryEmail: Number(user.recovery_email_verified) === 1 }
        : await signUserAvatar(user),
    });
  }));

  // ------------------------------------------------------------------
  // 2. TWO-STEP VERIFICATION (6-DIGIT PIN & GOOGLE AUTHENTICATOR TOTP)
  // ------------------------------------------------------------------
  app.post('/api/2fa/verify', asyncHandler(requireAnySession), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    const ip = getClientIp(req);
    const pin = normalizeDigits(String(req.body?.pin || '')).trim();
    const totpCode = normalizeDigits(String(req.body?.totpCode || '')).trim();

    if (!pin && !totpCode) {
      res.status(400).json({ error: 'INVALID_INPUT', message: 'أدخل رمز PIN أو رمز Google Authenticator المكون من 6 أرقام' });
      return;
    }
    if (pin && !isValidPin(pin)) {
      res.status(400).json({ error: 'INVALID_PIN', message: 'رمز PIN يجب أن يتكون من 6 أرقام' });
      return;
    }
    if (totpCode && !/^\d{6}$/.test(totpCode)) {
      res.status(400).json({ error: 'INVALID_TOTP', message: 'رمز Google Authenticator يجب أن يتكون من 6 أرقام' });
      return;
    }

    const row = await db
      .prepare(
        'SELECT pin_hash, pin_failed_attempts, pin_locked_until, two_fa_enabled, totp_enabled, totp_secret_enc FROM users WHERE id = ?'
      )
      .get(auth.userId) as
      | {
          pin_hash: string | null;
          pin_failed_attempts: number;
          pin_locked_until: number;
          two_fa_enabled: number;
          totp_enabled: number;
          totp_secret_enc: string | null;
        }
      | undefined;

    if (!row || (row.two_fa_enabled !== 1 && row.totp_enabled !== 1)) {
      res.status(400).json({ error: 'TWO_FA_NOT_ENABLED' });
      return;
    }

    const now = Date.now();
    if (row.pin_locked_until && row.pin_locked_until > now) {
      const waitSec = Math.ceil((row.pin_locked_until - now) / 1000);
      res.status(429).json({
        error: 'PIN_LOCKED',
        waitSeconds: waitSec,
        message: `تم قفل التحقق مؤقتاً بسبب محاولات خاطئة. حاول بعد ${waitSec} ثانية`,
      });
      return;
    }

    let verified = false;
    if (totpCode && row.totp_enabled === 1) {
      const secretBase32 = decryptAtRest(row.totp_secret_enc);
      if (secretBase32 && verifyTotpCode(secretBase32, totpCode)) {
        verified = true;
      }
    } else if (pin && row.two_fa_enabled === 1) {
      if (verifySecret(pin, row.pin_hash)) {
        verified = true;
      }
    }

    if (!verified) {
      const nextFails = (row.pin_failed_attempts || 0) + 1;
      let lockUntil = 0;
      if (nextFails >= 8) lockUntil = now + 30 * 60_000;
      else if (nextFails >= 5) lockUntil = now + 5 * 60_000;

      await db.prepare('UPDATE users SET pin_failed_attempts = ?, pin_locked_until = ? WHERE id = ?').run(
        nextFails,
        lockUntil,
        auth.userId
      );
      await logAudit(auth.userId, 'PIN_FAILED', `attempts=${nextFails}`, ip);
      res.status(401).json({
        error: 'WRONG_PIN',
        attempts: nextFails,
        lockedUntil: lockUntil || null,
        message: lockUntil
          ? 'تم قفل الحساب مؤقتاً لحمايتك بعد عدة محاولات خاطئة'
          : 'رمز التحقق بخطوتين غير صحيح',
      });
      return;
    }

    await db.prepare('UPDATE users SET pin_failed_attempts = 0, pin_locked_until = 0, pin_last_verified_at = ? WHERE id = ?').run(
      now,
      auth.userId
    );
    await db.prepare('UPDATE sessions SET is_verified_2fa = 1 WHERE id = ?').run(auth.sessionId);
    const updatedUser = requireDatabaseRow(await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = ?`).get(auth.userId));
    await logAudit(auth.userId, totpCode ? 'TOTP_VERIFIED' : 'PIN_VERIFIED', `session=${auth.sessionId}`, ip);

    res.json({ ok: true, user: await signUserAvatar(updatedUser) });
  }));

  // Two-Step Verification fallback via Voice Call when SMS/PIN/Authenticator is unavailable
  app.post('/api/2fa/call/request', asyncHandler(requireAnySession), asyncHandler(async (req: Request, res: Response) => {
    try {
      const auth = req.auth!;
      const ip = getClientIp(req);
      const rawPhone = String(auth.user.phone || '');
      if (!rawPhone || rawPhone.startsWith('google:')) {
        res.status(400).json({
          error: 'NO_PHONE_LINKED',
          message: 'هذا الحساب مسجل عبر Google فقط ولا يملك رقم هاتف مرتبطاً لاستقبال المكالمة الصوتية.',
        });
        return;
      }

      if (!checkRateLimit(`2fa_call_${auth.userId}`, 8, 15 * 60_000)) {
        res.status(429).json({
          error: 'RATE_LIMITED',
          message: 'تم تجاوز الحد المسموح لطلبات التحقق عبر الاتصال. حاول بعد 15 دقيقة.',
        });
        return;
      }

      const existing = await db
        .prepare(
          `SELECT resend_after FROM otp_challenges
           WHERE target_user_id = ? AND purpose = 'two_fa_call' AND consumed_at IS NULL
           ORDER BY created_at DESC LIMIT 1`
        )
        .get(auth.userId) as { resend_after: number } | undefined;

      const now = Date.now();
      if (existing && existing.resend_after > now) {
        const waitSec = Math.ceil((existing.resend_after - now) / 1000);
        res.status(429).json({
          error: 'RESEND_COOLDOWN',
          waitSeconds: waitSec,
          message: `يرجى الانتظار ${waitSec} ثانية قبل طلب اتصال جديد`,
        });
        return;
      }

      const code = generateOtpCode();
      const challengeId = generateId('fcall');
      const resendAfter = now + 45_000;
      const expiresAt = now + 5 * 60_000;

      await db.prepare(
        `INSERT INTO otp_challenges (id, phone, target_user_id, purpose, channel, code_hash, expires_at, attempts, resend_after, created_at)
         VALUES (?, ?, ?, 'two_fa_call', 'voice', ?, ?, 0, ?, ?)`
      ).run(challengeId, rawPhone, auth.userId, hashSecret(code), expiresAt, resendAfter, now);

      const delivery = await sendVoiceOtp(rawPhone, code);
      await logAudit(auth.userId, 'TWO_FA_CALL_REQUESTED', `mode=${delivery.mode}`, ip);

      res.json({
        challengeId,
        maskedPhone: maskPhone(rawPhone),
        deliveryMode: delivery.mode,
        resendWaitSeconds: 45,
        sandboxOtp: delivery.sandboxCode,
      });
    } catch (err) {
      res.status(502).json({ error: 'VOICE_2FA_FAILED', message: (err as Error).message });
    }
  }));

  app.post('/api/2fa/call/verify', asyncHandler(requireAnySession), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    const ip = getClientIp(req);
    if (!checkRateLimit(`2fa_call_v_${auth.userId}`, 12, 15 * 60_000)) {
      res.status(429).json({ error: 'RATE_LIMITED', message: 'تم تجاوز عدد المحاولات المسموح، حاول لاحقاً' });
      return;
    }

    const challengeId = String(req.body?.challengeId || '');
    const code = normalizeDigits(String(req.body?.code || '')).trim();
    if (!challengeId || !/^\d{6}$/.test(code)) {
      res.status(400).json({ error: 'INVALID_INPUT', message: 'أدخل الرمز السداسي الذي تم إبلاغك به في الاتصال' });
      return;
    }

    const ch = await db
      .prepare("SELECT * FROM otp_challenges WHERE id = ? AND target_user_id = ? AND purpose = 'two_fa_call'")
      .get(challengeId, auth.userId) as Record<string, unknown> | undefined;

    const now = Date.now();
    if (!ch || ch.consumed_at || Number(ch.expires_at) < now || Number(ch.attempts) >= 5) {
      res.status(400).json({ error: 'INVALID_CHALLENGE', message: 'انتهت صلاحية رمز الاتصال، اطلب اتصالاً جديداً' });
      return;
    }

    if (!verifySecret(code, String(ch.code_hash))) {
      await db.prepare('UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = ?').run(challengeId);
      const remaining = 5 - (Number(ch.attempts) + 1);
      res.status(400).json({
        error: 'WRONG_OTP',
        remainingAttempts: remaining,
        message: `رمز الاتصال غير صحيح. المحاولات المتبقية: ${remaining}`,
      });
      return;
    }

    await db.prepare('UPDATE otp_challenges SET consumed_at = ? WHERE id = ?').run(now, challengeId);
    await db.prepare('UPDATE users SET pin_failed_attempts = 0, pin_locked_until = 0, pin_last_verified_at = ? WHERE id = ?').run(
      now,
      auth.userId
    );
    await db.prepare('UPDATE sessions SET is_verified_2fa = 1 WHERE id = ?').run(auth.sessionId);
    const updatedUser = requireDatabaseRow(await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = ?`).get(auth.userId));
    await logAudit(auth.userId, 'TWO_FA_CALL_VERIFIED', `session=${auth.sessionId}`, ip);

    res.json({ ok: true, user: await signUserAvatar(updatedUser) });
  }));

  // Google Authenticator (TOTP RFC 6238) setup, confirm, and disable
  app.post('/api/2fa/totp/setup', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    if (Number(auth.user.totp_enabled) === 1) {
      res.status(409).json({ error: 'ALREADY_ENABLED', message: 'Google Authenticator مفعّل بالفعل — عطّله أولاً قبل إعادة الربط' });
      return;
    }
    const secretBase32 = generateTotpSecretBase32();
    const rawPhone = String(auth.user.phone || '');
    const cleanPhone = rawPhone && !rawPhone.startsWith('google:') ? rawPhone : '';
    const label = String(cleanPhone || auth.user.google_email || auth.user.display_name || auth.userId);
    const otpauthUri = buildOtpAuthUri(label, secretBase32);
    const qrDataUrl = await QRCode.toDataURL(otpauthUri, { width: 240, margin: 1 });

    await db.prepare('UPDATE users SET totp_pending_enc = ? WHERE id = ?').run(encryptAtRest(secretBase32), auth.userId);
    res.json({ secretBase32, otpauthUri, qrDataUrl });
  }));

  app.post('/api/2fa/totp/confirm', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    if (!checkRateLimit(`totp_conf_${auth.userId}`, 10, 15 * 60_000)) {
      res.status(429).json({ error: 'RATE_LIMITED', message: 'تم تجاوز عدد المحاولات، حاول بعد 15 دقيقة' });
      return;
    }
    const code = normalizeDigits(String(req.body?.code || '')).trim();
    if (!/^\d{6}$/.test(code)) {
      res.status(400).json({ error: 'INVALID_TOTP', message: 'أدخل الرمز المكون من 6 أرقام من تطبيق Google Authenticator' });
      return;
    }

    const row = await db
      .prepare('SELECT totp_pending_enc FROM users WHERE id = ?')
      .get(auth.userId) as { totp_pending_enc: string | null } | undefined;
    const pendingSecret = decryptAtRest(row?.totp_pending_enc);
    if (!pendingSecret) {
      res.status(400).json({ error: 'NO_PENDING_TOTP', message: 'ابدأ إعداد Google Authenticator أولاً' });
      return;
    }

    if (!verifyTotpCode(pendingSecret, code)) {
      res.status(400).json({ error: 'WRONG_TOTP', message: 'الرمز غير صحيح — تأكد من تطابق وقت الهاتف مع الإنترنت' });
      return;
    }

    await db.prepare(
      'UPDATE users SET totp_enabled = 1, totp_secret_enc = ?, totp_pending_enc = NULL, pin_last_verified_at = ? WHERE id = ?'
    ).run(encryptAtRest(pendingSecret), Date.now(), auth.userId);
    await logAudit(auth.userId, 'TOTP_ENABLED', '', getClientIp(req));
    const updatedUser = requireDatabaseRow(await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = ?`).get(auth.userId));
    res.json({ ok: true, user: await signUserAvatar(updatedUser) });
  }));

  app.post('/api/2fa/totp/disable', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    if (!checkRateLimit(`totp_dis_${auth.userId}`, 10, 15 * 60_000)) {
      res.status(429).json({ error: 'RATE_LIMITED', message: 'تم تجاوز عدد المحاولات، حاول بعد 15 دقيقة' });
      return;
    }
    const code = normalizeDigits(String(req.body?.code || '')).trim();
    const row = await db
      .prepare('SELECT totp_enabled, totp_secret_enc, two_fa_enabled, pin_hash FROM users WHERE id = ?')
      .get(auth.userId) as
      | { totp_enabled: number; totp_secret_enc: string | null; two_fa_enabled: number; pin_hash: string | null }
      | undefined;

    if (!row || row.totp_enabled !== 1) {
      res.status(400).json({ error: 'NOT_ENABLED' });
      return;
    }

    const secretBase32 = decryptAtRest(row.totp_secret_enc);
    const validTotp = secretBase32 && /^\d{6}$/.test(code) && verifyTotpCode(secretBase32, code);
    const validPin = row.two_fa_enabled === 1 && isValidPin(code) && verifySecret(code, row.pin_hash);
    if (!validTotp && !validPin) {
      res.status(401).json({ error: 'WRONG_CODE', message: 'أدخل رمز Google Authenticator الصحيح لتأكيد التعطيل' });
      return;
    }

    await db.prepare('UPDATE users SET totp_enabled = 0, totp_secret_enc = NULL, totp_pending_enc = NULL WHERE id = ?').run(
      auth.userId
    );
    await logAudit(auth.userId, 'TOTP_DISABLED', '', getClientIp(req));
    const updatedUser = requireDatabaseRow(await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = ?`).get(auth.userId));
    res.json({ ok: true, user: await signUserAvatar(updatedUser) });
  }));

  app.post('/api/2fa/enable', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    if (Number(auth.user.two_fa_enabled) === 1) {
      res.status(409).json({ error: 'ALREADY_ENABLED', message: 'التحقق بخطوتين (PIN) مفعّل بالفعل — استخدم تغيير PIN' });
      return;
    }
    const pin = normalizeDigits(String(req.body?.pin || '')).trim();
    const recoveryEmail = String(req.body?.recoveryEmail || '').trim().toLowerCase();

    if (!isValidPin(pin)) {
      res.status(400).json({ error: 'INVALID_PIN', message: 'رمز PIN يجب أن يتكون من 6 أرقام فقط' });
      return;
    }
    if (recoveryEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recoveryEmail)) {
      res.status(400).json({ error: 'INVALID_EMAIL', message: 'البريد الإلكتروني غير صالح' });
      return;
    }

    const now = Date.now();
    const pinHash = hashSecret(pin);
    await db.prepare(
      `UPDATE users SET two_fa_enabled = 1, pin_hash = ?, pin_failed_attempts = 0, pin_locked_until = 0,
       pin_last_verified_at = ?, recovery_email = COALESCE(NULLIF(?, ''), recovery_email)
       WHERE id = ?`
    ).run(pinHash, now, recoveryEmail, auth.userId);

    await logAudit(auth.userId, 'TWO_FA_ENABLED', '', getClientIp(req));
    const updatedUser = requireDatabaseRow(await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = ?`).get(auth.userId));
    res.json({ ok: true, user: await signUserAvatar(updatedUser) });
  }));

  app.post('/api/2fa/change', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    if (!checkRateLimit(`2fa_chg_${auth.userId}`, 10, 15 * 60_000)) {
      res.status(429).json({ error: 'RATE_LIMITED', message: 'تم تجاوز عدد المحاولات، حاول بعد 15 دقيقة' });
      return;
    }
    const currentPin = normalizeDigits(String(req.body?.currentPin || '')).trim();
    const newPin = normalizeDigits(String(req.body?.newPin || '')).trim();

    if (!isValidPin(currentPin) || !isValidPin(newPin)) {
      res.status(400).json({ error: 'INVALID_PIN', message: 'يجب أن يتكون رمز PIN من 6 أرقام' });
      return;
    }

    const row = await db.prepare('SELECT pin_hash, two_fa_enabled FROM users WHERE id = ?').get(auth.userId) as
      | { pin_hash: string | null; two_fa_enabled: number }
      | undefined;

    if (!row || row.two_fa_enabled !== 1 || !verifySecret(currentPin, row.pin_hash)) {
      res.status(401).json({ error: 'WRONG_PIN', message: 'رمز PIN الحالي غير صحيح' });
      return;
    }

    await db.prepare('UPDATE users SET pin_hash = ?, pin_last_verified_at = ? WHERE id = ?').run(
      hashSecret(newPin),
      Date.now(),
      auth.userId
    );
    await logAudit(auth.userId, 'TWO_FA_CHANGED', '', getClientIp(req));
    res.json({ ok: true });
  }));

  app.post('/api/2fa/disable', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    if (!checkRateLimit(`2fa_dis_${auth.userId}`, 10, 15 * 60_000)) {
      res.status(429).json({ error: 'RATE_LIMITED', message: 'تم تجاوز عدد المحاولات، حاول بعد 15 دقيقة' });
      return;
    }
    const currentPin = normalizeDigits(String(req.body?.currentPin || '')).trim();
    const row = await db.prepare('SELECT pin_hash, two_fa_enabled FROM users WHERE id = ?').get(auth.userId) as
      | { pin_hash: string | null; two_fa_enabled: number }
      | undefined;

    if (!row || row.two_fa_enabled !== 1) {
      res.status(400).json({ error: 'NOT_ENABLED' });
      return;
    }
    if (!verifySecret(currentPin, row.pin_hash)) {
      res.status(401).json({ error: 'WRONG_PIN', message: 'رمز PIN الحالي غير صحيح' });
      return;
    }

    await db.prepare(
      'UPDATE users SET two_fa_enabled = 0, pin_hash = NULL, pin_failed_attempts = 0, pin_locked_until = 0 WHERE id = ?'
    ).run(auth.userId);
    await logAudit(auth.userId, 'TWO_FA_DISABLED', '', getClientIp(req));
    const updatedUser = requireDatabaseRow(await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = ?`).get(auth.userId));
    res.json({ ok: true, user: await signUserAvatar(updatedUser) });
  }));

  app.post('/api/2fa/periodic-confirm', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    if (!checkRateLimit(`2fa_per_${auth.userId}`, 12, 15 * 60_000)) {
      res.status(429).json({ error: 'RATE_LIMITED', message: 'تم تجاوز عدد المحاولات، حاول لاحقاً' });
      return;
    }
    const pin = normalizeDigits(String(req.body?.pin || '')).trim();
    const row = await db
      .prepare('SELECT pin_hash, two_fa_enabled, totp_enabled, totp_secret_enc FROM users WHERE id = ?')
      .get(auth.userId) as
      | { pin_hash: string | null; two_fa_enabled: number; totp_enabled: number; totp_secret_enc: string | null }
      | undefined;
    const validPin = row?.two_fa_enabled === 1 && verifySecret(pin, row.pin_hash);
    const secretBase32 = row?.totp_enabled === 1 ? decryptAtRest(row.totp_secret_enc) : null;
    const validTotp = Boolean(secretBase32 && verifyTotpCode(secretBase32, pin));
    if (!validPin && !validTotp) {
      res.status(401).json({ error: 'WRONG_PIN', message: 'رمز التحقق غير صحيح' });
      return;
    }
    await db.prepare('UPDATE users SET pin_last_verified_at = ? WHERE id = ?').run(Date.now(), auth.userId);
    res.json({ ok: true });
  }));

  app.post('/api/2fa/recovery-email/request', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'INVALID_EMAIL', message: 'البريد الإلكتروني غير صالح' });
      return;
    }
    const code = generateOtpCode();
    const challengeId = generateId('emv');
    const now = Date.now();
    await db.prepare(
      `INSERT INTO email_challenges (id, user_id, email, purpose, code_hash, expires_at, created_at)
       VALUES (?, ?, ?, 'verify_recovery_email', ?, ?, ?)`
    ).run(challengeId, auth.userId, email, hashSecret(code), now + 10 * 60_000, now);

    const delivery = await sendRecoveryEmail(email, code, 'توثيق بريد الاستعادة');
    res.json({ challengeId, deliveryMode: delivery.mode, sandboxCode: delivery.sandboxCode });
  }));

  app.post('/api/2fa/recovery-email/verify', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    const challengeId = String(req.body?.challengeId || '');
    const code = String(req.body?.code || '').trim();
    const ch = await db
      .prepare("SELECT * FROM email_challenges WHERE id = ? AND user_id = ? AND purpose = 'verify_recovery_email'")
      .get(challengeId, auth.userId) as Record<string, unknown> | undefined;

    if (!ch || ch.consumed_at || Number(ch.expires_at) < Date.now() || Number(ch.attempts) >= 5) {
      res.status(400).json({ error: 'INVALID_CHALLENGE', message: 'انتهت صلاحية الرمز' });
      return;
    }
    if (!verifySecret(code, String(ch.code_hash))) {
      await db.prepare('UPDATE email_challenges SET attempts = attempts + 1 WHERE id = ?').run(challengeId);
      res.status(400).json({ error: 'WRONG_CODE', message: 'رمز التحقق غير صحيح' });
      return;
    }

    await db.prepare('UPDATE email_challenges SET consumed_at = ? WHERE id = ?').run(Date.now(), challengeId);
    await db.prepare('UPDATE users SET recovery_email = ?, recovery_email_verified = 1 WHERE id = ?').run(ch.email, auth.userId);
    const updatedUser = requireDatabaseRow(await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = ?`).get(auth.userId));
    res.json({ ok: true, user: await signUserAvatar(updatedUser) });
  }));

  // Forgot PIN during 2FA gate
  app.post('/api/2fa/recover/request', asyncHandler(requireAnySession), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    const email = String(req.body?.email || '').trim().toLowerCase();
    const user = await db
      .prepare('SELECT recovery_email, recovery_email_verified FROM users WHERE id = ?')
      .get(auth.userId) as { recovery_email: string | null; recovery_email_verified: number } | undefined;

    if (!user || user.recovery_email_verified !== 1 || (user.recovery_email || '').toLowerCase() !== email) {
      res.status(400).json({ error: 'NO_VERIFIED_EMAIL', message: 'البريد الإلكتروني غير مطابق لبريد الاستعادة الموثق' });
      return;
    }

    const code = generateOtpCode();
    const challengeId = generateId('pinrec');
    const now = Date.now();
    await db.prepare(
      `INSERT INTO email_challenges (id, user_id, email, purpose, code_hash, expires_at, created_at)
       VALUES (?, ?, ?, 'pin_reset', ?, ?, ?)`
    ).run(challengeId, auth.userId, email, hashSecret(code), now + 10 * 60_000, now);

    const delivery = await sendRecoveryEmail(email, code, 'إعادة تعيين رمز التحقق بخطوتين');
    res.json({ challengeId, deliveryMode: delivery.mode, sandboxCode: delivery.sandboxCode });
  }));

  app.post('/api/2fa/recover/confirm', asyncHandler(requireAnySession), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    if (!checkRateLimit(`2fa_rec_${auth.userId}`, 10, 15 * 60_000)) {
      res.status(429).json({ error: 'RATE_LIMITED', message: 'محاولات كثيرة، يرجى الانتظار لاحقاً' });
      return;
    }
    const challengeId = String(req.body?.challengeId || '');
    const code = normalizeDigits(String(req.body?.code || '')).trim();
    const newPin = normalizeDigits(String(req.body?.newPin || '')).trim();

    if (!isValidPin(newPin)) {
      res.status(400).json({ error: 'INVALID_PIN', message: 'يرجى اختيار رمز PIN جديد من 6 أرقام' });
      return;
    }

    const ch = await db
      .prepare("SELECT * FROM email_challenges WHERE id = ? AND user_id = ? AND purpose = 'pin_reset'")
      .get(challengeId, auth.userId) as Record<string, unknown> | undefined;

    if (!ch || ch.consumed_at || Number(ch.expires_at) < Date.now() || Number(ch.attempts) >= 5) {
      res.status(400).json({ error: 'INVALID_CHALLENGE', message: 'انتهت صلاحية رمز الاستعادة' });
      return;
    }
    if (!verifySecret(code, String(ch.code_hash))) {
      await db.prepare('UPDATE email_challenges SET attempts = attempts + 1 WHERE id = ?').run(challengeId);
      res.status(400).json({ error: 'WRONG_CODE', message: 'رمز الاستعادة غير صحيح' });
      return;
    }

    const now = Date.now();
    await db.prepare('UPDATE email_challenges SET consumed_at = ? WHERE id = ?').run(now, challengeId);
    await db.prepare(
      'UPDATE users SET pin_hash = ?, pin_failed_attempts = 0, pin_locked_until = 0, pin_last_verified_at = ? WHERE id = ?'
    ).run(hashSecret(newPin), now, auth.userId);
    await db.prepare('UPDATE sessions SET is_verified_2fa = 1 WHERE id = ?').run(auth.sessionId);

    await logAudit(auth.userId, 'PIN_RESET_VIA_EMAIL', '', getClientIp(req));
    const updatedUser = requireDatabaseRow(await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = ?`).get(auth.userId));
    res.json({ ok: true, user: await signUserAvatar(updatedUser) });
  }));

  // ------------------------------------------------------------------
  // 3. WEBSOCKET TICKET & SESSIONS / LINKED DEVICES
  // ------------------------------------------------------------------
  app.post('/api/ws-ticket', asyncHandler(requireVerifiedAuth), asyncHandler((req: Request, res: Response) => {
    const ticket = issueWsTicket(req.auth!.userId, req.auth!.sessionId);
    res.json({ ticket });
  }));

  // Realtime fallback for hosting proxies that do not forward WebSocket upgrades:
  // long-lived Server-Sent Events stream + HTTP event endpoint sharing the same
  // authorization and delivery logic as /ws.
  app.get('/api/realtime/stream', asyncHandler(async (req: Request, res: Response) => {
    const auth = await authenticateRealtimeRequest(req);
    if (!auth) {
      res.status(401).json({ error: 'UNAUTHORIZED', message: 'جلسة غير صالحة للاتصال الفوري' });
      return;
    }
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write(': connected\n\n');

    let closed = false;
    const send = (serialized: string) => {
      if (closed || res.writableEnded) return;
      res.write(`data: ${serialized}\n\n`);
    };
    const heartbeat = setInterval(() => {
      if (!closed && !res.writableEnded) res.write(': ping\n\n');
    }, 15_000);
    const close = () => {
      if (closed || res.writableEnded) return;
      clearInterval(heartbeat);
      // Let the response close handler run registerRealtimeStream cleanup.
      // Marking closed here would skip cleanup and leave this user stuck online.
      res.end();
    };
    const cleanup = await registerRealtimeStream({
      userId: auth.userId,
      sessionId: auth.sessionId,
      send,
      close,
    });
    if (res.writableEnded) {
      cleanup();
      return;
    }
    res.on('close', () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      cleanup();
    });
  }));

  app.post('/api/realtime/event', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const event = typeof req.body?.event === 'string' ? req.body.event.trim() : '';
    if (!event) {
      res.status(400).json({ error: 'INVALID_EVENT', message: 'نوع الحدث مطلوب' });
      return;
    }
    const payload =
      req.body?.payload && typeof req.body.payload === 'object' && !Array.isArray(req.body.payload)
        ? (req.body.payload as Record<string, unknown>)
        : {};
    await dispatchRealtimeEvent(req.auth!.userId, event, payload);
    res.json({ ok: true });
  }));

  app.get('/api/sessions', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const rows = await db
      .prepare(
        `SELECT id, device_name, device_os, is_verified_2fa, last_active_at, created_at
         FROM sessions WHERE user_id = ? AND revoked_at IS NULL ORDER BY last_active_at DESC`
      )
      .all(req.auth!.userId);
    // Session IPs stay server-side only (security auditing / OTP lockout) and
    // are deliberately never exposed to clients.
    res.json({
      sessions: rows.map((r) => ({
        id: r.id,
        device_name: r.device_name,
        device_os: r.device_os,
        is_verified_2fa: r.is_verified_2fa,
        last_active_at: r.last_active_at,
        created_at: r.created_at,
        isCurrent: r.id === req.auth!.sessionId,
      })),
    });
  }));

  app.delete('/api/sessions/:id', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const targetId = String(req.params.id);
    await db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND user_id = ?').run(
      Date.now(),
      targetId,
      req.auth!.userId
    );
    disconnectSessionSockets(targetId);
    res.json({ ok: true });
  }));

  // ------------------------------------------------------------------
  // 4. PROFILE, PHONE CHANGE, SETTINGS & ACCOUNT DELETION
  // ------------------------------------------------------------------
  app.patch('/api/profile', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    const b = req.body || {};
    const updates: string[] = [];
    const params: unknown[] = [];

    if (typeof b.displayName === 'string' && b.displayName.trim().length > 0) {
      updates.push('display_name = ?');
      params.push(b.displayName.trim().slice(0, 60));
    }
    if (typeof b.bio === 'string') {
      updates.push('bio = ?');
      params.push(b.bio.trim().slice(0, 180));
    }
    if (typeof b.avatarUrl === 'string') {
      const avatarUrl = b.avatarUrl.trim().slice(0, 500);
      if (avatarUrl && !/^https:\/\//i.test(avatarUrl) && !ownedAttachmentKey(avatarUrl, auth.userId)) {
        res.status(400).json({ error: 'INVALID_AVATAR_URL' });
        return;
      }
      updates.push('avatar_url = ?');
      params.push(avatarUrl);
    }
    if (typeof b.publicKeyJwk === 'string') {
      updates.push('public_key_jwk = ?');
      params.push(b.publicKeyJwk);
    }
    const privacyFields: Array<[string, string]> = [
      ['privacyAvatar', 'privacy_avatar'],
      ['privacyStatus', 'privacy_status'],
      ['privacyLastSeen', 'privacy_last_seen'],
      ['privacyGroups', 'privacy_groups'],
      ['privacyOnline', 'privacy_online'],
    ];
    for (const [bodyKey, col] of privacyFields) {
      if (['everyone', 'contacts', 'nobody'].includes(b[bodyKey])) {
        updates.push(`${col} = ?`);
        params.push(b[bodyKey]);
      }
    }
    if (typeof b.notifMessages === 'boolean') {
      updates.push('notif_messages = ?');
      params.push(b.notifMessages ? 1 : 0);
    }
    if (typeof b.notifCalls === 'boolean') {
      updates.push('notif_calls = ?');
      params.push(b.notifCalls ? 1 : 0);
    }
    if (typeof b.notifGroups === 'boolean') {
      updates.push('notif_groups = ?');
      params.push(b.notifGroups ? 1 : 0);
    }
    if (typeof b.readReceiptsEnabled === 'boolean') {
      updates.push('read_receipts_enabled = ?');
      params.push(b.readReceiptsEnabled ? 1 : 0);
    }
    if (typeof b.typingVisibility === 'boolean') {
      updates.push('typing_visibility = ?');
      params.push(b.typingVisibility ? 1 : 0);
    }
    if (typeof b.voiceIndicatorEnabled === 'boolean') {
      updates.push('voice_indicator_enabled = ?');
      params.push(b.voiceIndicatorEnabled ? 1 : 0);
    }
    if (typeof b.notifStatuses === 'boolean') {
      updates.push('notif_statuses = ?');
      params.push(b.notifStatuses ? 1 : 0);
    }
    if (b.language === 'ar' || b.language === 'en') {
      updates.push('language = ?');
      params.push(b.language);
    }
    if (b.theme === 'dark' || b.theme === 'light') {
      updates.push('theme = ?');
      params.push(b.theme);
    }

    if (updates.length > 0) {
      params.push(auth.userId);
      await db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...params);
    }
    const updatedUser = requireDatabaseRow(await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = ?`).get(auth.userId));
    res.json({ user: await signUserAvatar(updatedUser) });
  }));

  app.post('/api/profile/phone/request', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    const newPhone = normalizePhone(String(req.body?.newPhone || ''));
    const pin = normalizeDigits(String(req.body?.pin || '')).trim();

    if (!newPhone) {
      res.status(400).json({ error: 'INVALID_PHONE', message: 'أدخل رقم الهاتف الجديد بالصيغة الدولية' });
      return;
    }

    if (Number(auth.user.two_fa_enabled) === 1 || Number(auth.user.totp_enabled) === 1) {
      const row = await db
        .prepare('SELECT pin_hash, two_fa_enabled, totp_enabled, totp_secret_enc FROM users WHERE id = ?')
        .get(auth.userId) as
        | { pin_hash: string | null; two_fa_enabled: number; totp_enabled: number; totp_secret_enc: string | null }
        | undefined;
      const validPin = row?.two_fa_enabled === 1 && verifySecret(pin, row.pin_hash);
      const totpSecret = row?.totp_enabled === 1 ? decryptAtRest(row.totp_secret_enc) : null;
      const validTotp = Boolean(totpSecret && /^\d{6}$/.test(pin) && verifyTotpCode(totpSecret, pin));
      if (!validPin && !validTotp) {
        res.status(401).json({ error: 'WRONG_PIN', message: 'يجب إدخال رمز التحقق بخطوتين (PIN أو Google Authenticator) لتغيير رقم الهاتف' });
        return;
      }
    }

    const exists = await db.prepare('SELECT id FROM users WHERE phone = ? AND id != ?').get(newPhone, auth.userId);
    if (exists) {
      res.status(409).json({ error: 'PHONE_TAKEN', message: 'هذا الرقم مرتبط بحساب آخر بالفعل' });
      return;
    }

    const code = generateOtpCode();
    const challengeId = generateId('phc');
    const now = Date.now();
    await db.prepare(
      `INSERT INTO otp_challenges (id, phone, target_user_id, purpose, channel, code_hash, expires_at, resend_after, created_at)
       VALUES (?, ?, ?, 'phone_change', 'sms', ?, ?, ?, ?)`
    ).run(challengeId, newPhone, auth.userId, hashSecret(code), now + 5 * 60_000, now + 60_000, now);

    const delivery = await sendSmsOtp(newPhone, code);
    res.json({ challengeId, deliveryMode: delivery.mode, sandboxOtp: delivery.sandboxCode });
  }));

  app.post('/api/profile/phone/confirm', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    const challengeId = String(req.body?.challengeId || '');
    const code = normalizeDigits(String(req.body?.code || '')).trim();
    const ch = await db
      .prepare("SELECT * FROM otp_challenges WHERE id = ? AND target_user_id = ? AND purpose = 'phone_change'")
      .get(challengeId, auth.userId) as Record<string, unknown> | undefined;

    if (!ch || ch.consumed_at || Number(ch.expires_at) < Date.now() || Number(ch.attempts) >= 5) {
      res.status(400).json({ error: 'INVALID_CHALLENGE', message: 'انتهت صلاحية الرمز' });
      return;
    }
    if (!verifySecret(code, String(ch.code_hash))) {
      await db.prepare('UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = ?').run(challengeId);
      res.status(400).json({ error: 'WRONG_OTP', message: 'رمز التحقق غير صحيح' });
      return;
    }

    await db.prepare('UPDATE otp_challenges SET consumed_at = ? WHERE id = ?').run(Date.now(), challengeId);
    await db.prepare('UPDATE users SET phone = ? WHERE id = ?').run(ch.phone, auth.userId);
    await logAudit(auth.userId, 'PHONE_CHANGED', `new=${maskPhone(String(ch.phone))}`, getClientIp(req));
    const updatedUser = requireDatabaseRow(await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = ?`).get(auth.userId));
    res.json({ ok: true, user: await signUserAvatar(updatedUser) });
  }));

  app.post('/api/profile/google/link', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    try {
      const auth = req.auth!;
      if (!checkRateLimit(`google_link_${auth.userId}`, 15, 15 * 60_000)) {
        res.status(429).json({ error: 'RATE_LIMITED', message: 'تم تجاوز الحد المسموح للمحاولات، حاول لاحقاً' });
        return;
      }

      const idToken = String(req.body?.idToken || '').trim();
      if (!idToken) {
        res.status(400).json({ error: 'MISSING_TOKEN', message: 'رمز التحقق من Google مطلوب' });
        return;
      }

      const verified = await verifyGoogleOrFirebaseIdToken(idToken);
      const verifiedEmail = verified.email && verified.emailVerified ? verified.email : null;

      const conflict = verified.firebaseUid
        ? await db
            .prepare('SELECT id FROM users WHERE (google_uid = ? OR google_uid = ?) AND id != ? LIMIT 1')
            .get(verified.canonicalUid, verified.firebaseUid, auth.userId)
        : await db
            .prepare('SELECT id FROM users WHERE google_uid = ? AND id != ? LIMIT 1')
            .get(verified.canonicalUid, auth.userId);

      if (conflict) {
        res.status(409).json({
          error: 'GOOGLE_ALREADY_LINKED_OTHER',
          message: 'حساب Google هذا مرتبط بحساب آخر في الثريا بالفعل',
        });
        return;
      }

      await db.prepare(
        `UPDATE users
         SET google_uid = ?,
             google_email = COALESCE(?, google_email),
             recovery_email = CASE WHEN recovery_email IS NULL AND ? IS NOT NULL THEN ? ELSE recovery_email END,
             recovery_email_verified = CASE WHEN recovery_email IS NULL AND ? IS NOT NULL THEN 1 ELSE recovery_email_verified END
         WHERE id = ?`
      ).run(
        verified.canonicalUid,
        verifiedEmail,
        verifiedEmail,
        verifiedEmail,
        verifiedEmail,
        auth.userId
      );

      await logAudit(auth.userId, 'GOOGLE_ACCOUNT_LINKED', `provider=${verified.provider}`, getClientIp(req));
      const updatedUser = requireDatabaseRow(await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users WHERE id = ?`).get(auth.userId));
      res.json({ ok: true, user: await signUserAvatar(updatedUser) });
    } catch (err) {
      if (err instanceof GoogleAuthVerifyError) {
        res.status(err.status).json({ error: err.code, message: err.message });
        return;
      }
      res.status(500).json({ error: 'GOOGLE_LINK_FAILED', message: 'تعذر ربط حساب Google حالياً' });
    }
  }));

  app.delete('/api/account', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    const pin = normalizeDigits(String(req.body?.pin || '')).trim();
    if (Number(auth.user.two_fa_enabled) === 1 || Number(auth.user.totp_enabled) === 1) {
      const row = await db
        .prepare('SELECT pin_hash, two_fa_enabled, totp_enabled, totp_secret_enc FROM users WHERE id = ?')
        .get(auth.userId) as
        | { pin_hash: string | null; two_fa_enabled: number; totp_enabled: number; totp_secret_enc: string | null }
        | undefined;
      const validPin = row?.two_fa_enabled === 1 && verifySecret(pin, row.pin_hash);
      const totpSecret = row?.totp_enabled === 1 ? decryptAtRest(row.totp_secret_enc) : null;
      const validTotp = Boolean(totpSecret && /^\d{6}$/.test(pin) && verifyTotpCode(totpSecret, pin));
      if (!validPin && !validTotp) {
        res.status(401).json({ error: 'WRONG_PIN', message: 'أدخل رمز التحقق بخطوتين (PIN أو Google Authenticator) لتأكيد حذف الحساب' });
        return;
      }
    }

    const sessions = await db.prepare('SELECT id FROM sessions WHERE user_id = ?').all(auth.userId) as Array<{ id: string }>;
    for (const s of sessions) disconnectSessionSockets(s.id);
    await db.prepare('DELETE FROM users WHERE id = ?').run(auth.userId);
    try {
      await deleteUserAttachments(auth.userId);
    } catch {
      console.warn('Account attachment cleanup failed; will need manual removal');
    }
    await logAudit(null, 'account_deleted', '', req.ip || '');
    clearSessionCookie(res, req);
    res.json({ ok: true });
  }));

  // ------------------------------------------------------------------
  // 5. USERS, BLOCKS & REPORTS
  // ------------------------------------------------------------------
  app.get('/api/users/search', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const auth = req.auth!;
    const q = String(req.query.q || '').trim();
    const qDigits = normalizeDigits(q).replace(/[^\d+]/g, '');
    const normalizedQueryPhone = normalizePhone(q);

    const rows = q
      ? await db
          .prepare(
            `SELECT ${SAFE_USER_COLUMNS} FROM users
             WHERE id != ? AND is_banned = 0
               AND (
                 display_name ILIKE ?
                 OR phone = ?
                 OR (google_email IS NOT NULL AND LOWER(google_email) LIKE LOWER(?))
                 OR (? != '' AND phone NOT LIKE 'google:%' AND phone LIKE ?)
               )
             ORDER BY last_seen_at DESC LIMIT 30`
          )
          .all(
            auth.userId,
            `%${q}%`,
            normalizedQueryPhone || q,
            `%${q}%`,
            qDigits.length >= 4 ? qDigits : '',
            `%${qDigits}%`
          )
      : await db
          .prepare(
            `SELECT ${SAFE_USER_COLUMNS} FROM users
             WHERE id != ? AND is_banned = 0
             ORDER BY last_seen_at DESC LIMIT 30`
          )
          .all(auth.userId);

    const visibleResults = await Promise.all(rows.map(async (user) => {
      if (await isBlockedBetween(auth.userId, String(user.id))) return null;
      return projectUserForViewer(user, auth.userId, normalizedQueryPhone === user.phone);
    }));
    const visible = visibleResults.filter((user) => user !== null);

    res.json({ users: visible });
  }));

  // Current E2EE public key of any user (public keys are not secret). Clients
  // fetch this right before encrypting a direct message so a peer who rotated
  // their device key (reinstall / re-register) is never sent to with a stale key.
  app.get('/api/users/:userId/public-key', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const rows = await db
      .prepare('SELECT public_key_jwk FROM users WHERE id = ?')
      .all(String(req.params.userId));
    const row = rows[0] as Record<string, unknown> | undefined;
    res.json({ publicKeyJwk: row?.public_key_jwk ? String(row.public_key_jwk) : null });
  }));

  app.get('/api/blocks', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const rows = await db
      .prepare(
        `SELECT u.id, u.display_name, u.avatar_url, b.created_at
         FROM blocks b JOIN users u ON u.id = b.blocked_id
         WHERE b.blocker_id = ? ORDER BY b.created_at DESC`
      )
      .all(req.auth!.userId);
    const blocks = await Promise.all(rows.map(async (row) => ({
      ...row,
      avatar_url: await signAttachmentIfStored(row.avatar_url),
    })));
    res.json({ blocks });
  }));

  app.post('/api/users/:id/block', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const targetId = String(req.params.id);
    if (targetId === req.auth!.userId) {
      res.status(400).json({ error: 'INVALID_TARGET' });
      return;
    }
    await db.prepare('INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)').run(
      req.auth!.userId,
      targetId,
      Date.now()
    );
    res.json({ ok: true });
  }));

  app.delete('/api/users/:id/block', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    await db.prepare('DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?').run(req.auth!.userId, String(req.params.id));
    res.json({ ok: true });
  }));

  app.post('/api/reports', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const reportedUserId = String(req.body?.reportedUserId || '');
    const messageId = req.body?.messageId ? String(req.body.messageId) : null;
    const reason = String(req.body?.reason || '').trim().slice(0, 400);
    if (!reportedUserId || !reason) {
      res.status(400).json({ error: 'INVALID_INPUT', message: 'يرجى تحديد سبب الإبلاغ' });
      return;
    }
    await db.prepare(
      'INSERT INTO reports (id, reporter_id, reported_user_id, message_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(generateId('rep'), req.auth!.userId, reportedUserId, messageId, reason, Date.now());
    res.json({ ok: true });
  }));

  // ------------------------------------------------------------------
  // 6. CHATS, GROUPS & REAL-TIME MESSAGES
  // ------------------------------------------------------------------
  app.get('/api/chats', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const userId = req.auth!.userId;
    const memberships = await db
      .prepare(
        `SELECT c.*, cm.role AS my_role, cm.is_pinned, cm.is_archived, cm.muted_until
         FROM chat_members cm
         JOIN chats c ON c.id = cm.chat_id
         WHERE cm.user_id = ?`
      )
      .all(userId);

    const chats = await Promise.all(memberships.map(async (c) => {
      const chatId = String(c.id);
      const memberRows = await db
        .prepare(
          `SELECT u.${SAFE_USER_COLUMNS.trim().replace(/\s+/g, ' ').split(', ').join(', u.')}, cm.role AS chat_role
           FROM chat_members cm JOIN users u ON u.id = cm.user_id WHERE cm.chat_id = ?`
        )
        .all(chatId);

      const members = await Promise.all(memberRows.map(async (m) => ({
        ...await projectUserForViewer(m, userId),
        chatRole: m.chat_role,
      })));

      const isSelfChat = c.type === 'direct' && members.length === 1 && members[0]?.id === userId;
      const peer =
        c.type === 'direct'
          ? isSelfChat
            ? members[0]
            : members.find((m) => m.id !== userId) || null
          : null;
      if (c.type === 'direct' && peer && !isSelfChat) {
        const rawPeer = memberRows.find((m) => String(m.id) === String(peer.id)) as Record<string, unknown> | undefined;
        if (rawPeer?.phone) peer.phone = String(rawPeer.phone);
      }
      const lastMsgRow = await db
        .prepare(
          `SELECT m.*, u.display_name AS sender_name, u.avatar_url AS sender_avatar
           FROM messages m JOIN users u ON u.id = m.sender_id
           WHERE m.chat_id = ?
             AND m.id NOT IN (SELECT message_id FROM message_hidden_for WHERE user_id = ?)
           ORDER BY m.created_at DESC LIMIT 1`
        )
        .get(chatId, userId);

      const unreadRow = await db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM messages m
           WHERE m.chat_id = ? AND m.sender_id != ? AND m.deleted_for_all = 0
             AND m.id NOT IN (SELECT message_id FROM message_hidden_for WHERE user_id = ?)
             AND m.id NOT IN (SELECT message_id FROM message_receipts WHERE user_id = ? AND read_at IS NOT NULL)`
        )
        .get(chatId, userId, userId, userId) as { cnt: number };

      return {
        id: chatId,
        type: c.type,
        title:
          c.type === 'direct'
            ? isSelfChat
              ? req.auth?.user.language === 'en'
                ? 'Saved Messages'
                : 'الرسائل المحفوظة'
              : peer?.displayName || 'محادثة'
            : String(c.title || 'مجموعة'),
        avatarUrl: c.type === 'direct' ? peer?.avatarUrl || '' : await signAttachmentIfStored(c.avatar_url),
        peer,
        members,
        myRole: c.my_role,
        isPinned: Number(c.is_pinned) === 1,
        isArchived: Number(c.is_archived) === 1,
        mutedUntil: Number(c.muted_until || 0),
        unreadCount: Number(unreadRow.cnt),
        lastMessage: lastMsgRow ? await formatMessageRow(lastMsgRow, userId) : null,
        updatedAt: lastMsgRow ? Number(lastMsgRow.created_at) : Number(c.created_at),
      };
    }));

    chats.sort((a, b) => {
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });

    res.json({ chats });
  }));

  app.post('/api/chats/direct', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const userId = req.auth!.userId;
    const targetUserId = String(req.body?.targetUserId || '');
    if (!targetUserId) {
      res.status(400).json({ error: 'INVALID_TARGET' });
      return;
    }

    const isSelfChat = targetUserId === userId;
    if (!isSelfChat) {
      const targetUser = await db
        .prepare('SELECT id, is_banned FROM users WHERE id = ?')
        .get(targetUserId) as { id: string; is_banned: number } | undefined;
      if (!targetUser) {
        res.status(404).json({ error: 'USER_NOT_FOUND', message: 'المستخدم غير موجود' });
        return;
      }
      if (targetUser.is_banned === 1) {
        res.status(403).json({ error: 'ACCOUNT_BANNED', message: 'هذا الحساب موقوف' });
        return;
      }
      if (await isBlockedBetween(userId, targetUserId)) {
        res.status(403).json({ error: 'BLOCKED', message: 'لا يمكن بدء محادثة مع هذا المستخدم بسبب الحظر' });
        return;
      }
    }

    const existing = isSelfChat
      ? (await db
          .prepare(
            `SELECT c.id FROM chats c
             JOIN chat_members a ON a.chat_id = c.id AND a.user_id = ?
             WHERE c.type = 'direct'
               AND (SELECT COUNT(*) FROM chat_members cm WHERE cm.chat_id = c.id) = 1
             LIMIT 1`
          )
          .get(userId) as { id: string } | undefined)
      : (await db
          .prepare(
            `SELECT c.id FROM chats c
             JOIN chat_members a ON a.chat_id = c.id AND a.user_id = ?
             JOIN chat_members b ON b.chat_id = c.id AND b.user_id = ?
             WHERE c.type = 'direct' LIMIT 1`
          )
          .get(userId, targetUserId) as { id: string } | undefined);

    if (existing) {
      res.json({ chatId: existing.id, created: false });
      return;
    }

    const chatId = generateId('cht');
    const now = Date.now();
    await db.transaction(async (client) => {
      await prepareTransaction(client, "INSERT INTO chats (id, type, created_by, created_at) VALUES (?, 'direct', ?, ?)").run(
        chatId,
        userId,
        now
      );
      await prepareTransaction(client, "INSERT INTO chat_members (chat_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)").run(
        chatId,
        userId,
        now
      );
      if (!isSelfChat) {
        await prepareTransaction(client, "INSERT INTO chat_members (chat_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)").run(
          chatId,
          targetUserId,
          now
        );
      }
    });

    broadcastToUser(userId, 'chat:created', { chatId });
    if (!isSelfChat) {
      broadcastToUser(targetUserId, 'chat:created', { chatId });
    }
    res.json({ chatId, created: true });
  }));

  app.post('/api/chats/group', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const userId = req.auth!.userId;
    const title = String(req.body?.title || '').trim().slice(0, 80);
    const memberIdsRaw: string[] = Array.isArray(req.body?.memberIds) ? req.body.memberIds.map(String) : [];
    const memberIds: string[] = Array.from(new Set(memberIdsRaw)).filter((id) => id !== userId);

    if (!title) {
      res.status(400).json({ error: 'INVALID_TITLE', message: 'يرجى إدخال اسم المجموعة' });
      return;
    }

    // Enforce group privacy rules on server
    const allowedMembers: string[] = [];
    const rejectedNames: string[] = [];
    for (const mId of memberIds) {
      if (await isBlockedBetween(userId, mId)) continue;
      const u = await db
        .prepare('SELECT id, display_name, privacy_groups FROM users WHERE id = ? AND is_banned = 0')
        .get(mId) as { id: string; display_name: string; privacy_groups: string } | undefined;
      if (!u) continue;
      if (u.privacy_groups === 'nobody' || (u.privacy_groups === 'contacts' && !await hasSharedChat(userId, mId))) {
        rejectedNames.push(u.display_name);
        continue;
      }
      allowedMembers.push(mId);
    }

    const chatId = generateId('grp');
    const now = Date.now();
    await db.transaction(async (client) => {
      await prepareTransaction(client, "INSERT INTO chats (id, type, title, created_by, created_at) VALUES (?, 'group', ?, ?, ?)").run(
        chatId,
        title,
        userId,
        now
      );
      await prepareTransaction(client, "INSERT INTO chat_members (chat_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)").run(
        chatId,
        userId,
        now
      );
      for (const mId of allowedMembers) {
        await prepareTransaction(client, "INSERT INTO chat_members (chat_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)").run(
          chatId,
          mId,
          now
        );
      }
    });

    for (const mId of allowedMembers) {
      broadcastToUser(mId, 'chat:created', { chatId });
    }
    res.json({ chatId, addedCount: allowedMembers.length, rejectedNames });
  }));

  app.patch('/api/chats/:chatId/membership', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const chatId = String(req.params.chatId);
    const userId = req.auth!.userId;
    const b = req.body || {};
    if (typeof b.isPinned === 'boolean') {
      await db.prepare('UPDATE chat_members SET is_pinned = ? WHERE chat_id = ? AND user_id = ?').run(
        b.isPinned ? 1 : 0,
        chatId,
        userId
      );
    }
    if (typeof b.isArchived === 'boolean') {
      await db.prepare('UPDATE chat_members SET is_archived = ? WHERE chat_id = ? AND user_id = ?').run(
        b.isArchived ? 1 : 0,
        chatId,
        userId
      );
    }
    if (typeof b.mutedUntil === 'number') {
      await db.prepare('UPDATE chat_members SET muted_until = ? WHERE chat_id = ? AND user_id = ?').run(
        b.mutedUntil,
        chatId,
        userId
      );
    }
    res.json({ ok: true });
  }));

  app.get('/api/chats/:chatId/messages', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const chatId = String(req.params.chatId);
    const userId = req.auth!.userId;
    const q = String(req.query.q || '').trim();
    const beforeRaw = Number(req.query.before);
    const beforeTs = Number.isFinite(beforeRaw) && beforeRaw > 0 ? beforeRaw : Number.MAX_SAFE_INTEGER;

    const member = await db.prepare('SELECT 1 FROM chat_members WHERE chat_id = ? AND user_id = ?').get(chatId, userId);
    if (!member) {
      res.status(403).json({ error: 'NOT_A_MEMBER' });
      return;
    }

    const rows = q
      ? await db
          .prepare(
            `SELECT m.*, u.display_name AS sender_name, u.avatar_url AS sender_avatar
             FROM messages m JOIN users u ON u.id = m.sender_id
             WHERE m.chat_id = ?
               AND m.deleted_for_all = 0
               AND m.id NOT IN (SELECT message_id FROM message_hidden_for WHERE user_id = ?)
               AND (m.content ILIKE ? OR m.media_name ILIKE ? OR m.location_label ILIKE ?)
               AND m.created_at < ?
             ORDER BY m.created_at DESC LIMIT 300`
          )
          .all(chatId, userId, `%${q}%`, `%${q}%`, `%${q}%`, beforeTs)
      : await db
          .prepare(
            `SELECT m.*, u.display_name AS sender_name, u.avatar_url AS sender_avatar
             FROM messages m JOIN users u ON u.id = m.sender_id
             WHERE m.chat_id = ?
               AND m.id NOT IN (SELECT message_id FROM message_hidden_for WHERE user_id = ?)
               AND m.created_at < ?
             ORDER BY m.created_at DESC LIMIT 300`
          )
          .all(chatId, userId, beforeTs);
    // Newest 300 (or the 300 before ?before=<ms>), returned oldest-first.
    rows.reverse();

    const formattedMessages = await Promise.all(rows.map((r) => formatMessageRow(r, userId)));
    const lrRow = await db.prepare(
      'SELECT MAX(r.read_at) AS last_read_at FROM message_receipts r JOIN messages m ON m.id = r.message_id WHERE m.chat_id = ? AND r.user_id = ?'
    ).get(chatId, userId) as { last_read_at?: number | null } | undefined;
    res.json({ messages: formattedMessages, lastReadAt: lrRow?.last_read_at ? Number(lrRow.last_read_at) : null });
  }));

  app.post('/api/chats/:chatId/messages', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const chatId = String(req.params.chatId);
    const userId = req.auth!.userId;
    const member = await db.prepare('SELECT 1 FROM chat_members WHERE chat_id = ? AND user_id = ?').get(chatId, userId);
    if (!member) {
      res.status(403).json({ error: 'NOT_A_MEMBER' });
      return;
    }

    const chat = await db.prepare('SELECT type, title FROM chats WHERE id = ?').get(chatId) as { type: string; title: string } | undefined;
    const members = await db
      .prepare('SELECT user_id FROM chat_members WHERE chat_id = ?')
      .all(chatId) as Array<{ user_id: string }>;

    if (chat?.type === 'direct') {
      const peer = members.find((m) => m.user_id !== userId);
      if (peer && await isBlockedBetween(userId, peer.user_id)) {
        res.status(403).json({ error: 'BLOCKED', message: 'تم حظر المراسلة في هذه المحادثة' });
        return;
      }
    }

    const b = req.body || {};
    const mediaUrl = String(b.mediaUrl || '');
    if (mediaUrl && !ownedAttachmentKey(mediaUrl, userId)) {
      res.status(400).json({ error: 'INVALID_ATTACHMENT', message: 'يجب رفع المرفق من هذا الحساب أولاً' });
      return;
    }
    let safeReplyToId: string | null = null;
    if (b.replyToId) {
      const replyTarget = await db
        .prepare('SELECT id FROM messages WHERE id = ? AND chat_id = ?')
        .get(String(b.replyToId), chatId);
      if (!replyTarget) {
        res.status(400).json({ error: 'INVALID_REPLY_TARGET' });
        return;
      }
      safeReplyToId = String(b.replyToId);
    }

    let safeForwardedFromId: string | null = null;
    if (b.forwardedFromId) {
      const fwdTarget = await db
        .prepare(
          `SELECT m.id FROM messages m
           JOIN chat_members cm ON cm.chat_id = m.chat_id AND cm.user_id = ?
           WHERE m.id = ? AND m.deleted_for_all = 0`
        )
        .get(userId, String(b.forwardedFromId));
      if (!fwdTarget) {
        res.status(403).json({ error: 'INVALID_FORWARD_SOURCE' });
        return;
      }
      safeForwardedFromId = String(b.forwardedFromId);
    }

    const clientIdRaw = typeof b.clientId === 'string' ? b.clientId.trim().slice(0, 64) : '';
    const clientId = /^[A-Za-z0-9_-]{8,64}$/.test(clientIdRaw) ? clientIdRaw : null;
    if (clientId) {
      const existing = await db.prepare(
        `SELECT m.*, u.display_name AS sender_name, u.avatar_url AS sender_avatar
         FROM messages m JOIN users u ON u.id = m.sender_id
         WHERE m.sender_id = ? AND m.client_id = ?`,
      ).get(userId, clientId) as Record<string, unknown> | undefined;
      if (existing) {
        res.json({ message: await formatMessageRow(existing, userId), deduplicated: true });
        return;
      }
    }

    const msgId = generateId('msg');
    const now = Date.now();
    const type = ['text', 'image', 'video', 'audio', 'file', 'location'].includes(b.type) ? b.type : 'text';

    await db.prepare(
      `INSERT INTO messages (
         id, chat_id, sender_id, reply_to_id, forwarded_from_id, type, content,
         is_encrypted, media_url, media_name, media_size, media_mime, lat, lng, location_label, client_id, media_expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      msgId,
      chatId,
      userId,
      safeReplyToId,
      safeForwardedFromId,
      type,
      String(b.content || ''),
      b.isEncrypted ? 1 : 0,
      mediaUrl,
      String(b.mediaName || ''),
      Number(b.mediaSize || 0),
      String(b.mediaMime || ''),
      typeof b.lat === 'number' ? b.lat : null,
      typeof b.lng === 'number' ? b.lng : null,
      String(b.locationLabel || ''),
      clientId,
      mediaUrl ? now + (await mediaRetentionDays()) * 86400000 : null,
      now
    );

    const insertedResult = await db
      .prepare(
        `SELECT m.*, u.display_name AS sender_name, u.avatar_url AS sender_avatar
         FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?`
      )
      .get(msgId);
    const inserted = requireDatabaseRow(insertedResult);

    const onlineIds = new Set(getOnlineUserIds());
    for (const m of members) {
      if (m.user_id !== userId) {
        if (await isBlockedBetween(userId, m.user_id)) continue;
        if (onlineIds.has(m.user_id)) {
          await db.prepare(
            `INSERT OR IGNORE INTO message_receipts (message_id, user_id, delivered_at) VALUES (?, ?, ?)`
          ).run(msgId, m.user_id, now);
        }
      }
      broadcastToUser(m.user_id, 'message:new', await formatMessageRow(inserted, m.user_id));
      if (m.user_id !== userId && !onlineIds.has(m.user_id)) {
        void notifyNewMessage(m.user_id, userId, chatId, chat?.type === 'group' ? String(chat?.title || '') : '', msgId, type);
      }
    }

    const formatted = await formatMessageRow(inserted, userId);
    res.json({ message: formatted });
  }));

  app.post('/api/chats/:chatId/read', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const chatId = String(req.params.chatId);
    const userId = req.auth!.userId;
    const isMember = await db.prepare('SELECT 1 FROM chat_members WHERE chat_id = ? AND user_id = ?').get(chatId, userId);
    if (!isMember) {
      res.status(403).json({ error: 'NOT_A_MEMBER' });
      return;
    }
    const now = Date.now();
    const readerPrefs = await db.prepare('SELECT read_receipts_enabled FROM users WHERE id = ?').get(userId) as { read_receipts_enabled?: number } | undefined;
    const shareReads = !readerPrefs || Number(readerPrefs.read_receipts_enabled) !== 0;

    const unreadMsgs = await db
      .prepare(
        `SELECT id, sender_id FROM messages
         WHERE chat_id = ? AND sender_id != ?
           AND id NOT IN (SELECT message_id FROM message_receipts WHERE user_id = ? AND read_at IS NOT NULL)`
      )
      .all(chatId, userId, userId) as Array<{ id: string; sender_id: string }>;

    for (const m of unreadMsgs) {
      await db.prepare(
        `INSERT INTO message_receipts (message_id, user_id, delivered_at, read_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(message_id, user_id) DO UPDATE SET
           delivered_at = COALESCE(delivered_at, excluded.delivered_at),
           read_at = COALESCE(read_at, excluded.read_at)`
      ).run(m.id, userId, now, shareReads ? now : null);

      if (shareReads) {
        broadcastToUser(m.sender_id, 'receipt:update', {
          messageId: m.id,
          chatId,
          userId,
          deliveredAt: now,
          readAt: now,
        });
      }
    }

    res.json({ ok: true, count: unreadMsgs.length });
  }));

  app.post('/api/chats/:chatId/messages/:messageId/media-ack', asyncHandler(requireVerifiedAuth), asyncHandler(async (req, res) => {
    const chatId = String(req.params.chatId);
    const messageId = String(req.params.messageId);
    const userId = req.auth!.userId;
    const member = await db.prepare('SELECT 1 FROM chat_members WHERE chat_id = ? AND user_id = ?').get(chatId, userId);
    if (!member) {
      res.status(403).json({ error: 'NOT_A_MEMBER' });
      return;
    }
    const msg = await db.prepare(
      'SELECT id, sender_id, media_url, media_deleted_at FROM messages WHERE id = ? AND chat_id = ? AND deleted_for_all = 0',
    ).get(messageId, chatId) as { id: string; sender_id: string; media_url: string | null; media_deleted_at: number | null } | undefined;
    if (!msg || !msg.media_url) {
      res.status(404).json({ error: 'MEDIA_NOT_FOUND' });
      return;
    }
    if (String(msg.sender_id) === userId) {
      res.status(400).json({ error: 'SENDER_NO_ACK_NEEDED' });
      return;
    }
    if (!msg.media_deleted_at) {
      await db.prepare('INSERT OR IGNORE INTO media_download_acks (message_id, user_id, acked_at) VALUES (?, ?, ?)').run(messageId, userId, Date.now());
      void tryCleanupDeliveredMedia();
    }
    res.json({ ok: true, mediaDeleted: Boolean(msg.media_deleted_at) });
  }));

  app.get('/api/sync', asyncHandler(requireVerifiedAuth), asyncHandler(async (req, res) => {
    const userId = req.auth!.userId;
    const since = Math.max(0, Number(req.query.since || 0) || 0);
    const rows = await db.prepare(
      `SELECT m.*, u.display_name AS sender_name, u.avatar_url AS sender_avatar
       FROM messages m JOIN users u ON u.id = m.sender_id
       JOIN chat_members cm ON cm.chat_id = m.chat_id AND cm.user_id = ?
       WHERE m.id NOT IN (SELECT message_id FROM message_hidden_for WHERE user_id = ?)
         AND (m.created_at > ? OR m.edited_at > ? OR m.deleted_at > ? OR m.media_deleted_at > ?)
       ORDER BY m.created_at ASC LIMIT 500`
    ).all(userId, userId, since, since, since, since) as Array<Record<string, unknown>>;
    const messages = [];
    let cursor = since;
    for (const r of rows) {
      messages.push(await formatMessageRow(r, userId));
      cursor = Math.max(cursor, Number(r.created_at || 0), Number(r.edited_at || 0), Number(r.deleted_at || 0), Number(r.media_deleted_at || 0));
    }
    res.json({ messages, cursor, serverTime: Date.now() });
  }));


  // ------------------------------------------------------------------
  // MESSAGE REACTIONS (toggle; grouped counts returned for the message)
  // ------------------------------------------------------------------
  const ALLOWED_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '😡', '🙏', '🔥', '👏', '💯', '🎉', '❓'];
  app.post('/api/messages/:id/react', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const msgId = String(req.params.id);
    const userId = req.auth!.userId;
    const emoji = String(req.body?.emoji || '');
    if (!ALLOWED_REACTIONS.includes(emoji)) {
      res.status(400).json({ error: 'INVALID_REACTION' });
      return;
    }
    const msg = await db.prepare('SELECT chat_id FROM messages WHERE id = ?').get(msgId) as { chat_id?: string } | undefined;
    if (!msg?.chat_id) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }
    const member = await db.prepare('SELECT 1 FROM chat_members WHERE chat_id = ? AND user_id = ?').get(msg.chat_id, userId);
    if (!member) {
      res.status(403).json({ error: 'NOT_A_MEMBER' });
      return;
    }
    const existing = await db.prepare('SELECT 1 FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?').get(msgId, userId, emoji);
    if (existing) {
      await db.prepare('DELETE FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?').run(msgId, userId, emoji);
    } else {
      await db.prepare('INSERT INTO message_reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)').run(msgId, userId, emoji, Date.now());
    }
    const rows = await db.prepare('SELECT emoji, user_id FROM message_reactions WHERE message_id = ?').all(msgId) as Array<{ emoji: string; user_id: string }>;
    const map = new Map<string, { emoji: string; count: number; mine: boolean }>();
    for (const r of rows) {
      const cur = map.get(r.emoji) || { emoji: r.emoji, count: 0, mine: false };
      cur.count += 1;
      if (r.user_id === userId) cur.mine = true;
      map.set(r.emoji, cur);
    }
    res.json({ reactions: [...map.values()] });
  }));

  app.patch('/api/messages/:id', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const msgId = String(req.params.id);
    const content = String(req.body?.content || '').trim();
    if (!content) {
      res.status(400).json({ error: 'EMPTY_CONTENT' });
      return;
    }

    const msg = await db.prepare('SELECT id, chat_id, sender_id, deleted_for_all FROM messages WHERE id = ?').get(msgId) as
      | { id: string; chat_id: string; sender_id: string; deleted_for_all: number }
      | undefined;

    if (!msg || msg.sender_id !== req.auth!.userId || msg.deleted_for_all === 1) {
      res.status(403).json({ error: 'FORBIDDEN' });
      return;
    }

    const editedAt = Date.now();
    await db.prepare(
      'UPDATE messages SET content = ?, is_encrypted = ?, is_edited = 1, edited_at = ? WHERE id = ?'
    ).run(content, req.body?.isEncrypted ? 1 : 0, editedAt, msgId);

    const members = await db.prepare('SELECT user_id FROM chat_members WHERE chat_id = ?').all(msg.chat_id) as Array<{
      user_id: string;
    }>;
    for (const m of members) {
      broadcastToUser(m.user_id, 'message:edited', { id: msgId, chatId: msg.chat_id, content, editedAt });
    }
    res.json({ ok: true, editedAt });
  }));

  app.delete('/api/messages/:id', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const msgId = String(req.params.id);
    const scope = req.query.scope === 'everyone' ? 'everyone' : 'me';
    const userId = req.auth!.userId;

    const msg = await db.prepare('SELECT id, chat_id, sender_id, media_url FROM messages WHERE id = ?').get(msgId) as
      | { id: string; chat_id: string; sender_id: string; media_url: string | null }
      | undefined;
    if (!msg) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }

    if (scope === 'everyone') {
      if (msg.sender_id !== userId) {
        res.status(403).json({ error: 'FORBIDDEN' });
        return;
      }
      const detachedMediaKey = String(msg.media_url || '');
      await db.prepare("UPDATE messages SET deleted_for_all = 1, deleted_at = ?, content = '', media_url = '' WHERE id = ?").run(Date.now(), msgId);
      if (detachedMediaKey) {
        const refCount = Number(((await db.prepare("SELECT COUNT(*) AS cnt FROM messages WHERE media_url = ? AND deleted_for_all = 0").get(detachedMediaKey)) as { cnt: number }).cnt);
        const statusRef = await db.prepare('SELECT 1 AS one FROM statuses WHERE media_url = ? AND expires_at > ? LIMIT 1').get(detachedMediaKey, Date.now()).catch(() => undefined);
        if (refCount === 0 && !statusRef) {
          await deletePrivateAttachments([detachedMediaKey]).catch(() => undefined);
        }
      }
      const members = await db.prepare('SELECT user_id FROM chat_members WHERE chat_id = ?').all(msg.chat_id) as Array<{
        user_id: string;
      }>;
      for (const m of members) {
        broadcastToUser(m.user_id, 'message:deleted', { id: msgId, chatId: msg.chat_id, scope: 'everyone' });
      }
    } else {
      const isMember = await db.prepare('SELECT 1 FROM chat_members WHERE chat_id = ? AND user_id = ?').get(msg.chat_id, userId);
      if (!isMember) {
        res.status(403).json({ error: 'FORBIDDEN' });
        return;
      }
      await db.prepare('INSERT OR IGNORE INTO message_hidden_for (message_id, user_id) VALUES (?, ?)').run(msgId, userId);
    }

    res.json({ ok: true });
  }));

  // ------------------------------------------------------------------
  // 7. FILE & MEDIA UPLOADS
  // ------------------------------------------------------------------
  // ------------------------------------------------------------------
  // PUSH NOTIFICATIONS (FCM), CALL RELAY (TURN) AND STATUS REPLIES
  // ------------------------------------------------------------------
  const PUSH_TYPE_LABEL: Record<string, string> = {
    image: '📷 صورة', video: '🎬 فيديو', audio: '🎤 رسالة صوتية', file: '📎 ملف', location: '📍 موقع',
  };

  async function notifyNewMessage(recipientId: string, senderId: string, chatId: string, groupTitle: string, messageId: string, type: string) {
    try {
      const prefs = await db
        .prepare(
          `SELECT u.notif_messages, u.notif_groups, cm.muted_until FROM users u
           JOIN chat_members cm ON cm.user_id = u.id AND cm.chat_id = ?
           WHERE u.id = ?`
        )
        .get(chatId, recipientId) as { notif_messages: number; notif_groups?: number; muted_until: number } | undefined;
      if (!prefs || Number(prefs.notif_messages) !== 1 || Number(prefs.muted_until) > Date.now()) return;
      if (groupTitle && Number(prefs.notif_groups ?? 1) !== 1) return;
      const sender = await db.prepare('SELECT display_name FROM users WHERE id = ?').get(senderId) as { display_name: string } | undefined;
      const senderName = sender?.display_name || 'الثريا';
      // Message text is never placed in the push payload: it passes through Google's
      // servers and may be end-to-end encrypted. Only the kind of message is shown.
      const body = PUSH_TYPE_LABEL[type] || 'رسالة جديدة';
      sendPushInBackground(recipientId, {
        title: groupTitle ? `${groupTitle} · ${senderName}` : senderName,
        body,
        channel: 'messages',
        data: { type: 'message', chatId, messageId },
      });
    } catch {
      console.warn('Message push preparation failed');
    }
  }

  app.post('/api/push/register', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const token = String(req.body?.token || '').trim();
    const platform = ['android', 'web'].includes(String(req.body?.platform)) ? String(req.body.platform) : 'android';
    if (!/^[A-Za-z0-9:_\-.]{20,4096}$/.test(token)) {
      res.status(400).json({ error: 'INVALID_TOKEN' });
      return;
    }
    await registerPushToken(req.auth!.userId, token, platform);
    res.json({ ok: true, pushEnabled: isPushConfigured() });
  }));

  app.post('/api/push/unregister', asyncHandler(requireAnySession), asyncHandler(async (req: Request, res: Response) => {
    const token = String(req.body?.token || '').trim();
    if (token) await unregisterPushToken(req.auth!.userId, token);
    res.json({ ok: true });
  }));

  app.get('/api/push/vapid-public-key', asyncHandler(async (_req: Request, res: Response) => {
    res.json({ ok: true, publicKey: getVapidPublicKey(), webPushEnabled: isWebPushConfigured() });
  }));

  app.post('/api/push/web-subscribe', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const sub = (req.body?.subscription || {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
    const ok = await subscribeWebPush(req.auth!.userId, {
      endpoint: String(sub.endpoint || ''),
      p256dh: String(sub.keys?.p256dh || ''),
      auth: String(sub.keys?.auth || ''),
    });
    if (!ok) {
      res.status(400).json({ error: 'INVALID_SUBSCRIPTION' });
      return;
    }
    res.json({ ok: true, webPushEnabled: isWebPushConfigured() });
  }));

  app.post('/api/push/web-unsubscribe', asyncHandler(requireAnySession), asyncHandler(async (req: Request, res: Response) => {
    const endpoint = String(req.body?.endpoint || '');
    if (endpoint) await unsubscribeWebPush(req.auth!.userId, endpoint);
    res.json({ ok: true });
  }));

  // Ringing call awaiting this user (e.g. answered from the lock-screen call
  // UI while the WebSocket was already connected, so no replay was sent).
  app.get('/api/calls/pending', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const pending = getPendingCallForUser(req.auth!.userId);
    res.json({ ok: true, pending: pending ? { ...pending.payload, ice: pending.ice } : null });
  }));

  // Decline a ringing call over REST. Used by the native lock-screen decline
  // action when the app itself is not running.
  app.post('/api/calls/:id/decline', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const callId = String(req.params.id);
    const call = (await db.prepare('SELECT id, caller_id, callee_id, status FROM calls WHERE id = ?').get(callId)) as
      | { caller_id: string; callee_id: string; status: string }
      | undefined;
    if (!call || call.callee_id !== req.auth!.userId) {
      res.status(404).json({ error: 'CALL_NOT_FOUND' });
      return;
    }
    if (call.status === 'ringing') {
      await db.prepare("UPDATE calls SET status = 'declined', ended_at = ? WHERE id = ?").run(Date.now(), callId);
    }
    cancelPendingCall(callId);
    broadcastToUser(call.caller_id, 'call:decline', { callId });
    res.json({ ok: true });
  }));

  app.get('/api/rtc/ice-servers', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    res.json({ iceServers: await buildIceServers(req.auth!.userId) });
  }));

  // Short-lived ICE config: HMAC TURN credentials + relay policy when TURN exists.
  app.get('/api/rtc/ice-config', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    res.json(await buildIceConfig(req.auth!.userId));
  }));

  // Reply to a status privately: delivered as a direct message to its owner.
  app.post('/api/statuses/:id/reply', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const statusId = String(req.params.id);
    const userId = req.auth!.userId;
    const text = String(req.body?.content || '').trim().slice(0, 2000);
    if (!text) {
      res.status(400).json({ error: 'EMPTY_REPLY' });
      return;
    }
    const status = await db
      .prepare('SELECT id, user_id, type, content, privacy, allowed_ids_json, expires_at FROM statuses WHERE id = ?')
      .get(statusId) as
      | { id: string; user_id: string; type: string; content: string; privacy: string; allowed_ids_json: string; expires_at: number }
      | undefined;
    if (!status || Number(status.expires_at) <= Date.now() || status.user_id === userId) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }
    if (await isBlockedBetween(userId, status.user_id)) {
      res.status(403).json({ error: 'BLOCKED' });
      return;
    }
    let permitted = status.privacy === 'everyone';
    if (status.privacy === 'contacts') permitted = await hasSharedChat(userId, status.user_id);
    if (status.privacy === 'only') {
      try {
        permitted = (JSON.parse(String(status.allowed_ids_json || '[]')) as string[]).includes(userId);
      } catch {
        permitted = false;
      }
    }
    if (!permitted) {
      res.status(403).json({ error: 'FORBIDDEN' });
      return;
    }

    const existing = await db
      .prepare(
        `SELECT c.id FROM chats c
         JOIN chat_members a ON a.chat_id = c.id AND a.user_id = ?
         JOIN chat_members b ON b.chat_id = c.id AND b.user_id = ?
         WHERE c.type = 'direct' LIMIT 1`
      )
      .get(userId, status.user_id) as { id: string } | undefined;
    const now = Date.now();
    let chatId = existing?.id;
    if (!chatId) {
      chatId = generateId('cht');
      await db.transaction(async (client) => {
        await prepareTransaction(client, `INSERT INTO chats (id, type, title, avatar_url, created_by, created_at) VALUES (?, 'direct', '', '', ?, ?)`).run(chatId, userId, now);
        await prepareTransaction(client, `INSERT INTO chat_members (chat_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)`).run(chatId, userId, now);
        await prepareTransaction(client, `INSERT INTO chat_members (chat_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)`).run(chatId, status.user_id, now);
      });
      broadcastToUser(userId, 'chat:created', { chatId });
      broadcastToUser(status.user_id, 'chat:created', { chatId });
    }
    const quote = status.type === 'text' ? status.content.slice(0, 80) : status.type === 'image' ? '📷' : '🎬';
    const content = `↩️ ردّ على حالتك «${quote}»\n${text}`;
    const msgId = generateId('msg');
    await db.prepare(
      `INSERT INTO messages (id, chat_id, sender_id, type, content, is_encrypted, created_at) VALUES (?, ?, ?, 'text', ?, 0, ?)`
    ).run(msgId, chatId, userId, content, now);
    const inserted = requireDatabaseRow(await db
      .prepare(`SELECT m.*, u.display_name AS sender_name, u.avatar_url AS sender_avatar FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?`)
      .get(msgId));
    for (const memberId of [userId, status.user_id]) {
      broadcastToUser(memberId, 'message:new', await formatMessageRow(inserted, memberId));
    }
    if (!new Set(getOnlineUserIds()).has(status.user_id)) {
      void notifyNewMessage(status.user_id, userId, chatId, '', msgId, 'text');
    }
    res.json({ ok: true, chatId, messageId: msgId });
  }));

  app.post('/api/upload', asyncHandler(requireVerifiedAuth), upload.single('file'), asyncHandler(async (req: Request, res: Response) => {
    if (!req.file) {
      res.status(400).json({ error: 'NO_FILE' });
      return;
    }
    const uploadRestrictHours = await getAppSetting<number>('new_account_upload_restrict_hours', 0);
    if (uploadRestrictHours > 0) {
      const owner = await db.prepare('SELECT created_at FROM users WHERE id = ?').get(req.auth!.userId) as { created_at: number } | undefined;
      if (owner && Date.now() - Number(owner.created_at) < uploadRestrictHours * 3600000) {
        res.status(403).json({ error: 'NEW_ACCOUNT_UPLOAD_RESTRICTED', message: 'رفع الملفات مقيد للحسابات الجديدة مؤقتاً' });
        return;
      }
    }
    const attachment = await uploadPrivateAttachment(req.auth!.userId, req.file);
    res.json({
      url: attachment.signedUrl,
      storagePath: attachment.key,
      name: req.file.originalname,
      size: req.file.size,
      mime: req.file.mimetype,
    });
  }));

  // ------------------------------------------------------------------
  // 8. CALL HISTORY
  // ------------------------------------------------------------------
  app.get('/api/calls', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const userId = req.auth!.userId;
    const rows = await db
      .prepare(
        `SELECT c.*,
                caller.display_name AS caller_name, caller.avatar_url AS caller_avatar,
                callee.display_name AS callee_name, callee.avatar_url AS callee_avatar
         FROM calls c
         JOIN users caller ON caller.id = c.caller_id
         JOIN users callee ON callee.id = c.callee_id
         WHERE c.caller_id = ? OR c.callee_id = ?
         ORDER BY c.started_at DESC LIMIT 80`
      )
      .all(userId, userId);
    const calls = await Promise.all(rows.map(async (call) => ({
      ...call,
      caller_avatar: await signAttachmentIfStored(call.caller_avatar),
      callee_avatar: await signAttachmentIfStored(call.callee_avatar),
    })));
    res.json({ calls });
  }));

  // ------------------------------------------------------------------
  // 9. STATUSES (STORIES) WITH PRIVACY & VIEW TRACKING
  // ------------------------------------------------------------------
  app.get('/api/statuses', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const userId = req.auth!.userId;
    const now = Date.now();
    const rows = await db
      .prepare(
        `SELECT s.*, u.display_name, u.avatar_url
         FROM statuses s JOIN users u ON u.id = s.user_id
         WHERE s.expires_at > ? AND u.is_banned = 0
         ORDER BY s.created_at DESC`
      )
      .all(now);

    const visible = [];
    for (const s of rows) {
      const ownerId = String(s.user_id);
      if (ownerId === userId) {
        visible.push(s);
        continue;
      }
      if (await isBlockedBetween(userId, ownerId)) continue;
      if (s.privacy === 'everyone') {
        visible.push(s);
        continue;
      }
      if (s.privacy === 'contacts' && await hasSharedChat(userId, ownerId)) {
        visible.push(s);
        continue;
      }
      if (s.privacy === 'only') {
        try {
          const allowed = JSON.parse(String(s.allowed_ids_json || '[]')) as string[];
          if (allowed.includes(userId)) visible.push(s);
        } catch {
          continue;
        }
      }
    }

    const statuses = await Promise.all(visible.map(async (s) => {
      const views = await db
        .prepare(
          `SELECT sv.viewer_id, sv.viewed_at, u.display_name, u.avatar_url
           FROM status_views sv JOIN users u ON u.id = sv.viewer_id
           WHERE sv.status_id = ? ORDER BY sv.viewed_at DESC`
        )
        .all(s.id);
      const signedViews = await Promise.all(views.map(async (view) => ({
        ...view,
        avatar_url: await signAttachmentIfStored(view.avatar_url),
      })));
      const isMine = s.user_id === userId;
      return {
        id: s.id,
        userId: s.user_id,
        displayName: s.display_name,
        avatarUrl: await signAttachmentIfStored(s.avatar_url),
        type: s.type,
        content: s.content,
        mediaUrl: await signAttachmentIfStored(s.media_url),
        bgColor: s.bg_color,
        privacy: s.privacy,
        expiresAt: Number(s.expires_at),
        createdAt: Number(s.created_at),
        viewedByMe: views.some((v) => v.viewer_id === userId),
        viewsCount: views.length,
        viewers: isMine ? signedViews : [],
      };
    }));

    res.json({ statuses });
  }));

  app.post('/api/statuses', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const userId = req.auth!.userId;
    const b = req.body || {};
    const type = ['text', 'image', 'video'].includes(b.type) ? b.type : 'text';
    const privacy = ['everyone', 'contacts', 'only'].includes(b.privacy) ? b.privacy : 'everyone';
    const allowedIds = Array.isArray(b.allowedIds) ? b.allowedIds.map(String) : [];
    const mediaUrl = String(b.mediaUrl || '');
    if (mediaUrl && !ownedAttachmentKey(mediaUrl, userId)) {
      res.status(400).json({ error: 'INVALID_ATTACHMENT', message: 'يجب رفع المرفق من هذا الحساب أولاً' });
      return;
    }

    const statusId = generateId('sts');
    const now = Date.now();
    const expiresAt = now + 24 * 60 * 60 * 1000;

    await db.prepare(
      `INSERT INTO statuses (id, user_id, type, content, media_url, bg_color, privacy, allowed_ids_json, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      statusId,
      userId,
      type,
      String(b.content || '').slice(0, 500),
      mediaUrl,
      String(b.bgColor || '#0D5C54'),
      privacy,
      JSON.stringify(allowedIds),
      expiresAt,
      now
    );

    res.json({ id: statusId, expiresAt });
  }));

  app.post('/api/statuses/:id/view', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    const statusId = String(req.params.id);
    const userId = req.auth!.userId;
    const status = await db
      .prepare('SELECT user_id, privacy, allowed_ids_json, expires_at FROM statuses WHERE id = ?')
      .get(statusId) as
      | { user_id: string; privacy: string; allowed_ids_json: string; expires_at: number }
      | undefined;
    if (!status || Number(status.expires_at) <= Date.now()) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }
    if (status.user_id !== userId) {
      let permitted = false;
      if (!await isBlockedBetween(userId, status.user_id)) {
        if (status.privacy === 'everyone') {
          permitted = true;
        } else if (status.privacy === 'contacts') {
          permitted = await hasSharedChat(userId, status.user_id);
        } else if (status.privacy === 'only') {
          try {
            const allowed = JSON.parse(String(status.allowed_ids_json || '[]')) as string[];
            permitted = allowed.includes(userId);
          } catch {
            permitted = false;
          }
        }
      }
      if (!permitted) {
        res.status(403).json({ error: 'FORBIDDEN' });
        return;
      }
      await db.prepare('INSERT OR IGNORE INTO status_views (status_id, viewer_id, viewed_at) VALUES (?, ?, ?)').run(
        statusId,
        userId,
        Date.now()
      );
      broadcastToUser(status.user_id, 'status:viewed', { statusId, viewerId: userId });
    }
    res.json({ ok: true });
  }));

  app.delete('/api/statuses/:id', asyncHandler(requireVerifiedAuth), asyncHandler(async (req: Request, res: Response) => {
    await db.prepare('DELETE FROM statuses WHERE id = ? AND user_id = ?').run(String(req.params.id), req.auth!.userId);
    res.json({ ok: true });
  }));

  // ------------------------------------------------------------------
  // 10. ADMIN CONSOLE, MONITORING & BACKUP/RESTORE
  // ------------------------------------------------------------------
  app.get('/api/admin/overview', asyncHandler(requireAdmin), asyncHandler(async (_req: Request, res: Response) => {
    const usersCount = Number((await db.prepare('SELECT COUNT(*) AS cnt FROM users').get() as { cnt: string }).cnt);
    const messagesCount = Number((await db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: string }).cnt);
    const callsCount = Number((await db.prepare('SELECT COUNT(*) AS cnt FROM calls').get() as { cnt: string }).cnt);
    const openReportsCount = Number((await db.prepare("SELECT COUNT(*) AS cnt FROM reports WHERE status = 'open'").get() as { cnt: string }).cnt);
    const avgLatency = Number((await db.prepare('SELECT COALESCE(AVG(duration_ms), 0) AS avg FROM server_metrics').get() as { avg: string }).avg);
    const errorLogs = await db
      .prepare('SELECT * FROM server_metrics WHERE status_code >= 400 ORDER BY created_at DESC LIMIT 30')
      .all();
    const auditLogs = await db.prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 40').all();

    res.json({
      stats: {
        usersCount,
        messagesCount,
        callsCount,
        openReportsCount,
        activeWsConnections: getActiveConnectionsCount(),
        avgResponseMs: Math.round(avgLatency),
      },
      errorLogs,
      auditLogs,
    });
  }));

  app.get('/api/admin/users', asyncHandler(requireAdmin), asyncHandler(async (_req: Request, res: Response) => {
    const users = await Promise.all((await db.prepare(`SELECT ${SAFE_USER_COLUMNS} FROM users ORDER BY created_at DESC`).all())
      .map((user) => signUserAvatar(user)));
    res.json({ users });
  }));

  app.patch('/api/admin/users/:id', asyncHandler(requireAdmin), asyncHandler(async (req: Request, res: Response) => {
    const targetId = String(req.params.id);
    if (targetId === req.auth!.userId) {
      res.status(400).json({ error: 'CANNOT_MODIFY_SELF', message: 'لا يمكنك حظر أو تعديل دور حسابك الإداري الحالي' });
      return;
    }
    const existing = await db.prepare('SELECT id FROM users WHERE id = ?').get(targetId);
    if (!existing) {
      res.status(404).json({ error: 'USER_NOT_FOUND' });
      return;
    }
    if (typeof req.body?.isBanned === 'boolean') {
      await db.prepare('UPDATE users SET is_banned = ? WHERE id = ?').run(req.body.isBanned ? 1 : 0, targetId);
      if (req.body.isBanned) {
        const ses = await db.prepare('SELECT id FROM sessions WHERE user_id = ?').all(targetId) as Array<{ id: string }>;
        await db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ?').run(Date.now(), targetId);
        for (const s of ses) disconnectSessionSockets(s.id);
      }
      await logAudit(req.auth!.userId, req.body.isBanned ? 'ADMIN_BAN_USER' : 'ADMIN_UNBAN_USER', `target=${targetId}`, getClientIp(req));
    }
    if (req.body?.role === 'admin' || req.body?.role === 'user') {
      await db.prepare('UPDATE users SET role = ? WHERE id = ?').run(req.body.role, targetId);
      await logAudit(req.auth!.userId, 'ADMIN_SET_ROLE', `target=${targetId} role=${req.body.role}`, getClientIp(req));
    }
    res.json({ ok: true });
  }));

  app.get('/api/admin/reports', asyncHandler(requireAdmin), asyncHandler(async (_req: Request, res: Response) => {
    const reports = await db
      .prepare(
        `SELECT r.*, u1.display_name AS reporter_name, u2.display_name AS reported_name
         FROM reports r
         JOIN users u1 ON u1.id = r.reporter_id
         JOIN users u2 ON u2.id = r.reported_user_id
         ORDER BY r.created_at DESC`
      )
      .all();
    res.json({ reports });
  }));

  app.patch('/api/admin/reports/:id', asyncHandler(requireAdmin), asyncHandler(async (req: Request, res: Response) => {
    const status = ['open', 'reviewed', 'resolved'].includes(req.body?.status) ? req.body.status : 'resolved';
    const note = String(req.body?.adminNote || '').slice(0, 300);
    const result = await db.prepare('UPDATE reports SET status = ?, admin_note = ? WHERE id = ?').run(status, note, String(req.params.id));
    if (result.changes === 0) {
      res.status(404).json({ error: 'REPORT_NOT_FOUND' });
      return;
    }
    await logAudit(req.auth!.userId, 'ADMIN_UPDATE_REPORT', `report=${String(req.params.id)} status=${status}`, getClientIp(req));
    res.json({ ok: true });
  }));

  app.get('/api/admin/backup', asyncHandler(requireAdmin), asyncHandler(async (_req: Request, res: Response) => {
    const snapshot = await createDbBackupSnapshot();
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="thuraya-backup-${Date.now()}.json"`);
    res.send(JSON.stringify(snapshot, null, 2));
  }));

  app.post('/api/admin/restore', asyncHandler(requireAdmin), asyncHandler(async (req: Request, res: Response) => {
    try {
      await restoreDbBackupSnapshot(req.body);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: 'RESTORE_FAILED', message: (err as Error).message });
    }
  }));

  // ------------------------------------------------------------------
  // 11. FULL SOURCE CODE + ANDROID CAPACITOR PROJECT ZIP EXPORT
  // ------------------------------------------------------------------
  const handleExportProjectZip = async (_req: Request, res: Response) => {
    try {
      const zip = new JSZip();
      const rootDir = process.cwd();
      const EXCLUDE = new Set([
        'node_modules',
        'data',
        'uploads',
        '.git',
        '.env',
        '.aistudio',
        'coverage',
        'debug.keystore',
        'google-services.json',
      ]);

      const walk = (dir: string, relBase: string) => {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (EXCLUDE.has(entry.name)) continue;
          if (entry.name.startsWith('.env') && entry.name !== '.env.example') continue;
          if (!relBase && entry.name.endsWith('.zip')) continue;
          if (/\.(jks|keystore|p12|pem|key|db|sqlite)$/i.test(entry.name)) continue;
          const fullPath = path.join(dir, entry.name);
          const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            walk(fullPath, relPath);
          } else if (entry.isFile()) {
            zip.file(
              relPath,
              fs.readFileSync(fullPath),
              relPath === 'android/gradlew' ? { unixPermissions: 0o755 } : undefined
            );
          }
        }
      };

      walk(rootDir, '');

      // Bundle @capacitor/android native Gradle subproject so Android Studio / CI builds work without npm install
      const capAndroidDir = path.join(rootDir, 'node_modules', '@capacitor', 'android', 'capacitor');
      if (fs.existsSync(capAndroidDir)) {
        const walkCap = (dir: string, relBase: string) => {
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.name === 'build' || entry.name === '.gradle') continue;
            const fullPath = path.join(dir, entry.name);
            const relPath = `${relBase}/${entry.name}`;
            if (entry.isDirectory()) {
              walkCap(fullPath, relPath);
            } else if (entry.isFile()) {
              zip.file(relPath, fs.readFileSync(fullPath));
            }
          }
        };
        walkCap(capAndroidDir, 'node_modules/@capacitor/android/capacitor');
      }
      const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', platform: 'UNIX' });
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Length', String(buffer.length));
      res.setHeader('Content-Disposition', 'attachment; filename="al-thuraya-source-android.zip"');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.send(buffer);
    } catch (err) {
      res.status(500).json({ error: 'ZIP_FAILED', message: (err as Error).message });
    }
  };

  // Source export is an admin tool. In production it is off unless explicitly enabled,
  // so a public messenger never serves its own code and Android config to anyone.
  const sourceExportGate = (req: Request, res: Response, next: NextFunction) => {
    if (process.env.NODE_ENV === 'production' && process.env.THURAYA_ENABLE_SOURCE_EXPORT !== 'true') {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }
    next();
  };
  app.get('/api/export/project.zip', sourceExportGate, asyncHandler(requireAdmin), asyncHandler(handleExportProjectZip));
  app.get('/al-thuraya-source-android.zip', sourceExportGate, asyncHandler(requireAdmin), asyncHandler(handleExportProjectZip));

  const handleExportHtmlZip = async (_req: Request, res: Response) => {
    try {
      const distDir = path.resolve(process.cwd(), 'dist');
      const fallbackDir = path.resolve(process.cwd(), 'android/app/src/main/assets/public');
      const sourceDir = fs.existsSync(path.join(distDir, 'index.html')) ? distDir : fallbackDir;

      if (!fs.existsSync(path.join(sourceDir, 'index.html'))) {
        res.status(404).json({ error: 'HTML_BUNDLE_NOT_FOUND', message: 'يجب بناء الواجهة أولاً عبر npm run build' });
        return;
      }

      const zip = new JSZip();
      const walkHtml = (dir: string, relBase: string) => {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name);
          const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            walkHtml(fullPath, relPath);
          } else if (entry.isFile()) {
            if (relPath === 'index.html') {
              let html = fs.readFileSync(fullPath, 'utf8');
              html = html
                .replace(/src="\/(assets|src|registerSW)/g, 'src="./$1')
                .replace(/href="\/(assets|manifest\.webmanifest|apple-touch-icon|icon\.svg)/g, 'href="./$1');
              zip.file(relPath, html);
            } else {
              zip.file(relPath, fs.readFileSync(fullPath));
            }
          }
        }
      };

      walkHtml(sourceDir, '');
      const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Length', String(buffer.length));
      res.setHeader('Content-Disposition', 'attachment; filename="al-thuraya-html-bundle.zip"');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.send(buffer);
    } catch (err) {
      res.status(500).json({ error: 'HTML_ZIP_FAILED', message: (err as Error).message });
    }
  };

  app.get('/api/export/html.zip', asyncHandler(handleExportHtmlZip));
  app.get('/al-thuraya-html-bundle.zip', asyncHandler(handleExportHtmlZip));

  const luxuryIconPath = path.resolve(process.cwd(), 'src/assets/images/thuraya_luxury_icon_1795818713527.jpg');
  app.get('/al-thuraya-icon.jpg', asyncHandler((_req: Request, res: Response) => {
    if (!fs.existsSync(luxuryIconPath)) {
      res.status(404).json({ error: 'ICON_NOT_FOUND' });
      return;
    }
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.sendFile(luxuryIconPath);
  }));
  app.get('/al-thuraya-icon-download.jpg', asyncHandler((_req: Request, res: Response) => {
    if (!fs.existsSync(luxuryIconPath)) {
      res.status(404).json({ error: 'ICON_NOT_FOUND' });
      return;
    }
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Disposition', 'attachment; filename="al-thuraya-icon.jpg"');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.sendFile(luxuryIconPath);
  }));

  // Android APK direct download (installable package built for this server).
  const apkPathCandidates = [
    process.env.APK_PATH,
    '/var/lib/althuraya/downloads/al-thuraya.apk',
    path.join(process.cwd(), 'public', 'al-thuraya.apk'),
    path.join(process.cwd(), 'downloads', 'al-thuraya.apk'),
  ].filter((p): p is string => Boolean(p));
  app.get(['/al-thuraya.apk', '/download/al-thuraya.apk'], asyncHandler((_req: Request, res: Response) => {
    const apkPath = apkPathCandidates.find((p) => fs.existsSync(p));
    if (!apkPath) {
      res.status(404).json({ error: 'APK_NOT_FOUND', message: '\u0645\u0644\u0641 APK \u063a\u064a\u0631 \u0645\u062a\u0627\u062d \u062d\u0627\u0644\u064a\u0627\u064b' });
      return;
    }
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Disposition', 'attachment; filename="al-thuraya.apk"');
    // Same filename for every release: never let a proxy/browser cache serve an old APK.
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.sendFile(path.resolve(apkPath));
  }));

  app.get('/download.html', asyncHandler((_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!doctype html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>تنزيل وتصدير مشروع الثريا – AL THURAYA</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;background:#0B1114;color:#F1F5F9;margin:0;padding:20px;line-height:1.7}
    .wrap{max-width:680px;margin:0 auto}
    .card{background:#121B20;border:1px solid #1E2D36;border-radius:16px;padding:20px;margin-bottom:16px}
    h1{margin:0 0 8px;font-size:22px;color:#F3D999}
    h2{margin:0 0 8px;font-size:17px;color:#fff}
    p{margin:0 0 12px;color:#CBD5E1;font-size:14px}
    .btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:12px 18px;border-radius:12px;text-decoration:none;font-weight:700;font-size:14px;border:none;cursor:pointer;margin:4px 0}
    .btn-primary{background:#0D5C54;color:#fff}
    .btn-gold{background:#B48A3E;color:#0B1114}
    .btn-outline{background:transparent;color:#38BDF8;border:1px solid #334155}
    code{display:block;background:#090E11;border:1px solid #1E2D36;padding:10px;border-radius:10px;font-size:12px;direction:ltr;word-break:break-all;color:#93C5FD;margin-top:8px}
    .badge{display:inline-block;padding:3px 10px;border-radius:8px;background:#0D5C54/30;border:1px solid #0D5C54;color:#5EEAD4;font-size:12px;margin-bottom:10px}
    .icon-box{display:flex;align-items:center;gap:16px;flex-wrap:wrap}
    .icon-preview{width:140px;height:140px;border-radius:28px;border:2px solid #B48A3E;object-fit:cover;box-shadow:0 12px 30px rgba(0,0,0,.45)}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="badge">com.thuraya.messenger</div>
      <h1>مركز تصدير وتنزيل الثريا – AL THURAYA</h1>
      <p>اختر الحزمة المناسبة لمنصتك أو للتنزيل المباشر إلى هاتف Android بدون أي كلمات مرور أو مفاتيح سرية.</p>
      <a class="btn btn-outline" href="/">فتح تطبيق الثريا (PWA)</a>
    </div>

    <div class="card">
      <h2>📱 تنزيل تطبيق Android (APK) — تثبيت مباشر</h2>
      <p>حمّل ملف APK وثبّته مباشرة على هاتف Android (فعّل «التثبيت من مصادر غير معروفة» عند الطلب). يتصل التطبيق تلقائياً بهذا الخادم: althuraya.xyz</p>
      <a class="btn btn-primary" href="/al-thuraya.apk">تنزيل APK الآن</a>
      <code id="apkUrl"></code>
    </div>

    <div class="card">
      <h2>1. أيقونة تطبيق الثريا الفخمة (1:1 عالية الدقة)</h2>
      <div class="icon-box">
        <img class="icon-preview" src="/al-thuraya-icon.jpg" alt="أيقونة الثريا الفخمة" />
        <div style="flex:1;min-width:220px">
          <p>أيقونة زمردية وذهبية ثلاثية الأبعاد جاهزة للرفع في AppMama.</p>
          <a class="btn btn-gold" href="/al-thuraya-icon-download.jpg" download="al-thuraya-icon.jpg">تنزيل الأيقونة (JPG)</a>
        </div>
      </div>
      <code id="iconUrl"></code>
    </div>

    <div class="card">
      <h2>2. حزمة HTML الجاهزة (لأدوات HTML إلى APK)</h2>
      <p>تحتوي على <code>index.html</code> المبني + مجلد <code>assets/</code> + الأيقونات في الجذر مباشرة.</p>
      <a class="btn btn-gold" href="/al-thuraya-html-bundle.zip" download="al-thuraya-html-bundle.zip">تنزيل حزمة HTML (ZIP)</a>
      <code id="htmlUrl"></code>
    </div>

    <div class="card">
      <h2>3. المشروع الكامل + Android + الخادم (Capacitor / AppMama)</h2>
      <p>يحتوي على الكود المصدري <code>src/</code>، الخادم <code>server.ts</code>، مجلد <code>android/</code> مع <code>gradlew</code>، ومجلد <code>dist/</code>.</p>
      <a class="btn btn-primary" href="/al-thuraya-source-android.zip" download="al-thuraya-source-android.zip">تنزيل المشروع الكامل (ZIP)</a>
      <code id="fullUrl"></code>
    </div>
  </div>
  <script>
    const origin = window.location.origin;
    document.getElementById('apkUrl').textContent = origin + '/al-thuraya.apk';
    document.getElementById('iconUrl').textContent = origin + '/al-thuraya-icon.jpg';
    document.getElementById('htmlUrl').textContent = origin + '/al-thuraya-html-bundle.zip';
    document.getElementById('fullUrl').textContent = origin + '/al-thuraya-source-android.zip';
  </script>
</body>
</html>`);
  }));

  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    console.error('Request failed:', error instanceof Error ? error.name : 'UnknownError');
    res.status(500).json({ error: 'INTERNAL_SERVER_ERROR', message: 'تعذر إكمال الطلب حالياً' });
  });

  // ------------------------------------------------------------------
  // 12. VITE DEV MIDDLEWARE OR PRODUCTION STATIC SERVING
  // ------------------------------------------------------------------
  // Public pages linked from the Google Play listing (privacy policy + account deletion).
  const PUBLIC_PAGES: Record<string, string> = { '/privacy.html': 'privacy.html', '/privacy': 'privacy.html', '/delete-account.html': 'delete-account.html', '/delete-account': 'delete-account.html' };
  const escapeHtml = (v: string) => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
  const pageCache = new Map<string, string>();
  for (const [route, file] of Object.entries(PUBLIC_PAGES)) {
    app.get(route, (_req, res) => {
      let html = pageCache.get(file);
      if (!html) {
        const supportEmail = escapeHtml(String(process.env.SUPPORT_EMAIL || '').trim() || 'support email not configured');
        html = fs.readFileSync(path.resolve(process.cwd(), 'server', 'pages', file), 'utf8')
          .replaceAll('{{SUPPORT_EMAIL}}', supportEmail)
          .replaceAll('{{UPDATED}}', '2026-12-29');
        pageCache.set(file, html);
      }
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.type('html').send(html);
    });
  }

  const server = http.createServer(app);
  setupWebSocketServer(server);

  registerControlRoutes(app, { getClientIp });
  registerAuthorityRoutes(app, { getClientIp });
  registerAdminStatic(app);

  // Android App Links: published APK package + release signer fingerprint.
  app.get('/.well-known/assetlinks.json', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json([{
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: 'com.thuraya.messenger',
        sha256_cert_fingerprints: ['EF:1E:52:62:E2:DA:52:12:AE:CD:DA:E3:3B:7A:87:6E:1B:2B:E5:24:98:F4:A3:C3:82:0B:95:57:09:1C:71:65'],
      },
    }]);
  });

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use('/api', (_req, res) => {
      res.status(404).json({ error: 'API_NOT_FOUND', message: 'المسار غير موجود' });
    });
    app.use(express.static(distDir));
    app.get('*', asyncHandler((_req, res) => {
      // HTML entries (home + /web app) must never be cached with an old bundle hash.
      res.setHeader('Cache-Control', 'no-store');
      res.sendFile(path.join(distDir, 'index.html'));
    }));
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  // Remove statuses (and their view records) once their 24 hours have passed.
  const purgeExpiredStatuses = async () => {
    try {
      const now = Date.now();
      const expiredMedia = await db
        .prepare(
          `SELECT s.media_url FROM statuses s
           WHERE s.expires_at <= ? AND s.media_url != ''
             AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.media_url = s.media_url)`
        )
        .all(now) as Array<{ media_url: string }>;
      await deletePrivateAttachments(expiredMedia.map((row) => row.media_url));
      await db.prepare('DELETE FROM status_views WHERE status_id IN (SELECT id FROM statuses WHERE expires_at <= ?)').run(now);
      await db.prepare('DELETE FROM statuses WHERE expires_at <= ?').run(now);
      // Data retention (also stated in the privacy policy).
      const DAY = 24 * 60 * 60 * 1000;
      await db.prepare('DELETE FROM otp_challenges WHERE created_at <= ?').run(now - DAY);
      await db.prepare('DELETE FROM email_challenges WHERE created_at <= ?').run(now - DAY);
      await db.prepare('DELETE FROM sessions WHERE revoked_at IS NOT NULL AND revoked_at <= ?').run(now - 30 * DAY);
      await db.prepare('DELETE FROM server_metrics WHERE created_at <= ?').run(now - 14 * DAY);
      await db.prepare('DELETE FROM audit_logs WHERE created_at <= ?').run(now - 90 * DAY);
    } catch {
      console.warn('Scheduled cleanup failed');
    }
  };
  void purgeExpiredStatuses();
  setInterval(() => { void purgeExpiredStatuses(); }, 60 * 60 * 1000).unref();
  setInterval(() => { void tryCleanupDeliveredMedia(); }, 60 * 60 * 1000).unref();

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[AL THURAYA] Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start AL THURAYA server:', err instanceof Error ? err.name : 'UnknownError');
  process.exit(1);
});
