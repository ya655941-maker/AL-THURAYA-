import assert from 'node:assert/strict';
import test from 'node:test';
import { postgresSql } from '../server/sql.ts';
import { isAttachmentKey, ownedAttachmentKey } from '../server/storage-paths.ts';

test('translates SQLite positional parameters without changing quoted question marks', () => {
  const sql = postgresSql("SELECT '?' AS literal, value FROM sample WHERE id = ? AND note = \"?\"");
  assert.equal(sql, "SELECT '?' AS literal, value FROM sample WHERE id = $1 AND note = \"?\"");
});

test('converts INSERT OR IGNORE to PostgreSQL conflict handling', () => {
  assert.equal(
    postgresSql('INSERT OR IGNORE INTO blocks (blocker_id, blocked_id) VALUES (?, ?)'),
    'INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING'
  );
});

test('does not duplicate an existing PostgreSQL ON CONFLICT clause', () => {
  assert.equal(
    postgresSql('INSERT OR IGNORE INTO receipts (message_id) VALUES (?) ON CONFLICT (message_id) DO UPDATE SET message_id = excluded.message_id'),
    'INSERT INTO receipts (message_id) VALUES ($1) ON CONFLICT (message_id) DO UPDATE SET message_id = excluded.message_id'
  );
});

test('accepts only safe, single-owner attachment keys', () => {
  assert.equal(isAttachmentKey('usr_123/media-file.jpg'), true);
  assert.equal(ownedAttachmentKey('usr_123/media-file.jpg', 'usr_123'), 'usr_123/media-file.jpg');
  assert.equal(ownedAttachmentKey('usr_456/media-file.jpg', 'usr_123'), null);
  assert.equal(isAttachmentKey('usr_123/../secret.txt'), false);
  assert.equal(isAttachmentKey('/uploads/public.jpg'), false);
});
