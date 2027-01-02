import type { Express, NextFunction, Request, Response } from 'express';
import { db } from '../db.ts';
import { newId } from '../admin/util.ts';
import {
  authorityClientIp, fail, hasPermission, isGoldenBadgeType, requireAuthority, requirePermission,
  sha256Hex, writeAuthorityAudit,
} from './auth.ts';
import { BADGE_ICONS, BADGE_TYPES, COLOR_HEX_RE, ensureAuthoritySchema } from './schema.ts';
import type { AuthorityDeps } from './routes.ts';

/**
 * Verified badges: anti-forgery design.
 * - Only icon_key (allowlist) + regex-validated color_hex are accepted.
 * - Raw HTML/SVG in any field is rejected (no < > characters in labels).
 * - Golden types (founder/tech_admin) require badges.golden.manage + step-up.
 * - Public read API serves the main app /web with short cache + ETag.
 */

type Handler = (req: Request, res: Response) => Promise<void>;
function wrap(fn: Handler): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    Promise.resolve(fn(req, res)).catch((err) => {
      console.error('[authority/badges]', (err as Error).name);
      if (!res.headersSent) fail(res, 500, 'INTERNAL_ERROR', 'حدث خطأ داخلي');
      else next(err);
    });
  };
}

interface BadgeRow {
  id: string; user_id: string; badge_type: string;
  label_ar: string; label_en: string; description_ar: string | null; description_en: string | null;
  color_hex: string; icon_key: string; status: string;
  granted_by_authority_id: string | null; granted_at: number; updated_at: number; version: number;
}

function publicBadge(r: BadgeRow) {
  return {
    userId: r.user_id, badgeType: r.badge_type,
    labelAr: r.label_ar, labelEn: r.label_en,
    descriptionAr: r.description_ar, descriptionEn: r.description_en,
    colorHex: r.color_hex, iconKey: r.icon_key,
    status: r.status, version: Number(r.version || 1), updatedAt: Number(r.updated_at),
  };
}

function adminBadge(r: BadgeRow, user?: { display_name: string | null; phone: string } | null) {
  return {
    ...publicBadge(r),
    id: r.id, grantedBy: r.granted_by_authority_id, grantedAt: Number(r.granted_at),
    user: user ? { displayName: user.display_name, phone: user.phone } : null,
  };
}

function hasMarkup(v: string): boolean {
  return /[<>]/.test(v);
}

function validateBadgeFields(body: Record<string, unknown>, partial: boolean): { ok: true; value: Record<string, string> } | { ok: false; error: string; message: string } {
  const value: Record<string, string> = {};
  const read = (key: string, max: number, required: boolean) => {
    const raw = body[key];
    if (raw === undefined) {
      if (required && !partial) return `الحقل ${key} مطلوب`;
      return null;
    }
    const v = String(raw).trim();
    if (hasMarkup(v)) return `الحقل ${key} يحتوي رموزاً غير مسموح بها`;
    if (v.length > max) return `الحقل ${key} أطول من المسموح`;
    if (required && !v) return `الحقل ${key} مطلوب`;
    value[key] = v;
    return null;
  };
  let err: string | null;
  if ((err = read('labelAr', 60, true)) || (err = read('labelEn', 60, true))) return { ok: false, error: 'INVALID_LABEL', message: err };
  if ((err = read('descriptionAr', 300, false)) || (err = read('descriptionEn', 300, false))) return { ok: false, error: 'INVALID_DESCRIPTION', message: err };
  const badgeType = body.badgeType === undefined ? undefined : String(body.badgeType);
  if (badgeType !== undefined) {
    if (!(BADGE_TYPES as readonly string[]).includes(badgeType)) return { ok: false, error: 'INVALID_BADGE_TYPE', message: 'نوع شارة غير معروف' };
    value.badgeType = badgeType;
  } else if (!partial) return { ok: false, error: 'INVALID_BADGE_TYPE', message: 'نوع الشارة مطلوب' };
  const colorHex = body.colorHex === undefined ? undefined : String(body.colorHex).trim();
  if (colorHex !== undefined) {
    if (!COLOR_HEX_RE.test(colorHex)) return { ok: false, error: 'INVALID_COLOR', message: 'لون غير صالح — استخدم صيغة #RRGGBB' };
    value.colorHex = colorHex;
  } else if (!partial) return { ok: false, error: 'INVALID_COLOR', message: 'اللون مطلوب' };
  const iconKey = body.iconKey === undefined ? undefined : String(body.iconKey).trim();
  if (iconKey !== undefined) {
    if (!(BADGE_ICONS as readonly string[]).includes(iconKey)) return { ok: false, error: 'INVALID_ICON', message: 'أيقونة غير معتمدة' };
    value.iconKey = iconKey;
  } else if (!partial) return { ok: false, error: 'INVALID_ICON', message: 'الأيقونة مطلوبة' };
  return { ok: true, value };
}

function stepUpFresh(req: Request): boolean {
  const at = req.authority?.session.step_up_at;
  return Boolean(at && Date.now() - Number(at) <= 5 * 60 * 1000);
}

