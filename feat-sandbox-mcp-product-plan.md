# Sandbox MCP Product Plan

One consolidated, gated plan covering the three initiatives for `sandbox-mcp`:

- **Part I — Multi-Tenancy** (isolated per-identity, multi-sandbox) — *mostly complete*
- **Part II — Managed API Keys** (operator control plane, RBAC, quotas) — *mostly complete*
- **Part III — Horizontal Scalability** (ports & adapters: JSON → LMDB → Postgres) — *active / current target*

## Delivery rules (apply to every part)

1. Do not start the next step until the current step's success criteria are verified.
2. Every phase ends with explicit passing checks.
3. New behavior must be covered by tests before a step is considered complete.
4. Maintain backward compatibility (existing env keys, JSON state, singleton/v1/v2
   formats) until each migration step is proven.
5. `npm test` (build + full suite) must stay green at every step boundary.

## Status legend

- ✅ complete
- 🔶 in progress / partial
- ⬜ not started

## Current high-level status

| Part | State |
|---|---|
| I — Multi-Tenancy | ✅ core complete; 🔶 concurrency locking pending (handled in Part III) |
| II — Managed API Keys | ✅ control plane, RBAC, quotas, audit, migration docs landed |
| III — Horizontal Scalability | ✅ HS-0 + HS-1 + HS-2 complete (Postgres multi-replica) |

---

# Part I — Multi-Tenancy

## Goal
Each authenticated client identity manages one or more isolated Daytona
workspaces. Different identities are isolated; named sandboxes under one identity
are isolated from each other; restarts preserve mappings; stale sandboxes
self-heal per tenant.

## Tenant identity model
- one API key identity = one tenant namespace
- one tenant namespace = many named sandboxes
- default sandbox name is `default`
- hosted deployments prefer `SANDBOX_API_KEYS_JSON` for stable tenant naming

## Phase MT-1 — Tenant-aware state model — ✅ complete
Replace singleton sandbox state with a tenant-aware map.
### Success criteria
- provider persists multiple tenant sandbox ids
- provider loads multiple tenant sandbox ids on restart
- old singleton state migrated or safely tolerated
### Verification
- `daytona-provider-state.test.mjs`

## Phase MT-2 — Tenant context through operations — ✅ complete
Thread tenant identity through all operations (`start/status/reset/listFiles/...`).
### Success criteria
- all operations require tenant context
- no operation uses global singleton state
### Verification
- `operations.test.mjs`

## Phase MT-3 — Multi-sandbox per tenant — ✅ complete
One identity manages multiple named sandboxes; persisted shape is v2
(`tenants -> sandboxes -> { sandboxId }`).
### Success criteria
- one tenant creates/reuses multiple named sandboxes
- concurrent operation on different sandboxes
- `default` backward compatible
- reset/recovery scoped to tenant + sandbox
### Verification
- `http-multitenant.test.mjs`, `daytona-provider-state.test.mjs`

## Phase MT-4 — HTTP tenant scoping — ✅ complete
Scope all HTTP endpoints by authenticated identity.
### Success criteria
- two bearer tokens → two tenant namespaces
- reset/status/start affect only the caller
### Verification
- `http-multitenant.test.mjs`

## Phase MT-5 — MCP tenant scoping — ✅ complete
Bind tenant identity to MCP sessions.
### Success criteria
- two MCP clients with different tokens get different sandboxes
- MCP tool calls are tenant-scoped
### Verification
- `http-mcp-multitenant.test.mjs`

## Phase MT-6 — Tenant-scoped recovery and reset — ✅ complete
### Success criteria
- Tom reset does not affect Bill
- Tom stale-sandbox recovery does not affect Bill
### Verification
- provider state + multitenant tests

