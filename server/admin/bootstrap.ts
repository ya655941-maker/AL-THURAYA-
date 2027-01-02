/**
 * Secure one-time Super Admin bootstrap.
 * Usage (on the server, from the app directory):
 *   ADMIN_BOOTSTRAP_PASSWORD='...' BOOTSTRAP_USERNAME=owner \
 *     node --import tsx server/admin/bootstrap.ts
 * Refuses to run if any control-center admin already exists.
 * The created account must change its password at first login.
 */
import { db } from '../db.ts';
import { ensureAdminSchema } from './schema.ts';
import { hashPassword, newId } from './util.ts';

async function main(): Promise<void> {
  const password = process.env.ADMIN_BOOTSTRAP_PASSWORD || '';
  const username = (process.env.BOOTSTRAP_USERNAME || 'superadmin').trim();
  const displayName = (process.env.BOOTSTRAP_DISPLAY_NAME || 'Super Admin').trim();
  if (password.length < 12 || !/[a-zA-Z]/.test(password) || !/\d/.test(password)) {
    console.error('BOOTSTRAP_FAILED: ADMIN_BOOTSTRAP_PASSWORD must be >=12 chars with letters and digits');
    process.exit(2);
  }
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
    console.error('BOOTSTRAP_FAILED: invalid BOOTSTRAP_USERNAME');
    process.exit(2);
  }
  await ensureAdminSchema();
  const existing = await db.prepare('SELECT COUNT(*) AS cnt FROM admin_users').get() as { cnt: number };
  if (Number(existing.cnt) > 0) {
    console.error('BOOTSTRAP_REFUSED: admin accounts already exist (one-time bootstrap already consumed)');
    process.exit(3);
  }
  const id = newId('adm');
  const now = Date.now();
  await db.prepare(
    `INSERT INTO admin_users (id, username, display_name, password_hash, role_key, permissions, is_active, must_change_password, failed_attempts, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'super_admin', '["*"]', 1, 1, 0, 'bootstrap', ?, ?)`,
  ).run(id, username, displayName, await hashPassword(password), now, now);
  console.log(`BOOTSTRAP_OK username=${username} id=${id}`);
  process.exit(0);
}

void main().catch((err) => {
  console.error('BOOTSTRAP_FAILED:', (err as Error).message);
  process.exit(1);
});
