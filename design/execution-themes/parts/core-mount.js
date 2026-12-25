/* ==========================================================================
 * 挂载与运行时：实例隔离渲染、焦点/滚动保持、事件委托、左滑手势、外壳控制与通信
 * ========================================================================== */

const ALL_INSTANCES = [];
let ACTIVE_CFG = null;

function hasOverlayOpen(s) {
  return Boolean(
    s.viewer || s.newSessionOpen || s.settingsOpen || s.groupModal || s.confirmId ||
    s.fullscreenInput || s.nsFullscreen || s.paramPop || s.usageOpen || s.ctxMenu || s.openMenu || s.agentsOpen
  );
}

function closeTopOverlay(inst) {
  const s = inst.s;
  if (s.openMenu) { s.openMenu = null; return true; }
  if (s.ctxMenu) { s.ctxMenu = null; return true; }
  if (s.paramPop) { s.paramPop = null; return true; }
  if (s.usageOpen) { s.usageOpen = false; return true; }
  if (s.viewer) { s.viewer = null; return true; }
  if (s.fullscreenInput) { s.fullscreenInput = false; return true; }
  if (s.nsFullscreen) { s.nsFullscreen = false; return true; }
  if (s.groupModal) { s.groupModal = false; return true; }
  if (s.confirmId) { s.confirmId = null; return true; }
  if (s.settingsOpen) { s.settingsOpen = false; return true; }
  if (s.newSessionOpen) { s.newSessionOpen = false; s.ns.wsMenu = false; return true; }
  if (s.agentsOpen) { s.agentsOpen = false; return true; }
  return false;
}

