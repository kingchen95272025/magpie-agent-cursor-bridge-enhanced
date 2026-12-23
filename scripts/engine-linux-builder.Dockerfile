# One-time builder image for the Linux engine release builds. Baking the apt
# packages and the Debian source tweak into the image keeps each release build
# from running apt-get inside a fresh container.
FROM rust:1-bookworm

RUN (sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources 2>/dev/null || true) \
 && apt-get -o Acquire::http::Pipeline-Depth=0 -o Acquire::Retries=3 update \
 && apt-get -o Acquire::http::Pipeline-Depth=0 -o Acquire::Retries=3 install -y --no-install-recommends \
      cmake libssl-dev pkg-config python3 perl \
      gcc-aarch64-linux-gnu g++-aarch64-linux-gnu libc6-dev-arm64-cross binutils-aarch64-linux-gnu \
 && rm -rf /var/lib/apt/lists/* \
 && rustup target add aarch64-unknown-linux-gnu
