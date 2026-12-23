#!/bin/bash
set -euo pipefail
bridge_package="$(cd -- "$(dirname -- "$0")/.." && pwd)"
source "$bridge_package/scripts/engine-build-common.sh"
started="$(date +%s)"
if [ "$(uname -s)" != Darwin ] || [ "$(uname -m)" != arm64 ]; then
  echo 'This release supports Apple Silicon macOS only.' >&2
  exit 1
fi
source_dir="$(engine_ensure_source engine-0.2.58 697e01ee50a26c34cebcddcf3299942fad97f753)"
if [ -z "${CARGO_TARGET_DIR:-}" ]; then
  CARGO_TARGET_DIR="$(engine_target_dir darwin-arm64)"
  export CARGO_TARGET_DIR
fi
jobs="$(engine_default_jobs)"
echo "==> darwin-arm64: source=$source_dir target=$CARGO_TARGET_DIR jobs=$jobs"
CARGO_BUILD_JOBS="$jobs" cargo build --manifest-path "$source_dir/Cargo.toml" --release --locked -p cursor-server --bin cursor-magpie-bridge
mkdir -p "$bridge_package/bin"
cp "$CARGO_TARGET_DIR/release/cursor-magpie-bridge" "$bridge_package/bin/cursor-magpie-bridge.new"
chmod 755 "$bridge_package/bin/cursor-magpie-bridge.new"
mv "$bridge_package/bin/cursor-magpie-bridge.new" "$bridge_package/bin/cursor-magpie-bridge"
engine_record_platform "$bridge_package" darwin-arm64 bin/cursor-magpie-bridge exec darwin-arm64.gz
engine_report_elapsed darwin-arm64 "$started"
