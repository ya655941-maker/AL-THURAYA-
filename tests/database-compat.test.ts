import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createClient } from '@libsql/client';
import { isAttachmentKey, ownedAttachmentKey } from '../server/storage-paths.ts';

test('libSQL accepts SQLite placeholders and conflict handling used by the backend', async () => {
  const client = createClient({ url: 'file::memory:' });
  try {
    await client.execute('CREATE TABLE sample (id TEXT PRIMARY KEY, label TEXT)');
    const firstInsert = await client.execute({
      sql: 'INSERT OR IGNORE INTO sample (id, label) VALUES (?, ?)',
      args: ['row-1', 'A ? stays literal'],
    });
    const ignoredInsert = await client.execute({
      sql: 'INSERT OR IGNORE INTO sample (id, label) VALUES (?, ?)',
      args: ['row-1', 'duplicate'],
    });
    const upsert = await client.execute({
      sql: `INSERT INTO sample (id, label) VALUES (?, ?)
            ON CONFLICT(id) DO UPDATE SET label = excluded.label`,
      args: ['row-1', 'updated'],
    });
    const row = await client.execute({ sql: 'SELECT label FROM sample WHERE id = ?', args: ['row-1'] });

    assert.equal(firstInsert.rowsAffected, 1);
    assert.equal(ignoredInsert.rowsAffected, 0);
    assert.equal(upsert.rowsAffected, 1);
    assert.equal(row.rows[0]?.label, 'updated');
  } finally {
    client.close();
  }
});

test('libSQL transactions roll back failed work', async () => {
  const testDir = await mkdtemp(path.join(os.tmpdir(), 'thuraya-transaction-'));
  const client = createClient({ url: `file:${path.join(testDir, 'transaction.db')}` });
  try {
    await client.execute('CREATE TABLE sample (id TEXT PRIMARY KEY)');
    const transaction = await client.transaction('write');
    await transaction.execute({ sql: 'INSERT INTO sample (id) VALUES (?)', args: ['rolled-back'] });
    await transaction.rollback();
    const result = await client.execute('SELECT COUNT(*) AS count FROM sample');
    assert.equal(Number(result.rows[0]?.count), 0);
  } finally {
    client.close();
    await rm(testDir, { recursive: true, force: true });
  }
});

test('accepts only safe, single-owner attachment keys', () => {
  assert.equal(isAttachmentKey('usr_123/media-file.jpg'), true);
  assert.equal(ownedAttachmentKey('usr_123/media-file.jpg', 'usr_123'), 'usr_123/media-file.jpg');
  assert.equal(ownedAttachmentKey('usr_456/media-file.jpg', 'usr_123'), null);
  assert.equal(isAttachmentKey('usr_123/../secret.txt'), false);
  assert.equal(isAttachmentKey('/uploads/public.jpg'), false);
});
