#!/bin/bash
set -eu
bridge_source="$(cd -- "$(dirname -- "$0")" && pwd)"
case "${1:-setup}" in
  --help|-h) echo 'Usage: bash setup.command [setup|status|uninstall|--version]'; exit 0 ;;
esac
# Magpie downloads its managed Bun when installing a plugin. No extra Node installation.
# Magpie 0.1.7837+ moved the managed runtimes under <config-home>/magpie/runtimes/bun;
# older builds used <cache-home>/magpie/bun. Probe the new layout first, then the old.
bridge_bun_root=""
bridge_runtime="${MAGPIE_BUN:-}"
if [ -z "$bridge_runtime" ] && [ -x "$bridge_source/bin/runtime" ]; then
  bridge_runtime="$bridge_source/bin/runtime"
fi
bridge_find_bun() {
  local bridge_root bridge_candidate
  for bridge_root in \
    "${XDG_CONFIG_HOME:-$HOME/.config}/magpie/runtimes/bun" \
    "$HOME/.config/magpie/runtimes/bun" \
    "${XDG_CACHE_HOME:-$HOME/.cache}/magpie/bun" \
    "$HOME/.cache/magpie/bun"; do
    [ -d "$bridge_root" ] || continue
    for bridge_candidate in "$bridge_root"/*/magpie-bun; do
      if [ -x "$bridge_candidate" ]; then
        bridge_bun_root="$bridge_root"
        bridge_runtime="$bridge_candidate"
        return 0
      fi
    done
  done
  return 1
}
if [ -z "$bridge_runtime" ]; then
  bridge_find_bun || true
fi
if [ -z "$bridge_runtime" ] || [ ! -x "$bridge_runtime" ]; then
  echo '找不到 Magpie 的运行环境。请先在 Magpie 中安装此插件，再运行初始化。便携版可通过 MAGPIE_BUN 指定运行环境。' >&2
  exit 1
fi
# Prefer the version Magpie currently uses, resolving the state as JSON (never shell code).
if [ -z "${MAGPIE_BUN:-}" ] && [ -n "$bridge_bun_root" ] && [ "$bridge_runtime" != "$bridge_source/bin/runtime" ]; then
  bridge_runtime="$("$bridge_runtime" -e 'const fs=require("fs"),p=require("path");let result=process.execPath;try{const root=process.argv[1],v=JSON.parse(fs.readFileSync(p.join(root,"state.json"))).current;if(/^\d+\.\d+\.\d+$/.test(v)){const candidate=p.join(root,v,"magpie-bun");fs.accessSync(candidate,fs.constants.X_OK);result=candidate}}catch{}console.log(result)' "$bridge_bun_root")"
fi
exec "$bridge_runtime" "$bridge_source/install.js" "$@"
