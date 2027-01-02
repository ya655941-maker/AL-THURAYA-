import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Express, NextFunction, Request, Response } from 'express';
import { db } from '../db.ts';
import { DATA_DIR, LOCAL_DB_PATH } from '../sqlite-db.ts';
import { disconnectSessionSockets } from '../ws.ts';
import { ensureAdminSchema, PERMISSION_CATALOG, SYSTEM_ROLES } from './schema.ts';
import { getAllSettings, setAppSetting, SETTING_KEYS } from './settings.ts';
import {
  apiKeyHint, createSmsDevice, deleteSmsDevice, deviceDailyCount, getSmsDeviceRow,
  listSmsDeviceRows, seedSmsDeviceFromEnvIfEmpty, testSmsDeviceConnectivity, updateSmsDevice,
  type SmsDeviceRow,
} from './sms.ts';
import {
  hashPassword, maskPhone, newId, randomToken, sha256Hex, timingSafeStringEqual, verifyPassword,
} from './util.ts';
const execFileAsync = promisify(execFile);
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOCK_MS = 15 * 60 * 1000;
const MAX_FAILS = 5;

// ---------------------------------------------------------------------------
// Local types / helpers
// ---------------------------------------------------------------------------

interface ControlAdmin {
  id: string; username: string; display_name: string | null; role_key: string;
  permissions: string[]; is_active: number; must_change_password: number;
}
type Ctx = Request & { controlAdmin?: ControlAdmin; controlSessionId?: string };
interface Deps { getClientIp: (req: Request) => string }

