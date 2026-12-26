"""Check each executable's ELF version requirements before packaging it."""

import os
import re
import subprocess
import sys


LIMIT = (2, 31)  # Ubuntu 20.04


def check_versions(report):
    # Only imported versions matter. Ignore definitions, symbol indexes and
    # GLIBCXX (the independent libstdc++ version namespace).
    needs = report.partition("Version needs section ")[2].split("\n\n", 1)[0]
    names = re.findall(r"\bName:\s+GLIBC_(\S+)", needs)
    if not names:
        raise ValueError("no GLIBC requirements found in readelf output")
    for name in names:
        if not re.fullmatch(r"\d+(?:\.\d+)+", name):
            raise ValueError(f"unsupported requirement GLIBC_{name}")
    highest = max(tuple(map(int, name.split("."))) for name in names)
    label = "GLIBC_" + ".".join(map(str, highest))
    if highest > LIMIT:
        raise ValueError(f"requires {label}, maximum allowed GLIBC_{'.'.join(map(str, LIMIT))}")
    return label


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit("Usage: check_glibc.py ELF [ELF ...]")
    for path in sys.argv[1:]:
        report = subprocess.check_output(
            ["readelf", "--wide", "--version-info", path], text=True,
            env={**os.environ, "LC_ALL": "C"},
        )
        try:
            print(f"{path}: {check_versions(report)}")
        except ValueError as error:
            raise SystemExit(f"{path}: {error}")
