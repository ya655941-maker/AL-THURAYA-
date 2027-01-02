import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import initSqlJs, { type Database, type SqlValue } from 'sql.js';

const require = createRequire(import.meta.url);
const schemaPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'schema.sqlite.sql');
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

type LocalClient = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>;
};

let databasePromise: Promise<Database> | null = null;
let activeDatabase: Database | null = null;
// Serializes statement execution and transactions because sql.js is an
// in-process synchronous engine that must behave like one pooled connection.
let queue: Promise<unknown> = Promise.resolve();

function withLock<T>(task: () => Promise<T> | T): Promise<T> {
  const run = queue.then(task, task);
  queue = run.then(() => undefined, () => undefined);
  return run;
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
    const tmp = `${LOCAL_DB_PATH}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, Buffer.from(activeDatabase.export()));
    fs.renameSync(tmp, LOCAL_DB_PATH);
  } catch (error) {
    console.error('Local database persist failed:', error instanceof Error ? error.message : 'unknown error');
  }
}

function directStatement(database: Database, sql: string, isWrite: boolean): SqliteStatement {
  return {
    async get<T = Record<string, unknown>>(...params: unknown[]): Promise<T | undefined> {
      const statement = database.prepare(sql);
      try {
        statement.bind(normalizeParams(params) as never);
        return statement.step() ? (statement.getAsObject() as T) : undefined;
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
      if (isWrite) database.run('COMMIT; BEGIN IMMEDIATE');
      return { changes: database.getRowsModified(), lastInsertRowid: null };
    },
  };
}

function isWriteSql(sql: string): boolean {
  return /^\s*(insert|update|delete|replace)/i.test(sql);
}

function isRowSql(sql: string): boolean {
  return /^\s*(select|with|pragma)/i.test(sql);
}

async function ensureDatabase(): Promise<Database> {
  if (!databasePromise) {
    databasePromise = (async () => {
      const SQL = await initSqlJs({ locateFile: () => wasmPath });
      fs.mkdirSync(path.dirname(LOCAL_DB_PATH), { recursive: true });
      const database = fs.existsSync(LOCAL_DB_PATH) && fs.statSync(LOCAL_DB_PATH).size > 0
        ? new SQL.Database(fs.readFileSync(LOCAL_DB_PATH))
        : new SQL.Database();
      database.run('PRAGMA foreign_keys = ON');
      database.run(fs.readFileSync(schemaPath, 'utf8'));
      try {
        const colsResult = database.exec('PRAGMA table_info(otp_challenges)');
        const existingCols = new Set(((colsResult[0]?.values || []) as unknown[][]).map((row) => String(row[1])));
        if (!existingCols.has('ip')) database.run('ALTER TABLE otp_challenges ADD COLUMN ip TEXT');
        if (!existingCols.has('device_id')) database.run('ALTER TABLE otp_challenges ADD COLUMN device_id TEXT');
      } catch {
        // Best-effort column migration; fresh databases already have the columns.
      }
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

// Every standalone write uses an explicit transaction so the exported file is
// written only after a committed mutation, without leaving a savepoint open.
async function runInAutoTransaction(sql: string, params: unknown[]): Promise<{ changes: number; lastInsertRowid: null }> {
  return withLock(async () => {
    const database = await ensureDatabase();
    database.run('BEGIN IMMEDIATE');
    try {
      const result = await directStatement(database, sql, false).run(...params);
      database.run('COMMIT');
      persist();
      return result;
    } catch (error) {
      database.run('ROLLBACK');
      throw error;
    }
  });
}

export const localDb = {
  prepare(sql: string): SqliteStatement {
    const write = isWriteSql(sql);
    return {
      get: <T = Record<string, unknown>>(...params: unknown[]) =>
        withLock(async () => directStatement(await ensureDatabase(), sql, false).get<T>(...params)),
      all: <T = Record<string, unknown>>(...params: unknown[]) =>
        withLock(async () => directStatement(await ensureDatabase(), sql, false).all<T>(...params)),
      run: (...params: unknown[]) => {
        if (write) return runInAutoTransaction(sql, params);
        return withLock(async () => directStatement(await ensureDatabase(), sql, false).run(...params));
      },
    };
  },
  async query(sql: string, params: unknown[] = []) {
    return withLock(async () => {
      const database = await ensureDatabase();
      if (isRowSql(sql)) {
        const rows = await directStatement(database, sql, false).all(...params);
        return { rows, rowCount: rows.length };
      }
      return executeClientQuery(database, sql, params);
    });
  },
  async transaction<T>(callback: (client: LocalClient) => Promise<T>): Promise<T> {
    return withLock(async () => {
      const database = await ensureDatabase();
      database.run('BEGIN IMMEDIATE');
      try {
        const result = await callback({
          query: (sql, params = []) => executeClientQuery(database, sql, params),
        });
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
    const rows = await localDb.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all<{ name: string }>();
    const actualTables = new Set(rows.map((row) => String(row.name || '')));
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

async function executeClientQuery(
  database: Database,
  sql: string,
  params: unknown[]
): Promise<{ rows: unknown[]; rowCount: number }> {
  if (isRowSql(sql)) {
    const rows = await directStatement(database, sql, false).all(...params);
    return { rows, rowCount: rows.length };
  }
  if (isWriteSql(sql)) {
    const result = await directStatement(database, sql, false).run(...params);
    return { rows: [], rowCount: result.changes };
  }
  database.run(sql);
  return { rows: [], rowCount: database.getRowsModified() };
}

export function prepareLocalTransaction(client: LocalClient, sql: string): SqliteStatement {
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
