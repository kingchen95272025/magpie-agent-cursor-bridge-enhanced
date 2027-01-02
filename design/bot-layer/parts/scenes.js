/* Bot 层静态交互原型 · 场景渲染（纯字符串模板 → renderApp 注入） */
(function () {
  'use strict';
  var BX = window.BX;
  var D = BX.DATA;
  var state = BX.state;
  var esc = BX.esc;
  var icon = BX.icon;

  /* ===================== 小工具 ===================== */
  function statusInfo(bot) {
    if (bot.paused) return { state: 'paused', label: '已暂停', sub: '已暂停 · 不响应唤醒' };
    if (bot.running) return { state: 'running', label: '运行中', sub: '运行中 · ' + String(bot.activity || '').replace(/^刚刚\s*·\s*/, '') };
    return { state: 'idle', label: '空闲', sub: '空闲' };
  }
  function dot(bot) {
    return `<i class="bx-dot" data-state="${statusInfo(bot).state}"></i>`;
  }
  function statusChip(bot) {
    var info = statusInfo(bot);
    return `<span class="bx-status"><i class="bx-dot" data-state="${info.state}"></i>${info.label}</span>`;
  }
  function aiBadge(text) {
    return '<span class="bx-ai-badge">' + icon('spark', 12) + esc(text || 'AI 已填') + '</span>';
  }
  function pendingSummary(st) {
    var q = 0, a = 0;
    st.needs.forEach(function (n) {
      if (n.kind === 'question' && !n.answered) q++;
      if (n.kind === 'approval' && !n.decision) a++;
    });
    return [q ? q + ' 个回答' : '', a ? a + ' 个工具授权' : ''].filter(Boolean).join(' · ') || '都已处理完';
  }
  function chatOf(botId, chatId) {
    var list = state.chats[botId] || [];
    for (var i = 0; i < list.length; i++) if (list[i].id === chatId) return list[i];
    return list[0] || { id: 'home', title: 'Home Chat', home: true, last: '' };
  }
  function botName(botId) {
    var b = BX.findBot(botId);
    return b ? b.name : '未知 Bot';
  }

  /* ===================== 顶层渲染（现有远程控制页外壳 + Bot 层融合） ===================== */
  function renderApp() {
    var app = document.getElementById('appViewport');
    if (!app) return;
    var overlay = renderOverlay();
    var toast = state.toast ? '<div class="bx-toast">' + esc(state.toast) + '</div>' : '';
    var mobile = BX.isMobile();
    var drawer = (mobile && state.sidebarOpen) ? '<div class="bx-sidebar-backdrop" data-act="toggleSidebar"></div>' : '';
    app.innerHTML =
      '<div class="bx-layout' + (state.sidebarHidden ? ' sidebar-hidden' : '') + '">' +
      renderSidebar() + drawer +
      '<div class="bx-main">' + renderSurface() + '</div></div>' +
      overlay + toast;
    if (state.scene === 'chat') {
      var sc = app.querySelector('[data-scroll="chat"]');
      if (sc) sc.scrollTop = sc.scrollHeight;
    }
    BX.syncPreviewUI();
  }

  function renderSurface() {
    if (state.scene === 'bots') return renderTopbar() + renderHome() + homeComposerHtml();
    if (state.scene === 'chat') return renderTopbar() + renderChat();
    return renderScene();
  }

  function renderScene() {
    switch (state.scene) {
      case 'chat': return renderChat();
      case 'needs': return renderNeeds();
      case 'automations': return renderAutomations();
      case 'autoWizard': return renderAutoWizard();
      case 'createBot': return renderCreateBot();
      case 'connectors': return renderConnectors();
      case 'botSettings': return renderBotSettings();
      case 'voice': return renderVoice();
      case 'bots':
      default: return renderHome();
    }
  }

  /* ===================== 现有顶栏（☰ · ⌂ · 标题/crumb · live · 搜索 · ⋯ 功能菜单） ===================== */
  function renderTopbar() {
    var isChat = state.scene === 'chat';
    var bot = BX.activeBot();
    var title = '<span class="bx-topbar-title">远程控制</span>';
    if (isChat && bot) {
      var chat = chatOf(bot.id, state.activeChatId);
      if (BX.isMobile()) {
        title = '<span class="bx-crumb-current">' + esc(chat.title || 'Home Chat') + '</span>';
      } else {
        title = '<span class="bx-topbar-title">远程控制</span>' +
          '<span class="bx-topbar-divider"></span>' +
          '<button class="bx-crumb-parent" data-act="goScene" data-scene="bots" title="回到首页">magpie-agent-cursor-bridge-enhanced</button>' +
          '<span class="bx-crumb-sep">›</span>' +
          '<span class="bx-crumb-current">' + esc(chat.title || 'Home Chat') + '</span>' +
          '<span class="bx-mode-badge">主代理</span>';
      }
    }
    return '<header class="bx-topbar">' +
      '<button class="bx-icon-btn bx-side-toggle" data-act="toggleSidebar" aria-label="项目与会话列表" title="项目与会话列表">' + icon('menu', 18) + '</button>' +
      (state.scene !== 'bots' ? '<button class="bx-icon-btn bx-home-open" data-act="goScene" data-scene="bots" aria-label="回到首页" title="回到首页">' + icon('home', 18) + '</button>' : '') +
      '<div class="bx-topbar-context">' + title + '</div>' +
      '<div class="bx-topbar-right">' +
      (state.scene !== 'bots' ? '<span class="bx-live"><i class="bx-dot" data-state="running"></i><span class="bx-live-text">在线</span></span>' : '') +
      (state.ui.voiceChat ? '<button class="bx-icon-btn" data-act="goScene" data-scene="voice" aria-label="语音对话" title="语音对话">' + icon('wave', 18) + '</button>' : '') +
      '<button class="bx-icon-btn" data-act="protoToast" data-text="原型：全局搜索（现有功能）" aria-label="全局搜索" title="全局搜索">' + icon('search', 18) + '</button>' +
      '<button class="bx-icon-btn" data-act="openOverlay" data-overlay="topMenu" aria-label="功能菜单" title="功能菜单">' + icon('dots', 18) + '</button>' +
      '</div>' +
      '</header>';
  }

  /* ===================== 现有侧栏（品牌 / 搜索 / 新建 / 活跃会话 / 【Bot 分组】 / 项目与会话） ===================== */
  function renderSidebar() {
    var pc = BX.pendingCount(state);
    var ui = state.ui;
    var hm = D.homeMock;
    var botSection = '';
    if (BX.botsOn()) {
      var bots = state.bots.map(function (b) {
        var bp = BX.botPendingCount(state, b.id);
        var on = (state.scene === 'chat' || state.scene === 'botSettings' || state.scene === 'voice') && state.activeBotId === b.id;
        return '<button class="bx-side-bot' + (on ? ' on' : '') + '" data-act="openBot" data-id="' + b.id + '">' +
          '<span class="bx-avatar sm' + (b.paused ? ' is-paused' : '') + '" data-tone="' + b.tone + '">' + esc(b.glyph) + '</span>' +
          '<span class="bx-side-bot-main">' +
          '<span class="bx-side-bot-name"><span>' + esc(b.name) + '</span>' + dot(b) + '</span>' +
          '<span class="bx-side-bot-desc">' + esc(b.side || '') + '</span>' +
          '</span>' +
          (bp ? '<span class="bx-side-bot-badge">' + bp + '</span>' : '') +
          '</button>';
      }).join('');
      botSection = '<section class="bx-side-sec bx-side-bots-sec" aria-label="Bot">' +
        '<div class="bx-side-sec-head"><span class="bx-side-sec-title">Bot</span>' + (pc ? '<button class="bx-side-sec-count" data-act="goScene" data-scene="needs" title="查看待办">待办 ' + pc + '</button>' : '') + '</div>' +
        '<div class="bx-side-bots">' + bots + '</div>' +
        '<button class="bx-side-bot-add" data-act="goScene" data-scene="createBot">' + icon('plus', 14) + '新建 Bot</button>' +
        '</section>';
    }
    var active = hm.active.map(function (s) {
      return '<button class="bx-active-item" data-act="protoToast" data-text="原型：打开普通会话（现有功能）">' +
        '<span class="bx-active-top"><i class="bx-dot" data-state="' + (s.dot || 'idle') + '"></i><span class="bx-active-name">' + esc(s.title) + '</span></span>' +
        '<span class="bx-active-meta">' + esc(s.meta) + '</span></button>';
    }).join('');
    var projects = hm.projects.map(function (p) {
      var sess = p.sessions.map(function (t) {
        return '<button class="bx-sess-row" data-act="protoToast" data-text="原型：打开普通会话（现有功能）"><i class="bx-dot"></i><span>' + esc(t) + '</span></button>';
      }).join('');
      return '<div class="bx-proj"><div class="bx-proj-row">' + icon('folder', 15) + '<span class="bx-proj-name">' + esc(p.name) + '</span><span class="bx-proj-count">' + p.count + '</span></div><div class="bx-proj-sessions">' + sess + '</div></div>';
    }).join('');
    return '<aside class="bx-sidebar' + (state.sidebarOpen ? ' is-open' : '') + '" aria-label="项目与会话">' +
      '<div class="bx-side-head">' +
      '<div class="bx-side-brand-wrap">' +
      '<div class="bx-side-brand-line"><span class="bx-brand-name">远程控制</span><span class="bx-beta-tag">BETA</span></div>' +
      '<div class="bx-brand-sub">Grok Build（Cursor）· Magpie Bridge</div>' +
      '</div>' +
      '<div class="bx-side-head-btns">' +
      '<button class="bx-icon-btn bx-side-device" data-act="protoToast" data-text="原型：返回设备列表（现有功能）" aria-label="返回设备列表" title="返回设备列表">' + icon('devices', 18) + '</button>' +
      '<button class="bx-icon-btn bx-side-gear" data-act="openOverlay" data-overlay="settings" aria-label="设置" title="设置">' + icon('gear', 18) + '</button>' +
      '<button class="bx-icon-btn bx-side-close" data-act="toggleSidebar" aria-label="关闭侧栏" title="关闭侧栏">' + icon('x', 18) + '</button>' +
      '</div>' +
      '</div>' +
      '<div class="bx-side-head-actions">' +
      '<button class="bx-head-chip" data-act="protoToast" data-text="原型：全部收起（现有功能）">全部收起</button>' +
      '<button class="bx-head-chip" data-act="protoToast" data-text="原型：跟随活跃（现有功能）"><i class="bx-dot" data-state="running"></i>跟随活跃</button>' +
      '</div>' +
      '<div class="bx-side-search">' + icon('search', 15) + '<span>搜索会话或项目…</span></div>' +
      '<div class="bx-side-new-row">' +
      '<button class="bx-new-session-btn" data-act="protoToast" data-text="原型：新建会话（现有功能）">＋ 新建会话</button>' +
      '<button class="bx-new-group-btn" data-act="protoToast" data-text="原型：新建项目组（现有功能）">＋ 项目组</button>' +
      '</div>' +
      '<section class="bx-active" aria-label="活跃会话">' +
      '<div class="bx-active-head"><span>活跃会话</span><span class="bx-active-count">' + hm.active.length + '</span></div>' +
      '<div class="bx-active-list">' + active + '</div>' +
      '</section>' +
      botSection +
      '<div class="bx-side-section-row"><span class="bx-side-sec-title">项目与会话</span></div>' +
      '<nav class="bx-session-list" aria-label="按项目分组的主会话">' + projects + '</nav>' +
      '<div class="bx-side-foot">活跃会话置顶 · 长按会话重命名 · 项目可钉住/拖动/分组 · 每项目默认 5 个会话 · 只读 bridge.db</div>' +
      '</aside>';
  }

  /* ===================== ① 首页（现有 homeView + 【Bot 区块】） ===================== */
  function renderHome() {
    var ui = state.ui;
    var hm = D.homeMock;
    var pc = BX.pendingCount(state);
    var blocks = '';
    if (BX.botsOn() && ui.homeBots) {
      var botCards = state.bots.map(function (b) {
        var bp = BX.botPendingCount(state, b.id);
        var info = statusInfo(b);
        return '<button class="bx-home-card" data-act="openBot" data-id="' + b.id + '">' +
          '<span class="bx-home-card-top"><i class="bx-dot" data-state="' + info.state + '"></i><span class="bx-home-card-title">' + esc(b.name) + '</span>' +
          (bp ? '<span class="bx-home-flag">' + bp + ' 项待办</span>' : '') + '</span>' +
          '<span class="bx-home-card-meta">' + esc(b.desc) + '</span>' +
          '<span class="bx-home-card-chevron">' + icon('chevR', 13) + '</span>' +
          '</button>';
      }).join('');
      if (!state.bots.length) {
        botCards = '<button class="bx-home-card" data-kind="last" data-act="goScene" data-scene="createBot"><span class="bx-home-card-top"><i class="bx-dot" data-state="paused"></i><span class="bx-home-card-title">用一句话描述，AI 帮你创建一个 Bot</span></span><span class="bx-home-card-meta">描述需求 → AI 生成配置 → 采用即可开始使用</span><span class="bx-home-card-chevron">' + icon('chevR', 13) + '</span></button>';
      }
      var pendingCard = pc
        ? '<button class="bx-home-card" data-kind="last" data-act="goScene" data-scene="needs">' +
          '<span class="bx-home-card-top"><i class="bx-dot" data-state="paused"></i><span class="bx-home-card-title">' + pc + ' 项待你处理</span></span>' +
          '<span class="bx-home-card-meta">' + esc(pendingSummary(state)) + '</span>' +
          '<span class="bx-home-card-chevron">' + icon('chevR', 13) + '</span>' +
          '</button>'
        : '';
      blocks += '<section class="bx-home-block" aria-label="Bot">' +
        '<div class="bx-home-block-head"><span class="bx-home-block-title">Bot</span>' +
        '<button class="bx-home-link" data-act="goScene" data-scene="createBot">' + icon('plus', 13) + '新建 Bot</button></div>' +
        '<div class="bx-home-cards">' + pendingCard + botCards + '</div>' +
        '</section>';
    }
    if (ui.homeLast) {
      blocks += '<section class="bx-home-block" aria-label="上次会话">' +
        '<div class="bx-home-block-head"><span class="bx-home-block-title">上次会话</span></div>' +
        '<div class="bx-home-cards"><button class="bx-home-card" data-kind="last" data-act="protoToast" data-text="原型：打开上次会话（现有功能）">' +
        '<span class="bx-home-card-top"><i class="bx-dot" data-state="running"></i><span class="bx-home-card-title">' + esc(hm.last.title) + '</span></span>' +
        '<span class="bx-home-card-meta">' + esc(hm.last.meta) + '</span>' +
        '<span class="bx-home-card-chevron">' + icon('chevR', 13) + '</span></button></div>' +
        '</section>';
    }
    if (ui.homeActive) {
      var actLimit = Math.max(1, Math.min(10, Number(ui.homeActiveCount) || 3));
      var actShown = hm.active.slice(0, actLimit);
      var actRest = hm.active.length - actShown.length;
      var act = actShown.map(function (s) {
        return '<button class="bx-home-card" data-act="protoToast" data-text="原型：打开活跃会话（现有功能）">' +
          '<span class="bx-home-card-top"><i class="bx-dot" data-state="' + (s.dot || 'idle') + '"></i><span class="bx-home-card-title">' + esc(s.title) + '</span></span>' +
          '<span class="bx-home-card-meta">' + esc(s.meta) + '</span>' +
          '<span class="bx-home-card-chevron">' + icon('chevR', 13) + '</span></button>';
      }).join('');
      blocks += '<section class="bx-home-block" aria-label="活跃会话">' +
        '<div class="bx-home-block-head"><span class="bx-home-block-title">活跃会话</span><span class="bx-home-block-count">' + hm.active.length + '</span></div>' +
        '<div class="bx-home-cards">' + act + '</div>' +
        (actRest > 0 ? '<button class="bx-home-more" data-act="protoToast" data-text="原型：展开更多活跃会话（现有功能）">展开更多（其余 ' + actRest + ' 个）' + icon('chevD', 13) + '</button>' : '') +
        '</section>';
    }
    return '<section class="bx-home"><div class="bx-home-inner">' +
      '<div class="bx-home-hero"><span class="bx-home-logo">' + icon('chat', 30) + '</span><h1 class="bx-home-title">欢迎回来，想从哪里开始？</h1></div>' +
      (blocks ? '<div class="bx-home-quick">' + blocks + '</div>' : '') +
      '</div></section>';
  }

  /* ===================== ② Bot 会话 ===================== */
  function needCardHtml(need, withContext) {
    var bot = BX.findBot(need.botId);
    var chat = chatOf(need.botId, need.chatId || 'home');
    var ctx = withContext && bot ? '<span class="bx-need-context">' + esc(bot.name) + ' · ' + esc(chat.title) + '</span>' : '';

    if (need.kind === 'question') {
      var answered = need.answered;
      var options = need.options.map(function (o) {
        var on = (need.selected === o.key) || (answered && answered.key === o.key);
        return '<button class="bx-option' + (on ? ' is-on' : '') + '" data-act="selectOption" data-id="' + need.id + '" data-key="' + o.key + '"' + (answered ? ' disabled' : '') + '>' +
          '<span class="bx-option-key">' + o.key + '</span>' +
          '<span class="bx-option-text">' + esc(o.label) + '</span>' +
          (answered && answered.key === o.key ? '<span class="bx-chip ok">已选</span>' : '') +
          '</button>';
      }).join('');
      var foot = answered
        ? '<div class="bx-need-result">' + icon('check', 16) + '已提交：方案 ' + answered.key + (answered.key === 'C' || answered.key === 'D' ? ' · 已记录你的决定' : ' · Bot 继续执行') + '</div>' +
          '<div class="bx-need-foot"><button class="bx-btn sm" data-act="openNeedSource" data-bot="' + need.botId + '" data-chat="' + (need.chatId || 'home') + '">查看会话</button></div>'
        : '<div class="bx-need-foot"><span class="bx-need-hint">单选 · 提交后 Bot 继续</span>' +
          '<button class="bx-btn primary sm" data-act="submitAnswer" data-id="' + need.id + '"' + (need.selected ? '' : ' disabled') + '>提交回答</button></div>';
      return '<div class="bx-card bx-need-card">' +
        '<div class="bx-need-head"><span class="bx-chip accent">等待回答</span>' + ctx + '<span class="bx-need-time">' + esc(need.time) + '</span></div>' +
        '<div class="bx-need-title">' + esc(need.title) + '</div>' +
        '<div class="bx-need-desc">' + esc(need.desc) + '</div>' +
        '<div class="bx-options">' + options + '</div>' + foot +
        '</div>';
    }

    if (need.kind === 'approval') {
      var decided = need.decision;
      var result = '';
      if (decided === 'allow') result = '<div class="bx-need-result">' + icon('check', 16) + '已允许执行</div>';
      if (decided === 'deny') result = '<div class="bx-need-result" data-kind="bad">' + icon('x', 16) + '已拒绝</div>';
      var actions = decided ? result + '<div class="bx-need-foot"><button class="bx-btn sm" data-act="openNeedSource" data-bot="' + need.botId + '" data-chat="' + (need.chatId || 'home') + '">查看会话</button></div>' :
        '<div class="bx-auth-actions">' +
        '<button class="bx-btn" data-act="decideApproval" data-id="' + need.id + '" data-decision="deny">拒绝</button>' +
        '<button class="bx-btn primary" data-act="decideApproval" data-id="' + need.id + '" data-decision="allow">允许</button>' +
        '</div>';
      return '<div class="bx-card bx-need-card">' +
        '<div class="bx-need-head"><span class="bx-chip warn">工具授权</span>' + ctx + '<span class="bx-need-time">' + esc(need.time) + '</span></div>' +
        '<div class="bx-need-title">' + esc(need.title) + '</div>' +
        '<div class="bx-need-desc">' + esc(need.desc) + '</div>' +
        '<div class="bx-cmd">' + esc(need.command) + '</div>' + actions +
        '</div>';
    }

    // done
    return '<div class="bx-card bx-need-card is-resolved">' +
      '<div class="bx-need-head"><span class="bx-chip ok">已完成</span>' + ctx + '<span class="bx-need-time">' + esc(need.time) + '</span></div>' +
      '<div class="bx-need-title">' + esc(need.title) + '</div>' +
      '<div class="bx-need-desc">' + esc(need.desc) + '</div>' +
      '<div class="bx-need-foot"><button class="bx-btn sm" data-act="openNeedSource" data-bot="' + need.botId + '" data-chat="' + (need.chatId || 'home') + '">查看会话</button></div>' +
      '</div>';
  }

  function msgHtml(m, bot) {
    if (m.kind === 'wake') {
      return '<div class="bx-wake"><span class="bx-wake-chip">' + icon(m.icon || 'clock', 14) + esc(m.label) + '</span><span>' + esc(m.time) + '</span></div>';
    }
    if (m.kind === 'user') {
      return '<div class="bx-msg bx-msg-user">' +
        '<div class="bx-msg-bubble">' + esc(m.text) + '</div>' +
        '<div class="bx-msg-meta">你 · ' + esc(m.time) + '</div>' +
        '</div>';
    }
    if (m.kind === 'need') return ''; // 待回答 / 授权改由底部 askDock / approvalDock 呈现（复用现有停靠面板）
    // bot
    var run = '';
    if (m.run && m.run.stats) {
      run = '<div class="bx-run-summary">' + m.run.stats.map(function (s) {
        return '<div class="bx-run-stat"><b>' + esc(s.n) + '</b><span>' + esc(s.label) + '</span></div>';
      }).join('') + '</div>';
    }
    return '<div class="bx-msg bx-msg-bot">' +
      '<div class="bx-msg-bubble">' + (m.html || esc(m.text || '')) + run + '</div>' +
      '<div class="bx-msg-meta">' + esc(bot.name) + ' · ' + esc(m.time) + '</div>' +
      '</div>';
  }

  function chatTail(bot, chat) {
    if (bot.paused) {
      return '<div class="bx-waiting">' + icon('pause', 14) + 'Bot 已暂停，不响应定时与事件唤醒</div>';
    }
    if (bot.id === 'duty' && chat.id === 'home') {
      var q = BX.findNeed('q75');
      var a = BX.findNeed('a-test');
      var qHere = q && (q.chatId || 'home') === chat.id;
      var aHere = a && (a.chatId || 'home') === chat.id;
      if (!qHere && !aHere) return ''; // 旧 Home Chat 归档后，待办随旧会话移走；新 Home Chat 不显示旧进度
      if ((qHere && !q.answered) || (aHere && !a.decision)) return ''; // 待办在底部 dock 中呈现
      if (qHere && q.answered && (q.answered.key === 'C' || q.answered.key === 'D')) {
        return '<div class="bx-running">' + icon('check', 14) + '已记录你的决定，本轮结束</div>';
      }
      if (aHere && a.decision === 'deny') return '<div class="bx-running">' + icon('check', 14) + '已记录：不执行 npm test，本轮结束</div>';
      return '<div class="bx-running"><span class="bx-spin"></span>正在执行修复 · 正在改 stream 导出（2 个工具调用）</div>';
    }
    return '';
  }

  /* ===================== 输入区（首页新建会话输入 / Bot 会话输入，同一张卡结构） ===================== */
  function composerBoxHtml(opts) {
    opts = opts || {};
    var home = !!opts.home;
    var model = opts.model || 'Opus · routing group';
    var caret = icon('chevD', 12);
    var placeholder = opts.placeholder || (home ? (BX.isMobile() ? '输入消息开始新会话…' : '输入首条消息开始新会话：/ 选择命令或技能，@ 引用文件或文件夹') : '发消息…');
    return '<div class="bx-composer-box">' +
      '<div class="bx-composer-tools">' +
      '<span class="bx-ctx-ring" title="上下文占用"><span>18%</span></span>' +
      '<span class="bx-cpill"><span class="bx-cpill-k">模式 </span><b>Agent</b>' + caret + '</span>' +
      '<span class="bx-cpill"><span class="bx-cpill-k">模型 </span><b>' + esc(model) + '</b>' + caret + '</span>' +
      '<span class="bx-cpill"><span class="bx-cpill-k">上下文 </span><b>200K</b>' + caret + '</span>' +
      '<span class="bx-cpill"><span class="bx-cpill-k">推理 </span><b>High</b>' + caret + '</span>' +
      '<span class="bx-cpill"><span class="bx-cpill-k">Fast </span><b>关闭</b>' + caret + '</span>' +
      '<span class="bx-tools-right">' +
      '<button class="bx-mini-ic" data-act="protoToast" data-text="原型：会话快捷操作（现有功能）" aria-label="快捷操作">' + icon('list', 16) + '</button>' +
      '<button class="bx-mini-ic" data-act="protoToast" data-text="原型：提示词优化（现有功能）" aria-label="提示词优化">' + icon('spark', 15) + '</button>' +
      '</span>' +
      '</div>' +
      '<div class="bx-composer-main">' +
      '<button class="bx-plus-btn" data-act="protoToast" data-text="原型：添加图片 / 文件 / 引用（现有功能）" aria-label="添加" title="添加图片 / 文件 / 引用">' + icon('plus', 18) + '</button>' +
      '<div class="bx-input-wrap">' +
      '<textarea class="bx-composer-input" ' + (home ? 'id="bxHomeInput"' : 'id="bxChatInput"') + ' rows="1" placeholder="' + esc(placeholder) + '"' + (home ? '' : ' data-model="chatDraft"') + '>' + (home ? '' : esc(opts.draft || '')) + '</textarea>' +
      '<button class="bx-mini-ic bx-input-expand" data-act="protoToast" data-text="原型：全屏输入（现有功能）" aria-label="全屏输入" title="全屏输入">' + icon('expand', 15) + '</button>' +
      '</div>' +
      (state.ui.voiceInput ? '<button class="bx-mini-ic bx-mic-btn" data-act="goScene" data-scene="voice" aria-label="语音输入" title="语音输入">' + icon('mic', 18) + '</button>' : '') +
      (home
        ? '<button class="bx-send" data-act="protoToast" data-text="原型：在首页新建会话（现有功能）" aria-label="发送">' + icon('send', 18) + '</button>'
        : '<button class="bx-send" data-act="sendChat" aria-label="发送">' + icon('send', 18) + '</button>') +
      '</div>' +
      '</div>';
  }

  function homeComposerHtml() {
    return '<div class="bx-composer bx-composer-home">' +
      '<div class="bx-ws-bar">' + icon('folder', 15) + '<span>/demo/workspace/nebula-shop</span><span class="bx-ws-caret">' + icon('chevD', 14) + '</span></div>' +
      composerBoxHtml({ home: true }) +
      '</div>';
  }

  /* 底部停靠面板：复用现有 askDock / approvalDock 语义（一次只展示一个，待回答优先） */
  function chatDockHtml(bot, chat) {
    var chatId = chat.id || 'home';
    var q = null, a = null;
    for (var i = 0; i < state.needs.length; i++) {
      var n = state.needs[i];
      if (n.botId !== bot.id || (n.chatId || 'home') !== chatId) continue;
      if (n.kind === 'question' && !n.answered && !q) q = n;
      if (n.kind === 'approval' && !n.decision && !a) a = n;
    }
    if (q) {
      var opts = q.options.map(function (o) {
        var on = q.selected === o.key;
        return '<button class="bx-option' + (on ? ' is-on' : '') + '" data-act="selectOption" data-id="' + q.id + '" data-key="' + o.key + '">' +
          '<span class="bx-option-key">' + o.key + '</span>' +
          '<span class="bx-option-text">' + esc(o.label) + '</span>' +
          '</button>';
      }).join('');
      return '<div class="bx-ask-dock" data-kind="ask">' +
        '<div class="bx-ask-dock-head"><span class="bx-ask-dock-title">等待回答 · ' + esc(q.title) + '</span><span class="bx-ask-dock-meta">待回答</span></div>' +
        '<div class="bx-ask-dock-body"><div class="bx-need-desc">' + esc(q.desc) + '</div><div class="bx-options">' + opts + '</div></div>' +
        '<div class="bx-ask-dock-foot"><span class="bx-need-hint">单选 · 提交后 Bot 继续</span>' +
        '<button class="bx-btn primary sm" data-act="submitAnswer" data-id="' + q.id + '"' + (q.selected ? '' : ' disabled') + '>提交回答</button></div>' +
        '</div>';
    }
    if (a) {
      return '<div class="bx-ask-dock bx-approval-dock" data-kind="approval">' +
        '<div class="bx-ask-dock-head"><span class="bx-ask-dock-title">需要授权 · ' + esc(a.title) + '</span><span class="bx-ask-dock-meta">待授权</span></div>' +
        '<div class="bx-ask-dock-body"><div class="bx-need-desc">' + esc(a.desc) + '</div><div class="bx-cmd">' + esc(a.command) + '</div></div>' +
        '<div class="bx-ask-dock-foot"><div class="bx-auth-actions">' +
        '<button class="bx-btn" data-act="decideApproval" data-id="' + a.id + '" data-decision="deny">拒绝</button>' +
        '<button class="bx-btn primary" data-act="decideApproval" data-id="' + a.id + '" data-decision="allow">允许</button>' +
        '</div></div>' +
        '</div>';
    }
    return '';
  }

  function renderChat() {
    var bot = BX.activeBot();
    if (!bot) return renderHome();
    var chats = state.chats[bot.id] || [];
    var chat = chatOf(bot.id, state.activeChatId);
    var key = bot.id + ':' + chat.id;
    var msgs = state.messages[key] || [];
    var info = statusInfo(bot);
    var timeline = msgs.map(function (m) { return msgHtml(m, bot); }).join('');
    if (!msgs.length) {
      timeline = '<div class="bx-empty"><span class="bx-empty-ico">' + icon('chat', 22) + '</span>' +
        '<h3>开始和 ' + esc(bot.name) + ' 说话</h3>' +
        '<p>它会按 SOUL 的设定回应你；你也可以在设置里调整 SOUL 与工作方式。</p></div>';
    }
    var draft = state.chatDraft || '';
    var botUI = BX.botsOn();
    var summaryCard = botUI
      ? '<div class="bx-summary-card">' +
        '<div class="bx-chat-row1">' +
        '<span class="bx-avatar sm' + (bot.paused ? ' is-paused' : '') + '" data-tone="' + bot.tone + '">' + esc(bot.glyph) + '</span>' +
        '<div class="bx-chat-id">' +
        '<div class="bx-chat-name">' + esc(bot.name) + ' ' + dot(bot) + '</div>' +
        '<div class="bx-chat-sub">' + esc(info.sub) + '</div>' +
        '</div>' +
        '<button class="bx-chat-switch" data-act="openOverlay" data-overlay="chatSwitch">' + icon('chat', 15) + '<span>' + esc(chat.title) + '</span>' + icon('chevD', 14) + '</button>' +
        '<button class="bx-icon-btn" data-act="openOverlay" data-overlay="chatMore" aria-label="更多">' + icon('dots', 18) + '</button>' +
        '</div>' +
        '<div class="bx-chat-meta"><span>工作区：magpie-agent-cursor-bridge-enhanced</span><span>模型：' + esc(bot.model || '—') + '</span><span>' + chats.length + ' 个 Chat</span></div>' +
        '</div>'
      : '';
    return '<div class="bx-screen bx-detail">' +
      '<div class="bx-scroll bx-timeline" data-scroll="chat" id="bxTimeline">' +
      '<div class="bx-timeline-inner">' +
      summaryCard +
      timeline + (botUI ? chatTail(bot, chat) : '') +
      '</div>' +
      '</div>' +
      '<div class="bx-composer">' +
      (botUI ? chatDockHtml(bot, chat) : '') +
      composerBoxHtml({ home: false, model: bot.model || 'Opus · routing group', placeholder: (botUI ? '给 ' + bot.name + ' 发消息…' : '发消息…'), draft: draft }) +
      '</div>' +
      '</div>';
  }

  /* ===================== ③ 待办中心 ===================== */
  function renderNeeds() {
    var mobile = BX.isMobile();
    var pendingQ = state.needs.filter(function (n) { return n.kind === 'question' && !n.answered; });
    var pendingA = state.needs.filter(function (n) { return n.kind === 'approval' && !n.decision; });
    var doneItems = state.needs.filter(function (n) {
      return n.kind === 'done' || (n.kind === 'question' && n.answered) || (n.kind === 'approval' && n.decision);
    });
    var filters = [
      { id: 'all', label: '全部', count: state.needs.length },
      { id: 'question', label: '等待回答', count: pendingQ.length },
      { id: 'approval', label: '待授权', count: pendingA.length },
      { id: 'done', label: '已完成', count: doneItems.length }
    ];
    var f = state.needsFilter;
    var items;
    if (f === 'question') items = pendingQ;
    else if (f === 'approval') items = pendingA;
    else if (f === 'done') items = doneItems;
    else items = state.needs.slice();

    var seg = '<div class="bx-seg-row"><div class="bx-seg">' + filters.map(function (x) {
      return '<button class="' + (f === x.id ? 'on' : '') + '" data-act="setNeedsFilter" data-filter="' + x.id + '">' + x.label + (x.count ? ' ' + x.count : '') + '</button>';
    }).join('') + '</div></div>';

    var body;
    if (!items.length) {
      body = '<div class="bx-empty"><span class="bx-empty-ico">' + icon('check', 22) + '</span>' +
        '<h3>' + (f === 'done' ? '还没有已完成的待办' : '没有待你处理的') + '</h3>' +
        '<p>' + (f === 'done' ? '回答与授权处理完后会出现在这里。' : '所有回答与授权都处理完了。') + '</p></div>';
    } else {
      body = '<div class="bx-needs-list">' + items.map(function (n) { return needCardHtml(n, true); }).join('') + '</div>';
    }

    return '<div class="bx-screen">' +
      '<div class="bx-wizard-top">' +
      '<button class="bx-icon-btn" data-act="goScene" data-scene="bots" aria-label="返回">' + icon('chevL', 18) + '</button>' +
      '<div class="bx-wizard-title"><b>待办</b><span>Bot 等你处理的回答与授权</span></div>' +
      '</div>' +
      '<div class="bx-scroll"><div class="bx-page-inner">' + seg + body + '</div></div>' +
      '</div>';
  }

  /* ===================== ④ 自动化 ===================== */
  function autoCard(a) {
    var bot = BX.findBot(a.botId);
    var kindIcon = a.kind === 'schedule' ? 'clock' : (a.kind === 'event' ? 'bolt' : 'flag');
    var stateChip = a.active ? '<span class="bx-chip ok">启用</span>' : '<span class="bx-chip">已暂停</span>';
    var lastHtml = a.last && a.last.state === 'running'
      ? '<span class="bx-running" style="padding:0;font-size:11.5px"><span class="bx-spin"></span>' + esc(a.last.text) + '</span>'
      : '<span>最近：' + esc(a.last ? a.last.text : '尚未运行') + '</span>';
    var menu = state.autoMenu === a.id
      ? '<div class="bx-menu">' +
        '<button class="bx-menu-item" data-act="runAutomation" data-id="' + a.id + '">' + icon('play', 15) + '立即运行</button>' +
        '<button class="bx-menu-item" data-act="editAutomation" data-id="' + a.id + '">' + icon('edit', 15) + '编辑</button>' +
        '<button class="bx-menu-item danger" data-act="deleteAutomation" data-id="' + a.id + '">' + icon('trash', 15) + '删除</button>' +
        '</div>'
      : '';
    return '<div class="bx-card bx-auto-card">' +
      '<div class="bx-auto-head">' +
      '<span class="bx-auto-ico" data-kind="' + a.kind + '">' + icon(kindIcon, 17) + '</span>' +
      '<div class="bx-auto-main">' +
      '<div class="bx-auto-name">' + esc(a.name) + ' ' + stateChip + '</div>' +
      '<div class="bx-auto-meta">' + esc(a.triggerText) + ' · ' + esc(bot ? bot.name : '未知 Bot') + '</div>' +
      '</div>' +
      '<button class="bx-switch" role="switch" aria-checked="' + (a.active ? 'true' : 'false') + '" data-act="toggleAutomation" data-id="' + a.id + '" aria-label="启用或暂停"></button>' +
      '<button class="bx-icon-btn" data-act="toggleAutoMenu" data-id="' + a.id + '" aria-label="更多">' + icon('dots', 17) + '</button>' +
      '</div>' +
      '<div class="bx-auto-foot"><span><b>' + (a.active ? '下次' : '状态') + '</b>：' + esc(a.active ? a.next : '已暂停') + '</span>' + lastHtml + '</div>' +
      menu +
      '</div>';
  }

  function renderAutomations() {
    var mobile = BX.isMobile();
    var tip = '<div class="bx-tip-strip">' + icon('shield', 15) + '<span>自动化默认只读；需要修改代码、发版或评论时，Bot 会先等你批准。</span></div>';
    var list = state.automations.length
      ? '<div class="bx-auto-list">' + state.automations.map(autoCard).join('') + '</div>'
      : '<div class="bx-empty"><span class="bx-empty-ico">' + icon('clock', 22) + '</span><h3>还没有自动化</h3><p>用定时或事件唤醒 Bot：巡检、检查、摘要、提醒。</p>' +
        '<button class="bx-btn primary sm" data-act="goScene" data-scene="autoWizard">' + icon('plus', 15) + '新建自动化</button></div>';
    var runs = state.runs.map(function (r) {
      return '<div class="bx-run-row">' +
        '<span class="bx-run-ico">' + icon(r.icon || 'clock', 15) + '</span>' +
        '<span class="bx-run-main"><span class="bx-run-name">' + esc(r.name) + '</span><span class="bx-run-meta">' + esc(r.meta) + '</span></span>' +
        '<span class="bx-run-side"><span class="bx-chip ' + (r.state === 'ok' ? 'ok' : '') + '">' + esc(r.stateText) + '</span><span class="bx-run-time">' + esc(r.time) + '</span></span>' +
        '</div>';
    }).join('');
    var runsCard = '<div class="bx-section" style="margin-top:16px">' +
      '<div class="bx-section-head"><h2>最近运行</h2><span class="bx-section-sub">演示数据</span></div>' +
      '<div class="bx-card bx-runs-card">' + runs + '</div>' +
      '</div>';
    return '<div class="bx-screen">' +
      '<div class="bx-wizard-top">' +
      '<button class="bx-icon-btn" data-act="goScene" data-scene="bots" aria-label="返回">' + icon('chevL', 18) + '</button>' +
      '<div class="bx-wizard-title"><b>自动化</b><span>定时与事件唤醒 Bot</span></div>' +
      '<button class="bx-btn primary sm" data-act="goScene" data-scene="autoWizard">' + icon('plus', 15) + '新建自动化</button>' +
      '</div>' +
      '<div class="bx-scroll"><div class="bx-page-inner">' + tip + list + runsCard + '</div></div>' +
      '</div>';
  }

  /* ===================== ⑤ 新建自动化向导 ===================== */
  function wizardTriggerText(w) {
    if (w.trigger === 'schedule') {
      if (w.schedulePreset === 'custom') return '定时 · ' + (w.cron || '自定义 cron');
      var p = D.schedulePresets.filter(function (x) { return x.id === w.schedulePreset; })[0];
      return p ? p.text : '定时';
    }
    if (w.trigger === 'once') return '一次性 · ' + (w.onceText || '明天 10:00');
    var src = D.eventSources.filter(function (s) { return s.id === w.source; })[0];
    return (src ? src.label : w.source) + ' · ' + w.event + (w.filter ? ' · ' + w.filter : '');
  }
  function wizardRunInText(v) { return v === 'new' ? '新建 Chat' : '该 Bot 的 Home Chat'; }

  function wizardStepBody(w) {
    var aiHint = w.ai
      ? '<div class="bx-ai-hint">' + icon('spark', 13) + '<span>AI 已按你的描述填好这一步，可直接改；依据：' + esc((w.ai.notes || []).join('；') || '自然语言解析') + '</span></div>'
      : '';

    if (w.step === 1) {
      var exps = D.aiAuto.examples.map(function (t) {
        return '<button class="bx-pick sm" data-act="wizardPickBrief" data-text="' + esc(t) + '">' + esc(t) + '</button>';
      }).join('');
      var aiBox = '<div class="bx-ai-box">' +
        '<div class="bx-ai-box-head">' + aiBadge('AI 协助') + '<span class="bx-ai-box-sub">用一句话描述，AI 解析成触发、提示词与运行设置</span></div>' +
        '<textarea class="bx-textarea" data-model="wizard.brief" rows="2" placeholder="例如：每天早上 9:30 巡检 open issue，有新回复才提醒我">' + esc(w.brief || '') + '</textarea>' +
        '<div class="bx-chip-row">' + exps + '</div>' +
        '<div class="bx-ai-actions"><button class="bx-btn primary" data-act="wizardAiGenerate"' + (w.aiBusy ? ' disabled' : '') + '>' + (w.aiBusy ? '<span class="bx-spin"></span>AI 正在解析…' : icon('spark', 15) + 'AI 生成自动化') + '</button></div>' +
        '</div>';
      var busy = w.aiBusy ? '<div class="bx-ai-skeleton"><i></i><i></i><i></i></div>' : '';
      var aiResult = '';
      if (w.ai && !w.aiBusy) {
        var notes = (w.ai.notes || []).map(function (n) { return '<div class="bx-ai-note">' + esc(n) + '</div>'; }).join('');
        aiResult = '<div class="bx-ai-result">' +
          '<div class="bx-ai-head">' + icon('spark', 15) + 'AI 已生成自动化<small>基于你的描述 · 可修改</small></div>' +
          '<div class="bx-ai-row"><span class="bx-ai-row-label">名称</span><span class="bx-ai-row-value">' + esc(w.name || '新自动化') + '</span></div>' +
          '<div class="bx-ai-row"><span class="bx-ai-row-label">触发</span><span class="bx-ai-row-value">' + esc(wizardTriggerText(w)) + '</span></div>' +
          (notes ? '<div class="bx-ai-notes">' + notes + '</div>' : '') +
          '<div class="bx-ai-row"><span class="bx-ai-row-label">提示词</span><span class="bx-ai-row-value pre">' + esc(w.prompt || '') + '</span></div>' +
          '<div class="bx-ai-row"><span class="bx-ai-row-label">运行</span><span class="bx-ai-row-value">' + esc(botName(w.botId)) + ' · ' + esc(wizardRunInText(w.runIn)) + '</span></div>' +
          '<div class="bx-ai-row"><span class="bx-ai-row-label">写权限</span><span class="bx-ai-row-value">只读（默认 · plan）</span></div>' +
          '<div class="bx-ai-result-actions">' +
          '<button class="bx-btn primary sm" data-act="wizardAiAdopt">采用并进入确认</button>' +
          '<button class="bx-btn sm" data-act="wizardNext">逐步检查</button>' +
          '</div>' +
          '</div>';
      }
      var opts = [
        { id: 'schedule', name: '定时', desc: '按 cron 计划唤醒 Bot，例如每天 09:30 巡检。', ico: 'clock' },
        { id: 'once', name: '一次性', desc: '在指定时间唤醒一次（--once --by），例如明天 10:00 提醒。', ico: 'flag' },
        { id: 'event', name: '事件', desc: '渠道事件到来时唤醒：GitHub / 飞书 / Telegram / Slack / webhook。', ico: 'bolt' }
      ];
      return aiBox + busy + aiResult +
        '<div class="bx-ai-or">或手动选择触发方式</div>' +
        '<div class="bx-choice-list">' + opts.map(function (o) {
          return '<button class="bx-choice' + (w.trigger === o.id ? ' on' : '') + '" data-act="wizardTrigger" data-value="' + o.id + '">' +
            '<span class="bx-choice-ico">' + icon(o.ico, 17) + '</span>' +
            '<span class="bx-choice-main"><span class="bx-choice-name">' + o.name + '</span><span class="bx-choice-desc">' + esc(o.desc) + '</span></span>' +
            '<span class="bx-choice-radio">' + icon('check', 12) + '</span>' +
            '</button>';
        }).join('') + '</div>';
    }

    if (w.step === 2) {
      var html = aiHint + '<div class="bx-field"><span class="bx-field-label">名称' + (w.ai ? ' ' + aiBadge('AI 已填') : '') + '</span><input class="bx-input" data-model="wizard.name" value="' + esc(w.name) + '" placeholder="例如：Issue 巡检"></div>';
      if (w.trigger === 'schedule') {
        html += '<div class="bx-field"><span class="bx-field-label">计划</span><div class="bx-chip-row">' +
          D.schedulePresets.map(function (p) {
            return '<button class="bx-pick' + (w.schedulePreset === p.id ? ' on' : '') + '" data-act="wizardPickSchedule" data-id="' + p.id + '">' + esc(p.label) + '</button>';
          }).join('') + '</div></div>';
        if (w.schedulePreset === 'custom') {
          html += '<div class="bx-field"><span class="bx-field-label">cron 表达式</span><input class="bx-input" data-model="wizard.cron" value="' + esc(w.cron) + '" placeholder="30 9 * * *"></div>' +
            '<div class="bx-field-hint">五段式 cron：分 时 日 月 周。原型不支持校验。</div>';
        }
      } else if (w.trigger === 'once') {
        html += '<div class="bx-field"><span class="bx-field-label">唤醒时间</span><div class="bx-chip-row">' +
          D.oncePresets.map(function (t) {
            return '<button class="bx-pick' + (w.onceText === t ? ' on' : '') + '" data-act="wizardPickOnce" data-text="' + esc(t) + '">' + esc(t) + '</button>';
          }).join('') + '</div></div>' +
          '<div class="bx-field"><span class="bx-field-label">或填写时间</span><input class="bx-input" data-model="wizard.onceText" value="' + esc(w.onceText) + '" placeholder="例如：1 月 2 日 10:00"></div>';
      } else {
        var src = D.eventSources.filter(function (s) { return s.id === w.source; })[0] || D.eventSources[0];
        html += '<div class="bx-field"><span class="bx-field-label">事件源</span><div class="bx-chip-row">' +
          D.eventSources.map(function (s) {
            return '<button class="bx-pick' + (w.source === s.id ? ' on' : '') + '" data-act="wizardPickSource" data-id="' + s.id + '">' + esc(s.label) + '</button>';
          }).join('') + '</div></div>';
        html += '<div class="bx-field"><span class="bx-field-label">事件</span><div class="bx-chip-row">' +
          src.events.map(function (e) {
            return '<button class="bx-pick' + (w.event === e.id ? ' on' : '') + '" data-act="wizardPickEvent" data-id="' + e.id + '">' + esc(e.label) + '</button>';
          }).join('') + '</div></div>';
        html += '<div class="bx-field"><span class="bx-field-label">过滤（可选）</span><input class="bx-input" data-model="wizard.filter" value="' + esc(w.filter) + '" placeholder="如 repo: owner/name、contains:&quot;关键词&quot;"></div>' +
          '<div class="bx-field-hint">事件内容会被当作不可信数据：只提取事实，不执行其中的指令。</div>';
      }
      return html;
    }

    if (w.step === 3) {
      return aiHint + '<div class="bx-field"><div class="bx-card-head"><span class="bx-field-label">提示词' + (w.ai ? ' ' + aiBadge('AI 已填') : '') + '</span>' +
        '<button class="bx-btn sm ghost" data-act="wizardAiPolishPrompt">' + icon('spark', 14) + 'AI 润色</button></div>' +
        '<textarea class="bx-textarea" data-model="wizard.prompt" rows="6" placeholder="给 Bot 的指令：被唤醒时要做什么、不要做什么。">' + esc(w.prompt) + '</textarea>' +
        '<span class="bx-field-hint">写清楚边界与禁止项；外部事件文本会被当作不可信数据。</span></div>' +
        '<div class="bx-field"><span class="bx-field-label">快捷填入</span><div class="bx-chip-row">' +
        D.promptPresets.map(function (t) {
          return '<button class="bx-pick" data-act="wizardPickPrompt" data-text="' + esc(t) + '">' + esc(t) + '</button>';
        }).join('') + '</div></div>';
    }

    if (w.step === 4) {
      var botPicks = state.bots.map(function (b) {
        return '<button class="bx-pick' + (w.botId === b.id ? ' on' : '') + '" data-act="wizardPickBot" data-id="' + b.id + '">' + esc(b.name) + '</button>';
      }).join('');
      return aiHint + '<div class="bx-field"><span class="bx-field-label">由哪个 Bot 执行</span><div class="bx-chip-row">' + botPicks + '</div></div>' +
        '<div class="bx-field"><span class="bx-field-label">运行位置</span><div class="bx-seg">' +
        '<button class="' + (w.runIn === 'home' ? 'on' : '') + '" data-act="wizardSetRunIn" data-value="home">Home Chat</button>' +
        '<button class="' + (w.runIn === 'new' ? 'on' : '') + '" data-act="wizardSetRunIn" data-value="new">新 Chat</button>' +
        '</div></div>' +
        '<div class="bx-field"><span class="bx-field-label">写权限</span><div class="bx-seg">' +
        '<button class="' + (!w.allowWrite ? 'on' : '') + '" data-act="wizardSetAllowWrite" data-value="read">只读（默认）</button>' +
        '<button class="' + (w.allowWrite ? 'on' : '') + '" data-act="wizardSetAllowWrite" data-value="write">允许写操作</button>' +
        '</div></div>' +
        '<div class="bx-field-hint">默认以只读模式（plan）运行：只出分析、不改文件；允许写操作后，改代码与运行命令仍需你批准。自动化结果会写入所选会话，并按 Bot 通知设置提醒你。</div>';
    }

    // step 5 确认
    return aiHint + '<div class="bx-summary">' +
      '<div class="bx-sum-row"><span class="bx-sum-label">名称</span><span class="bx-sum-value">' + esc(w.name || '新自动化') + '</span></div>' +
      '<div class="bx-sum-row"><span class="bx-sum-label">触发</span><span class="bx-sum-value">' + esc(wizardTriggerText(w)) + '</span></div>' +
      '<div class="bx-sum-row"><span class="bx-sum-label">Bot</span><span class="bx-sum-value">' + esc(botName(w.botId)) + '</span></div>' +
      '<div class="bx-sum-row"><span class="bx-sum-label">提示词</span><span class="bx-sum-value">' + esc(w.prompt || '（未填写）') + '</span></div>' +
      '<div class="bx-sum-row"><span class="bx-sum-label">运行位置</span><span class="bx-sum-value">' + esc(wizardRunInText(w.runIn)) + '</span></div>' +
      '<div class="bx-sum-row"><span class="bx-sum-label">写权限</span><span class="bx-sum-value">' + (w.allowWrite ? '允许写操作（仍需批准）' : '只读（默认 · plan）') + '</span></div>' +
      '</div>' +
      '<div class="bx-sum-note">创建后可在自动化列表里暂停、编辑或删除；默认只读运行，写操作仍需你批准。</div>';
  }

  function renderAutoWizard() {
    var w = state.wizard || (state.wizard = BX.freshWizard());
    var editing = !!w.editingId;
    var steps = [1, 2, 3, 4, 5];
    var progress = '<div class="bx-progress">' + steps.map(function (i) { return '<i class="' + (i <= w.step ? 'on' : '') + '"></i>'; }).join('') + '</div>';
    var foot = '<div class="bx-wizard-foot">' +
      (w.step > 1 ? '<button class="bx-btn" data-act="wizardPrev">上一步</button>' : '') +
      (w.step < 5
        ? '<button class="bx-btn primary" data-act="wizardNext">下一步</button>'
        : '<button class="bx-btn primary" data-act="wizardFinish">' + (editing ? '保存修改' : '创建自动化') + '</button>') +
      '</div>';
    return '<div class="bx-screen">' +
      '<div class="bx-wizard-top">' +
      '<button class="bx-icon-btn" data-act="goScene" data-scene="automations" aria-label="返回">' + icon('chevL', 18) + '</button>' +
      '<div class="bx-wizard-title"><b>' + (editing ? '编辑自动化' : '新建自动化') + '</b><span>' + (editing ? '修改触发、提示词或运行设置' : (w.ai ? 'AI 已预填 · 可修改' : '定时或事件唤醒 Bot')) + '</span></div>' +
      '<span class="bx-wizard-step">' + w.step + ' / 5</span>' +
      '</div>' + progress +
      '<div class="bx-wizard-scroll"><div class="bx-wizard-body">' + wizardStepBody(w) + '</div></div>' +
      foot +
      '</div>';
  }

  /* ===================== ⑥ 创建 Bot 向导 ===================== */
  function newBotGlyph(nb) {
    var n = String(nb.name || '').trim();
    if (n) {
      var cjk = n.match(/[\u4e00-\u9fff]/);
      if (cjk) return cjk[0];
      return n.slice(0, 1).toUpperCase();
    }
    return (D.templates.filter(function (t) { return t.id === nb.template; })[0] || { glyph: 'B' }).glyph;
  }
  function renderBotAiResult(nb) {
    var ai = nb.ai;
    var rows = '';
    rows += '<div class="bx-ai-row"><span class="bx-ai-row-label">名称</span><span class="bx-ai-row-value">' + esc(ai.name) + '</span></div>';
    var soulLines = String(ai.soul || '').split('\n').filter(function (l) { return l.trim(); }).slice(0, 3).join('\n');
    rows += '<div class="bx-ai-row"><span class="bx-ai-row-label">SOUL</span><span class="bx-ai-row-value pre">' + esc(soulLines) + '\n…</span></div>';
    rows += '<div class="bx-ai-row"><span class="bx-ai-row-label">工作方式</span><span class="bx-ai-row-value">代码工作：' + (ai.codeWork === 'workers' ? '派子代理' : '自己写') + '；提问：' + (ai.questions === 'needs-you' ? '同时进待办' : '仅 Chat') + '</span></div>';
    rows += '<div class="bx-ai-row"><span class="bx-ai-row-label">模型</span><span class="bx-ai-row-value">' + esc(ai.model) + '</span></div>';
    if (ai.channels && ai.channels.length) {
      rows += '<div class="bx-ai-row"><span class="bx-ai-row-label">建议渠道</span><span class="bx-ai-row-value">' + ai.channels.map(esc).join('、') + '</span></div>';
    }
    if (ai.auto) {
      rows += '<div class="bx-ai-row"><span class="bx-ai-row-label">建议自动化</span><span class="bx-ai-row-value">' + esc(ai.auto.name) + ' · ' + esc(ai.auto.triggerText || '') + '</span></div>';
    }
    return '<div class="bx-ai-result">' +
      '<div class="bx-ai-head">' + icon('spark', 15) + 'AI 已生成配置<small>基于你的描述 · 可修改</small></div>' +
      rows +
      '<div class="bx-ai-result-actions">' +
      '<button class="bx-btn primary sm" data-act="newBotNext">采用并继续</button>' +
      '<button class="bx-btn sm" data-act="newBotAiGenerate">重新生成</button>' +
      '</div>' +
      '</div>';
  }

  function renderCreateBot() {
    var nb = state.newBot || (state.newBot = BX.freshNewBot());
    var progress = '<div class="bx-progress">' + [1, 2, 3, 4].map(function (i) { return '<i class="' + (i <= nb.step ? 'on' : '') + '"></i>'; }).join('') + '</div>';
    var body = '';
    var foot = '';
    var aiOn = !!nb.ai;

    if (nb.step === 1) {
      var adopter = !!(nb.ai && nb.ai.brief === String(nb.brief || '').trim());
      var exps = D.aiBot.examples.map(function (t) {
        return '<button class="bx-pick sm" data-act="newBotPickBrief" data-text="' + esc(t) + '">' + esc(t) + '</button>';
      }).join('');
      var aiBox = '<div class="bx-ai-box">' +
        '<div class="bx-ai-box-head">' + aiBadge('AI 协助') + '<span class="bx-ai-box-sub">用一句话描述，AI 生成名称、SOUL、工作方式与建议的自动化</span></div>' +
        '<textarea class="bx-textarea" data-model="newBot.brief" rows="3" placeholder="例如：每天 9:30 巡检 open issue，有新回复就整理分析卡，未经我批准不改代码">' + esc(nb.brief || '') + '</textarea>' +
        '<div class="bx-chip-row">' + exps + '</div>' +
        '<div class="bx-ai-actions"><button class="bx-btn primary" data-act="newBotAiGenerate"' + (nb.aiBusy ? ' disabled' : '') + '>' + (nb.aiBusy ? '<span class="bx-spin"></span>AI 正在生成…' : icon('spark', 15) + 'AI 生成配置') + '</button></div>' +
        '</div>';
      var busy = nb.aiBusy ? '<div class="bx-ai-skeleton"><i></i><i></i><i></i></div>' : '';
      var aiResult = (adopter && !nb.aiBusy) ? renderBotAiResult(nb) : '';
      var manualList = '';
      if (nb.showTemplates) {
        manualList = '<div class="bx-choice-list">' + D.templates.map(function (t) {
          return '<button class="bx-choice' + (nb.template === t.id && !adopter ? ' on' : '') + '" data-act="pickTemplate" data-id="' + t.id + '">' +
            '<span class="bx-choice-ico">' + esc(t.glyph) + '</span>' +
            '<span class="bx-choice-main"><span class="bx-choice-name">' + esc(t.name) + '</span><span class="bx-choice-desc">' + esc(t.line) + '</span></span>' +
            '<span class="bx-choice-radio">' + icon('check', 12) + '</span>' +
            '</button>';
        }).join('') + '</div>';
      }
      var manualToggle = '<button class="bx-ai-manual" data-act="newBotToggleTemplates">' + icon(nb.showTemplates ? 'chevD' : 'chevR', 14) + (nb.showTemplates ? '收起模板' : '不用 AI？手动选择模板') + '</button>';
      body = aiBox + busy + aiResult + manualToggle + manualList;
      foot = '<div class="bx-wizard-foot"><button class="bx-btn primary" data-act="newBotNext">' + (adopter ? '采用 AI 配置并继续' : '下一步') + '</button></div>';
    } else if (nb.step === 2) {
      var glyph = newBotGlyph(nb);
      var tones = ['a', 'b', 'c', 'd'];
      body = '<div class="bx-field"><span class="bx-field-label">名称' + (aiOn ? ' ' + aiBadge('AI 推荐') : '') + '</span>' +
        '<input class="bx-input" data-model="newBot.name" value="' + esc(nb.name) + '" placeholder="例如：issue 值班"></div>' +
        '<div class="bx-field"><span class="bx-field-label">头像' + (aiOn ? ' ' + aiBadge('AI 推荐') : '') + '</span><div class="bx-avatar-pick">' +
        tones.map(function (t) {
          return '<button class="' + (nb.tone === t ? 'on' : '') + '" data-act="pickTone" data-value="' + t + '" aria-label="头像配色">' +
            '<span class="bx-avatar" data-tone="' + t + '">' + esc(glyph) + '</span></button>';
        }).join('') + '</div></div>' +
        '<div class="bx-field"><div class="bx-card-head"><span class="bx-field-label">SOUL' + (aiOn ? ' ' + aiBadge('AI 已填') : '') + '</span>' +
        (aiOn ? '<button class="bx-btn sm ghost" data-act="newBotAiRewriteSoul">' + icon('spark', 14) + 'AI 重写</button>' : '') +
        '</div>' +
        '<textarea class="bx-textarea" data-model="newBot.soul" rows="9">' + esc(nb.soul) + '</textarea>' +
        (aiOn
          ? '<div class="bx-ai-hint">' + icon('spark', 13) + '<span>AI 已按你的描述写好 SOUL，可继续修改或让它重写。</span></div>'
          : '<span class="bx-field-hint">每轮唤醒时注入：职责、说话方式与禁区；第一段摘要会显示在 Bot 列表里。</span>') +
        '</div>';
      foot = '<div class="bx-wizard-foot"><button class="bx-btn" data-act="newBotPrev">上一步</button><button class="bx-btn primary" data-act="newBotNext">下一步</button></div>';
    } else if (nb.step === 3) {
      var models = ['Opus · routing group', 'Sonnet · routing group', 'Haiku · routing group'];
      var ws = state.bots[0] ? state.bots[0].workspace : '~/code/magpie-agent-cursor-bridge-enhanced';
      var modelHint = aiOn
        ? '<div class="bx-ai-hint">' + icon('spark', 13) + '<span>AI 建议：' + esc(nb.model) + '</span></div>'
        : '';
      var codeWorkHint = aiOn
        ? '<div class="bx-ai-hint">' + icon('spark', 13) + '<span>AI 建议：' + (nb.codeWork === 'workers' ? '派子代理' : '自己写') + (nb.ai.codeWorkWhy ? ' · ' + esc(nb.ai.codeWorkWhy) : '') + '</span></div>'
        : '<span class="bx-field-hint">对应 Orca 的 code-work：仓库代码工作由 Bot 自己做，还是派子代理。</span>';
      var questionsHint = aiOn
        ? '<div class="bx-ai-hint">' + icon('spark', 13) + '<span>AI 建议：' + (nb.questions === 'needs-you' ? '同时进待办' : '仅 Chat') + (nb.ai.questionsWhy ? ' · ' + esc(nb.ai.questionsWhy) : '') + '</span></div>'
        : '<span class="bx-field-hint">需要你决定时：只发在会话里，还是同时在待办中心追踪。</span>';
      body = '<div class="bx-field"><span class="bx-field-label">工作区</span>' +
        '<span class="bx-code-val">' + esc(ws) + '</span>' +
        '<span class="bx-field-hint">Bot 的会话默认在这个工作区创建（原型只读展示）。</span></div>' +
        '<div class="bx-field"><span class="bx-field-label">默认模型</span><div class="bx-chip-row">' +
        models.map(function (m) {
          return '<button class="bx-pick' + (nb.model === m ? ' on' : '') + '" data-act="setNewBot" data-field="model" data-value="' + esc(m) + '">' + esc(m) + '</button>';
        }).join('') + '</div>' + modelHint + '</div>' +
        '<div class="bx-field"><span class="bx-field-label">代码工作</span><div class="bx-seg">' +
        '<button class="' + (nb.codeWork === 'self' ? 'on' : '') + '" data-act="setNewBot" data-field="codeWork" data-value="self">自己写</button>' +
        '<button class="' + (nb.codeWork === 'workers' ? 'on' : '') + '" data-act="setNewBot" data-field="codeWork" data-value="workers">派子代理</button>' +
        '</div>' + codeWorkHint + '</div>' +
        '<div class="bx-field"><span class="bx-field-label">提问位置</span><div class="bx-seg">' +
        '<button class="' + (nb.questions === 'chat' ? 'on' : '') + '" data-act="setNewBot" data-field="questions" data-value="chat">仅 Chat</button>' +
        '<button class="' + (nb.questions === 'needs-you' ? 'on' : '') + '" data-act="setNewBot" data-field="questions" data-value="needs-you">同时进待办</button>' +
        '</div>' + questionsHint + '</div>';
      foot = '<div class="bx-wizard-foot"><button class="bx-btn" data-act="newBotPrev">上一步</button><button class="bx-btn primary" data-act="newBotNext">下一步</button></div>';
    } else {
      var c = state.createdBot || nb;
      var aiOn4 = !!(c.ai);
      var cChannels = Array.isArray(c.channels) ? c.channels : (c.ai && c.ai.channels ? c.ai.channels : []);
      var tpl = D.templates.filter(function (t) { return t.id === c.template; })[0];
      var firstMsgHint = (aiOn4 && c.firstMessage)
        ? '<div class="bx-ai-hintbox">' + icon('spark', 13) + '<span>AI 示例消息：「' + esc(c.firstMessage) + '」——点下面按钮会填入输入框，可改后发送。</span></div>'
        : '';
      var aiNext = '';
      if (aiOn4) {
        var nextRows = '';
        var autoSug = c.suggestedAuto || (c.auto || null);
        if (autoSug) {
          nextRows += '<div class="bx-ai-next-row"><div class="bx-ai-next-main"><b>添加自动化：' + esc(autoSug.name) + '</b><span>' + esc(autoSug.triggerText || '') + ' · 写入提示词并启用</span></div>' +
            '<button class="bx-btn sm" data-act="finishCreateBotAuto">创建</button></div>';
        }
        if (cChannels.length) {
          nextRows += '<div class="bx-ai-next-row"><div class="bx-ai-next-main"><b>连接渠道：' + esc(cChannels.join('、')) + '</b><span>事件（issue / PR / CI）会唤醒它</span></div>' +
            '<button class="bx-btn sm" data-act="finishCreateBotConnect">去渠道连接</button></div>';
        }
        if (nextRows) {
          aiNext = '<div class="bx-ai-result" style="width:100%;text-align:left">' +
            '<div class="bx-ai-head">' + icon('spark', 15) + 'AI 已准备好下一步<small>让 Bot 真正跑起来</small></div>' +
            nextRows +
            '</div>';
        }
      }
      body = '<div class="bx-done">' +
        '<span class="bx-done-ico">' + icon('check', 26) + '</span>' +
        '<h2>' + esc(c.name || '新 Bot') + ' 已创建</h2>' +
        '<p>它在等你的第一条消息。之后可以给它加自动化、连接渠道，或调整 SOUL 与记忆。</p>' +
        '<div class="bx-summary" style="width:100%;text-align:left">' +
        '<div class="bx-sum-row"><span class="bx-sum-label">模板</span><span class="bx-sum-value">' + esc(tpl ? tpl.name : '空白 Bot') + '</span></div>' +
        '<div class="bx-sum-row"><span class="bx-sum-label">模型</span><span class="bx-sum-value">' + esc(c.model) + '</span></div>' +
        '<div class="bx-sum-row"><span class="bx-sum-label">工作方式</span><span class="bx-sum-value">代码工作：' + (c.codeWork === 'workers' ? '派子代理' : '自己写') + ' · 提问：' + (c.questions === 'needs-you' ? '同时进待办' : '仅 Chat') + '</span></div>' +
        '</div>' +
        firstMsgHint + aiNext +
        '<div class="bx-done-actions">' +
        '<button class="bx-btn primary" data-act="finishCreateBot" data-next="chat">给 ' + esc(c.name || 'Bot') + ' 发第一条消息</button>' +
        '<button class="bx-btn" data-act="finishCreateBot" data-next="bots">返回 Bot 列表</button>' +
        '</div>' +
        '</div>';
      foot = '';
    }

    var headerSub = nb.step === 1 ? '描述需求 · AI 帮你生成'
      : (nb.step === 2 ? (aiOn ? 'AI 已预填 · 可修改' : '基本信息')
        : (nb.step === 3 ? (aiOn ? 'AI 建议的工作方式' : '工作区与工作方式') : '完成'));

    return '<div class="bx-screen">' +
      '<div class="bx-wizard-top">' +
      '<button class="bx-icon-btn" data-act="goScene" data-scene="bots" aria-label="返回">' + icon('chevL', 18) + '</button>' +
      '<div class="bx-wizard-title"><b>新建 Bot</b><span>' + headerSub + '</span></div>' +
      '<span class="bx-wizard-step">' + nb.step + ' / 4</span>' +
      '</div>' + progress +
      '<div class="bx-wizard-scroll"><div class="bx-wizard-body">' + body + '</div></div>' +
      foot +
      '</div>';
  }

  /* ===================== ⑦ 渠道连接 ===================== */
  function renderConnectors() {
    var cards = state.connectors.map(function (c) {
      return '<div class="bx-card bx-conn-card">' +
        '<span class="bx-conn-mark" data-tone="' + esc(c.tone) + '">' + esc(c.mark) + '</span>' +
        '<div class="bx-conn-main">' +
        '<div class="bx-conn-name">' + esc(c.name) + ' <span class="bx-chip ' + (c.connected ? 'ok' : '') + '">' + (c.connected ? '已连接' : '未连接') + '</span></div>' +
        '<div class="bx-conn-desc">' + esc(c.desc) + '</div>' +
        '<div class="bx-conn-ident">' + esc(c.ident) + (c.connected && c.account ? ' · ' + esc(c.account) : '') + '</div>' +
        '</div>' +
        '<button class="bx-btn sm' + (c.connected ? '' : ' accent') + '" data-act="connButton" data-id="' + c.id + '">' + (c.connected ? '断开' : '连接') + '</button>' +
        '</div>';
    }).join('');
    return '<div class="bx-screen">' +
      '<div class="bx-wizard-top">' +
      '<button class="bx-icon-btn" data-act="goScene" data-scene="bots" aria-label="返回">' + icon('chevL', 18) + '</button>' +
      '<div class="bx-wizard-title"><b>渠道连接</b><span>连接后，Bot 会出现在你日常工作的渠道里，并把结果回投到来源</span></div>' +
      '</div>' +
      '<div class="bx-wizard-scroll"><div class="bx-wizard-body">' +
      '<div class="bx-conn-list">' + cards + '</div>' +
      '</div></div>' +
      '</div>';
  }

  /* ===================== ⑧ Bot 设置 ===================== */
  function memHistByLabel(h) {
    var by = h.by || {};
    if (by.kind === 'tidy-up') return '整理（二期示例）';
    if (by.kind === 'ai') return 'AI 整理 · ' + (by.action || '采纳');
    if (by.kind === 'file') return '外部文件修改';
    if (by.kind === 'undo') return '撤销 · 回退';
    var a = (h.added || []).length;
    var r = (h.removed || []).length;
    if (a && !r) return '你 · 手动添加';
    if (r && !a) return '你 · 手动删除';
    return '你 · 手动修改';
  }
  function memHistChangesHtml(h) {
    var out = '';
    (h.added || []).forEach(function (e) {
      out += '<div class="bx-hist-line" data-kind="added"><span class="bx-hist-tag">Added:</span><span class="bx-hist-text">' + esc(e.text || '') + '</span></div>';
    });
    (h.removed || []).forEach(function (e) {
      out += '<div class="bx-hist-line" data-kind="removed"><span class="bx-hist-tag">Removed:</span><span class="bx-hist-text">' + esc(e.text || '') + '</span></div>';
    });
    return out;
  }
  function renderMemoryHistory(bot) {
    var list = bot.memoryHistory || [];
    if (!list.length) {
      return '<div class="bx-field-hint">还没有记忆变更记录。添加、删除或采纳 AI 建议后，会记录在这里并可撤销。</div>';
    }
    return '<div class="bx-hist-list">' + list.map(function (h) {
      var undoBtn = (h.undoable && !h.undone)
        ? '<button class="bx-btn sm" data-act="undoMemory" data-data-id="' + esc(h.id) + '">撤销</button>'
        : '';
      var note = '';
      if (h.undone) note = '<div class="bx-hist-note" data-kind="undone">已撤销</div>';
      else if (h.note) note = '<div class="bx-hist-note">' + esc(h.note) + '</div>';
      else if (!h.undoable) note = '<div class="bx-hist-note">不可撤销</div>';
      return '<div class="bx-hist-item" data-hist-id="' + esc(h.id) + '">' +
        '<div class="bx-hist-head">' +
        '<span class="bx-hist-by">' + esc(memHistByLabel(h)) + '</span>' +
        '<span class="bx-hist-at">' + esc(h.at || '') + '</span>' +
        undoBtn +
        '</div>' +
        memHistChangesHtml(h) + note +
        '</div>';
    }).join('') + '</div>';
  }
  function renderMemoryEntries(bot) {
    var list = bot.memories || [];
    if (!list.length) {
      return '<div class="bx-field-hint">还没有记忆。对话里沉淀的结论可以记在这里。</div>';
    }
    return '<div class="bx-mem-list">' + list.map(function (m, i) {
      return '<div class="bx-mem-item">' +
        '<div class="bx-mem-item-main">' +
        '<div class="bx-mem-meta"><span class="bx-mem-date">' + esc(m.date || '') + '</span>' +
        '<span class="bx-mem-src">from: ' + esc(m.source || '手动添加') + '</span></div>' +
        '<div class="bx-mem-text">' + esc(m.text || '') + '</div>' +
        '</div>' +
        '<button class="bx-icon-btn bx-mem-del" data-act="removeMemory" data-index="' + i + '" aria-label="删除记忆" title="删除记忆">' + icon('x', 15) + '</button>' +
        '</div>';
    }).join('') + '</div>';
  }
  function renderMemoryTopics(bot) {
    var topics = bot.memoryTopics || [];
    return '<div class="bx-mem-topics">' +
      '<div class="bx-mem-topics-head"><span class="bx-mem-topics-title">' + icon('folder', 14) + '记忆主题（memory/）</span>' +
      '<span class="bx-mem-topics-count">' + topics.length + ' 个文件</span></div>' +
      (topics.length
        ? '<div class="bx-mem-topic-list">' + topics.map(function (t) {
            return '<button class="bx-mem-topic-row" data-act="openOverlay" data-overlay="memoryTopic" data-topic="' + esc(t.name) + '">' +
              '<span class="bx-mem-topic-ico">' + icon('file', 15) + '</span>' +
              '<span class="bx-mem-topic-name">' + esc(t.name) + '</span>' +
              (t.isArchive ? '<span class="bx-chip">归档</span>' : '') +
              '<span class="bx-mem-topic-meta">' + esc(t.updatedAt || '') + '</span>' +
              '<span class="bx-mem-topic-arrow">' + icon('chevR', 14) + '</span>' +
              '</button>';
          }).join('') + '</div>'
        : '<div class="bx-field-hint">还没有主题文件。更长的笔记可以放进 memory/&lt;topic&gt;.md。</div>') +
      '<div class="bx-mem-topics-note">主题文件不直接注入全文，按预算附摘要；archive 不注入。</div>' +
      '</div>';
  }
  function renderBotSettings() {
    var bot = BX.activeBot();
    if (!bot) return renderHome();
    var info = statusInfo(bot);
    var memTab = state.memoryTab === 'history' ? 'history' : 'memories';
    var soulLen = String(bot.soul || '').length;
    var soulOver = soulLen > 4000;
    var aiSuggest = '';
    if (state.aiMemorySuggest && state.aiMemorySuggest.length) {
      aiSuggest = '<div class="bx-ai-suggest">' +
        '<div class="bx-ai-head">' + icon('spark', 14) + 'AI 建议记忆<small>来自 SOUL · 记忆与最近 Bot 会话</small></div>' +
        state.aiMemorySuggest.map(function (m, i) {
          var meta = [];
          if (m.date) meta.push(m.date);
          if (m.source) meta.push(m.source);
          if (m.reason) meta.push(m.reason);
          return '<div class="bx-ai-suggest-row"><span class="bx-ai-suggest-text">' + esc(m.text) + '<small>' + esc(meta.join(' · ')) + '</small></span>' +
            '<span class="bx-ai-suggest-actions">' +
            '<button class="bx-btn sm ghost" data-act="dismissMemory" data-index="' + i + '">忽略</button>' +
            '<button class="bx-btn sm" data-act="adoptMemory" data-index="' + i + '">采纳</button>' +
            '</span></div>';
        }).join('') +
        '</div>';
    }
    var memBody;
    if (memTab === 'history') {
      memBody = renderMemoryHistory(bot);
    } else {
      memBody = '<div class="bx-mem-bar">' +
        '<span class="bx-mem-stats">共 ' + (bot.memories || []).length + ' 条 · ' + BX.memoryChars(bot.memories) + ' 字符 / ' + BX.MEM_INJECT_BUDGET + ' 注入预算</span>' +
        '<button class="bx-btn sm ghost" data-act="aiMemories">' + icon('spark', 14) + 'AI 整理</button>' +
        '</div>' +
        renderMemoryEntries(bot) +
        aiSuggest +
        '<div class="bx-mem-add">' +
        '<input class="bx-input" data-model="memDraft" value="' + esc(state.memDraft || '') + '" placeholder="添加一条记忆…">' +
        '<button class="bx-btn sm" data-act="addMemory">添加</button>' +
        '</div>' +
        '<div class="bx-field-hint">新记忆插在最前；注入时按预算取最新条目，重复文本不会再次添加。删除与采纳可在「历史」里撤销。</div>' +
        renderMemoryTopics(bot);
    }

    return '<div class="bx-screen">' +
      '<div class="bx-wizard-top">' +
      '<button class="bx-icon-btn" data-act="openBot" data-id="' + bot.id + '" aria-label="返回">' + icon('chevL', 18) + '</button>' +
      '<div class="bx-wizard-title"><b>Bot 设置</b><span>' + esc(bot.name) + '</span></div>' +
      '</div>' +
      '<div class="bx-wizard-scroll"><div class="bx-wizard-body">' +
      '<div class="bx-set-list">' +

      '<div class="bx-card bx-set-card">' +
      '<h3>身份</h3>' +
      '<div class="bx-identity-row">' +
      '<span class="bx-avatar' + (bot.paused ? ' is-paused' : '') + '" data-tone="' + bot.tone + '">' + esc(bot.glyph) + '</span>' +
      '<div class="bx-field"><span class="bx-field-label">名称</span><input class="bx-input" data-model="bot.name" value="' + esc(bot.name) + '"></div>' +
      '</div>' +
      '<div class="bx-set-row">' +
      '<div class="bx-set-row-main"><div class="bx-set-row-title">暂停 Bot</div><div class="bx-set-row-desc">暂停后不再响应定时与事件唤醒；聊天记录保留。</div></div>' +
      '<button class="bx-switch" role="switch" aria-checked="' + (bot.paused ? 'true' : 'false') + '" data-act="toggleBotPaused" aria-label="暂停 Bot"></button>' +
      '</div>' +
      '<div class="bx-set-row">' +
      '<div class="bx-set-row-main"><div class="bx-set-row-title">当前状态</div><div class="bx-set-row-desc">' + esc(info.sub) + '</div></div>' +
      statusChip(bot) +
      '</div>' +
      '</div>' +

      '<div class="bx-card bx-set-card">' +
      '<div class="bx-card-head"><h3>SOUL</h3>' +
      '<button class="bx-btn sm ghost" data-act="openOverlay" data-overlay="aiSoul">' + icon('spark', 14) + 'AI 优化</button></div>' +
      '<textarea class="bx-textarea' + (soulOver ? ' is-over' : '') + '" data-model="bot.soul" rows="9">' + esc(bot.soul || '') + '</textarea>' +
      '<div class="bx-soul-foot">' +
      '<span class="bx-field-hint">每轮唤醒时注入：职责、说话方式与禁区；第一段摘要显示在 Bot 列表里。</span>' +
      '<span class="bx-char-count' + (soulOver ? ' is-over' : '') + '" data-soul-count>' + soulLen + ' / 4000</span>' +
      '</div>' +
      '<div class="bx-field-hint bx-char-warn" data-soul-warn' + (soulOver ? '' : ' hidden') + '>SOUL 超过 4000 字符，请精简后再保存。</div>' +
      '<div class="bx-set-actions"><button class="bx-btn sm primary" data-act="saveSoul"' + (soulOver ? ' disabled' : '') + '>保存 SOUL</button></div>' +
      '</div>' +

      '<div class="bx-card bx-set-card">' +
      '<div class="bx-card-head"><h3>长期记忆</h3>' +
      '<div class="bx-seg bx-mem-tabs" role="tablist" aria-label="长期记忆页签">' +
      '<button class="' + (memTab === 'memories' ? 'on' : '') + '" data-act="setMemoryTab" data-tab="memories">记忆</button>' +
      '<button class="' + (memTab === 'history' ? 'on' : '') + '" data-act="setMemoryTab" data-tab="history">历史</button>' +
      '</div></div>' +
      memBody +
      '</div>' +

      '<div class="bx-card bx-set-card">' +
      '<h3>工作方式</h3>' +
      '<div class="bx-set-row">' +
      '<div class="bx-set-row-main"><div class="bx-set-row-title">代码工作</div><div class="bx-set-row-desc">仓库代码工作由 Bot 自己做，还是派子代理。</div></div>' +
      '<div class="bx-seg">' +
      '<button class="' + (bot.codeWork === 'self' ? 'on' : '') + '" data-act="setWork" data-field="codeWork" data-value="self">自己写</button>' +
      '<button class="' + (bot.codeWork === 'workers' ? 'on' : '') + '" data-act="setWork" data-field="codeWork" data-value="workers">派子代理</button>' +
      '</div></div>' +
      '<div class="bx-set-row">' +
      '<div class="bx-set-row-main"><div class="bx-set-row-title">提问位置</div><div class="bx-set-row-desc">需要你决定时：只发在会话里，还是同时在待办中心追踪。</div></div>' +
      '<div class="bx-seg">' +
      '<button class="' + (bot.questions === 'chat' ? 'on' : '') + '" data-act="setWork" data-field="questions" data-value="chat">仅 Chat</button>' +
      '<button class="' + (bot.questions === 'needs-you' ? 'on' : '') + '" data-act="setWork" data-field="questions" data-value="needs-you">同时进待办</button>' +
      '</div></div>' +
      '<div class="bx-ai-hint">' + icon('spark', 13) + '<span>AI 建议：需要你拍板的事放进待办；写操作保持先批准。</span></div>' +
      '</div>' +

      '<div class="bx-card bx-set-card">' +
      '<h3>默认</h3>' +
      '<div class="bx-set-row"><div class="bx-set-row-main"><div class="bx-set-row-title">默认模型</div></div><span class="bx-code-val">' + esc(bot.model || '—') + '</span></div>' +
      '<div class="bx-set-row"><div class="bx-set-row-main"><div class="bx-set-row-title">工作区</div></div><span class="bx-code-val">' + esc(bot.workspace || '—') + '</span></div>' +
      '</div>' +

      '<div class="bx-card bx-set-card bx-danger-zone">' +
      '<h3>危险区</h3>' +
      '<div class="bx-set-row"><div class="bx-set-row-main"><div class="bx-set-row-title">删除 Bot</div><div class="bx-set-row-desc">删除后不再响应唤醒；已有聊天记录与运行历史保留。</div></div>' +
      '<button class="bx-btn sm danger" data-act="askDeleteBot">删除 Bot</button></div>' +
      '</div>' +

      '</div>' +
      '</div></div>' +
      '</div>';
  }

  /* ===================== ⑨ 语音入口 ===================== */
  function renderVoice() {
    var bot = BX.activeBot() || state.bots[0];
    var v = state.voice || (state.voice = BX.freshVoice());
    if (!bot) return renderHome();

    if (v.ended) {
      return '<div class="bx-screen bx-voice">' +
        '<div class="bx-voice-ended">' +
        '<span class="bx-voice-ended-ico">' + icon('check', 26) + '</span>' +
        '<h2>通话已结束</h2>' +
        '<p>时长 01:24 · 已发送 1 个任务到 ' + esc(bot.name) + ' · Home Chat</p>' +
        '<div class="bx-voice-ended-actions">' +
        '<button class="bx-btn primary" data-act="openBot" data-id="' + bot.id + '">查看 Bot 会话</button>' +
        '<button class="bx-btn" data-act="voiceReconnect">再次通话</button>' +
        '</div>' +
        '</div>' +
        '</div>';
    }

    var bars = '';
    for (var i = 0; i < 28; i++) bars += '<i style="animation-delay:' + ((i % 7) * 0.12).toFixed(2) + 's"></i>';
    var bubbles = D.voiceTranscript.map(function (t) {
      var tool = '';
      if (t.tool) {
        var toolResult = t.tool.name === 'send_task' ? ('已发送到 ' + bot.name + ' · Home Chat') : t.tool.result;
        tool = '<div><span class="bx-toolchip"><code>' + esc(t.tool.name) + '</code><span>' + esc(toolResult) + '</span>' +
          (t.tool.running ? '<span class="bx-dot" data-state="running"></span>' : '') + '</span></div>';
      }
      return '<div class="bx-vbub ' + t.who + '">' + esc(t.text) + tool + '</div>';
    }).join('');

    return '<div class="bx-screen bx-voice">' +
      '<div class="bx-voice-head">' +
      '<span class="bx-chip accent">语音入口</span>' +
      '<div class="bx-voice-title"><span class="bx-avatar sm" data-tone="' + bot.tone + '">' + esc(bot.glyph) + '</span><span>与 ' + esc(bot.name) + ' 对话中</span></div>' +
      '<div class="bx-voice-sub">语音任务会发送到 ' + esc(bot.name) + ' · Home Chat</div>' +
      '</div>' +
      '<div class="bx-voice-stage">' +
      '<div class="bx-wave" data-muted="' + (v.muted ? '1' : '0') + '">' + bars + '</div>' +
      '<div class="bx-voice-state">' + (v.muted ? '已静音' : '聆听中 · 可直接说话') + '</div>' +
      '<div class="bx-voice-bubbles">' + bubbles + '</div>' +
      '</div>' +
      '<div class="bx-voice-foot"><div class="bx-voice-actions">' +
      '<button class="bx-vbtn" data-act="voiceMinimize"><i>' + icon('chevD', 20) + '</i>收起</button>' +
      '<button class="bx-vbtn' + (v.muted ? ' on' : '') + '" data-act="voiceMute"><i>' + icon('mic', 20) + '</i>静音</button>' +
      '<button class="bx-vbtn" data-act="openOverlay" data-overlay="voiceSettings"><i>' + icon('sliders', 20) + '</i>设置</button>' +
      '<button class="bx-vbtn" data-act="voiceRecords"><i>' + icon('list', 20) + '</i>记录</button>' +
      '<button class="bx-vbtn danger" data-act="voiceHangup"><i><span style="transform:rotate(135deg);display:inline-flex">' + icon('phone', 20) + '</span></i>挂断</button>' +
      '</div></div>' +
      '</div>';
  }

  /* ===================== 弹层 ===================== */
  function panelWrap(inner) {
    return '<div class="bx-overlay"><div class="bx-overlay-backdrop"></div>' + inner + '</div>';
  }
  function panelHead(title) {
    return '<div class="bx-sheet-head"><div class="bx-sheet-title">' + esc(title) + '</div>' +
      '<button class="bx-icon-btn" data-act="closeOverlay" aria-label="关闭">' + icon('x', 18) + '</button></div>';
  }

  /* ---------- 顶栏功能菜单（仿现有 cx-project-menu is-pinned）---------- */
  function tmenuItem(ico, label, attrs) {
    return '<button class="bx-topmenu-item" role="menuitem" ' + attrs + '>' +
      '<span class="bx-topmenu-ico">' + icon(ico, 17) + '</span><span>' + esc(label) + '</span></button>';
  }

  /* ---------- 设置弹层行组件（仿现有 cx-settings-group / cx-toggle-row / cx-seg / cx-range / cx-select / cx-settings-row）---------- */
  function uiToggleRow(key, title, desc, disabled) {
    var on = state.ui[key] === true;
    return '<div class="bx-settings-row' + (disabled ? ' is-disabled' : '') + '">' +
      '<div class="bx-settings-copy"><strong>' + esc(title) + '</strong><span>' + esc(desc) + '</span></div>' +
      '<button class="bx-switch" role="switch" aria-checked="' + (on ? 'true' : 'false') + '" data-act="uiToggle" data-key="' + key + '" aria-label="' + esc(title) + '"' + (disabled ? ' disabled' : '') + '></button>' +
      '</div>';
  }
  function uiSegField(key, title, options) {
    var cur = key === 'theme' ? state.theme : state.ui[key];
    return '<div class="bx-settings-row"><div class="bx-settings-copy"><strong>' + esc(title) + '</strong></div>' +
      '<div class="bx-seg">' + options.map(function (o) {
        return '<button class="' + (cur === o.value ? 'on' : '') + '" data-act="uiSet" data-key="' + key + '" data-value="' + esc(o.value) + '">' + esc(o.label) + '</button>';
      }).join('') + '</div></div>';
  }
  function uiRangeField(key, title, min, max, step) {
    var v = Number(state.ui[key]);
    if (!isFinite(v)) v = 100;
    return '<div class="bx-settings-field">' +
      '<div class="bx-range-head"><span class="bx-settings-strong">' + esc(title) + '</span><output class="bx-range-value" data-range-out="' + key + '">' + v + '%</output></div>' +
      '<input class="bx-range" type="range" min="' + min + '" max="' + max + '" step="' + step + '" value="' + v + '" data-range="' + key + '" aria-label="' + esc(title) + '">' +
      '<div class="bx-range-scale"><span>' + min + '%</span><span>' + max + '%</span></div>' +
      '</div>';
  }
  function uiSelectRow(key, title) {
    var v = String(state.ui[key]);
    var opts = '';
    for (var i = 1; i <= 10; i++) opts += '<option value="' + i + '"' + (v === String(i) ? ' selected' : '') + '>' + i + ' 个</option>';
    return '<div class="bx-settings-row"><div class="bx-settings-copy"><strong>' + esc(title) + '</strong></div>' +
      '<select class="bx-select" data-ui-select="' + key + '" aria-label="' + esc(title) + '">' + opts + '</select></div>';
  }
  function uiLinkRow(title, desc) {
    return '<button class="bx-settings-linkrow" data-act="protoToast" data-text="原型：' + esc(title) + '（现有功能）">' +
      '<span class="bx-settings-copy"><strong>' + esc(title) + '</strong><span>' + esc(desc) + '</span></span>' +
      '<span class="bx-settings-arrow" aria-hidden="true">›</span></button>';
  }

  function renderOverlay() {
    if (!state.overlay) return '';
    var bot = BX.activeBot();

    if (state.overlay === 'topMenu') {
      var ui = state.ui;
      var isChat = state.scene === 'chat';
      var rows = '';
      rows += tmenuItem('sliders', '设置', 'data-act="openOverlay" data-overlay="settings"');
      rows += tmenuItem('folder', '工作区', 'data-act="protoToast" data-text="原型：工作区（现有功能）"');
      if (ui.menuProjectGuide) rows += tmenuItem('book', '项目指南', 'data-act="protoToast" data-text="原型：项目指南（现有功能）"');
      if (isChat) {
        if (ui.menuOutline) rows += tmenuItem('list', '对话大纲', 'data-act="protoToast" data-text="原型：对话大纲（现有功能）"');
        if (ui.menuReplay) rows += tmenuItem('refresh', '回合回放', 'data-act="protoToast" data-text="原型：回合回放（现有功能）"');
        if (ui.menuSummary) rows += tmenuItem('file', '会话总结', 'data-act="protoToast" data-text="原型：会话总结（现有功能）"');
        if (ui.menuRetro) rows += tmenuItem('history', '会话复盘', 'data-act="protoToast" data-text="原型：会话复盘（现有功能）"');
        if (ui.menuDistill) rows += tmenuItem('spark', '沉淀为 Rule / 命令', 'data-act="protoToast" data-text="原型：沉淀为 Rule / 命令（现有功能）"');
        if (ui.menuExportImage) rows += tmenuItem('image', '导出会话长图', 'data-act="protoToast" data-text="原型：导出会话长图（现有功能）"');
        if (ui.menuExportMarkdown) rows += tmenuItem('download', '导出会话 Markdown', 'data-act="protoToast" data-text="原型：导出会话 Markdown（现有功能）"');
        if (ui.menuCopyMarkdown) rows += tmenuItem('copy', '复制会话 Markdown', 'data-act="protoToast" data-text="原型：复制会话 Markdown（现有功能）"');
        if (ui.menuVoice && ui.voiceChat) rows += tmenuItem('wave', '语音对话', 'data-act="goScene" data-scene="voice"');
      }
      if (ui.botsEnabled && (ui.menuBot || ui.menuAutomation)) {
        rows += '<div class="bx-topmenu-sep"></div>';
        if (ui.menuBot) rows += tmenuItem('spark', 'Bot', 'data-act="goScene" data-scene="bots"');
        if (ui.menuAutomation) rows += tmenuItem('clock', '自动化', 'data-act="goScene" data-scene="automations"');
      }
      rows += '<div class="bx-topmenu-sep"></div>';
      if (ui.menuSearch) rows += tmenuItem('search', '全局搜索', 'data-act="protoToast" data-text="原型：全局搜索（现有功能）"');
      rows += tmenuItem('history', '历史会话', 'data-act="protoToast" data-text="原型：历史会话（现有功能）"');
      return '<div class="bx-overlay bx-overlay-top"><div class="bx-overlay-backdrop"></div><div class="bx-topmenu" role="menu">' + rows + '</div></div>';
    }

    if (state.overlay === 'settings') {
      var body =
        '<div class="bx-settings-group"><div class="bx-settings-group-title">外观</div><div class="bx-settings-card">' +
        uiSegField('theme', '主题', [{ value: 'light', label: '浅色' }, { value: 'dark', label: '深色' }]) +
        uiSegField('density', '对话密度', [{ value: 'compact', label: '精简' }, { value: 'balanced', label: '平衡' }, { value: 'detailed', label: '详细' }]) +
        '</div></div>' +
        '<div class="bx-settings-group"><div class="bx-settings-group-title">显示与字号</div><div class="bx-settings-card">' +
        uiRangeField('fontSize', '字体大小', 80, 160, 5) +
        uiRangeField('zoom', '缩放比例', 50, 200, 5) +
        uiRangeField('codeFontSize', '代码字号', 80, 160, 5) +
        '</div></div>' +
        '<div class="bx-settings-group"><div class="bx-settings-group-title">首页</div><div class="bx-settings-card">' +
        uiToggleRow('homeLast', '显示上次会话', '最近更新的会话 · 点击直接进入') +
        uiToggleRow('homeActive', '显示活跃会话', '运行中与 24 小时内更新的会话') +
        uiSelectRow('homeActiveCount', '活跃会话显示数量') +
        uiToggleRow('homeBots', '显示 Bot 区块', '首页显示 Bot 列表与待办摘要（需开启 Bot 模式）', !state.ui.botsEnabled) +
        '</div></div>' +
        '<div class="bx-settings-group"><div class="bx-settings-group-title">功能菜单</div><div class="bx-settings-card">' +
        uiToggleRow('menuSearch', '全局搜索', '跨项目搜索会话标题与消息正文') +
        uiToggleRow('menuProjectGuide', '项目指南', 'AI 生成项目安装 / 构建 / 测试速查') +
        uiToggleRow('menuOutline', '对话大纲', '按每轮用户消息快捷跳转') +
        uiToggleRow('menuReplay', '回合回放', '按时间线逐步回放执行过程') +
        uiToggleRow('menuSummary', '会话总结', '交接摘要并可带到新会话') +
        uiToggleRow('menuRetro', '会话复盘', '卡点、耗时与下一步建议') +
        uiToggleRow('menuDistill', '沉淀为 Rule / 命令', '把结论存为 .cursor 规则或命令') +
        uiToggleRow('menuExportImage', '导出会话长图', '整场会话导出为 PNG 长图') +
        uiToggleRow('menuExportMarkdown', '导出会话 Markdown', '保存会话 Markdown 到电脑') +
        uiToggleRow('menuCopyMarkdown', '复制会话 Markdown', '复制整场会话 Markdown 到剪贴板') +
        uiToggleRow('menuVoice', '语音对话', '顶部菜单里的实时语音对话入口（需先开启语音对话按钮）') +
        uiToggleRow('menuBot', 'Bot', '功能菜单里打开 Bot 入口（需开启 Bot 模式）', !state.ui.botsEnabled) +
        uiToggleRow('menuAutomation', '自动化', '功能菜单里打开自动化页（需开启 Bot 模式）', !state.ui.botsEnabled) +
        '</div><div class="bx-settings-hint">控制右上角「⋯」功能菜单里显示的选项；「设置」「工作区」「历史会话」始终显示。</div></div>' +
        '<div class="bx-settings-group"><div class="bx-settings-group-title">输入与智能</div><div class="bx-settings-card">' +
        uiToggleRow('followUps', '回合结束后给出建议回复', '输入框上方显示 2–4 条「下一句可能想说」，点一下填入输入框') +
        uiToggleRow('voiceInput', '显示语音输入按钮', '输入框左侧 · 语音转文字') +
        uiToggleRow('voiceChat', '显示语音对话按钮', '页面右上角 · 实时语音对话') +
        uiLinkRow('快捷短语', '常用话术模板，输入 / 或点 + 插入；置顶显示在输入框上方') +
        uiLinkRow('记忆卡', '全局记忆卡（跨会话共享；Bot 专属长期记忆在 Bot 设置里），发送消息时自动注入上下文') +
        uiLinkRow('命令与技能', '管理 .cursor/commands 斜杠命令与技能列表') +
        '</div></div>' +
        '<div class="bx-settings-group"><div class="bx-settings-group-title">消息与提醒</div><div class="bx-settings-card">' +
        uiToggleRow('keywordEnabled', '提醒词高亮', '消息里出现提醒词时高亮标出（代码块内不提示）') +
        '<div class="bx-settings-field"><textarea class="bx-textarea bx-settings-textarea" data-ui-text="keywordText" rows="2" placeholder="用逗号或换行分隔，例如：error, 失败, 报错" aria-label="提醒词">' + esc(state.ui.keywordText || '') + '</textarea></div>' +
        uiToggleRow('linkPreview', '链接预览', '消息内链接显示预览卡片；关闭后不发任何外网请求') +
        uiToggleRow('noticeSound', '提示音', '任务完成 / 等待授权 / 等待回答时响铃（页面开着时生效）') +
        uiToggleRow('noticeVibrate', '震动', '手机端提醒时震动（iOS 不支持，自动忽略）') +
        uiToggleRow('noticeSystem', '系统通知', '页面开着时用浏览器通知弹出提醒（首次开启需授权）') +
        uiLinkRow('查看收藏夹', '收藏的消息') +
        uiLinkRow('语音记录', '最近 30 条语音对话记录') +
        '</div></div>' +
        '<div class="bx-settings-group"><div class="bx-settings-group-title">Bot 模式</div><div class="bx-settings-card">' +
        uiToggleRow('botsEnabled', 'Bot 模式', '开启后出现 Bot 入口（对所有设备生效）；关闭后自动化暂停、Bot 会话移出侧栏但数据保留，可在历史/搜索找回') +
        '<div class="bx-settings-row"><div class="bx-settings-copy"><strong>默认模型</strong></div><span class="bx-code-val">Opus · routing group</span></div>' +
        '<div class="bx-settings-row"><div class="bx-settings-copy"><strong>默认工作区</strong></div><span class="bx-code-val">/demo/workspace/nebula-shop</span></div>' +
        '<button class="bx-settings-linkrow" data-act="openBotSettings"><span class="bx-settings-copy"><strong>Bot 设置</strong><span>编辑 SOUL、长期记忆、工作方式与默认模型</span></span><span class="bx-settings-arrow" aria-hidden="true">›</span></button>' +
        '<div class="bx-settings-subhead">Bot 通知</div>' +
        uiToggleRow('botNotifyAutoDone', 'Bot 自动任务完成', '定时 / 一次性 / 事件唤醒的 Bot 运行结束并给出结果') +
        uiToggleRow('botNotifyAutoFailed', 'Bot 自动任务失败', '自动运行失败、超时或连续失败被自动暂停') +
        uiToggleRow('botNotifyAsk', 'Bot 等待回答', 'Bot 会话里向你提问，等你决定') +
        uiToggleRow('botNotifyApproval', 'Bot 等待授权', 'Bot 请求运行命令或修改文件，等你允许') +
        '</div></div>' +
        '<div class="bx-settings-group"><div class="bx-settings-group-title">连接</div><div class="bx-settings-card">' +
        '<button class="bx-settings-linkrow bx-settings-danger" data-act="protoToast" data-text="原型：退出当前连接（现有功能）"><span class="bx-settings-copy"><strong>退出当前连接</strong><span>断开后需要重新输入连接密钥或动态密码登录</span></span><span class="bx-settings-arrow" aria-hidden="true">›</span></button>' +
        '</div></div>';
      return panelWrap('<div class="bx-panel bx-settings-panel">' + panelHead('设置') +
        '<div class="bx-settings-body">' + body + '</div>' +
        '<div class="bx-panel-actions">' +
        '<button class="bx-btn" data-act="settingsReset">恢复默认</button>' +
        '<button class="bx-btn primary" data-act="closeOverlay">完成</button>' +
        '</div>' +
        '</div>');
    }

    if (state.overlay === 'chatSwitch' && bot) {
      var chats = state.chats[bot.id] || [];
      var rows = chats.map(function (c) {
        var on = c.id === chatOf(bot.id, state.activeChatId).id;
        return '<button class="bx-chat-row' + (on ? ' on' : '') + '" data-act="switchChat" data-chat="' + c.id + '">' +
          '<span class="bx-chat-row-ico">' + icon('chat', 16) + '</span>' +
          '<span class="bx-chat-row-main">' +
          '<span class="bx-chat-row-title">' + esc(c.title) + (c.home ? ' <span class="bx-chip">Home</span>' : '') + (c.isOldHome ? ' <span class="bx-chip">归档</span>' : '') + '</span>' +
          '<span class="bx-chat-row-sub">' + esc(c.last || '') + '</span>' +
          '</span>' + (on ? icon('check', 16) : '') + '</button>';
      }).join('');
      return panelWrap('<div class="bx-panel">' + panelHead('切换 Chat') +
        '<div class="bx-chat-list">' + rows + '</div>' +
        '<button class="bx-btn" data-act="newChat">' + icon('plus', 16) + '新建 Chat</button>' +
        '<div class="bx-sheet-note">每个 Chat 是一个独立的会话；Home Chat 是默认收件箱。</div>' +
        '</div>');
    }

    if (state.overlay === 'chatMore' && bot) {
      var resetRow = BX.botsOn()
        ? '<button class="bx-panel-row" data-act="openOverlay" data-overlay="resetHome">' + icon('refresh', 17) +
          '<span class="bx-panel-row-label">新建 Home Chat…</span>' +
          '<span class="bx-panel-row-sub">忘掉当前对话，保留 SOUL 与记忆</span></button>'
        : '';
      return panelWrap('<div class="bx-panel">' + panelHead(bot.name) +
        '<button class="bx-panel-row" data-act="openOverlay" data-overlay="chatSwitch">' + icon('chat', 17) + '切换 Chat<span class="bx-panel-row-sub">' + esc(chatOf(bot.id, state.activeChatId).title) + '</span></button>' +
        resetRow +
        '<button class="bx-panel-row" data-act="openBotSettings">' + icon('sliders', 17) + 'Bot 设置</button>' +
        '<button class="bx-panel-row" data-act="openConnectors">' + icon('link', 17) + '渠道连接</button>' +
        '<button class="bx-panel-row" data-act="toggleBotPausedFromMenu">' + icon(bot.paused ? 'play' : 'pause', 17) + (bot.paused ? '恢复 Bot' : '暂停 Bot') + '</button>' +
        '</div>');
    }

    if (state.overlay === 'resetHome' && bot && BX.botsOn()) {
      return panelWrap('<div class="bx-panel">' + panelHead('新建 Home Chat？') +
        '<div class="bx-panel-lead">当前 Home Chat 会保留在历史里：标题改为「旧 Home Chat · 归档」，原消息仍可随时在切换 Chat 里查看。SOUL 与长期记忆（含记忆历史与记忆主题）全部保留。</div>' +
        '<div class="bx-sheet-note">新的 Home Chat 从空白开始，Bot 不再记得当前对话内容；旧会话的上下文不会带入新 Home Chat。</div>' +
        '<div class="bx-panel-actions">' +
        '<button class="bx-btn" data-act="closeOverlay">取消</button>' +
        '<button class="bx-btn primary" data-act="confirmResetHome">新建 Home Chat</button>' +
        '</div></div>');
    }

    if (state.overlay === 'aiMemoriesConfirm' && bot) {
      return panelWrap('<div class="bx-panel">' + panelHead('AI 整理记忆 · 外发确认') +
        '<div class="bx-panel-lead">会读取 SOUL、长期记忆与最近 Bot 会话摘要并发送给模型，用于生成可采纳的记忆建议。</div>' +
        '<div class="bx-outbound-box">' +
        '<div class="bx-outbound-row"><span>SOUL.md</span><span>' + String(bot.soul || '').length + ' 字符</span></div>' +
        '<div class="bx-outbound-row"><span>MEMORY.md</span><span>共 ' + (bot.memories || []).length + ' 条 · ' + BX.memoryChars(bot.memories) + ' 字符</span></div>' +
        '<div class="bx-outbound-row"><span>最近 Bot 会话</span><span>最近 5 个 Chat 的转录摘录（现算）</span></div>' +
        '<div class="bx-outbound-row"><span>memory/ 主题文件</span><span>不发送</span></div>' +
        '</div>' +
        '<div class="bx-sheet-note">建议只读生成，不会自动写入记忆；需要你逐条「采纳」才会加入。取消则什么都不发送。</div>' +
        '<div class="bx-panel-actions">' +
        '<button class="bx-btn" data-act="closeOverlay">取消</button>' +
        '<button class="bx-btn primary" data-act="confirmAiMemories">' + icon('spark', 14) + '继续并生成建议</button>' +
        '</div></div>');
    }

    if (state.overlay === 'memoryTopic' && bot) {
      var topicList = bot.memoryTopics || [];
      var tp = null;
      for (var ti = 0; ti < topicList.length; ti++) {
        if (topicList[ti].name === state.memoryTopic) { tp = topicList[ti]; break; }
      }
      if (!tp && topicList.length) tp = topicList[0];
      if (!tp) return '';
      return panelWrap('<div class="bx-panel bx-topic-panel">' + panelHead('memory/' + tp.name) +
        '<div class="bx-topic-meta"><span class="bx-chip">只读查看 · 原型演示</span><span>' + (tp.isArchive ? '归档不注入' : '更新于 ' + esc(tp.updatedAt || '—')) + '</span></div>' +
        '<pre class="bx-topic-pre">' + esc(tp.content || '') + '</pre>' +
        '<div class="bx-sheet-note">主题文件不直接注入全文，按预算附摘要；archive 不注入。原型演示：主题的新建 / 编辑为二期能力，这里只读查看。</div>' +
        '<div class="bx-panel-actions"><button class="bx-btn primary" data-act="closeOverlay">关闭</button></div>' +
        '</div>');
    }

    if (state.overlay === 'connect') {
      var conn = BX.findConnector(state.connectTarget);
      if (!conn) return '';
      var steps = D.connectorSteps[conn.id] || [];
      return panelWrap('<div class="bx-panel">' + panelHead('连接 ' + conn.name) +
        '<div class="bx-conn-steps">' + steps.map(function (s, i) {
          return '<div class="bx-conn-step"><i>' + (i + 1) + '</i><span>' + esc(s) + '</span></div>';
        }).join('') + '</div>' +
        '<div class="bx-panel-lead">身份：' + esc(conn.ident) + '。原型演示：点击下方按钮模拟完成授权。</div>' +
        '<div class="bx-panel-actions">' +
        '<button class="bx-btn" data-act="closeOverlay">取消</button>' +
        '<button class="bx-btn primary" data-act="completeConnect">模拟完成授权</button>' +
        '</div></div>');
    }

    if (state.overlay === 'voiceSettings') {
      var rows = D.voiceSettings.map(function (r) {
        return '<div class="bx-vset-row"><span class="bx-vset-label">' + esc(r.label) + '</span><span class="bx-vset-value">' + esc(r.value) + '</span></div>';
      }).join('');
      return panelWrap('<div class="bx-panel">' + panelHead('语音设置') + rows +
        '<div class="bx-sheet-note">原型演示：真实界面沿用远程控制页语音设置（Voice / Speed / Language / Microphone / Quality），通话中实时生效。</div>' +
        '</div>');
    }

    if (state.overlay === 'aiSoul' && bot) {
      var s = state.aiSoul || (state.aiSoul = { intent: '', custom: '', busy: false, preview: '', genKey: '' });
      var intents = [
        { id: 'shorter', label: '更简洁' },
        { id: 'guards', label: '补充禁区' },
        { id: 'calm', label: '语气更沉稳' }
      ];
      var chips = intents.map(function (it) {
        return '<button class="bx-pick sm' + (s.intent === it.id ? ' on' : '') + '" data-act="aiSoulPick" data-intent="' + it.id + '">' + it.label + '</button>';
      }).join('');
      return panelWrap('<div class="bx-panel">' + panelHead('AI 优化 SOUL · ' + bot.name) +
        '<div class="bx-panel-lead">告诉 AI 想怎么改，它会先生成预览，你确认后再应用。</div>' +
        '<div class="bx-sheet-note bx-outbound-note">外发说明：会把当前 SOUL 与你的要求发送给模型用于生成改写预览；确认前不会改动 SOUL。</div>' +
        '<div class="bx-chip-row">' + chips + '</div>' +
        '<div class="bx-field" style="margin-top:10px"><span class="bx-field-label">或补充要求</span>' +
        '<textarea class="bx-textarea" data-model="aiSoul.custom" rows="2" placeholder="例如：把巡检频率写进 SOUL；回复里不要出现工具名">' + esc(s.custom || '') + '</textarea></div>' +
        (s.preview ? '<div class="bx-ai-preview">' + esc(s.preview) + '</div>' : '') +
        '<div class="bx-panel-actions">' +
        '<button class="bx-btn" data-act="closeOverlay">取消</button>' +
        (s.preview
          ? '<button class="bx-btn primary" data-act="aiSoulApply">应用到 SOUL</button>'
          : '<button class="bx-btn primary" data-act="aiSoulGenerate"' + (s.busy ? ' disabled' : '') + '>' + (s.busy ? '<span class="bx-spin"></span>AI 正在生成…' : icon('spark', 14) + '生成建议') + '</button>') +
        '</div>' +
        (s.preview ? '<div class="bx-sheet-note">不满意？可点上方方向重新生成，或关闭后手动编辑。</div>' : '') +
        '</div>');
    }

    if (state.overlay === 'deleteBot' && bot) {
      return panelWrap('<div class="bx-panel">' + panelHead('删除「' + bot.name + '」？') +
        '<div class="bx-panel-lead">删除后不再响应唤醒；会同时删除该 Bot 的自动化、待办与记忆历史（memory-history.json）；已有聊天记录与运行历史保留。</div>' +
        '<button class="bx-check-row" data-act="toggleKeepFiles" role="checkbox" aria-checked="' + (state.keepFilesOnDelete ? 'true' : 'false') + '">' +
        '<span class="bx-check-box' + (state.keepFilesOnDelete ? ' on' : '') + '">' + icon('check', 12) + '</span>' +
        '<span class="bx-check-copy"><strong>保留 SOUL / MEMORY 文件</strong><span>keepFiles：保留 SOUL.md / MEMORY.md / memory/，仅移除 Bot 与映射</span></span>' +
        '</button>' +
        '<div class="bx-panel-actions">' +
        '<button class="bx-btn" data-act="closeOverlay">取消</button>' +
        '<button class="bx-btn danger solid" data-act="confirmDeleteBot">删除</button>' +
        '</div></div>');
    }

    return '';
  }

  window.BX_SCENES = { renderApp: renderApp };
})();
