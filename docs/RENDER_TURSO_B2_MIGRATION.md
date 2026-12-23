# AL-THURAYA hosting migration: Render + Turso + Backblaze B2

Status: implementation plan only. This document does not claim that the backend has been migrated or deployed.

## Verified current architecture

- The Node.js/Express backend uses `pg` and requires a PostgreSQL `DATABASE_URL`.
- `server/db.ts` uses PostgreSQL transactions and a SQL translator that converts SQLite-style question-mark parameters to PostgreSQL parameters.
- Database health checks query PostgreSQL's `information_schema`.
- Private attachments use Supabase Storage through `@supabase/supabase-js`.
- The existing migration script is specifically SQLite-to-Supabase/PostgreSQL; it is not a Turso migration.
- `render.yaml` defines a free Render web service, but it does not provide database or object-storage credentials.

## Required work before deployment

1. Introduce a Turso/libSQL database adapter while preserving the existing `db.prepare().get/all/run` call contract.
2. Replace PostgreSQL-specific transaction types and SQL with libSQL-compatible transactions. Audit every transaction callback and every SQL statement for PostgreSQL-only syntax.
3. Add a versioned Turso schema migration. Do not run the old SQLite-to-Supabase importer against Turso.
4. Add a Backblaze B2 S3-compatible private object-storage adapter. Keep objects private; use short-lived signed download URLs and server-only credentials.
5. Update startup health checks to verify Turso connectivity, required tables, and B2 configuration without exposing credentials.
6. Update environment examples and Render configuration. Secrets must be entered in Render's environment settings, never committed to Git or included in the APK.
7. Add adapter tests for database reads, writes, transactions, attachment upload, signed download, and error handling.
8. Build and run tests on the migration branch before any deployment.

## Data safety and rollout

- Do not delete, overwrite, or migrate production data automatically.
- Take and verify a backup before any data migration.
- Keep the existing `main` branch unchanged until the migration is tested and explicitly approved for merge.
- Do not trigger a paid service or deployment without checking its pricing and receiving explicit approval.

## Known production limitations

- Render's free web service may sleep when idle and may have cold starts.
- SMS and voice OTP require a configured delivery provider such as Twilio and may incur charges.
- A successful APK build is not proof that the backend is deployed or that real-time messaging works.
