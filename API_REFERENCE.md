# API Reference

This document describes the hosted HTTP API and HTTP MCP tool surface for `sandbox-mcp`.

## Auth model

All protected HTTP and MCP calls require:

```http
Authorization: Bearer <sandbox_api_key>
```

Important:
- the caller may choose a `sandbox` name
- the caller may not choose a tenant id
- the service derives tenant identity from the authenticated API key record
- effective isolation is scoped by `(tenant, sandbox)`

Examples:
- Tom token + `sandbox=default` -> Tom's default sandbox
- Tom token + `sandbox=crm-prototype` -> Tom's CRM prototype sandbox
- Bill token + `sandbox=default` -> Bill's default sandbox

## Base URLs

Hosted HTTP base URL:

```text
https://sandbox-mcp.onrender.com
```

Hosted MCP endpoint:

```text
https://sandbox-mcp.onrender.com/mcp
```

## HTTP API

### `GET /health`
Public health check.

### `GET /sandbox/status`
Return sandbox status.

Default sandbox:

```http
GET /sandbox/status
Authorization: Bearer <sandbox_api_key>
```

Named sandbox:

```http
GET /sandbox/status?sandbox=crm-prototype
Authorization: Bearer <sandbox_api_key>
```

### `POST /sandbox/start`
Start or reuse a sandbox.

```json
{
  "sandbox": "crm-prototype"
}
```

If `sandbox` is omitted, `default` is used.

### `POST /sandbox/reset`
Clear cached state for one tenant+sandbox mapping. Does not delete the Daytona workspace; use `POST /sandbox/destroy` to tear it down.

```json
{
  "sandbox": "crm-prototype"
}
```

### `POST /sandbox/destroy`
Delete the Daytona workspace for this tenant/sandbox and clear local state (reclaims the remote sandbox). Idempotent. Requires `write` scope.

### `POST /sandbox/archive`
Archive the Daytona workspace for this tenant/sandbox and clear local state (lighter than destroy; recoverable on the Daytona side). Idempotent. Requires `write` scope.

### `POST /sandbox/list-files`
```json
{
  "sandbox": "crm-prototype",
  "path": "."
}
```

### `POST /sandbox/read-file`
```json
{
  "sandbox": "crm-prototype",
  "path": "app/index.js"
}
```

### `POST /sandbox/write-file`
```json
{
  "sandbox": "crm-prototype",
  "path": "app/index.js",
  "content": "console.log('hello')"
}
```

### `POST /sandbox/pull-files`
Pull multiple files in one response. `encoding` defaults to `base64` for asset-safe transfer; use `utf8` for text.

```json
{
  "sandbox": "crm-prototype",
  "paths": ["app/public/logo.png", "app/data.json"],
  "encoding": "base64"
}
```

### `POST /sandbox/push-files`
Push multiple files into the sandbox. Per-file `encoding` defaults to `utf8`; set `base64` for binary assets.

```json
{
  "sandbox": "crm-prototype",
  "files": [
    { "path": "app/data.json", "content": "{\"ok\":true}" },
    { "path": "app/public/logo.png", "content": "iVBORw0KGgo=", "encoding": "base64" }
  ]
}
```

### `POST /sandbox/run-command`
```json
{
  "sandbox": "crm-prototype",
  "command": "pwd && ls -la"
}
```

### `POST /sandbox/run-app`
```json
{
  "sandbox": "crm-prototype"
}
```

### `POST /sandbox/preview`
```json
{
  "sandbox": "crm-prototype",
  "port": 4646
}
```

## MCP tools

All tools below accept optional `sandbox`. If omitted, `default` is used.

### `sandbox_start`
```json
{
  "sandbox": "crm-prototype"
}
```

### `sandbox_status`
```json
{
  "sandbox": "crm-prototype"
}
```

### `sandbox_reset`
```json
{
  "sandbox": "crm-prototype"
}
```

### `sandbox_destroy`
```json
{
  "sandbox": "crm-prototype"
}
```

### `sandbox_archive`
```json
{
  "sandbox": "crm-prototype"
}
```

### `sandbox_list_files`
```json
{
  "sandbox": "crm-prototype",
  "path": "."
}
```

### `sandbox_read_file`
```json
{
  "sandbox": "crm-prototype",
  "path": "app/index.js"
}
```

### `sandbox_write_file`
```json
{
  "sandbox": "crm-prototype",
  "path": "app/index.js",
  "content": "console.log('hello')"
}
```

### `sandbox_pull_files`
```json
{
  "sandbox": "crm-prototype",
  "paths": ["app/public/logo.png", "app/data.json"],
  "encoding": "base64"
}
```

### `sandbox_push_files`
```json
{
  "sandbox": "crm-prototype",
  "files": [
    { "path": "app/data.json", "content": "{\"ok\":true}" },
    { "path": "app/public/logo.png", "content": "iVBORw0KGgo=", "encoding": "base64" }
  ]
}
```

### `sandbox_run_command`
```json
{
  "sandbox": "crm-prototype",
  "command": "pwd && ls -la"
}
```

### `sandbox_run_app`
```json
{
  "sandbox": "crm-prototype"
}
```

### `sandbox_preview`
```json
{
  "sandbox": "crm-prototype",
  "port": 4646
}
```

## State model

The service persists sandbox mappings in a version 2 format:

```json
{
  "version": 2,
  "tenants": {
    "tom": {
      "sandboxes": {
        "default": { "sandboxId": "sbx-123" },
        "crm-prototype": { "sandboxId": "sbx-456" }
      }
    }
  }
}
```

The service also tolerates older persisted formats and upgrades them on write.
