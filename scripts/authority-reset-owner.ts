import crypto from 'node:crypto';
import { db } from '../server/db.ts';
import { hashPassword } from '../server/admin/util.ts';
import { ensureAuthoritySchema } from '../server/authority/schema.ts';
import { revokeAccountSessions, writeAuthorityAudit } from '../server/authority/auth.ts';

/**
 * Owner rescue CLI (SSH only — deliberately NOT exposed over HTTP).
 * Usage (on the server, from the app directory):
 *   npm run authority:reset-owner
 * Generates a fresh owner password, forces change at next login,
 * clears TOTP/recovery codes, revokes all owner sessions, and audits the event.
 * The new password is printed ONCE to this terminal — copy it, log in, than change it.
 */
async function main(): Promise<void> {
  await ensureAuthoritySchema();
  const owner = await db.prepare("SELECT * FROM authority_accounts WHERE role_key = 'OWNER' ORDER BY created_at ASC LIMIT 1")
    .get() as { id: string; phone_e164: string } | undefined;
  if (!owner) {
    console.error('No OWNER authority account exists. Aborting.');
    process.exit(1);
  }
  const password = crypto.randomBytes(36).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 28);
  const now = Date.now();
  await db.prepare(
    `UPDATE authority_accounts
     SET password_hash = ?, must_change_password = 1, totp_enabled = 0, totp_secret_enc = NULL,
         recovery_hashes = NULL, failed_attempts = 0, locked_until = NULL,
         token_version = token_version + 1, updated_at = ?
     WHERE id = ?`,
  ).run(await hashPassword(password), now, owner.id);
  await revokeAccountSessions(owner.id);
  await writeAuthorityAudit({
    account: { id: owner.id, phone_e164: owner.phone_e164, role_key: 'OWNER' },
    ip: 'cli:ssh', action: 'authority.owner.reset_cli', targetType: 'authority_account', targetId: owner.id, result: 'success',
  });
  console.log('Althuraya Authority — owner password reset (one-time)');
  console.log(`Phone:    ${owner.phone_e164}`);
  console.log(`Password: ${password}`);
  console.log('Sign in at https://althuraya.xyz/authority/ and change the password immediately.');
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('authority:reset-owner failed:', (err as Error).name);
  process.exit(1);
});
