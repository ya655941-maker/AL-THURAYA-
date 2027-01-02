import { db } from '../db.ts';
import { ensureAdminSchema } from './schema.ts';
import { decryptSecret, encryptSecret, newId } from './util.ts';
import { getAppSetting } from './settings.ts';

/**
 * Multi-device TextBee SMS routing with conservative duplicate prevention.
 *
 * Platform facts (verified against the existing integration):
 * - The installed TextBee client calls POST {base}/gateway/send-sms with
 *   header x-api-key and body {recipients, message, deviceId?}.
 * - Success requires HTTP ok + data.success === true + data.smsBatchId.
 *   That means the gateway QUEUED the message. TextBee provides no delivery
 *   confirmation in this integration, so status stays "queued" (never
 *   presented as "delivered").
 * - A timeout / network error means the outcome is UNKNOWN: the request may
 *   or may not have reached the gateway. We NEVER blind-retry through the
 *   next device in that case (duplicate-OTP prevention).
 * - A confirmed failure (HTTP response received, success=false) DOES fall
 *   through to the next eligible device by priority.
 */

export interface SmsDeviceRow {
  id: string; name: string; phone: string | null; textbee_device_id: string | null;
  api_key_encrypted: string; priority: number; enabled: number; daily_limit: number;
  error_count: number; last_success_at: number | null; last_status: string | null;
  last_status_at: number | null; last_error: string | null;
  created_by: string | null; created_at: number; updated_at: number;
  last_heartbeat_at?: number | null; online?: number | null;
}

export type SmsAttemptStatus = 'queued' | 'failed' | 'unknown';
export interface SmsAttemptOutcome {
  status: SmsAttemptStatus;
  apiStatus?: string;
  reason?: string;
  batchId?: string;
}
export interface RoutingDevice { id: string; apiKey: string; deviceId?: string | null }
export type SmsSender = (device: RoutingDevice, recipient: string, message: string) => Promise<SmsAttemptOutcome>;

function textbeeBaseUrl(): string {
  return (process.env.TEXTBEE_BASE_URL?.trim() || 'https://api.textbee.dev/api/v1').replace(/\/+$/, '');
}

export function otpSmsMessage(code: string): string {
  return `رمز التحقق الخاص بك في تطبيق الثريا (AL THURAYA): ${code}\nصالح لمدة 5 دقائق. لا تشاركه مع أي شخص.`;
}


export interface TextbeeDeviceHealth {
  online: boolean;
  enabled: boolean;
  heartbeatAgeMs: number | null;
  lastHeartbeatAt: number | null;
}

/** A device whose TextBee heartbeat is older than this is treated as offline. */
export const HEARTBEAT_STALE_MS = 30 * 60 * 1000;

export function isHeartbeatStale(health: TextbeeDeviceHealth | null): boolean {
  return !!health && health.heartbeatAgeMs !== null && health.heartbeatAgeMs > HEARTBEAT_STALE_MS;
}

function parseHeartbeatValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? Math.trunc(value * 1000) : Math.trunc(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n < 1e11 ? Math.trunc(n * 1000) : Math.trunc(n);
    const t = Date.parse(value);
    if (Number.isFinite(t)) return t;
  }
  return null;
}

/** Pure parser for TextBee GET /gateway/devices payloads (unit-testable). */
export function parseTextbeeHealth(payload: unknown, deviceId?: string | null): TextbeeDeviceHealth | null {
  const root = (payload ?? {}) as { data?: { devices?: unknown } | unknown[]; devices?: unknown };
  // Real TextBee shape: { data: Device[] } with _id + ISO lastHeartbeat.
  const list = (Array.isArray(root.data) ? root.data
    : Array.isArray((root.data as { devices?: unknown })?.devices) ? (root.data as { devices: unknown[] }).devices
    : Array.isArray(root.devices) ? root.devices : []) as Array<Record<string, unknown>>;
  if (!list.length) return null;
  // Never report the first device as the requested device when IDs do not match.
  // An inconclusive lookup must stay null so routing can make a safe decision.
  let dev = list[0];
  if (deviceId) {
    const match = list.find((d) => String(d._id || d.id || d.deviceId || '') === deviceId);
    if (!match) return null;
    dev = match;
  }
  const enabled = dev.enabled !== false && dev.apiKeyRevoked !== true;
  const lastHeartbeatAt = parseHeartbeatValue(dev.lastHeartbeat ?? dev.last_heartbeat ?? dev.heartbeatAt ?? dev.lastSeenAt);
  const heartbeatAgeMs = lastHeartbeatAt ? Math.max(0, Date.now() - lastHeartbeatAt) : null;
  const stale = heartbeatAgeMs !== null && heartbeatAgeMs > HEARTBEAT_STALE_MS;
  return { online: enabled && !stale, enabled, heartbeatAgeMs, lastHeartbeatAt };
}

