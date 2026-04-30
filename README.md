# sandbox-mcp

Minimal Daytona-backed MCP server for sandbox operations.

## Tools
- sandbox_start
- sandbox_status
- sandbox_list_files
- sandbox_read_file
- sandbox_write_file
- sandbox_run_command
- sandbox_run_app

## Local dev
```bash
npm install
cp .env.example .env
# fill DAYTONA_API_KEY
npm run dev
```

## Build
```bash
npm run build
npm start
```

## Docker
```bash
docker build -t sandbox-mcp .
docker run --rm -it \
  -e DAYTONA_API_KEY=... \
  -e DAYTONA_API_URL=https://app.daytona.io/api \
  -e DAYTONA_TARGET=us \
  sandbox-mcp
```

## scoutos.live deployment notes
This server is stdio-based today. If scoutos.live expects an HTTP MCP transport, add a second entrypoint using the MCP SDK streamable HTTP transport. This spike focuses on the minimal stdio server first.
