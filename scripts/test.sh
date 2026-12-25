#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
node work/build.cjs
node outputs/clip512.cjs --self-test
node --test work/{protocol,clip,linux,adaptive,calibration,profile,updates,project,mcp-link,mcp-server,mcp-session,mcp-activity}-test.cjs
node scripts/test-mcp-stdio.cjs
if [[ "$(uname -s)" == Darwin ]]; then bash scripts/test-vault.sh; fi
