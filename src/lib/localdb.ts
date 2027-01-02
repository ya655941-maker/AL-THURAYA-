import { Capacitor } from '@capacitor/core';
import type { ChatMessage } from '../types';

/**
 * Local message store.
 * - Native (Android APK): real SQLite via @capacitor-community/sqlite.
 * - Web/PWA: IndexedDB (same logical schema/operations).
 * - Fallback: in-memory (app keeps working online-only; the outbox then
 *   only survives for the current page session).
 * The local DB is the display source for chat history; the server remains
 * the sync/delivery coordinator. It is NOT a backup replacement.
 */

export interface StoredOutboxItem {
  clientId: string;
  chatId: string;
  body: Record<string, unknown>;
  mediaCacheKey?: string | null;
  attempts: number;
  createdAt: number;
  lastError?: string;
}

type Backend = 'sqlite' | 'indexeddb' | 'memory';
let backend: Backend = 'memory';
let sqliteConn: {
  run: (sql: string, values?: unknown[]) => Promise<unknown>;
  query: (sql: string, values?: unknown[]) => Promise<{ values?: Array<Record<string, unknown>> }>;
  execute: (sql: string) => Promise<unknown>;
} | null = null;
let idbDb: IDBDatabase | null = null;
const memMessages = new Map<string, ChatMessage>();
const memOutbox = new Map<string, StoredOutboxItem>();
const memMeta = new Map<string, string>();

export function localDbBackend(): Backend {
  return backend;
}
export function localDbReady(): boolean {
  return backend !== 'memory';
}

function sanitize(name: string): string {
  return 'thuraya_' + (String(name || 'anon').replace(/[^A-Za-z0-9_]/g, '').slice(0, 48) || 'anon');
}

// --------------------------------------------------------------------- SQLite
async function initSqlite(dbName: string): Promise<void> {
  const { CapacitorSQLite, SQLiteConnection } = await import('@capacitor-community/sqlite');
  const sqlite = new SQLiteConnection(CapacitorSQLite);
  const conn = await sqlite.createConnection(dbName, false, 'no-encryption', 1, false);
  await conn.open();
  await conn.execute([
    'CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL)',
    'CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id, created_at)',
    'CREATE TABLE IF NOT EXISTS outbox (client_id TEXT PRIMARY KEY, payload TEXT NOT NULL, created_at INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  ].join(';'));
  sqliteConn = conn as never;
}

// ------------------------------------------------------------------ IndexedDB
function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function idbTx(store: string, mode: IDBTransactionMode): IDBObjectStore {
  if (!idbDb) throw new Error('idb not open');
  return idbDb.transaction(store, mode).objectStore(store);
}
async function initIdb(dbName: string): Promise<void> {
  idbDb = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('messages')) {
        const s = db.createObjectStore('messages', { keyPath: 'id' });
        s.createIndex('chat', 'chatId', { unique: false });
      }
      if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'clientId' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
  });
}

export async function initLocalDb(userId: string): Promise<void> {
  const dbName = sanitize(userId);
  try {
    if (Capacitor.isNativePlatform()) {
      await initSqlite(dbName);
      backend = 'sqlite';
    } else if (typeof indexedDB !== 'undefined') {
      await initIdb(dbName);
      backend = 'indexeddb';
    }
  } catch {
    backend = 'memory';
    sqliteConn = null;
    idbDb = null;
  }
}

// ------------------------------------------------------------------- Messages
export async function putMessages(messages: ChatMessage[]): Promise<void> {
  if (!messages.length) return;
  if (backend === 'sqlite' && sqliteConn) {
    const stmt = 'INSERT OR REPLACE INTO messages (id, chat_id, payload, created_at) VALUES (?, ?, ?, ?)';
    for (const m of messages) await sqliteConn.run(stmt, [m.id, m.chatId, JSON.stringify(m), m.createdAt]);
  } else if (backend === 'indexeddb' && idbDb) {
    const tx = idbDb.transaction('messages', 'readwrite').objectStore('messages');
    for (const m of messages) tx.put(m);
  } else {
    for (const m of messages) memMessages.set(m.id, m);
  }
}

