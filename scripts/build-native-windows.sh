#!/bin/bash
set -euo pipefail
# Cross-compiles the Windows x64 engine from a macOS host, or from a Linux host
# inside the shared Docker builder image used by
# scripts/build-native-windows-docker.sh. The resulting PE is self-contained
# (system DLLs only), so no mingw runtime has to ship with it.
bridge_package="$(cd -- "$(dirname -- "$0")/.." && pwd)"
source "$bridge_package/scripts/engine-build-common.sh"
started="$(date +%s)"
host_os="$(uname -s)"
if [ "$host_os" != Darwin ] && [ "$host_os" != Linux ]; then
  echo 'This Windows cross-build expects a macOS host or the Linux Docker builder image.' >&2
  exit 1
fi
if ! command -v x86_64-w64-mingw32-gcc >/dev/null 2>&1; then
  if [ "$host_os" = Darwin ]; then
    echo 'Install the mingw-w64 toolchain first: brew install mingw-w64' >&2
  else
    echo 'Install the mingw-w64 toolchain (gcc-mingw-w64-x86-64) and retry.' >&2
  fi
  exit 1
fi
rustup target list --installed | grep -qx x86_64-pc-windows-gnu || rustup target add x86_64-pc-windows-gnu
source_dir="$(engine_ensure_source engine-0.2.69 f85609161a3bc45c98d5210134db1d45b7fec8ca)"
if [ -z "${CARGO_TARGET_DIR:-}" ]; then
  CARGO_TARGET_DIR="$(engine_target_dir win32-x64)"
  export CARGO_TARGET_DIR
fi
jobs="$(engine_default_jobs)"
echo "==> win32-x64: source=$source_dir target=$CARGO_TARGET_DIR jobs=$jobs"
CC_x86_64_pc_windows_gnu=x86_64-w64-mingw32-gcc \
AR_x86_64_pc_windows_gnu=x86_64-w64-mingw32-ar \
CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc \
CARGO_BUILD_JOBS="$jobs" \
cargo build --manifest-path "$source_dir/Cargo.toml" --release --locked --target x86_64-pc-windows-gnu -p cursor-server --bin cursor-magpie-bridge
mkdir -p "$bridge_package/bin/win32-x64"
cp "$CARGO_TARGET_DIR/x86_64-pc-windows-gnu/release/cursor-magpie-bridge.exe" "$bridge_package/bin/win32-x64/cursor-magpie-bridge.exe.new"
chmod 755 "$bridge_package/bin/win32-x64/cursor-magpie-bridge.exe.new"
mv "$bridge_package/bin/win32-x64/cursor-magpie-bridge.exe.new" "$bridge_package/bin/win32-x64/cursor-magpie-bridge.exe"
engine_record_platform "$bridge_package" win32-x64 bin/win32-x64/cursor-magpie-bridge.exe strings win32-x64.exe.gz
engine_report_elapsed win32-x64 "$started"
