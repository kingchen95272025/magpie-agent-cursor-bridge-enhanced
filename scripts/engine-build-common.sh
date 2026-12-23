#!/bin/bash
# Shared helpers for the native engine build scripts.
#
# Sourced by scripts/build-native*.sh. Keeps the cloned engine sources and
# Cargo target directories under a persistent cache instead of a throwaway
# mktemp directory, so dependencies are compiled once per platform rather than
# once per release. The pinned tag and commit checks stay in each caller.
#
# Also runnable directly:
#   bash scripts/engine-build-common.sh merge
#   bash scripts/engine-build-common.sh remaining

ENGINE_BUILD_COMMON_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ENGINE_BUILD_PACKAGE_ROOT="$(dirname -- "$ENGINE_BUILD_COMMON_DIR")"
ENGINE_REPO_URL="${ENGINE_REPO_URL:-https://github.com/kingchen95272025/cursor-byok-enhanced.git}"

engine_cache_root() {
  if [ -n "${CURSOR_BRIDGE_ENGINE_CACHE:-}" ]; then
    printf '%s\n' "$CURSOR_BRIDGE_ENGINE_CACHE"
    return 0
  fi
  printf '%s/cursor-bridge-engine\n' "${XDG_CACHE_HOME:-$HOME/.cache}"
}

engine_cpu_count() {
  if [ "$(uname -s)" = Darwin ] && sysctl -n hw.ncpu >/dev/null 2>&1; then
    sysctl -n hw.ncpu
  elif command -v nproc >/dev/null 2>&1; then
    nproc
  elif command -v getconf >/dev/null 2>&1; then
    getconf _NPROCESSORS_ONLN 2>/dev/null || printf '4\n'
  else
    printf '4\n'
  fi
}

engine_default_jobs() {
  if [ -n "${CARGO_BUILD_JOBS:-}" ]; then
    printf '%s\n' "$CARGO_BUILD_JOBS"
    return 0
  fi
  local cpus jobs
  cpus="$(engine_cpu_count)"
  jobs="$cpus"
  if [ "$jobs" -gt 6 ]; then
    jobs=6
  fi
  if [ "$jobs" -lt 1 ]; then
    jobs=1
  fi
  printf '%s\n' "$jobs"
}

# Prints the cached, commit-verified engine source directory for <tag>.
# Reuses an existing checkout when its HEAD matches <commit>; otherwise clones
# once into a temp directory and moves it atomically into place.
engine_ensure_source() {
  local tag="$1"
  local commit="$2"
  local cache source_root dest lock tmp head waited
  cache="$(engine_cache_root)"
  source_root="${CURSOR_BRIDGE_ENGINE_SOURCE_ROOT:-$cache/sources}"
  dest="$source_root/$tag"

  if [ -d "$dest/.git" ] && [ "$(git -C "$dest" rev-parse HEAD 2>/dev/null || true)" = "$commit" ]; then
    if [ -n "$(git -C "$dest" status --porcelain 2>/dev/null || true)" ]; then
      git -C "$dest" reset --hard "$commit" >/dev/null 2>&1 || true
      git -C "$dest" clean -fdx >/dev/null 2>&1 || true
    fi
    printf '%s\n' "$dest"
    return 0
  fi

  mkdir -p "$source_root"
  lock="$dest.lock"
  waited=0
  while ! mkdir "$lock" 2>/dev/null; do
    sleep 1
    waited=$((waited + 1))
    if [ "$waited" -gt 120 ]; then
      echo "Timed out waiting for engine source lock: $lock" >&2
      echo "Remove the stale lock directory if no build is running, then retry." >&2
      return 1
    fi
  done

  if [ -d "$dest/.git" ] && [ "$(git -C "$dest" rev-parse HEAD 2>/dev/null || true)" = "$commit" ]; then
    rmdir "$lock" 2>/dev/null || true
    printf '%s\n' "$dest"
    return 0
  fi

  rm -rf "$dest"
  tmp="${dest}.clone.$$"
  rm -rf "$tmp"
  echo "==> Cloning engine source $tag into $dest" >&2
  if ! git clone --branch "$tag" --depth 1 --quiet "$ENGINE_REPO_URL" "$tmp"; then
    rm -rf "$tmp"
    rmdir "$lock" 2>/dev/null || true
    echo "Failed to clone engine source $tag from $ENGINE_REPO_URL" >&2
    return 1
  fi
  head="$(git -C "$tmp" rev-parse HEAD)"
  if [ "$head" != "$commit" ]; then
    rm -rf "$tmp"
    rmdir "$lock" 2>/dev/null || true
    echo "Engine source commit mismatch for $tag: expected $commit, got $head" >&2
    return 1
  fi
  if ! mv "$tmp" "$dest"; then
    rm -rf "$tmp"
    rmdir "$lock" 2>/dev/null || true
    echo "Failed to move engine source into $dest" >&2
    return 1
  fi
  rmdir "$lock" 2>/dev/null || true
  printf '%s\n' "$dest"
}

