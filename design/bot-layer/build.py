#!/usr/bin/env python3
"""构建 Bot 层静态交互原型单文件 index.html（自包含，file:// 可开）。"""
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PARTS = ROOT / "parts"


def main():
    shell = (PARTS / "shell.html").read_text(encoding="utf-8")
    replacements = {
        "{{PREVIEW_CSS}}": (PARTS / "preview.css").read_text(encoding="utf-8"),
        "{{APP_BASE_CSS}}": (PARTS / "app-base.css").read_text(encoding="utf-8"),
        "{{APP_SCENES_CSS}}": (PARTS / "app-scenes.css").read_text(encoding="utf-8"),
        "{{DATA_JS}}": (PARTS / "data.js").read_text(encoding="utf-8"),
        "{{CORE_JS}}": (PARTS / "core.js").read_text(encoding="utf-8"),
        "{{SCENES_JS}}": (PARTS / "scenes.js").read_text(encoding="utf-8"),
        "{{ACTIONS_JS}}": (PARTS / "actions.js").read_text(encoding="utf-8"),
    }
    for key, value in replacements.items():
        shell = shell.replace(key, value)
    out = ROOT / "index.html"
    out.write_text(shell, encoding="utf-8")
    print(f"built {out.name} ({len(shell):,} chars)")


if __name__ == "__main__":
    main()