export type SmsHealthProber = (device: RoutingDevice) => Promise<TextbeeDeviceHealth | null>;

/** Live heartbeat probe (never sends a message). Null = probe inconclusive. */
export async function fetchTextbeeHealth(device: RoutingDevice): Promise<TextbeeDeviceHealth | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const resp = await fetch(`${textbeeBaseUrl()}/gateway/devices`, {
      method: 'GET',
      headers: { 'x-api-key': device.apiKey },
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) return null;
    const payload = await resp.json().catch(() => null);
    return parseTextbeeHealth(payload, device.deviceId);
  } catch {
    clearTimeout(timer);
    return null;
  }
}

async function realTextbeeSender(device: RoutingDevice, recipient: string, message: string): Promise<SmsAttemptOutcome> {
  const to = recipient.startsWith('+') ? recipient : `+${recipient.replace(/\D/g, '')}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const resp = await fetch(`${textbeeBaseUrl()}/gateway/send-sms`, {
      method: 'POST',
      headers: { 'x-api-key': device.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipients: [to],
        message,
        ...(device.deviceId ? { deviceId: device.deviceId } : {}),
      }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    const data = (await resp.json().catch(() => null)) as {
      data?: { success?: boolean; smsBatchId?: string }; message?: string;
    } | null;
    if (resp.ok && data?.data?.success === true && data?.data?.smsBatchId) {
      return { status: 'queued', apiStatus: String(resp.status), batchId: data.data.smsBatchId };
    }
    const reason = resp.status === 401
      ? 'مفتاح TextBee غير صحيح'
      : resp.status === 429
        ? 'تم تجاوز حدود خطة TextBee'
        : String(data?.message || 'استجابة غير ناجحة من TextBee').slice(0, 200);
    return { status: 'failed', apiStatus: String(resp.status), reason };
  } catch (err) {
    clearTimeout(timer);
    const name = (err as Error)?.name || 'NetworkError';
    return { status: 'unknown', reason: `network:${name}`.slice(0, 200) };
  }
}

/**
 * Pure routing core (unit-testable with a stub sender).
 * - confirmed failure -> next device (only if fallbackEnabled)
 * - unknown outcome -> STOP immediately (duplicate prevention)
 * - success -> stop
 */
export async function attemptDevicesRouting(args: {
  devices: RoutingDevice[];
  fallbackEnabled: boolean;
  send: (device: RoutingDevice) => Promise<SmsAttemptOutcome>;
  onAttempt: (device: RoutingDevice, attemptIndex: number, outcome: SmsAttemptOutcome) => Promise<void>;
}): Promise<{ outcome: 'accepted' | 'failed' | 'unknown' | 'none'; device?: RoutingDevice; lastOutcome?: SmsAttemptOutcome }> {
  let lastOutcome: SmsAttemptOutcome | undefined;
  for (let i = 0; i < args.devices.length; i++) {
    const device = args.devices[i];
    let outcome: SmsAttemptOutcome;
    try {
      outcome = await args.send(device);
    } catch (err) {
      outcome = { status: 'unknown', reason: `sender_exception:${(err as Error)?.name || 'Error'}`.slice(0, 200) };
    }
    lastOutcome = outcome;
    await args.onAttempt(device, i, outcome);
    if (outcome.status === 'queued') return { outcome: 'accepted', device, lastOutcome: outcome };
    if (outcome.status === 'unknown') return { outcome: 'unknown', device, lastOutcome: outcome };
    // confirmed failure
    if (!args.fallbackEnabled) break;
  }
  return lastOutcome ? { outcome: 'failed', lastOutcome } : { outcome: 'none' };
}

// ---------------------------------------------------------------- DB layer

export async function listSmsDeviceRows(): Promise<SmsDeviceRow[]> {
  await ensureAdminSchema();
  return db.prepare('SELECT * FROM sms_devices ORDER BY priority ASC, created_at ASC').all() as Promise<SmsDeviceRow[]>;
}

export async function getSmsDeviceRow(id: string): Promise<SmsDeviceRow | undefined> {
  await ensureAdminSchema();
  return db.prepare('SELECT * FROM sms_devices WHERE id = ?').get(id) as Promise<SmsDeviceRow | undefined>;
}

async function dailySuccessCount(deviceId: string): Promise<number> {
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const row = await db.prepare(
    "SELECT COUNT(*) AS cnt FROM sms_logs WHERE device_id = ? AND created_at >= ? AND status = 'queued'",
  ).get(deviceId, start.getTime()) as { cnt: number } | undefined;
  return Number(row?.cnt || 0);
}

export async function createSmsDevice(input: {
  name: string; phone?: string | null; textbeeDeviceId?: string | null; apiKey: string;
  priority?: number; enabled?: boolean; dailyLimit?: number; createdBy?: string | null;
}): Promise<SmsDeviceRow> {
  await ensureAdminSchema();
  const id = newId('smsdev');
  const now = Date.now();
  await db.prepare(
    `INSERT INTO sms_devices (id, name, phone, textbee_device_id, api_key_encrypted, priority, enabled, daily_limit, error_count, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
  ).run(
    id, input.name.trim(), input.phone?.trim() || null, input.textbeeDeviceId?.trim() || null,
    encryptSecret(input.apiKey.trim()), Number.isFinite(input.priority) ? Math.trunc(input.priority!) : 100,
    input.enabled === false ? 0 : 1, Number.isFinite(input.dailyLimit) ? Math.max(0, Math.trunc(input.dailyLimit!)) : 0,
    input.createdBy || null, now, now,
  );
  return (await getSmsDeviceRow(id))!;
}

