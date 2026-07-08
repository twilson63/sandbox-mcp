2026-07-08 begin self-serve-signup — invite-code-gated signup + public-key registration, API + minimal web page; branch feat/self-serve-signup
2026-07-08 plan-approved — judge APPROVE after limiter-key + orphan-safety amendments; implementing step 1
2026-07-08 step-1-done — invite domain model + 3 store backends + pg migration; 12 conformance tests green per-backend, full suite 302 pass, lint clean
2026-07-08 step-2-done — /admin/invites CRUD+revoke behind management bearer, audit actions invite.create/revoke/delete persisted to pg; suite 307 pass, lint clean
2026-07-08 step-3-done — POST /signup live behind SIGNUP_ENABLED: invite-first validation, private-key raw rejection, disabled-until-redeemed accounts, dedicated XFF-aware limiter; 15 signup tests + suite 322 pass, lint clean
2026-07-08 step-4-done — admin panel invites view (mint/list/revoke/delete, one-time reveal ticket) + self-signup provenance badges; admin-ui tests + suite 322 pass, lint clean
2026-07-08 step-5-done — public /signup page (WebCrypto keygen default, paste mode, private-key ticket); live smoke passed:
  0. GET /signup → 200 · 1. mint invite 201 · 2. POST /signup 201 active · 3. double-redeem 403 · 4. self-signed JWT → /sandbox/status 200 · 5. cleanup 200
  suite 327 pass, lint clean
2026-07-08 step-6-done — docs + smoke (file+lmdb) + review gates. Both gates independently found F1 (short-code scrypt amplification); fixed + regression-tested. F2 (500→409) + activation-failure audit also fixed. build/test(328)/lint green.
2026-07-08 complete — self-serve signup shipped on feat/self-serve-signup; all 6 steps pass, both review gates green after repair.
