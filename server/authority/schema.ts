import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db.ts';
import { hashPassword, newId } from '../admin/util.ts';
import { normalizePhoneE164 } from './auth.ts';

/**
 * Althuraya Authority schema + idempotent seed.
 * Additive only. Existing THURAYA CONTROL tables (admin_users/admin_roles/
 * admin_audit_logs) are reused/untouched; authority identity + verified
 * badges live here as the single source of truth for /authority + main app.
 */

export interface PermissionDef { key: string; labelAr: string; labelEn: string; category: string }

export const PERMISSION_CATALOG: PermissionDef[] = [
  { key: 'dashboard.view', labelAr: 'عرض لوحة المعلومات', labelEn: 'View dashboard', category: 'عام' },
  { key: 'accounts.view', labelAr: 'عرض الحسابات الإدارية', labelEn: 'View authority accounts', category: 'الحسابات' },
  { key: 'accounts.create', labelAr: 'إنشاء حسابات إدارية', labelEn: 'Create authority accounts', category: 'الحسابات' },
  { key: 'accounts.manage', labelAr: 'إدارة الحسابات والربط بالمستخدمين', labelEn: 'Manage accounts and user linking', category: 'الحسابات' },
  { key: 'accounts.disable', labelAr: 'تعطيل وتفعيل الحسابات', labelEn: 'Disable/enable accounts', category: 'الحسابات' },
  { key: 'roles.view', labelAr: 'عرض الأدوار والصلاحيات', labelEn: 'View roles and permissions', category: 'الأدوار' },
  { key: 'roles.manage', labelAr: 'إنشاء وتعديل الأدوار المخصصة', labelEn: 'Manage custom roles', category: 'الأدوار' },
  { key: 'permissions.assign', labelAr: 'تعيين صلاحيات دقيقة للمشرفين', labelEn: 'Assign fine-grained permissions', category: 'الأدوار' },
  { key: 'badges.view', labelAr: 'عرض الشارات والحسابات الموثقة', labelEn: 'View badges and verified accounts', category: 'الشارات' },
  { key: 'badges.manage', labelAr: 'منح وتعديل الشارات العادية', labelEn: 'Manage standard badges', category: 'الشارات' },
  { key: 'badges.golden.manage', labelAr: 'إدارة الشارات الذهبية (المؤسس/التقني)', labelEn: 'Manage golden badges (founder/tech)', category: 'الشارات' },
  { key: 'sessions.view', labelAr: 'عرض جلسات المشرفين', labelEn: 'View admin sessions', category: 'الجلسات' },
  { key: 'sessions.revoke', labelAr: 'إلغاء جلسات المشرفين', labelEn: 'Revoke admin sessions', category: 'الجلسات' },
  { key: 'audit.view', labelAr: 'عرض سجل التدقيق', labelEn: 'View audit log', category: 'التدقيق' },
  { key: 'health.view', labelAr: 'عرض حالة النظام', labelEn: 'View system status', category: 'النظام' },
];

const TECH_PERMS = [
  'dashboard.view', 'accounts.view', 'accounts.create', 'accounts.manage', 'accounts.disable',
  'roles.view', 'permissions.assign', 'badges.view', 'badges.manage',
  'sessions.view', 'sessions.revoke', 'audit.view', 'health.view',
];

export const SYSTEM_ROLES: Record<string, { nameAr: string; nameEn: string; descriptionAr: string; descriptionEn: string; permissions: string[] }> = {
  OWNER: {
    nameAr: 'المالك والمؤسس', nameEn: 'Owner & Founder',
    descriptionAr: 'أعلى سلطة مطلقة في المنظومة', descriptionEn: 'Absolute highest authority',
    permissions: ['*'],
  },
  TECHNICAL_ADMIN: {
    nameAr: 'المسؤول التقني', nameEn: 'Technical Administrator',
    descriptionAr: 'إدارة تقنية واسعة دون صلاحيات الملكية أو الشارات الذهبية', descriptionEn: 'Broad technical administration without ownership or golden-badge rights',
    permissions: TECH_PERMS,
  },
  MODERATOR: {
    nameAr: 'مشرف موثق', nameEn: 'Verified Moderator',
    descriptionAr: 'صلاحيات محدودة للمراجعة والشارات العادية', descriptionEn: 'Limited review and standard badge permissions',
    permissions: ['dashboard.view', 'badges.view', 'badges.manage', 'audit.view'],
  },
  SUPPORT_VIEWER: {
    nameAr: 'مراقب دعم', nameEn: 'Support Viewer',
    descriptionAr: 'اطلاع محدود على الحالة والسجل', descriptionEn: 'Limited visibility into status and audit',
    permissions: ['dashboard.view', 'badges.view', 'audit.view', 'health.view'],
  },
};