## Phase MT-7 — Concurrency and locking — 🔶 deferred to Part III (Phase HS-0/HS-1)
Per-tenant lifecycle protection + safe state writes.
### Success criteria
- concurrent start for one tenant does not create duplicates
- multi-tenant state writes remain valid
### Verification
- concurrency test asserting a single Daytona `create` (implemented in HS-1.5)

## Phase MT-8 — Docs and hosted guidance — ✅ complete
### Success criteria
- README + skills explain one-sandbox-per-identity behavior
- Render/Scout docs reflect multi-tenant expectations

## Part I definition of done
Different clients get isolated sandboxes; one client manages multiple named
sandboxes; no cross-tenant file visibility; reset/recovery scoped; restarts
preserve mappings; HTTP + MCP honor isolation; tests cover all of the above.
*(Met, except MT-7 which Part III closes.)*

---

# Part II — Managed API Keys

## Goal
A production-capable, API-centric key-management control plane: operator-managed
accounts and keys, one env-stored management key, capabilities/quotas, runtime
enforcement in REST + MCP, safe rollout from env-only.

## Phase MK-0 — Foundations and guardrails — ✅ complete
### Step 0.1 — Terminology and invariants
- Success: single source of truth for management key / account / API key /
  capability / quota / tenant identity / sandbox identity; invariants documented
  (a sandbox request authenticates as exactly one account; tenant requests may
  carry a sandbox name but cannot override account identity; management endpoints
  inaccessible to tenant keys).
### Step 0.2 — Phase gates in issue tracking
- Success: phases mapped to issues with owners and acceptance criteria.

## Phase MK-1 — Data model and storage abstraction — ✅ complete
### Step 1.1 — Persistent schemas (Account, ManagedApiKey, capability/quota, status enums)
- Success: schemas + input validation in code; capability model extensible.
- Verify: schema unit tests; malformed records rejected deterministically.
### Step 1.2 — Storage abstraction (`ManagedIdentityStore`)
- Success: runtime depends on an abstraction; file-backed impl exists; supports
  later DB-backed storage.
- Verify: storage contract tests pass; build clean.
### Step 1.3 — Hash stored secrets (scrypt + prefix)
- Success: plaintext returned once at creation; only hash+prefix persisted; auth
  works against hashes.
- Verify: tests confirm no raw secrets on disk; `managed-api-keys.test.mjs`.
### Exit
- schema + storage contract tests pass; legacy env-key auth unchanged.

## Phase MK-2 — Management auth + control-plane API — ✅ complete
### Step 2.1 — Management auth path (`SANDBOX_MANAGEMENT_KEY`)
- Success: management auth independent from tenant auth; management key only on
  management endpoints; tenant keys rejected there.
### Step 2.2 — Management endpoints
- `POST/GET /management/accounts`, `GET/PATCH/DELETE /management/accounts/:id`,
  `POST/GET /management/accounts/:id/keys`,
  `POST /management/keys/:id/{disable|enable|rotate}`, `DELETE /management/keys/:id`.
- Success: full account/key lifecycle via API; plaintext secret returned once;
  structured stable errors.
- Verify: `management-api.test.mjs`; curl smoke (`smoke:mgmt*` scripts).
### Step 2.3 — Audit events for mutations
- Success: create/disable/enable/rotate/delete logged with actor type, action,
  target id, timestamp, request id; secrets never logged.

## Phase MK-3 — Runtime auth integration — ✅ complete
### Step 3.1 — Composite auth (env keys + managed keys)
- Success: env keys still work; managed keys work for REST + HTTP MCP;
  disabled/revoked fail immediately.
- Verify: `managed-runtime-auth.test.mjs`, `mixed-mode-auth.test.mjs`.
### Step 3.2 — Tenant identity mapping
- Success: keys under one account resolve to the same tenant namespace; different
  accounts isolated; documented.

## Phase MK-4 — RBAC and capability enforcement — ✅ complete
### Step 4.1 — Route/tool scope enforcement (`read`/`write`/`exec`)
- Success: read-only keys cannot write/reset/exec; REST + MCP enforce the same
  model; 403 with structured error codes.
