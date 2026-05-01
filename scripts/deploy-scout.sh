#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

SCOUT_BASE_URL="${SCOUTOS_LIVE_BASE_URL:-${SCOUT_BASE_URL:-https://scoutos.live}}"
SCOUT_API_KEY="${SCOUTOS_LIVE_API_KEY:-${SCOUT_API_KEY:-}}"
SCOUT_SUBDOMAIN="${SCOUTOS_LIVE_SUBDOMAIN:-${SCOUT_SUBDOMAIN:-}}"
SCOUT_PUBLISH_CODE="${SCOUTOS_LIVE_PUBLISH_CODE:-${SCOUT_PUBLISH_CODE:-}}"
SCOUT_DEPLOY_ENV_KEYS="${SCOUT_DEPLOY_ENV_KEYS:-DAYTONA_API_KEY,DAYTONA_API_URL,DAYTONA_TARGET,SANDBOX_API_KEYS,SANDBOX_API_KEYS_JSON,PORT,HOST}"
DEPLOY_REF="${1:-HEAD}"
POLL_INTERVAL_SECONDS="${POLL_INTERVAL_SECONDS:-5}"
MAX_POLLS="${MAX_POLLS:-180}"

if [[ -z "$SCOUT_API_KEY" ]]; then
  echo "Missing SCOUTOS_LIVE_API_KEY (or SCOUT_API_KEY)" >&2
  exit 1
fi

if [[ -z "$SCOUT_SUBDOMAIN" ]]; then
  echo "Missing SCOUTOS_LIVE_SUBDOMAIN (or SCOUT_SUBDOMAIN)" >&2
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is required" >&2
  exit 1
fi

if ! git rev-parse --verify "$DEPLOY_REF" >/dev/null 2>&1; then
  echo "Git ref not found: $DEPLOY_REF" >&2
  exit 1
fi

if [[ "$DEPLOY_REF" == "HEAD" ]] && [[ -n "$(git status --porcelain)" ]]; then
  echo "Working tree has uncommitted changes. Commit first or pass an explicit ref." >&2
  exit 1
fi

ARCHIVE_FILE="$(mktemp -t scout-build-XXXXXX.tar.gz)"
BUILD_RESPONSE_FILE="$(mktemp -t scout-build-response-XXXXXX.json)"
STATUS_FILE="$(mktemp -t scout-build-status-XXXXXX.json)"
LOGS_FILE="$(mktemp -t scout-build-logs-XXXXXX.txt)"
trap 'rm -f "$ARCHIVE_FILE" "$BUILD_RESPONSE_FILE" "$STATUS_FILE" "$LOGS_FILE"' EXIT

GIT_SHA="$(git rev-parse --short "$DEPLOY_REF")"
APP_URL="https://${SCOUT_SUBDOMAIN}.scoutos.live"
HEALTH_URL="${APP_URL}/health"

printf 'Packaging %s at %s\n' "$DEPLOY_REF" "$GIT_SHA"
git archive --format=tar.gz --output="$ARCHIVE_FILE" "$DEPLOY_REF"

BUILD_URL="${SCOUT_BASE_URL%/}/api/build?subdomain=${SCOUT_SUBDOMAIN}"
if [[ -n "$SCOUT_PUBLISH_CODE" ]]; then
  BUILD_URL+="&code=${SCOUT_PUBLISH_CODE}"
fi

DEPLOY_ENV_JSON="$(SCOUT_DEPLOY_ENV_KEYS="$SCOUT_DEPLOY_ENV_KEYS" python3 - <<'PY'
import json, os
keys = [key.strip() for key in os.environ.get('SCOUT_DEPLOY_ENV_KEYS', '').split(',') if key.strip()]
values = {}
for key in keys:
    value = os.environ.get(key)
    if value:
        values[key] = value
print(json.dumps(values, separators=(',', ':')))
PY
)"

DEPLOY_ENV_COUNT="$(python3 - <<'PY' "$DEPLOY_ENV_JSON"
import json, sys
print(len(json.loads(sys.argv[1])))
PY
)"

if [[ "$DEPLOY_ENV_COUNT" -gt 0 ]]; then
  BUILD_URL+="&env=$(python3 - <<'PY' "$DEPLOY_ENV_JSON"
import sys, urllib.parse
print(urllib.parse.quote(sys.argv[1], safe=''))
PY
)"
  printf 'Including %s app env vars in deploy request: %s\n' "$DEPLOY_ENV_COUNT" "$SCOUT_DEPLOY_ENV_KEYS"
else
  echo 'No app env vars included in deploy request.'
