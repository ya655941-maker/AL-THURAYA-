# AL THURAYA backend setup and migration

## Application identity

- App label: **الثريا**
- Android application ID: `com.thuraya.messenger`
- The existing Android app and its APK workflow are unchanged by this backend migration.

## Supabase prerequisites

Use the existing Supabase project and review its billing and quota limits before enabling any service. No deployment or production migration is performed by these instructions.

1. Apply `supabase/migrations/0001_initial_schema.sql`, then `supabase/migrations/0002_private_attachments_bucket.sql`, using the Supabase SQL editor or your approved migration process.
2. Confirm that the `thuraya-attachments` bucket exists and is **private**. The second migration provisions it as private.
3. Configure the Node.js server with server-side environment variables:
   - `SUPABASE_URL`
   - `DATABASE_URL` (use a PostgreSQL connection string appropriate for the hosting environment)
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `SESSION_SECRET` (at least 32 characters in production)
   - Optionally `SUPABASE_ATTACHMENTS_BUCKET` and `DB_POOL_MAX`
4. Keep service-role, database, and session secrets in the hosting provider's secret manager. Never add them to `.env.example`, browser variables, Android resources, APKs, logs, or Git.

For local development, copy `.env.example` to an ignored `.env` file and fill in values from the private project dashboard. The server requires PostgreSQL and Supabase Storage configuration; SQLite is used only as a source by the one-time importer.

## Migrating an existing SQLite installation

Back up the SQLite database and its `uploads` directory first. The importer refuses to write into non-empty target tables.

1. Set `SQLITE_PATH` to the backed-up database path and, if needed, `UPLOADS_DIR` to the legacy uploads directory.
2. Run `npm run db:migrate-sqlite` to import database rows. If legacy `/uploads/...` attachments exist, the script stops unless attachment migration is explicitly enabled.
3. Before migrating attachment files, confirm available Supabase Storage quota and then run `npm run db:migrate-sqlite -- --include-attachments`.
4. The importer checks that the target schema and private bucket are ready, validates all referenced local attachment files before upload, inserts all rows in a transaction, and removes newly uploaded objects if the database import fails.
5. Compare the printed per-table source/target row totals and verify representative users, chats, messages, statuses, and attachments before switching production traffic.

Do not run the importer against a production project until its backup, access controls, storage limits, and rollback plan have been reviewed. The script intentionally does not merge into populated tables.

## Checks

```sh
npm ci
npm run lint
npm test
npm run build
```

The PostgreSQL API/Storage/WebSocket integration test is opt-in. Point it at a disposable local PostgreSQL database initialized with both migrations and set `RUN_BACKEND_INTEGRATION=1` plus `TEST_DATABASE_URL`. It exercises OTP authentication, private uploads, messaging, statuses, WebSocket tickets, and call signaling; it does not connect to or alter the production Supabase project.

## Deployment and readiness

`.github/workflows/deploy-backend-cloud-run.yml` prepares a **manual-only** deployment to Google Cloud Run. It has no push trigger and is restricted to `add-thuraya-android-source-and-apk-workflow`. It requires explicit workflow-dispatch approval for deployment and Google Cloud/GitHub Actions costs. It uses GitHub OIDC Workload Identity Federation; it does not store a Google service-account key.

Before enabling it, the project owner must review Cloud Run, Cloud Build, Artifact Registry, Secret Manager, and GitHub Actions pricing/quotas, configure a `backend-production` GitHub Environment with required reviewers, configure Google Workload Identity Federation, and grant the deployer/runtime service accounts only the required IAM roles. Add these repository variables: `GCP_PROJECT_ID`, `GCP_REGION`, `GCP_SERVICE_NAME`, `GCP_RUNTIME_SERVICE_ACCOUNT`, `GCP_WORKLOAD_IDENTITY_PROVIDER`, and `GCP_DEPLOYER_SERVICE_ACCOUNT`.

Create these Google Secret Manager secrets and grant the Cloud Run runtime service account access: `thuraya-database-url`, `thuraya-supabase-url`, `thuraya-supabase-service-role-key`, and `thuraya-session-secret`. The database must already have both SQL migrations applied, the private bucket must be available, and any SQLite import must be completed and verified before dispatching.

No hosting credentials or deployment URL are configured in this repository, and the workflow has **not** been run. Do not dispatch it until the owner has reviewed the billing implications, provisioned and secured the production services, and approved deployment.

The backend's `/api/health` endpoint returns success only when the required PostgreSQL schema and private attachment bucket are available. Confirm that response from the actual deployment before treating deployment as complete. No production deployment has been run or verified as part of these code changes.
