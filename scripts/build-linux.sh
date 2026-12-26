#!/usr/bin/env bash
# Build on an Ubuntu x86-64 runner with the official Node.js 24 binary.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
version=$(< VERSION)
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Invalid VERSION" >&2; exit 1; }
node -e 'if (process.platform !== "linux" || process.arch !== "x64" || process.versions.node.split(".")[0] !== "24") throw Error("Build on Linux x86-64 with Node 24")'
node work/build.cjs
out="$root/outputs/Clip512-ubuntu-x86_64"
tmp=$(mktemp -d "$root/outputs/.linux-build.XXXXXX")
trap 'rm -rf -- "$tmp"' EXIT

# Keep the executable self-contained. In particular do not accidentally ship
# distribution Node packages that dynamically load libnode or external ICU.
runtime=$(node -p 'process.execPath')
ldd "$runtime" > "$tmp/runtime.libs"
if grep -Eq 'libnode|libicu|not found' "$tmp/runtime.libs"; then
    echo "Use a self-contained Node.js runtime from actions/setup-node." >&2
    exit 1
fi
python3 scripts/prepare-llvm.py "$tmp"

node - "$tmp" <<'NODE'
const fs = require('node:fs');
const {join, dirname} = require('node:path');
const {deflateSync} = require('node:zlib');
const tmp = process.argv[2];
const license = join(dirname(process.execPath), '..', 'LICENSE');
const jsonLicense = ['/usr/share/doc/libjson-c-dev/copyright',
                     '/usr/share/doc/libjson-c5/copyright'].find(name => fs.existsSync(name));
if (!jsonLicense) throw Error('Install libjson-c-dev to build with the JSON-C license');
fs.writeFileSync(join(tmp,'license'), 'Node.js ' + process.version + '\n' +
    fs.readFileSync(license,'utf8') + '\n\nJSON-C\n' + fs.readFileSync(jsonLicense,'utf8') +
    '\n\nLLVM (clangd and clang-format)\n' + fs.readFileSync(join(tmp,'llvm-licenses'),'utf8') + '\n');
fs.writeFileSync(join(tmp,'runtime'), deflateSync(fs.readFileSync(process.execPath), {level: 9}));
fs.writeFileSync(join(tmp,'script'), deflateSync(fs.readFileSync('outputs/clip512.cjs'), {level: 9}));
fs.copyFileSync('assets/clip512.png', join(tmp,'icon'));
NODE

# .incbin avoids generating millions of C source lines for the Node binary.
(
    cd "$tmp"
    {
        echo '.section .rodata'
        for part in runtime script icon license; do
            cat <<ASM
.balign 8
.global clip_$part
clip_$part:
.incbin "$part"
.Lend_$part:
.balign 8
.global clip_${part}_size
clip_${part}_size:
.quad .Lend_$part - clip_$part
ASM
        done
        echo '.section .note.GNU-stack,"",@progbits'
    } > resources.S
    gcc -c resources.S -o resources.o
)
read -r -a cflags <<< "$(pkg-config --cflags gtk+-3.0 json-c)"
read -r -a libs <<< "$(pkg-config --libs gtk+-3.0)"
json_lib="$(pkg-config --variable=libdir json-c)/libjson-c.a"
gcc -std=gnu11 -O2 -Wall -Wextra -Wformat=2 -Werror=format-security -D_FORTIFY_SOURCE=2 \
    -fstack-protector-strong -fPIE -pie -Wl,-z,relro,-z,now,-z,noexecstack \
    "-DCLIP_VERSION=\"$version\"" "${cflags[@]}" linux/{main,ui,bundle,auth}.c "$tmp/resources.o" \
    "$json_lib" "${libs[@]}" -ldl -lm -o "$tmp/Clip512"
strip --strip-unneeded "$tmp/Clip512"
# The launcher cannot report ABI errors if the dynamic loader rejects it first.
if [[ ${1:-} == --test ]]; then python3 -B scripts/test_glibc.py; fi
python3 scripts/check_glibc.py "$tmp/Clip512" "$runtime" "$tmp/clangd" "$tmp/clang-format"
node scripts/pack-llvm.cjs "$tmp/Clip512" "$tmp"
mv "$tmp/Clip512" "$out"
printf 'Built %s\n' "$out"
stat --format='%s bytes' "$out"

# A second entry point exercises the actual widgets without adding test APIs to the release.
if [[ ${1:-} == --test ]]; then
    gcc -std=gnu11 -O2 -Wall -Wextra "-DCLIP_VERSION=\"$version\"" "${cflags[@]}" \
        linux/{smoke,bundle,auth}.c "$tmp/resources.o" "$json_lib" "${libs[@]}" -ldl -lm -o "$tmp/smoke"
    mkdir "$tmp/home"
    timeout 35s xvfb-run -a sh -c 'exec env -i DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" HOME="$1" PATH=/nonexistent LANG=C.UTF-8 GDK_BACKEND=x11 CLIP512_TEST_DISPLAY=isolated-xvfb "$2"' sh "$tmp/home" "$tmp/smoke"
    test -z "$(find "$tmp/home" -name 'buffer512-*' -print -quit)"
fi
