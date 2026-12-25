#!/usr/bin/env python3
"""把 parts/ 中的共享骨架与各主题独立样式/模板拼装为三个自包含单文件 HTML。"""
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent
PARTS = ROOT / "parts"

THEMES = [
    ("a", "theme-a-paper.html"),
    ("b", "theme-b-precision.html"),
    ("c", "theme-c-bento.html"),
]

TEMPLATE = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>{title} · 远程控制主题设计原型</title>
<!--
  高保真交互设计原型（阶段一：风格选型）。
  假设与说明：
  1. 数据与文案取自真实代码（control/execution.html、execution-ui.js、execution.css），会话/文件内容为演示样例。
  2. 图标 1:1 复用项目 svgIcon（16x16, stroke 1.4），不引外部资源，file:// 双击可开。
  3. 通过容器宽度 data-device 切换桌面/手机布局，手机框与真实手机视口表现一致。
  4. 本文件为纯设计稿，不修改 control/ 生产代码。
-->
<style>
{shell_css}

/* ================= 主题专属样式 ================= */
{theme_css}
</style>
</head>
<body>
<div id="pvShell"></div>
<script>
(function() {{
{core_js}
}})();
</script>
<script>
{theme_js}
</script>
<script>
PV.boot(window.THEME_CFG);
</script>
</body>
</html>
"""


def main():
    shell_css = (PARTS / "shared-shell.css").read_text(encoding="utf-8")
    core_js = "\n".join(
        (PARTS / name).read_text(encoding="utf-8")
        for name in ("core-data.js", "core-helpers.js", "core-actions.js", "core-mount.js")
    )
    selected = sys.argv[1:] or [k for k, _ in THEMES]
    for key, filename in THEMES:
        if key not in selected:
            continue
        css_path = PARTS / f"theme-{key}.css"
        js_path = PARTS / f"theme-{key}.js"
        if not css_path.exists() or not js_path.exists():
            print(f"skip theme-{key} (parts not ready)")
            continue
        theme_css = css_path.read_text(encoding="utf-8")
        theme_js = js_path.read_text(encoding="utf-8")
        title = {"a": "方案 A · 暖纸书室", "b": "方案 B · 精密工坊", "c": "方案 C · 通透浮岛"}[key]
        html = TEMPLATE.format(
            title=title,
            shell_css=shell_css,
            theme_css=theme_css,
            core_js=core_js,
            theme_js=theme_js,
        )
        (ROOT / filename).write_text(html, encoding="utf-8")
        print(f"built {filename} ({len(html):,} chars)")


if __name__ == "__main__":
    main()