function renderInstance(inst, opts = {}) {
  const s = inst.s;
  const root = inst.root;
  const keepScroll = opts.keepScroll !== false;

  const prevScrolls = [...root.querySelectorAll('[data-scroll]')].map((el) => el.scrollTop);

  let activeInfo = null;
  const active = document.activeElement;
  if (active && root.contains(active)) {
    if (active.dataset.role) {
      activeInfo = {sel: `[data-role="${active.dataset.role}"]`, start: active.selectionStart, end: active.selectionEnd};
    } else if (active.dataset.askText) {
      activeInfo = {sel: `[data-ask-text="${active.dataset.askText}"]`, start: active.selectionStart, end: active.selectionEnd};
    }
  }

  const ctx = inst.ctx;
  root.dataset.theme = s.theme;
  root.dataset.device = s.device;
  root.dataset.pane = s.pane;
  root.classList.add('theme-host');
  if (root.clientWidth) root.style.setProperty('--vp-w', `${root.clientWidth}px`);
  if (root.clientHeight) root.style.setProperty('--vp-h', `${root.clientHeight}px`);
  const bodyHtml = ACTIVE_CFG.renderApp(s, ctx);
  const menuHtml = contextMenuHtml(inst);
  const toastHtml = `<div class="toast-slot" data-slot="toast">${s.toast ? `<div class="ui-toast" role="status">${icon('check', 14)}<span>${esc(s.toast)}</span></div>` : ''}</div>`;
  root.innerHTML = bodyHtml + menuHtml + toastHtml;
  // 品牌占位字母方块 Logo 一律移除（仅保留文字标题），三主题与移动端/桌面端通用
  root.querySelectorAll('.logo, .brand-logo, .brand-mark, .app-logo, .logo-box, .logo-mark, .brand-badge-logo, [class$="-brand-logo"], [class$="-logo-box"]').forEach((n) => n.remove());

  // 同步手机外框状态栏配色与底部安全区变量
  const screenEl = root.closest('.pv-phone-screen');
  if (screenEl) {
    root.style.setProperty('--pv-safe-top', '54px');
    root.style.setProperty('--pv-safe-bottom', '20px');
    screenEl.style.setProperty('--pv-status-fg', s.theme === 'dark' ? '#f3f4f8' : '#171b24');
    screenEl.style.setProperty('--pv-home-fg', s.theme === 'dark' ? 'rgba(255,255,255,.42)' : 'rgba(23,27,36,.28)');
  } else {
    root.style.removeProperty('--pv-safe-top');
    root.style.removeProperty('--pv-safe-bottom');
  }

  // 滚动恢复或滚动到底
  // 自适应输入框高度（先调整高度再定位滚动）
  root.querySelectorAll('textarea[data-role="composer-input"]').forEach((ta) => {
    if (s.device === 'mobile') ta.setAttribute('placeholder', '输入消息…');
    autogrow(ta);
  });
  root.querySelectorAll('textarea[data-role="ns-prompt"], textarea[data-ask-text]').forEach(autogrow);
  // 存在全屏覆盖层（全屏输入/查看器）时，将背景输入框移出键盘 Tab 序列
  const topCover = root.querySelector('.c-full-input, [class$="-full-input"], .c-viewer, [class$="-viewer"]');
  if (topCover) {
    root.querySelectorAll('textarea, input').forEach((field) => {
      if (!topCover.contains(field)) field.setAttribute('tabindex', '-1');
    });
  }

  const nextScs = [...root.querySelectorAll('[data-scroll]')];
  nextScs.forEach((el, idx) => { if (keepScroll && prevScrolls[idx] != null) el.scrollTop = prevScrolls[idx]; });
  const mainSc = root.querySelector('[data-main-scroll]') || nextScs[nextScs.length - 1];
  const jumpBottom = s.jumpAfterRender === 'bottom';
  s.jumpAfterRender = '';
  if (mainSc && jumpBottom) {
    mainSc.scrollTop = mainSc.scrollHeight;
    requestAnimationFrame(() => { mainSc.scrollTop = mainSc.scrollHeight; });
  }

  // 查看器行号锚点定位（不使用 scrollIntoView）
  if (s.viewer && s.viewer.line) {
    const vBody = root.querySelector('[data-viewer-body]');
    const hl = root.querySelector('.cl.is-hl');
    if (vBody && hl) vBody.scrollTop = Math.max(0, hl.offsetTop - vBody.offsetTop - 120);
    s.viewer.line = '';
  }

  // 焦点恢复
  if (s.focusTarget === 'composer') {
    const tas = [...root.querySelectorAll('textarea[data-role="composer-input"]')];
    const visible = tas.filter((t) => t.offsetParent !== null);
    const ta = visible[visible.length - 1] || tas[0];
    if (ta) {
      ta.focus();
      const p = s.cursorPos != null ? s.cursorPos : ta.value.length;
      try { ta.setSelectionRange(p, p); } catch (_) { /* ignore */ }
      autogrow(ta);
    }
    s.focusTarget = null;
    s.cursorPos = null;
  } else if (activeInfo && opts.restoreFocus !== false) {
    const el = root.querySelector(activeInfo.sel);
    if (el && el.offsetParent !== null) {
      el.focus();
      if (activeInfo.start != null) {
        try { el.setSelectionRange(activeInfo.start, activeInfo.end); } catch (_) { /* ignore */ }
      }
    }
  }
}

