#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
tests=()
for file in work/*-test.cjs; do
  if [[ "$file" != work/package-test.cjs ]]; then tests+=("$file"); fi
done
node --test --test-concurrency=4 "${tests[@]}"
node scripts/test-mcp-stdio.cjs
python3 -B scripts/test_glibc.py
