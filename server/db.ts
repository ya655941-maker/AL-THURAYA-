import { Pool, type PoolClient, type QueryResultRow } from 'pg';
import { types } from 'pg';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { postgresSql } from './sql.ts';
import { DATA_DIR, localDb, prepareLocalTransaction } from './sqlite-db.ts';

types.setTypeParser(20, (value) => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : value;
});

// Free self-contained mode is the default: no external account is needed.
// Configuring DATABASE_URL keeps the existing Supabase PostgreSQL + private
// storage path unchanged.
const databaseUrl = process.env.DATABASE_URL?.trim();
export { DATA_DIR } from './sqlite-db.ts';
export const isLocalMode = !databaseUrl;
export const storageMode: 'local' | 'supabase' = isLocalMode ? 'local' : 'supabase';

const parsedDatabaseUrl = databaseUrl ? new URL(databaseUrl) : null;
if (parsedDatabaseUrl && !['postgres:', 'postgresql:'].includes(parsedDatabaseUrl.protocol)) {
  throw new Error('DATABASE_URL must use the PostgreSQL protocol.');
}

const supabaseUrl = process.env.SUPABASE_URL?.trim();
const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
if (!isLocalMode && (!supabaseUrl || !supabaseServiceRoleKey)) {
  throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for private attachment storage when DATABASE_URL is configured.');
}

const parsedSupabaseUrl = supabaseUrl ? new URL(supabaseUrl) : null;
if (parsedSupabaseUrl) {
  const isLocalTestEndpoint = process.env.NODE_ENV === 'test' &&
    parsedSupabaseUrl.protocol === 'http:' &&
    ['localhost', '127.0.0.1'].includes(parsedSupabaseUrl.hostname);
  if (!isLocalTestEndpoint && (parsedSupabaseUrl.protocol !== 'https:' || !parsedSupabaseUrl.hostname.endsWith('.supabase.co'))) {
    throw new Error('SUPABASE_URL must be an HTTPS Supabase project URL.');
  }
}

export const ATTACHMENTS_BUCKET = process.env.SUPABASE_ATTACHMENTS_BUCKET?.trim() || 'thuraya-attachments';
const poolMax = Number(process.env.DB_POOL_MAX || 10);
if (!Number.isInteger(poolMax) || poolMax < 1 || poolMax > 50) {
  throw new Error('DB_POOL_MAX must be an integer between 1 and 50.');
}
const databaseSsl = process.env.DATABASE_SSL?.trim().toLowerCase() !== 'false';
if (process.env.NODE_ENV === 'production' && !databaseSsl) {
  throw new Error('DATABASE_SSL=false is not allowed in production.');
}

const pool: Pool | null = parsedDatabaseUrl
  ? new Pool({
      connectionString: databaseUrl,
      ssl: databaseSsl ? { rejectUnauthorized: true } : false,
      max: poolMax,
      connectionTimeoutMillis: 10_000,
      idleTimeoutMillis: 30_000,
      application_name: 'al-thuraya-server',
    })
  : null;

let storageClient: SupabaseClient | null = null;
export function getStorageClient(): SupabaseClient {
  if (isLocalMode || !supabaseUrl || !supabaseServiceRoleKey) {
    throw new Error('Supabase storage is disabled in local mode.');
  }
  if (!storageClient) {
    storageClient = createClient(supabaseUrl, supabaseServiceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });
  }
  return storageClient;
}

// Local deployments generate and keep a stable 256-bit signing secret on disk so
// the app can be published without any paid account or manual secret setup.
export function ensureLocalSessionSecret(): void {
  if (!isLocalMode || (process.env.SESSION_SECRET?.trim().length || 0) >= 32) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const secretPath = path.join(DATA_DIR, '.session_secret');
    let secret = fs.existsSync(secretPath) ? fs.readFileSync(secretPath, 'utf8').trim() : '';
    if (secret.length < 32) {
      secret = crypto.randomBytes(48).toString('base64url');
      fs.writeFileSync(secretPath, secret, { mode: 0o600 });
    }
    process.env.SESSION_SECRET = secret;
  } catch (error) {
    console.error('Local session secret setup failed:', error instanceof Error ? error.message : 'unknown error');
  }
}

type QueryExecutor = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;
type RunResult = { changes: number; lastInsertRowid: null };
type PreparedStatement = {
  get: <T extends QueryResultRow = Record<string, unknown>>( ...params: unknown[]) => Promise<T | undefined>;
  all: <T extends QueryResultRow = Record<string, unknown>>( ...params: unknown[]) => Promise<T[]>;
  run: (...params: unknown[]) => Promise<RunResult>;
};

function prepareOn(executor: QueryExecutor, sql: string): PreparedStatement {
  const query = postgresSql(sql);
  return {
    async get<T extends QueryResultRow = Record<string, unknown>>(...params: unknown[]): Promise<T | undefined> {
      const result = await executor.query<T>(query, params);
      return result.rows[0];
    },
    async all<T extends QueryResultRow = Record<string, unknown>>(...params: unknown[]): Promise<T[]> {
      const result = await executor.query<T>(query, params);
      return result.rows;
    },
    async run(...params: unknown[]): Promise<RunResult> {
      const result = await executor.query(query, params);
      return { changes: result.rowCount ?? 0, lastInsertRowid: null };
    },
  };
}

