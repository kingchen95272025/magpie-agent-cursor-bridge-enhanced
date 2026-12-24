# One-time builder image for the containerized engine release builds: Linux
# x64/arm64 (scripts/build-native-linux-docker.sh) and Windows x64
# (scripts/build-native-windows-docker.sh), usable from macOS, Linux and
# Windows (Git Bash + Docker Desktop). Baking the apt packages and both cross
# targets into the image keeps each release build from running apt-get or
# rustup inside a fresh container.
#
# Override the base image with --build-arg RUST_BASE_IMAGE=<image> (for example
# a Docker Hub mirror) when needed; scripts pass CURSOR_BRIDGE_RUST_BASE_IMAGE
# through.
ARG RUST_BASE_IMAGE=rust:1-bookworm
FROM ${RUST_BASE_IMAGE}

RUN (sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources 2>/dev/null || true) \
 && apt-get -o Acquire::http::Pipeline-Depth=0 -o Acquire::Retries=3 update \
 && apt-get -o Acquire::http::Pipeline-Depth=0 -o Acquire::Retries=3 install -y --no-install-recommends \
      cmake libssl-dev pkg-config python3 perl git \
      gcc-aarch64-linux-gnu g++-aarch64-linux-gnu libc6-dev-arm64-cross binutils-aarch64-linux-gnu \
      gcc-mingw-w64-x86-64 g++-mingw-w64-x86-64 binutils-mingw-w64-x86-64 \
 && rm -rf /var/lib/apt/lists/* \
 && rustup target add aarch64-unknown-linux-gnu x86_64-pc-windows-gnu \
 && rustup component add rustfmt clippy
