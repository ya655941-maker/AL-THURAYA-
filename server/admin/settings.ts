import { db } from '../db.ts';
import { ensureAdminSchema } from './schema.ts';

/**
 * DB-backed application settings that are genuinely wired into runtime
 * behavior. Every key here is enforced by backend code (not UI-only):
 * - registration_enabled: blocks NEW account creation in request-otp.
 * - sms_fallback_enabled: multi-device SMS routing on/off.
 * - upload_max_mb: post-upload size enforcement.
 */
export const SETTING_KEYS = ['registration_enabled', 'sms_fallback_enabled', 'upload_max_mb', 'new_account_upload_restrict_hours', 'media_retention_days'] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];

const DEFAULTS: Record<SettingKey, unknown> = {
  registration_enabled: true,
  sms_fallback_enabled: true,
  upload_max_mb: 25,
  new_account_upload_restrict_hours: 0,
  media_retention_days: 7,
};

export async function getAppSetting<T>(key: SettingKey, fallback?: T): Promise<T> {
  await ensureAdminSchema();
  const row = await db.prepare('SELECT value_json FROM app_settings WHERE key = ?').get(key) as
    | { value_json: string } | undefined;
  if (!row) return (fallback !== undefined ? fallback : DEFAULTS[key]) as T;
  try {
    return JSON.parse(row.value_json) as T;
  } catch {
    return (fallback !== undefined ? fallback : DEFAULTS[key]) as T;
  }
}

export async function setAppSetting(key: SettingKey, value: unknown, updatedBy: string | null): Promise<void> {
  await ensureAdminSchema();
  await db.prepare(
    `INSERT INTO app_settings (key, value_json, updated_by, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(value), updatedBy, Date.now());
}

export async function getAllSettings(): Promise<Record<SettingKey, unknown>> {
  const out = {} as Record<SettingKey, unknown>;
  for (const key of SETTING_KEYS) out[key] = await getAppSetting(key);
  return out;
}