function createInstance(vp, init, cfg) {
  const s = makeState(init);
  const inst = {
    root: vp,
    s,
    data: initialData(),
    ctx: null,
    suppressClickUntil: 0,
    toastTimer: null,
    ro: null
  };
  inst.ctx = makeHelpers(inst);

  // 初次测量容器宽度决定 mobile / desktop
  const firstW = vp.clientWidth || (s.device === 'mobile' ? 390 : 1200);
  s.device = firstW < 760 ? 'mobile' : 'desktop';
  renderInstance(inst, {keepScroll: false});

  // 事件委托：点击动作
  vp.addEventListener('click', (e) => {
    if (Date.now() < inst.suppressClickUntil) { e.preventDefault(); return; }
    // 点击已滑开卡片外部时收起滑动
    vp.querySelectorAll('.swipe-wrap.is-swiped').forEach((w) => {
      if (!w.contains(e.target)) w.classList.remove('is-swiped');
    });
    const btn = e.target.closest('[data-action]');
    if (!btn || !vp.contains(btn)) return;
    if (btn.hasAttribute('disabled')) return;
    e.preventDefault();
    handleAction(inst, btn.dataset.action, btn, e);
    renderInstance(inst, {keepScroll: !s.jumpAfterRender, restoreFocus: true});
  });

  // 输入事件（实时输入不做全树重绘，防止光标丢失）
  vp.addEventListener('input', (e) => {
    const el = e.target;
    if (!el || !el.dataset) return;
    const role = el.dataset.role;
    if (role === 'composer-input') {
      s.draft = el.value;
      autogrow(el);
      const trig = detectTrigger(el);
      if (trig) s.openMenu = {type: trig.type, target: 'composer', q: trig.q, start: trig.start, end: trig.end};
      else if (s.openMenu && s.openMenu.target === 'composer') s.openMenu = null;
      refreshMenuSlots(inst);
    } else if (role === 'ns-prompt') {
      s.ns.prompt = el.value;
      autogrow(el);
      const trig = detectTrigger(el);
      if (trig) s.openMenu = {type: trig.type, target: 'ns', q: trig.q, start: trig.start, end: trig.end};
      else if (s.openMenu && s.openMenu.target === 'ns') s.openMenu = null;
      refreshMenuSlots(inst);
    } else if (role === 'search') {
      s.search = el.value;
      vp.querySelectorAll('[data-slot="session-list"]').forEach((slot) => {
        slot.innerHTML = ACTIVE_CFG.renderSessionList(s, inst.ctx);
      });
    } else if (role === 'group-name') {
      s.groupName = el.value;
    } else if (role === 'ns-workspace') {
      s.ns.workspace = el.value;
    } else if (el.dataset.askText) {
      const qid = el.dataset.askText;
      s.askDraft.text[qid] = el.value;
      s.askDraft.error = '';
      vp.querySelectorAll('.ask-err').forEach((n) => { n.textContent = ''; n.style.display = 'none'; });
    }
  });

  // 键盘交互：中文组词保护 + 桌面 Enter 发送
  vp.addEventListener('keydown', (e) => {
    const el = e.target;
    if (!el || !el.dataset) return;
    const role = el.dataset.role;
    if (role === 'composer-input') {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        handleAction(inst, 'send', el, e);
        renderInstance(inst, {restoreFocus: true});
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && s.device === 'desktop' && !s.fullscreenInput) {
        e.preventDefault();
        handleAction(inst, 'send', el, e);
        renderInstance(inst, {restoreFocus: true});
      } else if (e.key === 'Escape' && s.openMenu) {
        e.stopPropagation();
        s.openMenu = null;
        refreshMenuSlots(inst);
      }
    } else if (role === 'ns-prompt' && e.key === 'Enter' && (e.metaKey || e.ctrlKey) && s.nsFullscreen) {
      e.preventDefault();
      s.nsFullscreen = false;
      renderInstance(inst);
    }
  });

  // 左滑手势露出会话操作（兼容触屏与鼠标）
  let swipe = null;
  vp.addEventListener('pointerdown', (e) => {
    if (s.device !== 'mobile') return;
    if (e.target.closest('.swipe-actions')) return;
    const wrap = e.target.closest('.swipe-wrap');
    if (!wrap) return;
    const track = wrap.querySelector('.swipe-track') || wrap;
    swipe = {wrap, track, x: e.clientX, y: e.clientY, dx: 0, active: false};
  });
  vp.addEventListener('pointermove', (e) => {
    if (!swipe) return;
    const dx = e.clientX - swipe.x;
    const dy = e.clientY - swipe.y;
    if (!swipe.active) {
      if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        swipe.active = true;
        swipe.wrap.classList.add('is-swiping');
        swipe.track.style.transition = 'none';
      } else if (Math.abs(dy) > 10) {
        swipe = null;
        return;
      }
    }
    if (swipe && swipe.active) {
      swipe.dx = Math.max(-168, Math.min(20, dx));
      swipe.track.style.transform = `translateX(${swipe.dx}px)`;
    }
  });
  const endSwipe = () => {
    if (!swipe) return;
    if (swipe.active) {
      swipe.wrap.classList.remove('is-swiping');
      swipe.track.style.transition = '';
      swipe.track.style.transform = '';
      if (swipe.dx < -46) {
        vp.querySelectorAll('.swipe-wrap.is-swiped').forEach((w) => { if (w !== swipe.wrap) w.classList.remove('is-swiped'); });
        swipe.wrap.classList.add('is-swiped');
      } else if (swipe.dx > 24) {
        swipe.wrap.classList.remove('is-swiped');
      }
      inst.suppressClickUntil = Date.now() + 240;
    }
    swipe = null;
  };
  vp.addEventListener('pointerup', endSwipe);
  vp.addEventListener('pointercancel', endSwipe);

  // ResizeObserver：容器宽度驱动桌面/手机布局
  if (typeof ResizeObserver !== 'undefined') {
    inst.ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = entry.contentRect.width;
        if (w <= 0) continue;
        const dev = w < 760 ? 'mobile' : 'desktop';
        if (dev !== s.device) {
          s.device = dev;
          renderInstance(inst, {keepScroll: true});
        } else if (Math.abs((parseFloat(vp.style.getPropertyValue('--vp-h')) || 0) - entry.contentRect.height) > 2) {
          vp.style.setProperty('--vp-h', `${entry.contentRect.height}px`);
          vp.style.setProperty('--vp-w', `${entry.contentRect.width}px`);
        }
      }
    });
    inst.ro.observe(vp);
  }

  ALL_INSTANCES.push(inst);
  return inst;
}

