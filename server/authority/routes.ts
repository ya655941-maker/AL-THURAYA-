import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Express, NextFunction, Request, Response } from 'express';
import { db, DATA_DIR } from '../db.ts';
import { hashPassword, newId, verifyPassword } from '../admin/util.ts';
import {
  authorityClientIp, checkLoginAllowed, clearSessionCookies, createAuthoritySession, decryptSecret,
  effectivePermissions, encryptSecret, fail, generateRecoveryCodes, hasPermission, hashRecoveryCode,
  isOwnerAccount, loadPrincipalByToken, loginFailureDelayMs, normalizePhoneE164, otpauthUri,
  recordLoginFailure, recordLoginSuccess, requireAuthority, requirePermission, requireStepUp,
  newTotpSecret, revokeAccountSessions, revokeSession, setSessionCookies, sleep, verifyTotp,
  writeAuthorityAudit, SESSION_COOKIE,
  type AuthorityAccount, type AuthorityMiddleware,
} from './auth.ts';
import { registerAuthorityBadgeRoutes } from './badges.ts';
import {
  BADGE_DEFAULTS, PERMISSION_CATALOG, RESERVED_ROLE_KEYS,
  ensureAuthoritySchema,
} from './schema.ts';

export interface AuthorityDeps { getClientIp: (req: Request) => string }

type Handler = (req: Request, res: Response) => Promise<void>;
function wrap(fn: Handler): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    Promise.resolve(fn(req, res)).catch((err) => {
      console.error('[authority]', (err as Error).name);
      if (!res.headersSent) fail(res, 500, 'INTERNAL_ERROR', 'حدث خطأ داخلي');
      else next(err);
    });
  };
}

