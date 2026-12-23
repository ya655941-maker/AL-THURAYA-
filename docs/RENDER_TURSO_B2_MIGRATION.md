# Render + Turso + Backblaze B2

The backend runtime on this branch uses Turso/libSQL and Backblaze B2's S3-compatible API. PostgreSQL and Supabase are not runtime dependencies. Legacy Supabase migration SQL remains in the repository as historical material and is not used by the Render service.

## Runtime configuration

Set `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `B2_KEY_ID`, `B2_APPLICATION_KEY`, `B2_BUCKET`, `B2_REGION`, `B2_ENDPOINT`, and `SESSION_SECRET` in Render's environment settings. The B2 bucket must be private; health checks verify bucket access, while bucket visibility itself must be configured and confirmed in the Backblaze account.

Run `npm run db:migrate-turso` once against a new, empty Turso database before the first deployment. Do not apply the baseline to a database with existing tables. The migration importer `npm run db:migrate-sqlite` only writes to an empty target and does not delete source data.

## Render service

`render.yaml` selects `compat/render-turso-b2`, the free web service, the Node 22 runtime, `npm ci --include=dev && npm run build`, `npm start`, and `/api/health`. Automatic deploys are disabled until the owner has configured provider credentials and explicitly deploys the branch. Render does not provision the database, object bucket, delivery provider, or any secret.

## Tests and limits

The backend integration test provisions a temporary local libSQL database and a local S3-compatible HTTP stub. It tests login, message persistence, private file uploads and signed URLs, statuses, and WebSocket tickets/events without production credentials. Successful local tests do not verify account quotas, production bucket privacy, SMS/email delivery, or a live Render URL.

Render's free service may sleep when idle and cold-start. Turso, B2, SMS, and email usage are subject to their providers' current free quotas and prices. Check current billing before creating resources or enabling paid delivery.

## Deployment status

No live Render deployment is claimed. Deployment requires owner-controlled Turso and B2 credentials, an already-initialized database and private bucket, and access to a Render account connected to this repository. Do not add any of those secrets to GitHub source files or Android assets.