export async function getChatMessages(chatId: string, limit = 100): Promise<ChatMessage[]> {
  if (backend === 'sqlite' && sqliteConn) {
    const r = await sqliteConn.query(
      'SELECT payload FROM messages WHERE chat_id = ? ORDER BY created_at DESC LIMIT ?',
      [chatId, limit],
    );
    const rows = (r.values || []).map((row) => JSON.parse(String(row.payload)) as ChatMessage);
    return rows.reverse();
  }
  if (backend === 'indexeddb' && idbDb) {
    const all = await idbReq(idbTx('messages', 'readonly').getAll());
    return (all as ChatMessage[])
      .filter((m) => m.chatId === chatId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(-limit);
  }
  return [...memMessages.values()].filter((m) => m.chatId === chatId).sort((a, b) => a.createdAt - b.createdAt).slice(-limit);
}

export async function deleteLocalMessage(id: string): Promise<void> {
  if (backend === 'sqlite' && sqliteConn) await sqliteConn.run('DELETE FROM messages WHERE id = ?', [id]);
  else if (backend === 'indexeddb' && idbDb) await idbReq(idbTx('messages', 'readwrite').delete(id));
  else memMessages.delete(id);
}

export async function clearLocalMessages(chatId?: string): Promise<void> {
  if (backend === 'sqlite' && sqliteConn) {
    await sqliteConn.run(chatId ? 'DELETE FROM messages WHERE chat_id = ?' : 'DELETE FROM messages', chatId ? [chatId] : []);
  } else if (backend === 'indexeddb' && idbDb) {
    if (chatId) {
      const all = (await idbReq(idbTx('messages', 'readonly').getAll())) as ChatMessage[];
      const store = idbTx('messages', 'readwrite');
      for (const m of all) if (m.chatId === chatId) store.delete(m.id);
    } else {
      await idbReq(idbTx('messages', 'readwrite').clear());
    }
  } else if (chatId) {
    for (const [k, v] of memMessages) if (v.chatId === chatId) memMessages.delete(k);
  } else memMessages.clear();
}

// --------------------------------------------------------------------- Outbox
export async function enqueueOutbox(item: StoredOutboxItem): Promise<void> {
  if (backend === 'sqlite' && sqliteConn) {
    await sqliteConn.run('INSERT OR REPLACE INTO outbox (client_id, payload, created_at) VALUES (?, ?, ?)', [item.clientId, JSON.stringify(item), item.createdAt]);
  } else if (backend === 'indexeddb' && idbDb) {
    await idbReq(idbTx('outbox', 'readwrite').put(item));
  } else {
    memOutbox.set(item.clientId, item);
  }
}

export async function listOutbox(): Promise<StoredOutboxItem[]> {
  if (backend === 'sqlite' && sqliteConn) {
    const r = await sqliteConn.query('SELECT payload FROM outbox ORDER BY created_at ASC');
    return (r.values || []).map((row) => JSON.parse(String(row.payload)) as StoredOutboxItem);
  }
  if (backend === 'indexeddb' && idbDb) {
    const all = (await idbReq(idbTx('outbox', 'readonly').getAll())) as StoredOutboxItem[];
    return all.sort((a, b) => a.createdAt - b.createdAt);
  }
  return [...memOutbox.values()].sort((a, b) => a.createdAt - b.createdAt);
}

export async function removeOutbox(clientId: string): Promise<void> {
  if (backend === 'sqlite' && sqliteConn) await sqliteConn.run('DELETE FROM outbox WHERE client_id = ?', [clientId]);
  else if (backend === 'indexeddb' && idbDb) await idbReq(idbTx('outbox', 'readwrite').delete(clientId));
  else memOutbox.delete(clientId);
}

export async function updateOutbox(item: StoredOutboxItem): Promise<void> {
  await enqueueOutbox(item);
}

// ----------------------------------------------------------------------- Meta
export async function getMeta(key: string): Promise<string | null> {
  if (backend === 'sqlite' && sqliteConn) {
    const r = await sqliteConn.query('SELECT value FROM meta WHERE key = ?', [key]);
    return r.values?.length ? String(r.values[0].value) : null;
  }
  if (backend === 'indexeddb' && idbDb) {
    const row = await idbReq(idbTx('meta', 'readonly').get(key)) as { key: string; value: string } | undefined;
    return row?.value ?? null;
  }
  return memMeta.get(key) ?? null;
}

export async function setMeta(key: string, value: string): Promise<void> {
  if (backend === 'sqlite' && sqliteConn) {
    await sqliteConn.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [key, value]);
  } else if (backend === 'indexeddb' && idbDb) {
    await idbReq(idbTx('meta', 'readwrite').put({ key, value }));
  } else memMeta.set(key, value);
}

