import { db } from '../db.ts';

/**
 * Additive admin schema for the Enterprise Control Center.
 * Existing tables are never dropped or altered destructively; only new
 * tables and nullable columns are added (versioned, reversible).
 */

export interface PermissionDef { key: string; labelAr: string; labelEn: string }

export const PERMISSION_CATALOG: PermissionDef[] = [
  { key: 'dashboard:view', labelAr: 'عرض لوحة المعلومات', labelEn: 'View dashboard' },
  { key: 'users:view', labelAr: 'عرض المستخدمين', labelEn: 'View users' },
  { key: 'users:manage', labelAr: 'إدارة المستخدمين (حظر/إلغاء/ملاحظات)', labelEn: 'Manage users (ban/unban/notes)' },
  { key: 'users:view_phone', labelAr: 'إظهار أرقام الهواتف كاملة', labelEn: 'Reveal full phone numbers' },
  { key: 'reports:view', labelAr: 'عرض التقارير', labelEn: 'View reports' },
  { key: 'reports:manage', labelAr: 'معالجة التقارير واتخاذ القرار', labelEn: 'Manage reports' },
  { key: 'conversations:view', labelAr: 'عرض بيانات المحادثات', labelEn: 'View conversation metadata' },
  { key: 'conversations:view_content', labelAr: 'عرض محتوى الرسائل (مدقّق)', labelEn: 'View message content (audited)' },
  { key: 'sms:view', labelAr: 'عرض أجهزة SMS', labelEn: 'View SMS devices' },
  { key: 'sms:manage', labelAr: 'إدارة أجهزة SMS', labelEn: 'Manage SMS devices' },
  { key: 'sms:logs', labelAr: 'عرض سجلات SMS', labelEn: 'View SMS logs' },
  { key: 'db:view', labelAr: 'عرض حالة قاعدة البيانات', labelEn: 'View database status' },
  { key: 'db:backup', labelAr: 'إنشاء وتنزيل النسخ الاحتياطية', labelEn: 'Create/download backups' },
  { key: 'db:restore', labelAr: 'استعادة قاعدة البيانات', labelEn: 'Restore database' },
  { key: 'media:view', labelAr: 'عرض الوسائط', labelEn: 'View media' },
  { key: 'media:delete', labelAr: 'حذف الوسائط اليتيمة', labelEn: 'Delete orphan media' },
  { key: 'health:view', labelAr: 'عرض صحة النظام', labelEn: 'View system health' },
  { key: 'settings:manage', labelAr: 'إدارة إعدادات التطبيق', labelEn: 'Manage app settings' },
  { key: 'admins:manage', labelAr: 'إدارة حسابات الإدارة', labelEn: 'Manage admin accounts' },
  { key: 'rbac:manage', labelAr: 'إدارة الأدوار والصلاحيات', labelEn: 'Manage roles & permissions' },
  { key: 'audit:view', labelAr: 'عرض سجل التدقيق', labelEn: 'View audit log' },
];

export const SYSTEM_ROLES: Record<string, { name: string; description: string; permissions: string[] }> = {
  super_admin: {
    name: 'Super Admin',
    description: 'Complete authority over the control center',
    permissions: ['*'],
  },
  user_manager: {
    name: 'User Manager',
    description: 'User directory, moderation and account restrictions',
    permissions: ['dashboard:view', 'users:view', 'users:manage', 'users:view_phone', 'reports:view'],
  },
  moderator: {
    name: 'Moderator',
    description: 'Reports workflow and conversation metadata',
    permissions: ['dashboard:view', 'users:view', 'reports:view', 'reports:manage', 'conversations:view'],
  },
  sms_manager: {
    name: 'SMS Gateway Manager',
    description: 'TextBee devices, routing and SMS logs',
    permissions: ['dashboard:view', 'sms:view', 'sms:manage', 'sms:logs'],
  },
  tech_admin: {
    name: 'Technical Administrator',
    description: 'Database, media, health and backups',
    permissions: ['dashboard:view', 'health:view', 'db:view', 'db:backup', 'db:restore', 'media:view', 'media:delete', 'audit:view'],
  },
  analyst: {
    name: 'Analyst (Read Only)',
    description: 'Read-only operational visibility',
    permissions: ['dashboard:view', 'users:view', 'reports:view', 'conversations:view', 'db:view', 'health:view', 'media:view', 'audit:view'],
  },
};