export const RESERVED_ROLE_KEYS = new Set(Object.keys(SYSTEM_ROLES));

export const BADGE_TYPES = ['founder', 'tech_admin', 'verified_moderator', 'official_account', 'verified_user'] as const;
export const BADGE_ICONS = ['crown', 'shield', 'shield-check', 'star', 'medal', 'badge-check', 'gem', 'key-round', 'sparkles', 'award', 'landmark', 'heart-handshake'] as const;
export const COLOR_HEX_RE = /^#[0-9A-Fa-f]{6}$/;

export interface SeedAuthorityAccount {
  phoneE164: string;
  expectedUserId: string;
  roleKey: string;
  displayName: string;
  titleAr: string;
  titleEn: string;
}

export const SEED_ACCOUNTS: SeedAuthorityAccount[] = [
  {
    phoneE164: '+967781238627',
    expectedUserId: 'usr_e064abc9-3f63-4c73-a8c6-d26b9f46043a',
    roleKey: 'OWNER',
    displayName: 'المالك والمؤسس',
    titleAr: 'مؤسس الثريا',
    titleEn: 'Founder of Althuraya',
  },
  {
    phoneE164: '+967776705103',
    expectedUserId: 'usr_4a434058-f381-4224-9a66-1494de9f2e18',
    roleKey: 'TECHNICAL_ADMIN',
    displayName: 'مساعد المؤسس والمسؤول التقني',
    titleAr: 'مساعد المؤسس والمسؤول عن البرمجيات والاستضافة',
    titleEn: 'Founder Assistant & Technical Admin',
  },
];

export const BADGE_DEFAULTS: Record<string, {
  badgeType: string; labelAr: string; labelEn: string; descriptionAr: string; descriptionEn: string; colorHex: string; iconKey: string;
}> = {
  OWNER: {
    badgeType: 'founder',
    labelAr: 'مؤسس الثريا',
    labelEn: 'Founder of Althuraya',
    descriptionAr: 'المؤسس والمالك الرسمي لمنظومة الثريا',
    descriptionEn: 'Official Founder and Owner of the Althuraya ecosystem',
    colorHex: '#D9A441',
    iconKey: 'crown',
  },
  TECHNICAL_ADMIN: {
    badgeType: 'tech_admin',
    labelAr: 'مساعد المؤسس والمسؤول التقني',
    labelEn: 'Founder Assistant & Technical Admin',
    descriptionAr: 'مساعد المؤسس والمسؤول عن البرمجيات والاستضافة',
    descriptionEn: 'Assistant to the Founder, responsible for software and hosting',
    colorHex: '#B48A3E',
    iconKey: 'shield-check',
  },
};

const DDL = [
  `CREATE TABLE IF NOT EXISTS authority_roles (
     role_key TEXT PRIMARY KEY, name_ar TEXT NOT NULL, name_en TEXT NOT NULL,
     description_ar TEXT, description_en TEXT, is_system INTEGER NOT NULL DEFAULT 0,
     created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS authority_permissions (
     permission_key TEXT PRIMARY KEY, label_ar TEXT NOT NULL, label_en TEXT NOT NULL, category TEXT)`,
  `CREATE TABLE IF NOT EXISTS authority_role_permissions (
     role_key TEXT NOT NULL, permission_key TEXT NOT NULL,
     PRIMARY KEY (role_key, permission_key))`,
  `CREATE TABLE IF NOT EXISTS authority_accounts (
     id TEXT PRIMARY KEY, user_id TEXT UNIQUE, phone_e164 TEXT NOT NULL UNIQUE,
     display_name TEXT, title_ar TEXT, title_en TEXT, role_key TEXT NOT NULL,
     password_hash TEXT NOT NULL, must_change_password INTEGER NOT NULL DEFAULT 1,
     status TEXT NOT NULL DEFAULT 'active',
     totp_secret_enc TEXT, totp_enabled INTEGER NOT NULL DEFAULT 0, recovery_hashes TEXT,
     token_version INTEGER NOT NULL DEFAULT 1, failed_attempts INTEGER NOT NULL DEFAULT 0,
     locked_until BIGINT, last_login_at BIGINT, last_login_ip TEXT,
     created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_authority_accounts_role ON authority_accounts(role_key)`,
  `CREATE TABLE IF NOT EXISTS authority_account_permissions (
     account_id TEXT NOT NULL, permission_key TEXT NOT NULL, effect TEXT NOT NULL DEFAULT 'grant',
     granted_by TEXT, created_at BIGINT NOT NULL,
     PRIMARY KEY (account_id, permission_key, effect))`,
  `CREATE TABLE IF NOT EXISTS authority_sessions (
     id TEXT PRIMARY KEY, account_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
     csrf_hash TEXT NOT NULL, device_label TEXT, ip TEXT, user_agent TEXT,
     trusted INTEGER NOT NULL DEFAULT 0, created_at BIGINT NOT NULL, last_seen_at BIGINT NOT NULL,
     expires_at BIGINT NOT NULL, step_up_at BIGINT, revoked_at BIGINT,
     token_version INTEGER NOT NULL DEFAULT 1)`,
  `CREATE INDEX IF NOT EXISTS idx_authority_sessions_account ON authority_sessions(account_id)`,
  `CREATE TABLE IF NOT EXISTS verified_badges (
     id TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE, badge_type TEXT NOT NULL,
     label_ar TEXT NOT NULL, label_en TEXT NOT NULL, description_ar TEXT, description_en TEXT,
     color_hex TEXT NOT NULL, icon_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
     granted_by_authority_id TEXT, granted_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
     version INTEGER NOT NULL DEFAULT 1)`,
];