function wrap(fn: (req: Ctx, res: Response) => Promise<void>) {
  return (req: Request, res: Response) => {
    Promise.resolve(fn(req as Ctx, res)).catch((err) => {
      console.error('[control]', err);
      if (!res.headersSent) res.status(500).json({ error: 'INTERNAL_ERROR', message: 'حدث خطأ داخلي في الخادم' });
    });
  };
}
function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: code, message });
}
function str(v: unknown, max = 500): string { return String(v ?? '').trim().slice(0, max); }
function intIn(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
}
function pagination(req: Request): { page: number; pageSize: number; offset: number } {
  const page = intIn(req.query.page, 1, 100000, 1);
  const pageSize = intIn(req.query.pageSize, 1, 100, 25);
  return { page, pageSize, offset: (page - 1) * pageSize };
}
function hasPerm(admin: ControlAdmin, perm: string): boolean {
  return admin.role_key === 'super_admin' || admin.permissions.includes('*') || admin.permissions.includes(perm);
}
function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function isSecureReq(req: Request): boolean {
  return req.secure || req.headers['x-forwarded-proto'] === 'https';
}
function passwordPolicyError(pw: string): string | null {
  if (pw.length < 12) return 'يجب أن تكون كلمة المرور 12 حرفاً على الأقل';
  if (!/[a-zA-Z]/.test(pw) || !/\d/.test(pw)) return 'يجب أن تحتوي كلمة المرور على حروف وأرقام';
  return null;
}
async function audit(admin: ControlAdmin | null, deps: Deps, req: Request, action: string,
  targetType: string | null, targetId: string | null, result: string,
  metadata: Record<string, unknown> = {}): Promise<void> {
  try {
    await db.prepare(
      `INSERT INTO admin_audit_logs (id, admin_id, admin_username, role_key, action, target_type, target_id, result, metadata_json, ip, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId('adm'), admin?.id || null, admin?.username || null, admin?.role_key || null,
      action, targetType, targetId, result, JSON.stringify(metadata), deps.getClientIp(req), Date.now(),
    );
  } catch { /* audit must never break the request path */ }
}
function publicAdmin(a: ControlAdmin): Record<string, unknown> {
  return {
    id: a.id, username: a.username, displayName: a.display_name, roleKey: a.role_key,
    permissions: a.role_key === 'super_admin' ? ['*'] : a.permissions,
    mustChangePassword: Number(a.must_change_password) === 1,
  };
}

// ---------------------------------------------------------------------------
// Auth middleware
// ---------------------------------------------------------------------------

async function loadAdminByToken(req: Ctx): Promise<ControlAdmin | null> {
  const token = parseCookies(req.headers.cookie)['thuraya_admin_control'];
  if (!token) return null;
  await ensureAdminSchema();
  const ses = await db.prepare(
    'SELECT id, admin_id, expires_at FROM admin_sessions WHERE token_hash = ?',
  ).get(sha256Hex(token)) as { id: string; admin_id: string; expires_at: number } | undefined;
  if (!ses || Number(ses.expires_at) < Date.now()) return null;
  const row = await db.prepare(
    'SELECT id, username, display_name, role_key, permissions, is_active, must_change_password FROM admin_users WHERE id = ?',
  ).get(ses.admin_id) as ControlAdmin | undefined;
  if (!row || Number(row.is_active) !== 1) return null;
  let perms: string[] = [];
  try { perms = JSON.parse(String(row.permissions || '[]')); } catch { perms = []; }
  req.controlSessionId = ses.id;
  return { ...row, permissions: Array.isArray(perms) ? perms : [] };
}

function requireControl(permission?: string, opts: { allowMustChange?: boolean } = {}) {
  return async (req: Ctx, res: Response, next: NextFunction) => {
    try {
    const admin = await loadAdminByToken(req);
    if (!admin) { fail(res, 401, 'UNAUTHENTICATED', 'يجب تسجيل الدخول كمسؤول'); return; }
    req.controlAdmin = admin;
    if (Number(admin.must_change_password) === 1 && !opts.allowMustChange) {
      fail(res, 403, 'PASSWORD_CHANGE_REQUIRED', 'يجب تغيير كلمة المرور المؤقتة قبل المتابعة');
      return;
    }
    if (permission && !hasPerm(admin, permission)) {
      fail(res, 403, 'FORBIDDEN', 'صلاحيات غير كافية');
      return;
    }
    // CSRF double-submit for mutating requests (login excluded by not using this middleware there)
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      const expected = parseCookies(req.headers.cookie)['thuraya_admin_csrf'] || '';
      const provided = String(req.headers['x-csrf-token'] || '');
      if (!expected || !timingSafeStringEqual(expected, provided)) {
        fail(res, 403, 'CSRF_INVALID', 'رمز الحماية من CSRF مفقود أو غير صالح');
        return;
      }
    }
    next();
    } catch (err) {
      console.error('[control] auth middleware', err);
      if (!res.headersSent) fail(res, 500, 'INTERNAL_ERROR', 'حدث خطأ داخلي في الخادم');
    }
  };
}

// Login rate limiting (IP+username) layered on top of DB lockout
const loginAttempts = new Map<string, { count: number; resetAt: number }>();
function loginRateLimited(key: string): boolean {
  const now = Date.now();
  const hit = loginAttempts.get(key);
  if (!hit || now > hit.resetAt) { loginAttempts.set(key, { count: 1, resetAt: now + 15 * 60_000 }); return false; }
  hit.count += 1;
  return hit.count > 30;
}

// ---------------------------------------------------------------------------
// Media helpers
// ---------------------------------------------------------------------------

function uploadsDir(): string {
  return process.env.UPLOADS_DIR ? path.resolve(process.env.UPLOADS_DIR) : path.join(DATA_DIR, 'attachments');
}
function backupDir(): string {
  return process.env.ADMIN_BACKUP_DIR ? path.resolve(process.env.ADMIN_BACKUP_DIR) : path.join(DATA_DIR, 'backups');
}
function walkFiles(root: string): string[] {
  const out: string[] = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) out.push(full);
    }
  }
  return out.sort();
}
async function referencedMediaKeys(): Promise<{ paths: Set<string>; names: Set<string> }> {
  const paths = new Set<string>(); const names = new Set<string>();
  const rows = [
    ...(await db.prepare("SELECT media_url FROM messages WHERE media_url IS NOT NULL AND media_url <> ''").all() as Array<{ media_url: string }>),
    ...(await db.prepare("SELECT media_url FROM statuses WHERE media_url IS NOT NULL AND media_url <> ''").all().catch(() => []) as Array<{ media_url: string }>),
  ];
  for (const r of rows) {
    const v = String(r.media_url || '');
    if (!v) continue;
    const clean = v.split('?')[0].replace(/^\//, '');
    paths.add(clean); names.add(path.basename(clean));
  }
  return { paths, names };
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export function registerControlRoutes(app: Express, deps: Deps): void {
  // One-time seed of the legacy env TextBee device (no secrets logged).
  void seedSmsDeviceFromEnvIfEmpty().catch(() => undefined);

  app.use('/api/control', (req, res, next) => {
    const host = String(req.hostname || '').toLowerCase();
    const allowed = host.startsWith('admin.') || process.env.ADMIN_ALLOW_ANY_HOST === '1';
    if (!allowed) { fail(res, 404, 'NOT_FOUND', 'المسار غير موجود'); return; }
    next();
  });

  // ---------------------------------------------------------- Auth
  app.post('/api/control/auth/login', wrap(async (req, res) => {
    const ip = deps.getClientIp(req);
    const username = str(req.body?.username, 64);
    const password = String(req.body?.password || '');
    if (!username || !password) { fail(res, 400, 'INVALID_INPUT', 'اسم المستخدم وكلمة المرور مطلوبان'); return; }
    if (loginRateLimited(`${ip}:${username.toLowerCase()}`)) {
      fail(res, 429, 'RATE_LIMITED', 'تم تجاوز محاولات الدخول. حاول لاحقاً');
      return;
    }
    await ensureAdminSchema();
    const admin = await db.prepare('SELECT * FROM admin_users WHERE lower(username) = lower(?)').get(username) as (ControlAdmin & { password_hash: string; failed_attempts: number; locked_until: number | null }) | undefined;
    const now = Date.now();
    if (admin && admin.locked_until && Number(admin.locked_until) > now) {
      fail(res, 423, 'ACCOUNT_LOCKED', 'الحساب مقفل مؤقتاً بسبب محاولات فاشلة متكررة');
      return;
    }
    const valid = Boolean(admin && Number(admin.is_active) === 1 && (await verifyPassword(admin.password_hash, password)));
    if (!valid) {
      if (admin && Number(admin.is_active) === 1) {
        const fails = Number(admin.failed_attempts || 0) + 1;
        const lockedUntil = fails >= MAX_FAILS ? now + LOCK_MS : null;
        await db.prepare('UPDATE admin_users SET failed_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?')
          .run(lockedUntil ? 0 : fails, lockedUntil, now, admin.id);
      }
      await audit(admin || null, deps, req, 'ADMIN_LOGIN_FAILED', 'admin_user', admin?.id || null, 'failed', { username });
      fail(res, 401, 'INVALID_CREDENTIALS', 'بيانات الدخول غير صحيحة');
      return;
    }
    await db.prepare('UPDATE admin_users SET failed_attempts = 0, locked_until = NULL, last_login_at = ?, last_login_ip = ?, updated_at = ? WHERE id = ?')
      .run(now, ip, now, admin!.id);
    const token = randomToken(32);
    const csrf = randomToken(24);
    const sessionId = newId('admses');
    await db.prepare(
      `INSERT INTO admin_sessions (id, admin_id, token_hash, expires_at, created_at, ip, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(sessionId, admin!.id, sha256Hex(token), now + SESSION_TTL_MS, now, ip, str(req.headers['user-agent'], 200));
    const secure = isSecureReq(req);
    const cookieParts = [`thuraya_admin_control=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', `Max-Age=${SESSION_TTL_MS / 1000}`];
    if (secure) cookieParts.push('Secure', 'SameSite=Strict'); else cookieParts.push('SameSite=Lax');
    res.setHeader('Set-Cookie', [
      cookieParts.join('; '),
      `thuraya_admin_csrf=${encodeURIComponent(csrf)}; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure ? '; Secure' : ''}; SameSite=Strict`,
    ]);
    const perms: string[] = (() => { try { return JSON.parse(String(admin!.permissions || '[]')); } catch { return []; } })();
    const me: ControlAdmin = { ...admin!, permissions: perms };
    await audit(me, deps, req, 'ADMIN_LOGIN_SUCCESS', 'admin_user', me.id, 'success', {});
    res.json({ ok: true, admin: publicAdmin(me) });
  }));

  app.post('/api/control/auth/logout', requireControl(undefined, { allowMustChange: true }), wrap(async (req, res) => {
    if (req.controlSessionId) {
      await db.prepare('DELETE FROM admin_sessions WHERE id = ?').run(req.controlSessionId);
    }
    await audit(req.controlAdmin!, deps, req, 'ADMIN_LOGOUT', 'admin_user', req.controlAdmin!.id, 'success', {});
    res.setHeader('Set-Cookie', [
      'thuraya_admin_control=; Path=/; HttpOnly; Max-Age=0',
      'thuraya_admin_csrf=; Path=/; Max-Age=0',
    ]);
    res.json({ ok: true });
  }));

  app.get('/api/control/auth/me', requireControl(undefined, { allowMustChange: true }), wrap(async (req, res) => {
    res.json({ admin: publicAdmin(req.controlAdmin!) });
  }));

  app.post('/api/control/auth/change-password', requireControl(undefined, { allowMustChange: true }), wrap(async (req, res) => {
    const admin = req.controlAdmin!;
    const current = String(req.body?.currentPassword || '');
    const nextPw = String(req.body?.newPassword || '');
    const policyErr = passwordPolicyError(nextPw);
    if (policyErr) { fail(res, 400, 'WEAK_PASSWORD', policyErr); return; }
    const row = await db.prepare('SELECT password_hash FROM admin_users WHERE id = ?').get(admin.id) as { password_hash: string } | undefined;
    if (!row || !(await verifyPassword(row.password_hash, current))) {
      fail(res, 401, 'INVALID_CREDENTIALS', 'كلمة المرور الحالية غير صحيحة');
      return;
    }
    await db.prepare('UPDATE admin_users SET password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?')
      .run(await hashPassword(nextPw), Date.now(), admin.id);
    await db.prepare('DELETE FROM admin_sessions WHERE admin_id = ? AND id <> ?').run(admin.id, req.controlSessionId || '');
    await audit(admin, deps, req, 'ADMIN_PASSWORD_CHANGED', 'admin_user', admin.id, 'success', {});
    res.json({ ok: true, admin: { ...publicAdmin(admin), mustChangePassword: false } });
  }));

  // ---------------------------------------------------------- Dashboard
  app.get('/api/control/dashboard', requireControl('dashboard:view'), wrap(async (req, res) => {
    const days = intIn(req.query.days, 1, 90, 30);
    const now = Date.now();
    const from = intIn(req.query.from, 0, Number.MAX_SAFE_INTEGER, now - days * 86400000);
    const to = intIn(req.query.to, 0, Number.MAX_SAFE_INTEGER, now);
    const one = async (sql: string, ...params: unknown[]) => {
      const r = await db.prepare(sql).get(...params) as { cnt?: number } | undefined;
      return Number(r?.cnt || 0);
    };
    const regByDay = await db.prepare(
      `SELECT strftime('%Y-%m-%d', created_at/1000, 'unixepoch') AS day, COUNT(*) AS cnt
       FROM users WHERE created_at >= ? AND created_at <= ? GROUP BY day ORDER BY day`,
    ).all(from, to);
    const msgByDay = await db.prepare(
      `SELECT strftime('%Y-%m-%d', created_at/1000, 'unixepoch') AS day, COUNT(*) AS cnt
       FROM messages WHERE created_at >= ? AND created_at <= ? GROUP BY day ORDER BY day`,
    ).all(from, to);
    const callRows = await db.prepare(
      `SELECT call_type, COUNT(*) AS cnt, COALESCE(SUM(duration_sec),0) AS total_duration
       FROM calls WHERE started_at >= ? AND started_at <= ? GROUP BY call_type`,
    ).all(from, to) as Array<{ call_type: string; cnt: number; total_duration: number }>;
    const mediaFiles = walkFiles(uploadsDir());
    let mediaBytes = 0;
    for (const f of mediaFiles) { try { mediaBytes += fs.statSync(f).size; } catch { /* ignore */ } }
    let dbHealth = 'unknown';
    try {
      const r = await db.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>;
      dbHealth = Object.values(r[0] || {}).includes('ok') ? 'ok' : 'error';
    } catch { dbHealth = 'error'; }
    const dbSize = (() => { try { return fs.statSync(LOCAL_DB_PATH).size; } catch { return 0; } })();
    const msgsInRange = await one('SELECT COUNT(*) AS cnt FROM messages WHERE created_at >= ? AND created_at <= ?', from, to);
    const deliveredInRange = await one(
      `SELECT COUNT(DISTINCT m.id) AS cnt FROM messages m JOIN message_receipts r ON r.message_id = m.id
       WHERE r.delivered_at IS NOT NULL AND m.created_at >= ? AND m.created_at <= ?`, from, to);
    const readInRange = await one(
      `SELECT COUNT(DISTINCT m.id) AS cnt FROM messages m JOIN message_receipts r ON r.message_id = m.id
       WHERE r.read_at IS NOT NULL AND m.created_at >= ? AND m.created_at <= ?`, from, to);
    res.json({
      range: { from, to, days },
      users: {
        total: await one('SELECT COUNT(*) AS cnt FROM users'),
        banned: await one('SELECT COUNT(*) AS cnt FROM users WHERE is_banned = 1'),
        newInRange: await one('SELECT COUNT(*) AS cnt FROM users WHERE created_at >= ? AND created_at <= ?', from, to),
      },
      conversations: await one('SELECT COUNT(*) AS cnt FROM chats'),
      messages: {
        total: await one('SELECT COUNT(*) AS cnt FROM messages'),
        inRange: await one('SELECT COUNT(*) AS cnt FROM messages WHERE created_at >= ? AND created_at <= ?', from, to),
        failedInApp: Math.max(0, msgsInRange - deliveredInRange),
        delivery: {
          inRange: msgsInRange,
          deliveredInRange,
          readInRange,
          deliveredPct: msgsInRange ? Math.round((deliveredInRange / msgsInRange) * 1000) / 10 : 0,
          readPct: msgsInRange ? Math.round((readInRange / msgsInRange) * 1000) / 10 : 0,
        },
      },
      sms: {
        failedInRange: await one("SELECT COUNT(*) AS cnt FROM sms_logs WHERE created_at >= ? AND created_at <= ? AND status IN ('failed','unknown')", from, to),
        unknownInRange: await one("SELECT COUNT(*) AS cnt FROM sms_logs WHERE created_at >= ? AND created_at <= ? AND status = 'unknown'", from, to),
      },
      reports: {
        total: await one('SELECT COUNT(*) AS cnt FROM reports'),
        pending: await one("SELECT COUNT(*) AS cnt FROM reports WHERE status IN ('open','reviewed','new')"),
      },
      calls: callRows.map((r) => ({ type: r.call_type, count: Number(r.cnt), totalDurationSec: Number(r.total_duration) })),
      media: { files: mediaFiles.length, bytes: mediaBytes },
      database: { health: dbHealth, sizeBytes: dbSize },
      server: { uptimeSec: Math.round(process.uptime()), node: process.version, memoryRssMb: Math.round(process.memoryUsage().rss / 1048576) },
      charts: { registrationsByDay: regByDay, messagesByDay: msgByDay },
    });
  }));

  // ---------------------------------------------------------- Users
  const USER_COLS = 'id, phone, display_name, avatar_url, role, is_banned, last_seen_at, created_at';
  function presentUser(row: Record<string, unknown>, admin: ControlAdmin): Record<string, unknown> {
    const reveal = hasPerm(admin, 'users:view_phone');
    return {
      ...row,
      phone: reveal ? row.phone : maskPhone(String(row.phone || '')),
      avatar_url: typeof row.avatar_url === 'string' && /^https?:|^data:image/.test(row.avatar_url) ? row.avatar_url : null,
    };
  }
  app.get('/api/control/users', requireControl('users:view'), wrap(async (req, res) => {
    const { page, pageSize, offset } = pagination(req);
    const q = str(req.query.q, 100);
    const status = str(req.query.status, 20);
    const where: string[] = []; const params: unknown[] = [];
    if (q) { where.push('(display_name LIKE ? OR phone LIKE ? OR id LIKE ?)'); params.push(`%${q}%`, `%${q}%`, `%${q}%`); }
    if (status === 'banned') where.push('is_banned = 1');
    else if (status === 'active') where.push('is_banned = 0');
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number(((await db.prepare(`SELECT COUNT(*) AS cnt FROM users ${w}`).get(...params)) as { cnt: number }).cnt);
    const rows = await db.prepare(
      `SELECT ${USER_COLS.split(',').map((c) => `u.${c.trim()}`).join(', ')},
              (SELECT COUNT(*) FROM chat_members cm WHERE cm.user_id = u.id) AS conversations_count,
              (SELECT COUNT(*) FROM reports r WHERE r.reported_user_id = u.id) AS reports_against_count
       FROM users u ${w} ORDER BY u.created_at DESC LIMIT ? OFFSET ?`,
    ).all(...params, pageSize, offset) as Array<Record<string, unknown>>;
    res.json({ users: rows.map((r) => presentUser(r, req.controlAdmin!)), total, page, pageSize });
  }));

  app.get('/api/control/users/:id', requireControl('users:view'), wrap(async (req, res) => {
    const id = String(req.params.id);
    const row = await db.prepare(`SELECT ${USER_COLS} FROM users WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    if (!row) { fail(res, 404, 'USER_NOT_FOUND', 'المستخدم غير موجود'); return; }
    const out: Record<string, unknown> = { user: presentUser(row, req.controlAdmin!) };
    if (hasPerm(req.controlAdmin!, 'users:manage')) {
      const note = await db.prepare('SELECT admin_note FROM users WHERE id = ?').get(id) as { admin_note: string | null } | undefined;
      (out.user as Record<string, unknown>).admin_note = note?.admin_note || null;
    }
    out.sessions = await db.prepare(
      'SELECT id, device_name, device_os, is_verified_2fa, last_active_at, created_at, revoked_at FROM sessions WHERE user_id = ? ORDER BY last_active_at DESC LIMIT 20',
    ).all(id);
    out.relatedReports = await db.prepare(
      'SELECT id, reason, status, reporter_id, reported_user_id, created_at FROM reports WHERE reporter_id = ? OR reported_user_id = ? ORDER BY created_at DESC LIMIT 20',
    ).all(id, id);
    out.counts = {
      conversations: Number(((await db.prepare('SELECT COUNT(*) AS cnt FROM chat_members WHERE user_id = ?').get(id)) as { cnt: number }).cnt),
      messagesSent: Number(((await db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE sender_id = ?').get(id)) as { cnt: number }).cnt),
      calls: Number(((await db.prepare('SELECT COUNT(*) AS cnt FROM calls WHERE caller_id = ? OR callee_id = ?').get(id, id)) as { cnt: number }).cnt),
    };
    res.json(out);
  }));

  async function setBanned(req: Ctx, res: Response, banned: boolean): Promise<void> {
    const id = String(req.params.id);
    const user = await db.prepare('SELECT id, display_name FROM users WHERE id = ?').get(id) as { id: string } | undefined;
    if (!user) { fail(res, 404, 'USER_NOT_FOUND', 'المستخدم غير موجود'); return; }
    const now = Date.now();
    await db.prepare('UPDATE users SET is_banned = ? WHERE id = ?').run(banned ? 1 : 0, id);
    if (banned) {
      const ses = await db.prepare('SELECT id FROM sessions WHERE user_id = ?').all(id) as Array<{ id: string }>;
      await db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ?').run(now, id);
      for (const s of ses) { try { disconnectSessionSockets(s.id); } catch { /* ignore */ } }
    }
    await audit(req.controlAdmin!, deps, req, banned ? 'USER_SUSPEND' : 'USER_REACTIVATE', 'user', id, 'success', { reason: str(req.body?.reason, 200) });
    res.json({ ok: true, isBanned: banned });
  }
  app.post('/api/control/users/:id/ban', requireControl('users:manage'), wrap((req, res) => setBanned(req, res, true)));
  app.post('/api/control/users/:id/suspend', requireControl('users:manage'), wrap((req, res) => setBanned(req, res, true)));
  app.post('/api/control/users/:id/unban', requireControl('users:manage'), wrap((req, res) => setBanned(req, res, false)));
  app.post('/api/control/users/:id/reactivate', requireControl('users:manage'), wrap((req, res) => setBanned(req, res, false)));
  app.patch('/api/control/users/:id', requireControl('users:manage'), wrap(async (req, res) => {
    const id = String(req.params.id);
    const changes: string[] = [];
    if (typeof req.body?.adminNote === 'string') {
      await db.prepare('UPDATE users SET admin_note = ? WHERE id = ?').run(req.body.adminNote.slice(0, 2000), id);
      changes.push('admin_note');
    }
    if (typeof req.body?.displayName === 'string' && req.body.displayName.trim()) {
      await db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(req.body.displayName.trim().slice(0, 120), id);
      changes.push('display_name');
    }
    if (!changes.length) { fail(res, 400, 'INVALID_INPUT', 'لا تغييرات'); return; }
    await audit(req.controlAdmin!, deps, req, 'USER_UPDATED', 'user', id, 'success', { fields: changes });
    res.json({ ok: true });
  }));

  // ---------------------------------------------------------- Reports
  app.get('/api/control/reports', requireControl('reports:view'), wrap(async (req, res) => {
    const { page, pageSize, offset } = pagination(req);
    const where: string[] = []; const params: unknown[] = [];
    const status = str(req.query.status, 30);
    if (status) { where.push('r.status = ?'); params.push(status); }
    const category = str(req.query.category, 40);
    if (category) { where.push('r.category = ?'); params.push(category); }
    const q = str(req.query.q, 100);
    if (q) { where.push('(r.id LIKE ? OR r.reason LIKE ?)'); params.push(`%${q}%`, `%${q}%`); }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number(((await db.prepare(`SELECT COUNT(*) AS cnt FROM reports r ${w}`).get(...params)) as { cnt: number }).cnt);
    const rows = await db.prepare(
      `SELECT r.id, r.reason, r.status, r.category, r.reporter_id, r.reported_user_id, r.message_id,
              r.assigned_admin_id, r.resolved_by_admin_id, r.resolution_reason, r.resolved_at, r.created_at, r.updated_at,
              u1.display_name AS reporter_name, u2.display_name AS reported_name
       FROM reports r
       LEFT JOIN users u1 ON u1.id = r.reporter_id
       LEFT JOIN users u2 ON u2.id = r.reported_user_id
       ${w} ORDER BY r.created_at DESC LIMIT ? OFFSET ?`,
    ).all(...params, pageSize, offset) as Array<Record<string, unknown>>;
    res.json({ reports: rows, total, page, pageSize });
  }));

  app.get('/api/control/reports/assignees', requireControl('reports:manage'), wrap(async (_req, res) => {
    const rows = await db.prepare(
      "SELECT id, username, display_name, role_key FROM admin_users WHERE is_active = 1 ORDER BY username ASC",
    ).all();
    res.json({ admins: rows });
  }));

  app.get('/api/control/reports/:id', requireControl('reports:view'), wrap(async (req, res) => {
    const id = String(req.params.id);
    const row = await db.prepare(
      `SELECT r.*, u1.display_name AS reporter_name, u2.display_name AS reported_name
       FROM reports r LEFT JOIN users u1 ON u1.id = r.reporter_id LEFT JOIN users u2 ON u2.id = r.reported_user_id
       WHERE r.id = ?`,
    ).get(id) as Record<string, unknown> | undefined;
    if (!row) { fail(res, 404, 'REPORT_NOT_FOUND', 'التقرير غير موجود'); return; }
    const out: Record<string, unknown> = { report: row };
    if (row.message_id) {
      const msg = await db.prepare(
        `SELECT m.id, m.chat_id, m.sender_id, u.display_name AS sender_name, m.type, m.media_name, m.media_mime, m.media_size, m.created_at
         FROM messages m LEFT JOIN users u ON u.id = m.sender_id WHERE m.id = ?`,
      ).get(row.message_id) as Record<string, unknown> | undefined;
      out.relatedMessage = msg || null;
      if (msg && hasPerm(req.controlAdmin!, 'conversations:view_content')) {
        const full = await db.prepare('SELECT content FROM messages WHERE id = ?').get(row.message_id) as { content: string | null } | undefined;
        out.relatedMessage = { ...msg, content: full?.content ?? null };
        await audit(req.controlAdmin!, deps, req, 'REPORT_CONTENT_VIEW', 'report', id, 'success', { messageId: row.message_id });
      }
    }
    res.json(out);
  }));

  app.post('/api/control/reports/:id/assign', requireControl('reports:manage'), wrap(async (req, res) => {
    const id = String(req.params.id);
    const adminId = str(req.body?.adminId, 80);
    const target = await db.prepare('SELECT id, username, is_active FROM admin_users WHERE id = ?').get(adminId) as { id: string; username: string; is_active: number } | undefined;
    if (!target) { fail(res, 404, 'ADMIN_NOT_FOUND', 'المسؤول غير موجود'); return; }
    const now = Date.now();
    const r = await db.prepare('UPDATE reports SET assigned_admin_id = ?, updated_at = ? WHERE id = ?').run(adminId, now, id) as { changes?: number };
    if (!Number(r?.changes || 0)) { fail(res, 404, 'REPORT_NOT_FOUND', 'التقرير غير موجود'); return; }
    await audit(req.controlAdmin!, deps, req, 'REPORT_ASSIGNED', 'report', id, 'success', { assignedAdminId: adminId });
    res.json({ ok: true });
  }));

  app.post('/api/control/reports/:id/resolve', requireControl('reports:manage'), wrap(async (req, res) => {
    const id = String(req.params.id);
    const status = str(req.body?.status, 30);
    if (!['action_taken', 'rejected', 'closed', 'reviewed'].includes(status)) {
      fail(res, 400, 'INVALID_STATUS', 'حالة غير صالحة');
      return;
    }
    const reason = str(req.body?.resolutionReason, 500);
    const note = str(req.body?.internalNote, 2000);
    const now = Date.now();
    const isFinal = ['action_taken', 'rejected', 'closed'].includes(status);
    const existingNote = await db.prepare('SELECT admin_note FROM reports WHERE id = ?').get(id) as { admin_note: string | null } | undefined;
    const r = await db.prepare(
      `UPDATE reports SET status = ?, resolution_reason = ?, admin_note = ?, resolved_by_admin_id = ?,
       resolved_at = ?, updated_at = ? WHERE id = ?`,
    ).run(status, reason || null, note || existingNote?.admin_note || null, isFinal ? req.controlAdmin!.id : null, isFinal ? now : null, now, id) as { changes?: number };
    if (!Number(r?.changes || 0)) { fail(res, 404, 'REPORT_NOT_FOUND', 'التقرير غير موجود'); return; }
    await audit(req.controlAdmin!, deps, req, 'REPORT_RESOLVED', 'report', id, 'success', { status });
    res.json({ ok: true });
  }));

  app.patch('/api/control/reports/:id', requireControl('reports:manage'), wrap(async (req, res) => {
    const id = String(req.params.id);
    const note = str(req.body?.internalNote, 2000);
    const now = Date.now();
    const r = await db.prepare('UPDATE reports SET admin_note = ?, updated_at = ? WHERE id = ?').run(note, now, id) as { changes?: number };
    if (!Number(r?.changes || 0)) { fail(res, 404, 'REPORT_NOT_FOUND', 'التقرير غير موجود'); return; }
    await audit(req.controlAdmin!, deps, req, 'REPORT_NOTE_UPDATED', 'report', id, 'success', {});
    res.json({ ok: true });
  }));

  // ---------------------------------------------------------- Conversations
  app.get('/api/control/conversations', requireControl('conversations:view'), wrap(async (req, res) => {
    const { page, pageSize, offset } = pagination(req);
    const q = str(req.query.q, 100);
    const where: string[] = []; const params: unknown[] = [];
    if (q) {
      where.push(`(c.title LIKE ? OR c.id LIKE ? OR EXISTS (SELECT 1 FROM chat_members cm2 JOIN users u2 ON u2.id = cm2.user_id WHERE cm2.chat_id = c.id AND u2.display_name LIKE ?))`);
      params.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number(((await db.prepare(`SELECT COUNT(*) AS cnt FROM chats c ${w}`).get(...params)) as { cnt: number }).cnt);
    const rows = await db.prepare(
      `SELECT c.id, c.type, c.title, c.created_by, c.created_at,
              COUNT(DISTINCT cm.user_id) AS members_count,
              COUNT(m.id) AS message_count,
              MAX(m.created_at) AS last_message_at,
              GROUP_CONCAT(DISTINCT u.display_name) AS member_names
       FROM chats c
       LEFT JOIN chat_members cm ON cm.chat_id = c.id
       LEFT JOIN users u ON u.id = cm.user_id
       LEFT JOIN messages m ON m.chat_id = c.id
       ${w}
       GROUP BY c.id
       ORDER BY last_message_at DESC, c.created_at DESC
       LIMIT ? OFFSET ?`,
    ).all(...params, pageSize, offset) as Array<Record<string, unknown>>;
    res.json({ conversations: rows, total, page, pageSize });
  }));

  app.get('/api/control/conversations/:id/messages', requireControl('conversations:view_content'), wrap(async (req, res) => {
    const id = String(req.params.id);
    const chat = await db.prepare('SELECT id FROM chats WHERE id = ?').get(id);
    if (!chat) { fail(res, 404, 'CHAT_NOT_FOUND', 'المحادثة غير موجودة'); return; }
    const pageSize = intIn(req.query.pageSize, 1, 100, 50);
    const before = intIn(req.query.before, 0, Number.MAX_SAFE_INTEGER, 0);
    const where = before ? 'WHERE m.chat_id = ? AND m.created_at < ?' : 'WHERE m.chat_id = ?';
    const params: unknown[] = before ? [id, before, pageSize] : [id, pageSize];
    const rows = await db.prepare(
      `SELECT m.id, m.sender_id, u.display_name AS sender_name, m.type, m.content,
              m.media_name, m.media_mime, m.media_size, m.reply_to_id, m.deleted_for_all, m.created_at
       FROM messages m LEFT JOIN users u ON u.id = m.sender_id
       ${where} ORDER BY m.created_at DESC LIMIT ?`,
    ).all(...params) as Array<Record<string, unknown>>;
    // Media payloads are intentionally not signed/exposed here; metadata only.
    await audit(req.controlAdmin!, deps, req, 'CONVERSATION_CONTENT_VIEW', 'chat', id, 'success', { returned: rows.length });
    res.json({ messages: rows });
  }));

  // ---------------------------------------------------------- SMS gateway
  function presentDevice(row: SmsDeviceRow, dailyCount: number): Record<string, unknown> {
    return {
      id: row.id, name: row.name, phone: row.phone, textbeeDeviceId: row.textbee_device_id,
      apiKeyHint: apiKeyHint(row.api_key_encrypted), priority: row.priority,
      enabled: Number(row.enabled) === 1, dailyLimit: row.daily_limit, dailyCount,
      errorCount: row.error_count, lastSuccessAt: row.last_success_at,
      lastStatus: row.last_status, lastStatusAt: row.last_status_at, lastError: row.last_error,
      lastHeartbeatAt: row.last_heartbeat_at ?? null, online: row.online == null ? null : Number(row.online) === 1,
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }
  app.get('/api/control/sms/devices', requireControl('sms:view'), wrap(async (_req, res) => {
    const rows = await listSmsDeviceRows();
    const out = [];
    for (const r of rows) out.push(presentDevice(r, await deviceDailyCount(r.id)));
    res.json({ devices: out });
  }));

  app.post('/api/control/sms/devices', requireControl('sms:manage'), wrap(async (req, res) => {
    const name = str(req.body?.name, 80);
    const apiKey = str(req.body?.apiKey, 300);
    if (!name || !apiKey) { fail(res, 400, 'INVALID_INPUT', 'اسم الجهاز ومفتاح API مطلوبان'); return; }
    try {
      const row = await createSmsDevice({
        name, phone: str(req.body?.phone, 30) || null,
        textbeeDeviceId: str(req.body?.textbeeDeviceId, 120) || null,
        apiKey, priority: intIn(req.body?.priority, 1, 100000, 100),
        enabled: req.body?.enabled !== false,
        dailyLimit: intIn(req.body?.dailyLimit, 0, 1000000, 0),
        createdBy: req.controlAdmin!.id,
      });
      await audit(req.controlAdmin!, deps, req, 'SMS_DEVICE_CREATED', 'sms_device', row.id, 'success', { name: row.name, priority: row.priority });
      res.status(201).json({ device: presentDevice(row, 0) });
    } catch (err) {
      fail(res, 400, 'DEVICE_CREATE_FAILED', (err as Error).message === 'ADMIN_ENCRYPTION_KEY_MISSING' ? 'مفتاح التشفير الرئيسي غير مضبوط على الخادم' : 'تعذر حفظ الجهاز');
    }
  }));

  app.put('/api/control/sms/devices/:id', requireControl('sms:manage'), wrap(async (req, res) => {
    const id = String(req.params.id);
    const before = await getSmsDeviceRow(id);
    if (!before) { fail(res, 404, 'DEVICE_NOT_FOUND', 'الجهاز غير موجود'); return; }
    const changed: string[] = [];
    const patch: Parameters<typeof updateSmsDevice>[1] = {};
    if (typeof req.body?.name === 'string' && req.body.name.trim()) { patch.name = req.body.name; changed.push('name'); }
    if (req.body?.phone !== undefined) { patch.phone = str(req.body.phone, 30) || null; changed.push('phone'); }
    if (req.body?.textbeeDeviceId !== undefined) { patch.textbeeDeviceId = str(req.body.textbeeDeviceId, 120) || null; changed.push('textbeeDeviceId'); }
    if (typeof req.body?.apiKey === 'string' && req.body.apiKey.trim()) { patch.apiKey = req.body.apiKey; changed.push('apiKey'); }
    if (req.body?.priority !== undefined) { patch.priority = intIn(req.body.priority, 1, 100000, before.priority); changed.push('priority'); }
    if (typeof req.body?.enabled === 'boolean') { patch.enabled = req.body.enabled; changed.push('enabled'); }
    if (req.body?.dailyLimit !== undefined) { patch.dailyLimit = intIn(req.body.dailyLimit, 0, 1000000, 0); changed.push('dailyLimit'); }
    const row = await updateSmsDevice(id, patch);
    if (!row) { fail(res, 404, 'DEVICE_NOT_FOUND', 'الجهاز غير موجود'); return; }
    await audit(req.controlAdmin!, deps, req, 'SMS_DEVICE_UPDATED', 'sms_device', id, 'success', { fields: changed });
    res.json({ device: presentDevice(row, await deviceDailyCount(id)) });
  }));

  for (const [suffix, enabled] of [['enable', true], ['disable', false]] as const) {
    app.post(`/api/control/sms/devices/:id/${suffix}`, requireControl('sms:manage'), wrap(async (req, res) => {
      const id = String(req.params.id);
      const row = await updateSmsDevice(id, { enabled });
      if (!row) { fail(res, 404, 'DEVICE_NOT_FOUND', 'الجهاز غير موجود'); return; }
      await audit(req.controlAdmin!, deps, req, enabled ? 'SMS_DEVICE_ENABLED' : 'SMS_DEVICE_DISABLED', 'sms_device', id, 'success', {});
      res.json({ device: presentDevice(row, await deviceDailyCount(id)) });
    }));
  }

  app.delete('/api/control/sms/devices/:id', requireControl('sms:manage'), wrap(async (req, res) => {
    if (req.body?.confirm !== true) { fail(res, 400, 'CONFIRMATION_REQUIRED', 'يلزم تأكيد الحذف'); return; }
    const id = String(req.params.id);
    const before = await getSmsDeviceRow(id);
    if (!before) { fail(res, 404, 'DEVICE_NOT_FOUND', 'الجهاز غير موجود'); return; }
    await deleteSmsDevice(id);
    await audit(req.controlAdmin!, deps, req, 'SMS_DEVICE_DELETED', 'sms_device', id, 'success', { name: before.name });
    res.json({ ok: true });
  }));

  app.post('/api/control/sms/devices/:id/test', requireControl('sms:manage'), wrap(async (req, res) => {
    const id = String(req.params.id);
    const row = await getSmsDeviceRow(id);
    if (!row) { fail(res, 404, 'DEVICE_NOT_FOUND', 'الجهاز غير موجود'); return; }
    const result = await testSmsDeviceConnectivity(row);
    await audit(req.controlAdmin!, deps, req, 'SMS_DEVICE_TESTED', 'sms_device', id, result.reachable ? 'success' : 'failed', { statusLabel: result.statusLabel });
    const fresh = await getSmsDeviceRow(id);
    res.json({ reachable: result.reachable, statusLabel: result.statusLabel, httpStatus: result.httpStatus, online: result.online, heartbeatAgeMs: result.heartbeatAgeMs, lastHeartbeatAt: result.lastHeartbeatAt, device: fresh ? presentDevice(fresh, await deviceDailyCount(id)) : null });
  }));

  app.get('/api/control/sms/logs', requireControl('sms:logs'), wrap(async (req, res) => {
    const { page, pageSize, offset } = pagination(req);
    const where: string[] = []; const params: unknown[] = [];
    const deviceId = str(req.query.deviceId, 80);
    if (deviceId) { where.push('device_id = ?'); params.push(deviceId); }
    const status = str(req.query.status, 20);
    if (status) { where.push('status = ?'); params.push(status); }
    const recipient = str(req.query.recipient, 40);
    if (recipient) { where.push('recipient LIKE ?'); params.push(`%${recipient}%`); }
    const from = intIn(req.query.from, 0, Number.MAX_SAFE_INTEGER, 0);
    if (from) { where.push('created_at >= ?'); params.push(from); }
    const to = intIn(req.query.to, 0, Number.MAX_SAFE_INTEGER, 0);
    if (to) { where.push('created_at <= ?'); params.push(to); }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number(((await db.prepare(`SELECT COUNT(*) AS cnt FROM sms_logs ${w}`).get(...params)) as { cnt: number }).cnt);
    const rows = await db.prepare(
      `SELECT l.*, d.name AS device_name FROM sms_logs l LEFT JOIN sms_devices d ON d.id = l.device_id
       ${w} ORDER BY l.created_at DESC LIMIT ? OFFSET ?`,
    ).all(...params, pageSize, offset) as Array<Record<string, unknown>>;
    res.json({
      logs: rows.map((r) => ({ ...r, recipient: maskPhone(String(r.recipient || '')) })),
      total, page, pageSize,
    });
  }));

  // ---------------------------------------------------------- Database admin
  async function sqliteQuickCheck(filePath: string): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync('sqlite3', [`file:${filePath}?mode=ro`, 'PRAGMA quick_check;'], { timeout: 30000 });
      return stdout.trim().split('\n').every((l) => l.trim() === 'ok');
    } catch { return false; }
  }
  function backupFileNames(): string[] {
    try {
      return fs.readdirSync(backupDir()).filter((f) => /^thuraya-[\w-]+\.db$/.test(f)).sort().reverse();
    } catch { return []; }
  }
  app.get('/api/control/db/status', requireControl('db:view'), wrap(async (_req, res) => {
    let health = 'unknown';
    try {
      const r = await db.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>;
      health = Object.values(r[0] || {}).includes('ok') ? 'ok' : 'error';
    } catch { health = 'error'; }
    const tables = await db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all() as Array<{ name: string }>;
    const inventory = [];
    for (const t of tables) {
      const cnt = Number(((await db.prepare(`SELECT COUNT(*) AS cnt FROM "${t.name}"`).get()) as { cnt: number }).cnt);
      inventory.push({ table: t.name, rows: cnt });
    }
    let sizeBytes = 0;
    try { sizeBytes = fs.statSync(LOCAL_DB_PATH).size; } catch { /* ignore */ }
    res.json({ health, sizeBytes, path: LOCAL_DB_PATH, tables: inventory, backupDir: backupDir(), backups: backupFileNames().length });
  }));

  app.get('/api/control/db/backups', requireControl('db:view'), wrap(async (_req, res) => {
    const names = backupFileNames().slice(0, 50);
    const out = [];
    for (const name of names) {
      const full = path.join(backupDir(), name);
      let size = 0; let mtime = 0;
      try { const st = fs.statSync(full); size = st.size; mtime = st.mtimeMs; } catch { /* ignore */ }
      out.push({ name, sizeBytes: size, createdAt: Math.round(mtime), verified: await sqliteQuickCheck(full) });
    }
    res.json({ backups: out });
  }));

  app.post('/api/control/db/backup', requireControl('db:backup'), wrap(async (req, res) => {
    fs.mkdirSync(backupDir(), { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const name = `thuraya-${stamp}.db`;
    const dest = path.join(backupDir(), name);
    await execFileAsync('sqlite3', [`file:${LOCAL_DB_PATH}?mode=ro`, `.backup ${dest}`], { timeout: 120000 });
    try { fs.chmodSync(dest, 0o600); } catch { /* ignore */ }
    const verified = await sqliteQuickCheck(dest);
    if (!verified) {
      try { fs.unlinkSync(dest); } catch { /* ignore */ }
      await audit(req.controlAdmin!, deps, req, 'DB_BACKUP_CREATED', 'database', name, 'failed', {});
      fail(res, 500, 'BACKUP_FAILED', 'فشل التحقق من النسخة الاحتياطية');
      return;
    }
    await audit(req.controlAdmin!, deps, req, 'DB_BACKUP_CREATED', 'database', name, 'success', { sizeBytes: fs.statSync(dest).size });
    res.status(201).json({ backup: { name, sizeBytes: fs.statSync(dest).size, verified } });
  }));

  app.get('/api/control/db/backups/:name/download', requireControl('db:backup'), wrap(async (req, res) => {
    const name = path.basename(String(req.params.name));
    if (!/^thuraya-[\w-]+\.db$/.test(name)) { fail(res, 400, 'INVALID_NAME', 'اسم نسخة غير صالح'); return; }
    const full = path.join(backupDir(), name);
    if (!fs.existsSync(full)) { fail(res, 404, 'BACKUP_NOT_FOUND', 'النسخة غير موجودة'); return; }
    await audit(req.controlAdmin!, deps, req, 'DB_BACKUP_DOWNLOADED', 'database', name, 'success', {});
    res.download(full, name);
  }));

  app.post('/api/control/db/restore', requireControl('db:restore'), wrap(async (req, res) => {
    if (req.controlAdmin!.role_key !== 'super_admin') {
      fail(res, 403, 'FORBIDDEN', 'الاستعادة تتطلب Super Admin');
      return;
    }
    const name = path.basename(str(req.body?.backupName, 120));
    if (req.body?.confirm !== true || !/^thuraya-[\w-]+\.db$/.test(name)) {
      fail(res, 400, 'CONFIRMATION_REQUIRED', 'يلزم تأكيد الاستعادة واسم نسخة صالح');
      return;
    }
    const full = path.join(backupDir(), name);
    if (!fs.existsSync(full) || !(await sqliteQuickCheck(full))) {
      await audit(req.controlAdmin!, deps, req, 'DB_RESTORE', 'database', name, 'failed', { stage: 'verify' });
      fail(res, 400, 'BACKUP_INVALID', 'النسخة غير موجودة أو فشل فحص سلامتها');
      return;
    }
    const helper = process.env.ADMIN_RESTORE_HELPER?.trim() || '/usr/local/bin/althuraya-db-restore';
    try {
      const { stdout } = await execFileAsync('sudo', ['-n', helper, name], { timeout: 30000 });
      const out = String(stdout).trim();
      if (!out.includes('RESTORE_STARTED')) {
        await audit(req.controlAdmin!, deps, req, 'DB_RESTORE_REQUESTED', 'database', name, 'failed', { detail: out.slice(-300) });
        fail(res, 500, 'RESTORE_FAILED', `تعذرت الاستعادة: ${out.slice(0, 200) || 'helper error'}`);
        return;
      }
      await audit(req.controlAdmin!, deps, req, 'DB_RESTORE_REQUESTED', 'database', name, 'started', { backup: name });
      res.status(202).json({ started: true, detail: out.slice(-300) });
    } catch (err) {
      const eout = String((err as { stdout?: string })?.stdout || '');
      await audit(req.controlAdmin!, deps, req, 'DB_RESTORE_REQUESTED', 'database', name, 'failed', { stage: 'helper', detail: eout.slice(-300) });
      fail(res, 500, 'RESTORE_FAILED', `تعذرت الاستعادة: ${(eout || String((err as Error).message || err)).slice(0, 200)}`);
    }
  }));

  app.get('/api/control/db/restore-status', requireControl('db:view'), wrap(async (_req, res) => {
    const statusFile = path.join(backupDir(), 'restore-status.json');
    try {
      res.json({ restore: JSON.parse(fs.readFileSync(statusFile, 'utf8')) });
    } catch {
      res.json({ restore: null });
    }
  }));

  // ---------------------------------------------------------- Media
  app.get('/api/control/media', requireControl('media:view'), wrap(async (req, res) => {
    const { page, pageSize } = pagination(req);
    const q = str(req.query.q, 120).toLowerCase();
    const userId = str(req.query.userId, 80);
    const orphanOnly = String(req.query.orphan || '') === '1';
    const root = uploadsDir();
    const refs = await referencedMediaKeys();
    const all = walkFiles(root);
    const items: Array<Record<string, unknown>> = [];
    for (const full of all) {
      const rel = path.relative(root, full).split(path.sep).join('/');
      const referenced = refs.paths.has(rel) || refs.names.has(path.basename(rel));
      if (orphanOnly && referenced) continue;
      const ownerSeg = rel.split('/')[0];
      const ownerId = ownerSeg || null; // storage keys are "<userId>/<file>"
      if (userId && ownerId !== userId) continue;
      if (q && !rel.toLowerCase().includes(q)) continue;
      let st: fs.Stats | null = null;
      try { st = fs.statSync(full); } catch { continue; }
      items.push({
        id: Buffer.from(rel, 'utf8').toString('base64url'),
        path: rel, name: path.basename(rel), ownerId,
        sizeBytes: st.size, updatedAt: Math.round(st.mtimeMs), referenced,
      });
    }
    items.sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt));
    const total = items.length;
    const totalBytes = items.reduce((sum, i) => sum + Number(i.sizeBytes), 0);
    res.json({ media: items.slice((page - 1) * pageSize, page * pageSize), total, totalBytes, page, pageSize });
  }));

  app.delete('/api/control/media/:id', requireControl('media:delete'), wrap(async (req, res) => {
    if (req.body?.confirm !== true) { fail(res, 400, 'CONFIRMATION_REQUIRED', 'يلزم تأكيد الحذف'); return; }
    let rel = '';
    try { rel = Buffer.from(String(req.params.id), 'base64url').toString('utf8'); } catch { /* ignore */ }
    const root = uploadsDir();
    const full = path.resolve(root, rel);
    if (!rel || !full.startsWith(`${root}${path.sep}`)) { fail(res, 400, 'INVALID_PATH', 'مسار غير صالح'); return; }
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) { fail(res, 404, 'FILE_NOT_FOUND', 'الملف غير موجود'); return; }
    const refs = await referencedMediaKeys();
    if (refs.paths.has(rel) || refs.names.has(path.basename(rel))) {
      fail(res, 409, 'FILE_REFERENCED', 'الملف مرتبط بمحتوى قائم ولا يمكن حذفه');
      return;
    }
    fs.unlinkSync(full);
    await audit(req.controlAdmin!, deps, req, 'MEDIA_DELETED', 'media', rel, 'success', {});
    res.json({ ok: true });
  }));

  // ---------------------------------------------------------- Health
  let healthCache: { at: number; value: Record<string, unknown> } | null = null;
  function tcpProbe(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const sock = net.connect({ host: '127.0.0.1', port, timeout: 800 });
      sock.once('connect', () => { sock.destroy(); resolve(true); });
      sock.once('timeout', () => { sock.destroy(); resolve(false); });
      sock.once('error', () => resolve(false));
    });
  }
  app.get('/api/control/health', requireControl('health:view'), wrap(async (_req, res) => {
    if (healthCache && Date.now() - healthCache.at < 30000) { res.json(healthCache.value); return; }
    let dbHealth = 'unknown';
    try {
      const r = await db.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>;
      dbHealth = Object.values(r[0] || {}).includes('ok') ? 'ok' : 'error';
    } catch { dbHealth = 'error'; }
    let disk: Record<string, unknown> = {};
    try {
      const st = fs.statfsSync(DATA_DIR);
      disk = { totalBytes: Number(st.bsize) * Number(st.blocks), freeBytes: Number(st.bsize) * Number(st.bavail) };
    } catch { disk = {}; }
    const [nginxUp, turnUp] = await Promise.all([tcpProbe(80), tcpProbe(3478)]);
    const recentErrors = Number(((await db.prepare(
      'SELECT COUNT(*) AS cnt FROM server_metrics WHERE created_at >= ? AND status_code >= 500',
    ).get(Date.now() - 3600000)) as { cnt: number } | undefined)?.cnt || 0);
    const value: Record<string, unknown> = {
      application: 'active', uptimeSec: Math.round(process.uptime()), node: process.version,
      memory: { rssMb: Math.round(process.memoryUsage().rss / 1048576), heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1048576) },
      cpuLoad: (() => { const f = (process as unknown as { loadavg?: () => number[] }).loadavg; return typeof f === 'function' ? f.call(process) : [0, 0, 0]; })(),
      database: { health: dbHealth, sizeBytes: (() => { try { return fs.statSync(LOCAL_DB_PATH).size; } catch { return 0; } })() },
      disk, services: { nginxTcp: nginxUp, turnTcp: turnUp },
      apiErrorsLastHour: recentErrors,
      smsDevicesEnabled: (await listSmsDeviceRows()).filter((d) => Number(d.enabled) === 1).length,
    };
    healthCache = { at: Date.now(), value };
    res.json(value);
  }));

  // ---------------------------------------------------------- Settings
  app.get('/api/control/settings', requireControl('settings:manage'), wrap(async (_req, res) => {
    res.json({ settings: await getAllSettings() });
  }));
  app.put('/api/control/settings', requireControl('settings:manage'), wrap(async (req, res) => {
    const changed: string[] = [];
    for (const key of SETTING_KEYS) {
      if (!(key in (req.body || {}))) continue;
      const v = req.body[key];
      if (key === 'upload_max_mb' || key === 'new_account_upload_restrict_hours' || key === 'media_retention_days') {
        const n = key === 'upload_max_mb' ? intIn(v, 1, 100, 25) : key === 'media_retention_days' ? intIn(v, 1, 3650, 7) : intIn(v, 0, 8760, 0);
        await setAppSetting(key, n, req.controlAdmin!.id); changed.push(key);
      } else if (typeof v === 'boolean') {
        await setAppSetting(key, v, req.controlAdmin!.id); changed.push(key);
      }
    }
    if (!changed.length) { fail(res, 400, 'INVALID_INPUT', 'لا قيم صالحة محدثة'); return; }
    await audit(req.controlAdmin!, deps, req, 'SETTINGS_UPDATED', 'settings', null, 'success', { keys: changed });
    res.json({ settings: await getAllSettings() });
  }));

  // ---------------------------------------------------------- Admin accounts & RBAC
  app.get('/api/control/admins', requireControl('admins:manage'), wrap(async (_req, res) => {
    const rows = await db.prepare(
      'SELECT id, username, display_name, role_key, permissions, is_active, must_change_password, failed_attempts, locked_until, last_login_at, created_at, updated_at FROM admin_users ORDER BY created_at ASC',
    ).all() as Array<Record<string, unknown>>;
    res.json({ admins: rows.map((r) => ({ ...r, permissions: JSON.parse(String(r.permissions || '[]')) })) });
  }));

  app.post('/api/control/admins', requireControl('admins:manage'), wrap(async (req, res) => {
    const username = str(req.body?.username, 64);
    const displayName = str(req.body?.displayName, 120);
    const roleKey = str(req.body?.roleKey, 80);
    const password = String(req.body?.password || '');
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) { fail(res, 400, 'INVALID_USERNAME', 'اسم مستخدم غير صالح'); return; }
    const policyErr = passwordPolicyError(password);
    if (policyErr) { fail(res, 400, 'WEAK_PASSWORD', policyErr); return; }
    const role = await db.prepare('SELECT permissions FROM admin_roles WHERE id = ?').get(roleKey) as { permissions: string } | undefined;
    if (!role) { fail(res, 400, 'ROLE_NOT_FOUND', 'الدور غير موجود'); return; }
    const exists = await db.prepare('SELECT id FROM admin_users WHERE lower(username) = lower(?)').get(username);
    if (exists) { fail(res, 409, 'USERNAME_TAKEN', 'اسم المستخدم مستخدم مسبقاً'); return; }
    let perms: unknown = JSON.parse(role.permissions);
    if (Array.isArray(req.body?.permissions)) {
      const allowed = new Set(PERMISSION_CATALOG.map((p) => p.key));
      perms = (req.body.permissions as unknown[]).filter((p): p is string => typeof p === 'string' && (allowed.has(p) || p === '*'));
    }
    const id = newId('adm');
    const now = Date.now();
    await db.prepare(
      `INSERT INTO admin_users (id, username, display_name, password_hash, role_key, permissions, is_active, must_change_password, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)`,
    ).run(id, username, displayName || null, await hashPassword(password), roleKey, JSON.stringify(perms), req.controlAdmin!.id, now, now);
    await audit(req.controlAdmin!, deps, req, 'ADMIN_CREATED', 'admin_user', id, 'success', { username, roleKey });
    res.status(201).json({ ok: true, id });
  }));

  app.put('/api/control/admins/:id', requireControl('admins:manage'), wrap(async (req, res) => {
    const id = String(req.params.id);
    const target = await db.prepare('SELECT * FROM admin_users WHERE id = ?').get(id) as ControlAdmin | undefined;
    if (!target) { fail(res, 404, 'ADMIN_NOT_FOUND', 'المسؤول غير موجود'); return; }
    const changes: string[] = [];
    let roleKey = target.role_key;
    let perms: string[] = target.permissions;
    if (typeof req.body?.roleKey === 'string' && req.body.roleKey !== target.role_key) {
      const role = await db.prepare('SELECT permissions FROM admin_roles WHERE id = ?').get(req.body.roleKey) as { permissions: string } | undefined;
      if (!role) { fail(res, 400, 'ROLE_NOT_FOUND', 'الدور غير موجود'); return; }
      roleKey = req.body.roleKey;
      perms = JSON.parse(role.permissions);
      changes.push('role');
    }
    if (Array.isArray(req.body?.permissions)) {
      const allowed = new Set(PERMISSION_CATALOG.map((p) => p.key));
      perms = (req.body.permissions as unknown[]).filter((p): p is string => typeof p === 'string' && (allowed.has(p) || p === '*'));
      changes.push('permissions');
    }
    if (id === req.controlAdmin!.id && roleKey !== 'super_admin' && target.role_key === 'super_admin') {
      fail(res, 400, 'CANNOT_DEMOTE_SELF', 'لا يمكنك إزالة صلاحية Super Admin عن نفسك');
      return;
    }
    const displayName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim().slice(0, 120) : target.display_name;
    await db.prepare('UPDATE admin_users SET role_key = ?, permissions = ?, display_name = ?, updated_at = ? WHERE id = ?')
      .run(roleKey, JSON.stringify(perms), displayName || null, Date.now(), id);
    if (changes.includes('role') || changes.includes('permissions')) {
      await db.prepare('DELETE FROM admin_sessions WHERE admin_id = ?').run(id);
    }
    await audit(req.controlAdmin!, deps, req, 'ADMIN_UPDATED', 'admin_user', id, 'success', { fields: changes });
    res.json({ ok: true });
  }));

  async function setAdminActive(req: Ctx, res: Response, active: boolean): Promise<void> {
    const id = String(req.params.id);
    if (id === req.controlAdmin!.id && !active) { fail(res, 400, 'CANNOT_SUSPEND_SELF', 'لا يمكنك تعليق حسابك أنت'); return; }
    const target = await db.prepare('SELECT id, role_key FROM admin_users WHERE id = ?').get(id) as { id: string; role_key: string } | undefined;
    if (!target) { fail(res, 404, 'ADMIN_NOT_FOUND', 'المسؤول غير موجود'); return; }
    if (!active && target.role_key === 'super_admin') {
      const others = Number(((await db.prepare(
        "SELECT COUNT(*) AS cnt FROM admin_users WHERE role_key = 'super_admin' AND is_active = 1 AND id <> ?",
      ).get(id)) as { cnt: number }).cnt);
      if (others === 0) { fail(res, 400, 'LAST_SUPER_ADMIN', 'لا يمكن تعليق آخر Super Admin نشط'); return; }
    }
    await db.prepare('UPDATE admin_users SET is_active = ?, updated_at = ? WHERE id = ?').run(active ? 1 : 0, Date.now(), id);
    if (!active) await db.prepare('DELETE FROM admin_sessions WHERE admin_id = ?').run(id);
    await audit(req.controlAdmin!, deps, req, active ? 'ADMIN_REACTIVATED' : 'ADMIN_SUSPENDED', 'admin_user', id, 'success', {});
    res.json({ ok: true });
  }
  app.post('/api/control/admins/:id/suspend', requireControl('admins:manage'), wrap((req, res) => setAdminActive(req, res, false)));
  app.post('/api/control/admins/:id/reactivate', requireControl('admins:manage'), wrap((req, res) => setAdminActive(req, res, true)));
  app.post('/api/control/admins/:id/revoke-sessions', requireControl('admins:manage'), wrap(async (req, res) => {
    const id = String(req.params.id);
    await db.prepare('DELETE FROM admin_sessions WHERE admin_id = ?').run(id);
    await audit(req.controlAdmin!, deps, req, 'ADMIN_SESSIONS_REVOKED', 'admin_user', id, 'success', {});
    res.json({ ok: true });
  }));
  app.post('/api/control/admins/:id/reset-password', requireControl('admins:manage'), wrap(async (req, res) => {
    const id = String(req.params.id);
    const target = await db.prepare('SELECT id FROM admin_users WHERE id = ?').get(id);
    if (!target) { fail(res, 404, 'ADMIN_NOT_FOUND', 'المسؤول غير موجود'); return; }
    const temporaryPassword = randomToken(18);
    await db.prepare('UPDATE admin_users SET password_hash = ?, must_change_password = 1, updated_at = ? WHERE id = ?')
      .run(await hashPassword(temporaryPassword), Date.now(), id);
    await db.prepare('DELETE FROM admin_sessions WHERE admin_id = ?').run(id);
    await audit(req.controlAdmin!, deps, req, 'ADMIN_PASSWORD_RESET', 'admin_user', id, 'success', {});
    res.json({ ok: true, temporaryPassword });
  }));

  app.get('/api/control/rbac', requireControl('rbac:manage'), wrap(async (_req, res) => {
    const roles = await db.prepare('SELECT id, name, description, permissions, is_system, created_at, updated_at FROM admin_roles ORDER BY is_system DESC, created_at ASC').all() as Array<Record<string, unknown>>;
    res.json({
      catalog: PERMISSION_CATALOG,
      roles: roles.map((r) => ({ ...r, permissions: JSON.parse(String(r.permissions || '[]')) })),
    });
  }));
  app.post('/api/control/rbac/roles', requireControl('rbac:manage'), wrap(async (req, res) => {
    const name = str(req.body?.name, 80);
    if (!name) { fail(res, 400, 'INVALID_INPUT', 'اسم الدور مطلوب'); return; }
    const allowed = new Set(PERMISSION_CATALOG.map((p) => p.key));
    const perms = Array.isArray(req.body?.permissions)
      ? (req.body.permissions as unknown[]).filter((p): p is string => typeof p === 'string' && allowed.has(p))
      : [];
    const id = newId('admrole');
    const now = Date.now();
    await db.prepare('INSERT INTO admin_roles (id, name, description, permissions, is_system, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)')
      .run(id, name, str(req.body?.description, 300) || null, JSON.stringify(perms), now, now);
    await audit(req.controlAdmin!, deps, req, 'ROLE_CREATED', 'admin_role', id, 'success', { name });
    res.status(201).json({ ok: true, id });
  }));
  app.put('/api/control/rbac/roles/:id', requireControl('rbac:manage'), wrap(async (req, res) => {
    const id = String(req.params.id);
    const role = await db.prepare('SELECT id, is_system FROM admin_roles WHERE id = ?').get(id) as { id: string; is_system: number } | undefined;
    if (!role) { fail(res, 404, 'ROLE_NOT_FOUND', 'الدور غير موجود'); return; }
    const allowed = new Set(PERMISSION_CATALOG.map((p) => p.key));
    const perms = Array.isArray(req.body?.permissions)
      ? (req.body.permissions as unknown[]).filter((p): p is string => typeof p === 'string' && (allowed.has(p) || p === '*'))
      : [];
    if (Number(role.is_system) === 1 && str(req.body?.name, 80) === SYSTEM_ROLES[id]?.name) {
      // system role definitions are immutable via API
      fail(res, 400, 'SYSTEM_ROLE_IMMUTABLE', 'أدوار النظام لا تُعدّل');
      return;
    }
    await db.prepare('UPDATE admin_roles SET name = ?, description = ?, permissions = ?, updated_at = ? WHERE id = ?')
      .run(str(req.body?.name, 80) || id, str(req.body?.description, 300) || null, JSON.stringify(perms), Date.now(), id);
    await audit(req.controlAdmin!, deps, req, 'ROLE_UPDATED', 'admin_role', id, 'success', {});
    res.json({ ok: true });
  }));
  app.delete('/api/control/rbac/roles/:id', requireControl('rbac:manage'), wrap(async (req, res) => {
    const id = String(req.params.id);
    const role = await db.prepare('SELECT id, is_system FROM admin_roles WHERE id = ?').get(id) as { id: string; is_system: number } | undefined;
    if (!role) { fail(res, 404, 'ROLE_NOT_FOUND', 'الدور غير موجود'); return; }
    if (Number(role.is_system) === 1) { fail(res, 400, 'SYSTEM_ROLE_IMMUTABLE', 'لا يمكن حذف دور نظام'); return; }
    const used = Number(((await db.prepare('SELECT COUNT(*) AS cnt FROM admin_users WHERE role_key = ?').get(id)) as { cnt: number }).cnt);
    if (used > 0) { fail(res, 409, 'ROLE_IN_USE', 'الدور مستخدم من حسابات قائمة'); return; }
    await db.prepare('DELETE FROM admin_roles WHERE id = ?').run(id);
    await audit(req.controlAdmin!, deps, req, 'ROLE_DELETED', 'admin_role', id, 'success', {});
    res.json({ ok: true });
  }));

  // ---------------------------------------------------------- Audit log
  app.get('/api/control/audit', requireControl('audit:view'), wrap(async (req, res) => {
    const { page, pageSize, offset } = pagination(req);
    const where: string[] = []; const params: unknown[] = [];
    const action = str(req.query.action, 60);
    if (action) { where.push('action = ?'); params.push(action); }
    const adminId = str(req.query.adminId, 80);
    if (adminId) { where.push('admin_id = ?'); params.push(adminId); }
    const from = intIn(req.query.from, 0, Number.MAX_SAFE_INTEGER, 0);
    if (from) { where.push('created_at >= ?'); params.push(from); }
    const to = intIn(req.query.to, 0, Number.MAX_SAFE_INTEGER, 0);
    if (to) { where.push('created_at <= ?'); params.push(to); }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number(((await db.prepare(`SELECT COUNT(*) AS cnt FROM admin_audit_logs ${w}`).get(...params)) as { cnt: number }).cnt);
    const rows = await db.prepare(
      `SELECT id, admin_id, admin_username, role_key, action, target_type, target_id, result, metadata_json, ip, created_at
       FROM admin_audit_logs ${w} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    ).all(...params, pageSize, offset);
    res.json({ logs: rows, total, page, pageSize });
  }));
}

/** Serves the independent admin frontend on the admin.* host only. */
export function registerAdminStatic(app: Express): void {
  const candidates = [
    process.env.ADMIN_STATIC_DIR?.trim(),
    path.resolve(process.cwd(), '../admin'),
    path.resolve(process.cwd(), 'admin'),
    '/opt/althuraya/admin',
  ].filter(Boolean) as string[];
  const adminDir = candidates.find((d) => fs.existsSync(path.join(d, 'index.html')));
  if (!adminDir) return;
  const root = path.resolve(adminDir);
  app.use((req, res, next) => {
    const host = String(req.hostname || '').toLowerCase();
    if (!host.startsWith('admin.')) { next(); return; }
    if (req.path.startsWith('/api/')) { next(); return; }
    if (req.method !== 'GET' && req.method !== 'HEAD') { next(); return; }
    let rel = 'index.html';
    try { rel = decodeURIComponent(req.path).replace(/^\/+/, '') || 'index.html'; } catch { /* ignore */ }
    const file = path.resolve(root, rel);
    if (file.startsWith(root) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      if (rel === 'index.html') res.setHeader('Cache-Control', 'no-store');
      res.sendFile(file);
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(root, 'index.html'));
  });
}
