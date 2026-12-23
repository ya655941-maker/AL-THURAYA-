# AL THURAYA backend setup

## Application identity

- App name: **الثريا – AL THURAYA**
- Android application ID: `com.thuraya.messenger`

## Required provider setup

Create or select the required accounts/resources yourself and review their current quotas and billing terms before use. This project does not create, migrate, or modify provider resources automatically.

1. Create a Turso database, then apply `turso/migrations/0001_initial_schema.sql` with `npm run db:migrate-turso`. The migration runner refuses to run against any non-empty database.
2. Create a **private** Backblaze B2 bucket. Create an application key restricted to that bucket with the B2 capabilities needed for `HeadBucket` and file read, write, and delete operations. Keep the bucket private so signed download URLs remain required.
3. Configure the Render service from `render.yaml` on `compat/render-turso-b2`. Enter secrets in Render's Environment settings, not in Git, the APK, or `.env.example`.

Required Render variables:

- `TURSO_DATABASE_URL`
- `TURSO_AUTH_TOKEN`
- `B2_KEY_ID`
- `B2_APPLICATION_KEY`
- `B2_BUCKET`
- `B2_REGION`
- `B2_ENDPOINT` (the S3 endpoint for the selected B2 region)
- `SESSION_SECRET` (at least 32 characters; generate locally with `openssl rand -base64 48`)

For Google sign-in, supply the public Firebase web API key as `VITE_FIREBASE_API_KEY`; set `FIREBASE_PROJECT_ID` and `GOOGLE_WEB_CLIENT_ID` if the defaults in `server/googleAuth.ts` do not match your existing Firebase/Google configuration. The browser API key is public configuration, not a server credential.

Phone OTP is unavailable in production until `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_PHONE_NUMBER` are configured. These delivery services may incur charges. Email recovery requires `RESEND_API_KEY` and `EMAIL_FROM`, which may also incur charges. Do not configure them without reviewing provider pricing.

## Local checks

```sh
npm ci
npm run lint
npm test
npm run build
```

The backend integration test uses a temporary local libSQL database and a local S3-compatible test endpoint. It does not contact production Turso or B2 accounts. For a local server, copy `.env.example` to `.env` and use provider credentials only in that ignored local file.

## Existing data

To import a backed-up SQLite database, first apply the empty Turso schema and verify that the target tables are empty. Configure `SQLITE_PATH` and, when needed, `UPLOADS_DIR`, then run `npm run db:migrate-sqlite`. The importer checks all source attachment paths and target table counts before it writes, uploads attachments to B2, and rolls back database rows and newly uploaded objects if the import fails. Back up the source database and files first; do not run it against a populated target.

## Deployment status

The Render blueprint uses the free web-service plan, `npm ci --include=dev && npm run build`, `npm start`, and `/api/health`. It does not provision Turso or B2. A live deployment still requires owner-provided provider credentials, an initialized Turso database, a private B2 bucket, and a Render account authorized to connect this GitHub branch. No live service or production data is created or changed by these setup steps.

The existing Android APK fallback URL remains on the current Cloud Run address until a real Render URL has been deployed and verified. Update `DEFAULT_APK_BACKEND_ORIGIN` in `src/utils/api.ts` only after that URL is known; users can also set their server URL in the app.