export interface SeedReport { createdAccounts: string[]; createdBadges: string[]; linkedUnlinked: string[] }

function generateInitialPassword(): string {
  return crypto.randomBytes(36).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 28);
}

async function resolveUserLink(seed: SeedAuthorityAccount): Promise<{ userId: string | null; warning?: string }> {
  const byId = await db.prepare('SELECT id, phone FROM users WHERE id = ?').get(seed.expectedUserId) as { id: string; phone: string } | undefined;
  if (byId) {
    if (normalizePhoneE164(byId.phone) === seed.phoneE164) return { userId: byId.id };
    console.error(`[authority] SEED LINK MISMATCH expected user ${seed.expectedUserId} phone does not match ${seed.phoneE164}; leaving unlinked`);
    return { userId: null, warning: 'user_id/phone mismatch' };
  }
  // Fallback: find the user by normalized phone digits (last 9 digits).
  const tail = seed.phoneE164.replace(/\D/g, '').slice(-9);
  const rows = await db.prepare('SELECT id, phone FROM users').all() as Array<{ id: string; phone: string }>;
  const found = rows.find((r) => normalizePhoneE164(r.phone) === seed.phoneE164 || String(r.phone).replace(/\D/g, '').endsWith(tail));
  if (found && normalizePhoneE164(found.phone) === seed.phoneE164) return { userId: found.id };
  console.warn(`[authority] SEED: no main-app user found for ${seed.phoneE164}; account will stay unlinked until registration`);
  return { userId: null, warning: 'user_not_registered' };
}

async function writeCredentialsFile(entries: Array<{ phone: string; password: string; roleKey: string }>): Promise<boolean> {
  const file = process.env.AUTHORITY_CREDENTIALS_FILE?.trim() || '/root/thuraya-authority-credentials.txt';
  try {
    const lines = [
      'Althuraya Authority — بيانات الدخول الأولية (ملف لمرة واحدة)',
      'URL: https://althuraya.xyz/authority/',
      'تنبيه: غيّر كلمة المرور فوراً عند أول دخول، ثم احذف هذا الملف نهائياً.',
      '',
    ];
    for (const e of entries) {
      lines.push(`Phone: ${e.phone}`, `Password: ${e.password}`, `Role: ${e.roleKey}`, '');
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.join('\n'), { mode: 0o600, flag: 'wx' });
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
    console.log(`[authority] Initial credentials written to ${file} (600) — read once then delete`);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return true;
    console.error('[authority] Could not write credentials file:', (err as Error).name);
    return false;
  }
}

let ensurePromise: Promise<SeedReport> | null = null;

