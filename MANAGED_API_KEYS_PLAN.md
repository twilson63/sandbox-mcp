# Managed API Keys Production Plan

## Goal

Add a production-capable, API-centric key-management control plane to `sandbox-mcp` without introducing a full user-management system.

The system should support:
- operator-managed accounts
- operator-managed API keys
- one environment-stored management key for privileged control-plane actions
- account/key capabilities and quotas
- runtime enforcement in both REST and MCP
- safe rollout from the current env-only model

## Delivery rules

This plan is intentionally gated.

Rules:
1. Do not start the next step until the current step's success criteria are verified.
2. Every phase must end with explicit passing checks.
3. New behavior must be covered by tests before the phase is considered complete.
4. Keep backward compatibility for existing env-configured tenant keys until migration is complete.

---

# Phase 0 — Foundations and guardrails

## Objective
Create the implementation guardrails needed so the rest of the work lands safely.

## Step 0.1 — Define terminology and invariants
Document the core control-plane concepts:
- management key
- account
- API key
- capability
- quota
- tenant identity
- sandbox identity

### Success criteria
- a single source of truth exists for terminology and invariants
- the team agrees on whether tenant identity maps to account id, key id, or account slug
- invariants are documented, including:
  - a sandbox request authenticates as exactly one account
  - a tenant request may carry a sandbox name but may not override account identity
  - management endpoints are inaccessible to tenant API keys

### Verification
- documentation added to repo
- terminology reviewed in issue #2 and linked sub-issues

## Step 0.2 — Add phase gates to issue tracking
Map each implementation phase to tracked issues/checklists.

### Success criteria
- parent issue #2 references all implementation phases
- each phase has a clear owner and acceptance criteria
- every sub-issue has explicit tests/docs requirements

### Verification
- GitHub issues updated
- plan doc linked from parent issue

---

# Phase 1 — Data model and storage abstraction

## Objective
Introduce the persistent model for accounts and managed keys without changing runtime auth behavior yet.

## Step 1.1 — Define persistent schemas
Add schemas for:
- Account
- ManagedApiKey
- capability/quota objects
- status enums (`active`, `disabled`, `revoked`)

Suggested fields:

### Account
- `accountId`
- `slug`
- `displayName`
- `status`
- `capabilities`
- `createdAt`
- `updatedAt`

### ManagedApiKey
- `keyId`
- `accountId`
- `name`
- `keyPrefix`
- `secretHash`
- `status`
- `scopes`
- `capabilityOverrides`
- `createdAt`
- `updatedAt`
- `lastUsedAt`

### Success criteria
- schema definitions exist in code
- input validation exists for persistence and API payloads
- capability model supports extension without breaking stored records

### Verification
- unit tests for schema validation
- malformed records rejected deterministically

## Step 1.2 — Introduce storage abstraction
Create a storage interface for managed accounts and keys.

Initial methods:
- `createAccount`
- `getAccount`
- `listAccounts`
- `updateAccount`
- `createKey`
- `getKeyBySecret`
- `listKeys`
- `updateKey`
- `deleteKey`

### Success criteria
- runtime code depends on an abstraction, not a concrete file layout
- a file-backed implementation exists for initial deployment
- the abstraction supports later DB-backed storage

### Verification
- storage contract tests pass against file-backed implementation
- repository builds cleanly

## Step 1.3 — Store hashed key secrets
Never persist raw tenant API key secrets after creation.

### Success criteria
- plaintext key material is returned only once at creation time
- persisted records store a hash + prefix, not the full secret
- lookup/authentication works against hashed secrets

### Verification
- tests confirm persisted files do not contain raw created secrets
- auth tests pass for valid and invalid managed keys

## Phase 1 exit criteria
- schema tests pass
- storage contract tests pass
- build passes
- legacy env-key auth still works unchanged

## Required verification before Phase 2
- `npm test`
- explicit tests for malformed storage recovery
- manual review that no plaintext tenant keys are written to disk

---

# Phase 2 — Management authentication and control-plane API

## Objective
Add a privileged operator API secured by a single environment-stored management key.

## Step 2.1 — Add management auth path
Introduce a separate auth path for management operations.

Proposed env var:
- `SANDBOX_MANAGEMENT_KEY`

### Success criteria
- management auth is independent from tenant key auth
- management key is accepted only on management endpoints
- tenant keys are rejected on management endpoints
- management key is rejected on tenant sandbox endpoints unless explicitly intended

