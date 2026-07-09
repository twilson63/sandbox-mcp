# API Reference

This document describes the hosted HTTP API and HTTP MCP tool surface for `sandbox-mcp`.

## Auth model

All protected HTTP and MCP calls require:

```http
Authorization: Bearer <sandbox_api_key_or_signed_jwt>
```

The service accepts existing env/managed API keys and managed ES256 JWT bearer tokens. For JWTs, an admin first registers the client's public JWK with `POST /admin/clients`; clients then sign short-lived JWTs with the matching private key. JWT headers must include `kid`, and claims must include `iss` equal to the registered account slug, `sub` equal to the account id, `exp`, and requested `scopes` within the registered key scopes.

Important:
- the caller may choose a `sandbox` name
- the caller may not choose a tenant id
- the service derives tenant identity from the authenticated API key/JWT key record
- effective isolation is scoped by `(tenant, sandbox)`

Examples:
- Tom token + `sandbox=default` -> Tom's default sandbox
- Tom token + `sandbox=crm-prototype` -> Tom's CRM prototype sandbox
- Bill token + `sandbox=default` -> Bill's default sandbox

## Base URLs

Hosted HTTP base URL:

```text
https://sandbox-mcp.onrender.com
```

Hosted MCP endpoint:

```text
https://sandbox-mcp.onrender.com/mcp
```

## Admin client public-key API

Admin endpoints require:

```http
Authorization: Bearer <ADMIN_TOKEN>
```

`ADMIN_TOKEN` is the preferred control-plane token. `SANDBOX_MANAGEMENT_KEY` remains accepted as a legacy fallback when `ADMIN_TOKEN` is not configured.

### `POST /admin/clients`

Create a client account and register one ES256 public JWK.

```json
{
  "slug": "client-a",
  "displayName": "Client A",
  "publicKey": { "kty": "EC", "crv": "P-256", "x": "...", "y": "...", "alg": "ES256" },
  "scopes": ["read", "write", "exec"]
}
```

The response includes the account, registered JWT key, and signing hints (`kid`, `sub`, and tenant slug). It never returns private key material.

### `GET /admin/clients`

List registered client accounts and JWT key signing hints.

### `GET /admin/clients/{accountId}`

Fetch one registered client account and its JWT keys.

### `DELETE /admin/clients/{accountId}`

Delete the account and unregister its API/JWT keys. Future JWTs for that account fail.

## Management JWT-key API

The existing management API uses the same control-plane token: `ADMIN_TOKEN`, or the legacy `SANDBOX_MANAGEMENT_KEY` fallback when `ADMIN_TOKEN` is not configured.

### `POST /management/accounts/{accountId}/jwt-keys`

Register an ES256 public JWK on an existing account.

```json
{
  "name": "primary",
  "publicKey": { "kty": "EC", "crv": "P-256", "x": "...", "y": "...", "alg": "ES256" },
  "scopes": ["read", "write"]
}
```

### `GET /management/accounts/{accountId}/jwt-keys`

List JWT public-key registrations for an account.

### `POST /management/jwt-keys/{keyId}/disable`

Disable a JWT public-key registration.

### `POST /management/jwt-keys/{keyId}/enable`

Re-enable a JWT public-key registration.

### `DELETE /management/jwt-keys/{keyId}`

Delete/unregister a JWT public key. Future JWTs with that `kid` fail.

## Invite admin API

Management-bearer endpoints for minting the codes that gate public signup.
Available even while `SIGNUP_ENABLED` is off, so operators can pre-mint codes
before opening signup.

### `POST /admin/invites`

Mint an invite code. Body (all fields optional):

```json
{ "note": "beta wave 1", "maxRedemptions": 1, "expiresAt": "2026-08-01T00:00:00Z", "capabilities": { "maxSandboxes": 3 } }
```

Returns `201` with the invite record and `plaintextCode` (`inv_` + 32 hex).
**The plaintext appears in this response only** — the server stores a scrypt
hash plus a 12-character prefix for lookup. Per-invite `capabilities` override
the signup defaults for accounts created with this code.

### `GET /admin/invites`

List invites (prefix, note, status, `redemptions`/`maxRedemptions`, expiry).
Never returns plaintext codes or hashes.

