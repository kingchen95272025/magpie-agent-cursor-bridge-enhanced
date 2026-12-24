#!/bin/bash
set -euo pipefail
# Builds both Linux engines from a macOS, Linux or Windows (Git Bash + Docker
# Desktop) host through Docker. Both architectures run inside an amd64 builder
# image: arm64 is cross-compiled with Debian's aarch64 toolchain, so this works
# even when Docker Hub is unreachable and only Debian/static.rust-lang.org are.
# The shared builder image bakes in the apt packages and cross targets on first
# use (scripts/engine-linux-builder.Dockerfile, also used for Windows x64); set
# CURSOR_BRIDGE_LINUX_IMAGE or CURSOR_BRIDGE_BUILDER_IMAGE to use a custom image.
# Named volumes keep the Cargo registry, target and engine source caches
# between runs; on Windows hosts the registry and source volumes are shared
# with scripts/build-native-windows-docker.sh to avoid duplicate copies.
bridge_package="$(cd -- "$(dirname -- "$0")/.." && pwd)"
source "$bridge_package/scripts/engine-build-common.sh"
started="$(date +%s)"
engine_require_docker
engine_ensure_builder_image "$bridge_package"
image="$(engine_builder_image)"
arches="${CURSOR_BRIDGE_LINUX_ARCHES:-x64 arm64}"
arch_count=0
for _arch in $arches; do
  arch_count=$((arch_count + 1))
done
if [ "$arch_count" -lt 1 ]; then
  echo 'No Linux architecture selected.' >&2
  exit 1
fi
if [ -n "${CARGO_BUILD_JOBS:-}" ]; then
  per_job="$CARGO_BUILD_JOBS"
else
  per_job=$(( $(engine_default_docker_jobs) / arch_count ))
  if [ "$per_job" -lt 1 ]; then
    per_job=1
  fi
fi
skip_tests=1
if [ "${CURSOR_BRIDGE_LINUX_TESTS:-0}" = "1" ]; then
  skip_tests=0
fi
parallel="${CURSOR_BRIDGE_LINUX_PARALLEL:-1}"
repo_bind="$(engine_docker_path "$bridge_package")"

build_arch() {
  local arch="$1"
  local registry_volume source_volume target_volume
  if engine_is_windows_host; then
    registry_volume=cursor-bridge-cargo-registry
    source_volume=cursor-bridge-source
    target_volume=cursor-bridge-target-linux-$arch
  else
    registry_volume=cursor-bridge-cargo-registry-$arch
    source_volume=cursor-bridge-source-$arch
    target_volume=cursor-bridge-target-$arch
  fi
  case "$arch" in
    x64)
      # Keep the array non-empty: bash 3.2 on macOS rejects "${arr[@]}"
      # under `set -u` when the array has no elements.
      cross_env=(-e CURSOR_BRIDGE_LINUX_BUILD=1)
      target_env=(-e CURSOR_BRIDGE_LINUX_BUILD=1)
      ;;
    arm64)
      cross_env=(
        -e CC_aarch64_unknown_linux_gnu=aarch64-linux-gnu-gcc
        -e CXX_aarch64_unknown_linux_gnu=aarch64-linux-gnu-g++
        -e AR_aarch64_unknown_linux_gnu=aarch64-linux-gnu-ar
        -e CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc
      )
      target_env=(-e CURSOR_BRIDGE_TARGET_ARCH=arm64)
      ;;
    *)
      echo "Unsupported architecture: $arch" >&2
      return 1
      ;;
  esac
  echo "==> Building cursor-magpie-bridge for linux/$arch (image=$image, jobs=$per_job, tests=$([ "$skip_tests" = 1 ] && echo off || echo on))"
  engine_docker run --rm --platform linux/amd64 \
    -v "$repo_bind:/work" \
    -v "$registry_volume:/usr/local/cargo/registry" \
    -v "$target_volume:/target" \
    -v "$source_volume:/source" \
    -e CARGO_TARGET_DIR=/target \
    -e CURSOR_BRIDGE_ENGINE_SOURCE_ROOT=/source \
    -e CURSOR_BRIDGE_DEFER_INTEGRITY=1 \
    -e CURSOR_BRIDGE_SKIP_TESTS="$skip_tests" \
    -e CARGO_BUILD_JOBS="$per_job" \
    "${cross_env[@]}" "${target_env[@]}" \
    -w /work "$image" \
    bash -c "export PATH=/usr/local/cargo/bin:\$PATH; exec bash scripts/build-native-linux.sh"
}

status=0
if [ "$parallel" = "1" ] && [ "$arch_count" -gt 1 ]; then
  pids=()
  for arch in $arches; do
    build_arch "$arch" &
    pids+=("$!")
  done
  for pid in "${pids[@]}"; do
    wait "$pid" || status=1
  done
else
  for arch in $arches; do
    build_arch "$arch" || status=1
  done
fi
if [ "${CURSOR_BRIDGE_DEFER_INTEGRITY:-0}" != "1" ]; then
  engine_merge_integrity "$bridge_package" || status=1
fi
if [ "$status" -ne 0 ]; then
  echo '==> One or more Linux engine builds failed.' >&2
  exit "$status"
fi
engine_report_elapsed 'linux engines' "$started"
