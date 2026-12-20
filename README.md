# pixelmart-server

Express + strict TypeScript API for PixelMart. See `../docs/architecture.md` §8.2 for the target modular structure.

## Scripts

| Script | Purpose |
| --- | --- |
| `npm run dev` | Start the API with hot reload (`tsx watch`) |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm start` | Run the compiled server from `dist/` |
| `npm run typecheck` | Type-check without emitting |
| `npm test` | Run the server unit and integration tests (Node test runner) |
| `npm run ensure-indexes` | Idempotently create the baseline MongoDB indexes (release/deploy gate) |
| `npm run auth:smoke` | Smoke-test Better Auth flows using an in-memory adapter |
| `npm run admin:bootstrap` | Manually bootstrap or promote an Admin; never runs with the API |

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

## Endpoints

### Operational health checks

Both endpoints are unauthenticated, mounted outside `/api/v1`, and return `Cache-Control: no-store`. They return minimal status only and never expose configuration values, connection strings, credentials, stack traces or dependency internals.

- `GET /healthz` — process liveness only; does not touch MongoDB. Returns `200` with `{ "data": { "status": "ok", "timestamp": "..." } }` while the process is running, including when the database is unavailable.
- `GET /readyz` — readiness; pings MongoDB (required configuration is validated at startup). Returns `200` with `{ "data": { "status": "ready", "timestamp": "..." } }` when ready, or `503` with the standard error envelope `{ "error": { "code": "SERVICE_UNAVAILABLE", "message": "Service is not ready.", "requestId": "..." } }` when not ready.

`X-Request-Id` is echoed on both responses. `GET /api/v1/health` is not part of the API contract and is no longer served (it returns `404 NOT_FOUND`).
