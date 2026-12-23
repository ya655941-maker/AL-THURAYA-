import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createClient } from '@libsql/client';

const url = process.env.TURSO_DATABASE_URL?.trim();
const authToken = process.env.TURSO_AUTH_TOKEN?.trim();
if (!url || !authToken) {
  throw new Error('TURSO_DATABASE_URL and TURSO_AUTH_TOKEN are required.');
}
if (!/^(libsql|https?):\/\//i.test(url)) {
  throw new Error('TURSO_DATABASE_URL must be a libsql:// or https:// URL.');
}

const migrationPath = path.resolve(process.cwd(), 'turso/migrations/0001_initial_schema.sql');
const sql = await fs.readFile(migrationPath, 'utf8');
const client = createClient({ url, authToken });

try {
  const existing = await client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1"
  );
  if (existing.rows.length > 0) {
    throw new Error(
      'Turso database is not empty. Migration stopped without changing data. Back up and review the existing schema before proceeding.'
    );
  }

  await client.executeMultiple(sql);
  const verify = await client.execute(
    "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
  );
  console.log(`Turso schema applied. User tables created: ${String(verify.rows[0]?.count ?? 'unknown')}.`);
} finally {
  client.close();
}