function destroyInstances() {
  while (ALL_INSTANCES.length) {
    const inst = ALL_INSTANCES.pop();
    if (inst.ro) inst.ro.disconnect();
    clearTimeout(inst.toastTimer);
  }
}

const SCENE_OPTIONS = [
  ['running', '详情 · 运行中（默认）'],
  ['ask', '详情 · AskQuestion 等待提问'],
  ['list', '会话列表 / 项目总览'],
  ['new', '新建会话弹层'],
  ['settings', '会话设置弹层'],
  ['viewer-diff', '查看器 · 变更 Diff'],
  ['viewer-md', '查看器 · Markdown 预览'],
  ['viewer-term', '查看器 · 全屏终端']
];

function phoneShellHtml(label) {
  return `<div class="pv-phone-col">
    <div class="pv-phone-caption"><span>${esc(label)}</span><span>390 × 844</span></div>
    <div class="pv-phone-shell">
      <div class="pv-phone-screen">
        <div class="pv-phone-status"><span>9:41</span><span class="pv-phone-status-right"><span class="pv-phone-status-bars"><i></i><i></i><i></i><i></i></span><span class="pv-phone-batt"></span></span></div>
        <div class="pv-phone-island"></div>
        <div class="app-viewport" data-framed="1"></div>
        <div class="pv-phone-home"></div>
      </div>
    </div>
  </div>`;
}

