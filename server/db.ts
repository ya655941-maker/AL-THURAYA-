import { createClient, type Client, type InValue, type ResultSet, type Transaction } from '@libsql/client';
import crypto from 'node:crypto';

const databaseUrl = process.env.TURSO_DATABASE_URL?.trim();
const authToken = process.env.TURSO_AUTH_TOKEN?.trim();
if (!databaseUrl) {
  throw new Error('TURSO_DATABASE_URL is required.');
}

const isLocalDatabase = databaseUrl.startsWith('file:');
if (!/^(libsql|https):\/\//i.test(databaseUrl) && !(isLocalDatabase && process.env.NODE_ENV !== 'production')) {
  throw new Error('TURSO_DATABASE_URL must use libsql://, https://, or a local file: URL outside production.');
}
if (!isLocalDatabase && !authToken) {
  throw new Error('TURSO_AUTH_TOKEN is required for a remote Turso database.');
}

const b2KeyId = process.env.B2_KEY_ID?.trim();
const b2ApplicationKey = process.env.B2_APPLICATION_KEY?.trim();
const b2Bucket = process.env.B2_BUCKET?.trim();
const b2Region = process.env.B2_REGION?.trim();
const b2Endpoint = process.env.B2_ENDPOINT?.trim();
if (!b2KeyId || !b2ApplicationKey || !b2Bucket || !b2Region || !b2Endpoint) {
  throw new Error('B2_KEY_ID, B2_APPLICATION_KEY, B2_BUCKET, B2_REGION, and B2_ENDPOINT are required.');
}

let parsedB2Endpoint: URL;
try {
  parsedB2Endpoint = new URL(b2Endpoint);
} catch {
  throw new Error('B2_ENDPOINT must be a valid HTTPS Backblaze B2 S3 endpoint.');
}
const isLocalTestEndpoint = process.env.NODE_ENV === 'test' &&
  parsedB2Endpoint.protocol === 'http:' &&
  ['localhost', '127.0.0.1'].includes(parsedB2Endpoint.hostname);
if ((!isLocalTestEndpoint && parsedB2Endpoint.protocol !== 'https:') ||
    (!isLocalTestEndpoint && !parsedB2Endpoint.hostname.endsWith('.backblazeb2.com')) ||
    parsedB2Endpoint.username !== '' ||
    parsedB2Endpoint.password !== '' ||
    parsedB2Endpoint.pathname !== '/' ||
    parsedB2Endpoint.search !== '' ||
    parsedB2Endpoint.hash !== '') {
  throw new Error('B2_ENDPOINT must be an HTTPS Backblaze B2 S3 endpoint.');
}
if (!/^[a-z0-9-]+$/i.test(b2Region)) {
  throw new Error('B2_REGION must be a valid Backblaze region name.');
}

const clientConfig = {
  url: databaseUrl,
  ...(authToken ? { authToken } : {}),
};
const client = createClient(clientConfig);

type QueryExecutor = Pick<Client, 'execute'> | Pick<Transaction, 'execute'>;
type RunResult = { changes: number; lastInsertRowid: bigint | null };
type PreparedStatement = {
  get: <T extends Record<string, unknown> = Record<string, unknown>>(...params: unknown[]) => Promise<T | undefined>;
  all: <T extends Record<string, unknown> = Record<string, unknown>>(...params: unknown[]) => Promise<T[]>;
  run: (...params: unknown[]) => Promise<RunResult>;
};

function toSqlValue(value: unknown): InValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    typeof value === 'boolean' ||
    value instanceof Uint8Array ||
    value instanceof Date
  ) {
    return value;
  }
  throw new TypeError('Unsupported value passed to a libSQL query.');
}

function queryArgs(params: unknown[]): InValue[] {
  return params.map(toSqlValue);
}

function prepareOn(executor: QueryExecutor, sql: string): PreparedStatement {
  return {
    async get<T extends Record<string, unknown> = Record<string, unknown>>(...params: unknown[]): Promise<T | undefined> {
      const result = await executor.execute({ sql, args: queryArgs(params) });
      return result.rows[0] as unknown as T | undefined;
    },
    async all<T extends Record<string, unknown> = Record<string, unknown>>(...params: unknown[]): Promise<T[]> {
      const result = await executor.execute({ sql, args: queryArgs(params) });
      return result.rows as unknown as T[];
    },
    async run(...params: unknown[]): Promise<RunResult> {
      const result = await executor.execute({ sql, args: queryArgs(params) });
      return {
        changes: result.rowsAffected,
        lastInsertRowid: result.lastInsertRowid ?? null,
      };
    },
  };
}

export const db = {
  prepare(sql: string): PreparedStatement {
    return prepareOn(client, sql);
  },
  async query(sql: string, params: unknown[] = []): Promise<ResultSet> {
    return client.execute({ sql, args: queryArgs(params) });
  },
  async transaction<T>(callback: (transaction: Transaction) => Promise<T>): Promise<T> {
    const transaction = await client.transaction('write');
    try {
      const result = await callback(transaction);
      await transaction.commit();
      return result;
    } catch (error) {
      try {
        await transaction.rollback();
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Database transaction failed and rollback could not complete.');
      }
      throw error;
    }
  },
  async healthCheck(): Promise<void> {
    const requiredTables = [
      'users', 'otp_challenges', 'email_challenges', 'sessions', 'chats', 'chat_members',
      'messages', 'message_receipts', 'message_hidden_for', 'calls', 'statuses', 'status_views',
      'blocks', 'reports', 'audit_logs', 'server_metrics',
    ];
    const result = await client.execute(
      `SELECT name AS table_name FROM sqlite_master
       WHERE type = 'table' AND name IN (${requiredTables.map(() => '?').join(', ')})`,
      queryArgs(requiredTables),
    );
    const actualTables = new Set(result.rows.map((row) => String(row.table_name)));
    const missingTables = requiredTables.filter((table) => !actualTables.has(table));
    if (missingTables.length > 0) {
      throw new Error(`Turso schema is missing tables: ${missingTables.join(', ')}`);
    }
  },
  async close(): Promise<void> {
    client.close();
  },
};

export function prepareTransaction(transaction: Transaction, sql: string): PreparedStatement {
  return prepareOn(transaction, sql);
}

export const SAFE_USER_COLUMNS = `
  id, phone, google_uid, google_email, display_name, bio, avatar_url, role, is_banned,
  two_fa_enabled, totp_enabled, pin_last_verified_at, recovery_email, recovery_email_verified,
  public_key_jwk, privacy_avatar, privacy_status, privacy_last_seen, privacy_groups,
  notif_messages, notif_calls, notif_statuses, language, theme, last_seen_at, created_at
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
  await db.transaction(async (transaction) => {
    for (const table of [...BACKUP_TABLES].reverse()) {
      await prepareTransaction(transaction, `DELETE FROM ${table}`).run();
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
          transaction,
          `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`
        ).run(...values);
      }
    }
  });
}
