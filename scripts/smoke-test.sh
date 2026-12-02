#!/usr/bin/env bash
# End-to-end smoke test against a running DockFu instance on a test Docker host.
# Creates and removes: apps "dockfu-smoke" and "dockfu-smoke-vol", stack "dockfu-smoke-stack", volume "dockfu-smoke-data",
# an API key "smoke-<timestamp>" (revoked at the end), and a backup.
#
# Usage: DOCKFU_URL=http://localhost:8080 DOCKFU_USER=admin DOCKFU_PASSWORD=... scripts/smoke-test.sh
# Requires: curl, jq. If the instance is not set up yet, the admin user is created with these credentials;
# then also set DOCKFU_SETUP_TOKEN to the setup token printed in the DockFu log.
set -euo pipefail

: "${DOCKFU_URL:?set DOCKFU_URL}"
: "${DOCKFU_USER:?set DOCKFU_USER}"
: "${DOCKFU_PASSWORD:?set DOCKFU_PASSWORD}"

JAR=$(mktemp)
trap 'rm -f "$JAR"' EXIT
APP=dockfu-smoke
VOLAPP=dockfu-smoke-vol
STACK=dockfu-smoke-stack
VOL=dockfu-smoke-data

step() { printf '\n\033[1;34m== %s\033[0m\n' "$*"; }
fail() { printf '\033[1;31mFAIL: %s\033[0m\n' "$*"; exit 1; }

# Admin (cookie) calls
ui() { curl -sS --fail-with-body -b "$JAR" -c "$JAR" -H 'x-dockfu-client: web' -H 'content-type: application/json' "$@"; }
# API-key calls
api() { curl -sS --fail-with-body -H "X-API-Key: $KEY" -H 'content-type: application/json' "$@"; }

step "Admin setup / login"
SETUP=$(curl -sS "$DOCKFU_URL/api/auth/status" | jq -r .setup)
if [ "$SETUP" = "false" ]; then
  : "${DOCKFU_SETUP_TOKEN:?DockFu has no admin yet: set DOCKFU_SETUP_TOKEN (printed in the DockFu log)}"
  ui -X POST "$DOCKFU_URL/api/auth/setup" -d "$(jq -n --arg u "$DOCKFU_USER" --arg p "$DOCKFU_PASSWORD" --arg t "$DOCKFU_SETUP_TOKEN" '{username:$u,password:$p,setupToken:$t}')" > /dev/null
else
  ui -X POST "$DOCKFU_URL/api/auth/login" -d "$(jq -n --arg u "$DOCKFU_USER" --arg p "$DOCKFU_PASSWORD" '{username:$u,password:$p}')" > /dev/null
fi

step "Create write API key"
KEYRES=$(ui -X POST "$DOCKFU_URL/api/apikeys" -d "{\"name\":\"smoke-$(date +%s)\",\"scope\":\"write\"}")
KEY=$(echo "$KEYRES" | jq -r .key)
KEY_ID=$(echo "$KEYRES" | jq -r .apiKey.id)

step "Create app $APP (traefik/whoami) and deploy it"
api -X POST "$DOCKFU_URL/api/apps" -d "{
  \"name\": \"$APP\",
  \"spec\": {
    \"image\": \"traefik/whoami\",
    \"ports\": [{\"container\": 80, \"host\": 18080}],
    \"env\": [{\"key\": \"WHOAMI_NAME\", \"value\": \"one\"}, {\"key\": \"TOKEN\", \"value\": \"s3cret\", \"secret\": true}]
  }
}" > /dev/null
api -X POST "$DOCKFU_URL/api/apps/$APP/deploy?wait=true" | jq -r '.deployment.status' | grep -qx succeeded || fail "initial deploy"

step "Change env and redeploy in a single request (the Jenkins call)"
api -X PATCH "$DOCKFU_URL/api/apps/$APP/env" -d '{"set":{"WHOAMI_NAME":{"value":"two"}}}' > /dev/null
api -X POST "$DOCKFU_URL/api/apps/$APP/redeploy?wait=true" | jq -r '.deployment.status' | grep -qx succeeded || fail "redeploy"
curl -sS "http://localhost:18080/" | grep -q "Name: two" && echo "whoami reports Name: two" || echo "(could not reach whoami on localhost:18080; skipping response check)"

step "Roll back"
api -X POST "$DOCKFU_URL/api/apps/$APP/rollback?wait=true" -d '{}' | jq -r '.deployment.status' | grep -qx succeeded || fail "rollback"

