import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ATTACHMENTS_BUCKET, db, getStorageClient, prepareTransaction } from '../server/db.ts';
import { checkAttachmentStorage } from '../server/storage.ts';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (path: string) => {
    prepare: (sql: string) => {
      all: () => Array<Record<string, unknown>>;
      get: () => Record<string, unknown>;
    };
    close: () => void;
  };
};

const TABLES = [
  'users',
  'otp_challenges',
  'email_challenges',
  'sessions',
  'chats',
  'chat_members',
  'messages',
  'message_receipts',
  'message_hidden_for',
  'calls',
  'statuses',
  'status_views',
  'blocks',
  'reports',
  'audit_logs',
  'server_metrics',
] as const;

const sqlitePath = path.resolve(
  process.env.SQLITE_PATH || path.join(process.env.DATA_DIR || 'data', 'thuraya.db')
);
const uploadsDir = process.env.UPLOADS_DIR
  ? path.resolve(process.env.UPLOADS_DIR)
  : process.env.DATA_DIR
    ? path.resolve(process.env.DATA_DIR, 'uploads')
    : path.resolve(process.cwd(), 'uploads');
const includeAttachments = process.argv.includes('--include-attachments');

type LegacyAttachment = {
  ownerId: string;
  filename: string;
  filePath: string;
  storageKey: string;
};

function assertSourceExists(): void {
  if (!fs.existsSync(sqlitePath)) {
    throw new Error(`SQLite database not found at ${sqlitePath}`);
  }
}

function sourceRows(sqlite: InstanceType<typeof DatabaseSync>): Record<string, unknown>[][] {
  return TABLES.map((table) => sqlite.prepare(`SELECT * FROM ${table}`).all());
}

function preflightAttachment(value: unknown, ownerId: string): LegacyAttachment | null {
  const legacyUrl = String(value || '');
  if (!legacyUrl.startsWith('/uploads/')) return null;
  if (!includeAttachments) {
    throw new Error('Legacy local attachments exist. Review storage quota, then rerun with --include-attachments.');
  }

  const filename = path.basename(legacyUrl.slice('/uploads/'.length));
  if (!filename || filename !== legacyUrl.slice('/uploads/'.length)) {
    throw new Error('Unsafe legacy attachment path found in SQLite.');
  }
  let realUploadsDir: string;
  let filePath: string;
  try {
    realUploadsDir = fs.realpathSync(uploadsDir);
    filePath = fs.realpathSync(path.resolve(uploadsDir, filename));
  } catch {
    throw new Error(`Legacy attachment is missing: ${filename}`);
  }
  if (!filePath.startsWith(`${realUploadsDir}${path.sep}`)) {
    throw new Error('Legacy attachment path escaped the upload directory.');
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size > 25 * 1024 * 1024) {
    throw new Error(`Legacy attachment is missing or exceeds the current upload limit: ${filename}`);
  }

  const extension = path.extname(filename).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 10);
  const stableName = crypto.createHash('sha256').update(`${ownerId}\0${filename}`).digest('hex').slice(0, 32);
  return {
    ownerId,
    filename,
    filePath,
    storageKey: `${ownerId}/legacy_${stableName}${extension || '.bin'}`,
  };
}

