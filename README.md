# sandbox-mcp

A minimal Daytona-backed MCP server that exposes sandbox operations as tools for coding agents.

This project is a spike intended to make Daytona workspaces agent-friendly without building a custom agent runtime in the middle. The idea is to let an external agent platform such as Scout orchestrate dialogue, planning, and tool use, while this server provides the concrete sandbox capabilities.

## What it provides

The MCP server exposes a small set of tools over stdio:

- `sandbox_start`
- `sandbox_status`
- `sandbox_list_files`
- `sandbox_read_file`
- `sandbox_write_file`
- `sandbox_run_command`
- `sandbox_run_app`
- `sandbox_preview`

These tools let an agent:
- create or reuse a Daytona sandbox
- inspect files
- edit files
- run shell commands
- start an application in `app/`
- obtain a preview URL for display in a UX frame

By default, apps are launched on port `4646` to avoid the common local collisions around `3000` and `3001`. The preview tool remains overridable by port.

## Why this exists

Instead of building a custom planner / executor / approval runtime inside an app backend, this spike explores a simpler architecture:

1. Daytona is exposed as an MCP tool server.
2. Scout or another agent runtime acts as the middle layer.
3. The frontend talks to the agent runtime.
4. The agent runtime calls these sandbox tools directly.

This keeps the sandbox layer focused and makes it easier to iterate on the agent UX independently.

## Transport

This server currently runs as a **stdio MCP server**.

That makes it useful for local agent integrations and platforms that can launch MCP tool servers as child processes.

If your deployment platform expects **HTTP MCP transport**, you will need a second entrypoint using the MCP SDK HTTP / streamable transport. This spike focuses on the smallest working stdio version first.

## Tool reference

### `sandbox_start`
Start or reuse the configured Daytona sandbox.

**Input:** none

**Output:** sandbox status JSON

---

### `sandbox_status`
Return the current sandbox status.

**Input:** none

**Output:** sandbox status JSON

---

### `sandbox_list_files`
List files in the sandbox at a path.

**Input:**
```json
{
  "path": "."
}
```

**Notes:**
- defaults to `.` when omitted

---

### `sandbox_read_file`
Read a file from the sandbox.

**Input:**
```json
{
  "path": "app/index.js"
}
```

---

### `sandbox_write_file`
Write a file into the sandbox.

**Input:**
```json
{
  "path": "app/index.js",
  "content": "console.log('hello')"
}
```

---

### `sandbox_run_command`
Run a shell command inside the sandbox.

**Input:**
```json
{
  "command": "cd app && npm install"
}
```

**Output:**
- `exitCode`
- `stdout`
- `stderr`

---

### `sandbox_run_app`
Start the app in `app/` by running `npm start` with `PORT=4646`, wait for port `4646`, and return a preview URL.

**Input:** none

**Output:** sandbox status with `previewUrl`

---

### `sandbox_preview`
Return a preview URL for a running HTTP server on a port without restarting the app.

**Input:**
```json
{
  "port": 4646
}
```

**Notes:**
- defaults to `4646`
- useful for rendering the running app in a UI frame

## Environment variables

Create a `.env` file or pass environment variables directly.

Example:

```env
DAYTONA_API_KEY=
DAYTONA_API_URL=https://app.daytona.io/api
DAYTONA_TARGET=us
```

## Local development

Install dependencies:

```bash
npm install
```

Copy env template:

```bash
cp .env.example .env
```

Fill in your Daytona credentials, then run:

```bash
npm run dev
```

Because this is a stdio MCP server, it will wait for an MCP client to connect via stdio.

## Build

```bash
npm run build
```

## Start compiled server

```bash
npm start
```

## Docker

Build image:

```bash
docker build -t sandbox-mcp .
```

Run container:

```bash
docker run --rm -it \
  -e DAYTONA_API_KEY=... \
  -e DAYTONA_API_URL=https://app.daytona.io/api \
  -e DAYTONA_TARGET=us \
  sandbox-mcp
```

## Example agent use cases

An external agent can use this server to:

1. start a fresh Daytona sandbox
2. inspect the workspace
3. write an app into `app/`
4. run dependency installation
5. run the app
6. request a preview URL
7. continue making changes over time

## Current limitations

- stdio transport only
- no authentication layer beyond Daytona credentials
- no multi-session persistence beyond process state
- no explicit app stop/restart tool yet
- no built-in policy enforcement beyond the tool surface itself

## Good next steps

- add HTTP MCP transport for hosted deployment
- add sandbox restart / stop helpers
- add optional file search helper
- add better session identity / sandbox mapping
- test directly with Scout agents and scoutos.live

## Scripts

- `npm run dev` — run stdio MCP server via tsx
- `npm run build` — compile TypeScript
- `npm start` — run compiled server