export function registerAuthorityBadgeRoutes(app: Express, deps: AuthorityDeps): void {
  const guard = requireAuthority(deps.getClientIp);
  const ipOf = (req: Request) => authorityClientIp(req, deps.getClientIp);

  const goldenGuard = (req: Request, res: Response, badgeType: string | null | undefined): boolean => {
    if (!isGoldenBadgeType(badgeType)) return true;
    if (!hasPermission(req.authority!, 'badges.golden.manage')) {
      fail(res, 403, 'FORBIDDEN', 'الشارات الذهبية خاصة بالمالك فقط');
      return false;
    }
    if (!stepUpFresh(req)) {
      fail(res, 403, 'STEPUP_REQUIRED', 'أعد إدخال كلمة المرور أولاً');
      return false;
    }
    return true;
  };

  // ---------------------------------------------------------- Admin badges
  app.get('/api/authority/badges', guard, requirePermission('badges.view'), wrap(async (_req, res) => {
    const rows = await db.prepare(
      `SELECT b.*, u.display_name AS user_name, u.phone AS user_phone
       FROM verified_badges b LEFT JOIN users u ON u.id = b.user_id ORDER BY b.granted_at ASC`,
    ).all() as Array<BadgeRow & { user_name: string | null; user_phone: string | null }>;
    res.json({ badges: rows.map((r) => adminBadge(r, r.user_phone ? { display_name: r.user_name, phone: r.user_phone } : null)) });
  }));

  app.get('/api/authority/badges/:id', guard, requirePermission('badges.view'), wrap(async (req, res) => {
    const row = await db.prepare('SELECT * FROM verified_badges WHERE id = ?').get(String(req.params.id)) as BadgeRow | undefined;
    if (!row) { fail(res, 404, 'NOT_FOUND', 'الشارة غير موجودة'); return; }
    const user = await db.prepare('SELECT display_name, phone FROM users WHERE id = ?').get(row.user_id) as { display_name: string | null; phone: string } | undefined;
    res.json({ badge: adminBadge(row, user || null) });
  }));

  app.post('/api/authority/badges', guard, requirePermission('badges.manage'), wrap(async (req, res) => {
    const actor = req.authority!.account;
    const userId = String(req.body?.userId || '').trim();
    if (!userId) { fail(res, 400, 'INVALID_USER', 'معرّف المستخدم مطلوب'); return; }
    const checked = validateBadgeFields(req.body || {}, false);
    if (!checked.ok) { fail(res, 400, checked.error, checked.message); return; }
    if (!goldenGuard(req, res, checked.value.badgeType)) return;
    const user = await db.prepare('SELECT id FROM users WHERE id = ?').get(userId);
    if (!user) { fail(res, 404, 'USER_NOT_FOUND', 'المستخدم الرئيسي غير موجود'); return; }
    const existing = await db.prepare('SELECT id FROM verified_badges WHERE user_id = ?').get(userId);
    if (existing) { fail(res, 409, 'BADGE_EXISTS', 'يوجد شارة لهذا المستخدم مسبقاً — عدّلها بدلاً من إنشاء جديدة'); return; }
    const now = Date.now();
    const id = newId('bdg');
    await db.prepare(
      `INSERT INTO verified_badges (id, user_id, badge_type, label_ar, label_en, description_ar, description_en, color_hex, icon_key, status, granted_by_authority_id, granted_at, updated_at, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, 1)`,
    ).run(id, userId, checked.value.badgeType, checked.value.labelAr, checked.value.labelEn,
      checked.value.descriptionAr || null, checked.value.descriptionEn || null,
      checked.value.colorHex, checked.value.iconKey, actor.id, now, now);
    const row = await db.prepare('SELECT * FROM verified_badges WHERE id = ?').get(id) as BadgeRow;
    await writeAuthorityAudit({ account: actor, ip: ipOf(req), action: 'authority.badge.grant', targetType: 'verified_badge', targetId: id, result: 'success', metadata: { userId, badgeType: checked.value.badgeType } });
    res.status(201).json({ badge: adminBadge(row) });
  }));

  app.put('/api/authority/badges/:id', guard, requirePermission('badges.manage'), wrap(async (req, res) => {
    const actor = req.authority!.account;
    const row = await db.prepare('SELECT * FROM verified_badges WHERE id = ?').get(String(req.params.id)) as BadgeRow | undefined;
    if (!row) { fail(res, 404, 'NOT_FOUND', 'الشارة غير موجودة'); return; }
    const checked = validateBadgeFields(req.body || {}, true);
    if (!checked.ok) { fail(res, 400, checked.error, checked.message); return; }
    if (!goldenGuard(req, res, row.badge_type) || !goldenGuard(req, res, checked.value.badgeType)) return;
    const sets: string[] = [];
    const params: unknown[] = [];
    const colMap: Record<string, string> = {
      badgeType: 'badge_type', labelAr: 'label_ar', labelEn: 'label_en',
      descriptionAr: 'description_ar', descriptionEn: 'description_en',
      colorHex: 'color_hex', iconKey: 'icon_key',
    };
    for (const [key, col] of Object.entries(colMap)) {
      if (checked.value[key] !== undefined) { sets.push(`${col} = ?`); params.push(checked.value[key]); }
    }
    if (!sets.length) { fail(res, 400, 'EMPTY_PATCH', 'لا توجد حقول للتعديل'); return; }
    sets.push('version = version + 1', 'updated_at = ?');
    params.push(Date.now(), row.id);
    await db.prepare(`UPDATE verified_badges SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    const fresh = await db.prepare('SELECT * FROM verified_badges WHERE id = ?').get(row.id) as BadgeRow;
    await writeAuthorityAudit({ account: actor, ip: ipOf(req), action: 'authority.badge.update', targetType: 'verified_badge', targetId: row.id, result: 'success', metadata: { fields: Object.keys(checked.value) } });
    res.json({ badge: adminBadge(fresh) });
  }));

  const statusOp = (action: string, toStatus: string) => wrap(async (req: Request, res: Response) => {
    const actor = req.authority!.account;
    const row = await db.prepare('SELECT * FROM verified_badges WHERE id = ?').get(String(req.params.id)) as BadgeRow | undefined;
    if (!row) { fail(res, 404, 'NOT_FOUND', 'الشارة غير موجودة'); return; }
    if (!goldenGuard(req, res, row.badge_type)) return;
    await db.prepare('UPDATE verified_badges SET status = ?, version = version + 1, updated_at = ? WHERE id = ?')
      .run(toStatus, Date.now(), row.id);
    const fresh = await db.prepare('SELECT * FROM verified_badges WHERE id = ?').get(row.id) as BadgeRow;
    await writeAuthorityAudit({ account: actor, ip: ipOf(req), action, targetType: 'verified_badge', targetId: row.id, result: 'success', metadata: { status: toStatus } });
    res.json({ badge: adminBadge(fresh) });
  });

  app.post('/api/authority/badges/:id/suspend', guard, requirePermission('badges.manage'), statusOp('authority.badge.suspend', 'suspended'));
  app.post('/api/authority/badges/:id/activate', guard, requirePermission('badges.manage'), statusOp('authority.badge.activate', 'active'));
  app.post('/api/authority/badges/:id/revoke', guard, requirePermission('badges.manage'), statusOp('authority.badge.revoke', 'revoked'));

  app.get('/api/authority/verified-accounts', guard, requirePermission('badges.view'), wrap(async (req, res) => {
    const q = String(req.query.q || '').trim();
    const rows = await db.prepare(
      `SELECT u.id, u.display_name, u.phone, u.created_at,
              b.id AS badge_id, b.badge_type, b.label_ar, b.label_en, b.color_hex, b.icon_key, b.status AS badge_status, b.version AS badge_version,
              (SELECT COUNT(*) FROM authority_accounts a WHERE a.user_id = u.id) AS authority_count
       FROM users u LEFT JOIN verified_badges b ON b.user_id = u.id
       ORDER BY u.created_at ASC LIMIT 500`,
    ).all() as Array<Record<string, unknown>>;
    const filtered = q ? rows.filter((r) => String(r.display_name || '').includes(q) || String(r.phone || '').includes(q)) : rows;
    res.json({
      accounts: filtered.map((r) => ({
        userId: r.id, displayName: r.display_name, phone: r.phone, createdAt: r.created_at,
        hasAuthorityAccount: Number(r.authority_count || 0) > 0,
        badge: r.badge_id ? {
          id: r.badge_id, badgeType: r.badge_type, labelAr: r.label_ar, labelEn: r.label_en,
          colorHex: r.color_hex, iconKey: r.icon_key, status: r.badge_status, version: r.badge_version,
        } : null,
      })),
    });
  }));

  // ---------------------------------------------------------- Public badges (main app)
  app.get('/api/badges/public', wrap(async (req, res) => {
    await ensureAuthoritySchema();
    const raw = String(req.query.userIds || req.query.userId || '');
    const ids = raw.split(',').map((s) => s.trim()).filter((s) => /^[A-Za-z0-9_-]{1,80}$/.test(s)).slice(0, 100);
    let rows: BadgeRow[] = [];
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(',');
      rows = await db.prepare(
        `SELECT * FROM verified_badges WHERE status = 'active' AND user_id IN (${placeholders})`,
      ).all(...ids) as BadgeRow[];
    }
    const versionToken = sha256Hex(rows.map((r) => `${r.user_id}:${r.version}:${r.updated_at}`).sort().join('|')).slice(0, 16);
    const etag = `"${versionToken}"`;
    res.setHeader('Cache-Control', 'public, max-age=30');
    res.setHeader('ETag', etag);
    if (String(req.headers['if-none-match'] || '') === etag) {
      res.status(304).end();
      return;
    }
    const badges: Record<string, ReturnType<typeof publicBadge>> = {};
    for (const r of rows) badges[r.user_id] = publicBadge(r);
    res.json({ badges, version: versionToken });
  }));
}