### `POST /admin/invites/{inviteId}/revoke`

Revoke an invite. Redemption attempts fail from that moment; the atomic
consume re-checks status, so a revoke wins against in-flight signups.

### `DELETE /admin/invites/{inviteId}`

Delete the invite record (and its redemption history).

## Public signup API

### `POST /signup`

Unauthenticated; only served when `SIGNUP_ENABLED=true` (404 otherwise, with
no store access). Redeems an invite code and registers an ES256 public key:

```json
{
  "inviteCode": "inv_…",
  "slug": "my-team",
  "displayName": "My Team",
  "publicKey": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…" }
}
```

`publicKey` may also be an SPKI PEM string (`-----BEGIN PUBLIC KEY-----`).
Submitted **private** keys (JWK with `d`/`p`/`q`…, or a PEM containing
`PRIVATE KEY`) are rejected outright and never stored.

Returns `201` with the same `{ account, jwtKeys, signing }` shape as
`POST /admin/clients` — the `signing` block is the JWT-minting recipe. The
account is created disabled and activated only once the invite is atomically
consumed, so a mid-flight failure can never leave a usable orphan.

Errors: `400` invalid input / reserved slug, `403` invalid/revoked/expired/
exhausted code (checked **before** slug validation, so slug existence is not
probeable without a valid code), `409` slug taken or redemption race lost,
`413` body over 16 KB, `429` throttled (dedicated per-client budget:
`SIGNUP_RATE_LIMIT_ATTEMPTS` failures per `SIGNUP_RATE_LIMIT_WINDOW_MS`,
default 5 per 15 min, keyed by the same `TRUST_PROXY`-aware client identity
as the auth limiter but never sharing its budget).

### `GET /signup`

The static signup page (same zero-build pattern as the admin panel). Default
mode generates the keypair in the browser via WebCrypto — the private key
never leaves the visitor's browser; paste mode accepts a public JWK or PEM.
Served only when `SIGNUP_ENABLED=true`; `noindex`, CSP `'self'`-only.

## HTTP API

### `GET /health`
Public health check.

### `GET /sandbox/status`
Return sandbox status.

Default sandbox:

```http
GET /sandbox/status
Authorization: Bearer <sandbox_api_key>
```

Named sandbox:

```http
GET /sandbox/status?sandbox=crm-prototype
Authorization: Bearer <sandbox_api_key>
```

### `GET /sandbox/snapshots`
List curated Daytona base snapshots/templates that this deployment allows tenants to use when creating new sandboxes. Requires `read` scope.

```http
GET /sandbox/snapshots
Authorization: Bearer <sandbox_api_key_or_signed_jwt>
```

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

Only configured allowlisted snapshots are returned; arbitrary organization snapshots are not exposed. `sandbox_list_snapshots`/`GET /sandbox/snapshots` list curated templates only, not user checkpoints.

### Checkpoints overview

User checkpoints are tenant-owned point-in-time snapshots created from running sandboxes. They are separate from curated base snapshots/templates. Public checkpoint responses never include raw Daytona snapshot names, and resume inputs use checkpoint ids only. In-place restore is not supported in the MVP; resume always creates a new named sandbox and rejects target sandbox collisions.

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

### `GET /sandbox/checkpoints`
List tenant-owned checkpoints, newest-first. Requires `read` scope.

```http
GET /sandbox/checkpoints?sandbox=crm-prototype
Authorization: Bearer <sandbox_api_key_or_signed_jwt>
```

The `sandbox` query parameter is optional and filters by source sandbox name.

### `POST /sandbox/resume`
Resume a ready checkpoint into a new named sandbox. Requires `write` scope.

```json
{
  "checkpointId": "2b6c...",
  "sandbox": "crm-prototype-from-checkpoint"
}
```

If `sandbox` already exists for the tenant, the service returns a forbidden/error response instead of replacing it.

### `POST /sandbox/start`
Start or reuse a sandbox. To create a new sandbox from a curated Daytona snapshot, include `snapshot` on the first start.

```json
{
  "sandbox": "crm-prototype",
  "snapshot": "browser"
}
```

