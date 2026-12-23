import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createClient } from '@libsql/client';

test('Turso baseline creates the runtime tables and critical columns in libSQL', async () => {
  const migrationPath = fileURLToPath(new URL('../turso/migrations/0001_initial_schema.sql', import.meta.url));
  const migration = await readFile(migrationPath, 'utf8');
  const client = createClient({ url: 'file::memory:' });

  try {
    await client.executeMultiple(migration);
    const result = await client.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    );
    const tables = new Set(result.rows.map((row) => String(row.name)));
    const requiredTables = [
      'users', 'otp_challenges', 'email_challenges', 'sessions', 'chats', 'chat_members',
      'messages', 'message_receipts', 'message_hidden_for', 'calls', 'statuses', 'status_views',
      'blocks', 'reports', 'audit_logs', 'server_metrics',
    ];

    for (const table of requiredTables) {
      assert.ok(tables.has(table), `missing table: ${table}`);
    }

    const expectedColumns: Record<string, string[]> = {
      users: ['id', 'phone', 'google_uid', 'google_email', 'pin_hash', 'totp_secret_enc', 'created_at'],
      messages: ['id', 'chat_id', 'sender_id', 'content', 'media_url', 'created_at'],
      sessions: ['id', 'user_id', 'token_hash', 'is_verified_2fa', 'revoked_at'],
      statuses: ['id', 'user_id', 'media_url', 'expires_at'],
    };

    for (const [table, columns] of Object.entries(expectedColumns)) {
      const info = await client.execute(`PRAGMA table_info("${table}")`);
      const actual = new Set(info.rows.map((row) => String(row.name)));
      for (const column of columns) {
        assert.ok(actual.has(column), `missing column ${table}.${column}`);
      }
    }

    const foreignKeys = await client.execute('PRAGMA foreign_keys');
    assert.equal(Number(foreignKeys.rows[0]?.foreign_keys), 1);
  } finally {
    client.close();
  }
});