const DDL = [
  `CREATE TABLE IF NOT EXISTS admin_roles (
     id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT,
     permissions TEXT NOT NULL, is_system INTEGER NOT NULL DEFAULT 0,
     created_at BIGINT, updated_at BIGINT)`,
  `CREATE TABLE IF NOT EXISTS admin_users (
     id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT,
     password_hash TEXT NOT NULL, role_key TEXT NOT NULL, permissions TEXT NOT NULL DEFAULT '[]',
     is_active INTEGER NOT NULL DEFAULT 1, must_change_password INTEGER NOT NULL DEFAULT 0,
     failed_attempts INTEGER NOT NULL DEFAULT 0, locked_until BIGINT,
     last_login_at BIGINT, last_login_ip TEXT, created_by TEXT,
     created_at BIGINT, updated_at BIGINT)`,
  `CREATE TABLE IF NOT EXISTS admin_sessions (
     id TEXT PRIMARY KEY, admin_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
     expires_at BIGINT NOT NULL, created_at BIGINT, ip TEXT, user_agent TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_admin_sessions_admin ON admin_sessions(admin_id)`,
  `CREATE TABLE IF NOT EXISTS admin_audit_logs (
     id TEXT PRIMARY KEY, admin_id TEXT, admin_username TEXT, role_key TEXT,
     action TEXT NOT NULL, target_type TEXT, target_id TEXT, result TEXT,
     metadata_json TEXT, ip TEXT, created_at BIGINT)`,
  `CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit_logs(created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_admin_audit_admin ON admin_audit_logs(admin_id)`,
  `CREATE TABLE IF NOT EXISTS sms_devices (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, phone TEXT, textbee_device_id TEXT,
     api_key_encrypted TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 100,
     enabled INTEGER NOT NULL DEFAULT 1, daily_limit INTEGER NOT NULL DEFAULT 0,
     error_count INTEGER NOT NULL DEFAULT 0, last_success_at BIGINT,
     last_status TEXT, last_status_at BIGINT, last_error TEXT,
     created_by TEXT, created_at BIGINT, updated_at BIGINT)`,
  `CREATE TABLE IF NOT EXISTS sms_logs (
     id TEXT PRIMARY KEY, request_id TEXT NOT NULL, recipient TEXT NOT NULL,
     message_type TEXT NOT NULL, device_id TEXT, attempt_index INTEGER NOT NULL DEFAULT 0,
     status TEXT NOT NULL, api_status TEXT, failure_reason TEXT, created_at BIGINT)`,
  `CREATE INDEX IF NOT EXISTS idx_sms_logs_created ON sms_logs(created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_sms_logs_device ON sms_logs(device_id)`,
  `CREATE INDEX IF NOT EXISTS idx_sms_logs_recipient ON sms_logs(recipient)`,
  `CREATE TABLE IF NOT EXISTS app_settings (
     key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_by TEXT, updated_at BIGINT)`,
];

const ADDITIVE_COLUMNS: Record<string, string[]> = {
  reports: [
    'category TEXT', 'assigned_admin_id TEXT', 'resolved_by_admin_id TEXT',
    'resolution_reason TEXT', 'resolved_at BIGINT', 'updated_at BIGINT',
  ],
  users: ['admin_note TEXT'],
  sms_devices: ['last_heartbeat_at BIGINT', 'online INTEGER'],
};

let ensurePromise: Promise<void> | null = null;

export function ensureAdminSchema(): Promise<void> {
  if (!ensurePromise) {
    ensurePromise = (async () => {
      for (const sql of DDL) await db.prepare(sql).run();
      for (const [table, cols] of Object.entries(ADDITIVE_COLUMNS)) {
        const existing = await db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        const names = new Set(existing.map((c) => c.name));
        for (const colDef of cols) {
          const colName = colDef.split(' ')[0];
          if (!names.has(colName)) {
            await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${colDef}`).run();
          }
        }
      }
      const now = Date.now();
      for (const [key, role] of Object.entries(SYSTEM_ROLES)) {
        await db.prepare(
          `INSERT OR IGNORE INTO admin_roles (id, name, description, permissions, is_system, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, ?, ?)`,
        ).run(key, role.name, role.description, JSON.stringify(role.permissions), now, now);
      }
    })().catch((err) => { ensurePromise = null; throw err; });
  }
  return ensurePromise;
}
