/* Bot 层静态交互原型 · 核心：状态、图标、工具函数、预览外壳联动 */
(function () {
  'use strict';

  var D = window.BX_DATA;
  function clone(v) { return JSON.parse(JSON.stringify(v)); }

  /* 现有设置页的全部配置项（对齐 control/execution-ui-settings.js 的语义）+ Bot 模式开关（默认关闭） */
  var UI_DEFAULTS = {
    /* Bot 模式（新）：默认关闭；关闭时页面与现有版本完全一致 */
    botsEnabled: false,
    /* Bot 通知类型（系统通知/页内提醒分类开关，默认全开；仅 Bot 模式开启时生效） */
    botNotifyAutoDone: true,
    botNotifyAutoFailed: true,
    botNotifyAsk: true,
    botNotifyApproval: true,
    /* 首页 */
    homeLast: true,
    homeActive: true,
    homeActiveCount: 3,
    homeBots: true,
    /* 功能菜单（现有 11 项 + Bot / 自动化） */
    menuSearch: true,
    menuProjectGuide: true,
    menuOutline: true,
    menuReplay: true,
    menuSummary: true,
    menuRetro: true,
    menuDistill: true,
    menuExportImage: true,
    menuExportMarkdown: true,
    menuCopyMarkdown: true,
    menuVoice: true,
    menuBot: true,
    menuAutomation: true,
    /* 外观 / 显示与字号 */
    density: 'balanced',
    fontSize: 100,
    zoom: 100,
    codeFontSize: 100,
    /* 输入与智能 */
    followUps: true,
    voiceInput: false,
    voiceChat: false,
    /* 消息与提醒 */
    keywordEnabled: true,
    keywordText: 'error, 失败, 报错',
    linkPreview: true,
    noticeSound: true,
    noticeVibrate: true,
    noticeSystem: true
  };

  /* ---------- 状态 ---------- */
  var state = {
    theme: 'light',
    previewDevice: 'desktop',
    previewImmersive: false,
    bare: false,

    scene: 'bots',
    activeBotId: 'duty',
    activeChatId: 'home',

    bots: clone(D.bots),
    chats: clone(D.chats),
    messages: clone(D.messages),
    needs: clone(D.needs),
    automations: clone(D.automations),
    connectors: clone(D.connectors),
    runs: clone(D.runs),

    overlay: null,
    connectTarget: null,
    needsFilter: 'all',
    autoMenu: null,
    toast: null,
    chatDraft: '',
    memDraft: '',
    memoryTab: 'memories',
    memoryTopic: null,

    wizard: null,
    newBot: null,
    voice: null,
    aiSoul: null,
    aiMemorySuggest: null,

    /* 现有外壳的 ui 设置（现有页面全部配置项 + Bot 模式；Bot 模式默认关闭） */
    ui: clone(UI_DEFAULTS),
    sidebarOpen: false,
    sidebarHidden: false,
    botsAvailable: true,
    createdBot: null,
    voiceFrom: null,
    keepFilesOnDelete: false
  };

  /* ---------- 图标（线性 SVG，currentColor） ---------- */
  var ICONS = {
    chevL: '<path d="M14.5 5.5L8 12l6.5 6.5"/>',
    chevR: '<path d="M9.5 5.5L16 12l-6.5 6.5"/>',
    chevD: '<path d="M5.5 9.5L12 16l6.5-6.5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    dots: '<circle cx="5" cy="12" r="1.1" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.1" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.1" fill="currentColor" stroke="none"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
    clock: '<circle cx="12" cy="12" r="8.2"/><path d="M12 7.5V12l3 2"/>',
    bolt: '<path d="M13 3.5L5.5 13.2h5.4l-1 7.3 7.6-9.8h-5.4z"/>',
    flag: '<path d="M6 21V4M6 4h11l-2.5 4L17 12H6"/>',
    chat: '<path d="M4.5 6.5A2.5 2.5 0 017 4h10a2.5 2.5 0 012.5 2.5v6A2.5 2.5 0 0117 15h-5l-4 3.5V15H7a2.5 2.5 0 01-2.5-2.5z"/>',
    checklist: '<path d="M9 6.5h11M9 12h11M9 17.5h11"/><path d="M4 6.5l1.2 1.2L7 5.8M4 12l1.2 1.2L7 11.3M4 17.5l1.2 1.2L7 16.8"/>',
    send: '<path d="M12 19V6M6.5 11.5L12 6l5.5 5.5"/>',
    mic: '<rect x="9" y="3.5" width="6" height="10.5" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0013 0M12 18v3"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    sliders: '<path d="M4 7.5h9M17 7.5h3M4 16.5h3M11 16.5h9"/><circle cx="15" cy="7.5" r="2"/><circle cx="9" cy="16.5" r="2"/>',
    trash: '<path d="M5 7h14M9.5 7V4.8h5V7M7 7l.8 12h8.4L17 7M10 10.5v5M14 10.5v5"/>',
    pause: '<path d="M8.5 5.5v13M15.5 5.5v13"/>',
    play: '<path d="M8 5.5l11 6.5-11 6.5z"/>',
    edit: '<path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 013 3L8 19l-4 1z"/><path d="M14.5 6.5l3 3"/>',
    alert: '<circle cx="12" cy="12" r="8.2"/><path d="M12 7.8v4.6M12 15.9v.2"/>',
    shield: '<path d="M12 3.5l7 2.7v5.3c0 4.2-2.8 7-7 9-4.2-2-7-4.8-7-9V6.2z"/><path d="M9 12l2.2 2.2L15 10.5"/>',
    link: '<path d="M10.5 13.5a4 4 0 005.7 0l2.6-2.6a4 4 0 00-5.7-5.7L11.6 6.7M13.5 10.5a4 4 0 00-5.7 0l-2.6 2.6a4 4 0 005.7 5.7l1.5-1.5"/>',
    list: '<path d="M8.5 6.5h10.5M8.5 12h10.5M8.5 17.5h10.5"/><circle cx="4.8" cy="6.5" r=".95" fill="currentColor" stroke="none"/><circle cx="4.8" cy="12" r=".95" fill="currentColor" stroke="none"/><circle cx="4.8" cy="17.5" r=".95" fill="currentColor" stroke="none"/>',
    phone: '<path d="M6.5 4.5l3 .5 1 3-2 1.8a12 12 0 005.7 5.7l1.8-2 3 1 .5 3a2 2 0 01-2.2 2A16.5 16.5 0 014.5 6.7a2 2 0 012-2.2z"/>',
    book: '<path d="M5 5.5A2.5 2.5 0 017.5 3H19v15H7.5A2.5 2.5 0 005 20.5z"/><path d="M9 7.5h6M9 11h4"/>',
    folder: '<path d="M3.5 7a2 2 0 012-2h4l2 2.5h7a2 2 0 012 2V17a2 2 0 01-2 2h-13a2 2 0 01-2-2z"/>',
    terminal: '<rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="M7.5 9.5l3 2.5-3 2.5M13 14.5h3.5"/>',
    refresh: '<path d="M19.5 12a7.5 7.5 0 01-13.2 4.9M4.5 12a7.5 7.5 0 0113.2-4.9"/><path d="M18.5 3.5v4h-4M5.5 20.5v-4h4"/>',
    stop: '<rect x="7" y="7" width="10" height="10" rx="2"/>',
    spark: '<path d="M12 3.5l1.8 5 5 1.8-5 1.8-1.8 5-1.8-5-5-1.8 5-1.8z"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    home: '<path d="M4 11l8-6.5 8 6.5M6.5 9.5V19h4v-4.5h3V19h4V9.5"/>',
    search: '<circle cx="11" cy="11" r="6"/><path d="M15.5 15.5L20 20"/>',
    history: '<path d="M4.5 11.5a7.5 7.5 0 111.6 5.5"/><path d="M4.5 6.5v4h4"/><path d="M12 8.5v3.8l2.6 1.6"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 11-4 0v-.09a1.65 1.65 0 00-1-1.51 1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 110-4h.09a1.65 1.65 0 001.51-1 1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06a1.65 1.65 0 001.82.33h0a1.65 1.65 0 001-1.51V3a2 2 0 114 0v.09a1.65 1.65 0 001 1.51h0a1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82v0a1.65 1.65 0 001.51 1H21a2 2 0 110 4h-.09a1.65 1.65 0 00-1.51 1z"/>',
    expand: '<path d="M9 4.5H4.5V9M15 4.5h4.5V9M9 19.5H4.5V15M15 19.5h4.5V15"/>',
    devices: '<rect x="3.5" y="5.5" width="10.5" height="8" rx="2"/><path d="M6.5 17h3"/><rect x="15.5" y="9" width="5" height="10" rx="1.6"/><path d="M17.5 16.6h1"/>',
    file: '<path d="M6.5 3.5h7l4 4V20.5h-11z"/><path d="M13.5 3.5v4h4"/>',
    image: '<rect x="3.5" y="5" width="17" height="14" rx="3"/><circle cx="8.5" cy="10" r="1.4"/><path d="M5 17l4.5-4.5 3 3 2.5-2.5L19 17"/>',
    download: '<path d="M12 4v11M7.5 11l4.5 4.5L16.5 11M5 19.5h14"/>',
    copy: '<rect x="8" y="8" width="11" height="11" rx="2"/><path d="M16 8V6a2 2 0 00-2-2H6a2 2 0 00-2 2v8a2 2 0 002 2h2"/>',
    wave: '<path d="M4 12h2M8 8v8M12 5v14M16 8v8M20 12h-2"/>'
  };

  function icon(name, size) {
    var s = size || 18;
    var body = ICONS[name];
    if (!body) return '';
    return '<svg class="bx-ico" width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>';
  }

  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /* ---------- 数据读取 ---------- */
  function findBot(id) {
    for (var i = 0; i < state.bots.length; i++) if (state.bots[i].id === id) return state.bots[i];
    return null;
  }
  function activeBot() {
    return findBot(state.activeBotId) || state.bots[0] || null;
  }
  function findNeed(id) {
    for (var i = 0; i < state.needs.length; i++) if (state.needs[i].id === id) return state.needs[i];
    return null;
  }
  function findAutomation(id) {
    for (var i = 0; i < state.automations.length; i++) if (state.automations[i].id === id) return state.automations[i];
    return null;
  }
  function findConnector(id) {
    for (var i = 0; i < state.connectors.length; i++) if (state.connectors[i].id === id) return state.connectors[i];
    return null;
  }
  function pendingCount(st) {
    var s = st || state;
    return s.needs.filter(function (n) {
      return (n.kind === 'question' && !n.answered) || (n.kind === 'approval' && !n.decision);
    }).length;
  }
  function botPendingCount(st, botId) {
    var s = st || state;
    return s.needs.filter(function (n) {
      return n.botId === botId && ((n.kind === 'question' && !n.answered) || (n.kind === 'approval' && !n.decision));
    }).length;
  }
  function botsOn() {
    return state.botsAvailable !== false && state.ui.botsEnabled === true;
  }
  function isMobile() {
    var app = document.getElementById('appViewport');
    return !!app && app.getAttribute('data-device') === 'mobile';
  }

  /* ---------- 长期记忆辅助（归一化去重 / 字符估算 / 时间戳） ---------- */
  var MEM_DATE_TODAY = '2027-01-01';
  var MEM_INJECT_BUDGET = 6000;
  function normMemText(text) {
    return String(text == null ? '' : text).trim().replace(/\s+/g, ' ');
  }
  function hasMemory(entries, text) {
    var key = normMemText(text);
    var list = entries || [];
    for (var i = 0; i < list.length; i++) {
      if (normMemText(list[i] && list[i].text) === key) return true;
    }
    return false;
  }
  function memLineText(e) {
    if (!e) return '';
    return '- ' + (e.date || '') + '：' + (e.text || '') + (e.source ? ' · from: ' + e.source : '');
  }
  function memoryChars(entries) {
    var n = 0;
    var list = entries || [];
    for (var i = 0; i < list.length; i++) n += memLineText(list[i]).length;
    return n;
  }
  function nowStamp() {
    var d = new Date();
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  /* ---------- 默认构建器（向导 / 语音） ---------- */
  function freshWizard(editing) {
    var base = {
      step: 1,
      trigger: 'schedule',
      schedulePreset: 'daily930',
      cron: '30 9 * * *',
      onceText: '明天 10:00',
      source: 'github',
      event: 'issue_opened',
      filter: '',
      name: '新自动化',
      prompt: '',
      botId: state.activeBotId || 'duty',
      runIn: 'home',
      allowWrite: false,
      editingId: null,
      brief: '',
      aiBusy: false,
      ai: null,
      aiPrev: null
    };
    if (!editing) return base;
    var a = editing;
    if (a.kind === 'schedule') {
      base.trigger = 'schedule';
      base.schedulePreset = a.schedulePreset || 'daily930';
      base.cron = a.cron || '30 9 * * *';
    } else if (a.kind === 'once') {
      base.trigger = 'once';
      base.onceText = a.onceText || '明天 10:00';
    } else {
      base.trigger = 'event';
      base.source = a.source || 'github';
      base.event = a.event || 'issue_opened';
      base.filter = a.filter || '';
    }
    base.name = a.name || '新自动化';
    base.prompt = a.prompt || '';
    base.botId = a.botId || 'duty';
    base.runIn = a.runIn || 'home';
    base.allowWrite = !!a.allowWrite;
    base.editingId = a.id;
    base.step = 2;
    return base;
  }

  function freshNewBot() {
    var tpl = D.templates[0];
    return {
      step: 1,
      template: tpl.id,
      name: tpl.nameDefault,
      soul: tpl.soul,
      tone: 'a',
      model: 'Opus · routing group',
      codeWork: 'self',
      questions: 'needs-you',
      brief: '',
      aiBusy: false,
      ai: null,
      aiPrev: null,
      showTemplates: false,
      suggestedAuto: null,
      firstMessage: '',
      aiSoulAlt: false,
      aiAdopted: false,
      channels: []
    };
  }

  function freshVoice() {
    return { active: true, muted: false, ended: false };
  }

  /* ---------- 预览外壳联动 ---------- */
  function applyTheme() {
    var app = document.getElementById('appViewport');
    if (app) app.setAttribute('data-theme', state.theme);
    var screen = document.getElementById('pvPhoneScreen');
    if (screen) {
      screen.style.setProperty('--pv-status-fg', state.theme === 'dark' ? '#EEF1F8' : '#172033');
      screen.style.setProperty('--pv-home-fg', state.theme === 'dark' ? 'rgba(238,241,248,.32)' : 'rgba(23,32,51,.32)');
      screen.style.background = state.theme === 'dark' ? '#101217' : '#F5F5F5';
    }
  }

  function syncPreviewUI() {
    var i, list;
    list = document.querySelectorAll('#pvThemeSeg [data-pv-theme]');
    for (i = 0; i < list.length; i++) list[i].classList.toggle('on', list[i].dataset.pvTheme === state.theme);
    list = document.querySelectorAll('#pvDeviceSeg [data-pv-device]');
    for (i = 0; i < list.length; i++) list[i].classList.toggle('on', list[i].dataset.pvDevice === state.previewDevice);
    list = document.querySelectorAll('#pvSceneSeg [data-pv-scene]');
    for (i = 0; i < list.length; i++) list[i].classList.toggle('on', list[i].dataset.pvScene === state.scene);
  }

  function ensureApp() {
    var app = document.getElementById('appViewport');
    if (app) return app;
    app = document.createElement('div');
    app.className = 'app-viewport';
    app.id = 'appViewport';
    app.setAttribute('data-theme', state.theme);
    app.setAttribute('data-device', state.previewDevice === 'mobile' ? 'mobile' : 'desktop');
    var ro = new ResizeObserver(function () {
      var w = app.clientWidth || 0;
      if (!w) return;
      var dev = w < 760 ? 'mobile' : 'desktop';
      if (app.getAttribute('data-device') !== dev) {
        app.setAttribute('data-device', dev);
        if (window.BX_SCENES) window.BX_SCENES.renderApp();
      }
    });
    ro.observe(app);
    return app;
  }

  function mountDevice() {
    var app = ensureApp();
    if (state.bare) {
      document.body.classList.add('pv-bare');
      document.body.appendChild(app);
      app.setAttribute('data-device', (window.innerWidth || 390) < 760 ? 'mobile' : 'desktop');
      applyTheme();
      if (window.BX_SCENES) window.BX_SCENES.renderApp();
      return;
    }
    var phone = document.getElementById('pvPhoneCol');
    var desk = document.getElementById('pvDeskWrap');
    var screen = document.getElementById('pvPhoneScreen');
    var frame = document.getElementById('pvDeskFrame');
    if (state.previewDevice === 'mobile') {
      phone.hidden = false;
      desk.hidden = true;
      screen.appendChild(app);
    } else {
      phone.hidden = true;
      desk.hidden = false;
      frame.appendChild(app);
    }
    app.setAttribute('data-device', state.previewDevice === 'mobile' ? 'mobile' : 'desktop');
    applyTheme();
    if (window.BX_SCENES) window.BX_SCENES.renderApp();
    syncPreviewUI();
  }

  window.BX = {
    DATA: D,
    state: state,
    icon: icon,
    esc: esc,
    clone: clone,
    findBot: findBot,
    activeBot: activeBot,
    findNeed: findNeed,
    findAutomation: findAutomation,
    findConnector: findConnector,
    pendingCount: pendingCount,
    botPendingCount: botPendingCount,
    isMobile: isMobile,
    botsOn: botsOn,
    MEM_DATE_TODAY: MEM_DATE_TODAY,
    MEM_INJECT_BUDGET: MEM_INJECT_BUDGET,
    normMemText: normMemText,
    hasMemory: hasMemory,
    memLineText: memLineText,
    memoryChars: memoryChars,
    nowStamp: nowStamp,
    freshWizard: freshWizard,
    freshNewBot: freshNewBot,
    freshVoice: freshVoice,
    defaultUi: function () { return clone(UI_DEFAULTS); },
    applyTheme: applyTheme,
    syncPreviewUI: syncPreviewUI,
    mountDevice: mountDevice,
    ensureApp: ensureApp
  };
})();