export function ensureAuthoritySchema(): Promise<SeedReport> {
  if (!ensurePromise) {
    ensurePromise = (async () => {
      for (const sql of DDL) await db.prepare(sql).run();
      try { await db.prepare('PRAGMA journal_mode=WAL').run(); } catch { /* sql.js: best effort */ }
      try { await db.prepare('PRAGMA busy_timeout=5000').run(); } catch { /* best effort */ }
      try { await db.prepare('PRAGMA foreign_keys=ON').run(); } catch { /* best effort */ }

      const now = Date.now();
      for (const def of PERMISSION_CATALOG) {
        await db.prepare('INSERT OR IGNORE INTO authority_permissions (permission_key, label_ar, label_en, category) VALUES (?, ?, ?, ?)')
          .run(def.key, def.labelAr, def.labelEn, def.category);
      }
      for (const [roleKey, def] of Object.entries(SYSTEM_ROLES)) {
        await db.prepare(
          `INSERT OR IGNORE INTO authority_roles (role_key, name_ar, name_en, description_ar, description_en, is_system, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
        ).run(roleKey, def.nameAr, def.nameEn, def.descriptionAr, def.descriptionEn, now, now);
        for (const perm of def.permissions) {
          await db.prepare('INSERT OR IGNORE INTO authority_role_permissions (role_key, permission_key) VALUES (?, ?)')
            .run(roleKey, perm);
        }
      }

      const report: SeedReport = { createdAccounts: [], createdBadges: [], linkedUnlinked: [] };
      const newCredentials: Array<{ phone: string; password: string; roleKey: string }> = [];

      for (const seed of SEED_ACCOUNTS) {
        const existing = await db.prepare('SELECT id, user_id FROM authority_accounts WHERE phone_e164 = ?')
          .get(seed.phoneE164) as { id: string; user_id: string | null } | undefined;
        if (existing) {
          // Idempotent: never overwrite owner-modified credentials. Exception:
          // if the one-time credentials file is missing (e.g. first write blocked
          // by systemd sandboxing), the initial password was never delivered —
          // regenerate it (forced change on next login, sessions revoked).
          const credFile = process.env.AUTHORITY_CREDENTIALS_FILE?.trim() || '/root/thuraya-authority-credentials.txt';
          let credsMissing = false;
          try { credsMissing = !fs.existsSync(credFile); } catch { credsMissing = false; }
          if (!credsMissing) continue;
          const regen = generateInitialPassword();
          await db.prepare('UPDATE authority_accounts SET password_hash = ?, must_change_password = 1, token_version = token_version + 1, updated_at = ? WHERE id = ?')
            .run(await hashPassword(regen), now, existing.id);
          try { await db.prepare('UPDATE authority_sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL').run(now, existing.id); } catch { /* sessions table just created */ }
          newCredentials.push({ phone: seed.phoneE164, password: regen, roleKey: seed.roleKey });
          continue;
        }
        const link = await resolveUserLink(seed);
        if (!link.userId) report.linkedUnlinked.push(seed.phoneE164);
        const password = generateInitialPassword();
        const accountId = newId('aua');
        await db.prepare(
          `INSERT INTO authority_accounts (id, user_id, phone_e164, display_name, title_ar, title_en, role_key, password_hash, must_change_password, status, token_version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', 1, ?, ?)`,
        ).run(accountId, link.userId, seed.phoneE164, seed.displayName, seed.titleAr, seed.titleEn, seed.roleKey,
          await hashPassword(password), now, now);
        report.createdAccounts.push(seed.phoneE164);
        newCredentials.push({ phone: seed.phoneE164, password, roleKey: seed.roleKey });
      }

      // Golden auto-badges (only when linked; never overwrite later edits).
      for (const seed of SEED_ACCOUNTS) {
        const account = await db.prepare('SELECT id, user_id, role_key FROM authority_accounts WHERE phone_e164 = ?')
          .get(seed.phoneE164) as { id: string; user_id: string | null; role_key: string } | undefined;
        if (!account?.user_id) continue;
        const defaults = BADGE_DEFAULTS[seed.roleKey];
        if (!defaults) continue;
        const badgeExists = await db.prepare('SELECT id FROM verified_badges WHERE user_id = ?').get(account.user_id);
        if (badgeExists) continue;
        await db.prepare(
          `INSERT INTO verified_badges (id, user_id, badge_type, label_ar, label_en, description_ar, description_en, color_hex, icon_key, status, granted_by_authority_id, granted_at, updated_at, version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, 1)`,
        ).run(newId('bdg'), account.user_id, defaults.badgeType, defaults.labelAr, defaults.labelEn,
          defaults.descriptionAr, defaults.descriptionEn, defaults.colorHex, defaults.iconKey, account.id, now, now);
        report.createdBadges.push(defaults.badgeType);
      }

      if (newCredentials.length) {
        const written = await writeCredentialsFile(newCredentials);
        if (!written) console.error('[authority] WARNING: initial credentials file could NOT be written — check AUTHORITY_CREDENTIALS_FILE path/permissions (initial passwords regenerated next boot)');
      }
      return report;
    })().catch((err) => { ensurePromise = null; throw err; });
  }
  return ensurePromise;
}
