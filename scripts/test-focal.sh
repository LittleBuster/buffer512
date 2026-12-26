#!/usr/bin/env bash
# Exercise the exact AppImage on Ubuntu 20.04 with no host Node.js or LLVM.
set -euo pipefail
cd "$(dirname "$0")/.."
image=$(docker build --quiet - <<'DOCKER'
FROM ubuntu:20.04@sha256:c664f8f86ed5a386b0a340d981b8f81714e21a8b9c73f658c4bea56aa179d54a
RUN apt-get -o Acquire::Retries=3 update && \
    DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 install -y --no-install-recommends \
      python3 binutils libgtk-3-0 libnss3 libasound2 libgbm1 libstdc++6 libcups2 libxkbcommon0 && \
    rm -rf /var/lib/apt/lists/*
WORKDIR /src
DOCKER
)
artifact=outputs/Buffer512-linux-x86_64.AppImage
docker run --rm --network=none --user "$(id -u):$(id -g)" \
    -v "$PWD/$artifact:/src/$artifact:ro" -v "$PWD/scripts:/src/scripts:ro" \
    "$image" bash -euc '
        test "$(getconf GNU_LIBC_VERSION)" = "glibc 2.31"
        scripts/test-binary.sh --runtime-only
    '
