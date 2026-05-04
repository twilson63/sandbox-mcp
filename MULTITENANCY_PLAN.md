# Multi-Tenant Sandbox Plan

## Goal

Evolve the service from a singleton-style sandbox into a multi-tenant sandbox platform where each authenticated client identity can manage one or more isolated Daytona workspaces.

## Target behavior

If two different authenticated clients use the service:

- Tom starts sandbox `default` → gets sandbox A
- Bill starts sandbox `default` → gets sandbox B
- Tom cannot see Bill's files
- Bill cannot see Tom's files
- reset/status/start are scoped to each client identity
- service restarts preserve each tenant's sandbox mappings
- stale archived Daytona sandboxes self-heal per tenant

If one authenticated client manages multiple projects:

- Tom starts sandbox `default` → gets sandbox A
- Tom starts sandbox `crm-prototype` → gets sandbox C
- Tom starts sandbox `landing-page` → gets sandbox D
- all three remain isolated from each other
- the same API key can manage multiple named sandboxes concurrently

## Tenant identity model

Use the authenticated API key identity as the tenant key.

Preferred configuration:

```json
[
  {"name":"tom","key":"...","scopes":["read","write","exec"]},
  {"name":"bill","key":"...","scopes":["read","write","exec"]}
]
```

Notes:
- one API key identity = one tenant namespace
- one tenant namespace can contain multiple named sandboxes
- if multiple humans share one API key, they will share the same tenant namespace
- hosted deployments should prefer `SANDBOX_API_KEYS_JSON` over CSV keys for stable tenant naming

## Current status

Completed:
- tenant-aware hosted HTTP routing
- tenant-aware hosted HTTP MCP routing
- named sandbox selection per tenant
- persisted state upgraded to version 2 tenant+sandbox shape
- backward compatibility for legacy singleton and version 1 tenant-only state
- reset and stale-sandbox recovery scoped to tenant + sandbox
- tests covering HTTP, HTTP MCP, provider persistence, and isolation

Still worth improving:
- per-tenant+sandbox concurrency locking around lifecycle operations
- future policy enforcement for API key scopes
- additional hosted smoke coverage against live deployments

## Phases

### Phase 1 — tenant-aware state model

Status: complete

Replace the singleton sandbox state with a tenant-aware state map.

Current shape:

```json
{ "sandboxId": "sbx-123" }
```

Target shape:

```json
{
  "version": 1,
  "tenants": {
    "tom": { "sandboxId": "sbx-123" },
    "bill": { "sandboxId": "sbx-456" }
  }
}
```

Success criteria:
- provider can persist multiple tenant sandbox ids
- provider can load multiple tenant sandbox ids on restart
- old singleton state is migrated or safely tolerated
- no HTTP/MCP tenant routing changes yet in this phase

### Phase 2 — tenant context through operations

Status: complete

Thread tenant identity through all sandbox operations.

Examples:
- `start(tenantId)`
- `status(tenantId)`
- `reset(tenantId)`
- `listFiles(tenantId, path)`
- `runCommand(tenantId, command)`

Success criteria:
- all operations require tenant context
- no operation accidentally uses global singleton state

### Phase 3 — multi-sandbox per tenant

Status: complete

Allow one authenticated tenant identity to manage multiple named sandboxes.

Recommended selector model:
- optional `sandbox` field on HTTP request bodies
- optional `sandbox` argument on MCP tools
- default sandbox name is `default` when omitted

Target persisted shape:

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

Success criteria:
- one tenant can create/reuse multiple named sandboxes
- same tenant can operate on different sandboxes concurrently
- `default` remains backward compatible
- reset/recovery are scoped to tenant + sandbox name

### Phase 4 — HTTP tenant scoping

Status: complete

Use authenticated API key identity to scope all HTTP endpoints.

Success criteria:
- two different bearer tokens map to different tenant sandboxes
- reset/status/start only affect the caller tenant

### Phase 5 — MCP tenant scoping

Status: complete

Bind authenticated tenant identity to MCP sessions.

Success criteria:
- two different MCP clients with different bearer tokens get different sandboxes
- MCP tool calls are tenant-scoped

### Phase 6 — tenant-scoped recovery and reset

Status: complete

Keep reset and stale-sandbox recovery scoped per tenant.

Success criteria:
- Tom reset does not affect Bill
- Tom stale sandbox recovery does not affect Bill

### Phase 7 — concurrency and locking

Status: next recommended phase

Add per-tenant lifecycle protection and safe state-file writes.

Success criteria:
- concurrent start for one tenant does not create duplicates
- multi-tenant state writes remain valid

### Phase 8 — docs and hosted guidance

Status: in progress / mostly complete

Document the tenant model, JSON key preference, and persistence model.

Success criteria:
- README and skills explain one-sandbox-per-identity behavior
- Render/scout docs reflect multi-tenant expectations

## Definition of done

Done means:

1. different authenticated clients get different tenant-isolated sandboxes
2. one authenticated client can manage multiple named sandboxes
3. clients cannot see each other's files
4. sandboxes under the same tenant stay isolated from each other
5. reset and recovery are scoped to tenant + sandbox
6. restarts preserve tenant mappings
7. HTTP and MCP both honor tenant isolation
8. tests cover tenant isolation, multi-sandbox behavior, and recovery
