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
- `sandbox_list_files`
- `sandbox_read_file`
- `sandbox_write_file`
- `sandbox_run_command`
- `sandbox_run_app`
- `sandbox_preview`

These tools let an agent:
- create or reuse a Daytona sandbox
- inspect files
- edit files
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

## HTTP API reference

All sandbox HTTP endpoints require:

```http
Authorization: Bearer <api_key>
Content-Type: application/json
```

### `GET /health`
Health check. Does not require auth.

Returns `200` even before the service is fully configured so hosted platforms can keep the app alive long enough for dashboard-based env setup.

Example response before API keys are configured:

```json
{
  "ok": true,
  "configured": false,
  "auth": {
    "apiKeysConfigured": 0
  }
}
```

### `GET /sandbox/status`
Return the current sandbox status.

### `POST /sandbox/start`
Start or reuse the configured sandbox.

If the persisted Daytona sandbox reference is stale, archived, or no longer authorized, the service now clears that cached state and creates a fresh sandbox automatically.

### `POST /sandbox/reset`
Clear cached sandbox state. The next `sandbox/start` will create or re-resolve a fresh Daytona sandbox.

### `POST /sandbox/list-files`
```json
{
  "path": "."
}
```

### `POST /sandbox/read-file`
```json
{
  "path": "app/index.js"
}
```

### `POST /sandbox/write-file`
```json
{
  "path": "app/index.js",
  "content": "console.log('hello')"
}
```

### `POST /sandbox/run-command`
```json
{
  "command": "cd app && npm install"
}
```

### `POST /sandbox/run-app`
Start the app in `app/` and return status with `previewUrl`.

### `POST /sandbox/preview`
```json
{
  "port": 4646
}
```

## MCP tool reference

### `sandbox_start`
Start or reuse the configured Daytona sandbox.

**Input:** none

**Output:** sandbox status JSON

---

### `sandbox_status`
Return the current sandbox status.

---

### `sandbox_reset`
Clear cached sandbox state so the next start creates or re-resolves a fresh sandbox.

**Input:** none

**Output:** sandbox status JSON

---

### `sandbox_list_files`
List files in the sandbox at a path.

**Input:**
```json
{
  "path": "."
}
```

**Notes:**
- defaults to `.` when omitted

---

### `sandbox_read_file`
Read a file from the sandbox.

**Input:**
```json
{
  "path": "app/index.js"
}
```

---

### `sandbox_write_file`
Write a file into the sandbox.

**Input:**
```json
{
  "path": "app/index.js",
  "content": "console.log('hello')"
}
```

---

### `sandbox_run_command`
Run a shell command inside the sandbox.

**Input:**
```json
{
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

**Input:** none

**Output:** sandbox status with `previewUrl`

---

### `sandbox_preview`
Return a preview URL for a running HTTP server on a port without restarting the app.

**Input:**
```json
{
  "port": 4646
}
```

**Notes:**
- defaults to `4646`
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
```

You can also use structured JSON instead of a comma-separated list:

```env
SANDBOX_API_KEYS_JSON=[{"name":"scout-client","key":"replace-me","scopes":["read","write","exec"]}]
```

Notes:
- `PORT` is used by the hosted HTTP server and defaults to `3000`
- `SANDBOX_API_KEYS` is the simplest option for now
- `SANDBOX_API_KEYS_JSON` is better if you want named keys and future per-key scopes
- `SANDBOX_STATE_DIR` enables persistence of the current Daytona sandbox id across restarts
- stale persisted sandbox ids are automatically cleared when Daytona reports recoverable auth/not-found/archive errors
- if no sandbox API keys are configured yet, the server still starts and `/health` returns `200`, but protected sandbox routes return `503` until configuration is completed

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
- no multi-session persistence beyond process state
- no explicit app stop/restart tool yet
- no built-in policy enforcement beyond the tool surface itself
- no per-key authorization enforcement yet beyond successful authentication

## Good next steps

- add per-key scopes such as `read`, `write`, and `exec`
- add HTTP MCP transport if Scout wants native MCP instead of JSON endpoints
- add sandbox restart / stop helpers
- add optional file search helper
- add better session identity / sandbox mapping
- test directly with Scout agents and scoutos.live

## Scripts

- `npm run dev` — run stdio MCP server via tsx
- `npm run dev:http` — run authenticated HTTP server via tsx
- `npm run build` — compile TypeScript
- `npm test` — build and run the full test suite
- `npm run smoke:scout` — hit a deployed Scout app `/health` and authenticated `/sandbox/status`
- `npm start` — run compiled stdio MCP server
- `npm run start:http` — run compiled authenticated HTTP server
- `./scripts/deploy-scout.sh [git-ref]` — package a committed git ref and deploy it to scoutos.live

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
