# sandbox-mcp

A minimal Daytona-backed sandbox service that exposes sandbox operations to coding agents over MCP stdio and a small authenticated HTTP API.

This project is a spike intended to make Daytona workspaces agent-friendly without building a custom agent runtime in the middle. The idea is to let an external agent platform such as Scout orchestrate dialogue, planning, and tool use, while this server provides the concrete sandbox capabilities.

## What it provides

The project exposes the same sandbox operations in two forms:

- **MCP over stdio** for local agent integrations
- **Authenticated HTTP API** for hosted deployment on platforms such as scoutos.live

Both entrypoints expose the same core operations:

- `sandbox_start`
- `sandbox_status`
- `sandbox_reset`
- `sandbox_destroy`
- `sandbox_archive`
- `sandbox_create_checkpoint`
- `sandbox_list_checkpoints`
- `sandbox_resume_checkpoint`
- `sandbox_list_files`
- `sandbox_read_file`
- `sandbox_write_file`
- `sandbox_pull_files`
- `sandbox_push_files`
- `sandbox_run_command`
- `sandbox_run_app`
- `sandbox_preview`

These tools let an agent:
- create or reuse a Daytona sandbox
- create tenant-owned checkpoints from running sandboxes and resume them into new named sandboxes
- inspect files
- edit files
- pull and push multiple generated files/assets in one call
- run shell commands
- start an application in `app/`
- obtain a preview URL for display in a UX frame

By default, apps are launched on port `4646` to avoid the common local collisions around `3000` and `3001`. The preview tool remains overridable by port.

## Why this exists

Instead of building a custom planner / executor / approval runtime inside an app backend, this spike explores a simpler architecture:

1. Daytona is exposed as an MCP tool server.
2. Scout or another agent runtime acts as the middle layer.
3. The frontend talks to the agent runtime.
4. The agent runtime calls these sandbox tools directly.

This keeps the sandbox layer focused and makes it easier to iterate on the agent UX independently.

## Transport

This repo now supports two entrypoints:

- **stdio MCP server** for local agent integrations
- **HTTP JSON server** for hosted deployment

The hosted HTTP server is intentionally simple. It accepts a bearer token in the standard header form:

```http
Authorization: Bearer <api_key>
```

API keys are configured via environment variables for now.

For a compact hosted reference, see [`API_REFERENCE.md`](./API_REFERENCE.md).

For managed API-key rollout guidance, see [`MANAGED_API_KEYS_MIGRATION.md`](./MANAGED_API_KEYS_MIGRATION.md) and [`RELEASE_CHECKLIST.md`](./RELEASE_CHECKLIST.md).

## HTTP API reference

All sandbox HTTP endpoints require:

```http
Authorization: Bearer <api_key>
Content-Type: application/json
```

### `GET /health`
Health check. Does not require auth.

Returns `200` even before the service is fully configured so hosted platforms can keep the app alive long enough for dashboard-based env setup. When `STATE_BACKEND=postgres`, the response includes a `backend` object reporting Postgres reachability.

Example response before API keys are configured:

```json
{
  "ok": true,
  "configured": false,
  "commit": "unknown",
  "auth": {
    "apiKeysConfigured": 0
  },
  "backend": null
}
```

### `GET /sandbox/status`
Return the current sandbox status.

Optional query parameter:

```text
?sandbox=crm-prototype
```

If omitted, the sandbox name defaults to `default` for the authenticated client identity.

### `GET /sandbox/snapshots`
List curated Daytona base snapshots/templates this deployment allows tenants to use when creating new sandboxes. Requires the `read` scope.

Example response:

```json
{
  "snapshots": [
    { "name": "browser" },
    { "name": "node" }
  ],
  "defaultSnapshot": "browser"
}
```

Only configured allowlisted snapshots are returned; arbitrary Daytona organization snapshots are not exposed. This endpoint lists curated templates only; it never lists user-created checkpoints.

### User checkpoints vs curated snapshots

Curated snapshots/templates are operator-configured base stacks for `sandbox_start`. User checkpoints are tenant-created point-in-time snapshots of a running sandbox. Checkpoint APIs return public checkpoint ids and never accept or expose raw Daytona snapshot names. In-place restore is not supported in the MVP; resume always creates a new named sandbox and rejects target sandbox collisions.

### `POST /sandbox/checkpoints`
Create a checkpoint from a running sandbox. Requires `write` scope.

```json
{
  "sandbox": "crm-prototype",
  "name": "before-refactor",
  "description": "optional note",
  "timeoutSeconds": 300
}
```

