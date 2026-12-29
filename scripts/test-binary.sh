#!/usr/bin/env bash
# Test the published AppImage without requiring FUSE or system LLVM.
# The build runner exercises the GUI. Linux compatibility containers can
# test the packaged Electron runtime and C/C++ pipeline without a display.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ $# -gt 1 || ( $# -eq 1 && ${1:-} != --runtime-only ) ]]; then
    echo 'Usage: scripts/test-binary.sh [--runtime-only]' >&2
    exit 2
fi
root="$PWD"
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
cd "$scratch"
export HOME="$scratch/home" LC_ALL=C.UTF-8
mkdir -m 700 "$HOME"
# GitHub downloads can lose the executable bit and the source can be read-only.
install -m 700 "$root/outputs/Buffer512-linux-x86_64.AppImage" "$scratch/Buffer512.AppImage"
./Buffer512.AppImage --appimage-extract > /dev/null
app="$scratch/squashfs-root"
llvm="$app/resources/llvm"
test -x "$app/AppRun"
test -x "$app/buffer512"
test -s "$app/resources/app.asar"
test -x "$llvm/clangd"
test -x "$llvm/clang-format"
grep -q 'LLVM 23.1.0 (clangd and clang-format)' "$llvm/llvm-licenses"
(cd "$llvm" && sha256sum --strict --check SHA256SUMS)
python3 "$root/scripts/check_glibc.py" "$app/buffer512" "$app/chrome_crashpad_handler" \
    "$app/libffmpeg.so" "$llvm/clangd" "$llvm/clang-format"
ldd "$app/buffer512" > "$scratch/links"
if grep 'not found' "$scratch/links"; then exit 1; fi

if [[ ${1:-} == --runtime-only ]]; then
    # Standard Docker seccomp profiles restrict the Chromium namespace sandbox.
    # Run the real Electron binary and packaged modules without creating a renderer.
    timeout 90s env -i HOME="$HOME" LANG=C.UTF-8 PATH=/nonexistent ELECTRON_RUN_AS_NODE=1 \
        "$app/buffer512" -e '
            const path = require("node:path");
            const smoke = path.join(process.resourcesPath, "app.asar/dist/analysis/llvm-smoke.cjs");
            require(smoke).verify().catch(e => { console.error(e); process.exitCode = 1; });
        ' | tee "$scratch/results"
else
    # Require sandbox support rather than allowing AppRun to disable it.
    unshare -Ur true
    timeout 90s env -i HOME="$HOME" LANG=C.UTF-8 PATH=/usr/bin:/bin \
        xvfb-run -a "$app/AppRun" --self-test --user-data-dir="$HOME/test-profile" | tee "$scratch/results"
    grep -Fxq 'UI and MCP log OK' "$scratch/results"
fi
grep -Fxq 'Embedded clangd + clang-format 23.1.0 OK' "$scratch/results"