If `sandbox` is omitted, `default` is used. If `snapshot` is omitted, the configured default snapshot is used when present; otherwise the service preserves its existing Daytona create behavior. Snapshot selection is only allowed when creating a new sandbox. If the named sandbox already exists, destroy/archive it first or use a new sandbox name.

### `POST /sandbox/reset`
Clear cached state for one tenant+sandbox mapping. Does not delete the Daytona workspace; use `POST /sandbox/destroy` to tear it down.

```json
{
  "sandbox": "crm-prototype"
}
```

### `POST /sandbox/destroy`
Delete the Daytona workspace for this tenant/sandbox and clear local state (reclaims the remote sandbox). Idempotent. Requires `write` scope.

### `POST /sandbox/archive`
Archive the Daytona workspace for this tenant/sandbox and clear local state (lighter than destroy; recoverable on the Daytona side). Idempotent. Requires `write` scope.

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
Pull multiple files in one response. `encoding` defaults to `base64` for asset-safe transfer; use `utf8` for text.

```json
{
  "sandbox": "crm-prototype",
  "paths": ["app/public/logo.png", "app/data.json"],
  "encoding": "base64"
}
```

### `POST /sandbox/push-files`
Push multiple files into the sandbox. Per-file `encoding` defaults to `utf8`; set `base64` for binary assets.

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
  "command": "pwd && ls -la"
}
```

### `POST /sandbox/run-app`
```json
{
  "sandbox": "crm-prototype"
}
```

### Passing environment variables to commands

`POST /sandbox/run-command` and `POST /sandbox/run-app` accept per-request
environment variables via **`X-Sandbox-Env-<NAME>`** request headers. Each such
header sets `<NAME>` in the environment of that request's command execution, so
tools running in the sandbox (a git push, an API client) can read them:

```http
POST /sandbox/run-command
Authorization: Bearer <token>
X-Sandbox-Env-GITHUB_TOKEN: ghp_xxx
X-Sandbox-Env-ELEVENLABS_API_KEY: el_xxx
Content-Type: application/json

