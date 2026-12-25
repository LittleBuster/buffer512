#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ "$(uname -s)" != Darwin ]]; then
  echo 'Build the macOS application on a Mac.' >&2
  exit 1
fi
host_arch="$(uname -m)"
target="${MAC_ARCH:-$host_arch}"
case "$host_arch:$target" in
  arm64:arm64) node_arch=arm64 ;;
  x86_64:x86_64) node_arch=x64 ;;
  arm64:x86_64)
    # Cross-compiling still requires running the target Node and the finished app.
    if ! /usr/bin/arch -x86_64 /usr/bin/true; then
      echo 'Building for Intel on Apple Silicon requires Rosetta and the darwin-x64 Node distribution.' >&2
      exit 1
    fi
    node_arch=x64 ;;
  *) echo "Unsupported macOS build: $host_arch -> $target" >&2; exit 1 ;;
esac

# Use setup-node's official distribution, including its matching LICENSE.
# A local builder may point NODE_BIN at an extracted nodejs.org tarball.
node_bin="$("${NODE_BIN:-node}" -p 'process.execPath')"
if [[ "$("$node_bin" -p 'process.versions.node.split(".")[0]+":"+process.platform+":"+process.arch')" != "24:darwin:$node_arch" ]]; then
  echo "Expected Node.js 24 for darwin-$node_arch. Set NODE_BIN to the matching bin/node." >&2
  exit 1
fi
if ! otool -L "$node_bin" | awk 'NR > 1 && $1 !~ /^\/(System\/Library|usr\/lib)\// {exit 1}'; then
  echo "Node depends on external libraries. Set NODE_BIN to the official darwin-$node_arch bin/node." >&2
  exit 1
fi

"$node_bin" work/build.cjs
mkdir -p work/Clip.iconset work/mac-cache
flags=(-target "$target-apple-macosx13.5" -O -module-cache-path work/mac-cache)
cp work/Main.swift work/mac-cache/main.swift
xcrun swiftc "${flags[@]}" -framework WebKit -framework Cocoa -framework Security -framework CryptoKit \
  work/mac-cache/main.swift work/ProjectVault.swift -o work/Clip512
xcrun swiftc "${flags[@]}" -framework AppKit work/Icon.swift -o work/icon-maker
work/icon-maker
python3 work/package.py "$node_bin" "$target"
