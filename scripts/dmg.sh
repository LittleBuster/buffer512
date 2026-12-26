#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Finder metadata only. Keep the two build dependencies out of the system Python and the app.
if ! python3 -c 'import ds_store, mac_alias; assert (ds_store.__version__, mac_alias.__version__) == ("1.3.2", "2.2.3")' 2>/dev/null; then
  dmg_tools="$(mktemp -d)"
  trap 'rm -rf "$dmg_tools"' EXIT
  python3 -m pip install --disable-pip-version-check --only-binary=:all: --no-deps \
    --target "$dmg_tools" ds-store==1.3.2 mac-alias==2.2.3
  export PYTHONPATH="$dmg_tools${PYTHONPATH:+:$PYTHONPATH}"
fi

python3 scripts/dmg.py "$@"
