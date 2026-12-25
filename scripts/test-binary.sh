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
grep -q 'LLVM (clangd and clang-format)' "$home/license"
timeout 90s env -i HOME="$home" PATH=/nonexistent LANG=C.UTF-8 "$exe" --self-test | tee "$home/results"
grep -Fxq 'Embedded clangd + clang-format 23.1.0 OK' "$home/results"
# A truncated bundle must fail even on runners with LLVM preinstalled.
head -c -1 "$exe" > "$home/truncated"
chmod 700 "$home/truncated"
if timeout 60s env -i HOME="$home" PATH=/nonexistent LANG=C.UTF-8 "$home/truncated" --self-test > "$home/bad-result" 2>&1; then
    echo "Damaged LLVM bundle passed self-test" >&2
    exit 1
fi
grep -Fq 'Не удалось распаковать встроенный clangd' "$home/bad-result" || { cat "$home/bad-result"; exit 1; }
test -z "$(find "$home" -name 'buffer512-*' -print -quit)"
