# sandbox-mcp

Sandbox operations as an MCP tool server and HTTP API — Daytona workspaces, agent-style.

A thin service that exposes Daytona sandbox lifecycle, file ops, and app preview
to coding agents. An external agent platform (Scout, your own runtime) handles
planning and tool use; this layer does the sandbox work so you don't have to
reimplement it.

```
┌──────────┐   MCP stdio / HTTP    ┌──────────────┐    Daytona API
│  Agent   │ ────────────────────▶ │ sandbox-mcp  │ ────▶ │  Daytona    │
│ runtime  │ ◀──────────────────── │  (this repo) │ ◀──── │ workspaces │
└──────────┘        JSON-RPC       └──────────────┘            │
                                                          Checkpoints, file ops, previews
```

Two entry points, same tools:

- **MCP over stdio** — for local agent integrations (Claude, Cursor, custom runtimes).
- **Authenticated HTTP** — for hosted deployment on Scout, Render, or similar.

---

## Quickstart

Three commands to get running. That's it.

```bash
# 1. Clone and install
git clone <repo-url> && cd sandbox-mcp && npm install

# 2. Configure (minimum)
cp .env.example .env
# Fill in at least: DAYTONA_API_KEY

# 3. Run
npm run dev            # MCP stdio server
# or
npm run dev:http       # Authenticated HTTP server
```