function notesDrawerHtml(meta) {
  const swatches = (meta.swatches || []).map((sw) => `<div class="pv-swatch">
    <div class="pv-swatch-pair"><div style="background:${esc(sw.light)}"></div><div style="background:${esc(sw.dark)}"></div></div>
    <div class="pv-swatch-meta">${esc(sw.label)}</div>
  </div>`).join('');
  const highlights = (meta.highlights || []).map((h) => `<li>${esc(h)}</li>`).join('');
  const tokens = (meta.tokens || []).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('');
  return `<div class="pv-notes-mask" data-pv="close-notes"></div>
  <aside class="pv-notes" aria-label="设计说明">
    <div class="pv-notes-head"><strong>${esc(meta.name)} · 设计说明与 Token</strong><button class="pv-btn" type="button" data-pv="close-notes">关闭</button></div>
    <div class="pv-notes-body">
      <h3>设计定位</h3>
      <p class="pv-notes-desc"><strong>${esc(meta.tagline)}</strong><br>${esc(meta.desc)}</p>
      <h3>色板（左：浅色 / 右：暗黑）</h3>
      <div class="pv-swatches">${swatches}</div>
      <h3>人机交互与卡片化改进</h3>
      <ul class="pv-notes-list">${highlights}</ul>
      <h3>核心 Token 速查</h3>
      <table class="pv-token-table"><tbody>${tokens}</tbody></table>
      <h3>说明</h3>
      <p class="pv-notes-desc">本原型复用产品真实文案、参数标签与图标体系；会话与命令输出为演示数据。所有偏好设置仅作用于当前页面，用于预览主题与交互手感。</p>
    </div>
  </aside>`;
}

