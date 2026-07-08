2026-07-08 begin self-serve-signup — invite-code-gated signup + public-key registration, API + minimal web page; branch feat/self-serve-signup
2026-07-08 plan-approved — judge APPROVE after limiter-key + orphan-safety amendments; implementing step 1
2026-07-08 step-1-done — invite domain model + 3 store backends + pg migration; 12 conformance tests green per-backend, full suite 302 pass, lint clean
2026-07-08 step-2-done — /admin/invites CRUD+revoke behind management bearer, audit actions invite.create/revoke/delete persisted to pg; suite 307 pass, lint clean
2026-07-08 step-3-done — POST /signup live behind SIGNUP_ENABLED: invite-first validation, private-key raw rejection, disabled-until-redeemed accounts, dedicated XFF-aware limiter; 15 signup tests + suite 322 pass, lint clean
2026-07-08 step-4-done — admin panel invites view (mint/list/revoke/delete, one-time reveal ticket) + self-signup provenance badges; admin-ui tests + suite 322 pass, lint clean
