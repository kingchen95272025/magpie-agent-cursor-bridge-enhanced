#!/usr/bin/env python3
"""Playwright（本机 ego lite 内核）截图与交互冒烟测试。"""
import os
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent
SHOTS = ROOT / "shots"
SHOTS.mkdir(exist_ok=True)
EXE = "/Applications/ego lite.app/Contents/MacOS/ego lite"

SCENES = ["running", "ask", "list", "new", "settings", "viewer-diff", "viewer-md", "viewer-term"]


def run(prefix):
    errors = []
    results = []
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=EXE, headless=True, args=["--no-first-run"])
        page = browser.new_page(viewport={"width": 1520, "height": 980}, device_scale_factor=1.5)
        page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
        page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
        url_base = (ROOT / f"{prefix}.html").as_uri()

        # 1. 桌面浅色运行中
        page.goto(f"{url_base}?theme=light&scene=running&device=desktop")
        page.wait_for_timeout(250)
        page.screenshot(path=str(SHOTS / f"{prefix}-desktop-light.png"))

        # 2. 桌面暗黑运行中
        page.click('[data-pv-theme="dark"]')
        page.wait_for_timeout(200)
        page.screenshot(path=str(SHOTS / f"{prefix}-desktop-dark.png"))

        # 3. 桌面各场景检查弹层不报错
        for sc in ["list", "new", "ask", "viewer-diff", "settings"]:
            page.select_option("[data-pv-scene]", sc)
            page.wait_for_timeout(120)
            page.screenshot(path=str(SHOTS / f"{prefix}-desktop-{sc}.png"))

        # 4. 手机三屏平铺（浅 + 暗）
        page.click('[data-pv-theme="light"]')
        page.click('[data-pv-device="phone"]')
        page.click('[data-pv-multi="1"]')
        page.wait_for_timeout(250)
        page.screenshot(path=str(SHOTS / f"{prefix}-phones-triple-light.png"))
        page.click('[data-pv-theme="dark"]')
        page.wait_for_timeout(200)
        page.screenshot(path=str(SHOTS / f"{prefix}-phones-triple-dark.png"))

        # 5. 点击交互冒烟：单台手机详情、折叠、子代理、返回主代理、参数胶囊、Ask 提交
        page.click('[data-pv-theme="light"]')
        page.click('[data-pv-multi="0"]')
        page.select_option("[data-pv-scene]", "running")
        page.wait_for_timeout(150)

        vp = page.locator(".app-viewport").first
        # 点击第一张工具卡头部折叠（read 卡）
        folds_before = page.evaluate("window.__pv.instances[0].s.folds")
        vp.locator('[data-action="toggle-fold"]').first.click()
        page.wait_for_timeout(80)

        # 子代理切换条点击第一个子代理，再返回主代理
        sub_btn = vp.locator('[data-action="open-session"][data-id^="sub-"]').first
        sub_id = sub_btn.get_attribute("data-id")
        sub_btn.click()
        page.wait_for_timeout(120)
        cur_after_sub = page.evaluate("window.__pv.instances[0].s.currentConvId")
        results.append(f"subagent nav -> {cur_after_sub} (expected {sub_id}): {cur_after_sub == sub_id}")
        if cur_after_sub != sub_id:
            errors.append(f"子代理跳转失败: got {cur_after_sub} expected {sub_id}")
        # 返回主会话
        go_main = vp.locator('[data-action="go-main"]').first
        go_main.click()
        page.wait_for_timeout(100)
        cur_main = page.evaluate("window.__pv.instances[0].s.currentConvId")
        results.append(f"back main -> {cur_main}: {cur_main == 's-main'}")

        # Ask 场景：切换选项并提交
        page.select_option("[data-pv-scene]", "ask")
        page.wait_for_timeout(150)
        page.screenshot(path=str(SHOTS / f"{prefix}-phone-ask.png"))
        vp.locator('[data-action="ask-choose"]').nth(1).click()
        page.wait_for_timeout(60)
        # 最小化与展开
        vp.locator('[data-action="ask-min-toggle"]').first.click()
        page.wait_for_timeout(80)
        min_on = page.evaluate("window.__pv.instances[0].s.askMin")
        results.append(f"ask minimize -> {min_on}: {min_on is True}")
        vp.locator('[data-action="ask-min-toggle"]').first.click()
        page.wait_for_timeout(60)

        # 新建会话：打开模式切换、输入提示词并提交 -> 新会话产生
        page.select_option("[data-pv-scene]", "new")
        page.wait_for_timeout(150)
        page.screenshot(path=str(SHOTS / f"{prefix}-phone-new.png"))
        vp.locator('textarea[data-role="ns-prompt"]').fill("帮我把移动端列表行高统一调整为 56px 并补测试")
        vp.locator('[data-action="ns-submit"]').click()
        page.wait_for_timeout(120)
        new_id = page.evaluate("window.__pv.instances[0].s.currentConvId")
        modal_open = page.evaluate("window.__pv.instances[0].s.newSessionOpen")
        results.append(f"new session submit -> {new_id}, modalOpen={modal_open}: {new_id.startswith('s-custom-') and not modal_open}")
        if not (new_id.startswith("s-custom-") and not modal_open):
            errors.append("新建会话提交未生效")

        # 查看器：打开变更查看器 -> 切源码 -> Esc 关闭
        page.select_option("[data-pv-scene]", "viewer-diff")
        page.wait_for_timeout(120)
        page.screenshot(path=str(SHOTS / f"{prefix}-phone-viewer.png"))
        vp.locator('[data-action="viewer-tab"][data-tab="code"]').first.click()
        page.wait_for_timeout(80)
        vtab = page.evaluate("window.__pv.instances[0].s.viewer && window.__pv.instances[0].s.viewer.tab")
        results.append(f"viewer tab -> {vtab}: {vtab == 'code'}")
        page.keyboard.press("Escape")
        page.wait_for_timeout(80)
        viewer_closed = page.evaluate("window.__pv.instances[0].s.viewer === null")
        results.append(f"viewer Esc close -> {viewer_closed}")

        # 6. 真实 390x844 视口直接打开（非 embed）
        page2 = browser.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=2)
        page2.on("pageerror", lambda e: errors.append(f"narrow pageerror: {e}"))
        page2.goto(f"{url_base}?theme=light&scene=running")
        page2.wait_for_timeout(200)
        page2.screenshot(path=str(SHOTS / f"{prefix}-native390-light.png"))
        page2.click('[data-pv="native-theme"]')
        page2.wait_for_timeout(120)
        page2.screenshot(path=str(SHOTS / f"{prefix}-native390-dark.png"))
        page2.click('[data-pv="native-theme"]')
        page2.select_option("[data-pv-native-scene]", "list")
        page2.wait_for_timeout(120)
        page2.screenshot(path=str(SHOTS / f"{prefix}-native390-list.png"))
        page2.select_option("[data-pv-native-scene]", "ask")
        page2.wait_for_timeout(120)
        page2.screenshot(path=str(SHOTS / f"{prefix}-native390-ask.png"))

        # 7. 嵌入模式（供 index.html iframe 使用）测试
        page3 = browser.new_page(viewport={"width": 390, "height": 844})
        page3.on("pageerror", lambda e: errors.append(f"embed pageerror: {e}"))
        page3.goto(f"{url_base}?embed=1&theme=light&scene=list")
        page3.wait_for_timeout(150)
        page3.evaluate("window.postMessage({type:'pv-set', theme:'dark', scene:'ask'}, '*')")
        page3.wait_for_timeout(150)
        st = page3.evaluate("({t: window.__pv.instances[0].s.theme, s: window.__pv.instances[0].s.scene})")
        results.append(f"embed postMessage -> {st}: {st['t'] == 'dark' and st['s'] == 'ask'}")
        if st != {"t": "dark", "s": "ask"}:
            errors.append(f"embed postMessage 异常: {st}")

        browser.close()
    print(f"===== {prefix} =====")
    for r in results:
        print("  [check]", r)
    if errors:
        print("  [ERRORS]")
        for e in errors:
            print("   ", e)
        return False
    print("  pageerror / console.error: 0")
    return True


if __name__ == "__main__":
    prefixes = sys.argv[1:] or ["theme-c-bento"]
    ok = True
    for pre in prefixes:
        ok = run(pre) and ok
    sys.exit(0 if ok else 1)
