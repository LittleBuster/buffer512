#!/usr/bin/env python3
"""Prepare pinned Linux x86-64 executables for the Electron AppImage."""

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


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def fetch(path, url, expected):
    subprocess.run([
        "curl", "--disable", "--fail", "--silent", "--show-error", "--location",
        "--proto", "=https", "--proto-redir", "=https", "--retry", "3",
        "--retry-connrefused", "--connect-timeout", "20", "--max-time", "240",
        "--retry-max-time", "360", "--output", str(path), url,
    ], check=True)
    if sha256(path) != expected:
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
    directory.mkdir(parents=True, exist_ok=True)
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
        # strip changes the ELF digest. Hash what electron-builder will ship.
        assets = ("clangd", "clang-format", "llvm-licenses")
        (stage / "SHA256SUMS").write_text(
            "".join(f"{sha256(stage / name)}  {name}\n" for name in assets),
            encoding="ascii",
        )
        for name in ("llvm-licenses", "SHA256SUMS"):
            (stage / name).chmod(0o644)
        for name in (*assets, "SHA256SUMS"):
            os.replace(stage / name, directory / name)


if __name__ == "__main__":
    if len(sys.argv) > 2:
        raise SystemExit("Usage: python3 scripts/prepare-llvm.py [BUILD_DIR]")
    prepare(Path(sys.argv[1]) if len(sys.argv) == 2 else Path(__file__).resolve().parents[1] / "outputs/llvm")