- Verify: `managed-scope-auth.test.mjs`, `authorization` tests.
### Step 4.2 — Capability flags (`maxSandboxes`, `persistenceAllowed`, `customImagesAllowed`)
- Success: deterministic evaluation; documented account-default vs key-override
  precedence; structured rejections.

## Phase MK-5 — Quotas and lifecycle constraints — ✅ complete
### Step 5.1 — Sandbox counting semantics (current active/named mappings per account)
- Success: semantics explicit + documented; reset/deletion/recovery edge cases defined.
### Step 5.2 — Enforce sandbox quota on start/create
- Success: reuse of existing allowed sandbox works; new create beyond quota fails
  cleanly (`ForbiddenError`).
### Step 5.3 — Enforce persistence restrictions
- Success: non-persistent accounts don't write durable mappings
  (`nonPersistentSandboxKeys`); restart behavior documented.

## Phase MK-6 — Observability and auditability — ✅ complete
### Step 6.1 — Structured logging (request id, actor, account/tenant, route, outcome, duration; no secrets)
### Step 6.2 — Metrics + health (`/metrics`, `/health` with build commit)
### Step 6.3 — Operator runbooks (bootstrap, create account, rotate, revoke, recover)

## Phase MK-7 — Hardening, migration, rollout — ✅ complete
### Step 7.1 — Migration path (env-only → mixed → managed-only) — see `MANAGED_API_KEYS_MIGRATION.md`
### Step 7.2 — Failure-mode tests (corrupt store, disabled mgmt key, rotation races, concurrent mutations, write failures)
### Step 7.3 — Release checklist — see `RELEASE_CHECKLIST.md`

## Part II definition of done
Operators manage accounts/keys via API; one env-stored management key secures the
control plane; managed keys authenticate on REST + MCP; scopes/capabilities/quotas
enforced; tenant isolation holds under managed-key auth; logs/metrics/docs/audit
sufficient; env-only deployments have a safe migration path. *(Met.)*

---

# Part III — Horizontal Scalability — ACTIVE / CURRENT TARGET

## Goal
Run multiple replicas behind a load balancer by introducing a ports & adapters
boundary around all durable state, then evolving the store:
**JSON files → LMDB (now) → Postgres (later)**.

## Reality check (read first)
- **LMDB on a persistent disk does NOT make us horizontally scalable.** It is an
  embedded, memory-mapped, single-host store; the disk mounts to one instance;
  LMDB must never live on a network filesystem. LMDB keeps us single-node.
- **The port abstraction is what makes us scalable-ready** — not the store choice.
- LMDB = correctness (ACID, no races) + performance (prefix scans, no full-file
  rewrite) + the boundary, still single-node. Postgres = the networked store
  multiple replicas share → the actual horizontal unlock; with a clean port it's a
  config swap + migration, not a rewrite.
- The provider's in-memory `Map`s are durable state, not a cache — they move behind
  the port. The live `DaytonaSandbox` handle cache stays per-process and rehydrates
  from `sandboxId` via `client.get()` (already done in `requireSandbox`).

## Problems being solved
1. Single-process in-memory state in `DaytonaSandboxProvider` → cannot run >1 replica.
2. File-based read-modify-write of state/key JSON → O(n) writes, no locking, lost updates.
3. O(n) blocking auth: `getKeyBySecret` scans every key with synchronous `scryptSync`.
4. No concurrency locking on lifecycle ops → concurrent `start` double-creates.

## Phase HS-0 — Ports & adapters boundary (no behavior change) — ✅

