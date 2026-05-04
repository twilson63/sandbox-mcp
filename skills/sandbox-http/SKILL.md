---
name: sandbox-http
description: Use the hosted sandbox service on Render to create/reuse a Daytona sandbox, inspect files, edit files, run commands, start apps, and fetch previews over authenticated HTTP or MCP.
---

# Sandbox HTTP Skill

Use this skill when you need a remote editable sandbox with file operations, shell commands, app startup, or preview URLs.

## Primary endpoint

Hosted base URL:

```text
https://sandbox-mcp.onrender.com
```

Authenticated MCP endpoint:

```text
https://sandbox-mcp.onrender.com/mcp
```

## Authentication

All protected calls require the same bearer token:

```http
Authorization: Bearer <sandbox_api_key>
```

Only `/health` is public.

## Recommended integration mode

Prefer the plain HTTP API unless the client has solid MCP Streamable HTTP support.

Use MCP only when the client reliably supports:
- HTTP MCP / Streamable HTTP
- persistent `Mcp-Session-Id`
- sending auth headers on all MCP requests

If MCP behaves inconsistently, switch to REST.

## REST API

Base URL:

```text
https://sandbox-mcp.onrender.com
```

### Health check

```http
GET /health
```

### Get sandbox status

```http
GET /sandbox/status
Authorization: Bearer <token>
```

Optional query parameter:

```text
?sandbox=crm-prototype
```

### Start or reuse sandbox

```http
POST /sandbox/start
Authorization: Bearer <token>
Content-Type: application/json

{"sandbox":"crm-prototype"}
```

If the stored Daytona workspace reference is stale, archived, or no longer authorized, the service may clear that cached state and create a fresh sandbox automatically.

### Reset cached sandbox state

```http
POST /sandbox/reset
Authorization: Bearer <token>
Content-Type: application/json

{"sandbox":"crm-prototype"}
```

Use this if the remote service is stuck on a stale Daytona sandbox id and you want to force the next start to create a fresh workspace.

### List files

```http
POST /sandbox/list-files
Authorization: Bearer <token>
Content-Type: application/json

{"sandbox":"crm-prototype","path":"."}
```

### Read file

```http
POST /sandbox/read-file
Authorization: Bearer <token>
Content-Type: application/json

{"sandbox":"crm-prototype","path":"app/index.js"}
```

### Write file

```http
POST /sandbox/write-file
Authorization: Bearer <token>
Content-Type: application/json

{"sandbox":"crm-prototype","path":"app/index.js","content":"console.log('hello')"}
```

### Run command

```http
POST /sandbox/run-command
Authorization: Bearer <token>
Content-Type: application/json

{"sandbox":"crm-prototype","command":"pwd && ls -la"}
```

### Start app

```http
POST /sandbox/run-app
Authorization: Bearer <token>
Content-Type: application/json

{"sandbox":"crm-prototype"}
```

This starts `npm start` in `app/` with `PORT=4646` inside the sandbox.

### Get preview

```http
POST /sandbox/preview
Authorization: Bearer <token>
Content-Type: application/json

{"sandbox":"crm-prototype","port":4646}
```

## Typical workflow

1. `POST /sandbox/start`
2. `POST /sandbox/list-files`
3. `POST /sandbox/read-file` as needed
4. `POST /sandbox/write-file` to create/update files
5. `POST /sandbox/run-command` for install/build/test steps
6. `POST /sandbox/run-app`
7. `POST /sandbox/preview` if a preview URL is needed

## Important behaviors

- The service may return a sandbox `workspaceId` once started.
- The same bearer token must be sent on every protected request.
- In hosted mode, one authenticated API key identity maps to one tenant namespace.
- One tenant namespace can manage multiple named sandboxes.
- Different API key identities are expected to get different isolated sandboxes.
- Different sandbox names under the same API key are also isolated from each other.
- `GET /health` returning `200` does not guarantee Daytona operations are started yet; it only means the service is alive.
- If file or command requests fail with auth errors after one request succeeded, the client is likely dropping the `Authorization` header on follow-up calls.

## MCP usage

If using MCP, configure:

- URL: `https://sandbox-mcp.onrender.com/mcp`
- Headers:

```json
{
  "Authorization": "Bearer <sandbox_api_key>"
}
```

Expected MCP tools:
- `sandbox_start` (optional `sandbox` arg)
- `sandbox_status` (optional `sandbox` arg)
- `sandbox_reset` (optional `sandbox` arg)
- `sandbox_list_files` (optional `sandbox` arg)
- `sandbox_read_file` (optional `sandbox` arg)
- `sandbox_write_file` (optional `sandbox` arg)
- `sandbox_run_command` (optional `sandbox` arg)
- `sandbox_run_app` (optional `sandbox` arg)
- `sandbox_preview` (optional `sandbox` arg)

## Guidance for agents

- Use REST if you only need reliable remote tool execution.
- Use MCP if the host client already has stable MCP support.
- Always start by checking `/health` and then calling `sandbox/start` or `sandbox/status`.
- If you need more than one workspace under the same key, pass distinct sandbox names such as `default`, `crm-prototype`, or `landing-page`.
- Remember that the caller chooses the sandbox name, but the server chooses the tenant identity from the bearer token; callers cannot select another tenant namespace directly.
- Prefer `list-files` + `read-file` before overwriting files.
- Use `run-command` for dependency installation, test runs, and diagnostics.
- Use `run-app` followed by `preview` when a browser-previewable app is needed.
