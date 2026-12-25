#!/usr/bin/env python3
"""全量遍历 C 全集所有目录条目并做自动断言与代表截图。"""
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent
SHOTS = ROOT / "shots"
EXE = "/Applications/ego lite.app/Contents/MacOS/ego lite"


def main():
    errors = []
    stats = {"items": 0, "device_switches": 0, "tiles_checks": 0}
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=EXE, headless=True, args=["--no-first-run"])
        page = browser.new_page(viewport={"width": 1520, "height": 980}, device_scale_factor=1.4)
        page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
        page.on("console", lambda m: errors.append(f"console.error: {m.text}") if m.type == "error" else None)
        url = (ROOT / "c-complete.html").as_uri()
        page.goto(url)
        page.wait_for_timeout(350)

        nav_count = page.locator("[data-nav]").count()
        print("左侧目录按钮数（含导览）:", nav_count)

        catalog = page.evaluate("""window.__ccGallery.catalog.map(g => ({group: g.group, keys: g.items.map(i => ({key: i.key, type: i.type, device: i.device}))}))""")

        for grp in catalog:
            for entry in grp["keys"]:
                key = entry["key"]
                page.evaluate(f"window.__ccGallery.goKey({key!r})")
                page.wait_for_timeout(60)
                info = page.evaluate("""(() => {
                  const vps = [...document.querySelectorAll('.app-viewport')];
                  const cover = document.querySelector('.c-full-input, [class$="-full-input"], .c-viewer, [class$="-viewer"]');
                  const scopeEl = cover || document;
                  const visibleTa = [...scopeEl.querySelectorAll('textarea')].filter(t => t.offsetParent !== null);
                  const badTa = visibleTa.filter(t => {
                    const cs = getComputedStyle(t);
                    const isFull = t.dataset.fullscreen === '1' || t.classList.contains('c-full-ta');
                    const isFormTa = t.dataset.role === 'ns-prompt';
                    if (isFull) return cs.scrollbarWidth !== 'none' || t.clientHeight < 280;
                    if (isFormTa) return cs.scrollbarWidth !== 'none';
                    return cs.scrollbarWidth !== 'none' || t.scrollHeight > t.clientHeight + 2;
                  }).map(t => ({cls: t.className, sh: t.scrollHeight, ch: t.clientHeight, sb: getComputedStyle(t).scrollbarWidth}));
                  const logos = document.querySelectorAll('.logo, .c-brand-logo, .brand-logo').length;
                  const canvasH = document.getElementById('ccCanvas').innerText.trim().length;
                  return {vpCount: vps.length, badTa, logos, textLen: canvasH};
                })()""")
                stats["items"] += 1
                if info["logos"] > 0:
                    errors.append(f"{key}: 出现了 logo 元素 {info['logos']}")
                if info["textLen"] < 20:
                    errors.append(f"{key}: 画布文本为空或异常")
                if info["badTa"]:
                    errors.append(f"{key}: 输入框出现滚动条/溢出 {info['badTa']}")

                # 切另一设备渲染一次（app / console 类型）
                if entry["type"] in ("app", "console"):
                    other_dev = "desktop" if (entry["device"] == "mobile") else "mobile"
                    page.evaluate(f"""(() => {{
                      const g = window.__ccGallery;
                      g.state.deviceOverride = {other_dev!r};
                      g.state.viewMode = 'single';
                      g.mountStage();
                    }})()""")
                    page.wait_for_timeout(40)
                    stats["device_switches"] += 1

        # 关键功能/文案精确断言
        def check_item(key, expr, expect_desc):
            page.evaluate(f"window.__ccGallery.goKey({key!r})")
            page.wait_for_timeout(80)
            ok = page.evaluate(expr)
            if not ok:
                errors.append(f"{key} 断言失败（期望：{expect_desc}）")
            else:
                print(f"  [OK] {key}: {expect_desc}")

        check_item("console-card-on", "!!document.querySelector('.cc-qr-svg path') && document.querySelector('.cc-qr-svg path').getAttribute('d').length > 800", "真实二维码 SVG 已生成")
        check_item("viewer-409", "document.body.innerText.includes('工作区内存在多个同名文件，请使用完整路径')", "409 冲突文案")
        check_item("viewer-415", "document.body.innerText.includes('暂不支持预览二进制文件')", "415 二进制文案")
        check_item("viewer-truncated", "document.body.innerText.includes('文件较大：仅显示前') && document.body.innerText.includes('已截断')", "大文件截断提示")
        check_item("modal-group-rename", "document.body.innerText.includes('重命名项目组') && [...document.querySelectorAll('button')].some(b => b.textContent.trim() === '保存')", "重命名弹窗标题与「保存」按钮")
        check_item("modal-delete", "document.body.innerText.includes('确定删除这个会话吗？删除后无法恢复。')", "删除会话真实原文")
        check_item("modal-delete-running", "!!document.querySelector('[data-action=\"do-delete\"]:disabled')", "运行中删除按钮禁用")
        check_item("menu-project", "document.body.innerText.includes('移动到项目组') && document.body.innerText.includes('移出项目组') && document.body.innerText.includes('新建项目组…')", "项目菜单完整项")
        check_item("detail-subagent", "!!document.querySelector('button[data-action=\"mention-toggle\"][disabled]')", "子代理 @ 按钮禁用")

        # 控制台启停模拟测试
        page.evaluate("window.__ccGallery.goKey('console-card-off')")
        page.wait_for_timeout(80)
        page.click('[data-cc="start"]')
        page.wait_for_timeout(150)
        mid_svc = page.evaluate("window.__ccGallery.state.ccSt.service")
        page.wait_for_timeout(1300)
        end_svc = page.evaluate("window.__ccGallery.state.ccSt.service")
        print(f"控制台启动流转: off -> {mid_svc} -> {end_svc}")
        if mid_svc != "starting" or end_svc != "running":
            errors.append(f"控制台启动状态流转异常: {mid_svc} -> {end_svc}")

        # 平铺模式测试
        for key in ["ask-active", "viewer-loading", "banner-lite", "empty-loading"]:
            page.evaluate(f"window.__ccGallery.goKey({key!r})")
            page.click('[data-ccg="view-tiles"]')
            page.wait_for_timeout(180)
            n = page.evaluate("window.__ccGallery.state && document.querySelectorAll('.cc-tile-grid .app-viewport').length")
            print(f"  [tiles] {key} -> {n} 个并排实例")
            if n < 3:
                errors.append(f"{key} 平铺实例数量异常: {n}")
            stats["tiles_checks"] += 1

        # 代表截图
        shots = [
            ("home", None, "light", "cc-home.png"),
            ("console-card-on", None, "light", "cc-console-card.png"),
            ("console-card-off", "svc:external", "dark", "cc-console-dark.png"),
            ("menu-project", None, "light", "cc-menu-project.png"),
            ("menu-group", None, "light", "cc-menu-group.png"),
            ("tools-file", None, "light", "cc-tools-file.png"),
            ("tools-shell", None, "dark", "cc-tools-shell-dark.png"),
            ("tools-mcp", None, "light", "cc-tools-mcp.png"),
            ("viewer-code", None, "dark", "cc-viewer-code.png"),
            ("viewer-truncated", None, "light", "cc-viewer-truncated.png"),
            ("banner-lite", None, "light", "cc-banner-lite.png"),
            ("spec-colors", None, "light", "cc-spec-colors.png"),
            ("spec-buttons", None, "dark", "cc-spec-buttons.png"),
            ("spec-cards", None, "light", "cc-spec-cards.png"),
        ]
        for key, special, theme, fname in shots:
            page.evaluate(f"""(() => {{
              const g = window.__ccGallery;
              g.state.theme = {theme!r};
              g.goKey({key!r});
            }})()""")
            if special == "svc:external":
                page.evaluate("window.__ccGallery.state.ccSt.service = 'external'; window.__ccGallery.mountStage()")
            page.wait_for_timeout(150)
            page.screenshot(path=str(SHOTS / fname))

        # 平铺截图（隐藏手机黑框太重，直接看画廊平铺）
        for key, fname in [("ask-active", "cc-tiles-ask.png"), ("viewer-loading", "cc-tiles-viewer.png")]:
            page.evaluate(f"window.__ccGallery.state.theme = 'light'; window.__ccGallery.goKey({key!r})")
            page.click('[data-ccg="view-tiles"]')
            page.wait_for_timeout(250)
            page.screenshot(path=str(SHOTS / fname))

        # 窄屏控制台配置卡截图
        page.evaluate("window.__ccGallery.goKey('console-card-on'); window.__ccGallery.state.deviceOverride = 'mobile'; window.__ccGallery.renderTopAndSub(window.__ccGallery.findEntry('console-card-on')); window.__ccGallery.mountStage()")
        page.wait_for_timeout(150)
        page.screenshot(path=str(SHOTS / "cc-console-narrow.png"))

        browser.close()

    print("统计:", stats)
    if errors:
        print(f"\n发现 {len(errors)} 个问题：")
        for e in errors:
            print("  -", e)
        sys.exit(1)
    print("\n全部条目与功能断言通过，0 报错！")


if __name__ == "__main__":
    main()