export async function updateSmsDevice(id: string, patch: {
  name?: string; phone?: string | null; textbeeDeviceId?: string | null; apiKey?: string;
  priority?: number; enabled?: boolean; dailyLimit?: number;
}): Promise<SmsDeviceRow | undefined> {
  await ensureAdminSchema();
  const existing = await getSmsDeviceRow(id);
  if (!existing) return undefined;
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (patch.name !== undefined) { sets.push('name = ?'); vals.push(patch.name.trim()); }
  if (patch.phone !== undefined) { sets.push('phone = ?'); vals.push(patch.phone?.trim() || null); }
  if (patch.textbeeDeviceId !== undefined) { sets.push('textbee_device_id = ?'); vals.push(patch.textbeeDeviceId?.trim() || null); }
  if (patch.apiKey !== undefined && patch.apiKey.trim()) { sets.push('api_key_encrypted = ?'); vals.push(encryptSecret(patch.apiKey.trim())); }
  if (patch.priority !== undefined && Number.isFinite(patch.priority)) { sets.push('priority = ?'); vals.push(Math.trunc(patch.priority)); }
  if (patch.enabled !== undefined) { sets.push('enabled = ?'); vals.push(patch.enabled ? 1 : 0); }
  if (patch.dailyLimit !== undefined && Number.isFinite(patch.dailyLimit)) { sets.push('daily_limit = ?'); vals.push(Math.max(0, Math.trunc(patch.dailyLimit))); }
  if (!sets.length) return existing;
  sets.push('updated_at = ?'); vals.push(Date.now());
  vals.push(id);
  await db.prepare(`UPDATE sms_devices SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  return getSmsDeviceRow(id);
}

export async function deleteSmsDevice(id: string): Promise<boolean> {
  await ensureAdminSchema();
  const res = await db.prepare('DELETE FROM sms_devices WHERE id = ?').run(id) as { changes?: number };
  return Number(res?.changes || 0) > 0;
}

async function touchDevice(id: string, outcome: SmsAttemptOutcome): Promise<void> {
  const now = Date.now();
  if (outcome.status === 'queued') {
    await db.prepare(
      `UPDATE sms_devices SET last_success_at = ?, last_status = 'queued', last_status_at = ?, last_error = NULL, updated_at = ? WHERE id = ?`,
    ).run(now, now, now, id);
  } else {
    await db.prepare(
      `UPDATE sms_devices SET error_count = error_count + 1, last_status = ?, last_status_at = ?, last_error = ?, updated_at = ? WHERE id = ?`,
    ).run(outcome.status, now, (outcome.reason || '').slice(0, 200), now, id);
  }
}

/** Returned when DB-managed devices exist; null means "no DB devices — use legacy env path". */
export interface RoutedSmsResult {
  delivered: boolean;
  status: 'queued' | 'failed' | 'unknown' | 'no_eligible_device';
  requestId: string;
  deviceId?: string;
  error?: string;
}

export async function sendSmsOtpRouted(phone: string, code: string, sender: SmsSender = realTextbeeSender, healthProber?: SmsHealthProber): Promise<RoutedSmsResult | null> {
  await ensureAdminSchema();
  const rows = await listSmsDeviceRows();
  const enabled = rows.filter((r) => Number(r.enabled) === 1);
  if (enabled.length === 0) return null;

  const requestId = newId('smsreq');
  const message = otpSmsMessage(code);
  const routingDevices: RoutingDevice[] = [];
  for (const row of enabled) {
    if (Number(row.daily_limit) > 0 && (await dailySuccessCount(row.id)) >= Number(row.daily_limit)) {
      continue;
    }
    let apiKey: string;
    try {
      apiKey = decryptSecret(row.api_key_encrypted);
    } catch {
      await db.prepare(
        `INSERT INTO sms_logs (id, request_id, recipient, message_type, device_id, attempt_index, status, api_status, failure_reason, created_at)
         VALUES (?, ?, ?, 'otp', ?, ?, 'failed', NULL, 'credential_decrypt_failed', ?)`,
      ).run(newId('smslog'), requestId, phone, row.id, routingDevices.length, Date.now());
      await touchDevice(row.id, { status: 'failed', reason: 'credential_decrypt_failed' });
      continue;
    }
    const candidate: RoutingDevice = { id: row.id, apiKey, deviceId: row.textbee_device_id };
    // Offline skip: when TextBee reports this handset's heartbeat as stale
    // (or the device disabled/revoked), do NOT queue the OTP on a dead phone —
    // fall through to the next device. Only the real sender probes; injected
    // test senders never touch the network. An inconclusive probe (null)
    // still attempts the send, preserving the unknown-outcome stop rule.
    if (sender === realTextbeeSender) {
      const prober = healthProber || fetchTextbeeHealth;
      const health = await prober(candidate).catch(() => null);
      if (health) {
        await db.prepare('UPDATE sms_devices SET last_heartbeat_at = ?, online = ?, updated_at = ? WHERE id = ?')
          .run(health.lastHeartbeatAt, health.online ? 1 : 0, Date.now(), row.id);
        if (!health.online) {
          await db.prepare(
            `INSERT INTO sms_logs (id, request_id, recipient, message_type, device_id, attempt_index, status, api_status, failure_reason, created_at)
             VALUES (?, ?, ?, 'otp', ?, ?, 'failed', NULL, 'device_offline', ?)`,
          ).run(newId('smslog'), requestId, phone, row.id, routingDevices.length, Date.now());
          await touchDevice(row.id, { status: 'failed', reason: 'device_offline' });
          continue;
        }
      }
    }
    routingDevices.push(candidate);
  }
  if (routingDevices.length === 0) {
    return { delivered: false, status: 'no_eligible_device', requestId, error: 'لا توجد أجهزة SMS مؤهلة متاحة حالياً' };
  }

  const fallbackEnabled = Boolean(await getAppSetting('sms_fallback_enabled', true));
  const result = await attemptDevicesRouting({
    devices: routingDevices,
    fallbackEnabled,
    send: (device) => sender(device, phone, message),
    onAttempt: async (device, attemptIndex, outcome) => {
      await db.prepare(
        `INSERT INTO sms_logs (id, request_id, recipient, message_type, device_id, attempt_index, status, api_status, failure_reason, created_at)
         VALUES (?, ?, ?, 'otp', ?, ?, ?, ?, ?, ?)`,
      ).run(newId('smslog'), requestId, phone, device.id, attemptIndex, outcome.status, outcome.apiStatus || null, outcome.reason ? outcome.reason.slice(0, 200) : null, Date.now());
      await touchDevice(device.id, outcome);
    },
  });

  if (result.outcome === 'accepted') {
    return { delivered: true, status: 'queued', requestId, deviceId: result.device?.id };
  }
  if (result.outcome === 'unknown') {
    return { delivered: false, status: 'unknown', requestId, deviceId: result.device?.id, error: 'تعذر تأكيد نتيجة الإرسال؛ لن تتم إعادة المحاولة تلقائياً لمنع التكرار' };
  }
  return { delivered: false, status: 'failed', requestId, error: result.lastOutcome?.reason || 'فشل إرسال رمز التحقق عبر كل أجهزة SMS' };
}

/** Connectivity probe only — never sends a message. */
export async function testSmsDeviceConnectivity(row: SmsDeviceRow): Promise<{ reachable: boolean; statusLabel: string; httpStatus?: number; online: boolean | null; heartbeatAgeMs: number | null; lastHeartbeatAt: number | null }> {
  let apiKey: string;
  try {
    apiKey = decryptSecret(row.api_key_encrypted);
  } catch {
    await touchDevice(row.id, { status: 'failed', reason: 'credential_decrypt_failed' });
    return { reachable: false, statusLabel: 'credential_error', online: null, heartbeatAgeMs: null, lastHeartbeatAt: null };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  let label = 'unreachable';
  let httpStatus: number | undefined;
  let health: TextbeeDeviceHealth | null = null;
  try {
    const resp = await fetch(`${textbeeBaseUrl()}/gateway/devices`, {
      method: 'GET',
      headers: { 'x-api-key': apiKey },
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    httpStatus = resp.status;
    if (resp.ok) {
      label = 'api_reachable';
      const payload = await resp.json().catch(() => null);
      health = parseTextbeeHealth(payload, row.textbee_device_id);
    }
    else if (resp.status === 401 || resp.status === 403) label = 'auth_failed';
    else label = 'api_reachable_unknown_endpoint';
  } catch {
    clearTimeout(timer);
  }
  const now = Date.now();
  await db.prepare(
    `UPDATE sms_devices SET last_status = ?, last_status_at = ?, last_error = ?, updated_at = ? WHERE id = ?`,
  ).run(
    label, now,
    label === 'api_reachable' ? null : label === 'auth_failed' ? 'auth_failed' : label === 'unreachable' ? 'unreachable' : 'status_endpoint_unavailable',
    now, row.id,
  );
  if (health) {
    await db.prepare('UPDATE sms_devices SET last_heartbeat_at = ?, online = ?, updated_at = ? WHERE id = ?')
      .run(health.lastHeartbeatAt, health.online ? 1 : 0, now, row.id);
  }
  return { reachable: label === 'api_reachable' || label === 'api_reachable_unknown_endpoint', statusLabel: label, httpStatus, online: health?.online ?? null, heartbeatAgeMs: health?.heartbeatAgeMs ?? null, lastHeartbeatAt: health?.lastHeartbeatAt ?? null };
}

/** One-time migration of the legacy env single device into encrypted DB storage. */
export async function seedSmsDeviceFromEnvIfEmpty(): Promise<boolean> {
  await ensureAdminSchema();
  const count = await db.prepare('SELECT COUNT(*) AS cnt FROM sms_devices').get() as { cnt: number } | undefined;
  if (Number(count?.cnt || 0) > 0) return false;
  const apiKey = process.env.TEXTBEE_API_KEY?.trim();
  if (!apiKey) return false;
  await createSmsDevice({
    name: 'الجهاز الأساسي (من البيئة)',
    phone: null,
    textbeeDeviceId: process.env.TEXTBEE_DEVICE_ID?.trim() || null,
    apiKey,
    priority: 10,
    enabled: true,
    dailyLimit: 0,
    createdBy: 'system-seed',
  });
  return true;
}

export function apiKeyHint(encrypted: string): string {
  try {
    const plain = decryptSecret(encrypted);
    return plain.length >= 4 ? `••••${plain.slice(-4)}` : '••••';
  } catch {
    return '••••';
  }
}

export async function deviceDailyCount(deviceId: string): Promise<number> {
  return dailySuccessCount(deviceId);
}
