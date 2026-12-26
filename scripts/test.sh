#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
node work/build.cjs
node outputs/clip512.cjs --self-test
node --test --test-concurrency=4 work/{protocol,clip,linux,bundled-llvm,adaptive,calibration,profile,updates,project,project-change,c-outline,project-index,analysis,project-memory,advanced-edits,session-transfer,git-project,git-branches,mcp-tools,mcp-link,mcp-server,mcp-session,mcp-activity,mcp-change,mcp-edits,release-version,windows-services,ui-log}-test.cjs
node scripts/test-mcp-stdio.cjs
if [[ "$(uname -s)" == Darwin ]]; then bash scripts/test-vault.sh; fi
