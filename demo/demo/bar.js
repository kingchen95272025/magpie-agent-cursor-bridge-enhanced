// ---------------------------------------------------------------------------
// 远程控制 · 在线演示 —— 演示控制条 / 场景切换 / 登录凭据提示
// ---------------------------------------------------------------------------
// 在 execution-ui.js 之后加载：往页面顶部注入一条「在线演示」控制条，
// 提供业务场景一键切换、登录页体验、重置演示与返回演示首页。
// 同时监听登录遮罩，出现时注入演示凭据提示（一键填入）。
// ---------------------------------------------------------------------------
(function () {
  'use strict';

  const D = window.__DEMO__;
  const M = window.__DEMO_MOCK__;
  const DEMO_KEY = M ? M.KEY : '';
  const DEMO_RECOVERY = M ? M.RECOVERY : 'DEMO-2026';

  const SCENES = [
    {id: 'running', label: '运行中 · 实时执行', conversation: 'demo-nebula-running'},
    {id: 'ask', label: '等待提问 · AskQuestion', conversation: 'demo-nebula-ask'},
    {id: 'approval', label: '等待授权 · 工具审批', conversation: 'demo-nebula-approval'},
    {id: 'queue', label: '消息队列 · 待办清单', conversation: 'demo-nebula-queue'},
    {id: 'subagent', label: '子代理会话 · 返回主代理', conversation: 'demo-nebula-sub-code'},
    {id: 'multilang', label: '已完成 · 子代理树', conversation: 'demo-nebula-multilang'},
    {id: 'image', label: '图片消息 · 全屏查看', conversation: 'demo-nebula-image'},
    {id: 'failed', label: '失败会话 · 错误卡片', conversation: 'demo-nebula-failed'},
    {id: 'blog', label: '工作区 · 源代码控制', conversation: 'demo-blog-pr', open: 'source'},
    {id: 'files', label: '工作区 · 文件树与预览', conversation: 'demo-blog-pr', open: 'files'},
    {id: 'history', label: '历史会话整页', conversation: 'demo-blog-pr', open: 'history'},
    {id: 'long', label: '长会话 · 加载更早', conversation: 'demo-blog-toc'},
    {id: 'report', label: 'MySQL 报表 · MCP 工具', conversation: 'demo-board-report'},
    {id: 'voice', label: '语音对话与记录', conversation: 'demo-nebula-running', open: 'voice'},
    {id: 'home', label: '首页 · 新建会话', conversation: '', open: 'home'},
    {id: 'login', label: '登录页 · 连接密钥 / 动态密码', conversation: '', login: true}
  ];

  function getParam(name) {
    try { return new URLSearchParams(location.search).get(name) || ''; } catch { return ''; }
  }
  const SCENE = getParam('scene');

  function waitFor(check, timeout = 9000, interval = 120) {
    return new Promise((resolve) => {
      const start = Date.now();
      const tick = () => {
        let ok = false;
        try { ok = !!check(); } catch { ok = false; }
        if (ok) return resolve(true);
        if (Date.now() - start > timeout) return resolve(false);
        setTimeout(tick, interval);
      };
      tick();
    });
  }

  function sceneDef(id) {
    return SCENES.find((item) => item.id === id) || null;
  }

  function navigateScene(def) {
    if (!def) return;
    try {
      if (def.login) {
        localStorage.setItem('demo-auth', 'required');
        localStorage.removeItem('demo-login-passed');
      }
    } catch { /* ignored */ }
    const params = new URLSearchParams();
    params.set('scene', def.id);
    if (def.conversation) params.set('conversation', def.conversation);
    location.href = 'app.html?' + params.toString();
  }

  // ---- 样式注入 -------------------------------------------------------------
  function ensureStyles() {
    if (document.getElementById('demo-style')) return;
    const link = document.createElement('link');
    link.id = 'demo-style';
    link.rel = 'stylesheet';
    link.href = 'demo/demo.css';
    document.head.appendChild(link);
  }

  // ---- 演示控制条 -----------------------------------------------------------
  function buildBar() {
    if (document.getElementById('demo-bar')) return;
    const topbar = document.querySelector('.cx-topbar');
    if (!topbar) return;
    const bar = document.createElement('div');
    bar.id = 'demo-bar';
    bar.className = 'demo-bar';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', '在线演示控制条');

    const badge = document.createElement('span');
    badge.className = 'demo-bar-badge';
    badge.textContent = '在线演示';

    const label = document.createElement('span');
    label.className = 'demo-bar-label';
    label.textContent = '场景';

    const select = document.createElement('select');
    select.id = 'demo-scene-select';
    select.className = 'demo-bar-select';
    select.setAttribute('aria-label', '切换演示场景');
    for (const scene of SCENES) {
      const option = document.createElement('option');
      option.value = scene.id;
      option.textContent = scene.label;
      select.appendChild(option);
    }
    select.value = sceneDef(SCENE) ? SCENE : 'running';
    select.addEventListener('change', () => {
      navigateScene(sceneDef(select.value));
    });

    const loginBtn = document.createElement('button');
    loginBtn.type = 'button';
    loginBtn.className = 'demo-bar-btn';
    loginBtn.id = 'demo-login-btn';
    loginBtn.textContent = '登录页';
    loginBtn.title = '退出当前连接，查看登录遮罩（连接密钥 / 动态密码 / 恢复码）';
    loginBtn.addEventListener('click', () => {
      navigateScene(sceneDef('login'));
    });

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'demo-bar-btn';
    resetBtn.id = 'demo-reset-btn';
    resetBtn.textContent = '重置演示';
    resetBtn.title = '清除本机演示状态（设置、主题、会话草稿等）并回到初始场景';
    resetBtn.addEventListener('click', () => {
      try { localStorage.clear(); sessionStorage.clear(); } catch { /* ignored */ }
      location.href = 'app.html?scene=running';
    });

    const homeLink = document.createElement('a');
    homeLink.className = 'demo-bar-link';
    homeLink.href = 'index.html';
    homeLink.textContent = '演示首页';

    const note = document.createElement('span');
    note.className = 'demo-bar-note';
    note.textContent = '虚构演示数据 · 不连接任何服务器';

    bar.append(badge, label, select, loginBtn, resetBtn, homeLink, note);
    topbar.parentNode.insertBefore(bar, topbar.nextSibling);
    stickBarUnderTopbar(bar, topbar);
  }

  // 移动端顶栏 sticky（top: 0），演示条也 sticky 并紧贴在顶栏下方（高度实测，含安全区）
  function stickBarUnderTopbar(bar, topbar) {
    const sync = () => {
      if (!window.matchMedia || !window.matchMedia('(max-width: 860px)').matches) {
        bar.style.top = '';
        return;
      }
      const h = Math.round(topbar.getBoundingClientRect().height || 54);
      bar.style.top = h + 'px';
    };
    sync();
    window.addEventListener('resize', sync);
    window.addEventListener('orientationchange', sync);
    window.setTimeout(sync, 300);
  }

  // ---- 登录遮罩：演示凭据提示 ----------------------------------------------
  let gateHintTries = 0;
  function injectGateHint() {
    const gate = document.getElementById('accessGate');
    if (!gate || gate.hidden) return;
    if (gate.querySelector('.demo-gate-hint')) return;
    const card = gate.querySelector('.cx-access-card') || gate;

    const hint = document.createElement('div');
    hint.className = 'demo-gate-hint';
    hint.innerHTML = [
      '<strong>在线演示</strong> · 演示凭据：',
      '连接密钥 <code>' + DEMO_KEY + '</code>',
      '（该设备为「连接密钥 + 动态密码」双因素）<br>',
      '动态密码：任意 6 位数字（如 <code>123456</code>）· 恢复码 <code>' + DEMO_RECOVERY + '</code>'
    ].join('');

    const button = document.createElement('button');
    button.type = 'button';
    button.id = 'demo-gate-fill';
    button.textContent = '一键填入演示凭据并进入';
    button.addEventListener('click', () => {
      try {
        const keyInput = document.getElementById('accessGateInput');
        const totpInput = document.getElementById('accessGateTotpInput');
        const totpRow = document.getElementById('accessGateTotpRow');
        const tabKey = document.getElementById('accessGateTabKey');
        const tabBoth = document.getElementById('accessGateTabBoth');
        const keyVisible = keyInput && !keyInput.hidden;
        const codeVisible = totpRow && !totpRow.hidden;
        if (keyVisible && !codeVisible && tabBoth) {
          // 先切到「连接密钥 + 动态密码」模式（真实双因素设备流程）
          tabBoth.click();
        }
        window.setTimeout(() => {
          const keyNow = document.getElementById('accessGateInput');
          const totpNow = document.getElementById('accessGateTotpInput');
          const totpRowNow = document.getElementById('accessGateTotpRow');
          if (keyNow && !keyNow.hidden) {
            keyNow.value = DEMO_KEY;
            keyNow.dispatchEvent(new Event('input', {bubbles: true}));
          }
          if (totpNow && totpRowNow && !totpRowNow.hidden) {
            totpNow.value = totpNow.maxLength === 16 ? DEMO_RECOVERY : '123456';
            totpNow.dispatchEvent(new Event('input', {bubbles: true}));
          }
          const submit = document.getElementById('accessGateSubmit');
          if (submit) submit.click();
        }, 160);
      } catch (error) {
        console.error('[demo] gate fill failed', error);
      }
    });
    hint.appendChild(button);
    card.appendChild(hint);
  }

  // ---- 场景加载后的自动动作 ------------------------------------------------
  function clickSelector(selector) {
    const node = document.querySelector(selector);
    if (node) { node.click(); return true; }
    return false;
  }

  async function applyScene() {
    if (!SCENE) return;
    const def = sceneDef(SCENE);
    if (!def) return;

    if (def.login) {
      // 登录遮罩由 mock 的 401 触发；这里只负责周期性检查并注入提示
      return;
    }

    if (def.open === 'home') {
      await waitFor(() => document.querySelector('#sessionList .cx-session'));
      window.setTimeout(() => {
        if (!clickSelector('#newSessionOpen')) clickSelector('#homeOpen');
      }, 400);
      return;
    }

    if (def.open === 'source' || def.open === 'files') {
      await waitFor(() => {
        const summary = document.querySelector('#summary');
        return summary && !summary.hidden;
      });
      await waitFor(() => {
        const btn = document.getElementById('workspaceOpen');
        return btn && !btn.hidden;
      });
      window.setTimeout(() => {
        if (!clickSelector('#workspaceOpen')) return;
        waitFor(() => document.querySelectorAll('.cx-ws-hub-item').length > 0).then(() => {
          const items = Array.from(document.querySelectorAll('.cx-ws-hub-item'));
          const wanted = def.open === 'source' ? '源代码管理' : '文件';
          const target = items.find((item) => (item.textContent || '').includes(wanted));
          if (target) target.click();
        });
      }, 350);
      return;
    }

    if (def.open === 'history') {
      await waitFor(() => {
        const summary = document.querySelector('#summary');
        return summary && !summary.hidden;
      });
      window.setTimeout(() => clickSelector('#sessionHistoryOpen'), 350);
      return;
    }

    if (def.open === 'voice') {
      await waitFor(() => {
        const summary = document.querySelector('#summary');
        return summary && !summary.hidden;
      });
      window.setTimeout(() => {
        if (!clickSelector('#displaySettingsOpen')) return;
        waitFor(() => {
          const modal = document.getElementById('displaySettingsModal');
          return modal && !modal.hidden;
        }).then(() => {
          window.setTimeout(() => clickSelector('#displayVoiceRecords'), 200);
        });
      }, 350);
      return;
    }
  }

  // ---- 语音记录演示数据（仅 localStorage，用于「语音对话与记录」场景） -------
  function seedVoiceRecords() {
    try {
      const store = 'cx-voice-records-v1';
      const existing = localStorage.getItem(store);
      if (existing) {
        try {
          const parsed = JSON.parse(existing);
          if (Array.isArray(parsed) && parsed.length) return;
        } catch { /* overwrite broken value */ }
      }
      const now = Date.now();
      const records = [
        {
          id: 'demo-voice-2', startedAt: now - 42 * 60000, endedAt: now - 38 * 60000, durationMs: 214000,
          title: '订单列表分页查询优化', sessionId: 'demo-nebula-running',
          messages: [
            {role: 'user', text: '现在这个会话进行到哪一步了？', at: now - 42 * 60000 + 3000},
            {role: 'assistant', text: '正在优化订单列表的分页性能：已经定位到防抖和虚拟滚动两个瓶颈，测试全部通过，正在整理改动摘要。', at: now - 42 * 60000 + 9000},
            {role: 'user', text: '好的，完成后告诉我测试结果。', at: now - 40 * 60000 + 2000},
            {role: 'assistant', text: '没问题，完成后我会把测试结果念给你听。', at: now - 40 * 60000 + 6000}
          ]
        },
        {
          id: 'demo-voice-1', startedAt: now - 3 * 3600000, endedAt: now - 3 * 3600000 + 95000, durationMs: 95000,
          title: '博客暗色模式配色调整', sessionId: 'demo-blog-pr',
          messages: [
            {role: 'user', text: '未提交的变更有哪些？', at: now - 3 * 3600000 + 4000},
            {role: 'assistant', text: '当前分支有 1 个未提交更改：src/theme.css，增加 22 行、删除 8 行，是深色主题的配色调整。', at: now - 3 * 3600000 + 12000}
          ]
        }
      ];
      localStorage.setItem(store, JSON.stringify(records));
    } catch { /* storage is optional */ }
  }

  // ---- 启动 -----------------------------------------------------------------
  function boot() {
    // 直接打开 app.html（未指定场景）时进入默认演示场景：运行中的会话
    if (!SCENE) {
      location.replace('app.html?scene=running&conversation=demo-nebula-running');
      return;
    }
    ensureStyles();
    buildBar();
    seedVoiceRecords();
    applyScene();
    // 周期性检查登录遮罩（场景加载 / 退出连接后都可能出现）
    setInterval(injectGateHint, 350);
    injectGateHint();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
