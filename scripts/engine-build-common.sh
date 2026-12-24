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
#   bash scripts/engine-build-common.sh windows-host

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

engine_is_windows_host() {
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*) return 0 ;;
    *) return 1 ;;
  esac
}

# Host path usable as a Docker bind-mount source / --file argument. Git Bash
# reports POSIX paths like /d/... while docker.exe expects D:/...; the
# converted form also survives MSYS_NO_PATHCONV=1 in engine_docker.
engine_docker_path() {
  if engine_is_windows_host && command -v cygpath >/dev/null 2>&1; then
    cygpath -m "$1"
  else
    printf '%s\n' "$1"
  fi
}

# Runs docker with MSYS path mangling disabled on Git Bash so container paths
# such as /work and /target are not rewritten to C:/Program Files/Git/....
engine_docker() {
  if engine_is_windows_host; then
    MSYS_NO_PATHCONV=1 docker "$@"
  else
    docker "$@"
  fi
}

engine_require_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    echo 'Docker is required for the containerized engine build.' >&2
    exit 1
  fi
}

# One shared builder image serves Linux x64/arm64 and Windows x64 in Docker.
# CURSOR_BRIDGE_BUILDER_IMAGE overrides its name; CURSOR_BRIDGE_LINUX_IMAGE is
# kept as a backwards-compatible alias.
engine_builder_image() {
  if [ -n "${CURSOR_BRIDGE_BUILDER_IMAGE:-}" ]; then
    printf '%s\n' "$CURSOR_BRIDGE_BUILDER_IMAGE"
  elif [ -n "${CURSOR_BRIDGE_LINUX_IMAGE:-}" ]; then
    printf '%s\n' "$CURSOR_BRIDGE_LINUX_IMAGE"
  else
    printf 'cursor-bridge-linux-builder:bookworm\n'
  fi
}

engine_ensure_builder_image() {
  local bridge_package="$1"
  local image
  engine_require_docker
  image="$(engine_builder_image)"
  if engine_docker image inspect "$image" >/dev/null 2>&1; then
    return 0
  fi
  if [ -n "${CURSOR_BRIDGE_BUILDER_IMAGE:-}" ] || [ -n "${CURSOR_BRIDGE_LINUX_IMAGE:-}" ]; then
    echo "==> Pulling custom builder image $image"
    engine_docker pull "$image" >/dev/null
    return 0
  fi
  echo "==> Building engine builder image $image (one-time setup)"
  engine_docker build --platform linux/amd64 \
    --build-arg "RUST_BASE_IMAGE=${CURSOR_BRIDGE_RUST_BASE_IMAGE:-rust:1-bookworm}" \
    --tag "$image" \
    --file "$(engine_docker_path "$bridge_package/scripts/engine-linux-builder.Dockerfile")" \
    "$(engine_docker_path "$bridge_package/scripts")"
}

engine_docker_cpu_count() {
  local value
  value="$(engine_docker info --format '{{.NCPU}}' 2>/dev/null || true)"
  case "$value" in
    ''|*[!0-9]*) engine_cpu_count ;;
    *) printf '%s\n' "$value" ;;
  esac
}

engine_docker_memory_mb() {
  local bytes
  bytes="$(engine_docker info --format '{{.MemTotal}}' 2>/dev/null || true)"
  case "$bytes" in
    ''|*[!0-9]*) printf '0\n' ;;
    *) printf '%s\n' "$((bytes / 1024 / 1024))" ;;
  esac
}