Example response:

```json
{
  "checkpoint": {
    "id": "2b6c...",
    "name": "before-refactor",
    "description": "optional note",
    "sourceSandboxName": "crm-prototype",
    "sourceSandboxId": "sbx-123",
    "state": "ready",
    "createdAt": "2026-06-23T00:00:00.000Z",
    "updatedAt": "2026-06-23T00:00:10.000Z"
  }
}
```

### `GET /sandbox/checkpoints`
List tenant-owned checkpoints. Requires `read` scope. Results are sorted newest-first and exclude deleted checkpoints.

Optional query parameter:

```text
?sandbox=crm-prototype
```

### `POST /sandbox/resume`
Resume a ready checkpoint into a new named sandbox. Requires `write` scope.

```json
{
  "checkpointId": "2b6c...",
  "sandbox": "crm-prototype-from-checkpoint"
}
```

If the target sandbox already exists, the request is rejected; use a different name or destroy/archive the existing sandbox first.

### `POST /sandbox/start`
Start or reuse the configured sandbox.

Optional request body:

```json
{
  "sandbox": "crm-prototype",
  "snapshot": "browser"
}
```

If omitted, the sandbox name defaults to `default` for the authenticated client identity. `snapshot` is optional and only applies when creating a new sandbox. If the named sandbox already exists, destroy/archive it first or use a new sandbox name before selecting a different snapshot.

If the persisted Daytona sandbox reference is stale, archived, or no longer authorized, the service now clears that cached state and creates a fresh sandbox automatically.

### `POST /sandbox/reset`
Clear cached sandbox state. The next `sandbox/start` will create or re-resolve a fresh Daytona sandbox. This does **not** delete the Daytona workspace; use `sandbox/destroy` to tear it down and reclaim the remote resource.

Optional request body:

```json
{
  "sandbox": "crm-prototype"
}
```

### `POST /sandbox/destroy`
Delete the Daytona workspace for this tenant/sandbox and clear local state. This actually reclaims the remote sandbox (unlike `reset`). Idempotent: returns `not_started` if no sandbox is mapped, and treats an already-gone workspace as success. Requires the `write` scope.

### `POST /sandbox/archive`
Archive the Daytona workspace for this tenant/sandbox and clear local state. Lighter than `destroy`: the workspace stays recoverable on the Daytona side. Idempotent. Requires the `write` scope.

### `POST /sandbox/list-files`
```json
{
  "sandbox": "crm-prototype",
  "path": "."
}
```

### `POST /sandbox/read-file`
```json
{
  "sandbox": "crm-prototype",
  "path": "app/index.js"
}
```

### `POST /sandbox/write-file`
```json
{
  "sandbox": "crm-prototype",
  "path": "app/index.js",
  "content": "console.log('hello')"
}
```

### `POST /sandbox/pull-files`
```json
{
  "sandbox": "crm-prototype",
  "paths": ["app/public/logo.png", "app/data.json"],
  "encoding": "base64"
}
```

### `POST /sandbox/push-files`
```json
{
  "sandbox": "crm-prototype",
  "files": [
    { "path": "app/data.json", "content": "{\"ok\":true}" },
    { "path": "app/public/logo.png", "content": "iVBORw0KGgo=", "encoding": "base64" }
  ]
}
```

### `POST /sandbox/run-command`
```json
{
  "sandbox": "crm-prototype",
  "command": "cd app && npm install"
}
```

### `POST /sandbox/run-app`
Start the app in `app/` and return status with `previewUrl`.

### `POST /sandbox/preview`
```json
{
  "sandbox": "crm-prototype",
  "port": 4646
}
```

## MCP tool reference

### `sandbox_list_snapshots`
List curated Daytona base snapshots/templates allowed for new sandbox creation. Requires the `read` scope.

**Input:**
```json
{}
```

**Output:** snapshot list JSON with optional `defaultSnapshot`.

### `sandbox_create_checkpoint`
Create a tenant-owned checkpoint from a running sandbox. Requires `write` scope.

**Input:**
```json
{
  "sandbox": "crm-prototype",
  "name": "before-refactor",
  "description": "optional note",
  "timeoutSeconds": 300
}
```

**Output:** public checkpoint JSON; raw Daytona snapshot names are never returned.

### `sandbox_list_checkpoints`
List tenant-owned checkpoints, optionally filtered by source sandbox. Requires `read` scope.

**Input:**
```json
{
  "sandbox": "crm-prototype"
}
```

### `sandbox_resume_checkpoint`
Resume a ready checkpoint into a new named sandbox. Requires `write` scope.

