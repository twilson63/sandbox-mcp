# Production-readiness follow-ups

Findings from the 2026-07 production-readiness review that were deliberately
deferred. Each entry names the design decision that blocks it — these are not
forgotten, they are waiting on a call.

## 1. Data-plane audit events

**Evidence:** `onAuditEvent` is wired only into the management handler
(`src/server/httpServer.ts`); sandbox REST routes and MCP tool calls emit
structured logs but no durable audit events. Destructive tenant actions
(`run-command`, `write-file`, `push-files`, `destroy`, `reset`) leave no
queryable trail.

**Blocking decision:** an event taxonomy (which actions, what payload — full
command lines are sensitive), retention policy, and expected volume (tool
calls are orders of magnitude chattier than management mutations; the current
`audit_events` table and its `ts DESC` index were sized for control-plane
volume).

## 2. Durable audit delivery

**Evidence:** `src/scripts/http-server.ts` persists audit events
fire-and-forget; a Postgres outage drops management-mutation audit records
with only a warn log.

**Blocking decision:** whether compliance needs at-least-once delivery. If
yes: outbox table + retry, or accept-and-log. Pointless to build before #1
defines what must not be lost. (Partially mitigated: graceful shutdown now
drains in-flight writes on deploy.)

## 3. Pagination on list endpoints

**Evidence:** `src/management/pgStore.ts` `listAccounts`/`listKeys`/
`listJwtKeys`, `src/sandbox/pgStateStore.ts` `getAllMappings`, and
`pgCheckpointStore.ts` tenant listings have no `LIMIT`; `GET
/management/accounts` returns every account.

**Blocking decision:** API shape (cursor vs offset) — a breaking change for
existing management-API consumers and the admin panel. Fine at current tenant
counts; revisit before onboarding hundreds of tenants.

## 4. N+1 in `GET /admin/clients`

**Evidence:** `src/server/managementApi.ts` fans out one `listJwtKeys` query
per account. Bounded by account count and only on an operator endpoint.

**Blocking decision:** none technically (a join fixes it) — deferred because
it is moot until #3 settles the listing shape.

## 5. Multi-replica MCP sessions

**Evidence:** `src/server/httpMcp.ts` keeps sessions in a per-process map.
Idle-TTL eviction now exists, but a session created on replica A still 404s
on replica B.

**Blocking decision:** sticky routing at the LB (Render supports it) vs a
shared session store vs stateless-mode MCP. Infra choice, not code.

## 6. Remaining test gaps

**Evidence:** no dedicated tests for `src/server/telemetry.ts` counters.
(The review closed the other gaps: validation bounds, pgPool SSL/timeouts,
shutdown, rate limiting, metrics auth, admin panel contract.)

## 7. Code formatter

**Deliberately skipped** during the hardening pass: introducing Prettier
would reformat the repo and bury the security diffs / destroy `git blame`.
Adopt in a standalone commit if wanted.

## 8. MCP session TTL vs long-lived streams

**Evidence:** `src/server/httpMcp.ts` touches `lastSeenAt` only at request
receipt. A tool call or SSE stream open longer than the TTL (30 min) can be
closed mid-flight by the sweep.

**Blocking decision:** touch-on-activity (needs transport-level hooks) vs
skip-sessions-with-open-streams vs "30 min is fine, raise MCP_SESSION_TTL_MS
per deploy". Raise the TTL if long-running tools become common.

## 9. Wizard orphan account on partial failure

**Evidence:** the admin panel's new-client wizard does create-account then
create-key as two calls (`src/server/adminUi/app.js`); if the key call fails,
the account exists with no credential and a re-submit hits the duplicate-slug
error. (`POST /admin/clients` has server-side rollback, but it is JWT-first.)

**Blocking decision:** add a secret-key variant of the atomic
`/admin/clients` endpoint, or teach the wizard to resume onto the existing
account. Recovery today: open the account and issue the key from detail view.

## 10. Rate-limiter tradeoffs (documented, not bugs)

Fixed windows allow ~2× the failure budget across a window boundary, and a
flood of ~10k distinct client keys can evict a throttled entry
(`src/server/rateLimit.ts` eviction). Both are accepted for an in-memory,
dependency-free limiter; a sliding window or shared store is the upgrade path
if brute-force pressure ever becomes real.

## 11. `/metrics` scraper token

`GET /metrics` now requires the management bearer. If an external scraper
(Prometheus-style) ever needs it, add a dedicated read-only `METRICS_TOKEN`
instead of sharing the root credential.
