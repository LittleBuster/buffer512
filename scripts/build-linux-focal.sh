#!/usr/bin/env bash
# Keep the native GTK launcher compatible with the oldest supported desktop.
# The official Linux Node distribution is the same one used by the host tests.
set -euo pipefail
cd "$(dirname "$0")/.."
node_root=$(node -p 'require("path").dirname(require("path").dirname(process.execPath))')
test -f "$node_root/LICENSE"
mkdir -p outputs

image=$(docker build --quiet - <<'DOCKER'
FROM ubuntu:20.04@sha256:c664f8f86ed5a386b0a340d981b8f81714e21a8b9c73f658c4bea56aa179d54a
RUN apt-get -o Acquire::Retries=3 update && \
    DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 install -y --no-install-recommends \
      gcc libc6-dev binutils pkg-config libgtk-3-dev libjson-c-dev libstdc++6 \
      python3 ca-certificates curl xvfb xauth fonts-dejavu-core && \
    rm -rf /var/lib/apt/lists/*
ENV PATH="/opt/node/bin:${PATH}"
WORKDIR /src
DOCKER
)
docker run --rm --user "$(id -u):$(id -g)" \
    -v "$node_root:/opt/node:ro" -v "$PWD:/src:ro" -v "$PWD/outputs:/src/outputs" \
    "$image" bash -euc '
        HOME=$(mktemp -d)
        export HOME
        test "$(getconf GNU_LIBC_VERSION)" = "glibc 2.31"
        scripts/build-linux.sh --test
        scripts/test-binary.sh
    '