**Input:**
```json
{
  "checkpointId": "2b6c...",
  "sandbox": "crm-prototype-from-checkpoint"
}
```

In-place restore is not supported; target sandbox collisions are rejected.

### `sandbox_start`
Start or reuse the configured Daytona sandbox.

**Input:**
```json
{
  "sandbox": "crm-prototype",
  "snapshot": "browser"
}
```

**Notes:**
- `sandbox` defaults to `default` when omitted
- `snapshot` is optional and only applies when creating a new sandbox

**Output:** sandbox status JSON

---

### `sandbox_status`
Return the current sandbox status.

Input may include:

```json
{
  "sandbox": "crm-prototype"
}
```

---

### `sandbox_reset`
Clear cached sandbox state so the next start creates or re-resolves a fresh sandbox. Does **not** delete the Daytona workspace; use `sandbox_destroy` to tear it down.

Input may include:

```json
{
  "sandbox": "crm-prototype"
}

### `sandbox_destroy`
Delete the Daytona workspace for this tenant/sandbox and clear local state — actually reclaims the remote sandbox. Idempotent. Requires the `write` scope.

### `sandbox_archive`
Archive the Daytona workspace for this tenant/sandbox and clear local state. Lighter than `sandbox_destroy`; the workspace stays recoverable on the Daytona side. Idempotent. Requires the `write` scope.
```

**Notes:**
- defaults to `default` when omitted

**Output:** sandbox status JSON

---

### `sandbox_list_files`
List files in the sandbox at a path.

**Input:**
```json
{
  "sandbox": "crm-prototype",
  "path": "."
}
```

**Notes:**
- `sandbox` defaults to `default` when omitted
- `path` defaults to `.` when omitted

---

### `sandbox_read_file`
Read a file from the sandbox.

**Input:**
```json
{
  "sandbox": "crm-prototype",
  "path": "app/index.js"
}
```

---

### `sandbox_write_file`
Write a file into the sandbox.

**Input:**
```json
{
  "sandbox": "crm-prototype",
  "path": "app/index.js",
  "content": "console.log('hello')"
}
```

---

### `sandbox_pull_files`
Pull multiple files from the sandbox in one call. `encoding` defaults to `base64` for safe binary asset transfer.

**Input:**
```json
{
  "sandbox": "crm-prototype",
  "paths": ["app/public/logo.png", "app/data.json"],
  "encoding": "base64"
}
```

---

### `sandbox_push_files`
Push multiple files into the sandbox in one call. Per-file `encoding` defaults to `utf8`; use `base64` for binary assets.

**Input:**
```json
{
  "sandbox": "crm-prototype",
  "files": [
    { "path": "app/data.json", "content": "{\"ok\":true}" },
    { "path": "app/public/logo.png", "content": "iVBORw0KGgo=", "encoding": "base64" }
  ]
}
```

---

### `sandbox_run_command`
Run a shell command inside the sandbox.

**Input:**
```json
{
  "sandbox": "crm-prototype",
  "command": "cd app && npm install"
}
```

**Output:**
- `exitCode`
- `stdout`
- `stderr`

---

### `sandbox_run_app`
Start the app in `app/` by running `npm start` with `PORT=4646`, wait for port `4646`, and return a preview URL.

**Input:**
```json
{
  "sandbox": "crm-prototype"
}
```

**Notes:**
- defaults to `default` when omitted

**Output:** sandbox status with `previewUrl`

---

### `sandbox_preview`
Return a preview URL for a running HTTP server on a port without restarting the app.

**Input:**
```json
{
  "sandbox": "crm-prototype",
  "port": 4646
}
```

**Notes:**
- `sandbox` defaults to `default` when omitted
- `port` defaults to `4646`
- useful for rendering the running app in a UI frame

## Environment variables

Create a `.env` file or pass environment variables directly.

Example:

```env
DAYTONA_API_KEY=
DAYTONA_API_URL=https://app.daytona.io/api
DAYTONA_TARGET=us
PORT=3000
SANDBOX_API_KEYS=local-dev-key,another-client-key
# optional curated Daytona base snapshots/templates for new sandbox creation
SANDBOX_ALLOWED_SNAPSHOTS=browser,node,docker-dind
SANDBOX_DEFAULT_SNAPSHOT=browser
# optional checkpoint safety limits/timeouts
SANDBOX_MAX_CHECKPOINTS_PER_TENANT=10
SANDBOX_CHECKPOINT_TIMEOUT_SECONDS=300
```

