# Turso and Backblaze compatibility audit

Status: read-only audit of the current migration branch. No production service was contacted, no credentials were used, and no database or deployment was changed.

## Confirmed blockers

1. `server/db.ts` is still PostgreSQL-only:
   - imports `Pool` and `PoolClient` from `pg`;
   - requires a PostgreSQL `DATABASE_URL`;
   - uses PostgreSQL SSL and pool settings;
   - performs health checks through `information_schema.tables`;
   - translates question-mark parameters into PostgreSQL numbered parameters.
2. `server.ts` still relies on the PostgreSQL-specific `ILIKE` operator in user search and message search. These statements need a deliberate SQLite/libSQL-compatible replacement and tests.
3. Transaction callbacks in `server.ts` are typed around the PostgreSQL client through `prepareTransaction`. The new adapter must preserve transaction behavior and rollback semantics, not just the simple `prepare/get/all/run` API.
4. `server/storage.ts` is still directly coupled to Supabase Storage and requires `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. There is no Backblaze B2 adapter yet.
5. The startup checks and `/api/health` response still identify the database and attachment service as Supabase. These must become provider-neutral or accurately report the selected providers.
6. The current Turso SQL file contains the same 16 table names as the existing PostgreSQL baseline, but matching table names alone do not prove column, constraint, index, or runtime-query compatibility.
7. `render.yaml` defines a free web service only. It does not provision Turso or B2, nor does it contain runtime credentials. Secrets must be configured privately in the Render dashboard.

## Safe progress already present on this branch

- A Turso/libSQL schema baseline and a guarded migration runner exist.
- The runner refuses to apply the baseline when it detects existing user tables.
- No production data has been copied, overwritten, or deleted.

## Required implementation order

1. Compare every Turso table definition against the PostgreSQL baseline and the columns used by runtime queries.
2. Introduce a database adapter with tested reads, writes, transactions, and rollback behavior.
3. Replace PostgreSQL-only SQL and test every affected query against libSQL.
4. Implement a private Backblaze B2 S3-compatible storage adapter, including upload, signed download, and deletion behavior.
5. Make startup checks and health reporting provider-aware.
6. Add integration tests and run the full build/test suite on this branch.
7. Only after successful tests, prepare deployment instructions and request approval before any live deployment, data migration, or merge to `main`.

## Explicit non-claims

The backend is **not yet migrated to Turso or Backblaze B2**, and it is **not deployed or verified live**. The existing schema baseline is preparatory work only.