### Verification
- auth tests for positive/negative cases
- no auth ambiguity between control plane and data plane

## Step 2.2 — Add management endpoints
Add routes such as:
- `POST /management/accounts`
- `GET /management/accounts`
- `GET /management/accounts/:accountId`
- `POST /management/accounts/:accountId/keys`
- `GET /management/accounts/:accountId/keys`
- `POST /management/keys/:keyId/disable`
- `POST /management/keys/:keyId/enable`
- `POST /management/keys/:keyId/rotate`
- `DELETE /management/keys/:keyId`

### Success criteria
- operator can create account
- operator can create key and receive plaintext secret once
- operator can list, disable, rotate, and delete keys via API
- errors are structured and stable

### Verification
- endpoint integration tests pass
- curl-based smoke flow passes locally

## Step 2.3 — Add audit events for management mutations
Emit audit logs for all account/key mutations.

### Success criteria
- create/disable/enable/rotate/delete actions are logged
- logs include actor type (`management`), action, target id, timestamp, and request id
- secrets are never logged

### Verification
- tests assert audit events emitted
- manual log review confirms no secret leakage

## Phase 2 exit criteria
- full management lifecycle works via API
- management auth is separated from tenant auth
- audit logging exists for mutations

## Required verification before Phase 3
- `npm test`
- manual create/disable/rotate/delete smoke flow
- review of responses and logs for secret handling

---

# Phase 3 — Runtime auth integration for managed keys

## Objective
Allow sandbox REST and MCP traffic to authenticate using managed keys from persistent storage.

## Step 3.1 — Add composite key loading/auth path
Runtime auth must support:
- existing env-configured keys
- managed persistent keys

### Success criteria
- env-configured keys still work
- managed keys work for REST
- managed keys work for HTTP MCP
- disabled/revoked keys fail immediately

### Verification
- auth tests cover env and managed keys together
- HTTP and MCP integration tests pass

## Step 3.2 — Define tenant identity mapping
Choose and implement the tenant mapping rule.

Recommended:
- tenant/account identity derives from `accountId` or stable account slug
- individual keys are credentials under that account

### Success criteria
- all keys for the same account resolve to the same tenant namespace unless explicitly designed otherwise
- runtime isolation remains by `(account, sandbox)`
- docs explain this clearly

### Verification
- tests confirm two keys on same account hit same tenant namespace
- tests confirm different accounts remain isolated

## Phase 3 exit criteria
- managed keys are first-class runtime credentials
- MCP and REST both authenticate them
- disabled/revoked behavior is consistent

## Required verification before Phase 4
- `npm test`
- REST smoke with managed key
- MCP smoke with managed key

---

# Phase 4 — RBAC and capability enforcement

## Objective
Move from authentication-only to authorization with enforced scopes and capabilities.

## Step 4.1 — Enforce route/tool scopes
Enforce at minimum:
- `read`
- `write`
- `exec`
- `manage` for control plane if needed later

### Success criteria
- read-only keys cannot write/reset/exec
- write-only or reduced keys are constrained correctly
- REST and MCP enforce the same permission model

### Verification
- REST authorization matrix tests
- MCP authorization matrix tests
- 403 responses include structured error codes

## Step 4.2 — Enforce capability flags
Initial capabilities:
- `maxSandboxes`
- `persistenceAllowed`
- `customImagesAllowed`

### Success criteria
- capability evaluation is deterministic
- account defaults and key overrides have documented precedence
- runtime rejects disallowed operations with structured errors

### Verification
- tests for allowed/denied persistence behavior
- tests for capability override precedence
- tests for quota exceeded cases

## Phase 4 exit criteria
- authorization is enforced, not just declared
- documented scope/capability model matches behavior

## Required verification before Phase 5
- `npm test`
- manual negative-path checks for forbidden operations
- docs updated with permission model

---

# Phase 5 — Quotas and lifecycle constraints

## Objective
Enforce account-level safety limits for sandbox creation and persistence.

## Step 5.1 — Define sandbox counting semantics
Decide whether `maxSandboxes` means:
- active sandboxes
- named sandboxes currently mapped
- lifetime created sandboxes

Recommended initial meaning:
- current active/named sandbox mappings per account

### Success criteria
- counting semantics are explicit and documented
- edge cases are defined for reset/deletion/recovery

