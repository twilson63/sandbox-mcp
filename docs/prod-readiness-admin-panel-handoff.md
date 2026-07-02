# LFG handoff — prod-readiness-admin-panel

Task: review sandbox-mcp for production-readiness optimizations/improvements, and build an admin panel for creating auth accounts and distributing credentials.

- 2026-07-01 begin — task slug `prod-readiness-admin-panel`, status: research in progress (2 Explore agents: architecture map + prod-readiness audit). PRD/progress HTML not yet written.
- 2026-07-01 plan-approved — PRD at docs/prod-readiness-admin-panel-prd.html; plan-review gate passed after fixing 1 blocker (XFF rightmost hop) + 6 advisories. Baseline npm test green (246 pass/2 skip). Next: implement Steps 1-9.
- 2026-07-01 research-done — architecture map + 21-finding prod audit complete. Key facts: management API (src/server/managementApi.ts) already has full account/key/JWT CRUD behind ADMIN_TOKEN||SANDBOX_MANAGEMENT_KEY shared bearer; no static serving in server. Planner subagent (Plan agent) spawned with proposed scope split: fix CRITICAL 1-3, HIGH 4-7, MEDIUM 10/15/16/17, LOW 18-20 + admin panel; defer 8,9,12,13,14,21.
