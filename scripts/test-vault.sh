#!/usr/bin/env bash
set -euo pipefail
if [[ "$(uname -s)" != Darwin ]]; then exit 0; fi
cd "$(dirname "$0")/.."
stage="$(mktemp -d)"
trap 'rm -rf -- "$stage"' EXIT
cp work/vault-test.swift "$stage/main.swift"
xcrun swiftc -target "$(uname -m)-apple-macosx13.5" -module-cache-path "$stage/cache" \
    -framework Security -framework CryptoKit work/ProjectVault.swift "$stage/main.swift" -o "$stage/vault-test"
"$stage/vault-test"
