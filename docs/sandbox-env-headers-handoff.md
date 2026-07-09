2026-07-08 begin sandbox-env-headers — per-command env injection from allowlisted X-Sandbox-Env-* request headers (blocklist policy, no capability gate); branch feat/sandbox-env-headers
2026-07-08 plan-approved — judge APPROVE after B1 header-size fix + A1 rawHeaders parsing; implementing step 1
2026-07-08 step-1-done — parseSandboxEnvHeaders + blocklist + limits (rawHeaders); 14 unit tests green
2026-07-08 step-2-done — commandEnv threaded to run-command/run-app executeCommand only; provider test asserts probes stay env-free
2026-07-08 step-3-done — maxHeaderSize 32K + REST wiring; fetch e2e propagation + 400 boundaries green
2026-07-08 step-5-done — sentinel no-leakage test (both routes + /metrics) green
2026-07-08 steps-4+6-done — MCP out-of-scope + full docs; suite 348 pass, lint clean