### Step 0.1 — Define `SandboxStateStore` port
```ts
export interface SandboxStateStore {
  getSandboxId(tenantId: string, sandboxName: string): Promise<string | null>;
  setSandboxId(tenantId: string, sandboxName: string, sandboxId: string): Promise<void>;
  clear(tenantId: string, sandboxName: string): Promise<void>;
  countTenantSandboxes(tenantId: string): Promise<number>;
  listAll(): Promise<Array<{ tenantId: string; sandboxName: string; sandboxId: string }>>;
}
```
- Success: interface exported in `src/sandbox/`; compiles.
- Verify: `npm run build`.

### Step 0.2 — Define `LockProvider` port
```ts
export interface LockProvider {
  withLock<T>(key: string, fn: () => Promise<T>): Promise<T>;  // key = `${tenantId}:${sandboxName}`
}
```
- Success: interface exported; key convention documented.
- Verify: `npm run build`.

### Step 0.3 — Extend `ManagedIdentityStore` with `getKeyByPrefix`
```ts
getKeyByPrefix(prefix: string): Promise<ManagedApiKeyRecord[]>;
```
- Success: method on interface; `FileManagedIdentityStore` implements it (naive scan OK here).
- Verify: `npm run build`.

### Step 0.4 — Reimplement current behavior as default adapters
- `FileSandboxStateStore` reproduces exact current state-file logic (v1/v2/legacy).
- `InProcessLockProvider` serializing mutex.
- `DaytonaSandboxProvider` takes both as deps; stops owning durable persistence;
  keeps live handle cache + `nonPersistentSandboxKeys` in memory.
- Success: provider no longer touches the state file directly; on-disk format
  byte-compatible; `nonPersistentSandboxKeys` semantics preserved.
- Verify: full `npm test` green (existing tests unchanged).

### Phase HS-0 exit
All durable access via ports; lifecycle wrapped in `withLock`; `npm test` green;
no client-observable change.

## Phase HS-1 — LMDB adapters (single-node, correct + fast) — ✅

### Step 1.1 — LMDB dependency + bootstrap
- Add `lmdb` (`lmdb-js`); resolve `LMDB_PATH` or under `SANDBOX_STATE_DIR`; open one shared env.
- Success: env opens/closes cleanly; path resolution mirrors `SANDBOX_STATE_DIR`.
- Verify: `lmdb-store.test.mjs` writes, reads, reopens, reads again.

### Step 1.2 — `LmdbSandboxStateStore`
- Keys: `sb:<tenantId>:<sandboxName> -> sandboxId`; count = range scan on `sb:<tenantId>:`.
- Success: implements port; correct counts; survives restart.
- Verify: shared adapter conformance suite (File + LMDB).

### Step 1.3 — `LmdbManagedIdentityStore` with prefix index
- Keys: `acct:<accountId>`, `acctslug:<slug>`, `key:<keyId>`,
  `keyprefix:<keyPrefix>:<keyId>`; `getKeyByPrefix` = range scan; rotate/cascade
  delete in an LMDB transaction.
- Success: implements port; prefix lookup returns only candidates; multi-step
  mutations atomic.
- Verify: `managed-api-keys.test.mjs` against LMDB; cascade-delete-no-orphans test.

### Step 1.4 — Auth path: prefix index + async scrypt
- `authenticateSandboxRequest` derives prefix → `getKeyByPrefix` → verify candidates;
  `secrets.ts` switches to async `scrypt`.
- Success: no all-keys scan; no synchronous scrypt on request path; timing-safe.
- Verify: `auth.test.mjs` + `managed-runtime-auth.test.mjs` green; latency flat as
  key count grows (sanity bench).

### Step 1.5 — Real `InProcessLockProvider` (closes MT-7)
- `Map<string, Promise>` mutex keyed by `${tenantId}:${sandboxName}`; `start`/`reset` inside `withLock`.
- Success: N concurrent `start` calls → exactly one Daytona `create`.
- Verify: concurrency test with a mock Daytona client.

### Step 1.6 — Migration importer (files → LMDB)
- If LMDB empty and legacy JSON exists, import once; idempotent.
- Success: existing state + key files import cleanly; re-run does not duplicate.
- Verify: seed legacy files, import, assert equivalent LMDB reads.

