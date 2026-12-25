#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ "$(uname -sm)" != 'Darwin arm64' ]]; then
  echo 'Build the Apple Silicon application on an arm64 macOS host.' >&2
  exit 1
fi

# Use setup-node's official distribution, including its matching LICENSE.
# A local builder may point NODE_BIN at an extracted nodejs.org tarball.
node_bin="$("${NODE_BIN:-node}" -p 'process.execPath')"
if [[ "$("$node_bin" -p 'process.versions.node.split(".")[0]+":"+process.arch')" != '24:arm64' ]]; then
  echo 'Expected Node.js 24 for Darwin arm64.' >&2
  exit 1
fi
if ! otool -L "$node_bin" | awk 'NR > 1 && $1 !~ /^\/(System\/Library|usr\/lib)\// {exit 1}'; then
  echo 'Node depends on external libraries. Set NODE_BIN to the official darwin-arm64 bin/node.' >&2
  exit 1
fi

"$node_bin" work/build.cjs
mkdir -p work/Clip.iconset work/mac-cache
flags=(-target arm64-apple-macosx13.5 -O -module-cache-path work/mac-cache)
cp work/Main.swift work/mac-cache/main.swift
xcrun swiftc "${flags[@]}" -framework WebKit -framework Cocoa -framework Security -framework CryptoKit \
  work/mac-cache/main.swift work/ProjectVault.swift -o work/Clip512
xcrun swiftc "${flags[@]}" -framework AppKit work/Icon.swift -o work/icon-maker
work/icon-maker
python3 work/package.py "$node_bin"
