# pixelmart-server

Express + strict TypeScript API for PixelMart. See `../docs/architecture.md` §8.2 for the target modular structure.

## Features and technology

- Express 5 modular REST API with strict TypeScript and Zod validation.
- MongoDB native driver and Better Auth sessions, JWTs and role based access.
- Stripe Checkout and payment reconciliation; private S3 compatible delivery storage.
- Catalog, cart, checkout, orders, downloads, seller, admin and optional AI modules.
- Health and readiness endpoints, request IDs, rate limits and centralized errors.

## Frequently asked questions

1. **What is this service?** The authoritative API behind the PixelMart storefront.
2. **Which Node version is supported?** Node.js 22.
3. **How do I run it locally?** Copy `.env.example` to `.env`, configure local values, then run `npm run dev`.
4. **Where are customer deliverables stored in production?** In a private S3 compatible bucket, such as Cloudflare R2; public access must stay blocked.
5. **How do I check release readiness?** Run `npm run typecheck`, `npm test`, and `npm run build`; verify `/readyz` after deployment.

## Scripts

| Script | Purpose |
| --- | --- |
| `npm run dev` | Start the API with hot reload (`tsx watch`) |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm start` | Run the compiled server from `dist/` |
| `npm run typecheck` | Type-check without emitting |
| `npm test` | Run the server unit and integration tests (Node test runner) |
| `npm run ensure-indexes` | Idempotently create the baseline MongoDB indexes (release/deploy gate) |
| `npm run categories:seed -- --confirm` | Idempotently add the baseline active categories |
| `npm run auth:smoke` | Smoke-test Better Auth flows using an in-memory adapter |
| `npm run admin:bootstrap` | Manually bootstrap or promote an Admin; never runs with the API |

## Vercel deployment

Set the Vercel project **Root Directory** to `pixelmart-server`. The repository
root rewrite in `vercel.json` sends requests to the serverless entry point at
`api/index.ts`, which forwards them to the existing Express app. The Express
route mounts remain unchanged, including `/api/v1/*` and `/api/auth/*`.

Configure the server variables listed below in Vercel Project Settings →
Environment Variables for each environment you use. At minimum, provide
`NODE_ENV=production`, `MONGODB_URI`, `DB_NAME`, `BETTER_AUTH_URL` (the deployed
origin ending in `/api/auth`), and a unique `BETTER_AUTH_SECRET` of at least 32
characters. Configure `TRUSTED_ORIGINS` for the browser origins when using
cross-origin requests. Set payment and OAuth variables only when those
integrations are enabled.

Server project variable groups:

- Required core: `NODE_ENV`, `MONGODB_URI`, `DB_NAME`, `BETTER_AUTH_URL`,
  `BETTER_AUTH_SECRET`.
- Private R2 storage: `STORAGE_DRIVER=s3`, `S3_ENDPOINT`, `S3_REGION`,
  `S3_BUCKET_PRIVATE`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`. For R2 use
  the account’s S3 API endpoint and region `auto`.
- AI: `AI_PROVIDER=openai-compatible`, `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`,
  and `AI_IP_HASH_SECRET`. To show and enable admin moderation assistance, also
  set `FEATURE_AI_MODERATION_ASSIST=true`. Seller listing assistance uses the
  same configured provider. Keep these variables server-only.
- Stripe (optional, all four together): `STRIPE_SECRET_KEY`,
  `STRIPE_WEBHOOK_SECRET`, `STRIPE_SUCCESS_URL`, `STRIPE_CANCEL_URL`.
- Google OAuth (optional, both together): `GOOGLE_CLIENT_ID` and
  `GOOGLE_CLIENT_SECRET`.
- Cross-origin browser access: `TRUSTED_ORIGINS` is the comma-separated list
  of exact client origins. `TRUST_PROXY_HOPS` may be set for the deployment’s
  known proxy topology. `PORT` is used only by local `npm start`.

Other supported server settings include `JWT_ISSUER`, `JWT_AUDIENCE`,
`JWT_TTL_SECONDS`, `JWT_JWKS_URL`, `JWT_ROTATION_INTERVAL_SECONDS`,
`JWT_GRACE_PERIOD_SECONDS`, `SESSION_EXPIRES_IN_SECONDS`,
`SESSION_UPDATE_AGE_SECONDS`, `COOKIE_DOMAIN`, `MARKETPLACE_CURRENCY`,
`UPLOAD_MAX_BYTES`, `UPLOAD_ALLOWED_MIME_TYPES`, upload/auth rate-limit
settings, the AI timeout/output/daily-cap settings, `FEATURE_AI_RECOMMENDATIONS`,
and `FEATURE_AI_MODERATION_ASSIST`. Admin bootstrap variables are for the
one-off bootstrap command and should not be configured for the running API.

For private uploads, set `STORAGE_DRIVER=s3`, `S3_ENDPOINT` to the Cloudflare R2
S3 API endpoint, `S3_REGION=auto`, `S3_BUCKET_PRIVATE` to the private R2 bucket,
and the R2 access key pair in `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`.
Keep the bucket private and scope the token to the required object operations.
Vercel injects these values into the function environment; no secrets belong in
the repository. Production configuration validation rejects local filesystem
storage, so uploaded deliverables remain in R2 across serverless invocations.

Deploy from the Vercel CLI while in `pixelmart-server`, or connect the
repository and select that root directory in the Vercel project. Use the
Vercel **Other** Framework Preset with Node.js 22.x and leave the build
configuration overrides off. Do not use the Express preset: its automatic
server detection treats `src/app.ts` as a default-export entrypoint instead of
using `api/index.ts`. Vercel detects the serverless function from
`api/index.ts`; no separate long-running `npm start` process is required. Local
development remains `npm run dev`, and staging remains `npm run dev:staging`.

## Environment

Copy `.env.example` to `.env` and adjust values. Configuration is validated with Zod at startup; the process exits on missing or malformed values without printing secrets.

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `NODE_ENV` | No | `development` | `development` \| `test` \| `production` |
| `PORT` | No | `4000` | HTTP listen port |
| `TRUST_PROXY_HOPS` | No | `0` | Trusted reverse-proxy hops (never trust all proxies) |
| `TRUSTED_ORIGINS` | No | `http://localhost:3000` in `.env.example` | Comma-separated exact client origins; empty keeps CORS disabled (same-origin topology) |
| `BETTER_AUTH_URL` | Yes | — | Public auth base URL ending in `/api/auth` |
| `BETTER_AUTH_SECRET` | Yes | — | Random server-only secret, at least 32 characters |
| `JWT_ISSUER` / `JWT_AUDIENCE` | No | Better Auth public origin | JWT verification claims |
| `JWT_TTL_SECONDS` | No | `900` | JWT lifetime; bounded to 60–86400 seconds |
| `JWT_JWKS_URL` | No | `${BETTER_AUTH_URL}/jwks` | Public JWKS URL for token verifiers |
| `SESSION_EXPIRES_IN_SECONDS` | No | `604800` | Persistent MongoDB session lifetime |
| `SESSION_UPDATE_AGE_SECONDS` | No | `86400` | Sliding session refresh interval |
| `COOKIE_DOMAIN` | No | — | Set only for an approved same-site subdomain deployment |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | No | — | Optional; both must be configured to enable Google OAuth |
| `STORAGE_DRIVER` | No | `local` | `local` for development; production must use `s3` |
| `STORAGE_LOCAL_ROOT` | No | — | Private local directory outside both web roots; example is in `.env.example` |
| `S3_ENDPOINT` / `S3_REGION` / `S3_BUCKET_PRIVATE` | For `s3` | — / `us-east-1` / — | S3-compatible private bucket; endpoint may be omitted for AWS S3 |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | No | — | Optional as a pair when workload/instance credentials are used |
| `UPLOAD_MAX_BYTES` | No | `52428800` | Hard upload cap (50 MiB; maximum configurable cap 100 MiB) |
| `UPLOAD_ALLOWED_MIME_TYPES` | No | PDF, JPEG, PNG, WebP, MP3, MP4, WebM | Must be a subset of server-supported binary formats |
| `UPLOAD_RATE_LIMIT_WINDOW_SECONDS` / `UPLOAD_RATE_LIMIT_MAX` | No | `60` / `10` | Per-seller deliverable upload attempt limit |

### Private deliverable storage

For local development, keep `STORAGE_DRIVER=local` and use the sample
`STORAGE_LOCAL_ROOT=../pixelmart-private-storage`. Start the API from
`pixelmart-server`; the directory is private, outside the client/server web
roots, and is never exposed by a static route.

For deployment, set `NODE_ENV=production` and `STORAGE_DRIVER=s3`. Create a
private S3-compatible bucket with public access blocked and default encryption
enabled. Supply `S3_BUCKET_PRIVATE`, `S3_REGION`, and (for R2/MinIO) `S3_ENDPOINT`.
Provide either a workload role or the server-only `S3_ACCESS_KEY_ID` and
`S3_SECRET_ACCESS_KEY` pair with object read/write/delete scope. Never put these
values in the client environment. `PUT /api/v1/seller/products/:id/deliverable`
accepts one PDF, JPEG, PNG, WebP, MP3, MP4 or WebM file up to 50 MiB by default.
`GET /api/v1/downloads/:productId` streams private files through the API after
checking the signed-in Buyer or Seller's active entitlement, paid order and
payment, matching order item, and exact approved product version. The endpoint
does not return storage keys or URLs. The API process needs read access to
private objects in addition to the upload/delete permissions above. Downloads
are limited to 30 requests per user per minute per API process; deployments
with multiple API replicas should also enforce a shared rate limit at the
gateway or another distributed limiter.

Auth routes are served at `/api/auth/*`. Email/password registration enforces 6–128 character passwords containing at least one uppercase and one lowercase letter; role and account governance fields are server-managed. Email verification and password recovery routes are disabled. The JWT plugin publishes keys at `/api/auth/jwks` and issues session-bound tokens at `GET /api/auth/token`.

### Admin bootstrap

There is no public Admin registration or role-escalation endpoint. To promote an
existing account, set `ADMIN_BOOTSTRAP_EMAIL` and `ADMIN_BOOTSTRAP_REASON`, then
run `npm run admin:bootstrap`. To create the initial account, also provide
`ADMIN_BOOTSTRAP_NAME` and `ADMIN_BOOTSTRAP_PASSWORD` through a secure environment
or secret manager; passwords must be 6–128 characters and contain uppercase and
lowercase letters. Do not put production
credentials in shell history or commit them. The command is repeatable: an
already-active Admin is left unchanged, while blocked or deleted accounts are
refused. It logs only the account id and outcome.

Future user-management endpoints must protect the last active Admin in a
MongoDB transaction: count other active, unblocked Admins and perform the
guarded target change in the same transaction, incrementing the acting Admin's
`governanceRevision` to serialize concurrent governance operations. Never commit
a change that leaves zero active Admins; see `../docs/authentication.md` §8.2.

### Product category seed

The public category endpoint reads active, non-deleted documents from the
`categories` collection. If that collection has no categories, create them
manually with:

```powershell
npm run categories:seed -- --confirm
```

The command uses the configured `MONGODB_URI` and `DB_NAME`. Review those values
before running it, especially when they point to a production database. The
explicit `--confirm` flag is required for every execution, and production also
requires `--confirm-production`:

```powershell
npm run categories:seed -- --confirm --confirm-production
```

An active, unblocked Admin account must already exist; the seed uses that
account's ID for the category audit fields. If needed, bootstrap the Admin
first with the procedure above. Categories are upserted by their stable slug,
so rerunning the command does not create duplicates or overwrite existing
category records.

## Endpoints

### Operational health checks

Both endpoints are unauthenticated, mounted outside `/api/v1`, and return `Cache-Control: no-store`. They return minimal status only and never expose configuration values, connection strings, credentials, stack traces or dependency internals.

- `GET /healthz` — process liveness only; does not touch MongoDB. Returns `200` with `{ "data": { "status": "ok", "timestamp": "..." } }` while the process is running, including when the database is unavailable.
- `GET /readyz` — readiness; pings MongoDB (required configuration is validated at startup). Returns `200` with `{ "data": { "status": "ready", "timestamp": "..." } }` when ready, or `503` with the standard error envelope `{ "error": { "code": "SERVICE_UNAVAILABLE", "message": "Service is not ready.", "requestId": "..." } }` when not ready.

`X-Request-Id` is echoed on both responses. `GET /api/v1/health` is not part of the API contract and is no longer served (it returns `404 NOT_FOUND`).
