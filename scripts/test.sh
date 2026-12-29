#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
npm run build
tests=()
for file in tests/*/*-test.cjs; do
  if [[ "$file" != tests/packaging/package-test.cjs ]]; then tests+=("$file"); fi
done
node --test --test-concurrency=4 "${tests[@]}"
node scripts/test-mcp-stdio.cjs
python3 -B scripts/test_glibc.py
