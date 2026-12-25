#!/usr/bin/env python3
"""构建方案 C 的全页面设计全集单文件 c-complete.html（自包含，file:// 可开）。"""
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PARTS = ROOT / "parts"
REPO = ROOT.parent.parent  # 仓库根目录


def main():
    shell_css = (PARTS / "shared-shell.css").read_text(encoding="utf-8")
    theme_css = (PARTS / "theme-c.css").read_text(encoding="utf-8")
    extra_css = (PARTS / "c-complete.css").read_text(encoding="utf-8")

    qr_js = (REPO / "control" / "qr.js").read_text(encoding="utf-8")
    theme_js = (PARTS / "theme-c.js").read_text(encoding="utf-8")
    core_js = "\n".join(
        (PARTS / name).read_text(encoding="utf-8")
        for name in ("core-data.js", "core-helpers.js", "core-actions.js", "core-mount.js")
    )
    scenes_js = (PARTS / "c-complete-scenes.js").read_text(encoding="utf-8")

    html = f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>方案 C · 通透浮岛 —— 全页面设计全集与 Token 规范</title>
<style>
{shell_css}

/* ================= 主题 C 样式 ================= */
{theme_css}

/* ================= 全集画廊与规范页样式 ================= */
{extra_css}
</style>
</head>
<body>
<div id="ccRoot"></div>
<script>
{qr_js}
</script>
<script>
{theme_js}
</script>
<script>
(function() {{
{core_js}

{scenes_js}

bootCompleteGallery(window.THEME_CFG);
}})();
</script>
</body>
</html>
"""
    out = ROOT / "c-complete.html"
    out.write_text(html, encoding="utf-8")
    print(f"built {out.name} ({len(html):,} chars)")


if __name__ == "__main__":
    main()
