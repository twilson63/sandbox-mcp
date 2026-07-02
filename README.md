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

All endpoints require `Authorization: Bearer <api_key>` (except `/health`).

| Method | Path | Scope | Description |
|---|---|---|---|
| `GET` | `/health` | — | Health check, no auth required |
| `GET` | `/sandbox/status` | — | Current sandbox status |
| `POST` | `/sandbox/start` | `write` | Start or reuse a sandbox |
| `POST` | `/sandbox/reset` | `write` | Clear cached sandbox state |
| `POST` | `/sandbox/destroy` | `write` | Delete the Daytona workspace |
| `POST` | `/sandbox/archive` | `write` | Archive the workspace |
| `POST` | `/sandbox/checkpoints` | `write` | Create a checkpoint |
| `GET` | `/sandbox/checkpoints` | `read` | List checkpoints |
| `POST` | `/sandbox/resume` | `write` | Resume a checkpoint into a new sandbox |
| `POST` | `/sandbox/list-files` | — | List files |
| `POST` | `/sandbox/read-file` | — | Read a file |
| `POST` | `/sandbox/write-file` | `write` | Write a file |
| `POST` | `/sandbox/pull-files` | — | Pull multiple files |
| `POST` | `/sandbox/push-files` | `write` | Push multiple files |
| `POST` | `/sandbox/run-command` | `exec` | Run a shell command |
| `POST` | `/sandbox/run-app` | `exec` | Start app, return preview URL |
| `POST` | `/sandbox/preview` | — | Get preview URL for a port |
| `GET` | `/sandbox/snapshots` | `read` | List curated base snapshots |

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

### Reference docs

- [API_REFERENCE.md](./API_REFERENCE.md) — full request/response examples for all endpoints and tools.
- [MANAGED_API_KEYS_MIGRATION.md](./MANAGED_API_KEYS_MIGRATION.md) — managed API-key rollout guidance.
- [RELEASE_CHECKLIST.md](./RELEASE_CHECKLIST.md) — deployment checklist.

### Optional settings

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP server port |
| `SANDBOX_ALLOWED_SNAPSHOTS` | — | Comma-separated allowlist of Daytona base snapshots |
| `SANDBOX_DEFAULT_SNAPSHOT` | — | Must be in `SANDBOX_ALLOWED_SNAPSHOTS` |
| `SANDBOX_MAX_CHECKPOINTS_PER_TENANT` | `10` | Cap on non-deleted checkpoints per tenant |
| `SANDBOX_CHECKPOINT_TIMEOUT_SECONDS` | `300` | Default timeout for checkpoint creation |
| `SANDBOX_STATE_DIR` | — | Persistence directory for tenant sandbox IDs |
| `STATE_BACKEND` | `file` | State backend: `file`, `lmdb`, or `postgres` |
| `DATABASE_URL` | — | Postgres connection string (used when `STATE_BACKEND=postgres`) |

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
