# AL-THURAYA Cloudflare Workers adaptation

Status: **assessment only — not deployable yet**.

This work is isolated on branch `cloudflare-worker-adaptation`. The existing Android source, current backend, and open pull request are not modified.

## Verified compatibility

- Cloudflare documents running Express on Workers using Node.js compatibility.
- Cloudflare documents a Node.js HTTP server adapter (`httpServerHandler`) for `node:http`.
- Cloudflare Hyperdrive supports Supabase PostgreSQL through `pg`; the documented minimum driver version is `pg@8.16.3`. This repository currently declares `pg@^8.23.1`.
- Cloudflare recommends Durable Objects for long-lived coordinated WebSocket connections.

## Required work before this can run

1. Separate application construction from process startup in `server.ts`. It currently starts itself, calls `server.listen()`, and attaches the Node `upgrade` event.
2. Replace the current `ws` upgrade implementation in `server/ws.ts`. The current implementation depends on `server.on('upgrade')`, raw sockets, and an in-memory map. Cloudflare's Workers HTTP server adapter does not provide the Node socket upgrade event; route `/ws` through a Durable Object instead.
3. Replace process-local WebSocket broadcast/presence functions with a Durable Object interface. API routes call `broadcastToUser`, `disconnectSessionSockets`, `getOnlineUserIds`, and `getActiveConnectionsCount`; these need a cross-request, cross-isolate design.
4. Inject the Hyperdrive connection string into the database layer. The current `server/db.ts` reads `DATABASE_URL` at module load and creates a persistent `pg.Pool`; Cloudflare's documented Hyperdrive pattern supplies `env.HYPERDRIVE.connectionString` to the driver.
5. Audit filesystem-dependent endpoints. The current source ZIP export and icon/static-file handlers use `node:fs` and `process.cwd()`; they cannot be assumed to work unchanged in Workers. Move static assets to a supported asset binding or remove/replace server-side source export in the Worker deployment.
6. Keep Supabase Storage credentials server-side and configure them as Worker secrets. Never put the service-role key in the Android app, source code, or Git.
7. Add Cloudflare bindings and migration/deploy instructions only after the Worker entrypoint and Durable Object are implemented.
8. Add tests for health checks, authenticated HTTP routes, WebSocket ticket validation, presence, typing, receipts, call signaling, and cross-isolate delivery. A successful build alone is not a deployment test.

## Important deployment prerequisites

- A Cloudflare account and a Worker deployment are still required.
- A Hyperdrive configuration must be created for the existing Supabase PostgreSQL database; its ID is environment-specific and must not be fabricated or committed.
- The two existing Supabase SQL migrations must be applied and verified.
- Worker secrets must be configured in Cloudflare's dashboard/CLI, not committed.
- Check current Cloudflare plan limits and any applicable usage charges before deployment. No deployment or paid resource creation is authorized by this code-preparation task.

## Acceptance criteria

Do not mark the backend as deployed until a real Worker URL is returned and verified by an external `/api/health` request, the database and private attachment bucket checks pass, and two authenticated clients can exchange WebSocket events.

## Official Cloudflare references

- Express on Workers: https://developers.cloudflare.com/workers/tutorials/deploy-an-express-app/
- Node.js HTTP server adapter: https://developers.cloudflare.com/workers/runtime-apis/nodejs/http/
- Hyperdrive with node-postgres: https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-drivers-and-libraries/node-postgres/
- WebSockets and Durable Objects: https://developers.cloudflare.com/workers/best-practices/
