# Snapshot Selection Enhancement PRD

## Summary

Add a simple, tenant-safe way for REST and MCP users to discover allowed Daytona snapshots and create new sandboxes from a selected snapshot. This is an MVP for stack/template selection such as browser, Node, Python, Docker-in-Docker, or other curated Daytona snapshots.

This PRD intentionally does **not** include tenant-created checkpoint snapshots or in-place restore. Those can be added later after base snapshot selection is stable.

## Goals

- Allow authenticated sandbox users to list snapshots they are permitted to use.
- Allow authenticated sandbox users to select a snapshot when starting a new named sandbox.
- Keep tenant isolation and existing sandbox behavior unchanged.
- Provide safe defaults via an explicit allowlist/config.
- Expose equivalent REST and MCP surfaces.

## Non-goals

- Creating snapshots from a running sandbox.
- Restoring an existing sandbox in-place.
- Deleting Daytona snapshots.
- Exposing all organization snapshots by default.
- Per-tenant custom snapshot ownership/registry.

## Product behavior

### Snapshot list

Authenticated callers can ask which snapshots are available:

- REST: `GET /sandbox/snapshots`
- MCP: `sandbox_list_snapshots`

Response shape:

```json
{
  "snapshots": [
    { "name": "daytona-small" },
    { "name": "browser" },
    { "name": "node" }
  ],
  "defaultSnapshot": "daytona-small"
}
```

### Start with snapshot

Existing start endpoints accept an optional `snapshot` field:

REST:

```json
{
  "sandbox": "browser-session",
  "snapshot": "browser"
}
```

MCP:

```json
{
  "sandbox": "browser-session",
  "snapshot": "browser"
}
```

If the `(tenant, sandbox)` mapping does not exist, the provider creates a Daytona sandbox from the selected snapshot.

If the mapping already exists, the service must not silently change its base image. Recommended behavior:

- If `snapshot` is omitted: reuse existing sandbox as today.
- If `snapshot` matches the originally selected snapshot if known: reuse existing sandbox.
- If `snapshot` differs from the existing sandbox's recorded snapshot: return a clear error requiring a new sandbox name or explicit destroy/archive first.

For MVP, if original snapshot tracking is not yet stored, reject any non-empty `snapshot` on an already-existing sandbox to avoid misleading users.

## Configuration

Add environment/config support:

```env
SANDBOX_ALLOWED_SNAPSHOTS=daytona-small,browser,node,docker-dind
SANDBOX_DEFAULT_SNAPSHOT=daytona-small
```

Rules:

- `SANDBOX_ALLOWED_SNAPSHOTS` is a comma-separated allowlist.
- `SANDBOX_DEFAULT_SNAPSHOT` must either be empty or included in the allowlist.
- If no allowlist is configured, use a conservative fallback with only the default snapshot.
- If no default is configured, preserve current Daytona behavior as closely as possible. Preferred default: `daytona-small` only if verified against Daytona deployment; otherwise no snapshot parameter.
- Do not list or allow arbitrary org snapshots unless explicitly configured later.

## Auth/scopes

- `GET /sandbox/snapshots` / `sandbox_list_snapshots`: requires `read` scope.
- `POST /sandbox/start` with or without snapshot / `sandbox_start`: requires `write` scope as today.
- Snapshot selection does not alter tenant identity; tenant remains derived only from authenticated credential.

## Data model considerations

Current durable state maps `(tenantId, sandboxName) -> sandboxId`.

To safely detect snapshot mismatch on reuse, consider extending state entries to include optional metadata:

```ts
type SandboxStateEntry = {
  tenantId: string;
  sandboxName: string;
  sandboxId: string;
  snapshot?: string | null;
};
```

Backwards compatibility:

- Existing state files/LMDB/Postgres rows have no snapshot metadata.
- Missing snapshot metadata should be treated as `unknown`.
- Do not break migration or existing state parsing.

MVP option:

- Avoid schema expansion in first pass and reject `snapshot` whenever an existing sandbox id is found.
- Later enhancement can persist the selected snapshot for more nuanced reuse.

Recommended implementation: persist snapshot metadata now if low-risk, because it improves user experience and supports future UI display.

## Implementation steps and acceptance criteria

### Step 1 — Add snapshot configuration parser

Implementation:

- Add utility to parse `SANDBOX_ALLOWED_SNAPSHOTS` and `SANDBOX_DEFAULT_SNAPSHOT` from env.
- Validate that snapshot names are non-empty, trimmed, unique strings.
- Validate default belongs to allowlist when both are set.
- Provide a provider-facing config object:

```ts
type SnapshotConfig = {
  allowedSnapshots: string[];
  defaultSnapshot?: string;
};
```

Acceptance criteria:

- Unit tests cover allowlist parsing, trimming, duplicates, empty config, invalid default, and default-only behavior.
- Existing env/API key auth tests continue to pass.
- No Daytona network calls are needed for config parsing tests.

### Step 2 — Extend sandbox provider and operations interfaces

Implementation:

- Extend start input to accept optional `snapshot`.
- Add provider method to list allowed snapshots, e.g.:

```ts
listSnapshots(context: SandboxTenantContext): Promise<{ snapshots: Array<{ name: string }>; defaultSnapshot?: string }>;
start(context: SandboxTenantContext, options?: { snapshot?: string }): Promise<SandboxStatus>;
```