engine_target_dir() {
  local platform="$1"
  printf '%s/target/%s\n' "$(engine_cache_root)" "$platform"
}

engine_report_elapsed() {
  local label="$1"
  local started="$2"
  local now elapsed
  now="$(date +%s)"
  elapsed=$((now - started))
  printf '==> %s finished in %ss\n' "$label" "$elapsed"
}

# Validates the built binary, then writes a per-platform digest fragment under
# bin/.engine-build/ (so parallel builds never race on integrity.json). Unless
# CURSOR_BRIDGE_DEFER_INTEGRITY=1, immediately merges that fragment.
# verify_mode: exec | strings | exec-or-strings
engine_record_platform() {
  local bridge_package="$1"
  local platform="$2"
  local binary_rel="$3"
  local verify_mode="$4"
  local asset_suffix="$5"
  python3 - "$bridge_package" "$platform" "$binary_rel" "$verify_mode" "$asset_suffix" <<'PY'
import hashlib, json, os, pathlib, subprocess, sys

package = pathlib.Path(sys.argv[1])
platform = sys.argv[2]
binary = package / sys.argv[3]
verify_mode = sys.argv[4]
asset_suffix = sys.argv[5]
manifest = json.loads((package / 'package.json').read_text())
integrity_path = package / 'integrity.json'
data = json.loads(integrity_path.read_text()) if integrity_path.exists() else {}
# The engine is rebuilt only when its sources change, so the package version
# and the engine version can legitimately differ; engineVersion pins the
# binary's own --version output.
engine_version = data.get('engineVersion') or data.get('version') or manifest['version']

if verify_mode == 'exec':
    reported = subprocess.check_output([str(binary), '--version'], text=True).strip()
    assert reported == engine_version, f'expected engine {engine_version}, got {reported}'
elif verify_mode == 'strings':
    lines = subprocess.check_output(['strings', str(binary)], text=True).splitlines()
    assert engine_version in lines, f'engine version {engine_version} missing from the binary'
elif verify_mode == 'exec-or-strings':
    try:
        reported = subprocess.check_output([str(binary), '--version'], text=True).strip()
    except OSError:
        # Rosetta is normally available on Apple Silicon; strings is the fallback.
        lines = subprocess.check_output(['strings', str(binary)], text=True).splitlines()
        assert engine_version in lines, f'engine version {engine_version} missing from the binary'
    else:
        assert reported == engine_version, f'expected engine {engine_version}, got {reported}'
else:
    raise SystemExit(f'unknown verify mode: {verify_mode}')

digest = hashlib.sha256(binary.read_bytes()).hexdigest()
fragment = {
    'platform': platform,
    'digest': digest,
    'packageVersion': manifest['version'],
    'engineVersion': engine_version,
    'assetRelease': f"v{manifest['version']}",
    'assetName': f'cursor-magpie-bridge-{engine_version}-{asset_suffix}',
    'setEngine': platform == 'darwin-arm64',
}
fragment_dir = package / 'bin' / '.engine-build'
fragment_dir.mkdir(parents=True, exist_ok=True)
tmp = fragment_dir / f'.{platform}.json.tmp'
tmp.write_text(json.dumps(fragment, indent=2) + '\n')
os.replace(tmp, fragment_dir / f'{platform}.json')
PY
  if [ "${CURSOR_BRIDGE_DEFER_INTEGRITY:-0}" != "1" ]; then
    engine_merge_integrity "$bridge_package"
  fi
}

# Merges all pending bin/.engine-build/*.json fragments into integrity.json once,
# under a short mkdir lock, and deletes the processed fragments.
engine_merge_integrity() {
  local bridge_package="$1"
  local fragment_dir="$bridge_package/bin/.engine-build"
  if [ ! -d "$fragment_dir" ]; then
    return 0
  fi
  local lock="$fragment_dir/merge.lock"
  local waited=0
  while ! mkdir "$lock" 2>/dev/null; do
    sleep 1
    waited=$((waited + 1))
    if [ "$waited" -gt 60 ]; then
      echo "Timed out waiting for integrity merge lock: $lock" >&2
      return 1
    fi
  done
  local status=0
  python3 - "$bridge_package" <<'PY' || status=$?
import json, os, pathlib, sys

package = pathlib.Path(sys.argv[1])
fragment_dir = package / 'bin' / '.engine-build'
fragment_paths = sorted(fragment_dir.glob('*.json'))
if not fragment_paths:
    sys.exit(0)
integrity_path = package / 'integrity.json'
data = json.loads(integrity_path.read_text()) if integrity_path.exists() else {}
processed = []
for path in fragment_paths:
    try:
        fragment = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError) as exc:
        raise SystemExit(f'failed to read fragment {path.name}: {exc}')
    platform = fragment['platform']
    digest = fragment['digest']
    data['version'] = fragment['packageVersion']
    if fragment.get('setEngine'):
        data['engine'] = digest
    data.setdefault('platforms', {})[platform] = digest
    # A rebuilt engine satisfies the global engineVersion; drop the stale pin.
    versions = data.get('platformEngineVersions')
    if versions:
        versions.pop(platform, None)
        if not versions:
            data.pop('platformEngineVersions', None)
    # The binary is published as a GitHub Release asset instead of being
    # committed. The name carries engineVersion, so a later release that reuses
    # this engine keeps pointing at the same file.
    assets = data.setdefault('engineAssets', {})
    assets.setdefault(
        'baseUrl',
        'https://github.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced/releases/download',
    )
    assets.setdefault('files', {})[platform] = {
        'release': fragment['assetRelease'],
        'name': fragment['assetName'],
    }
    processed.append((path, platform))