For the HTTP server, API keys go in `SANDBOX_API_KEYS` (comma list) or
`SANDBOX_API_KEYS_JSON` (structured). See [Configuration](#configuration) for details.

---

## What you get

Each tool maps to a concrete Daytona operation. Here's the full surface, split by
entry point:

### MCP tools

| Tool | Scope | What it does |
|---|---|---|
| `sandbox_start` | `write` | Start or reuse a Daytona sandbox |
| `sandbox_status` | — | Get current sandbox status |
| `sandbox_reset` | `write` | Clear cached sandbox state (doesn't delete the workspace) |
| `sandbox_destroy` | `write` | Delete the Daytona workspace, reclaiming it |
| `sandbox_archive` | `write` | Archive the workspace (recoverable, lighter than destroy) |
| `sandbox_create_checkpoint` | `write` | Snapshot a running sandbox into a named checkpoint |
| `sandbox_list_checkpoints` | `read` | List tenant-owned checkpoints |
| `sandbox_resume_checkpoint` | `write` | Resume a checkpoint into a new named sandbox |
| `sandbox_list_files` | — | List files at a path in the sandbox |
| `sandbox_read_file` | — | Read a file from the sandbox |
| `sandbox_write_file` | `write` | Write a file into the sandbox |
| `sandbox_pull_files` | — | Pull multiple files in one call (base64-safe for binary) |
| `sandbox_push_files` | `write` | Push multiple files in one call |
| `sandbox_run_command` | `exec` | Run a shell command inside the sandbox |
| `sandbox_run_app` | `exec` | Start the app in `app/` and return a preview URL |
| `sandbox_preview` | — | Get a preview URL for a running app on a given port |

Full input/output schemas: see [API_REFERENCE.md](./API_REFERENCE.md).

### HTTP endpoints

All endpoints require `Authorization: Bearer <api_key>` except `/health`
(public) and `GET /metrics` (management bearer, not tenant keys).

| Method | Path | Scope | Description |
|---|---|---|---|
| `GET` | `/health` | — | Health check, no auth required |
| `GET` | `/metrics` | management | Telemetry snapshot (requires `ADMIN_TOKEN`/`SANDBOX_MANAGEMENT_KEY`) |
| `GET` | `/sandbox/status` | `read` | Current sandbox status |
| `POST` | `/sandbox/start` | `write` | Start or reuse a sandbox |
| `POST` | `/sandbox/reset` | `write` | Clear cached sandbox state |
| `POST` | `/sandbox/destroy` | `write` | Delete the Daytona workspace |
| `POST` | `/sandbox/archive` | `write` | Archive the workspace |
| `POST` | `/sandbox/checkpoints` | `write` | Create a checkpoint |
| `GET` | `/sandbox/checkpoints` | `read` | List checkpoints |
| `POST` | `/sandbox/resume` | `write` | Resume a checkpoint into a new sandbox |
| `POST` | `/sandbox/list-files` | `read` | List files |
| `POST` | `/sandbox/read-file` | `read` | Read a file |
| `POST` | `/sandbox/write-file` | `write` | Write a file |
| `POST` | `/sandbox/pull-files` | `read` | Pull multiple files |
| `POST` | `/sandbox/push-files` | `write` | Push multiple files |
| `POST` | `/sandbox/run-command` | `exec` | Run a shell command (accepts `X-Sandbox-Env-*` headers) |
| `POST` | `/sandbox/run-app` | `exec` | Start app, return preview URL (accepts `X-Sandbox-Env-*` headers) |
| `POST` | `/sandbox/preview` | `read` | Get preview URL for a port |
| `GET` | `/sandbox/snapshots` | `read` | List curated base snapshots |
| `GET` | `/admin/ui` | — | Admin panel (static; all its data calls require the management bearer) |

**Passing secrets to commands.** `run-command` and `run-app` accept
per-request environment variables as `X-Sandbox-Env-<NAME>` headers (e.g.
`X-Sandbox-Env-GITHUB_TOKEN`), injected only into that request's command so
sandbox tools can use them. Env is per-command and never persisted; a
defense-in-depth blocklist rejects process/linker/infra vars; values are
treated as secrets (never logged or echoed). Works over both REST and MCP
(set them as static headers on the MCP connection, alongside `Authorization`).
Details and limits in [API_REFERENCE.md](./API_REFERENCE.md).

Full request/response examples: see [API_REFERENCE.md](./API_REFERENCE.md).

---

## How it works

The architecture is intentionally thin:

1. **Daytona** provides the sandbox runtime (the actual dev environments).
2. **sandbox-mcp** is a translation layer — it wraps Daytona's API with a stable
   interface that agents can call regardless of Daytona's evolution.
3. **Your agent platform** (Scout, custom runtime, etc.) orchestrates the
   planning and tool selection. It talks to this service via MCP stdio or HTTP.

Why not just use Daytona directly? Three reasons:

- **Abstraction.** Daytona's API changes. This service has a stable surface so
  agent code doesn't break every time Daytona adds a field.
- **Multi-tenant isolation.** Each API key maps to one tenant namespace with
  its own sandbox scope. Daytona itself doesn't provide this.
- **Checkpointing.** Create tenant-owned point-in-time snapshots, resume them
  into new named sandboxes. Daytona's native snapshots are operator-managed;
  this adds tenant-owned checkpoints on top.

---

## Multi-tenant behavior

One API key = one tenant. A tenant can manage multiple named sandboxes.

```
Tom + sandbox=default       → Tom's default workspace
Tom + sandbox=crm-prototype → Tom's CRM prototype workspace
Bill + sandbox=default      → Bill's default workspace (completely isolated)
```

Different tenants are isolated from each other. Different sandbox names under the
same tenant are also isolated. Stdio mode uses `default` for both tenant and sandbox.

---

## Configuration

### Minimum environment

```env
DAYTONA_API_KEY=
DAYTONA_API_URL=https://app.daytona.io/api
DAYTONA_TARGET=us
```

### API keys (HTTP server)

The simplest option is a comma-separated list:

```env
SANDBOX_API_KEYS=client-key-1,client-key-2
```

For managed deployments with scopes and named identities:

```env
SANDBOX_API_KEYS_JSON=[{"name":"scout-client","key":"replace-me","scopes":["read","write","exec"]}]
```

Structured JSON is preferred for production — stable key names become tenant
identities.

### Admin panel

With a management key configured (`ADMIN_TOKEN`, or `SANDBOX_MANAGEMENT_KEY`
as fallback), a zero-build control-plane UI is served at **`/admin/ui`**.
Unlock it with the management key, then create tenant accounts, issue managed
API keys, and hand off credentials from a one-time screen (secret + ready-made
`curl` + MCP client config). Notes:

- The key is held in tab memory; "Remember for this tab" opts into
  `sessionStorage` (never `localStorage`, never URLs). It is `sessionStorage`
  by choice — tab-scoped and cleared on close — but any XSS in this origin
  could read it; the panel ships a `default-src 'none'` CSP and builds all DOM
  from text to keep that surface closed.
- Issued secrets are shown exactly once; the server stores only a scrypt hash.
- The static assets themselves are public (they contain no secrets or data);
  every data call goes to `/management/*`, which enforces the bearer. The
  panel 404s when no management key is configured.

### Self-serve signup (invite codes)

Off by default. With `SIGNUP_ENABLED=true`, a public signup page + JSON API
are served at **`/signup`**: a visitor redeems an operator-minted invite code,
picks a slug, and registers an ES256 public key — by default generated in
their browser with WebCrypto, so the private key never touches the server.
They then mint their own short-lived JWTs on the existing auth rails.

Operator runbook:

1. **Mint** — admin panel → Invites → "Mint invite" (or `POST /admin/invites`).
   Codes are single-use unless you raise `maxRedemptions`; optional expiry and
   per-invite capability overrides. The plaintext (`inv_…`) is shown once;
   the server stores a scrypt hash. Invite admin works while signup is off,
   so you can pre-mint before flipping the flag.
2. **Distribute** — copy the ready-made invitation message from the mint
   screen (it includes the `/signup` URL and the code).
3. **Revoke** — Invites list → Revoke; in-flight redemptions lose the race
   atomically. Self-signup accounts carry a provenance badge in the panel.

Security notes:

- New accounts get conservative defaults (`maxSandboxes: 1`,
  `maxCheckpoints: 3`, no persistence, no custom images); override globally
  with `SIGNUP_DEFAULT_CAPABILITIES` (JSON, validated at boot) or per-invite.
- Signup has its **own** per-client failure budget (5 per 15 min by default)
  keyed with the same `TRUST_PROXY` semantics as the auth limiter but never
  sharing its bucket — signup spam cannot lock anyone out of the data plane.
  Like the auth limiter it is per-replica and in-memory.
- Codes are 128-bit and stored hashed; the invite is checked **before** the
  slug, so tenant slugs cannot be enumerated without a valid code. Submitted
  private keys are rejected and never stored.
- The file backend consumes redemptions atomically only within one process —
  the existing single-replica caveat extends to invites; use Postgres for
  multi-replica deployments.
- If a signup crashes mid-flight the account is left `disabled` (inert) or an
  operator-visible `signup.orphan` audit event is emitted; in the rare
  consumed-but-failed case, re-issue the user a fresh invite.
- Smoke test a deployment: `npm run smoke:signup` (needs `SIGNUP_ENABLED=true`
  and a management key).

### Production behavior

- **Config precedence.** Real environment variables always win over `.env`;
  only `./.env` in the working directory is read (parent directories are not
  searched).
- **Request limits.** JSON bodies are capped: 10 MiB on the data plane and
  `/mcp` (`SANDBOX_MAX_BODY_BYTES`), 256 KiB on the management API
  (`MANAGEMENT_MAX_BODY_BYTES`); oversized requests get `413`. Field bounds:
  paths ≤ 4096 chars, names ≤ 256, commands ≤ 64 KiB, ≤ 200 paths per pull,
  ≤ 100 files per push.
- **Auth rate limiting.** After 10 failed authentications per minute
  (`RATE_LIMIT_AUTH_FAILURES` / `RATE_LIMIT_WINDOW_MS`), a client IP gets
  `429` + `Retry-After` on all further auth attempts — including valid keys —
  until the window expires. The limiter is per-replica and in-memory. Client
  IP is the socket address; set `TRUST_PROXY=true` behind a load balancer to
  use the rightmost `X-Forwarded-For` hop instead (never enabled by default —
  leftmost hops are client-supplied and spoofable). Only set `TRUST_PROXY=true`
  when a proxy actually fronts the service: with direct client connections it
  lets callers mint arbitrary rate-limit buckets via a forged header.
- **Graceful shutdown.** SIGTERM/SIGINT stops accepting, drains in-flight
  requests, closes the Postgres pool, and exits 0 (10 s hard deadline), so
  deploys don't drop work.
- **MCP sessions** expire after 30 minutes idle (`MCP_SESSION_TTL_MS`).
  Sessions are per-replica; multi-replica MCP needs sticky routing.
- **Postgres SSL.** `PGSSL=true` / `PGSSLMODE=require` accept the server cert
  without verification (the out-of-the-box Render setup). Use
  `PGSSLMODE=verify-full` for real certificate verification. Pool timeouts:
  `PG_CONNECT_TIMEOUT_MS` (10 s), `PG_IDLE_TIMEOUT_MS` (30 s),
  `PG_STATEMENT_TIMEOUT_MS` (30 s).

### Reference docs

- [API_REFERENCE.md](./API_REFERENCE.md) — full request/response examples for all endpoints and tools.
- [MANAGED_API_KEYS_MIGRATION.md](./MANAGED_API_KEYS_MIGRATION.md) — managed API-key rollout guidance.
- [RELEASE_CHECKLIST.md](./RELEASE_CHECKLIST.md) — deployment checklist.

### Optional settings

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP server port |
| `HOST` | `0.0.0.0` | HTTP bind address |
| `ADMIN_TOKEN` | — | Control-plane bearer (management API, `/metrics`, admin panel) |
| `SANDBOX_MANAGEMENT_KEY` | — | Fallback control-plane bearer when `ADMIN_TOKEN` is unset |
| `SANDBOX_ALLOWED_SNAPSHOTS` | — | Comma-separated allowlist of Daytona base snapshots |
| `SANDBOX_DEFAULT_SNAPSHOT` | — | Must be in `SANDBOX_ALLOWED_SNAPSHOTS` |
| `SANDBOX_MAX_CHECKPOINTS_PER_TENANT` | `10` | Cap on non-deleted checkpoints per tenant |
| `SANDBOX_CHECKPOINT_TIMEOUT_SECONDS` | `300` | Default timeout for checkpoint creation |
| `SANDBOX_STATE_DIR` | — | Persistence directory for tenant sandbox IDs |
| `STATE_BACKEND` | `file` | State backend: `file`, `lmdb`, or `postgres` |
| `DATABASE_URL` | — | Postgres connection string (used when `STATE_BACKEND=postgres`) |
| `SANDBOX_MAX_BODY_BYTES` | `10485760` | Request-body cap for data plane and `/mcp` |
| `MANAGEMENT_MAX_BODY_BYTES` | `262144` | Request-body cap for the management API |
| `RATE_LIMIT_AUTH_FAILURES` | `10` | Failed auths per window before `429` |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate-limit window |
| `SIGNUP_ENABLED` | `false` | Public invite-code signup at `/signup` (page + API) |
| `SIGNUP_DEFAULT_CAPABILITIES` | built-in | JSON capability object for self-signup accounts (validated at boot) |
| `SIGNUP_RATE_LIMIT_ATTEMPTS` | `5` | Failed signup attempts per window before `429` (dedicated budget) |
| `SIGNUP_RATE_LIMIT_WINDOW_MS` | `900000` | Signup rate-limit window |
| `TRUST_PROXY` | `false` | Use rightmost `X-Forwarded-For` hop as client IP |
| `MCP_SESSION_TTL_MS` | `1800000` | Idle MCP session eviction |
| `PG_CONNECT_TIMEOUT_MS` | `10000` | Postgres connection acquisition timeout |
| `PG_IDLE_TIMEOUT_MS` | `30000` | Postgres idle client timeout |
| `PG_STATEMENT_TIMEOUT_MS` | `30000` | Postgres per-statement timeout |

---

## State backends

Durable state (tenant→sandbox mappings, managed accounts) lives behind a ports &
adapters boundary. Pick one with `STATE_BACKEND`:

| Backend | Value | Store | Scale |
|---|---|---|---|
| File | `file` or unset | JSON on disk | Single-node |
| LMDB | `lmdb` | Memory-mapped embedded KV | Single-node, fast |
| Postgres | `postgres` | Networked relational DB | **Multi-replica** |

- `STATE_BACKEND=lmdb` uses `LMDB_PATH` or `${SANDBOX_STATE_DIR}/sandbox-state.lmdb`.
- `STATE_BACKEND=postgres` self-migrates on boot (guarded by advisory locks for
  concurrent replicas). `/health` reports DB reachability. Legacy file/LMDB state
  imports once on first boot when the target is empty.
- Only Postgres unlocks horizontal scale: shared DB, serialized lifecycle ops,
  and SQL quota counts (no in-memory cache). With Postgres, persistent disk isn't required.

---

## Deploy

### Render

A `render.yaml` blueprint is included. It configures Docker deploys, `/health`
as the health check, and a persistent disk at `/var/data` for `SANDBOX_STATE_DIR`.

```bash
# Deploy via Render dashboard with the included render.yaml
# Or set env vars directly: DAYTONA_API_KEY, DAYTONA_TARGET, SANDBOX_API_KEYS
```

### Scout

```bash
npm test
./scripts/deploy-scout.sh
```

Sets `SCOUTOS_LIVE_API_KEY` and `SCOUTOS_LIVE_SUBDOMAIN` in `.env`, then packages
the committed git ref and deploys to `scoutos.live`. Override env allowlist with
`SCOUT_DEPLOY_ENV_KEYS=KEY1,KEY2,...`.

### Docker

```bash
docker build -t sandbox-mcp .
docker run --rm -it -p 3000:3000 \
  -e DAYTONA_API_KEY=... \
  -e DAYTONA_TARGET=us \
  -e SANDBOX_API_KEYS=replace-me \
  sandbox-mcp
```

HTTP server by default.

---

## Example agent workflow

An external agent typically does this:

```
1. sandbox_start           → get a fresh Daytona workspace
2. sandbox_list_files      → inspect what's there
3. sandbox_write_file      → write app code into app/
4. sandbox_run_command     → cd app && npm install
5. sandbox_run_app         → start the app, get a preview URL
6. sandbox_create_checkpoint → save state before a big change
7. (make changes...)
8. sandbox_resume_checkpoint → restore the saved state as a new sandbox
```

Apps launch on port `4646` by default to avoid the `3000`/`3001` collision.
Override with the `preview` tool.

---

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | Run MCP stdio server (tsx) |
| `npm run dev:http` | Run HTTP server (tsx) |
| `npm run build` | Compile TypeScript |
| `npm test` | Build + run full test suite |
| `npm start` | Run compiled MCP stdio server |
| `npm run start:http` | Run compiled HTTP server |
| `npm run smoke:scout` | Hit deployed Scout `/health` and authenticated `/sandbox/status` |
| `npm run smoke:checkpoint` | Live Daytona checkpoint smoke (needs `CHECKPOINT_SMOKE_LIVE=true`) |
| `npm run smoke:signup` | Invite → signup → JWT → data-plane smoke (needs `SIGNUP_ENABLED=true`) |
| `./scripts/deploy-scout.sh [ref]` | Package and deploy to scoutos.live |

---

## Current limitations

Honesty check — things that work and things that don't yet:

- API key auth is env-backed only (no managed dashboard yet).
- No explicit app stop/restart tool.
- No built-in policy enforcement beyond the tool surface itself.
- Scope enforcement (`read`/`write`/`exec`) is implemented but not yet granular enough for complex multi-agent setups.
- Concurrency locking for simultaneous lifecycle calls on the same tenant+sandbox can be improved.

## Good next steps

- Add sandbox restart / stop helpers.
- Add optional file search helper.
- Per-tenant+sandbox lifecycle locking for hardening concurrent traffic.
- Test directly with Scout agents and Render-hosted MCP clients.