function str(v: unknown, max = 500): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function stepUpFresh(req: Request): boolean {
  const at = req.authority?.session.step_up_at;
  return Boolean(at && Date.now() - Number(at) <= 5 * 60 * 1000);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

interface LinkedUser { id: string; display_name: string | null; phone: string }

async function getLinkedUser(userId: string | null): Promise<LinkedUser | null> {
  if (!userId) return null;
  return (await db.prepare('SELECT id, display_name, phone FROM users WHERE id = ?').get(userId)) as LinkedUser | undefined || null;
}

async function getBadgeSummary(userId: string | null) {
  if (!userId) return null;
  const row = await db.prepare(
    `SELECT badge_type, label_ar, label_en, color_hex, icon_key, status, version FROM verified_badges WHERE user_id = ?`,
  ).get(userId) as { badge_type: string; label_ar: string; label_en: string; color_hex: string; icon_key: string; status: string; version: number } | undefined;
  if (!row) return null;
  return { badgeType: row.badge_type, labelAr: row.label_ar, labelEn: row.label_en, colorHex: row.color_hex, iconKey: row.icon_key, status: row.status, version: row.version };
}

function presentAccountLight(a: AuthorityAccount) {
  return {
    id: a.id, userId: a.user_id, phone: a.phone_e164, displayName: a.display_name,
    titleAr: a.title_ar, titleEn: a.title_en, roleKey: a.role_key, status: a.status,
    mustChangePassword: Number(a.must_change_password) === 1,
    totpEnabled: Number(a.totp_enabled) === 1,
    lastLoginAt: a.last_login_at, createdAt: a.created_at,
  };
}

async function presentAccount(a: AuthorityAccount, withPerms = false) {
  const linked = await getLinkedUser(a.user_id);
  const badge = await getBadgeSummary(a.user_id);
  const base: Record<string, unknown> = {
    ...presentAccountLight(a),
    updatedAt: a.updated_at, lastLoginIp: a.last_login_ip,
    linkedUser: linked ? { id: linked.id, displayName: linked.display_name, phone: linked.phone } : null,
    badge,
  };
  if (withPerms) {
    const perms = await effectivePermissions(a);
    base.permissions = [...perms].sort();
  }
  return base;
}

async function getAccountById(id: string): Promise<AuthorityAccount | undefined> {
  return db.prepare('SELECT * FROM authority_accounts WHERE id = ?').get(id) as Promise<AuthorityAccount | undefined>;
}

async function resolveMainUserByPhone(phoneE164: string): Promise<string | null> {
  const rows = await db.prepare('SELECT id, phone FROM users').all() as Array<{ id: string; phone: string }>;
  const found = rows.find((r) => normalizePhoneE164(r.phone) === phoneE164);
  return found?.id || null;
}

async function createDefaultBadgeFor(account: AuthorityAccount): Promise<boolean> {
  if (!account.user_id) return false;
  const defaults = BADGE_DEFAULTS[account.role_key];
  if (!defaults) return false;
  const exists = await db.prepare('SELECT id FROM verified_badges WHERE user_id = ?').get(account.user_id);
  if (exists) return false;
  const now = Date.now();
  await db.prepare(
    `INSERT INTO verified_badges (id, user_id, badge_type, label_ar, label_en, description_ar, description_en, color_hex, icon_key, status, granted_by_authority_id, granted_at, updated_at, version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, 1)`,
  ).run(newId('bdg'), account.user_id, defaults.badgeType, defaults.labelAr, defaults.labelEn,
    defaults.descriptionAr, defaults.descriptionEn, defaults.colorHex, defaults.iconKey, account.id, now, now);
  return true;
}

export function registerAuthorityRoutes(app: Express, deps: AuthorityDeps): void {
  const guard: AuthorityMiddleware = requireAuthority(deps.getClientIp);
  const ipOf = (req: Request) => authorityClientIp(req, deps.getClientIp);

  // Schema gate: authority tables must exist before any handler runs.
  app.use('/api/authority', async (_req, _res, next) => {
    try { await ensureAuthoritySchema(); next(); } catch (err) { next(err); }
  });
  app.use('/api/badges', async (_req, _res, next) => {
    try { await ensureAuthoritySchema(); next(); } catch (err) { next(err); }
  });

  // ---------------------------------------------------------- Auth (public)
  app.post('/api/authority/auth/login', wrap(async (req, res) => {
    const ip = ipOf(req);
    const phone = normalizePhoneE164(req.body?.phone);
    const password = String(req.body?.password || '');
    if (!phone || !password) { fail(res, 400, 'INVALID_INPUT', 'رقم الهاتف وكلمة المرور مطلوبان'); return; }
    const rateKey = `${ip}|${phone}`;
    const gate = checkLoginAllowed(rateKey);
    if (!gate.allowed) { fail(res, 429, 'RATE_LIMITED', 'تم تجاوز محاولات الدخول. حاول لاحقاً'); return; }

    const account = await db.prepare('SELECT * FROM authority_accounts WHERE phone_e164 = ?').get(phone) as AuthorityAccount | undefined;
    const reject = async (message: string) => {
      const count = recordLoginFailure(rateKey);
      await sleep(loginFailureDelayMs(count));
      await writeAuthorityAudit({ account: account || null, ip, action: 'authority.login', targetType: 'authority_account', targetId: account?.id || null, result: 'failure', metadata: { phone } });
      fail(res, 401, 'INVALID_CREDENTIALS', message);
    };
    if (!account || account.status !== 'active') { await reject('بيانات الدخول غير صحيحة'); return; }
    if (account.locked_until && Number(account.locked_until) > Date.now()) {
      fail(res, 423, 'ACCOUNT_LOCKED', 'الحساب مقفل مؤقتاً بسبب محاولات فاشلة متكررة');
      return;
    }
    const validPw = await verifyPassword(account.password_hash, password);
    if (!validPw) {
      const fails = Number(account.failed_attempts || 0) + 1;
      await db.prepare('UPDATE authority_accounts SET failed_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?')
        .run(fails, fails >= 10 ? Date.now() + 15 * 60_000 : account.locked_until, Date.now(), account.id);
      await reject('بيانات الدخول غير صحيحة');
      return;
    }
    // Second factor (when enabled): TOTP or one-time recovery code.
    if (Number(account.totp_enabled) === 1) {
      const code = String(req.body?.totpCode || '').trim();
      if (!code) { fail(res, 401, 'TOTP_REQUIRED', 'أدخل رمز المصادقة الثنائية'); return; }
      const secret = decryptSecret(account.totp_secret_enc);
      let ok = Boolean(secret && verifyTotp(secret, code));
      if (!ok) {
        let hashes: string[] = [];
        try { hashes = JSON.parse(account.recovery_hashes || '[]') as string[]; } catch { hashes = []; }
        const idx = hashes.indexOf(hashRecoveryCode(code.toUpperCase()));
        if (idx >= 0) {
          hashes.splice(idx, 1);
          await db.prepare('UPDATE authority_accounts SET recovery_hashes = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(hashes), Date.now(), account.id);
          ok = true;
        }
      }
      if (!ok) { await reject('رمز المصادقة غير صحيح'); return; }
    }
    recordLoginSuccess(rateKey);
    await db.prepare('UPDATE authority_accounts SET failed_attempts = 0, locked_until = NULL, last_login_at = ?, last_login_ip = ?, updated_at = ? WHERE id = ?')
      .run(Date.now(), ip, Date.now(), account.id);
    const ua = String(req.headers['user-agent'] || '').slice(0, 300);
    const created = await createAuthoritySession(account, {
      ip, userAgent: ua || null,
      deviceLabel: str(req.body?.deviceLabel, 80) || null,
      trusted: req.body?.remember === true,
    });
    setSessionCookies(res, created);
    await writeAuthorityAudit({ account, ip, action: 'authority.login', targetType: 'authority_account', targetId: account.id, result: 'success' });
    res.json({ ok: true, admin: presentAccountLight(account), mustChangePassword: Number(account.must_change_password) === 1 });
  }));

  app.post('/api/authority/auth/logout', wrap(async (req, res) => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE] || '';
    if (token) {
      const principal = await loadPrincipalByToken(token).catch(() => null);
      if (principal) {
        await revokeSession(principal.session.id);
        await writeAuthorityAudit({ account: principal.account, ip: ipOf(req), action: 'authority.logout', targetType: 'authority_session', targetId: principal.session.id, result: 'success' });
      }
    }
    clearSessionCookies(res);
    res.json({ ok: true });
  }));

  app.get('/api/authority/auth/me', guard, wrap(async (req, res) => {
    const a = req.authority!.account;
    res.json({ admin: await presentAccount(a, true), permissions: [...req.authority!.permissions] });
  }));

  app.post('/api/authority/auth/change-password', guard, wrap(async (req, res) => {
    const a = req.authority!.account;
    const current = String(req.body?.currentPassword || '');
    const nextPw = String(req.body?.newPassword || '');
    if (!current || !nextPw) { fail(res, 400, 'INVALID_INPUT', 'كلمة المرور الحالية والجديدة مطلوبتان'); return; }
    if (!(await verifyPassword(a.password_hash, current))) { fail(res, 401, 'INVALID_CREDENTIALS', 'كلمة المرور الحالية غير صحيحة'); return; }
    if (nextPw === current) { fail(res, 400, 'PASSWORD_REUSED', 'اختر كلمة مرور مختلفة عن الحالية'); return; }
    if (nextPw.length < 12) { fail(res, 400, 'PASSWORD_TOO_SHORT', 'كلمة المرور يجب أن تكون 12 حرفاً على الأقل'); return; }
    await db.prepare('UPDATE authority_accounts SET password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?')
      .run(await hashPassword(nextPw), Date.now(), a.id);
    await writeAuthorityAudit({ account: a, ip: ipOf(req), action: 'authority.password.change', targetType: 'authority_account', targetId: a.id, result: 'success' });
    res.json({ ok: true, mustChangePassword: false });
  }));

  app.post('/api/authority/auth/profile', guard, wrap(async (req, res) => {
    const a = req.authority!.account;
    const sets: string[] = [];
    const params: unknown[] = [];
    if (typeof req.body?.displayName === 'string') { sets.push('display_name = ?'); params.push(str(req.body.displayName, 80) || null); }
    if (typeof req.body?.titleAr === 'string') { sets.push('title_ar = ?'); params.push(str(req.body.titleAr, 120) || null); }
    if (typeof req.body?.titleEn === 'string') { sets.push('title_en = ?'); params.push(str(req.body.titleEn, 120) || null); }
    if (!sets.length) { fail(res, 400, 'EMPTY_PATCH', 'لا توجد حقول للتعديل'); return; }
    sets.push('updated_at = ?'); params.push(Date.now(), a.id);
    await db.prepare(`UPDATE authority_accounts SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    await writeAuthorityAudit({ account: a, ip: ipOf(req), action: 'authority.profile.update', targetType: 'authority_account', targetId: a.id, result: 'success' });
    const fresh = (await getAccountById(a.id))!;
    res.json({ admin: await presentAccount(fresh, true) });
  }));

  app.post('/api/authority/auth/step-up', guard, wrap(async (req, res) => {
    const a = req.authority!.account;
    const password = String(req.body?.password || '');
    const totpCode = String(req.body?.totpCode || '');
    let ok = false;
    if (password) ok = await verifyPassword(a.password_hash, password);
    if (!ok && totpCode && Number(a.totp_enabled) === 1) {
      const secret = decryptSecret(a.totp_secret_enc);
      ok = Boolean(secret && verifyTotp(secret, totpCode));
    }
    if (!ok) { fail(res, 401, 'STEPUP_FAILED', 'أعد إدخال كلمة المرور أو رمز المصادقة للتأكيد'); return; }
    await db.prepare('UPDATE authority_sessions SET step_up_at = ? WHERE id = ?').run(Date.now(), req.authority!.session.id);
    await writeAuthorityAudit({ account: a, ip: ipOf(req), action: 'authority.stepup', targetType: 'authority_session', targetId: req.authority!.session.id, result: 'success' });
    res.json({ ok: true, stepUpExpiresInSec: 300 });
  }));

  // TOTP management (own account)
  app.post('/api/authority/auth/totp/setup', guard, wrap(async (req, res) => {
    const a = req.authority!.account;
    const secret = newTotpSecret();
    await db.prepare('UPDATE authority_accounts SET totp_secret_enc = ?, updated_at = ? WHERE id = ?')
      .run(encryptSecret(secret), Date.now(), a.id);
    await writeAuthorityAudit({ account: a, ip: ipOf(req), action: 'authority.totp.setup', targetType: 'authority_account', targetId: a.id, result: 'success' });
    res.json({ ok: true, secret, otpauthUri: otpauthUri(secret, a.phone_e164) });
  }));

  app.post('/api/authority/auth/totp/enable', guard, wrap(async (req, res) => {
    const a = req.authority!.account;
    const secret = decryptSecret(a.totp_secret_enc);
    const code = String(req.body?.code || '');
    if (!secret || !verifyTotp(secret, code)) { fail(res, 400, 'INVALID_TOTP', 'رمز المصادقة غير صحيح'); return; }
    const recovery = generateRecoveryCodes(8);
    await db.prepare('UPDATE authority_accounts SET totp_enabled = 1, recovery_hashes = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(recovery.map(hashRecoveryCode)), Date.now(), a.id);
    await writeAuthorityAudit({ account: a, ip: ipOf(req), action: 'authority.totp.enable', targetType: 'authority_account', targetId: a.id, result: 'success' });
    res.json({ ok: true, recoveryCodes: recovery });
  }));

  app.post('/api/authority/auth/totp/disable', guard, wrap(async (req, res) => {
    const a = req.authority!.account;
    const password = String(req.body?.password || '');
    if (!(await verifyPassword(a.password_hash, password))) { fail(res, 401, 'INVALID_CREDENTIALS', 'كلمة المرور غير صحيحة'); return; }
    await db.prepare('UPDATE authority_accounts SET totp_enabled = 0, totp_secret_enc = NULL, recovery_hashes = NULL, updated_at = ? WHERE id = ?')
      .run(Date.now(), a.id);
    await writeAuthorityAudit({ account: a, ip: ipOf(req), action: 'authority.totp.disable', targetType: 'authority_account', targetId: a.id, result: 'success' });
    res.json({ ok: true });
  }));

  // ---------------------------------------------------------- Accounts
  app.get('/api/authority/accounts', guard, requirePermission('accounts.view'), wrap(async (req, res) => {
    const role = str(req.query.role, 40);
    const status = str(req.query.status, 20);
    const q = str(req.query.q, 80);
    let rows = await db.prepare('SELECT * FROM authority_accounts ORDER BY created_at ASC').all() as AuthorityAccount[];
    if (role) rows = rows.filter((r) => r.role_key === role);
    if (status) rows = rows.filter((r) => r.status === status);
    if (q) rows = rows.filter((r) => r.phone_e164.includes(q) || String(r.display_name || '').includes(q));
    const out = [];
    for (const a of rows) out.push(await presentAccount(a));
    res.json({ accounts: out, total: out.length });
  }));

  app.post('/api/authority/accounts', guard, requirePermission('accounts.create'), requireStepUp(), wrap(async (req, res) => {
    const actor = req.authority!.account;
    const phone = normalizePhoneE164(req.body?.phone);
    const roleKey = str(req.body?.roleKey, 40);
    if (!phone) { fail(res, 400, 'INVALID_PHONE', 'رقم هاتف غير صالح بصيغة E.164'); return; }
    if (!roleKey || roleKey === 'OWNER') { fail(res, 400, 'INVALID_ROLE', 'لا يمكن إنشاء حساب مالك عبر الواجهة'); return; }
    const role = await db.prepare('SELECT role_key FROM authority_roles WHERE role_key = ?').get(roleKey);
    if (!role) { fail(res, 400, 'ROLE_NOT_FOUND', 'الدور غير موجود'); return; }
    const dup = await db.prepare('SELECT id FROM authority_accounts WHERE phone_e164 = ?').get(phone);
    if (dup) { fail(res, 409, 'PHONE_EXISTS', 'يوجد حساب إداري بهذا الرقم مسبقاً'); return; }
    let userId: string | null = null;
    if (str(req.body?.userId, 80)) {
      const u = await getLinkedUser(str(req.body.userId, 80));
      if (!u) { fail(res, 404, 'USER_NOT_FOUND', 'المستخدم الرئيسي غير موجود'); return; }
      if (normalizePhoneE164(u.phone) !== phone) { fail(res, 409, 'PHONE_MISMATCH', 'رقم المستخدم لا يطابق رقم الحساب الإداري'); return; }
      userId = u.id;
    } else {
      userId = await resolveMainUserByPhone(phone);
    }
    let initialPassword = String(req.body?.password || '');
    if (initialPassword && initialPassword.length < 12) { fail(res, 400, 'PASSWORD_TOO_SHORT', 'كلمة المرور يجب أن تكون 12 حرفاً على الأقل'); return; }
    let generated = false;
    if (!initialPassword) {
      initialPassword = crypto.randomBytes(36).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 28);
      generated = true;
    }
    const now = Date.now();
    const id = newId('aua');
    await db.prepare(
      `INSERT INTO authority_accounts (id, user_id, phone_e164, display_name, title_ar, title_en, role_key, password_hash, must_change_password, status, token_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', 1, ?, ?)`,
    ).run(id, userId, phone, str(req.body?.displayName, 80) || null, str(req.body?.titleAr, 120) || null,
      str(req.body?.titleEn, 120) || null, roleKey, await hashPassword(initialPassword), now, now);
    const created = (await getAccountById(id))!;
    await createDefaultBadgeFor(created);
    await writeAuthorityAudit({ account: actor, ip: ipOf(req), action: 'authority.account.create', targetType: 'authority_account', targetId: id, result: 'success', metadata: { phone, roleKey } });
    res.status(201).json({ account: await presentAccount(created, true), initialPassword: generated ? initialPassword : undefined });
  }));

  app.get('/api/authority/accounts/:id', guard, requirePermission('accounts.view'), wrap(async (req, res) => {
    const a = await getAccountById(String(req.params.id));
    if (!a) { fail(res, 404, 'NOT_FOUND', 'الحساب غير موجود'); return; }
    res.json({ account: await presentAccount(a, true) });
  }));

  app.patch('/api/authority/accounts/:id', guard, requirePermission('accounts.manage'), wrap(async (req, res) => {
    const actor = req.authority!.account;
    const target = await getAccountById(String(req.params.id));
    if (!target) { fail(res, 404, 'NOT_FOUND', 'الحساب غير موجود'); return; }
    const ownerTarget = isOwnerAccount(target);
    if (ownerTarget && actor.role_key !== 'OWNER') { fail(res, 403, 'OWNER_PROTECTED', 'لا يمكن تعديل حساب المالك'); return; }
    const roleChange = typeof req.body?.roleKey === 'string' && str(req.body.roleKey, 40) !== target.role_key;
    const statusChange = typeof req.body?.status === 'string' && str(req.body.status, 20) !== target.status;
    if (ownerTarget && (roleChange || statusChange)) { fail(res, 403, 'OWNER_PROTECTED', 'لا يمكن خفض أو تعطيل حساب المالك'); return; }
    if (roleChange) {
      if (actor.id === target.id) { fail(res, 403, 'SELF_ROLE_CHANGE', 'لا يمكنك تغيير دور حسابك بنفسك'); return; }
      if (!stepUpFresh(req)) { fail(res, 403, 'STEPUP_REQUIRED', 'أعد إدخال كلمة المرور أولاً'); return; }
      const newRole = str(req.body.roleKey, 40);
      if (newRole === 'OWNER') { fail(res, 400, 'INVALID_ROLE', 'لا يمكن تعيين دور المالك عبر الواجهة'); return; }
      const role = await db.prepare('SELECT role_key FROM authority_roles WHERE role_key = ?').get(newRole);
      if (!role) { fail(res, 400, 'ROLE_NOT_FOUND', 'الدور غير موجود'); return; }
    }
    if (statusChange && !hasPermission(req.authority!, 'accounts.disable')) { fail(res, 403, 'FORBIDDEN', 'صلاحيات غير كافية'); return; }
    if (statusChange && !stepUpFresh(req)) { fail(res, 403, 'STEPUP_REQUIRED', 'أعد إدخال كلمة المرور أولاً'); return; }

    const sets: string[] = [];
    const params: unknown[] = [];
    if (typeof req.body?.displayName === 'string') { sets.push('display_name = ?'); params.push(str(req.body.displayName, 80) || null); }
    if (typeof req.body?.titleAr === 'string') { sets.push('title_ar = ?'); params.push(str(req.body.titleAr, 120) || null); }
    if (typeof req.body?.titleEn === 'string') { sets.push('title_en = ?'); params.push(str(req.body.titleEn, 120) || null); }
    if (roleChange) { sets.push('role_key = ?'); params.push(str(req.body.roleKey, 40)); }
    if (statusChange) {
      const st = str(req.body.status, 20);
      if (!['active', 'disabled'].includes(st)) { fail(res, 400, 'INVALID_STATUS', 'حالة غير صالحة'); return; }
      sets.push('status = ?'); params.push(st);
      if (st === 'disabled') { sets.push('token_version = token_version + 1'); }
    }
    if (!sets.length) { fail(res, 400, 'EMPTY_PATCH', 'لا توجد حقول للتعديل'); return; }
    sets.push('updated_at = ?'); params.push(Date.now()); params.push(target.id);
    await db.prepare(`UPDATE authority_accounts SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    if (statusChange && str(req.body.status, 20) === 'disabled') await revokeAccountSessions(target.id);
    const fresh = (await getAccountById(target.id))!;
    await writeAuthorityAudit({ account: actor, ip: ipOf(req), action: 'authority.account.update', targetType: 'authority_account', targetId: target.id, result: 'success', metadata: { roleChange, statusChange } });
    res.json({ account: await presentAccount(fresh, true) });
  }));

  app.post('/api/authority/accounts/:id/disable', guard, requirePermission('accounts.disable'), requireStepUp(), wrap(async (req, res) => {
    const actor = req.authority!.account;
    const target = await getAccountById(String(req.params.id));
    if (!target) { fail(res, 404, 'NOT_FOUND', 'الحساب غير موجود'); return; }
    if (isOwnerAccount(target)) { fail(res, 403, 'OWNER_PROTECTED', 'لا يمكن تعطيل حساب المالك'); return; }
    if (actor.id === target.id) { fail(res, 403, 'SELF_DISABLE', 'لا يمكنك تعطيل حسابك الحالي من هنا'); return; }
    await db.prepare("UPDATE authority_accounts SET status = 'disabled', token_version = token_version + 1, updated_at = ? WHERE id = ?")
      .run(Date.now(), target.id);
    await revokeAccountSessions(target.id);
    await writeAuthorityAudit({ account: actor, ip: ipOf(req), action: 'authority.account.disable', targetType: 'authority_account', targetId: target.id, result: 'success' });
    res.json({ ok: true });
  }));

  app.post('/api/authority/accounts/:id/enable', guard, requirePermission('accounts.disable'), wrap(async (req, res) => {
    const actor = req.authority!.account;
    const target = await getAccountById(String(req.params.id));
    if (!target) { fail(res, 404, 'NOT_FOUND', 'الحساب غير موجود'); return; }
    await db.prepare("UPDATE authority_accounts SET status = 'active', updated_at = ? WHERE id = ?").run(Date.now(), target.id);
    await writeAuthorityAudit({ account: actor, ip: ipOf(req), action: 'authority.account.enable', targetType: 'authority_account', targetId: target.id, result: 'success' });
    res.json({ ok: true });
  }));

  app.post('/api/authority/accounts/:id/link', guard, requirePermission('accounts.manage'), wrap(async (req, res) => {
    const actor = req.authority!.account;
    const target = await getAccountById(String(req.params.id));
    if (!target) { fail(res, 404, 'NOT_FOUND', 'الحساب غير موجود'); return; }
    if (isOwnerAccount(target) && actor.role_key !== 'OWNER') { fail(res, 403, 'OWNER_PROTECTED', 'لا يمكن تعديل ربط حساب المالك'); return; }
    const userId = str(req.body?.userId, 80);
    const user = userId ? await getLinkedUser(userId) : null;
    if (!user) { fail(res, 404, 'USER_NOT_FOUND', 'المستخدم الرئيسي غير موجود'); return; }
    if (normalizePhoneE164(user.phone) !== target.phone_e164) { fail(res, 409, 'PHONE_MISMATCH', 'رقم المستخدم لا يطابق رقم الحساب الإداري'); return; }
    try {
      await db.prepare('UPDATE authority_accounts SET user_id = ?, updated_at = ? WHERE id = ?').run(user.id, Date.now(), target.id);
    } catch {
      fail(res, 409, 'ALREADY_LINKED', 'هذا المستخدم مرتبط بحساب إداري آخر'); return;
    }
    const fresh = (await getAccountById(target.id))!;
    await createDefaultBadgeFor(fresh);
    await writeAuthorityAudit({ account: actor, ip: ipOf(req), action: 'authority.account.link', targetType: 'authority_account', targetId: target.id, result: 'success', metadata: { userId: user.id } });
    res.json({ account: await presentAccount(fresh, true) });
  }));

  app.put('/api/authority/accounts/:id/permissions', guard, requirePermission('permissions.assign'), requireStepUp(), wrap(async (req, res) => {
    const actor = req.authority!.account;
    const target = await getAccountById(String(req.params.id));
    if (!target) { fail(res, 404, 'NOT_FOUND', 'الحساب غير موجود'); return; }
    if (actor.id === target.id) { fail(res, 403, 'SELF_PERMISSIONS', 'لا يمكنك تعديل صلاحيات حسابك بنفسك'); return; }
    if (isOwnerAccount(target) && actor.role_key !== 'OWNER') { fail(res, 403, 'OWNER_PROTECTED', 'لا يمكن تعديل صلاحيات المالك'); return; }
    const grants = Array.isArray(req.body?.grants) ? req.body.grants.map(String) : [];
    const denies = Array.isArray(req.body?.denies) ? req.body.denies.map(String) : [];
    const catalog = new Set(PERMISSION_CATALOG.map((p) => p.key));
    for (const key of [...grants, ...denies]) {
      if (key !== '*' && !catalog.has(key)) { fail(res, 400, 'UNKNOWN_PERMISSION', `صلاحية غير معروفة: ${key}`); return; }
    }
    // Anti-escalation: cannot grant what you do not own (unless wildcard owner).
    for (const key of grants) {
      if (key === '*' && actor.role_key !== 'OWNER') { fail(res, 403, 'ESCALATION', 'لا يمكنك منح الصلاحية الشاملة'); return; }
      if (key !== '*' && !hasPermission(req.authority!, key)) { fail(res, 403, 'ESCALATION', 'لا يمكنك منح صلاحية لا تملكها'); return; }
    }
    await db.prepare('DELETE FROM authority_account_permissions WHERE account_id = ?').run(target.id);
    const now = Date.now();
    for (const key of grants) {
      await db.prepare('INSERT OR IGNORE INTO authority_account_permissions (account_id, permission_key, effect, granted_by, created_at) VALUES (?, ?, \'grant\', ?, ?)')
        .run(target.id, key, actor.id, now);
    }
    for (const key of denies) {
      await db.prepare('INSERT OR IGNORE INTO authority_account_permissions (account_id, permission_key, effect, granted_by, created_at) VALUES (?, ?, \'deny\', ?, ?)')
        .run(target.id, key, actor.id, now);
    }
    await writeAuthorityAudit({ account: actor, ip: ipOf(req), action: 'authority.permissions.assign', targetType: 'authority_account', targetId: target.id, result: 'success', metadata: { grants, denies } });
    res.json({ account: await presentAccount((await getAccountById(target.id))!, true) });
  }));

  // ---------------------------------------------------------- Roles
  app.get('/api/authority/roles', guard, requirePermission('roles.view'), wrap(async (_req, res) => {
    const roles = await db.prepare('SELECT * FROM authority_roles ORDER BY is_system DESC, role_key ASC').all() as Array<Record<string, unknown>>;
    const out = [];
    for (const r of roles) {
      const perms = await db.prepare('SELECT permission_key FROM authority_role_permissions WHERE role_key = ?').all(String(r.role_key)) as Array<{ permission_key: string }>;
      out.push({
        roleKey: r.role_key, nameAr: r.name_ar, nameEn: r.name_en,
        descriptionAr: r.description_ar, descriptionEn: r.description_en,
        isSystem: Number(r.is_system) === 1, permissions: perms.map((p) => p.permission_key),
      });
    }
    res.json({ roles: out });
  }));

  app.post('/api/authority/roles', guard, requirePermission('roles.manage'), requireStepUp(), wrap(async (req, res) => {
    const actor = req.authority!.account;
    const roleKey = str(req.body?.roleKey, 40).toUpperCase();
    if (!/^[A-Z][A-Z0-9_]{2,40}$/.test(roleKey) || RESERVED_ROLE_KEYS.has(roleKey)) { fail(res, 400, 'INVALID_ROLE', 'مفتاح دور غير صالح أو محجوز'); return; }
    const exists = await db.prepare('SELECT role_key FROM authority_roles WHERE role_key = ?').get(roleKey);
    if (exists) { fail(res, 409, 'ROLE_EXISTS', 'الدور موجود مسبقاً'); return; }
    const perms = Array.isArray(req.body?.permissions) ? req.body.permissions.map(String) : [];
    const catalog = new Set(PERMISSION_CATALOG.map((p) => p.key));
    for (const p of perms) if (!catalog.has(p)) { fail(res, 400, 'UNKNOWN_PERMISSION', `صلاحية غير معروفة: ${p}`); return; }
    for (const p of perms) if (!hasPermission(req.authority!, p)) { fail(res, 403, 'ESCALATION', 'لا يمكنك إنشاء دور بصلاحيات لا تملكها'); return; }
    const now = Date.now();
    await db.prepare('INSERT INTO authority_roles (role_key, name_ar, name_en, description_ar, description_en, is_system, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)')
      .run(roleKey, str(req.body?.nameAr, 80) || roleKey, str(req.body?.nameEn, 80) || roleKey, str(req.body?.descriptionAr, 300) || null, str(req.body?.descriptionEn, 300) || null, now, now);
    for (const p of perms) {
      await db.prepare('INSERT OR IGNORE INTO authority_role_permissions (role_key, permission_key) VALUES (?, ?)').run(roleKey, p);
    }
    await writeAuthorityAudit({ account: actor, ip: ipOf(req), action: 'authority.role.create', targetType: 'authority_role', targetId: roleKey, result: 'success' });
    res.status(201).json({ ok: true, roleKey });
  }));

  app.put('/api/authority/roles/:key', guard, requirePermission('roles.manage'), requireStepUp(), wrap(async (req, res) => {
    const actor = req.authority!.account;
    const roleKey = String(req.params.key).toUpperCase();
    if (RESERVED_ROLE_KEYS.has(roleKey)) { fail(res, 403, 'SYSTEM_ROLE', 'أدوار النظام لا تُعدّل'); return; }
    const role = await db.prepare('SELECT role_key FROM authority_roles WHERE role_key = ?').get(roleKey);
    if (!role) { fail(res, 404, 'NOT_FOUND', 'الدور غير موجود'); return; }
    const perms = Array.isArray(req.body?.permissions) ? req.body.permissions.map(String) : null;
    const catalog = new Set(PERMISSION_CATALOG.map((p) => p.key));
    if (perms) {
      for (const p of perms) if (!catalog.has(p)) { fail(res, 400, 'UNKNOWN_PERMISSION', `صلاحية غير معروفة: ${p}`); return; }
      for (const p of perms) if (!hasPermission(req.authority!, p)) { fail(res, 403, 'ESCALATION', 'لا يمكنك منح صلاحية لا تملكها'); return; }
      await db.prepare('DELETE FROM authority_role_permissions WHERE role_key = ?').run(roleKey);
      for (const p of perms) {
        await db.prepare('INSERT OR IGNORE INTO authority_role_permissions (role_key, permission_key) VALUES (?, ?)').run(roleKey, p);
      }
    }
    await db.prepare('UPDATE authority_roles SET name_ar = COALESCE(NULLIF(?, \'\'), name_ar), name_en = COALESCE(NULLIF(?, \'\'), name_en), description_ar = ?, description_en = ?, updated_at = ? WHERE role_key = ?')
      .run(str(req.body?.nameAr, 80), str(req.body?.nameEn, 80), str(req.body?.descriptionAr, 300) || null, str(req.body?.descriptionEn, 300) || null, Date.now(), roleKey);
    await writeAuthorityAudit({ account: actor, ip: ipOf(req), action: 'authority.role.update', targetType: 'authority_role', targetId: roleKey, result: 'success' });
    res.json({ ok: true });
  }));

  app.delete('/api/authority/roles/:key', guard, requirePermission('roles.manage'), requireStepUp(), wrap(async (req, res) => {
    const actor = req.authority!.account;
    const roleKey = String(req.params.key).toUpperCase();
    if (RESERVED_ROLE_KEYS.has(roleKey)) { fail(res, 403, 'SYSTEM_ROLE', 'أدوار النظام لا تُحذف'); return; }
    const inUse = await db.prepare('SELECT COUNT(*) AS cnt FROM authority_accounts WHERE role_key = ?').get(roleKey) as { cnt: number };
    if (Number(inUse.cnt) > 0) { fail(res, 409, 'ROLE_IN_USE', 'الدور مستخدم من حسابات قائمة'); return; }
    await db.prepare('DELETE FROM authority_role_permissions WHERE role_key = ?').run(roleKey);
    await db.prepare('DELETE FROM authority_roles WHERE role_key = ?').run(roleKey);
    await writeAuthorityAudit({ account: actor, ip: ipOf(req), action: 'authority.role.delete', targetType: 'authority_role', targetId: roleKey, result: 'success' });
    res.json({ ok: true });
  }));

  app.get('/api/authority/permissions', guard, requirePermission('roles.view'), wrap(async (_req, res) => {
    const rows = await db.prepare('SELECT * FROM authority_permissions ORDER BY category, permission_key').all() as Array<Record<string, unknown>>;
    res.json({ permissions: rows.map((r) => ({ key: r.permission_key, labelAr: r.label_ar, labelEn: r.label_en, category: r.category })) });
  }));

  // ---------------------------------------------------------- Sessions
  app.get('/api/authority/sessions', guard, wrap(async (req, res) => {
    const scope = str(req.query.scope, 10) || 'mine';
    const selfId = req.authority!.account.id;
    let rows: Array<Record<string, unknown>>;
    if (scope === 'all') {
      if (!hasPermission(req.authority!, 'sessions.view')) { fail(res, 403, 'FORBIDDEN', 'صلاحيات غير كافية'); return; }
      rows = await db.prepare(
        `SELECT s.id, s.account_id, a.phone_e164, a.display_name, s.device_label, s.ip, s.user_agent, s.trusted,
                s.created_at, s.last_seen_at, s.expires_at, s.revoked_at
         FROM authority_sessions s JOIN authority_accounts a ON a.id = s.account_id
         WHERE s.revoked_at IS NULL AND s.expires_at > ? ORDER BY s.last_seen_at DESC LIMIT 200`,
      ).all(Date.now()) as Array<Record<string, unknown>>;
    } else {
      rows = await db.prepare(
        `SELECT id, account_id, device_label, ip, user_agent, trusted, created_at, last_seen_at, expires_at, revoked_at
         FROM authority_sessions WHERE account_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY last_seen_at DESC LIMIT 50`,
      ).all(selfId, Date.now()) as Array<Record<string, unknown>>;
    }
    res.json({
      sessions: rows.map((r) => ({
        id: r.id, accountId: r.account_id, phone: r.phone_e164 || req.authority!.account.phone_e164,
        displayName: r.display_name || req.authority!.account.display_name,
        deviceLabel: r.device_label, ip: r.ip, userAgent: r.user_agent,
        trusted: Number(r.trusted) === 1, createdAt: r.created_at, lastSeenAt: r.last_seen_at,
        expiresAt: r.expires_at, current: r.id === req.authority!.session.id,
      })),
    });
  }));

  app.post('/api/authority/sessions/revoke-others', guard, wrap(async (req, res) => {
    const a = req.authority!.account;
    const count = await revokeAccountSessions(a.id, req.authority!.session.id);
    await writeAuthorityAudit({ account: a, ip: ipOf(req), action: 'authority.sessions.revoke_others', targetType: 'authority_account', targetId: a.id, result: 'success', metadata: { count } });
    res.json({ ok: true, count });
  }));

  app.post('/api/authority/sessions/:id/revoke', guard, wrap(async (req, res) => {
    const sessionId = String(req.params.id);
    const row = await db.prepare('SELECT account_id FROM authority_sessions WHERE id = ?').get(sessionId) as { account_id: string } | undefined;
    if (!row) { fail(res, 404, 'NOT_FOUND', 'الجلسة غير موجودة'); return; }
    const isOwn = row.account_id === req.authority!.account.id;
    if (!isOwn && !hasPermission(req.authority!, 'sessions.revoke')) { fail(res, 403, 'FORBIDDEN', 'صلاحيات غير كافية'); return; }
    await revokeSession(sessionId);
    await writeAuthorityAudit({ account: req.authority!.account, ip: ipOf(req), action: 'authority.session.revoke', targetType: 'authority_session', targetId: sessionId, result: 'success' });
    res.json({ ok: true });
  }));

  // ---------------------------------------------------------- Audit + System
  app.get('/api/authority/audit', guard, requirePermission('audit.view'), wrap(async (req, res) => {
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize || 50) || 50));
    const q = str(req.query.q, 120);
    const action = str(req.query.action, 80);
    let rows = await db.prepare(
      `SELECT id, admin_id, admin_username, role_key, action, target_type, target_id, result, metadata_json, ip, created_at
       FROM admin_audit_logs WHERE admin_id LIKE 'aua_%' ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    ).all(2000, 0) as Array<Record<string, unknown>>;
    if (action) rows = rows.filter((r) => String(r.action).includes(action));
    if (q) rows = rows.filter((r) => JSON.stringify(r).includes(q));
    const total = rows.length;
    const slice = rows.slice((page - 1) * pageSize, page * pageSize);
    res.json({
      items: slice.map((r) => ({
        id: r.id, adminId: r.admin_id, username: r.admin_username, roleKey: r.role_key,
        action: r.action, targetType: r.target_type, targetId: r.target_id, result: r.result,
        metadata: safeJson(r.metadata_json), ip: r.ip, createdAt: r.created_at,
      })),
      total, page, pageSize,
    });
  }));

  app.get('/api/authority/system/status', guard, requirePermission('health.view'), wrap(async (_req, res) => {
    const one = async (sql: string) => {
      const r = await db.prepare(sql).get() as { cnt?: number } | undefined;
      return Number(r?.cnt || 0);
    };
    let dbHealth = 'unknown';
    let dbSize = 0;
    try {
      const r = await db.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>;
      dbHealth = Object.values(r[0] || {}).includes('ok') ? 'ok' : 'error';
    } catch { dbHealth = 'error'; }
    try { dbSize = fs.statSync(path.join(DATA_DIR, 'thuraya.db')).size; } catch { dbSize = 0; }
    let smsDevices: Array<Record<string, unknown>> = [];
    try {
      smsDevices = await db.prepare(
        'SELECT name, priority, enabled, online, last_heartbeat_at, last_status FROM sms_devices ORDER BY priority ASC LIMIT 10',
      ).all() as Array<Record<string, unknown>>;
    } catch { smsDevices = []; }
    res.json({
      serverTime: Date.now(),
      uptimeSec: Math.round(process.uptime()),
      node: process.version,
      memoryRssMb: Math.round(process.memoryUsage().rss / 1048576),
      database: { health: dbHealth, sizeBytes: dbSize },
      counts: {
        users: await one('SELECT COUNT(*) AS cnt FROM users'),
        chats: await one('SELECT COUNT(*) AS cnt FROM chats'),
        messages: await one('SELECT COUNT(*) AS cnt FROM messages'),
        authorityAccounts: await one('SELECT COUNT(*) AS cnt FROM authority_accounts'),
        badgesActive: await one("SELECT COUNT(*) AS cnt FROM verified_badges WHERE status = 'active'"),
      },
      smsDevices: smsDevices.map((d) => ({
        name: d.name, priority: d.priority, enabled: Number(d.enabled) === 1,
        online: d.online == null ? null : Number(d.online) === 1,
        lastHeartbeatAt: d.last_heartbeat_at, lastStatus: d.last_status,
      })),
    });
  }));

  registerAuthorityBadgeRoutes(app, deps);
}

function safeJson(v: unknown): unknown {
  try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return null; }
}