tmp = fragment_dir / '.integrity.json.tmp'
tmp.write_text(json.dumps(data, indent=2) + '\n')
os.replace(tmp, integrity_path)
for path, _platform in processed:
    path.unlink()
print('==> integrity updated: ' + ', '.join(sorted(platform for _, platform in processed)))
PY
  rmdir "$lock" 2>/dev/null || true
  rmdir "$fragment_dir" 2>/dev/null || true
  return "$status"
}

# Builds the remaining four platforms concurrently after darwin-arm64 has been
# built and verified locally. Keeps the total Cargo job count bounded and merges
# all platform fragments once at the end.
engine_build_remaining() {
  local bridge_package="$ENGINE_BUILD_PACKAGE_ROOT"
  local cpus total arches arch arch_count builds per started pids status pid
  cpus="$(engine_cpu_count)"
  total="${CURSOR_BRIDGE_PARALLEL_JOBS:-$cpus}"
  if [ "$total" -gt 8 ]; then
    total=8
  fi
  if [ "$total" -lt 1 ]; then
    total=1
  fi
  arches="${CURSOR_BRIDGE_LINUX_ARCHES:-x64 arm64}"
  arch_count=0
  for arch in $arches; do
    arch_count=$((arch_count + 1))
  done
  builds=$((2 + arch_count))
  per=$((total / builds))
  if [ "$per" -lt 1 ]; then
    per=1
  fi
  echo "==> Parallel remaining-platform build: total jobs budget=$total, per build=$per, linux arches=[$arches]"
  started="$(date +%s)"
  pids=()
  CURSOR_BRIDGE_DEFER_INTEGRITY=1 CARGO_BUILD_JOBS="$per" \
    bash "$bridge_package/scripts/build-native-macos-x64.sh" &
  pids+=("$!")
  CURSOR_BRIDGE_DEFER_INTEGRITY=1 CARGO_BUILD_JOBS="$per" \
    bash "$bridge_package/scripts/build-native-windows.sh" &
  pids+=("$!")
  CURSOR_BRIDGE_DEFER_INTEGRITY=1 CARGO_BUILD_JOBS="$per" \
    bash "$bridge_package/scripts/build-native-linux-docker.sh" &
  pids+=("$!")
  status=0
  for pid in "${pids[@]}"; do
    wait "$pid" || status=1
  done
  engine_merge_integrity "$bridge_package" || status=1
  engine_report_elapsed 'remaining platforms' "$started"
  if [ "$status" -ne 0 ]; then
    echo '==> One or more platform builds failed.' >&2
  fi
  return "$status"
}

engine_cli_usage() {
  cat >&2 <<'USAGE'
Usage: scripts/engine-build-common.sh <command>

Commands:
  merge      Merge pending bin/.engine-build/*.json fragments into integrity.json.
  remaining  After darwin-arm64 has been built and verified locally, build
             darwin-x64, win32-x64 and Linux x64/arm64 in parallel, then merge
             all platform digests into integrity.json.

Environment:
  CURSOR_BRIDGE_ENGINE_CACHE     Cache root (default: ${XDG_CACHE_HOME:-$HOME/.cache}/cursor-bridge-engine)
  CARGO_BUILD_JOBS               Override the per-build Cargo job count
  CURSOR_BRIDGE_PARALLEL_JOBS    Total job budget for `remaining` (default: CPU count, capped at 8)
  CURSOR_BRIDGE_LINUX_TESTS=1    Run Linux cargo tests inside the Docker release build
USAGE
}

engine_cli_main() {
  local command="${1:-}"
  case "$command" in
    merge)
      engine_merge_integrity "$ENGINE_BUILD_PACKAGE_ROOT"
      ;;
    remaining)
      engine_build_remaining
      ;;
    *)
      engine_cli_usage
      return 1
      ;;
  esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -euo pipefail
  engine_cli_main "$@"
fi