### Phase HS-1 exit
`STATE_BACKEND=lmdb` runs full suite green; concurrent-start race gone; auth
prefix-indexed + async; single instance still (documented).

## Phase HS-2 — Postgres adapters (actual horizontal scale) — ✅

### Step 2.1 — Schema + connection — ✅
- Tables: `accounts`, `api_keys` (index on `key_prefix`), `sandbox_state`
  (PK `(tenant_id, sandbox_name)`), `audit_events`.
- Success: migrations apply to fresh DB; pool configured; health covers DB reachability.
- Verify: migration test against ephemeral Postgres.

### Step 2.2 — `PgManagedIdentityStore` — ✅
- Success: passes shared conformance suite; `getKeyByPrefix` uses index.
- Verify: conformance suite green on Postgres.

### Step 2.3 — `PgSandboxStateStore` — ✅
- Success: passes conformance suite; `countTenantSandboxes` is a query (correct across replicas).
- Verify: conformance suite + two-replica quota test.

### Step 2.4 — `PgLockProvider` (cross-replica locking) — ✅
- `pg_advisory_xact_lock(hashtext(key))` or `SELECT … FOR UPDATE`; idempotent
  create via unique `(tenant_id, sandbox_name)` + on-conflict reuse.
- Success: concurrent `start` across two processes → one sandbox.
- Verify: multi-process test, shared DB, single create.

### Step 2.5 — Multi-replica deploy — ✅
- Config switch `STATE_BACKEND=lmdb|postgres`; drop persistent-disk requirement on
  the Postgres path; run 2+ replicas behind the LB.
- Success: two replicas, shared Postgres, no sticky sessions; isolation + quotas hold.
- Verify: smoke test against both replicas.

### Phase HS-2 exit
2+ replicas on shared Postgres; cross-replica lifecycle race-free; `/health` +
`/metrics` healthy on all replicas.

## Part III cross-cutting gotchas (design in HS-0)
- **`lastUsedAt`:** do NOT write per auth (contention). Drop / throttle / async
  fire-and-forget; decide in the port contract.
- **`nonPersistentSandboxKeys`:** never hit the store; per-process memory; document
  no restart survival / no sharing.
- **Migration:** idempotent importer per backend transition.
- **Quota counts:** store queries, never in-memory, or they leak across replicas.
- **Shared adapter conformance suite:** one suite parameterized over
  File/LMDB/Postgres guarantees parity at every swap.

---

# Consolidated status checklist

## Part I — Multi-Tenancy
- [x] MT-1 tenant-aware state
- [x] MT-2 tenant context through operations
- [x] MT-3 multi-sandbox per tenant
- [x] MT-4 HTTP tenant scoping
- [x] MT-5 MCP tenant scoping
- [x] MT-6 tenant-scoped recovery/reset
- [x] MT-7 concurrency/locking → closed by HS-1.5
- [x] MT-8 docs

## Part II — Managed API Keys
- [x] MK-0 foundations
- [x] MK-1 data model + storage abstraction
- [x] MK-2 management auth + API
- [x] MK-3 runtime auth integration
- [x] MK-4 RBAC + capability enforcement
- [x] MK-5 quotas + lifecycle constraints
- [x] MK-6 observability + auditability
- [x] MK-7 hardening + migration + rollout

## Part III — Horizontal Scalability
- [x] HS-0 ports boundary (0.1 SandboxStateStore, 0.2 LockProvider, 0.3 getKeyByPrefix, 0.4 default adapters)
- [x] HS-1 LMDB (1.1 bootstrap, 1.2 state store, 1.3 identity store, 1.4 auth index + async scrypt, 1.5 lock, 1.6 migration)
- [x] HS-2 Postgres (2.1 schema, 2.2 identity store, 2.3 state store, 2.4 lock, 2.5 multi-replica)
