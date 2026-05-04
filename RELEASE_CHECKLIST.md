# Release Checklist

## Managed API Keys / Hosted Sandbox Release Checklist

### Configuration
- [ ] `DAYTONA_API_KEY` is set
- [ ] `DAYTONA_API_URL` is correct
- [ ] `DAYTONA_TARGET` is correct
- [ ] `SANDBOX_MANAGEMENT_KEY` is set and stored securely
- [ ] persistent storage path for managed keys is configured
- [ ] persistent storage path for sandbox state is configured if persistence is desired

### Pre-release validation
- [ ] `npm test` passes locally or in CI
- [ ] REST smoke test passes
- [ ] HTTP MCP smoke test passes
- [ ] management API create/list key flow passes
- [ ] `/health` returns 200
- [ ] `/metrics` returns expected structure

### Migration / rollout
- [ ] rollout mode chosen: env-only / mixed / managed-only
- [ ] break-glass env-backed tenant key retained if still needed
- [ ] first managed account created
- [ ] first managed key created and stored securely
- [ ] managed key verified for REST
- [ ] managed key verified for MCP
- [ ] rotation flow tested at least once in non-prod or pre-prod

### Observability
- [ ] structured logs visible in deployment platform
- [ ] request IDs visible in logs and responses
- [ ] audit events visible for management mutations
- [ ] metrics can be scraped or inspected
- [ ] auth failures and 5xx rates are being watched

### Security
- [ ] management key access is restricted to operators only
- [ ] tenant keys cannot access management endpoints
- [ ] management key cannot access tenant sandbox endpoints
- [ ] scope enforcement verified for read/write/exec
- [ ] no plaintext tenant secrets stored on disk

### Failure handling
- [ ] malformed managed store recovery behavior understood
- [ ] rollback procedure documented
- [ ] env-backed fallback path available if using mixed rollout
- [ ] key disable/revoke procedure documented

### Post-release checks
- [ ] create account via management API works
- [ ] create key via management API works
- [ ] rotate key via management API works
- [ ] old rotated secret no longer works
- [ ] new rotated secret works
- [ ] tenant isolation still holds across accounts
- [ ] quota and persistence restrictions behave as expected
