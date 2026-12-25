import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import initSqlJs, { type Database, type SqlJsStatic, type SqlValue } from 'sql.js';

const require = createRequire(import.meta.url);
const schemaPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'schema.sqlite.sql');
const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');

export const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.resolve(process.cwd(), 'data');
export const LOCAL_DB_PATH = process.env.SQLITE_PATH ? path.resolve(process.env.SQLITE_PATH) : path.join(DATA_DIR, 'thuraya.db');

export type SqliteStatement = {
  get: <T = Record<string, unknown>>(...params: unknown[]) => Promise<T | undefined>;
  all: <T = Record<string, unknown>>(...params: unknown[]) => Promise<T[]>;
  run: (...params: unknown[]) => Promise<{ changes: number; lastInsertRowid: null }>;
};

let sqlPromise: Promise<SqlJsStatic> | null = null;
let databasePromise: Promise<Database> | null = null;
let activeDatabase: Database | null = null;
// Serializes all statement execution and transactions so sql.js (synchronous,
// in-process) behaves like a single consistent pooled connection.
let queue: Promise<unknown> = Promise.resolve();

function withLock<T>(task: () => Promise<T> | T): Promise<T> {
  const next = queue.then(task, task);
  queue = next.then(() => undefined, () => undefined);
  return next as Promise<T>;
}

function normalizeParams(params: unknown[]): SqlValue[] {
  return params.map((value) => {
    if (value === undefined) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (value === null || typeof value === 'number' || typeof value === 'string' || value instanceof Uint8Array) return value;
    return String(value);
  });
}

function persist(): void {
  if (!activeDatabase) return;
  try {
    fs.mkdirSync(path.dirname(LOCAL_DB_PATH), { recursive: true });
    const data = activeDatabase.export();
    const tmp = `${LOCAL_DB_PATH}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, Buffer.from(data));
    fs.renameSync(tmp, LOCAL_DB_PATH);
  } catch (error) {
    console.error('Local database persist failed:', error instanceof Error ? error.message : 'unknown error');
  }
}

function statementOn(database: Database, sql: string, onRun?: () => void): SqliteStatement {
  return {
    async get<T = Record<string, unknown>>(...params: unknown[]): Promise<T | undefined> {
      const statement = database.prepare(sql);
      try {
        statement.bind(normalizeParams(params) as never);
        if (!statement.step()) return undefined;
        return statement.getAsObject() as T;
      } finally {
        statement.free();
      }
    },
    async all<T = Record<string, unknown>>(...params: unknown[]): Promise<T[]> {
      const statement = database.prepare(sql);
      const rows: T[] = [];
      try {
        statement.bind(normalizeParams(params) as never);
        while (statement.step()) rows.push(statement.getAsObject() as T);
        return rows;
      } finally {
        statement.free();
      }
    },
    async run(...params: unknown[]): Promise<{ changes: number; lastInsertRowid: null }> {
      const statement = database.prepare(sql);
      try {
        statement.bind(normalizeParams(params) as never);
        statement.step();
      } finally {
        statement.free();
      }
      onRun?.();
      return { changes: database.getRowsModified(), lastInsertRowid: null };
    },
  };
}

function isWriteSql(sql: string): boolean {
  return /^\s*(insert|update|delete|replace|create|drop|alter|begin|commit|rollback)/i.test(sql);
}

async function ensureDatabase(): Promise<Database> {
  if (!databasePromise) {
    databasePromise = (async () => {
      sqlPromise ??= initSqlJs({ locateFile: () => wasmPath });
      const SQL = await sqlPromise;
      fs.mkdirSync(path.dirname(LOCAL_DB_PATH), { recursive: true });
      const database = fs.existsSync(LOCAL_DB_PATH) && fs.statSync(LOCAL_DB_PATH).size > 0
        ? new SQL.Database(fs.readFileSync(LOCAL_DB_PATH))
        : new SQL.Database();
      database.run('PRAGMA foreign_keys = ON');
      database.run(fs.readFileSync(schemaPath, 'utf8'));
      activeDatabase = database;
      persist();
      return database;
    })().catch((error) => {
      databasePromise = null;
      throw error;
    });
  }
  return databasePromise;
}

export const localDb = {
  prepare(sql: string): SqliteStatement {
    const isWrite = isWriteSql(sql);
    return {
      get: <T = Record<string, unknown>>(...params: unknown[]) =>
        withLock(async () => statementOn(await ensureDatabase(), sql).get<T>(...params)),
      all: <T = Record<string, unknown>>(...params: unknown[]) =>
        withLock(async () => statementOn(await ensureDatabase(), sql).all<T>(...params)),
      run: (...params: unknown[]) =>
        withLock(async () => {
          const database = await ensureDatabase();
          const result = await statementOn(database, sql, isWrite ? persist : undefined).run(...params);
          return result;
        }),
    };
  },
  async query(sql: string, params: unknown[] = []) {
    return withLock(async () => {
      const database = await ensureDatabase();
      const rows = await statementOn(database, sql).all(sql.toLowerCase().includes('returning') ? ...params : ...params);
      return { rows, rowCount: rows.length };
    });
  },
  async transaction<T>(callback: (client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }> }) => Promise<T>): Promise<T> {
    return withLock(async () => {
      const database = await ensureDatabase();
      database.run('BEGIN IMMEDIATE');
      const client = {
        async query(sql: string, params: unknown[] = []) {
          if (sql.trim().endsWith(';') === false && /^\s*(insert|update|delete)/i.test(sql)) {
            const statement = database.prepare(sql);
            try {
              statement.bind(normalizeParams(params) as never);
              statement.step();
            } finally {
              statement.free();
            }
            return { rows: [], rowCount: database.getRowsModified() };
          }
          const result = database.exec(sql);
          return { rows: result[0]?.values ?? [], rowCount: database.getRowsModified() };
        },
      };
      try {
        const result = await callback(client);
        database.run('COMMIT');
        persist();
        return result;
      } catch (error) {
        database.run('ROLLBACK');
        throw error;
      }
    });
  },
  async healthCheck(): Promise<void> {
    const requiredTables = [
      'users', 'otp_challenges', 'email_challenges', 'sessions', 'chats', 'chat_members',
      'messages', 'message_receipts', 'message_hidden_for', 'calls', 'statuses', 'status_views',
      'blocks', 'reports', 'audit_logs', 'server_metrics',
    ];
    const rows = await this.query(`SELECT name FROM sqlite_master WHERE type = 'table'`);
    const actualTables = new Set(rows.rows.map((row) => String((row as { name?: unknown }).name || '')));
    const missingTables = requiredTables.filter((table) => !actualTables.has(table));
    if (missingTables.length > 0) {
      throw new Error(`Local database schema is missing tables: ${missingTables.join(', ')}`);
    }
  },
  async close(): Promise<void> {
    await withLock(() => {
      activeDatabase?.close();
      activeDatabase = null;
      databasePromise = null;
    });
  },
};

export function prepareLocalTransaction(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }> },
  sql: string
): SqliteStatement {
  // Transaction callbacks only use INSERT/DELETE/SELECT statements generated by restore/chat creation.
  return {
    async get<T = Record<string, unknown>>(...params: unknown[]): Promise<T | undefined> {
      const result = await client.query(sql, params);
      return result.rows[0] as T | undefined;
    },
    async all<T = Record<string, unknown>>(...params: unknown[]): Promise<T[]> {
      const result = await client.query(sql, params);
      return result.rows as T[];
    },
    async run(...params: unknown[]) {
      const result = await client.query(sql, params);
      return { changes: result.rowCount, lastInsertRowid: null };
    },
  };
}