{ "command": "gh repo clone owner/repo" }
```

- **Naming.** The `<NAME>` suffix is normalized to **uppercase** (`X-Sandbox-Env-github_token` → `GITHUB_TOKEN`). Names must match `^[A-Z_][A-Z0-9_]*$`. Values are used verbatim.
- **Scope.** Env is applied **per command**, never persisted — it is not saved to sandbox state or checkpoints, and it is not baked into the sandbox. It reaches only the user command; internal probes never receive it. Env headers on other routes are validated but ignored.
- **run-app caveat.** `run-app` starts a long-lived process, so env you pass to it is **inherited by that process and outlives the request** (which is the point — the app needs the token). It is then visible to preview requests served by that process. The trust boundary is the **API key name** (the tenant): callers sharing a tenant and `sandbox` name share that process and its inherited env, so run-app secrets are visible to anyone holding a key with the same name. For hard isolation, use distinct tenants or `sandbox` names.
- **Blocked names.** For defense-in-depth, a fixed set is rejected with `400`: shell/identity/interpreter vars (`PATH`, `HOME`, `SHELL`, `IFS`, `NODE_OPTIONS`, `PYTHONPATH`, `BASH_ENV`, …), dynamic-linker prefixes (`LD_*`, `DYLD_*`), and our own infra prefixes (`DAYTONA_*`, `SANDBOX_*`, `SMCP_*`). Ordinary secrets (`GITHUB_TOKEN`, `AWS_*`, `OPENAI_API_KEY`, …) are allowed.
- **Limits.** Up to 32 env headers; name ≤ 128 chars; value ≤ 8 KiB; total env ≤ 24 KiB. Violations return `400` citing the offending **name only** (never the value). The server raises its header ceiling to 32 KiB to admit these.
- **Security.** Env values are treated as secrets: never logged, persisted, or echoed in responses/errors. But note an injected value is visible to **all processes in the shared sandbox** while the command runs — pass only what the command needs.
- **MCP.** Supported. Set `X-Sandbox-Env-*` as static headers on your MCP connection (the same place you set `Authorization`); they ride every request, so the `sandbox_run_command` / `sandbox_run_app` tools inject them per call just like REST. One difference from REST: MCP delivers headers through the web `Headers` API, which lowercases names and `", "`-merges duplicates, so duplicate/case-variant names are **not** rejected on the MCP path (send each name once). All other behavior — uppercase normalization, blocklist, limits, secret handling — is identical.

### `POST /sandbox/preview`
```json
{
  "sandbox": "crm-prototype",
  "port": 4646
}
```

## MCP tools

All tools below accept optional `sandbox` unless noted. If omitted, `default` is used.

### `sandbox_list_snapshots`
List curated Daytona base snapshots/templates allowed for new sandbox creation. Requires `read` scope.

```json
{}
```

### `sandbox_create_checkpoint`
Requires `write` scope.

```json
{
  "sandbox": "crm-prototype",
  "name": "before-refactor",
  "description": "optional note",
  "timeoutSeconds": 300
}
```

### `sandbox_list_checkpoints`
Requires `read` scope. Optional `sandbox` filters by source sandbox.

```json
{
  "sandbox": "crm-prototype"
}
```

### `sandbox_resume_checkpoint`
Requires `write` scope. Creates a new named sandbox from a ready checkpoint.

```json
{
  "checkpointId": "2b6c...",
  "sandbox": "crm-prototype-from-checkpoint"
}
```

### `sandbox_start`
```json
{
  "sandbox": "crm-prototype",
  "snapshot": "browser"
}
```

`snapshot` is optional and only applies when creating a new sandbox.

### `sandbox_status`
```json
{
  "sandbox": "crm-prototype"
}
```

### `sandbox_reset`
```json
{
  "sandbox": "crm-prototype"
}
```

### `sandbox_destroy`
```json
{
  "sandbox": "crm-prototype"
}
```

### `sandbox_archive`
```json
{
  "sandbox": "crm-prototype"
}
```

### `sandbox_list_files`
```json
{
  "sandbox": "crm-prototype",
  "path": "."
}
```

### `sandbox_read_file`
```json
{
  "sandbox": "crm-prototype",
  "path": "app/index.js"
}
```

### `sandbox_write_file`
```json
{
  "sandbox": "crm-prototype",
  "path": "app/index.js",
  "content": "console.log('hello')"
}
```

### `sandbox_pull_files`
```json
{
  "sandbox": "crm-prototype",
  "paths": ["app/public/logo.png", "app/data.json"],
  "encoding": "base64"
}
```

### `sandbox_push_files`
```json
{
  "sandbox": "crm-prototype",
  "files": [
    { "path": "app/data.json", "content": "{\"ok\":true}" },
    { "path": "app/public/logo.png", "content": "iVBORw0KGgo=", "encoding": "base64" }
  ]
}
```

### `sandbox_run_command`
```json
{
  "sandbox": "crm-prototype",
  "command": "pwd && ls -la"
}
```

### `sandbox_run_app`
```json
{
  "sandbox": "crm-prototype"
}
```

### `sandbox_preview`
```json
{
  "sandbox": "crm-prototype",
  "port": 4646
}
```

## Snapshot selection configuration

Curated base snapshots are configured by environment variables:

```env
SANDBOX_ALLOWED_SNAPSHOTS=browser,node,docker-dind
SANDBOX_DEFAULT_SNAPSHOT=browser
```

`SANDBOX_ALLOWED_SNAPSHOTS` is a comma-separated allowlist. `SANDBOX_DEFAULT_SNAPSHOT`, when set, must be in that allowlist. These snapshots are reusable Daytona templates/stacks, not per-tenant checkpoint snapshots.

Checkpoint metadata uses the selected `STATE_BACKEND` (file, LMDB, or Postgres). Optional safety knobs:

```env
SANDBOX_MAX_CHECKPOINTS_PER_TENANT=10
SANDBOX_CHECKPOINT_TIMEOUT_SECONDS=300
```

## State model

The service persists sandbox mappings in a version 2 format:

```json
{
  "version": 2,
  "tenants": {
    "tom": {
      "sandboxes": {
        "default": { "sandboxId": "sbx-123" },
        "crm-prototype": { "sandboxId": "sbx-456" }
      }
    }
  }
}
```

The service also tolerates older persisted formats and upgrades them on write.