async function migrate(): Promise<void> {
  assertSourceExists();
  await db.healthCheck();
  await checkAttachmentStorage();
  const sqlite = new DatabaseSync(sqlitePath);
  try {
    const data = sourceRows(sqlite);
    const sourceCounts = data.map((rows) => rows.length);
    const targetCounts = await Promise.all(TABLES.map(async (table) => {
      const count = await db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number };
      return Number(count.count);
    }));
    if (targetCounts.some((count) => count !== 0)) {
      throw new Error('Supabase tables must be empty before migration; export and verify any existing target data first.');
    }

    const attachments = new Map<string, LegacyAttachment>();
    for (let tableIndex = 0; tableIndex < TABLES.length; tableIndex += 1) {
      const table = TABLES[tableIndex];
      for (const row of data[tableIndex]) {
        const ownerColumn = table === 'users' ? 'id'
          : table === 'chats' ? 'created_by'
            : table === 'messages' ? 'sender_id'
              : table === 'statuses' ? 'user_id'
                : null;
        const attachmentColumn = table === 'users' || table === 'chats' ? 'avatar_url'
          : table === 'messages' || table === 'statuses' ? 'media_url'
            : null;
        if (ownerColumn && attachmentColumn && row[attachmentColumn]) {
          const ownerId = String(row[ownerColumn] || '');
          const attachment = preflightAttachment(row[attachmentColumn], ownerId);
          if (attachment) attachments.set(`${ownerId}\0${attachment.filename}`, attachment);
        }
      }
    }

    const uploadedKeys = new Set<string>();
    try {
      for (const attachment of attachments.values()) {
        const { error } = await getStorageClient().storage.from(ATTACHMENTS_BUCKET).upload(
          attachment.storageKey,
          fs.readFileSync(attachment.filePath),
          { contentType: 'application/octet-stream', upsert: false }
        );
        if (error) {
          throw new Error(`Could not migrate legacy attachment ${attachment.filename}.`);
        }
        uploadedKeys.add(attachment.storageKey);
      }

      for (let tableIndex = 0; tableIndex < TABLES.length; tableIndex += 1) {
        const table = TABLES[tableIndex];
        for (const row of data[tableIndex]) {
          const ownerColumn = table === 'users' ? 'id'
            : table === 'chats' ? 'created_by'
              : table === 'messages' ? 'sender_id'
                : table === 'statuses' ? 'user_id'
                  : null;
          const attachmentColumn = table === 'users' || table === 'chats' ? 'avatar_url'
            : table === 'messages' || table === 'statuses' ? 'media_url'
              : null;
          if (!ownerColumn || !attachmentColumn || !row[attachmentColumn]) continue;
          const attachment = preflightAttachment(row[attachmentColumn], String(row[ownerColumn] || ''));
          if (attachment) {
            row[attachmentColumn] = attachments.get(`${attachment.ownerId}\0${attachment.filename}`)?.storageKey;
          }
        }
      }

      await db.transaction(async (client) => {
        for (let tableIndex = 0; tableIndex < TABLES.length; tableIndex += 1) {
          const table = TABLES[tableIndex];
          for (const row of data[tableIndex]) {
            const columns = Object.keys(row).filter((column) => /^[a-zA-Z0-9_]+$/.test(column));
            if (columns.length === 0) continue;
            const placeholders = columns.map(() => '?').join(', ');
            await prepareTransaction(
              client,
              `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`
            ).run(...columns.map((column) => row[column]));
          }
        }

        for (let index = 0; index < TABLES.length; index += 1) {
          const count = await prepareTransaction(client, `SELECT COUNT(*) AS count FROM ${TABLES[index]}`).get() as { count: number };
          const migratedCount = Number(count.count);
          if (migratedCount !== sourceCounts[index]) {
            throw new Error(`Row count mismatch for ${TABLES[index]}: source=${sourceCounts[index]}, target=${migratedCount}`);
          }
        }
      });

      for (let index = 0; index < TABLES.length; index += 1) {
        console.log(`${TABLES[index]}: ${sourceCounts[index]} rows`);
      }
      console.log(`Migrated ${uploadedKeys.size} unique attachment objects.`);
    } catch (error) {
      if (uploadedKeys.size > 0) {
        const { error: cleanupError } = await getStorageClient().storage
          .from(ATTACHMENTS_BUCKET)
          .remove([...uploadedKeys]);
        if (cleanupError) {
          throw new AggregateError([error, cleanupError], 'Migration failed and uploaded attachment cleanup also failed.');
        }
      }
      throw error;
    }
  } finally {
    sqlite.close();
  }
}

migrate()
  .catch((error: unknown) => {
    console.error('SQLite migration failed:', error instanceof Error ? error.message : 'Unknown error');
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.close();
  });
