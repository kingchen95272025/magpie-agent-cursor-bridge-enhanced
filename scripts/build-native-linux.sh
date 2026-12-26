#!/bin/bash
set -euo pipefail
# Builds the Linux engine on a Linux host (or inside the Docker wrapper).
# Without CURSOR_BRIDGE_TARGET_ARCH it builds for the host architecture; with
# arm64/x64 it cross-builds from an amd64 container, which is what lets a
# Docker-Hub-restricted network still produce both binaries (only Debian and
# static.rust-lang.org need to be reachable).
bridge_package="$(cd -- "$(dirname -- "$0")/.." && pwd)"
source "$bridge_package/scripts/engine-build-common.sh"
started="$(date +%s)"
if [ "$(uname -s)" != Linux ]; then
  echo 'This script builds the Linux engine and expects a Linux host; use scripts/build-native-linux-docker.sh from macOS or Windows hosts.' >&2
  exit 1
fi
cross_arch="${CURSOR_BRIDGE_TARGET_ARCH:-}"
if [ -n "$cross_arch" ]; then
  case "$cross_arch" in
    x64) bridge_arch=x64; rust_target=x86_64-unknown-linux-gnu ;;
    arm64) bridge_arch=arm64; rust_target=aarch64-unknown-linux-gnu ;;
    *) echo "Unsupported cross target: $cross_arch" >&2; exit 1 ;;
  esac
  rustup target list --installed | grep -qx "$rust_target" || rustup target add "$rust_target"
else
  case "$(uname -m)" in
    x86_64|amd64) bridge_arch=x64 ;;
    aarch64|arm64) bridge_arch=arm64 ;;
    *) echo "Unsupported Linux architecture: $(uname -m)" >&2; exit 1 ;;
  esac
  rust_target=""
fi
source_dir="$(engine_ensure_source engine-0.2.69 f85609161a3bc45c98d5210134db1d45b7fec8ca)"
# Keep release artifacts in a persistent per-architecture target directory so
# dependencies are compiled once, not on every release.
if [ -z "${CARGO_TARGET_DIR:-}" ]; then
  CARGO_TARGET_DIR="$(engine_target_dir "linux-$bridge_arch")"
  export CARGO_TARGET_DIR
fi
jobs="$(engine_default_jobs)"
echo "==> linux-$bridge_arch: source=$source_dir target=$CARGO_TARGET_DIR jobs=$jobs"
# A cross-compiled test binary cannot run on this host, so only the native
# build executes the upstream test suite. Docker release builds skip it by
# default (CURSOR_BRIDGE_SKIP_TESTS=1); pass CURSOR_BRIDGE_LINUX_TESTS=1 to the
# Docker wrapper (or run this script natively) to include the tests.
if [ -z "$rust_target" ] && [ "${CURSOR_BRIDGE_SKIP_TESTS:-0}" != "1" ]; then
  echo "==> linux-$bridge_arch: cargo test"
  CARGO_BUILD_JOBS="$jobs" cargo test --manifest-path "$source_dir/Cargo.toml" -p cursor-server
fi
if [ -n "$rust_target" ]; then
  CARGO_BUILD_JOBS="$jobs" \
  cargo build --manifest-path "$source_dir/Cargo.toml" --release --locked -p cursor-server --bin cursor-magpie-bridge --target "$rust_target"
else
  CARGO_BUILD_JOBS="$jobs" \
  cargo build --manifest-path "$source_dir/Cargo.toml" --release --locked -p cursor-server --bin cursor-magpie-bridge
fi
bridge_target="$CARGO_TARGET_DIR${rust_target:+/$rust_target}/release/cursor-magpie-bridge"
mkdir -p "$bridge_package/bin/linux-$bridge_arch"
cp "$bridge_target" "$bridge_package/bin/linux-$bridge_arch/cursor-magpie-bridge.new"
chmod 755 "$bridge_package/bin/linux-$bridge_arch/cursor-magpie-bridge.new"
strip_bin=strip
if [ -n "$rust_target" ] && command -v "${rust_target%%-*}-linux-gnu-strip" >/dev/null 2>&1; then
  strip_bin="${rust_target%%-*}-linux-gnu-strip"
fi
if command -v "$strip_bin" >/dev/null 2>&1; then
  "$strip_bin" "$bridge_package/bin/linux-$bridge_arch/cursor-magpie-bridge.new" || true
fi
mv "$bridge_package/bin/linux-$bridge_arch/cursor-magpie-bridge.new" "$bridge_package/bin/linux-$bridge_arch/cursor-magpie-bridge"
if [ -n "$rust_target" ]; then
  verify_mode=strings
else
  verify_mode=exec
fi
engine_record_platform "$bridge_package" "linux-$bridge_arch" "bin/linux-$bridge_arch/cursor-magpie-bridge" "$verify_mode" "linux-$bridge_arch.gz"
engine_report_elapsed "linux-$bridge_arch" "$started"
