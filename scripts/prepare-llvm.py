#!/usr/bin/env python3
"""Prepare pinned Linux x86-64 tools for the Ubuntu build, without installing them."""

import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile


VERSION = "23.1.0"

# Keep the digests in source control. When updating, verify the release asset
# digest from api.github.com/repos/clangd/clangd/releases/tags/<version> and
# the wheel digest from pypi.org/pypi/clang-format/<version>/json.
CLANGD = (
    f"https://github.com/clangd/clangd/releases/download/{VERSION}/clangd-linux-{VERSION}.zip",
    "e53b1a96196095faedb7642cf64964f7fb9ad4a0c1f00dd2c172a3d9dcbafdfd",
)
FORMAT = (
    "https://files.pythonhosted.org/packages/d6/5e/0cec4027161a74c9b04769a9e157463deee9ccbef672a2d13d9ab58bd7c2/"
    f"clang_format-{VERSION}-py2.py3-none-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl",
    "9c8e732d10689d23d59854d47efa048b0f87191113d1bc7df4286a5f960ecd17",
)


def fetch(path, url, expected):
    subprocess.run([
        "curl", "--disable", "--fail", "--silent", "--show-error", "--location",
        "--proto", "=https", "--proto-redir", "=https", "--retry", "3",
        "--retry-connrefused", "--connect-timeout", "20", "--max-time", "240",
        "--retry-max-time", "360", "--output", str(path), url,
    ], check=True)
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    if digest.hexdigest() != expected:
        raise SystemExit(f"SHA-256 mismatch for {path.name}")


def executable(archive, member, output):
    # Read only the pinned ELF member. The Python wrappers and the compiler
    # headers are not used by Buffer512's isolated -nostdinc analysis.
    with archive.open(member) as src, output.open("xb") as dst:
        header = src.read(20)
        if header[:6] != b"\x7fELF\x02\x01" or header[18:20] != b"\x3e\x00":
            raise SystemExit(f"Expected an x86-64 ELF in {member}")
        dst.write(header)
        shutil.copyfileobj(src, dst, 1024 * 1024)
    if sys.platform == "linux" and output.name == "clangd":
        subprocess.run(["strip", "--strip-unneeded", output], check=True)
    output.chmod(0o755)
    if sys.platform == "linux":
        env = {"PATH": "/usr/bin:/bin", "LC_ALL": "C"}
        libs = subprocess.check_output(["ldd", output], env=env, text=True)
        if any(s in libs.lower() for s in ("not found", "libllvm", "libclang", "libpython")):
            raise SystemExit(f"Unsupported dependencies for {output.name}\n{libs}")
        version = subprocess.check_output([output, "--version"], env=env, text=True, timeout=15)
        if VERSION not in version:
            raise SystemExit(f"Unexpected {output.name} version: {version}")
    print(f"{output.name} {VERSION} · {output.stat().st_size} bytes", flush=True)


def prepare(directory):
    with tempfile.TemporaryDirectory(dir=directory) as tmp:
        stage = Path(tmp).resolve()
        fetch(stage / "clangd.zip", *CLANGD)
        fetch(stage / "clang-format.whl", *FORMAT)
        with zipfile.ZipFile(stage / "clangd.zip") as archive:
            executable(archive, f"clangd_{VERSION}/bin/clangd", stage / "clangd")
            llvm = archive.read(f"clangd_{VERSION}/LICENSE.TXT")
        with zipfile.ZipFile(stage / "clang-format.whl") as archive:
            executable(archive, "clang_format/data/bin/clang-format", stage / "clang-format")
            prefix = f"clang_format-{VERSION}.dist-info/licenses/"
            copying = archive.read(prefix + "COPYING.md")
            license_text = archive.read(prefix + "LICENSE.md")
        (stage / "llvm-licenses").write_bytes(b"\n\n".join([
            f"LLVM {VERSION} (clangd and clang-format)\nhttps://llvm.org/".encode(),
            f"clangd {VERSION} (debug symbols removed on Linux)\n{CLANGD[0]}".encode(),
            llvm,
            f"clang-format {VERSION}\nhttps://pypi.org/project/clang-format/{VERSION}/".encode(),
            copying, license_text,
        ]) + b"\n")
        for name in ("clangd", "clang-format", "llvm-licenses"):
            os.replace(stage / name, directory / name)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 scripts/prepare-llvm.py BUILD_DIR")
    prepare(Path(sys.argv[1]))
