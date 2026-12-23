# Turso and Backblaze compatibility

## Runtime adapter

- Database access uses `@libsql/client` and the `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` environment variables.
- The database adapter preserves the existing prepared-statement methods and transaction callbacks while using libSQL transactions and placeholders directly.
- Startup health checks confirm that all application tables exist in the SQLite-compatible schema.
- User and message search use SQLite-compatible `LOWER(...) LIKE LOWER(?)` predicates.
- The private attachment adapter uploads to B2, signs short-lived GET URLs, and removes an uploaded object if URL signing fails.

## Validation and deployment boundaries

- `turso/migrations/0001_initial_schema.sql` is an empty-database baseline; the runner aborts on a non-empty target.
- The SQLite importer targets Turso and B2 and checks the target is empty before writing. It does not erase the source or merge into existing target rows.
- B2 bucket visibility is not discoverable from the S3-compatible health check; configure and verify the bucket as private in the Backblaze account.
- Tests use local temporary storage and do not validate actual provider quotas, external OTP delivery, or a live Render deployment.
- Render deployment remains owner-gated because the service needs credentials and pre-existing Turso/B2 resources. Secrets belong in Render's environment settings.