fi

printf 'Uploading build context to %s\n' "$BUILD_URL"
HTTP_CODE="$(
  curl -sS \
    -o "$BUILD_RESPONSE_FILE" \
    -w '%{http_code}' \
    -X POST "$BUILD_URL" \
    -H "X-API-Key: ${SCOUT_API_KEY}" \
    -H 'Content-Type: application/gzip' \
    --data-binary @"$ARCHIVE_FILE"
)"

if [[ "$HTTP_CODE" != "202" ]]; then
  echo "Build request failed with HTTP $HTTP_CODE" >&2
  cat "$BUILD_RESPONSE_FILE" >&2
  exit 1
fi

BUILD_ID="$(python3 - "$BUILD_RESPONSE_FILE" <<'PY'
import json, sys
with open(sys.argv[1], 'r', encoding='utf-8') as f:
    data = json.load(f)
for key in ('buildId', 'id'):
    value = data.get(key)
    if isinstance(value, str) and value:
        print(value)
        raise SystemExit(0)
raise SystemExit('Could not find buildId in response: ' + json.dumps(data))
PY
)"

printf 'Build started: %s\n' "$BUILD_ID"
STATUS_URL="${SCOUT_BASE_URL%/}/api/build/${BUILD_ID}/status"
LOGS_URL="${SCOUT_BASE_URL%/}/api/build/${BUILD_ID}/logs"

extract_status() {
  python3 - "$1" <<'PY'
import json, sys
with open(sys.argv[1], 'r', encoding='utf-8') as f:
    data = json.load(f)
for key in ('status', 'state', 'phase'):
    value = data.get(key)
    if isinstance(value, str) and value:
        print(value)
        raise SystemExit(0)
print('unknown')
PY
}

is_terminal_success() {
  local value
  value="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  [[ "$value" == "success" || "$value" == "succeeded" || "$value" == "ready" || "$value" == "completed" || "$value" == "deployed" ]]
}

is_terminal_failure() {
  local value
  value="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  [[ "$value" == "failed" || "$value" == "error" || "$value" == "cancelled" || "$value" == "canceled" || "$value" == "timeout" ]]
}

LAST_STATUS=""
for ((i=1; i<=MAX_POLLS; i++)); do
  STATUS_HTTP_CODE="$(
    curl -sS \
      -o "$STATUS_FILE" \
      -w '%{http_code}' \
      -H "X-API-Key: ${SCOUT_API_KEY}" \
      "$STATUS_URL"
  )"

  if [[ "$STATUS_HTTP_CODE" != "200" ]]; then
    echo "Status request failed with HTTP $STATUS_HTTP_CODE" >&2
    cat "$STATUS_FILE" >&2
    exit 1
  fi

  LAST_STATUS="$(extract_status "$STATUS_FILE")"
  printf 'Poll %d/%d: %s\n' "$i" "$MAX_POLLS" "$LAST_STATUS"

  if is_terminal_success "$LAST_STATUS"; then
    break
  fi

  if is_terminal_failure "$LAST_STATUS"; then
    echo "Build failed with status: $LAST_STATUS" >&2
    curl -sS -H "X-API-Key: ${SCOUT_API_KEY}" "$LOGS_URL" -o "$LOGS_FILE" || true
    echo '--- build logs ---' >&2
    cat "$LOGS_FILE" >&2 || true
    echo '--- end build logs ---' >&2
    exit 1
  fi

  sleep "$POLL_INTERVAL_SECONDS"
done

if ! is_terminal_success "$LAST_STATUS"; then
  echo "Timed out waiting for terminal success status" >&2
  curl -sS -H "X-API-Key: ${SCOUT_API_KEY}" "$LOGS_URL" -o "$LOGS_FILE" || true
  echo '--- build logs ---' >&2
  cat "$LOGS_FILE" >&2 || true
  echo '--- end build logs ---' >&2
  exit 1
fi

printf 'Build succeeded. App URL: %s\n' "$APP_URL"
printf 'Checking health at %s\n' "$HEALTH_URL"
HEALTH_HTTP_CODE="$(
  curl -sS \
    -o "$STATUS_FILE" \
    -w '%{http_code}' \
    "$HEALTH_URL"
)"

if [[ "$HEALTH_HTTP_CODE" != "200" ]]; then
  echo "Health check failed with HTTP $HEALTH_HTTP_CODE" >&2
  cat "$STATUS_FILE" >&2
  exit 1
fi

cat "$STATUS_FILE"
printf '\nDeploy complete: %s\n' "$APP_URL"