export const db = {
  prepare(sql: string): PreparedStatement {
    return isLocalMode ? localDb.prepare(sql) : prepareOn(pool!, sql);
  },
  async query(sql: string, params: unknown[] = []) {
    if (isLocalMode) return localDb.query(sql, params);
    return pool!.query(postgresSql(sql), params);
  },
  async transaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T> {
    if (isLocalMode) {
      return localDb.transaction(async (client) => callback(client as unknown as PoolClient));
    }
    const client = await pool!.connect();
    try {
      await client.query('BEGIN');
      const result = await callback(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  },
  async healthCheck(): Promise<void> {
    if (isLocalMode) {
      await localDb.healthCheck();
      return;
    }
    const requiredTables = [
      'users', 'otp_challenges', 'email_challenges', 'sessions', 'chats', 'chat_members',
      'messages', 'message_receipts', 'message_hidden_for', 'calls', 'statuses', 'status_views',
      'blocks', 'reports', 'audit_logs', 'server_metrics', 'push_tokens',
    ];
    const result = await pool!.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
      [requiredTables]
    );
    const actualTables = new Set(result.rows.map((row) => row.table_name));
    const missingTables = requiredTables.filter((table) => !actualTables.has(table));
    if (missingTables.length > 0) {
      throw new Error(`Supabase schema is missing tables: ${missingTables.join(', ')}`);
    }
  },
  async close(): Promise<void> {
    if (isLocalMode) {
      await localDb.close();
      return;
    }
    await pool!.end();
  },
};

export function prepareTransaction(client: PoolClient, sql: string): PreparedStatement {
  if (isLocalMode) {
    return prepareLocalTransaction(client as unknown as Parameters<typeof prepareLocalTransaction>[0], sql);
  }
  return prepareOn(client, sql);
}

export const SAFE_USER_COLUMNS = `
  id, phone, google_uid, google_email, display_name, bio, avatar_url, role, is_banned,
  two_fa_enabled, totp_enabled, pin_last_verified_at, recovery_email, recovery_email_verified,
  public_key_jwk, privacy_avatar, privacy_status, privacy_last_seen, privacy_groups,
  notif_messages, notif_calls, notif_statuses, notif_groups, privacy_online,
  read_receipts_enabled, typing_visibility, voice_indicator_enabled,
  language, theme, last_seen_at, created_at
`;

export async function logAudit(userId: string | null, event: string, detail = '', ip = ''): Promise<void> {
  try {
    await db
      .prepare('INSERT INTO audit_logs (id, user_id, event, detail, ip, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(crypto.randomUUID(), userId, event, detail, ip, Date.now());
  } catch (error) {
    console.error('Audit log write failed:', error);
  }
}

export async function isBlockedBetween(userA: string, userB: string): Promise<boolean> {
  const row = await db
    .prepare(
      'SELECT 1 AS found FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?) LIMIT 1'
    )
    .get(userA, userB, userB, userA);
  return Boolean(row);
}

export async function hasSharedChat(userA: string, userB: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS found FROM chat_members a
       JOIN chat_members b ON a.chat_id = b.chat_id
       WHERE a.user_id = ? AND b.user_id = ? LIMIT 1`
    )
    .get(userA, userB);
  return Boolean(row);
}

const BACKUP_TABLES = [
  'users',
  'chats',
  'chat_members',
  'messages',
  'message_receipts',
  'calls',
  'statuses',
  'status_views',
  'blocks',
  'reports',
] as const;

export async function createDbBackupSnapshot() {
  const tables: Record<string, Array<Record<string, unknown>>> = {};
  for (const table of BACKUP_TABLES) {
    tables[table] = await db.prepare(`SELECT * FROM ${table}`).all();
  }
  return {
    version: 1,
    app: 'AL THURAYA',
    exportedAt: Date.now(),
    tables,
  };
}

export async function restoreDbBackupSnapshot(snapshot: {
  version?: number;
  tables?: Record<string, Array<Record<string, unknown>>>;
}) {
  if (!snapshot || snapshot.version !== 1 || !snapshot.tables || typeof snapshot.tables !== 'object') {
    throw new Error('Invalid backup snapshot format');
  }
  await db.transaction(async (client) => {
    for (const table of [...BACKUP_TABLES].reverse()) {
      await prepareTransaction(client, `DELETE FROM ${table}`).run();
    }
    for (const table of BACKUP_TABLES) {
      const rows = snapshot.tables?.[table];
      if (!Array.isArray(rows) || rows.length === 0) continue;
      for (const row of rows) {
        const cols = Object.keys(row).filter((column) => /^[a-zA-Z0-9_]+$/.test(column));
        if (cols.length === 0) continue;
        const placeholders = cols.map(() => '?').join(', ');
        const values = cols.map((column) => row[column]);
        await prepareTransaction(
          client,
          `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`
        ).run(...values);
      }
    }
  });
}