### Verification
- tests cover boundary conditions exactly at limit and above limit

## Step 5.2 — Enforce sandbox quota on start/create
Block creation of new named sandboxes when quota is exceeded.

### Success criteria
- reusing an existing allowed sandbox still works
- creating a new named sandbox beyond quota fails cleanly
- error message/code is deterministic

### Verification
- integration tests for reuse vs new-create behavior
- smoke test using management-created account with low quota

## Step 5.3 — Enforce persistence restrictions
Accounts or keys that are not allowed persistence should not use durable mapping state.

### Success criteria
- non-persistent accounts can still use ephemeral sandboxes if supported
- persistent storage is not written for disallowed accounts
- behavior is documented and observable

### Verification
- tests confirm state file does not retain disallowed mappings
- restart behavior matches documented expectations

## Phase 5 exit criteria
- quota and persistence behavior are reliably enforced
- operators can reason about account limits from API and docs

## Required verification before Phase 6
- `npm test`
- focused quota smoke test
- focused persistence smoke test

---

# Phase 6 — Observability and auditability

## Objective
Make the new control plane operable in production.

## Step 6.1 — Structured logging
Add consistent structured logs for:
- management requests
- sandbox requests
- auth decisions
- quota denials
- key lifecycle changes

### Success criteria
- logs contain request id, actor type, account/tenant id where applicable, route/tool, outcome, and duration
- no secrets are logged

### Verification
- tests for log redaction where practical
- manual review in local/dev logs

## Step 6.2 — Metrics and health visibility
Add metrics for:
- key auth success/failure
- management mutations
- quota denials
- active managed accounts/keys
- MCP session counts

### Success criteria
- operators can observe key lifecycle and auth failures
- dashboards/metric naming are documented

### Verification
- metrics endpoint or instrumentation tests pass
- manual scrape or local inspection succeeds

## Step 6.3 — Audit log and runbooks
Document operator workflows:
- bootstrap management key
- create first account
- rotate a key
- revoke a key
- recover from bad config

### Success criteria
- operator docs exist
- break-glass and rollback paths are documented

### Verification
- docs reviewed against actual API behavior

## Phase 6 exit criteria
- managed-key system is observable enough to operate in production
- audit and support workflows are documented

## Required verification before Phase 7
- `npm test`
- manual operator flow using docs only

---

# Phase 7 — Hardening, migration, and rollout

## Objective
Prepare for safe adoption in hosted production.

## Step 7.1 — Migration path from env-only keys
Define and implement rollout path:
- env-only
- mixed mode
- managed-only

### Success criteria
- existing deployments do not break
- operators can migrate accounts without downtime
- fallback path exists if managed-key storage fails

### Verification
- migration tests or scripted dry run
- rollout doc reviewed

## Step 7.2 — Failure-mode testing
Add tests for:
- corrupted managed-key store
- disabled management key
- key rotation race conditions
- concurrent management mutations
- storage write failures

### Success criteria
- failure behavior is deterministic and documented
- control plane fails closed where appropriate

### Verification
- targeted failure-mode tests pass

## Step 7.3 — Release checklist
Define a production release checklist covering:
- env config
- management key rotation
- monitoring/alerts
- backup strategy for managed-key storage
- rollback steps

### Success criteria
- repeatable release checklist exists
- on-call/operator concerns are documented

### Verification
- checklist used once in staging or pre-prod rollout

## Phase 7 exit criteria
- migration story exists
- failure modes are tested
- release checklist is documented and usable

---

# Recommended execution order by issue

1. #3 Design managed account and API-key data model + persistence
2. #4 Add management API secured by a single environment-stored management key
3. #5 Implement basic RBAC and capability enforcement for managed accounts and keys
4. #6 Add account/key capability attributes and quota enforcement for sandbox operations
5. #7 Add tests, audit logging, docs, and migration guidance for managed API keys

Note: issue #7 should be worked continuously, but phase exit gates should prevent moving ahead without its required pieces for the current phase.

---

# Definition of done

This initiative is done when:
- operators can create and manage accounts and keys entirely via API
- a single env-stored management key secures control-plane operations
- managed keys authenticate on REST and MCP
- runtime enforces scopes, capabilities, and quotas consistently
- tenant isolation remains correct under managed-key auth
- logs, metrics, docs, and audit trails are sufficient for hosted operations
- env-only deployments retain a safe migration path