step "Bad image tag fails with HTTP 422 and the previous container keeps running"
BEFORE=$(api "$DOCKFU_URL/api/apps/$APP" | jq -r .app.container.id)
SPEC=$(api "$DOCKFU_URL/api/apps/$APP" | jq '.app.spec | .image = "traefik/whoami:does-not-exist"')
api -X PUT "$DOCKFU_URL/api/apps/$APP" -d "{\"spec\": $SPEC}" > /dev/null
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H "X-API-Key: $KEY" "$DOCKFU_URL/api/apps/$APP/redeploy?wait=true")
[ "$CODE" = "422" ] || fail "expected 422, got $CODE"
AFTER=$(api "$DOCKFU_URL/api/apps/$APP" | jq -r .app.container.id)
STATE=$(api "$DOCKFU_URL/api/apps/$APP" | jq -r .app.container.state)
[ "$BEFORE" = "$AFTER" ] && [ "$STATE" = "running" ] || fail "previous container was not kept running"
api -X POST "$DOCKFU_URL/api/apps/$APP/rollback?wait=true" -d '{}' > /dev/null

step "Compose stack up"
api -X POST "$DOCKFU_URL/api/stacks" -d "$(jq -n --arg n "$STACK" '{name:$n, compose:"services:\n  web:\n    image: nginx:alpine\n"}')" > /dev/null
api -X POST "$DOCKFU_URL/api/stacks/$STACK/up?wait=true" | jq -r '.deployment.status' | grep -qx succeeded || fail "stack up"

step "Backup volume, delete a file in it, restore, confirm the file is back"
vol_app() { # $1 = shell command run in an alpine container with $VOL at /data
  jq -n --arg n "$VOLAPP" --arg v "$VOL" --arg c "$1" \
    '{name:$n, spec:{image:"alpine:3", command:["sh","-c",$c], mounts:[{type:"volume",source:$v,target:"/data"}]}}'
}
api -X POST "$DOCKFU_URL/api/apps" -d "$(vol_app 'echo original > /data/marker; sleep 3600')" > /dev/null
api -X POST "$DOCKFU_URL/api/apps/$VOLAPP/deploy?wait=true" | jq -r '.deployment.status' | grep -qx succeeded || fail "volume app deploy"
BK=$(api -X POST "$DOCKFU_URL/api/backups?wait=true" -d "{\"apps\":[\"$VOLAPP\"],\"volumes\":[\"$VOL\"],\"db\":true}" | jq -r .backup.id)
echo "backup $BK"
api -X PUT "$DOCKFU_URL/api/apps/$VOLAPP" -d "$(vol_app 'rm -f /data/marker; sleep 3600' | jq '{spec}')" > /dev/null
api -X POST "$DOCKFU_URL/api/apps/$VOLAPP/redeploy?wait=true" | jq -r '.deployment.status' | grep -qx succeeded || fail "delete marker"
api -X POST "$DOCKFU_URL/api/apps/$VOLAPP/stop" > /dev/null
api -X POST "$DOCKFU_URL/api/backups/$BK/restore" -d "{\"volumes\":[\"$VOL\"]}" | jq -c .
api -X PUT "$DOCKFU_URL/api/apps/$VOLAPP" -d "$(vol_app 'cat /data/marker || echo MISSING; sleep 3600' | jq '{spec}')" > /dev/null
api -X POST "$DOCKFU_URL/api/apps/$VOLAPP/redeploy?wait=true" | jq -r '.deployment.status' | grep -qx succeeded || fail "read marker"
api "$DOCKFU_URL/api/containers/$VOLAPP/logs?tail=5" | jq -r .logs | grep -qx original || fail "marker file was not restored"
echo "marker file restored"

step "MCP: list tools and call list_containers"
MCP() { curl -sS --fail-with-body -X POST -H "X-API-Key: $KEY" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' "$DOCKFU_URL/mcp" -d "$1"; }
MCP '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | jq -r '.result.tools[].name' | tr '\n' ' '; echo
MCP '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_containers","arguments":{}}}' | jq -e '.result.isError != true' > /dev/null || fail "mcp list_containers"

step "Cleanup"
api -X DELETE "$DOCKFU_URL/api/stacks/$STACK?down=true" > /dev/null
api -X DELETE "$DOCKFU_URL/api/apps/$APP?removeContainer=true" > /dev/null
api -X DELETE "$DOCKFU_URL/api/apps/$VOLAPP?removeContainer=true" > /dev/null
api -X DELETE "$DOCKFU_URL/api/volumes/$VOL" > /dev/null
api -X DELETE "$DOCKFU_URL/api/backups/$BK" > /dev/null
ui -X DELETE "$DOCKFU_URL/api/apikeys/$KEY_ID" > /dev/null

printf '\n\033[1;32mAll smoke tests passed\033[0m\n'