# Cargo jobs for builds running inside Docker. Bounded by one job per GiB of
# Docker memory (a 3 GB WSL2 VM thrashes at 6+ jobs) and capped at 6 like
# engine_default_jobs; CARGO_BUILD_JOBS still wins when set.
engine_default_docker_jobs() {
  if [ -n "${CARGO_BUILD_JOBS:-}" ]; then
    printf '%s\n' "$CARGO_BUILD_JOBS"
    return 0
  fi
  local cpus mem_mb jobs mem_jobs
  cpus="$(engine_docker_cpu_count)"
  mem_mb="$(engine_docker_memory_mb)"
  jobs="$cpus"
  if [ "$mem_mb" -ge 1024 ]; then
    mem_jobs=$((mem_mb / 1024))
    if [ "$jobs" -gt "$mem_jobs" ]; then
      jobs="$mem_jobs"
    fi
  fi
  if [ "$jobs" -gt 6 ]; then
    jobs=6
  fi
  if [ "$jobs" -lt 1 ]; then
    jobs=1
  fi
  printf '%s\n' "$jobs"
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
# Always write LF so Windows hosts keep integrity.json diffs clean under
# core.autocrlf=true.
with open(tmp, 'w', encoding='utf-8', newline='\n') as handle:
    handle.write(json.dumps(fragment, indent=2) + '\n')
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
with open(tmp, 'w', encoding='utf-8', newline='\n') as handle:
    handle.write(json.dumps(data, indent=2) + '\n')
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

# Builds Windows x64 plus Linux x64/arm64 from a Windows host (Git Bash +
# Docker Desktop) inside the shared builder image. macOS targets are still
# built on a Mac; platform fragments are merged once at the end. Runs the
# builds concurrently unless Docker has less than 4GB RAM or
# CURSOR_BRIDGE_SEQUENTIAL=1 is set.
engine_build_windows_host() {
  local bridge_package="$ENGINE_BUILD_PACKAGE_ROOT"
  local cpus mem_mb mem_jobs total builds arches arch_count per sequential
  local started pids pid status
  engine_require_docker
  engine_ensure_builder_image "$bridge_package"
  cpus="$(engine_docker_cpu_count)"
  mem_mb="$(engine_docker_memory_mb)"
  arches="${CURSOR_BRIDGE_LINUX_ARCHES:-x64 arm64}"
  arch_count=0
  for arch in $arches; do
    arch_count=$((arch_count + 1))
  done
  builds=$((1 + arch_count))
  total="${CURSOR_BRIDGE_PARALLEL_JOBS:-}"
  if [ -z "$total" ]; then
    total="$cpus"
    if [ "$mem_mb" -ge 1024 ]; then
      mem_jobs=$((mem_mb / 1024))
      if [ "$total" -gt "$mem_jobs" ]; then
        total="$mem_jobs"
      fi
    fi
    if [ "$total" -gt 8 ]; then
      total=8
    fi
    if [ "$total" -lt 1 ]; then
      total=1
    fi
  fi
  sequential=0
  if [ "${CURSOR_BRIDGE_SEQUENTIAL:-0}" = "1" ]; then
    sequential=1
  fi
  if [ "$mem_mb" -gt 0 ] && [ "$mem_mb" -lt 6144 ]; then
    echo "==> Warning: Docker only has ${mem_mb}MB RAM; Rust codegen/linking needs 6-8GB." >&2
    if engine_is_windows_host; then
      echo '    Set memory=8192MB in %USERPROFILE%\.wslconfig, run `wsl --shutdown`, then restart Docker Desktop.' >&2
    else
      echo '    Increase the Docker Desktop memory limit, then retry.' >&2
    fi
  fi
  if [ "$mem_mb" -gt 0 ] && [ "$mem_mb" -lt 4096 ]; then
    sequential=1
  fi
  if [ "$sequential" = 1 ]; then
    per="$total"
    echo "==> Sequential Windows-host build: win32-x64 + linux-[${arches}], jobs=$per"
  else
    per=$((total / builds))
    if [ "$per" -lt 1 ]; then
      per=1
    fi
    echo "==> Parallel Windows-host build: win32-x64 + linux-[${arches}], total jobs budget=$total, per build=$per"
  fi
  started="$(date +%s)"
  pids=()
  status=0
  if [ "$sequential" = 1 ]; then
    CURSOR_BRIDGE_DEFER_INTEGRITY=1 CARGO_BUILD_JOBS="$per" \
      bash "$bridge_package/scripts/build-native-windows-docker.sh" || status=1
    if [ "$status" -eq 0 ]; then
      CURSOR_BRIDGE_DEFER_INTEGRITY=1 \
        bash "$bridge_package/scripts/build-native-linux-docker.sh" || status=1
    fi
  else
    CURSOR_BRIDGE_DEFER_INTEGRITY=1 CARGO_BUILD_JOBS="$per" \
      bash "$bridge_package/scripts/build-native-windows-docker.sh" &
    pids+=("$!")
    CURSOR_BRIDGE_DEFER_INTEGRITY=1 CARGO_BUILD_JOBS="$per" \
      bash "$bridge_package/scripts/build-native-linux-docker.sh" &
    pids+=("$!")
    for pid in "${pids[@]}"; do
      wait "$pid" || status=1
    done
  fi
  engine_merge_integrity "$bridge_package" || status=1
  engine_report_elapsed 'windows-host platforms' "$started"
  if [ "$status" -ne 0 ]; then
    echo '==> One or more platform builds failed.' >&2
  fi
  return "$status"
}

engine_cli_usage() {
  cat >&2 <<'USAGE'
Usage: scripts/engine-build-common.sh <command>

Commands:
  merge         Merge pending bin/.engine-build/*.json fragments into integrity.json.
  remaining     After darwin-arm64 has been built and verified locally on a Mac,
                build darwin-x64, win32-x64 and Linux x64/arm64 in parallel, then
                merge all platform digests into integrity.json.
  windows-host  From a Windows host (Git Bash + Docker Desktop), build win32-x64
                plus Linux x64/arm64 in Docker, then merge the platform digests.
                Runs sequentially when Docker has less than 4GB RAM.

Environment:
  CURSOR_BRIDGE_ENGINE_CACHE     Cache root (default: ${XDG_CACHE_HOME:-$HOME/.cache}/cursor-bridge-engine)
  CARGO_BUILD_JOBS               Override the per-build Cargo job count
  CURSOR_BRIDGE_PARALLEL_JOBS    Total job budget for `remaining` / `windows-host`
                                 (default: CPU count, capped at 8; windows-host also
                                 capped at one job per GiB of Docker memory)
  CURSOR_BRIDGE_LINUX_ARCHES     Linux architectures to build (default: x64 arm64)
  CURSOR_BRIDGE_SEQUENTIAL=1     windows-host: run the platform builds one after another
  CURSOR_BRIDGE_BUILDER_IMAGE    Shared Docker builder image (default: cursor-bridge-linux-builder:bookworm)
  CURSOR_BRIDGE_LINUX_IMAGE      Backwards-compatible alias for CURSOR_BRIDGE_BUILDER_IMAGE
  CURSOR_BRIDGE_RUST_BASE_IMAGE  Rust base image used when building the builder image (default: rust:1-bookworm)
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
    windows-host)
      engine_build_windows_host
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