// --------------------------------------------------------------------- Sizes
export async function localDbStats(): Promise<{ backend: Backend; messages: number; outbox: number; approxBytes: number }> {
  if (backend === 'sqlite' && sqliteConn) {
    const m = await sqliteConn.query('SELECT COUNT(*) AS c FROM messages');
    const o = await sqliteConn.query('SELECT COUNT(*) AS c FROM outbox');
    const s = await sqliteConn.query('SELECT SUM(LENGTH(payload)) AS total FROM messages');
    const approx = Number(s.values?.[0]?.total ?? 0);
    return { backend, messages: Number(m.values?.[0]?.c ?? 0), outbox: Number(o.values?.[0]?.c ?? 0), approxBytes: approx };
  }
  if (backend === 'indexeddb' && idbDb) {
    const msgs = (await idbReq(idbTx('messages', 'readonly').getAll())) as ChatMessage[];
    const out = (await idbReq(idbTx('outbox', 'readonly').getAll())) as StoredOutboxItem[];
    return { backend, messages: msgs.length, outbox: out.length, approxBytes: JSON.stringify(msgs).length + JSON.stringify(out).length };
  }
  return { backend, messages: memMessages.size, outbox: memOutbox.size, approxBytes: JSON.stringify([...memMessages.values()]).length };
}

// ----------------------------------------------------------------- Media cache
const mediaMem = new Map<string, Blob>();
function mediaDbName(): string {
  return 'thuraya_media_cache';
}
let mediaDb: IDBDatabase | null = null;
async function openMediaDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return null;
  if (mediaDb) return mediaDb;
  mediaDb = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(mediaDbName(), 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs', { keyPath: 'key' });
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
  });
  return mediaDb;
}

export async function cacheMediaBlob(key: string, blob: Blob): Promise<void> {
  mediaMem.set(key, blob);
  try {
    const db = await openMediaDb();
    if (db) await idbReq(db.transaction('blobs', 'readwrite').objectStore('blobs').put({ key, blob, at: Date.now() }));
  } catch { /* memory copy still serves this session */ }
}

export async function getCachedMediaBlob(key: string): Promise<Blob | null> {
  const mem = mediaMem.get(key);
  if (mem) return mem;
  try {
    const db = await openMediaDb();
    if (db) {
      const row = await idbReq(db.transaction('blobs', 'readonly').objectStore('blobs').get(key)) as { blob: Blob } | undefined;
      if (row?.blob) { mediaMem.set(key, row.blob); return row.blob; }
    }
  } catch { /* fall through */ }
  return null;
}

export async function clearMediaCache(): Promise<void> {
  mediaMem.clear();
  try {
    const db = await openMediaDb();
    if (db) await idbReq(db.transaction('blobs', 'readwrite').objectStore('blobs').clear());
  } catch { /* ignore */ }
}

export async function mediaCacheStats(): Promise<{ count: number; bytes: number }> {
  let bytes = 0;
  for (const b of mediaMem.values()) bytes += b.size;
  try {
    const db = await openMediaDb();
    if (db) {
      const rows = await idbReq(db.transaction('blobs', 'readonly').objectStore('blobs').getAll()) as Array<{ blob: Blob }>;
      let idbBytes = 0;
      for (const r of rows) idbBytes += r.blob?.size || 0;
      return { count: Math.max(mediaMem.size, rows.length), bytes: Math.max(bytes, idbBytes) };
    }
  } catch { /* ignore */ }
  return { count: mediaMem.size, bytes };
}
