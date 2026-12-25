#!/bin/bash
set -euo pipefail
# Cross-compiles the Intel macOS engine on an Apple Silicon host. The arm64
# build stays in scripts/build-native.sh and keeps the historical
# bin/cursor-magpie-bridge path; Intel ships from bin/darwin-x64/ so both
# architectures can live in one package.
bridge_package="$(cd -- "$(dirname -- "$0")/.." && pwd)"
source "$bridge_package/scripts/engine-build-common.sh"
started="$(date +%s)"
if [ "$(uname -s)" != Darwin ] || [ "$(uname -m)" != arm64 ]; then
  echo 'This script cross-builds macOS x64 and expects an Apple Silicon host.' >&2
  exit 1
fi
rustup target list --installed | grep -qx x86_64-apple-darwin || rustup target add x86_64-apple-darwin
source_dir="$(engine_ensure_source engine-0.2.67 f29af4b05c3b932be77b3069d19638c9f7769e6d)"
if [ -z "${CARGO_TARGET_DIR:-}" ]; then
  CARGO_TARGET_DIR="$(engine_target_dir darwin-x64)"
  export CARGO_TARGET_DIR
fi
jobs="$(engine_default_jobs)"
echo "==> darwin-x64: source=$source_dir target=$CARGO_TARGET_DIR jobs=$jobs"
# CMake-based crates need the explicit architecture when the host and target
# differ; cc-based crates pick up -arch x86_64 from the Rust target.
CMAKE_OSX_ARCHITECTURES=x86_64 \
CARGO_BUILD_JOBS="$jobs" \
cargo build --manifest-path "$source_dir/Cargo.toml" --target x86_64-apple-darwin --release --locked -p cursor-server --bin cursor-magpie-bridge
mkdir -p "$bridge_package/bin/darwin-x64"
cp "$CARGO_TARGET_DIR/x86_64-apple-darwin/release/cursor-magpie-bridge" "$bridge_package/bin/darwin-x64/cursor-magpie-bridge.new"
chmod 755 "$bridge_package/bin/darwin-x64/cursor-magpie-bridge.new"
# Apple Silicon is ad-hoc signed by the linker automatically; Intel builds are
# not, so sign them explicitly for parity (and a stable Gatekeeper story).
if command -v codesign >/dev/null 2>&1; then
  codesign --force --sign - --timestamp=none "$bridge_package/bin/darwin-x64/cursor-magpie-bridge.new"
fi
mv "$bridge_package/bin/darwin-x64/cursor-magpie-bridge.new" "$bridge_package/bin/darwin-x64/cursor-magpie-bridge"
engine_record_platform "$bridge_package" darwin-x64 bin/darwin-x64/cursor-magpie-bridge exec-or-strings darwin-x64.gz
engine_report_elapsed darwin-x64 "$started"