You can also use structured JSON instead of a comma-separated list:

```env
SANDBOX_API_KEYS_JSON=[{"name":"scout-client","key":"replace-me","scopes":["read","write","exec"]}]
```

Notes:
- `PORT` is used by the hosted HTTP server and defaults to `3000`
- `SANDBOX_API_KEYS` is the simplest option for now, but hosted multi-tenant deployments should prefer `SANDBOX_API_KEYS_JSON`
- `SANDBOX_API_KEYS_JSON` is better because stable key names become tenant identities
- `SANDBOX_ALLOWED_SNAPSHOTS` is a comma-separated allowlist of Daytona base snapshots/templates exposed to tenants through REST/MCP
- `SANDBOX_DEFAULT_SNAPSHOT`, when set, must be included in `SANDBOX_ALLOWED_SNAPSHOTS`; these are reusable base stacks, not per-tenant checkpoint snapshots
- `SANDBOX_MAX_CHECKPOINTS_PER_TENANT` caps non-deleted checkpoints per tenant unless a managed account capability `maxCheckpoints` overrides it
- `SANDBOX_CHECKPOINT_TIMEOUT_SECONDS` defaults checkpoint creation timeout to 300 seconds when not supplied by the caller
- `SANDBOX_STATE_DIR` enables persistence of tenant sandbox ids and file-backed checkpoint metadata across restarts
- stale persisted sandbox ids are automatically cleared when Daytona reports recoverable auth/not-found/archive errors
- if no sandbox API keys are configured yet, the server still starts and `/health` returns `200`, but protected sandbox routes return `503` until configuration is completed

### State backend (`STATE_BACKEND`)

Durable state (tenant↔sandbox mappings, managed accounts/keys) lives behind a
ports & adapters boundary. Select the backend with `STATE_BACKEND`:

| Backend | Value | Store | Scale |
|---|---|---|---|
| File (default) | `file` or unset | JSON on disk | single-node |
| LMDB | `lmdb` | memory-mapped embedded KV | single-node, fast |
| Postgres | `postgres` | networked relational DB | **multi-replica** |