- Preserve existing call sites by making the new start options optional.

Acceptance criteria:

- TypeScript build passes.
- Existing tests for `sandbox_start` and REST `/sandbox/start` pass without changes to callers.
- New unit tests prove operations pass the requested snapshot through to provider.

### Step 3 — Implement Daytona snapshot selection on sandbox creation

Implementation:

- In `DaytonaSandboxProvider.start`, validate requested snapshot against allowed snapshots.
- If no snapshot is requested, use configured default snapshot when present.
- On create, call Daytona with:

```ts
client.create({ snapshot: selectedSnapshot })
```

or omit `snapshot` when no default/selection is configured.

- Do not expose arbitrary snapshot names outside allowlist.
- For existing sandbox mappings, reject conflicting snapshot requests with a clear error.

Acceptance criteria:

- Fake Daytona client tests verify `client.create` receives the selected snapshot.
- Fake Daytona client tests verify default snapshot is used when configured and no snapshot is requested.
- Tests verify disallowed snapshot returns a validation/forbidden-style error and does not call Daytona create.
- Tests verify existing sandbox + snapshot request does not silently recreate or mutate the sandbox.
- Current stale-sandbox recovery behavior remains intact.

### Step 4 — Add REST endpoint and update `/sandbox/start`

Implementation:

- Add `GET /sandbox/snapshots` requiring `read` scope.
- Add `snapshot` to `/sandbox/start` request body validation.
- Return consistent JSON errors for disallowed/conflicting snapshots.

Acceptance criteria:

- REST test: read-scoped credential can call `GET /sandbox/snapshots`.
- REST test: credential without `read` cannot list snapshots.
- REST test: write-scoped credential can start with an allowed snapshot.
- REST test: disallowed snapshot is rejected.
- Existing REST start behavior without snapshot remains unchanged.

### Step 5 — Add MCP tool and update `sandbox_start`

Implementation:

- Add `sandbox_list_snapshots` tool with optional no-input schema or optional `sandbox` only if needed.
- Update `sandbox_start` tool schema to include optional `snapshot`.
- Ensure MCP tool scope enforcement:
  - list snapshots: `read`
  - start: `write`

Acceptance criteria:

- MCP test lists tools and includes `sandbox_list_snapshots`.
- MCP test calls `sandbox_list_snapshots` and receives allowlisted snapshots.
- MCP test calls `sandbox_start` with allowed snapshot and provider receives it.
- MCP scope test verifies read/write enforcement.
- Existing MCP clients that omit `snapshot` continue to work.

### Step 6 — Documentation

Implementation:

- Update `README.md` and `API_REFERENCE.md`.
- Document env vars:
  - `SANDBOX_ALLOWED_SNAPSHOTS`
  - `SANDBOX_DEFAULT_SNAPSHOT`
- Document REST and MCP usage examples.
- Clarify that these are curated base snapshots/templates, not per-tenant checkpoints.

Acceptance criteria:

- Docs include REST examples for list/start-with-snapshot.
- Docs include MCP tool names and sample arguments.
- Docs explain behavior when attempting to use a snapshot on an already-existing sandbox.
- Docs state that arbitrary org snapshots are not exposed unless allowlisted.

### Step 7 — Smoke and release validation

Implementation:

- Add or extend local smoke tests with mock provider/fake Daytona client.
- Add optional live Daytona smoke gated by env vars.

Acceptance criteria:

- `npm run build` passes.
- Focused REST/MCP snapshot tests pass.
- Existing full test suite passes.
- If Daytona env vars are available, live smoke creates a sandbox from an allowed snapshot and destroys/archives it.
- If Daytona env vars are missing, validation reports exact missing vars and does not fake live smoke.

## Suggested MVP API examples

### REST list snapshots

```http
GET /sandbox/snapshots
Authorization: Bearer <token>
```

### REST start with snapshot

```http
POST /sandbox/start
Authorization: Bearer <token>
Content-Type: application/json

{
  "sandbox": "browser-session",
  "snapshot": "browser"
}
```

### MCP list snapshots

```json
{
  "tool": "sandbox_list_snapshots",
  "arguments": {}
}
```

### MCP start with snapshot

```json
{
  "tool": "sandbox_start",
  "arguments": {
    "sandbox": "browser-session",
    "snapshot": "browser"
  }
}
```

## Open questions

1. What should the initial allowlist be in production?
   - Proposed: configure explicitly per deploy.
2. Should we persist selected snapshot metadata now?
   - Proposed: yes if low-risk, otherwise reject snapshot requests on existing sandboxes for MVP.
3. Should clients be able to see extra snapshot metadata such as description/resources?
   - Proposed: name-only for MVP; add optional display metadata later.
4. Should there be per-account snapshot allowlists?
   - Proposed: defer. Global allowlist is enough for MVP.

## Future enhancements

- Tenant-created checkpoint snapshots:
  - `sandbox_create_snapshot`
  - `sandbox_restore_snapshot`
  - `sandbox_delete_snapshot`
- Per-tenant snapshot allowlists/capabilities.
- Snapshot display metadata from config:

```env
SANDBOX_ALLOWED_SNAPSHOTS_JSON=[
  { "name": "browser", "description": "Browser automation stack" },
  { "name": "node", "description": "Node.js app stack" }
]
```

- Admin endpoints for managing snapshot allowlists without redeploy.