function mountShell(cfg, params) {
  const shell = document.getElementById('pvShell');
  const embed = params.get('embed') === '1';
  const initTheme = params.get('theme') === 'dark' ? 'dark' : 'light';
  const initScene = params.get('scene') || 'running';
  const initDevice = params.get('device') === 'phone' ? 'phone' : 'desktop';

  const state = {theme: initTheme, deviceMode: initDevice, multi: false, scene: initScene};

  function applyToExisting() {
    ALL_INSTANCES.forEach((inst) => {
      inst.s.theme = state.theme;
      renderInstance(inst, {keepScroll: true});
    });
  }

  function rebuildStage() {
    destroyInstances();
    const stage = document.getElementById('pvStage');
    if (!stage) return;
    if (state.deviceMode === 'phone') {
      if (state.multi) {
        stage.innerHTML =
          phoneShellHtml('① 一级页 · 项目与会话列表') +
          phoneShellHtml('② 二级页 · 执行流（运行中）') +
          phoneShellHtml('③ 交互 · 提问作答底部弹层');
        const scenes = ['list', 'running', 'ask'];
        stage.querySelectorAll('.app-viewport').forEach((vp, i) => {
          createInstance(vp, {theme: state.theme, device: 'mobile', scene: scenes[i]}, cfg);
        });
      } else {
        stage.innerHTML = phoneShellHtml('手机端预览 · 可直接点击交互');
        const vp = stage.querySelector('.app-viewport');
        createInstance(vp, {theme: state.theme, device: 'mobile', scene: state.scene}, cfg);
      }
    } else {
      stage.innerHTML = `<div class="pv-desk-wrap">
        <div class="pv-desk-label"><span>桌面端预览（1440px 级宽屏布局 · 自适应窗口宽度，可直接点击交互）</span><span>${state.theme === 'dark' ? '暗黑主题' : '明亮主题'}</span></div>
        <div class="pv-desk-frame"><div class="app-viewport"></div></div>
      </div>`;
      const vp = stage.querySelector('.app-viewport');
      createInstance(vp, {theme: state.theme, device: 'desktop', scene: state.scene}, cfg);
    }
    syncControls();
  }

  function syncControls() {
    if (embed) return;
    shell.querySelectorAll('[data-pv-theme]').forEach((b) => b.classList.toggle('on', b.dataset.pvTheme === state.theme));
    shell.querySelectorAll('[data-pv-device]').forEach((b) => b.classList.toggle('on', b.dataset.pvDevice === state.deviceMode));
    shell.querySelectorAll('[data-pv-multi]').forEach((b) => b.classList.toggle('on', (b.dataset.pvMulti === '1') === state.multi));
    shell.querySelectorAll('.pv-multi-only').forEach((n) => { n.style.display = state.deviceMode === 'phone' ? '' : 'none'; });
    const sel = shell.querySelector('[data-pv-scene]');
    if (sel) {
      sel.value = state.scene;
      sel.disabled = state.deviceMode === 'phone' && state.multi;
    }
  }

  const nativeNarrow = !embed && window.innerWidth < 600;
  if (nativeNarrow) {
    document.body.classList.add('pv-native-mobile');
    shell.innerHTML = `<div class="pv-native-bar">
      <button type="button" class="pv-btn" data-pv="native-theme">${initTheme === 'dark' ? '切浅色' : '切暗黑'}</button>
      <select class="pv-btn" data-pv-native-scene>${SCENE_OPTIONS.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}</select>
      <button type="button" class="pv-btn" data-pv="notes">设计说明</button>
    </div>
    <div class="pv-native-root"><div class="app-viewport"></div></div>
    ${notesDrawerHtml(cfg.meta)}`;
    const vp = shell.querySelector('.app-viewport');
    createInstance(vp, {theme: initTheme, device: 'mobile', scene: initScene}, cfg);
    shell.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-pv]');
      if (!btn) return;
      if (btn.dataset.pv === 'native-theme') {
        const inst = ALL_INSTANCES[0];
        inst.s.theme = inst.s.theme === 'dark' ? 'light' : 'dark';
        btn.textContent = inst.s.theme === 'dark' ? '切浅色' : '切暗黑';
        renderInstance(inst, {keepScroll: false});
      } else if (btn.dataset.pv === 'notes') {
        shell.querySelector('.pv-notes').classList.add('open');
        shell.querySelector('.pv-notes-mask').classList.add('open');
      } else if (btn.dataset.pv === 'close-notes') {
        shell.querySelector('.pv-notes').classList.remove('open');
        shell.querySelector('.pv-notes-mask').classList.remove('open');
      }
    });
    shell.querySelector('[data-pv-native-scene]').addEventListener('change', (e) => {
      applySceneTo(ALL_INSTANCES[0].s, e.target.value);
      renderInstance(ALL_INSTANCES[0], {keepScroll: false});
    });
    return;
  }

  if (embed) {
    document.body.classList.add('pv-embed');
    shell.innerHTML = '<div class="pv-embed-root"><div class="app-viewport"></div></div>';
    const vp = shell.querySelector('.app-viewport');
    createInstance(vp, {theme: initTheme, scene: initScene}, cfg);
    window.addEventListener('message', (e) => {
      const d = e.data || {};
      if (!d || d.type !== 'pv-set') return;
      const inst = ALL_INSTANCES[0];
      if (!inst) return;
      if (d.theme === 'dark' || d.theme === 'light') inst.s.theme = d.theme;
      if (d.scene) { applySceneTo(inst.s, d.scene); inst.s.theme = d.theme === 'dark' || d.theme === 'light' ? d.theme : inst.s.theme; }
      renderInstance(inst, {keepScroll: false});
    });
    return;
  }

  shell.innerHTML = `
    <div class="pv-topbar">
      <div class="pv-brand"><span class="pv-brand-name">${esc(cfg.meta.name)}</span><span class="pv-brand-sub">远程控制风格原型 · 非产品界面</span></div>
      <div class="pv-group"><span class="pv-group-label">主题</span><div class="pv-seg">
        <button type="button" data-pv-theme="light">浅色</button><button type="button" data-pv-theme="dark">暗黑</button>
      </div></div>
      <div class="pv-group"><span class="pv-group-label">设备</span><div class="pv-seg">
        <button type="button" data-pv-device="desktop">桌面</button><button type="button" data-pv-device="phone">手机</button>
      </div></div>
      <div class="pv-group pv-multi-only" style="display:none"><div class="pv-seg">
        <button type="button" data-pv-multi="0">单台手机</button><button type="button" data-pv-multi="1">三屏平铺</button>
      </div></div>
      <div class="pv-group"><span class="pv-group-label">场景</span><select class="pv-btn" data-pv-scene aria-label="切换演示场景">
        ${SCENE_OPTIONS.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}
      </select></div>
      <div class="pv-spacer"></div>
      ${cfg.meta.completeHref ? `<a class="pv-btn" href="${cfg.meta.completeHref}" target="_blank" rel="noopener" style="text-decoration:none;background:#eef3ff;border-color:#c9d6ff;color:#1d4ed8;font-weight:600">全页面设计全集 ↗</a>` : ''}
      <button class="pv-btn" type="button" data-pv="notes">设计说明与 Token</button>
      <button class="pv-btn" type="button" data-pv="immersive">全屏体验</button>
    </div>
    <div class="pv-stage-wrap"><div class="pv-stage" id="pvStage"></div></div>
    ${notesDrawerHtml(cfg.meta)}
    <button class="pv-exit-immersive" type="button" data-pv="exit-immersive">退出全屏体验（Esc）</button>
  `;

  shell.addEventListener('click', (e) => {
    const t = e.target.closest('[data-pv], [data-pv-theme], [data-pv-device], [data-pv-multi]');
    if (!t) return;
    if (t.dataset.pvTheme) {
      state.theme = t.dataset.pvTheme;
      applyToExisting();
      syncControls();
      return;
    }
    if (t.dataset.pvDevice) {
      if (state.deviceMode !== t.dataset.pvDevice) { state.deviceMode = t.dataset.pvDevice; rebuildStage(); }
      return;
    }
    if (t.dataset.pvMulti !== undefined) {
      const m = t.dataset.pvMulti === '1';
      if (state.multi !== m) { state.multi = m; rebuildStage(); }
      return;
    }
    const act = t.dataset.pv;
    if (act === 'notes') {
      shell.querySelector('.pv-notes').classList.add('open');
      shell.querySelector('.pv-notes-mask').classList.add('open');
    } else if (act === 'close-notes') {
      shell.querySelector('.pv-notes').classList.remove('open');
      shell.querySelector('.pv-notes-mask').classList.remove('open');
    } else if (act === 'immersive') {
      document.body.classList.add('pv-immersive');
    } else if (act === 'exit-immersive') {
      document.body.classList.remove('pv-immersive');
    }
  });

  shell.querySelector('[data-pv-scene]').addEventListener('change', (e) => {
    state.scene = e.target.value;
    applySceneTo(ALL_INSTANCES[0].s, state.scene);
    ALL_INSTANCES.forEach((inst) => { inst.s.theme = state.theme; renderInstance(inst, {keepScroll: false}); });
    syncControls();
  });

  rebuildStage();
  window.__pvShell = {state, rebuildStage, applyToExisting};
}

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  // 优先关闭拥有弹层的实例
  for (let i = ALL_INSTANCES.length - 1; i >= 0; i--) {
    const inst = ALL_INSTANCES[i];
    if (inst.root.offsetParent === null && !document.body.classList.contains('pv-embed')) continue;
    if (hasOverlayOpen(inst.s)) {
      closeTopOverlay(inst);
      renderInstance(inst, {keepScroll: true});
      return;
    }
  }
  if (document.body.classList.contains('pv-immersive')) {
    document.body.classList.remove('pv-immersive');
    return;
  }
  document.querySelectorAll('.pv-notes.open').forEach((n) => n.classList.remove('open'));
  document.querySelectorAll('.pv-notes-mask.open').forEach((n) => n.classList.remove('open'));
});

window.PV = {
  boot(cfg) {
    ACTIVE_CFG = cfg;
    window.THEME_CFG = cfg;
    mountShell(cfg, new URLSearchParams(location.search));
    window.__pv = {instances: ALL_INSTANCES, cfg};
  }
};
