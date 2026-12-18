#!/usr/bin/env bash
# Check the actual single-file distribution with an isolated home and no PATH tools.
set -euo pipefail
cd "$(dirname "$0")/.."
home=$(mktemp -d)
trap 'rm -rf -- "$home"' EXIT
exe="$PWD/outputs/Clip512-ubuntu-x86_64"
chmod +x "$exe"
ldd "$exe" > "$home/links"
if grep -Ei 'not found|libnode|libwebkit|libpython|libfuse|libjson-c' "$home/links"; then exit 1; fi
[[ $("$exe" --version) == "$(<VERSION)" ]]
"$exe" --license > "$home/license"
grep -q 'Node.js v24' "$home/license"
env -i HOME="$home" PATH=/nonexistent LANG=C.UTF-8 "$exe" --self-test
test -z "$(find "$home" -name 'buffer512-*' -print -quit)"