- `STATE_BACKEND=lmdb` uses `LMDB_PATH` or `${SANDBOX_STATE_DIR}/sandbox-state.lmdb`.
- `STATE_BACKEND=postgres` uses `DATABASE_URL` (or `PGHOST`/`PGPORT`/`PGUSER`/`PGPASSWORD`/`PGDATABASE`). The schema self-migrates on boot (guarded by a Postgres advisory lock so concurrent replicas don't race); `/health` reports DB reachability. Legacy file/LMDB state is imported once on first boot when the target is empty. For Render and other managed Postgres, enable SSL with `PGSSL=true` (or `PGSSLMODE=require`); an `ssl`/`sslmode` query param on `DATABASE_URL` is also honored.
- Only Postgres unlocks horizontal scale: multiple replicas share one DB, lifecycle ops are serialized across replicas via Postgres advisory locks, and quota counts are SQL queries (never an in-memory cache). With `postgres`, the persistent disk is not required.

## Local development

Install dependencies:

```bash
npm install
```

Copy env template:

```bash
cp .env.example .env
```

Fill in your Daytona credentials, then run one of:

```bash
npm run dev
```

This starts the stdio MCP server.

For the hosted HTTP server:

```bash
npm run dev:http
```

## Build

```bash
npm run build
```

## Start compiled servers

stdio MCP server:

```bash
npm start
```

HTTP server:

```bash
npm run start:http
```

## Docker

Build image:

```bash
docker build -t sandbox-mcp .
```

Run container:

```bash
docker run --rm -it -p 3000:3000 \
  -e DAYTONA_API_KEY=... \
  -e DAYTONA_API_URL=https://app.daytona.io/api \
  -e DAYTONA_TARGET=us \
  -e SANDBOX_API_KEYS=replace-me \
  sandbox-mcp
```

The Docker image now starts the HTTP server by default for hosted deployment.

## Example agent use cases

An external agent can use this server to:

1. start a fresh Daytona sandbox
2. inspect the workspace
3. write an app into `app/`
4. run dependency installation
5. run the app
6. request a preview URL
7. continue making changes over time

## Current limitations

- API key auth is env-backed only for now
- no explicit app stop/restart tool yet
- no built-in policy enforcement beyond the tool surface itself
- API key scopes are enforced for read/write/exec tool groups
- concurrency locking for simultaneous lifecycle calls on the exact same tenant+sandbox pair can still be improved further

## Good next steps

- enforce per-key scopes such as `read`, `write`, and `exec`
- add sandbox restart / stop helpers
- add optional file search helper
- add per-tenant+sandbox lifecycle locking to harden concurrent start/reset traffic
- test directly with Scout agents and Render-hosted MCP clients

## Scripts

- `npm run dev` — run stdio MCP server via tsx
- `npm run dev:http` — run authenticated HTTP server via tsx
- `npm run build` — compile TypeScript
- `npm test` — build and run the full test suite
- `npm run smoke:scout` — hit a deployed Scout app `/health` and authenticated `/sandbox/status`
- `npm run smoke:checkpoint` — optional live Daytona checkpoint smoke; reports missing `CHECKPOINT_SMOKE_LIVE=true`/`DAYTONA_API_KEY` instead of faking success
- `npm start` — run compiled stdio MCP server
- `npm run start:http` — run compiled authenticated HTTP server
- `./scripts/deploy-scout.sh [git-ref]` — package a committed git ref and deploy it to scoutos.live

## Multi-sandbox behavior

Hosted HTTP and HTTP MCP requests are scoped by:

1. authenticated client identity
2. optional sandbox name

Behavior:
- one API key identity = one tenant namespace
- one tenant namespace can manage multiple named sandboxes
- if sandbox name is omitted, `default` is used
- different identities are isolated from each other
- different sandbox names under the same identity are also isolated from each other

Example:
- Tom + `sandbox=default` → Tom's default workspace
- Tom + `sandbox=crm-prototype` → Tom's CRM prototype workspace
- Bill + `sandbox=default` → Bill's default workspace

## Render deployment

A `render.yaml` blueprint is included for Render.

It configures:
- Docker deploys from this repo
- `/health` as the service health check
- a persistent disk mounted at `/var/data`
- `SANDBOX_STATE_DIR=/var/data` so the current Daytona sandbox id survives restarts/redeploys

Set these Render environment variables before deploy:
- `DAYTONA_API_KEY`
- `DAYTONA_API_URL` (default in blueprint: `https://app.daytona.io/api`)
- `DAYTONA_TARGET` (default in blueprint: `us`)
- either `SANDBOX_API_KEYS` or `SANDBOX_API_KEYS_JSON`

Note: this service only persists its own lightweight sandbox state metadata. The actual workspace/files remain in Daytona, not on the Render disk.

The persisted state file now uses a tenant+sandbox-aware structure internally:

```json
{
  "version": 2,
  "tenants": {
    "tom": {
      "sandboxes": {
        "default": { "sandboxId": "sbx-123" },
        "crm-prototype": { "sandboxId": "sbx-456" }
      }
    },
    "bill": {
      "sandboxes": {
        "default": { "sandboxId": "sbx-789" }
      }
    }
  }
}
```

Hosted HTTP and HTTP MCP requests are now scoped by authenticated client identity plus sandbox name:
- one API key identity = one tenant namespace
- one tenant namespace can manage multiple named sandboxes
- different API key names map to different tenant namespaces
- stdio mode still uses the `default` tenant entry and `default` sandbox name

If the persisted Daytona sandbox becomes stale because the backend workspace was archived or auth changed, the service now attempts to self-heal by clearing the cached sandbox id and creating a fresh sandbox on the next real operation.

## Scout deploy bootstrap

For deploys, set these values in `.env` locally:

```env
SCOUTOS_LIVE_API_KEY=...
SCOUTOS_LIVE_SUBDOMAIN=...
# optional if Scout requires it for the chosen subdomain
SCOUTOS_LIVE_PUBLISH_CODE=...

DAYTONA_API_KEY=...
DAYTONA_API_URL=https://app.daytona.io/api
DAYTONA_TARGET=us
SANDBOX_API_KEYS=replace-me
```

Then:

```bash
npm test
./scripts/deploy-scout.sh
```

Notes:
- the deploy script packages a committed git ref using `git archive`
- if you run it with `HEAD`, the working tree must be clean
- passing an explicit ref like `./scripts/deploy-scout.sh main` deploys that ref
- the script now sends app env vars in the Scout publish request using the `env=` query parameter
- by default it includes: `DAYTONA_API_KEY`, `DAYTONA_API_URL`, `DAYTONA_TARGET`, `SANDBOX_API_KEYS`, `SANDBOX_API_KEYS_JSON`, `PORT`, `HOST`
- override the env allowlist with `SCOUT_DEPLOY_ENV_KEYS=KEY1,KEY2,...` if needed
- the script checks `https://<subdomain>.scoutos.live/health` after a successful build
