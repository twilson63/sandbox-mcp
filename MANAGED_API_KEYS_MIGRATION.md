# Managed API Keys Migration Guide

## Goal

Migrate safely from env-only tenant API keys to managed API keys without breaking existing sandbox traffic.

## Supported rollout modes

### 1. Env-only
Current behavior:
- tenant keys come from `SANDBOX_API_KEYS` or `SANDBOX_API_KEYS_JSON`
- no managed key store required
- management API may be disabled

### 2. Mixed mode
Recommended migration mode:
- existing env keys continue working
- new managed accounts and keys are created through the management API
- both auth paths are accepted for sandbox REST and HTTP MCP

### 3. Managed-preferred
Operators stop issuing new env tenant keys and issue only managed keys.
- env keys may remain as break-glass credentials temporarily
- all normal tenant access should come from managed keys

### 4. Managed-only
Final mode:
- tenant access is expected to come only from managed keys
- env keys may be removed after successful cutover and validation

## Recommended rollout steps

### Step 1 — Deploy mixed-mode capable build
Required config:
- `SANDBOX_MANAGEMENT_KEY`
- managed key storage path via `MANAGED_API_KEYS_FILE`, `MANAGED_API_KEYS_DIR`, or `SANDBOX_STATE_DIR`

Keep existing tenant env keys in place.

Validation:
- existing env tenant key still works for REST and MCP
- management API is reachable with management key
- managed store file is created on first management mutation

### Step 2 — Create first managed account
Use the management API to create a real account slug for one tenant.

Validation:
- account can be fetched/listed
- audit events/logs show the account creation

### Step 3 — Create first managed key
Issue a managed key for that account.

Validation:
- managed key can call `GET /sandbox/status`
- managed key can initialize MCP and list tools
- tenant identity resolves to account slug as expected

### Step 4 — Compare behavior against existing env-based tenant
If the tenant previously used an env-backed key:
- verify REST still works
- verify MCP still works
- verify sandbox routing and isolation are unchanged

Validation:
- same operations succeed with both old and new credentials during migration window

### Step 5 — Rotate and revoke safely
Exercise management operations before full cutover:
- rotate a managed key
- confirm old secret stops working
- confirm new secret works
- disable/re-enable if needed

Validation:
- old rotated secret returns auth failure
- new secret succeeds

### Step 6 — Stop issuing env tenant keys
Once managed keys are proven for normal tenants:
- issue only managed keys for new tenants
- retain env keys only for temporary fallback or break-glass

### Step 7 — Remove env tenant keys
After successful validation and rollback planning:
- remove `SANDBOX_API_KEYS` / `SANDBOX_API_KEYS_JSON` tenant entries
- leave `SANDBOX_MANAGEMENT_KEY` configured

Validation:
- managed keys still work
- management API still works
- `/health` and `/metrics` look normal

## Rollback plan

If managed-key storage or management flows fail:
1. keep or restore env-backed tenant keys
2. continue using sandbox traffic through env keys
3. investigate managed-store path, permissions, and logs
4. do not remove break-glass env credentials until managed mode is validated

## Safety notes

- return plaintext managed secrets only once; store them securely at issuance time
- never log plaintext secrets
- treat `SANDBOX_MANAGEMENT_KEY` as a control-plane root credential
- prefer mixed-mode rollout first; do not jump directly to managed-only in production
