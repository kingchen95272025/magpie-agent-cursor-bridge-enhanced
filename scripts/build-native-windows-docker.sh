#!/bin/bash
set -euo pipefail
# Builds the Windows x64 engine through Docker from a Windows host (Git Bash +
# Docker Desktop) using the shared builder image that also serves Linux x64/
# arm64. macOS hosts cross-compile natively with scripts/build-native-windows.sh.
# Named volumes keep the Cargo registry, target directory and engine source
# checkout inside the Linux VM's ext4 filesystem instead of bind-mounting NTFS
# paths; scripts/engine-build-common.sh windows-host runs this alongside the
# Linux builds and merges all platform digests once at the end.
bridge_package="$(cd -- "$(dirname -- "$0")/.." && pwd)"
source "$bridge_package/scripts/engine-build-common.sh"
started="$(date +%s)"
engine_require_docker
engine_ensure_builder_image "$bridge_package"
image="$(engine_builder_image)"
jobs="$(engine_default_docker_jobs)"
repo_bind="$(engine_docker_path "$bridge_package")"
echo "==> win32-x64: docker image=$image source=cursor-bridge-source target=cursor-bridge-target-win32-x64 jobs=$jobs"
engine_docker run --rm --platform linux/amd64 \
  -v "$repo_bind:/work" \
  -v "cursor-bridge-cargo-registry:/usr/local/cargo/registry" \
  -v "cursor-bridge-target-win32-x64:/target" \
  -v "cursor-bridge-source:/source" \
  -e CARGO_TARGET_DIR=/target \
  -e CURSOR_BRIDGE_ENGINE_SOURCE_ROOT=/source \
  -e CURSOR_BRIDGE_DEFER_INTEGRITY=1 \
  -e CARGO_BUILD_JOBS="$jobs" \
  -w /work "$image" \
  bash -c "export PATH=/usr/local/cargo/bin:\$PATH; exec bash scripts/build-native-windows.sh"
# The container verified the version constant via strings; on a Windows host
# the PE can also be executed natively as a second check before merging.
if engine_is_windows_host; then
  expected="$(python3 - "$bridge_package/integrity.json" <<'PY'
import json, sys

try:
    with open(sys.argv[1], encoding='utf-8') as handle:
        print(json.load(handle).get('engineVersion', ''))
except (OSError, ValueError):
    print('')
PY
)"
  reported="$(MSYS2_ARG_CONV_EXCL='*' "$bridge_package/bin/win32-x64/cursor-magpie-bridge.exe" --version 2>/dev/null | tr -d '\r' || true)"
  if [ -z "$expected" ] || [ "$reported" != "$expected" ]; then
    rm -f "$bridge_package/bin/.engine-build/win32-x64.json"
    echo "win32-x64 native --version check failed: expected '$expected', got '$reported'" >&2
    exit 1
  fi
  echo "==> win32-x64: native --version verified ($reported)"
fi
if [ "${CURSOR_BRIDGE_DEFER_INTEGRITY:-0}" != "1" ]; then
  engine_merge_integrity "$bridge_package"
fi
engine_report_elapsed win32-x64 "$started"
