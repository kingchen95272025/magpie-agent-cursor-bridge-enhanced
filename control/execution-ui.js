(() => {
  'use strict';

  // Live execution view for the local Grok Build (Cursor) IDE, styled after
  // Cursor's own agent transcript (file diff cards, thought rows, terminal and
  // search cards, clickable subagent cards).
  //
  // Read-only observer served by control/execution-server.js on its own local
  // port (independent from the bridge console). It polls that same-origin
  // service with the per-process token inlined into the HTML and renders what
  // bridge.db recorded. The sidebar lists only main conversations; a
  // subagent's transcript is opened by clicking its Task card (or a subagent
  // tab) inside the main conversation. Every database string is written
  // through textContent or DOM nodes — tool output can contain arbitrary
  // HTML/Markdown.
  // Per-process token is exchanged at POST /api/execution/auth (never inlined
  // into the HTML). Access control, when enabled, is proven by the #k=
  // connection key (swapped once for the HttpOnly session cookie) or the
  // x-magpiebridge-key header; the key is never written to localStorage.
  let TOKEN = '';
  const TOKEN_HEADER = 'x-magpiebridge-token';
  const ACCESS_KEY_HEADER = 'x-magpiebridge-key';
  // Served at the standalone service's root, so API paths are root-relative.
  const apiPath = (pathname) => '/' + String(pathname).replace(/^\/+/, '');
  const $ = (id) => document.getElementById(id);
  const POLL_MS = 1200;
  const HIDDEN_POLL_MS = 5000;
  const LINE_CAP = 400;
  const PROJECT_PAGE_SIZE = 5;
  // 历史会话弹层：分页大小与「边搜边补全」上限（最多拉 6 页，避免无限请求）
  const HISTORY_PAGE_SIZE = 20;
  const HISTORY_SEARCH_PAGE_SIZE = 100;
  const HISTORY_SEARCH_FILL_LIMIT = 600;
  const USER_CLAMP = 900;
  const CONVERSATION_ID = /^[A-Za-z0-9_.:-]{1,160}$/;
  // 壳模式（?shell=1）：远程控制页嵌入原生 / WebView 壳（如 Android 客户端）时，
  // 跳过首页返回守卫与首页触摸退出，把首页的系统返回交还宿主（关闭 WebView 窗口 / 回机器列表）；
  // 覆盖层返回栈保持不变（返回先逐层关弹窗）。不带该参数时网页端 / 浏览器 / PWA 行为完全不变。
  const SHELL_MODE = (() => {
    try { return new URLSearchParams(location.search).get('shell') === '1'; } catch { return false; }
  })();
  const NEW_SESSION_STORAGE = 'bridge-execution-new-session';
  const NEW_SESSION_DRAFT_ID = '__new_session_draft__';
  const CONVERSATION_MODES_STORAGE = 'bridge-execution-conversation-modes';
  const FONT_SIZE_STORAGE = 'bridge-execution-font-size';
  const ZOOM_STORAGE = 'bridge-execution-zoom';
  const CODE_FONT_SIZE_STORAGE = 'bridge-execution-code-font-size';
  const DENSITY_STORAGE = 'bridge-execution-density';
  const FONT_SIZE_DEFAULT = 100;
  const FONT_SIZE_MIN = 80;
  const FONT_SIZE_MAX = 160;
  const ZOOM_DEFAULT = 100;
  const ZOOM_MIN = 50;
  const ZOOM_MAX = 200;
  const CODE_FONT_SIZE_DEFAULT = 100;
  const CODE_FONT_SIZE_MIN = 80;
  const CODE_FONT_SIZE_MAX = 160;
  const DENSITY_DEFAULT = 'balanced';
  const DENSITY_MODES = ['compact', 'balanced', 'detailed'];
  const SIZE_STEP = 5;
  const SERVER_SETTING_KEYS = ['layout', 'theme', 'sidebar', 'sidebarWidth', 'composerCollapsed', 'newSession', 'conversationModes', 'fontSize', 'zoom', 'codeFontSize', 'keywordHighlight', 'conversationDensity', 'voiceButtons', 'homeSections', 'promptTemplates', 'favorites'];
  // 首页快捷区块（上次会话 / 活跃会话）显示开关与活跃会话数量；默认显示两个区块、
  // 活跃会话展示 3 个，可配置 1–10 个，超出部分点「更多」展开。
  const HOME_SECTIONS_STORAGE = 'cx-home-sections-v1';
  const HOME_SECTIONS_DEFAULT = Object.freeze({showLast: true, showActive: true, activeCount: 3});
  const HOME_SECTIONS_COUNT_MIN = 1;
  const HOME_SECTIONS_COUNT_MAX = 10;
  // 活跃会话口径：正在运行，或最近 24 小时内更新过。
  const HOME_ACTIVE_WINDOW_MS = 24 * 60 * 60 * 1000;
  const HOME_QUICK_REFRESH_MS = 30000;
  // 快捷短语 / 提示词模板：{id, name, text, pinned}；归一规则与
  // control/execution-ui-settings.js 保持一致（最多 50 条、置顶最多 5 条、
  // 单条正文 2000 字符、名称 40 字符）。
  const PROMPT_TEMPLATES_STORAGE = 'cx-prompt-templates-v1';
  const PROMPT_TEMPLATE_LIMIT = 50;
  const PROMPT_TEMPLATE_PIN_LIMIT = 5;
  const PROMPT_TEMPLATE_NAME_MAX = 40;
  const PROMPT_TEMPLATE_TEXT_MAX = 2000;
  // 收藏消息（跨会话收藏夹）：{conversationId, stepId, kind, snippet, title, createdAt}，
  // 按会话 + 步骤去重、最多 200 条、摘录 200 字符。
  const FAVORITES_STORAGE = 'cx-favorites-v1';
  const FAVORITE_LIMIT = 200;
  const FAVORITE_SNIPPET_MAX = 200;
  // 提醒词高亮：{enabled, keywords}，默认开启；规则与服务端 execution-ui-settings.js 保持一致
  // （最多 20 个词、每词 24 字符、ASCII 大小写不敏感去重，空词表回退默认词表）。
  const KEYWORD_HIGHLIGHT_STORAGE = 'cx-keyword-highlight-v1';
  const KEYWORD_HIGHLIGHT_LIMIT = 20;
  const KEYWORD_HIGHLIGHT_WORD_MAX = 24;
  const KEYWORD_HIGHLIGHT_DEFAULT_KEYWORDS = Object.freeze(['error', 'failed', 'exception', 'warning', '失败', '报错', '异常', '警告']);
  const KEYWORD_HIGHLIGHT_ERROR_WORDS = new Set(['error', 'errors', 'failed', 'fail', 'failure', 'fatal', 'exception', 'crash', 'panic', '报错', '错误', '失败', '异常', '崩溃', '致命']);
  const KEYWORD_HIGHLIGHT_WARN_WORDS = new Set(['warning', 'warnings', 'warn', 'deprecated', '警告', '注意', '风险']);
  // 会话标签 / 颜色：layout.sessionTags = {[conversationId]: {label, color}}
  const SESSION_TAG_COLORS = Object.freeze(['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink']);
  const SESSION_TAG_COLOR_LABELS = Object.freeze({red: '红色', orange: '橙色', yellow: '黄色', green: '绿色', teal: '青色', blue: '蓝色', purple: '紫色', pink: '粉色'});
  const SESSION_TAG_LABEL_MAX = 12;
  // Markdown 代码块：语言标注 / 启发式推断后高亮，超长代码块跳过高亮（仍显示语言角标）
  const MD_CODE_HIGHLIGHT_MAX = 20 * 1024;
  // 语音按钮（麦克风 Voice Input / 波形 Voice Chat）显示开关：各自独立、默认都不显示。
  const VOICE_BUTTONS_STORAGE = 'cx-voice-buttons-v1';
  const VOICE_BUTTONS_DEFAULT = Object.freeze({input: false, chat: false});
  const VOICE_PCM_RATE = 24000;
  const VOICE_PCMU_RATE = 8000;
  // 语音输入（StreamStt）上传采样率：实测 12 kHz 识别准确且比 24 kHz 少一半流量（24 KB/s）
  const VOICE_INPUT_RATE = 12000;
  // 语音通话配置（对齐 Grok Build / Cursor 默认语音设置：Voice / Speed / Quality / Language / Microphone）
  const VOICE_PREFS_STORAGE = 'cx-voice-prefs-v1';
  const VOICE_RECORDS_STORAGE = 'cx-voice-records-v1';
  const VOICE_RECORDS_LIMIT = 30;
  const VOICE_WAVE_BARS = 28;
  // 播放抖动缓冲：首块/欠载后提前排程的余量（秒）；语音通话默认省流 8 kHz μ-law
  const VOICE_PLAYBACK_LEAD = 0.18;
  const VOICE_PREFS_DEFAULT = Object.freeze({voiceId: 'ara', speed: 1, language: 'auto', microphone: '', audioFormat: 'pcmu'});
  const VOICE_AUDIO_FORMAT_OPTIONS = [
    {id: 'pcmu', label: 'Standard 8k'},
    {id: 'pcm', label: 'High 24k'}
  ];
  const VOICE_VOICE_OPTIONS = [
    {id: 'altair', label: 'Altair'}, {id: 'ara', label: 'Ara'}, {id: 'atlas', label: 'Atlas'},
    {id: 'aurora', label: 'Aurora'}, {id: 'carina', label: 'Carina'}, {id: 'castor', label: 'Castor'},
    {id: 'celeste', label: 'Celeste'}, {id: 'claudia', label: 'Claudia'}, {id: 'cosmo', label: 'Cosmo'},
    {id: 'eve', label: 'Eve'}, {id: 'helios', label: 'Helios'}, {id: 'helix', label: 'Helix'},
    {id: 'iris', label: 'Iris'}, {id: 'kepler', label: 'Kepler'}, {id: 'leo', label: 'Leo'},
    {id: 'liora', label: 'Liora'}, {id: 'lumen', label: 'Lumen'}, {id: 'luna', label: 'Luna'},
    {id: 'lux', label: 'Lux'}, {id: 'naksh', label: 'Naksh'}, {id: 'orion', label: 'Orion'},
    {id: 'perseus', label: 'Perseus'}, {id: 'rex', label: 'Rex'}, {id: 'rigel', label: 'Rigel'},
    {id: 'sal', label: 'Sal'}, {id: 'sirius', label: 'Sirius'}, {id: 'ursa', label: 'Ursa'},
    {id: 'zagan', label: 'Zagan'}, {id: 'zenith', label: 'Zenith'}
  ];
  const VOICE_SPEED_OPTIONS = [
    {value: 0.75, label: '0.75x'}, {value: 1, label: '1x'}, {value: 1.25, label: '1.25x'},
    {value: 1.5, label: '1.5x'}, {value: 2, label: '2x'}
  ];
  const VOICE_LANGUAGE_OPTIONS = [
    {id: 'auto', label: 'Auto-detect'}, {id: 'zh', label: 'Chinese (Simplified)'}, {id: 'en', label: 'English'},
    {id: 'ja', label: 'Japanese'}, {id: 'ko', label: 'Korean'}, {id: 'fr', label: 'French'}, {id: 'de', label: 'German'},
    {id: 'es-ES', label: 'Spanish (Spain)'}, {id: 'es-MX', label: 'Spanish (Mexico)'}, {id: 'pt-BR', label: 'Portuguese (Brazil)'},
    {id: 'pt-PT', label: 'Portuguese (Portugal)'}, {id: 'it', label: 'Italian'}, {id: 'ru', label: 'Russian'},
    {id: 'ar-EG', label: 'Arabic (Egypt)'}, {id: 'ar-SA', label: 'Arabic (Saudi Arabia)'}, {id: 'ar-AE', label: 'Arabic (UAE)'},
    {id: 'bn', label: 'Bengali'}, {id: 'ca', label: 'Catalan'}, {id: 'da', label: 'Danish'}, {id: 'nl', label: 'Dutch'},
    {id: 'fi', label: 'Finnish'}, {id: 'hi', label: 'Hindi'}, {id: 'hu', label: 'Hungarian'}, {id: 'id', label: 'Indonesian'},
    {id: 'pl', label: 'Polish'}, {id: 'sv', label: 'Swedish'}, {id: 'th', label: 'Thai'}, {id: 'tr', label: 'Turkish'},
    {id: 'vi', label: 'Vietnamese'}
  ];
  const VOICE_STATUS_TTL_MS = 30000;
  let composerSlash = null;
  let composerFullscreenSlash = null;
  let composerMention = null;
  let composerFullscreenMention = null;
  let viewerSeq = 0;
  const FALLBACK_MODES = [
    {id: 'agent', label: 'Agent', hint: '默认执行：读写文件、运行命令'},
    {id: 'plan', label: 'Plan', hint: '只读规划：先调研并给出计划'},
    {id: 'debug', label: 'Debug', hint: '调试：结合运行轨迹系统排查问题'},
    {id: 'multitask', label: 'Multitask', hint: '多任务：并行运行并协调多个任务'},
    {id: 'ask', label: 'Ask', hint: '只读问答：解释代码与方案'}
  ];
  const COMPOSER_PARAM_FIELDS = [['composerContext', 'context'], ['composerEffort', 'reasoning'], ['composerFast', 'fast']];
  const COMPOSER_SETTINGS_PARAM_FIELDS = [['composerSettingsContext', 'context'], ['composerSettingsEffort', 'reasoning'], ['composerSettingsFast', 'fast']];
  const NEW_SESSION_PARAM_FIELDS = [['newSessionContext', 'context'], ['newSessionEffort', 'reasoning'], ['newSessionFast', 'fast']];

  // ---------- theme: ?theme=dark|light, saved choice, otherwise follow the OS ----------
  const THEME_STORAGE = 'bridge-execution-theme';
  // 系统状态栏/标题栏颜色（meta theme-color，PWA standalone 也读 manifest theme_color）：
  // 与所有页面底色（--bg）同色——浅色 #F5F5F5、暗黑 #101217，状态栏到页面无缝衔接，
  // 不再沿用高饱和 accent 蓝与卡片深灰，避免安装为网页应用后顶部出现突兀色带。
  const THEME_BAR_COLORS = { light: '#F5F5F5', dark: '#101217' };
  // 底部系统导航条（android-navigation-bar-color，支持的壳生效）：同样与页面画布同色。
  const THEME_NAV_COLORS = { light: '#F5F5F5', dark: '#101217' };
  // 小米浏览器外壳会把浅色 theme-color 压暗成灰色（#FFFFFF→#999999）、且不读底部导航条色：
  // 浅色时不声明 theme-color 走外壳默认白色兜底，并在 manifest 链接带 shell=xiaomi。
  const XIAOMI_SHELL = /XiaoMi\/MiuiBrowser|MiuiBrowser|MIBrowser/i.test(String(navigator.userAgent || ''));

  function explicitTheme() {
    const value = new URLSearchParams(location.search).get('theme');
    return value === 'dark' || value === 'light' ? value : '';
  }

  function savedTheme() {
    try {
      const value = localStorage.getItem(THEME_STORAGE);
      return value === 'dark' || value === 'light' ? value : '';
    } catch { return ''; }
  }

  function currentTheme() {
    const chosen = explicitTheme() || savedTheme();
    if (chosen) return chosen;
    return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function updateThemeToggle(dark) {
    const theme = dark ? 'dark' : 'light';
    for (const button of document.querySelectorAll('#displayTheme [data-theme-choice]')) {
      button.setAttribute('aria-pressed', button.dataset.themeChoice === theme ? 'true' : 'false');
    }
  }

  function setThemeChoice(mode) {
    const wantDark = mode === 'dark';
    if ((document.documentElement.dataset.theme === 'dark') === wantDark) return;
    toggleTheme();
  }

  function applyThemeMeta(name, content) {
    let meta = document.querySelector(`meta[name="${name}"]`);
    if (content === null) {
      if (meta) meta.remove();
      return;
    }
    if (!meta) {
      meta = document.createElement('meta');
      meta.setAttribute('name', name);
      document.head.append(meta);
    }
    meta.setAttribute('content', content);
  }

  function paintTheme(dark) {
    const root = document.documentElement;
    root.dataset.theme = dark ? 'dark' : 'light';
    root.style.colorScheme = dark ? 'dark' : 'light only';
    const theme = dark ? 'dark' : 'light';
    if (XIAOMI_SHELL && !dark) {
      // 小米外壳会把浅色 theme-color 压暗成灰色：浅色不声明主题色，走默认白色兜底。
      applyThemeMeta('theme-color', null);
      applyThemeMeta('android-navigation-bar-color', null);
    } else {
      applyThemeMeta('theme-color', dark ? THEME_BAR_COLORS.dark : THEME_BAR_COLORS.light);
      applyThemeMeta('android-navigation-bar-color', dark ? THEME_NAV_COLORS.dark : THEME_NAV_COLORS.light);
    }
    // Keep the manifest URL in step with the in-page theme so a browser that
    // re-reads the manifest (theme_color drives status/navigation bars) fetches
    // the dark or light variant instead of the install-time default.
    const manifestLink = document.querySelector('link[rel="manifest"]');
    if (manifestLink) {
      try {
        const manifestUrl = new URL(manifestLink.getAttribute('href') || '/manifest.webmanifest', location.href);
        const before = manifestUrl.search;
        manifestUrl.searchParams.set('theme', theme);
        if (XIAOMI_SHELL) manifestUrl.searchParams.set('shell', 'xiaomi');
        if (manifestUrl.search !== before) {
          manifestLink.setAttribute('href', `${manifestUrl.pathname}${manifestUrl.search}${manifestUrl.hash}`);
        }
      } catch { /* manifest link is optional */ }
    }
    updateThemeToggle(dark);
  }

  function applyTheme() {
    paintTheme(currentTheme() === 'dark');
    matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', (event) => {
      if (explicitTheme() || savedTheme()) return;
      paintTheme(event.matches);
    });
  }

  function toggleTheme() {
    const next = document.documentElement.dataset.theme !== 'dark';
    try { localStorage.setItem(THEME_STORAGE, next ? 'dark' : 'light'); } catch { /* storage is optional */ }
    queueSettingSync('theme', next ? 'dark' : 'light');
    if (explicitTheme()) {
      try {
        const url = new URL(location.href);
        url.searchParams.set('theme', next ? 'dark' : 'light');
        history.replaceState(history.state, '', url.href);
      } catch { /* history is optional */ }
    }
    paintTheme(next);
  }

  // ---------- display scale: 字体大小 + 缩放比例（两者均为整体界面缩放，相乘生效） ----------
  // 最终倍率写入 html 的 --cx-zoom，CSS 里 html { zoom: var(--cx-zoom, 1) }。
  // 视口单位（dvh/vh/vw）与 fixed 定位坐标需按同一倍率换算，见 toLayoutPx 与 CSS calc(... / var(--cx-zoom, 1))。
  function clampSizePercent(value, min, max) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 100;
    const clamped = Math.min(max, Math.max(min, numeric));
    return Math.round(clamped / SIZE_STEP) * SIZE_STEP;
  }

  function clampFontSize(value) { return clampSizePercent(value, FONT_SIZE_MIN, FONT_SIZE_MAX); }
  function clampZoom(value) { return clampSizePercent(value, ZOOM_MIN, ZOOM_MAX); }
  function clampCodeFontSize(value) { return clampSizePercent(value, CODE_FONT_SIZE_MIN, CODE_FONT_SIZE_MAX); }

  // ---------- 提醒词高亮（ui settings keywordHighlight，跨端同步） ----------
  // 与服务端 execution-ui-settings.js 的 normalizeExecutionUiKeywordHighlight 同规则：
  // 词表去空白、ASCII 大小写不敏感去重、最多 20 个词、每词 24 字符；空词表回退默认词表。
  function normalizeKeywordHighlight(raw) {
    const source = Array.isArray(raw)
      ? {keywords: raw}
      : (typeof raw === 'string' ? {keywords: raw} : (raw && typeof raw === 'object' ? raw : {}));
    const enabled = source.enabled !== false;
    let items = source.keywords;
    if (typeof items === 'string') items = items.split(/[\n,，、;；]+/);
    if (!Array.isArray(items)) items = [];
    const out = [];
    const seen = new Set();
    for (const item of items) {
      if (typeof item !== 'string') continue;
      const word = item.trim().slice(0, KEYWORD_HIGHLIGHT_WORD_MAX);
      if (!word) continue;
      const key = word.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(word);
      if (out.length >= KEYWORD_HIGHLIGHT_LIMIT) break;
    }
    return {enabled, keywords: out.length ? out : [...KEYWORD_HIGHLIGHT_DEFAULT_KEYWORDS]};
  }

  function loadKeywordHighlight() {
    try {
      const raw = localStorage.getItem(KEYWORD_HIGHLIGHT_STORAGE);
      if (raw) return normalizeKeywordHighlight(JSON.parse(raw));
    } catch { /* storage is optional */ }
    return normalizeKeywordHighlight(null);
  }

  function saveKeywordHighlightLocal() {
    try { localStorage.setItem(KEYWORD_HIGHLIGHT_STORAGE, JSON.stringify(state.keywordHighlight)); } catch { /* optional */ }
  }

  let keywordHighlightMatcher = {source: '', regex: null};

  function keywordHighlightRegex() {
    const highlight = state.keywordHighlight;
    if (!highlight?.enabled) return null;
    const words = Array.isArray(highlight.keywords) ? highlight.keywords.filter(Boolean) : [];
    if (!words.length) return null;
    const sourceKey = words.join('\u0000');
    if (keywordHighlightMatcher.source === sourceKey) return keywordHighlightMatcher.regex;
    // 长词优先，避免短词抢先匹配（例如 fail 先于 failed）
    const sorted = [...words].sort((a, b) => b.length - a.length);
    const escaped = sorted.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const regex = new RegExp(escaped.join('|'), 'gi');
    keywordHighlightMatcher = {source: sourceKey, regex};
    return regex;
  }

  function keywordSeverity(word) {
    const key = String(word || '').trim().toLowerCase();
    if (KEYWORD_HIGHLIGHT_ERROR_WORDS.has(key)) return 'error';
    if (KEYWORD_HIGHLIGHT_WARN_WORDS.has(key)) return 'warn';
    return '';
  }

  // 纯文本段按提醒词切分并包 <mark class="cx-kw">；不改原文（复制仍用原文本）
  function appendKeywordHighlighted(parent, text) {
    const source = String(text ?? '');
    if (!source) return;
    const regex = keywordHighlightRegex();
    if (!regex) {
      parent.append(document.createTextNode(source));
      return;
    }
    regex.lastIndex = 0;
    let last = 0;
    let match;
    while ((match = regex.exec(source))) {
      if (!match[0]) { regex.lastIndex += 1; continue; }
      if (match.index > last) parent.append(document.createTextNode(source.slice(last, match.index)));
      const severity = keywordSeverity(match[0]);
      const mark = document.createElement('mark');
      mark.className = `cx-kw${severity ? ` cx-kw-${severity}` : ''}`;
      mark.textContent = match[0];
      parent.append(mark);
      last = match.index + match[0].length;
    }
    if (last < source.length) parent.append(document.createTextNode(source.slice(last)));
  }

  // 提醒词设置变化后强制重建时间线（节点签名不含渲染配置，需要整表重绘）
  function refreshTimelineMarkdown() {
    if (!state.data?.trace) return;
    const scroller = $('scroll');
    const top = scroller ? scroller.scrollTop : 0;
    resetTimelineState();
    const timeline = $('timeline');
    if (timeline) timeline.textContent = '';
    state._forceTimeline = true;
    render(state.data);
    if (scroller) scroller.scrollTop = top;
  }

  function setKeywordHighlight(next, {sync = false} = {}) {
    const normalized = normalizeKeywordHighlight(next);
    const changed = JSON.stringify(normalized) !== JSON.stringify(state.keywordHighlight);
    if (changed) {
      state.keywordHighlight = normalized;
      saveKeywordHighlightLocal();
      refreshTimelineMarkdown();
    }
    updateDisplayControls();
    if (sync && changed) queueSettingSync('keywordHighlight', normalized);
    return changed;
  }

  function displayTotalZoom() {
    const total = (state.fontSize / 100) * (state.zoom / 100);
    return Math.round(Math.min(3.2, Math.max(0.4, total)) * 10000) / 10000;
  }

  // 视觉坐标（getBoundingClientRect / clientX）→ 布局坐标（CSS px，写入 style 前除以缩放倍率）
  function toLayoutPx(visualPx) {
    return Number(visualPx) / displayTotalZoom();
  }

  // ---------- 对话密度：精简 / 平衡 / 详细（参考 Cursor 的 Conversation Density） ----------
  // 只作用于会话详情里思考块与工具调用卡片的默认可视程度：
  //   精简：工具调用只显示单行摘要并锁定折叠；出错 / 等待中的卡片仍自动展开，便于排障
  //   平衡：沿用原有规则（默认折叠、可展开；首次出错 / 等待中自动展开）
  //   详细：所有思考过程与工具调用卡片全部展开
  // 根节点 html[data-density] 供 CSS 使用；用户手动展开 / 收起记录在 state.foldOverrides。
  function normalizeDensity(value) {
    return typeof value === 'string' && DENSITY_MODES.includes(value) ? value : '';
  }

  function densityDescription(value) {
    if (value === 'compact') return '精简：工具调用只显示单行摘要，不展开细节。';
    if (value === 'detailed') return '详细：所有思考过程与工具调用全部展开，显示完整细节。';
    return '平衡（默认）：工具调用默认折叠，可按需展开查看参数与结果。';
  }

  function applyDensityAttribute() {
    document.documentElement.dataset.density = state.conversationDensity;
  }

  // 切换档位时清空用户手动折叠覆盖，并丢弃从旧 DOM 继承的展开态，让新档位默认立即生效。
  function resetFoldStateForDensity() {
    state.foldOverrides.clear();
    state.foldReset = true;
    const entries = state.caches?.conversations;
    if (entries) {
      for (const entry of entries.values()) {
        entry.ui.foldOverrides.clear();
        entry.ui.foldsOpen = new Set();
        entry.ui.foldReset = true;
      }
    }
    resetTimelineState();
    const timeline = $('timeline');
    if (timeline) timeline.textContent = '';
    state._forceTimeline = true;
  }

  // 用户在设置里切换档位：本地立即生效并重渲染当前会话详情，sync=true 再同步服务端。
  function setConversationDensity(value, {sync = false} = {}) {
    const next = normalizeDensity(value);
    if (!next) return false;
    const changed = state.conversationDensity !== next;
    if (changed) {
      state.conversationDensity = next;
      resetFoldStateForDensity();
      try { localStorage.setItem(DENSITY_STORAGE, next); } catch { /* storage is optional */ }
      applyDensityAttribute();
      if (state.data?.trace) render(state.data);
    }
    updateDisplayControls();
    if (sync) queueSettingSync('conversationDensity', state.conversationDensity);
    return changed;
  }

  function updateDisplayControls() {
    const font = $('displayFontSize');
    if (font && font.value !== String(state.fontSize)) font.value = String(state.fontSize);
    const zoom = $('displayZoom');
    if (zoom && zoom.value !== String(state.zoom)) zoom.value = String(state.zoom);
    const codeFont = $('displayCodeFontSize');
    if (codeFont && codeFont.value !== String(state.codeFontSize)) codeFont.value = String(state.codeFontSize);
    const fontValue = $('displayFontSizeValue');
    if (fontValue) fontValue.textContent = `${state.fontSize}%`;
    const zoomValue = $('displayZoomValue');
    if (zoomValue) zoomValue.textContent = `${state.zoom}%`;
    const codeFontValue = $('displayCodeFontSizeValue');
    if (codeFontValue) codeFontValue.textContent = `${state.codeFontSize}%`;
    const keywordEnabled = $('displayKeywordEnabled');
    if (keywordEnabled) keywordEnabled.checked = state.keywordHighlight?.enabled !== false;
    const keywords = $('displayKeywords');
    if (keywords) {
      const text = (state.keywordHighlight?.keywords || []).join(', ');
      if (document.activeElement !== keywords && keywords.value !== text) keywords.value = text;
      const off = state.keywordHighlight?.enabled === false;
      keywords.disabled = off;
      keywords.closest('.cx-field')?.classList.toggle('is-disabled', off);
    }
    const scaleTip = $('displayScaleTip');
    if (scaleTip) {
      scaleTip.textContent = `字体大小与缩放比例均为整体界面缩放，两者叠加生效，当前总缩放 ${Math.round(displayTotalZoom() * 100)}%；手机端可在页面上双指捏合调整缩放比例，松手后自动保存并同步。`;
    }
    for (const button of document.querySelectorAll('#displayDensity .cx-seg-btn')) {
      const active = button.dataset.density === state.conversationDensity;
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    const densityHint = $('displayDensityHint');
    if (densityHint) {
      densityHint.textContent = `选择 Agent 工具调用在对话中显示的详细程度。${densityDescription(state.conversationDensity)}`;
    }
    const displayVoiceInput = $('displayVoiceInput');
    if (displayVoiceInput) displayVoiceInput.checked = state.voiceButtons.input === true;
    const displayVoiceChat = $('displayVoiceChat');
    if (displayVoiceChat) displayVoiceChat.checked = state.voiceButtons.chat === true;
    const displayHomeLast = $('displayHomeLast');
    if (displayHomeLast) displayHomeLast.checked = state.homeSections.showLast !== false;
    const displayHomeActive = $('displayHomeActive');
    if (displayHomeActive) displayHomeActive.checked = state.homeSections.showActive !== false;
    const displayHomeActiveLimit = $('displayHomeActiveLimit');
    if (displayHomeActiveLimit) {
      const count = String(state.homeSections.activeCount);
      if (displayHomeActiveLimit.value !== count) displayHomeActiveLimit.value = count;
      const activeOff = state.homeSections.showActive === false;
      displayHomeActiveLimit.disabled = activeOff;
      displayHomeActiveLimit.closest('.cx-field')?.classList.toggle('is-disabled', activeOff);
    }
  }

  let appliedDisplayZoom = 0;

  function applyDisplayScale({relayout = true} = {}) {
    const root = document.documentElement;
    const nextZoom = displayTotalZoom();
    // 字体大小 / 缩放比例变化时：把跳转按钮组当前屏幕位置冻结成视觉坐标，
    // 缩放后不再移动它（固定屏幕位置）。
    if (appliedDisplayZoom > 0 && Math.abs(nextZoom - appliedDisplayZoom) > 0.0001) {
      freezeJumpPosition();
    }
    appliedDisplayZoom = nextZoom;
    root.style.setProperty('--cx-zoom', String(nextZoom));
    root.style.setProperty('--cx-code-scale', String(state.codeFontSize / 100));
    applyJumpZoom();
    root.dataset.fontSize = String(state.fontSize);
    root.dataset.zoom = String(state.zoom);
    root.dataset.codeFontSize = String(state.codeFontSize);
    updateCompactMode();
    updateDisplayControls();
    syncWorkspaceLayoutOnResize();
    if (!relayout) return;
    // 缩放改变后，依赖视口/视觉坐标的布局重新钳制与测量
    applySidebarWidth();
    applyJumpPosition();
    syncComposerHeight();
    syncComposerOffset();
    updateCloseListButton();
    scheduleJump();
  }

  // 桌面端按「有效宽度 = 视口宽 / 总缩放」复用 860px 响应式断点：
  // 放大后有效宽度不足时进入紧凑模式（隐藏侧栏，菜单按钮呼出浮层侧栏），
  // 避免两栏布局在窄有效宽度下挤压顶栏与输入框。
  function isCompactMode() {
    return document.documentElement.dataset.compact === '1';
  }

  function updateCompactMode() {
    const root = document.documentElement;
    const app = $('app');
    const effectiveWidth = Number(window.innerWidth) / displayTotalZoom();
    const compact = !isMobileView() && effectiveWidth <= 860;
    if (compact) {
      root.dataset.compact = '1';
      if (app && !app.dataset.compactSidebar) app.dataset.compactSidebar = 'hidden';
    } else {
      delete root.dataset.compact;
      if (app) delete app.dataset.compactSidebar;
    }
    // 有效宽度极窄时（手机高倍率捏合/滑块放大）分层收紧布局：
    // tight（≤340px）收起次要信息与多列、ultra（≤210px）让位输入行与弹窗按钮
    if (effectiveWidth <= 340) root.dataset.zoomTight = '1';
    else delete root.dataset.zoomTight;
    if (effectiveWidth <= 210) root.dataset.zoomUltra = '1';
    else delete root.dataset.zoomUltra;
    return compact;
  }

  function compactSidebarOpen() {
    return isCompactMode() && $('app')?.dataset.compactSidebar === 'shown';
  }

  function closeCompactSidebar() {
    const app = $('app');
    if (app && app.dataset.compactSidebar === 'shown') {
      app.dataset.compactSidebar = 'hidden';
      updateCloseListButton();
    }
  }

  // 手机端左侧栏抽屉（首页左上角打开，右→左滑动 / 遮罩 / 返回键关闭）
  // 由首页系统返回手势打开时（fromBackGesture）不占浮层历史条目：历史停在首页基线条目上，
  // 下一次返回由浏览器/PWA 原生退出页面（见「首页返回守卫」）。
  let drawerOpenedByBackGesture = false;
  // 抽屉关闭时的滑出动画：data-drawer 立即清除（状态同步），侧栏元素暂时挂
  // .cx-drawer-out 播放退场动画，结束后移除（与打开时的 cx-drawer-in 衔接）。
  let drawerOutTimer = null;
  const DRAWER_OUT_MS = 240;

  function sidebarDrawerOpen() {
    return isMobileView() && $('app')?.dataset.drawer === 'shown';
  }

  function openSidebarDrawer({fromBackGesture = false} = {}) {
    if (!isMobileView()) return;
    const app = $('app');
    if (!app || app.dataset.drawer === 'shown') return;
    cancelSessionSwipe();
    closeSwipedSessions();
    const sidebar = document.querySelector('.cx-sidebar');
    if (sidebar) {
      if (drawerOutTimer) { clearTimeout(drawerOutTimer); drawerOutTimer = null; }
      sidebar.classList.remove('cx-drawer-out');
    }
    if (!fromBackGesture) armHomeGuard();
    drawerOpenedByBackGesture = fromBackGesture === true;
    app.dataset.drawer = 'shown';
    const backdrop = $('sidebarBackdrop');
    if (backdrop) backdrop.hidden = false;
    document.body.classList.add('cx-drawer-open');
    updateCloseListButton();
    if (!fromBackGesture) trackOverlayOpen('sidebarDrawer', closeSidebarDrawer);
  }

  function closeSidebarDrawer() {
    const app = $('app');
    if (!app || app.dataset.drawer !== 'shown') return;
    const tracked = overlays.some((entry) => entry.id === 'sidebarDrawer');
    const sidebar = document.querySelector('.cx-sidebar');
    if (sidebar && isMobileView()) {
      if (drawerOutTimer) clearTimeout(drawerOutTimer);
      sidebar.classList.add('cx-drawer-out');
      drawerOutTimer = setTimeout(() => {
        sidebar.classList.remove('cx-drawer-out');
        drawerOutTimer = null;
      }, DRAWER_OUT_MS);
    }
    delete app.dataset.drawer;
    const backdrop = $('sidebarBackdrop');
    if (backdrop) backdrop.hidden = true;
    document.body.classList.remove('cx-drawer-open');
    drawerOpenedByBackGesture = false;
    updateCloseListButton();
    trackOverlayClosed('sidebarDrawer');
    // 返回手势打开的抽屉不占历史条目：关闭后重新压入首页守卫，下一次返回仍先开侧栏。
    if (!tracked) scheduleArmHomeGuard();
  }

  function saveDisplayLocal() {
    try {
      localStorage.setItem(FONT_SIZE_STORAGE, String(state.fontSize));
      localStorage.setItem(ZOOM_STORAGE, String(state.zoom));
      localStorage.setItem(CODE_FONT_SIZE_STORAGE, String(state.codeFontSize));
    } catch { /* storage is optional */ }
  }

  function readStoredSize(key, min, max) {
    try {
      const raw = localStorage.getItem(key);
      if (raw === null || raw === '') return null;
      const numeric = Number(raw);
      if (!Number.isFinite(numeric)) return null;
      return clampSizePercent(numeric, min, max);
    } catch { return null; }
  }

  function initDisplaySettings() {
    const storedFont = readStoredSize(FONT_SIZE_STORAGE, FONT_SIZE_MIN, FONT_SIZE_MAX);
    if (storedFont !== null) state.fontSize = storedFont;
    const storedZoom = readStoredSize(ZOOM_STORAGE, ZOOM_MIN, ZOOM_MAX);
    if (storedZoom !== null) state.zoom = storedZoom;
    const storedCodeFont = readStoredSize(CODE_FONT_SIZE_STORAGE, CODE_FONT_SIZE_MIN, CODE_FONT_SIZE_MAX);
    if (storedCodeFont !== null) state.codeFontSize = storedCodeFont;
    try {
      const storedDensity = normalizeDensity(localStorage.getItem(DENSITY_STORAGE) || '');
      if (storedDensity) state.conversationDensity = storedDensity;
    } catch { /* storage is optional */ }
    applyDensityAttribute();
    for (const button of document.querySelectorAll('.cx-display-toggle')) {
      if (button.firstChild) continue;
      button.append(svgIcon('gear'));
    }
    applyDisplayScale({relayout: false});
  }

  // 本地即时应用（滑块拖动 / 双指捏合）；sync=true 时才写入服务端
  function applyDisplayValue(key, raw, {sync = false} = {}) {
    const next = key === 'fontSize' ? clampFontSize(raw) : (key === 'codeFontSize' ? clampCodeFontSize(raw) : clampZoom(raw));
    const changed = state[key] !== next;
    if (changed) {
      state[key] = next;
      saveDisplayLocal();
      applyDisplayScale();
    } else {
      updateDisplayControls();
    }
    if (sync) queueSettingSync(key, next);
    return changed;
  }

  function resetDisplaySettings() {
    let changed = false;
    if (state.fontSize !== FONT_SIZE_DEFAULT) { state.fontSize = FONT_SIZE_DEFAULT; changed = true; }
    if (state.zoom !== ZOOM_DEFAULT) { state.zoom = ZOOM_DEFAULT; changed = true; }
    if (state.codeFontSize !== CODE_FONT_SIZE_DEFAULT) { state.codeFontSize = CODE_FONT_SIZE_DEFAULT; changed = true; }
    if (state.conversationDensity !== DENSITY_DEFAULT) {
      state.conversationDensity = DENSITY_DEFAULT;
      resetFoldStateForDensity();
      try { localStorage.setItem(DENSITY_STORAGE, state.conversationDensity); } catch { /* storage is optional */ }
      applyDensityAttribute();
      changed = true;
      if (state.data?.trace) render(state.data);
    }
    if (state.voiceButtons.input || state.voiceButtons.chat) {
      state.voiceButtons = {...VOICE_BUTTONS_DEFAULT};
      saveVoiceButtonsLocal();
      applyVoiceButtonsVisibility();
      changed = true;
    }
    if (JSON.stringify(state.homeSections) !== JSON.stringify(HOME_SECTIONS_DEFAULT)) {
      state.homeSections = {...HOME_SECTIONS_DEFAULT};
      state.homeActiveExpanded = false;
      saveHomeSectionsLocal();
      refreshHomeSections();
      changed = true;
    }
    if (changed) {
      saveDisplayLocal();
      applyDisplayScale();
    }
    updateDisplayControls();
    queueSettingSync('fontSize', state.fontSize);
    queueSettingSync('zoom', state.zoom);
    queueSettingSync('codeFontSize', state.codeFontSize);
    queueSettingSync('conversationDensity', state.conversationDensity);
    queueSettingSync('voiceButtons', state.voiceButtons);
    queueSettingSync('homeSections', state.homeSections);
    const defaultKeywords = normalizeKeywordHighlight(null);
    if (JSON.stringify(state.keywordHighlight) !== JSON.stringify(defaultKeywords)) {
      state.keywordHighlight = defaultKeywords;
      saveKeywordHighlightLocal();
      refreshTimelineMarkdown();
      updateDisplayControls();
      queueSettingSync('keywordHighlight', defaultKeywords);
    }
  }

  let displaySettingsCloseTimer = null;
  let displaySettingsClosing = false;

  function openDisplaySettings() {
    closeSelectPicker();
    const modal = $('displaySettingsModal');
    if (!modal) return;
    if (displaySettingsCloseTimer) { clearTimeout(displaySettingsCloseTimer); displaySettingsCloseTimer = null; }
    displaySettingsClosing = false;
    modal.classList.remove('cx-modal-closing');
    updateDisplayControls();
    renderTemplateManager();
    renderFavoritesModal();
    modal.hidden = false;
    void modal.offsetWidth;
    trackOverlayOpen('displaySettingsModal', closeDisplaySettings);
  }

  function closeDisplaySettings(options = {}) {
    const modal = $('displaySettingsModal');
    const immediate = Boolean(options && options.immediate === true);
    resetDisplayTips();
    if (!modal || modal.hidden) {
      trackOverlayClosed('displaySettingsModal');
      return;
    }
    if (displaySettingsClosing && !immediate) return;
    trackOverlayClosed('displaySettingsModal');
    const finish = () => {
      if (displaySettingsCloseTimer) { clearTimeout(displaySettingsCloseTimer); displaySettingsCloseTimer = null; }
      displaySettingsClosing = false;
      modal.classList.remove('cx-modal-closing');
      modal.hidden = true;
    };
    if (immediate) { finish(); return; }
    displaySettingsClosing = true;
    modal.classList.add('cx-modal-closing');
    displaySettingsCloseTimer = setTimeout(finish, 230);
  }

  function resetDisplayTips() {
    for (const note of document.querySelectorAll('#displaySettingsModal .cx-tip-note')) note.hidden = true;
    for (const button of document.querySelectorAll('#displaySettingsModal .cx-tip-btn')) {
      button.classList.remove('is-open');
      button.setAttribute('aria-expanded', 'false');
    }
  }

  function setupDisplayTips() {
    for (const button of document.querySelectorAll('#displaySettingsModal .cx-tip-btn[data-tip]')) {
      if (!button.firstChild) button.append(svgIcon('question'));
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const note = $(button.dataset.tip || '');
        if (!note) return;
        const open = note.hidden;
        resetDisplayTips();
        note.hidden = !open;
        button.classList.toggle('is-open', open);
        button.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
    }
  }

  // ---------- formatting ----------
  const pad2 = (n) => String(n).padStart(2, '0');

  function clockText(ms) {
    if (!ms) return '—';
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return '—';
    const today = new Date();
    const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
    const hm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
    return sameDay ? hm : `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hm}`;
  }

  function dateTimeText(ms) {
    if (!ms) return '—';
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return '—';
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  }

  function durationText(ms) {
    if (ms === null || ms === undefined) return '—';
    const value = Number(ms);
    if (!Number.isFinite(value) || value < 0) return '—';
    if (value < 1000) return `${Math.round(value)}ms`;
    const seconds = value / 1000;
    if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
    const minutes = Math.floor(seconds / 60);
    const rest = Math.round(seconds % 60);
    if (minutes < 60) return `${minutes}m${rest ? ` ${rest}s` : ''}`;
    const hours = Math.floor(minutes / 60);
    return `${hours}h ${minutes % 60}m`;
  }

  function elapsedText(ms) {
    const seconds = Math.max(0, Math.floor(Number(ms) / 1000) || 0);
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ${pad2(seconds % 60)}s`;
    const hours = Math.floor(minutes / 60);
    return `${hours}h ${pad2(minutes % 60)}m`;
  }

  function tokenText(n) {
    const value = Number(n) || 0;
    if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
    if (value >= 1e3) return `${(value / 1e3).toFixed(1)}k`;
    return String(value);
  }

  function countText(n) {
    try { return (Number(n) || 0).toLocaleString('zh-CN'); } catch { return String(Number(n) || 0); }
  }

  function relativeText(ms) {
    if (ms < 5000) return '刚刚';
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return `${seconds} 秒前`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes} 分钟前`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} 小时前`;
    return `${Math.floor(hours / 24)} 天前`;
  }

  // ---------- DOM helpers (textContent / DOM nodes only) ----------
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function svgIcon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.4');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const add = (tag, attrs) => {
      const node = document.createElementNS(ns, tag);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      svg.append(node);
    };
    if (name === 'terminal') {
      add('path', {d: 'M2.5 4.5l4 3.5-4 3.5M8.2 11.5h5'});
    } else if (name === 'search') {
      add('circle', {cx: '7', cy: '7', r: '4'});
      add('path', {d: 'M10 10l3.5 3.5'});
    } else if (name === 'sparkle') {
      add('path', {d: 'M8 1.8l1.6 4.1 4.1 1.6-4.1 1.6L8 13.2l-1.6-4.1L2.3 7.5l4.1-1.6z', fill: 'currentColor', stroke: 'none'});
    } else if (name === 'globe') {
      add('circle', {cx: '8', cy: '8', r: '5.2'});
      add('path', {d: 'M2.8 8h10.4M8 2.8c1.7 1.5 2.6 3.3 2.6 5.2s-.9 3.7-2.6 5.2M8 2.8C6.3 4.3 5.4 6.1 5.4 8s.9 3.7 2.6 5.2'});
    } else if (name === 'question') {
      add('circle', {cx: '8', cy: '8', r: '5.2'});
      add('path', {d: 'M6.2 6.3a1.9 1.9 0 1 1 2.7 1.7c-.6.3-.9.8-.9 1.4'});
      add('circle', {cx: '8', cy: '11.4', r: '.5', fill: 'currentColor', stroke: 'none'});
    } else if (name === 'shield') {
      add('path', {d: 'M8 2c1.5.8 3 .9 4.5 1v3.6c0 3-1.8 5.3-4.5 6.6C5.3 11.9 3.5 9.6 3.5 6.6V3c1.5-.1 3-.2 4.5-1z'});
      add('path', {d: 'M8 5.6v2.7'});
      add('circle', {cx: '8', cy: '10.2', r: '.5', fill: 'currentColor', stroke: 'none'});
    } else if (name === 'quote') {
      add('path', {d: 'M5.4 4.6c-1.2.9-1.9 2.1-1.9 3.7v3.1h3V8.5H5c0-1 .5-1.8 1.4-2.4zM11.4 4.6c-1.2.9-1.9 2.1-1.9 3.7v3.1h3V8.5H11c0-1 .5-1.8 1.4-2.4z', fill: 'currentColor', stroke: 'none'});
    } else if (name === 'star') {
      add('path', {d: 'M8 2.3l1.8 3.5 3.9.6-2.8 2.7.7 3.9L8 11.2 4.4 13l.7-3.9L2.3 6.4l3.9-.6z'});
    } else if (name === 'chevron') {
      add('path', {d: 'M6 3.5L10.5 8 6 12.5'});
    } else if (name === 'chevronDown') {
      add('path', {d: 'M3.5 6L8 10.5 12.5 6'});
    } else if (name === 'arrowUp') {
      add('path', {d: 'M8 13V3.2M4.4 6.8L8 3.2l3.6 3.6'});
    } else if (name === 'arrowDown') {
      add('path', {d: 'M8 3v9.8M4.4 9.2L8 12.8l3.6-3.6'});
    } else if (name === 'arrowUpDown') {
      add('path', {d: 'M5.2 13.2V3.2M2.4 6L5.2 3.2 8 6M10.8 2.8v10M8 10L10.8 12.8 13.6 10'});
    } else if (name === 'undo') {
      add('path', {d: 'M5.6 2.4L2.6 5.4l3 3'});
      add('path', {d: 'M2.9 5.4h6.3a3.4 3.4 0 0 1 0 6.8H6.4'});
    } else if (name === 'commit') {
      add('circle', {cx: '8', cy: '8', r: '2.5'});
      add('path', {d: 'M8 1.8v3.7M8 10.5v3.7'});
    } else if (name === 'history') {
      add('path', {d: 'M3.2 8a4.8 4.8 0 1 0 1.5-3.5'});
      add('path', {d: 'M3 2.8v2.7h2.7M8 5.4V8l1.9 1.1'});
    } else if (name === 'checkCircle') {
      add('circle', {cx: '8', cy: '8', r: '5.6'});
      add('path', {d: 'M5.4 8.2l1.8 1.8 3.4-3.8'});
    } else if (name === 'file') {
      add('path', {d: 'M4 2.2h5l3 3v8.6H4z'});
      add('path', {d: 'M9 2.2v3h3'});
    } else if (name === 'list') {
      add('path', {d: 'M2.8 4.2l.9.9 1.6-1.8M2.8 8.2l.9.9 1.6-1.8M2.8 12.2l.9.9 1.6-1.8M8 4.3h5.2M8 8.3h5.2M8 12.3h5.2'});
    } else if (name === 'flag') {
      add('path', {d: 'M3.6 2.4v11.4M3.6 3.2h7.2l-1.6 2.6 1.6 2.6H3.6'});
    } else if (name === 'clock') {
      add('circle', {cx: '8', cy: '8', r: '5.2'});
      add('path', {d: 'M8 4.8V8l2.2 1.4'});
    } else if (name === 'database') {
      add('ellipse', {cx: '8', cy: '4', rx: '5', ry: '2'});
      add('path', {d: 'M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4M3 8c0 1.1 2.2 2 5 2s5-.9 5-2'});
    } else if (name === 'monitor') {
      add('rect', {x: '2.2', y: '3', width: '11.6', height: '8', rx: '1.5'});
      add('path', {d: 'M5.5 13.5h5M8 11v2.5'});
    } else if (name === 'devicesBack') {
      // 返回设备列表：大号返回箭头（24 网格、粗笔画，清晰醒目）
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('stroke-width', '2.2');
      add('path', {d: 'M19.6 12H4.8'});
      add('path', {d: 'M11.8 4.6 4.4 12l7.4 7.4'});
    } else if (name === 'wrench') {
      add('path', {d: 'M10.4 2.4a3.1 3.1 0 0 0-3.9 3.9L2.9 9.9a1.5 1.5 0 0 0 2.1 2.1l3.6-3.6a3.1 3.1 0 0 0 3.9-3.9L10.7 6.3 9.7 5.3z'});
    } else if (name === 'folder') {
      add('path', {d: 'M2.2 4.4c0-.7.5-1.2 1.2-1.2h2.8l1.3 1.5h5.1c.7 0 1.2.5 1.2 1.2v5.7c0 .7-.5 1.2-1.2 1.2H3.4c-.7 0-1.2-.5-1.2-1.2z'});
    } else if (name === 'menu') {
      add('path', {d: 'M2.5 4h11M2.5 8h11M2.5 12h11'});
    } else if (name === 'home') {
      add('path', {d: 'M2.6 7.4L8 3l5.4 4.4'});
      add('path', {d: 'M4.2 6.6V12a.9.9 0 0 0 .9.9h1.8V9.5h2.2v3.4h1.8a.9.9 0 0 0 .9-.9V6.6'});
    } else if (name === 'back') {
      add('path', {d: 'M10.5 3L5.5 8l5 5'});
    } else if (name === 'stop') {
      add('rect', {x: '4', y: '4', width: '8', height: '8', rx: '1.4', fill: 'currentColor', stroke: 'none'});
    } else if (name === 'close') {
      add('path', {d: 'M4 4l8 8M12 4l-8 8'});
    } else if (name === 'expand') {
      add('path', {d: 'M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5L9 7M2.5 13.5L7 9'});
    } else if (name === 'collapse') {
      add('path', {d: 'M13.5 6.5h-4v-4M2.5 9.5h4v4M9.5 6.5l4-4M6.5 9.5l-4 4'});
    } else if (name === 'mic') {
      add('rect', {x: '6', y: '2.2', width: '4', height: '6.4', rx: '2'});
      add('path', {d: 'M4.2 7.6a3.8 3.8 0 0 0 7.6 0M8 11.6v2.2M5.8 13.8h4.4'});
    } else if (name === 'phone') {
      add('path', {d: 'M5.3 2.5c.5-.1.9.2 1.1.6l.8 2.1c.1.4.1.8-.2 1.1l-1 .9c.7 1.6 2 2.9 3.6 3.6l.9-1c.3-.3.7-.4 1.1-.2l2.1.8c.4.2.7.6.6 1.1l-.4 2.1c-.1.5-.5.8-1 .8C7.2 14.6 1.5 8.9 1.8 3.4c0-.5.3-.9.8-1z'});
    } else if (name === 'wave') {
      add('path', {d: 'M2.4 6.2v3.6M4.6 4.2v7.6M6.8 2.6v10.8M9 4.8v6.4M11.2 3.6v8.8M13.4 5.8v4.4'});
    } else if (name === 'pin') {
      add('path', {d: 'M9.6 2.2l4.2 4.2-1.9 1.9-1.2-1.2-2.4 2.4.3 2.1-1 1-2-2-2.4 2.4-.9-.9 2.4-2.4-2-2 1-1 2.1.3 2.4-2.4-1.2-1.2z'});
    } else if (name === 'grip') {
      add('circle', {cx: '6', cy: '4', r: '.8', fill: 'currentColor', stroke: 'none'});
      add('circle', {cx: '10', cy: '4', r: '.8', fill: 'currentColor', stroke: 'none'});
      add('circle', {cx: '6', cy: '8', r: '.8', fill: 'currentColor', stroke: 'none'});
      add('circle', {cx: '10', cy: '8', r: '.8', fill: 'currentColor', stroke: 'none'});
      add('circle', {cx: '6', cy: '12', r: '.8', fill: 'currentColor', stroke: 'none'});
      add('circle', {cx: '10', cy: '12', r: '.8', fill: 'currentColor', stroke: 'none'});
    } else if (name === 'plus') {
      add('path', {d: 'M8 3v10M3 8h10'});
    } else if (name === 'more') {
      add('circle', {cx: '3.5', cy: '8', r: '.9', fill: 'currentColor', stroke: 'none'});
      add('circle', {cx: '8', cy: '8', r: '.9', fill: 'currentColor', stroke: 'none'});
      add('circle', {cx: '12.5', cy: '8', r: '.9', fill: 'currentColor', stroke: 'none'});
    } else if (name === 'layers') {
      add('path', {d: 'M8 2.5l5.5 3L8 8.5 2.5 5.5zM2.5 8L8 11l5.5-3M2.5 10.5L8 13.5l5.5-3'});
    } else if (name === 'moon') {
      add('path', {d: 'M13 9.6A5.3 5.3 0 0 1 6.4 3a5.3 5.3 0 1 0 6.6 6.6z'});
    } else if (name === 'sun') {
      add('circle', {cx: '8', cy: '8', r: '3'});
      add('path', {d: 'M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1'});
    } else if (name === 'sliders') {
      add('path', {d: 'M2.2 5h6.3M11.5 5h2.3M2.2 11h2.3M6.5 11h7.3'});
      add('circle', {cx: '10', cy: '5', r: '1.6'});
      add('circle', {cx: '5', cy: '11', r: '1.6'});
    } else if (name === 'gear') {
      add('path', {d: 'M 8.15 1.33 h -0.29 a 1.33 1.33 0 0 0 -1.33 1.33 v 0.12 a 1.33 1.33 0 0 1 -0.67 1.15 l -0.29 0.17 a 1.33 1.33 0 0 1 -1.33 0 l -0.1 -0.05 a 1.33 1.33 0 0 0 -1.82 0.49 l -0.15 0.25 a 1.33 1.33 0 0 0 0.49 1.82 l 0.1 0.07 a 1.33 1.33 0 0 1 0.67 1.15 v 0.34 a 1.33 1.33 0 0 1 -0.67 1.16 l -0.1 0.06 a 1.33 1.33 0 0 0 -0.49 1.82 l 0.15 0.25 a 1.33 1.33 0 0 0 1.82 0.49 l 0.1 -0.05 a 1.33 1.33 0 0 0 1.33 0 l 0.29 0.17 a 1.33 1.33 0 0 1 0.67 1.15 V 13.33 a 1.33 1.33 0 0 0 1.33 1.33 h 0.29 a 1.33 1.33 0 0 0 1.33 -1.33 v -0.12 a 1.33 1.33 0 0 1 0.67 -1.15 l 0.29 -0.17 a 1.33 1.33 0 0 1 1.33 0 l 0.1 0.05 a 1.33 1.33 0 0 0 1.82 -0.49 l 0.15 -0.26 a 1.33 1.33 0 0 0 -0.49 -1.82 l -0.1 -0.05 a 1.33 1.33 0 0 1 -0.67 -1.16 v -0.33 a 1.33 1.33 0 0 1 0.67 -1.16 l 0.1 -0.06 a 1.33 1.33 0 0 0 0.49 -1.82 l -0.15 -0.25 a 1.33 1.33 0 0 0 -1.82 -0.49 l -0.1 0.05 a 1.33 1.33 0 0 1 -1.33 0 l -0.29 -0.17 a 1.33 1.33 0 0 1 -0.67 -1.15 V 2.67 a 1.33 1.33 0 0 0 -1.33 -1.33 z'});
      add('circle', {cx: '8', cy: '8', r: '2'});
    } else if (name === 'trash') {
      add('path', {d: 'M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.2h5.8l.6-8.2M6.8 7v3.6M9.2 7v3.6'});
    } else if (name === 'shield') {
      add('path', {d: 'M8 2.2l4.6 1.8v3.5c0 2.7-1.8 4.9-4.6 6.3-2.8-1.4-4.6-3.6-4.6-6.3V4z'});
      add('path', {d: 'M8 5.6v2.6'});
      add('circle', {cx: '8', cy: '10.2', r: '.55', fill: 'currentColor', stroke: 'none'});
    } else if (name === 'image') {
      add('rect', {x: '2.2', y: '3', width: '11.6', height: '10', rx: '2'});
      add('circle', {cx: '5.7', cy: '6.4', r: '1.1'});
      add('path', {d: 'M2.8 11.4l3.3-3 2.3 2 2.1-1.9 2.7 2.5'});
    } else if (name === 'camera') {
      add('path', {d: 'M2.2 5.4c0-.8.6-1.4 1.4-1.4h1.5l1-1.4h3.8l1 1.4h1.5c.8 0 1.4.6 1.4 1.4v6.2c0 .8-.6 1.4-1.4 1.4H3.6c-.8 0-1.4-.6-1.4-1.4z'});
      add('circle', {cx: '8', cy: '8.6', r: '2.4'});
    } else if (name === 'skill') {
      add('path', {d: 'M8 2.1l5.4 2.9v6L8 13.9l-5.4-2.9v-6zM2.8 5.2L8 8l5.2-2.8M8 8v5.8'});
    } else if (name === 'command') {
      add('path', {d: 'M3.2 4.6l3.9 3.4-3.9 3.4M8.4 11.4h4.4'});
    } else if (name === 'plan') {
      add('path', {d: 'M3.2 12.8l1.6-4.4L11 2.3l2.7 2.7-6.1 6.2z'});
      add('path', {d: 'M9.6 3.7l2.7 2.7M4.8 8.4l2.8 2.8'});
    } else if (name === 'download') {
      add('path', {d: 'M8 2.6v7.2M5.2 7.2L8 10l2.8-2.8M3 12.8h10'});
    } else if (name === 'rotate') {
      add('path', {d: 'M13 8a5 5 0 1 1-1.46-3.54'});
      add('path', {d: 'M13.1 2.4v3.1h-3.1'});
    } else if (name === 'flip') {
      add('path', {d: 'M8 2.4v11.2'});
      add('path', {d: 'M6.3 4.7L3 8l3.3 3.3zM9.7 4.7L13 8l-3.3 3.3z'});
    } else if (name === 'branch') {
      add('circle', {cx: '4.3', cy: '3.4', r: '1.4'});
      add('circle', {cx: '11.7', cy: '3.4', r: '1.4'});
      add('circle', {cx: '4.3', cy: '12.6', r: '1.4'});
      add('path', {d: 'M4.3 4.8v6.4M11.7 4.8c0 2.5-2.3 3.3-3.8 3.5'});
    } else if (name === 'refresh') {
      add('path', {d: 'M13 8a5 5 0 1 1-1.5-3.5'});
      add('path', {d: 'M13.2 2.2v2.9h-2.9'});
    } else if (name === 'check') {
      add('path', {d: 'M3.2 8.4l3 3 6.6-6.8'});
    } else if (name === 'minus') {
      add('path', {d: 'M3.2 8h9.6'});
    } else if (name === 'link') {
      add('path', {d: 'M6.8 9.2a2.3 2.3 0 0 0 3.2 0l2-2a2.3 2.3 0 0 0-3.2-3.2l-.7.7M9.2 6.8a2.3 2.3 0 0 0-3.2 0l-2 2a2.3 2.3 0 0 0 3.2 3.2l.7-.7'});
    } else if (name === 'copy') {
      add('rect', {x: '5.4', y: '5.4', width: '8.2', height: '8.2', rx: '1.7'});
      add('path', {d: 'M10.6 5.4V4.5c0-.9-.7-1.6-1.6-1.6H4.5c-.9 0-1.6.7-1.6 1.6V9c0 .9.7 1.6 1.6 1.6h.9'});
    } else if (name === 'edit') {
      add('path', {d: 'M10.6 2.8l2.6 2.6-7.6 7.6H3v-2.6z'});
      add('path', {d: 'M9.1 4.3l2.6 2.6'});
    } else {
      add('circle', {cx: '8', cy: '8', r: '4.5'});
    }
    return svg;
  }

  function iconSpan(name, className = '') {
    const span = el('span', `cx-icon${className ? ` ${className}` : ''}`);
    span.append(svgIcon(name));
    return span;
  }

  function spinnerSpan() {
    const span = el('span', 'cx-spinner');
    span.setAttribute('aria-hidden', 'true');
    return span;
  }

  function splitLines(text) {
    const normalized = String(text ?? '').replace(/\r\n/g, '\n');
    if (!normalized) return [];
    const lines = normalized.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    return lines;
  }

  function firstNonEmptyLine(text) {
    for (const line of String(text || '').split(/\r?\n/)) {
      if (line.trim()) return line.trim();
    }
    return '';
  }

  function splitPath(path) {
    const raw = String(path || '').trim();
    const parts = raw.split(/[\\/]+/).filter(Boolean);
    const name = parts.pop() || raw || '文件';
    const tail = parts.slice(-3);
    const dir = tail.length ? `${parts.length > 3 ? '…/' : ''}${tail.join('/')}` : '';
    return {name, dir, full: raw};
  }

  function shortPathText(path) {
    const {name, dir} = splitPath(path);
    if (!dir) return name;
    return `${dir}/${name}`;
  }

  function fileBadge(path) {
    const ext = (/\.([A-Za-z0-9]+)$/.exec(String(path || ''))?.[1] || '').toLowerCase();
    const badge = el('span', 'cx-ext', (ext || 'file').slice(0, 4).toUpperCase());
    badge.dataset.ext = ext || 'file';
    return badge;
  }

  // ---------- file references in prose ----------
  const FILE_REF_EXTENSIONS = new Set([
    'tsx', 'ts', 'jsx', 'js', 'mjs', 'cjs', 'jsonc', 'json', 'md', 'markdown', 'mdx', 'mdc',
    'py', 'pyi', 'php', 'java', 'kt', 'kts', 'go', 'rs', 'rb', 'cs', 'swift', 'm', 'mm',
    'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'vue', 'svelte', 'astro', 'html', 'htm',
    'css', 'scss', 'sass', 'less', 'styl', 'xml', 'svg', 'yml', 'yaml', 'toml', 'ini',
    'cfg', 'conf', 'properties', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'sql',
    'graphql', 'gql', 'proto', 'prisma', 'lock', 'txt', 'rst', 'adoc', 'csv', 'tsv',
    'diff', 'patch', 'gradle', 'groovy', 'dart', 'lua', 'pl', 'r', 'scala', 'clj', 'ex',
    'exs', 'erl', 'elm', 'hs', 'fs', 'fsx', 'vb', 'asm'
  ]);
  const FILE_REF_SPECIAL = new Set([
    'dockerfile', 'makefile', 'jenkinsfile', 'gemfile', 'rakefile', 'procfile', 'vagrantfile',
    'containerfile', 'cmakelists.txt', 'tiltfile', '.env', '.env.local', '.env.example',
    '.gitignore', '.dockerignore', '.editorconfig', '.npmrc', '.nvmrc', '.prettierrc',
    '.eslintrc', '.babelrc', '.htaccess', '.gitattributes'
  ]);
  const FILE_REF_TOKEN_RE = /(?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|[\\/])?(?:[A-Za-z0-9_.@+~-]+[\\/])*[A-Za-z0-9_.@+~-]+(?::\d+(?:[-–]\d+)?|#L\d+(?:-L?\d+)?)?/g;

  function parseFileRef(rawToken, {strict = false} = {}) {
    let original = String(rawToken ?? '').trim();
    if (!original || original.length > 320) return null;
    if (original.includes('://')) return null;
    if (!strict) original = original.replace(/[.,;:!?]+$/, '');
    if (!original) return null;
    let filePath = original.replace(/^@+/, '');
    let line = 0;
    let lineEnd = 0;
    const suffix = /(?::(\d+)(?:[-–](\d+))?|#L(\d+)(?:-L?(\d+))?)$/.exec(original);
    if (suffix) {
      filePath = original.slice(0, suffix.index);
      line = Number(suffix[1] || suffix[3]) || 0;
      lineEnd = Number(suffix[2] || suffix[4]) || line;
    }
    if (!filePath || /^[\\/]+$/.test(filePath)) return null;
    if (/[\s*?<>|"'{}\[\]()]/.test(filePath)) return null;
    const domainHead = /^([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)[\\/]/.exec(filePath);
    if (domainHead && /^(?:com|org|net|io|dev|ai|cn|co|app|me|tv|info|edu|gov)$/i.test(domainHead[1].split('.').pop() || '')) return null;
    const base = (filePath.split(/[\\/]/).pop() || '').toLowerCase();
    const special = FILE_REF_SPECIAL.has(base) || FILE_REF_SPECIAL.has(filePath.toLowerCase());
    if (base.startsWith('.') && !base.slice(1).includes('.') && !FILE_REF_SPECIAL.has(base)) return null;
    const extMatch = /\.([a-z][a-z0-9]{0,11})$/i.exec(base);
    const ext = extMatch ? extMatch[1].toLowerCase() : '';
    if (!special && !FILE_REF_EXTENSIONS.has(ext)) return null;
    return {display: original, path: filePath, line, lineEnd};
  }

  function createFileRefNode(info, {code = false} = {}) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `cx-file-ref${code ? ' is-code' : ''}`;
    button.textContent = info.display;
    const range = info.line ? `（第 ${info.line}${info.lineEnd && info.lineEnd !== info.line ? `-${info.lineEnd}` : ''} 行）` : '';
    button.title = `点击预览文件：${info.path}${range}`;
    button.setAttribute('aria-label', `预览文件 ${info.path}${range}`);
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openFileRef(info);
    });
    return button;
  }

  function appendPlainSegment(parent, text, {code = false, keywords = true} = {}) {
    if (!text) return;
    // 代码段（行内代码）不做提醒词高亮；正文 / 思考默认高亮（可在调用方关闭）
    if (!code && keywords !== false) appendKeywordHighlighted(parent, text);
    else parent.append(document.createTextNode(text));
  }

  function appendPlainWithFileRefs(parent, text, {code = false, keywords = true} = {}) {
    const source = String(text ?? '');
    if (!source) return;
    FILE_REF_TOKEN_RE.lastIndex = 0;
    let last = 0;
    let match;
    while ((match = FILE_REF_TOKEN_RE.exec(source))) {
      if (!match[0] || match[0].length < 3) continue;
      const before = match.index > 0 ? source[match.index - 1] : '';
      if (before && /[A-Za-z0-9_./\\:@+~{}*?-]/.test(before)) continue;
      const info = parseFileRef(match[0]);
      if (!info) continue;
      if (match.index > last) appendPlainSegment(parent, source.slice(last, match.index), {code, keywords});
      parent.append(createFileRefNode(info, {code}));
      last = match.lastIndex;
    }
    if (last < source.length) appendPlainSegment(parent, source.slice(last), {code, keywords});
  }

  function appendCodeWithFileRefs(parent, text) {
    const trimmed = String(text ?? '').trim();
    const info = parseFileRef(trimmed, {strict: true});
    if (info && info.display === trimmed) {
      parent.append(createFileRefNode(info, {code: true}));
      return;
    }
    const code = el('code', 'cx-md-code');
    appendPlainWithFileRefs(code, text, {code: true});
    parent.append(code);
  }

  // ---------- safe Markdown rendering (DOM nodes only) ----------
  function appendInline(parent, text) {
    const source = String(text ?? '');
    const pattern = /(`+)([\s\S]*?)\1|\*\*([\s\S]+?)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
    let last = 0;
    let match;
    while ((match = pattern.exec(source))) {
      if (match.index > last) appendPlainWithFileRefs(parent, source.slice(last, match.index));
      if (match[2] !== undefined) {
        appendCodeWithFileRefs(parent, match[2].replace(/^ | $/g, ''));
      } else if (match[3] !== undefined) {
        const strong = document.createElement('strong');
        appendInline(strong, match[3]);
        parent.append(strong);
      } else if (match[4] !== undefined) {
        const link = document.createElement('a');
        link.href = match[5];
        link.target = '_blank';
        link.rel = 'noreferrer';
        link.className = 'cx-md-link';
        link.textContent = match[4];
        parent.append(link);
      }
      last = pattern.lastIndex;
    }
    if (last < source.length) appendPlainWithFileRefs(parent, source.slice(last));
  }

  function splitTableRow(line) {
    let text = String(line).trim();
    if (text.startsWith('|')) text = text.slice(1);
    if (text.endsWith('|')) text = text.slice(0, -1);
    return text.split('|').map((cell) => cell.trim());
  }

  // YAML frontmatter（.mdc 规则文件常见）：首行 --- 起，到下一个 --- 止；块内每一行都必须是
  // YAML 风格（key: value / 列表项 / 注释），否则视为普通正文不按 frontmatter 处理。
  function frontmatterLength(lines) {
    if (lines.length < 3 || !/^---\s*$/.test(lines[0])) return 0;
    for (let i = 1; i < lines.length; i += 1) {
      if (/^---\s*$/.test(lines[i])) return i > 1 ? i + 1 : 0;
      const line = lines[i];
      if (line.trim() && !/^(\s*[\w.-]+\s*:.*|\s+-.*|\s+#.*)$/.test(line)) return 0;
    }
    return 0;
  }

  // ---------- Markdown 代码块：语言标注 / 自动识别 + 高亮 ----------
  // 有语言标注按标注高亮；无标注时按内容启发式推断；超长代码块跳过高亮但仍显示语言角标。
  const MD_CODE_LANG_ALIASES = {
    typescript: 'ts', ts: 'ts', javascript: 'js', js: 'js', node: 'js', mjs: 'mjs', cjs: 'cjs',
    jsx: 'jsx', tsx: 'tsx',
    python: 'py', python3: 'py', py: 'py',
    shell: 'sh', sh: 'sh', bash: 'bash', zsh: 'zsh', shellscript: 'sh', console: 'terminal', terminal: 'terminal', shellsession: 'sh',
    json: 'json', jsonc: 'json', json5: 'json',
    sql: 'sql', mysql: 'sql', postgres: 'sql', postgresql: 'sql', sqlite: 'sql',
    html: 'html', htm: 'html', xml: 'xml', svg: 'xml', vue: 'vue', svelte: 'svelte',
    css: 'css', scss: 'scss', sass: 'scss', less: 'less',
    yaml: 'yml', yml: 'yml', toml: 'toml', ini: 'toml',
    php: 'php', php7: 'php', php8: 'php',
    go: 'go', golang: 'go', rust: 'rs', rs: 'rs', java: 'java', kotlin: 'kt', kt: 'kt',
    'c++': 'cpp', cpp: 'cpp', cxx: 'cpp', c: 'c', h: 'c', 'c#': 'cs', csharp: 'cs', cs: 'cs',
    swift: 'swift', dart: 'dart', ruby: 'rb', rb: 'rb', lua: 'lua', r: 'r', scala: 'scala', perl: 'pl', pl: 'pl',
    proto: 'proto', protobuf: 'proto', graphql: 'graphql', gql: 'graphql', prisma: 'prisma',
    dockerfile: 'dockerfile', makefile: 'makefile',
    diff: 'diff', patch: 'diff',
    markdown: 'md', md: 'md', mdx: 'mdx', mdc: 'mdc',
    text: 'text', txt: 'text', plaintext: 'text', plain: 'text', log: 'log',
    mermaid: 'mermaid'
  };
  // 这些语言不做 token 高亮（保持纯文本，仍显示语言角标）
  const MD_CODE_PLAIN_LANGS = new Set(['md', 'markdown', 'mdx', 'mdc', 'txt', 'text', 'log', 'diff', 'patch', 'mermaid', 'plain']);

  function normalizeMarkdownCodeLang(raw) {
    const text = String(raw || '').trim().toLowerCase().replace(/^language-/, '').replace(/^\{\.?|\}$/g, '');
    if (!text) return '';
    if (Object.hasOwn(MD_CODE_LANG_ALIASES, text)) return MD_CODE_LANG_ALIASES[text];
    if (/^[a-z0-9_+#.-]{1,16}$/.test(text)) return text;
    return '';
  }

  // 无语言标注时的启发式推断：只在信号明确时返回语言，否则保持纯文本降级。
  function inferMarkdownCodeLang(text) {
    const source = String(text || '').replace(/\r\n?/g, '\n');
    const trimmed = source.trim();
    if (!trimmed || trimmed.length > MD_CODE_HIGHLIGHT_MAX) return '';
    if (/^[\[{]/.test(trimmed) && /[\]}]$/.test(trimmed)) {
      try { JSON.parse(trimmed); return 'json'; } catch { /* not json */ }
    }
    if (/^<!doctype\s+html/i.test(trimmed) || /<html[\s>]/i.test(trimmed)) return 'html';
    if (/<\?php\b/.test(source)) return 'php';
    if (/^(?:diff --git |--- |\+\+\+ |@@ -\d)/m.test(source) && /^(?:@@|[+-])/m.test(source)) return 'diff';
    if (/^\s*(?:SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+(?:TABLE|INDEX|VIEW)|ALTER\s+TABLE|DROP\s+TABLE)\b/im.test(source)
      && /\b(?:FROM|INTO|SET|TABLE|WHERE|VALUES)\b/i.test(source)) return 'sql';
    if (/^#!\/bin\/(?:ba|z|da)?sh\b/m.test(source)) return 'sh';
    const lines = source.split('\n').map((line) => line.trim()).filter(Boolean);
    if (lines.length && lines.every((line) => /^\$ /.test(line))) return 'terminal';
    if (/^(?:from\s+[\w.]+\s+import\s+|import\s+\w+|def\s+\w+\s*\(|class\s+\w+[^:]*:\s*$)/m.test(source)) return 'py';
    if (/\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=|\bfunction\s+[A-Za-z_$][\w$]*\s*\(|=>\s*[{(]|\bimport\s+.+\s+from\s+['"]|\bexport\s+(?:default\s+)?(?:const|let|function|class|async)\b/.test(source)) {
      if (/\binterface\s+\w+|\btype\s+\w+\s*=|:\s*(?:string|number|boolean|void|unknown|any)\b/.test(source)) return 'ts';
      return 'js';
    }
    if (/^[.#@a-zA-Z][^{}\n]*\{\s*$/m.test(source) && /(^|\n)\s*[-a-zA-Z]+\s*:\s*[^;\n]+;/m.test(source)) return 'css';
    return '';
  }

  function appendMarkdownCodeTokens(pre, text, ext) {
    appendTokenSpans(pre, scanCodeTokens(text, ext));
  }

  function renderMarkdown(text) {
    const fragment = document.createDocumentFragment();
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    let i = 0;
    const frontmatter = frontmatterLength(lines);
    if (frontmatter) {
      const pre = el('pre', 'cx-md-pre cx-md-frontmatter');
      pre.append(el('code', '', lines.slice(0, frontmatter).join('\n')));
      fragment.append(pre);
      i = frontmatter;
    }
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i += 1; continue; }
      if (/^\s*```/.test(line)) {
        const fence = /^\s*```\s*([^\s`]*)/.exec(line);
        const annotated = normalizeMarkdownCodeLang(fence ? fence[1] : '');
        const buffer = [];
        i += 1;
        while (i < lines.length && !/^\s*```/.test(lines[i])) { buffer.push(lines[i]); i += 1; }
        if (i < lines.length) i += 1;
        const codeText = buffer.join('\n');
        const lang = annotated || inferMarkdownCodeLang(codeText);
        const pre = el('pre', 'cx-md-pre');
        if (lang) pre.dataset.lang = lang;
        if (lang && !MD_CODE_PLAIN_LANGS.has(lang) && codeText.length <= MD_CODE_HIGHLIGHT_MAX) {
          appendMarkdownCodeTokens(pre, codeText, lang);
        } else {
          pre.append(el('code', '', codeText));
        }
        fragment.append(pre);
        continue;
      }
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])) {
        const header = splitTableRow(line);
        const aligns = splitTableRow(lines[i + 1]).map((cell) => (/:\s*$/.test(cell) ? 'right' : (/^:/.test(cell) ? 'left' : '')));
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) { rows.push(splitTableRow(lines[i])); i += 1; }
        const wrap = el('div', 'cx-md-table-wrap');
        const table = el('table', 'cx-md-table');
        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        header.forEach((cell, index) => {
          const th = document.createElement('th');
          if (aligns[index]) th.style.textAlign = aligns[index];
          appendInline(th, cell);
          headRow.append(th);
        });
        thead.append(headRow);
        table.append(thead);
        if (rows.length) {
          const tbody = document.createElement('tbody');
          for (const row of rows) {
            const tr = document.createElement('tr');
            header.forEach((_, index) => {
              const td = document.createElement('td');
              if (aligns[index]) td.style.textAlign = aligns[index];
              appendInline(td, row[index] || '');
              tr.append(td);
            });
            tbody.append(tr);
          }
          table.append(tbody);
        }
        wrap.append(table);
        fragment.append(wrap);
        continue;
      }
      const heading = /^(#{1,4})\s+(.*)$/.exec(line);
      if (heading) {
        const node = document.createElement(`h${Math.min(heading[1].length + 1, 5)}`);
        node.className = 'cx-md-h';
        appendInline(node, heading[2]);
        fragment.append(node);
        i += 1;
        continue;
      }
      if (/^\s*([-*_])\s*\1\s*\1[\s-]*$/.test(line) && line.trim().length >= 3) {
        fragment.append(el('hr', 'cx-md-hr'));
        i += 1;
        continue;
      }
      if (/^\s*>\s?/.test(line)) {
        const buffer = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) { buffer.push(lines[i].replace(/^\s*>\s?/, '')); i += 1; }
        const quote = el('blockquote', 'cx-md-quote');
        const para = el('p', 'cx-md-p');
        appendInline(para, buffer.join('\n'));
        quote.append(para);
        fragment.append(quote);
        continue;
      }
      if (/^\s*[-*+]\s+/.test(line)) {
        const list = document.createElement('ul');
        list.className = 'cx-md-list';
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          const parts = [lines[i].replace(/^\s*[-*+]\s+/, '')];
          i += 1;
          while (i < lines.length && lines[i].trim() && /^\s{2,}/.test(lines[i])
            && !/^\s*[-*+]\s+/.test(lines[i]) && !/^\s*\d+[.)]\s+/.test(lines[i]) && !/^\s*```/.test(lines[i])) {
            parts.push(lines[i].trim());
            i += 1;
          }
          const li = document.createElement('li');
          appendInline(li, parts.join(' '));
          list.append(li);
        }
        fragment.append(list);
        continue;
      }
      if (/^\s*\d+[.)]\s+/.test(line)) {
        const list = document.createElement('ol');
        list.className = 'cx-md-list';
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          const parts = [lines[i].replace(/^\s*\d+[.)]\s+/, '')];
          i += 1;
          while (i < lines.length && lines[i].trim() && /^\s{2,}/.test(lines[i]) && !/^\s*\d+[.)]\s+/.test(lines[i])) {
            parts.push(lines[i].trim());
            i += 1;
          }
          const li = document.createElement('li');
          appendInline(li, parts.join(' '));
          list.append(li);
        }
        fragment.append(list);
        continue;
      }
      const para = [];
      while (i < lines.length && lines[i].trim()
        && !/^\s*(```|#{1,4}\s|>|[-*+]\s|\d+[.)]\s)/.test(lines[i])
        && !(lines[i].includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1]))) {
        para.push(lines[i]);
        i += 1;
      }
      if (!para.length) { para.push(lines[i]); i += 1; }
      const p = el('p', 'cx-md-p');
      appendInline(p, para.join('\n'));
      fragment.append(p);
    }
    return fragment;
  }

  // ---------- page state ----------
  const state = {
    follow: true,
    conversation: '',
    pane: 'detail',
    detailScroll: 0,
    sidebarVisible: true,
    sidebarWidth: 294,
    selected: '',
    selectedMain: undefined,
    etag: '',
    data: null,
    sessionsKey: '',
    sessionSearch: '',
    filterCollapsedProjects: new Set(),
    filterCollapsedGroups: new Set(),
    activeKey: '',
    projectExtra: new Map(),
    collapsedProjects: new Set(),
    collapsedGroups: new Set(),
    expandedPinnedSessions: new Set(),
    expandedSessionSubagents: new Set(),
    projectLayout: null,
    sessionListVersion: 0,
    folds: new Map(),
    seen: new Set(),
    moreOpen: new Set(),
    clockOffset: 0,
    loading: false,
    queued: false,
    pollTimer: null,
    firstRender: true,
    // 粘性跟随最新：由真实滚动事件维护，标记用户是否想追随最新内容。
    // 内容异步增高（live 卡、composer 留白、图片、后台挂起恢复）不会破坏它，
    // 只有用户上滑离开底部才置 false（见 syncStickFromScroll）。
    stickBottom: true,
    detailLoading: false,
    // 进入会话详情时的来源（'drawer' = 左侧栏抽屉），返回时据此回到上一页；
    // 以及首次渲染会话列表完成后只播放一次入场动画的标记。
    detailOrigin: '',
    listRevealDone: false,
    focusReturn: null,
    optionsCache: new Map(),
    askDrafts: new Map(),
    answeredInteractions: new Set(),
    answeredCalls: new Set(),
    answering: '',
    approving: '',
    approvalError: '',
    approvalResults: new Map(),
    composerSending: false,
    interrupting: false,
    forkingSessions: new Set(),
    interruptTarget: '',
    interruptStartedAt: 0,
    interruptRequest: null,
    composerNote: '',
    composerNoteKind: 'info',
    newSessionOpen: false,
    newSessionSending: false,
    newSessionMode: 'agent',
    newSessionWorkspace: '',
    newSessionModel: '',
    newSessionParameters: {},
    newSessionOptions: null,
    newSessionDraft: null,
    composerConversation: '',
    composerCollapsed: false,
    composerOptions: null,
    composerMode: 'agent',
    prePlanMode: 'agent',
    composerModel: '',
    composerParameters: {},
    pendingConversation: '',
    pendingStarted: 0,
    fullscreenMode: 'composer',
    fullscreenQueueTurnId: '',
    queueEditing: '',
    queueDrafts: new Map(),
    queueBusy: '',
    queueError: '',
    jumpPosition: null,
    fontSize: FONT_SIZE_DEFAULT,
    zoom: ZOOM_DEFAULT,
    codeFontSize: CODE_FONT_SIZE_DEFAULT,
    keywordHighlight: loadKeywordHighlight(),
    conversationDensity: DENSITY_DEFAULT,
    voiceButtons: loadVoiceButtons(),
    homeSections: loadHomeSections(),
    homeActiveExpanded: false,
    homeQuickKey: '',
    promptTemplates: loadPromptTemplates(),
    favorites: loadFavorites(),
    // 消息引用回复：{stepId, kind, text}（截断 ~300 字）；发送成功 / 取消 / 切换会话时清空
    composerQuote: null,
    // 会话列表「待授权 / 待提问」提示（GET api/execution/interactions/pending）：
    // {[conversationId]: {approval, question}}，按会话 id 查询，轮询更新。
    pendingInteractions: {},
    pendingInteractionsSig: '',
    voicePrefs: loadVoicePrefs(),
    voiceStatus: null,
    voiceStatusAt: 0,
    voiceStatusFetching: null,
    voice: {
      inputRecording: false,
      inputBusy: false,
      inputPhase: 'idle',
      inputPartial: '',
      inputChunks: [],
      inputMaxTimer: null,
      inputTimerId: null,
      inputWaveTimerId: null,
      inputStartedAt: 0,
      inputSeq: 0,
      inputStream: null,
      capture: null,
      callId: '',
      callState: 'idle',
      callMode: 'half',
      callAbort: null,
      muted: false,
      playback: null,
      playbackTimer: null,
      speakingTimer: null,
      uploadStream: null,
      uploadTimer: null,
      pcmQueue: null,
      pcmQueueBytes: 0,
      assistantLine: null,
      captureContext: null,
      callStartedAt: 0,
      timerId: null,
      waveTimerId: null,
      level: 0,
      activity: '',
      speakingUntil: 0,
      transcript: [],
      assistantDraft: '',
      recordId: '',
      callTitle: '',
      callSessionId: '',
      callWorkspace: '',
      audioFormat: 'pcmu',
      audioRate: 8000,
      pushAudio: null,
      uploadFailures: 0,
      recordView: '',
      recordModalOpen: false,
      micLabels: {}
    },
    sessionHistory: {
      open: false,
      projectKey: '',
      projectName: '',
      projectPath: '',
      sessions: [],
      hasMore: false,
      total: 0,
      loading: false,
      loadingAll: false,
      error: '',
      search: '',
      generation: 0,
      underDetail: false,
      cache: new Map()
    },
    foldOverrides: new Map(),
    foldReset: false,
    mdPreview: new Set(),
    fileChanges: new Map(),
    fileViewer: null,
    workspace: {
      open: false,
      stack: [],
      seq: 0,
      conversationId: '',
      workspace: '',
      status: null,
      statusLoading: false,
      statusError: '',
      tree: new Map(),
      expanded: new Set(),
      search: {query: '', results: [], loading: false, error: ''},
      searchSeq: 0,
      searchTimer: null,
      commits: null,
      commitsLoading: false,
      commitsError: '',
      commitDetail: null,
      commitDetailLoading: false,
      commitDetailError: '',
      branches: null,
      branchesLoading: false,
      branchesError: '',
      pr: null,
      prLoading: false,
      prError: '',
      sourceTab: 'changes',
      branchCompare: null,
      branchCompareError: '',
      actionsSheetOpen: false,
      commitMessage: '',
      commitMessageGenerating: false,
      commitMessageUndo: null,
      commitMessageController: null,
      busy: '',
      pollTimer: null,
      lastSig: '',
      preview: null,
      previewSeq: 0,
      sideSig: ''
    },
    sessionRename: null,
    sessionRenameSaving: false,
    attachments: new Map(),
    imageViewer: null,
    error: '',
    tokenStale: false,
    awaitingAccess: false,
    settingsVersion: null,
    serverSettingsVersion: 0,
    settingsSynced: false,
    settingsFetching: false,
    settingsQueued: false,
    settingsMigrated: false,
    pendingNewSessionPrefs: null,
    mode: null,
    activeUiId: '',
    caches: {
      overview: {data: null, etag: '', at: 0},
      conversations: new Map()
    },
    // P1.5 SSE 状态机：首帧/看门狗、seq 去重、退避重连与 1s /live 回退轮询。
    stream: {
      enabled: false,
      localDisabled: false,
      status: 'idle',
      generation: 0,
      attempt: 0,
      conversationId: '',
      controller: null,
      reader: null,
      decoder: null,
      buffer: '',
      lastSeq: -1,
      helloSeen: false,
      failures: 0,
      retryDelayMs: 1000,
      retryTimer: null,
      watchdogTimer: null,
      firstFrameTimer: null,
      pendingTraceRevision: '',
      pendingTraceRevisionId: '',
      authRetried: false,
      fallbackActive: false
    },
    _renderedTrace: null,
    _renderedConversationId: '',
    _restoreScroll: null,
    _forceTimeline: false
  };

  // ---------- access session: input gate → POST /api/execution/auth → in-memory token ----------
  // Pick one of three modes first, then the card shows the matching fields:
  //   key   连接密钥（只填连接密钥）
  //   code  动态密码（只填 6 位动态码或恢复码，无密钥 — 服务端在已启用的仅动态密码设备中匹配）
  //   both  连接密钥 + 动态密码（两个输入框，双因素）
  // Legacy #k= links still work: the hash is read once and cleared. The key
  // never leaves memory.
  const ACCESS_MODE_STORAGE = 'bridge-execution-access-mode';
  const ACCESS_MODES = ['key', 'code', 'both'];
  const accessFlow = {mode: 'key', key: '', recovery: false};
  let accessSubmitBusy = false;

  function storedAccessMode() {
    try {
      const value = localStorage.getItem(ACCESS_MODE_STORAGE);
      return ACCESS_MODES.includes(value) ? value : 'key';
    } catch { return 'key'; }
  }

  function rememberAccessMode(mode) {
    try { localStorage.setItem(ACCESS_MODE_STORAGE, ACCESS_MODES.includes(mode) ? mode : 'key'); } catch { /* storage is optional */ }
  }

  function resetAccessFlow() {
    accessFlow.mode = 'key';
    accessFlow.key = '';
    accessFlow.recovery = false;
    const keyInput = $('accessGateInput');
    if (keyInput) keyInput.value = '';
    const totpInput = $('accessGateTotpInput');
    if (totpInput) totpInput.value = '';
  }

  function authHeaders(extra = {}) {
    return {[TOKEN_HEADER]: TOKEN, 'content-type': 'application/json', ...extra};
  }

  function hashAccessKey() {
    try {
      const raw = location.hash.startsWith('#') ? location.hash.slice(1) : location.hash;
      if (!raw) return '';
      const value = new URLSearchParams(raw).get('k') || '';
      return /^[A-Za-z0-9_-]{16,64}$/.test(value) ? value : '';
    } catch { return ''; }
  }

  function clearAccessHash() {
    try {
      if (!location.hash) return;
      history.replaceState(history.state, '', location.pathname + location.search);
    } catch { /* history is optional */ }
  }

  async function requestToken(accessKey, totp = '') {
    const headers = {'content-type': 'application/json'};
    if (accessKey) headers[ACCESS_KEY_HEADER] = accessKey;
    const options = {method: 'POST', headers, cache: 'no-store'};
    if (totp) options.body = JSON.stringify({totp});
    const response = await fetch(apiPath('api/execution/auth'), options);
    let data = null;
    try { data = await response.json(); } catch { /* handled below */ }
    if (response.ok && data && data.ok && typeof data.token === 'string') {
      TOKEN = data.token;
      return data;
    }
    const error = new Error(data?.error || ('HTTP ' + response.status));
    error.status = response.status;
    error.code = typeof data?.code === 'string' ? data.code : '';
    error.mode = typeof data?.mode === 'string' ? data.mode : '';
    throw error;
  }

  function setAccessNote(message = '', tone = '') {
    const note = $('accessGateNote');
    if (!note) return;
    note.textContent = message;
    if (tone) note.dataset.tone = tone;
    else delete note.dataset.tone;
  }

  // Card copy for the selected mode (recovery mode explains the one-time code
  // shape; the code fields name the app).
  function applyAccessCopy(mode = accessFlow.mode) {
    const title = $('accessGateTitle');
    const sub = $('accessGateSub');
    if (title) {
      title.textContent = mode === 'key' ? '需要连接密钥'
        : mode === 'code' ? '需要动态密码'
        : '需要连接密钥与动态密码';
    }
    if (!sub) return;
    if (mode === 'key') {
      sub.textContent = '请输入控制台配置的连接密钥。';
      return;
    }
    if (accessFlow.recovery) {
      sub.textContent = '请输入绑定时保存的一次性恢复码（XXXX-XXXX，可不带连字符）；每个恢复码只能使用一次。';
      return;
    }
    sub.textContent = mode === 'both'
      ? '请输入连接密钥，以及 Microsoft Authenticator 中显示的 6 位动态码。'
      : '请输入 Microsoft Authenticator 中显示的 6 位动态码。';
  }

  function setAccessGate(message = '', {mode = accessFlow.mode, tone = ''} = {}) {
    const gate = $('accessGate');
    if (!gate) return;
    gate.hidden = false;
    const next = ACCESS_MODES.includes(mode) ? mode : 'key';
    accessFlow.mode = next;
    setAccessNote(message, tone);
    const keyInput = $('accessGateInput');
    const totpRow = $('accessGateTotpRow');
    const totpInput = $('accessGateTotpInput');
    for (const [id, active] of [['accessGateTabKey', next === 'key'], ['accessGateTabCode', next === 'code'], ['accessGateTabBoth', next === 'both']]) {
      const tab = $(id);
      if (tab) tab.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    applyAccessCopy(next);
    const showKey = next !== 'code';
    const showCode = next !== 'key';
    if (keyInput) {
      keyInput.hidden = !showKey;
      // Switching back keeps the remembered key prefilled.
      if (showKey && accessFlow.key && !keyInput.value) keyInput.value = accessFlow.key;
    }
    if (totpRow) totpRow.hidden = !showCode;
    let target = keyInput;
    if (next === 'code') target = totpInput;
    else if (next === 'both') target = keyInput && !String(keyInput.value || '').trim() ? keyInput : totpInput;
    if (target) { try { target.focus(); } catch { /* ignore */ } }
  }

  function hideAccessGate() {
    const gate = $('accessGate');
    if (gate) gate.hidden = true;
  }

  // Sign out this browser: expire the HttpOnly session cookie, then reload so
  // the access gate is shown again (the remembered mode is kept; a key or a
  // fresh dynamic code signs the device back in).
  async function logoutConnection() {
    pauseAllLoops();
    try {
      await fetch(apiPath('api/execution/auth/logout'), {method: 'POST', headers: authHeaders(), cache: 'no-store'});
    } catch { /* reload anyway so a stale session still lands on the gate */ }
    TOKEN = '';
    try { location.reload(); } catch { /* ignore */ }
  }

  // Fresh gate (first load / expired session): open on the mode the user last
  // used (default 连接密钥).
  // 首屏启动加载：HTML 根元素自带 data-booting="1"（首页 Logo 呼吸 + 顶部滑光
  // 加载条 + 标题下 shimmer 占位），第一次拿到数据（render）或进入登录门时结束。
  function finishBootLoading() {
    const app = $('app');
    if (app && app.dataset.booting) delete app.dataset.booting;
  }

  function showInitialAccessGate(message = '', tone = '') {
    finishBootLoading();
    resetAccessFlow();
    const mode = storedAccessMode();
    accessFlow.mode = mode;
    state.awaitingAccess = true;
    setAccessGate(message, {mode, tone});
    applyTotpInputMode();
  }

  function selectAccessMode(mode) {
    const next = ACCESS_MODES.includes(mode) ? mode : 'key';
    if (accessFlow.mode === next) return;
    accessFlow.mode = next;
    accessFlow.recovery = false;
    rememberAccessMode(next);
    state.awaitingAccess = true;
    setAccessGate('', {mode: next});
    applyTotpInputMode();
  }

  function noteAccessRequired() {
    state.awaitingAccess = true;
    pauseAllLoops();
    // The visible gate owns the screen (login in progress): never reset the
    // user's mode or forget the key the code belongs to.
    const gate = $('accessGate');
    if (gate && !gate.hidden) return;
    showInitialAccessGate();
  }

  // The 6-digit code wants the phone's numeric keypad, but one-time recovery
  // codes contain letters (XXXX-XXXX): the link below the field switches the
  // same input between the two shapes (also clearing whatever was typed).
  function applyTotpInputMode() {
    const input = $('accessGateTotpInput');
    const toggle = $('accessGateRecovery');
    const recovery = accessFlow.recovery === true;
    if (input) {
      input.inputMode = recovery ? 'text' : 'numeric';
      input.placeholder = recovery ? '输入一次性恢复码（XXXX-XXXX）' : '输入 6 位动态码';
      input.maxLength = recovery ? 16 : 6;
      input.setAttribute('aria-label', recovery ? '恢复码' : '6 位动态码');
    }
    if (toggle) toggle.textContent = recovery ? '改用 6 位动态码' : '使用恢复码';
    applyAccessCopy(accessFlow.mode);
  }

  // A key was accepted (or a #k= link was opened) on a TOTP-protected device
  // → preselect the matching mode: 仅动态密码 → 动态密码; 双因素 → 连接密钥 + 动态密码.
  function handleTotpRequired(deviceMode, key = '') {
    finishBootLoading();
    if (key) accessFlow.key = String(key);
    const mode = deviceMode === 'totp' ? 'code' : 'both';
    accessFlow.mode = mode;
    accessFlow.recovery = false;
    rememberAccessMode(mode);
    state.awaitingAccess = true;
    const message = deviceMode === 'totp'
      ? '该设备仅用动态密码验证：请输入 6 位动态码'
      : '该设备需要连接密钥与动态密码：请补填 6 位动态码';
    setAccessGate(message, {mode});
    applyTotpInputMode();
    const input = $('accessGateTotpInput');
    if (input) { input.value = ''; try { input.focus(); } catch { /* ignore */ } }
  }

  function handleAccessError(error, {submittedKey = ''} = {}) {
    const status = Number(error?.status) || 0;
    const code = String(error?.code || '');
    if (code === 'totp_required') {
      // The key itself is valid; this device additionally requires a code.
      handleTotpRequired(error.mode, submittedKey);
      return;
    }
    const mode = accessFlow.mode;
    if (mode !== 'key') {
      if (code === 'totp_not_configured') {
        if (mode === 'both') {
          // A key in "both" mode that reaches the code-only matcher was not recognised.
          setAccessNote('连接密钥无效', 'error');
          const keyInput = $('accessGateInput');
          if (keyInput) { try { keyInput.focus(); keyInput.select(); } catch { /* ignore */ } }
          return;
        }
        // 动态密码 mode, but no 「仅动态密码」 device exists: the key mode is the way in.
        accessFlow.mode = 'key';
        accessFlow.recovery = false;
        rememberAccessMode('key');
        setAccessGate(String(error?.message || '没有启用「仅动态密码」的设备，请用连接密钥登录'), {mode: 'key', tone: 'error'});
        return;
      }
      if (code === 'access_key_required') {
        setAccessNote(mode === 'both' ? '连接密钥无效' : '需要连接密钥，请改用「连接密钥」登录', 'error');
        return;
      }
      if (status === 429) {
        setAccessNote('尝试过于频繁，请稍后再试', 'error');
      } else if (status === 503) {
        setAccessNote(String(error?.message || '动态密码配置不可用，请在控制台重新绑定'), 'error');
      } else if (code === 'totp_invalid') {
        const wrong = mode === 'both'
          ? '连接密钥或动态码不正确，请重试'
          : (accessFlow.recovery ? '恢复码不正确或已使用，请重试' : '动态码不正确或已过期，请重试');
        setAccessNote(wrong, 'error');
      } else {
        setAccessNote(String(error?.message || '动态密码校验失败'), 'error');
      }
      const totpInput = $('accessGateTotpInput');
      if (totpInput) { try { totpInput.focus(); totpInput.select(); } catch { /* ignore */ } }
      return;
    }
    if (status === 429) {
      setAccessNote('尝试过于频繁，请稍后再试', 'error');
    } else if (status === 503) {
      setAccessNote(String(error?.message || '读取访问控制配置失败，请稍后重试'), 'error');
    } else {
      setAccessNote('连接密钥无效', 'error');
      accessFlow.key = ''; // rejected key must not prefill a later switch
    }
    const keyInput = $('accessGateInput');
    if (keyInput) { try { keyInput.focus(); keyInput.select(); } catch { /* ignore */ } }
  }

  async function submitAccessGate(event) {
    if (event) event.preventDefault();
    if (accessSubmitBusy) return;
    const mode = accessFlow.mode;
    const keyInput = $('accessGateInput');
    const totpInput = $('accessGateTotpInput');
    const button = $('accessGateSubmit');
    const keyValue = mode === 'code' ? '' : String(keyInput?.value || '').trim();
    const codeValue = mode === 'key' ? '' : String(totpInput?.value || '').trim();
    if (mode !== 'code' && !keyValue) {
      setAccessNote('请输入连接密钥');
      if (keyInput) { try { keyInput.focus(); } catch { /* ignore */ } }
      return;
    }
    if (mode !== 'key' && !codeValue) {
      setAccessNote(accessFlow.recovery ? '请输入恢复码' : '请输入动态码');
      if (totpInput) { try { totpInput.focus(); } catch { /* ignore */ } }
      return;
    }
    accessSubmitBusy = true;
    setAccessNote('正在验证…');
    // Tabs / recovery toggle would change the mode or input shape mid-request:
    // lock them (and the submit button) until the answer arrives.
    const sideButtons = [$('accessGateTabKey'), $('accessGateTabCode'), $('accessGateTabBoth'), $('accessGateRecovery')].filter(Boolean);
    if (button) button.disabled = true;
    for (const side of sideButtons) side.disabled = true;
    try {
      await requestToken(keyValue, codeValue);
      rememberAccessMode(mode);
      state.awaitingAccess = false;
      state.error = '';
      state.tokenStale = false;
      resetAccessFlow();
      hideAccessGate();
      setAccessNote('');
      resumeAllLoops();
    } catch (error) {
      handleAccessError(error, {submittedKey: keyValue});
    } finally {
      accessSubmitBusy = false;
      if (button) button.disabled = false;
      for (const side of sideButtons) side.disabled = false;
    }
  }

  async function startSession() {
    const hashKey = hashAccessKey();
    clearAccessHash();
    if (hashKey) accessFlow.key = hashKey;
    if (state.pane === 'detail') renderDetailLoading('正在加载会话…');
    try {
      await requestToken(hashKey);
      resetAccessFlow();
      hideAccessGate();
      state.awaitingAccess = false;
      resumeAllLoops();
    } catch (error) {
      const status = Number(error?.status) || 0;
      if (String(error?.code || '') === 'totp_required') {
        // A #k= link landed on a device with a TOTP binding: ask for the code.
        handleTotpRequired(error.mode, hashKey);
        return;
      }
      if (status === 401 && hashKey) {
        resetAccessFlow();
        state.awaitingAccess = true;
        setAccessGate('连接密钥无效，请重新输入', {mode: 'key', tone: 'error'});
      } else if (status === 401) {
        showInitialAccessGate();
      } else if (status === 429) {
        showInitialAccessGate('尝试过于频繁，请稍后再试', 'error');
      } else if (status === 503) {
        showInitialAccessGate(String(error?.message || '读取访问控制配置失败，请稍后重试'), 'error');
      } else {
        state.error = String(error?.message || error);
        state.tokenStale = true;
        renderNotice(null);
        updateLiveHeader();
      }
    }
  }

  // ---------- session-scoped caches, auth gate and split polling (P0) ----------
  // Three resources replace the single /state snapshot: overview (list +
  // default main), trace (current conversation, etag per conversation) and
  // live (interactions + queue + live pill + traceRevision). Entries are kept
  // per conversation so switching between visited conversations renders from
  // cache immediately and every response is cached by etag.
  const OVERVIEW_VISIBLE_FOLLOW_MS = 1600;
  const OVERVIEW_VISIBLE_ACTIVE_MS = 3000;
  const OVERVIEW_VISIBLE_IDLE_MS = 6000;
  const OVERVIEW_HIDDEN_MS = 20000;
  const LIVE_VISIBLE_MS = 1000;
  // 会话列表待处理提示：与通知 feed 同一节奏（5 秒档），后台降低频率。
  const PENDING_VISIBLE_MS = 4000;
  const PENDING_HIDDEN_MS = 15000;
  const LOOP_BACKOFF_MS = [2000, 5000, 15000];
  const CONVERSATION_CACHE_MAX = 6;

  const polling = {
    paused: false,
    overview: {timer: null, loading: false, queued: false, failures: 0},
    live: {timer: null, loading: false, queued: false, failures: 0},
    trace: {timer: null, loading: false, queued: false, failures: 0, controller: null, inflightId: '', counter: 0, active: 0},
    pending: {timer: null, loading: false, queued: false, failures: 0}
  };
  let tokenPromise = null;
  let restoredOpenKeys = null;
  const uiSigs = {summary: '', crumb: '', subagentBar: '', askDock: '', approvalDock: '', todoDock: '', composerQueue: ''};

  function createUiState() {
    return {
      foldOverrides: new Map(),
      seen: new Set(),
      moreOpen: new Set(),
      mdPreview: new Set(),
      foldsOpen: new Set(),
      foldReset: true,
      answeredInteractions: new Set(),
      answeredCalls: new Set(),
      askDrafts: new Map(),
      queueEditing: '',
      queueDrafts: new Map(),
      queueBusy: '',
      queueError: '',
      focusReturn: null,
      scrollTop: 0,
      // 离开会话时是否停在底部跟随最新；再次进入时据此决定恢复旧位置还是滚到最新
      atBottom: true,
      visited: false
    };
  }

  function entryById(id, {create = false} = {}) {
    const key = String(id || '').trim();
    if (!key) return null;
    const map = state.caches.conversations;
    let entry = map.get(key) || null;
    if (!entry && create) {
      entry = {
        id: key,
        trace: null,
        traceEtag: '',
        revision: '',
        pending: false,
        exists: undefined,
        loading: false,
        traceLoaded: false,
        window: null,
        olderLoading: false,
        olderError: '',
        autoOlderCursor: '',
        _lastScrollTop: null,
        details: new Map(),
        detailPromises: new Map(),
        fileChanges: new Map(),
        evicted: false,
        requestSeq: 0,
        live: {
          interactions: [],
          queue: {turns: [], queueRevision: 0},
          live: {state: 'idle'},
          traceRevision: '',
          exists: undefined,
          pending: false,
          loaded: false,
          etag: ''
        },
        ui: createUiState()
      };
      map.set(key, entry);
      trimConversationCache();
    }
    if (entry) {
      map.delete(key);
      map.set(key, entry);
    }
    return entry;
  }

  function trimConversationCache() {
    const map = state.caches.conversations;
    const protectedIds = new Set([state.activeUiId, state.conversation, state.pendingConversation].filter(Boolean));
    while (map.size > CONVERSATION_CACHE_MAX) {
      let victimKey = '';
      for (const key of map.keys()) {
        if (!protectedIds.has(key)) { victimKey = key; break; }
      }
      if (!victimKey) break;
      const victim = map.get(victimKey);
      if (victim) {
        const traceLoop = polling.trace;
        if (traceLoop.inflightId === victimKey && traceLoop.controller) {
          try { traceLoop.controller.abort(); } catch { /* ignore */ }
          traceLoop.loading = false;
          traceLoop.active = 0;
          traceLoop.inflightId = '';
          traceLoop.queued = false;
          traceLoop.controller = null;
        }
        victim.evicted = true;
        victim.requestSeq += 1;
      }
      map.delete(victimKey);
    }
  }

  // 手机列表页（pane=list）的滚动位置不属于任何会话详情；默认不拿它覆盖会话记住的滚动位置
  function saveActiveUi({saveScroll = state.pane !== 'list'} = {}) {
    const id = state.activeUiId;
    if (!id) return;
    const entry = state.caches.conversations.get(id);
    if (!entry) return;
    entry.ui.foldOverrides = state.foldOverrides;
    entry.ui.seen = state.seen;
    entry.ui.moreOpen = state.moreOpen;
    entry.ui.mdPreview = state.mdPreview;
    entry.ui.answeredInteractions = state.answeredInteractions;
    entry.ui.answeredCalls = state.answeredCalls;
    entry.ui.askDrafts = state.askDrafts;
    entry.ui.queueEditing = state.queueEditing;
    entry.ui.queueDrafts = state.queueDrafts;
    entry.ui.queueBusy = state.queueBusy;
    entry.ui.queueError = state.queueError;
    entry.ui.focusReturn = state.focusReturn;
    entry.ui.foldReset = state.foldReset;
    try {
      // saveScroll=false：从列表页进入详情时 scrollView().top() 是列表的滚动位置，
      // 不能拿它覆盖上一个会话记住的详情滚动位置。
      if (saveScroll) {
        entry.ui.scrollTop = scrollView().top();
        entry.ui.atBottom = state.stickBottom || isNearBottom(160);
      }
      entry.ui.foldsOpen = new Set([...document.querySelectorAll('#timeline details[data-fold][open]')].map((node) => node.dataset.fold));
    } catch { /* DOM may be absent during teardown */ }
  }

  function activateEntryUi(id, {saveScroll = true} = {}) {
    if (!id) return null;
    if (state.activeUiId === id) return state.caches.conversations.get(id) || entryById(id, {create: true});
    saveActiveUi({saveScroll});
    const entry = entryById(id, {create: true});
    const ui = entry.ui;
    state.foldOverrides = ui.foldOverrides;
    state.seen = ui.seen;
    state.moreOpen = ui.moreOpen;
    state.mdPreview = ui.mdPreview;
    state.answeredInteractions = ui.answeredInteractions;
    state.answeredCalls = ui.answeredCalls;
    state.askDrafts = ui.askDrafts;
    state.queueEditing = ui.queueEditing;
    state.queueDrafts = ui.queueDrafts;
    state.queueBusy = ui.queueBusy;
    state.queueError = ui.queueError;
    state.focusReturn = ui.focusReturn;
    state.foldReset = ui.foldReset !== false;
    state.fileChanges = entry.fileChanges || new Map();
    state.folds.clear();
    restoredOpenKeys = new Set(ui.foldsOpen || []);
    resetTimelineState();
    uiSigs.summary = '';
    uiSigs.crumb = '';
    uiSigs.subagentBar = '';
    uiSigs.askDock = '';
    uiSigs.approvalDock = '';
    uiSigs.todoDock = '';
    uiSigs.composerQueue = '';
    state.activeUiId = id;
    return entry;
  }

  function applyEnvelope(data) {
    if (!data || typeof data !== 'object') return;
    if (data.host) updateHostIdentity(data.host);
    if (Number.isFinite(Number(data.now))) state.clockOffset = (Number(data.now) || Date.now()) - Date.now();
    if (data.mode !== undefined) state.mode = data.mode;
    if (data.settingsVersion !== undefined) {
      state.serverSettingsVersion = Number(data.settingsVersion) || 0;
      if (!state.settingsSynced || state.settingsVersion !== state.serverSettingsVersion) checkSettingsRevision();
    }
    if (data.ok !== false) {
      const hadError = Boolean(state.error || state.tokenStale);
      state.error = '';
      state.tokenStale = false;
      if (hadError) {
        renderNotice(state.data);
        updateLiveHeader();
      }
    }
  }

  function buildViewData() {
    const overview = state.caches.overview?.data;
    if (!overview) return null;
    let activeId = '';
    if (state.pendingConversation) activeId = state.pendingConversation;
    else if (state.follow) activeId = overview.selected || state.conversation || '';
    else activeId = state.conversation || '';
    state.activeConversationId = activeId;
    const entry = activeId ? state.caches.conversations.get(activeId) : null;
    const trace = entry?.trace || null;
    const liveBox = entry?.live || {interactions: [], queue: {turns: [], queueRevision: 0}, live: {state: 'idle'}, loaded: false};
    if (trace && liveBox.loaded) trace.live = liveBox.live || {state: 'idle'};
    return {
      exists: overview.exists !== false,
      selected: activeId || (entry ? entry.id : '') || null,
      projects: overview.projects || [],
      active: overview.active || [],
      trace,
      interactions: liveBox.interactions || [],
      queue: liveBox.queue || {turns: [], queueRevision: 0},
      mode: state.mode ?? null,
      host: null,
      settingsVersion: state.serverSettingsVersion,
      pending: Boolean(entry?.pending),
      revision: entry?.revision || ''
    };
  }

  function refreshView({render: shouldRender = true} = {}) {
    const data = buildViewData();
    state.data = data;
    if (shouldRender && data) render(data);
    return data;
  }

  function refreshLiveSurface() {
    const data = buildViewData();
    state.data = data;
    if (!data) return;
    const viewId = data.selected || '';
    if (viewId && state.activeUiId !== viewId) activateEntryUi(viewId);
    renderNotice(data);
    renderSessions(data);
    renderAskDock();
    renderApprovalDock();
    renderTodoDock();
    renderComposerQueue();
    if (data.trace) {
      renderSummary(data.trace);
      renderCrumb(data);
      renderSubagentBar(data.trace);
      // 待授权交互出现/消失时，重渲染对应工具卡片（「删除中…」→「等待授权…」与授权条）
      const sig = interactionSignature();
      const sigChanged = state._interactionSig !== undefined && state._interactionSig !== sig;
      state._interactionSig = sig;
      if (sigChanged) {
        renderTimeline(data.trace);
        state._renderedTrace = data.trace;
        state._renderedConversationId = data.selected || '';
      }
      renderTimelineLive(data.trace);
    }
    updateCloseListButton();
    updateLiveHeader();
    updateTimers();
    updateComposer();
    scheduleJump();
    // live 卡追加/content 微调都会改变页面高度，粘底状态下要补滚到最新
    followLatestIfSticky();
  }

  function recordLoopError(error) {
    state.error = String(error?.message || error || '读取失败');
    state.tokenStale = Boolean(error?.stale);
    renderNotice(state.data);
    updateLiveHeader();
  }

  async function ensureToken({force = false} = {}) {
    if (TOKEN && !force) return TOKEN;
    if (!tokenPromise) {
      tokenPromise = requestToken('').then((data) => {
        state.awaitingAccess = false;
        return data.token;
      }).finally(() => { tokenPromise = null; });
    }
    return tokenPromise;
  }

  async function authRetry() {
    try {
      await ensureToken({force: true});
      return true;
    } catch (authError) {
      state.error = '';
      state.tokenStale = false;
      state.awaitingAccess = true;
      pauseAllLoops();
      renderNotice(state.data);
      updateLiveHeader();
      const gate = $('accessGate');
      if (gate && !gate.hidden) return false;
      const code = Number(authError?.status) || 0;
      if (code === 401 || code === 403) showInitialAccessGate();
      else if (code === 429) showInitialAccessGate('尝试过于频繁，请稍后再试', 'error');
      else showInitialAccessGate(String(authError?.message || authError), 'error');
      return false;
    }
  }

  function requestHeaders(extra = {}) {
    return {...extra, [TOKEN_HEADER]: TOKEN};
  }

  async function apiFetch(pathname, options = {}) {
    const {headers, ...rest} = options;
    const run = () => fetch(apiPath(pathname), {...rest, headers: requestHeaders(headers), cache: 'no-store'});
    let response = await run();
    if (response.status === 401 || response.status === 403) {
      if (await authRetry()) response = await run();
    }
    return response;
  }

  function pauseAllLoops() {
    polling.paused = true;
    stopStream({status: 'idle', resetFailures: true});
    for (const kind of ['overview', 'live', 'trace', 'pending']) {
      const loop = polling[kind];
      clearTimeout(loop.timer);
      loop.timer = null;
      loop.queued = false;
    }
    const traceLoop = polling.trace;
    if (traceLoop.controller) {
      try { traceLoop.controller.abort(); } catch { /* ignore */ }
    }
    traceLoop.loading = false;
    traceLoop.active = 0;
    traceLoop.inflightId = '';
    traceLoop.controller = null;
  }

  function resumeAllLoops() {
    if (state.awaitingAccess) return;
    polling.paused = false;
    syncStreamTarget({resetFailures: true});
    loadOverview();
    loadLive();
    loadPendingInteractions();
    const id = state.conversation || state.activeConversationId;
    if (id) loadTrace(id);
  }

  function overviewIntervalMs() {
    if (document.hidden) return OVERVIEW_HIDDEN_MS;
    if (state.follow) return OVERVIEW_VISIBLE_FOLLOW_MS;
    const active = state.caches.overview?.data?.active || [];
    return active.length ? OVERVIEW_VISIBLE_ACTIVE_MS : OVERVIEW_VISIBLE_IDLE_MS;
  }

  function backoffDelay(failures) {
    if (!failures) return 0;
    return LOOP_BACKOFF_MS[Math.min(failures - 1, LOOP_BACKOFF_MS.length - 1)];
  }

  function scheduleOverview() {
    clearTimeout(polling.overview.timer);
    polling.overview.timer = null;
    if (polling.paused || state.awaitingAccess) return;
    const delay = backoffDelay(polling.overview.failures) || overviewIntervalMs();
    polling.overview.timer = setTimeout(() => { polling.overview.timer = null; loadOverview(); }, delay);
  }

  function schedulePendingInteractions() {
    clearTimeout(polling.pending.timer);
    polling.pending.timer = null;
    if (polling.paused || state.awaitingAccess) return;
    const delay = backoffDelay(polling.pending.failures) || (document.hidden ? PENDING_HIDDEN_MS : PENDING_VISIBLE_MS);
    polling.pending.timer = setTimeout(() => { polling.pending.timer = null; loadPendingInteractions(); }, delay);
  }

  // 会话列表「待授权 / 待提问」提示的数据源：轻量接口按会话返回
  // {conversationId, approval, question}；有变化即可触发列表重渲染（签名已纳入）。
  async function loadPendingInteractions() {
    if (polling.paused || state.awaitingAccess) return;
    const loop = polling.pending;
    if (loop.loading) { loop.queued = true; return; }
    clearTimeout(loop.timer);
    loop.timer = null;
    loop.loading = true;
    try {
      const response = await apiFetch('api/execution/interactions/pending', {headers: authHeaders()});
      let data = null;
      try { data = await response.json(); } catch { /* handled below */ }
      if (!response.ok || !data || data.ok === false) {
        const error = new Error(data?.error || `HTTP ${response.status}`);
        error.status = response.status;
        error.stale = response.status === 403;
        throw error;
      }
      applyEnvelope(data);
      loop.failures = 0;
      const next = {};
      for (const item of Array.isArray(data.pending) ? data.pending : []) {
        const id = String(item?.conversationId || '').trim();
        if (!id) continue;
        const approval = Math.max(0, Math.floor(Number(item?.approval) || 0));
        const question = Math.max(0, Math.floor(Number(item?.question) || 0));
        if (!approval && !question) continue;
        next[id] = {approval, question};
      }
      const signature = JSON.stringify(next);
      if (signature !== state.pendingInteractionsSig) {
        state.pendingInteractionsSig = signature;
        state.pendingInteractions = next;
        if (state.data) renderSessions(state.data);
      }
    } catch (error) {
      if (error?.name === 'AbortError') return;
      if (state.awaitingAccess) return;
      loop.failures = (loop.failures || 0) + 1;
      recordLoopError(error);
    } finally {
      loop.loading = false;
      if (loop.queued) {
        loop.queued = false;
        if (!polling.paused && !state.awaitingAccess) setTimeout(() => loadPendingInteractions(), 0);
      } else {
        schedulePendingInteractions();
      }
    }
  }

  function pendingCountsFor(conversationId) {
    const entry = state.pendingInteractions?.[String(conversationId || '')];
    if (!entry) return null;
    const approval = Number(entry.approval) || 0;
    const question = Number(entry.question) || 0;
    if (!approval && !question) return null;
    return {approval, question};
  }

  function pendingSignature(conversationId) {
    const counts = pendingCountsFor(conversationId);
    return counts ? `${counts.approval}:${counts.question}` : '';
  }

  function pendingBadgeNodes(conversationId) {
    const counts = pendingCountsFor(conversationId);
    if (!counts) return [];
    const nodes = [];
    if (counts.approval > 0) {
      const chip = el('span', 'cx-pending-chip');
      chip.dataset.kind = 'approval';
      chip.title = `等待工具授权 ${counts.approval} 项`;
      chip.append(svgIcon('shield'), el('span', '', `待授权 ${counts.approval}`));
      nodes.push(chip);
    }
    if (counts.question > 0) {
      const chip = el('span', 'cx-pending-chip');
      chip.dataset.kind = 'question';
      chip.title = `等待回答 ${counts.question} 项`;
      chip.append(svgIcon('question'), el('span', '', `待提问 ${counts.question}`));
      nodes.push(chip);
    }
    return nodes;
  }

  function pendingFlagsRow(conversationId, className = '') {
    const badges = pendingBadgeNodes(conversationId);
    if (!badges.length) return null;
    const row = el('span', `cx-pending-flags${className ? ` ${className}` : ''}`);
    row.dataset.pending = '1';
    row.append(...badges);
    return row;
  }

  function scheduleLive() {
    clearTimeout(polling.live.timer);
    polling.live.timer = null;
    if (polling.paused || state.awaitingAccess || document.hidden) return;
    // SSE 负责实时推送时不再轮询 /live；进入 fallback（或本地关闭 SSE）后恢复 1s 轮询。
    if (state.stream.enabled && state.stream.status !== 'fallback') return;
    const delay = backoffDelay(polling.live.failures) || LIVE_VISIBLE_MS;
    polling.live.timer = setTimeout(() => { polling.live.timer = null; loadLive(); }, delay);
  }

  function scheduleTraceRetry() {
    clearTimeout(polling.trace.timer);
    polling.trace.timer = null;
    if (polling.paused || state.awaitingAccess) return;
    const delay = backoffDelay(polling.trace.failures) || 2000;
    polling.trace.timer = setTimeout(() => {
      polling.trace.timer = null;
      const id = state.conversation || state.activeConversationId;
      if (id) loadTrace(id);
    }, delay);
  }

  async function loadOverview() {
    if (polling.paused || state.awaitingAccess) return;
    const loop = polling.overview;
    if (loop.loading) { loop.queued = true; return; }
    clearTimeout(loop.timer);
    loop.timer = null;
    loop.loading = true;
    try {
      const params = new URLSearchParams();
      const etag = state.caches.overview?.etag || '';
      if (etag) params.set('etag', etag);
      const response = await apiFetch(`api/execution/overview${params.toString() ? `?${params}` : ''}`, {headers: authHeaders()});
      let data = null;
      try { data = await response.json(); } catch { /* handled below */ }
      if (!response.ok || !data || data.ok === false) {
        const error = new Error(data?.error || `HTTP ${response.status}`);
        error.status = response.status;
        error.stale = response.status === 403;
        throw error;
      }
      applyEnvelope(data);
      loop.failures = 0;
      if (data.unchanged) {
        if (data.etag) state.caches.overview.etag = data.etag;
      } else {
        state.caches.overview.etag = data.etag || '';
        state.caches.overview.data = {
          exists: data.exists,
          selected: data.selected || null,
          projects: data.projects || [],
          active: data.active || []
        };
        state.caches.overview.at = Date.now();
        handleOverviewChange(state.caches.overview.data, {unchanged: false});
      }
    } catch (error) {
      if (error?.name === 'AbortError') return;
      if (state.awaitingAccess) return;
      loop.failures = (loop.failures || 0) + 1;
      recordLoopError(error);
    } finally {
      loop.loading = false;
      if (loop.queued) {
        loop.queued = false;
        if (!polling.paused && !state.awaitingAccess) setTimeout(() => loadOverview(), 0);
      } else {
        scheduleOverview();
      }
    }
  }

  function handleOverviewChange(overview, {unchanged = false} = {}) {
    const defaultId = String(overview?.selected || '').trim();
    const activeId = state.pendingConversation ? state.pendingConversation : (state.follow ? defaultId : state.conversation);
    if (!unchanged && activeId) {
      const displayed = state.data?.selected || '';
      if (activeId !== displayed || !state.data) {
        selectConversation(activeId, {source: state.follow ? 'follow' : 'history'});
        return;
      }
    }
    if (activeId) syncStreamTarget();
    const data = refreshView({render: false});
    if (data) render(data);
  }

  async function loadLive() {
    if (polling.paused || state.awaitingAccess) return;
    const loop = polling.live;
    if (loop.loading) { loop.queued = true; return; }
    clearTimeout(loop.timer);
    loop.timer = null;
    loop.loading = true;
    const sendTargetId = String(state.pendingConversation || state.conversation
      || (state.follow ? (state.caches.overview?.data?.selected || '') : '')
      || state.activeConversationId || '').trim();
    const entry = sendTargetId ? state.caches.conversations.get(sendTargetId) : null;
    try {
      const params = new URLSearchParams();
      if (sendTargetId) params.set('conversation', sendTargetId);
      if (entry?.live?.etag) params.set('etag', entry.live.etag);
      const response = await apiFetch(`api/execution/live${params.toString() ? `?${params}` : ''}`, {headers: authHeaders()});
      let data = null;
      try { data = await response.json(); } catch { /* handled below */ }
      if (!response.ok || !data || data.ok === false) {
        const error = new Error(data?.error || `HTTP ${response.status}`);
        error.status = response.status;
        error.stale = response.status === 403;
        throw error;
      }
      applyEnvelope(data);
      loop.failures = 0;
      const id = String(data.conversationId || sendTargetId || '').trim();
      const liveEntry = id ? state.caches.conversations.get(id) || null : null;
      if (data.unchanged) {
        if (liveEntry) {
          liveEntry.live.etag = data.etag || liveEntry.live.etag;
          if (data.traceRevision && liveEntry.revision && data.traceRevision !== liveEntry.revision) {
            const currentTarget = state.pendingConversation || state.conversation || state.activeConversationId;
            if (id === currentTarget) loadTrace(id);
          }
        }
      } else if (id) {
        const target = entryById(id, {create: true});
        target.live = {
          interactions: Array.isArray(data.interactions) ? data.interactions : [],
          queue: data.queue && typeof data.queue === 'object' ? data.queue : {turns: [], queueRevision: 0},
          live: data.live || {state: 'idle'},
          traceRevision: data.traceRevision || '',
          exists: data.exists !== false,
          pending: Boolean(data.pending),
          loaded: true,
          etag: data.etag || ''
        };
        if (target.trace) target.trace.live = target.live.live;
        if (!target.trace) {
          target.pending = Boolean(data.pending);
          if (data.exists === false) target.exists = false;
        }
        const currentTarget = state.pendingConversation || state.conversation || state.activeConversationId;
        const isCurrent = id === currentTarget || (state.follow && id === (state.caches.overview?.data?.selected || ''));
        if (isCurrent) {
          if (data.traceRevision && data.traceRevision !== target.revision) loadTrace(id);
          refreshLiveSurface();
        }
      }
    } catch (error) {
      if (error?.name === 'AbortError') return;
      if (state.awaitingAccess) return;
      loop.failures = (loop.failures || 0) + 1;
      recordLoopError(error);
    } finally {
      loop.loading = false;
      if (loop.queued) {
        loop.queued = false;
        if (!polling.paused && !state.awaitingAccess) setTimeout(() => loadLive(), 0);
      } else {
        scheduleLive();
      }
    }
  }

  async function loadTrace(conversationId = state.conversation, {force = false} = {}) {
    const id = String(conversationId || '').trim();
    if (!id || !CONVERSATION_ID.test(id)) return;
    if (polling.paused || state.awaitingAccess) return;
    const loop = polling.trace;
    if (loop.loading) {
      if (loop.inflightId !== id) {
        try { loop.controller?.abort(); } catch { /* ignore */ }
        loop.loading = false;
        loop.queued = false;
      } else {
        loop.queued = true;
        return;
      }
    }
    clearTimeout(loop.timer);
    loop.timer = null;
    const entry = entryById(id, {create: true});
    if (!entry) return;
    const requestId = ++loop.counter;
    loop.active = requestId;
    loop.loading = true;
    loop.inflightId = id;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    loop.controller = controller;
    entry.loading = true;
    const seq = (entry.requestSeq || 0) + 1;
    entry.requestSeq = seq;
    try {
      const params = new URLSearchParams();
      params.set('conversation', id);
      if (!force && entry.traceEtag) params.set('etag', entry.traceEtag);
      const response = await apiFetch(`api/execution/trace?${params.toString()}`, {
        headers: authHeaders(),
        signal: controller?.signal
      });
      let data = null;
      try { data = await response.json(); } catch { /* handled below */ }
      if (!response.ok || !data || data.ok === false) {
        const error = new Error(data?.error || `HTTP ${response.status}`);
        error.status = response.status;
        error.stale = response.status === 403;
        throw error;
      }
      const current = state.caches.conversations.get(id);
      if (!current || current.evicted || current.requestSeq !== seq) return;
      loop.failures = 0;
      handleTraceData(id, data);
    } catch (error) {
      if (error?.name === 'AbortError') return;
      if (state.awaitingAccess) return;
      if (loop.active === requestId) {
        loop.failures = (loop.failures || 0) + 1;
        recordLoopError(error);
        scheduleTraceRetry();
      }
    } finally {
      if (loop.active === requestId) {
        loop.loading = false;
        loop.inflightId = '';
        loop.controller = null;
        const current = state.caches.conversations.get(id);
        if (current) current.loading = false;
        if (loop.queued) {
          loop.queued = false;
          if (!polling.paused && !state.awaitingAccess) {
            const target = state.conversation || state.activeConversationId;
            const streamPending = state.stream.pendingTraceRevisionId === target
              ? state.stream.pendingTraceRevision
              : '';
            const targetEntry = target ? state.caches.conversations.get(target) : null;
            if (streamPending && targetEntry?.trace && targetEntry.revision === streamPending) {
              state.stream.pendingTraceRevision = '';
              state.stream.pendingTraceRevisionId = '';
            } else if (target) {
              setTimeout(() => loadTrace(target), 0);
            }
          }
        }
      }
    }
  }

  function handleTraceData(id, data) {
    applyEnvelope(data);
    const entry = state.caches.conversations.get(id);
    if (!entry) return;
    if (data.unchanged) {
      entry.traceEtag = data.etag || entry.traceEtag;
      if (data.revision) entry.revision = data.revision;
      entry.pending = Boolean(data.pending);
      if (data.exists !== undefined) entry.exists = data.exists !== false;
      if (!entry.trace && !entry.pending && data.exists !== false) {
        entry.traceEtag = '';
        return;
      }
    } else {
      entry.traceEtag = data.etag || '';
      entry.revision = data.revision || '';
      entry.pending = Boolean(data.pending);
      entry.exists = data.exists !== false;
      if (data.pending || !data.conversation) {
        entry.trace = null;
        entry.traceLoaded = false;
        entry.window = null;
        entry.fileChanges = new Map();
      } else {
        const incomingSteps = Array.isArray(data.steps) ? data.steps : [];
        const incomingWindow = data.window && typeof data.window === 'object' ? data.window : null;
        let steps = incomingSteps;
        let windowInfo = incomingWindow;
        const previousSteps = entry.trace && Array.isArray(entry.trace.steps) ? entry.trace.steps : null;
        const previousWindow = entry.window;
        if (previousSteps?.length && previousWindow && !(incomingWindow && incomingWindow.cursorMissed)) {
          steps = mergeStepCollections(previousSteps, incomingSteps);
          windowInfo = {
            ...(incomingWindow || {}),
            oldestCursor: previousWindow.hasMore ? previousWindow.oldestCursor : (previousWindow.oldestCursor || incomingWindow?.oldestCursor || null),
            hasMore: Boolean(previousWindow.hasMore || incomingWindow?.hasMore),
            loadedSteps: steps.length,
            totalSteps: incomingWindow?.totalSteps ?? previousWindow.totalSteps ?? steps.length,
            totalRounds: incomingWindow?.totalRounds ?? previousWindow.totalRounds ?? 0,
            cursorMissed: Boolean(incomingWindow?.cursorMissed)
          };
        }
        const trace = {
          conversation: data.conversation,
          navigation: data.navigation,
          live: data.live || {state: 'idle'},
          steps
        };
        entry.trace = trace;
        entry.traceLoaded = true;
        entry.window = windowInfo || {hasMore: false, oldestCursor: null, loadedSteps: steps.length, totalSteps: steps.length, totalRounds: 0};
        entry.fileChanges = new Map();
        // P1.5：以本次 /trace 响应里的 live 为准回写到 live 盒子，避免 SSE 推送过的新 live
        // 被旧状态或旧轮询结果反向覆盖。
        trace.live = data.live || {state: 'idle'};
        if (entry.live) {
          entry.live.live = trace.live;
          entry.live.traceRevision = entry.revision;
        }
      }
    }
    if (state.stream.pendingTraceRevisionId === id && state.stream.pendingTraceRevision === entry.revision) {
      state.stream.pendingTraceRevision = '';
      state.stream.pendingTraceRevisionId = '';
    }
    const viewId = state.pendingConversation || (state.follow ? (state.caches.overview?.data?.selected || '') : state.conversation);
    const isCurrent = id === viewId || id === state.activeConversationId || id === state.conversation;
    if (!isCurrent) return;
    if (state.activeUiId !== id) activateEntryUi(id);
    const currentEntry = state.caches.conversations.get(id);
    state.fileChanges = currentEntry?.fileChanges || new Map();
    const dataView = refreshView({render: false});
    if (dataView) render(dataView);
    if (!data.unchanged && dataView?.trace?.navigation?.parent?.conversationId) {
      // 子代理页：服务端在 trace 构建时才获知父子归属，trace 到达后补拉一次 live
      // 以合并父会话 bubble 过来的待授权（首次进入子代理页时的竞态兜底）。
      refreshNow({live: true});
    }
  }

  function refreshNow({overview = false, live = false, trace = false} = {}) {
    if (state.awaitingAccess || polling.paused) return;
    if (overview) loadOverview();
    if (live) loadLive();
    if (trace) {
      const id = state.pendingConversation || state.conversation || state.activeConversationId;
      if (id) loadTrace(id);
    }
  }

  // ---------- P1.5 SSE 推送（fetch + ReadableStream + TOKEN 头） ----------
  // 默认开启：每条流只跟随一个会话；断线按 1s→30s 退避重连，连续 3 次失败进入
  // fallback 并启动 1s /live 轮询（后台仍继续按退避重连 SSE）。token 永远放在
  // 请求头里，不使用 EventSource，也不把口令放进 URL。本地回滚开关：
  // ?stream=0 或 localStorage['bridge-execution-stream'] = '0'。
  const STREAM_RETRY_MS = [1000, 2000, 5000, 10000, 20000, 30000];
  const STREAM_FIRST_FRAME_MS = 12000;
  const STREAM_WATCHDOG_MS = 60000;
  const STREAM_FAILURE_FALLBACK = 3;
  const STREAM_BUFFER_LIMIT = 256 * 1024;
  const STREAM_STORAGE_KEY = 'bridge-execution-stream';

  function streamLocalDisabled() {
    try {
      const params = new URLSearchParams(location.search || '');
      const query = params.get('stream');
      if (query === '0') return true;
      if (query === '1') return false;
      const stored = localStorage.getItem(STREAM_STORAGE_KEY);
      return stored === '0' || stored === 'off';
    } catch { return false; }
  }

  function initStreamConfig() {
    const supported = typeof fetch === 'function'
      && typeof TextDecoder === 'function'
      && typeof AbortController === 'function'
      && typeof ReadableStream !== 'undefined';
    const localDisabled = streamLocalDisabled();
    const s = state.stream;
    s.localDisabled = localDisabled;
    s.enabled = supported && !localDisabled;
    if (!s.enabled) s.status = 'idle';
  }

  function streamTargetId() {
    return String(state.pendingConversation || state.conversation
      || (state.follow ? (state.caches.overview?.data?.selected || '') : '')
      || state.activeConversationId || '').trim();
  }

  function clearStreamTimers() {
    const s = state.stream;
    clearTimeout(s.retryTimer);
    s.retryTimer = null;
    clearTimeout(s.watchdogTimer);
    s.watchdogTimer = null;
    clearTimeout(s.firstFrameTimer);
    s.firstFrameTimer = null;
  }

  function cancelStreamIo() {
    const s = state.stream;
    const controller = s.controller;
    const reader = s.reader;
    s.controller = null;
    s.reader = null;
    try { controller?.abort(); } catch { /* ignore */ }
    try {
      const pending = reader?.cancel?.();
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch { /* ignore */ }
    s.decoder = null;
    s.buffer = '';
    s.lastSeq = -1;
    s.helloSeen = false;
  }

  function stopStream({status = 'idle', resetFailures = true} = {}) {
    const s = state.stream;
    s.attempt += 1;
    clearStreamTimers();
    cancelStreamIo();
    s.status = status;
    s.fallbackActive = false;
    s.conversationId = '';
    s.pendingTraceRevision = '';
    s.pendingTraceRevisionId = '';
    s.authRetried = false;
    if (resetFailures) {
      s.failures = 0;
      s.retryDelayMs = STREAM_RETRY_MS[0];
    }
  }

  function detachStreamAttempt() {
    state.stream.attempt += 1;
    clearStreamTimers();
    cancelStreamIo();
  }

  function syncStreamTarget({resetFailures = false} = {}) {
    const s = state.stream;
    if (!s.enabled || state.awaitingAccess || polling.paused || document.hidden) return;
    const id = streamTargetId();
    if (!id || !CONVERSATION_ID.test(id)) return;
    startStreamFor(id, {resetFailures});
  }

  function startStreamFor(conversationId, {resetFailures = false} = {}) {
    const s = state.stream;
    if (!s.enabled || state.awaitingAccess || polling.paused || document.hidden) return;
    if (!conversationId || !CONVERSATION_ID.test(conversationId)) return;
    const sameTarget = s.conversationId === conversationId;
    if (sameTarget) {
      const active = s.status === 'open' || s.status === 'connecting' || s.status === 'retrying'
        || (s.status === 'fallback' && (s.retryTimer || s.controller));
      if (active && !resetFailures) return;
      if (active && resetFailures) {
        clearTimeout(s.retryTimer);
        s.retryTimer = null;
        s.failures = 0;
        s.retryDelayMs = STREAM_RETRY_MS[0];
        s.authRetried = false;
        if (s.status === 'open' || s.status === 'connecting' || s.status === 'retrying' || s.controller) return;
        connectStream(s.generation, conversationId);
        return;
      }
    }
    s.attempt += 1;
    clearStreamTimers();
    cancelStreamIo();
    s.conversationId = conversationId;
    s.generation += 1;
    s.status = 'connecting';
    s.failures = 0;
    s.retryDelayMs = STREAM_RETRY_MS[0];
    s.authRetried = false;
    s.fallbackActive = false;
    s.pendingTraceRevision = '';
    s.pendingTraceRevisionId = '';
    clearTimeout(polling.live.timer);
    polling.live.timer = null;
    polling.live.failures = 0;
    polling.live.queued = false;
    connectStream(s.generation, conversationId);
  }

  function streamHeaders() {
    return {[TOKEN_HEADER]: TOKEN, accept: 'text/event-stream'};
  }

  function scheduleStreamWatchdog(attempt, generation) {
    const s = state.stream;
    clearTimeout(s.watchdogTimer);
    s.watchdogTimer = setTimeout(() => {
      s.watchdogTimer = null;
      if (attempt !== s.attempt || generation !== s.generation) return;
      failStream(attempt, generation, {reason: 'watchdog'});
    }, STREAM_WATCHDOG_MS);
  }

  function scheduleStreamRetry(generation, conversationId, delay) {
    const s = state.stream;
    clearTimeout(s.retryTimer);
    s.retryDelayMs = delay;
    s.retryTimer = setTimeout(() => {
      s.retryTimer = null;
      if (generation !== s.generation || !s.enabled || state.awaitingAccess || polling.paused || document.hidden) return;
      if (s.conversationId !== conversationId) return;
      connectStream(generation, conversationId);
    }, delay);
  }

  function startFallbackLivePolling() {
    if (polling.paused || state.awaitingAccess || document.hidden) return;
    if (!polling.live.loading && !polling.live.timer) loadLive();
  }

  function failStream(attempt, generation, {reason = '', retryAfterMs = 0} = {}) {
    const s = state.stream;
    if (attempt !== s.attempt || generation !== s.generation) return;
    s.attempt += 1;
    clearStreamTimers();
    cancelStreamIo();
    s.pendingTraceRevision = '';
    s.pendingTraceRevisionId = '';
    s.failures += 1;
    const base = STREAM_RETRY_MS[Math.min(Math.max(0, s.failures - 1), STREAM_RETRY_MS.length - 1)];
    const delay = retryAfterMs > 0 ? Math.max(1000, Math.min(60000, retryAfterMs)) : base;
    if (s.failures >= STREAM_FAILURE_FALLBACK) {
      s.fallbackActive = true;
      s.status = 'fallback';
      startFallbackLivePolling();
    } else {
      s.status = 'retrying';
    }
    scheduleStreamRetry(generation, s.conversationId, delay);
  }

  function showStreamAccessGate() {
    state.awaitingAccess = true;
    state.error = '';
    state.tokenStale = false;
    pauseAllLoops();
    renderNotice(state.data);
    updateLiveHeader();
    const gate = $('accessGate');
    if (gate && !gate.hidden) return;
    showInitialAccessGate();
  }

  async function recoverStreamAuth(generation, conversationId) {
    const s = state.stream;
    if (generation !== s.generation) return;
    detachStreamAttempt();
    if (s.authRetried) {
      showStreamAccessGate();
      return;
    }
    s.authRetried = true;
    const ok = await authRetry();
    if (!ok) return;
    if (generation !== s.generation || state.awaitingAccess || polling.paused || !s.enabled || document.hidden) return;
    if (s.conversationId !== conversationId) return;
    connectStream(generation, conversationId);
  }

  async function handleStreamTooMany(response, attempt, generation, conversationId) {
    const s = state.stream;
    if (attempt !== s.attempt || generation !== s.generation) return;
    const retryAfter = Number(response.headers.get('retry-after')) || 0;
    try {
      const pending = response.body?.cancel?.();
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch { /* ignore */ }
    detachStreamAttempt();
    s.failures = Math.max(s.failures + 1, STREAM_FAILURE_FALLBACK);
    s.fallbackActive = true;
    s.status = 'fallback';
    const delay = Math.max(1000, Math.min(60000, retryAfter > 0 ? retryAfter * 1000 : 10000));
    s.retryDelayMs = delay;
    startFallbackLivePolling();
    scheduleStreamRetry(generation, conversationId, delay);
  }

  function streamTraceNeeded(conversationId, revision) {
    if (!conversationId || !revision) return;
    const s = state.stream;
    if (!s.enabled) return;
    const entry = entryById(conversationId, {create: true});
    if (!entry) return;
    if (entry.trace && entry.revision === revision) {
      if (s.pendingTraceRevisionId === conversationId && s.pendingTraceRevision === revision) {
        s.pendingTraceRevision = '';
        s.pendingTraceRevisionId = '';
      }
      return;
    }
    s.pendingTraceRevisionId = conversationId;
    s.pendingTraceRevision = revision;
    if (polling.paused || state.awaitingAccess) return;
    loadTrace(conversationId);
  }

  function applyStreamSnapshot(conversationId, msg) {
    const entry = entryById(conversationId, {create: true});
    if (!entry) return;
    const previous = entry.live || {};
    const liveBox = {
      ...previous,
      interactions: Array.isArray(msg.interactions) ? msg.interactions : [],
      queue: msg.queue && typeof msg.queue === 'object' ? msg.queue : {turns: [], queueRevision: 0},
      live: msg.live && typeof msg.live === 'object' ? msg.live : {state: 'idle'},
      traceRevision: String(msg.traceRevision || ''),
      exists: msg.exists !== false,
      pending: Boolean(msg.pending),
      loaded: true,
      etag: previous.etag || ''
    };
    entry.live = liveBox;
    if (entry.trace) entry.trace.live = liveBox.live;
    entry.pending = Boolean(msg.pending);
    if (msg.exists === false) entry.exists = false;
    else if (msg.exists !== undefined) entry.exists = true;
    const revision = liveBox.traceRevision;
    if (revision) streamTraceNeeded(conversationId, revision);
    const viewId = state.pendingConversation || (state.follow ? (state.caches.overview?.data?.selected || '') : state.conversation);
    const isCurrent = conversationId === viewId || conversationId === state.activeConversationId || conversationId === state.conversation;
    if (isCurrent) {
      if (state.activeUiId !== conversationId) activateEntryUi(conversationId);
      refreshLiveSurface();
    }
  }

  function handleStreamEvent(conversationId, type, dataText, generation, attempt) {
    const s = state.stream;
    if (generation !== s.generation || attempt !== s.attempt) return 'ignore';
    if (type !== 'hello' && !s.helloSeen) return 'continue';
    let msg;
    try { msg = JSON.parse(dataText); } catch { return 'continue'; }
    if (!msg || typeof msg !== 'object') return 'continue';
    if (type === 'hello') {
      const wasFallback = s.fallbackActive || s.status === 'fallback';
      clearTimeout(s.firstFrameTimer);
      s.firstFrameTimer = null;
      s.helloSeen = true;
      s.lastSeq = Number.isFinite(Number(msg.seq)) ? Number(msg.seq) : 0;
      s.status = 'open';
      s.failures = 0;
      s.retryDelayMs = STREAM_RETRY_MS[0];
      s.authRetried = false;
      s.fallbackActive = false;
      clearTimeout(s.retryTimer);
      s.retryTimer = null;
      clearTimeout(polling.live.timer);
      polling.live.timer = null;
      polling.live.failures = 0;
      polling.live.queued = false;
      applyEnvelope(msg);
      applyStreamSnapshot(conversationId, msg);
      scheduleStreamWatchdog(attempt, generation);
      if (wasFallback) refreshNow({overview: true, live: true, trace: true});
      return 'continue';
    }
    const seq = Number(msg.seq);
    if (Number.isFinite(seq)) {
      if (seq <= s.lastSeq) return 'continue';
      s.lastSeq = seq;
    }
    if (type === 'live') {
      applyEnvelope(msg);
      applyStreamSnapshot(conversationId, msg);
      return 'continue';
    }
    if (type === 'trace-changed') {
      if (msg.conversationId && msg.conversationId !== conversationId) return 'continue';
      const revision = String(msg.traceRevision || '');
      if (revision) streamTraceNeeded(conversationId, revision);
      return 'continue';
    }
    if (type === 'settings-changed') {
      if (msg.settingsVersion !== undefined) applyEnvelope({settingsVersion: msg.settingsVersion});
      return 'continue';
    }
    if (type === 'ping') {
      applyEnvelope(msg);
      return 'continue';
    }
    if (type === 'error') {
      const code = String(msg.code || '');
      if (code === 'auth') {
        recoverStreamAuth(generation, conversationId);
        return 'stop';
      }
      failStream(attempt, generation, {reason: `error:${code || 'internal'}`});
      return 'failed';
    }
    return 'continue';
  }

  async function readStreamLoop({reader, attempt, generation, conversationId, controller}) {
    const s = state.stream;
    let eventName = '';
    let dataLines = [];
    let stopped = false;
    const resetWatchdog = () => {
      if (attempt !== s.attempt || generation !== s.generation) return;
      scheduleStreamWatchdog(attempt, generation);
    };
    const processLine = (line) => {
      if (stopped) return;
      if (line === '') {
        if (!dataLines.length) {
          eventName = '';
          return;
        }
        const event = eventName || 'message';
        const dataText = dataLines.join('\n');
        eventName = '';
        dataLines = [];
        if (attempt !== s.attempt || generation !== s.generation) {
          stopped = true;
          return;
        }
        resetWatchdog();
        const action = handleStreamEvent(conversationId, event, dataText, generation, attempt);
        if (action === 'stop' || action === 'failed') stopped = true;
        return;
      }
      if (line.startsWith(':')) return;
      const colon = line.indexOf(':');
      let field;
      let value;
      if (colon < 0) {
        field = line;
        value = '';
      } else {
        field = line.slice(0, colon);
        value = line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
      }
      if (field === 'event') eventName = value.trim();
      else if (field === 'data') dataLines.push(value);
    };
    while (!stopped) {
      const {value, done} = await reader.read();
      if (attempt !== s.attempt || generation !== s.generation || controller !== s.controller) return;
      if (done) {
        if (stopped) return;
        failStream(attempt, generation, {reason: 'closed'});
        return;
      }
      if (!value || !value.length) continue;
      try {
        s.buffer += s.decoder.decode(value, {stream: true});
      } catch {
        failStream(attempt, generation, {reason: 'decode'});
        return;
      }
      if (s.buffer.length > STREAM_BUFFER_LIMIT) {
        failStream(attempt, generation, {reason: 'buffer'});
        return;
      }
      const buf = s.buffer;
      let lineStart = 0;
      let index = 0;
      while (index < buf.length && !stopped) {
        const ch = buf[index];
        if (ch === '\n') {
          processLine(buf.slice(lineStart, index));
          index += 1;
          lineStart = index;
        } else if (ch === '\r') {
          if (index + 1 >= buf.length) break;
          processLine(buf.slice(lineStart, index));
          index += (buf[index + 1] === '\n') ? 2 : 1;
          lineStart = index;
        } else {
          index += 1;
        }
      }
      if (lineStart > 0) s.buffer = buf.slice(lineStart);
      if (stopped) return;
    }
  }

  function connectStream(generation, conversationId) {
    const s = state.stream;
    if (!s.enabled || state.awaitingAccess || polling.paused || document.hidden) return;
    if (generation !== s.generation || s.conversationId !== conversationId) return;
    const attempt = ++s.attempt;
    cancelStreamIo();
    clearStreamTimers();
    s.lastSeq = -1;
    s.buffer = '';
    s.decoder = new TextDecoder('utf-8');
    s.helloSeen = false;
    const keepFallback = s.status === 'fallback' || s.fallbackActive;
    s.status = keepFallback ? 'fallback' : (s.failures > 0 || s.status === 'retrying' ? 'retrying' : 'connecting');
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    s.controller = controller;
    s.firstFrameTimer = setTimeout(() => {
      s.firstFrameTimer = null;
      if (attempt !== s.attempt || generation !== s.generation) return;
      failStream(attempt, generation, {reason: 'first-frame'});
    }, STREAM_FIRST_FRAME_MS);
    scheduleStreamWatchdog(attempt, generation);
    (async () => {
      try {
        const url = apiPath(`api/execution/stream?conversation=${encodeURIComponent(conversationId)}`);
        const response = await fetch(url, {
          method: 'GET',
          headers: streamHeaders(),
          credentials: 'same-origin',
          cache: 'no-store',
          signal: controller?.signal
        });
        if (attempt !== s.attempt || generation !== s.generation || controller !== s.controller) {
          try {
            const pending = response.body?.cancel?.();
            if (pending && typeof pending.catch === 'function') pending.catch(() => {});
          } catch { /* ignore */ }
          return;
        }
        if (response.status === 429) {
          await handleStreamTooMany(response, attempt, generation, conversationId);
          return;
        }
        if (response.status === 401 || response.status === 403) {
          try {
            const pending = response.body?.cancel?.();
            if (pending && typeof pending.catch === 'function') pending.catch(() => {});
          } catch { /* ignore */ }
          await recoverStreamAuth(generation, conversationId);
          return;
        }
        const contentType = String(response.headers.get('content-type') || '').toLowerCase();
        if (!response.ok || !contentType.includes('text/event-stream') || !response.body || typeof response.body.getReader !== 'function') {
          try {
            const pending = response.body?.cancel?.();
            if (pending && typeof pending.catch === 'function') pending.catch(() => {});
          } catch { /* ignore */ }
          failStream(attempt, generation, {reason: `HTTP ${response.status}`});
          return;
        }
        const reader = response.body.getReader();
        s.reader = reader;
        await readStreamLoop({reader, attempt, generation, conversationId, controller});
      } catch (error) {
        if (attempt !== s.attempt || generation !== s.generation) return;
        if (error?.name === 'AbortError') return;
        failStream(attempt, generation, {reason: String(error?.message || error || 'network')});
      }
    })();
  }

  function mergeStepCollections(existingSteps, incomingSteps) {
    const keyOf = (step) => `${step.kind === 'user' ? 'u' : 'r'}\u0000${step.id}`;
    const map = new Map();
    for (const step of existingSteps || []) map.set(keyOf(step), step);
    for (const step of incomingSteps || []) map.set(keyOf(step), step);
    return [...map.values()].sort((a, b) => {
      const atDiff = (Number(a.at) || 0) - (Number(b.at) || 0);
      if (atDiff) return atDiff;
      if (a.kind !== b.kind) return a.kind === 'user' ? -1 : 1;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
  }

  function renderTimelineHead() {
    const head = $('timelineHead');
    if (!head) return;
    const id = state.activeUiId || state.activeConversationId || state.conversation;
    const entry = id ? state.caches.conversations.get(id) : null;
    const windowInfo = entry?.window;
    const show = Boolean(entry?.trace && windowInfo && (windowInfo.hasMore || entry.olderLoading || entry.olderError));
    if (!show) {
      head.hidden = true;
      head.textContent = '';
      return;
    }
    head.hidden = false;
    head.textContent = '';
    if (entry.olderLoading) {
      const row = el('div', 'cx-earlier cx-earlier-loading');
      row.append(spinnerSpan(), el('span', '', '正在加载更早内容…'));
      head.append(row);
      return;
    }
    if (entry.olderError) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cx-earlier cx-earlier-error';
      button.textContent = `加载失败：${entry.olderError}（点击重试）`;
      button.addEventListener('click', () => loadOlder({auto: false}));
      head.append(button);
      return;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cx-earlier';
    button.textContent = '加载更早（约 24 轮）';
    button.title = `已加载 ${countText(windowInfo.loadedSteps || 0)} / ${countText(windowInfo.totalSteps || 0)} 步`;
    button.addEventListener('click', () => loadOlder({auto: false}));
    head.append(button);
  }

  async function loadOlder({auto = false} = {}) {
    const id = state.activeUiId || state.activeConversationId || state.conversation;
    const entry = id ? state.caches.conversations.get(id) : null;
    if (!entry || !entry.trace || !entry.window?.hasMore || entry.olderLoading) return false;
    if (auto && entry.autoOlderCursor === (entry.window.oldestCursor || '')) return false;
    if (auto) entry.autoOlderCursor = entry.window.oldestCursor || '';
    entry.olderLoading = true;
    entry.olderError = '';
    renderTimelineHead();
    try {
      const params = new URLSearchParams();
      params.set('conversation', id);
      params.set('before', entry.window.oldestCursor || '');
      params.set('minRounds', '24');
      params.set('maxSteps', '240');
      const response = await apiFetch(`api/execution/trace?${params.toString()}`, {headers: authHeaders()});
      let data = null;
      try { data = await response.json(); } catch { /* handled below */ }
      if (!response.ok || !data || data.ok === false) {
        const error = new Error(data?.error || `HTTP ${response.status}`);
        error.status = response.status;
        error.stale = response.status === 403;
        throw error;
      }
      applyEnvelope(data);
      if (data.pending || !Array.isArray(data.steps)) throw new Error('会话内容已变化');
      const current = state.caches.conversations.get(id);
      if (!current || current.evicted || current !== entry) return false;
      const incoming = data.steps;
      const view = scrollView();
      const beforeTop = view.top();
      const beforeFull = view.full();
      const merged = data.window?.cursorMissed
        ? incoming
        : mergeStepCollections(entry.trace.steps || [], incoming);
      entry.trace = {
        ...entry.trace,
        conversation: data.conversation || entry.trace.conversation,
        navigation: data.navigation || entry.trace.navigation,
        live: entry.live?.loaded ? entry.live.live : (data.live || entry.trace.live),
        steps: merged
      };
      entry.window = {
        ...(data.window || {}),
        loadedSteps: merged.length,
        totalSteps: data.window?.totalSteps ?? entry.window?.totalSteps ?? merged.length,
        totalRounds: data.window?.totalRounds ?? entry.window?.totalRounds ?? 0
      };
      entry.olderLoading = false;
      entry.olderError = '';
      if (data.window?.cursorMissed) {
        entry.autoOlderCursor = '';
        entry.olderError = '会话内容已变化，已回到最新';
        setTimeout(() => { if (entry.olderError) { entry.olderError = ''; renderTimelineHead(); } }, 3000);
      }
      if (state.activeUiId === id) {
        state._forceTimeline = true;
        const viewData = refreshView({render: false});
        if (viewData) render(viewData);
        const target = beforeTop + Math.max(0, scrollView().full() - beforeFull);
        scrollView().setTop(target);
        requestAnimationFrame(() => {
          scrollView().setTop(beforeTop + Math.max(0, scrollView().full() - beforeFull));
          updateJump();
        });
      } else {
        renderTimelineHead();
      }
      return true;
    } catch (error) {
      if (error?.name === 'AbortError') return false;
      entry.olderLoading = false;
      entry.olderError = String(error?.message || error);
      renderTimelineHead();
      return false;
    }
  }

  let olderScrollFrame = 0;
  async function loadOlderForFocus(focus, conversationId, attempt = 0) {
    if (state.activeUiId !== conversationId) return;
    if (attempt >= 5) {
      const card = findTaskCard(focus);
      if (card) { scrollToTaskCard(card); markTaskCardLocated(card); } else scrollToLatest(false);
      updateJump();
      return;
    }
    const entry = state.caches.conversations.get(conversationId);
    if (!entry || !entry.window?.hasMore) {
      const card = findTaskCard(focus);
      if (card) { scrollToTaskCard(card); markTaskCardLocated(card); } else scrollToLatest(false);
      updateJump();
      return;
    }
    const ok = await loadOlder({auto: false});
    if (!ok || state.activeUiId !== conversationId) return;
    const card = findTaskCard(focus);
    if (card) {
      requestAnimationFrame(() => {
        scrollToTaskCard(card);
        markTaskCardLocated(card);
        updateJump();
      });
      return;
    }
    loadOlderForFocus(focus, conversationId, attempt + 1);
  }

  function scheduleOlderAutoCheck() {
    if (olderScrollFrame) return;
    olderScrollFrame = requestAnimationFrame(() => {
      olderScrollFrame = 0;
      if (state.pane !== 'detail') return;
      const id = state.activeUiId || state.activeConversationId || state.conversation;
      const entry = id ? state.caches.conversations.get(id) : null;
      if (!entry || !entry.trace || !entry.window?.hasMore || entry.olderLoading || entry.olderError) return;
      const view = scrollView();
      const top = view.top();
      const previous = entry._lastScrollTop === null || entry._lastScrollTop === undefined ? top : entry._lastScrollTop;
      entry._lastScrollTop = top;
      if (top > 220 || previous <= 220) return;
      const cursor = entry.window.oldestCursor || '';
      if (!cursor || entry.autoOlderCursor === cursor) return;
      entry.autoOlderCursor = cursor;
      loadOlder({auto: true});
    });
  }

  function selectConversation(conversationId, {source = 'user', focus = null, fromHistory = false} = {}) {
    const id = String(conversationId || '').trim();
    if (!id || !CONVERSATION_ID.test(id)) return;
    if (state.sessionHistory.underDetail && state.sessionHistoryReturn && id !== state.sessionHistoryReturn.sessionId) {
      cancelSessionHistoryUnderDetail();
    }
    const wasDraft = Boolean(state.newSessionDraft);
    const enteringDetail = state.pane !== 'detail';
    // 从哪进入详情就从哪返回：左侧栏抽屉（手机端）点进的会话，返回时重新打开抽屉。
    const enteredFromDrawer = enteringDetail && sidebarDrawerOpen();
    const previous = state.conversation;
    const displayed = state.data?.selected || '';
    const keepListPane = source === 'follow' && (state.pane === 'list' || state.pane === 'home');
    if (wasDraft && !keepListPane) clearNewSessionDraft();
    if (state.pendingConversation && state.pendingConversation !== id) state.pendingConversation = '';
    if (source === 'follow' && id === displayed) return;
    if (source === 'user' && id === displayed && !state.follow && !enteringDetail && !wasDraft) return;
    if (source !== 'follow') {
      state.follow = false;
      const follow = $('followToggle');
      if (follow) follow.checked = false;
      if (sidebarDrawerOpen()) closeSidebarDrawer();
    }
    if (previous !== id && state.composerQuote) clearComposerQuote({silent: true});
    state.conversation = id;
    if (!keepListPane) state.pane = 'detail';
    if (enteringDetail && !keepListPane) state.detailOrigin = enteredFromDrawer ? 'drawer' : '';
    const entry = entryById(id, {create: true});
    if (!entry) return;
    const traceLoop = polling.trace;
    if (traceLoop.inflightId && traceLoop.inflightId !== id && traceLoop.controller) {
      try { traceLoop.controller.abort(); } catch { /* ignore */ }
      traceLoop.loading = false;
      traceLoop.active = 0;
      traceLoop.inflightId = '';
      traceLoop.queued = false;
      traceLoop.controller = null;
    }
    if (state.activeUiId !== id) activateEntryUi(id, {saveScroll: !enteringDetail});
    const hasCache = Boolean(entry.trace);
    const revisiting = hasCache && entry.ui.visited === true;
    if (focus && (focus.taskCallId || focus.subagentId)) {
      state.focusReturn = {
        conversationId: id,
        taskCallId: String(focus.taskCallId || ''),
        subagentId: String(focus.subagentId || '')
      };
      entry.ui.focusReturn = state.focusReturn;
    } else if (source === 'user') {
      state.focusReturn = null;
      entry.ui.focusReturn = null;
    }
    // 上次离开时在底部跟随最新：回来继续跟随（滚到最新），而不是恢复旧位置
    // ——运行中的会话在离开期间已增长多屏，旧位置会让人误以为不再跟随。
    const followBottom = !revisiting || entry.ui.atBottom === true;
    state._restoreScroll = revisiting && !followBottom ? (Number(entry.ui.scrollTop) || 0) : null;
    state.firstRender = followBottom;
    state.stickBottom = followBottom;
    state.detailScroll = revisiting && !followBottom ? entry.ui.scrollTop : 0;
    if (!hasCache && !keepListPane && (!state.pendingConversation || state.pendingConversation !== id)) {
      renderDetailLoading('正在加载会话…');
    }
    applyPane();
    if (!fromHistory && !keepListPane && isMobileView() && (enteringDetail || id !== previous)) pushPaneHistory();
    else if (!keepListPane) syncUrl();
    if (state.caches.overview?.data) {
      const data = refreshView({render: false});
      if (data) {
        if (hasCache || keepListPane) render(data);
        else renderNotice(data);
      }
    }
    if (isMobileView() && !hasCache && !keepListPane) {
      try { window.scrollTo({top: 0, behavior: 'auto'}); } catch { window.scrollTo(0, 0); }
    }
    if (isCompactMode()) closeCompactSidebar();
    if (!state.awaitingAccess && !polling.paused) {
      syncStreamTarget();
      loadTrace(id);
      loadLive();
    }
  }

  function isMobileView() {
    try { return window.matchMedia('(max-width: 860px)').matches; } catch { return false; }
  }

  function closeListTarget() {
    return state.conversation || state.data?.selected || '';
  }

  function updateCloseListButton() {
    const button = $('closeList');
    if (button) {
      const compactOpen = compactSidebarOpen();
      const drawerOpen = sidebarDrawerOpen();
      const visible = compactOpen || drawerOpen;
      button.hidden = !visible;
      if (visible) button.title = '关闭左侧边栏';
    }
    const toggle = $('sidebarToggle');
    if (toggle) {
      const mobile = isMobileView();
      const detail = state.pane === 'detail';
      const wanted = mobile && detail ? 'back' : 'menu';
      if (toggle.dataset.icon !== wanted) {
        toggle.textContent = '';
        toggle.append(svgIcon(wanted));
        toggle.dataset.icon = wanted;
      }
      const compact = isCompactMode();
      const shown = compact ? compactSidebarOpen() : state.sidebarVisible;
      let label;
      if (mobile) {
        label = detail ? '返回上一页' : (sidebarDrawerOpen() ? '关闭左侧边栏' : '打开左侧边栏');
      } else {
        label = shown ? '隐藏项目会话栏' : '显示项目会话栏';
      }
      toggle.title = label;
      toggle.setAttribute('aria-label', label);
    }
    const homeOpen = $('homeOpen');
    if (homeOpen) homeOpen.hidden = isMobileView() || state.pane !== 'detail';
  }

  function applyPane() {
    const app = $('app');
    if (app) app.dataset.pane = state.pane;
    if (state.pane !== 'home' && homeQuickTimer) {
      clearTimeout(homeQuickTimer);
      homeQuickTimer = null;
    }
    updateCloseListButton();
    updateWorkspaceEntry();
    updateSummaryEntry();
    scheduleArmHomeGuard();
  }

  // ---------- mobile navigation history: system back gesture steps through in-page panes ----------
  // On phones the list is the primary page; a conversation id is only kept in
  // the URL while its detail page is open. Every pane change records a history
  // entry (cxPane / cxConversation / cxDepth) so the system back gesture returns
  // detail -> list (and between conversations) instead of leaving the page/app.
  function paneUrlFor(pane = state.pane, conversationId = state.conversation) {
    const url = new URL(location.href);
    // 草稿态（新建会话尚未发送）不属于任何已有会话：URL 不带旧会话的
    // conversation 参数，避免刷新/返回误入旧会话并丢失草稿。
    const target = state.newSessionDraft ? '' : conversationId;
    if (pane === 'detail' && !state.follow && target) url.searchParams.set('conversation', target);
    else url.searchParams.delete('conversation');
    return url.href;
  }

  function paneHistoryState(depth) {
    const base = history.state && typeof history.state === 'object' ? history.state : {};
    // Overlay / guard markers belong to their own entries only; pane entries must
    // never inherit them (a modal submit can close an overlay and navigate at once).
    const {cxOverlay, cxOverlayDepth, cxHomeGuard, ...rest} = base;
    const next = {
      ...rest,
      cxPane: state.pane,
      cxConversation: state.pane === 'detail' && !state.newSessionDraft ? (state.conversation || '') : '',
      cxDepth: Number.isFinite(depth) ? depth : (Number(rest.cxDepth) || 0)
    };
    // 首页守卫条目原地更新（URL / 草稿同步）时保留守卫标记。
    if (cxHomeGuard === true && (state.pane === 'home' || state.pane === 'list')) next.cxHomeGuard = true;
    return next;
  }

  function syncUrl() {
    try {
      const next = isMobileView() ? paneHistoryState() : history.state;
      history.replaceState(next, '', paneUrlFor());
    } catch { /* history is optional */ }
  }

  function pushPaneHistory() {
    try {
      const histOverlayDepth = Math.max(0, Number(history.state?.cxOverlayDepth) || 0);
      const staleOverlay = histOverlayDepth > overlays.length;
      const baseDepth = Number(history.state?.cxDepth) || 0;
      // An overlay entry that was just closed (e.g. drawer → session) is reused
      // for the new pane entry instead of pushing on top of a dead entry.
      const depth = staleOverlay
        ? (state.pane === 'detail' ? Math.max(1, baseDepth) : baseDepth)
        : baseDepth + 1;
      const next = paneHistoryState(depth);
      if (staleOverlay) history.replaceState(next, '', paneUrlFor());
      else history.pushState(next, '', paneUrlFor());
    } catch { /* history is optional */ }
  }

  // ---------- overlay back stack: system back closes the topmost overlay first ----------
  // Every dialog / full-screen viewer / popover calls trackOverlayOpen while it is
  // visible. Opening pushes one history entry (cxOverlay / cxOverlayDepth); the
  // system back gesture then closes the top overlay instead of leaving the page.
  const overlays = [];
  let overlayClosingFromHistory = false;
  let overlayReconcileScheduled = false;
  let overlayReconcilePending = false;

  function trackOverlayOpen(id, close) {
    if (overlays.some((entry) => entry.id === id)) return;
    overlays.push({id, close});
    if (!isMobileView()) return;
    try {
      const base = history.state && typeof history.state === 'object' ? history.state : {};
      const histDepth = Math.max(0, Number(base.cxOverlayDepth) || 0);
      const {cxHomeGuard, ...rest} = base;
      const nextState = {...rest, cxOverlay: id, cxOverlayDepth: overlays.length};
      // Reuse the current entry when it already sits at this overlay depth
      // (e.g. a menu closes and a modal opens within the same gesture).
      if (histDepth === overlays.length) history.replaceState(nextState, '', location.href);
      else history.pushState(nextState, '', location.href);
    } catch { /* history is optional */ }
  }

  function trackOverlayClosed(id) {
    const index = overlays.findIndex((entry) => entry.id === id);
    if (index < 0) return;
    overlays.splice(index, 1);
    if (!isMobileView() || overlayClosingFromHistory) return;
    scheduleOverlayReconcile();
  }

  // 桌面端打开的浮层不写 history 深度；窗口缩到 ≤860px 跨入移动视图时，
  // 把当前 history 条目的 overlay 深度对齐到已打开浮层数，避免之后关闭内层
  // 查看器时 go(-n) 回退过头把工作区面板一并关掉。
  let overlayHistoryMobile = null;
  function syncOverlayHistoryForViewport() {
    const mobile = isMobileView();
    if (mobile === overlayHistoryMobile) return;
    overlayHistoryMobile = mobile;
    if (!mobile || !overlays.length) return;
    try {
      const base = history.state && typeof history.state === 'object' ? history.state : {};
      const top = overlays[overlays.length - 1];
      if (Number(base.cxOverlayDepth || 0) !== overlays.length) {
        history.replaceState({...base, cxOverlay: top ? top.id : '', cxOverlayDepth: overlays.length}, '', location.href);
      }
    } catch { /* history is optional */ }
  }

  function scheduleOverlayReconcile() {
    if (overlayReconcileScheduled) return;
    overlayReconcileScheduled = true;
    Promise.resolve().then(() => {
      overlayReconcileScheduled = false;
      if (!isMobileView() || overlayClosingFromHistory) return;
      try {
        const histDepth = Math.max(0, Number(history.state?.cxOverlayDepth) || 0);
        if (histDepth > overlays.length) {
          overlayReconcilePending = true;
          history.go(-(histDepth - overlays.length));
        }
      } catch { /* history is optional */ }
    });
  }

  // ---------- 首页返回守卫与全面屏手势 ----------
  // 手机端在首页（无浮层、侧栏关闭）额外压入一条同页「守卫」历史条目：
  // - 系统返回（全面屏左→右滑）先落在守卫上：第一次返回（轻滑）打开左侧栏而不是退出页面；
  //   守卫被消耗后当前停留在首页基线条目，第二次返回（或长滑触发多次返回）由浏览器/PWA
  //   原生退出页面。
  // - 首页上手指左→右滑（页面内触摸）：轻滑等同一次返回（打开左侧栏）；滑动距离 ≥ 半屏
  //   （重滑/长滑）直接退出页面；由返回手势打开的侧栏上再次左→右滑视为第二次滑动，同样退出。
  // - 退出页面：独立 PWA 窗口优先 window.close()（Chromium 内核 standalone/fullscreen 可用）；
  //   普通标签页/不支持的壳按历史返回离开，没有上一页时停在首页基线条目，下一次系统返回即原生退出。
  const HOME_SWIPE_LIGHT_PX = 56;
  const HOME_SWIPE_EDGE_PX = 28;
  let homeGuardArmed = false;
  let homeGuardTimer = null;
  let homeExitPending = false;
  let homeSwipeUi = null;
  let lastHomeTouchSwipe = null;
  let lastHomeTouchTimer = null;
  let mobileViewportWas = isMobileView();

  function homeGuardEligible() {
    if (SHELL_MODE) return false;
    if (!isMobileView()) return false;
    if (state.pane !== 'home' && state.pane !== 'list') return false;
    if (overlays.length) return false;
    if (sidebarDrawerOpen()) return false;
    return true;
  }

  function armHomeGuard() {
    if (!homeGuardEligible()) return;
    const base = history.state && typeof history.state === 'object' ? history.state : {};
    if (base.cxHomeGuard === true) {
      homeGuardArmed = true;
      return;
    }
    if (homeGuardArmed) return;
    try {
      const {cxOverlay, cxOverlayDepth, ...rest} = base;
      history.pushState({...rest, cxPane: 'home', cxConversation: '', cxDepth: 0, cxHomeGuard: true}, '', paneUrlFor('home', ''));
      homeGuardArmed = true;
    } catch { /* history is optional */ }
  }

  function scheduleArmHomeGuard() {
    if (homeGuardTimer) return;
    homeGuardTimer = setTimeout(() => {
      homeGuardTimer = null;
      armHomeGuard();
    }, 0);
  }

  function disarmHomeGuard() {
    homeGuardArmed = false;
    if (homeGuardTimer) {
      clearTimeout(homeGuardTimer);
      homeGuardTimer = null;
    }
  }

  function homeSwipeHeavyPx() {
    const width = Number(window.innerWidth) || 360;
    return Math.max(160, Math.round(width * 0.5));
  }

  function takeRecentHomeTouchSwipe() {
    const swipe = lastHomeTouchSwipe;
    if (lastHomeTouchTimer) {
      clearTimeout(lastHomeTouchTimer);
      lastHomeTouchTimer = null;
    }
    lastHomeTouchSwipe = null;
    if (!swipe || swipe.handled) return null;
    if (Date.now() - swipe.at > 700) return null;
    swipe.handled = true;
    return swipe;
  }

  function requestHomeExit() {
    // 壳模式：首页返回交还宿主，页面自己不退出 / 不提示。
    if (SHELL_MODE) return;
    homeSwipeUi = null;
    lastHomeTouchSwipe = null;
    if (lastHomeTouchTimer) {
      clearTimeout(lastHomeTouchTimer);
      lastHomeTouchTimer = null;
    }
    const standalone = isStandaloneDisplay();
    if (standalone) {
      // 独立 PWA 窗口：Chromium 内核（Chrome / Edge 网页应用）允许脚本关闭自身窗口。
      try { window.close(); } catch { /* ignore */ }
    }
    const leave = () => {
      if (homeGuardArmed || history.state?.cxHomeGuard === true) {
        // 先消耗首页守卫（等同系统返回一步），handlePopState 会继续返回离开本页。
        homeExitPending = true;
        disarmHomeGuard();
        try { history.back(); } catch { homeExitPending = false; }
        return;
      }
      try { history.back(); } catch { /* ignore */ }
      setTimeout(() => {
        if (isMobileView() && (state.pane === 'home' || state.pane === 'list') && !overlays.length) {
          showCenterTip('再返回一次退出页面', 'info');
        }
      }, 260);
    };
    if (standalone) setTimeout(leave, 80);
    else leave();
  }

  function handleHomeBackGesture() {
    if (SHELL_MODE) return;
    homeSwipeUi = null;
    const swipe = takeRecentHomeTouchSwipe();
    if (swipe && swipe.dx >= homeSwipeHeavyPx()) {
      requestHomeExit();
      return;
    }
    if (state.awaitingAccess) return;
    openSidebarDrawer({fromBackGesture: true});
    showCenterTip('再返回一次退出页面', 'info');
  }

  function triggerHomeBackGesture() {
    if (SHELL_MODE) return;
    homeSwipeUi = null;
    lastHomeTouchSwipe = null;
    if (lastHomeTouchTimer) {
      clearTimeout(lastHomeTouchTimer);
      lastHomeTouchTimer = null;
    }
    if (history.state?.cxHomeGuard === true) {
      // 与系统返回同一条路径：消耗守卫后由 handlePopState 打开左侧栏并提示。
      homeGuardArmed = true;
      try { history.back(); return; } catch { /* fall through */ }
    }
    disarmHomeGuard();
    if (state.awaitingAccess) return;
    openSidebarDrawer({fromBackGesture: true});
    showCenterTip('再返回一次退出页面', 'info');
  }

  function applyHomeSwipe(swipe) {
    if (SHELL_MODE) return;
    if (!isMobileView() || state.awaitingAccess) return;
    if (overlays.length) return;
    if (sidebarDrawerOpen()) {
      // 由返回手势打开的侧栏上再次左→右滑：视为第二次滑动 → 退出页面。
      if (drawerOpenedByBackGesture === true) requestHomeExit();
      return;
    }
    if (state.pane !== 'home' && state.pane !== 'list') return;
    if (swipe.dx >= homeSwipeHeavyPx()) {
      requestHomeExit();
      return;
    }
    triggerHomeBackGesture();
  }

  function homeSwipeAllowed(target) {
    if (SHELL_MODE) return false;
    if (!isMobileView() || state.awaitingAccess) return false;
    if (overlays.length) return false;
    const blocked = 'input, textarea, select, .cx-composer, .cx-modal, .cx-attach-sheet, .cx-fullscreen';
    const interactive = 'button, a, [contenteditable="true"], .cx-sidebar';
    if (sidebarDrawerOpen()) {
      if (drawerOpenedByBackGesture !== true) return false;
      return !(target && typeof target.closest === 'function' && target.closest(blocked));
    }
    if (state.pane !== 'home' && state.pane !== 'list') return false;
    return !(target && typeof target.closest === 'function' && target.closest(`${blocked}, ${interactive}`));
  }

  function setupHomeSwipeGesture() {
    document.addEventListener('touchstart', (event) => {
      homeSwipeUi = null;
      lastHomeTouchSwipe = null;
      if (!event.touches || event.touches.length !== 1) return;
      const touch = event.touches[0];
      if (!homeSwipeAllowed(event.target)) return;
      homeSwipeUi = {
        startX: touch.clientX,
        startY: touch.clientY,
        x: touch.clientX,
        y: touch.clientY,
        edge: !sidebarDrawerOpen() && touch.clientX <= HOME_SWIPE_EDGE_PX,
        active: true
      };
    }, {passive: true, capture: true});
    document.addEventListener('touchmove', (event) => {
      const ui = homeSwipeUi;
      if (!ui || !ui.active) return;
      if (!event.touches || event.touches.length !== 1) { homeSwipeUi = null; return; }
      const touch = event.touches[0];
      ui.x = touch.clientX;
      ui.y = touch.clientY;
      const dx = ui.x - ui.startX;
      const dy = ui.y - ui.startY;
      if (dy > 0 && Math.abs(dy) > 48 && Math.abs(dy) > Math.abs(dx)) ui.active = false;
    }, {passive: true, capture: true});
    const finish = (event) => {
      const ui = homeSwipeUi;
      homeSwipeUi = null;
      if (!ui || !ui.active) return;
      const dx = ui.x - ui.startX;
      const dy = ui.y - ui.startY;
      if (dx < HOME_SWIPE_LIGHT_PX || Math.abs(dy) > Math.abs(dx) * 0.8) return;
      const swipe = {dx, dy, at: Date.now(), edge: ui.edge, handled: false};
      lastHomeTouchSwipe = swipe;
      if (event.type === 'touchcancel') return; // 系统接管边缘手势：交给随后的 popstate 判断轻/重
      if (ui.edge) {
        // 边缘起手可能同时触发系统返回：稍候由 popstate 统一处理，避免重复计数。
        if (lastHomeTouchTimer) clearTimeout(lastHomeTouchTimer);
        lastHomeTouchTimer = setTimeout(() => {
          lastHomeTouchTimer = null;
          if (swipe.handled) return;
          swipe.handled = true;
          applyHomeSwipe(swipe);
        }, 220);
        return;
      }
      swipe.handled = true;
      applyHomeSwipe(swipe);
    };
    document.addEventListener('touchend', finish, {passive: true, capture: true});
    document.addEventListener('touchcancel', finish, {passive: true, capture: true});
  }

  function rememberDetailScroll() {
    // Remember where the reader was in the detail page so "返回会话" restores it.
    if (state.pane === 'detail') {
      try { state.detailScroll = scrollView().top(); } catch { state.detailScroll = 0; }
      const entry = state.activeUiId ? state.caches.conversations.get(state.activeUiId) : null;
      if (entry) {
        entry.ui.scrollTop = state.detailScroll;
        entry.ui.atBottom = state.stickBottom || isNearBottom(160);
      }
    }
  }

  function showHomeInternal({fromHistory = false} = {}) {
    if (state.sessionHistory.underDetail) cancelSessionHistoryUnderDetail();
    const cameFromDetail = state.pane === 'detail';
    const reopenDrawer = cameFromDetail && isMobileView() && state.detailOrigin === 'drawer';
    if (cameFromDetail) state.detailOrigin = '';
    if (state.pane === 'detail') rememberDetailScroll();
    if (state.pane !== 'home') state.homeActiveExpanded = false;
    state.pane = 'home';
    if (sidebarDrawerOpen()) closeSidebarDrawer();
    applyPane();
    if (!fromHistory) syncUrl();
    enterHomeDraft({workspace: defaultHomeWorkspace(), resetInput: true, preferSaved: true});
    try { window.scrollTo({top: 0, behavior: 'auto'}); } catch { window.scrollTo(0, 0); }
    const data = state.caches.overview?.data ? refreshView({render: false}) : state.data;
    if (data) {
      state.data = data;
      render(data);
    } else {
      updateComposer();
    }
    scheduleJump();
    // 从左侧栏进入的会话：返回时回到左侧栏（重新打开抽屉），而不是停在首页。
    if (reopenDrawer) openSidebarDrawer();
  }

  function showHome() {
    // 移动端从历史会话页进入的会话：按返回先回到历史会话页（保留列表/搜索/滚动）
    if (isMobileView() && state.sessionHistoryReturn && state.sessionHistoryReturn.sessionId === String(state.conversation || '')) {
      try { history.back(); return; } catch { /* fall through */ }
    }
    // Return all the way to the base home entry so one more back gesture from
    // home leaves the page (instead of stepping through stacked details).
    if (isMobileView() && history.state?.cxPane === 'detail') {
      const depth = Number(history.state.cxDepth) || 0;
      if (depth > 0) {
        try { history.go(-depth); return; } catch { /* fall back to direct switch */ }
      }
    }
    showHomeInternal();
  }

  function resumeDetail() {
    const conversationId = closeListTarget();
    if (!conversationId) return;
    selectConversation(conversationId, {source: 'history'});
    applyPane();
  }

  function navigateTo(conversationId, focus = null) {
    if (!conversationId) return;
    selectConversation(conversationId, {source: 'user', focus});
  }

  function applyDetailFromHistory(conversationId) {
    let id = String(conversationId || '');
    if (!id || !CONVERSATION_ID.test(id)) {
      try { id = new URLSearchParams(location.search).get('conversation') || ''; } catch { id = ''; }
    }
    if (!id || !CONVERSATION_ID.test(id)) { showHomeInternal({fromHistory: true}); return; }
    selectConversation(id, {source: 'history', fromHistory: true});
    applyPane();
  }

  function handlePopState(event) {
    if (!isMobileView()) return;
    const st = event.state && typeof event.state === 'object' ? event.state : {};
    if (homeExitPending) {
      homeExitPending = false;
      // 退出请求的第一步返回（守卫 → 首页基线条目）：不打开侧栏，继续返回离开本页；
      // 若已没有更早的历史条目，页面停在首页，下一次系统返回即原生退出。
      try { history.back(); } catch { /* ignore */ }
      setTimeout(() => {
        if (isMobileView() && (state.pane === 'home' || state.pane === 'list') && !overlays.length) {
          showCenterTip('再返回一次退出页面', 'info');
        }
      }, 260);
      return;
    }
    const wasGuardArmed = homeGuardArmed;
    const wantOverlayDepth = Math.max(0, Number(st.cxOverlayDepth) || 0);
    if (st.cxHomeGuard === true && !wantOverlayDepth) homeGuardArmed = true;
    if (overlayReconcilePending) {
      overlayReconcilePending = false;
      // A UI close already removed the overlay(s); this traversal only drops
      // their history entries, so the pane below must stay untouched.
      if (overlays.length === wantOverlayDepth) return;
    }
    if (overlays.length > wantOverlayDepth) {
      overlayClosingFromHistory = true;
      let refused = false;
      try {
        while (overlays.length > wantOverlayDepth) {
          const top = overlays[overlays.length - 1];
          const before = overlays.length;
          try { top.close?.(); } catch { /* ignore */ }
          if (overlays.length === before) { refused = true; break; }
        }
      } finally {
        overlayClosingFromHistory = false;
      }
      if (refused) {
        // The overlay refused to close (e.g. an in-flight submit): put the
        // history entry back so the stack and history stay aligned.
        try {
          const top = overlays[overlays.length - 1];
          history.pushState({...st, cxOverlay: top ? top.id : '', cxOverlayDepth: overlays.length}, '', location.href);
        } catch { /* ignore */ }
        return;
      }
      const paneSame = ((st.cxPane === 'home' || st.cxPane === 'list') && state.pane === 'home')
        || (st.cxPane === 'detail' && state.pane === 'detail' && String(st.cxConversation || '') === String(state.conversation || ''));
      if (paneSame) return;
      if (!st.cxPane) {
        if (state.pane === 'detail') showHomeInternal({fromHistory: true});
        return;
      }
    } else if (wantOverlayDepth > overlays.length) {
      // Forward navigation into a stale overlay entry: normalize it to the real stack.
      try {
        const top = overlays[overlays.length - 1];
        history.replaceState({...st, cxOverlay: top ? top.id : '', cxOverlayDepth: overlays.length}, '', location.href);
      } catch { /* ignore */ }
    }
    if (wasGuardArmed && !st.cxHomeGuard && !st.cxOverlay && !wantOverlayDepth
      && (st.cxPane === 'home' || st.cxPane === 'list' || !st.cxPane)
      && (state.pane === 'home' || state.pane === 'list') && !overlays.length && !sidebarDrawerOpen()) {
      // 首页守卫被系统返回消耗：第一次返回打开左侧栏并停留在首页基线条目，
      // 再次返回（两次滑动 / 长滑触发的多次返回）由浏览器/PWA 原生退出页面。
      disarmHomeGuard();
      handleHomeBackGesture();
      return;
    }
    // 从会话页返回历史页浮层条目：重新显示历史会话页（保留搜索/滚动）
    if (st.cxOverlay === 'sessionHistory' && state.sessionHistory.underDetail && overlays.some((entry) => entry.id === 'sessionHistory')) {
      restoreSessionHistoryFromDetail();
      return;
    }
    if (!st.cxPane) {
      if (state.pane === 'detail') showHomeInternal({fromHistory: true});
      return;
    }
    if (st.cxPane === 'detail') { applyDetailFromHistory(String(st.cxConversation || '')); return; }
    if (st.cxPane === 'home' || st.cxPane === 'list') showHomeInternal({fromHistory: true});
  }

  // From a subagent, returning to its main conversation should land on the
  // Task card that opened this subagent instead of the top/bottom of the trace.
  function returnToMain(nav) {
    const parent = nav?.parent;
    if (!parent?.conversationId) return;
    const subagentId = nav.currentId || state.data?.trace?.conversation?.id || state.conversation;
    navigateTo(parent.conversationId, {
      taskCallId: parent.taskCallId || '',
      subagentId
    });
  }

  function initLocationState() {
    try {
      const value = new URLSearchParams(location.search).get('conversation');
      if (value && CONVERSATION_ID.test(value)) {
        state.follow = false;
        state.conversation = value;
        state.pane = 'detail';
      } else {
        state.pane = 'home';
      }
    } catch { state.pane = 'home'; }
    applyPane();
    initPaneHistory();
  }

  function initPaneHistory() {
    if (!isMobileView()) return;
    try {
      const raw = history.state && typeof history.state === 'object' ? history.state : {};
      const {cxOverlay, cxOverlayDepth, cxHomeGuard, ...base} = raw;
      if (state.pane === 'detail' && state.conversation) {
        // Deep link: keep home as the base entry and push the detail on top,
        // so the back gesture returns to home instead of exiting.
        history.replaceState({...base, cxPane: 'home', cxConversation: '', cxDepth: 0}, '', paneUrlFor('home', ''));
        pushPaneHistory();
      } else {
        history.replaceState({...base, cxPane: 'home', cxConversation: '', cxDepth: 0}, '', paneUrlFor());
        armHomeGuard();
      }
    } catch { /* history is optional */ }
  }

  const SIDEBAR_STORAGE = 'bridge-execution-sidebar';
  const SIDEBAR_WIDTH_STORAGE = 'bridge-execution-sidebar-width';
  const SIDEBAR_WIDTH_DEFAULT = 294;
  const SIDEBAR_WIDTH_MIN = 260;
  const SIDEBAR_WIDTH_MAX = 560;
  const SIDEBAR_MAIN_MIN = 420;
  const COMPOSER_COLLAPSED_STORAGE = 'bridge-execution-composer-collapsed';
  // 跳转按钮位置仅本机有效（localStorage），不回传服务端、不跨设备同步。
  // v3：位置改为屏幕视觉坐标（viewport px），不再随字体大小 / 缩放比例移动。
  const JUMP_POSITION_STORAGE = 'bridge-execution-jump-position-v3';
  const LEGACY_JUMP_POSITION_STORAGE = ['bridge-execution-jump-position-v2', 'bridge-execution-jump-position'];

  function sidebarWidthBounds() {
    const viewport = toLayoutPx(Number(window.innerWidth) || 0);
    const max = Math.max(SIDEBAR_WIDTH_MIN, Math.min(SIDEBAR_WIDTH_MAX, viewport - SIDEBAR_MAIN_MIN));
    return {min: SIDEBAR_WIDTH_MIN, max};
  }

  function clampSidebarWidth(value) {
    const numeric = Number(value);
    const raw = Number.isFinite(numeric) && numeric > 0 ? numeric : SIDEBAR_WIDTH_DEFAULT;
    const {min, max} = sidebarWidthBounds();
    return Math.round(Math.min(max, Math.max(min, raw)));
  }

  function applySidebarWidth() {
    const width = clampSidebarWidth(state.sidebarWidth);
    const app = $('app');
    if (app) app.style.setProperty('--cx-side-w', `${width}px`);
    const handle = $('sidebarResize');
    if (handle) {
      const bounds = sidebarWidthBounds();
      handle.setAttribute('aria-valuemin', String(bounds.min));
      handle.setAttribute('aria-valuemax', String(bounds.max));
      handle.setAttribute('aria-valuenow', String(width));
    }
  }

  function saveSidebarWidth() {
    const width = clampSidebarWidth(state.sidebarWidth);
    try { localStorage.setItem(SIDEBAR_WIDTH_STORAGE, String(width)); } catch { /* storage is optional */ }
    queueSettingSync('sidebarWidth', width);
  }

  function setupSidebarResize() {
    const handle = $('sidebarResize');
    if (!handle) return;
    handle.addEventListener('pointerdown', (event) => {
      if (isMobileView()) return;
      if (event.button !== undefined && event.button !== 0) return;
      event.preventDefault();
      const pointerId = event.pointerId;
      const startX = event.clientX;
      const startWidth = clampSidebarWidth(state.sidebarWidth);
      let moved = false;
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        document.body.classList.remove('cx-sidebar-resizing');
        delete handle.dataset.dragging;
        try { handle.releasePointerCapture?.(pointerId); } catch { /* ignore */ }
      };
      const onMove = (moveEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        moveEvent.preventDefault();
        moved = true;
        state.sidebarWidth = clampSidebarWidth(startWidth + toLayoutPx(moveEvent.clientX - startX));
        applySidebarWidth();
      };
      const finish = (finishEvent) => {
        if (finishEvent.pointerId !== pointerId) return;
        cleanup();
        if (moved) saveSidebarWidth();
      };
      try { handle.setPointerCapture?.(pointerId); } catch { /* ignore */ }
      handle.dataset.dragging = '1';
      document.body.classList.add('cx-sidebar-resizing');
      window.addEventListener('pointermove', onMove, {passive: false});
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    });
    handle.addEventListener('dblclick', (event) => {
      if (isMobileView()) return;
      event.preventDefault();
      state.sidebarWidth = SIDEBAR_WIDTH_DEFAULT;
      applySidebarWidth();
      saveSidebarWidth();
    });
    handle.addEventListener('keydown', (event) => {
      if (isMobileView()) return;
      const current = clampSidebarWidth(state.sidebarWidth);
      const step = event.shiftKey ? 32 : 16;
      let next = null;
      if (event.key === 'ArrowLeft') next = current - step;
      else if (event.key === 'ArrowRight') next = current + step;
      else if (event.key === 'Home') next = SIDEBAR_WIDTH_MIN;
      else if (event.key === 'End') next = SIDEBAR_WIDTH_MAX;
      else if (event.key === 'Enter') next = SIDEBAR_WIDTH_DEFAULT;
      if (next === null) return;
      event.preventDefault();
      state.sidebarWidth = clampSidebarWidth(next);
      applySidebarWidth();
      saveSidebarWidth();
    });
  }

  function applySidebar() {
    const app = $('app');
    if (app) app.dataset.sidebar = state.sidebarVisible ? 'shown' : 'hidden';
    updateCloseListButton();
  }

  function initSidebar() {
    try {
      const saved = localStorage.getItem(SIDEBAR_STORAGE);
      if (saved === '0') state.sidebarVisible = false;
      const savedWidth = Number(localStorage.getItem(SIDEBAR_WIDTH_STORAGE));
      if (Number.isFinite(savedWidth) && savedWidth > 0) state.sidebarWidth = savedWidth;
    } catch { /* storage is optional */ }
    state.projectLayout = loadProjectLayout();
    state.collapsedProjects = new Set(state.projectLayout.collapsedProjects || []);
    state.collapsedGroups = new Set(state.projectLayout.collapsedGroups || []);
    state.expandedPinnedSessions = new Set(state.projectLayout.expandedPinnedSessions || []);
    state.expandedSessionSubagents = new Set(state.projectLayout.expandedSessionSubagents || []);
    const button = $('sidebarToggle');
    if (button && !button.firstChild) button.append(svgIcon('menu'));
    const homeOpenButton = $('homeOpen');
    if (homeOpenButton && !homeOpenButton.firstChild) homeOpenButton.append(svgIcon('home'));
    const close = $('closeList');
    if (close && !close.firstChild) close.append(svgIcon('close'));
    const shellDevices = $('shellDeviceList');
    if (shellDevices && !shellDevices.firstChild) shellDevices.append(svgIcon('devicesBack'));
    const modalClose = $('newSessionClose');
    if (modalClose && !modalClose.firstChild) modalClose.append(svgIcon('close'));
    const messageEditCloseIcon = $('messageEditClose');
    if (messageEditCloseIcon && !messageEditCloseIcon.firstChild) messageEditCloseIcon.append(svgIcon('close'));
    const composerSettingsClose = $('composerSettingsClose');
    if (composerSettingsClose && !composerSettingsClose.firstChild) composerSettingsClose.append(svgIcon('close'));
    const composerPlus = $('composerPlus');
    if (composerPlus && !composerPlus.firstChild) composerPlus.append(svgIcon('plus'));
    const fullscreenAttach = $('composerFullscreenAttach');
    if (fullscreenAttach && !fullscreenAttach.firstChild) fullscreenAttach.append(svgIcon('plus'));
    const imageViewerClose = $('imageViewerClose');
    if (imageViewerClose && !imageViewerClose.firstChild) imageViewerClose.append(svgIcon('close'));
    const imageViewerDownload = $('imageViewerDownload');
    if (imageViewerDownload && !imageViewerDownload.firstChild) imageViewerDownload.append(svgIcon('download'));
    const imageViewerRotate = $('imageViewerRotate');
    if (imageViewerRotate && !imageViewerRotate.firstChild) imageViewerRotate.append(svgIcon('rotate'));
    const imageViewerFlip = $('imageViewerFlip');
    if (imageViewerFlip && !imageViewerFlip.firstChild) imageViewerFlip.append(svgIcon('flip'));
    const imageViewerPrev = $('imageViewerPrev');
    if (imageViewerPrev && !imageViewerPrev.firstChild) imageViewerPrev.append(svgIcon('chevron'));
    const imageViewerNext = $('imageViewerNext');
    if (imageViewerNext && !imageViewerNext.firstChild) imageViewerNext.append(svgIcon('chevron'));
    for (const icon of document.querySelectorAll('.cx-attach-sheet-icon[data-icon]')) {
      if (!icon.firstChild) icon.append(svgIcon(icon.dataset.icon || 'file'));
    }
    const composerExpand = $('composerExpand');
    if (composerExpand && !composerExpand.firstChild) composerExpand.append(svgIcon('expand'));
    const composerOptimize = $('composerOptimize');
    if (composerOptimize && !composerOptimize.firstChild) composerOptimize.append(svgIcon('sparkle'));
    const composerProjectNotes = $('composerProjectNotes');
    if (composerProjectNotes && !composerProjectNotes.firstChild) composerProjectNotes.append(svgIcon('list'));
    const composerOptimizeUndo = $('composerOptimizeUndo');
    if (composerOptimizeUndo && !composerOptimizeUndo.firstChild) composerOptimizeUndo.append(svgIcon('undo'));
    const composerClear = $('composerClear');
    if (composerClear && !composerClear.firstChild) composerClear.append(svgIcon('close'));
    const composerFullscreenOptimize = $('composerFullscreenOptimize');
    if (composerFullscreenOptimize && !composerFullscreenOptimize.firstChild) composerFullscreenOptimize.append(svgIcon('sparkle'));
    const composerFullscreenOptimizeUndo = $('composerFullscreenOptimizeUndo');
    if (composerFullscreenOptimizeUndo && !composerFullscreenOptimizeUndo.firstChild) composerFullscreenOptimizeUndo.append(svgIcon('undo'));
    const composerFullscreenClear = $('composerFullscreenClear');
    if (composerFullscreenClear && !composerFullscreenClear.firstChild) composerFullscreenClear.append(svgIcon('close'));
    const commitFullscreenOptimize = $('commitFullscreenOptimize');
    if (commitFullscreenOptimize && !commitFullscreenOptimize.firstChild) commitFullscreenOptimize.append(svgIcon('sparkle'));
    const commitFullscreenOptimizeUndo = $('commitFullscreenOptimizeUndo');
    if (commitFullscreenOptimizeUndo && !commitFullscreenOptimizeUndo.firstChild) commitFullscreenOptimizeUndo.append(svgIcon('undo'));
    const commitFullscreenClear = $('commitFullscreenClear');
    if (commitFullscreenClear && !commitFullscreenClear.firstChild) commitFullscreenClear.append(svgIcon('close'));
    const composerFold = $('composerFold');
    if (composerFold && !composerFold.firstChild) composerFold.append(svgIcon('chevron'));
    const voiceInputButton = $('composerVoiceInput');
    if (voiceInputButton && !voiceInputButton.firstChild) voiceInputButton.append(svgIcon('mic'));
    const topMoreButton = $('topMoreOpen');
    if (topMoreButton && !topMoreButton.firstChild) topMoreButton.append(svgIcon('more'));
    const composerUnfoldIcon = $('composerUnfoldIcon');
    if (composerUnfoldIcon && !composerUnfoldIcon.firstChild) composerUnfoldIcon.append(svgIcon('chevron'));
    const composerFullscreenClose = $('composerFullscreenClose');
    if (composerFullscreenClose && !composerFullscreenClose.firstChild) composerFullscreenClose.append(svgIcon('close'));
    const fileViewerClose = $('fileViewerClose');
    if (fileViewerClose && !fileViewerClose.firstChild) fileViewerClose.append(svgIcon('close'));
    const projectGroupClose = $('projectGroupClose');
    if (projectGroupClose && !projectGroupClose.firstChild) projectGroupClose.append(svgIcon('close'));
    const projectNoteClose = $('projectNoteClose');
    if (projectNoteClose && !projectNoteClose.firstChild) projectNoteClose.append(svgIcon('close'));
    const projectRenameClose = $('projectRenameClose');
    if (projectRenameClose && !projectRenameClose.firstChild) projectRenameClose.append(svgIcon('close'));
    const projectNotesClose = $('projectNotesClose');
    if (projectNotesClose && !projectNotesClose.firstChild) projectNotesClose.append(svgIcon('close'));
    const dirPickerClose = $('dirPickerClose');
    if (dirPickerClose && !dirPickerClose.firstChild) dirPickerClose.append(svgIcon('close'));
    const confirmClose = $('confirmClose');
    if (confirmClose && !confirmClose.firstChild) confirmClose.append(svgIcon('close'));
    const sessionRenameClose = $('sessionRenameClose');
    if (sessionRenameClose && !sessionRenameClose.firstChild) sessionRenameClose.append(svgIcon('close'));
    const pwaOpenClose = $('pwaOpenClose');
    if (pwaOpenClose && !pwaOpenClose.firstChild) pwaOpenClose.append(svgIcon('close'));
    const displaySettingsClose = $('displaySettingsClose');
    if (displaySettingsClose && !displaySettingsClose.firstChild) displaySettingsClose.append(svgIcon('close'));
    const sessionOutlineClose = $('sessionOutlineClose');
    if (sessionOutlineClose && !sessionOutlineClose.firstChild) sessionOutlineClose.append(svgIcon('close'));
    const sessionSummaryClose = $('sessionSummaryClose');
    if (sessionSummaryClose && !sessionSummaryClose.firstChild) sessionSummaryClose.append(svgIcon('close'));
    const promptTemplatesClose = $('promptTemplatesClose');
    if (promptTemplatesClose && !promptTemplatesClose.firstChild) promptTemplatesClose.append(svgIcon('close'));
    const favoritesClose = $('favoritesClose');
    if (favoritesClose && !favoritesClose.firstChild) favoritesClose.append(svgIcon('close'));
    const sessionHistoryBack = $('sessionHistoryBack');
    if (sessionHistoryBack && !sessionHistoryBack.firstChild) sessionHistoryBack.append(svgIcon('back'));
    const sessionHistoryRefresh = $('sessionHistoryRefresh');
    if (sessionHistoryRefresh && !sessionHistoryRefresh.firstChild) sessionHistoryRefresh.append(svgIcon('refresh'));
    const sessionHistorySearchIcon = $('sessionHistorySearchIcon');
    if (sessionHistorySearchIcon && !sessionHistorySearchIcon.firstChild) sessionHistorySearchIcon.append(svgIcon('search'));
    const voiceCallMute = $('voiceCallMute');
    if (voiceCallMute && !voiceCallMute.firstChild) voiceCallMute.append(svgIcon('mic'));
    const voiceCallMode = $('voiceCallMode');
    if (voiceCallMode && !voiceCallMode.firstChild) voiceCallMode.append(svgIcon('expand'));
    const voiceCallSettings = $('voiceCallSettings');
    if (voiceCallSettings && !voiceCallSettings.firstChild) voiceCallSettings.append(svgIcon('gear'));
    const voiceCallHistory = $('voiceCallHistory');
    if (voiceCallHistory && !voiceCallHistory.firstChild) voiceCallHistory.append(svgIcon('list'));
    const voiceCallStop = $('voiceCallStop');
    if (voiceCallStop && !voiceCallStop.firstChild) voiceCallStop.append(svgIcon('phone'));
    const voiceRecordBack = $('voiceRecordBack');
    if (voiceRecordBack && !voiceRecordBack.firstChild) voiceRecordBack.append(svgIcon('back'));
    const voiceRecordsClose = $('voiceRecordsClose');
    if (voiceRecordsClose && !voiceRecordsClose.firstChild) voiceRecordsClose.append(svgIcon('close'));
    setupSidebarResize();
    applySidebarWidth();
    applySidebar();
  }

  function handleSidebarToggle() {
    if (isMobileView()) {
      if (state.pane === 'detail') { showHome(); return; }
      if (sidebarDrawerOpen()) closeSidebarDrawer();
      else openSidebarDrawer();
      return;
    }
    if (isCompactMode()) {
      const app = $('app');
      if (app) {
        app.dataset.compactSidebar = app.dataset.compactSidebar === 'shown' ? 'hidden' : 'shown';
        updateCloseListButton();
      }
      return;
    }
    toggleSidebar();
  }

  function toggleSidebar() {
    state.sidebarVisible = !state.sidebarVisible;
    try { localStorage.setItem(SIDEBAR_STORAGE, state.sidebarVisible ? '1' : '0'); } catch { /* ignore */ }
    queueSettingSync('sidebar', state.sidebarVisible);
    applySidebar();
    scheduleJump();
  }

  // ---------- control API: options / slash menu / composer / new session ----------
  async function apiJson(pathname, {method = 'GET', body, signal} = {}) {
    const response = await apiFetch(pathname, {
      method,
      headers: authHeaders(),
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(signal ? {signal} : {})
    });
    let data = null;
    try { data = await response.json(); } catch { /* handled below */ }
    if (response.status === 401) {
      noteAccessRequired();
      const error = new Error('需要连接密钥');
      error.status = 401;
      throw error;
    }
    if (response.status === 403) {
      const error = new Error('控制口令已过期：请重新加载页面');
      error.stale = true;
      throw error;
    }
    if (!response.ok || !data || data.ok === false) {
      const error = new Error(data?.error || data?.code || `HTTP ${response.status}`);
      error.code = data?.code || '';
      error.status = response.status;
      error.payload = data;
      throw error;
    }
    return data;
  }

  async function loadOptions({conversation = '', workspace = '', force = false} = {}) {
    const key = `${conversation}|${workspace}`;
    const cached = state.optionsCache.get(key);
    if (!force && cached && Date.now() - cached.at < 30000) return cached.data;
    const params = new URLSearchParams();
    if (conversation) params.set('conversation', conversation);
    if (workspace) params.set('workspace', workspace);
    const query = params.toString();
    const data = await apiJson(`api/execution/options${query ? `?${query}` : ''}`);
    // Never cache an unavailable/error answer: the Agent Host daemon can come
    // back within a second (auto-wake / keepalive), and the next load must
    // immediately see the recovered models instead of waiting out 30 s.
    if (data?.available && !data?.error) state.optionsCache.set(key, {at: Date.now(), data});
    else state.optionsCache.delete(key);
    return data;
  }

  // ---------- server-side UI settings (multi-device sync) ----------
  // localStorage stays a first-paint cache; the execution service holds the
  // authoritative copy so pinned projects/sessions, layout, theme, sidebar,
  // composer fold, new-session prefs and conversation modes follow the user
  // across browsers and phones. The jump-button position is deliberately
  // local-only (per device, never uploaded).
  const settingsPending = new Map();
  const settingsTimers = new Map();
  const settingsChains = new Map();
  let settingsBusyTimer = null;

  function uiSettingsBusy() {
    if (document.body.classList.contains('cx-sidebar-resizing') || document.body.classList.contains('cx-project-dragging')) return true;
    const stack = $('jumpStack');
    return Boolean(stack && stack.dataset.dragging === '1');
  }

  function normalizeNewSessionPrefs(raw) {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const parameters = {};
    if (source.parameters && typeof source.parameters === 'object' && !Array.isArray(source.parameters)) {
      for (const [key, value] of Object.entries(source.parameters)) {
        if (key && typeof value === 'string' && value) parameters[key] = value;
      }
    }
    return {
      mode: FALLBACK_MODES.some((mode) => mode.id === source.mode) ? source.mode : 'agent',
      model: typeof source.model === 'string' ? source.model : '',
      workspace: typeof source.workspace === 'string' ? source.workspace : '',
      parameters
    };
  }

  function normalizeConversationModes(raw) {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const out = {};
    for (const [id, mode] of Object.entries(source)) {
      if (id && FALLBACK_MODES.some((item) => item.id === mode)) out[id] = mode;
    }
    return out;
  }

  function layoutHasContent(layout) {
    return Boolean(layout && (
      layout.groups?.length || Object.keys(layout.assignments || {}).length || layout.pinned?.length
      || Object.keys(layout.orders || {}).length || Object.keys(layout.pinnedSessions || {}).length
      || Object.keys(layout.sessionNames || {}).length || Object.keys(layout.sessionOriginalTitles || {}).length
      || Object.keys(layout.sessionTags || {}).length
      || Object.keys(layout.projectNames || {}).length
      || layout.expandedPinnedSessions?.length || layout.expandedSessionSubagents?.length
      || layout.collapsedProjects?.length || layout.collapsedGroups?.length
    ));
  }

  function newSessionPrefsHaveContent(prefs) {
    return Boolean(prefs && (prefs.workspace || prefs.model || prefs.mode !== 'agent' || Object.keys(prefs.parameters || {}).length));
  }

  // Value a browser already had cached before server sync existed, in the
  // shape the settings API expects. Absent/empty values are not uploaded.
  function localSettingValue(key) {
    try {
      if (key === 'conversationDensity') {
        return normalizeDensity(localStorage.getItem(DENSITY_STORAGE) || '') || undefined;
      }
      if (key === 'theme') {
        const value = localStorage.getItem(THEME_STORAGE);
        return value === 'dark' || value === 'light' ? value : undefined;
      }
      if (key === 'fontSize') {
        const raw = localStorage.getItem(FONT_SIZE_STORAGE);
        if (raw === null || raw === '') return undefined;
        const numeric = Number(raw);
        return Number.isFinite(numeric) ? clampFontSize(numeric) : undefined;
      }
      if (key === 'zoom') {
        const raw = localStorage.getItem(ZOOM_STORAGE);
        if (raw === null || raw === '') return undefined;
        const numeric = Number(raw);
        return Number.isFinite(numeric) ? clampZoom(numeric) : undefined;
      }
      if (key === 'codeFontSize') {
        const raw = localStorage.getItem(CODE_FONT_SIZE_STORAGE);
        if (raw === null || raw === '') return undefined;
        const numeric = Number(raw);
        return Number.isFinite(numeric) ? clampCodeFontSize(numeric) : undefined;
      }
      if (key === 'keywordHighlight') {
        const raw = localStorage.getItem(KEYWORD_HIGHLIGHT_STORAGE);
        if (!raw) return undefined;
        return normalizeKeywordHighlight(JSON.parse(raw));
      }
      if (key === 'sidebar') {
        const value = localStorage.getItem(SIDEBAR_STORAGE);
        return value === '0' ? false : value === '1' ? true : undefined;
      }
      if (key === 'sidebarWidth') {
        const value = Number(localStorage.getItem(SIDEBAR_WIDTH_STORAGE));
        return Number.isFinite(value) && value > 0 ? value : undefined;
      }
      if (key === 'composerCollapsed') {
        const value = localStorage.getItem(COMPOSER_COLLAPSED_STORAGE);
        return value === '0' ? false : value === '1' ? true : undefined;
      }
      if (key === 'layout') {
        const raw = localStorage.getItem(PROJECT_LAYOUT_STORAGE);
        if (!raw) return undefined;
        const layout = normalizeProjectLayout(JSON.parse(raw));
        return layoutHasContent(layout) ? layout : undefined;
      }
      if (key === 'newSession') {
        const raw = localStorage.getItem(NEW_SESSION_STORAGE);
        if (!raw) return undefined;
        const prefs = normalizeNewSessionPrefs(JSON.parse(raw));
        return newSessionPrefsHaveContent(prefs) ? prefs : undefined;
      }
      if (key === 'conversationModes') {
        const raw = localStorage.getItem(CONVERSATION_MODES_STORAGE);
        if (!raw) return undefined;
        const map = normalizeConversationModes(JSON.parse(raw));
        return Object.keys(map).length ? map : undefined;
      }
      if (key === 'voiceButtons') {
        const raw = localStorage.getItem(VOICE_BUTTONS_STORAGE);
        if (!raw) return undefined;
        return normalizeVoiceButtons(JSON.parse(raw));
      }
      if (key === 'homeSections') {
        const raw = localStorage.getItem(HOME_SECTIONS_STORAGE);
        if (!raw) return undefined;
        return normalizeHomeSections(JSON.parse(raw));
      }
      if (key === 'promptTemplates') {
        const raw = localStorage.getItem(PROMPT_TEMPLATES_STORAGE);
        if (!raw) return undefined;
        const list = normalizePromptTemplates(JSON.parse(raw));
        return list.length ? list : undefined;
      }
      if (key === 'favorites') {
        const raw = localStorage.getItem(FAVORITES_STORAGE);
        if (!raw) return undefined;
        const list = normalizeFavorites(JSON.parse(raw));
        return list.length ? list : undefined;
      }
    } catch { return undefined; }
    return undefined;
  }

  function applyNewSessionPrefsState(prefs) {
    const current = normalizeNewSessionPrefs({
      mode: state.newSessionMode,
      model: state.newSessionModel,
      workspace: state.newSessionWorkspace,
      parameters: state.newSessionParameters
    });
    if (JSON.stringify(current) === JSON.stringify(prefs)) return false;
    state.newSessionMode = prefs.mode;
    state.newSessionModel = prefs.model;
    state.newSessionWorkspace = prefs.workspace;
    state.newSessionParameters = {...prefs.parameters};
    return true;
  }

  function applyRemoteSetting(key, value) {
    if (key === 'keywordHighlight') {
      const normalized = normalizeKeywordHighlight(value);
      const changed = JSON.stringify(normalized) !== JSON.stringify(state.keywordHighlight);
      if (changed) {
        state.keywordHighlight = normalized;
        saveKeywordHighlightLocal();
        refreshTimelineMarkdown();
      }
      updateDisplayControls();
      return changed;
    }
    if (key === 'promptTemplates') {
      return applyPromptTemplatesRemote(value);
    }
    if (key === 'favorites') {
      return applyFavoritesRemote(value);
    }
    if (key === 'homeSections') {
      const changed = applyHomeSectionsRemote(value);
      updateDisplayControls();
      return changed;
    }
    if (key === 'voiceButtons') {
      const changed = applyVoiceButtonsRemote(value);
      applyVoiceButtonsVisibility();
      updateDisplayControls();
      return changed;
    }
    if (key === 'conversationDensity') {
      const next = normalizeDensity(value);
      if (!next) return false;
      let changed = false;
      try {
        if (localStorage.getItem(DENSITY_STORAGE) !== next) {
          localStorage.setItem(DENSITY_STORAGE, next);
          changed = true;
        }
      } catch { /* optional */ }
      if (state.conversationDensity !== next) {
        state.conversationDensity = next;
        resetFoldStateForDensity();
        changed = true;
      }
      if (changed) {
        applyDensityAttribute();
        if (state.data?.trace) render(state.data);
      }
      updateDisplayControls();
      return changed;
    }
    if (key === 'layout') {
      const normalized = normalizeProjectLayout(value);
      const current = state.projectLayout ? normalizeProjectLayout(state.projectLayout) : null;
      const same = Boolean(current) && JSON.stringify(current) === JSON.stringify(normalized);
      if (!same) {
        state.projectLayout = normalized;
        state.collapsedProjects = new Set(normalized.collapsedProjects || []);
        state.collapsedGroups = new Set(normalized.collapsedGroups || []);
        state.expandedPinnedSessions = new Set(normalized.expandedPinnedSessions || []);
        state.expandedSessionSubagents = new Set(normalized.expandedSessionSubagents || []);
        state.sessionsKey = '';
        state.activeKey = '';
        uiSigs.crumb = '';
        uiSigs.summary = '';
        if (state.data) {
          renderSessions(state.data);
          if (state.data.trace) {
            renderCrumb(state.data);
            renderSummary(state.data.trace);
          }
        }
      }
      try { localStorage.setItem(PROJECT_LAYOUT_STORAGE, JSON.stringify(normalized)); } catch { /* optional */ }
      return !same;
    }
    if (key === 'theme') {
      const next = value === 'dark' ? 'dark' : value === 'light' ? 'light' : '';
      if (!next) return false;
      const previous = savedTheme();
      if (previous !== next) {
        try { localStorage.setItem(THEME_STORAGE, next); } catch { /* optional */ }
      }
      const wantDark = currentTheme() === 'dark';
      const shownDark = document.documentElement.dataset.theme === 'dark';
      if (wantDark !== shownDark) paintTheme(wantDark);
      return previous !== next || wantDark !== shownDark;
    }
    if (key === 'fontSize' || key === 'zoom' || key === 'codeFontSize') {
      const next = key === 'fontSize' ? clampFontSize(value) : (key === 'codeFontSize' ? clampCodeFontSize(value) : clampZoom(value));
      const storage = key === 'fontSize' ? FONT_SIZE_STORAGE : (key === 'codeFontSize' ? CODE_FONT_SIZE_STORAGE : ZOOM_STORAGE);
      let changed = false;
      try {
        if (localStorage.getItem(storage) !== String(next)) {
          localStorage.setItem(storage, String(next));
          changed = true;
        }
      } catch { /* optional */ }
      if (state[key] !== next) {
        state[key] = next;
        changed = true;
      }
      if (changed) applyDisplayScale();
      return changed;
    }
    if (key === 'sidebar') {
      const next = Boolean(value);
      const serialized = next ? '1' : '0';
      let changed = false;
      try {
        if (localStorage.getItem(SIDEBAR_STORAGE) !== serialized) {
          localStorage.setItem(SIDEBAR_STORAGE, serialized);
          changed = true;
        }
      } catch { /* optional */ }
      if (state.sidebarVisible !== next) {
        state.sidebarVisible = next;
        applySidebar();
        scheduleJump();
        changed = true;
      }
      return changed;
    }
    if (key === 'sidebarWidth') {
      const next = Number(value);
      if (!Number.isFinite(next) || next <= 0) return false;
      let changed = false;
      try {
        if (Number(localStorage.getItem(SIDEBAR_WIDTH_STORAGE)) !== next) {
          localStorage.setItem(SIDEBAR_WIDTH_STORAGE, String(next));
          changed = true;
        }
      } catch { /* optional */ }
      if (state.sidebarWidth !== next) {
        state.sidebarWidth = next;
        applySidebarWidth();
        changed = true;
      }
      return changed;
    }
    if (key === 'composerCollapsed') {
      const next = Boolean(value);
      const serialized = next ? '1' : '0';
      let changed = false;
      try {
        if (localStorage.getItem(COMPOSER_COLLAPSED_STORAGE) !== serialized) {
          localStorage.setItem(COMPOSER_COLLAPSED_STORAGE, serialized);
          changed = true;
        }
      } catch { /* optional */ }
      if (state.composerCollapsed !== next) {
        setComposerCollapsed(next, {sync: false});
        changed = true;
      }
      return changed;
    }
    if (key === 'newSession') {
      const normalized = normalizeNewSessionPrefs(value);
      const serialized = JSON.stringify(normalized);
      let changed = false;
      try {
        if (localStorage.getItem(NEW_SESSION_STORAGE) !== serialized) {
          localStorage.setItem(NEW_SESSION_STORAGE, serialized);
          changed = true;
        }
      } catch { /* optional */ }
      if (state.newSessionOpen) {
        // 不打断正在编辑的弹窗，关闭后再应用远端偏好
        state.pendingNewSessionPrefs = normalized;
        return changed;
      }
      if (applyNewSessionPrefsState(normalized)) changed = true;
      return changed;
    }
    if (key === 'conversationModes') {
      const normalized = normalizeConversationModes(value);
      const serialized = JSON.stringify(normalized);
      let changed = false;
      try {
        if (localStorage.getItem(CONVERSATION_MODES_STORAGE) !== serialized) {
          localStorage.setItem(CONVERSATION_MODES_STORAGE, serialized);
          changed = true;
        }
      } catch { /* optional */ }
      const currentId = state.composerConversation;
      const nextMode = currentId ? normalized[currentId] : '';
      if (nextMode && FALLBACK_MODES.some((mode) => mode.id === nextMode) && state.composerMode !== nextMode) {
        state.composerMode = nextMode;
        const select = $('composerMode');
        if (select) {
          if ([...select.options].some((option) => option.value === nextMode)) select.value = nextMode;
          syncSelectTrigger(select);
        }
        renderComposerSettings();
        updateComposerUsage();
        changed = true;
      }
      return changed;
    }
    return false;
  }

  function applyServerSettings(settings) {
    const applied = new Set();
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return applied;
    for (const key of SERVER_SETTING_KEYS) {
      if (!Object.hasOwn(settings, key) || settingsPending.has(key)) continue;
      try {
        if (applyRemoteSetting(key, settings[key])) applied.add(key);
      } catch { /* malformed remote value: keep the local cache */ }
    }
    return applied;
  }

  function queueSettingSync(key, value) {
    if (!key) return;
    settingsPending.set(key, value);
    if (!state.settingsSynced) return;
    if (settingsTimers.has(key) || settingsChains.has(key)) return;
    settingsTimers.set(key, setTimeout(() => {
      settingsTimers.delete(key);
      flushSetting(key);
    }, 160));
  }

  function flushSetting(key) {
    if (!settingsPending.has(key) || settingsChains.has(key)) return;
    const value = settingsPending.get(key);
    settingsPending.delete(key);
    const timer = settingsTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      settingsTimers.delete(key);
    }
    let failed = false;
    const chain = apiJson('api/execution/settings', {method: 'PUT', body: {key, value}})
      .catch(() => {
        failed = true;
        if (!settingsPending.has(key)) settingsPending.set(key, value);
      })
      .finally(() => {
        settingsChains.delete(key);
        if (settingsPending.has(key) && !settingsTimers.has(key)) {
          settingsTimers.set(key, setTimeout(() => {
            settingsTimers.delete(key);
            flushSetting(key);
          }, failed ? 2000 : 160));
        }
      });
    settingsChains.set(key, chain);
  }

  function checkSettingsRevision() {
    if (!state.settingsSynced || state.settingsVersion !== state.serverSettingsVersion) fetchAndApplySettings();
  }

  async function fetchAndApplySettings() {
    if (state.settingsFetching) {
      state.settingsQueued = true;
      return;
    }
    if (uiSettingsBusy()) {
      clearTimeout(settingsBusyTimer);
      settingsBusyTimer = setTimeout(() => {
        settingsBusyTimer = null;
        checkSettingsRevision();
      }, 300);
      return;
    }
    state.settingsFetching = true;
    try {
      const data = await apiJson('api/execution/settings');
      const settings = data?.settings && typeof data.settings === 'object' && !Array.isArray(data.settings) ? data.settings : {};
      let version = Number(data?.version) || 0;
      const applied = applyServerSettings(settings);
      if (applied.has('layout') && state.data) renderSessions(state.data);
      if (!state.settingsMigrated) {
        const missing = {};
        for (const key of SERVER_SETTING_KEYS) {
          if (Object.hasOwn(settings, key) || settingsPending.has(key)) continue;
          const local = localSettingValue(key);
          if (local !== undefined) missing[key] = local;
        }
        if (Object.keys(missing).length) {
          const result = await apiJson('api/execution/settings/migrate', {method: 'POST', body: {settings: missing}});
          state.settingsMigrated = true;
          const migrated = result?.settings && typeof result.settings === 'object' && !Array.isArray(result.settings) ? result.settings : settings;
          const migratedApplied = applyServerSettings(migrated);
          if (migratedApplied.has('layout') && state.data) renderSessions(state.data);
          version = Number(result?.version) || version;
        } else {
          state.settingsMigrated = true;
        }
      }
      state.settingsVersion = version;
      state.serverSettingsVersion = Math.max(state.serverSettingsVersion, version);
      state.settingsSynced = true;
      for (const key of [...settingsPending.keys()]) flushSetting(key);
    } catch {
      /* 服务端暂不可用：保留本地缓存，下一轮轮询重试 */
    } finally {
      state.settingsFetching = false;
      if (state.settingsQueued) {
        state.settingsQueued = false;
        setTimeout(checkSettingsRevision, 0);
      } else if (state.settingsSynced && state.serverSettingsVersion > state.settingsVersion) {
        setTimeout(checkSettingsRevision, 50);
      }
    }
  }

  function shortWorkspaceName(value) {
    const parts = String(value || '').split(/[\\/]+/).filter(Boolean);
    return parts.slice(-2).join('/') || String(value || '');
  }

  function workspaceBaseName(value) {
    const parts = String(value || '').split(/[\\/]+/).filter(Boolean);
    return parts.at(-1) || String(value || '');
  }

  // ---------- model + context / effort / fast parameters ----------
  function parameterOptionLabel(paramId, option) {
    if (paramId === 'fast') return option.value === 'true' ? '开启' : '关闭';
    if (paramId === 'reasoning') {
      const labels = {low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max'};
      return labels[option.value] || option.label || option.value;
    }
    return option.label || option.value;
  }

  function fillParameterSelect(select, model, paramId, value) {
    if (!select) return '';
    select.textContent = '';
    const definition = (model?.parameters || []).find((item) => item.id === paramId);
    const options = definition?.options || [];
    if (!options.length) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = '—';
      select.append(option);
      select.disabled = true;
      return '';
    }
    select.disabled = false;
    for (const option of options) {
      const node = document.createElement('option');
      node.value = option.value;
      node.textContent = parameterOptionLabel(paramId, option);
      node.title = option.value;
      select.append(node);
    }
    const wanted = String(value ?? '');
    const fallback = (model.defaults || []).find((item) => item.id === paramId)?.value || options[0].value;
    const chosen = options.some((option) => option.value === wanted) ? wanted : fallback;
    select.value = chosen;
    return chosen;
  }

  function parameterMap(list) {
    const map = {};
    for (const item of Array.isArray(list) ? list : []) {
      if (item && item.id !== undefined && item.id !== null) map[String(item.id)] = String(item.value ?? '');
    }
    return map;
  }

  function normalizeParameterValues(model, values) {
    const out = {};
    for (const definition of model?.parameters || []) {
      const options = definition.options || [];
      if (!options.length) continue;
      const given = String(values?.[definition.id] ?? '');
      const fallback = (model.defaults || []).find((item) => item.id === definition.id)?.value || options[0].value;
      out[definition.id] = options.some((option) => option.value === given) ? given : fallback;
    }
    return out;
  }

  function buildModelParameters(model, values) {
    const result = [];
    for (const definition of model?.parameters || []) {
      const options = definition.options || [];
      if (!options.length) continue;
      const value = String(values?.[definition.id] ?? '');
      if (options.some((option) => option.value === value)) result.push({id: definition.id, value});
    }
    if (result.length) return result;
    return (model?.defaults || []).map((item) => ({id: item.id, value: item.value}));
  }

  function parseContextTokens(value) {
    const match = /^(\d+(?:\.\d+)?)\s*([kmg])?$/i.exec(String(value ?? '').trim());
    if (!match) return 0;
    const base = Number(match[1]);
    const unit = String(match[2] || '').toLowerCase();
    const multiplier = unit === 'g' ? 1e9 : unit === 'm' ? 1e6 : unit === 'k' ? 1e3 : 1;
    return Math.round(base * multiplier);
  }

  function lastContextTokens(trace) {
    const rounds = (trace?.steps || []).filter((step) => step.kind === 'round' && step.llm);
    for (let index = rounds.length - 1; index >= 0; index -= 1) {
      const value = Number(rounds[index].llm.inputTokens);
      if (Number.isFinite(value) && value > 0) return value;
    }
    return 0;
  }

  function modelForSession(options, session, trace) {
    const models = options?.models || [];
    if (session?.modelId) {
      const found = models.find((model) => model.id === session.modelId);
      if (found) return found;
    }
    const rounds = (trace?.steps || []).filter((step) => step.kind === 'round' && step.llm?.model);
    const traced = rounds.length ? rounds[rounds.length - 1].llm.model : (trace?.conversation?.models?.at(-1) || '');
    if (traced) {
      const found = models.find((model) => model.name === traced || model.id === traced);
      if (found) return found;
    }
    return models.find((model) => model.id === options?.defaultModelId) || models[0] || null;
  }

  function slashTokenAt(input) {
    const pos = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, pos);
    const match = /(^|\s)\/([^\s/]*)$/.exec(before);
    if (!match) return null;
    const query = match[2];
    return {start: pos - query.length - 1, end: pos, query};
  }

  function mentionTokenAt(input) {
    const pos = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, pos);
    const match = /(^|\s)@([^\s@]*)$/.exec(before);
    if (!match) return null;
    const query = match[2];
    return {start: pos - query.length - 1, end: pos, query};
  }

  function floatingAnchor(input, anchor) {
    if (typeof anchor === 'function') return anchor(input) || input;
    if (anchor) return anchor;
    return input.closest('.cx-composer-box') || input.closest('.cx-prompt-wrap') || input;
  }

  // 输入框菜单使用 fixed 浮层，避免被弹窗卡片的滚动容器裁剪；按输入框上下
  // 可用空间自动选择方向，并把高度限制在视口内。
  function positionFloatingMenu(menu, anchor) {
    if (!menu || !anchor || menu.hidden) return;
    if (menu.classList.contains('cx-slash-dock')) return;
    const z = displayTotalZoom();
    const visual = anchor.getBoundingClientRect();
    const rect = {top: visual.top / z, bottom: visual.bottom / z, left: visual.left / z, width: visual.width / z};
    const vv = window.visualViewport;
    const viewTop = vv && vv.height ? vv.offsetTop / z : 0;
    const viewBottom = vv && vv.height ? (vv.offsetTop + vv.height) / z : window.innerHeight / z;
    const viewHeight = Math.max(240, viewBottom - viewTop);
    const viewWidth = Math.max(240, window.innerWidth / z);
    const gap = 6;
    const margin = 8;
    const above = Math.max(0, rect.top - viewTop - margin - gap);
    const below = Math.max(0, viewBottom - rect.bottom - margin - gap);
    const cap = Math.min(380, Math.max(180, viewHeight * 0.55));
    const upward = above >= below || below < 220;
    const maxHeight = Math.max(120, Math.min(cap, upward ? above : below));
    const width = Math.max(220, Math.min(rect.width, viewWidth - margin * 2));
    const left = Math.max(margin, Math.min(rect.left, viewWidth - width - margin));
    menu.style.position = 'fixed';
    menu.style.right = 'auto';
    menu.style.left = `${Math.round(left)}px`;
    menu.style.width = `${Math.round(width)}px`;
    menu.style.maxHeight = `${Math.round(maxHeight)}px`;
    if (upward) {
      menu.style.top = 'auto';
      menu.style.bottom = `${Math.round(Math.max(0, window.innerHeight / z - rect.top + gap))}px`;
    } else {
      menu.style.bottom = 'auto';
      menu.style.top = `${Math.round(rect.bottom + gap)}px`;
    }
  }

  function setupTokenMenu({
    input, menu, allow = null, tokenAt, load, onPick,
    anchor = null, debounceMs = 0, loadingText = '加载中…', errorText = null, renderEntry = null, onClose = null
  }) {
    let groups = [];
    let flat = [];
    let active = 0;
    let token = null;
    let seq = 0;
    let timer = null;
    const anchorEl = () => floatingAnchor(input, anchor);
    const reposition = () => positionFloatingMenu(menu, anchorEl());
    const close = () => {
      clearTimeout(timer);
      timer = null;
      seq += 1;
      token = null;
      groups = [];
      flat = [];
      active = 0;
      menu.hidden = true;
      menu.textContent = '';
      onClose?.();
    };
    const showNotice = (text) => {
      menu.textContent = '';
      menu.hidden = false;
      menu.append(el('div', 'cx-slash-empty', text));
      groups = [];
      flat = [];
      reposition();
    };
    const choose = (entry) => {
      if (!token || !entry) return;
      onPick?.(entry, token, {close, update, input});
    };
    const setActive = (index) => {
      if (!flat.length) return;
      active = (index + flat.length) % flat.length;
      for (const button of menu.querySelectorAll('.cx-slash-item')) {
        button.dataset.active = Number(button.dataset.index) === active ? '1' : '0';
      }
      const current = menu.querySelector(`.cx-slash-item[data-index="${active}"]`);
      try { current?.scrollIntoView({block: 'nearest'}); } catch { /* optional */ }
    };
    const render = (model, query) => {
      groups = Array.isArray(model?.groups) ? model.groups : [];
      flat = groups.flatMap((group) => group.items || []);
      active = 0;
      if (!flat.length) {
        showNotice(model?.emptyText || (query ? `没有匹配「${query}」` : '暂无可选项'));
        return;
      }
      menu.textContent = '';
      let index = 0;
      for (const group of groups) {
        menu.append(el('div', 'cx-slash-head', group.title));
        for (const entry of group.items || []) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = `cx-slash-item${entry.itemClass ? ` ${entry.itemClass}` : ''}`;
          button.dataset.index = String(index);
          button.dataset.kind = entry.kind || '';
          button.dataset.active = index === active ? '1' : '0';
          if (typeof renderEntry === 'function') renderEntry(button, entry);
          else {
            button.append(el('span', 'cx-slash-name', entry.display || entry.name || ''));
            if (entry.desc) button.append(el('span', 'cx-slash-desc', entry.desc));
            if (entry.tag) button.append(el('span', 'cx-slash-tag', entry.tag));
          }
          button.addEventListener('pointerdown', (event) => {
            event.preventDefault();
            choose(entry);
          });
          menu.append(button);
          index += 1;
        }
      }
      menu.hidden = false;
      reposition();
    };
    const updateNow = async () => {
      if (allow && !allow()) { close(); return; }
      const next = tokenAt(input);
      if (!next) { close(); return; }
      token = next;
      const mySeq = ++seq;
      if (menu.hidden) {
        menu.hidden = false;
        menu.textContent = '';
        menu.append(el('div', 'cx-slash-empty', loadingText));
        groups = [];
        flat = [];
        reposition();
      }
      let model;
      try {
        model = await load(next.query, next);
      } catch (error) {
        if (mySeq !== seq) return;
        token = null;
        showNotice(errorText ? errorText(error) : `加载失败：${error?.message || error}`);
        return;
      }
      if (mySeq !== seq) return;
      const current = tokenAt(input);
      if (!current) { close(); return; }
      token = current;
      render(model, current.query);
    };
    const update = () => {
      if (allow && !allow()) { close(); return; }
      if (!debounceMs) { updateNow(); return; }
      clearTimeout(timer);
      timer = setTimeout(() => { timer = null; updateNow(); }, debounceMs);
    };
    const handleKey = (event) => {
      if (menu.hidden || !flat.length) return false;
      if (event.key === 'ArrowDown') { event.preventDefault(); setActive(active + 1); return true; }
      if (event.key === 'ArrowUp') { event.preventDefault(); setActive(active - 1); return true; }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        if (flat[active]) choose(flat[active]);
        return true;
      }
      if (event.key === 'Escape') { event.preventDefault(); close(); return true; }
      return false;
    };
    input.addEventListener('input', () => { update(); });
    input.addEventListener('blur', () => {
      setTimeout(() => { if (document.activeElement !== input) close(); }, 120);
    });
    const onViewport = () => { if (!menu.hidden) reposition(); };
    addEventListener('resize', onViewport);
    addEventListener('scroll', onViewport, true);
    window.visualViewport?.addEventListener('resize', onViewport);
    window.visualViewport?.addEventListener('scroll', onViewport);
    return {update: updateNow, close, handleKey, reposition};
  }

  function slashEntriesFromOptions(options, query, includeModes, kindFilter = '') {
    const q = String(query || '').toLowerCase();
    const matches = (...values) => !q || values.some((value) => String(value || '').toLowerCase().includes(q));
    const allowMode = !kindFilter || kindFilter === 'mode';
    const allowCommands = !kindFilter || kindFilter === 'command';
    const allowSkills = !kindFilter || kindFilter === 'skill';
    const allowTemplates = !kindFilter || kindFilter === 'template';
    const groups = [];
    if (includeModes && allowMode) {
      const modes = (options?.modes?.length ? options.modes : FALLBACK_MODES)
        .filter((mode) => matches(mode.id, mode.label, mode.hint));
      if (modes.length) {
        groups.push({
          title: '运行模式',
          items: modes.slice(0, 12).map((mode) => ({
            kind: 'mode', name: mode.id, display: `/${mode.id}`, desc: mode.hint || '', tag: '模式', mode: mode.id
          }))
        });
      }
    }
    const commands = allowCommands ? (options?.commands || []).filter((command) => matches(command.name, command.description)) : [];
    if (commands.length) {
      groups.push({
        title: '命令',
        items: commands.slice(0, 20).map((command) => ({
          kind: 'command', name: command.name, display: `/${command.name}`,
          desc: command.description || '自定义命令', tag: command.sourceLabel || '命令'
        }))
      });
    }
    const skills = allowSkills ? (options?.skills || []).filter((skill) => matches(skill.name, skill.description)) : [];
    if (skills.length) {
      groups.push({
        title: '技能',
        items: skills.slice(0, 30).map((skill) => ({
          kind: 'skill', name: skill.name, display: `/${skill.name}`,
          desc: skill.description || '技能', tag: skill.sourceLabel || '技能'
        }))
      });
    }
    const templates = allowTemplates
      ? (state.promptTemplates || []).filter((template) => matches(template.name, template.text))
      : [];
    if (templates.length) {
      groups.push({
        title: '快捷短语',
        items: templates.slice(0, 30).map((template) => ({
          kind: 'template', name: template.id, text: template.text,
          display: template.name || '快捷短语',
          desc: template.text.replace(/\s+/g, ' ').slice(0, 60),
          tag: template.pinned ? '置顶' : '快捷短语'
        }))
      });
    }
    return groups;
  }

  function setupSlashMenu({input, menu, includeModes = false, optionsFor, onMode = null, allow = null}) {
    let kindFilter = '';
    const api = setupTokenMenu({
      input,
      menu,
      allow,
      tokenAt: slashTokenAt,
      loadingText: '加载命令与技能…',
      errorText: (error) => `读取命令与技能失败：${error?.message || error}`,
      onClose: () => { kindFilter = ''; },
      load: async (query) => {
        const options = await optionsFor();
        const groups = slashEntriesFromOptions(options, query, includeModes, kindFilter);
        const emptyText = kindFilter === 'skill' ? '当前会话没有可用技能'
          : kindFilter === 'command' ? '当前会话没有可用命令'
          : kindFilter === 'template' ? '还没有快捷短语，可在设置里添加' : '';
        return {groups, emptyText};
      },
      onPick: (entry, token, api) => {
        const value = input.value;
        const before = value.slice(0, token.start);
        const after = value.slice(token.end);
        if (entry.kind === 'mode') {
          input.value = before + after;
          input.setSelectionRange(before.length, before.length);
          api.close();
          onMode?.(entry.mode);
          input.dispatchEvent(new Event('input', {bubbles: true}));
          input.focus();
          return;
        }
        if (entry.kind === 'template') {
          const insert = String(entry.text || '');
          input.value = before + insert + after;
          const pos = before.length + insert.length;
          input.setSelectionRange(pos, pos);
          api.close();
          input.dispatchEvent(new Event('input', {bubbles: true}));
          input.focus();
          return;
        }
        const insert = `/${entry.name} `;
        input.value = before + insert + after;
        const pos = before.length + insert.length;
        input.setSelectionRange(pos, pos);
        api.close();
        input.dispatchEvent(new Event('input', {bubbles: true}));
        input.focus();
      }
    });
    return {...api, setFilter: (kind) => { kindFilter = String(kind || ''); }};
  }

  async function fetchWorkspaceFiles({conversation = '', workspace = '', query = ''} = {}) {
    const params = new URLSearchParams();
    if (conversation) params.set('conversation', conversation);
    if (workspace) params.set('workspace', workspace);
    if (query) params.set('q', query);
    const queryString = params.toString();
    const data = await apiJson(`api/execution/workspace-files${queryString ? `?${queryString}` : ''}`);
    return data || {};
  }

  function setupMentionMenu({input, menu, workspaceFor, allow = null}) {
    return setupTokenMenu({
      input,
      menu,
      allow,
      debounceMs: 120,
      anchor: (node) => node.closest('.cx-composer-box') || node.closest('.cx-prompt-wrap') || node,
      tokenAt: mentionTokenAt,
      loadingText: '正在读取工作区文件…',
      errorText: (error) => `读取工作区文件失败：${error?.message || error}`,
      renderEntry: (button, entry) => {
        const icon = el('span', 'cx-mention-icon');
        icon.append(svgIcon(entry.type === 'dir' ? 'folder' : 'file'));
        button.append(icon);
        const pathLabel = el('span', 'cx-slash-name cx-mention-path', entry.path);
        pathLabel.title = entry.path;
        button.append(pathLabel);
        button.append(el('span', 'cx-slash-tag', entry.type === 'dir' ? '文件夹' : '文件'));
      },
      load: async (query) => {
        const source = workspaceFor?.() || null;
        if (!source || (!source.conversation && !source.workspace)) {
          return {groups: [], emptyText: '请先选择工作区后再使用 @ 引用'};
        }
        const data = await fetchWorkspaceFiles({
          conversation: source.conversation || '',
          workspace: source.workspace || '',
          query
        });
        const items = (Array.isArray(data.items) ? data.items : [])
          .filter((item) => item && item.path)
          .map((item) => ({
            kind: item.type === 'dir' ? 'dir' : 'file',
            type: item.type === 'dir' ? 'dir' : 'file',
            path: String(item.path),
            display: String(item.path)
          }));
        if (!items.length) {
          return {
            groups: [],
            emptyText: query
              ? `工作区中没有匹配「${query}」的文件或文件夹`
              : '工作区内没有可引用的文件或文件夹'
          };
        }
        return {
          groups: [{
            title: query ? `工作区匹配 · ${countText(items.length)} 项` : '工作区文件与文件夹',
            items
          }]
        };
      },
      onPick: (entry, token, api) => {
        const value = input.value;
        const before = value.slice(0, token.start);
        const after = value.slice(token.end);
        const insert = `@${entry.path}${entry.type === 'dir' ? '/' : ''} `;
        input.value = before + insert + after;
        const pos = before.length + insert.length;
        input.setSelectionRange(pos, pos);
        api.close();
        input.dispatchEvent(new Event('input', {bubbles: true}));
        input.focus();
      }
    });
  }

  // ---------- custom select picker (replaces native popups on mobile) ----------
  const selectPicker = {
    layer: null,
    pop: null,
    title: null,
    list: null,
    trigger: null,
    select: null,
    items: [],
    active: 0
  };

  function ensureSelectPickerLayer() {
    if (selectPicker.layer) return selectPicker.layer;
    const layer = el('div', 'cx-picker-layer');
    layer.hidden = true;
    const backdrop = el('div', 'cx-picker-backdrop');
    const pop = el('div', 'cx-picker-pop');
    pop.setAttribute('role', 'listbox');
    const head = el('div', 'cx-picker-head');
    const title = el('span', 'cx-picker-title', '选择');
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'cx-picker-close';
    close.setAttribute('aria-label', '关闭选择');
    close.append(svgIcon('close'));
    head.append(title, close);
    const list = el('div', 'cx-picker-list');
    pop.append(head, list);
    layer.append(backdrop, pop);
    document.body.append(layer);
    backdrop.addEventListener('click', () => closeSelectPicker());
    close.addEventListener('click', () => closeSelectPicker({restoreFocus: true}));
    pop.addEventListener('keydown', handlePickerKeydown);
    window.addEventListener('resize', () => closeSelectPicker());
    selectPicker.layer = layer;
    selectPicker.pop = pop;
    selectPicker.title = title;
    selectPicker.list = list;
    return layer;
  }

  function selectLabelText(select) {
    const field = select.closest('.cx-field, .cx-tool');
    const label = field?.querySelector('.cx-field-label, :scope > span:first-child');
    return label?.textContent?.trim() || select.getAttribute('aria-label') || '选择';
  }

  function syncSelectTrigger(select) {
    const trigger = select?.__cxPickerTrigger;
    if (!trigger) return;
    const option = select.options[select.selectedIndex] || null;
    const label = trigger.querySelector('.cx-picker-label');
    const text = option ? option.textContent.trim() : '';
    if (label) label.textContent = text || '—';
    trigger.disabled = Boolean(select.disabled);
    trigger.title = option?.title || option?.textContent || '';
    trigger.setAttribute('aria-label', `${selectLabelText(select)}：${text || '—'}`);
  }

  function setPickerActive(index) {
    if (!selectPicker.items.length) return;
    selectPicker.active = (index + selectPicker.items.length) % selectPicker.items.length;
    selectPicker.items.forEach((button, position) => {
      button.dataset.active = position === selectPicker.active ? '1' : '0';
    });
    const active = selectPicker.items[selectPicker.active];
    try {
      active?.focus({preventScroll: true});
      active?.scrollIntoView({block: 'nearest'});
    } catch { /* optional */ }
  }

  function positionSelectPicker() {
    if (!selectPicker.pop || !selectPicker.trigger) return;
    if (isMobileView()) {
      selectPicker.pop.style.removeProperty('left');
      selectPicker.pop.style.removeProperty('top');
      selectPicker.pop.style.removeProperty('width');
      return;
    }
    const z = displayTotalZoom();
    const visual = selectPicker.trigger.getBoundingClientRect();
    const rect = {width: visual.width / z, left: visual.left / z, top: visual.top / z, bottom: visual.bottom / z};
    const viewWidth = window.innerWidth / z;
    const viewHeight = window.innerHeight / z;
    const width = Math.max(rect.width, 190);
    const left = Math.min(viewWidth - width - 8, Math.max(8, rect.left));
    selectPicker.pop.style.width = `${width}px`;
    selectPicker.pop.style.left = `${left}px`;
    selectPicker.pop.style.removeProperty('top');
    const height = selectPicker.pop.offsetHeight;
    const below = viewHeight - rect.bottom - 6;
    const above = rect.top - 6;
    const top = below >= height || below >= above
      ? Math.min(viewHeight - height - 8, rect.bottom + 6)
      : Math.max(8, rect.top - height - 6);
    selectPicker.pop.style.top = `${Math.max(8, top)}px`;
  }

  function closeSelectPicker({restoreFocus = false} = {}) {
    if (!selectPicker.layer || selectPicker.layer.hidden) return;
    const trigger = selectPicker.trigger;
    selectPicker.layer.hidden = true;
    selectPicker.list.textContent = '';
    selectPicker.items = [];
    selectPicker.trigger = null;
    selectPicker.select = null;
    document.body.classList.remove('cx-picker-open');
    trackOverlayClosed('selectPicker');
    if (trigger) {
      trigger.setAttribute('aria-expanded', '0');
      if (restoreFocus) {
        try { trigger.focus({preventScroll: true}); } catch { /* optional */ }
      }
    }
  }

  function choosePicker(index) {
    const select = selectPicker.select;
    const trigger = selectPicker.trigger;
    const option = select?.options[index];
    if (!select || !option || option.disabled) return;
    const changed = select.selectedIndex !== index || select.value !== option.value;
    select.value = option.value;
    syncSelectTrigger(select);
    closeSelectPicker({restoreFocus: true});
    if (changed) select.dispatchEvent(new Event('change', {bubbles: true}));
    else trigger?.focus({preventScroll: true});
  }

  function handlePickerKeydown(event) {
    if (!selectPicker.items.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setPickerActive(selectPicker.active + 1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setPickerActive(selectPicker.active - 1);
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      setPickerActive(0);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      setPickerActive(selectPicker.items.length - 1);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const button = selectPicker.items[selectPicker.active];
      if (button) choosePicker(Number(button.dataset.index));
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeSelectPicker({restoreFocus: true});
      return;
    }
    if (event.key === 'Tab') closeSelectPicker();
  }

  function openSelectPicker(select) {
    const trigger = select?.__cxPickerTrigger;
    if (!select || !trigger || select.disabled) return;
    ensureSelectPickerLayer();
    const reopen = !selectPicker.layer.hidden && selectPicker.select === select;
    closeSelectPicker();
    if (reopen) return;
    const options = [...select.options];
    if (!options.length) return;
    selectPicker.select = select;
    selectPicker.trigger = trigger;
    selectPicker.title.textContent = selectLabelText(select);
    selectPicker.list.textContent = '';
    selectPicker.items = [];
    options.forEach((option, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cx-picker-item';
      button.dataset.index = String(index);
      button.dataset.selected = option.selected ? '1' : '0';
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', option.selected ? 'true' : 'false');
      if (option.disabled) button.disabled = true;
      const text = el('span', 'cx-picker-item-text');
      const labelText = option.textContent.trim() || '—';
      text.append(el('span', 'cx-picker-item-label', labelText));
      const description = option.title && option.title !== labelText && option.title !== option.value ? option.title : '';
      if (description) text.append(el('span', 'cx-picker-item-desc', description));
      const check = el('span', 'cx-picker-check', option.selected ? '✓' : '');
      button.append(text, check);
      button.addEventListener('click', () => choosePicker(index));
      selectPicker.list.append(button);
      selectPicker.items.push(button);
    });
    if (!selectPicker.items.length) {
      selectPicker.list.append(el('div', 'cx-picker-empty', '暂无可选项'));
    }
    selectPicker.layer.hidden = false;
    document.body.classList.add('cx-picker-open');
    trigger.setAttribute('aria-expanded', '1');
    trackOverlayOpen('selectPicker', () => closeSelectPicker());
    positionSelectPicker();
    let selectedPosition = selectPicker.items.findIndex((button) => button.dataset.selected === '1');
    if (selectedPosition < 0 || selectPicker.items[selectedPosition]?.disabled) {
      selectedPosition = selectPicker.items.findIndex((button) => !button.disabled);
    }
    requestAnimationFrame(() => setPickerActive(Math.max(0, selectedPosition)));
  }

  function setupSelectPickers() {
    for (const select of document.querySelectorAll('select.cx-select, select.cx-tool-select')) {
      if (select.__cxPickerTrigger) continue;
      const inline = select.classList.contains('cx-tool-select');
      const wrapper = el('div', inline ? 'cx-picker cx-picker-inline' : 'cx-picker cx-picker-block');
      select.parentNode?.insertBefore(wrapper, select);
      const trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.className = inline ? 'cx-picker-trigger cx-tool-picker' : 'cx-picker-trigger';
      trigger.setAttribute('aria-haspopup', 'listbox');
      trigger.setAttribute('aria-expanded', '0');
      const label = el('span', 'cx-picker-label', '');
      const caret = el('span', 'cx-picker-caret');
      caret.append(svgIcon('chevron'));
      trigger.append(label, caret);
      select.classList.add('cx-picker-native');
      select.setAttribute('aria-hidden', 'true');
      select.tabIndex = -1;
      wrapper.append(select, trigger);
      select.__cxPickerTrigger = trigger;
      trigger.addEventListener('click', () => openSelectPicker(select));
      trigger.addEventListener('keydown', (event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          openSelectPicker(select);
        }
      });
      try {
        const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
        if (descriptor?.get && descriptor?.set) {
          Object.defineProperty(select, 'value', {
            configurable: true,
            get() { return descriptor.get.call(this); },
            set(next) {
              descriptor.set.call(this, next);
              syncSelectTrigger(this);
            }
          });
        }
      } catch { /* MutationObserver still keeps the label in sync */ }
      select.addEventListener('change', () => syncSelectTrigger(select));
      const observer = new MutationObserver(() => syncSelectTrigger(select));
      observer.observe(select, {childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['disabled']});
      syncSelectTrigger(select);
      queueMicrotask(() => syncSelectTrigger(select));
    }
  }

  function slashNamesFromText(text, options) {
    const skillNames = new Set((options?.skills || []).map((skill) => skill.name));
    const commandNames = new Set((options?.commands || []).map((command) => command.name));
    const skills = new Set();
    const commands = new Set();
    const re = /(^|\s)\/([^\s/]+)(?=\s|$)/g;
    let match;
    while ((match = re.exec(String(text || '')))) {
      const name = match[2];
      if (skillNames.has(name)) skills.add(name);
      else if (commandNames.has(name)) commands.add(name);
    }
    return {skills: [...skills], commands: [...commands]};
  }

  function newSessionDraftContext() {
    if (!state.newSessionDraft) return null;
    return {
      draft: true,
      trace: null,
      subagent: false,
      conversationId: NEW_SESSION_DRAFT_ID,
      workspace: state.newSessionDraft.workspace || ''
    };
  }

  function composerContext() {
    if (state.newSessionDraft) return newSessionDraftContext();
    const trace = state.data?.trace;
    if (!trace || !trace.conversation) return null;
    const nav = trace.navigation || {};
    const subagent = nav.mode === 'subagent' || Boolean(trace.conversation.subagent);
    return {
      trace,
      subagent,
      conversationId: trace.conversation.id || state.data?.selected || '',
      workspace: trace.conversation.workspace || ''
    };
  }

  function traceIsRunning(trace) {
    if (!trace) return false;
    if (trace.conversation?.status === 'running') return true;
    return Boolean(trace.live && trace.live.state && trace.live.state !== 'idle');
  }

  function loadConversationMode(conversationId) {
    try {
      const map = JSON.parse(localStorage.getItem(CONVERSATION_MODES_STORAGE) || '{}');
      const saved = map && typeof map === 'object' ? map[conversationId] : '';
      return FALLBACK_MODES.some((mode) => mode.id === saved) ? saved : 'agent';
    } catch { return 'agent'; }
  }

  function saveConversationMode(conversationId, mode) {
    if (!conversationId || conversationId === NEW_SESSION_DRAFT_ID) return;
    let map = {};
    try {
      const current = JSON.parse(localStorage.getItem(CONVERSATION_MODES_STORAGE) || '{}');
      map = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
    } catch { map = {}; }
    map[conversationId] = mode;
    try { localStorage.setItem(CONVERSATION_MODES_STORAGE, JSON.stringify(map)); } catch { /* storage is optional */ }
    queueSettingSync('conversationModes', map);
  }

  function populateComposerModes(modes) {
    const select = $('composerMode');
    if (!select) return;
    const list = modes?.length ? modes : FALLBACK_MODES;
    if (!list.some((mode) => mode.id === state.composerMode)) state.composerMode = 'agent';
    select.textContent = '';
    for (const mode of list) {
      const option = document.createElement('option');
      option.value = mode.id;
      option.textContent = mode.label;
      option.title = mode.hint || '';
      select.append(option);
    }
    select.value = state.composerMode;
  }

  function composerUsageInfo(trace = null) {
    const contextTrace = trace || (state.newSessionDraft ? null : state.data?.trace);
    if (!contextTrace) return {hasTrace: false, used: 0, limit: 0, pct: 0, label: '', level: ''};
    const used = lastContextTokens(contextTrace);
    const limit = parseContextTokens(state.composerParameters.context || '');
    const label = $('composerContext')?.selectedOptions?.[0]?.textContent?.trim() || (limit ? tokenText(limit) : '');
    const pct = limit ? (used / limit) * 100 : 0;
    return {hasTrace: true, used, limit, pct, label, level: pct >= 90 ? 'bad' : pct >= 70 ? 'warn' : ''};
  }

  function contextPctText(pct) {
    if (!Number.isFinite(pct) || pct <= 0) return '0%';
    if (pct < 1) return `${pct.toFixed(pct < 0.1 ? 2 : 1)}%`;
    if (pct < 10) return `${pct.toFixed(1)}%`;
    return `${Math.round(pct)}%`;
  }

  function reasoningLabel(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    return parameterOptionLabel('reasoning', {value: text, label: text});
  }

  function summaryDurationMs(trace, nowMs = Date.now() + state.clockOffset) {
    const conv = trace?.conversation || {};
    if (traceIsRunning(trace) && Number(conv.runningSince) > 0) {
      return Math.max(0, Number(conv.completedDurationMs) || 0) + Math.max(0, nowMs - Number(conv.runningSince));
    }
    return Math.max(0, Number(conv.durationMs) || 0);
  }

  function summaryDurationText(trace, nowMs = Date.now() + state.clockOffset) {
    const conv = trace?.conversation;
    if (!conv) return '—';
    if (!(Number(conv.startedAt) > 0) && !(Number(conv.durationMs) > 0) && !(Number(conv.runningSince) > 0)) return '—';
    return durationText(summaryDurationMs(trace, nowMs));
  }

  function summaryContextText(trace) {
    const conv = trace?.conversation || {};
    const used = Number(conv.contextTokens) || 0;
    const limit = Number(conv.contextWindowTokens) || 0;
    if (used > 0 && limit > 0) return `${tokenText(used)} / ${tokenText(limit)} · ${contextPctText((used / limit) * 100)}`;
    if (used > 0) return tokenText(used);
    if (limit > 0) return tokenText(limit);
    return '—';
  }

  function renderContextRing(button, info) {
    if (!button) return;
    button.textContent = '';
    const hasData = Boolean(info.hasTrace && info.limit);
    const pct = hasData ? info.pct : 0;
    const clamped = Math.max(0, Math.min(100, pct));
    button.dataset.level = info.level || '';
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 32 32');
    svg.setAttribute('aria-hidden', 'true');
    const radius = 13;
    const circumference = 2 * Math.PI * radius;
    const track = document.createElementNS(ns, 'circle');
    track.setAttribute('class', 'cx-context-ring-track');
    track.setAttribute('cx', '16');
    track.setAttribute('cy', '16');
    track.setAttribute('r', String(radius));
    const arc = document.createElementNS(ns, 'circle');
    arc.setAttribute('class', 'cx-context-ring-arc');
    arc.setAttribute('cx', '16');
    arc.setAttribute('cy', '16');
    arc.setAttribute('r', String(radius));
    arc.setAttribute('stroke-dasharray', circumference.toFixed(2));
    arc.setAttribute('stroke-dashoffset', (circumference * (1 - clamped / 100)).toFixed(2));
    if (!hasData) arc.style.opacity = '0';
    svg.append(track, arc);
    button.append(svg);
    const ringPct = !hasData ? '' : pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`;
    button.append(el('span', 'cx-context-ring-text', ringPct));
    button.setAttribute('aria-label', hasData ? `上下文占用 ${contextPctText(pct)}，点击查看详情` : '上下文占用，点击查看详情');
  }

  function updateContextPopover(info) {
    const used = $('composerUsageUsed');
    const limit = $('composerUsageLimit');
    const pct = $('composerUsagePct');
    if (used) used.textContent = info.hasTrace ? `${countText(info.used)} tokens` : '—';
    if (limit) limit.textContent = info.limit ? `${info.label || tokenText(info.limit)} · ${countText(info.limit)} tokens` : '—';
    if (pct) pct.textContent = info.hasTrace && info.limit ? contextPctText(info.pct) : '—';
  }

  function closeUsagePop() {
    const pop = $('composerUsagePop');
    if (!pop || pop.hidden) return;
    pop.hidden = true;
    trackOverlayClosed('composerUsagePop');
  }

  function updateComposerUsage(trace = null) {
    const info = composerUsageInfo(trace);
    const ring = $('composerUsage');
    if (ring) {
      renderContextRing(ring, info);
      ring.title = '点击查看上下文详情';
    }
    updateContextPopover(info);
    updateMobileComposerSummary();
    updateFullscreenMeta();
  }

  // ---------- 首页工作目录快速切换 ----------
  function draftWorkspaceLabel(workspace) {
    const value = String(workspace || '').trim();
    if (!value) return '选择工作目录';
    return value.replace(/^\/(?:Users|home)\/[^/]+\//, '~/') || value;
  }

  function updateComposerWorkspace(context = composerContext()) {
    const button = $('composerWorkspace');
    if (!button) return;
    const bar = $('homeWorkspaceBar');
    const isHome = state.pane === 'home' && Boolean(state.newSessionDraft);
    if (!isHome) {
      button.hidden = true;
      if (bar) bar.hidden = true;
      closeComposerWorkspacePop();
      return;
    }
    button.hidden = false;
    if (bar) bar.hidden = false;
    const workspace = String(context?.workspace || state.newSessionDraft?.workspace || '').trim();
    const label = $('composerWorkspaceLabel');
    if (label) label.textContent = draftWorkspaceLabel(workspace);
    const title = workspace ? `工作目录：${workspace}（点击切换）` : '选择工作目录';
    button.title = title;
    button.setAttribute('aria-label', title);
    button.dataset.workspace = workspace;
    if (!$('composerWorkspacePop')?.hidden) renderComposerWorkspaceList();
  }

  function draftWorkspaceChoices() {
    const list = workspaceChoices().slice();
    const current = String(state.newSessionDraft?.workspace || '').trim();
    if (current && !list.some((item) => item.workspace === current)) {
      list.unshift({workspace: current, label: workspaceBaseName(current) || shortWorkspaceName(current) || current});
    }
    return list;
  }

  function renderComposerWorkspaceList() {
    const list = $('composerWorkspaceList');
    if (!list) return;
    const query = String($('composerWorkspaceQuery')?.value || '').trim();
    const lower = query.toLowerCase();
    const current = String(state.newSessionDraft?.workspace || '').trim();
    const choices = draftWorkspaceChoices();
    const filtered = choices.filter((item) => !lower
      || item.workspace.toLowerCase().includes(lower)
      || item.label.toLowerCase().includes(lower));
    list.textContent = '';
    const addItem = (workspace, name, pathText) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cx-workspace-pop-item';
      button.dataset.workspace = workspace;
      if (workspace === current) button.dataset.active = '1';
      button.append(el('span', 'cx-workspace-pop-item-name', name || workspaceBaseName(workspace) || workspace));
      button.append(el('span', 'cx-workspace-pop-item-path', pathText || workspace));
      button.addEventListener('click', () => { void switchHomeWorkspace(workspace); });
      list.append(button);
    };
    for (const item of filtered) addItem(item.workspace, item.label, item.workspace);
    const looksAbsolute = /^\//.test(query) || /^[A-Za-z]:[\\/]/.test(query);
    if (looksAbsolute && !choices.some((item) => item.workspace === query)) {
      addItem(query, workspaceBaseName(query) || query, '使用该目录');
    }
    if (!filtered.length && !looksAbsolute) {
      list.append(el('div', 'cx-workspace-pop-empty', choices.length ? '没有匹配的工作目录' : '暂无已有工作区，可输入绝对路径'));
    }
    // 选择服务端电脑上的任意目录：打开目录浏览器，选完即切换草稿工作目录
    const browse = document.createElement('button');
    browse.type = 'button';
    browse.className = 'cx-workspace-pop-browse';
    browse.append(
      el('span', 'cx-workspace-pop-item-name', '浏览服务端目录…'),
      el('span', 'cx-workspace-pop-item-path', '选择电脑上的任意目录路径')
    );
    browse.addEventListener('click', () => {
      const initial = looksAbsolute ? query : current;
      closeComposerWorkspacePop();
      openDirPicker({initial, onSelect: (path) => { void switchHomeWorkspace(path); }});
    });
    list.append(browse);
  }

  function openComposerWorkspacePop() {
    const pop = $('composerWorkspacePop');
    if (!pop || pop.hidden === false) return;
    const input = $('composerWorkspaceQuery');
    if (input) input.value = '';
    renderComposerWorkspaceList();
    pop.hidden = false;
    trackOverlayOpen('composerWorkspacePop', closeComposerWorkspacePop);
  }

  function closeComposerWorkspacePop() {
    const pop = $('composerWorkspacePop');
    if (!pop || pop.hidden) return;
    pop.hidden = true;
    trackOverlayClosed('composerWorkspacePop');
  }

  async function switchHomeWorkspace(workspace) {
    const target = String(workspace || '').trim();
    if (!target || !state.newSessionDraft) return;
    closeComposerWorkspacePop();
    if (target === String(state.newSessionDraft.workspace || '').trim()) return;
    state.newSessionDraft.workspace = target;
    state.newSessionWorkspace = target;
    saveNewSessionPrefs();
    state.composerOptions = null;
    setDraftComposerLoading();
    updateComposerWorkspace();
    await loadDraftComposerOptions(target, {preferSaved: false});
  }

  function updateMobileComposerSummary() {
    const button = $('composerSettingsOpen');
    if (!button) return;
    button.textContent = '';
    const modeLabel = FALLBACK_MODES.find((mode) => mode.id === state.composerMode)?.label || state.composerMode || 'Agent';
    const selectedText = (id, fallback) => {
      const select = $(id);
      const text = select?.selectedOptions?.[0]?.textContent?.trim();
      return text || fallback || '—';
    };
    const model = selectedText('composerModel', state.composerModel);
    const context = selectedText('composerContext', state.composerParameters.context);
    const effort = selectedText('composerEffort', state.composerParameters.reasoning);
    const fastText = selectedText('composerFast', state.composerParameters.fast === 'true' ? '开启' : state.composerParameters.fast === 'false' ? '关闭' : '');
    const fast = fastText === '关闭' ? 'Fast 关' : fastText === '开启' ? 'Fast 开' : (fastText || 'Fast —');
    const parts = [modeLabel, model, context, effort, fast];
    for (const text of parts) button.append(el('span', 'cx-summary-pill', text));
    const chevron = el('span', 'cx-composer-summary-chevron');
    chevron.append(svgIcon('chevron'));
    button.append(chevron);
    button.title = `调整运行模式、模型与参数（${parts.join(' · ')}）`;
  }

  function renderComposerSettings() {
    const modal = $('composerSettingsModal');
    if (!modal || modal.hidden) return;
    const options = state.composerOptions;
    const modes = options?.modes?.length ? options.modes : FALLBACK_MODES;
    if (!modes.some((mode) => mode.id === state.composerMode)) state.composerMode = 'agent';
    const modeBox = $('composerSettingsModes');
    modeBox.textContent = '';
    for (const mode of modes) {
      const button = el('button', 'cx-mode-pick', mode.label);
      button.type = 'button';
      button.dataset.mode = mode.id;
      button.dataset.active = state.composerMode === mode.id ? '1' : '0';
      button.title = mode.hint || '';
      button.addEventListener('click', () => {
        state.composerMode = mode.id;
        for (const child of modeBox.children) child.dataset.active = child.dataset.mode === mode.id ? '1' : '0';
        const select = $('composerMode');
        if (select) select.value = mode.id;
        saveConversationMode(state.composerConversation, state.composerMode);
        updateComposerUsage();
      });
      modeBox.append(button);
    }
    const modelSelect = $('composerSettingsModel');
    modelSelect.textContent = '';
    const models = options?.models || [];
    if (!models.length) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = options?.error || '未读取到可用模型';
      modelSelect.append(option);
      modelSelect.disabled = true;
    } else {
      modelSelect.disabled = false;
      for (const model of models) {
        const option = document.createElement('option');
        option.value = model.id;
        option.textContent = model.name;
        option.title = model.tagline ? `${model.name} · ${model.tagline}` : model.name;
        modelSelect.append(option);
      }
      modelSelect.value = state.composerModel;
    }
    const model = models.find((item) => item.id === state.composerModel) || null;
    for (const [fieldId, paramId] of COMPOSER_SETTINGS_PARAM_FIELDS) {
      fillParameterSelect($(fieldId), model, paramId, state.composerParameters[paramId]);
    }
  }

  function openComposerSettings() {
    const modal = $('composerSettingsModal');
    if (!modal) return;
    closeSelectPicker();
    modal.hidden = false;
    renderComposerSettings();
    trackOverlayOpen('composerSettingsModal', closeComposerSettings);
  }

  function closeComposerSettings() {
    closeSelectPicker();
    const modal = $('composerSettingsModal');
    if (modal) modal.hidden = true;
    trackOverlayClosed('composerSettingsModal');
    updateComposerUsage();
  }

  function fullscreenSource() {
    return $('composerInput');
  }

  function updateFullscreenMeta() {
    const meta = $('composerFullscreenMeta');
    if (!meta) return;
    if (state.fullscreenMode === 'queue') {
      const turns = queueTurns();
      const index = turns.findIndex((turn) => turn.turnId === state.fullscreenQueueTurnId);
      meta.textContent = index >= 0 ? `排队消息 ${index + 1} / ${turns.length} · 当前回合结束后依次发送` : '排队消息已开始执行或不存在';
      meta.title = meta.textContent;
      return;
    }
    const selectedText = (id, fallback) => {
      const select = $(id);
      const text = select?.selectedOptions?.[0]?.textContent?.trim();
      return text || fallback || '—';
    };
    const fastLabel = (value) => {
      const text = selectedText(value.id, value.fallback);
      return text === '关闭' ? '关' : text === '开启' ? '开' : (text || '—');
    };
    const modeLabel = FALLBACK_MODES.find((mode) => mode.id === state.composerMode)?.label || state.composerMode || 'Agent';
    const model = selectedText('composerModel', state.composerModel);
    const context = selectedText('composerContext', state.composerParameters.context);
    const effort = selectedText('composerEffort', state.composerParameters.reasoning);
    const fast = fastLabel({
      id: 'composerFast',
      fallback: state.composerParameters.fast === 'true' ? '开启' : state.composerParameters.fast === 'false' ? '关闭' : ''
    });
    const fastText = fast === '开' ? 'Fast 开' : fast === '关' ? 'Fast 关' : (fast !== '—' ? `Fast ${fast}` : '');
    const parts = [modeLabel, model, context, effort, fastText].filter((item) => item && item !== '—');
    meta.textContent = parts.join(' · ');
    meta.title = `${modeLabel} · ${model} · 上下文 ${context} · 推理 ${effort} · Fast ${fast}`;
  }

  function updateFullscreenAction() {
    const button = $('composerFullscreenSend');
    const attach = $('composerFullscreenAttach');
    if (attach) attach.hidden = state.fullscreenMode !== 'composer';
    if (!button) return;
    if (state.fullscreenMode === 'queue') {
      const busy = state.queueBusy === `edit:${state.fullscreenQueueTurnId}`;
      button.textContent = busy ? '保存中…' : '保存';
      button.disabled = busy || !String($('composerFullscreenInput')?.value || '').trim();
      return;
    }
    button.textContent = '发送';
    button.disabled = state.composerSending;
  }

  // ---------- prompt optimizer (composer draft → model rewrite) ----------
  // Mirrors Alma's composer ✨ button: sparkle action, in-flight spinner that
  // cancels on a second click, one-click Undo back to the exact original
  // draft, and results are discarded when the user edited mid-flight.
  const promptOptimizeState = {
    composer: {controller: null, loading: false, sent: '', undo: null},
    fullscreen: {controller: null, loading: false, sent: '', undo: null}
  };

  function promptOptimizeTarget(kind) {
    if (kind === 'fullscreen') {
      return {
        input: $('composerFullscreenInput'),
        button: $('composerFullscreenOptimize'),
        undoButton: $('composerFullscreenOptimizeUndo'),
        clearButton: $('composerFullscreenClear')
      };
    }
    return {
      input: $('composerInput'),
      button: $('composerOptimize'),
      undoButton: $('composerOptimizeUndo'),
      clearButton: $('composerClear')
    };
  }

  function promptOptimizeBusy(kind) {
    if (state.composerSending) return true;
    return kind === 'fullscreen' && state.fullscreenMode !== 'composer';
  }

  function promptOptimizeRefresh() {
    for (const kind of ['composer', 'fullscreen']) {
      const entry = promptOptimizeState[kind];
      const {input, button, undoButton, clearButton} = promptOptimizeTarget(kind);
      if (!input || !button) continue;
      const loading = Boolean(entry.loading);
      const queueMode = kind === 'fullscreen' && state.fullscreenMode !== 'composer';
      button.hidden = queueMode;
      if (undoButton) undoButton.hidden = queueMode || loading || !entry.undo;
      button.classList.toggle('is-loading', loading);
      button.disabled = !loading && (promptOptimizeBusy(kind) || !String(input.value || '').trim());
      button.setAttribute('aria-label', loading ? '正在优化提示词，点击取消' : '优化提示词');
      button.title = loading ? '正在优化提示词…（点击取消）' : '优化提示词';
      if (undoButton) {
        undoButton.disabled = Boolean(state.composerSending);
        undoButton.setAttribute('aria-label', '撤销优化');
        undoButton.title = '撤销优化';
      }
      if (clearButton) {
        clearButton.hidden = queueMode || !String(input.value || '').trim();
        clearButton.disabled = Boolean(state.composerSending);
        clearButton.setAttribute('aria-label', '清空输入');
        clearButton.title = '清空输入';
      }
    }
  }

  function promptOptimizeCancel(kind) {
    const entry = promptOptimizeState[kind];
    if (entry.controller) {
      try { entry.controller.abort(); } catch { /* ignore */ }
      entry.controller = null;
    }
    if (entry.loading) {
      entry.loading = false;
      entry.sent = '';
    }
    promptOptimizeRefresh();
  }

  // The server reads workspace state + Cursor Rules / global User Rules from
  // the conversation's workspace before optimizing, so send the conversation id
  // (home drafts map to a session for their chosen workspace when one exists).
  function promptOptimizeRequestBody(text) {
    const body = {prompt: text};
    try {
      const id = String(wsConversationId() || '').trim();
      if (id && id !== NEW_SESSION_DRAFT_ID && CONVERSATION_ID.test(id)) body.conversation = id;
    } catch { /* no conversation context available */ }
    return body;
  }

  async function promptOptimizeRun(kind) {
    const entry = promptOptimizeState[kind];
    const {input} = promptOptimizeTarget(kind);
    if (!input) return;
    if (entry.loading) {
      promptOptimizeCancel(kind);
      return;
    }
    const text = input.value;
    if (!text.trim() || promptOptimizeBusy(kind)) return;
    const controller = new AbortController();
    entry.loading = true;
    entry.sent = text;
    entry.undo = null;
    entry.controller = controller;
    promptOptimizeRefresh();
    try {
      const data = await apiJson('api/execution/prompt/optimize', {method: 'POST', body: promptOptimizeRequestBody(text), signal: controller.signal});
      const optimized = typeof data?.prompt === 'string' ? data.prompt : '';
      if (!optimized.trim()) throw new Error('模型没有返回优化结果');
      if (entry.controller !== controller) return;
      // Never clobber text the user changed (or sent) while the request was in flight.
      if (input.value !== text) return;
      entry.undo = {original: text, optimized};
      input.value = optimized;
      const end = optimized.length;
      try { input.setSelectionRange(end, end); } catch { /* ignore */ }
      if (kind === 'fullscreen') {
        const note = $('composerFullscreenNote');
        if (note) { note.hidden = true; note.textContent = ''; }
        updateFullscreenMeta();
      } else {
        if (state.composerNote) { state.composerNote = ''; updateComposer(); }
        syncComposerHeight();
        composerSlash?.close();
        composerMention?.close();
      }
      input.dispatchEvent(new Event('input', {bubbles: true}));
    } catch (error) {
      if (error?.name === 'AbortError' || controller.signal.aborted) return;
      showCenterTip(String(error?.message || '优化提示词失败，请稍后重试'), 'error');
    } finally {
      if (entry.controller === controller) {
        entry.controller = null;
        entry.loading = false;
        entry.sent = '';
        promptOptimizeRefresh();
      }
    }
  }

  function promptOptimizeUndo(kind) {
    const entry = promptOptimizeState[kind];
    const {input} = promptOptimizeTarget(kind);
    if (!entry.undo || !input || state.composerSending) return;
    const {original} = entry.undo;
    entry.undo = null;
    input.value = original;
    const end = original.length;
    try { input.setSelectionRange(end, end); } catch { /* ignore */ }
    if (kind === 'fullscreen') {
      const note = $('composerFullscreenNote');
      if (note) { note.hidden = true; note.textContent = ''; }
      updateFullscreenMeta();
    } else {
      syncComposerHeight();
    }
    input.dispatchEvent(new Event('input', {bubbles: true}));
    promptOptimizeRefresh();
  }

  // 一键清空输入框文本（取消进行中的优化/撤销态；附件不动）
  function composerInputClear(kind) {
    const entry = promptOptimizeState[kind];
    const {input} = promptOptimizeTarget(kind);
    if (!input || !String(input.value || '').trim() || promptOptimizeBusy(kind)) return;
    promptOptimizeCancel(kind);
    entry.undo = null;
    input.value = '';
    if (kind === 'fullscreen') {
      const note = $('composerFullscreenNote');
      if (note) { note.hidden = true; note.textContent = ''; }
      updateFullscreenMeta();
    } else {
      syncComposerHeight();
      composerSlash?.close();
      composerMention?.close();
    }
    input.dispatchEvent(new Event('input', {bubbles: true}));
    promptOptimizeRefresh();
    try { input.focus(); } catch { /* ignore */ }
  }

  function openFullscreen(mode) {
    if (mode === 'queue') {
      if (!state.fullscreenQueueTurnId) return;
    } else {
      const context = composerContext();
      if (!context || context.subagent || state.pendingConversation) return;
    }
    const overlay = $('composerFullscreen');
    const input = $('composerFullscreenInput');
    if (!overlay || !input) return;
    closeSelectPicker();
    state.fullscreenMode = mode;
    promptOptimizeCancel('fullscreen');
    if (mode === 'composer') {
      promptOptimizeState.fullscreen.undo = promptOptimizeState.composer.undo;
      promptOptimizeState.composer.undo = null;
    } else {
      promptOptimizeState.fullscreen.undo = null;
    }
    closeUsagePop();
    composerSlash?.close();
    composerMention?.close();
    if (mode === 'queue') {
      const turn = queueTurns().find((item) => item.turnId === state.fullscreenQueueTurnId);
      input.value = state.queueDrafts.has(state.fullscreenQueueTurnId)
        ? state.queueDrafts.get(state.fullscreenQueueTurnId)
        : (turn?.text || '');
    } else {
      const source = fullscreenSource();
      input.value = source?.value || '';
    }
    const title = $('composerFullscreenTitle');
    if (title) title.textContent = mode === 'queue' ? '全屏编辑排队消息' : '全屏输入';
    input.placeholder = mode === 'queue' ? '编辑排队消息…' : '输入消息；/ 选择命令或技能，@ 引用文件或文件夹';
    input.title = mode === 'queue' ? 'Ctrl/⌘ + Enter 保存，Esc 退出全屏' : 'Ctrl/⌘ + Enter 发送，Esc 退出全屏';
    const note = $('composerFullscreenNote');
    if (note) {
      note.hidden = true;
      note.textContent = '';
    }
    updateFullscreenMeta();
    updateFullscreenAction();
    promptOptimizeRefresh();
    overlay.hidden = false;
    document.body.classList.add('cx-fullscreen-open');
    trackOverlayOpen('composerFullscreen', () => closeFullscreenInput());
    renderAttachments();
    composerFullscreenSlash?.close();
    composerFullscreenMention?.close();
    setTimeout(() => input.focus(), 30);
  }

  function openFullscreenInput() {
    openFullscreen('composer');
  }

  function openQueueFullscreen(turnId) {
    const id = String(turnId || '');
    const turn = queueTurns().find((item) => item.turnId === id);
    if (!turn || state.queueBusy) return;
    state.queueEditing = id;
    if (!state.queueDrafts.has(id)) state.queueDrafts.set(id, turn.text || '');
    state.fullscreenQueueTurnId = id;
    openFullscreen('queue');
  }

  function closeFullscreenInput({sync = true} = {}) {
    const overlay = $('composerFullscreen');
    if (!overlay || overlay.hidden) return;
    if (sync) {
      const input = $('composerFullscreenInput');
      if (state.fullscreenMode === 'queue') {
        if (input && state.fullscreenQueueTurnId) state.queueDrafts.set(state.fullscreenQueueTurnId, input.value);
      } else {
        const source = fullscreenSource();
        if (input && source) {
          source.value = input.value;
          if (state.fullscreenMode === 'composer') syncComposerHeight();
        }
      }
    }
    // Carry the one-click undo across the main input / fullscreen overlay and
    // abort any in-flight optimization when the overlay closes.
    if (state.fullscreenMode === 'composer') {
      const source = $('composerInput');
      const input = $('composerFullscreenInput');
      const undo = promptOptimizeState.fullscreen.undo;
      if (sync && undo && source && input && source.value === input.value && source.value === undo.optimized) {
        promptOptimizeState.composer.undo = undo;
      }
    }
    promptOptimizeState.fullscreen.undo = null;
    promptOptimizeCancel('fullscreen');
    composerFullscreenSlash?.close();
    composerFullscreenMention?.close();
    overlay.hidden = true;
    document.body.classList.remove('cx-fullscreen-open');
    trackOverlayClosed('composerFullscreen');
    renderAttachments();
    if (state.fullscreenMode === 'queue') renderComposerQueue();
  }

  async function sendFullscreenMessage() {
    if (state.fullscreenMode === 'queue') {
      const turnId = state.fullscreenQueueTurnId;
      const input = $('composerFullscreenInput');
      if (!turnId || !input) return;
      const note = $('composerFullscreenNote');
      if (note) {
        note.hidden = true;
        note.textContent = '';
      }
      if (!input.value.trim()) {
        input.focus();
        return;
      }
      state.queueDrafts.set(turnId, input.value);
      updateFullscreenAction();
      await saveQueueEdit(turnId, input.value, {fromFullscreen: true});
      return;
    }
    if (state.composerSending) return;
    const fullscreenInput = $('composerFullscreenInput');
    const source = $('composerInput');
    if (!fullscreenInput || !source) return;
    const pendingAttachments = attachmentList(currentAttachmentConversation());
    if (!fullscreenInput.value.trim() && !pendingAttachments.length) {
      fullscreenInput.focus();
      return;
    }
    source.value = fullscreenInput.value;
    syncComposerHeight();
    const note = $('composerFullscreenNote');
    if (note) {
      note.hidden = true;
      note.textContent = '';
    }
    await sendComposerMessage({fromFullscreen: true});
  }

  function applyComposerModel(model, values) {
    const normalized = normalizeParameterValues(model, values);
    const next = {};
    for (const [fieldId, paramId] of COMPOSER_PARAM_FIELDS) {
      const select = $(fieldId);
      const chosen = fillParameterSelect(select, model, paramId, normalized[paramId]);
      if (chosen) next[paramId] = chosen;
    }
    state.composerParameters = next;
    updateComposerUsage();
  }

  function readComposerParameterValues() {
    const values = {};
    for (const [fieldId, paramId] of COMPOSER_PARAM_FIELDS) {
      const value = $(fieldId)?.value;
      if (value !== undefined) values[paramId] = value;
    }
    return values;
  }

  let composerOptionsRetryTimer = null;
  let composerOptionsRetryDelay = 2500;
  function clearComposerOptionsRetry() {
    if (composerOptionsRetryTimer) {
      clearTimeout(composerOptionsRetryTimer);
      composerOptionsRetryTimer = null;
    }
  }
  function scheduleComposerOptionsRetry(conversationId, workspace) {
    if (composerOptionsRetryTimer) return;
    const delay = composerOptionsRetryDelay;
    composerOptionsRetryDelay = Math.min(15000, Math.round(composerOptionsRetryDelay * 1.6));
    composerOptionsRetryTimer = setTimeout(() => {
      composerOptionsRetryTimer = null;
      if (document.hidden) return;
      const context = composerContext();
      if (!context || context.draft || context.subagent) return;
      if (context.conversationId !== conversationId) return;
      if (state.composerOptions?.available && !state.composerOptions?.error) return;
      loadComposerOptions(conversationId, workspace, {force: true});
    }, delay);
  }

  async function loadComposerOptions(conversationId, workspace, {force = false} = {}) {
    let options;
    try {
      options = await loadOptions({conversation: conversationId, workspace, force});
    } catch (error) {
      if (state.composerConversation !== conversationId) return;
      state.composerOptions = {available: false, models: [], modes: FALLBACK_MODES, error: String(error?.message || error)};
      populateComposerModes(FALLBACK_MODES);
      const modelSelect = $('composerModel');
      if (modelSelect) {
        modelSelect.textContent = '';
        const option = document.createElement('option');
        option.value = '';
        option.textContent = '读取模型失败';
        modelSelect.append(option);
        modelSelect.disabled = true;
      }
      state.composerModel = '';
      applyComposerModel(null, {});
      scheduleComposerOptionsRetry(conversationId, workspace);
      return;
    }
    if (state.composerConversation !== conversationId) return;
    state.composerOptions = options;
    if (options.session?.mode && FALLBACK_MODES.some((mode) => mode.id === options.session.mode)) {
      state.composerMode = options.session.mode;
      saveConversationMode(conversationId, state.composerMode);
    }
    populateComposerModes(options.modes?.length ? options.modes : FALLBACK_MODES);
    const context = composerContext();
    const trace = context?.conversationId === conversationId ? context.trace : state.data?.trace;
    const models = options.models || [];
    const modelSelect = $('composerModel');
    if (modelSelect) {
      modelSelect.textContent = '';
      if (!models.length) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = options.error || '未读取到模型';
        modelSelect.append(option);
        modelSelect.disabled = true;
        state.composerModel = '';
        applyComposerModel(null, {});
      } else {
        modelSelect.disabled = false;
        for (const model of models) {
          const option = document.createElement('option');
          option.value = model.id;
          option.textContent = model.name;
          option.title = model.tagline ? `${model.name} · ${model.tagline}` : model.name;
          modelSelect.append(option);
        }
        const chosen = modelForSession(options, options.session || null, trace);
        state.composerModel = chosen?.id || '';
        modelSelect.value = state.composerModel;
        let values = parameterMap(chosen?.defaults || []);
        if (chosen && options.session?.modelId === chosen.id && Array.isArray(options.session.parameters)) {
          values = parameterMap(options.session.parameters);
        }
        applyComposerModel(chosen, values);
      }
    }
    updateComposerUsage(trace);
    renderComposerSettings();
    if (state.composerModel) rememberComposerChoice();
    if (options.available && !options.error) {
      clearComposerOptionsRetry();
      composerOptionsRetryDelay = 2500;
    } else {
      scheduleComposerOptionsRetry(conversationId, workspace);
    }
  }

  function ensureComposerControls(context) {
    if (context.draft) {
      state.composerConversation = context.conversationId;
      return;
    }
    if (state.composerConversation !== context.conversationId) {
      state.composerConversation = context.conversationId;
      clearComposerOptionsRetry();
      composerOptionsRetryDelay = 2500;
      state.composerOptions = null;
      state.composerModel = '';
      state.composerParameters = {};
      state.composerMode = loadConversationMode(context.conversationId);
      populateComposerModes(FALLBACK_MODES);
      const modelSelect = $('composerModel');
      if (modelSelect) {
        modelSelect.textContent = '';
        const option = document.createElement('option');
        option.value = '';
        option.textContent = '读取模型…';
        modelSelect.append(option);
        modelSelect.disabled = true;
      }
      for (const [fieldId] of COMPOSER_PARAM_FIELDS) {
        const select = $(fieldId);
        if (!select) continue;
        select.textContent = '';
        const option = document.createElement('option');
        option.value = '';
        option.textContent = '—';
        select.append(option);
        select.disabled = true;
      }
      loadComposerOptions(context.conversationId, context.workspace);
    }
  }

  // ---------- 语音按钮显示开关 / Voice Input / Voice Chat（docs/remote-voice-design.md） ----------

  function normalizeVoiceButtons(value) {
    const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    return {input: source.input === true, chat: source.chat === true};
  }

  function loadVoiceButtons() {
    try {
      const raw = localStorage.getItem(VOICE_BUTTONS_STORAGE);
      if (raw) return normalizeVoiceButtons(JSON.parse(raw));
    } catch { /* storage is optional */ }
    return {...VOICE_BUTTONS_DEFAULT};
  }

  function saveVoiceButtonsLocal() {
    try { localStorage.setItem(VOICE_BUTTONS_STORAGE, JSON.stringify(state.voiceButtons)); } catch { /* optional */ }
  }

  function applyVoiceButtonsRemote(value) {
    const next = normalizeVoiceButtons(value);
    const changed = next.input !== state.voiceButtons.input || next.chat !== state.voiceButtons.chat;
    state.voiceButtons = next;
    if (changed) saveVoiceButtonsLocal();
    return changed;
  }

  function setVoiceButtonSetting(kind, enabled, {sync = false} = {}) {
    if (kind !== 'input' && kind !== 'chat') return;
    const next = {...state.voiceButtons, [kind]: enabled === true};
    if (next.input === state.voiceButtons.input && next.chat === state.voiceButtons.chat) return;
    const wasInput = state.voiceButtons.input === true;
    state.voiceButtons = next;
    saveVoiceButtonsLocal();
    if (!wasInput && next.input === true) void refreshVoiceStatus();
    if (kind === 'input' && wasInput && next.input !== true) {
      if (state.voice.inputPhase === 'listening') void stopVoiceInput();
      else if (state.voice.inputPhase === 'preparing') cancelVoiceInput({silent: true});
    }
    if (kind === 'chat' && state.voiceButtons && next.chat !== true && state.voice.callState !== 'idle') stopVoiceCall();
    applyVoiceButtonsVisibility();
    updateDisplayControls();
    if (sync) queueSettingSync('voiceButtons', state.voiceButtons);
  }

  function voiceSecureContext() {
    try {
      if (window.isSecureContext === true) return true;
      const host = location.hostname;
      return location.protocol === 'https:' || host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
    } catch {
      return false;
    }
  }

  function voiceAvailabilityText(status) {
    switch (status?.reason) {
      case 'engine_offline': return '桥接引擎未连接';
      case 'no_credentials':
      case 'no_keychain': return '未找到 Cursor 登录凭据';
      case 'virtual_account': return '虚拟账号模式下不支持语音';
      case 'unsupported_platform': return '当前平台暂不支持语音';
      case 'upstream':
      case 'timeout': return '语音服务暂不可用';
      case 'request-failed': return '读取语音状态失败';
      default: return status?.detail || (status ? '语音暂不可用' : '正在检测语音可用性…');
    }
  }

  function maybeRefreshVoiceStatus() {
    if (!TOKEN || state.voiceStatusFetching) return;
    const stamp = Date.now();
    const ttl = state.voiceStatus && !state.voiceStatus.available ? 5000 : VOICE_STATUS_TTL_MS;
    if (state.voiceStatus && stamp - state.voiceStatusAt < ttl) return;
    void refreshVoiceStatus();
  }

  async function refreshVoiceStatus({force = false} = {}) {
    if (!TOKEN) return state.voiceStatus;
    const stamp = Date.now();
    const ttl = state.voiceStatus && !state.voiceStatus.available ? 5000 : VOICE_STATUS_TTL_MS;
    if (!force && state.voiceStatus && stamp - state.voiceStatusAt < ttl) return state.voiceStatus;
    if (state.voiceStatusFetching) return state.voiceStatusFetching;
    state.voiceStatusFetching = (async () => {
      try {
        const data = await apiJson('api/execution/voice/status');
        state.voiceStatus = {
          available: data?.available === true,
          voiceChat: data?.voiceChat === true,
          voiceId: String(data?.voiceId || ''),
          reason: String(data?.reason || ''),
          detail: String(data?.detail || '')
        };
      } catch (error) {
        state.voiceStatus = {available: false, voiceChat: false, voiceId: '', reason: 'request-failed', detail: String(error?.message || error)};
      } finally {
        state.voiceStatusAt = Date.now();
        state.voiceStatusFetching = null;
        applyVoiceButtonsVisibility();
      }
      return state.voiceStatus;
    })();
    return state.voiceStatusFetching;
  }

  function applyVoiceButtonsVisibility() {
    const inputButton = $('composerVoiceInput');
    const chatButton = $('composerVoiceChat');
    const status = state.voiceStatus;
    const available = Boolean(status && status.available === true);
    const chatAvailable = available && status?.voiceChat !== false;
    const secure = voiceSecureContext();
    const context = state.pendingConversation ? null : composerContext();
    const hasMainComposer = Boolean(context && !context.subagent && !context.draft);
    const homeComposer = Boolean(context && context.draft && state.pane === 'home');
    const configure = (button, enabled, usable, label, active, visibleOverride) => {
      if (!button) return;
      const visible = visibleOverride === undefined ? enabled === true : enabled === true && visibleOverride === true;
      button.hidden = !visible;
      if (!visible) {
        button.disabled = false;
        button.classList.remove('is-recording', 'is-calling', 'is-preparing', 'is-transcribing');
        return;
      }
      button.disabled = !usable;
      button.classList.toggle('is-recording', active === 'recording');
      button.classList.toggle('is-calling', active === 'calling');
      button.classList.toggle('is-preparing', active === 'preparing');
      button.classList.toggle('is-transcribing', active === 'transcribing');
      let title = label;
      if (!usable) {
        title = !secure
          ? `${label}：需通过 HTTPS 或本机地址打开（当前页面无法使用麦克风）`
          : `${label}：${voiceAvailabilityText(status)}`;
      } else if (active === 'preparing') {
        title = '正在准备麦克风…';
      } else if (active === 'recording') {
        title = '正在聆听，点击结束并转写';
      } else if (active === 'transcribing') {
        title = '正在转写…';
      } else if (active === 'calling') {
        title = '语音对话进行中，点击结束';
      }
      button.title = title;
      button.setAttribute('aria-label', title);
    };
    const inputPhase = state.voice.inputPhase || (state.voice.inputRecording ? 'listening' : 'idle');
    const inputActive = inputPhase === 'preparing' ? 'preparing' : inputPhase === 'listening' ? 'recording' : inputPhase === 'transcribing' ? 'transcribing' : '';
    configure(inputButton, state.voiceButtons.input, available && secure, '语音输入（麦克风）', inputActive);
    configure(
      chatButton,
      state.voiceButtons.chat,
      chatAvailable && secure,
      '语音对话（波形）',
      state.voice.callState !== 'idle' ? 'calling' : '',
      hasMainComposer || homeComposer || state.voice.callState !== 'idle'
    );
    const input = $('composerInput');
    if (input) {
      const baseTitle = 'Enter 发送，Shift+Enter 换行；输入 / 选择命令或技能，输入 @ 引用文件或文件夹';
      input.title = state.voiceButtons.input === true ? `${baseTitle}；长按输入框语音输入` : baseTitle;
    }
  }

  // 长按输入框触发语音输入（语音输入按钮开启时生效；移动端长按不触发文本选择菜单）
  function setupComposerVoiceLongPress(input) {
    if (!input) return;
    let timer = null;
    let origin = null;
    let pointerDown = false;
    let triggered = false;
    let suppressMenuUntil = 0;
    const cancelTimer = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      origin = null;
    };
    const releaseStop = () => {
      cancelTimer();
      pointerDown = false;
      if (!triggered) return;
      triggered = false;
      if (state.voice.inputPhase === 'listening') void stopVoiceInput();
      else if (state.voice.inputPhase === 'preparing') cancelVoiceInput({silent: true});
    };
    input.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (state.voice.inputPhase !== 'idle' || state.voice.inputBusy) return;
      if (state.voiceButtons.input !== true) return;
      cancelTimer();
      pointerDown = true;
      triggered = false;
      origin = {x: Number(event.clientX) || 0, y: Number(event.clientY) || 0};
      timer = setTimeout(() => {
        timer = null;
        origin = null;
        if (!pointerDown) return;
        triggered = true;
        suppressMenuUntil = Date.now() + 900;
        try { input.blur(); } catch { /* ignore */ }
        void toggleVoiceInput({hold: true}).then(() => {
          // 松开可能早于麦克风授权完成：真正就绪后立即收尾
          if (pointerDown) return;
          if (state.voice.inputPhase === 'listening') void stopVoiceInput();
          else if (state.voice.inputPhase === 'preparing') cancelVoiceInput({silent: true});
        });
      }, 480);
    });
    input.addEventListener('pointermove', (event) => {
      if (!timer || !origin) return;
      const dx = (Number(event.clientX) || 0) - origin.x;
      const dy = (Number(event.clientY) || 0) - origin.y;
      if (dx * dx + dy * dy > 100) {
        cancelTimer();
        pointerDown = false;
        triggered = false;
      }
    });
    input.addEventListener('pointerup', releaseStop);
    input.addEventListener('pointercancel', releaseStop);
    input.addEventListener('pointerleave', releaseStop);
    input.addEventListener('contextmenu', (event) => {
      if (timer || triggered || state.voice.inputPhase !== 'idle' || Date.now() < suppressMenuUntil) event.preventDefault();
    });
  }

  function resampleFloat32(input, fromRate, toRate) {
    if (!input || !input.length) return new Float32Array(0);
    if (!fromRate || !toRate || fromRate === toRate) return input;
    const ratio = fromRate / toRate;
    const length = Math.max(1, Math.floor(input.length / ratio));
    const out = new Float32Array(length);
    for (let index = 0; index < length; index += 1) {
      const position = index * ratio;
      const base = Math.floor(position);
      const next = Math.min(input.length - 1, base + 1);
      const fraction = position - base;
      out[index] = input[base] * (1 - fraction) + input[next] * fraction;
    }
    return out;
  }

  function float32ToInt16Bytes(samples) {
    const out = new Uint8Array(samples.length * 2);
    const view = new DataView(out.buffer);
    for (let index = 0; index < samples.length; index += 1) {
      const sample = Math.max(-1, Math.min(1, samples[index]));
      view.setInt16(index * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
    }
    return out;
  }

  function bytesToBase64(bytes) {
    let binary = '';
    const step = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(offset, Math.min(bytes.length, offset + step)));
    }
    return btoa(binary);
  }

  function decodeBase64Bytes(value) {
    const binary = atob(String(value || ''));
    const out = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
    return out;
  }

  // ---------- G.711 μ-law 编解码（Voice Chat 默认省流格式 8 kHz） ----------
  function pcm16ToUlawByte(sample) {
    let sign = (sample >> 8) & 0x80;
    let value = sign ? -sample : sample;
    if (value > 32635) value = 32635;
    value += 0x84;
    let exponent = 7;
    for (let mask = 0x4000; (value & mask) === 0 && exponent > 0; exponent -= 1, mask >>= 1);
    const mantissa = (value >> (exponent + 3)) & 0x0f;
    return (~(sign | (exponent << 4) | mantissa)) & 0xff;
  }

  const ULAW_DECODE_TABLE = (() => {
    const table = new Float32Array(256);
    for (let byte = 0; byte < 256; byte += 1) {
      const u = (~byte) & 0xff;
      const sign = u & 0x80;
      const exponent = (u >> 4) & 0x07;
      const mantissa = u & 0x0f;
      let sample = ((mantissa << 3) + 0x84) << exponent;
      sample -= 0x84;
      if (sign) sample = -sample;
      table[byte] = Math.max(-1, Math.min(1, sample / 32768));
    }
    return table;
  })();

  function float32ToUlawBytes(samples) {
    const out = new Uint8Array(samples.length);
    for (let index = 0; index < samples.length; index += 1) {
      let sample = samples[index];
      if (sample > 1) sample = 1;
      else if (sample < -1) sample = -1;
      out[index] = pcm16ToUlawByte(sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767));
    }
    return out;
  }

  // 通用有序分块上传器：边采集边按 RTT 自适应批大小并发 POST（默认最多 3 个在途），
  // 每块带递增 seq（服务端按 seq 重排、重复 seq 幂等）；单块失败自动重试一次。
  function createOrderedUploader({flushBytes, maxPacketBytes, maxQueueBytes = 0, maxConcurrency = 3, requestTimeoutMs = 10000, send, onError = null, onDrop = null}) {
    const queue = [];
    let queued = 0;
    let seq = 0;
    let closed = false;
    let aborted = false;
    let failStreak = 0;
    const inflight = new Set();
    const controllers = new Set();
    let idleWaiters = [];
    const take = (maxBytes) => {
      if (!queue.length) return null;
      const out = new Uint8Array(maxBytes);
      let written = 0;
      while (written < maxBytes && queue.length) {
        const chunk = queue[0];
        const need = maxBytes - written;
        if (chunk.length <= need) {
          out.set(chunk, written);
          written += chunk.length;
          queue.shift();
          queued -= chunk.length;
          continue;
        }
        out.set(chunk.subarray(0, need), written);
        queue[0] = chunk.subarray(need);
        queued -= need;
        written += need;
      }
      return written ? out.subarray(0, written) : null;
    };
    const dropOldest = (bytes) => {
      let remaining = Math.max(0, bytes);
      // 保持 16bit PCM 对齐：多丢 1 字节而不是留下半个样本
      if (remaining % 2 !== 0) remaining += 1;
      while (remaining > 0 && queue.length) {
        const head = queue[0];
        if (head.length <= remaining) {
          queue.shift();
          queued -= head.length;
          remaining -= head.length;
          continue;
        }
        queue[0] = head.subarray(remaining);
        queued -= remaining;
        remaining = 0;
      }
    };
    const settleIdle = () => {
      if (queued > 0 || inflight.size > 0) return;
      const waiters = idleWaiters;
      idleWaiters = [];
      for (const resolve of waiters) resolve();
    };
    const dispatchOne = (force) => {
      if (closed || aborted) return false;
      if (!force && queued < flushBytes) return false;
      const aligned = Math.min(maxPacketBytes, queued - (queued % 2));
      if (aligned < 2) return false;
      const bytes = take(aligned);
      if (!bytes || !bytes.length) return false;
      const index = seq;
      seq += 1;
      const task = (async () => {
        let lastError = null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (closed || aborted) return;
          const controller = typeof AbortController === 'function' ? new AbortController() : null;
          if (controller) controllers.add(controller);
          const timer = controller ? setTimeout(() => {
            try { controller.abort(); } catch { /* ignore */ }
          }, requestTimeoutMs) : null;
          try {
            await send(index, bytes, controller?.signal);
            failStreak = 0;
            return;
          } catch (error) {
            lastError = error;
          } finally {
            if (timer) clearTimeout(timer);
            if (controller) controllers.delete(controller);
          }
          if (aborted || closed) return;
          if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 350));
        }
        failStreak += 1;
        try { onError?.(lastError, failStreak); } catch { /* ignore */ }
      })().finally(() => {
        inflight.delete(task);
        if (!closed && !aborted) {
          pump();
          settleIdle();
        }
      });
      inflight.add(task);
      return true;
    };
    const pump = () => {
      if (closed || aborted) return;
      while (inflight.size < maxConcurrency && queued >= flushBytes) {
        if (!dispatchOne(false)) break;
      }
    };
    return {
      push(bytes) {
        if (closed || aborted || !bytes || !bytes.length) return;
        queue.push(bytes);
        queued += bytes.length;
        if (maxQueueBytes > 0 && queued > maxQueueBytes) {
          const drop = queued - maxQueueBytes;
          dropOldest(drop);
          try { onDrop?.(drop); } catch { /* ignore */ }
        }
        pump();
      },
      discardPending() {
        queue.length = 0;
        queued = 0;
        settleIdle();
      },
      // 取出尚未发出的队列（合并为一块）并清空：用于把尾部音频并入 stop 请求
      detachPending() {
        if (!queued) return new Uint8Array(0);
        const out = take(queued);
        queued = 0;
        settleIdle();
        return out || new Uint8Array(0);
      },
      flush() {
        if (closed || aborted) return;
        while (inflight.size < maxConcurrency && queued > 0) {
          if (!dispatchOne(true)) break;
        }
        settleIdle();
      },
      idle() {
        if (queued === 0 && inflight.size === 0) return Promise.resolve();
        return new Promise((resolve) => idleWaiters.push(resolve));
      },
      close({abort = false} = {}) {
        if (closed) return;
        closed = true;
        if (abort) aborted = true;
        queue.length = 0;
        queued = 0;
        if (abort) {
          for (const controller of [...controllers]) {
            try { controller.abort(); } catch { /* ignore */ }
          }
          controllers.clear();
        }
        settleIdle();
      },
      get pendingBytes() { return queued; },
      get lastSeq() { return seq - 1; }
    };
  }

  async function startVoiceCapture(onPcm, contextOverride = null, options = {}) {
    const {rate = VOICE_PCM_RATE, format = 'pcm16', bufferSize = 2048, onFirstChunk = null} = options || {};
    const media = navigator.mediaDevices;
    if (!media || typeof media.getUserMedia !== 'function') throw new Error('当前浏览器不支持麦克风采集');
    const prefs = state.voicePrefs || VOICE_PREFS_DEFAULT;
    const baseConstraints = {channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true};
    let stream;
    try {
      stream = await media.getUserMedia({audio: prefs.microphone ? {...baseConstraints, deviceId: {exact: prefs.microphone}} : baseConstraints});
    } catch (error) {
      if (!prefs.microphone) throw error;
      // 已保存的麦克风不可用（拔出/换设备）：回退系统默认设备
      stream = await media.getUserMedia({audio: baseConstraints});
    }
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (typeof AudioCtor !== 'function') {
      try { stream.getTracks().forEach((track) => track.stop()); } catch { /* ignore */ }
      throw new Error('当前浏览器不支持音频采集');
    }
    const provided = Boolean(contextOverride);
    const context = provided && contextOverride.state !== 'closed' ? contextOverride : new AudioCtor();
    // 非阻塞恢复：无用户手势时 resume() 可能一直 pending，await 会把整个采集卡死
    try { if (context.state === 'suspended') context.resume?.(); } catch { /* ignore */ }
    const source = context.createMediaStreamSource(stream);
    const processor = context.createScriptProcessor(bufferSize, 1, 1);
    const sink = context.createGain();
    sink.gain.value = 0;
    source.connect(processor);
    processor.connect(sink);
    sink.connect(context.destination);
    const inputRate = context.sampleRate || 48000;
    let firstChunkSent = false;
    processor.onaudioprocess = (event) => {
      try {
        const channel = event.inputBuffer.getChannelData(0);
        let sum = 0;
        let count = 0;
        for (let index = 0; index < channel.length; index += 16) {
          const value = channel[index];
          sum += value * value;
          count += 1;
        }
        const rms = count ? Math.sqrt(sum / count) : 0;
        state.voice.level = Math.min(1, rms * 6);
        const resampled = resampleFloat32(channel, inputRate, rate);
        if (!resampled.length) return;
        if (!firstChunkSent) {
          firstChunkSent = true;
          if (typeof onFirstChunk === 'function') {
            try { onFirstChunk(); } catch { /* ignore callback errors */ }
          }
        }
        onPcm(format === 'pcmu' ? float32ToUlawBytes(resampled) : float32ToInt16Bytes(resampled));
      } catch { /* ignore per-frame errors */ }
    };
    let stopped = false;
    return {
      stop() {
        if (stopped) return;
        stopped = true;
        try { processor.onaudioprocess = null; processor.disconnect(); source.disconnect(); sink.disconnect(); } catch { /* ignore */ }
        try { stream.getTracks().forEach((track) => track.stop()); } catch { /* ignore */ }
        if (!provided) {
          try { context.close?.(); } catch { /* ignore */ }
        }
      }
    };
  }

  function insertComposerText(text, {focus = true} = {}) {
    const value = String(text || '').trim();
    if (!value) return false;
    const input = $('composerInput');
    if (!input) return false;
    const start = typeof input.selectionStart === 'number' ? input.selectionStart : input.value.length;
    const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : input.value.length;
    const before = input.value.slice(0, start);
    const after = input.value.slice(end);
    const spacer = before && !/\s$/.test(before) ? ' ' : '';
    input.value = `${before}${spacer}${value}${after}`;
    const position = before.length + spacer.length + value.length;
    if (focus) {
      try { input.focus(); input.setSelectionRange(position, position); } catch { /* ignore */ }
    }
    try { input.dispatchEvent(new Event('input', {bubbles: true})); } catch { /* ignore */ }
    return true;
  }

  // 语音输入中途插入的中间文本：最终结果到达后原位替换（若用户改过输入框则按内容寻找）
  function replaceComposerText(inserted, replacement) {
    const from = String(inserted || '');
    const to = String(replacement || '').trim();
    const input = $('composerInput');
    if (!input || !from) return false;
    if (!to) return removeComposerText(from);
    const index = input.value.indexOf(from);
    if (index < 0) return false;
    const startSel = typeof input.selectionStart === 'number' ? input.selectionStart : null;
    const endSel = typeof input.selectionEnd === 'number' ? input.selectionEnd : null;
    input.value = input.value.slice(0, index) + to + input.value.slice(index + from.length);
    const delta = to.length - from.length;
    const adjust = (pos) => {
      if (pos <= index) return pos;
      if (pos >= index + from.length) return Math.max(index + to.length, pos + delta);
      return index + to.length;
    };
    if (startSel !== null && endSel !== null) {
      try { input.setSelectionRange(adjust(startSel), adjust(endSel)); } catch { /* ignore */ }
    }
    try { input.dispatchEvent(new Event('input', {bubbles: true})); } catch { /* ignore */ }
    return true;
  }

  function removeComposerText(inserted) {
    const from = String(inserted || '');
    const input = $('composerInput');
    if (!input || !from) return false;
    const index = input.value.indexOf(from);
    if (index < 0) return false;
    const startSel = typeof input.selectionStart === 'number' ? input.selectionStart : null;
    const endSel = typeof input.selectionEnd === 'number' ? input.selectionEnd : null;
    const endIndex = index + from.length;
    let start = index;
    if (start > 0 && /\s/.test(input.value[start - 1]) && (endIndex === input.value.length || /\s/.test(input.value[endIndex]))) start -= 1;
    input.value = input.value.slice(0, start) + input.value.slice(endIndex);
    const removed = endIndex - start;
    const adjust = (pos) => (pos <= start ? pos : pos >= endIndex ? pos - removed : start);
    if (startSel !== null && endSel !== null) {
      try { input.setSelectionRange(adjust(startSel), adjust(endSel)); } catch { /* ignore */ }
    }
    try { input.dispatchEvent(new Event('input', {bubbles: true})); } catch { /* ignore */ }
    return true;
  }

  // ---------- 语音输入状态机：idle → preparing（准备麦克风）→ listening（可以说话）→ transcribing ----------
  function ensureVoiceInputWaveBars() {
    const wave = $('voiceInputWave');
    if (!wave || wave.children.length === 5) return;
    wave.textContent = '';
    for (let index = 0; index < 5; index += 1) wave.append(el('span'));
  }

  function stopVoiceInputMeters() {
    if (state.voice.inputTimerId) {
      clearInterval(state.voice.inputTimerId);
      state.voice.inputTimerId = null;
    }
  }

  function startVoiceInputMeters() {
    stopVoiceInputMeters();
    const tick = () => {
      if (state.voice.inputPhase !== 'listening') return;
      const time = $('voiceInputTime');
      if (time) time.textContent = formatVoiceDuration(Date.now() - (state.voice.inputStartedAt || Date.now()));
      const wave = $('voiceInputWave');
      if (!wave) return;
      const now = Date.now();
      const level = Math.max(0.14, state.voice.level || 0);
      for (let index = 0; index < wave.children.length; index += 1) {
        const wobble = 0.4 + 0.6 * Math.abs(Math.sin(now / 120 + index * 0.9));
        const scale = Math.max(0.14, Math.min(1, level * 1.35 * wobble));
        wave.children[index].style.transform = `scaleY(${scale.toFixed(3)})`;
      }
    };
    tick();
    state.voice.inputTimerId = setInterval(tick, 120);
  }

  function setVoiceInputPartial(text) {
    const value = String(text || '').trim();
    if (value === state.voice.inputPartial) return;
    state.voice.inputPartial = value;
    const preview = $('voiceInputPreview');
    if (!preview) return;
    const show = Boolean(value) && state.voice.inputPhase === 'listening';
    preview.textContent = show ? value : '';
    preview.hidden = !show;
  }

  function setVoiceInputPhaseUi() {
    const phase = state.voice.inputPhase || 'idle';
    const labels = {
      preparing: '正在准备麦克风…',
      listening: '正在聆听，可以说话了',
      transcribing: '正在转写…'
    };
    const panel = $('voiceInputPanel');
    if (panel) {
      panel.hidden = phase === 'idle';
      if (phase !== 'idle') panel.dataset.phase = phase;
      else delete panel.dataset.phase;
    }
    const stateNode = $('voiceInputState');
    if (stateNode && labels[phase]) stateNode.textContent = labels[phase];
    const cancel = $('voiceInputCancel');
    if (cancel) cancel.hidden = !(phase === 'preparing' || phase === 'listening');
    const time = $('voiceInputTime');
    if (time && phase !== 'listening') time.textContent = '';
    const wave = $('voiceInputWave');
    if (wave) {
      ensureVoiceInputWaveBars();
      wave.hidden = phase !== 'listening';
    }
    const preview = $('voiceInputPreview');
    if (preview) {
      const show = phase === 'listening' && Boolean(state.voice.inputPartial);
      preview.textContent = show ? state.voice.inputPartial : '';
      preview.hidden = !show;
    }
    applyVoiceButtonsVisibility();
  }

  // 语音输入流式转写会话：start 打开服务端 StreamStt 会话，录音期间按 seq 并发上传
  // PCM 分块（12 kHz）并回传中间识别文本；停止时把尾部音频并入 stop 请求（省一次 RTT），
  // 任一步失败由调用方回退一次性上传。
  function openVoiceInputStream(language, {onPartial = null} = {}) {
    const session = {sessionId: '', failed: false, closed: false, startPromise: null, uploader: null};
    session.startPromise = apiFetch(`api/execution/voice/stt/start?language=${encodeURIComponent(language || 'zh')}`, {
      method: 'POST',
      headers: authHeaders(),
      body: '{}'
    }).then(async (response) => {
      let data = null;
      try { data = await response.json(); } catch { data = null; }
      if (!response.ok || !data || data.ok === false || !data.sessionId) {
        throw new Error(data?.error || `HTTP ${response.status}`);
      }
      session.sessionId = String(data.sessionId);
      if (session.closed) {
        // 启动期间已被取消：立即丢弃服务端会话，避免占用资源
        const sessionId = session.sessionId;
        session.sessionId = '';
        try {
          apiFetch('api/execution/voice/stt/stop', {method: 'POST', headers: authHeaders(), body: JSON.stringify({sessionId, discard: true})}).catch(() => {});
        } catch { /* ignore */ }
        throw new Error('语音输入已结束');
      }
      return session.sessionId;
    });
    session.startPromise.catch(() => { session.failed = true; });
    session.uploader = createOrderedUploader({
      flushBytes: Math.round((VOICE_INPUT_RATE * 2) / 5),
      maxPacketBytes: VOICE_INPUT_RATE * 2,
      maxQueueBytes: VOICE_INPUT_RATE * 2 * 60,
      maxConcurrency: 3,
      requestTimeoutMs: 8000,
      send: async (index, bytes, signal) => {
        const sessionId = await session.startPromise;
        const response = await fetch(apiPath(`api/execution/voice/stt/audio?sessionId=${encodeURIComponent(sessionId)}&seq=${index}`), {
          method: 'POST',
          headers: {...authHeaders(), 'content-type': 'application/octet-stream'},
          credentials: 'same-origin',
          cache: 'no-store',
          body: bytes,
          ...(signal ? {signal} : {})
        });
        let data = null;
        try { data = await response.json(); } catch { data = null; }
        if (!response.ok || !data || data.ok === false) throw new Error(data?.error || `HTTP ${response.status}`);
        if (!session.closed && typeof data.text === 'string' && data.text && typeof onPartial === 'function') {
          try { onPartial(data.text); } catch { /* ignore callback errors */ }
        }
      },
      onError: () => { session.failed = true; }
    });
    const discardSession = () => {
      if (!session.sessionId) return;
      const sessionId = session.sessionId;
      session.sessionId = '';
      try {
        apiFetch('api/execution/voice/stt/stop', {method: 'POST', headers: authHeaders(), body: JSON.stringify({sessionId, discard: true})}).catch(() => {});
      } catch { /* ignore */ }
    };
    return {
      write(bytes) {
        if (session.closed || session.failed) return;
        session.uploader.push(bytes);
      },
      async finish() {
        if (session.closed) throw new Error('语音输入已结束');
        session.closed = true;
        try {
          const sessionId = await session.startPromise;
          if (session.failed) throw new Error('音频上传失败');
          const body = {sessionId};
          if (session.uploader.pendingBytes > 160 * 1024) {
            // 极端积压（尾部 > 160KB）：先分块冲完队列再 stop
            session.uploader.flush();
            await session.uploader.idle();
            if (session.failed) throw new Error('音频上传失败');
            if (session.uploader.lastSeq >= 0) body.finalSeq = session.uploader.lastSeq;
            session.uploader.close({abort: false});
          } else {
            // 尚未发出的尾部音频并入 stop 请求，与停止信号一趟到达，不再等待在途请求
            let tail = session.uploader.detachPending();
            const lastSeq = session.uploader.lastSeq;
            session.uploader.close({abort: false});
            if (tail.length % 2 !== 0) tail = tail.subarray(0, tail.length - 1);
            if (tail.length) {
              body.seq = lastSeq + 1;
              body.finalSeq = lastSeq + 1;
              body.pcm16 = bytesToBase64(tail);
            } else if (lastSeq >= 0) {
              body.finalSeq = lastSeq;
            }
          }
          const response = await apiFetch('api/execution/voice/stt/stop', {
            method: 'POST',
            headers: authHeaders(),
            body: JSON.stringify(body)
          });
          let data = null;
          try { data = await response.json(); } catch { data = null; }
          if (!response.ok || !data || data.ok === false) throw new Error(data?.error || `HTTP ${response.status}`);
          session.sessionId = '';
          return {text: String(data.text || '')};
        } catch (error) {
          session.uploader.close({abort: true});
          discardSession();
          throw error;
        }
      },
      abort() {
        if (session.closed && !session.sessionId) return;
        session.closed = true;
        session.uploader.close({abort: true});
        if (session.sessionId) discardSession();
      }
    };
  }

  function cancelVoiceInput({silent = false} = {}) {
    const phase = state.voice.inputPhase || 'idle';
    if (phase === 'idle' || phase === 'transcribing') return;
    state.voice.inputSeq = (state.voice.inputSeq || 0) + 1;
    clearTimeout(state.voice.inputMaxTimer);
    state.voice.inputMaxTimer = null;
    stopVoiceInputMeters();
    try { state.voice.capture?.stop?.(); } catch { /* ignore */ }
    state.voice.capture = null;
    try { state.voice.inputStream?.abort?.(); } catch { /* ignore */ }
    state.voice.inputStream = null;
    state.voice.inputChunks = [];
    state.voice.inputPartial = '';
    state.voice.inputRecording = false;
    state.voice.inputBusy = false;
    state.voice.inputPhase = 'idle';
    setVoiceInputPhaseUi();
    if (!silent) setComposerNote('已取消语音输入', 'info');
  }

  async function toggleVoiceInput({hold = false} = {}) {
    const phase = state.voice.inputPhase || 'idle';
    if (phase === 'preparing') { cancelVoiceInput(); return; }
    if (phase === 'listening') { await stopVoiceInput(); return; }
    if (phase === 'transcribing' || state.voice.inputBusy) return;
    if (!state.voiceButtons.input) return;
    if (!voiceSecureContext()) {
      setComposerNote('语音输入需要 HTTPS 或本机地址访问（当前页面无法使用麦克风）', 'error');
      return;
    }
    // 已有缓存状态直接判断；状态未知时后台刷新，不阻塞打开麦克风
    if (state.voiceStatus && !state.voiceStatus.available) {
      setComposerNote(`语音输入不可用：${voiceAvailabilityText(state.voiceStatus)}`, 'error');
      applyVoiceButtonsVisibility();
      return;
    }
    if (!state.voiceStatus) void refreshVoiceStatus();
    if (state.voice.callState !== 'idle') {
      setComposerNote('语音对话进行中，暂不能开始语音输入', 'error');
      return;
    }
    // 在用户手势内同步解锁采集 AudioContext，避免后续 await 后 resume 挂起
    unlockVoiceAudio();
    const seq = (state.voice.inputSeq || 0) + 1;
    state.voice.inputSeq = seq;
    state.voice.inputChunks = [];
    state.voice.inputPartial = '';
    state.voice.inputStream = null;
    state.voice.inputBusy = false;
    state.voice.inputRecording = false;
    state.voice.inputStartedAt = 0;
    state.voice.inputPhase = 'preparing';
    setVoiceInputPhaseUi();
    const prefs = state.voicePrefs || VOICE_PREFS_DEFAULT;
    const language = prefs.language && prefs.language !== 'auto' ? prefs.language : 'zh';
    const onPartial = (text) => {
      if (state.voice.inputSeq !== seq) return;
      if (state.voice.inputPhase !== 'listening') return;
      setVoiceInputPartial(text);
    };
    // 提前建立流式转写会话：与麦克风启动并行，省掉首块音频前的建连延迟
    state.voice.inputStream = openVoiceInputStream(language, {onPartial});
    try {
      const capture = await startVoiceCapture((bytes) => {
        if (state.voice.inputSeq !== seq) return;
        if (state.voice.inputPhase !== 'preparing' && state.voice.inputPhase !== 'listening') return;
        state.voice.inputChunks.push(bytes);
        state.voice.inputStream?.write(bytes);
      }, state.voice.captureContext, {
        rate: VOICE_INPUT_RATE,
        format: 'pcm16',
        onFirstChunk: () => {
          if (state.voice.inputSeq !== seq || state.voice.inputPhase !== 'preparing') return;
          state.voice.inputPhase = 'listening';
          state.voice.inputRecording = true;
          state.voice.inputStartedAt = Date.now();
          if (!state.voice.inputStream) state.voice.inputStream = openVoiceInputStream(language, {onPartial});
          // 录音上限 60 秒（与服务端 VOICE_MAX_PCM_BYTES 对齐），到点自动结束。
          clearTimeout(state.voice.inputMaxTimer);
          state.voice.inputMaxTimer = setTimeout(() => {
            state.voice.inputMaxTimer = null;
            if (state.voice.inputPhase === 'listening') void stopVoiceInput({auto: true});
          }, 60000);
          setVoiceInputPhaseUi();
          startVoiceInputMeters();
        }
      });
      if (state.voice.inputSeq !== seq || state.voice.inputPhase === 'idle') {
        try { capture?.stop?.(); } catch { /* ignore */ }
        return;
      }
      state.voice.capture = capture;
      // 保证麦克风已就绪时即便首帧回调被节流也能进入可说话状态
      if (state.voice.inputPhase === 'preparing') {
        state.voice.inputPhase = 'listening';
        state.voice.inputRecording = true;
        state.voice.inputStartedAt = Date.now();
        if (!state.voice.inputStream) state.voice.inputStream = openVoiceInputStream(language, {onPartial});
        setVoiceInputPhaseUi();
        startVoiceInputMeters();
      }
    } catch (error) {
      if (state.voice.inputSeq !== seq) return;
      try { state.voice.inputStream?.abort?.(); } catch { /* ignore */ }
      state.voice.inputStream = null;
      state.voice.inputChunks = [];
      state.voice.inputPartial = '';
      state.voice.inputPhase = 'idle';
      state.voice.inputRecording = false;
      setVoiceInputPhaseUi();
      setComposerNote(`无法开始录音：${String(error?.message || error)}`, 'error');
    }
  }

  async function stopVoiceInput({auto = false} = {}) {
    const phase = state.voice.inputPhase || 'idle';
    if (phase === 'preparing') { cancelVoiceInput({silent: true}); return; }
    if (phase !== 'listening' || state.voice.inputBusy) return;
    const seq = state.voice.inputSeq;
    state.voice.inputPhase = 'transcribing';
    state.voice.inputBusy = true;
    state.voice.inputRecording = false;
    clearTimeout(state.voice.inputMaxTimer);
    state.voice.inputMaxTimer = null;
    stopVoiceInputMeters();
    try { state.voice.capture?.stop?.(); } catch { /* ignore */ }
    state.voice.capture = null;
    const stream = state.voice.inputStream;
    state.voice.inputStream = null;
    const chunks = state.voice.inputChunks || [];
    state.voice.inputChunks = [];
    // 停止瞬间先把已识别到的中间文本填入输入框（不等云端收尾），最终结果到达后再原位替换
    const partial = String(state.voice.inputPartial || '').trim();
    let insertedPartial = '';
    if (partial) {
      insertedPartial = partial;
      state.voice.inputPartial = '';
      insertComposerText(partial, {focus: false});
    }
    setVoiceInputPhaseUi();
    if (auto) setComposerNote('已到最长录音时长（60 秒），正在转写…', 'info');
    const finish = (text) => {
      if (state.voice.inputSeq !== seq) return;
      state.voice.inputBusy = false;
      state.voice.inputPhase = 'idle';
      state.voice.inputRecording = false;
      state.voice.inputPartial = '';
      setVoiceInputPhaseUi();
      if (text) {
        if (insertedPartial && insertedPartial !== text) {
          if (!replaceComposerText(insertedPartial, text)) insertComposerText(text);
          try { $('composerInput')?.focus(); } catch { /* ignore */ }
        } else if (!insertedPartial) {
          insertComposerText(text);
        }
        setComposerNote('已转写并填入输入框', 'info');
      } else if (insertedPartial) {
        setComposerNote('已转写并填入输入框', 'info');
      } else {
        setComposerNote('没有识别到语音内容', 'info');
      }
    };
    const fail = (error) => {
      if (state.voice.inputSeq !== seq) return;
      if (insertedPartial) removeComposerText(insertedPartial);
      state.voice.inputBusy = false;
      state.voice.inputPhase = 'idle';
      state.voice.inputRecording = false;
      state.voice.inputPartial = '';
      setVoiceInputPhaseUi();
      const reason = String(error?.message || error);
      const friendly = reason === 'Failed to fetch' ? '网络请求失败，请确认执行服务可用' : reason;
      setComposerNote(`语音转写失败：${friendly}`, 'error');
    };
    try {
      let text = '';
      let streamError = null;
      if (stream) {
        try {
          const data = await stream.finish();
          text = String(data?.text || '').trim();
        } catch (error) {
          streamError = error;
        }
      }
      if (!stream || streamError) {
        // 回退：一次性上传整段 PCM（流式转写不可用或失败时）
        let total = 0;
        for (const chunk of chunks) total += chunk.length;
        if (!total) throw new Error('没有录到音频，请重试');
        const pcm = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) { pcm.set(chunk, offset); offset += chunk.length; }
        const response = await apiFetch(`api/execution/voice/stt?language=${encodeURIComponent(state.voicePrefs?.language && state.voicePrefs.language !== 'auto' ? state.voicePrefs.language : 'zh')}`, {
          method: 'POST',
          headers: {...authHeaders(), 'content-type': 'application/octet-stream'},
          body: pcm
        });
        let data = null;
        try { data = await response.json(); } catch { /* handled below */ }
        if (!response.ok || !data || data.ok === false) throw new Error(data?.error || `HTTP ${response.status}`);
        text = String(data?.text || '').trim();
      }
      finish(text);
    } catch (error) {
      fail(error);
    }
  }

  function voiceConversationContext() {
    if (state.pane === 'home' && state.newSessionDraft) {
      return {sessionId: '', title: '', workspace: String(state.newSessionDraft.workspace || '').trim()};
    }
    let id = String(state.activeUiId || state.activeConversationId || state.conversation || '').trim();
    if (state.pendingConversation) id = '';
    const sessionId = /^[A-Za-z0-9_.:-]{1,160}$/.test(id) ? id : '';
    let trace = null;
    if (sessionId) {
      const entry = state.caches.conversations.get(sessionId);
      trace = entry?.trace || null;
    }
    if (!trace && state.data?.trace) trace = state.data.trace;
    const title = String(trace?.conversation?.title || trace?.title || '').trim();
    const workspace = String(trace?.conversation?.workspace || trace?.workspace || trace?.project?.workspace || '').trim();
    return {sessionId, title, workspace};
  }

  function updateVoiceCallModeButton() {
    const button = $('voiceCallMode');
    if (!button) return;
    const full = state.voice.callMode === 'full';
    button.textContent = '';
    button.append(svgIcon(full ? 'collapse' : 'expand'));
    const label = full ? '收起为半屏' : '全屏显示';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.dataset.label = full ? '收起' : '全屏';
  }

  // 全屏（沉浸式，默认）↔ 半屏（输入框上方的语音条）：全屏时把面板挂到 body，
  // 避免被 composer / 工作区层级遮挡；移动端全屏是 overlay 栈条目，系统返回只收起为半屏。
  function setVoiceCallMode(mode) {
    const next = mode === 'half' ? 'half' : 'full';
    const panel = $('voiceCallPanel');
    const dock = $('voiceCallDock');
    if (!panel) return;
    state.voice.callMode = next;
    panel.dataset.mode = next;
    if (next === 'full') {
      if (panel.parentNode !== document.body) document.body.append(panel);
      document.body.classList.add('cx-voice-full');
      if (!panel.hidden && state.voice.callState !== 'idle') {
        trackOverlayOpen('voiceCallFull', () => setVoiceCallMode('half'));
      }
    } else {
      if (dock && panel.parentNode !== dock) dock.append(panel);
      document.body.classList.remove('cx-voice-full');
      trackOverlayClosed('voiceCallFull');
    }
    closeVoiceConfigMenu();
    updateVoiceCallModeButton();
    ensureVoiceWaveBars();
  }

  function showVoiceCallPanel(stateText) {
    const panel = $('voiceCallPanel');
    if (!panel) return;
    panel.hidden = false;
    state.voice.callMode = 'half';
    setVoiceCallMode('full');
    const log = $('voiceCallLog');
    if (log) log.textContent = '';
    const timer = $('voiceCallTime');
    if (timer) timer.textContent = '0:00';
    state.voice.assistantLine = null;
    state.voice.responseComplete = false;
    ensureVoiceWaveBars();
    setVoiceCallActivity('');
    closeVoiceConfigMenu();
    updateVoiceCallState(stateText);
    appendVoiceCallLine('note', '正在连接语音服务…');
  }

  function hideVoiceCallPanel() {
    const panel = $('voiceCallPanel');
    setVoiceCallMode('half');
    if (panel) panel.hidden = true;
    setVoiceCallActivity('');
    closeVoiceConfigMenu();
  }

  function updateVoiceCallState(text) {
    const element = $('voiceCallState');
    if (element) element.textContent = String(text || '');
  }

  function appendVoiceCallLine(role, text) {
    const log = $('voiceCallLog');
    if (!log) return null;
    const line = document.createElement('div');
    line.className = 'cx-voice-call-line';
    line.dataset.role = role;
    line.textContent = text;
    log.append(line);
    log.scrollTop = log.scrollHeight;
    return line;
  }

  function ensureVoicePlayback() {
    if (state.voice.playback) return state.voice.playback;
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (typeof AudioCtor !== 'function') return null;
    const context = new AudioCtor();
    try { context.resume?.(); } catch { /* ignore */ }
    state.voice.playback = {context, nextTime: 0, sources: new Set()};
    return state.voice.playback;
  }

  // 停止已排程的助手音频并清空时间轴（打断 / barge-in / 切音质 / 挂断共用）
  function flushVoicePlayback() {
    const playback = state.voice.playback;
    if (playback) {
      for (const source of [...(playback.sources || [])]) {
        try { source.onended = null; source.stop(); } catch { /* ignore */ }
        try { source.disconnect(); } catch { /* ignore */ }
      }
      playback.sources?.clear?.();
      playback.nextTime = 0;
    }
    if (state.voice.speakingTimer) {
      clearTimeout(state.voice.speakingTimer);
      state.voice.speakingTimer = null;
    }
    if (state.voice.playbackTimer) {
      clearTimeout(state.voice.playbackTimer);
      state.voice.playbackTimer = null;
    }
    state.voice.speakingUntil = 0;
  }

  // 移动端浏览器要求 AudioContext 在用户手势的同步调用里创建/恢复；
  // 点击语音按钮时先解锁采集与播放上下文，再 await 网络请求。
  function unlockVoiceAudio() {
    try { ensureVoicePlayback(); } catch { /* ignore */ }
    try {
      const AudioCtor = window.AudioContext || window.webkitAudioContext;
      if (typeof AudioCtor !== 'function') return;
      const existing = state.voice.captureContext;
      if (!existing || existing.state === 'closed') {
        const context = new AudioCtor();
        try { context.resume?.(); } catch { /* ignore */ }
        state.voice.captureContext = context;
      } else if (existing.state === 'suspended') {
        try { existing.resume?.(); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  function releaseVoiceAudio() {
    flushVoicePlayback();
    try { state.voice.playback?.context?.close?.(); } catch { /* ignore */ }
    state.voice.playback = null;
    try { state.voice.captureContext?.close?.(); } catch { /* ignore */ }
    state.voice.captureContext = null;
  }

  // 助手音频是否仍在播放（含排程缓冲）：为真时暂停上传麦克风，避免外放回声自我打断
  function isVoiceAssistantSpeaking() {
    return (state.voice.speakingUntil || 0) > Date.now() + 60;
  }

  function syncVoiceSpeakingEnd() {
    if ((state.voice.speakingUntil || 0) > Date.now() + 30) return;
    state.voice.speakingUntil = 0;
    if (state.voice.callState === 'idle') return;
    if (state.voice.activity === 'assistant') setVoiceCallActivity('');
    if (state.voice.responseComplete) {
      state.voice.responseComplete = false;
      setVoiceCallStatus(state.voice.muted ? '已静音' : '聆听中');
    }
  }

  function scheduleVoiceSpeakingEnd() {
    if (state.voice.speakingTimer) clearTimeout(state.voice.speakingTimer);
    const remaining = Math.max(0, (state.voice.speakingUntil || 0) - Date.now());
    state.voice.speakingTimer = setTimeout(() => {
      state.voice.speakingTimer = null;
      syncVoiceSpeakingEnd();
    }, remaining + 40);
  }

  function queueVoicePlayback(base64) {
    try {
      const playback = ensureVoicePlayback();
      if (!playback) return;
      const context = playback.context;
      if (context.state === 'suspended') context.resume?.();
      const bytes = decodeBase64Bytes(base64);
      if (!bytes.length) return;
      const usePcm = state.voice.audioFormat === 'pcm';
      const rate = usePcm ? VOICE_PCM_RATE : VOICE_PCMU_RATE;
      let buffer;
      if (usePcm) {
        const sampleCount = Math.floor(bytes.length / 2);
        if (!sampleCount) return;
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        buffer = context.createBuffer(1, sampleCount, rate);
        const channel = buffer.getChannelData(0);
        for (let index = 0; index < sampleCount; index += 1) {
          channel[index] = view.getInt16(index * 2, true) / 32768;
        }
      } else {
        buffer = context.createBuffer(1, bytes.length, rate);
        const channel = buffer.getChannelData(0);
        for (let index = 0; index < bytes.length; index += 1) {
          channel[index] = ULAW_DECODE_TABLE[bytes[index]];
        }
      }
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      const now = context.currentTime;
      if (!playback.sources.size || playback.nextTime < now + 0.02) {
        // 新回复或欠载后重新起播：预留抖动缓冲，吸收网络抖动造成的断续
        playback.nextTime = now + VOICE_PLAYBACK_LEAD;
      }
      source.start(playback.nextTime);
      playback.nextTime += buffer.duration;
      playback.sources.add(source);
      source.onended = () => {
        playback.sources.delete(source);
        try { source.disconnect(); } catch { /* ignore */ }
        syncVoiceSpeakingEnd();
      };
      const remainingMs = Math.max(0, (playback.nextTime - now) * 1000);
      state.voice.speakingUntil = Math.max(state.voice.speakingUntil || 0, Date.now() + remainingMs);
      state.voice.responseComplete = false;
      scheduleVoiceSpeakingEnd();
    } catch { /* ignore playback errors */ }
  }

  function setVoiceCallStatus(text) {
    if (state.voice.callState === 'idle') return;
    updateVoiceCallState(text);
  }

  function setVoiceCallActivity(activity) {
    state.voice.activity = activity || '';
    const panel = $('voiceCallPanel');
    if (!panel) return;
    if (activity) panel.dataset.activity = activity;
    else delete panel.dataset.activity;
    const hint = panel.querySelector('.cx-voice-call-hint');
    if (hint) hint.textContent = activity === 'assistant' ? '点击波形可打断' : '';
  }

  function recordVoiceTranscriptMessage(role, text) {
    const value = String(text || '').trim();
    if (!value) return;
    const transcript = state.voice.transcript;
    const last = transcript[transcript.length - 1];
    if (last && last.role === role && last.text === value) return;
    transcript.push({role, text: value, at: Date.now()});
    refreshOpenVoiceRecord();
  }

  function handleVoiceCallEvent(event) {
    if (!event || typeof event !== 'object') return;
    if (event.type === 'state' && event.state === 'closed') {
      if (state.voice.callState !== 'idle') {
        appendVoiceCallLine('note', event.reason === 'remote-close' ? '语音连接已断开' : '语音对话已结束');
        cleanupVoiceCall({remote: true});
      }
      return;
    }
    if (event.type === 'state' && event.state === 'configured') {
      if (event.audioFormat === 'pcm' || event.audioFormat === 'pcmu') {
        state.voice.audioFormat = event.audioFormat;
        state.voice.audioRate = event.audioFormat === 'pcm' ? VOICE_PCM_RATE : VOICE_PCMU_RATE;
      }
      return;
    }
    if (event.type === 'response-cancelled') {
      flushVoicePlayback();
      state.voice.responseComplete = false;
      setVoiceCallActivity('');
      setVoiceCallStatus(state.voice.muted ? '已静音' : '聆听中');
      return;
    }
    if (event.type === 'speech-started') {
      // 用户开口打断：清掉尚未播完的旧回复音频，避免与新回复混叠
      if (state.voice.playback?.sources?.size || state.voice.speakingUntil > Date.now()) {
        flushVoicePlayback();
        state.voice.responseComplete = false;
      }
      setVoiceCallActivity('user');
      setVoiceCallStatus(state.voice.muted ? '已静音' : '聆听中');
      return;
    }
    if (event.type === 'speech-stopped') {
      setVoiceCallActivity('');
      setVoiceCallStatus('思考中…');
      return;
    }
    if (event.type === 'user-transcript') {
      if (event.final && event.text) {
        appendVoiceCallLine('user', `你：${event.text}`);
        recordVoiceTranscriptMessage('user', event.text);
        setVoiceCallActivity('');
        setVoiceCallStatus('思考中…');
      }
      return;
    }
    if (event.type === 'assistant-transcript') {
      const log = $('voiceCallLog');
      if (event.final) {
        const line = state.voice.assistantLine;
        const text = String(event.transcript || state.voice.assistantDraft || '');
        if (line && line.isConnected) {
          line.textContent = `助手：${text}`;
          state.voice.assistantLine = null;
        } else if (text) {
          appendVoiceCallLine('assistant', `助手：${text}`);
        }
        state.voice.assistantDraft = '';
        recordVoiceTranscriptMessage('assistant', text);
        return;
      }
      if (!event.delta) return;
      state.voice.assistantDraft += event.delta;
      setVoiceCallActivity('assistant');
      setVoiceCallStatus('说话中…');
      if (!state.voice.assistantLine || !state.voice.assistantLine.isConnected) {
        state.voice.assistantLine = appendVoiceCallLine('assistant', '助手：');
      }
      state.voice.assistantLine.textContent += event.delta;
      if (log) log.scrollTop = log.scrollHeight;
      return;
    }
    if (event.type === 'audio' && typeof event.delta === 'string') {
      queueVoicePlayback(event.delta);
      setVoiceCallActivity('assistant');
      setVoiceCallStatus('说话中…');
      return;
    }
    if (event.type === 'response-done') {
      if (state.voice.assistantDraft) {
        recordVoiceTranscriptMessage('assistant', state.voice.assistantDraft);
        state.voice.assistantDraft = '';
      }
      state.voice.responseComplete = true;
      if (state.voice.speakingUntil > Date.now() + 30) {
        // 音频仍在播放：等实际播完再切回「聆听中」（xAI 可能提前把整段音频推完）
        scheduleVoiceSpeakingEnd();
        return;
      }
      state.voice.responseComplete = false;
      setVoiceCallActivity('');
      setVoiceCallStatus(state.voice.muted ? '已静音' : '聆听中');
      return;
    }
    if (event.type === 'tool') {
      const labels = {
        send_task: '发送任务',
        recall_text_messages: '读取聊天记录',
        search_conversations: '搜索历史会话',
        peek_changes: '查看未提交变更',
        peek_runs: '查看命令与 CI',
        peek_agents: '查看协作代理',
        stay_silent: '保持安静',
        end_the_call: '挂断通话'
      };
      appendVoiceCallLine('note', `工具：${labels[event.name] || event.name || 'tool'}`);
      return;
    }
    if (event.type === 'task-sent') {
      appendVoiceCallLine('note', `已发送任务：${event.request || ''}`);
      return;
    }
    if (event.type === 'error') {
      appendVoiceCallLine('error', `语音服务：${event.message || event.code || '错误'}`);
      setVoiceCallActivity('');
      return;
    }
  }

  async function connectVoiceCallEvents(callId) {
    const controller = new AbortController();
    state.voice.callAbort = controller;
    const response = await fetch(apiPath(`api/execution/voice/call/events?callId=${encodeURIComponent(callId)}`), {
      method: 'GET',
      headers: {[TOKEN_HEADER]: TOKEN, accept: 'text/event-stream'},
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal
    });
    if (!response.ok || !response.body || typeof response.body.getReader !== 'function') {
      throw new Error(`语音事件流连接失败（HTTP ${response.status}）`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    (async () => {
      try {
        for (;;) {
          const {value, done} = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, {stream: true});
          let separator = buffer.indexOf('\n\n');
          while (separator !== -1) {
            const block = buffer.slice(0, separator);
            buffer = buffer.slice(separator + 2);
            const payload = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('');
            if (payload) {
              try { handleVoiceCallEvent(JSON.parse(payload)); } catch { /* ignore malformed event */ }
            }
            separator = buffer.indexOf('\n\n');
          }
        }
      } catch (error) {
        if (error?.name !== 'AbortError' && state.voice.callState !== 'idle' && state.voice.callId === callId) {
          appendVoiceCallLine('error', `语音事件流中断：${String(error?.message || error)}`);
        }
      }
    })();
  }

  // 语音上传：有序流水线分块 POST（最多 3 个并发在途、按 RTT 自适应批大小，服务端按 seq 重排）。
  // 助手说话期间丢弃麦克风音频（半双工，点波形可打断）。
  function startCallAudio(callId) {
    const format = state.voice.audioFormat === 'pcm' ? 'pcm' : 'pcmu';
    const bytesPerSecond = format === 'pcm' ? VOICE_PCM_RATE * 2 : VOICE_PCMU_RATE;
    let dropWarned = false;
    let errorCount = 0;
    const uploader = createOrderedUploader({
      flushBytes: Math.round(bytesPerSecond / 10),
      maxPacketBytes: Math.min(180 * 1024, Math.round(bytesPerSecond * 2)),
      maxQueueBytes: bytesPerSecond * 30,
      maxConcurrency: 3,
      requestTimeoutMs: 10000,
      send: async (index, bytes, signal) => {
        const response = await fetch(apiPath('api/execution/voice/call/audio'), {
          method: 'POST',
          headers: {...authHeaders(), 'content-type': 'application/json'},
          credentials: 'same-origin',
          cache: 'no-store',
          body: JSON.stringify({callId, seq: index, pcm16: bytesToBase64(bytes)}),
          ...(signal ? {signal} : {})
        });
        let data = null;
        try { data = await response.json(); } catch { data = null; }
        if (!response.ok || !data || data.ok === false) throw new Error(data?.error || `HTTP ${response.status}`);
        state.voice.uploadFailures = 0;
      },
      onError: (error, streak) => {
        errorCount += 1;
        state.voice.uploadFailures = errorCount;
        if (streak === 1 || errorCount === 4) appendVoiceCallLine('error', `音频上传失败：${String(error?.message || error)}`);
      },
      onDrop: () => {
        if (dropWarned) return;
        dropWarned = true;
        appendVoiceCallLine('error', '音频上传积压，已丢弃较早的一段语音');
      }
    });
    state.voice.pcmQueue = null;
    state.voice.pcmQueueBytes = 0;
    return {
      push(bytes) {
        if (!bytes || !bytes.length) return;
        if (state.voice.callState !== 'live') return;
        if (state.voice.muted || isVoiceAssistantSpeaking()) {
          uploader.discardPending();
          return;
        }
        uploader.push(bytes);
      },
      close() {
        uploader.close({abort: true});
      }
    };
  }

  async function toggleVoiceChat() {
    if (state.voice.callState !== 'idle') {
      stopVoiceCall('user');
      return;
    }
    if (!state.voiceButtons.chat) return;
    if (state.pane === 'home' && !String(state.newSessionDraft?.workspace || '').trim()) {
      setComposerNote('请先选择工作目录', 'error');
      return;
    }
    if (!voiceSecureContext()) {
      setComposerNote('语音对话需要 HTTPS 或本机地址访问（当前页面无法使用麦克风）', 'error');
      return;
    }
    if (state.voice.inputPhase === 'preparing' || state.voice.inputPhase === 'listening' || state.voice.inputRecording) {
      setComposerNote('语音输入进行中，请先结束录音', 'error');
      return;
    }
    // 已有缓存状态直接判断；状态未知时后台刷新，不再阻塞建连（公网隧道下省掉一次整 RTT）
    const status = state.voiceStatus;
    if (status && (!status.available || status.voiceChat === false)) {
      setComposerNote(`语音对话不可用：${voiceAvailabilityText(status)}`, 'error');
      applyVoiceButtonsVisibility();
      return;
    }
    if (!status) void refreshVoiceStatus();
    // 移动端浏览器要求 AudioContext 在用户手势的同步调用里解锁，必须放在 await 之前
    unlockVoiceAudio();
    await startVoiceCall();
  }

  async function startVoiceCall() {
    const context = voiceConversationContext();
    const prefs = state.voicePrefs || VOICE_PREFS_DEFAULT;
    const format = prefs.audioFormat === 'pcm' ? 'pcm' : 'pcmu';
    const button = $('composerVoiceChat');
    state.voice.callState = 'connecting';
    state.voice.audioFormat = format;
    state.voice.audioRate = format === 'pcm' ? VOICE_PCM_RATE : VOICE_PCMU_RATE;
    state.voice.responseComplete = false;
    button?.classList.add('is-calling');
    showVoiceCallPanel('连接中…');
    applyVoiceButtonsVisibility();
    // 采集与建连并行：点击后立即打开麦克风，连接完成前的 PCM 先缓冲再送入上传通道
    const earlyChunks = [];
    let earlyBytes = 0;
    let capture = null;
    let captureError = null;
    const capturePromise = startVoiceCapture((bytes) => {
      const push = state.voice.pushAudio;
      if (state.voice.callState === 'live' && push) { push(bytes); return; }
      if (state.voice.callState !== 'connecting') return;
      earlyChunks.push(bytes);
      earlyBytes += bytes.length;
      const cap = (format === 'pcm' ? VOICE_PCM_RATE * 2 : VOICE_PCMU_RATE) * 10;
      while (earlyBytes > cap && earlyChunks.length) {
        const dropped = earlyChunks.shift();
        earlyBytes -= dropped.length;
      }
    }, state.voice.captureContext, {
      rate: state.voice.audioRate,
      format: format === 'pcm' ? 'pcm16' : 'pcmu'
    }).then((result) => { capture = result; return result; }).catch((error) => { captureError = error; return null; });
    try {
      const data = await apiJson('api/execution/voice/call/start', {
        method: 'POST',
        body: {
          sessionId: context.sessionId,
          language: prefs.language || 'auto',
          speed: prefs.speed,
          voiceId: prefs.voiceId || 'ara',
          audioFormat: format,
          title: context.title,
          workspace: context.workspace
        }
      });
      state.voice.callId = String(data.callId || '');
      state.voice.callState = 'live';
      state.voice.audioFormat = data.audioFormat === 'pcm' || data.audioFormat === 'pcmu' ? data.audioFormat : format;
      state.voice.audioRate = state.voice.audioFormat === 'pcm' ? VOICE_PCM_RATE : VOICE_PCMU_RATE;
      state.voice.muted = false;
      state.voice.callStartedAt = Date.now();
      state.voice.recordId = `vc-${state.voice.callStartedAt}`;
      state.voice.callTitle = String(context.title || '');
      state.voice.callSessionId = String(context.sessionId || '');
      state.voice.callWorkspace = String(context.workspace || '');
      state.voice.transcript = [];
      state.voice.assistantDraft = '';
      state.voice.level = 0;
      state.voice.speakingUntil = 0;
      state.voice.responseComplete = false;
      updateVoiceCallState('聆听中');
      appendVoiceCallLine('note', '已连接，可以直接说话');
      startVoiceCallTimer();
      startVoiceWaveLoop();
      const callId = state.voice.callId;
      void connectVoiceCallEvents(callId).catch((error) => {
        if (error?.name === 'AbortError' || state.voice.callId !== callId) return;
        appendVoiceCallLine('error', `语音事件流连接失败：${String(error?.message || error)}`);
      });
      const uploader = startCallAudio(state.voice.callId);
      state.voice.uploadStream = uploader;
      state.voice.pushAudio = (bytes) => uploader.push(bytes);
      if (earlyChunks.length) {
        for (const chunk of earlyChunks) uploader.push(chunk);
        earlyChunks.length = 0;
      }
      const captureResult = await capturePromise;
      if (captureError || !captureResult) throw captureError || new Error('无法开启麦克风');
      if (state.voice.callState !== 'live' || state.voice.callId !== callId) {
        try { captureResult.stop?.(); } catch { /* ignore */ }
        return;
      }
      state.voice.capture = captureResult;
      applyVoiceButtonsVisibility();
    } catch (error) {
      try { capture?.stop?.(); } catch { /* ignore */ }
      void capturePromise.then((late) => { try { late?.stop?.(); } catch { /* ignore */ } });
      cleanupVoiceCall({remote: false});
      setComposerNote(`语音对话连接失败：${String(error?.message || error)}`, 'error');
    }
  }

  function cleanupVoiceCall({remote = false} = {}) {
    try { saveVoiceRecord(); } catch { /* ignore record errors */ }
    try { state.voice.callAbort?.abort?.(); } catch { /* ignore */ }
    state.voice.callAbort = null;
    try { state.voice.uploadStream?.close?.(); } catch { /* ignore */ }
    state.voice.uploadStream = null;
    if (state.voice.uploadTimer) {
      clearInterval(state.voice.uploadTimer);
      state.voice.uploadTimer = null;
    }
    if (state.voice.timerId) {
      clearInterval(state.voice.timerId);
      state.voice.timerId = null;
    }
    if (state.voice.waveTimerId) {
      clearInterval(state.voice.waveTimerId);
      state.voice.waveTimerId = null;
    }
    state.voice.pcmQueue = null;
    state.voice.pcmQueueBytes = 0;
    state.voice.pushAudio = null;
    try { state.voice.capture?.stop?.(); } catch { /* ignore */ }
    state.voice.capture = null;
    releaseVoiceAudio();
    state.voice.callId = '';
    state.voice.callState = 'idle';
    state.voice.muted = false;
    state.voice.assistantLine = null;
    state.voice.callStartedAt = 0;
    state.voice.level = 0;
    state.voice.speakingUntil = 0;
    state.voice.responseComplete = false;
    state.voice.transcript = [];
    state.voice.assistantDraft = '';
    state.voice.recordId = '';
    state.voice.callTitle = '';
    state.voice.callSessionId = '';
    state.voice.callWorkspace = '';
    setVoiceCallActivity('');
    closeVoiceConfigMenu();
    $('composerVoiceChat')?.classList.remove('is-calling');
    const mute = $('voiceCallMute');
    if (mute) {
      mute.setAttribute('aria-pressed', 'false');
      mute.classList.remove('is-muted');
      mute.title = '静音';
      mute.setAttribute('aria-label', '静音');
    }
    if (remote) {
      updateVoiceCallState('已断开');
      setTimeout(() => { if (state.voice.callState === 'idle') hideVoiceCallPanel(); }, 1500);
    } else {
      hideVoiceCallPanel();
    }
    refreshOpenVoiceRecord();
    applyVoiceButtonsVisibility();
  }

  function stopVoiceCall() {
    const callId = state.voice.callId;
    if (callId) {
      try { apiJson('api/execution/voice/call/stop', {method: 'POST', body: {callId}}).catch(() => {}); } catch { /* ignore */ }
    }
    cleanupVoiceCall({remote: false});
  }

  function cancelVoiceResponse() {
    const callId = state.voice.callId;
    if (!callId) return;
    try { apiJson('api/execution/voice/call/cancel-response', {method: 'POST', body: {callId}}).catch(() => {}); } catch { /* ignore */ }
    flushVoicePlayback();
    state.voice.responseComplete = false;
    setVoiceCallActivity('');
    if (state.voice.callState === 'live') setVoiceCallStatus(state.voice.muted ? '已静音' : '聆听中');
    appendVoiceCallLine('note', '已打断');
  }

  // 点击波形打断（半双工期间想插话时使用）
  function interruptVoiceCall() {
    if (state.voice.callState === 'idle') return;
    if (!isVoiceAssistantSpeaking() && state.voice.activity !== 'assistant') return;
    cancelVoiceResponse();
  }

  function toggleVoiceCallMute() {
    if (state.voice.callState === 'idle') return;
    state.voice.muted = !state.voice.muted;
    const button = $('voiceCallMute');
    if (button) {
      button.setAttribute('aria-pressed', state.voice.muted ? 'true' : 'false');
      button.classList.toggle('is-muted', state.voice.muted);
      const label = state.voice.muted ? '取消静音' : '静音';
      button.title = label;
      button.setAttribute('aria-label', label);
    }
    if (state.voice.muted) updateVoiceCallState('已静音');
    else updateVoiceCallState(isVoiceAssistantSpeaking() ? '说话中…' : '聆听中');
  }

  // ---------- 语音配置 / 记录 / 波形（对齐 Grok Build 语音功能） ----------
  function loadVoicePrefs() {
    let raw = null;
    try { raw = JSON.parse(localStorage.getItem(VOICE_PREFS_STORAGE) || 'null'); } catch { raw = null; }
    const stored = raw && typeof raw === 'object' ? raw : {};
    const voiceId = VOICE_VOICE_OPTIONS.some((item) => item.id === stored.voiceId) ? stored.voiceId : VOICE_PREFS_DEFAULT.voiceId;
    const speed = VOICE_SPEED_OPTIONS.some((item) => Number(item.value) === Number(stored.speed)) ? Number(stored.speed) : VOICE_PREFS_DEFAULT.speed;
    const language = VOICE_LANGUAGE_OPTIONS.some((item) => item.id === stored.language) ? stored.language : VOICE_PREFS_DEFAULT.language;
    const audioFormat = VOICE_AUDIO_FORMAT_OPTIONS.some((item) => item.id === stored.audioFormat) ? stored.audioFormat : VOICE_PREFS_DEFAULT.audioFormat;
    const microphone = typeof stored.microphone === 'string' ? stored.microphone : '';
    return {voiceId, speed, language, microphone, audioFormat};
  }

  function saveVoicePrefs() {
    try { localStorage.setItem(VOICE_PREFS_STORAGE, JSON.stringify(state.voicePrefs)); } catch { /* ignore */ }
  }

  function formatVoiceDuration(ms) {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  }

  function formatVoiceStamp(ms) {
    const value = Number(ms) || 0;
    if (!value) return '';
    const date = new Date(value);
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function startVoiceCallTimer() {
    if (state.voice.timerId) clearInterval(state.voice.timerId);
    const tick = () => {
      const node = $('voiceCallTime');
      if (!node) return;
      if (!state.voice.callStartedAt) { node.textContent = '0:00'; return; }
      node.textContent = formatVoiceDuration(Date.now() - state.voice.callStartedAt);
    };
    tick();
    state.voice.timerId = setInterval(tick, 1000);
  }

  function ensureVoiceWaveBars() {
    const wave = $('voiceCallWave');
    if (!wave) return;
    if (wave.children.length === VOICE_WAVE_BARS) return;
    wave.textContent = '';
    for (let i = 0; i < VOICE_WAVE_BARS; i += 1) wave.append(el('span'));
  }

  function startVoiceWaveLoop() {
    if (state.voice.waveTimerId) clearInterval(state.voice.waveTimerId);
    const update = () => {
      const wave = $('voiceCallWave');
      if (!wave) return;
      if (state.voice.callState === 'idle') return;
      const bars = wave.children;
      const now = Date.now();
      const speaking = state.voice.speakingUntil > now;
      const userActive = state.voice.activity === 'user' && !state.voice.muted;
      const level = userActive ? Math.max(0.06, state.voice.level || 0) : (speaking ? 0.55 : 0.07);
      for (let i = 0; i < bars.length; i += 1) {
        const phase = Math.abs(Math.sin(now / 130 + i * 0.62));
        const wobble = 0.55 + 0.45 * phase;
        let scale = level * wobble;
        if (speaking && !userActive) scale = (0.35 + 0.5 * phase) * 0.9 + 0.1 * Math.abs(Math.sin(now / 61 + i * 1.3));
        if (state.voice.muted && !speaking) scale = 0.06;
        bars[i].style.transform = `scaleY(${Math.max(0.06, Math.min(1, scale)).toFixed(3)})`;
      }
    };
    update();
    state.voice.waveTimerId = setInterval(update, 110);
  }

  function voiceRecordSummary(record) {
    const firstUser = (record.messages || []).find((item) => item.role === 'user');
    const firstAssistant = (record.messages || []).find((item) => item.role === 'assistant');
    const base = String(firstUser?.text || firstAssistant?.text || record.title || '语音对话').trim();
    return base.length > 60 ? `${base.slice(0, 60)}…` : base;
  }

  function loadVoiceRecords() {
    try {
      const parsed = JSON.parse(localStorage.getItem(VOICE_RECORDS_STORAGE) || '[]');
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((item) => item && Array.isArray(item.messages)).slice(0, VOICE_RECORDS_LIMIT);
    } catch { return []; }
  }

  function saveVoiceRecord() {
    const voice = state.voice;
    const messages = (voice.transcript || []).filter((item) => item && String(item.text || '').trim());
    if (!messages.length) return null;
    const startedAt = Number(voice.callStartedAt) || Date.now();
    const endedAt = Date.now();
    const record = {
      id: voice.recordId || `vc-${startedAt}`,
      startedAt,
      endedAt,
      durationMs: Math.max(0, endedAt - startedAt),
      title: String(voice.callTitle || ''),
      sessionId: String(voice.callSessionId || ''),
      messages: messages.map((item) => ({role: item.role === 'user' ? 'user' : 'assistant', text: String(item.text || '').trim(), at: Number(item.at) || 0}))
    };
    const existing = loadVoiceRecords().filter((item) => item.id !== record.id);
    existing.unshift(record);
    try { localStorage.setItem(VOICE_RECORDS_STORAGE, JSON.stringify(existing.slice(0, VOICE_RECORDS_LIMIT))); } catch { /* ignore */ }
    return record;
  }

  function currentVoiceRecord() {
    if (state.voice.callState === 'idle') return null;
    const startedAt = Number(state.voice.callStartedAt) || Date.now();
    return {
      id: state.voice.recordId || `vc-${startedAt}`,
      startedAt,
      endedAt: 0,
      durationMs: Math.max(0, Date.now() - startedAt),
      title: String(state.voice.callTitle || ''),
      sessionId: String(state.voice.callSessionId || ''),
      live: true,
      messages: (state.voice.transcript || []).map((item) => ({...item}))
    };
  }

  function renderVoiceRecordMessages(record) {
    const container = $('voiceRecordMessages');
    if (!container) return;
    container.textContent = '';
    const messages = (record?.messages || []).filter((item) => String(item?.text || '').trim());
    if (!messages.length) {
      container.append(el('div', 'cx-voice-records-empty', '暂无对话内容'));
      return;
    }
    for (const message of messages) {
      const bubble = el('div', 'cx-voice-msg', String(message.text || ''));
      bubble.dataset.role = message.role === 'user' ? 'user' : 'assistant';
      container.append(bubble);
    }
    container.scrollTop = container.scrollHeight;
  }

  function showVoiceRecordDetail(record) {
    const modal = $('voiceRecordsModal');
    if (!modal) return;
    const list = $('voiceRecordsList');
    const detail = $('voiceRecordDetail');
    const back = $('voiceRecordBack');
    const title = $('voiceRecordsTitle');
    const meta = $('voiceRecordMeta');
    if (list) list.hidden = true;
    if (detail) detail.hidden = false;
    if (back) back.hidden = false;
    if (title) title.textContent = '语音对话';
    const live = Boolean(record?.live);
    const duration = live ? Math.max(0, Date.now() - (Number(record.startedAt) || Date.now())) : (Number(record.durationMs) || 0);
    if (meta) meta.textContent = `${formatVoiceStamp(record?.startedAt)} · ${formatVoiceDuration(duration)}${live ? ' · 进行中' : ''}`;
    renderVoiceRecordMessages(record);
    state.voice.recordView = live ? 'live' : String(record?.id || '');
    state.voice.recordModalOpen = true;
  }

  function showVoiceRecordsList() {
    const modal = $('voiceRecordsModal');
    if (!modal) return;
    const list = $('voiceRecordsList');
    const detail = $('voiceRecordDetail');
    const back = $('voiceRecordBack');
    const title = $('voiceRecordsTitle');
    if (list) list.hidden = false;
    if (detail) detail.hidden = true;
    if (back) back.hidden = true;
    if (title) title.textContent = '语音记录';
    state.voice.recordView = '';
    if (!list) return;
    list.textContent = '';
    const records = loadVoiceRecords();
    const live = currentVoiceRecord();
    const liveHasMessages = Boolean(live && live.messages.some((item) => String(item.text || '').trim()));
    if (!records.length && !liveHasMessages) {
      list.append(el('div', 'cx-voice-records-empty', '还没有语音对话记录'));
      return;
    }
    const addRow = (record, isLive = false) => {
      const row = el('button', 'cx-voice-record-row');
      row.type = 'button';
      const main = el('span', 'cx-voice-record-row-main');
      main.append(el('span', 'cx-voice-record-row-title', voiceRecordSummary(record)));
      const duration = isLive ? Math.max(0, Date.now() - (Number(record.startedAt) || Date.now())) : (Number(record.durationMs) || 0);
      main.append(el('span', 'cx-voice-record-row-meta', `${formatVoiceStamp(record.startedAt)} · ${formatVoiceDuration(duration)}${isLive ? ' · 进行中' : ''} · ${Math.max(1, (record.messages || []).length)} 句`));
      row.append(main, el('span', 'cx-voice-record-row-chevron', '›'));
      row.addEventListener('click', () => showVoiceRecordDetail(record));
      list.append(row);
    };
    if (liveHasMessages) addRow(live, true);
    for (const record of records) addRow(record, false);
  }

  function refreshOpenVoiceRecord() {
    const modal = $('voiceRecordsModal');
    if (!modal || modal.hidden) return;
    if (state.voice.recordView !== 'live') return;
    const live = currentVoiceRecord();
    if (!live) { showVoiceRecordsList(); return; }
    const meta = $('voiceRecordMeta');
    if (meta) meta.textContent = `${formatVoiceStamp(live.startedAt)} · ${formatVoiceDuration(Date.now() - live.startedAt)} · 进行中`;
    renderVoiceRecordMessages(live);
  }

  function openVoiceRecords() {
    const modal = $('voiceRecordsModal');
    if (!modal) return;
    closeSelectPicker();
    modal.hidden = false;
    void modal.offsetWidth;
    trackOverlayOpen('voiceRecordsModal', closeVoiceRecords);
    state.voice.recordModalOpen = true;
    const live = currentVoiceRecord();
    if (live && live.messages.some((item) => String(item.text || '').trim())) {
      showVoiceRecordDetail(live);
    } else {
      showVoiceRecordsList();
    }
  }

  function closeVoiceRecords() {
    const modal = $('voiceRecordsModal');
    state.voice.recordModalOpen = false;
    state.voice.recordView = '';
    if (!modal || modal.hidden) {
      trackOverlayClosed('voiceRecordsModal');
      return;
    }
    modal.hidden = true;
    trackOverlayClosed('voiceRecordsModal');
  }

  // ---------- 语音配置菜单（Voice / Speed / Language / Microphone） ----------
  function refreshVoiceConfigMenu() {
    const prefs = state.voicePrefs || VOICE_PREFS_DEFAULT;
    const voice = VOICE_VOICE_OPTIONS.find((item) => item.id === prefs.voiceId) || VOICE_VOICE_OPTIONS[0];
    const speed = VOICE_SPEED_OPTIONS.find((item) => Number(item.value) === Number(prefs.speed)) || VOICE_SPEED_OPTIONS[1];
    const quality = VOICE_AUDIO_FORMAT_OPTIONS.find((item) => item.id === prefs.audioFormat) || VOICE_AUDIO_FORMAT_OPTIONS[0];
    const language = VOICE_LANGUAGE_OPTIONS.find((item) => item.id === prefs.language) || VOICE_LANGUAGE_OPTIONS[0];
    const setText = (id, text) => { const node = $(id); if (node) node.textContent = text; };
    setText('voiceConfigVoiceValue', voice?.label || 'Ara');
    setText('voiceConfigSpeedValue', speed?.label || '1x');
    setText('voiceConfigQualityValue', quality?.label || 'Standard 8k');
    setText('voiceConfigLanguageValue', language?.label || 'Auto-detect');
    setText('voiceConfigMicrophoneValue', prefs.microphone ? (state.voice.micLabels?.[prefs.microphone] || '已选择麦克风') : 'System Default');
  }

  // 配置菜单锚定设置按钮：fixed 浮层 + 自动选择向上/向下，并限制在视口内（复用输入框浮层逻辑的缩放换算）
  function positionVoiceConfigMenu() {
    const menu = $('voiceConfigMenu');
    const anchor = $('voiceCallSettings');
    if (!menu || menu.hidden || !anchor) return;
    positionFloatingMenu(menu, anchor);
    const z = displayTotalZoom();
    const viewWidth = Math.max(240, window.innerWidth / z);
    const width = Math.min(280, viewWidth - 16);
    const rect = anchor.getBoundingClientRect();
    const anchorRight = rect.right / z;
    const left = Math.max(8, Math.min(anchorRight - width, viewWidth - width - 8));
    menu.style.width = `${Math.round(width)}px`;
    menu.style.left = `${Math.round(left)}px`;
  }

  function closeVoiceConfigMenu() {
    const menu = $('voiceConfigMenu');
    if (menu) menu.hidden = true;
    const root = $('voiceConfigRoot');
    if (root) root.hidden = false;
    const options = $('voiceConfigOptions');
    if (options) options.hidden = true;
  }

  function openVoiceConfigMenu() {
    refreshVoiceConfigMenu();
    const menu = $('voiceConfigMenu');
    if (menu) menu.hidden = false;
    const root = $('voiceConfigRoot');
    if (root) root.hidden = false;
    const options = $('voiceConfigOptions');
    if (options) options.hidden = true;
    positionVoiceConfigMenu();
  }

  async function listVoiceMicrophones() {
    try {
      const media = navigator.mediaDevices;
      if (!media || typeof media.enumerateDevices !== 'function') return [];
      const devices = await media.enumerateDevices();
      const labels = {};
      const microphones = [];
      let index = 0;
      for (const device of devices) {
        if (!device || device.kind !== 'audioinput') continue;
        index += 1;
        const id = String(device.deviceId || '');
        const label = String(device.label || `麦克风 ${index}`);
        if (id) labels[id] = label;
        microphones.push({id, label});
      }
      state.voice.micLabels = labels;
      return microphones.filter((item) => item.id);
    } catch { return []; }
  }

  async function showVoiceConfigOptions(kind) {
    const root = $('voiceConfigRoot');
    const options = $('voiceConfigOptions');
    if (!root || !options) return;
    root.hidden = true;
    options.hidden = false;
    options.textContent = '';
    const titles = {voice: 'Voice', speed: 'Speed', quality: 'Quality', language: 'Language', microphone: 'Microphone'};
    const back = el('button', 'cx-voice-config-back', '‹ 返回');
    back.type = 'button';
    back.addEventListener('click', () => {
      options.hidden = true;
      root.hidden = false;
    });
    options.append(back, el('div', 'cx-voice-config-title', titles[kind] || kind));
    let items = [];
    if (kind === 'voice') items = VOICE_VOICE_OPTIONS.map((item) => ({id: item.id, label: item.label}));
    else if (kind === 'speed') items = VOICE_SPEED_OPTIONS.map((item) => ({id: String(item.value), label: item.label}));
    else if (kind === 'quality') items = VOICE_AUDIO_FORMAT_OPTIONS.map((item) => ({id: item.id, label: item.label}));
    else if (kind === 'language') items = VOICE_LANGUAGE_OPTIONS.map((item) => ({id: item.id, label: item.label}));
    else if (kind === 'microphone') {
      const loading = el('div', 'cx-voice-config-title', '正在读取麦克风…');
      options.append(loading);
      const microphones = await listVoiceMicrophones();
      loading.remove();
      items = [{id: '', label: 'System Default'}, ...microphones];
    }
    const prefs = state.voicePrefs || VOICE_PREFS_DEFAULT;
    const current = kind === 'voice' ? prefs.voiceId
      : kind === 'speed' ? String(prefs.speed)
        : kind === 'quality' ? (prefs.audioFormat || VOICE_PREFS_DEFAULT.audioFormat)
          : kind === 'language' ? prefs.language
            : String(prefs.microphone || '');
    const wrap = el('div', 'cx-voice-config-options');
    for (const item of items) {
      const button = el('button', 'cx-voice-config-option');
      button.type = 'button';
      button.dataset.selected = item.id === current ? '1' : '0';
      button.append(el('span', '', item.label), el('span', 'cx-voice-config-option-check', item.id === current ? '✓' : ''));
      button.addEventListener('click', () => applyVoicePref(kind, item.id, options, root));
      wrap.append(button);
    }
    options.append(wrap);
  }

  function applyVoicePref(kind, value, options = null, root = null) {
    const prefs = state.voicePrefs || (state.voicePrefs = {...VOICE_PREFS_DEFAULT});
    if (kind === 'voice') prefs.voiceId = VOICE_VOICE_OPTIONS.some((item) => item.id === value) ? value : prefs.voiceId;
    else if (kind === 'speed') prefs.speed = VOICE_SPEED_OPTIONS.some((item) => Number(item.value) === Number(value)) ? Number(value) : prefs.speed;
    else if (kind === 'quality') prefs.audioFormat = VOICE_AUDIO_FORMAT_OPTIONS.some((item) => item.id === value) ? value : (prefs.audioFormat || VOICE_PREFS_DEFAULT.audioFormat);
    else if (kind === 'language') prefs.language = VOICE_LANGUAGE_OPTIONS.some((item) => item.id === value) ? value : prefs.language;
    else if (kind === 'microphone') prefs.microphone = String(value || '');
    saveVoicePrefs();
    if (options) options.hidden = true;
    if (root) root.hidden = false;
    refreshVoiceConfigMenu();
    closeVoiceConfigMenu();
    if (state.voice.callState !== 'live' || !state.voice.callId) return;
    if (kind === 'microphone') {
      void restartVoiceCapture();
      return;
    }
    if (kind === 'quality') {
      void applyVoiceCallQuality();
      return;
    }
    void apiJson('api/execution/voice/call/config', {
      method: 'POST',
      body: {
        callId: state.voice.callId,
        voiceId: prefs.voiceId,
        speed: prefs.speed,
        language: prefs.language,
        audioFormat: prefs.audioFormat || VOICE_PREFS_DEFAULT.audioFormat
      }
    }).catch(() => { /* 配置同步失败下次通话仍生效 */ });
  }

  // 通话中切换音质：服务端重发 session.update，客户端切换采样率解码/编码并重启采集
  async function applyVoiceCallQuality() {
    if (state.voice.callState !== 'live' || !state.voice.callId) return;
    const prefs = state.voicePrefs || VOICE_PREFS_DEFAULT;
    const callId = state.voice.callId;
    const requested = prefs.audioFormat === 'pcm' ? 'pcm' : 'pcmu';
    const previous = state.voice.audioFormat;
    try {
      const data = await apiJson('api/execution/voice/call/config', {
        method: 'POST',
        body: {
          callId,
          voiceId: prefs.voiceId,
          speed: prefs.speed,
          language: prefs.language,
          audioFormat: requested
        }
      });
      if (state.voice.callState !== 'live' || state.voice.callId !== callId) return;
      const next = data?.audioFormat === 'pcm' || data?.audioFormat === 'pcmu' ? data.audioFormat : requested;
      state.voice.audioFormat = next;
      state.voice.audioRate = next === 'pcm' ? VOICE_PCM_RATE : VOICE_PCMU_RATE;
      if (previous === next) return;
      flushVoicePlayback();
      appendVoiceCallLine('note', next === 'pcm' ? '已切换到高清音质（24 kHz）' : '已切换到标准音质（8 kHz 省流）');
      await restartVoiceCapture({silent: true});
    } catch (error) {
      appendVoiceCallLine('error', `音质切换失败：${String(error?.message || error)}`);
    }
  }

  async function restartVoiceCapture({silent = false} = {}) {
    if (state.voice.callState !== 'live') return;
    try { state.voice.capture?.stop?.(); } catch { /* ignore */ }
    state.voice.capture = null;
    const format = state.voice.audioFormat === 'pcm' ? 'pcm16' : 'pcmu';
    const rate = state.voice.audioFormat === 'pcm' ? VOICE_PCM_RATE : VOICE_PCMU_RATE;
    try {
      state.voice.capture = await startVoiceCapture((bytes) => state.voice.pushAudio?.(bytes), state.voice.captureContext, {rate, format});
      if (!silent) appendVoiceCallLine('note', '已切换麦克风');
    } catch (error) {
      appendVoiceCallLine('error', `麦克风切换失败：${String(error?.message || error)}`);
    }
  }

  let centerTipTimer = null;
  let centerTipHideTimer = null;
  function showCenterTip(text, kind = 'info') {
    const node = $('toast');
    const message = String(text || '').trim();
    if (!node || !message) return;
    clearTimeout(centerTipTimer);
    clearTimeout(centerTipHideTimer);
    centerTipTimer = null;
    centerTipHideTimer = null;
    node.textContent = message;
    node.dataset.kind = kind === 'error' ? 'error' : 'info';
    node.hidden = false;
    node.classList.remove('is-shown');
    void node.offsetWidth;
    node.classList.add('is-shown');
    const duration = message.startsWith('正在') ? 6000 : Math.min(4200, Math.max(2200, message.length * 60));
    centerTipTimer = setTimeout(() => {
      centerTipTimer = null;
      node.classList.remove('is-shown');
      centerTipHideTimer = setTimeout(() => {
        centerTipHideTimer = null;
        if (!node.classList.contains('is-shown')) node.hidden = true;
      }, 190);
    }, duration);
  }

  // 全局遮罩 loading：慢操作（git 获取/推送/变基/提交等）点击后立即覆盖页面，结束后用居中 toast 提示结果
  function showGlobalBusy(text = '') {
    const node = $('globalBusy');
    if (!node) return;
    const label = $('globalBusyText');
    if (label) label.textContent = String(text || '处理中…');
    node.hidden = false;
  }

  function hideGlobalBusy() {
    const node = $('globalBusy');
    if (node) node.hidden = true;
  }

  function setComposerNote(text, kind = 'info') {
    state.composerNote = '';
    state.composerNoteKind = kind;
    const note = $('composerNote');
    if (note) {
      note.hidden = true;
      note.textContent = '';
    }
    const message = String(text || '').trim();
    if (message) showCenterTip(message, kind);
    updateComposer();
  }

  function syncComposerHeight() {
    const input = $('composerInput');
    if (!input) return;
    if (state.newSessionDraft) {
      input.placeholder = isMobileView() ? '输入消息…' : '输入首条消息开始新会话；/ 选择命令或技能，@ 引用文件';
    } else {
      input.placeholder = isMobileView() ? '输入消息…' : '输入消息；/ 选择命令或技能，@ 引用文件或文件夹';
    }
    input.style.height = 'auto';
    const max = isMobileView() ? 120 : 132;
    input.style.height = `${Math.min(Math.max(input.scrollHeight, 24), max)}px`;
    input.style.overflowY = 'hidden';
  }

  // C 主题输入岛增强：实测 composer（含提问面板/队列）总高度写入 CSS 变量，替代 60dvh 魔数留白
  let composerOffsetObserver = null;
  let contentGrowthObserver = null;
  let lastComposerOffsetHeight = -1;
  function syncComposerOffset() {
    const box = $('composer');
    if (!box) return;
    const root = document.documentElement;
    // offsetHeight 是未缩放的布局高度（与下方 padding 的布局坐标系一致）；
    // getBoundingClientRect().height 在 html zoom 下是视觉高度，会双重放大。
    const measured = box.hidden ? 0 : Math.ceil(box.offsetHeight || 0);
    if (box.hidden) {
      root.style.setProperty('--cx-composer-h', '0px');
      root.style.removeProperty('--cx-jump-bottom');
    } else {
      root.style.setProperty('--cx-composer-h', `${measured}px`);
      // 跳转按钮始终浮在输入岛上方；按钮组已反向补偿 zoom（视觉 px 定位），这里直接用视觉距离
      const top = box.getBoundingClientRect().top;
      const jumpBottom = Math.ceil(window.innerHeight - top + 10);
      root.style.setProperty('--cx-jump-bottom', `${Math.max(22, jumpBottom)}px`);
    }
    if (typeof scheduleJump === 'function') scheduleJump();
    // 留白高度变化（提问面板展开、队列出现、输入框长高、composer 隐藏）也会撑大页面，
    // 粘底状态下补滚到最新，避免被新增留白甩离底部。
    if (measured !== lastComposerOffsetHeight) {
      lastComposerOffsetHeight = measured;
      if (typeof followLatestIfSticky === 'function') followLatestIfSticky();
    }
  }

  // Ask 提问面板最小化：收起为待回答胶囊，方便查看上方代码后再展开作答
  let askDockMinimized = false;
  let lastAskDockKey = '';
  function ensureAskMinButton() {
    const dock = $('askDock');
    const head = dock?.querySelector('.cx-ask-dock-head');
    if (!dock || !head) return null;
    let btn = $('askDockMinBtn');
    if (!btn) {
      btn = el('button', 'cx-ask-min-btn');
      btn.type = 'button';
      btn.id = 'askDockMinBtn';
      btn.setAttribute('aria-controls', 'askDockBody');
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        setAskDockMinimized(!askDockMinimized);
      });
      const meta = $('askDockMeta');
      if (meta && meta.nextSibling) head.insertBefore(btn, meta.nextSibling);
      else head.append(btn);
      head.addEventListener('click', (event) => {
        if (!askDockMinimized) return;
        if (event.target.closest && event.target.closest('button') && event.target !== btn) return;
        setAskDockMinimized(false);
      });
    }
    return btn;
  }

  function setAskDockMinimized(min) {
    askDockMinimized = Boolean(min);
    const dock = $('askDock');
    if (dock) dock.dataset.min = askDockMinimized ? '1' : '0';
    updateAskMinButton();
    syncComposerOffset();
  }

  function updateAskMinButton() {
    const btn = ensureAskMinButton();
    const dock = $('askDock');
    if (!dock) return;
    dock.dataset.min = askDockMinimized ? '1' : '0';
    if (!btn) return;
    btn.textContent = askDockMinimized ? '展开作答' : '收起';
    btn.setAttribute('aria-expanded', askDockMinimized ? 'false' : 'true');
    btn.title = askDockMinimized ? '展开提问面板继续作答' : '收起为胶囊，方便查看上方代码';
  }

  function applyComposerCollapsed() {
    const box = $('composer');
    if (!box) return;
    box.dataset.collapsed = state.composerCollapsed ? '1' : '0';
    const bar = $('composerCollapsedBar');
    if (bar) bar.hidden = !state.composerCollapsed;
    const fold = $('composerFold');
    if (fold) fold.setAttribute('aria-expanded', state.composerCollapsed ? 'false' : 'true');
    const unfold = $('composerUnfold');
    if (unfold) unfold.setAttribute('aria-expanded', state.composerCollapsed ? 'true' : 'false');
    scheduleJump();
  }

  function setComposerCollapsed(collapsed, {sync = true} = {}) {
    const next = Boolean(collapsed);
    if (state.composerCollapsed === next) {
      applyComposerCollapsed();
      return;
    }
    state.composerCollapsed = next;
    try { localStorage.setItem(COMPOSER_COLLAPSED_STORAGE, next ? '1' : '0'); } catch { /* storage is optional */ }
    if (sync) queueSettingSync('composerCollapsed', next);
    if (next) {
      composerSlash?.close();
      composerMention?.close();
      closeComposerSettings();
      closeFullscreenInput({sync: false});
      closeSelectPicker();
      closeUsagePop();

    }
    applyComposerCollapsed();
    renderComposerQueue();
    if (!next) {
      syncComposerHeight();
      if (sync && !isMobileView()) setTimeout(() => $('composerInput')?.focus(), 20);
    }
  }

  function updateComposerPrimaryAction() {
    const context = state.pendingConversation ? null : composerContext();
    const running = Boolean(context && !context.subagent && traceIsRunning(context.trace));
    const hasDraft = Boolean(String($('composerInput')?.value || '').trim())
      || Boolean(context && attachmentList(context.conversationId).length > 0);
    const stopping = Boolean(state.interrupting && context && state.interruptTarget === context.conversationId);
    const stop = $('composerStop');
    if (stop) {
      stop.hidden = !(running && !hasDraft);
      // 不再 disabled：停止请求可能卡在移动网络/隧道上，保持可点以便超时前重试
      // （重复点击在 stopConversation 内按最短间隔去抖，并中止上一个挂起的请求）。
      stop.disabled = false;
      stop.classList.toggle('is-busy', stopping);
      stop.textContent = stopping ? '停止中…' : '';
      stop.setAttribute('aria-label', stopping ? '停止中…' : '停止当前执行');
      stop.title = stopping ? '停止中…' : '停止当前执行';
    }
    const send = $('composerSend');
    if (send) {
      send.disabled = state.composerSending;
      send.hidden = running && !hasDraft;
    }
  }

  function updateComposer() {
    const box = $('composer');
    if (!box) return;
    const context = state.pendingConversation ? null : composerContext();
    // 子代理会话页没有输入框，但有等待授权时仍需保留底部容器显示授权面板
    const subagentApproval = Boolean(context && context.subagent && approvalList().length);
    const visible = Boolean(context && !context.subagent) || subagentApproval;
    box.hidden = !visible;
    box.dataset.approvalOnly = visible && context?.subagent ? '1' : '0';
    if (!visible) {
      composerSlash?.close();
      composerMention?.close();
      closeComposerSettings();
      closeFullscreenInput({sync: false});
      closeAttachSheet();
      closeUsagePop();
      renderAttachments();
      renderComposerQuote();
      renderQuickPhrases();
      // composer 隐藏后同步把 --cx-composer-h 归零，避免底部留白沿用旧高度
      syncComposerOffset();
      applyVoiceButtonsVisibility();
      updateComposerWorkspace(context);
      return;
    }
    ensureComposerControls(context);
    maybeRefreshVoiceStatus();
    applyVoiceButtonsVisibility();
    updateComposerWorkspace(context);
    renderAttachments();
    renderComposerQuote();
    renderQuickPhrases();
    updateComposerPrimaryAction();
    updateFullscreenAction();
    promptOptimizeRefresh();
    const note = $('composerNote');
    if (note) {
      note.hidden = !state.composerNote;
      note.textContent = state.composerNote;
      note.dataset.kind = state.composerNoteKind || '';
    }
    updateComposerUsage(context.trace);
    // 同步测量 --cx-composer-h：进入会话时紧随其后的 rAF scrollToLatest 依赖它撑起的
    // 底部留白；只靠 ResizeObserver 异步回调会晚一帧，滚到的“底”比最终内容矮一截。
    syncComposerOffset();
  }

  async function sendComposerMessage({fromFullscreen = false} = {}) {
    if (state.composerSending) return;
    const context = composerContext();
    if (!context || context.subagent || state.pendingConversation) return;
    const input = $('composerInput');
    if (!input) return;
    const text = input.value.trim();
    const conversationId = context.conversationId;
    const pendingAttachments = attachmentList(conversationId).slice();
    if (!text && !pendingAttachments.length) return;
    const showSendError = (message) => {
      if (fromFullscreen) {
        const note = $('composerFullscreenNote');
        if (note) {
          note.hidden = false;
          note.textContent = message;
        }
      } else {
        setComposerNote(message, 'error');
      }
    };
    if (pendingAttachments.some((item) => item.status === 'preparing' || item.status === 'uploading')) {
      showSendError('附件仍在处理或上传中，请稍候');
      return;
    }
    if (pendingAttachments.some((item) => item.status !== 'ready' || !item.id)) {
      showSendError('有附件上传失败，请重试或移除后再发送');
      return;
    }
    state.composerSending = true;
    state.composerNote = '';
    updateComposer();
    let draftCreated = false;
    try {
      if (context.draft) {
        if (!String(context.workspace || '').trim()) {
          showSendError('请选择工作目录');
          return;
        }
        let options = state.composerOptions;
        if (!options || !(options.models || []).length) {
          try { options = await loadOptions({workspace: context.workspace}); } catch { options = null; }
        }
        const names = slashNamesFromText(text, options);
        const models = options?.models || [];
        const model = models.find((item) => item.id === state.composerModel) || models[0] || null;
        if (!model) throw new Error('请选择模型');
        const parameterValues = readComposerParameterValues();
        const parameters = buildModelParameters(model, parameterValues);
        const body = {
          workspace: context.workspace,
          mode: state.composerMode,
          modelId: model.id,
          parameters,
          text: composeQuotedText(state.composerQuote, text),
          ...names
        };
        if (pendingAttachments.length) body.attachments = pendingAttachments.map((item) => item.id);
        const result = await apiJson('api/execution/sessions/new', {method: 'POST', body});
        state.newSessionMode = state.composerMode;
        state.newSessionModel = model.id;
        state.newSessionWorkspace = context.workspace;
        state.newSessionParameters = {...parameterValues};
        saveNewSessionPrefs();
        saveConversationMode(result.conversationId, state.composerMode);
        input.value = '';
        if (state.composerQuote) { state.composerQuote = null; renderComposerQuote(); }
        promptOptimizeState.composer.undo = null;
        promptOptimizeState.fullscreen.undo = null;
        if (fromFullscreen) {
          const fullInput = $('composerFullscreenInput');
          if (fullInput) fullInput.value = '';
          closeFullscreenInput({sync: false});
        }
        state.newSessionDraft = null;
        state.composerConversation = '';
        clearAttachments(NEW_SESSION_DRAFT_ID);
        syncComposerHeight();
        composerSlash?.close();
        composerMention?.close();
        state.composerNote = '';
        state.composerNoteKind = 'info';
        showCenterTip(/QUEUE/i.test(String(result.deliveredAs || '')) ? '新会话已开始（首条消息已加入队列）' : '新会话已开始', 'info');
        draftCreated = true;
        if (result.ready === false) openPendingConversation(result.conversationId);
        else navigateTo(result.conversationId);
        refreshNow({overview: true, live: true, trace: true});
        requestAnimationFrame(() => { scrollToLatest(false); scheduleJump(); });
        return;
      }
      let options = state.composerOptions;
      if (!options) {
        try { options = await loadOptions({conversation: conversationId, workspace: context.workspace}); } catch { options = null; }
      }
      const names = slashNamesFromText(text, options);
      const models = options?.models || [];
      const model = models.find((item) => item.id === state.composerModel)
        || modelForSession(options || {models: []}, options?.session || null, context.trace);
      const parameterValues = readComposerParameterValues();
      const parameters = model ? buildModelParameters(model, parameterValues) : [];
      const body = {
        conversation: conversationId,
        text: composeQuotedText(state.composerQuote, text),
        workspace: context.workspace,
        mode: state.composerMode,
        ...names
      };
      if (pendingAttachments.length) body.attachments = pendingAttachments.map((item) => item.id);
      if (model) {
        body.modelId = model.id;
        body.parameters = parameters;
      }
      const result = await apiJson('api/execution/message', {method: 'POST', body});
      saveConversationMode(conversationId, state.composerMode);
      rememberComposerChoice();
      input.value = '';
      if (state.composerQuote) { state.composerQuote = null; renderComposerQuote(); }
      promptOptimizeState.composer.undo = null;
      promptOptimizeState.fullscreen.undo = null;
      clearAttachments(conversationId);
      syncComposerHeight();
      composerSlash?.close();
      composerMention?.close();
      if (fromFullscreen) {
        const fullInput = $('composerFullscreenInput');
        if (fullInput) fullInput.value = '';
        closeFullscreenInput({sync: false});
      }
      const queued = /QUEUE/i.test(String(result.deliveredAs || ''));
      setComposerNote(queued ? '已加入消息队列；可在上方修改、删除或立即发送' : '已发送');
      refreshNow({overview: true, live: true, trace: true});
      requestAnimationFrame(() => { scrollToLatest(false); scheduleJump(); });
    } catch (error) {
      if (fromFullscreen) {
        const note = $('composerFullscreenNote');
        if (note) {
          note.hidden = false;
          note.textContent = String(error?.message || error);
        }
      } else {
        setComposerNote(String(error?.message || error), 'error');
      }
    } finally {
      state.composerSending = false;
      if (!draftCreated) updateComposer();
    }
  }

  // 停止请求的超时与重试间隔：移动网络 / 隧道偶发丢连接时，fetch 可能长时间不返回；
  // 此前这里没有超时且 `if (state.interrupting) return` 会永久忽略后续点击（切换会话/侧栏
  // 是 SPA 跳转，状态仍在），导致「点了显示停止中但实际没停，刷新后还是活跃中」。
  // 现在：单次请求最多等 STOP_REQUEST_TIMEOUT_MS，超时/网络失败自动重试一次；进行中
  // 再次点击（间隔超过 STOP_RETRY_MIN_INTERVAL_MS）会中止旧请求并立即重新发起。
  const STOP_REQUEST_TIMEOUT_MS = 10000;
  const STOP_RETRY_MIN_INTERVAL_MS = 800;
  const STOP_AUTO_RETRIES = 1;
  const STOP_AUTO_RETRY_DELAY_MS = 1000;

  function clearInterruptRequest(request) {
    if (state.interruptRequest !== request) return;
    state.interruptRequest = null;
    state.interrupting = false;
    state.interruptTarget = '';
    state.interruptStartedAt = 0;
    updateComposer();
  }

  function isTransientStopFailure(error) {
    // 网络中断（TypeError: Failed to fetch）或超时中止（AbortError）；服务端明确报错不重试。
    return error?.name === 'AbortError' || error?.name === 'TypeError';
  }

  async function stopConversation() {
    const context = composerContext();
    if (!context) return;
    const conversationId = context.conversationId;
    const stamp = Date.now();
    const sameTarget = state.interrupting && state.interruptTarget === conversationId;
    if (sameTarget && stamp - state.interruptStartedAt < STOP_RETRY_MIN_INTERVAL_MS) return;
    // 同一会话再次点击：中止可能卡住的上一个停止请求，重新发起。
    const previous = sameTarget ? state.interruptRequest?.controller : null;
    if (previous) {
      try { previous.abort(); } catch { /* ignore */ }
    }
    const request = {controller: null};
    state.interruptRequest = request;
    state.interrupting = true;
    state.interruptTarget = conversationId;
    state.interruptStartedAt = stamp;
    updateComposer();
    let lastError = null;
    try {
      for (let attempt = 0; attempt <= STOP_AUTO_RETRIES; attempt += 1) {
        if (state.interruptRequest !== request) return; // 已被更新的点击/重试取代
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        request.controller = controller;
        const timer = controller ? setTimeout(() => {
          try { controller.abort(); } catch { /* ignore */ }
        }, STOP_REQUEST_TIMEOUT_MS) : null;
        try {
          const result = await apiJson('api/execution/interrupt', {
            method: 'POST',
            body: {conversation: conversationId},
            ...(controller ? {signal: controller.signal} : {})
          });
          if (timer) clearTimeout(timer);
          if (state.interruptRequest !== request) return;
          if (result.interrupted) {
            setComposerNote(result.settled
              ? (result.forced ? '已强制终止并清理运行状态' : '已终止并清理残留运行状态')
              : '已请求停止当前回合');
          } else if (result.reason === 'not_running') {
            setComposerNote('当前没有运行中的回合', 'info');
          } else if (result.reason === 'still_running') {
            setComposerNote('停止请求未生效，可确认强制终止', 'error');
            confirmForceStop(conversationId);
          } else {
            setComposerNote('未能停止当前回合', 'error');
          }
          refreshNow({overview: true, live: true, trace: true});
          return;
        } catch (error) {
          if (timer) clearTimeout(timer);
          if (state.interruptRequest !== request) return;
          lastError = error;
          if (!isTransientStopFailure(error) || attempt >= STOP_AUTO_RETRIES) break;
          await new Promise((resolve) => setTimeout(resolve, STOP_AUTO_RETRY_DELAY_MS));
        }
      }
      setComposerNote(lastError?.name === 'AbortError' ? '停止请求超时，请重试' : String(lastError?.message || lastError || '停止请求失败'), 'error');
    } finally {
      clearInterruptRequest(request);
    }
  }

  // 停止请求没生效（Agent Host 报 still_running 但打断失败）时的显式强制入口：
  // 确认后让服务端直接收尾该会话的运行状态（模型若仍在运行，其后续输出被忽略）。
  function confirmForceStop(conversationId) {
    if (!conversationId) return;
    openConfirmDialog({
      title: '强制终止会话',
      message: '停止请求未生效，当前回合可能卡在无法中断的状态。强制终止会清理该会话的运行状态；若模型仍在运行，其后续输出将被忽略。',
      confirmLabel: '强制终止',
      danger: true,
      onConfirm: async () => {
        const result = await apiJson('api/execution/interrupt', {
          method: 'POST',
          body: {conversation: conversationId, force: true}
        });
        if (result.interrupted) setComposerNote(result.settled ? '已强制终止并清理运行状态' : '已强制终止当前回合');
        else setComposerNote('强制终止未生效，请稍后重试', 'error');
        refreshNow({overview: true, live: true, trace: true});
      }
    });
  }

  function workspaceChoices() {
    const list = [];
    const seen = new Set();
    const projects = state.data?.projects || [];
    const current = state.data?.trace?.conversation?.workspace || '';
    const add = (workspace, label) => {
      const value = String(workspace || '').trim();
      if (!value || seen.has(value)) return;
      seen.add(value);
      list.push({workspace: value, label: label || shortWorkspaceName(value)});
    };
    if (current) add(current, projects.find((project) => project.path === current)?.name);
    for (const project of projects) if (project.path) add(project.path, project.name);
    return list;
  }

  function renderNewSessionModes(modes) {
    const box = $('newSessionModes');
    if (!box) return;
    const list = modes?.length ? modes : FALLBACK_MODES;
    if (!list.some((mode) => mode.id === state.newSessionMode)) state.newSessionMode = list[0].id;
    box.textContent = '';
    for (const mode of list) {
      const button = el('button', 'cx-mode-pick');
      button.type = 'button';
      button.dataset.mode = mode.id;
      button.dataset.active = state.newSessionMode === mode.id ? '1' : '0';
      button.title = mode.hint || '';
      const hintFull = mode.hint || FALLBACK_MODES.find((m) => m.id === mode.id)?.hint || '';
      const hintShort = hintFull.replace(/^[^：:]+[：:]/, '').trim();
      button.append(el('strong', 'cx-mode-pick-name', mode.label));
      if (hintShort) button.append(el('span', 'cx-mode-pick-hint', hintShort));
      button.addEventListener('click', () => {
        state.newSessionMode = mode.id;
        for (const child of box.children) child.dataset.active = child.dataset.mode === mode.id ? '1' : '0';
        saveNewSessionPrefs();
        updateFullscreenMeta();
      });
      box.append(button);
    }
  }

  function updateNewSessionWorkspaceHint() {
    const hint = $('newSessionWorkspacePath');
    if (!hint) return;
    const value = state.newSessionWorkspace.trim();
    const known = value && workspaceChoices().some((item) => item.workspace === value);
    hint.textContent = value && !known ? '自定义工作区路径（需为已存在的绝对路径）' : '';
    hint.hidden = !hint.textContent;
  }

  function renderWorkspaceMenu(useQuery = true) {
    const menu = $('newSessionWorkspaceMenu');
    if (!menu) return;
    const choices = workspaceChoices();
    const query = useQuery ? state.newSessionWorkspace.trim().toLowerCase() : '';
    const filtered = choices.filter((item) => !query
      || item.workspace.toLowerCase().includes(query)
      || item.label.toLowerCase().includes(query));
    menu.textContent = '';
    if (!filtered.length) {
      menu.append(el('div', 'cx-workspace-empty', choices.length
        ? '没有匹配的已有工作区，可直接输入绝对路径'
        : '暂无已有工作区，请输入绝对路径'));
      return;
    }
    for (const item of filtered) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cx-workspace-item';
      button.append(
        el('span', 'cx-workspace-name', workspaceBaseName(item.workspace) || item.label),
        el('span', 'cx-workspace-path', item.workspace)
      );
      button.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        chooseWorkspace(item.workspace);
      });
      menu.append(button);
    }
  }

  function openWorkspaceMenu(useQuery = false) {
    const menu = $('newSessionWorkspaceMenu');
    if (!menu) return;
    renderWorkspaceMenu(useQuery);
    menu.hidden = false;
    trackOverlayOpen('newSessionWorkspaceMenu', closeWorkspaceMenu);
  }

  function closeWorkspaceMenu() {
    const menu = $('newSessionWorkspaceMenu');
    if (menu) menu.hidden = true;
    trackOverlayClosed('newSessionWorkspaceMenu');
  }

  function chooseWorkspace(workspace) {
    const input = $('newSessionWorkspace');
    state.newSessionWorkspace = String(workspace || '').trim();
    if (input) input.value = state.newSessionWorkspace;
    updateNewSessionWorkspaceHint();
    closeWorkspaceMenu();
    state.newSessionOptions = null;
    saveNewSessionPrefs();
    updateFullscreenMeta();
    refreshNewSessionOptions();
  }

  function fillNewSessionWorkspaces() {
    const input = $('newSessionWorkspace');
    if (!input) return;
    const choices = workspaceChoices();
    if (!state.newSessionWorkspace.trim()) state.newSessionWorkspace = choices[0]?.workspace || '';
    input.value = state.newSessionWorkspace;
    updateNewSessionWorkspaceHint();
    closeWorkspaceMenu();
  }

  function applyNewSessionModelParams(options, values = null) {
    const model = (options?.models || []).find((item) => item.id === state.newSessionModel) || null;
    const source = values || state.newSessionParameters || {};
    const normalized = model ? normalizeParameterValues(model, source) : {};
    const next = {};
    for (const [fieldId, paramId] of NEW_SESSION_PARAM_FIELDS) {
      const chosen = fillParameterSelect($(fieldId), model, paramId, normalized[paramId]);
      if (chosen) next[paramId] = chosen;
    }
    state.newSessionParameters = next;
  }

  function fillNewSessionModels(options) {
    const select = $('newSessionModel');
    if (!select) return;
    select.textContent = '';
    const models = options?.models || [];
    if (!models.length) {
      const option = el('option', '', options?.error || '未读取到可用模型');
      option.value = '';
      option.disabled = true;
      select.append(option);
      select.disabled = true;
      state.newSessionModel = '';
      applyNewSessionModelParams(options);
      return;
    }
    select.disabled = false;
    for (const model of models) {
      const option = el('option', '', model.name);
      option.value = model.id;
      option.title = model.tagline ? `${model.name} · ${model.tagline}` : model.name;
      select.append(option);
    }
    const preferred = models.find((model) => model.id === state.newSessionModel)
      || models.find((model) => model.id === options.defaultModelId)
      || models[0];
    state.newSessionModel = preferred.id;
    select.value = preferred.id;
    applyNewSessionModelParams(options);
  }

  function saveNewSessionPrefs() {
    const prefs = {
      mode: state.newSessionMode,
      model: state.newSessionModel,
      workspace: state.newSessionWorkspace,
      parameters: state.newSessionParameters || {}
    };
    try { localStorage.setItem(NEW_SESSION_STORAGE, JSON.stringify(prefs)); } catch { /* storage is optional */ }
    queueSettingSync('newSession', prefs);
  }

  // 新建会话的默认选项跟随最近一次会话 / 最近一次选择：把当前 composer 的模式、
  // 模型与参数写回 newSession 偏好（跨刷新、跨设备生效），首页打开草稿时按它初始化。
  function rememberComposerChoice() {
    const mode = FALLBACK_MODES.some((item) => item.id === state.composerMode) ? state.composerMode : state.newSessionMode;
    const model = String(state.composerModel || '').trim() || state.newSessionModel;
    const parameters = {...(state.composerParameters || {})};
    const prev = state.newSessionParameters || {};
    const sameParameters = Object.keys({...prev, ...parameters}).every((key) => prev[key] === parameters[key]);
    if (mode === state.newSessionMode && model === state.newSessionModel && sameParameters) return;
    state.newSessionMode = mode;
    state.newSessionModel = model;
    state.newSessionParameters = parameters;
    saveNewSessionPrefs();
  }

  function loadNewSessionPrefs() {
    try {
      const saved = JSON.parse(localStorage.getItem(NEW_SESSION_STORAGE) || '{}');
      if (saved && typeof saved === 'object') {
        if (FALLBACK_MODES.some((mode) => mode.id === saved.mode)) state.newSessionMode = saved.mode;
        if (typeof saved.model === 'string') state.newSessionModel = saved.model;
        if (typeof saved.workspace === 'string') state.newSessionWorkspace = saved.workspace;
        if (saved.parameters && typeof saved.parameters === 'object' && !Array.isArray(saved.parameters)) {
          state.newSessionParameters = {...saved.parameters};
        }
      }
    } catch { /* storage is optional */ }
  }

  function showNewSessionError(message) {
    const box = $('newSessionError');
    if (!box) return;
    box.hidden = !message;
    box.textContent = message || '';
  }

  let newSessionOptionsRetryTimer = null;
  let newSessionOptionsRetryDelay = 2500;
  function clearNewSessionOptionsRetry() {
    if (newSessionOptionsRetryTimer) {
      clearTimeout(newSessionOptionsRetryTimer);
      newSessionOptionsRetryTimer = null;
    }
  }
  function scheduleNewSessionOptionsRetry() {
    if (newSessionOptionsRetryTimer) return;
    const delay = newSessionOptionsRetryDelay;
    newSessionOptionsRetryDelay = Math.min(15000, Math.round(newSessionOptionsRetryDelay * 1.6));
    newSessionOptionsRetryTimer = setTimeout(() => {
      newSessionOptionsRetryTimer = null;
      if (!state.newSessionOpen) return;
      if (state.newSessionOptions?.available && !state.newSessionOptions?.error) return;
      refreshNewSessionOptions();
    }, delay);
  }

  async function refreshNewSessionOptions() {
    const workspace = $('newSessionWorkspace')?.value ?? state.newSessionWorkspace;
    state.newSessionWorkspace = workspace;
    updateNewSessionWorkspaceHint();
    showNewSessionError('');
    let options;
    try {
      options = await loadOptions({workspace});
    } catch (error) {
      options = {available: false, modes: FALLBACK_MODES, models: [], skills: [], commands: [], error: String(error?.message || error)};
    }
    if (!state.newSessionOpen) return;
    state.newSessionOptions = options;
    renderNewSessionModes(options.modes?.length ? options.modes : FALLBACK_MODES);
    fillNewSessionModels(options);
    if (!options.available && options.error) showNewSessionError(options.error);
    if (!options.available || options.error) {
      scheduleNewSessionOptionsRetry();
    } else {
      clearNewSessionOptionsRetry();
      newSessionOptionsRetryDelay = 2500;
    }
    updateFullscreenMeta();
  }

  function openNewSession(workspace = '') {
    if (!state.data) return;
    clearNewSessionOptionsRetry();
    newSessionOptionsRetryDelay = 2500;
    loadNewSessionPrefs();
    state.pendingNewSessionPrefs = null;
    if (typeof workspace === 'string' && workspace.trim()) state.newSessionWorkspace = workspace.trim();
    state.newSessionOpen = true;
    state.newSessionSending = false;
    state.newSessionOptions = null;
    showNewSessionError('');
    const modal = $('newSessionModal');
    if (!modal) return;
    closeComposerSettings();
    closeFullscreenInput({sync: false});
    closeSelectPicker();
    state.fullscreenMode = 'composer';
    modal.hidden = false;
    trackOverlayOpen('newSessionModal', closeNewSession);
    fillNewSessionWorkspaces();
    renderNewSessionModes(FALLBACK_MODES);
    const modelSelect = $('newSessionModel');
    if (modelSelect) {
      modelSelect.textContent = '';
      const option = document.createElement('option');
      option.value = '';
      option.textContent = '正在读取模型…';
      modelSelect.append(option);
      modelSelect.disabled = true;
    }
    for (const [fieldId] of NEW_SESSION_PARAM_FIELDS) {
      const select = $(fieldId);
      if (!select) continue;
      select.textContent = '';
      const option = document.createElement('option');
      option.value = '';
      option.textContent = '—';
      select.append(option);
      select.disabled = true;
    }
    const error = $('newSessionError');
    if (error) error.hidden = true;
    const submit = $('newSessionSubmit');
    if (submit) {
      submit.disabled = false;
      submit.textContent = '开始会话';
    }
    if (typeof workspace === 'string' && workspace.trim()) saveNewSessionPrefs();
    refreshNewSessionOptions();
  }

  function closeNewSession() {
    if (state.newSessionSending) return;
    state.newSessionOpen = false;
    clearNewSessionOptionsRetry();
    newSessionOptionsRetryDelay = 2500;
    if (state.pendingNewSessionPrefs) {
      state.pendingNewSessionPrefs = null;
      loadNewSessionPrefs();
    }
    closeWorkspaceMenu();
    closeSelectPicker();
    state.fullscreenMode = 'composer';
    const modal = $('newSessionModal');
    if (modal) modal.hidden = true;
    trackOverlayClosed('newSessionModal');
  }

  function clearNewSessionDraft() {
    if (!state.newSessionDraft) return;
    homeDraftOptionsSeq += 1;
    const draftId = NEW_SESSION_DRAFT_ID;
    state.newSessionDraft = null;
    if (state.composerConversation === draftId) state.composerConversation = '';
    clearAttachments(draftId);
    state.composerNote = '';
    state.composerNoteKind = 'info';
    const input = $('composerInput');
    if (input) input.value = '';
    syncComposerHeight();
  }

  // ---------- 首页启动页 / 新会话草稿 ----------
  let homeDraftOptionsSeq = 0;

  function latestSessionWorkspace() {
    const overview = state.caches.overview?.data;
    const projects = overview?.projects?.length ? overview.projects : (state.data?.projects || []);
    let best = null;
    const consider = (session, fallback) => {
      const workspace = String(session?.workspace || fallback || '').trim();
      if (!workspace) return;
      const updatedAt = Number(session?.updatedAt) || 0;
      if (!best || updatedAt > best.updatedAt) best = {workspace, updatedAt};
    };
    for (const project of projects) {
      for (const session of project?.sessions || []) consider(session, project?.path);
    }
    for (const session of overview?.active || []) consider(session, '');
    return best?.workspace || '';
  }

  function defaultHomeWorkspace() {
    return latestSessionWorkspace() || String(state.newSessionWorkspace || '').trim() || workspaceChoices()[0]?.workspace || '';
  }

  // ---------- 首页快捷区块：上次会话 / 活跃会话 ----------
  // 数据直接取自 overview（projects + active），不额外请求：
  //  - 上次会话：全部主会话中 updatedAt 最新的一个（跨设备一致，不依赖本机记录）；
  //  - 活跃会话：running 的会话一律计入，其余按最近 24 小时内更新计入；
  //    与侧栏一致，运行中的排在前面，其余按更新时间倒序。
  // 注：overview 每个项目只带前 5 条会话，同一项目运行中超过 5 个的极端场景下，
  // 第 6 条之后刚结束的会话可能暂不进入活跃列表，属已知边界。
  let homeQuickTimer = null;

  function normalizeHomeSections(value) {
    const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const raw = source.activeCount;
    const numeric = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '') ? Number(raw) : NaN;
    const activeCount = Number.isFinite(numeric)
      ? Math.min(HOME_SECTIONS_COUNT_MAX, Math.max(HOME_SECTIONS_COUNT_MIN, Math.floor(numeric)))
      : HOME_SECTIONS_DEFAULT.activeCount;
    return {
      showLast: source.showLast !== false,
      showActive: source.showActive !== false,
      activeCount
    };
  }

  function loadHomeSections() {
    try {
      const raw = localStorage.getItem(HOME_SECTIONS_STORAGE);
      if (raw) return normalizeHomeSections(JSON.parse(raw));
    } catch { /* storage is optional */ }
    return {...HOME_SECTIONS_DEFAULT};
  }

  function saveHomeSectionsLocal() {
    try { localStorage.setItem(HOME_SECTIONS_STORAGE, JSON.stringify(state.homeSections)); } catch { /* optional */ }
  }

  function applyHomeSectionsRemote(value) {
    const next = normalizeHomeSections(value);
    const changed = next.showLast !== state.homeSections.showLast
      || next.showActive !== state.homeSections.showActive
      || next.activeCount !== state.homeSections.activeCount;
    state.homeSections = next;
    if (changed) {
      state.homeActiveExpanded = false;
      saveHomeSectionsLocal();
      refreshHomeSections();
    }
    return changed;
  }

  function setHomeSectionSetting(kind, enabled, {sync = false} = {}) {
    if (kind !== 'showLast' && kind !== 'showActive') return;
    const next = {...state.homeSections, [kind]: enabled === true};
    if (next.showLast === state.homeSections.showLast && next.showActive === state.homeSections.showActive) return;
    state.homeSections = next;
    state.homeActiveExpanded = false;
    saveHomeSectionsLocal();
    updateDisplayControls();
    refreshHomeSections();
    if (sync) queueSettingSync('homeSections', state.homeSections);
    scheduleJump();
  }

  function setHomeActiveCount(value, {sync = false} = {}) {
    const next = normalizeHomeSections({...state.homeSections, activeCount: value});
    if (next.activeCount === state.homeSections.activeCount) {
      updateDisplayControls();
      return;
    }
    state.homeSections = next;
    state.homeActiveExpanded = false;
    saveHomeSectionsLocal();
    updateDisplayControls();
    refreshHomeSections();
    if (sync) queueSettingSync('homeSections', state.homeSections);
    scheduleJump();
  }

  // ---------- 快捷短语 / 提示词模板（ui settings promptTemplates，跨端同步） ----------
  function normalizePromptTemplates(value) {
    if (!Array.isArray(value)) return [];
    const out = [];
    const seen = new Set();
    let pinnedCount = 0;
    for (const item of value) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      if (out.length >= PROMPT_TEMPLATE_LIMIT) break;
      const id = String(item.id ?? '').trim().slice(0, 64);
      const text = typeof item.text === 'string' ? item.text.trim().slice(0, PROMPT_TEMPLATE_TEXT_MAX) : '';
      if (!id || !text || seen.has(id)) continue;
      seen.add(id);
      let name = String(item.name ?? '').replace(/\s+/g, ' ').trim().slice(0, PROMPT_TEMPLATE_NAME_MAX);
      if (!name) name = text.split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, PROMPT_TEMPLATE_NAME_MAX);
      let pinned = item.pinned === true;
      if (pinned && pinnedCount >= PROMPT_TEMPLATE_PIN_LIMIT) pinned = false;
      if (pinned) pinnedCount += 1;
      out.push({id, name, text, pinned});
    }
    return out;
  }

  function loadPromptTemplates() {
    try {
      const raw = localStorage.getItem(PROMPT_TEMPLATES_STORAGE);
      if (raw) return normalizePromptTemplates(JSON.parse(raw));
    } catch { /* storage is optional */ }
    return [];
  }

  function savePromptTemplatesLocal() {
    try { localStorage.setItem(PROMPT_TEMPLATES_STORAGE, JSON.stringify(state.promptTemplates)); } catch { /* optional */ }
  }

  function applyPromptTemplatesRemote(value) {
    const next = normalizePromptTemplates(value);
    if (JSON.stringify(next) === JSON.stringify(state.promptTemplates)) return false;
    state.promptTemplates = next;
    savePromptTemplatesLocal();
    renderQuickPhrases();
    renderTemplateManager();
    return true;
  }

  function savePromptTemplates(next, {sync = true} = {}) {
    const normalized = normalizePromptTemplates(next);
    const before = JSON.stringify(state.promptTemplates);
    state.promptTemplates = normalized;
    savePromptTemplatesLocal();
    if (JSON.stringify(normalized) !== before && sync) queueSettingSync('promptTemplates', state.promptTemplates);
    renderQuickPhrases();
    renderTemplateManager();
    return normalized;
  }

  // 输入框上方的置顶快捷短语 chip：点击把模板正文插入当前输入框（保留可编辑）。
  function renderQuickPhrases() {
    const box = $('composerQuickPhrases');
    if (!box) return;
    const pinned = state.promptTemplates.filter((item) => item.pinned);
    box.hidden = !pinned.length;
    box.textContent = '';
    for (const item of pinned) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'cx-quick-chip';
      chip.dataset.id = item.id;
      chip.title = item.text.replace(/\s+/g, ' ').slice(0, 120);
      chip.append(svgIcon('sparkle'), el('span', 'cx-quick-chip-name', item.name));
      chip.addEventListener('click', () => {
        const target = insertComposerText(item.text);
        if (target) {
          const overlay = $('composerFullscreen');
          if (!overlay || overlay.hidden) {
            try { target.focus(); } catch { /* ignore */ }
          }
        }
      });
      box.append(chip);
    }
  }

  let templateEditorId = '';
  const TEMPLATE_EDITOR_NEW = '__new__';

  function promptTemplatePinnedOthers(id) {
    return state.promptTemplates.filter((item) => item.pinned && item.id !== id).length;
  }

  function openPromptTemplatesModal() {
    const modal = $('promptTemplatesModal');
    if (!modal) return;
    closeTemplateEditor();
    renderTemplateManager();
    modal.hidden = false;
    void modal.offsetWidth;
    trackOverlayOpen('promptTemplatesModal', closePromptTemplatesModal);
  }

  function closePromptTemplatesModal() {
    const modal = $('promptTemplatesModal');
    if (!modal || modal.hidden) {
      trackOverlayClosed('promptTemplatesModal');
      return;
    }
    closeTemplateEditor();
    modal.hidden = true;
    trackOverlayClosed('promptTemplatesModal');
  }

  function closeTemplateEditor() {
    templateEditorId = '';
    const box = $('promptTemplateEditor');
    if (box) box.hidden = true;
  }

  function openTemplateEditor(id = '') {
    const item = id ? state.promptTemplates.find((entry) => entry.id === id) || null : null;
    templateEditorId = item ? item.id : TEMPLATE_EDITOR_NEW;
    const box = $('promptTemplateEditor');
    if (!box) return;
    box.hidden = false;
    const title = $('promptTemplateEditorTitle');
    if (title) title.textContent = item ? '编辑快捷短语' : '新建快捷短语';
    const nameInput = $('promptTemplateName');
    if (nameInput) nameInput.value = item?.name || '';
    const textInput = $('promptTemplateText');
    if (textInput) textInput.value = item?.text || '';
    const pinned = $('promptTemplatePinned');
    if (pinned) pinned.checked = Boolean(item?.pinned);
    const error = $('promptTemplateError');
    if (error) { error.hidden = true; error.textContent = ''; }
    const save = $('promptTemplateSave');
    if (save) save.textContent = item ? '保存修改' : '添加快捷短语';
    setTimeout(() => {
      try { (textInput?.value ? nameInput : textInput)?.focus(); } catch { /* ignore */ }
    }, 20);
  }

  function saveTemplateEditor() {
    const nameInput = $('promptTemplateName');
    const textInput = $('promptTemplateText');
    const pinnedInput = $('promptTemplatePinned');
    const error = $('promptTemplateError');
    const showError = (message) => {
      if (error) { error.hidden = false; error.textContent = message; }
    };
    const text = String(textInput?.value || '').trim().slice(0, PROMPT_TEMPLATE_TEXT_MAX);
    if (!text) { showError('请输入快捷短语内容'); textInput?.focus(); return; }
    const name = String(nameInput?.value || '').replace(/\s+/g, ' ').trim().slice(0, PROMPT_TEMPLATE_NAME_MAX)
      || text.split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, PROMPT_TEMPLATE_NAME_MAX);
    if (!name) { showError('请输入名称'); return; }
    const pinned = pinnedInput?.checked === true;
    const editing = templateEditorId && templateEditorId !== TEMPLATE_EDITOR_NEW ? templateEditorId : '';
    if (!editing && state.promptTemplates.length >= PROMPT_TEMPLATE_LIMIT) {
      showError(`最多保存 ${PROMPT_TEMPLATE_LIMIT} 条快捷短语`);
      return;
    }
    if (pinned && promptTemplatePinnedOthers(editing) >= PROMPT_TEMPLATE_PIN_LIMIT) {
      showError(`最多置顶 ${PROMPT_TEMPLATE_PIN_LIMIT} 条快捷短语`);
      return;
    }
    const id = editing || `tpl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const entry = {id, name, text, pinned};
    const next = editing
      ? state.promptTemplates.map((item) => (item.id === editing ? entry : item))
      : [...state.promptTemplates, entry];
    savePromptTemplates(next);
    closeTemplateEditor();
    showCenterTip(editing ? '快捷短语已更新' : '快捷短语已添加', 'info');
  }

  function deletePromptTemplate(item) {
    if (!item) return;
    openConfirmDialog({
      title: '删除快捷短语',
      message: `确定删除「${item.name}」吗？`,
      confirmLabel: '删除',
      onConfirm: () => {
        savePromptTemplates(state.promptTemplates.filter((entry) => entry.id !== item.id));
        showCenterTip('已删除快捷短语', 'info');
      }
    });
  }

  function togglePromptTemplatePin(id) {
    const item = state.promptTemplates.find((entry) => entry.id === id);
    if (!item) return;
    if (!item.pinned && promptTemplatePinnedOthers(id) >= PROMPT_TEMPLATE_PIN_LIMIT) {
      showCenterTip(`最多置顶 ${PROMPT_TEMPLATE_PIN_LIMIT} 条快捷短语`, 'error');
      return;
    }
    savePromptTemplates(state.promptTemplates.map((entry) => (entry.id === id ? {...entry, pinned: !entry.pinned} : entry)));
  }

  function movePromptTemplate(id, delta) {
    const list = state.promptTemplates.slice();
    const index = list.findIndex((entry) => entry.id === id);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= list.length) return;
    [list[index], list[target]] = [list[target], list[index]];
    savePromptTemplates(list);
  }

  function renderTemplateManager() {
    const link = $('displayPromptTemplates');
    if (link) {
      const label = link.querySelector('span');
      const count = state.promptTemplates.length;
      if (label) label.textContent = count ? `管理快捷短语（${count}）` : '管理快捷短语';
    }
    const list = $('promptTemplatesList');
    if (!list) return;
    list.textContent = '';
    if (!state.promptTemplates.length) {
      list.append(el('p', 'cx-template-empty', '还没有快捷短语。点「新建」添加常用话术，之后在输入框输入 / 或点 + →「快捷短语」即可一键插入；置顶的模板会显示在输入框上方。'));
      return;
    }
    for (const item of state.promptTemplates) {
      const row = el('div', 'cx-template-row');
      row.dataset.id = item.id;
      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'cx-template-main';
      main.title = '点击编辑';
      main.append(el('strong', 'cx-template-name', item.name));
      main.append(el('span', 'cx-template-text', item.text.replace(/\s+/g, ' ').slice(0, 80)));
      main.addEventListener('click', () => openTemplateEditor(item.id));
      const tools = el('div', 'cx-template-tools');
      const pin = document.createElement('button');
      pin.type = 'button';
      pin.className = 'cx-template-tool';
      pin.dataset.active = item.pinned ? '1' : '0';
      pin.textContent = item.pinned ? '已置顶' : '置顶';
      pin.title = item.pinned ? '取消置顶' : `置顶（最多 ${PROMPT_TEMPLATE_PIN_LIMIT} 条）`;
      pin.addEventListener('click', () => togglePromptTemplatePin(item.id));
      const up = document.createElement('button');
      up.type = 'button';
      up.className = 'cx-template-tool';
      up.textContent = '↑';
      up.title = '上移';
      up.disabled = state.promptTemplates[0]?.id === item.id;
      up.addEventListener('click', () => movePromptTemplate(item.id, -1));
      const down = document.createElement('button');
      down.type = 'button';
      down.className = 'cx-template-tool';
      down.textContent = '↓';
      down.title = '下移';
      down.disabled = state.promptTemplates[state.promptTemplates.length - 1]?.id === item.id;
      down.addEventListener('click', () => movePromptTemplate(item.id, 1));
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'cx-template-tool cx-template-del';
      del.textContent = '删除';
      del.title = '删除快捷短语';
      del.addEventListener('click', () => deletePromptTemplate(item));
      tools.append(pin, up, down, del);
      row.append(main, tools);
      list.append(row);
    }
  }

  // ---------- 收藏消息（ui settings favorites，跨会话收藏夹） ----------
  function normalizeFavorites(value) {
    if (!Array.isArray(value)) return [];
    const out = [];
    const seen = new Set();
    for (const item of value) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      if (out.length >= FAVORITE_LIMIT) break;
      const conversationId = String(item.conversationId ?? '').trim().slice(0, 160);
      const stepId = String(item.stepId ?? '').trim().slice(0, 200);
      const kind = item.kind === 'user' ? 'user' : (item.kind === 'round' ? 'round' : '');
      const snippet = String(item.snippet ?? '').replace(/\s+/g, ' ').trim().slice(0, FAVORITE_SNIPPET_MAX);
      if (!conversationId || !stepId || !kind || !snippet) continue;
      const key = `${conversationId}\u0000${stepId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const createdAt = Number(item.createdAt);
      out.push({
        conversationId,
        stepId,
        kind,
        snippet,
        title: String(item.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 100),
        createdAt: Number.isFinite(createdAt) && createdAt > 0 ? Math.floor(createdAt) : 0
      });
    }
    return out;
  }

  function loadFavorites() {
    try {
      const raw = localStorage.getItem(FAVORITES_STORAGE);
      if (raw) return normalizeFavorites(JSON.parse(raw));
    } catch { /* storage is optional */ }
    return [];
  }

  function saveFavoritesLocal() {
    try { localStorage.setItem(FAVORITES_STORAGE, JSON.stringify(state.favorites)); } catch { /* optional */ }
  }

  function applyFavoritesRemote(value) {
    const next = normalizeFavorites(value);
    if (JSON.stringify(next) === JSON.stringify(state.favorites)) return false;
    state.favorites = next;
    saveFavoritesLocal();
    renderFavoritesModal();
    return true;
  }

  function saveFavorites(next, {sync = true} = {}) {
    const normalized = normalizeFavorites(next);
    const before = JSON.stringify(state.favorites);
    state.favorites = normalized;
    saveFavoritesLocal();
    if (JSON.stringify(normalized) !== before && sync) queueSettingSync('favorites', state.favorites);
    renderFavoritesModal();
    return normalized;
  }

  function findFavoriteMessage(conversationId, stepId) {
    return state.favorites.find((item) => item.conversationId === conversationId && item.stepId === stepId) || null;
  }

  function sessionTitleForFavorite(conversationId) {
    const id = String(conversationId || '').trim();
    if (!id) return '';
    let fallback = '';
    const consider = (session) => {
      if (fallback || !session || session.id !== id) return;
      fallback = String(session.title || '');
    };
    const data = state.data || state.caches?.overview?.data || null;
    for (const project of data?.projects || []) {
      for (const session of project?.sessions || []) consider(session);
    }
    for (const session of data?.active || []) consider(session);
    if (!fallback && state.projectExtra && typeof state.projectExtra.values === 'function') {
      for (const extras of state.projectExtra.values()) {
        for (const session of extras?.sessions || []) consider(session);
      }
    }
    if (!fallback && state.data?.trace?.conversation) {
      const trace = state.data.trace;
      if (String(trace.conversation.id || '') === id) fallback = String(trace.conversation.title || '');
    }
    return (sessionDisplayName(id, fallback) || fallback || '').slice(0, 100);
  }

  function toggleFavoriteMessage(step, conversationId) {
    if (!step || !conversationId) return false;
    const stepId = stepNodeKey(step);
    const existing = findFavoriteMessage(conversationId, stepId);
    if (existing) {
      saveFavorites(state.favorites.filter((item) => !(item.conversationId === conversationId && item.stepId === stepId)));
      showCenterTip('已取消收藏', 'info');
      return false;
    }
    const snippet = messageStepText(step).replace(/\s+/g, ' ').trim().slice(0, FAVORITE_SNIPPET_MAX);
    if (!snippet) {
      showCenterTip('这条消息没有可收藏的文本', 'error');
      return false;
    }
    if (state.favorites.length >= FAVORITE_LIMIT) {
      showCenterTip(`收藏夹最多保存 ${FAVORITE_LIMIT} 条`, 'error');
      return false;
    }
    const entry = {
      conversationId: String(conversationId),
      stepId,
      kind: step.kind === 'user' ? 'user' : 'round',
      snippet,
      title: sessionTitleForFavorite(conversationId),
      createdAt: Date.now()
    };
    saveFavorites([entry, ...state.favorites]);
    showCenterTip('已收藏', 'info');
    return true;
  }

  function openFavoritesModal() {
    const modal = $('favoritesModal');
    if (!modal) return;
    renderFavoritesModal();
    modal.hidden = false;
    void modal.offsetWidth;
    trackOverlayOpen('favoritesModal', closeFavoritesModal);
  }

  function closeFavoritesModal() {
    const modal = $('favoritesModal');
    if (!modal || modal.hidden) {
      trackOverlayClosed('favoritesModal');
      return;
    }
    modal.hidden = true;
    trackOverlayClosed('favoritesModal');
  }

  function scrollToFavoriteStep(conversationId, stepId) {
    let tries = 0;
    const attempt = () => {
      tries += 1;
      if (state.conversation !== conversationId) return;
      const safe = String(stepId || '').replace(/["\\]/g, '\\$&');
      const node = document.querySelector(`#timeline [data-step-key="${safe}"]`);
      if (node) {
        try { node.scrollIntoView({block: 'center', behavior: 'smooth'}); } catch { /* ignore */ }
        node.classList.add('cx-step-flash');
        setTimeout(() => node.classList.remove('cx-step-flash'), 1600);
        return;
      }
      if (tries < 8) setTimeout(attempt, 350);
    };
    setTimeout(attempt, 350);
  }

  function renderFavoritesModal() {
    const link = $('displayFavorites');
    if (link) {
      const label = link.querySelector('span');
      const count = state.favorites.length;
      if (label) label.textContent = count ? `查看收藏夹（${count}）` : '查看收藏夹';
    }
    const list = $('favoritesList');
    if (!list) return;
    const subtitle = $('favoritesSubtitle');
    if (subtitle) subtitle.textContent = state.favorites.length ? `共 ${state.favorites.length} 条` : '';
    list.textContent = '';
    if (!state.favorites.length) {
      list.append(el('p', 'cx-template-empty', '还没有收藏的消息。长按任意消息（用户或助手）选择「收藏消息」，之后可在这里跨会话查看并跳回原会话。'));
      return;
    }
    for (const item of state.favorites) {
      const row = el('div', 'cx-favorite-row');
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'cx-favorite-main';
      open.title = '打开原会话';
      const head = el('span', 'cx-favorite-head');
      const title = sessionTitleForFavorite(item.conversationId) || item.title || item.conversationId;
      head.append(el('strong', 'cx-favorite-title', title));
      if (item.kind === 'user') head.append(el('span', 'cx-favorite-kind', '我'));
      const snippet = el('span', 'cx-favorite-snippet', item.snippet);
      const meta = el('span', 'cx-favorite-meta', item.createdAt ? clockText(item.createdAt) : '');
      open.append(head, snippet, meta);
      open.addEventListener('click', () => {
        closeFavoritesModal();
        navigateTo(item.conversationId);
        scrollToFavoriteStep(item.conversationId, item.stepId);
      });
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'cx-favorite-del';
      del.title = '取消收藏';
      del.setAttribute('aria-label', '取消收藏');
      del.append(svgIcon('trash'));
      del.addEventListener('click', () => {
        saveFavorites(state.favorites.filter((entry) => !(entry.conversationId === item.conversationId && entry.stepId === item.stepId)));
        showCenterTip('已取消收藏', 'info');
      });
      row.append(open, del);
      list.append(row);
    }
  }

  // ---------- 会话输入框 · 项目说明注入（项目组说明/约束 + 项目绝对路径与说明） ----------
  const projectNotesUi = {selected: new Set(), includeGroup: false, workspace: '', currentGroupId: ''};

  function composerWorkspaceTarget() {
    const context = composerContext();
    return String(context?.workspace || state.newSessionDraft?.workspace || '').trim();
  }

  // 把项目按所属项目组分组：当前会话所属项目组排最前（同项目组优先），
  // 其余按 layout.groups 顺序，未分组项目放最后。
  function projectGroupsForInjection(workspace) {
    const projects = expandedProjectEntries().map((entry) => entry.project).filter((project) => project && project.key);
    const byGroup = new Map();
    const ungrouped = [];
    for (const project of projects) {
      const groupId = projectGroupIdFor(project.key);
      if (groupId && projectGroupById(groupId)) {
        if (!byGroup.has(groupId)) byGroup.set(groupId, []);
        byGroup.get(groupId).push(project);
      } else {
        ungrouped.push(project);
      }
    }
    const currentGroupId = workspace ? projectGroupIdFor(workspace) : '';
    const result = [];
    for (const group of state.projectLayout?.groups || []) {
      const list = byGroup.get(group.id) || [];
      if (!list.length && group.id !== currentGroupId) continue;
      result.push({groupId: group.id, group, projects: list});
    }
    result.sort((a, b) => (a.groupId === currentGroupId ? 0 : 1) - (b.groupId === currentGroupId ? 0 : 1));
    if (ungrouped.length) {
      result.push({groupId: '', group: {id: '', name: '未分组项目', note: '', constraints: ''}, projects: ungrouped});
    }
    return result;
  }

  function openProjectNotesModal() {
    const modal = $('projectNotesModal');
    if (!modal) return;
    const workspace = composerWorkspaceTarget();
    const currentGroupId = workspace ? projectGroupIdFor(workspace) : '';
    projectNotesUi.workspace = workspace;
    projectNotesUi.currentGroupId = currentGroupId;
    projectNotesUi.selected = new Set();
    const group = projectGroupById(currentGroupId);
    projectNotesUi.includeGroup = Boolean(group && (group.note || group.constraints));
    if (workspace && (state.data?.projects || []).some((project) => project.key === workspace)) {
      projectNotesUi.selected.add(workspace);
    }
    renderProjectNotesBody();
    modal.hidden = false;
    trackOverlayOpen('projectNotesModal', closeProjectNotesModal);
  }

  function closeProjectNotesModal() {
    const modal = $('projectNotesModal');
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    trackOverlayClosed('projectNotesModal');
  }

  function projectNotesCheckItem(project) {
    const label = document.createElement('label');
    label.className = 'cx-notes-item';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = projectNotesUi.selected.has(project.key);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) projectNotesUi.selected.add(project.key);
      else projectNotesUi.selected.delete(project.key);
      updateProjectNotesFooter();
    });
    const text = el('span', 'cx-notes-item-body');
    const head = el('span', 'cx-notes-item-head');
    head.append(el('span', 'cx-notes-item-name', projectDisplayName(project)));
    if (project.key === projectNotesUi.workspace) head.append(el('span', 'cx-notes-item-tag', '当前会话'));
    text.append(head);
    text.append(el('span', 'cx-notes-item-path', project.path || project.key));
    const note = projectNoteFor(project.key);
    if (note) {
      const noteNode = el('span', 'cx-notes-item-note', note.replace(/\s+/g, ' '));
      noteNode.title = note;
      text.append(noteNode);
    } else {
      text.append(el('span', 'cx-notes-item-note is-empty', '未设置项目说明'));
    }
    label.append(checkbox, text);
    return label;
  }

  function renderProjectNotesBody() {
    const body = $('projectNotesBody');
    if (!body) return;
    body.textContent = '';
    const blocks = projectGroupsForInjection(projectNotesUi.workspace);
    if (!blocks.length) {
      body.append(el('p', 'cx-notes-empty', '还没有可用项目：请先在左侧栏添加项目并设置项目说明。'));
      updateProjectNotesFooter();
      return;
    }
    const currentGroupId = projectNotesUi.currentGroupId;
    for (const block of blocks) {
      const isCurrentGroup = Boolean(block.groupId && block.groupId === currentGroupId);
      const section = el('section', 'cx-notes-section');
      if (isCurrentGroup) section.dataset.current = '1';
      const head = el('div', 'cx-notes-section-head');
      head.append(el('strong', 'cx-notes-section-title', block.group.name || '项目组'));
      if (isCurrentGroup) head.append(el('span', 'cx-notes-item-tag', '本项目组'));
      section.append(head);
      // 所属项目组的说明与约束：仅当前会话所属项目组提供注入
      if (isCurrentGroup && (block.group.note || block.group.constraints)) {
        const groupBox = document.createElement('label');
        groupBox.className = 'cx-notes-group-box';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = projectNotesUi.includeGroup;
        checkbox.addEventListener('change', () => {
          projectNotesUi.includeGroup = checkbox.checked;
          updateProjectNotesFooter();
        });
        const info = el('span', 'cx-notes-group-info');
        info.append(el('strong', 'cx-notes-group-title', '项目组说明与约束'));
        if (block.group.note) info.append(el('span', 'cx-notes-group-line', `说明：${block.group.note}`));
        if (block.group.constraints) info.append(el('span', 'cx-notes-group-line', `约束：${block.group.constraints}`));
        groupBox.append(checkbox, info);
        section.append(groupBox);
      }
      if (block.projects.length) {
        const keys = block.projects.map((project) => project.key);
        const allSelected = keys.every((key) => projectNotesUi.selected.has(key));
        const tools = el('div', 'cx-notes-section-tools');
        const selectAll = document.createElement('button');
        selectAll.type = 'button';
        selectAll.className = 'cx-notes-select-all';
        selectAll.textContent = allSelected ? '取消全选本组' : `全选本组（${countText(block.projects.length)}）`;
        selectAll.addEventListener('click', () => {
          if (allSelected) for (const key of keys) projectNotesUi.selected.delete(key);
          else for (const key of keys) projectNotesUi.selected.add(key);
          renderProjectNotesBody();
        });
        tools.append(selectAll);
        section.append(tools);
        const listBox = el('div', 'cx-notes-list');
        for (const project of block.projects) listBox.append(projectNotesCheckItem(project));
        section.append(listBox);
      } else if (block.groupId) {
        section.append(el('div', 'cx-notes-group-empty', '该组暂无项目'));
      }
      body.append(section);
    }
    updateProjectNotesFooter();
  }

  function projectNotesPayload() {
    let group = null;
    if (projectNotesUi.includeGroup) {
      const current = projectGroupById(projectNotesUi.currentGroupId);
      if (current && (current.note || current.constraints)) group = current;
    }
    const projects = [];
    const seen = new Set();
    for (const block of projectGroupsForInjection(projectNotesUi.workspace)) {
      for (const project of block.projects) {
        if (!projectNotesUi.selected.has(project.key) || seen.has(project.key)) continue;
        seen.add(project.key);
        projects.push(project);
      }
    }
    return {group, projects};
  }

  // 注入文本：标题固定【相关项目说明】，项目组小节在前、项目小节按选择顺序罗列（分组小节式）。
  function buildProjectNotesText({group, projects}) {
    const lines = ['【相关项目说明】'];
    if (group) {
      lines.push('', `项目组：${group.name || '项目组'}`);
      if (group.note) lines.push(`说明：${group.note}`);
      if (group.constraints) lines.push(`约束：${group.constraints}`);
    }
    for (const project of projects) {
      lines.push('', `项目：${projectDisplayName(project)}`, `路径：${project.path || project.key}`);
      const note = projectNoteFor(project.key);
      if (note) lines.push(`说明：${note}`);
    }
    return lines.join('\n');
  }

  function updateProjectNotesFooter() {
    const button = $('projectNotesInsert');
    if (!button) return;
    const payload = projectNotesPayload();
    button.disabled = !payload.group && !payload.projects.length;
  }

  function insertProjectNotes() {
    const payload = projectNotesPayload();
    if (!payload.group && !payload.projects.length) return;
    const text = buildProjectNotesText(payload);
    closeProjectNotesModal();
    const target = insertComposerText(text);
    if (target) {
      try { target.focus(); } catch { /* ignore */ }
    }
    showCenterTip('已注入项目说明', 'info');
  }

  // ---------- 服务端目录选择器（新建会话：选择服务端电脑上的任意目录路径） ----------
  const dirPickerUi = {path: '', parent: '', home: '', dirs: [], truncated: false, loading: false, error: '', onSelect: null, token: 0};

  function openDirPicker({initial = '', onSelect = null} = {}) {
    const modal = $('dirPickerModal');
    if (!modal) return;
    dirPickerUi.onSelect = typeof onSelect === 'function' ? onSelect : null;
    const input = $('dirPickerPath');
    if (input) input.value = '';
    dirPickerUi.path = '';
    dirPickerUi.parent = '';
    dirPickerUi.dirs = [];
    dirPickerUi.error = '';
    modal.hidden = false;
    trackOverlayOpen('dirPickerModal', closeDirPicker);
    void loadDirPicker(initial || '', {fallback: true});
  }

  function closeDirPicker() {
    const modal = $('dirPickerModal');
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    dirPickerUi.token += 1;
    dirPickerUi.onSelect = null;
    trackOverlayClosed('dirPickerModal');
  }

  async function loadDirPicker(path, {fallback = false} = {}) {
    const token = ++dirPickerUi.token;
    dirPickerUi.loading = true;
    dirPickerUi.error = '';
    renderDirPicker();
    try {
      const query = path ? `?path=${encodeURIComponent(path)}` : '';
      const data = await apiJson(`api/execution/dirs${query}`);
      if (token !== dirPickerUi.token) return;
      dirPickerUi.path = String(data?.path || '');
      dirPickerUi.parent = String(data?.parent || '');
      dirPickerUi.home = String(data?.home || '');
      dirPickerUi.dirs = Array.isArray(data?.dirs) ? data.dirs : [];
      dirPickerUi.truncated = Boolean(data?.truncated);
      dirPickerUi.loading = false;
      renderDirPicker();
    } catch (error) {
      if (token !== dirPickerUi.token) return;
      // 初始目录不可用（工作目录已被删除等）：自动回退到主目录，仍可浏览选择。
      if (fallback && String(path || '').trim()) {
        void loadDirPicker('');
        return;
      }
      dirPickerUi.loading = false;
      dirPickerUi.error = String(error?.message || error);
      renderDirPicker();
    }
  }

  function renderDirPicker() {
    const pathInput = $('dirPickerPath');
    if (pathInput && document.activeElement !== pathInput) pathInput.value = dirPickerUi.path;
    const up = $('dirPickerUp');
    if (up) up.disabled = !dirPickerUi.parent || dirPickerUi.loading;
    const home = $('dirPickerHome');
    if (home) home.disabled = !dirPickerUi.home || dirPickerUi.loading;
    const choose = $('dirPickerSelect');
    if (choose) {
      choose.disabled = !dirPickerUi.path || dirPickerUi.loading;
      choose.title = dirPickerUi.path ? `选择目录：${dirPickerUi.path}` : '请先打开一个目录';
    }
    const hint = $('dirPickerHint');
    if (hint) hint.textContent = dirPickerUi.path ? `当前目录：${dirPickerUi.path}` : '';
    const list = $('dirPickerList');
    if (!list) return;
    list.textContent = '';
    if (dirPickerUi.loading) {
      list.append(el('div', 'cx-dir-empty', '正在读取目录…'));
      return;
    }
    if (dirPickerUi.error) {
      list.append(el('div', 'cx-dir-empty cx-dir-error', dirPickerUi.error));
      return;
    }
    if (!dirPickerUi.dirs.length) {
      list.append(el('div', 'cx-dir-empty', '该目录下没有子目录，可直接选择当前目录'));
      return;
    }
    for (const dir of dirPickerUi.dirs) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'cx-dir-item';
      item.title = dir.path || dir.name || '';
      item.append(svgIcon('folder'), el('span', 'cx-dir-name', dir.name || dir.path || ''));
      item.addEventListener('click', () => { void loadDirPicker(dir.path || dir.name); });
      list.append(item);
    }
    if (dirPickerUi.truncated) {
      list.append(el('div', 'cx-dir-empty', '子目录过多，仅显示前一部分；可直接输入路径跳转'));
    }
  }

  function submitDirPickerInput() {
    const input = $('dirPickerPath');
    const value = String(input?.value || '').trim();
    if (!value) return;
    void loadDirPicker(value);
  }

  function confirmDirPicker() {
    if (!dirPickerUi.path || dirPickerUi.loading) return;
    const onSelect = dirPickerUi.onSelect;
    const path = dirPickerUi.path;
    closeDirPicker();
    if (onSelect) onSelect(path);
  }

  // ---------- 消息引用回复（纯前端文本引用：发送时拼 > 引用块） ----------
  const QUOTE_TEXT_MAX = 300;

  function setComposerQuote(step) {
    const text = messageStepText(step).replace(/\r\n/g, '\n').trim();
    if (!text) return false;
    state.composerQuote = {
      stepId: stepNodeKey(step),
      kind: step.kind === 'user' ? 'user' : 'round',
      text: text.length > QUOTE_TEXT_MAX ? `${text.slice(0, QUOTE_TEXT_MAX)}…` : text
    };
    renderComposerQuote();
    return true;
  }

  function clearComposerQuote({silent = false} = {}) {
    if (!state.composerQuote) return;
    state.composerQuote = null;
    renderComposerQuote();
    if (!silent) showCenterTip('已取消引用', 'info');
  }

  function composeQuotedText(quote, text) {
    const body = String(text || '');
    if (!quote?.text) return body;
    const block = String(quote.text).split('\n').map((line) => `> ${line}`).join('\n');
    return body.trim() ? `${block}\n\n${body}` : block;
  }

  function renderComposerQuote() {
    const quote = state.composerQuote;
    for (const [barId, textId] of [['composerQuote', 'composerQuoteText'], ['composerFullscreenQuote', 'composerFullscreenQuoteText']]) {
      const bar = $(barId);
      if (!bar) continue;
      bar.hidden = !quote;
      if (!quote) continue;
      bar.dataset.kind = quote.kind || '';
      const textNode = $(textId);
      if (textNode) textNode.textContent = quote.text.replace(/\s+/g, ' ').slice(0, 120);
    }
  }

  // ---------- 会话总结 / 交接（POST api/execution/sessions/summary） ----------
  const summaryUi = {conversationId: '', summary: '', loading: false, error: '', controller: null};

  function workspaceForConversation(conversationId) {
    const id = String(conversationId || '').trim();
    if (!id) return '';
    try {
      const context = composerContext();
      if (context && !context.draft && context.conversationId === id && context.workspace) return String(context.workspace);
    } catch { /* ignore */ }
    const data = state.data || state.caches?.overview?.data || null;
    for (const project of data?.projects || []) {
      if ((project.sessions || []).some((session) => session?.id === id)) return String(project.path || '');
    }
    return '';
  }

  function renderSessionSummaryModal() {
    const status = $('sessionSummaryStatus');
    const content = $('sessionSummaryContent');
    const copyBtn = $('sessionSummaryCopy');
    const continueBtn = $('sessionSummaryContinue');
    const regen = $('sessionSummaryRegenerate');
    if (status) {
      const showStatus = summaryUi.loading || Boolean(summaryUi.error);
      status.hidden = !showStatus;
      status.dataset.kind = summaryUi.error ? 'error' : 'loading';
      status.textContent = summaryUi.error || (summaryUi.loading ? '正在总结当前会话，请稍候…' : '');
    }
    if (content) {
      content.textContent = '';
      if (summaryUi.summary) content.append(renderMarkdown(summaryUi.summary));
    }
    if (copyBtn) copyBtn.disabled = !summaryUi.summary;
    if (continueBtn) continueBtn.disabled = !summaryUi.summary;
    if (regen) regen.disabled = summaryUi.loading;
  }

  async function runSessionSummary() {
    const conversationId = summaryUi.conversationId;
    if (!conversationId) return;
    if (summaryUi.controller) {
      try { summaryUi.controller.abort(); } catch { /* ignore */ }
    }
    const controller = new AbortController();
    summaryUi.controller = controller;
    summaryUi.loading = true;
    summaryUi.error = '';
    summaryUi.summary = '';
    renderSessionSummaryModal();
    try {
      const response = await apiFetch('api/execution/sessions/summary', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({conversation: conversationId}),
        signal: controller.signal
      });
      let data = null;
      try { data = await response.json(); } catch { /* handled below */ }
      if (!response.ok || !data || data.ok === false) throw new Error(data?.error || `HTTP ${response.status}`);
      if (summaryUi.controller !== controller) return;
      summaryUi.summary = String(data.summary || '');
      summaryUi.loading = false;
      renderSessionSummaryModal();
    } catch (error) {
      if (error?.name === 'AbortError') return;
      if (summaryUi.controller !== controller) return;
      summaryUi.loading = false;
      summaryUi.error = String(error?.message || error);
      renderSessionSummaryModal();
    }
  }

  function closeSessionSummary() {
    const modal = $('sessionSummaryModal');
    if (summaryUi.controller) {
      try { summaryUi.controller.abort(); } catch { /* ignore */ }
      summaryUi.controller = null;
    }
    summaryUi.loading = false;
    if (!modal || modal.hidden) {
      trackOverlayClosed('sessionSummaryModal');
      return;
    }
    modal.hidden = true;
    trackOverlayClosed('sessionSummaryModal');
  }

  function openSessionSummary() {
    const conversationId = currentTraceConversationId();
    if (!conversationId) {
      showCenterTip('请先打开一个会话', 'error');
      return;
    }
    const modal = $('sessionSummaryModal');
    if (!modal) return;
    summaryUi.conversationId = conversationId;
    summaryUi.summary = '';
    summaryUi.error = '';
    renderSessionSummaryModal();
    modal.hidden = false;
    void modal.offsetWidth;
    trackOverlayOpen('sessionSummaryModal', closeSessionSummary);
    void runSessionSummary();
  }

  async function copySessionSummary() {
    if (!summaryUi.summary) return;
    const ok = await copyTextToClipboard(summaryUi.summary);
    showCenterTip(ok ? '已复制总结' : '复制失败，请重试', ok ? 'info' : 'error');
  }

  async function continueFromSummary() {
    const summary = summaryUi.summary;
    if (!summary) return;
    const workspace = workspaceForConversation(summaryUi.conversationId);
    if (!workspace) {
      showCenterTip('未找到会话工作区，无法新建会话', 'error');
      return;
    }
    const button = $('sessionSummaryContinue');
    if (button) button.disabled = true;
    try {
      // 新会话必须显式带模型：缺 modelId 时 Agent Host 会回退到官方默认模型
      // （桥接不提供），会话不会进入执行也不会落库，页面只会停在「启动中」。
      let options = state.composerOptions;
      if (!options || !(options.models || []).length) {
        try { options = await loadOptions({workspace}); } catch { options = null; }
      }
      const models = options?.models || [];
      const model = models.find((item) => item.id === state.composerModel)
        || models.find((item) => item.id === options?.defaultModelId)
        || models[0]
        || null;
      if (!model) throw new Error('未读取到可用模型，请稍后重试');
      const mode = state.composerMode || 'agent';
      const parameters = buildModelParameters(model, readComposerParameterValues());
      const text = `接手之前会话，以下是之前会话的总结：\n\n${summary}\n\n请基于以上内容继续未完成的工作。`;
      const result = await apiJson('api/execution/sessions/new', {
        method: 'POST',
        body: {workspace, mode, modelId: model.id, parameters, text}
      });
      closeSessionSummary();
      showCenterTip('已创建新会话', 'info');
      if (result?.ready === false) openPendingConversation(result.conversationId);
      else navigateTo(result.conversationId);
      refreshNow({overview: true, live: true, trace: true});
    } catch (error) {
      showCenterTip(String(error?.message || error), 'error');
      if (button) button.disabled = false;
    }
  }

  function updateSummaryEntry() {
    const visible = state.pane === 'detail' && Boolean(state.conversation || state.activeConversationId);
    for (const id of ['sessionSummaryOpen', 'sessionOutlineOpen']) {
      const button = $(id);
      if (button) button.hidden = !visible;
    }
  }

  // ---------- 对话大纲：列出每轮用户消息，点击跳转高亮（分页窗口外自动补拉更早） ----------
  function outlineUserSteps() {
    const steps = Array.isArray(state.data?.trace?.steps) ? state.data.trace.steps : [];
    return steps.filter((step) => step.kind === 'user' && messageStepText(step).trim());
  }

  function outlineSnippet(text) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    return clean.length > 80 ? `${clean.slice(0, 80)}…` : clean;
  }

  function renderSessionOutlineModal() {
    const list = $('sessionOutlineList');
    if (!list) return;
    const steps = outlineUserSteps();
    const subtitle = $('sessionOutlineSubtitle');
    if (subtitle) subtitle.textContent = steps.length ? `共 ${steps.length} 轮` : '';
    list.textContent = '';
    if (!steps.length) {
      list.append(el('p', 'cx-template-empty', '这个会话还没有用户消息。'));
      return;
    }
    steps.forEach((step, index) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'cx-outline-row';
      row.dataset.stepKey = stepNodeKey(step);
      row.append(el('span', 'cx-outline-index', String(index + 1)));
      const copy = el('span', 'cx-outline-copy');
      copy.append(el('span', 'cx-outline-text', outlineSnippet(messageStepText(step))));
      copy.append(el('span', 'cx-outline-time', clockText(step.at)));
      row.append(copy);
      row.addEventListener('click', () => { void jumpToOutlineStep(step); });
      list.append(row);
    });
  }

  function openSessionOutline() {
    if (!currentTraceConversationId()) {
      showCenterTip('请先打开一个会话', 'error');
      return;
    }
    const modal = $('sessionOutlineModal');
    if (!modal) return;
    renderSessionOutlineModal();
    modal.hidden = false;
    void modal.offsetWidth;
    trackOverlayOpen('sessionOutlineModal', closeSessionOutline);
  }

  function closeSessionOutline() {
    const modal = $('sessionOutlineModal');
    if (!modal || modal.hidden) {
      trackOverlayClosed('sessionOutlineModal');
      return;
    }
    modal.hidden = true;
    trackOverlayClosed('sessionOutlineModal');
  }

  function outlineStepNode(key) {
    const record = timelineNodes.get(key);
    if (record?.node?.isConnected) return record.node;
    const safe = String(key || '').replace(/["\\]/g, '\\$&');
    return document.querySelector(`#timeline [data-step-key="${safe}"]`);
  }

  function flashTimelineNode(node) {
    if (!node) return;
    // 跳出粘底跟随：否则后续轮询/SSE 渲染会把视图重新拉回底部
    state.stickBottom = false;
    try { node.scrollIntoView({block: 'center', behavior: 'smooth'}); } catch { /* ignore */ }
    node.classList.add('cx-step-flash');
    setTimeout(() => node.classList.remove('cx-step-flash'), 1600);
  }

  async function jumpToOutlineStep(step) {
    const key = stepNodeKey(step);
    const conversationId = currentTraceConversationId();
    closeSessionOutline();
    // 移动端浮层关闭会 history.go(-1) 回退历史条目：浏览器随之恢复该条目的滚动位置，
    // 等回退稳定后再滚动，避免跳转被滚动恢复覆盖。
    if (isMobileView()) await new Promise((resolve) => setTimeout(resolve, 300));
    let node = outlineStepNode(key);
    if (!node) {
      // 目标消息在时间线分页窗口之外：自动循环补拉更早内容（最多 8 次）
      showCenterTip('正在加载更早的消息…', 'info');
      let guard = 0;
      while (!node && guard < 8) {
        const entry = state.caches.conversations.get(conversationId);
        if (!entry?.window?.hasMore) break;
        const ok = await loadOlder({auto: false});
        if (!ok) break;
        guard += 1;
        node = outlineStepNode(key);
      }
    }
    if (!node) {
      showCenterTip('未在当前时间线中找到这条消息，可先点击顶部「加载更早」', 'info');
      return;
    }
    flashTimelineNode(node);
  }

  function homeSessionCandidates(data) {
    const map = new Map();
    const consider = (session, projectName, projectKey) => {
      if (!session?.id) return;
      const id = String(session.id);
      const updatedAt = Number(session.updatedAt) || 0;
      const name = String(session.projectName || projectName || '').trim();
      const key = String(session.projectKey || projectKey || '').trim();
      const existing = map.get(id);
      if (existing) {
        if (!existing.projectName && name) existing.projectName = name;
        if (!existing.projectKey && key) existing.projectKey = key;
        if (session.running) existing.running = true;
        if (updatedAt > existing.updatedAt) existing.updatedAt = updatedAt;
        if (!existing.status && session.status) existing.status = String(session.status);
        if (!existing.title && session.title) existing.title = String(session.title);
        return;
      }
      map.set(id, {
        id,
        title: String(session.title || ''),
        running: Boolean(session.running),
        status: String(session.status || ''),
        updatedAt,
        projectName: name,
        projectKey: key
      });
    };
    for (const project of data?.projects || []) {
      for (const session of project?.sessions || []) consider(session, project?.name, project?.key);
    }
    for (const session of data?.active || []) consider(session, '', session.projectKey);
    return [...map.values()];
  }

  function homeLastSession(candidates) {
    let best = null;
    for (const session of candidates) {
      if (!best || session.updatedAt > best.updatedAt
        || (session.updatedAt === best.updatedAt && session.id < best.id)) best = session;
    }
    return best;
  }

  function homeActiveSessions(candidates, nowMs) {
    return candidates
      .filter((session) => session.running
        || (session.updatedAt > 0 && nowMs - session.updatedAt <= HOME_ACTIVE_WINDOW_MS))
      .sort((a, b) => Number(b.running) - Number(a.running)
        || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  }

  function homeSessionCard(session, kind, nowMs) {
    const button = el('button', 'cx-home-card');
    button.type = 'button';
    if (kind) button.dataset.kind = kind;
    button.dataset.id = session.id;
    const title = sessionDisplayName(session.id, session.title) || '（无标题）';
    const top = el('span', 'cx-home-card-top');
    const dot = el('span', 'cx-dot');
    dot.dataset.state = sessionDotState(session);
    top.append(dot, el('span', 'cx-home-card-title', title));
    const tagChip = sessionTagChip(session.id);
    if (tagChip) top.append(tagChip);
    const meta = el('span', 'cx-home-card-meta', [
      projectDisplayNameByKey(session.projectKey, session.projectName),
      statusLabel(session.status, session.running),
      relativeText(Math.max(0, nowMs - session.updatedAt))
    ].filter(Boolean).join(' · '));
    const chevron = el('span', 'cx-home-card-chevron');
    chevron.append(svgIcon('chevron'));
    const pendingFlags = pendingFlagsRow(session.id, 'cx-home-card-flags');
    if (pendingFlags) button.append(top, meta, pendingFlags, chevron);
    else button.append(top, meta, chevron);
    const projectName = projectDisplayNameByKey(session.projectKey, session.projectName);
    button.title = `${title}${projectName ? `\n${projectName}` : ''}`;
    button.addEventListener('click', () => navigateTo(session.id));
    return button;
  }

  function scheduleHomeQuickRefresh() {
    if (homeQuickTimer) clearTimeout(homeQuickTimer);
    homeQuickTimer = null;
    if (state.pane !== 'home') return;
    const quick = $('homeQuick');
    if (!quick || quick.hidden) return;
    homeQuickTimer = setTimeout(() => {
      homeQuickTimer = null;
      if (state.pane !== 'home') return;
      if (document.hidden) { scheduleHomeQuickRefresh(); return; }
      renderHomeSections(state.data);
    }, HOME_QUICK_REFRESH_MS);
  }

  function refreshHomeSections() {
    if (state.pane !== 'home') return;
    if (state.data) renderHomeSections(state.data);
  }

  function renderHomeSections(data = state.data) {
    const quick = $('homeQuick');
    if (!quick) return;
    if (state.pane !== 'home') return;
    const settings = normalizeHomeSections(state.homeSections);
    const nowMs = Date.now() + state.clockOffset;
    const candidates = homeSessionCandidates(data);
    const last = settings.showLast ? homeLastSession(candidates) : null;
    const active = settings.showActive ? homeActiveSessions(candidates, nowMs) : [];
    const visible = state.homeActiveExpanded ? active : active.slice(0, settings.activeCount);
    const display = (session) => sessionDisplayName(session.id, session.title) || '（无标题）';
    const timeText = (session) => relativeText(Math.max(0, nowMs - session.updatedAt));
    const key = JSON.stringify({
      settings,
      expanded: state.homeActiveExpanded,
      last: last ? [last.id, display(last), projectDisplayNameByKey(last.projectKey, last.projectName), last.status, last.running, last.updatedAt, timeText(last), pendingSignature(last.id), sessionTagSignature(last.id)] : null,
      active: active.map((session) => [session.id, display(session), projectDisplayNameByKey(session.projectKey, session.projectName), session.status, session.running, session.updatedAt, timeText(session), pendingSignature(session.id), sessionTagSignature(session.id)]),
      visible: visible.length
    });
    if (key === state.homeQuickKey) {
      scheduleHomeQuickRefresh();
      return;
    }
    state.homeQuickKey = key;

    const lastBlock = $('homeLastBlock');
    const lastList = $('homeLastList');
    if (lastBlock && lastList) {
      lastBlock.hidden = !last;
      lastList.textContent = '';
      if (last) lastList.append(homeSessionCard(last, 'last', nowMs));
    }

    const activeBlock = $('homeActiveBlock');
    const activeList = $('homeActiveList');
    const more = $('homeActiveMore');
    const count = $('homeActiveCount');
    if (activeBlock && activeList) {
      activeBlock.hidden = !active.length;
      activeList.textContent = '';
      for (const session of visible) activeList.append(homeSessionCard(session, 'active', nowMs));
      if (count) count.textContent = active.length ? String(active.length) : '';
    }
    if (more) {
      const hasMore = active.length > settings.activeCount;
      more.hidden = !hasMore;
      more.setAttribute('aria-expanded', state.homeActiveExpanded ? 'true' : 'false');
      more.textContent = '';
      if (hasMore) {
        const remaining = Math.max(0, active.length - visible.length);
        more.append(el('span', '', state.homeActiveExpanded ? '收起' : `展开更多（其余 ${remaining} 个）`), svgIcon('chevronDown'));
      }
    }
    quick.hidden = !last && !active.length;
    scheduleHomeQuickRefresh();
  }

  function setDraftComposerLoading() {
    state.composerOptions = null;
    populateComposerModes(FALLBACK_MODES);
    const modelSelect = $('composerModel');
    if (modelSelect) {
      modelSelect.textContent = '';
      const option = document.createElement('option');
      option.value = '';
      option.textContent = '读取模型…';
      modelSelect.append(option);
      modelSelect.disabled = true;
    }
    for (const [fieldId] of COMPOSER_PARAM_FIELDS) {
      const select = $(fieldId);
      if (!select) continue;
      select.textContent = '';
      const option = document.createElement('option');
      option.value = '';
      option.textContent = '—';
      select.append(option);
      select.disabled = true;
    }
    updateComposerUsage();
  }

  function applyDraftComposerOptions(options, {preferSaved = false, mode = '', modelId = '', parameters = null} = {}) {
    const next = options && typeof options === 'object'
      ? options
      : {available: false, modes: FALLBACK_MODES, models: [], skills: [], commands: [], error: '读取模型失败'};
    state.composerOptions = next;
    const modes = next.modes?.length ? next.modes : FALLBACK_MODES;
    let wantedMode = mode || (preferSaved ? state.newSessionMode : '') || state.composerMode;
    if (!modes.some((item) => item.id === wantedMode)) {
      wantedMode = modes.some((item) => item.id === 'agent') ? 'agent' : (modes[0]?.id || 'agent');
    }
    state.composerMode = wantedMode;
    populateComposerModes(modes);
    const models = next.models || [];
    const modelSelect = $('composerModel');
    let chosen = null;
    if (modelSelect) {
      modelSelect.textContent = '';
      if (!models.length) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = next.error || '未读取到模型';
        modelSelect.append(option);
        modelSelect.disabled = true;
        state.composerModel = '';
      } else {
        modelSelect.disabled = false;
        for (const model of models) {
          const option = document.createElement('option');
          option.value = model.id;
          option.textContent = model.name;
          option.title = model.tagline ? `${model.name} · ${model.tagline}` : model.name;
          modelSelect.append(option);
        }
        const preferredIds = [modelId, preferSaved ? state.newSessionModel : '', state.composerModel].filter(Boolean);
        chosen = preferredIds.map((id) => models.find((item) => item.id === id)).find(Boolean)
          || models.find((item) => item.id === next.defaultModelId)
          || models[0];
        state.composerModel = chosen?.id || '';
        modelSelect.value = state.composerModel;
      }
    } else {
      chosen = models.find((item) => item.id === state.composerModel) || models[0] || null;
      state.composerModel = chosen?.id || '';
    }
    if (!chosen) {
      state.composerModel = '';
      applyComposerModel(null, {});
    } else {
      const savedParams = preferSaved ? state.newSessionParameters : null;
      const source = parameters
        || (savedParams && Object.keys(savedParams).length ? savedParams : null)
        || (Object.keys(state.composerParameters || {}).length ? state.composerParameters : null)
        || parameterMap(chosen.defaults || []);
      applyComposerModel(chosen, source);
    }
    renderComposerSettings();
    updateComposerUsage();
    updateComposerWorkspace();
  }

  async function loadDraftComposerOptions(workspace, {preferSaved = false} = {}) {
    const seq = ++homeDraftOptionsSeq;
    const target = String(workspace || '').trim();
    let options;
    try {
      options = await loadOptions({workspace: target});
    } catch (error) {
      options = {available: false, modes: FALLBACK_MODES, models: [], skills: [], commands: [], error: String(error?.message || error)};
    }
    if (seq !== homeDraftOptionsSeq) return;
    if (!state.newSessionDraft || String(state.newSessionDraft.workspace || '') !== target) return;
    applyDraftComposerOptions(options, {preferSaved});
  }

  function enterHomeDraft({workspace = '', resetInput = false, preferSaved = false, options = null, mode = '', modelId = '', parameters = null} = {}) {
    const target = String(workspace || state.newSessionDraft?.workspace || defaultHomeWorkspace()).trim();
    const existing = state.newSessionDraft;
    const changedWorkspace = !existing || String(existing.workspace || '') !== target;
    const input = $('composerInput');
    if (resetInput && input) input.value = '';
    if (!existing || resetInput) {
      clearAttachments(NEW_SESSION_DRAFT_ID);
      state.composerNote = '';
      state.composerNoteKind = 'info';
    }
    state.newSessionDraft = {workspace: target};
    state.composerConversation = NEW_SESSION_DRAFT_ID;
    state.newSessionWorkspace = target;
    if (mode) state.composerMode = FALLBACK_MODES.some((item) => item.id === mode) ? mode : state.composerMode;
    if (modelId) state.composerModel = modelId;
    if (parameters && typeof parameters === 'object') state.composerParameters = {...parameters};
    if (options) {
      applyDraftComposerOptions(options, {preferSaved, mode, modelId, parameters});
    } else {
      if (preferSaved && state.composerOptions) {
        // 回到首页草稿：按新会话偏好（最近一次会话的选择）刷新选项，而不是沿用
        // 停留在会话详情里的临时状态；模型列表缺失时下面会重新拉取。
        applyDraftComposerOptions(state.composerOptions, {preferSaved: true, mode, modelId, parameters});
      }
      const needsOptions = changedWorkspace || !state.composerOptions;
      const missingModels = !(state.composerOptions?.models || []).length;
      if (needsOptions || (preferSaved && missingModels)) {
        if (!state.composerOptions) setDraftComposerLoading();
        void loadDraftComposerOptions(target, {preferSaved});
      }
    }
    syncComposerHeight();
    updateComposer();
  }

  function openHome({workspace = '', resetInput = true} = {}) {
    if (state.sessionHistory.underDetail) cancelSessionHistoryUnderDetail();
    state.detailOrigin = '';
    const hadDrawer = sidebarDrawerOpen();
    if (hadDrawer) closeSidebarDrawer();
    const wasHome = state.pane === 'home';
    const target = String(workspace || (wasHome && state.newSessionDraft ? state.newSessionDraft.workspace : '') || defaultHomeWorkspace()).trim();
    if (state.pane !== 'home') state.pane = 'home';
    applyPane();
    if (!wasHome || !hadDrawer) syncUrl();
    const needReset = !wasHome || !state.newSessionDraft || resetInput || target !== String(state.newSessionDraft.workspace || '');
    if (needReset) enterHomeDraft({workspace: target, resetInput, preferSaved: true});
    closeUsagePop();
    const data = state.caches.overview?.data ? refreshView({render: false}) : state.data;
    if (data) {
      state.data = data;
      render(data);
    } else {
      updateComposer();
    }
    try { window.scrollTo({top: 0, behavior: 'auto'}); } catch { window.scrollTo(0, 0); }
    requestAnimationFrame(() => { try { if (!isMobileView()) $('composerInput')?.focus(); } catch { /* ignore */ } scheduleJump(); });
  }

  // 「新建会话」入口直接进入首页即新会话页：首条消息在输入框发送时创建会话。
  function startNewSessionDraft({workspace, mode, modelId, parameters, options}) {
    state.detailOrigin = '';
    state.pane = 'home';
    applyPane();
    enterHomeDraft({workspace: String(workspace || '').trim(), resetInput: true, options, mode, modelId, parameters});
    if (state.caches.overview?.data) {
      const data = refreshView({render: false});
      state.data = data;
      if (data) render(data);
    } else {
      updateComposer();
    }
    requestAnimationFrame(() => { try { $('composerInput')?.focus(); } catch { /* ignore */ } scheduleJump(); });
  }

  async function submitNewSession() {
    if (state.newSessionSending) return false;
    const workspace = $('newSessionWorkspace')?.value || state.newSessionWorkspace;
    const modelId = $('newSessionModel')?.value || state.newSessionModel;
    if (!workspace) { showNewSessionError('请选择工作区'); return false; }
    if (!modelId) { showNewSessionError('请选择模型'); return false; }
    state.newSessionSending = true;
    showNewSessionError('');
    const submit = $('newSessionSubmit');
    if (submit) {
      submit.disabled = true;
      submit.textContent = '准备中…';
    }
    try {
      let options = state.newSessionOptions;
      if (!options) {
        try { options = await loadOptions({workspace}); } catch { options = null; }
      }
      if (!options || !(options.models || []).some((item) => item.id === modelId)) {
        throw new Error('模型不可用，请重新选择');
      }
      state.newSessionSending = false;
      if (submit) {
        submit.disabled = false;
        submit.textContent = '开始会话';
      }
      saveNewSessionPrefs();
      const mode = state.newSessionMode;
      const parameters = {...state.newSessionParameters};
      closeNewSession();
      startNewSessionDraft({workspace, mode, modelId, parameters, options});
      return true;
    } catch (error) {
      state.newSessionSending = false;
      if (submit) {
        submit.disabled = false;
        submit.textContent = '开始会话';
      }
      showNewSessionError(String(error?.message || error));
      return false;
    }
  }

  function openPendingConversation(conversationId) {
    if (!conversationId) return;
    const fromList = state.pane === 'list' || state.pane === 'home';
    const previous = state.conversation;
    state.follow = false;
    const follow = $('followToggle');
    if (follow) follow.checked = false;
    state.conversation = conversationId;
    state.pane = 'detail';
    state.focusReturn = null;
    state.pendingConversation = conversationId;
    state.pendingStarted = Date.now();
    const entry = entryById(conversationId, {create: true});
    if (entry) {
      entry.pending = true;
      entry.exists = true;
      entry.trace = null;
      entry.traceEtag = '';
      entry.revision = '';
    }
    if (state.activeUiId !== conversationId) activateEntryUi(conversationId, {saveScroll: !fromList});
    state.firstRender = true;
    state.stickBottom = true;
    state.detailScroll = 0;
    state._restoreScroll = null;
    renderDetailLoading('正在创建新会话…');
    applyPane();
    if (isMobileView() && (fromList || conversationId !== previous)) pushPaneHistory();
    else syncUrl();
    if (state.caches.overview?.data) {
      const data = refreshView({render: false});
      if (data) render(data);
    }
    if (!state.awaitingAccess && !polling.paused) {
      syncStreamTarget();
      loadLive();
      loadTrace(conversationId);
    }
    try { window.scrollTo({top: 0, behavior: 'auto'}); } catch { window.scrollTo(0, 0); }
  }

  function renderHomeState(data) {
    renderNotice(data);
    renderSessions(data);
    updateCloseListButton();
    const badge = $('crumbMode');
    if (badge) badge.hidden = true;
    const switchMain = $('switchMain');
    if (switchMain) switchMain.hidden = true;
    const crumb = $('crumb');
    if (crumb) crumb.textContent = '';
    const fixed = $('fixedTitle');
    if (fixed) {
      fixed.hidden = true;
      fixed.textContent = '';
      fixed.title = '';
    }
    hideTrace();
    const emptyBox = $('empty');
    if (emptyBox) {
      emptyBox.hidden = true;
      emptyBox.removeAttribute('data-loading');
    }
    if (!state.newSessionDraft) enterHomeDraft({workspace: defaultHomeWorkspace(), resetInput: true, preferSaved: true});
    updateComposer();
    scheduleJump();
  }

  function renderPendingState(data) {
    if (!state.pendingConversation) return false;
    if (Date.now() - state.pendingStarted > 25000) {
      state.pendingConversation = '';
      return false;
    }
    renderNotice(data);
    renderSessions(data);
    updateCloseListButton();
    const resolved = data.selected === state.pendingConversation && data.pending === false && data.trace;
    if (resolved) {
      state.pendingConversation = '';
      return false;
    }
    const badge = $('crumbMode');
    if (badge) badge.hidden = true;
    const switchMain = $('switchMain');
    if (switchMain) switchMain.hidden = true;
    const crumb = $('crumb');
    if (crumb) {
      crumb.textContent = '';
      crumb.append(el('span', 'cx-crumb-label', '新建会话'));
    }
    const fixed = $('fixedTitle');
    if (fixed) {
      fixed.hidden = false;
      fixed.textContent = '新建会话启动中…';
      fixed.title = '';
    }
    hideTrace();
    showEmpty('正在创建新会话并等待执行数据…');
    const emptyBox = $('empty');
    if (emptyBox) emptyBox.dataset.loading = '1';
    const liveText = $('liveText');
    if (liveText) liveText.textContent = '启动中…';
    const liveDot = $('liveDot');
    if (liveDot) liveDot.dataset.state = 'waiting';
    updateComposer();
    scheduleJump();
    return true;
  }

  // ---------- AskQuestion answer form ----------
  function pendingInteractionForCall(call) {
    if (!call?.id || call.status !== 'pending') return null;
    const list = Array.isArray(state.data?.interactions) ? state.data.interactions : [];
    return list.find((item) => item.kind === 'ask_question' && item.toolCallId && item.toolCallId === call.id) || null;
  }

  function ensureAskDraft(key, interaction) {
    let draft = state.askDrafts.get(key);
    if (!draft || draft.interactionId !== interaction.interactionId) {
      draft = {interactionId: interaction.interactionId, toolCallId: interaction.toolCallId || '', selected: new Map(), text: new Map(), error: ''};
      state.askDrafts.set(key, draft);
    }
    return draft;
  }

  function activeAskInteraction() {
    const list = Array.isArray(state.data?.interactions) ? state.data.interactions : [];
    return list.find((item) => item.kind === 'ask_question') || null;
  }

  // ---------- exec approval（工具授权：删除 / 写入 / 读取 / Shell / MCP） ----------
  // 待授权交互来自 WatchSessionInteractions 的 execApproval（AgentHostApprovalRequest）。
  // 子代理里的审批会被 daemon bubble 到父会话（interactionId 含 :subagent:），
  // 因此在父会话页面渲染并提交；sessionId 仍用当前（父）会话。
  const APPROVAL_OPERATION_LABELS = {delete: '删除文件', write: '写入文件', read: '读取文件', shell: '执行命令', mcp: '调用 MCP 工具'};

  function approvalList() {
    const list = Array.isArray(state.data?.interactions) ? state.data.interactions : [];
    return list.filter((item) => item && item.kind === 'exec_approval' && item.interactionId);
  }

  function approvalForCall(call) {
    if (!call?.id) return null;
    return approvalList().find((item) => (item.toolCallId && item.toolCallId === call.id)
      || (item.subagent?.parentToolCallId && item.subagent.parentToolCallId === call.id)) || null;
  }

  function approvalDecision(interaction) {
    const id = interaction?.interactionId;
    if (!id) return '';
    if (state.approvalResults.has(id)) return state.approvalResults.get(id) || '';
    if (state.answeredInteractions.has(id)) return 'done';
    return '';
  }

  function approvalStatusMeta(interaction) {
    const id = interaction?.interactionId || '';
    if (state.approving === id) return {text: '提交中…', state: 'waiting'};
    const decision = approvalDecision(interaction);
    if (decision === 'allow') return {text: '已允许', state: 'done'};
    if (decision === 'deny') return {text: '已拒绝', state: 'denied'};
    if (decision === 'done') return {text: '已提交', state: 'done'};
    return {text: '待授权', state: 'waiting'};
  }

  function approvalOperationLabel(interaction) {
    return APPROVAL_OPERATION_LABELS[String(interaction?.operation || '')] || '工具操作';
  }

  function approvalOperationIcon(interaction) {
    switch (interaction?.operation) {
      case 'delete': return 'trash';
      case 'shell': return 'terminal';
      case 'mcp': return 'wrench';
      case 'write':
      case 'read': return 'file';
      default: return 'shield';
    }
  }

  function approvalTargetText(interaction) {
    if (!interaction) return '';
    if (interaction.operation === 'shell') return String(interaction.command || interaction.workingDirectory || '').trim();
    if (interaction.path) return String(interaction.path);
    if (interaction.toolTitle || interaction.toolName) {
      const title = String(interaction.toolTitle || '');
      const name = String(interaction.toolName || '');
      return title && name && title !== name ? `${title}（${name}）` : (title || name);
    }
    return '';
  }

  function approvalSourceText(interaction) {
    const sub = interaction?.subagent;
    if (!sub) return '';
    const child = String(sub.childSessionId || '');
    const trace = state.data?.trace || null;
    const nav = trace?.navigation || null;
    // 当前就在子代理会话页：用父侧记录的任务描述作为子代理名
    const currentId = String(state.data?.selected || trace?.conversation?.id || '');
    if (child && child === currentId) {
      const label = String(nav?.parent?.description || trace?.conversation?.title || '').trim();
      return label ? `来自子代理「${label}」` : '来自子代理';
    }
    const list = Array.isArray(nav?.subagents) ? nav.subagents : [];
    const linked = list.find((item) => String(item?.conversationId || '') === child);
    const title = String(linked?.title || '').trim();
    if (title) return `来自子代理「${title}」`;
    return child ? `来自子代理 ${child.slice(0, 8)}` : '来自子代理';
  }

  function approvalInfoBlock(interaction, {withIcon = true} = {}) {
    const wrap = el('div', 'cx-approval-info');
    if (withIcon) {
      const icon = el('span', 'cx-approval-icon');
      icon.dataset.op = String(interaction?.operation || '');
      icon.append(svgIcon(approvalOperationIcon(interaction)));
      wrap.append(icon);
    }
    const main = el('div', 'cx-approval-main');
    const head = el('div', 'cx-approval-head');
    head.append(el('span', 'cx-approval-op', approvalOperationLabel(interaction)));
    const source = approvalSourceText(interaction);
    if (source) head.append(el('span', 'cx-approval-source', source));
    main.append(head);
    const target = approvalTargetText(interaction);
    if (target) {
      const box = el('div', 'cx-approval-target', target);
      box.title = target;
      main.append(box);
    }
    const notes = [];
    if (interaction.operation === 'shell' && interaction.workingDirectory && target !== interaction.workingDirectory) {
      notes.push(`工作目录：${interaction.workingDirectory}`);
    }
    if (interaction.isNewFile) notes.push('新文件');
    if (interaction.reason) notes.push(`原因：${interaction.reason}`);
    if (interaction.blockReason) notes.push(`限制：${interaction.blockReason}`);
    if (notes.length) main.append(el('div', 'cx-approval-note', notes.join(' · ')));
    wrap.append(main);
    return wrap;
  }

  function approvalButtons(interaction, {inline = false} = {}) {
    const decision = approvalDecision(interaction);
    const busy = state.approving === interaction.interactionId;
    const locked = busy || Boolean(decision);
    const row = el('div', inline ? 'cx-approval-actions' : 'cx-ask-submit-row');
    const deny = el('button', inline ? 'cx-approval-btn is-deny' : 'cx-btn cx-approval-deny', decision === 'deny' ? '已拒绝' : '拒绝');
    deny.type = 'button';
    deny.disabled = locked;
    const allow = el('button', inline ? 'cx-approval-btn is-allow' : 'cx-btn cx-btn-primary cx-approval-allow', '');
    allow.type = 'button';
    allow.disabled = locked;
    allow.append(svgIcon('check'), el('span', '', busy ? '提交中…' : decision === 'allow' ? '已允许' : '允许'));
    deny.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      submitApprovalDecision(interaction, false);
    });
    allow.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      submitApprovalDecision(interaction, true);
    });
    row.append(deny, allow);
    return row;
  }

  function approvalErrorText() {
    return String(state.approvalError || '').trim();
  }

  // 拒绝时必须带原因：daemon 会把 reason 作为 DeleteRejected/WriteRejected 等的说明回传给模型；
  // 缺省空串会让工具结果变成空错误，模型无从得知被拒绝（甚至会误称「已删除」）。
  // 文案与 Cursor 客户端点 Skip 时发送的 rejectionReason 保持一致。
  function approvalRejectReason(interaction) {
    switch (interaction?.operation) {
      case 'delete': return 'User rejected the delete operation';
      case 'read': return 'User rejected the read operation';
      case 'shell':
      case 'mcp': return 'User chose to skip';
      case 'write': return 'Review cancelled or rejected';
      default: return 'User chose to skip';
    }
  }

  async function submitApprovalDecision(interaction, approved) {
    if (!interaction?.interactionId || state.approving) return;
    // 子代理会话页合并的审批带 ownerConversationId（父会话）：RespondToInteraction 必须发到父会话
    const conversation = interaction.ownerConversationId
      || state.data?.selected
      || state.data?.trace?.conversation?.id
      || state.conversation;
    if (!conversation) return;
    state.approving = interaction.interactionId;
    state.approvalError = '';
    refreshApprovalSurfaces();
    try {
      const result = await apiJson('api/execution/interactions/respond', {
        method: 'POST',
        body: {
          conversation,
          interactionId: interaction.interactionId,
          kind: 'exec_approval',
          approved: Boolean(approved),
          ...(approved ? {} : {reason: approvalRejectReason(interaction)})
        }
      });
      state.answeredInteractions.add(interaction.interactionId);
      state.approvalResults.set(interaction.interactionId, approved ? 'allow' : 'deny');
      if (interaction.toolCallId) state.answeredCalls.add(interaction.toolCallId);
      if (String(result?.status || '') === 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ALREADY_RESOLVED') {
        setComposerNote('授权请求已处理或已失效，已为你刷新');
      }
    } catch (error) {
      state.approvalError = String(error?.message || error);
    } finally {
      state.approving = '';
      refreshApprovalSurfaces();
      refreshNow({live: true, trace: true});
      loadPendingInteractions();
    }
  }

  function refreshApprovalSurfaces() {
    renderApprovalDock();
    updateComposer();
    const trace = state.data?.trace;
    if (trace) {
      renderTimeline(trace);
      state._renderedTrace = trace;
    }
  }

  // 审批面板：与提问面板同位置、同样式（输入岛上方），展示当前会话第一条待授权请求。
  function renderApprovalDock() {
    const dock = $('approvalDock');
    if (!dock) return;
    const context = state.pendingConversation || state.newSessionDraft ? null : composerContext();
    const list = context ? approvalList() : [];
    const interaction = list[0] || null;
    const approvalSig = JSON.stringify({
      c: context ? [context.id, Boolean(context.subagent)] : null,
      i: interaction || null,
      n: list.length,
      answered: [...state.answeredInteractions],
      result: interaction ? (state.approvalResults.get(interaction.interactionId) || '') : '',
      approving: state.approving,
      error: state.approvalError,
      pending: Boolean(state.pendingConversation),
      hidden: dock.hidden
    });
    if (approvalSig === uiSigs.approvalDock) return;
    uiSigs.approvalDock = approvalSig;
    const body = $('approvalDockBody');
    const foot = $('approvalDockFoot');
    const title = $('approvalDockTitle');
    const meta = $('approvalDockMeta');
    if (!interaction) {
      dock.hidden = true;
      dock.dataset.interactionId = '';
      if (body) body.textContent = '';
      if (foot) foot.textContent = '';
      if (state.approvalError) state.approvalError = '';
      syncComposerOffset();
      return;
    }
    dock.hidden = false;
    dock.dataset.interactionId = interaction.interactionId;
    const icon = $('approvalDockIcon');
    if (icon && !icon.firstChild) icon.append(svgIcon('shield'));
    if (title) title.textContent = interaction.subagent ? '子代理请求授权' : '需要授权';
    const status = approvalStatusMeta(interaction);
    if (meta) {
      meta.textContent = status.text;
      meta.dataset.state = status.state;
    }
    if (!body || !foot) return;
    body.textContent = '';
    foot.textContent = '';
    body.append(approvalInfoBlock(interaction, {withIcon: false}));
    if (list.length > 1) body.append(el('div', 'cx-approval-extra', `另有 ${list.length - 1} 个待处理授权，处理完当前请求后依次显示`));
    const errorText = approvalErrorText();
    if (errorText) {
      foot.append(el('div', 'cx-ask-error', errorText));
    } else {
      const decision = approvalDecision(interaction);
      const hint = state.approving === interaction.interactionId
        ? '正在提交授权结果…'
        : decision === 'allow' ? '已允许，等待会话继续…'
          : decision === 'deny' ? '已拒绝，等待会话继续…'
            : '确认后才会执行该操作';
      foot.append(el('div', 'cx-approval-hint', hint));
    }
    foot.append(approvalButtons(interaction));
    syncComposerOffset();
  }

  function attachApprovalBar(node, interaction) {
    if (!node || !interaction) return node;
    const bar = el('div', 'cx-approval');
    bar.dataset.interactionId = interaction.interactionId;
    bar.append(approvalInfoBlock(interaction));
    bar.append(approvalButtons(interaction, {inline: true}));
    const errorText = approvalErrorText();
    if (errorText) bar.append(el('div', 'cx-approval-error', errorText));
    if (node.classList?.contains('cx-task')) {
      // 子代理卡片（div.cx-task）：审批条放在主行与「任务详情」折叠之间
      const more = node.querySelector(':scope > .cx-task-more');
      if (more) node.insertBefore(bar, more);
      else node.append(bar);
      return node;
    }
    const body = node.querySelector('.cx-card-body');
    if (body && body.parentNode === node) node.insertBefore(bar, body);
    else node.append(bar);
    if (node.tagName === 'DETAILS') node.open = true;
    return node;
  }

  // 审批交互出现/消失/提交后，强制重渲染对应工具卡片（step sig 拼接了匹配到的授权状态）。
  function approvalStepSig(step) {
    const list = approvalList();
    if (!list.length) return '';
    const ids = new Set();
    for (const call of step?.calls || []) if (call?.id) ids.add(call.id);
    if (!ids.size) return '';
    const matched = [];
    for (const item of list) {
      const hit = ids.has(item.toolCallId) || (item.subagent?.parentToolCallId && ids.has(item.subagent.parentToolCallId));
      if (!hit) continue;
      matched.push(`${item.interactionId}:${approvalDecision(item)}:${state.approving === item.interactionId ? '1' : '0'}`);
    }
    return matched.length ? `|approval:${matched.join('|')}` : '';
  }

  function interactionSignature() {
    const list = Array.isArray(state.data?.interactions) ? state.data.interactions : [];
    return list.map((item) => `${item.kind || ''}:${item.interactionId || ''}`).join('|');
  }

  // ---------- queued follow-up messages ----------
  function queueTurns() {
    const list = state.data?.queue?.turns;
    return Array.isArray(list) ? list.filter((turn) => turn && turn.turnId) : [];
  }

  function queueConversationId() {
    return composerContext()?.conversationId || state.selected || '';
  }

  function updateQueueSaveState(item, textarea) {
    const save = item?.querySelector('.cx-queue-btn-primary');
    if (save) save.disabled = Boolean(state.queueBusy) || !String(textarea?.value || '').trim();
  }

  function beginQueueEdit(turn) {
    if (state.queueBusy) return;
    state.queueEditing = turn.turnId;
    state.queueDrafts.set(turn.turnId, turn.text || '');
    state.queueError = '';
    renderComposerQueue();
    requestAnimationFrame(() => {
      const field = [...document.querySelectorAll('#composerQueue .cx-queue-edit')].find((node) => node.dataset.turnId === turn.turnId);
      if (!field) return;
      try {
        field.focus({preventScroll: true});
        field.setSelectionRange(field.value.length, field.value.length);
      } catch { /* optional */ }
    });
  }

  function cancelQueueEdit(turnId) {
    state.queueEditing = '';
    state.queueDrafts.delete(turnId);
    state.queueError = '';
    renderComposerQueue();
  }

  async function saveQueueEdit(turnId, text, {fromFullscreen = false} = {}) {
    const content = String(text || '').trim();
    if (!content || state.queueBusy) return false;
    const conversation = queueConversationId();
    if (!conversation) return false;
    state.queueBusy = `edit:${turnId}`;
    state.queueError = '';
    renderComposerQueue();
    if (fromFullscreen) updateFullscreenAction();
    try {
      const result = await apiJson('api/execution/queue/edit', {method: 'POST', body: {conversation, turnId, text: content}});
      if (!result.edited) throw new Error('排队消息已开始执行或不存在');
      state.queueEditing = '';
      state.queueDrafts.delete(turnId);
      setComposerNote('排队消息已修改');
      if (fromFullscreen) closeFullscreenInput({sync: false});
      refreshNow({live: true});
      return true;
    } catch (error) {
      state.queueError = `修改排队消息失败：${error.message}`;
      if (fromFullscreen) {
        const note = $('composerFullscreenNote');
        if (note) {
          note.hidden = false;
          note.textContent = state.queueError;
        }
      }
      refreshNow({live: true});
      return false;
    } finally {
      state.queueBusy = '';
      renderComposerQueue();
      if (fromFullscreen) updateFullscreenAction();
    }
  }

  async function deleteQueuedTurn(turn) {
    if (state.queueBusy) return;
    const conversation = queueConversationId();
    if (!conversation) return;
    state.queueBusy = `delete:${turn.turnId}`;
    state.queueError = '';
    renderComposerQueue();
    try {
      const result = await apiJson('api/execution/queue/cancel', {method: 'POST', body: {conversation, turnId: turn.turnId}});
      if (!result.cancelled) throw new Error('排队消息已开始执行或不存在');
      if (state.queueEditing === turn.turnId) {
        state.queueEditing = '';
        state.queueDrafts.delete(turn.turnId);
      }
      setComposerNote('已删除排队消息');
      refreshNow({live: true});
    } catch (error) {
      state.queueError = `删除排队消息失败：${error.message}`;
      refreshNow({live: true});
    } finally {
      state.queueBusy = '';
      renderComposerQueue();
    }
  }

  async function sendQueuedTurnNow(turn) {
    if (state.queueBusy) return;
    const conversation = queueConversationId();
    if (!conversation) return;
    state.queueBusy = `send:${turn.turnId}`;
    state.queueError = '';
    renderComposerQueue();
    try {
      const result = await apiJson('api/execution/queue/send-now', {method: 'POST', body: {conversation, turnId: turn.turnId}});
      if (state.queueEditing === turn.turnId) {
        state.queueEditing = '';
        state.queueDrafts.delete(turn.turnId);
      }
      setComposerNote(/INTERRUPT|STEER/i.test(String(result.deliveredAs || '')) ? '已立即发送排队消息（当前回合已中断）' : '已立即发送排队消息');
      refreshNow({live: true, trace: true});
    } catch (error) {
      state.queueError = `立即发送失败：${error.message}`;
      refreshNow({live: true});
    } finally {
      state.queueBusy = '';
      renderComposerQueue();
    }
  }

  async function moveQueuedTurn(turns, index, delta) {
    if (state.queueBusy) return;
    const target = index + delta;
    if (target < 0 || target >= turns.length) return;
    const conversation = queueConversationId();
    if (!conversation) return;
    const ids = turns.map((turn) => turn.turnId);
    [ids[index], ids[target]] = [ids[target], ids[index]];
    state.queueBusy = `move:${turns[index].turnId}`;
    state.queueError = '';
    renderComposerQueue();
    try {
      await apiJson('api/execution/queue/reorder', {method: 'POST', body: {conversation, turnIds: ids}});
      refreshNow({live: true});
    } catch (error) {
      state.queueError = `调整顺序失败：${error.message}`;
      refreshNow({live: true});
    } finally {
      state.queueBusy = '';
      renderComposerQueue();
    }
  }

  function renderComposerQueue() {
    const panel = $('composerQueue');
    if (!panel) return;
    const context = state.pendingConversation || state.newSessionDraft ? null : composerContext();
    const allTurns = context && !context.subagent ? queueTurns() : [];
    const activeEntry = state.activeUiId ? state.caches.conversations.get(state.activeUiId) : null;
    const liveLoaded = activeEntry ? activeEntry.live?.loaded === true : true;
    if (!allTurns.length && !liveLoaded) {
      panel.hidden = true;
      return;
    }
    const queueSig = JSON.stringify({
      c: context ? [context.id, context.subagent] : null,
      q: allTurns.map((turn) => [turn.turnId, turn.text || '', turn.messageId || '', turn.state || '', Number(turn.attachmentCount) || 0]),
      collapsed: state.composerCollapsed,
      editing: state.queueEditing,
      drafts: [...state.queueDrafts.entries()],
      busy: state.queueBusy,
      error: state.queueError,
      pending: Boolean(state.pendingConversation)
    });
    if (queueSig === uiSigs.composerQueue) return;
    uiSigs.composerQueue = queueSig;
    const turns = !state.composerCollapsed ? allTurns : [];
    const unfoldLabel = document.querySelector('.cx-composer-unfold-label');
    if (unfoldLabel) unfoldLabel.textContent = allTurns.length ? `输入消息…（${allTurns.length} 条排队）` : '输入消息…';
    const list = $('composerQueueList');
    const meta = $('composerQueueMeta');
    const errorNode = $('composerQueueError');
    if (!turns.length) {
      panel.hidden = true;
      if (list) list.textContent = '';
      if (errorNode) { errorNode.hidden = true; errorNode.textContent = ''; }
      state.queueEditing = '';
      state.queueDrafts.clear();
      state.queueError = '';
      return;
    }
    panel.hidden = false;
    const ids = new Set(turns.map((turn) => turn.turnId));
    for (const key of [...state.queueDrafts.keys()]) if (!ids.has(key)) state.queueDrafts.delete(key);
    if (state.queueEditing && !ids.has(state.queueEditing)) state.queueEditing = '';
    if (meta) meta.textContent = `${countText(turns.length)} 条 · 当前回合结束后依次发送`;
    let focusState = null;
    const active = document.activeElement;
    if (active && active.closest && active.closest('#composerQueue') && active.classList.contains('cx-queue-edit')) {
      focusState = {turnId: active.dataset.turnId || '', start: active.selectionStart, end: active.selectionEnd};
    }
    if (list) {
      list.textContent = '';
      turns.forEach((turn, index) => {
        const turnId = turn.turnId;
        const editing = state.queueEditing === turnId;
        const isUserMessage = !turn.kind || turn.kind === 'user_message';
        const item = el('div', 'cx-queue-item');
        item.dataset.turnId = turnId;
        if (editing) item.dataset.editing = '1';
        const head = el('div', 'cx-queue-item-head');
        head.append(el('span', 'cx-queue-index', String(index + 1)));
        if (Number(turn.attachmentCount) > 0) {
          head.append(el('span', 'cx-queue-attachments', `含附件 ${Number(turn.attachmentCount)}`));
        }
        if (editing) {
          const textarea = document.createElement('textarea');
          textarea.className = 'cx-queue-edit';
          textarea.rows = 2;
          textarea.dataset.turnId = turnId;
          textarea.value = state.queueDrafts.has(turnId) ? state.queueDrafts.get(turnId) : (turn.text || '');
          textarea.placeholder = '编辑排队消息…';
          textarea.disabled = Boolean(state.queueBusy);
          textarea.addEventListener('input', () => {
            state.queueDrafts.set(turnId, textarea.value);
            state.queueError = '';
            if (errorNode) { errorNode.hidden = true; errorNode.textContent = ''; }
            updateQueueSaveState(item, textarea);
          });
          textarea.addEventListener('keydown', (event) => {
            if (event.isComposing || event.keyCode === 229) return;
            if (event.key === 'Escape') { event.preventDefault(); cancelQueueEdit(turnId); return; }
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              saveQueueEdit(turnId, textarea.value);
            }
          });
          textarea.addEventListener('dblclick', () => openQueueFullscreen(turnId));
          head.append(textarea);
        } else {
          const textNode = el('div', 'cx-queue-text', turn.text || (isUserMessage ? '（空消息）' : '（非用户消息动作）'));
          textNode.title = turn.text || '';
          head.append(textNode);
        }
        item.append(head);
        const actions = el('div', 'cx-queue-actions');
        const busy = Boolean(state.queueBusy);
        if (editing) {
          const full = el('button', 'cx-queue-btn cx-queue-btn-full', '全屏编辑');
          full.type = 'button';
          full.disabled = busy;
          full.title = '全屏编辑这条排队消息';
          full.addEventListener('click', () => openQueueFullscreen(turnId));
          const save = el('button', 'cx-queue-btn cx-queue-btn-primary', state.queueBusy === `edit:${turnId}` ? '保存中…' : '保存');
          save.type = 'button';
          save.disabled = busy || !String(state.queueDrafts.get(turnId) ?? turn.text ?? '').trim();
          save.addEventListener('click', () => saveQueueEdit(turnId, state.queueDrafts.get(turnId) ?? ''));
          const cancel = el('button', 'cx-queue-btn', '取消');
          cancel.type = 'button';
          cancel.disabled = busy;
          cancel.addEventListener('click', () => cancelQueueEdit(turnId));
          actions.append(full, save, cancel);
        } else {
          if (isUserMessage) {
            const edit = el('button', 'cx-queue-btn', '编辑');
            edit.type = 'button';
            edit.disabled = busy;
            edit.title = '编辑排队消息';
            edit.addEventListener('click', () => beginQueueEdit(turn));
            actions.append(edit);
            const send = el('button', 'cx-queue-btn cx-queue-btn-send', state.queueBusy === `send:${turnId}` ? '发送中…' : '立即发送');
            send.type = 'button';
            send.disabled = busy;
            send.title = '中断当前回合并立即发送这条消息';
            send.addEventListener('click', () => sendQueuedTurnNow(turn));
            actions.append(send);
          }
          if (turns.length > 1) {
            const up = el('button', 'cx-queue-btn cx-queue-move', '↑');
            up.type = 'button';
            up.title = '上移';
            up.setAttribute('aria-label', '上移排队消息');
            up.disabled = busy || index === 0;
            up.addEventListener('click', () => moveQueuedTurn(turns, index, -1));
            const down = el('button', 'cx-queue-btn cx-queue-move', '↓');
            down.type = 'button';
            down.title = '下移';
            down.setAttribute('aria-label', '下移排队消息');
            down.disabled = busy || index === turns.length - 1;
            down.addEventListener('click', () => moveQueuedTurn(turns, index, 1));
            actions.append(up, down);
          }
          const del = el('button', 'cx-queue-btn cx-queue-btn-del', state.queueBusy === `delete:${turnId}` ? '删除中…' : '删除');
          del.type = 'button';
          del.disabled = busy;
          del.title = '删除这条排队消息';
          del.addEventListener('click', () => deleteQueuedTurn(turn));
          actions.append(del);
        }
        item.append(actions);
        list.append(item);
      });
    }
    if (errorNode) {
      errorNode.hidden = !state.queueError;
      errorNode.textContent = state.queueError || '';
    }
    if (focusState) {
      const field = list ? [...list.querySelectorAll('.cx-queue-edit')].find((node) => node.dataset.turnId === focusState.turnId) : null;
      if (field) {
        try {
          field.focus({preventScroll: true});
          if (Number.isInteger(focusState.start) && Number.isInteger(focusState.end)) field.setSelectionRange(focusState.start, focusState.end);
        } catch { /* optional */ }
      }
    }
  }

  function askQuestionAnswered(draft, question) {
    if (!draft || !question) return false;
    return (draft.selected.get(question.id) || []).length > 0
      || String(draft.text.get(question.id) || '').trim().length > 0;
  }

  // 选完一题后自动把下一个未答问题滚入可视区（已完整可见则不动），省去手动滑动
  function revealNextAskQuestion(currentId, questions, draft, refs, body) {
    const list = Array.isArray(questions) ? questions : [];
    const index = list.findIndex((item) => item.id === currentId);
    if (index < 0 || !body) return;
    const next = list.slice(index + 1).find((item) => !askQuestionAnswered(draft, item));
    if (!next) return;
    const wrap = refs.find((entry) => entry.questionId === next.id)?.wrap;
    if (!wrap) return;
    const box = body.getBoundingClientRect();
    const rect = wrap.getBoundingClientRect();
    if (rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1) return;
    const target = Math.max(0, body.scrollTop + (rect.top - box.top) - 6);
    try { body.scrollTo({top: target, behavior: 'smooth'}); }
    catch { body.scrollTop = target; }
  }

  function renderAskDock() {
    const dock = $('askDock');
    if (!dock) return;
    const context = state.pendingConversation || state.newSessionDraft ? null : composerContext();
    const interaction = context && !context.subagent ? activeAskInteraction() : null;
    const askSig = JSON.stringify({
      c: context ? [context.id, Boolean(context.subagent)] : null,
      i: interaction || null,
      answered: [...state.answeredInteractions],
      answering: state.answering,
      minimized: askDockMinimized,
      pending: Boolean(state.pendingConversation),
      hidden: dock.hidden
    });
    if (askSig === uiSigs.askDock) return;
    uiSigs.askDock = askSig;
    const body = $('askDockBody');
    const foot = $('askDockFoot');
    const title = $('askDockTitle');
    const meta = $('askDockMeta');
    if (!interaction) {
      dock.hidden = true;
      dock.dataset.callId = '';
      dock.dataset.min = '0';
      askDockMinimized = false;
      lastAskDockKey = '';
      syncComposerOffset();
      if (body) body.textContent = '';
      if (foot) foot.textContent = '';
      return;
    }
    const askKey = `${context?.id || state.conversation || ''}:${interaction.interactionId}`;
    if (askKey !== lastAskDockKey) {
      lastAskDockKey = askKey;
      askDockMinimized = false;
    }
    dock.hidden = false;
    dock.dataset.min = askDockMinimized ? '1' : '0';
    dock.dataset.callId = interaction.interactionId;
    const firstQuestion = interaction.questions?.[0]?.prompt || '';
    if (title) title.textContent = `向用户提问${interaction.title ? ` · ${interaction.title}` : firstQuestion ? ` · ${firstQuestion}` : ''}`;
    const answered = state.answeredInteractions.has(interaction.interactionId);
    const busy = state.answering === interaction.interactionId;
    if (meta) {
      meta.textContent = answered ? '已提交' : busy ? '提交中…' : '等待回答';
      meta.dataset.state = answered || busy ? 'done' : 'waiting';
    }
    updateAskMinButton();
    if (askDockMinimized) {
      if (body) body.textContent = '';
      if (foot) foot.textContent = '';
      syncComposerOffset();
      return;
    }
    if (!body || !foot) return;
    body.textContent = '';
    foot.textContent = '';
    if (answered) {
      body.append(el('div', 'cx-empty-body', '回答已提交，等待会话继续…'));
      return;
    }
    const key = `ask-dock:${interaction.interactionId}`;
    const draft = ensureAskDraft(key, interaction);
    const refs = [];
    const errorNode = el('div', 'cx-ask-error');
    errorNode.hidden = true;
    for (const question of interaction.questions || []) {
      const wrap = el('div', 'cx-ask-q');
      wrap.append(el('div', 'cx-ask-question', question.prompt || question.id));
      const buttons = [];
      if (question.options?.length) {
        const choices = el('div', 'cx-ask-choices');
        for (const option of question.options) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'cx-ask-choice';
          button.dataset.optionId = option.id;
          button.dataset.multiple = question.allowMultiple ? '1' : '0';
          button.dataset.selected = (draft.selected.get(question.id) || []).includes(option.id) ? '1' : '0';
          if (busy) button.disabled = true;
          button.append(el('span', 'cx-ask-choice-mark', '✓'), el('span', 'cx-ask-choice-label', option.label || option.id));
          button.addEventListener('click', () => {
            if (state.answering) return;
            const current = draft.selected.get(question.id) || [];
            if (question.allowMultiple) {
              draft.selected.set(question.id, current.includes(option.id) ? current.filter((id) => id !== option.id) : [...current, option.id]);
            } else {
              draft.selected.set(question.id, [option.id]);
            }
            draft.error = '';
            errorNode.hidden = true;
            const chosen = draft.selected.get(question.id) || [];
            for (const entry of refs) {
              if (entry.questionId !== question.id) continue;
              for (const item of entry.buttons) item.dataset.selected = chosen.includes(item.dataset.optionId) ? '1' : '0';
            }
            // 单选点选即本题作答完成：自动定位到下一个未答问题；多选由用户自行决定何时继续
            if (!question.allowMultiple) {
              revealNextAskQuestion(question.id, interaction.questions || [], draft, refs, body);
            }
          });
          buttons.push(button);
          choices.append(button);
        }
        wrap.append(choices);
      }
      const input = document.createElement('textarea');
      input.className = 'cx-ask-other';
      input.dataset.questionId = question.id;
      input.rows = 1;
      input.placeholder = question.options?.length ? '其他 / 补充说明（可选）' : '请输入回答';
      input.value = draft.text.get(question.id) || '';
      if (busy) input.disabled = true;
      input.addEventListener('input', () => {
        draft.text.set(question.id, input.value);
        draft.error = '';
        errorNode.hidden = true;
      });
      wrap.append(input);
      refs.push({questionId: question.id, buttons, input, wrap});
      body.append(wrap);
    }
    foot.append(errorNode);
    const row = el('div', 'cx-ask-submit-row');
    const submit = el('button', 'cx-ask-submit', busy ? '提交中…' : '提交回答');
    submit.type = 'button';
    submit.disabled = busy;
    submit.addEventListener('click', () => {
      if (state.answering) return;
      const answers = [];
      for (const question of interaction.questions || []) {
        const selected = draft.selected.get(question.id) || [];
        const text = String(draft.text.get(question.id) || '').trim();
        if (!selected.length && !text) {
          draft.error = `请回答：${question.prompt || question.id}`;
          errorNode.hidden = false;
          errorNode.textContent = draft.error;
          return;
        }
        answers.push({questionId: question.id, selectedOptionIds: selected, freeformText: text});
      }
      submitAskAnswer(interaction, answers, draft, {errorNode, submit});
    });
    row.append(submit);
    foot.append(row);
    syncComposerOffset();
  }

  async function submitAskAnswer(interaction, answers, draft, nodes) {
    if (state.answering) return;
    const conversation = state.data?.selected || state.data?.trace?.conversation?.id || state.conversation;
    state.answering = interaction.interactionId;
    draft.error = '';
    nodes.errorNode.hidden = true;
    nodes.submit.disabled = true;
    nodes.submit.textContent = '提交中…';
    const meta = $('askDockMeta');
    if (meta) {
      meta.textContent = '提交中…';
      meta.dataset.state = 'done';
    }
    try {
      await apiJson('api/execution/interactions/respond', {
        method: 'POST',
        body: {
          conversation,
          interactionId: interaction.interactionId,
          queryId: interaction.queryId,
          answers
        }
      });
      state.answeredInteractions.add(interaction.interactionId);
      if (interaction.toolCallId) state.answeredCalls.add(interaction.toolCallId);
      nodes.submit.textContent = '已提交';
      if (meta) meta.textContent = '已提交';
      refreshNow({live: true, trace: true});
      loadPendingInteractions();
    } catch (error) {
      draft.error = String(error?.message || error);
      nodes.errorNode.hidden = false;
      nodes.errorNode.textContent = draft.error;
      nodes.submit.disabled = false;
      nodes.submit.textContent = '提交回答';
      if (meta) {
        meta.textContent = '等待回答';
        meta.dataset.state = 'waiting';
      }
    } finally {
      state.answering = '';
    }
  }

  // ---------- 待办清单（固定在会话输入框上方） ----------
  // 显示当前会话最新的 TodoWrite 清单与进度：不随时间线滚走，可折叠
  let todoDockCollapsed = false;
  let todoDockDetailPending = '';

  function latestTodoCall(trace) {
    const steps = Array.isArray(trace?.steps) ? trace.steps : [];
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const step = steps[i];
      if (step?.kind !== 'round') continue;
      const calls = Array.isArray(step.calls) ? step.calls : [];
      for (let j = calls.length - 1; j >= 0; j -= 1) {
        if (String(calls[j]?.name || '') === 'TodoWrite') return calls[j];
      }
    }
    return null;
  }

  function todoItemsOfCall(call) {
    const entry = currentDetailEntry();
    const detail = entry && call.detailKey ? cachedDetailFor(entry, call.detailKey, call.detailHash || '') : null;
    const view = mergeCallView(call, detail);
    let todos = [];
    try {
      const parsed = JSON.parse(fieldsOf(view).todosRaw || '[]');
      if (Array.isArray(parsed)) todos = parsed;
    } catch { todos = []; }
    if (!todos.length) {
      const fallback = parseArgs(view);
      if (Array.isArray(fallback.todos)) todos = fallback.todos;
    }
    // 清单较长时 trace 只带计数（todosRaw 被延迟），补拉一次详情后重绘
    if (!todos.length && !detail && entry && call.detailKey && call.fieldMeta?.todosRaw?.deferred) {
      const token = call.detailKey;
      if (todoDockDetailPending !== token) {
        todoDockDetailPending = token;
        loadCallDetail(entry, call.detailKey, call.detailHash || '')
          .then(() => { todoDockDetailPending = ''; renderTodoDock(); })
          .catch(() => { todoDockDetailPending = ''; });
      }
    }
    return todos;
  }

  function renderTodoDock() {
    const dock = $('todoDock');
    if (!dock) return;
    const context = state.pendingConversation || state.newSessionDraft || state.detailLoading ? null : composerContext();
    const call = context && !context.subagent ? latestTodoCall(context.trace) : null;
    const todos = call ? todoItemsOfCall(call) : [];
    if (!call || !todos.length) {
      if (!dock.hidden) {
        dock.hidden = true;
        dock.dataset.collapsed = '0';
        syncComposerOffset();
      }
      uiSigs.todoDock = '';
      const staleBody = $('todoDockBody');
      if (staleBody) staleBody.textContent = '';
      return;
    }
    const completed = todos.filter((item) => item?.status === 'completed').length;
    const current = todos.find((item) => item?.status === 'in_progress');
    const sig = JSON.stringify({
      collapsed: todoDockCollapsed,
      todos: todos.map((item) => [String(item?.content || item?.title || ''), String(item?.status || '')])
    });
    if (!dock.hidden && sig === uiSigs.todoDock) return;
    uiSigs.todoDock = sig;
    dock.hidden = false;
    dock.dataset.collapsed = todoDockCollapsed ? '1' : '0';
    const count = $('todoDockCount');
    if (count) {
      const currentText = current ? String(current?.content || current?.title || '') : '';
      count.textContent = `${completed}/${todos.length} 完成${currentText ? ` · ${currentText}` : ''}`;
    }
    const toggle = $('todoDockToggle');
    if (toggle) {
      toggle.setAttribute('aria-expanded', todoDockCollapsed ? 'false' : 'true');
      toggle.setAttribute('aria-label', todoDockCollapsed ? '展开待办清单' : '收起待办清单');
      toggle.title = todoDockCollapsed ? '展开待办清单' : '收起待办清单';
    }
    const fill = $('todoDockProgressFill');
    if (fill) fill.style.width = `${Math.round((completed / todos.length) * 100)}%`;
    const body = $('todoDockBody');
    if (body) {
      body.textContent = '';
      const list = el('ul', 'cx-todo-list');
      for (const item of todos) {
        const statusValue = String(item?.status || 'pending');
        const row = el('li', 'cx-todo-item');
        row.dataset.status = statusValue;
        const mark = el('span', 'cx-todo-mark', statusValue === 'completed' ? '✓' : statusValue === 'in_progress' ? '◐' : '○');
        row.append(mark, el('span', 'cx-todo-text', String(item?.content || item?.title || '')));
        list.append(row);
      }
      body.append(list);
    }
    syncComposerOffset();
  }

  // ---------- render: notice / crumb / sessions / summary ----------
  function renderNotice(data) {
    const box = $('notice');
    const parts = [];
    if (state.error) {
      parts.push({
        kind: 'error',
        text: state.tokenStale ? state.error : `读取执行过程失败：${state.error}（自动重试中）`
      });
    }
    if (data?.mode === 'lite') {
      parts.push({
        kind: 'warn',
        text: '当前为轻量模式：bridge.db 不再写入，实时视图可能停留在旧数据；切换到默认模式后可用。'
      });
    }
    if (!parts.length) {
      box.hidden = true;
      box.textContent = '';
      box.dataset.kind = '';
      return;
    }
    box.hidden = false;
    box.dataset.kind = parts[0].kind;
    box.textContent = parts.map((part) => part.text).join('  ');
  }

  function sessionDotState(session) {
    if (session.running) return 'running';
    return {completed: 'done', failed: 'error', cancelled: 'cancelled', running: 'running', forked: 'forked'}[session.status] || 'idle';
  }

  function statusLabel(status, running) {
    if (running) return '运行中';
    return {completed: '已完成', failed: '失败', cancelled: '已取消', running: '运行中', forked: '分支'}[status] || '已结束';
  }

  function subagentDotState(sub) {
    if (sub.running) return 'running';
    return {completed: 'done', failed: 'error', cancelled: 'cancelled', running: 'running'}[sub.status] || 'idle';
  }

  function mergedProjectSessions(project, extras) {
    const seen = new Set();
    const merged = [];
    for (const session of project.sessions || []) {
      if (session?.id && !seen.has(session.id)) { seen.add(session.id); merged.push(session); }
    }
    for (const session of extras?.sessions || []) {
      if (session?.id && !seen.has(session.id)) { seen.add(session.id); merged.push(session); }
    }
    return merged;
  }

  // "加载更多": fetch the next 15 sessions for one project and append them to
  // the client-side extras kept beside the state response.
  async function loadMoreSessions(projectKey) {
    const project = (state.data?.projects || []).find((entry) => entry.key === projectKey);
    if (!project) return;
    const extras = state.projectExtra.get(projectKey) || {sessions: [], loading: false, error: '', total: 0};
    if (extras.loading) return;
    const visible = mergedProjectSessions(project, extras);
    const total = Math.max(Number(project.total) || 0, Number(extras.total) || 0, visible.length);
    if (visible.length >= total) return;
    extras.loading = true;
    extras.error = '';
    state.projectExtra.set(projectKey, extras);
    state.sessionListVersion += 1;
    renderSessions(state.data);
    try {
      const response = await apiFetch(`api/execution/sessions?project=${encodeURIComponent(projectKey)}&offset=${visible.length}&limit=${PROJECT_PAGE_SIZE}`, {
        headers: authHeaders()
      });
      let result = null;
      try { result = await response.json(); } catch { /* handled below */ }
      if (response.status === 401) { noteAccessRequired(); throw new Error('需要连接密钥'); }
      if (response.status === 403) throw new Error('控制口令已过期：请重新加载页面');
      if (!response.ok || !result || result.ok === false) throw new Error(result?.error || `HTTP ${response.status}`);
      const known = new Set(visible.map((session) => session.id));
      for (const session of result.sessions || []) {
        if (session?.id && !known.has(session.id)) extras.sessions.push(session);
      }
      if (result.project?.total) extras.total = Number(result.project.total) || 0;
      extras.loading = false;
    } catch (error) {
      extras.loading = false;
      extras.error = String(error?.message || error);
    }
    state.sessionListVersion += 1;
    renderSessions(state.data);
  }

  // ---------- 历史会话整页（顶栏最右入口；对齐工作区 / git 管理） ----------
  // 当前项目的会话平铺列表：钉住 → 活跃 → 最近更新；整页滚动分页加载；
  // 搜索时边加载边过滤（最多补全 HISTORY_SEARCH_FILL_LIMIT 条）。
  // 每个项目在内存里缓存已加载列表（state.sessionHistory.cache）：
  // 再次打开同项目立即渲染、不重复请求；超过 15 秒后台静默刷新。
  let sessionHistorySearchTimer = null;

  function normalizeHistoryDir(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    return text.replace(/[\\/]+$/, '') || '/';
  }

  function sessionHistoryProject() {
    const projects = state.data?.projects || [];
    if (!projects.length) return null;
    const homeWorkspace = normalizeHistoryDir(state.pane === 'home'
      ? (state.newSessionDraft?.workspace || defaultHomeWorkspace())
      : (state.data?.trace?.conversation?.workspace || ''));
    if (homeWorkspace) {
      const byPath = projects.find((project) => normalizeHistoryDir(project.path) === homeWorkspace);
      if (byPath) return byPath;
    }
    const currentId = state.pane === 'detail' ? String(state.conversation || state.data?.selected || '') : '';
    if (currentId) {
      const bySession = projects.find((project) => (project.sessions || []).some((session) => session.id === currentId));
      if (bySession) return bySession;
      const byActive = projects.find((project) => (state.data?.active || []).some((session) => session.id === currentId && session.projectKey === project.key));
      if (byActive) return byActive;
    }
    if (state.pane === 'home' && !homeWorkspace) {
      const selectedId = String(state.data?.selected || '');
      const bySelected = selectedId
        ? projects.find((project) => (project.sessions || []).some((session) => session.id === selectedId))
        : null;
      if (bySelected) return bySelected;
    }
    return null;
  }

  function cacheSessionHistory() {
    const h = state.sessionHistory;
    if (!h.projectKey) return;
    h.cache.set(h.projectKey, {
      sessions: h.sessions,
      hasMore: Boolean(h.hasMore),
      total: Number(h.total) || h.sessions.length,
      at: Date.now(),
      projectName: h.projectName,
      projectPath: h.projectPath
    });
  }

  function sessionHistoryEntries() {
    const h = state.sessionHistory;
    const pinned = state.projectLayout?.pinnedSessions || {};
    const live = new Map();
    for (const session of h.sessions || []) {
      if (session?.id) live.set(session.id, session);
    }
    const entries = [];
    const seen = new Set();
    for (const [id, saved] of Object.entries(pinned)) {
      if (!saved || saved.projectKey !== h.projectKey) continue;
      const current = live.get(id);
      entries.push({
        id,
        title: String(current?.title ?? saved.title ?? ''),
        updatedAt: Number(current?.updatedAt ?? saved.updatedAt) || 0,
        status: String(current?.status ?? saved.status ?? ''),
        running: current ? Boolean(current.running) : Boolean(saved.running),
        pinned: true
      });
      seen.add(id);
    }
    for (const session of live.values()) {
      if (seen.has(session.id)) continue;
      entries.push({
        id: session.id,
        title: String(session.title || ''),
        updatedAt: Number(session.updatedAt) || 0,
        status: String(session.status || ''),
        running: Boolean(session.running),
        pinned: false
      });
    }
    const q = String(h.search || '').trim().toLowerCase();
    const filtered = q
      ? entries.filter((entry) => entry.title.toLowerCase().includes(q) || entry.id.toLowerCase().includes(q))
      : entries;
    const rank = (entry) => (entry.pinned ? 0 : (entry.running ? 1 : 2));
    filtered.sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    return filtered;
  }

  function renderSessionHistory({resetScroll = false} = {}) {
    const h = state.sessionHistory;
    const list = $('sessionHistoryList');
    const status = $('sessionHistoryStatus');
    const body = $('sessionHistoryBody');
    if (!h.open || !list || !status) return;
    const subtitle = $('sessionHistorySubtitle');
    if (subtitle) {
      const projectName = projectDisplayNameByKey(h.projectKey, h.projectName);
      if (projectName) {
        const count = h.total || h.sessions.length;
        subtitle.textContent = `${projectName}${count ? ` · ${count} 个会话` : ''}`;
      } else {
        subtitle.textContent = h.projectPath ? `当前目录：${h.projectPath}` : '';
      }
    }
    const entries = sessionHistoryEntries();
    const currentId = state.pane === 'detail' ? String(state.conversation || state.data?.selected || '') : '';
    const nowMs = Date.now();
    const keepTop = resetScroll ? 0 : (body ? body.scrollTop : 0);
    list.textContent = '';
    const fragment = document.createDocumentFragment();
    if (h.loading && !h.sessions.length) {
      fragment.append(el('div', 'cx-history-empty', '加载中…'));
    } else if (!h.projectKey) {
      fragment.append(el('div', 'cx-history-empty', '当前目录暂无历史会话'));
    } else if (h.error && !entries.length) {
      fragment.append(el('div', 'cx-history-empty', `加载失败：${h.error}`));
    } else if (!entries.length) {
      fragment.append(el('div', 'cx-history-empty', h.search ? '没有匹配的会话' : '当前项目暂无历史会话'));
    } else {
      for (const entry of entries) {
        const row = el('button', 'cx-history-row');
        row.type = 'button';
        row.dataset.id = entry.id;
        row.dataset.selected = entry.id === currentId ? '1' : '0';
        row.dataset.pinned = entry.pinned ? '1' : '0';
        const main = el('span', 'cx-history-row-main');
        main.append(el('span', 'cx-history-row-title', entry.title || '（无标题）'));
        const meta = el('span', 'cx-history-row-meta');
        const dot = el('span', 'cx-dot');
        dot.dataset.state = sessionDotState(entry);
        meta.append(dot, el('span', '', `${statusLabel(entry.status, entry.running)} · ${relativeText(Math.max(0, nowMs - entry.updatedAt))}`));
        main.append(meta);
        row.append(main);
        if (entry.pinned) {
          const tag = el('span', 'cx-history-tag', '钉住');
          tag.dataset.kind = 'pinned';
          row.append(tag);
        } else if (entry.running) {
          const tag = el('span', 'cx-history-tag', '活跃');
          tag.dataset.kind = 'running';
          row.append(tag);
        }
        const chevron = el('span', 'cx-history-row-chevron');
        chevron.append(svgIcon('chevron'));
        row.append(chevron);
        row.addEventListener('click', () => {
          if (!isMobileView()) {
            closeSessionHistory();
            navigateTo(entry.id);
            return;
          }
          // 点击当前会话：直接收起历史页（保持当前会话页）
          if (state.pane === 'detail' && String(state.conversation || '') === entry.id) {
            state.sessionHistoryReturn = null;
            state.sessionHistory.underDetail = false;
            closeSessionHistory();
            return;
          }
          // 移动端：保留历史页浮层与 history 条目，只隐藏页面并压入会话条目；
          // 详情页按返回（返回按钮 / 系统返回手势）即可回到历史会话页。
          const body = $('sessionHistoryBody');
          state.sessionHistoryReturn = {
            sessionId: entry.id,
            search: state.sessionHistory.search || '',
            scrollTop: body ? body.scrollTop : 0
          };
          state.sessionHistory.underDetail = true;
          const page = $('sessionHistoryPage');
          if (page) page.hidden = true;
          navigateTo(entry.id);
        });
        fragment.append(row);
      }
    }
    list.append(fragment);
    if (body) body.scrollTop = keepTop;
    if (h.error) {
      status.hidden = false;
      status.textContent = '';
      status.append(el('span', '', `加载失败：${h.error} `));
      const retry = el('button', '', '重试');
      retry.type = 'button';
      retry.addEventListener('click', () => {
        if (h.search && h.hasMore) void fillSessionHistoryForSearch();
        else void loadSessionHistoryPage({fresh: true});
      });
      status.append(retry);
    } else if (h.loading || h.loadingAll) {
      status.hidden = false;
      status.textContent = h.loadingAll ? '正在加载更多会话以搜索…' : '加载中…';
    } else if (h.search) {
      status.hidden = false;
      const matched = entries.length;
      if (h.hasMore) status.textContent = `已显示 ${matched} 个匹配（还有更多未加载）`;
      else status.textContent = matched ? `找到 ${matched} 个会话` : '没有匹配的会话';
    } else if (h.hasMore) {
      status.hidden = false;
      status.textContent = '继续下滑加载更多';
    } else {
      const hasRows = entries.length > 0;
      status.hidden = !hasRows;
      status.textContent = hasRows ? `已加载全部 ${entries.length} 个会话` : '';
    }
    if (!h.search && h.hasMore && !h.loading && !h.error) setTimeout(maybeFillSessionHistory, 30);
  }

  function maybeFillSessionHistory() {
    const h = state.sessionHistory;
    if (!h.open || h.loading || h.loadingAll || h.search || !h.hasMore || h.error) return;
    const body = $('sessionHistoryBody');
    if (!body || !body.clientHeight) return;
    if (body.scrollHeight <= body.clientHeight + 12) void loadSessionHistoryPage();
  }

  async function loadSessionHistoryPage({reset = false, silent = false, fresh = false} = {}) {
    const h = state.sessionHistory;
    if (!h.open || !h.projectKey || h.loading) return;
    if (!reset && !h.hasMore) return;
    const generation = h.generation;
    const offset = reset ? 0 : h.sessions.length;
    if (reset && !silent) {
      // 保留旧列表（首次为空 / 手动刷新沿用），成功后直接替换，避免空白闪烁
      h.hasMore = false;
    }
    h.loading = true;
    if (!silent) {
      h.error = '';
      renderSessionHistory({resetScroll: reset});
    }
    try {
      const response = await apiFetch(`api/execution/sessions?project=${encodeURIComponent(h.projectKey)}&offset=${offset}&limit=${HISTORY_PAGE_SIZE}${fresh ? '&fresh=1' : ''}`, {
        headers: authHeaders()
      });
      let result = null;
      try { result = await response.json(); } catch { /* handled below */ }
      if (response.status === 401) { noteAccessRequired(); throw new Error('需要连接密钥'); }
      if (response.status === 403) throw new Error('控制口令已过期：请重新加载页面');
      if (!response.ok || !result || result.ok === false) throw new Error(result?.error || `HTTP ${response.status}`);
      if (h.generation !== generation) return;
      const serverSessions = result.sessions || [];
      if (reset && !silent) {
        h.sessions = serverSessions;
        h.hasMore = Boolean(result.hasMore);
        h.total = Math.max(Number(result.project?.total) || 0, h.sessions.length);
      } else if (reset && silent) {
        // 静默刷新：还在顶部时替换为最新第一页；已加载更多页时只更新已有条目
        if (h.sessions.length <= serverSessions.length) {
          h.sessions = serverSessions;
          h.hasMore = Boolean(result.hasMore);
        } else {
          const byId = new Map(serverSessions.map((session) => [session.id, session]));
          for (let index = 0; index < h.sessions.length; index += 1) {
            const updated = byId.get(h.sessions[index]?.id);
            if (updated) h.sessions[index] = {...h.sessions[index], ...updated};
          }
        }
        h.total = Math.max(Number(result.project?.total) || 0, h.sessions.length);
      } else {
        const known = new Set(h.sessions.map((session) => session.id));
        let added = 0;
        for (const session of serverSessions) {
          if (session?.id && !known.has(session.id)) {
            h.sessions.push(session);
            known.add(session.id);
            added += 1;
          }
        }
        h.hasMore = Boolean(result.hasMore) && added > 0;
        h.total = Math.max(Number(result.project?.total) || 0, h.sessions.length);
      }
      if (result.project?.name) h.projectName = projectDisplayNameByKey(h.projectKey, result.project.name);
      if (result.project?.path) h.projectPath = result.project.path;
      h.loading = false;
      cacheSessionHistory();
      renderSessionHistory();
      if (h.search && h.hasMore && !h.loadingAll) void fillSessionHistoryForSearch();
    } catch (error) {
      if (h.generation !== generation) return;
      h.loading = false;
      if (!silent) {
        h.error = String(error?.message || error);
        renderSessionHistory();
      }
    }
  }

  async function fillSessionHistoryForSearch() {
    const h = state.sessionHistory;
    if (!h.open || !h.projectKey || !h.hasMore || h.loadingAll) return;
    const generation = h.generation;
    h.loadingAll = true;
    h.error = '';
    renderSessionHistory();
    try {
      while (h.open && h.generation === generation && h.search && h.hasMore && h.sessions.length < HISTORY_SEARCH_FILL_LIMIT) {
        const response = await apiFetch(`api/execution/sessions?project=${encodeURIComponent(h.projectKey)}&offset=${h.sessions.length}&limit=${HISTORY_SEARCH_PAGE_SIZE}`, {
          headers: authHeaders()
        });
        let result = null;
        try { result = await response.json(); } catch { /* handled below */ }
        if (h.generation !== generation) return;
        if (response.status === 401) { noteAccessRequired(); throw new Error('需要连接密钥'); }
        if (response.status === 403) throw new Error('控制口令已过期：请重新加载页面');
        if (!response.ok || !result || result.ok === false) throw new Error(result?.error || `HTTP ${response.status}`);
        const known = new Set(h.sessions.map((session) => session.id));
        let added = 0;
        for (const session of result.sessions || []) {
          if (session?.id && !known.has(session.id)) {
            h.sessions.push(session);
            known.add(session.id);
            added += 1;
          }
        }
        h.hasMore = Boolean(result.hasMore) && added > 0;
        h.total = Math.max(Number(result.project?.total) || 0, h.sessions.length);
        cacheSessionHistory();
        renderSessionHistory();
        if (!added) break;
      }
    } catch (error) {
      if (h.generation === generation) h.error = String(error?.message || error);
    } finally {
      if (h.generation === generation) {
        h.loadingAll = false;
        renderSessionHistory();
      }
    }
  }

  function refreshSessionHistory() {
    const h = state.sessionHistory;
    if (!h.open || !h.projectKey) return;
    // 重置为第一页并强制服务端绕过缓存
    h.sessions = [];
    h.hasMore = false;
    h.total = 0;
    h.search = '';
    const search = $('sessionHistorySearch');
    if (search) search.value = '';
    const clear = $('sessionHistorySearchClear');
    if (clear) clear.hidden = true;
    const body = $('sessionHistoryBody');
    if (body) body.scrollTop = 0;
    void loadSessionHistoryPage({reset: true, fresh: true});
  }

  function openSessionHistory() {
    const page = $('sessionHistoryPage');
    if (!page) return;
    closeSelectPicker();
    const project = sessionHistoryProject();
    const h = state.sessionHistory;
    h.generation += 1;
    h.open = true;
    h.underDetail = false;
    state.sessionHistoryReturn = null;
    h.projectKey = project?.key || '';
    h.projectName = project ? projectDisplayName(project) : '';
    h.projectPath = project?.path
      || (state.pane === 'home'
        ? String(state.newSessionDraft?.workspace || defaultHomeWorkspace() || '').trim()
        : String(state.data?.trace?.conversation?.workspace || '').trim());
    h.search = '';
    h.error = '';
    h.loading = false;
    h.loadingAll = false;
    const search = $('sessionHistorySearch');
    if (search) search.value = '';
    const clear = $('sessionHistorySearchClear');
    if (clear) clear.hidden = true;
    const cached = h.projectKey ? h.cache.get(h.projectKey) : null;
    let stale = false;
    if (cached) {
      h.sessions = cached.sessions || [];
      h.hasMore = Boolean(cached.hasMore);
      h.total = Number(cached.total) || h.sessions.length;
      if (cached.projectName) h.projectName = cached.projectName;
      if (cached.projectPath) h.projectPath = cached.projectPath;
      stale = Date.now() - (Number(cached.at) || 0) > 15000;
    } else {
      h.sessions = [];
      h.hasMore = false;
      h.total = project?.total || 0;
    }
    page.hidden = false;
    void page.offsetWidth;
    trackOverlayOpen('sessionHistory', closeSessionHistory);
    renderSessionHistory({resetScroll: true});
    if (!h.projectKey) return;
    if (cached) {
      if (stale) void loadSessionHistoryPage({reset: true, silent: true});
    } else {
      void loadSessionHistoryPage({reset: true});
    }
  }

  function closeSessionHistory() {
    const page = $('sessionHistoryPage');
    const h = state.sessionHistory;
    if (sessionHistorySearchTimer) { clearTimeout(sessionHistorySearchTimer); sessionHistorySearchTimer = null; }
    if (!page || page.hidden) {
      h.open = false;
      trackOverlayClosed('sessionHistory');
      return;
    }
    h.generation += 1;
    h.open = false;
    h.loading = false;
    h.loadingAll = false;
    page.hidden = true;
    trackOverlayClosed('sessionHistory');
  }

  // 移动端从历史页进入会话后，返回按钮/系统返回手势回到历史页并恢复搜索与滚动位置
  function restoreSessionHistoryFromDetail() {
    const page = $('sessionHistoryPage');
    const h = state.sessionHistory;
    if (!page) return;
    const restore = state.sessionHistoryReturn || {};
    state.sessionHistoryReturn = null;
    h.underDetail = false;
    h.open = true;
    h.loading = false;
    h.loadingAll = false;
    h.search = typeof restore.search === 'string' ? restore.search : (h.search || '');
    const input = $('sessionHistorySearch');
    if (input) input.value = h.search;
    const clear = $('sessionHistorySearchClear');
    if (clear) clear.hidden = !h.search;
    page.hidden = false;
    renderSessionHistory({resetScroll: true});
    const body = $('sessionHistoryBody');
    if (body) body.scrollTop = Number(restore.scrollTop) || 0;
  }

  // 若用户没走「返回」而是切换到其它会话/首页：丢弃暂存的历史页状态
  function cancelSessionHistoryUnderDetail() {
    const h = state.sessionHistory;
    if (!h.underDetail) return;
    h.underDetail = false;
    state.sessionHistoryReturn = null;
    const page = $('sessionHistoryPage');
    if (page) page.hidden = true;
    h.open = false;
    h.loading = false;
    h.loadingAll = false;
    trackOverlayClosed('sessionHistory');
  }

  function handleSessionHistoryBack() {
    if (isMobileView() && history.state?.cxOverlay === 'sessionHistory') {
      try { history.back(); return; } catch { /* fall through */ }
    }
    closeSessionHistory();
  }

  function isSessionFiltering() {
    return Boolean(String(state.sessionSearch || '').trim());
  }

  function sessionMatchesView(session, entry) {
    if (!session) return false;
    const q = String(state.sessionSearch || '').trim().toLowerCase();
    if (!q) return true;
    const haystack = [
      session.title || '',
      sessionDisplayName(session.id, ''),
      session.id || '',
      entry?.project?.name || '',
      entry?.project?.path || '',
      projectAliasName(entry?.project?.key || entry?.project?.path || ''),
      session.projectName || '',
      projectAliasName(session.projectKey || '')
    ].join(' ').toLowerCase();
    return haystack.includes(q);
  }

  function filteredProjectEntries(entries) {
    if (!isSessionFiltering()) return entries;
    return entries.map((entry) => ({
      ...entry,
      sessions: (entry.sessions || []).filter((session) => sessionMatchesView(session, entry)),
      filtering: true
    })).filter((entry) => entry.sessions.length > 0);
  }

  function clearSessionFilter() {
    state.sessionSearch = '';
    state.filterCollapsedProjects.clear();
    state.filterCollapsedGroups.clear();
    updateSideFilterUi();
    state.sessionsKey = '';
    state.activeKey = '';
    if (state.data) renderSessions(state.data);
  }

  function updateSideFilterUi() {
    const input = $('sessionSearchInput');
    const clear = $('sessionSearchClear');
    if (input && input.value !== (state.sessionSearch || '')) input.value = state.sessionSearch || '';
    if (clear) clear.hidden = !String(state.sessionSearch || '');
  }

  function renderActiveSessions(data, selectedMain) {
    const activeAll = data.active || [];
    const active = isSessionFiltering()
      ? activeAll.filter((s) => sessionMatchesView(s, {project: {name: projectDisplayNameByKey(s.projectKey, s.projectName), path: s.projectKey || ''}}))
      : activeAll;
    const activeSection = $('activeList')?.closest('.cx-active');
    // 无活跃会话时整栏隐藏，有活跃会话时动态显示
    if (activeSection) activeSection.hidden = !active.length;
    $('activeCount').textContent = active.length ? String(active.length) : '';
    const list = $('activeList');
    const key = JSON.stringify({
      selectedMain,
      q: state.sessionSearch || '',
      active: active.map((session) => [session.id, session.title, sessionDisplayName(session.id, ''), session.updatedAt, projectDisplayNameByKey(session.projectKey, session.projectName), session.status, session.running, pendingSignature(session.id), sessionTagSignature(session.id)])
    });
    if (key === state.activeKey) return;
    state.activeKey = key;
    list.textContent = '';
    if (!active.length) return;
    const nowMs = Date.now() + state.clockOffset;
    for (const session of active) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'cx-active-item';
      item.dataset.selected = session.id === selectedMain ? '1' : '0';
      item.dataset.id = session.id;
      item.dataset.originalTitle = session.title || '';
      const displayTitle = sessionDisplayName(session.id, session.title) || '（无标题）';
      const projectName = projectDisplayNameByKey(session.projectKey, session.projectName);
      const top = el('span', 'cx-active-top');
      const dot = el('span', 'cx-dot');
      dot.dataset.state = 'running';
      top.append(dot, el('span', 'cx-active-name', displayTitle));
      const tagChip = sessionTagChip(session.id);
      if (tagChip) top.append(tagChip);
      const meta = el('span', 'cx-active-meta');
      meta.dataset.updated = String(session.updatedAt || 0);
      meta.dataset.label = `${projectName ? `${projectName} · ` : ''}运行中`;
      meta.textContent = `${meta.dataset.label} · ${relativeText(Math.max(0, nowMs - (session.updatedAt || 0)))}`;
      item.append(top, meta);
      const pendingFlags = pendingFlagsRow(session.id, 'cx-active-flags');
      if (pendingFlags) item.append(pendingFlags);
      item.title = `${displayTitle}${projectName ? `
${projectName}` : ''}`;
      item.addEventListener('click', () => {
        if (Date.now() < swipeUi.suppressClickUntil) return;
        navigateTo(session.id);
      });
      list.append(item);
    }
  }

  const PROJECT_LAYOUT_STORAGE = 'bridge-execution-project-layout';

  function defaultProjectLayout() {
    return {version: 1, groups: [], assignments: {}, pinned: [], orders: {}, pinnedSessions: {}, sessionNames: {}, sessionOriginalTitles: {}, sessionTags: {}, projectNames: {}, expandedPinnedSessions: [], expandedSessionSubagents: [], collapsedProjects: [], collapsedGroups: [], projectNotes: {}};
  }

  function sessionDisplayName(conversationId, fallback = '') {
    const alias = state.projectLayout?.sessionNames?.[String(conversationId || '')];
    return alias || String(fallback || '');
  }

  // 项目自定义名称（layout.projectNames，按项目 key 即工作区绝对路径存）：
  // 只影响显示，不改实际路径与注入文本结构。
  function projectAliasName(projectKey) {
    const key = String(projectKey || '').trim();
    if (!key) return '';
    const alias = state.projectLayout?.projectNames?.[key];
    return typeof alias === 'string' ? alias : '';
  }

  function projectDisplayName(project) {
    const key = project?.key || project?.path || '';
    return projectAliasName(key) || String(project?.name || '').trim() || '未识别项目';
  }

  function projectDisplayNameByKey(projectKey, fallback = '') {
    return projectAliasName(projectKey) || String(fallback || '').trim();
  }

  // 会话标签 / 颜色（layout.sessionTags）：行内色点 + 小标签，纯视觉标记
  function sessionTagOf(conversationId) {
    const id = String(conversationId || '');
    if (!id) return null;
    const tag = state.projectLayout?.sessionTags?.[id];
    if (!tag || typeof tag !== 'object') return null;
    const label = typeof tag.label === 'string' ? tag.label : '';
    const color = SESSION_TAG_COLORS.includes(tag.color) ? tag.color : '';
    if (!label && !color) return null;
    return {label, color};
  }

  function sessionTagSignature(conversationId) {
    const tag = sessionTagOf(conversationId);
    return tag ? `${tag.color || ''}:${tag.label || ''}` : '';
  }

  function sessionTagChip(conversationId, className = '') {
    const tag = sessionTagOf(conversationId);
    if (!tag) return null;
    const chip = el('span', `cx-tag-chip${tag.label ? '' : ' is-dot'}${className ? ` ${className}` : ''}`);
    if (tag.color) {
      const dot = el('span', 'cx-tag-dot');
      dot.dataset.color = tag.color;
      chip.append(dot);
    }
    if (tag.label) chip.append(el('span', 'cx-tag-label', tag.label));
    const bits = [];
    if (tag.label) bits.push(`标签：${tag.label}`);
    if (tag.color) bits.push(`颜色：${SESSION_TAG_COLOR_LABELS[tag.color] || tag.color}`);
    chip.title = bits.join(' · ');
    return chip;
  }

  function normalizeProjectLayout(raw) {
    const layout = defaultProjectLayout();
    if (raw && typeof raw === 'object') {
      if (Array.isArray(raw.groups)) {
        const seen = new Set();
        for (const group of raw.groups) {
          const id = String(group?.id || '').trim();
          const name = String(group?.name || '').trim().slice(0, 60);
          if (!id || !name || seen.has(id)) continue;
          seen.add(id);
          const entry = {id, name};
          // 项目组说明与约束：多行文本，空的省略字段（保持旧数据形状）
          const note = String(group?.note || '').trim().slice(0, 1000);
          const constraints = String(group?.constraints || '').trim().slice(0, 1000);
          if (note) entry.note = note;
          if (constraints) entry.constraints = constraints;
          layout.groups.push(entry);
        }
      }
      // 项目说明（按项目 key 即工作区绝对路径存）：仅保留非空文本，最多 200 项、每项 500 字
      if (raw.projectNotes && typeof raw.projectNotes === 'object' && !Array.isArray(raw.projectNotes)) {
        let count = 0;
        for (const [key, note] of Object.entries(raw.projectNotes)) {
          if (count >= 200) break;
          const cleanKey = String(key || '').trim().slice(0, 500);
          const text = typeof note === 'string' ? note.trim().slice(0, 500) : '';
          if (!cleanKey || !text) continue;
          layout.projectNotes[cleanKey] = text;
          count += 1;
        }
      }
      if (raw.assignments && typeof raw.assignments === 'object') {
        for (const [key, value] of Object.entries(raw.assignments)) {
          if (typeof value === 'string' && layout.groups.some((group) => group.id === value)) layout.assignments[key] = value;
        }
      }
      if (Array.isArray(raw.pinned)) layout.pinned = [...new Set(raw.pinned.filter((key) => typeof key === 'string'))];
      if (raw.orders && typeof raw.orders === 'object') {
        for (const [key, list] of Object.entries(raw.orders)) {
          if (!Array.isArray(list)) continue;
          layout.orders[key] = [...new Set(list.filter((item) => typeof item === 'string'))];
        }
      }
      if (raw.pinnedSessions && typeof raw.pinnedSessions === 'object' && !Array.isArray(raw.pinnedSessions)) {
        for (const [id, value] of Object.entries(raw.pinnedSessions)) {
          if (!id || !value || typeof value !== 'object') continue;
          const projectKey = String(value.projectKey || '').trim();
          if (!projectKey) continue;
          layout.pinnedSessions[id] = {
            id,
            projectKey,
            projectName: String(value.projectName || '').slice(0, 200),
            title: String(value.title || '').slice(0, 500),
            updatedAt: Number(value.updatedAt) || 0,
            status: String(value.status || ''),
            running: Boolean(value.running)
          };
        }
      }
      if (raw.sessionNames && typeof raw.sessionNames === 'object' && !Array.isArray(raw.sessionNames)) {
        let count = 0;
        for (const [id, name] of Object.entries(raw.sessionNames)) {
          if (count >= 500) break;
          const cleanId = String(id || '').trim().slice(0, 200);
          const label = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 100);
          if (!cleanId || !label) continue;
          layout.sessionNames[cleanId] = label;
          count += 1;
        }
      }
      if (raw.sessionOriginalTitles && typeof raw.sessionOriginalTitles === 'object' && !Array.isArray(raw.sessionOriginalTitles)) {
        let count = 0;
        for (const [id, title] of Object.entries(raw.sessionOriginalTitles)) {
          if (count >= 500) break;
          const cleanId = String(id || '').trim().slice(0, 200);
          if (!cleanId || typeof title !== 'string') continue;
          layout.sessionOriginalTitles[cleanId] = title.replace(/\s+/g, ' ').trim().slice(0, 200);
          count += 1;
        }
      }
      // 项目自定义名称：按项目 key 存，名称 60 字内，空名称丢弃（留空恢复默认）
      if (raw.projectNames && typeof raw.projectNames === 'object' && !Array.isArray(raw.projectNames)) {
        let count = 0;
        for (const [key, value] of Object.entries(raw.projectNames)) {
          if (count >= 300) break;
          const cleanKey = String(key || '').trim().slice(0, 500);
          const name = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
          if (!cleanKey || !name) continue;
          layout.projectNames[cleanKey] = name;
          count += 1;
        }
      }
      // 会话标签/颜色：label 压缩空白并截断 12 字，color 仅接受预设色板；两者皆空丢弃
      if (raw.sessionTags && typeof raw.sessionTags === 'object' && !Array.isArray(raw.sessionTags)) {
        let count = 0;
        for (const [id, value] of Object.entries(raw.sessionTags)) {
          if (count >= 500) break;
          if (!id || !value || typeof value !== 'object') continue;
          const cleanId = String(id).trim().slice(0, 200);
          const label = typeof value.label === 'string'
            ? value.label.replace(/\s+/g, ' ').trim().slice(0, SESSION_TAG_LABEL_MAX)
            : '';
          const color = SESSION_TAG_COLORS.includes(value.color) ? value.color : '';
          if (!cleanId || (!label && !color)) continue;
          layout.sessionTags[cleanId] = {label, color};
          count += 1;
        }
      }
      if (Array.isArray(raw.collapsedProjects)) layout.collapsedProjects = raw.collapsedProjects.filter((key) => typeof key === 'string');
      if (Array.isArray(raw.collapsedGroups)) {
        layout.collapsedGroups = raw.collapsedGroups.filter((id) => layout.groups.some((group) => group.id === id));
      }
      if (Array.isArray(raw.expandedPinnedSessions)) {
        layout.expandedPinnedSessions = raw.expandedPinnedSessions.filter((key) => typeof key === 'string');
      }
      if (Array.isArray(raw.expandedSessionSubagents)) {
        layout.expandedSessionSubagents = raw.expandedSessionSubagents.filter((key) => typeof key === 'string');
      }
    }
    return layout;
  }

  function loadProjectLayout() {
    let raw = null;
    try { raw = JSON.parse(localStorage.getItem(PROJECT_LAYOUT_STORAGE) || 'null'); } catch { raw = null; }
    return normalizeProjectLayout(raw);
  }

  function saveProjectLayout() {
    const layout = state.projectLayout;
    if (!layout) return;
    layout.collapsedProjects = [...state.collapsedProjects];
    layout.collapsedGroups = [...state.collapsedGroups];
    layout.expandedPinnedSessions = [...state.expandedPinnedSessions];
    layout.expandedSessionSubagents = [...state.expandedSessionSubagents];
    try { localStorage.setItem(PROJECT_LAYOUT_STORAGE, JSON.stringify(layout)); } catch { /* storage is optional */ }
    queueSettingSync('layout', layout);
  }

  function bumpProjectLayout() {
    saveProjectLayout();
    state.sessionListVersion += 1;
    if (state.data) renderSessions(state.data);
  }

  function projectGroupIdFor(projectKey) {
    const layout = state.projectLayout;
    if (!layout) return '';
    const groupId = layout.assignments[projectKey];
    return groupId && layout.groups.some((group) => group.id === groupId) ? groupId : '';
  }

  function projectGroupById(groupId) {
    if (!groupId) return null;
    return (state.projectLayout?.groups || []).find((group) => group.id === groupId) || null;
  }

  // 项目说明：按项目 key（工作区绝对路径）存在 layout.projectNotes 里，跨端同步。
  function projectNoteFor(projectKey) {
    const key = String(projectKey || '').trim();
    if (!key) return '';
    return String(state.projectLayout?.projectNotes?.[key] || '');
  }

  function setProjectNote(projectKey, note) {
    const key = String(projectKey || '').trim();
    if (!key) return;
    const layout = state.projectLayout || defaultProjectLayout();
    if (!layout.projectNotes || typeof layout.projectNotes !== 'object') layout.projectNotes = {};
    const text = String(note || '').trim().slice(0, 500);
    if (text) layout.projectNotes[key] = text;
    else delete layout.projectNotes[key];
    state.projectLayout = layout;
    bumpProjectLayout();
  }

  function containerOrder(containerId) {
    const key = containerId ? `group:${containerId}` : '__ungrouped__';
    const list = state.projectLayout?.orders?.[key];
    return Array.isArray(list) ? list : [];
  }

  function setContainerOrder(containerId, keys) {
    const key = containerId ? `group:${containerId}` : '__ungrouped__';
    if (!state.projectLayout.orders) state.projectLayout.orders = {};
    state.projectLayout.orders[key] = [...new Set(keys.filter((item) => typeof item === 'string'))];
  }

  function pruneProjectOrders(projectKey) {
    const orders = state.projectLayout?.orders;
    if (!orders) return;
    for (const [key, list] of Object.entries(orders)) {
      if (!Array.isArray(list) || !list.includes(projectKey)) continue;
      orders[key] = list.filter((item) => item !== projectKey);
    }
  }

  function expandedProjectEntries(data = state.data) {
    const projects = data?.projects || [];
    return projects.map((project) => {
      const extras = state.projectExtra.get(project.key);
      const sessions = mergedProjectSessions(project, extras);
      const total = Math.max(Number(project.total) || 0, Number(extras?.total) || 0, sessions.length);
      return {project, extras, sessions, total};
    });
  }

  function sortedProjectEntries(entries, containerId) {
    const order = containerOrder(containerId);
    const orderIndex = new Map(order.map((key, index) => [key, index]));
    const pinned = new Set(state.projectLayout?.pinned || []);
    return entries.slice().sort((a, b) => {
      const pa = pinned.has(a.project.key) ? 0 : 1;
      const pb = pinned.has(b.project.key) ? 0 : 1;
      if (pa !== pb) return pa - pb;
      const ia = orderIndex.has(a.project.key) ? orderIndex.get(a.project.key) : Number.POSITIVE_INFINITY;
      const ib = orderIndex.has(b.project.key) ? orderIndex.get(b.project.key) : Number.POSITIVE_INFINITY;
      if (ia !== ib) return ia - ib;
      return 0;
    });
  }

  function moveProjectLayout(sourceKey, targetGroupId, targetKey = '', before = false) {
    if (!sourceKey) return;
    const destGroup = targetGroupId && state.projectLayout.groups.some((group) => group.id === targetGroupId) ? targetGroupId : '';
    const entries = expandedProjectEntries();
    const targetEntries = entries.filter((entry) => (projectGroupIdFor(entry.project.key) || '') === destGroup && entry.project.key !== sourceKey);
    const keys = sortedProjectEntries(targetEntries, destGroup).map((entry) => entry.project.key);
    let insertAt = keys.length;
    if (targetKey && targetKey !== sourceKey) {
      const pos = keys.indexOf(targetKey);
      if (pos >= 0) insertAt = before ? pos : pos + 1;
    }
    keys.splice(insertAt, 0, sourceKey);
    pruneProjectOrders(sourceKey);
    if (destGroup) state.projectLayout.assignments[sourceKey] = destGroup;
    else delete state.projectLayout.assignments[sourceKey];
    setContainerOrder(destGroup, keys);
    bumpProjectLayout();
  }

  function moveProjectToGroup(projectKey, groupId) {
    const targetGroup = groupId && state.projectLayout.groups.some((group) => group.id === groupId) ? groupId : '';
    if ((projectGroupIdFor(projectKey) || '') === targetGroup) return;
    const entries = expandedProjectEntries().filter((entry) => (projectGroupIdFor(entry.project.key) || '') === targetGroup && entry.project.key !== projectKey);
    const keys = sortedProjectEntries(entries, targetGroup).map((entry) => entry.project.key);
    keys.push(projectKey);
    pruneProjectOrders(projectKey);
    if (targetGroup) state.projectLayout.assignments[projectKey] = targetGroup;
    else delete state.projectLayout.assignments[projectKey];
    setContainerOrder(targetGroup, keys);
    bumpProjectLayout();
  }

  function moveProjectByOffset(projectKey, delta) {
    const groupId = projectGroupIdFor(projectKey);
    const entries = sortedProjectEntries(expandedProjectEntries().filter((entry) => (projectGroupIdFor(entry.project.key) || '') === groupId), groupId);
    const keys = entries.map((entry) => entry.project.key);
    const index = keys.indexOf(projectKey);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= keys.length) return;
    [keys[index], keys[target]] = [keys[target], keys[index]];
    setContainerOrder(groupId, keys);
    bumpProjectLayout();
  }

  // 项目组顺序即 layout.groups 数组顺序：按偏移上下移动（菜单「上移/下移」）。
  function moveGroupByOffset(groupId, delta) {
    const groups = state.projectLayout?.groups || [];
    const index = groups.findIndex((group) => group.id === groupId);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= groups.length) return;
    [groups[index], groups[target]] = [groups[target], groups[index]];
    bumpProjectLayout();
  }

  // 拖动项目组：把 groupId 移到 targetId 的前/后（targetId 为空时移到末尾）。
  function moveGroupLayout(groupId, targetId, before = false) {
    const groups = state.projectLayout?.groups || [];
    const from = groups.findIndex((group) => group.id === groupId);
    if (from < 0) return;
    if (!targetId) {
      nextGroupLayout(groups, from, groups.length);
      return;
    }
    const targetIndex = groups.findIndex((group) => group.id === targetId);
    if (targetIndex < 0 || targetIndex === from) return;
    let insertAt = before ? targetIndex : targetIndex + 1;
    if (from < insertAt) insertAt -= 1;
    nextGroupLayout(groups, from, Math.max(0, Math.min(groups.length - 1, insertAt)));
  }

  function nextGroupLayout(groups, from, insertAt) {
    if (insertAt === from) return;
    const [moved] = groups.splice(from, 1);
    if (!moved) return;
    groups.splice(Math.max(0, Math.min(groups.length, insertAt)), 0, moved);
    bumpProjectLayout();
  }

  function toggleProjectPin(projectKey) {
    const pinned = new Set(state.projectLayout.pinned || []);
    if (pinned.has(projectKey)) pinned.delete(projectKey);
    else pinned.add(projectKey);
    state.projectLayout.pinned = [...pinned];
    bumpProjectLayout();
  }

  function toggleSessionPin(session, entry) {
    const layout = state.projectLayout;
    if (!layout.pinnedSessions || typeof layout.pinnedSessions !== 'object') layout.pinnedSessions = {};
    if (layout.pinnedSessions[session.id]) {
      delete layout.pinnedSessions[session.id];
      const remaining = Object.values(layout.pinnedSessions).some((item) => item && item.projectKey === entry.project.key);
      if (!remaining) state.expandedPinnedSessions.delete(entry.project.key);
    } else {
      layout.pinnedSessions[session.id] = {
        id: session.id,
        projectKey: entry.project.key,
        projectName: entry.project.name || '',
        title: session.title || '',
        updatedAt: Number(session.updatedAt) || 0,
        status: session.status || '',
        running: Boolean(session.running)
      };
    }
    bumpProjectLayout();
  }

  function refreshPinnedSessionSnapshots(expanded) {
    const pinned = state.projectLayout?.pinnedSessions;
    if (!pinned || typeof pinned !== 'object') return;
    const live = new Map();
    for (const entry of expanded) {
      for (const session of entry.sessions) live.set(session.id, {session, entry});
    }
    let changed = false;
    for (const [id, saved] of Object.entries(pinned)) {
      const found = live.get(id);
      if (!found) continue;
      const next = {
        ...saved,
        id,
        projectKey: found.entry.project.key,
        projectName: found.entry.project.name || '',
        title: found.session.title || '',
        updatedAt: Number(found.session.updatedAt) || 0,
        status: found.session.status || '',
        running: Boolean(found.session.running)
      };
      if (JSON.stringify(next) !== JSON.stringify(saved)) {
        pinned[id] = next;
        changed = true;
      }
    }
    if (changed) saveProjectLayout();
  }

  function pinnedSessionsForProject(projectKey, entry) {
    const pinned = state.projectLayout?.pinnedSessions;
    if (!pinned || typeof pinned !== 'object') return [];
    const liveById = new Map((entry?.sessions || []).map((session) => [session.id, session]));
    const list = [];
    for (const saved of Object.values(pinned)) {
      if (!saved || saved.projectKey !== projectKey) continue;
      const live = liveById.get(saved.id);
      list.push({
        id: saved.id,
        title: live?.title ?? saved.title ?? '',
        updatedAt: live ? Number(live.updatedAt) || 0 : Number(saved.updatedAt) || 0,
        status: live?.status ?? saved.status ?? '',
        running: live ? Boolean(live.running) : Boolean(saved.running)
      });
    }
    return list;
  }

  function removeSessionFromLocalCache(sessionId) {
    let changed = false;
    for (const extras of state.projectExtra.values()) {
      if (!extras || !Array.isArray(extras.sessions)) continue;
      const before = extras.sessions.length;
      extras.sessions = extras.sessions.filter((item) => item.id !== sessionId);
      if (extras.sessions.length !== before) {
        extras.total = Math.max(0, (Number(extras.total) || 0) - 1);
        changed = true;
      }
    }
    if (state.projectLayout?.pinnedSessions && state.projectLayout.pinnedSessions[sessionId]) {
      const removed = state.projectLayout.pinnedSessions[sessionId];
      delete state.projectLayout.pinnedSessions[sessionId];
      const projectKey = removed?.projectKey || '';
      if (projectKey && !Object.values(state.projectLayout.pinnedSessions).some((item) => item && item.projectKey === projectKey)) {
        state.expandedPinnedSessions.delete(projectKey);
      }
      changed = true;
    }
    if (changed) saveProjectLayout();
    state.sessionListVersion += 1;
    state.sessionsKey = '';
  }

  function deleteProjectGroup(groupId) {
    const group = state.projectLayout.groups.find((item) => item.id === groupId);
    if (!group) return;
    const moved = Object.entries(state.projectLayout.assignments).filter(([, id]) => id === groupId).map(([key]) => key);
    state.projectLayout.groups = state.projectLayout.groups.filter((item) => item.id !== groupId);
    for (const key of moved) {
      delete state.projectLayout.assignments[key];
      pruneProjectOrders(key);
    }
    if (state.projectLayout.orders) delete state.projectLayout.orders[`group:${groupId}`];
    state.collapsedGroups.delete(groupId);
    bumpProjectLayout();
  }

  function updateCollapseAllButton() {
    const button = $('projectCollapseAll');
    if (!button) return;
    const filtering = isSessionFiltering();
    const view = filtering ? filteredProjectEntries(expandedProjectEntries()) : [];
    const projects = filtering ? view.map((entry) => ({key: entry.project.key})) : (state.data?.projects || []);
    const groups = state.projectLayout?.groups || [];
    const hasItems = filtering ? view.length > 0 : (projects.length > 0 || groups.length > 0);
    const allCollapsed = hasItems
      && (filtering
        ? projects.every((project) => state.filterCollapsedProjects.has(project.key))
        : (projects.every((project) => state.collapsedProjects.has(project.key))
          && groups.every((group) => state.collapsedGroups.has(group.id))));
    button.textContent = allCollapsed ? '全部展开' : '全部收起';
    button.disabled = !hasItems;
    button.title = allCollapsed ? '展开所有项目与会话分组' : '收起所有项目与会话分组';
  }

  function toggleAllProjects() {
    if (isSessionFiltering()) {
      const view = filteredProjectEntries(expandedProjectEntries());
      const allCollapsed = view.length > 0 && view.every((entry) => state.filterCollapsedProjects.has(entry.project.key));
      if (allCollapsed) { state.filterCollapsedProjects.clear(); state.filterCollapsedGroups.clear(); }
      else { view.forEach((entry) => state.filterCollapsedProjects.add(entry.project.key)); state.filterCollapsedGroups.clear(); }
      state.sessionsKey = '';
      if (state.data) renderSessions(state.data);
      updateCollapseAllButton();
      return;
    }
    const projects = state.data?.projects || [];
    const groups = state.projectLayout?.groups || [];
    const hasItems = projects.length > 0 || groups.length > 0;
    if (!hasItems) return;
    const allCollapsed = projects.every((project) => state.collapsedProjects.has(project.key))
      && groups.every((group) => state.collapsedGroups.has(group.id));
    if (allCollapsed) {
      state.collapsedProjects.clear();
      state.collapsedGroups.clear();
    } else {
      for (const project of projects) state.collapsedProjects.add(project.key);
      for (const group of groups) state.collapsedGroups.add(group.id);
      state.expandedPinnedSessions.clear();
    }
    bumpProjectLayout();
    updateCollapseAllButton();
  }

  // ---------- project menu / group modal / drag ----------
  const projectMenuUi = {layer: null, panel: null};
  const projectGroupUi = {mode: 'create', groupId: '', selected: new Set()};
  let projectDrag = null;
  let groupDrag = null;

  function ensureProjectMenu() {
    if (projectMenuUi.layer) return;
    const layer = el('div', 'cx-project-menu-layer');
    layer.hidden = true;
    const backdrop = el('div', 'cx-project-menu-backdrop');
    const panel = el('div', 'cx-project-menu');
    panel.setAttribute('role', 'menu');
    layer.append(backdrop, panel);
    document.body.append(layer);
    backdrop.addEventListener('click', closeProjectMenu);
    window.addEventListener('resize', closeProjectMenu);
    projectMenuUi.layer = layer;
    projectMenuUi.panel = panel;
  }

  function closeProjectMenu() {
    if (!projectMenuUi.layer || projectMenuUi.layer.hidden) return;
    projectMenuUi.layer.hidden = true;
    projectMenuUi.panel.textContent = '';
    const more = $('topMoreOpen');
    if (more) more.setAttribute('aria-expanded', 'false');
    trackOverlayClosed('projectMenu');
  }

  function openSidebarMenu(items, anchor) {
    ensureProjectMenu();
    const panel = projectMenuUi.panel;
    panel.textContent = '';
    let firstEnabled = null;
    for (const item of items || []) {
      if (!item) continue;
      if (item.separator) { panel.append(el('div', 'cx-project-menu-sep')); continue; }
      if (item.heading) { panel.append(el('div', 'cx-project-menu-heading', item.heading)); continue; }
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `cx-project-menu-item${item.danger ? ' danger' : ''}`;
      button.setAttribute('role', 'menuitem');
      button.disabled = Boolean(item.disabled);
      if (item.title) button.title = item.title;
      if (item.icon) {
        const icon = el('span', 'cx-project-menu-icon');
        icon.append(svgIcon(item.icon));
        button.append(icon);
      }
      button.append(el('span', 'cx-project-menu-label', item.label));
      if (item.hint) button.append(el('span', 'cx-project-menu-hint', item.hint));
      if (item.checked) button.append(el('span', 'cx-project-menu-check', '✓'));
      if (!button.disabled && !firstEnabled) firstEnabled = button;
      button.addEventListener('click', () => {
        closeProjectMenu();
        item.action?.();
      });
      panel.append(button);
    }
    projectMenuUi.layer.hidden = false;
    trackOverlayOpen('projectMenu', closeProjectMenu);
    const z = displayTotalZoom();
    const visual = anchor?.getBoundingClientRect?.();
    const rect = visual
      ? {left: visual.left / z, bottom: visual.bottom / z, top: visual.top / z}
      : {left: 12, bottom: 12, top: 12};
    const viewWidth = window.innerWidth / z;
    const viewHeight = window.innerHeight / z;
    panel.style.removeProperty('left');
    panel.style.removeProperty('top');
    const width = panel.offsetWidth || 220;
    const height = panel.offsetHeight || 200;
    const margin = 8;
    const left = Math.max(margin, Math.min(viewWidth - width - margin, rect.left));
    const below = rect.bottom + 6;
    const top = below + height <= viewHeight - margin ? below : Math.max(margin, rect.top - height - 6);
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    requestAnimationFrame(() => { try { firstEnabled?.focus({preventScroll: true}); } catch { /* optional */ } });
  }

  function buildProjectMenuItems(project) {
    const pinned = (state.projectLayout.pinned || []).includes(project.key);
    const groupId = projectGroupIdFor(project.key);
    const entries = sortedProjectEntries(expandedProjectEntries().filter((entry) => (projectGroupIdFor(entry.project.key) || '') === groupId), groupId);
    const index = entries.findIndex((entry) => entry.project.key === project.key);
    const items = [
      {label: '重命名项目…', action: () => openProjectRenameModal(project)},
      {label: '编辑项目说明…', action: () => openProjectNoteModal(project)},
      {separator: true},
      {label: pinned ? '取消钉住' : '钉住到顶部', action: () => toggleProjectPin(project.key)},
      {separator: true},
      {label: '上移', disabled: index <= 0, action: () => moveProjectByOffset(project.key, -1)},
      {label: '下移', disabled: index < 0 || index >= entries.length - 1, action: () => moveProjectByOffset(project.key, 1)},
      {separator: true},
      {heading: '移动到项目组'}
    ];
    for (const group of state.projectLayout.groups) {
      items.push({label: group.name, checked: group.id === groupId, action: () => moveProjectToGroup(project.key, group.id)});
    }
    if (groupId) items.push({label: '移出项目组', action: () => moveProjectToGroup(project.key, '')});
    items.push({label: '新建项目组…', action: () => openProjectGroupModal({mode: 'create', selected: [project.key]})});
    return items;
  }

  function openProjectMenu(project, anchor) {
    openSidebarMenu(buildProjectMenuItems(project), anchor);
  }

  function openGroupMenu(group, anchor) {
    const groups = state.projectLayout?.groups || [];
    const index = groups.findIndex((item) => item.id === group.id);
    openSidebarMenu([
      {label: '编辑项目组（名称/说明/约束）…', action: () => openProjectGroupModal({mode: 'edit', groupId: group.id})},
      {separator: true},
      {label: '上移', disabled: index <= 0, action: () => moveGroupByOffset(group.id, -1)},
      {label: '下移', disabled: index < 0 || index >= groups.length - 1, action: () => moveGroupByOffset(group.id, 1)},
      {separator: true},
      {label: '删除项目组（项目移出）', danger: true, action: () => deleteProjectGroup(group.id)}
    ], anchor);
  }

  // ---------- 顶栏「更多」功能菜单：右上角只保留一个三点按钮，点击弹出图标 + 名称列表 ----------
  function topMenuVoiceInfo() {
    const status = state.voiceStatus;
    const knownUnavailable = Boolean(status && (!status.available || status.voiceChat === false));
    const secure = voiceSecureContext();
    const context = state.pendingConversation ? null : composerContext();
    const hasMainComposer = Boolean(context && !context.subagent && !context.draft);
    const homeComposer = Boolean(context && context.draft && state.pane === 'home');
    const active = state.voice.callState !== 'idle';
    const visible = state.voiceButtons.chat === true && (hasMainComposer || homeComposer || active);
    const usable = secure && !knownUnavailable;
    const reason = !usable
      ? (!secure ? '语音对话需要 HTTPS 或本机地址访问（当前页面无法使用麦克风）' : voiceAvailabilityText(status))
      : '';
    return {visible, usable, reason, active};
  }

  function topMenuItems() {
    const items = [
      {icon: 'gear', label: '设置', action: () => openDisplaySettings()}
    ];
    const wsId = wsConversationId();
    if (state.pane === 'home' || (state.pane === 'detail' && Boolean(wsId))) {
      items.push({icon: 'branch', label: '工作区', action: () => wsOpenPanel()});
    }
    if (state.pane === 'detail' && Boolean(state.conversation || state.activeConversationId)) {
      items.push({icon: 'list', label: '对话大纲', action: () => openSessionOutline()});
      items.push({icon: 'file', label: '会话总结', action: () => openSessionSummary()});
    }
    const voice = topMenuVoiceInfo();
    if (voice.visible) {
      if (voice.active) {
        items.push({icon: 'wave', label: '结束语音对话', action: () => stopVoiceCall('user')});
      } else {
        items.push({
          icon: 'wave',
          label: '语音对话',
          hint: voice.usable ? '' : '不可用',
          title: voice.usable ? '开始实时语音对话' : voice.reason,
          disabled: !voice.usable,
          action: () => { void toggleVoiceChat(); }
        });
      }
    }
    items.push({separator: true});
    items.push({icon: 'clock', label: '历史会话', action: () => openSessionHistory()});
    return items;
  }

  function openTopMenu(anchor) {
    const more = $('topMoreOpen');
    openSidebarMenu(topMenuItems(), anchor || more);
    if (more) more.setAttribute('aria-expanded', 'true');
  }

  // ---------- 项目自定义名称 / 重命名（layout.projectNames，跨端同步） ----------
  const projectRenameUi = {key: '', defaultName: '', saving: false};

  function openProjectRenameModal(project) {
    const key = String(project?.key || project?.path || '').trim();
    if (!key) return;
    const modal = $('projectRenameModal');
    if (!modal) return;
    closeProjectMenu();
    projectRenameUi.key = key;
    projectRenameUi.defaultName = String(project?.name || '').trim();
    projectRenameUi.saving = false;
    const alias = projectAliasName(key);
    const input = $('projectRenameInput');
    if (input) {
      input.value = alias || projectRenameUi.defaultName;
      input.disabled = false;
    }
    const hint = $('projectRenameHint');
    if (hint) {
      hint.textContent = `${alias ? '当前为自定义名称；' : ''}默认名称：${projectRenameUi.defaultName || '未识别项目'} · 路径：${project?.path || key}（留空保存恢复默认）`;
    }
    const save = $('projectRenameSave');
    if (save) { save.disabled = false; save.textContent = '保存'; }
    const cancel = $('projectRenameCancel');
    if (cancel) cancel.disabled = false;
    modal.hidden = false;
    trackOverlayOpen('projectRenameModal', closeProjectRenameModal);
    setTimeout(() => {
      try { input?.focus(); input?.select(); } catch { /* ignore */ }
    }, 30);
  }

  function closeProjectRenameModal() {
    if (projectRenameUi.saving) return;
    const modal = $('projectRenameModal');
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    projectRenameUi.key = '';
    trackOverlayClosed('projectRenameModal');
  }

  function saveProjectRename() {
    const key = projectRenameUi.key;
    if (!key || projectRenameUi.saving) return;
    const input = $('projectRenameInput');
    const raw = String(input?.value || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const defaultName = String(projectRenameUi.defaultName || '').trim();
    const alias = raw && raw !== defaultName ? raw : '';
    const layout = state.projectLayout || defaultProjectLayout();
    if (!layout.projectNames || typeof layout.projectNames !== 'object') layout.projectNames = {};
    const previous = projectAliasName(key);
    if (alias) layout.projectNames[key] = alias;
    else delete layout.projectNames[key];
    state.projectLayout = layout;
    closeProjectRenameModal();
    saveProjectLayout();
    state.sessionListVersion += 1;
    state.sessionsKey = '';
    state.activeKey = '';
    state.homeQuickKey = '';
    uiSigs.crumb = '';
    uiSigs.summary = '';
    if (state.data) {
      renderSessions(state.data);
      if (state.data.trace) renderCrumb(state.data);
      if (state.pane === 'home') renderHomeSections(state.data);
    }
    if (previous !== alias) showCenterTip(alias ? `项目已重命名为「${alias}」` : '已恢复默认项目名称', 'info');
  }

  // ---------- 项目说明编辑弹窗 ----------
  const projectNoteUi = {projectKey: ''};

  function openProjectNoteModal(project) {
    const key = String(project?.key || '').trim();
    if (!key) return;
    const modal = $('projectNoteModal');
    if (!modal) return;
    closeProjectMenu();
    projectNoteUi.projectKey = key;
    const nameNode = $('projectNoteName');
    if (nameNode) nameNode.textContent = projectDisplayName(project);
    const pathNode = $('projectNotePath');
    if (pathNode) pathNode.textContent = project.path || '';
    const input = $('projectNoteInput');
    if (input) input.value = projectNoteFor(key);
    const error = $('projectNoteError');
    if (error) { error.hidden = true; error.textContent = ''; }
    modal.hidden = false;
    trackOverlayOpen('projectNoteModal', closeProjectNoteModal);
    setTimeout(() => { try { input?.focus(); } catch { /* ignore */ } }, 20);
  }

  function closeProjectNoteModal() {
    const modal = $('projectNoteModal');
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    projectNoteUi.projectKey = '';
    trackOverlayClosed('projectNoteModal');
  }

  function saveProjectNoteModal() {
    const key = projectNoteUi.projectKey;
    if (!key) return;
    const input = $('projectNoteInput');
    const note = String(input?.value || '').trim().slice(0, 500);
    setProjectNote(key, note);
    closeProjectNoteModal();
    showCenterTip(note ? '已保存项目说明' : '已清空项目说明', 'info');
  }

  function renderProjectGroupProjectList() {
    const list = $('projectGroupProjects');
    if (!list) return;
    list.textContent = '';
    const projects = state.data?.projects || [];
    if (!projects.length) {
      list.append(el('div', 'cx-workspace-empty', '暂无项目'));
      return;
    }
    for (const project of projects) {
      const label = document.createElement('label');
      label.className = 'cx-group-project-item';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = projectGroupUi.selected.has(project.key);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) projectGroupUi.selected.add(project.key);
        else projectGroupUi.selected.delete(project.key);
      });
      label.append(
        checkbox,
        el('span', 'cx-group-project-name', projectDisplayName(project)),
        el('span', 'cx-group-project-path', project.path || '')
      );
      list.append(label);
    }
  }

  function openProjectGroupModal({mode = 'create', groupId = '', selected = []} = {}) {
    const modal = $('projectGroupModal');
    if (!modal) return;
    closeProjectMenu();
    const editing = mode !== 'create';
    projectGroupUi.mode = editing ? 'edit' : 'create';
    projectGroupUi.groupId = groupId;
    projectGroupUi.selected = new Set(selected);
    const group = editing ? state.projectLayout.groups.find((item) => item.id === groupId) : null;
    if (editing && !group) return;
    const title = $('projectGroupTitle');
    if (title) title.textContent = editing ? '编辑项目组' : '新建项目组';
    const nameInput = $('projectGroupName');
    if (nameInput) nameInput.value = group?.name || '';
    const noteInput = $('projectGroupNote');
    if (noteInput) noteInput.value = group?.note || '';
    const constraintsInput = $('projectGroupConstraints');
    if (constraintsInput) constraintsInput.value = group?.constraints || '';
    const field = $('projectGroupProjectsField');
    if (field) field.hidden = editing;
    const submit = $('projectGroupSubmit');
    if (submit) submit.textContent = editing ? '保存' : '创建项目组';
    const error = $('projectGroupError');
    if (error) { error.hidden = true; error.textContent = ''; }
    renderProjectGroupProjectList();
    modal.hidden = false;
    trackOverlayOpen('projectGroupModal', closeProjectGroupModal);
    setTimeout(() => nameInput?.focus(), 20);
  }

  function closeProjectGroupModal() {
    const modal = $('projectGroupModal');
    if (modal) modal.hidden = true;
    const error = $('projectGroupError');
    if (error) { error.hidden = true; error.textContent = ''; }
    trackOverlayClosed('projectGroupModal');
  }

  function submitProjectGroupModal() {
    const nameInput = $('projectGroupName');
    const name = String(nameInput?.value || '').trim();
    const note = String($('projectGroupNote')?.value || '').trim().slice(0, 1000);
    const constraints = String($('projectGroupConstraints')?.value || '').trim().slice(0, 1000);
    const errorNode = $('projectGroupError');
    const fail = (message) => {
      if (errorNode) {
        errorNode.hidden = false;
        errorNode.textContent = message;
      }
    };
    if (!name) { fail('请输入项目组名称'); nameInput?.focus(); return; }
    if (name.length > 60) { fail('项目组名称最多 60 字'); return; }
    const layout = state.projectLayout;
    if (layout.groups.some((group) => group.id !== projectGroupUi.groupId && group.name.toLowerCase() === name.toLowerCase())) {
      fail('已存在同名项目组');
      return;
    }
    if (projectGroupUi.mode !== 'create') {
      const group = layout.groups.find((item) => item.id === projectGroupUi.groupId);
      if (!group) { fail('项目组不存在'); return; }
      group.name = name;
      if (note) group.note = note;
      else delete group.note;
      if (constraints) group.constraints = constraints;
      else delete group.constraints;
    } else {
      const groupId = `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
      const entry = {id: groupId, name};
      if (note) entry.note = note;
      if (constraints) entry.constraints = constraints;
      layout.groups.push(entry);
      const projectKeys = new Set((state.data?.projects || []).map((project) => project.key));
      const selected = [...projectGroupUi.selected].filter((key) => projectKeys.has(key));
      if (selected.length) {
        for (const key of selected) {
          pruneProjectOrders(key);
          layout.assignments[key] = groupId;
        }
        setContainerOrder(groupId, selected);
      }
    }
    closeProjectGroupModal();
    bumpProjectLayout();
  }

  const confirmUi = {action: null, busy: false, label: '确认删除', after: null};

  function openConfirmDialog({title = '确认', message = '', detail = '', confirmLabel = '确认删除', danger = true, onConfirm = null, afterConfirm = null} = {}) {
    const modal = $('confirmModal');
    if (!modal) return;
    confirmUi.action = onConfirm;
    confirmUi.busy = false;
    confirmUi.label = confirmLabel;
    confirmUi.after = typeof afterConfirm === 'function' ? afterConfirm : null;
    const titleNode = $('confirmTitle');
    if (titleNode) titleNode.textContent = title;
    const messageNode = $('confirmMessage');
    if (messageNode) messageNode.textContent = message;
    const detailNode = $('confirmDetail');
    if (detailNode) {
      detailNode.textContent = detail || '';
      detailNode.hidden = !detail;
    }
    const errorNode = $('confirmError');
    if (errorNode) { errorNode.hidden = true; errorNode.textContent = ''; }
    const submit = $('confirmSubmit');
    if (submit) {
      submit.textContent = confirmLabel;
      submit.className = `cx-btn ${danger ? 'cx-btn-danger' : 'cx-btn-primary'}`;
      submit.disabled = false;
    }
    const cancel = $('confirmCancel');
    if (cancel) cancel.disabled = false;
    modal.hidden = false;
    trackOverlayOpen('confirmModal', closeConfirmDialog);
    setTimeout(() => $('confirmCancel')?.focus(), 20);
  }

  function closeConfirmDialog() {
    if (confirmUi.busy) return;
    const modal = $('confirmModal');
    if (modal) modal.hidden = true;
    confirmUi.action = null;
    confirmUi.after = null;
    trackOverlayClosed('confirmModal');
  }

  async function submitConfirmDialog() {
    if (confirmUi.busy || typeof confirmUi.action !== 'function') return;
    confirmUi.busy = true;
    const submit = $('confirmSubmit');
    const cancel = $('confirmCancel');
    const errorNode = $('confirmError');
    if (errorNode) { errorNode.hidden = true; errorNode.textContent = ''; }
    if (submit) { submit.disabled = true; submit.textContent = '处理中…'; }
    if (cancel) cancel.disabled = true;
    try {
      await confirmUi.action();
      confirmUi.busy = false;
      confirmUi.action = null;
      const after = confirmUi.after;
      confirmUi.after = null;
      const modal = $('confirmModal');
      if (modal) modal.hidden = true;
      trackOverlayClosed('confirmModal');
      if (typeof after === 'function') {
        try { after(); } catch { /* follow-up navigation is best effort */ }
      }
    } catch (error) {
      confirmUi.busy = false;
      if (errorNode) {
        errorNode.hidden = false;
        errorNode.textContent = String(error?.message || error);
      }
      if (submit) {
        submit.disabled = false;
        submit.textContent = confirmUi.label;
      }
      if (cancel) cancel.disabled = false;
    }
  }

  function deleteSessionWithConfirm(session, entry) {
    const sessionId = session?.id;
    if (!sessionId) return;
    const title = session.title || '（无标题）';
    let forksAcknowledged = false;
    const runDelete = async (force = false) => {
      const result = await apiJson('api/execution/sessions/delete', {
        method: 'POST',
        body: {conversation: sessionId, confirm: true, ...(force ? {force: true} : {}), ...(forksAcknowledged ? {acknowledgeForks: true} : {})}
      });
      removeSessionFromLocalCache(sessionId);
      const cachedDeleted = state.caches.conversations.get(sessionId);
      if (cachedDeleted) {
        cachedDeleted.evicted = true;
        cachedDeleted.requestSeq += 1;
        state.caches.conversations.delete(sessionId);
      }
      const wasCurrent = state.data?.selected === sessionId
        || state.data?.trace?.conversation?.id === sessionId
        || state.conversation === sessionId;
      if (wasCurrent) {
        state.conversation = '';
        state.follow = true;
        const follow = $('followToggle');
        if (follow) follow.checked = true;
        state.etag = '';
        state.selected = '';
        state.firstRender = true;
        state.stickBottom = true;
        state.activeUiId = '';
        state.seen.clear();
        state.folds.clear();
        state.fileChanges = new Map();
        state.mdPreview.clear();
        resetTimelineState();
        const timeline = $('timeline');
        if (timeline) timeline.textContent = '';
        closeFileViewer();
        syncUrl();
      }
      const preservedForks = Number(result?.forkChildren) || 0;
      const forkNote = preservedForks > 0 ? `，${preservedForks} 个分支会话已保留` : '';
      const warning = result?.agentHostWarning ? `（Grok Build 会话删除警告：${result.agentHostWarning}）` : '';
      setComposerNote(`会话已删除${forkNote}${warning}`);
      refreshNow({overview: true, live: true});
    };
    openConfirmDialog({
      title: '删除会话',
      message: '确定删除这个会话吗？删除后无法恢复。',
      detail: `${title}\n${sessionId}`,
      confirmLabel: '确认删除',
      danger: true,
      onConfirm: async () => {
        try {
          await runDelete(false);
        } catch (error) {
          if (error?.code === 'fork_children') {
            // 有分支会话引用：明确告知分支会保留，再由用户确认一次才删除父会话。
            forksAcknowledged = true;
            const forks = Array.isArray(error.payload?.forks) ? error.payload.forks : [];
            const names = forks.map((item) => item?.title || item?.id || '').filter(Boolean);
            const shown = names.slice(0, 4).join('、');
            const more = names.length > 4 ? ` 等 ${names.length} 个` : '';
            confirmUi.action = async () => { await runDelete(false); };
            confirmUi.label = '仍要删除父会话';
            const messageNode = $('confirmMessage');
            if (messageNode) messageNode.textContent = `该会话有 ${forks.length || 1} 个分支会话${shown ? `（${shown}${more}）` : ''}。删除父会话不会删除分支会话，分支会保留自己的历史内容。`;
            const submit = $('confirmSubmit');
            if (submit) { submit.textContent = '仍要删除父会话'; submit.disabled = false; }
            const cancel = $('confirmCancel');
            if (cancel) cancel.disabled = false;
            error.message = '请确认是否仍要删除父会话。';
          } else if (error?.code === 'running') {
            // 会话确实还在运行：把弹窗切换成「强制删除」的二次确认，由服务端先尽力
            // 中断当前回合、清理运行状态后再删除，不必先手动停止。
            confirmUi.action = async () => { await runDelete(true); };
            confirmUi.label = '强制删除';
            const messageNode = $('confirmMessage');
            if (messageNode) messageNode.textContent = '会话仍在运行。强制删除会先尝试中断当前回合，并清理运行状态后删除会话。';
            const submit = $('confirmSubmit');
            if (submit) submit.textContent = '强制删除';
            error.message = '点击「强制删除」后再确认一次。';
          }
          throw error;
        }
      }
    });
  }

  // 会话列表里的快捷复制：整份克隆该会话（新会话命名为「源(copy)」/「源(copy 2)」…），
  // 复制后立即出现在同一项目的会话列表里，不切换当前页面。
  async function forkSessionFromList(session, button = null) {
    const id = String(session?.id || '').trim();
    if (!id || state.forkingSessions.has(id)) return;
    state.forkingSessions.add(id);
    if (button) button.disabled = true;
    try {
      showCenterTip('正在复制会话…', 'info');
      const result = await apiJson('api/execution/sessions/fork', {
        method: 'POST',
        body: {conversation: id}
      });
      if (!result?.sessionId) throw new Error('未返回新会话');
      showCenterTip(`已创建副本：${result.title || ''}`, 'info');
      refreshNow({overview: true, live: true});
    } catch (error) {
      showCenterTip(String(error?.message || error), 'error');
    } finally {
      state.forkingSessions.delete(id);
      if (button) button.disabled = false;
    }
  }

  function clearProjectDropMarks() {
    for (const node of document.querySelectorAll('.is-drop-before, .is-drop-after, .is-drop-inside')) {
      node.classList.remove('is-drop-before', 'is-drop-after', 'is-drop-inside');
    }
  }

  function resolveProjectDrop(sourceKey, clientX, clientY) {
    const at = document.elementFromPoint(clientX, clientY);
    if (!at) return null;
    if (at.closest('#projectDropTail')) return {kind: 'tail', element: $('projectDropTail')};
    const projectEl = at.closest('.cx-project');
    if (projectEl && projectEl.dataset.project !== sourceKey) {
      const rect = (projectEl.querySelector('summary') || projectEl).getBoundingClientRect();
      return {kind: 'project', key: projectEl.dataset.project, before: clientY < rect.top + rect.height / 2, element: projectEl};
    }
    const groupEl = at.closest('.cx-project-group');
    if (groupEl) return {kind: 'group', groupId: groupEl.dataset.groupId || '', element: groupEl};
    if (at.closest('#sessionList')) return {kind: 'tail', element: $('projectDropTail')};
    return null;
  }

  function bindProjectDragHandle(handle, entry) {
    const project = entry.project;
    handle.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== undefined && event.button !== 0) return;
      if (projectDrag || groupDrag) return;
      event.preventDefault();
      event.stopPropagation();
      const pointerId = event.pointerId;
      const startX = event.clientX;
      const startY = event.clientY;
      let active = false;
      let ghost = null;
      let target = null;
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        clearProjectDropMarks();
        if (ghost) ghost.remove();
        ghost = null;
        document.body.classList.remove('cx-project-dragging');
        const tail = $('projectDropTail');
        if (tail) tail.hidden = true;
        projectDrag = null;
      };
      const onMove = (moveEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        if (!active && Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 5) return;
        if (!active) {
          active = true;
          projectDrag = entry;
          document.body.classList.add('cx-project-dragging');
          const tail = $('projectDropTail');
          if (tail) tail.hidden = false;
          ghost = el('div', 'cx-project-drag-ghost');
          ghost.append(svgIcon('folder'), el('span', '', projectDisplayName(project)));
          document.body.append(ghost);
        }
        moveEvent.preventDefault();
        if (ghost) {
          const z = displayTotalZoom();
          ghost.style.left = `${Math.min(window.innerWidth / z - 40, (moveEvent.clientX + 12) / z)}px`;
          ghost.style.top = `${Math.min(window.innerHeight / z - 36, (moveEvent.clientY + 12) / z)}px`;
        }
        clearProjectDropMarks();
        target = resolveProjectDrop(project.key, moveEvent.clientX, moveEvent.clientY);
        if (target?.element) {
          if (target.kind === 'project') target.element.classList.add(target.before ? 'is-drop-before' : 'is-drop-after');
          else if (target.kind === 'group') target.element.classList.add('is-drop-inside');
        }
      };
      const finish = (finishEvent) => {
        if (finishEvent.pointerId !== pointerId) return;
        const dropTarget = target;
        const wasActive = active;
        cleanup();
        if (!wasActive || !dropTarget) return;
        if (dropTarget.kind === 'project') {
          moveProjectLayout(project.key, projectGroupIdFor(dropTarget.key), dropTarget.key, dropTarget.before);
        } else if (dropTarget.kind === 'group') {
          moveProjectLayout(project.key, dropTarget.groupId, '', false);
        } else if (dropTarget.kind === 'tail') {
          moveProjectLayout(project.key, '', '', false);
        }
      };
      window.addEventListener('pointermove', onMove, {passive: false});
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    });
  }

  // 项目组拖动：目标位置按各组 summary 的中线判断（插到该组前/后），
  // 超过最后一个组则放到末尾。
  function resolveGroupDrop(sourceId, clientY) {
    const list = $('sessionList');
    if (!list) return null;
    const nodes = [...list.querySelectorAll('.cx-project-group')].filter((node) => node.dataset.groupId !== sourceId);
    if (!nodes.length) return null;
    for (const node of nodes) {
      const rect = (node.querySelector('summary') || node).getBoundingClientRect();
      if (clientY < rect.top + rect.height / 2) {
        return {groupId: node.dataset.groupId || '', before: true, element: node};
      }
    }
    const last = nodes[nodes.length - 1];
    return {groupId: last.dataset.groupId || '', before: false, element: last};
  }

  function bindGroupDragHandle(handle, group) {
    handle.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== undefined && event.button !== 0) return;
      if (projectDrag || groupDrag) return;
      event.preventDefault();
      event.stopPropagation();
      const pointerId = event.pointerId;
      const startX = event.clientX;
      const startY = event.clientY;
      let active = false;
      let ghost = null;
      let target = null;
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        clearProjectDropMarks();
        if (ghost) ghost.remove();
        ghost = null;
        document.body.classList.remove('cx-project-dragging');
        groupDrag = null;
      };
      const onMove = (moveEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        if (!active && Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 5) return;
        if (!active) {
          active = true;
          groupDrag = group;
          document.body.classList.add('cx-project-dragging');
          ghost = el('div', 'cx-project-drag-ghost');
          ghost.append(svgIcon('layers'), el('span', '', group.name || '项目组'));
          document.body.append(ghost);
        }
        moveEvent.preventDefault();
        if (ghost) {
          const z = displayTotalZoom();
          ghost.style.left = `${Math.min(window.innerWidth / z - 40, (moveEvent.clientX + 12) / z)}px`;
          ghost.style.top = `${Math.min(window.innerHeight / z - 36, (moveEvent.clientY + 12) / z)}px`;
        }
        clearProjectDropMarks();
        target = resolveGroupDrop(group.id, moveEvent.clientY);
        if (target?.element) target.element.classList.add(target.before ? 'is-drop-before' : 'is-drop-after');
      };
      const finish = (finishEvent) => {
        if (finishEvent.pointerId !== pointerId) return;
        const dropTarget = target;
        const wasActive = active;
        cleanup();
        if (!wasActive || !dropTarget) return;
        moveGroupLayout(group.id, dropTarget.groupId, dropTarget.before);
      };
      window.addEventListener('pointermove', onMove, {passive: false});
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    });
  }

  // 项目 / 项目组名称长按（550ms）打开说明编辑；触发后拦截紧接着的 click，
  // 避免 details 的 summary 被误触切换展开状态。
  const nameLongPressUi = {ignoreClickUntil: 0};

  function bindNameLongPress(nameEl, detailsEl, onLongPress) {
    if (!nameEl) return;
    let timer = 0;
    let highlight = 0;
    let pointerId = null;
    let startX = 0;
    let startY = 0;
    const cancel = () => {
      clearTimeout(timer);
      clearTimeout(highlight);
      timer = 0;
      highlight = 0;
      pointerId = null;
      try { nameEl.classList.remove('is-pressing'); } catch { /* ignore */ }
    };
    nameEl.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (event.isPrimary === false) return;
      cancel();
      pointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      highlight = setTimeout(() => {
        try { nameEl.classList.add('is-pressing'); } catch { /* ignore */ }
      }, 220);
      timer = setTimeout(() => {
        timer = 0;
        highlight = 0;
        nameLongPressUi.ignoreClickUntil = Date.now() + 900;
        try { nameEl.classList.remove('is-pressing'); } catch { /* ignore */ }
        try { navigator.vibrate?.(10); } catch { /* optional */ }
        onLongPress();
      }, 550);
    });
    nameEl.addEventListener('pointermove', (event) => {
      if (!timer) return;
      if (pointerId !== null && event.pointerId !== pointerId) return;
      if (Math.hypot(event.clientX - startX, event.clientY - startY) > 10) cancel();
    });
    nameEl.addEventListener('pointerup', cancel);
    nameEl.addEventListener('pointercancel', cancel);
    nameEl.addEventListener('pointerleave', cancel);
    nameEl.addEventListener('contextmenu', (event) => {
      if (!window.matchMedia?.('(pointer: coarse)')?.matches) return;
      event.preventDefault();
    });
    if (detailsEl) {
      detailsEl.addEventListener('click', (event) => {
        if (Date.now() >= nameLongPressUi.ignoreClickUntil) return;
        if (!event.target?.closest?.('.cx-project-name, .cx-project-group-name')) return;
        event.preventDefault();
        event.stopPropagation();
      }, true);
    }
  }

  function renderSessionRow(session, selectedMain, nowMs, entry, {pinned = false} = {}) {
    const item = document.createElement('div');
    item.className = 'cx-session';
    item.dataset.selected = session.id === selectedMain ? '1' : '0';
    item.dataset.id = session.id;
    item.dataset.originalTitle = session.title || '';
    if (pinned) item.dataset.pinned = '1';
    const displayTitle = sessionDisplayName(session.id, session.title) || '（无标题）';
    const tagInfo = sessionTagOf(session.id);
    const tagTitle = tagInfo
      ? `\n标签：${[tagInfo.label, tagInfo.color ? (SESSION_TAG_COLOR_LABELS[tagInfo.color] || tagInfo.color) : ''].filter(Boolean).join(' · ')}`
      : '';
    item.title = `${displayTitle}${tagTitle}\n${session.id}\n长按可重命名`;
    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'cx-session-main';
    const top = el('span', 'cx-session-top');
    const dot = el('span', 'cx-dot');
    dot.dataset.state = sessionDotState(session);
    top.append(dot, el('span', 'cx-session-title', displayTitle));
    const tagChip = sessionTagChip(session.id);
    if (tagChip) top.append(tagChip);
    const meta = el('span', 'cx-session-meta');
    meta.dataset.updated = String(session.updatedAt || 0);
    meta.dataset.label = statusLabel(session.status, session.running);
    meta.textContent = `${meta.dataset.label} · ${relativeText(Math.max(0, nowMs - (session.updatedAt || 0)))}`;
    main.append(top, meta);
    const pendingFlags = pendingFlagsRow(session.id, 'cx-session-flags');
    if (pendingFlags) main.append(pendingFlags);
    main.addEventListener('click', (event) => {
      if (Date.now() < swipeUi.suppressClickUntil) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (item.classList.contains('is-swiped')) {
        item.classList.remove('is-swiped');
        return;
      }
      navigateTo(session.id);
    });
    const actions = el('div', 'cx-session-actions');
    const pin = document.createElement('button');
    pin.type = 'button';
    pin.className = 'cx-session-pin';
    pin.dataset.active = pinned ? '1' : '0';
    pin.title = pinned ? '取消钉住会话' : '钉住会话';
    pin.setAttribute('aria-label', `${pinned ? '取消钉住' : '钉住'}会话 ${displayTitle}`.trim());
    pin.append(svgIcon('pin'));
    pin.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      toggleSessionPin(session, entry);
    });
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'cx-session-delete';
    del.title = '删除会话';
    del.setAttribute('aria-label', `删除会话 ${displayTitle}`.trim());
    del.append(svgIcon('trash'));
    del.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      deleteSessionWithConfirm(session, entry);
    });
    const fork = document.createElement('button');
    fork.type = 'button';
    fork.className = 'cx-session-fork';
    fork.title = '复制会话（创建分支副本）';
    fork.setAttribute('aria-label', `复制会话 ${displayTitle}`.trim());
    fork.append(svgIcon('branch'));
    fork.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void forkSessionFromList(session, fork);
    });
    actions.append(pin, fork, del);
    const swipeActions = el('div', 'cx-swipe-actions');
    const swipePin = document.createElement('button');
    swipePin.type = 'button';
    swipePin.className = 'cx-swipe-pin';
    swipePin.append(svgIcon('pin'), el('span', '', pinned ? '取消钉住' : '钉住'));
    swipePin.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      item.classList.remove('is-swiped');
      toggleSessionPin(session, entry);
    });
    const swipeDel = document.createElement('button');
    swipeDel.type = 'button';
    swipeDel.className = 'cx-swipe-del';
    swipeDel.append(svgIcon('trash'), el('span', '', '删除'));
    swipeDel.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      item.classList.remove('is-swiped');
      deleteSessionWithConfirm(session, entry);
    });
    swipeActions.append(swipePin, swipeDel);
    const track = el('div', 'cx-swipe-track');
    track.append(main, actions);
    item.append(swipeActions, track);
    return item;
  }

  // 手机左滑会话卡露出「钉住 / 删除」大按钮（与设计稿 C 手势一致）
  const swipeUi = {row: null, track: null, startX: 0, startY: 0, dx: 0, axis: '', wasSwiped: false, pos: 0, suppressClickUntil: 0};

  function closeSwipedSessions(except = null) {
    for (const row of document.querySelectorAll('.cx-session.is-swiped')) {
      if (row !== except) row.classList.remove('is-swiped');
    }
  }

  // 双指捏合等场景需要立即终止进行中的左滑，避免残留偏移或误触
  function cancelSessionSwipe() {
    if (swipeUi.row) {
      const row = swipeUi.row;
      const track = swipeUi.track;
      if (track) {
        track.style.transition = '';
        track.style.transform = '';
        row.classList.remove('is-swiping');
      }
      swipeUi.row = null;
      swipeUi.track = null;
      swipeUi.axis = '';
    }
  }

  function bindSessionSwipe() {
    const list = $('sessionList');
    if (!list) return;
    list.addEventListener('pointerdown', (event) => {
      if (!isMobileView() || (event.pointerType === 'mouse' && event.button !== 0)) return;
      // 手机端侧栏是整屏抽屉：右→左滑动统一用于关闭侧栏（行内钉住/删除按钮已常显）
      if (sidebarDrawerOpen()) return;
      if (event.isPrimary === false) {
        cancelSessionSwipe();
        return;
      }
      const row = event.target.closest('.cx-session');
      if (!row || event.target.closest('.cx-swipe-actions')) return;
      if (!row.classList.contains('is-swiped')) closeSwipedSessions(row);
      swipeUi.row = row;
      swipeUi.track = row.querySelector('.cx-swipe-track');
      swipeUi.startX = event.clientX;
      swipeUi.startY = event.clientY;
      swipeUi.dx = 0;
      swipeUi.axis = '';
      swipeUi.wasSwiped = row.classList.contains('is-swiped');
      swipeUi.pos = swipeUi.wasSwiped ? -136 : 0;
    });
    list.addEventListener('pointermove', (event) => {
      if (!swipeUi.row || !swipeUi.track) return;
      if (event.isPrimary === false) return;
      const dx = event.clientX - swipeUi.startX;
      const dy = event.clientY - swipeUi.startY;
      if (!swipeUi.axis) {
        if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.2) {
          swipeUi.axis = 'x';
          swipeUi.track.style.transition = 'none';
          swipeUi.row.classList.add('is-swiping');
        } else if (Math.abs(dy) > 10) {
          swipeUi.axis = 'y';
          return;
        }
      }
      if (swipeUi.axis !== 'x') return;
      if (event.cancelable) event.preventDefault();
      const base = swipeUi.wasSwiped ? -136 : 0;
      swipeUi.dx = dx;
      // translateX 的长度在 html zoom 下会被放大，写入前换算成布局 px
      swipeUi.pos = Math.max(-148, Math.min(0, base + toLayoutPx(dx)));
      swipeUi.track.style.transform = `translateX(${swipeUi.pos}px)`;
    });
    const endSwipe = () => {
      if (!swipeUi.row) return;
      const row = swipeUi.row;
      const track = swipeUi.track;
      if (swipeUi.axis === 'x' && track) {
        track.style.transition = '';
        track.style.transform = '';
        row.classList.remove('is-swiping');
        const open = swipeUi.wasSwiped ? !(swipeUi.dx > 36) : swipeUi.dx < -48;
        if (open) {
          closeSwipedSessions(row);
          row.classList.add('is-swiped');
        } else {
          row.classList.remove('is-swiped');
        }
        swipeUi.suppressClickUntil = Date.now() + 260;
      }
      swipeUi.row = null;
      swipeUi.track = null;
      swipeUi.axis = '';
    };
    list.addEventListener('pointerup', endSwipe);
    list.addEventListener('pointercancel', endSwipe);
  }

  // ---------- 左侧栏会话长按重命名 ----------
  const longPressUi = {timer: 0, highlight: 0, pointerId: null, startX: 0, startY: 0, el: null, ignoreClickUntil: 0};

  function cancelSessionLongPress() {
    clearTimeout(longPressUi.timer);
    clearTimeout(longPressUi.highlight);
    longPressUi.timer = 0;
    longPressUi.highlight = 0;
    if (longPressUi.el) {
      try { longPressUi.el.classList.remove('is-pressing'); } catch { /* ignore */ }
    }
    longPressUi.el = null;
    longPressUi.pointerId = null;
  }

  function sessionRenameTargetOf(event) {
    const target = event.target && typeof event.target.closest === 'function' ? event.target : null;
    if (!target) return null;
    const main = target.closest('.cx-session-main');
    if (main) {
      const row = main.closest('.cx-session');
      const id = row?.dataset.id || '';
      if (!id) return null;
      return {id, originalTitle: row.dataset.originalTitle || '', el: main};
    }
    const active = target.closest('.cx-active-item');
    if (active) {
      const id = active.dataset.id || '';
      if (!id) return null;
      return {id, originalTitle: active.dataset.originalTitle || '', el: active};
    }
    return null;
  }

  function renderSessionRenameTagPicks() {
    const box = $('sessionRenameTagColors');
    if (!box || box.childElementCount) return;
    for (const color of SESSION_TAG_COLORS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cx-tag-pick';
      button.dataset.color = color;
      button.setAttribute('aria-label', SESSION_TAG_COLOR_LABELS[color] || color);
      button.title = SESSION_TAG_COLOR_LABELS[color] || color;
      button.setAttribute('aria-pressed', 'false');
      button.addEventListener('click', () => {
        const target = state.sessionRename;
        if (!target) return;
        target.tagColor = target.tagColor === color ? '' : color;
        syncSessionRenameTagColors();
      });
      box.append(button);
    }
  }

  function syncSessionRenameTagColors() {
    const box = $('sessionRenameTagColors');
    if (!box) return;
    const active = state.sessionRename?.tagColor || '';
    for (const button of box.querySelectorAll('.cx-tag-pick')) {
      button.setAttribute('aria-pressed', button.dataset.color === active ? 'true' : 'false');
    }
  }

  function openSessionRename({id, originalTitle = ''} = {}) {
    const conversationId = String(id || '').trim();
    if (!conversationId) return;
    const modal = $('sessionRenameModal');
    if (!modal) return;
    closeSwipedSessions();
    const original = String(originalTitle || '');
    const alias = state.projectLayout?.sessionNames?.[conversationId] || '';
    const tag = sessionTagOf(conversationId);
    state.sessionRename = {id: conversationId, originalTitle: original, tagColor: tag?.color || '', tagLabel: tag?.label || ''};
    state.sessionRenameSaving = false;
    const input = $('sessionRenameInput');
    if (input) input.value = alias || original || '';
    const tagInput = $('sessionRenameTagLabel');
    if (tagInput) tagInput.value = tag?.label || '';
    renderSessionRenameTagPicks();
    syncSessionRenameTagColors();
    const saveBtn = $('sessionRenameSave');
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = '保存';
    }
    const cancelBtn = $('sessionRenameCancel');
    if (cancelBtn) cancelBtn.disabled = false;
    const closeBtn = $('sessionRenameClose');
    if (closeBtn) closeBtn.disabled = false;
    const hint = $('sessionRenameHint');
    if (hint) {
      hint.textContent = alias
        ? `当前为自定义名称，保存后会同步到 Grok Build（Cursor）；留空或改回原标题并保存可恢复：${original || '（无标题）'}`
        : '正在使用默认标题；输入新名称保存后会同步到 Grok Build（Cursor），留空保存恢复默认';
    }
    modal.hidden = false;
    trackOverlayOpen('sessionRenameModal', closeSessionRename);
    setTimeout(() => {
      try { input?.focus(); input?.select(); } catch { /* ignore */ }
    }, 30);
  }

  function closeSessionRename() {
    if (state.sessionRenameSaving) return;
    const modal = $('sessionRenameModal');
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    state.sessionRename = null;
    trackOverlayClosed('sessionRenameModal');
  }

  async function saveSessionRename() {
    const target = state.sessionRename;
    if (!target || state.sessionRenameSaving) return;
    const input = $('sessionRenameInput');
    const raw = String(input?.value || '').replace(/\s+/g, ' ').trim().slice(0, 100);
    const original = String(target.originalTitle || '').replace(/\s+/g, ' ').trim();
    const alias = raw && raw !== original ? raw : '';
    const id = target.id;
    const layout = state.projectLayout || defaultProjectLayout();
    if (!layout.sessionNames || typeof layout.sessionNames !== 'object') layout.sessionNames = {};
    if (!layout.sessionOriginalTitles || typeof layout.sessionOriginalTitles !== 'object') layout.sessionOriginalTitles = {};
    const previousAlias = layout.sessionNames[id] || '';
    const previousTag = sessionTagOf(id);
    const hasOriginalTitle = Object.hasOwn(layout.sessionOriginalTitles, id);
    const originalTitle = hasOriginalTitle ? String(layout.sessionOriginalTitles[id] || '') : '';

    // 写回策略：
    //  - 输入新名称：通过 Agent Host SetSessionTitle 同步到 Grok Build（Cursor）；
    //    首次同步用 capture 记录 Cursor 原标题，供之后清除别名时恢复。
    //  - 清除别名：只有此前成功同步过（留有原标题快照）才回写恢复；
    //    旧版本留下的纯本地别名不触碰 Cursor，避免误清其原有标题。
    let sync = null;
    if (alias) sync = {title: alias, capture: !hasOriginalTitle, restoring: false};
    else if (previousAlias && hasOriginalTitle) sync = {title: originalTitle, capture: false, restoring: true};

    const saveBtn = $('sessionRenameSave');
    const cancelBtn = $('sessionRenameCancel');
    const closeBtn = $('sessionRenameClose');
    let syncError = null;
    let result = null;
    if (sync) {
      state.sessionRenameSaving = true;
      if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = '同步中…'; }
      if (cancelBtn) cancelBtn.disabled = true;
      if (closeBtn) closeBtn.disabled = true;
      try {
        result = await apiJson('api/execution/sessions/title', {
          method: 'POST',
          body: {conversation: id, title: sync.title, capture: Boolean(sync.capture)}
        });
      } catch (error) {
        syncError = error;
      } finally {
        state.sessionRenameSaving = false;
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = '保存'; }
        if (cancelBtn) cancelBtn.disabled = false;
        if (closeBtn) closeBtn.disabled = false;
      }
    }

    if (alias) layout.sessionNames[id] = alias;
    else delete layout.sessionNames[id];
    // 标签与颜色：与重命名一起保存；两者皆空清除该会话标签
    const tagLabelInput = $('sessionRenameTagLabel');
    const tagLabel = String(tagLabelInput?.value || '').replace(/\s+/g, ' ').trim().slice(0, SESSION_TAG_LABEL_MAX);
    const tagColor = SESSION_TAG_COLORS.includes(target.tagColor) ? target.tagColor : '';
    if (!layout.sessionTags || typeof layout.sessionTags !== 'object') layout.sessionTags = {};
    if (tagLabel || tagColor) layout.sessionTags[id] = {label: tagLabel, color: tagColor};
    else delete layout.sessionTags[id];
    const tagChanged = (previousTag?.label || '') !== tagLabel || (previousTag?.color || '') !== tagColor;
    if (sync && !syncError) {
      if (sync.capture) {
        // 读取原标题失败时不写快照：留待下次保存重试，避免之后“恢复默认”误清标题。
        if (result?.captured === true) {
          layout.sessionOriginalTitles[id] = String(result?.previousTitle || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        }
      } else if (sync.restoring) {
        delete layout.sessionOriginalTitles[id];
      }
    }
    state.projectLayout = layout;
    if (state.sessionRename === target) closeSessionRename();
    saveProjectLayout();
    state.sessionListVersion += 1;
    state.sessionsKey = '';
    state.activeKey = '';
    uiSigs.crumb = '';
    uiSigs.summary = '';
    if (state.data) {
      renderSessions(state.data);
      if (state.data.trace?.conversation?.id === id) {
        renderCrumb(state.data);
        renderSummary(state.data.trace);
      }
    }
    if (syncError) {
      const message = String(syncError?.message || syncError);
      setComposerNote(alias
        ? `会话已重命名（仅本页生效，未同步到 Grok Build：${message}）`
        : `已恢复默认会话名称（仅本页生效，未同步到 Grok Build：${message}）`, 'error');
      return;
    }
    if (sync) {
      setComposerNote(alias ? '会话已重命名并同步到 Grok Build' : '已恢复默认会话名称并同步到 Grok Build');
      return;
    }
    if (alias !== previousAlias) setComposerNote(alias ? '会话已重命名' : '已恢复默认会话名称');
    else if (tagChanged) setComposerNote(tagLabel || tagColor ? '已保存会话标签' : '已清除会话标签');
  }

  function setupSessionLongPress() {
    for (const container of [$('sessionList'), $('activeList')]) {
      if (!container) continue;
      container.addEventListener('pointerdown', (event) => {
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        if (event.isPrimary === false) return;
        const target = sessionRenameTargetOf(event);
        if (!target) return;
        cancelSessionLongPress();
        longPressUi.pointerId = event.pointerId;
        longPressUi.startX = event.clientX;
        longPressUi.startY = event.clientY;
        longPressUi.el = target.el;
        longPressUi.highlight = setTimeout(() => {
          longPressUi.highlight = 0;
          try { target.el.classList.add('is-pressing'); } catch { /* ignore */ }
        }, 220);
        longPressUi.timer = setTimeout(() => {
          longPressUi.timer = 0;
          longPressUi.highlight = 0;
          longPressUi.ignoreClickUntil = Date.now() + 900;
          swipeUi.suppressClickUntil = Date.now() + 900;
          try { target.el.classList.remove('is-pressing'); } catch { /* ignore */ }
          try { navigator.vibrate?.(10); } catch { /* optional */ }
          openSessionRename({id: target.id, originalTitle: target.originalTitle});
        }, 550);
      });
      container.addEventListener('pointermove', (event) => {
        if (!longPressUi.timer) return;
        if (longPressUi.pointerId !== null && event.pointerId !== longPressUi.pointerId) return;
        const dx = event.clientX - longPressUi.startX;
        const dy = event.clientY - longPressUi.startY;
        if (Math.hypot(dx, dy) > 10) cancelSessionLongPress();
      });
      container.addEventListener('pointerup', cancelSessionLongPress);
      container.addEventListener('pointercancel', cancelSessionLongPress);
      container.addEventListener('pointerleave', cancelSessionLongPress);
      container.addEventListener('contextmenu', (event) => {
        if (!window.matchMedia?.('(pointer: coarse)')?.matches) return;
        if (event.target?.closest?.('.cx-session-main, .cx-active-item')) event.preventDefault();
      });
    }
  }

  function isSubagentRunning(sub) {
    return Boolean(sub && (sub.running || sub.status === 'running'));
  }

  function renderSessionSubagents(info) {
    if (!info || !info.list?.length) return null;
    const box = document.createElement('details');
    box.className = 'cx-session-subagents';
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', '子代理会话');
    box.open = state.expandedSessionSubagents.has(info.mainId);
    box.addEventListener('toggle', () => {
      // Setting `open` while rendering matches state; only a real user toggle
      // should write the layout back.
      if (box.open === state.expandedSessionSubagents.has(info.mainId)) return;
      if (box.open) state.expandedSessionSubagents.add(info.mainId);
      else state.expandedSessionSubagents.delete(info.mainId);
      saveProjectLayout();
    });
    const runningCount = info.list.filter(isSubagentRunning).length;
    const head = document.createElement('summary');
    head.className = 'cx-session-subagents-head';
    head.append(
      el('span', 'cx-session-subagents-title', '子代理'),
      el('span', 'cx-session-subagents-count', countText(info.list.length))
    );
    if (runningCount) head.append(el('span', 'cx-session-subagents-active', `${countText(runningCount)} 运行中`));
    box.append(head);
    // 运行中的子代理优先，其余保持后端链接顺序；选中状态只做高亮，不参与排序，
    // 这样点击已完成的子代理不会让列表跳动。
    const list = [...info.list].sort((a, b) => (isSubagentRunning(a) ? 0 : 1) - (isSubagentRunning(b) ? 0 : 1));
    const rows = el('div', 'cx-session-subagents-list');
    for (const sub of list) {
      const running = isSubagentRunning(sub);
      const current = sub.conversationId === info.currentId;
      const title = sub.title || sub.description || '子代理会话';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cx-session-subagent';
      button.dataset.running = running ? '1' : '0';
      button.dataset.current = current ? '1' : '0';
      button.title = `${title}\n${running ? '运行中' : statusLabel(sub.status, sub.running)}${current ? ' · 当前' : ''}\n${sub.conversationId}`;
      button.setAttribute('aria-label', `跳转到子代理：${title}${running ? '（运行中）' : ''}`);
      const dot = el('span', 'cx-dot');
      dot.dataset.state = subagentDotState(sub);
      button.append(dot, el('span', 'cx-session-subagent-title', title));
      if (running) button.append(el('span', 'cx-session-subagent-tag', '运行中'));
      else if (current) button.append(el('span', 'cx-session-subagent-tag', '当前'));
      button.addEventListener('click', () => navigateTo(sub.conversationId));
      rows.append(button);
    }
    box.append(rows);
    return box;
  }

  function sessionSubagentInfo(data, selectedMain) {
    const trace = data?.trace;
    const nav = trace?.navigation;
    if (!trace || !nav || !selectedMain) return null;
    const list = Array.isArray(nav.subagents)
      ? nav.subagents.filter((sub) => sub && sub.conversationId)
      : [];
    if (!list.length) return null;
    const viewingSubagent = nav.mode === 'subagent' || Boolean(trace.conversation?.subagent);
    const currentId = viewingSubagent ? String(trace.conversation?.id || nav.currentId || '') : '';
    return {mainId: selectedMain, currentId, list};
  }

  function renderProjectEntry(entry, selectedMain, nowMs, subagentInfo = null) {
    const {project, extras, sessions, total} = entry;
    const pinned = (state.projectLayout.pinned || []).includes(project.key);
    const filtering = isSessionFiltering();
    const details = document.createElement('details');
    details.className = 'cx-project';
    details.dataset.project = project.key;
    details.dataset.filtering = filtering ? '1' : '0';
    if (pinned) details.dataset.pinned = '1';
    details.open = filtering ? !state.filterCollapsedProjects.has(project.key) : !state.collapsedProjects.has(project.key);
    details.addEventListener('toggle', () => {
      if (details.dataset.filtering === '1') {
        if (details.open) state.filterCollapsedProjects.delete(project.key);
        else state.filterCollapsedProjects.add(project.key);
        return;
      }
      if (details.open === !state.collapsedProjects.has(project.key)) return;
      if (details.open) state.collapsedProjects.delete(project.key);
      else state.collapsedProjects.add(project.key);
      saveProjectLayout();
      updateCollapseAllButton();
    });
    const summary = document.createElement('summary');
    const chev = el('span', 'cx-project-chevron');
    chev.append(svgIcon('chevron'));
    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'cx-project-handle';
    handle.title = '拖动调整顺序或移动到项目组';
    const projectName = projectDisplayName(project);
    handle.setAttribute('aria-label', `拖动 ${projectName || '项目'}`);
    handle.append(svgIcon('grip'));
    if (!filtering) bindProjectDragHandle(handle, entry);
    else handle.style.display = 'none';
    const folder = el('span', 'cx-project-icon');
    folder.append(svgIcon('folder'));
    summary.append(chev, handle, folder);
    if (project.running) {
      const dot = el('span', 'cx-dot');
      dot.dataset.state = 'running';
      summary.append(dot);
    }
    const titleBox = el('span', 'cx-project-title');
    const name = el('span', 'cx-project-name', projectName);
    name.title = `${projectName}${project.path ? `\n${project.path}` : ''}\n长按编辑项目说明 · 项目菜单可重命名`;
    bindNameLongPress(name, details, () => openProjectNoteModal(project));
    titleBox.append(name);
    const projectNote = projectNoteFor(project.key);
    if (projectNote) {
      const note = el('span', 'cx-project-note', projectNote.replace(/\s+/g, ' '));
      note.title = `项目说明：${projectNote}`;
      titleBox.append(note);
    }
    summary.append(titleBox);
    const pin = document.createElement('button');
    pin.type = 'button';
    pin.className = 'cx-project-pin';
    pin.dataset.active = pinned ? '1' : '0';
    pin.title = pinned ? '取消钉住' : '钉住到顶部';
    pin.setAttribute('aria-label', `${pinned ? '取消钉住' : '钉住'}项目 ${projectName || ''}`.trim());
    pin.append(svgIcon('pin'));
    pin.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      toggleProjectPin(project.key);
    });
    summary.append(pin);
    const count = el('span', 'cx-project-count', filtering ? `${countText(sessions.length)}/${countText(total)}` : countText(total));
    count.title = `${countText(total)} 个会话`;
    summary.append(count);
    if (project.path) {
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'cx-project-add';
      add.title = `在 ${projectName || project.path} 新建会话`;
      add.setAttribute('aria-label', `在 ${projectName || project.path} 新建会话`);
      add.append(svgIcon('plus'));
      add.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openHome({workspace: project.path, resetInput: true});
      });
      summary.append(add);
    }
    const menu = document.createElement('button');
    menu.type = 'button';
    menu.className = 'cx-project-menu-btn';
    menu.title = '项目操作';
    menu.setAttribute('aria-label', `${projectName || '项目'} 操作菜单`);
    menu.append(svgIcon('more'));
    menu.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openProjectMenu(project, menu);
    });
    summary.append(menu);
    details.append(summary);
    const box = el('div', 'cx-project-sessions');
    const pinnedEntries = pinnedSessionsForProject(project.key, entry).filter((s) => !filtering || sessionMatchesView(s, entry));
    const pinnedIds = new Set(pinnedEntries.map((session) => session.id));
    if (filtering && pinnedEntries.length) {
      for (const session of pinnedEntries) {
        box.append(renderSessionRow(session, selectedMain, nowMs, entry, {pinned: true}));
        if (subagentInfo && session.id === subagentInfo.mainId) {
          const tree = renderSessionSubagents(subagentInfo);
          if (tree) box.append(tree);
        }
      }
    }
    if (pinnedEntries.length && !filtering) {
      const pinnedTree = document.createElement('details');
      pinnedTree.className = 'cx-pinned-sessions';
      pinnedTree.open = state.expandedPinnedSessions.has(project.key);
      pinnedTree.addEventListener('toggle', () => {
        if (pinnedTree.open === state.expandedPinnedSessions.has(project.key)) return;
        if (pinnedTree.open) state.expandedPinnedSessions.add(project.key);
        else state.expandedPinnedSessions.delete(project.key);
        saveProjectLayout();
      });
      const pinnedSummary = document.createElement('summary');
      pinnedSummary.append(
        el('span', 'cx-pinned-sessions-title', '钉住的会话'),
        el('span', 'cx-pinned-sessions-count', countText(pinnedEntries.length))
      );
      pinnedTree.append(pinnedSummary);
      const pinnedList = el('div', 'cx-pinned-session-list');
      for (const session of pinnedEntries) {
        pinnedList.append(renderSessionRow(session, selectedMain, nowMs, entry, {pinned: true}));
        if (subagentInfo && session.id === subagentInfo.mainId) {
          const tree = renderSessionSubagents(subagentInfo);
          if (tree) pinnedList.append(tree);
        }
      }
      pinnedTree.append(pinnedList);
      box.append(pinnedTree);
    }
    for (const session of sessions) {
      if (pinnedIds.has(session.id)) continue;
      box.append(renderSessionRow(session, selectedMain, nowMs, entry));
      if (subagentInfo && session.id === subagentInfo.mainId) {
        const tree = renderSessionSubagents(subagentInfo);
        if (tree) box.append(tree);
      }
    }
    if (!filtering && (extras?.loading || sessions.length < total)) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'cx-more-sessions';
      if (extras?.loading) {
        more.disabled = true;
        more.append(spinnerSpan(), el('span', '', '加载中…'));
      } else {
        more.append(el('span', '', `加载更多（已显示 ${countText(sessions.length)} / 共 ${countText(total)}）`));
        more.addEventListener('click', () => loadMoreSessions(project.key));
      }
      box.append(more);
    }
    if (extras?.error) box.append(el('div', 'cx-project-error', `加载失败：${extras.error}`));
    details.append(box);
    return details;
  }

  function renderSessions(data) {
    renderHomeSections(data);
    const projects = data.projects || [];
    $('sessionCount').textContent = projects.length ? String(projects.length) : '';
    $('sessionEmpty').hidden = projects.length > 0 || !data.exists;
    const nav = data.trace?.navigation;
    const selectedMain = nav?.parent?.conversationId
      || (nav ? (nav.mode === 'main' ? data.selected : '') : (data.selected || ''))
      || '';
    renderActiveSessions(data, selectedMain);
    const subagentInfo = sessionSubagentInfo(data, selectedMain);
    const expanded = expandedProjectEntries(data);
    const filtering = isSessionFiltering();
    const viewExpanded = filteredProjectEntries(expanded);
    refreshPinnedSessionSnapshots(expanded);
    const signature = JSON.stringify({
      selectedMain,
      viewFilter: filtering ? {q: state.sessionSearch || ''} : null,
      version: state.sessionListVersion,
      subagents: subagentInfo ? {
        mainId: subagentInfo.mainId,
        currentId: subagentInfo.currentId,
        list: subagentInfo.list.map((sub) => [sub.conversationId, sub.title, sessionDisplayName(sub.conversationId, ''), sub.running, sub.status])
      } : null,
      layout: {
        groups: state.projectLayout?.groups || [],
        assignments: state.projectLayout?.assignments || {},
        pinned: state.projectLayout?.pinned || [],
        orders: state.projectLayout?.orders || {},
        pinnedSessions: state.projectLayout?.pinnedSessions || {},
        sessionNames: state.projectLayout?.sessionNames || {},
        sessionTags: state.projectLayout?.sessionTags || {},
        projectNotes: state.projectLayout?.projectNotes || {},
        projectNames: state.projectLayout?.projectNames || {},
        collapsedProjects: [...state.collapsedProjects],
        collapsedGroups: [...state.collapsedGroups]
      },
      projects: viewExpanded.map((entry) => ({
        key: entry.project.key,
        name: entry.project.name,
        path: entry.project.path,
        total: entry.total,
        running: entry.project.running,
        sessions: entry.sessions.map((session) => [session.id, session.title, sessionDisplayName(session.id, ''), session.running, session.status, session.updatedAt, pendingSignature(session.id)]),
        loading: Boolean(entry.extras?.loading),
        error: entry.extras?.error || ''
      }))
    });
    if (signature === state.sessionsKey) return;
    state.sessionsKey = signature;
    const list = $('sessionList');
    const prevTop = list.scrollTop;
    list.removeAttribute('aria-busy');
    list.textContent = '';
    // 首次加载完成后列表项依次入场（只播一次；后续轮询刷新不重复播放）。
    const revealEnter = !state.listRevealDone && !filtering;
    let revealIndex = 0;
    const withReveal = (node) => {
      if (revealEnter && node) {
        node.classList.add('cx-list-enter');
        node.style.setProperty('--cx-i', String(Math.min(revealIndex, 10)));
        revealIndex += 1;
      }
      return node;
    };
    const nowMs = Date.now() + state.clockOffset;
    const groups = state.projectLayout?.groups || [];
    const grouped = new Map(groups.map((group) => [group.id, []]));
    const ungrouped = [];
    for (const entry of viewExpanded) {
      const groupId = projectGroupIdFor(entry.project.key);
      if (groupId && grouped.has(groupId)) grouped.get(groupId).push(entry);
      else ungrouped.push(entry);
    }
    for (const group of groups) {
      const groupEntries = sortedProjectEntries(grouped.get(group.id) || [], group.id);
      if (filtering && !groupEntries.length) continue;
      const sessionsTotal = groupEntries.reduce((sum, entry) => sum + (filtering ? entry.sessions.length : entry.total), 0);
      const details = document.createElement('details');
      details.className = 'cx-project-group';
      details.dataset.groupId = group.id;
      details.dataset.filtering = filtering ? '1' : '0';
      details.open = filtering ? !state.filterCollapsedGroups.has(group.id) : !state.collapsedGroups.has(group.id);
      details.addEventListener('toggle', () => {
        if (details.dataset.filtering === '1') {
          if (details.open) state.filterCollapsedGroups.delete(group.id);
          else state.filterCollapsedGroups.add(group.id);
          return;
        }
        if (details.open === !state.collapsedGroups.has(group.id)) return;
        if (details.open) state.collapsedGroups.delete(group.id);
        else state.collapsedGroups.add(group.id);
        saveProjectLayout();
        updateCollapseAllButton();
      });
      const summary = document.createElement('summary');
      const chev = el('span', 'cx-project-chevron');
      chev.append(svgIcon('chevron'));
      const handle = document.createElement('button');
      handle.type = 'button';
      handle.className = 'cx-project-handle cx-group-handle';
      handle.title = '拖动调整项目组顺序';
      handle.setAttribute('aria-label', `拖动 ${group.name} 项目组`);
      handle.append(svgIcon('grip'));
      if (!filtering) bindGroupDragHandle(handle, group);
      else handle.style.display = 'none';
      const icon = el('span', 'cx-project-group-icon');
      icon.append(svgIcon('layers'));
      const titleBox = el('span', 'cx-project-title');
      const name = el('span', 'cx-project-group-name', group.name);
      name.title = `${group.name}\n长按编辑项目组说明与约束`;
      bindNameLongPress(name, details, () => openProjectGroupModal({mode: 'edit', groupId: group.id}));
      titleBox.append(name);
      const groupSummaryBits = [];
      const groupNoteFull = [];
      if (group.note) {
        groupSummaryBits.push(`说明：${group.note.replace(/\s+/g, ' ')}`);
        groupNoteFull.push(`说明：${group.note}`);
      }
      if (group.constraints) {
        groupSummaryBits.push(`约束：${group.constraints.replace(/\s+/g, ' ')}`);
        groupNoteFull.push(`约束：${group.constraints}`);
      }
      if (groupSummaryBits.length) {
        const groupNoteEl = el('span', 'cx-project-group-note', groupSummaryBits.join(' · '));
        groupNoteEl.title = groupNoteFull.join('\n');
        titleBox.append(groupNoteEl);
      }
      const count = el('span', 'cx-project-group-count', `${countText(groupEntries.length)} 项${sessionsTotal ? ` · ${countText(sessionsTotal)}` : ''}`);
      count.title = `${countText(groupEntries.length)} 个项目 · ${countText(sessionsTotal)} 个会话`;
      const menu = document.createElement('button');
      menu.type = 'button';
      menu.className = 'cx-project-group-menu';
      menu.title = '项目组操作';
      menu.setAttribute('aria-label', `${group.name} 项目组操作`);
      menu.append(svgIcon('more'));
      menu.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openGroupMenu(group, menu);
      });
      summary.append(chev, handle, icon, titleBox, count, menu);
      details.append(summary);
      const body = el('div', 'cx-project-group-body');
      if (!groupEntries.length && !filtering) body.append(el('div', 'cx-project-group-empty', '暂无项目，可拖动项目到这里或通过项目菜单移入'));
      else for (const entry of groupEntries) body.append(renderProjectEntry(entry, selectedMain, nowMs, subagentInfo));
      details.append(body);
      list.append(withReveal(details));
    }
    for (const entry of sortedProjectEntries(ungrouped, '')) list.append(withReveal(renderProjectEntry(entry, selectedMain, nowMs, subagentInfo)));
    const tail = el('div', 'cx-project-drop-tail', '拖到这里：移出项目组 / 移至未分组末尾');
    tail.id = 'projectDropTail';
    tail.hidden = true;
    if (!filtering) list.append(tail);
    if (filtering && !viewExpanded.length) {
      const empty = el('div', 'cx-filter-empty');
      empty.append(el('div', 'cx-filter-empty-title', '没有匹配的会话'));
      empty.append(el('div', 'cx-filter-empty-desc', '换个关键词，或调整状态筛选后再试试'));
      const reset = el('button', 'cx-btn cx-btn-primary cx-filter-reset', '清除搜索与筛选');
      reset.type = 'button';
      reset.addEventListener('click', () => clearSessionFilter());
      empty.append(reset);
      list.append(empty);
    }
    if (revealEnter && revealIndex > 0) state.listRevealDone = true;
    list.scrollTop = prevTop;
    updateCollapseAllButton();
  }

  function statusInfo(trace) {
    const live = trace.live || {state: 'idle'};
    if (live.state === 'model') return {state: 'running', label: '思考中'};
    if (live.state === 'tool') return {state: 'waiting', label: '等待工具结果'};
    if (live.state === 'waiting') return {state: 'waiting', label: '等待客户端响应'};
    const runs = trace.conversation.runs || [];
    const last = runs[runs.length - 1];
    switch (last?.status) {
      case 'completed': return {state: 'done', label: '已完成'};
      case 'failed': return {state: 'error', label: '失败'};
      case 'cancelled': return {state: 'cancelled', label: '已取消'};
      case 'running': return {state: 'waiting', label: '运行中'};
      default: return {state: 'idle', label: '无运行'};
    }
  }

  function renderCrumb(data) {
    updateWorkspaceEntry();
    updateSummaryEntry();
    const crumb = $('crumb');
    const badge = $('crumbMode');
    const switchMain = $('switchMain');
    const fixedTitle = $('fixedTitle');
    const trace = data.trace;
    const navForSig = trace?.navigation;
    const crumbSig = JSON.stringify(trace ? {
      title: trace.conversation?.title || '',
      alias: state.projectLayout?.sessionNames?.[trace.conversation?.id] || '',
      ws: trace.conversation?.workspace || '',
      wsAlias: projectAliasName(String(trace.conversation?.workspace || '').replace(/\\/g, '/').replace(/\/+$/, '')),
      sub: Boolean(trace.conversation?.subagent),
      mode: navForSig?.mode || '',
      current: navForSig?.currentId || '',
      parent: navForSig?.parent || null
    } : 'none');
    if (crumbSig === uiSigs.crumb) return;
    uiSigs.crumb = crumbSig;
    crumb.textContent = '';
    if (!trace) {
      if (badge) badge.hidden = true;
      if (switchMain) switchMain.hidden = true;
      if (fixedTitle) {
        fixedTitle.hidden = true;
        fixedTitle.textContent = '';
        fixedTitle.removeAttribute('title');
      }
      crumb.append(el('span', 'cx-crumb-label', '执行过程'));
      return;
    }
    const nav = trace.navigation || {mode: trace.conversation.subagent ? 'subagent' : 'main', parent: null, subagents: []};
    const subagent = nav.mode === 'subagent' || Boolean(trace.conversation.subagent);
    if (badge) {
      badge.hidden = false;
      badge.textContent = subagent ? '子代理' : '主代理';
      badge.dataset.mode = subagent ? 'subagent' : 'main';
    }
    const title = sessionDisplayName(trace.conversation.id, trace.conversation.title) || '（无标题）';
    const wsRaw = String(trace.conversation.workspace || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const wsSegs = wsRaw.split('/').filter(Boolean);
    const wsTail = wsSegs.slice(-2).join(' › ');
    const wsAlias = projectAliasName(wsRaw);
    if (wsAlias) crumb.append(el('span', 'cx-crumb-path', `${wsAlias} · Grok Build（Cursor）`));
    else crumb.append(el('span', 'cx-crumb-path', wsTail ? `${wsTail} · Grok Build（Cursor）` : 'Grok Build（Cursor）'));
    crumb.append(el('span', 'cx-crumb-current', title));
    // 移动端顶栏固定显示一行当前会话标题（主代理与子代理一致），
    // 滚动长会话时始终知道当前查看的会话是什么。
    if (fixedTitle) {
      fixedTitle.hidden = false;
      fixedTitle.textContent = title;
      fixedTitle.title = title;
    }
    const parent = nav.parent && nav.parent.conversationId ? nav.parent : null;
    if (switchMain) {
      switchMain.hidden = !(subagent && parent);
      switchMain.title = parent ? `切换到主代理：${parent.title || parent.conversationId}` : '';
    }
  }

  function renderSummary(trace) {
    const box = $('summary');
    const conv = trace.conversation;
    const alias = state.projectLayout?.sessionNames?.[conv.id] || '';
    const summarySig = JSON.stringify({conv, live: trace.live || null, alias});
    if (summarySig === uiSigs.summary) return;
    uiSigs.summary = summarySig;
    box.hidden = false;
    box.textContent = '';
    const summaryTitle = sessionDisplayName(conv.id, conv.title) || '（无标题）';
    const titleNode = el('div', 'cx-summary-title', summaryTitle);
    titleNode.title = summaryTitle;
    box.append(titleNode);
    const meta = el('div', 'cx-summary-meta');
    const info = statusInfo(trace);
    const badge = el('span', 'cx-badge', info.label);
    badge.dataset.state = info.state;
    meta.append(badge);
    if (conv.subagent) {
      const tag = el('span', 'cx-badge', '子代理');
      tag.dataset.state = 'subagent';
      meta.append(tag);
    }
    const wsNode = el('span', 'cx-summary-ws');
    wsNode.append(iconSpan('folder'));
    wsNode.append(document.createTextNode(conv.workspace || '工作区未知'));
    meta.append(wsNode);
    const id = el('span', 'cx-session-id', conv.id);
    id.title = `会话 ID：${conv.id}（点击复制）`;
    id.addEventListener('click', () => { try { navigator.clipboard?.writeText(conv.id); } catch { /* clipboard optional */ } });
    meta.append(id);
    if (conv.rounds) meta.append(el('span', 'cx-mono', `${countText(conv.rounds)} 轮`));
    if (conv.runs.length > 1) meta.append(el('span', 'cx-mono', `${countText(conv.runs.length)} 次对话`));
    if (conv.models.length) meta.append(el('span', 'cx-mono', conv.models.join(' / ')));
    meta.append(el('span', 'cx-mono cx-summary-usage', `↑ ${tokenText(conv.usage.inputTokens)} ↓ ${tokenText(conv.usage.outputTokens)}${conv.usage.cacheReadTokens ? ` · 缓存 ${tokenText(conv.usage.cacheReadTokens)}` : ''}`));
    const last = el('span', 'cx-mono', '最后活动 —');
    last.id = 'lastActivity';
    meta.append(last);
    box.append(meta);
    const stats = el('div', 'cx-summary-stats');
    const addStat = (label, value, title = '') => {
      const item = el('span', 'cx-stat');
      item.append(el('span', 'cx-stat-label', label), el('span', 'cx-stat-value', String(value ?? '—')));
      if (title) item.title = title;
      stats.append(item);
      return item;
    };
    if (Number(conv.startedAt) > 0) {
      addStat('开始执行', clockText(conv.startedAt), `开始执行时间：${dateTimeText(conv.startedAt)}`);
    }
    if (Number(conv.startedAt) > 0 || Number(conv.durationMs) > 0 || Number(conv.runningSince) > 0) {
      const item = addStat('执行时间', summaryDurationText(trace), '本会话累计执行时间');
      const value = item.lastElementChild;
      if (value) value.id = 'summaryDuration';
    }
    const contextText = summaryContextText(trace);
    if (contextText !== '—') {
      const contextTitle = [
        Number(conv.contextTokens) > 0 ? `最近一次请求输入 ${countText(conv.contextTokens)} tokens` : '最近一次请求输入 —',
        Number(conv.contextWindowTokens) > 0 ? `模型上下文窗口 ${countText(conv.contextWindowTokens)} tokens` : ''
      ].filter(Boolean).join(' · ');
      addStat('上下文', contextText, contextTitle);
    }
    if (conv.reasoningEffort) {
      const effortLabel = reasoningLabel(conv.reasoningEffort) || conv.reasoningEffort;
      const efforts = Array.isArray(conv.reasoningEfforts) ? conv.reasoningEfforts.filter(Boolean) : [];
      const variants = efforts.length > 1 ? `；本会话使用过：${efforts.map(reasoningLabel).join(' / ')}` : '';
      addStat('推理深度', effortLabel, `推理深度：${effortLabel}${variants}`);
    }
    if (conv.fast !== null && conv.fast !== undefined) {
      addStat('Fast', conv.fast ? '开' : '关', `Fast 模式：${conv.fast ? '开启' : '关闭'}`);
    }
    if (stats.children.length) box.append(stats);
    const failure = (conv.runs || []).map((run) => run.failure).filter(Boolean).pop();
    if (failure) box.append(el('div', 'cx-summary-failure', `失败信息：${failure}`));
  }

  function renderSubagentBar(trace) {
    const bar = $('subagentBar');
    const nav = trace.navigation || {mode: trace.conversation.subagent ? 'subagent' : 'main', parent: null, subagents: []};
    const barSig = JSON.stringify({mode: nav.mode, currentId: nav.currentId, parent: nav.parent || null, subagents: nav.subagents || []});
    if (barSig === uiSigs.subagentBar) return;
    uiSigs.subagentBar = barSig;
    const subs = nav.subagents || [];
    if (!subs.length) {
      bar.hidden = true;
      bar.textContent = '';
      return;
    }
    bar.hidden = false;
    bar.textContent = '';
    const mainActive = nav.mode !== 'subagent';
    const mainTab = document.createElement('button');
    mainTab.type = 'button';
    mainTab.className = 'cx-tab';
    mainTab.dataset.active = mainActive ? '1' : '0';
    mainTab.append(el('span', 'cx-tab-title', '主会话'));
    if (mainActive) mainTab.title = '当前：主会话';
    else if (nav.parent) {
      mainTab.title = `返回主会话：${nav.parent.title}`;
      mainTab.addEventListener('click', () => returnToMain(nav));
    }
    bar.append(mainTab);
    for (const sub of subs) {
      const active = !mainActive && sub.conversationId === nav.currentId;
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'cx-tab';
      tab.dataset.active = active ? '1' : '0';
      tab.title = `${sub.title || '子代理会话'}${sub.running ? ' · 运行中' : ''}`;
      const dot = el('span', 'cx-dot');
      dot.dataset.state = subagentDotState(sub);
      tab.append(dot, el('span', 'cx-tab-title', sub.title || '子代理会话'));
      if (!active) tab.addEventListener('click', () => navigateTo(sub.conversationId));
      bar.append(tab);
      if (active) {
        // Keep the active tab visible in the single-row strip without moving
        // the page itself (scrollIntoView would also scroll the transcript).
        requestAnimationFrame(() => {
          try { bar.scrollLeft = Math.max(0, tab.offsetLeft - bar.clientWidth / 2 + tab.offsetWidth / 2); } catch { /* ignore */ }
        });
      }
    }
  }

  function updateHostIdentity(host) {
    const name = String(host?.name || '').trim();
    const system = String(host?.system || '').trim();
    for (const id of ['sideHostTag', 'topHostTag']) {
      const node = $(id);
      if (!node) continue;
      node.textContent = name;
      node.hidden = !name;
      node.title = name
        ? (system && system !== name ? `主机名称：${name}（系统主机名：${system}）` : `主机名称：${name}`)
        : '';
    }
    document.title = name
      ? `${name} · 远程控制 · Grok Build（Cursor）· Magpie Bridge`
      : '远程控制 · Grok Build（Cursor）· Magpie Bridge';
  }

  function updateLiveHeader() {
    const dot = $('liveDot');
    const text = $('liveText');
    if (state.error) {
      dot.dataset.state = 'error';
      text.textContent = state.tokenStale ? state.error : `读取失败：${state.error}`;
      return;
    }
    const data = state.data;
    if (!data) { dot.dataset.state = 'idle'; text.textContent = '读取中…'; return; }
    if (!data.exists) { dot.dataset.state = 'idle'; text.textContent = '尚未生成 bridge.db'; return; }
    if (!data.trace) { dot.dataset.state = 'idle'; text.textContent = '暂无执行记录'; return; }
    const info = statusInfo(data.trace);
    dot.dataset.state = info.state;
    const live = data.trace.live;
    let label = info.label;
    if (live.state === 'tool' && approvalList().length) {
      dot.dataset.state = 'waiting';
      label = '等待授权';
    }
    if (live.state === 'model' && live.model) label += ` · ${live.model}`;
    if (live.state === 'tool' && live.names?.length) label += ` · ${live.names.join('、')}`;
    text.textContent = label;
  }

  // ---------- lazy folds ----------
  // 折叠区最终展开状态：用户手动覆盖 > 详细档全部展开 > 原规则（openKeys 保留展开态 + 首次出错 / 等待中自动展开）。
  // ignoreDensity：某些区块（如子代理卡片的「任务详情」）在详细档下也保持默认折叠，只由用户点击展开。
  function foldOpen(key, openKeys, autoOpen = false, {ignoreDensity = false} = {}) {
    const override = state.foldOverrides.get(key);
    if (override !== undefined) return override;
    if (!ignoreDensity && state.conversationDensity === 'detailed') return true;
    return openKeys.has(key) || Boolean(autoOpen);
  }

  // 精简档只把「正常结果」的工具卡片锁成单行摘要；出错 / 等待中的卡片保持可展开，方便排障。
  function toolCardLocked(pending, error) {
    return state.conversationDensity === 'compact' && !pending && !error;
  }

  function makeFold(className, key, {open = false, locked = false} = {}) {
    const details = document.createElement('details');
    details.className = className;
    details.dataset.fold = key;
    if (locked) details.dataset.locked = '1';
    if (open && !locked) details.open = true;
    if (locked) {
      // 精简档锁定的卡片只保留单行摘要：拦截点击 / 键盘展开；摘要行上的操作按钮各管各的，不受影响。
      details.addEventListener('click', (event) => {
        if (event.target?.closest?.('.cx-file-actions, button, a')) return;
        event.preventDefault();
      });
      details.addEventListener('keydown', (event) => {
        if (event.target?.tagName !== 'SUMMARY') return;
        if (event.key === 'Enter' || event.key === ' ') event.preventDefault();
      });
    } else {
      // 只有用户亲手展开 / 收起才记为显式覆盖：重渲染后按覆盖值保持，不被密度默认值顶回。
      details.addEventListener('click', (event) => {
        if (event.defaultPrevented) return;
        if (!event.target?.closest?.('summary')) return;
        const ownerUiId = state.activeUiId;
        queueMicrotask(() => {
          if (!ownerUiId || state.activeUiId === ownerUiId) {
            state.foldOverrides.set(key, details.open);
          } else {
            const owner = state.caches.conversations.get(ownerUiId);
            if (owner) owner.ui.foldOverrides.set(key, details.open);
          }
        });
      });
    }
    details.addEventListener('toggle', () => { if (details.open) hydrate(details); });
    return details;
  }

  function hydrate(details) {
    if (details.dataset.hydrated === '1' || details.dataset.locked === '1') return;
    const builder = state.folds.get(details.dataset.fold);
    if (!builder) return;
    const body = details.querySelector('[data-body]');
    if (!body) return;
    details.dataset.hydrated = '1';
    builder(body);
  }

  function appendNote(container, text, inline = false) {
    container.append(el('div', inline ? 'cx-inline-note' : 'cx-note', text));
  }

  function prettyArgs(raw) {
    const text = String(raw || '');
    if (!text) return '';
    try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
  }

  function parseArgs(call) {
    try {
      const parsed = JSON.parse(call.args?.text || '');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  // Structured arguments extracted server-side (large Write/Shell payloads may
  // exceed the raw arguments cap, which would make JSON.parse fail).
  function fieldsOf(call) {
    if (call.fields) return call.fields;
    const args = parseArgs(call);
    const text = (value) => {
      const valueText = value === undefined || value === null ? '' : String(value);
      return {text: valueText, truncated: false, length: valueText.length};
    };
    const plain = (key) => (typeof args[key] === 'string' ? args[key] : '');
    return {
      path: plain('path'),
      contents: text(args.contents),
      oldString: text(args.old_string),
      newString: text(args.new_string),
      command: text(args.command),
      description: plain('description'),
      prompt: text(args.prompt),
      pattern: plain('pattern'),
      globPattern: plain('glob_pattern'),
      targetDirectory: plain('target_directory'),
      url: plain('url'),
      searchTerm: plain('search_term'),
      query: plain('query'),
      offset: Number(args.offset) > 0 ? Number(args.offset) : null,
      limit: Number(args.limit) > 0 ? Number(args.limit) : null,
      replaceAll: Boolean(args.replace_all),
      merge: Boolean(args.merge),
      questionsRaw: JSON.stringify(Array.isArray(args.questions) ? args.questions : []),
      todosRaw: JSON.stringify(Array.isArray(args.todos) ? args.todos : []),
      sql: text(args.sql),
      currentStep: plain('current_step'),
      completedSubtitle: plain('completed_subtitle'),
      finalSummary: text(args.final_summary),
      title: plain('title'),
      timezone: plain('timezone'),
      database: plain('database'),
      table: plain('table'),
      contentsLines: 0
    };
  }

  function callIsError(call) {
    return Boolean(call.result?.isError) || call.status === 'error';
  }

  function callIsPending(call) {
    return call.status === 'pending';
  }

  function toolStatusMeta(call) {
    if (callIsPending(call)) return {text: '等待结果…', state: 'waiting'};
    const error = callIsError(call);
    const bits = [error ? '失败' : '完成'];
    if (Number(call.durationMs) > 0) bits.push(durationText(call.durationMs));
    return {text: bits.join(' · '), state: error ? 'error' : ''};
  }

  function callKey(round, call) {
    return `tool:${round.id}:${call.id || call.index}`;
  }

  // ---------- P1: on-demand call details and window merging ----------
  function currentDetailEntry() {
    const id = state.activeUiId || state.activeConversationId || state.conversation;
    return id ? state.caches.conversations.get(id) || null : null;
  }

  function cachedDetailFor(entry, detailKey, detailHash) {
    if (!entry?.details || !detailKey) return null;
    const cached = entry.details.get(detailKey);
    if (!cached) return null;
    if (detailHash && cached.detailHash && cached.detailHash !== detailHash) {
      entry.details.delete(detailKey);
      return null;
    }
    return cached.data;
  }

  function parseDetailKey(detailKey) {
    const raw = String(detailKey || '');
    if (raw.startsWith('round:')) {
      return {round: decodeURIComponent(raw.slice('round:'.length)), index: null};
    }
    if (raw.startsWith('call:')) {
      const rest = raw.slice('call:'.length);
      const sep = rest.lastIndexOf(':');
      if (sep > 0) {
        const index = Number(rest.slice(sep + 1));
        return {round: decodeURIComponent(rest.slice(0, sep)), index: Number.isInteger(index) ? index : null};
      }
    }
    return null;
  }

  function loadCallDetail(entry, detailKey, detailHash = '') {
    if (!entry) return Promise.reject(new Error('没有可用的会话'));
    const cached = cachedDetailFor(entry, detailKey, detailHash);
    if (cached) return Promise.resolve(cached);
    const promiseKey = detailHash ? `${detailKey}@${detailHash}` : detailKey;
    if (entry.detailPromises?.has(promiseKey)) return entry.detailPromises.get(promiseKey);
    const parsed = parseDetailKey(detailKey);
    if (!parsed) return Promise.reject(new Error('详情标识无效'));
    const params = new URLSearchParams();
    params.set('conversation', entry.id);
    params.set('round', parsed.round);
    if (parsed.index !== null && Number.isInteger(parsed.index)) params.set('index', String(parsed.index));
    const promise = (async () => {
      const response = await apiFetch(`api/execution/call?${params.toString()}`, {headers: authHeaders()});
      let data = null;
      try { data = await response.json(); } catch { /* handled below */ }
      if (!response.ok || !data || data.ok === false) {
        const error = new Error(data?.error || `HTTP ${response.status}`);
        error.status = response.status;
        error.stale = response.status === 403;
        throw error;
      }
      applyEnvelope(data);
      if (!entry.evicted) {
        entry.details.set(detailKey, {data, etag: data.etag || '', detailHash: data.detailHash || detailHash || ''});
      }
      return data;
    })().finally(() => { entry.detailPromises?.delete(promiseKey); });
    if (!entry.detailPromises) entry.detailPromises = new Map();
    entry.detailPromises.set(promiseKey, promise);
    return promise;
  }

  function mergeCallView(call, detail) {
    if (!detail) return call;
    return {
      ...call,
      args: detail.args ? {...call.args, ...detail.args, deferred: false} : call.args,
      result: detail.result ? {...call.result, ...detail.result, deferred: false} : call.result,
      fields: detail.fields || call.fields,
      change: detail.change || call.change
    };
  }

  function mergeRoundView(round, detail) {
    if (!detail) return round;
    return {
      ...round,
      thinking: detail.thinking ? {...round.thinking, ...detail.thinking, deferred: false} : round.thinking
    };
  }

  async function requireCallDetail(call) {
    const entry = currentDetailEntry();
    if (!entry || !call?.detailKey) return call;
    const detail = await loadCallDetail(entry, call.detailKey, call.detailHash || '');
    return mergeCallView(call, detail);
  }

  function renderWithDetail(container, detailKey, detailHash, build) {
    const entry = currentDetailEntry();
    if (!entry || !detailKey) { build(container, null); return; }
    const cached = cachedDetailFor(entry, detailKey, detailHash);
    if (cached) { build(container, cached); return; }
    container.textContent = '';
    container.append(el('div', 'cx-detail-placeholder', '加载详情…'));
    loadCallDetail(entry, detailKey, detailHash).then((data) => {
      if (!container.isConnected) return;
      container.textContent = '';
      build(container, data);
    }).catch((error) => {
      if (!container.isConnected) return;
      container.textContent = '';
      const box = el('div', 'cx-detail-error');
      box.append(el('span', 'cx-detail-error-text', `加载详情失败：${String(error?.message || error)}`));
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'cx-detail-retry';
      retry.textContent = '重试';
      retry.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        renderWithDetail(container, detailKey, detailHash, build);
      });
      box.append(retry);
      container.append(box);
    });
  }

  function renderWithRoundDetail(container, round, build) {
    const detailKey = round.detailKey || `round:${encodeURIComponent(round.id)}`;
    renderWithDetail(container, detailKey, round.detailHash || '', (target, detail) => {
      build(target, mergeRoundView(round, detail));
    });
  }

  async function openWithDetail(call, opener) {
    try {
      const view = await requireCallDetail(call);
      opener(view);
    } catch (error) {
      const status = Number(error?.status) || 0;
      if (status === 401 || status === 403) return;
      setComposerNote(`加载详情失败：${String(error?.message || error)}`, 'error');
    }
  }

  function actionBar(actions = []) {
    if (!Array.isArray(actions) || !actions.length) return null;
    const bar = el('span', 'cx-file-actions');
    for (const action of actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cx-file-action';
      button.textContent = action.label;
      if (action.title) button.title = action.title;
      if (action.active) button.dataset.active = '1';
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        action.onClick?.(button);
      });
      bar.append(button);
    }
    return bar;
  }

  function cardSummary({icon, iconTone = '', chip = '', title, sub, meta, metaState = '', chevron = true, actions = []}) {
    const summary = document.createElement('summary');
    if (icon) summary.append(iconSpan(icon, iconTone));
    if (chip) summary.append(el('span', 'cx-task-chip', chip));
    if (title) summary.append(el('span', 'cx-card-title', title));
    if (sub) summary.append(el('span', 'cx-card-sub', sub));
    if (meta) {
      const node = el('span', 'cx-card-meta', meta);
      if (metaState) node.dataset.state = metaState;
      summary.append(node);
    }
    const bar = actionBar(actions);
    if (bar) summary.append(bar);
    if (chevron) {
      const chev = el('span', 'cx-chevron');
      chev.append(svgIcon('chevron'));
      summary.append(chev);
    }
    return summary;
  }

  function appendPre(container, text, {wrap = false, taskResult = false} = {}) {
    const pre = el('pre', taskResult ? 'cx-task-result' : `cx-pre${wrap ? ' is-wrap' : ''}`);
    pre.textContent = text;
    container.append(pre);
  }

  function appendArgsResult(container, call, {argsLabel = '参数', resultLabel = '结果'} = {}) {
    const argsText = call.args?.text || '';
    container.append(el('div', 'cx-section-label', argsLabel));
    appendPre(container, prettyArgs(argsText) || '（无参数）');
    if (call.args?.truncated) appendNote(container, `参数较长：显示前 ${countText(argsText.length)} / 共 ${countText(call.args.length)} 字符`);
    const resultText = call.result?.text || '';
    container.append(el('div', 'cx-section-label', callIsError(call) ? '结果（错误）' : resultLabel));
    if (callIsPending(call) && !resultText) {
      container.append(el('div', 'cx-empty-body', '等待客户端返回结果…'));
    } else if (callIsError(call)) {
      const err = el('pre', 'cx-error-text');
      err.textContent = resultText || '（空）';
      container.append(err);
    } else {
      appendPre(container, resultText || '（空）');
    }
    if (call.result?.truncated) appendNote(container, `结果较长：显示前 ${countText(resultText.length)} / 共 ${countText(call.result.length)} 字符`);
  }

  function appendDiffLines(container, lines, sign, startNumber = 1, cap = LINE_CAP) {
    const shown = Math.min(lines.length, cap);
    const positive = sign === '+';
    for (let i = 0; i < shown; i += 1) {
      const row = el('div', `cx-diff-row ${positive ? 'add' : 'del'}`);
      row.append(el('span', 'cx-diff-sign', sign));
      row.append(el('span', 'cx-diff-num', String(startNumber + i)));
      row.append(el('span', 'cx-diff-code', lines[i]));
      container.append(row);
    }
  }

  // Strip common prefix/suffix so a one-line replacement shows only the line
  // that actually changed (and its new file line number).
  function computeLineDiff(oldLines, newLines) {
    let prefix = 0;
    while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
    let suffix = 0;
    while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix
      && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) suffix += 1;
    return {
      prefix,
      removed: oldLines.slice(prefix, oldLines.length - suffix),
      added: newLines.slice(prefix, newLines.length - suffix)
    };
  }

  // ---------- attachments: pick → client-side high-fidelity compression → upload ----------
  const IMAGE_COMPRESS_MAX_EDGE = 1600;
  const IMAGE_COMPRESS_MAX_PIXELS = 1200000;
  const IMAGE_KEEP_ORIGINAL_MAX_BYTES = 1536 * 1024;
  const IMAGE_UPLOAD_MAX_BYTES = 8 * 1024 * 1024;
  const FILE_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
  const ATTACHMENT_MAX_TOTAL = 8;
  const ATTACHMENT_MAX_IMAGES = 6;
  const ATTACHMENT_MAX_FILES = 5;
  const SUPPORTED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
  const IMAGE_EXT_MIMES = {jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif'};
  let attachmentSeq = 0;
  let webpEncodeSupport = null;

  function formatBytesText(bytes) {
    const value = Number(bytes) || 0;
    if (value >= 1024 * 1024) {
      const mb = value / (1024 * 1024);
      return `${mb >= 10 ? mb.toFixed(0) : mb.toFixed(1)}MB`;
    }
    if (value >= 1024) return `${Math.max(1, Math.round(value / 1024))}KB`;
    return `${Math.max(0, Math.round(value))}B`;
  }

  function currentAttachmentConversation() {
    return state.pendingConversation ? '' : (state.composerConversation || '');
  }

  function attachmentList(conversationId) {
    const id = String(conversationId || '');
    if (!id) return [];
    let list = state.attachments.get(id);
    if (!list) {
      list = [];
      state.attachments.set(id, list);
    }
    return list;
  }

  function imageFileMime(file) {
    const type = String(file?.type || '').toLowerCase();
    if (SUPPORTED_IMAGE_MIMES.has(type)) return type;
    const ext = String(file?.name || '').split('.').pop().toLowerCase();
    return IMAGE_EXT_MIMES[ext] || type || '';
  }
  function isImageFile(file) {
    const type = String(file?.type || '').toLowerCase();
    if (type.startsWith('image/')) return true;
    return !type && Boolean(IMAGE_EXT_MIMES[String(file?.name || '').split('.').pop().toLowerCase()]);
  }

  function fitImageSize(width, height) {
    let w = Math.max(1, Math.round(Number(width) || 0));
    let h = Math.max(1, Math.round(Number(height) || 0));
    const edge = Math.max(w, h);
    if (edge > IMAGE_COMPRESS_MAX_EDGE) {
      const scale = IMAGE_COMPRESS_MAX_EDGE / edge;
      w = Math.max(1, Math.round(w * scale));
      h = Math.max(1, Math.round(h * scale));
    }
    if (w * h > IMAGE_COMPRESS_MAX_PIXELS) {
      const scale = Math.sqrt(IMAGE_COMPRESS_MAX_PIXELS / (w * h));
      w = Math.max(1, Math.floor(w * scale));
      h = Math.max(1, Math.floor(h * scale));
    }
    return {width: w, height: h, scaled: w !== Math.round(Number(width) || 0) || h !== Math.round(Number(height) || 0)};
  }

  async function decodeImageSource(file) {
    if (typeof createImageBitmap === 'function') {
      try {
        const bitmap = await createImageBitmap(file, {imageOrientation: 'from-image'});
        if (bitmap && bitmap.width && bitmap.height) {
          return {width: bitmap.width, height: bitmap.height, source: bitmap, close: () => { try { bitmap.close?.(); } catch { /* ignore */ } }};
        }
        bitmap?.close?.();
      } catch { /* fall back to <img> (Safari / HEIC) */ }
    }
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.decoding = 'async';
      await new Promise((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('图片解析失败'));
        img.src = url;
      });
      const width = img.naturalWidth || img.width || 0;
      const height = img.naturalHeight || img.height || 0;
      if (!width || !height) throw new Error('图片尺寸无效');
      return {width, height, source: img, close: () => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }};
    } catch (error) {
      try { URL.revokeObjectURL(url); } catch { /* ignore */ }
      throw error;
    }
  }

  function canvasToBlob(canvas, type, quality) {
    return new Promise((resolve) => {
      if (typeof canvas.toBlob === 'function') {
        try {
          canvas.toBlob((blob) => resolve(blob || null), type, quality);
          return;
        } catch { /* fall through */ }
      }
      try {
        const dataUrl = canvas.toDataURL(type, quality);
        const [meta, encoded] = String(dataUrl).split(',');
        const mime = /data:([^;]+)/.exec(meta)?.[1] || type;
        const binary = atob(encoded || '');
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        resolve(new Blob([bytes], {type: mime}));
      } catch { resolve(null); }
    });
  }

  async function canvasSupportsWebp() {
    if (webpEncodeSupport !== null) return webpEncodeSupport;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 2;
      canvas.height = 2;
      const blob = await canvasToBlob(canvas, 'image/webp', 0.8);
      webpEncodeSupport = Boolean(blob && blob.type === 'image/webp');
    } catch { webpEncodeSupport = false; }
    return webpEncodeSupport;
  }

  // High-fidelity preprocessing: cap pixels (context tokens follow pixel
  // count, not bytes), strip EXIF, re-encode to WebP q0.90 / JPEG q0.92 unless
  // the original is already within budget (then keep its original bytes).
  async function compressImageFile(file) {
    const declaredMime = imageFileMime(file);
    let decoded;
    try {
      decoded = await decodeImageSource(file);
    } catch (error) {
      if (SUPPORTED_IMAGE_MIMES.has(declaredMime) && file.size <= IMAGE_UPLOAD_MAX_BYTES) {
        return {blob: file, mime: declaredMime, width: 0, height: 0, origWidth: 0, origHeight: 0, compressed: false};
      }
      throw new Error('无法解码该图片格式（HEIC/BMP 等请先转为 JPG/PNG）');
    }
    try {
      const srcW = decoded.width;
      const srcH = decoded.height;
      const target = fitImageSize(srcW, srcH);
      const withinBudget = !target.scaled && file.size <= IMAGE_KEEP_ORIGINAL_MAX_BYTES;
      if (SUPPORTED_IMAGE_MIMES.has(declaredMime) && withinBudget) {
        return {blob: file, mime: declaredMime, width: srcW, height: srcH, origWidth: srcW, origHeight: srcH, compressed: false};
      }
      const canvas = document.createElement('canvas');
      canvas.width = target.width;
      canvas.height = target.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('无法创建画布');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(decoded.source, 0, 0, target.width, target.height);
      const webpSupported = await canvasSupportsWebp();
      const isGif = declaredMime === 'image/gif';
      const nativeFallback = declaredMime === 'image/png' || isGif || declaredMime === 'image/webp' ? 'image/png' : 'image/jpeg';
      const attempts = [];
      if (!isGif && webpSupported) attempts.push({type: 'image/webp', quality: 0.90});
      attempts.push({type: nativeFallback, quality: nativeFallback === 'image/jpeg' ? 0.92 : undefined});
      let blob = null;
      for (const attempt of attempts) {
        const candidate = await canvasToBlob(canvas, attempt.type, attempt.quality);
        if (!candidate || !candidate.size) continue;
        if (attempt.type === 'image/webp' && candidate.type !== 'image/webp') continue;
        if (!blob || candidate.size < blob.size) blob = candidate;
      }
      if (!blob) throw new Error('图片压缩失败');
      if (!target.scaled && SUPPORTED_IMAGE_MIMES.has(declaredMime) && blob.size >= file.size && file.size <= IMAGE_UPLOAD_MAX_BYTES) {
        return {blob: file, mime: declaredMime, width: srcW, height: srcH, origWidth: srcW, origHeight: srcH, compressed: false};
      }
      return {
        blob,
        mime: blob.type || nativeFallback,
        width: target.width,
        height: target.height,
        origWidth: srcW,
        origHeight: srcH,
        compressed: true
      };
    } finally {
      decoded.close?.();
    }
  }

  async function prepareAttachmentImage(conversationId, item) {
    const file = item.originalFile;
    try {
      const result = await compressImageFile(file);
      if (item.removed) return;
      item.compressedBlob = result.compressed ? result.blob : file;
      item.compressedMime = result.mime;
      item.compressedSize = result.blob.size;
      item.compressedWidth = result.width;
      item.compressedHeight = result.height;
      item.origWidth = result.origWidth;
      item.origHeight = result.origHeight;
      item.canOriginal = SUPPORTED_IMAGE_MIMES.has(imageFileMime(file)) && file.size <= IMAGE_UPLOAD_MAX_BYTES;
      item.canToggle = Boolean(result.compressed && item.canOriginal);
      item.blob = item.compressedBlob;
      item.mime = item.compressedMime;
      item.size = item.compressedSize;
      item.width = item.compressedWidth;
      item.height = item.compressedHeight;
      item.mode = result.compressed ? 'compressed' : 'original';
      item.previewUrl = URL.createObjectURL(item.blob);
      item.status = 'uploading';
      renderAttachments();
      await uploadAttachmentItem(conversationId, item);
    } catch (error) {
      if (item.removed) return;
      item.status = 'error';
      item.error = String(error?.message || error || '图片处理失败');
      renderAttachments();
      updateComposerPrimaryAction();
      updateFullscreenAction();
    }
  }

  async function deleteRemoteAttachment(id) {
    if (!id) return;
    try { await apiFetch(`api/execution/attachments/${id}`, {method: 'DELETE', headers: authHeaders()}); } catch { /* best effort */ }
  }

  async function uploadAttachmentItem(conversationId, item) {
    if (!item.blob && item.kind === 'file' && item.originalFile) item.blob = item.originalFile;
    if (item.removed || !item.blob) return;
    const limit = item.kind === 'image' ? IMAGE_UPLOAD_MAX_BYTES : FILE_UPLOAD_MAX_BYTES;
    if (item.blob.size > limit) {
      item.status = 'error';
      item.error = `文件过大（最大 ${formatBytesText(limit)}）`;
      renderAttachments();
      updateComposerPrimaryAction();
      updateFullscreenAction();
      return;
    }
    item.status = 'uploading';
    item.error = '';
    renderAttachments();
    try {
      const params = new URLSearchParams({kind: item.kind, name: item.name});
      if (item.kind === 'image') {
        params.set('width', String(item.width || 0));
        params.set('height', String(item.height || 0));
      }
      const response = await apiFetch(`api/execution/attachments?${params.toString()}`, {
        method: 'POST',
        headers: authHeaders({'content-type': 'application/octet-stream'}),
        body: item.blob
      });
      let data = null;
      try { data = await response.json(); } catch { /* handled below */ }
      if (!response.ok || !data || data.ok === false) throw new Error(data?.error || `上传失败（HTTP ${response.status}）`);
      item.id = String(data.attachment?.id || '');
      item.serverMeta = data.attachment || null;
      if (item.serverMeta?.mime) item.mime = item.serverMeta.mime;
      item.size = Number(data.attachment?.size) || item.size;
      item.status = item.id ? 'ready' : 'error';
      if (!item.id) item.error = '上传响应无效';
      if (item.removed) await deleteRemoteAttachment(item.id);
    } catch (error) {
      if (item.removed) return;
      item.status = 'error';
      item.error = String(error?.message || error || '上传失败');
    }
    renderAttachments();
    updateComposerPrimaryAction();
    updateFullscreenAction();
    syncComposerOffset();
  }

  async function retryAttachment(conversationId, item) {
    if (item.removed) return;
    if (item.blob) {
      await uploadAttachmentItem(conversationId, item);
      return;
    }
    if (item.kind === 'image' && item.originalFile) {
      item.status = 'preparing';
      item.error = '';
      renderAttachments();
      await prepareAttachmentImage(conversationId, item);
      return;
    }
    await uploadAttachmentItem(conversationId, item);
  }

  async function toggleAttachmentMode(conversationId, item) {
    if (item.kind !== 'image' || !item.canToggle || item.status === 'preparing' || item.status === 'uploading') return;
    const previousId = item.id;
    if (item.mode === 'original') {
      item.blob = item.compressedBlob;
      item.mime = item.compressedMime;
      item.size = item.compressedSize;
      item.width = item.compressedWidth;
      item.height = item.compressedHeight;
      item.mode = 'compressed';
    } else {
      item.blob = item.originalFile;
      item.mime = imageFileMime(item.originalFile) || item.compressedMime;
      item.size = item.originalSize;
      item.width = item.origWidth || item.compressedWidth;
      item.height = item.origHeight || item.compressedHeight;
      item.mode = 'original';
    }
    if (item.previewUrl) {
      try { URL.revokeObjectURL(item.previewUrl); } catch { /* ignore */ }
    }
    item.previewUrl = URL.createObjectURL(item.blob);
    item.id = '';
    item.serverMeta = null;
    item.error = '';
    item.status = 'uploading';
    if (previousId) deleteRemoteAttachment(previousId);
    renderAttachments();
    await uploadAttachmentItem(conversationId, item);
  }

  function removeAttachment(conversationId, item) {
    item.removed = true;
    const list = attachmentList(conversationId);
    const index = list.indexOf(item);
    if (index >= 0) list.splice(index, 1);
    if (item.previewUrl) {
      try { URL.revokeObjectURL(item.previewUrl); } catch { /* ignore */ }
    }
    if (item.id) deleteRemoteAttachment(item.id);
    renderAttachments();
    updateComposerPrimaryAction();
    updateFullscreenAction();
    syncComposerOffset();
  }

  function clearAttachments(conversationId) {
    const list = attachmentList(conversationId);
    for (const item of list) {
      item.removed = true;
      if (item.previewUrl) {
        try { URL.revokeObjectURL(item.previewUrl); } catch { /* ignore */ }
      }
    }
    state.attachments.delete(conversationId);
    renderAttachments();
  }

  function renderAttachmentChip(conversationId, item) {
    const chip = el('div', 'cx-attachment');
    chip.dataset.state = item.status;
    chip.dataset.kind = item.kind;
    const thumb = el('button', 'cx-attachment-thumb');
    thumb.type = 'button';
    thumb.dataset.kind = item.kind;
    if (item.status === 'error' && !item.previewUrl) thumb.dataset.state = 'error';
    if (item.kind === 'image') {
      if (item.status === 'preparing' && !item.previewUrl) {
        thumb.append(spinnerSpan());
      } else if (item.previewUrl) {
        const img = document.createElement('img');
        img.src = item.previewUrl;
        img.alt = item.name || '图片';
        img.draggable = false;
        thumb.append(img);
        if (item.status === 'uploading') thumb.append(spinnerSpan());
        if (item.mode === 'original' && item.canToggle) thumb.append(el('span', 'cx-attachment-badge', '原图'));
        thumb.addEventListener('click', () => {
          if (item.status === 'preparing' || !item.previewUrl) return;
          openImageViewer({
            items: [{url: item.previewUrl, name: item.name, size: item.size, width: item.width, height: item.height, label: `${item.name}（本地预览）`}],
            index: 0
          });
        });
      } else {
        thumb.append(el('span', 'cx-attachment-file-name', '无法预览'));
      }
    } else {
      const icon = el('div', 'cx-attachment-file-icon');
      icon.append(svgIcon('file'));
      const parts = String(item.name || '').split('.');
      const ext = parts.length > 1 ? parts.pop().slice(0, 5) : '';
      if (ext) icon.append(el('span', 'cx-attachment-file-ext', ext));
      icon.append(el('span', 'cx-attachment-file-name', item.name || '文件'));
      thumb.append(icon);
      if (item.status === 'uploading') thumb.append(spinnerSpan());
      thumb.title = item.name || '';
    }
    chip.append(thumb);
    const remove = el('button', 'cx-attachment-remove');
    remove.type = 'button';
    remove.title = '移除附件';
    remove.setAttribute('aria-label', `移除附件 ${item.name || ''}`);
    remove.append(svgIcon('close'));
    remove.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      removeAttachment(conversationId, item);
    });
    chip.append(remove);
    let meta;
    if (item.status === 'preparing') {
      meta = el('span', 'cx-attachment-meta', '处理中…');
    } else if (item.status === 'uploading') {
      meta = el('span', 'cx-attachment-meta', '上传中…');
    } else if (item.status === 'error') {
      meta = el('button', 'cx-attachment-meta', '重试');
      meta.type = 'button';
      meta.dataset.tone = 'error';
      meta.title = item.error || '上传失败';
      meta.addEventListener('click', () => { retryAttachment(conversationId, item); });
    } else if (item.kind === 'image' && item.canToggle) {
      meta = el('button', 'cx-attachment-meta', `${item.mode === 'original' ? '原图' : '压缩'} ${formatBytesText(item.size)}`);
      meta.type = 'button';
      meta.title = `原图 ${formatBytesText(item.originalSize)} → 压缩 ${formatBytesText(item.compressedSize)} · ${item.compressedWidth}×${item.compressedHeight} · 点击切换`;
      meta.addEventListener('click', () => { toggleAttachmentMode(conversationId, item); });
    } else {
      meta = el('span', 'cx-attachment-meta', formatBytesText(item.size));
      const dims = item.width > 0 && item.height > 0 ? `${item.width}×${item.height} · ` : '';
      meta.title = `${item.name || ''} · ${dims}${formatBytesText(item.size)}`;
    }
    chip.append(meta);
    return chip;
  }

  function renderAttachments() {
    const conversationId = currentAttachmentConversation();
    const list = conversationId ? attachmentList(conversationId) : [];
    const fullscreen = $('composerFullscreen');
    const fullscreenOpen = Boolean(fullscreen && !fullscreen.hidden && state.fullscreenMode === 'composer');
    for (const container of [$('composerAttachments'), $('composerFullscreenAttachments')]) {
      if (!container) continue;
      const isFull = container.id === 'composerFullscreenAttachments';
      const visible = list.length > 0 && (!isFull || fullscreenOpen);
      container.hidden = !visible;
      if (!visible) {
        container.textContent = '';
        continue;
      }
      container.textContent = '';
      for (const item of list) container.append(renderAttachmentChip(conversationId, item));
    }
  }

  function addAttachmentFiles(fileList) {
    const conversationId = currentAttachmentConversation();
    if (!conversationId) return;
    const list = attachmentList(conversationId);
    let images = list.filter((item) => item.kind === 'image').length;
    let files = list.filter((item) => item.kind === 'file').length;
    let skipped = 0;
    for (const file of Array.from(fileList || [])) {
      if (!file || !file.size) { skipped += 1; continue; }
      if (list.length >= ATTACHMENT_MAX_TOTAL) { skipped += 1; continue; }
      const isImage = isImageFile(file);
      if (isImage) {
        if (images >= ATTACHMENT_MAX_IMAGES) { skipped += 1; continue; }
        images += 1;
      } else {
        if (files >= ATTACHMENT_MAX_FILES) { skipped += 1; continue; }
        if (file.size > FILE_UPLOAD_MAX_BYTES) { skipped += 1; continue; }
        files += 1;
      }
      const item = {
        key: `att-${++attachmentSeq}`,
        kind: isImage ? 'image' : 'file',
        name: String(file.name || (isImage ? '图片' : '文件')),
        originalFile: file,
        originalSize: file.size,
        blob: isImage ? null : file,
        mime: String(file.type || ''),
        size: file.size,
        width: 0,
        height: 0,
        origWidth: 0,
        origHeight: 0,
        mode: 'compressed',
        canOriginal: false,
        canToggle: false,
        compressedBlob: null,
        compressedMime: '',
        compressedSize: 0,
        compressedWidth: 0,
        compressedHeight: 0,
        previewUrl: '',
        status: isImage ? 'preparing' : 'uploading',
        error: '',
        id: '',
        serverMeta: null,
        removed: false
      };
      list.push(item);
      if (isImage) prepareAttachmentImage(conversationId, item);
      else uploadAttachmentItem(conversationId, item);
    }
    if (skipped) {
      setComposerNote(`部分附件未添加（图片最多 ${ATTACHMENT_MAX_IMAGES} 张、文件最多 ${ATTACHMENT_MAX_FILES} 个、总量 ${ATTACHMENT_MAX_TOTAL} 个、单文件 50MB）`, 'error');
    }
    renderAttachments();
    updateComposerPrimaryAction();
    updateFullscreenAction();
    syncComposerOffset();
  }

  function closeAttachSheet() {
    const sheet = $('attachSheet');
    if (!sheet || sheet.hidden) return;
    sheet.hidden = true;
    trackOverlayClosed('attachSheet');
  }

  function openAttachSheet() {
    const sheet = $('attachSheet');
    if (!sheet) return;
    const conversationId = currentAttachmentConversation();
    if (!conversationId) return;
    const input = $('composerInput');
    if (!input) return;
    sheet.hidden = false;
    syncAttachPlanToggle();
    trackOverlayOpen('attachSheet', closeAttachSheet);
  }

  // 小米浏览器「安装网页应用（PWA）」独立窗口是 PWAActivity WebView 壳：
  // 它没有实现 WebView.onShowFileChooser / onPermissionRequest，原生 file
  // 控件与 getUserMedia 在该窗口里都不会触发系统选择器（普通标签页正常，
  // Chrome/Edge 的 PWA 正常）。页面无法绕过壳的限制，这里做失败探测并在
  // 需要时引导用户转到浏览器标签页上传；PWA 内的技能/命令/工作区文件等
  // 文本能力不受影响。
  function isStandaloneDisplay() {
    try {
      if (window.matchMedia?.('(display-mode: standalone)').matches) return true;
      if (window.matchMedia?.('(display-mode: fullscreen)').matches) return true;
      if (window.matchMedia?.('(display-mode: minimal-ui)').matches) return true;
      if (navigator.standalone === true) return true;
    } catch { /* matchMedia unavailable */ }
    return false;
  }

  function isXiaomiPwaShell() {
    return Boolean(XIAOMI_SHELL && isStandaloneDisplay());
  }

  function openPickerInput(input) {
    if (!input) return;
    try {
      if (typeof input.showPicker === 'function') {
        input.showPicker();
        return;
      }
    } catch { /* fall through to click */ }
    try { input.click(); } catch { /* ignore */ }
  }

  let pickerProbe = null;

  function notePickerActivity(source = '') {
    if (!pickerProbe) return;
    pickerProbe.settled = true;
    clearTimeout(pickerProbe.timer);
    pickerProbe = null;
  }

  function cancelPickerProbe() {
    if (!pickerProbe) return;
    clearTimeout(pickerProbe.timer);
    pickerProbe = null;
  }

  function openPwaOpenFallback() {
    const modal = $('pwaOpenModal');
    if (!modal) return;
    const urlNode = $('pwaOpenUrl');
    if (urlNode) urlNode.textContent = String(location.href || '');
    const note = $('pwaOpenNote');
    if (note) {
      note.hidden = true;
      note.textContent = '';
    }
    const copy = $('pwaOpenCopy');
    if (copy) copy.textContent = '复制链接';
    modal.hidden = false;
    trackOverlayOpen('pwaOpenModal', closePwaOpenFallback);
  }

  function closePwaOpenFallback() {
    const modal = $('pwaOpenModal');
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    trackOverlayClosed('pwaOpenModal');
  }

  function pwaBrowserIntentUrl(href) {
    try {
      const url = new URL(href);
      const rest = `${url.host}${url.pathname}${url.search}${url.hash}`;
      const scheme = url.protocol.replace(':', '');
      const fallback = encodeURIComponent(url.href);
      return `intent://${rest}#Intent;scheme=${scheme};action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;S.browser_fallback_url=${fallback};end`;
    } catch { return String(href || ''); }
  }

  function copyPwaLink() {
    const href = String(location.href || '');
    const note = $('pwaOpenNote');
    const copy = $('pwaOpenCopy');
    const done = (ok) => {
      if (note) {
        note.hidden = false;
        note.textContent = ok ? '链接已复制，请粘贴到浏览器标签页打开' : '复制失败，请长按上方链接手动复制';
      }
      if (copy && ok) {
        copy.textContent = '已复制';
        setTimeout(() => { if (copy.isConnected) copy.textContent = '复制链接'; }, 1800);
      }
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(href).then(() => done(true)).catch(() => {
        let ok = false;
        try {
          const area = document.createElement('textarea');
          area.value = href;
          area.setAttribute('readonly', '');
          area.style.position = 'fixed';
          area.style.opacity = '0';
          document.body.append(area);
          area.select();
          ok = document.execCommand('copy');
          area.remove();
        } catch { ok = false; }
        done(ok);
      });
      return;
    }
    let ok = false;
    try {
      const area = document.createElement('textarea');
      area.value = href;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      ok = document.execCommand('copy');
      area.remove();
    } catch { ok = false; }
    done(ok);
  }

  // 对小米 PWA 壳做被动探测：点击原生 file 控件后，正常环境会立刻弹出系统
  // 选择器（页面失焦/隐藏，或随后触发 change）；若约 700ms 后页面仍在前台
  // 且没有任何活动，就判定为壳不支持并弹出浏览器跳转引导。不 preventDefault，
  // 这样将来系统修复后会自动恢复正常，不会误伤。
  function probeBrokenPicker() {
    if (!isXiaomiPwaShell()) return;
    cancelPickerProbe();
    const probe = {settled: false, timer: 0};
    pickerProbe = probe;
    probe.timer = setTimeout(() => {
      if (pickerProbe === probe) pickerProbe = null;
      if (probe.settled) return;
      if (document.hidden || document.visibilityState !== 'visible') return;
      closeAttachSheet();
      openPwaOpenFallback();
    }, 700);
  }

  function activeComposerInputTarget() {
    const overlay = $('composerFullscreen');
    const fullscreenOpen = Boolean(overlay && !overlay.hidden && state.fullscreenMode === 'composer');
    return fullscreenOpen ? $('composerFullscreenInput') : $('composerInput');
  }

  function insertComposerText(token) {
    const target = activeComposerInputTarget();
    if (!target || target.disabled) return null;
    target.focus();
    const start = target.selectionStart == null ? target.value.length : target.selectionStart;
    const end = target.selectionEnd == null ? start : target.selectionEnd;
    const before = target.value.slice(0, start);
    const prefix = before && !/\s$/.test(before) ? ' ' : '';
    const insert = String(token || '');
    target.value = `${before}${prefix}${insert}${target.value.slice(end)}`;
    const pos = before.length + prefix.length + insert.length;
    try { target.setSelectionRange(pos, pos); } catch { /* ignore */ }
    target.dispatchEvent(new Event('input', {bubbles: true}));
    return target;
  }

  function insertMentionToken() {
    insertComposerText('@');
  }

  // 从弹窗选择「技能 / 命令」：插入 `/` 并用对应分类过滤现有斜杠菜单。
  function openSlashPicker(kind) {
    const target = activeComposerInputTarget();
    if (!target || target.disabled) return;
    const overlay = $('composerFullscreen');
    const fullscreenOpen = Boolean(overlay && !overlay.hidden && state.fullscreenMode === 'composer');
    const menu = fullscreenOpen ? composerFullscreenSlash : composerSlash;
    menu?.setFilter?.(kind);
    if (!insertComposerText('/')) return;
    menu?.setFilter?.(kind);
  }

  function syncAttachPlanToggle() {
    const row = $('attachPlanRow');
    if (!row) return;
    row.setAttribute('aria-pressed', state.composerMode === 'plan' ? 'true' : 'false');
  }

  function setComposerPlanMode(enabled) {
    const next = Boolean(enabled);
    if (next && state.composerMode !== 'plan') {
      state.prePlanMode = state.composerMode || 'agent';
    }
    const restore = state.prePlanMode && state.prePlanMode !== 'plan' ? state.prePlanMode : 'agent';
    const target = next ? 'plan' : (state.composerMode === 'plan' ? restore : state.composerMode);
    state.composerMode = target;
    const select = $('composerMode');
    if (select) select.value = target;
    saveConversationMode(state.composerConversation, target);
    syncAttachPlanToggle();
    updateComposerUsage();
  }

  // ---------- inline message images (bubble thumbs + authenticated loader) ----------
  const STEP_IMAGE_CACHE_LIMIT = 32;
  const stepImageCache = new Map();
  let stepImageObserver = null;

  function stepImageKey(conversationId, messageId, index) {
    return `${conversationId}\u0000${messageId}\u0000${index}`;
  }

  function fetchStepImageUrl(conversationId, messageId, index) {
    const key = stepImageKey(conversationId, messageId, index);
    const existing = stepImageCache.get(key);
    if (existing?.status === 'ok') return Promise.resolve(existing.url);
    if (existing?.status === 'loading' && existing.promise) return existing.promise;
    const entry = {status: 'loading', url: '', blob: null, error: '', promise: null};
    const params = new URLSearchParams({conversation: conversationId, message: messageId, index: String(index)});
    entry.promise = (async () => {
      try {
        const response = await apiFetch(`api/execution/message-image?${params.toString()}`, {headers: authHeaders()});
        if (!response.ok) throw new Error(response.status === 404 ? '图片不存在' : `HTTP ${response.status}`);
        const blob = await response.blob();
        if (!blob.size) throw new Error('图片为空');
        const url = URL.createObjectURL(blob);
        entry.status = 'ok';
        entry.url = url;
        entry.blob = blob;
        return url;
      } catch (error) {
        entry.status = 'error';
        entry.error = String(error?.message || error || '图片加载失败');
        throw error;
      }
    })();
    stepImageCache.delete(key);
    stepImageCache.set(key, entry);
    while (stepImageCache.size > STEP_IMAGE_CACHE_LIMIT) {
      const oldestKey = stepImageCache.keys().next().value;
      const old = stepImageCache.get(oldestKey);
      stepImageCache.delete(oldestKey);
      if (old?.url) { try { URL.revokeObjectURL(old.url); } catch { /* ignore */ } }
    }
    return entry.promise;
  }

  function observeStepImage(button, load) {
    if (typeof IntersectionObserver !== 'function') {
      load();
      return;
    }
    if (!stepImageObserver) {
      stepImageObserver = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const node = entry.target;
          stepImageObserver?.unobserve(node);
          const callback = node.__cxLoadImage;
          node.__cxLoadImage = null;
          if (typeof callback === 'function') callback();
        }
      }, {rootMargin: '320px 0px'});
    }
    button.__cxLoadImage = load;
    stepImageObserver.observe(button);
  }

  function releaseStepImageNodes(node) {
    if (!node || !stepImageObserver) return;
    for (const button of node.querySelectorAll('.cx-user-image')) {
      button.__cxLoadImage = null;
      try { stepImageObserver.unobserve(button); } catch { /* ignore */ }
    }
  }

  async function loadStepImageInto(button, ctx) {
    if (!button.isConnected) return;
    if (button.dataset.state === 'ok') return;
    button.dataset.state = 'loading';
    button.textContent = '';
    button.append(spinnerSpan());
    try {
      const url = await fetchStepImageUrl(ctx.conversationId, ctx.messageId, ctx.index);
      if (!button.isConnected || button.dataset.state === 'error') return;
      button.textContent = '';
      const img = document.createElement('img');
      img.src = url;
      img.alt = ctx.alt || '用户图片';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.draggable = false;
      button.append(img);
      button.dataset.state = 'ok';
      button.onclick = () => {
        const items = (ctx.images || []).map((image, position) => ({
          conversationId: ctx.conversationId,
          messageId: ctx.messageId,
          index: Number.isInteger(image?.index) ? image.index : position,
          mimeType: image?.mimeType || '',
          label: `图片 ${position + 1}`
        }));
        openImageViewer({items, index: ctx.position});
      };
    } catch (error) {
      if (!button.isConnected) return;
      button.textContent = '';
      button.append(el('span', 'cx-user-image-note', '加载失败，点击重试'));
      button.dataset.state = 'error';
      button.onclick = () => {
        button.dataset.state = 'loading';
        const key = stepImageKey(ctx.conversationId, ctx.messageId, ctx.index);
        const old = stepImageCache.get(key);
        if (old?.url) { try { URL.revokeObjectURL(old.url); } catch { /* ignore */ } }
        stepImageCache.delete(key);
        loadStepImageInto(button, ctx);
      };
    }
  }

  function annotateStepImages(card, step, conversationId) {
    const images = Array.isArray(step.images) ? step.images : [];
    if (!images.length) return;
    const conv = String(conversationId || '');
    const grid = el('div', 'cx-user-images');
    grid.dataset.count = String(images.length);
    images.forEach((image, position) => {
      const index = Number.isInteger(image?.index) ? image.index : position;
      const button = el('button', 'cx-user-image');
      button.type = 'button';
      button.dataset.state = 'loading';
      button.dataset.imageIndex = String(index);
      button.setAttribute('aria-label', `查看图片 ${position + 1}`);
      button.append(spinnerSpan());
      grid.append(button);
      const ctx = {
        conversationId: conv,
        messageId: step.id,
        index,
        images,
        position,
        alt: `图片 ${position + 1}`
      };
      observeStepImage(button, () => { loadStepImageInto(button, ctx); });
    });
    card.append(grid);
  }

  // ---------- render: user / thought / round ----------
  // ---------- full-screen image viewer (pinch / double-tap zoom, swipe, download) ----------
  let imageViewerWired = false;

  function resetViewerTransform() {
    const viewer = state.imageViewer;
    if (!viewer) return;
    viewer.scale = 1;
    viewer.tx = 0;
    viewer.ty = 0;
    viewer.rotation = 0;
    viewer.flipX = false;
    viewer.pinch = null;
    viewer.drag = null;
    viewer.swipe = null;
    viewer.tap = null;
  }

  function viewerIsRotated(viewer) {
    return (((Number(viewer?.rotation) || 0) % 180) + 180) % 180 !== 0;
  }

  // 旋转 90°/270° 时视觉宽高对调：把图片布局盒约束到对调后的舞台尺寸，避免宽图被裁切
  function applyViewerRotationFit(viewer, img) {
    if (!viewer || !img) return;
    const stage = $('imageViewerStage');
    if (!stage) return;
    if (viewerIsRotated(viewer) && stage.offsetWidth > 0 && stage.offsetHeight > 0) {
      img.style.maxWidth = `${stage.offsetHeight}px`;
      img.style.maxHeight = `${stage.offsetWidth}px`;
    } else {
      img.style.removeProperty('max-width');
      img.style.removeProperty('max-height');
    }
  }

  function clampViewerPan() {
    const viewer = state.imageViewer;
    if (!viewer) return;
    if (viewer.scale <= 1.001) {
      viewer.scale = 1;
      viewer.tx = 0;
      viewer.ty = 0;
      return;
    }
    const img = $('imageViewerCanvas')?.querySelector('.cx-image-viewer-img');
    if (!img) {
      viewer.tx = 0;
      viewer.ty = 0;
      return;
    }
    const rawW = img.offsetWidth || 0;
    const rawH = img.offsetHeight || 0;
    // 90°/270° 旋转后视觉宽高对调，平移边界按视觉宽高计算
    const rotated = viewerIsRotated(viewer);
    const w = rotated ? rawH : rawW;
    const h = rotated ? rawW : rawH;
    const maxX = Math.max(0, (w * (viewer.scale - 1)) / 2) + 24;
    const maxY = Math.max(0, (h * (viewer.scale - 1)) / 2) + 24;
    viewer.tx = Math.max(-maxX, Math.min(maxX, viewer.tx));
    viewer.ty = Math.max(-maxY, Math.min(maxY, viewer.ty));
  }

  function applyViewerTransform() {
    const viewer = state.imageViewer;
    const img = $('imageViewerCanvas')?.querySelector('.cx-image-viewer-img');
    if (!viewer || !img) return;
    applyViewerRotationFit(viewer, img);
    img.classList.toggle('is-dragging', Boolean(viewer.drag));
    const rotation = (((Number(viewer.rotation) || 0) % 360) + 360) % 360;
    const scaleX = viewer.flipX ? -viewer.scale : viewer.scale;
    // translate 写在最前：平移向量在屏幕坐标系（不随 rotate 旋转），拖动方向天然正确；
    // scale 放在 rotate 之前，使「水平翻转」始终相对屏幕水平方向（旋转 90° 后不会变成垂直翻转）。
    img.style.transform = `translate3d(${Math.round(viewer.tx)}px, ${Math.round(viewer.ty)}px, 0) scale(${scaleX}, ${viewer.scale}) rotate(${rotation}deg)`;
  }

  function rotateViewer(delta = 90) {
    const viewer = state.imageViewer;
    if (!viewer) return;
    viewer.rotation = ((((Number(viewer.rotation) || 0) + delta) % 360) + 360) % 360;
    applyViewerTransform();
    clampViewerPan();
    applyViewerTransform();
  }

  function flipViewer() {
    const viewer = state.imageViewer;
    if (!viewer) return;
    viewer.flipX = !viewer.flipX;
    applyViewerTransform();
  }

  function setViewerZoom(scale) {
    const viewer = state.imageViewer;
    if (!viewer) return;
    viewer.scale = Math.max(1, Math.min(5, Number(scale) || 1));
    if (viewer.scale <= 1.001) {
      viewer.scale = 1;
      viewer.tx = 0;
      viewer.ty = 0;
    }
    clampViewerPan();
    applyViewerTransform();
  }

  function currentViewerItem() {
    const viewer = state.imageViewer;
    if (!viewer) return null;
    return viewer.items[viewer.index] || null;
  }

  function updateImageViewerChrome() {
    const viewer = state.imageViewer;
    if (!viewer) return;
    const item = currentViewerItem();
    const count = viewer.items.length;
    const title = $('imageViewerTitle');
    if (title) {
      const base = item?.name || (item?.label ? String(item.label).replace(/（本地预览）/, '') : '图片查看');
      title.textContent = count > 1 ? `${base} · ${viewer.index + 1}/${count}` : base;
    }
    const prev = $('imageViewerPrev');
    const next = $('imageViewerNext');
    if (prev) prev.hidden = count <= 1;
    if (next) next.hidden = count <= 1;
    const download = $('imageViewerDownload');
    if (download) {
      download.disabled = !item?.url || item.status !== 'ok';
      download.classList.toggle('is-disabled', !item?.url || item.status !== 'ok');
    }
    const foot = $('imageViewerFoot');
    if (foot) {
      const bits = [];
      if (item?.width > 0 && item?.height > 0) bits.push(`${item.width}×${item.height}`);
      if (item?.size > 0) bits.push(formatBytesText(item.size));
      if (item?.conversationId) bits.push('双指缩放 · 双击放大 · 左右滑动切换');
      else if (item?.url) bits.push('本地预览 · 双指缩放');
      foot.textContent = bits.join(' · ');
    }
  }

  async function loadViewerItem(index) {
    const viewer = state.imageViewer;
    if (!viewer) return;
    const item = viewer.items[index];
    if (!item) return;
    if (item.url) {
      item.status = 'ok';
      renderImageViewer();
      return;
    }
    if (item.status === 'loading' && item.loadingPromise) return;
    if (!item.conversationId || !item.messageId || !Number.isInteger(item.index)) {
      item.status = 'error';
      item.error = '图片地址无效';
      renderImageViewer();
      return;
    }
    const cached = stepImageCache.get(stepImageKey(item.conversationId, item.messageId, item.index));
    if (cached?.status === 'ok' && cached.url) {
      item.url = cached.url;
      item.status = 'ok';
      renderImageViewer();
      return;
    }
    item.status = 'loading';
    item.error = '';
    item.loadingPromise = fetchStepImageUrl(item.conversationId, item.messageId, item.index)
      .then((url) => {
        if (state.imageViewer !== viewer) return;
        item.url = url;
        item.status = 'ok';
        item.error = '';
        renderImageViewer();
      })
      .catch((error) => {
        if (state.imageViewer !== viewer) return;
        item.status = 'error';
        item.error = String(error?.message || error || '图片加载失败');
        renderImageViewer();
      })
      .finally(() => { item.loadingPromise = null; });
    renderImageViewer();
  }

  function renderImageViewer() {
    const viewer = state.imageViewer;
    const overlay = $('imageViewer');
    const canvas = $('imageViewerCanvas');
    if (!viewer || !overlay || !canvas || overlay.hidden) return;
    const item = currentViewerItem();
    updateImageViewerChrome();
    canvas.textContent = '';
    if (!item) return;
    if (item.status === 'loading') {
      const wrap = el('div', 'cx-image-viewer-ready');
      const spin = el('span', 'cx-image-viewer-spinner');
      spin.setAttribute('aria-hidden', 'true');
      wrap.append(spin);
      canvas.append(wrap);
      return;
    }
    if (item.status === 'error') {
      const wrap = el('div', 'cx-image-viewer-note');
      wrap.append(el('div', '', item.error || '图片加载失败'));
      const retry = el('button', 'cx-btn cx-image-viewer-retry', '重试');
      retry.type = 'button';
      retry.addEventListener('click', () => {
        if (state.imageViewer !== viewer) return;
        item.status = 'loading';
        item.error = '';
        item.loadingPromise = null;
        renderImageViewer();
        loadViewerItem(viewer.index);
      });
      wrap.append(retry);
      canvas.append(wrap);
      return;
    }
    const img = document.createElement('img');
    img.className = 'cx-image-viewer-img';
    img.src = item.url;
    img.alt = item.name || item.label || '图片';
    img.draggable = false;
    img.onload = () => {
      item.width = img.naturalWidth || item.width;
      item.height = img.naturalHeight || item.height;
      if (state.imageViewer === viewer) updateImageViewerChrome();
    };
    canvas.append(img);
    applyViewerTransform();
  }

  function goToViewerIndex(next) {
    const viewer = state.imageViewer;
    if (!viewer) return;
    const count = viewer.items.length;
    if (count < 2) return;
    viewer.index = ((Number(next) % count) + count) % count;
    resetViewerTransform();
    renderImageViewer();
    loadViewerItem(viewer.index);
  }

  function downloadViewerImage() {
    const viewer = state.imageViewer;
    if (!viewer) return;
    const item = viewer.items[viewer.index];
    if (!item?.url || item.status !== 'ok') return;
    const mime = String(item.mimeType || '').toLowerCase();
    const nameExt = (/\.[a-z0-9]+$/i.exec(item.name || '') || [''])[0].slice(1).toLowerCase();
    const ext = mime === 'image/jpeg' ? 'jpg'
      : (mime.split('/')[1] || '').replace(/[^a-z0-9]/gi, '') || nameExt || 'png';
    const base = String(item.name || '').replace(/\.[a-z0-9]+$/i, '').replace(/[\\/:*?"<>|]+/g, '_').trim() || `image-${viewer.index + 1}`;
    // Synchronous anchor click keeps the user gesture so the browser allows
    // the download (an awaited fetch before click can lose that activation).
    const anchor = document.createElement('a');
    anchor.href = item.url;
    anchor.download = `${base}.${ext}`;
    anchor.rel = 'noopener';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  }

  function closeImageViewer() {
    const overlay = $('imageViewer');
    if (!overlay || overlay.hidden) return;
    state.imageViewer = null;
    overlay.hidden = true;
    document.body.classList.remove('cx-image-viewer-open');
    const canvas = $('imageViewerCanvas');
    if (canvas) canvas.textContent = '';
    trackOverlayClosed('imageViewer');
  }

  function openImageViewer({items, index = 0} = {}) {
    const overlay = $('imageViewer');
    if (!overlay || !Array.isArray(items) || !items.length) return;
    closeAttachSheet();
    const start = Math.max(0, Math.min(items.length - 1, Number(index) || 0));
    state.imageViewer = {
      items: items.map((entry) => ({
        conversationId: entry.conversationId || '',
        messageId: entry.messageId || '',
        index: Number.isInteger(entry.index) ? entry.index : undefined,
        mimeType: entry.mimeType || '',
        label: entry.label || '',
        name: entry.name || '',
        url: entry.url || '',
        size: Number(entry.size) || 0,
        width: Number(entry.width) || 0,
        height: Number(entry.height) || 0,
        status: entry.url ? 'ok' : 'loading',
        error: '',
        loadingPromise: null
      })),
      index: start,
      scale: 1,
      tx: 0,
      ty: 0,
      rotation: 0,
      flipX: false,
      pinch: null,
      drag: null,
      swipe: null,
      tap: null,
      lastTapAt: 0,
      lastTapX: 0,
      lastTapY: 0
    };
    wireImageViewer();
    overlay.hidden = false;
    document.body.classList.add('cx-image-viewer-open');
    trackOverlayOpen('imageViewer', closeImageViewer);
    renderImageViewer();
    if (!state.imageViewer.items[start].url) loadViewerItem(start);
  }

  function viewerTouchDistance(a, b) {
    const dx = a.clientX - b.clientX;
    const dy = a.clientY - b.clientY;
    return Math.sqrt(dx * dx + dy * dy);
  }

  function wireImageViewer() {
    if (imageViewerWired) return;
    imageViewerWired = true;
    const overlay = $('imageViewer');
    if (!overlay) return;
    $('imageViewerClose')?.addEventListener('click', closeImageViewer);
    $('imageViewerDownload')?.addEventListener('click', () => { downloadViewerImage(); });
    $('imageViewerRotate')?.addEventListener('click', () => { rotateViewer(90); });
    $('imageViewerFlip')?.addEventListener('click', () => { flipViewer(); });
    $('imageViewerPrev')?.addEventListener('click', () => goToViewerIndex((state.imageViewer?.index ?? 0) - 1));
    $('imageViewerNext')?.addEventListener('click', () => goToViewerIndex((state.imageViewer?.index ?? 0) + 1));
    const stage = $('imageViewerStage');
    if (!stage) return;
    stage.addEventListener('touchstart', (event) => {
      const viewer = state.imageViewer;
      if (!viewer) return;
      if (event.touches.length === 2) {
        if (event.cancelable) event.preventDefault();
        event.stopPropagation();
        viewer.pinch = {
          startDist: Math.max(1, viewerTouchDistance(event.touches[0], event.touches[1])),
          startScale: viewer.scale
        };
        viewer.drag = null;
        viewer.swipe = null;
        viewer.tap = null;
        return;
      }
      if (event.touches.length === 1) {
        const touch = event.touches[0];
        viewer.tap = {startX: touch.clientX, startY: touch.clientY, at: Date.now()};
        if (viewer.scale > 1) {
          viewer.drag = {startX: touch.clientX, startY: touch.clientY, startTx: viewer.tx, startTy: viewer.ty};
          viewer.swipe = null;
        } else {
          viewer.swipe = {startX: touch.clientX, startY: touch.clientY, lastX: touch.clientX, lastY: touch.clientY, at: Date.now()};
          viewer.drag = null;
        }
      }
    }, {passive: false});
    stage.addEventListener('touchmove', (event) => {
      const viewer = state.imageViewer;
      if (!viewer) return;
      if (event.touches.length === 2 && viewer.pinch) {
        if (event.cancelable) event.preventDefault();
        event.stopPropagation();
        const dist = viewerTouchDistance(event.touches[0], event.touches[1]);
        setViewerZoom(viewer.pinch.startScale * (dist / viewer.pinch.startDist));
        return;
      }
      if (event.touches.length === 1) {
        const touch = event.touches[0];
        if (viewer.drag) {
          if (event.cancelable) event.preventDefault();
          viewer.tx = viewer.drag.startTx + toLayoutPx(touch.clientX - viewer.drag.startX);
          viewer.ty = viewer.drag.startTy + toLayoutPx(touch.clientY - viewer.drag.startY);
          clampViewerPan();
          applyViewerTransform();
        } else if (viewer.swipe) {
          viewer.swipe.lastX = touch.clientX;
          viewer.swipe.lastY = touch.clientY;
        }
      }
    }, {passive: false});
    const endTouch = (event) => {
      const viewer = state.imageViewer;
      if (!viewer) return;
      if (viewer.pinch && event.touches.length < 2) {
        viewer.pinch = null;
        clampViewerPan();
        applyViewerTransform();
      }
      if (event.touches.length !== 0) return;
      const swipe = viewer.swipe;
      const tap = viewer.tap;
      const touch = event.changedTouches?.[0];
      viewer.swipe = null;
      viewer.drag = null;
      viewer.tap = null;
      if (tap) {
        const tapX = touch?.clientX ?? tap.startX;
        const tapY = touch?.clientY ?? tap.startY;
        const moved = Math.hypot(tapX - tap.startX, tapY - tap.startY);
        const tapDt = Date.now() - tap.at;
        if (moved < 14 && tapDt < 320) {
          if (Date.now() - viewer.lastTapAt < 320 && Math.abs(tapX - viewer.lastTapX) < 30 && Math.abs(tapY - viewer.lastTapY) < 30) {
            viewer.lastTapAt = 0;
            setViewerZoom(viewer.scale > 1 ? 1 : 2.5);
            applyViewerTransform();
            return;
          }
          viewer.lastTapAt = Date.now();
          viewer.lastTapX = tapX;
          viewer.lastTapY = tapY;
        }
      }
      if (swipe) {
        const dx = (swipe.lastX ?? swipe.startX) - swipe.startX;
        const dy = (swipe.lastY ?? swipe.startY) - swipe.startY;
        if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.2 && viewer.items.length > 1) {
          goToViewerIndex(viewer.index + (dx < 0 ? 1 : -1));
          return;
        }
        if (dy > 100 && Math.abs(dy) > Math.abs(dx) * 1.2) {
          closeImageViewer();
          return;
        }
      }
      applyViewerTransform();
    };
    stage.addEventListener('touchend', endTouch);
    stage.addEventListener('touchcancel', endTouch);
    stage.addEventListener('wheel', (event) => {
      const viewer = state.imageViewer;
      if (!viewer) return;
      if (event.cancelable) event.preventDefault();
      setViewerZoom(viewer.scale * Math.exp(-event.deltaY * 0.0015));
    }, {passive: false});
    stage.addEventListener('dblclick', (event) => {
      const viewer = state.imageViewer;
      if (!viewer) return;
      event.preventDefault();
      setViewerZoom(viewer.scale > 1 ? 1 : 2.5);
    });
    stage.addEventListener('mousedown', (event) => {
      const viewer = state.imageViewer;
      if (!viewer || viewer.scale <= 1 || event.button !== 0) return;
      viewer.drag = {startX: event.clientX, startY: event.clientY, startTx: viewer.tx, startTy: viewer.ty};
      applyViewerTransform();
      event.preventDefault();
    });
    window.addEventListener('mousemove', (event) => {
      const viewer = state.imageViewer;
      if (!viewer?.drag) return;
      viewer.tx = viewer.drag.startTx + toLayoutPx(event.clientX - viewer.drag.startX);
      viewer.ty = viewer.drag.startTy + toLayoutPx(event.clientY - viewer.drag.startY);
      clampViewerPan();
      applyViewerTransform();
    });
    window.addEventListener('mouseup', () => {
      const viewer = state.imageViewer;
      if (!viewer?.drag) return;
      viewer.drag = null;
      applyViewerTransform();
    });
  }

  // ---------- 消息操作：复制 / 编辑并重新发送 / 创建分支 / 检查点 ----------
  let messageSheetStep = null;
  let messageSheetConversationId = '';
  let messageEditStep = null;
  let messageEditConversationId = '';
  let messageEditBusy = false;
  let messageEditMode = 'edit';
  let messagePress = {timer: 0, node: null, x: 0, y: 0, pointerId: null, key: ''};
  let messageClickSuppressUntil = 0;

  function messageStepText(step) {
    return String(step?.text?.text || '');
  }

  function currentTraceConversationId() {
    return String(state.data?.trace?.conversation?.id || state.conversation || state.activeConversationId || state.activeUiId || '').trim();
  }

  function timelineStepByKey(key) {
    const wanted = String(key || '');
    if (!wanted) return null;
    const steps = state.data?.trace?.steps || [];
    return steps.find((step) => stepNodeKey(step) === wanted) || null;
  }

  async function copyTextToClipboard(text) {
    const value = String(text ?? '');
    if (!value) return false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch { /* fall through to execCommand */ }
    try {
      const area = document.createElement('textarea');
      area.value = value;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.left = '-9999px';
      area.style.top = '0';
      document.body.appendChild(area);
      try { area.focus({preventScroll: true}); } catch { area.focus(); }
      area.select();
      area.setSelectionRange(0, value.length);
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }

  async function copyMessageText(text) {
    const ok = await copyTextToClipboard(text);
    showCenterTip(ok ? '已复制' : '复制失败，请重试', ok ? 'info' : 'error');
    return ok;
  }

  function messageSheetActions(step) {
    const running = traceIsRunning(state.data?.trace);
    const busy = Boolean(state.composerSending);
    const isUser = step.kind === 'user';
    const text = messageStepText(step);
    const conversationId = messageSheetConversationId || currentTraceConversationId();
    const actions = [];
    if (text) {
      actions.push({
        icon: 'copy',
        label: '复制消息',
        note: '',
        disabled: false,
        run: async () => {
          closeMessageSheet();
          await copyMessageText(text);
        }
      });
      actions.push({
        icon: 'quote',
        label: '引用回复',
        note: state.composerQuote?.stepId === stepNodeKey(step) ? '取消当前引用' : '在输入框上方引用这条消息的内容',
        disabled: false,
        run: () => {
          closeMessageSheet();
          if (state.composerQuote?.stepId === stepNodeKey(step)) {
            clearComposerQuote();
            return;
          }
          if (!setComposerQuote(step)) return;
          const input = activeComposerInputTarget();
          try { input?.focus(); } catch { /* ignore */ }
          showCenterTip('已引用，输入回复内容后发送', 'info');
        }
      });
      const favorited = Boolean(conversationId && findFavoriteMessage(conversationId, stepNodeKey(step)));
      actions.push({
        icon: 'star',
        label: favorited ? '取消收藏' : '收藏消息',
        note: favorited ? '已收藏，可跨会话查看' : '在收藏夹跨会话查看',
        disabled: !conversationId,
        run: () => {
          closeMessageSheet();
          toggleFavoriteMessage(step, conversationId);
        }
      });
    }
    if (isUser) {
      actions.push({
        icon: 'edit',
        label: '编辑并重新发送',
        note: running || busy ? '聊天空闲时可用' : (!step.turnId ? '此消息没有可用的检查点' : '修改后从这里重新执行'),
        disabled: running || busy || !step.turnId,
        run: () => {
          const conversationId = messageSheetConversationId;
          closeMessageSheet();
          openMessageEdit(step, conversationId);
        }
      });
    } else {
      const previousUser = previousUserStepFor(step);
      actions.push({
        icon: 'refresh',
        label: '重新生成回复',
        note: running || busy ? '聊天空闲时可用' : (!previousUser ? '找不到对应的用户消息' : (!previousUser.turnId ? '此回合没有可用的检查点' : '用相同的用户消息重新执行这一回合')),
        disabled: running || busy || !previousUser || !previousUser.turnId,
        run: () => {
          const conversationId = messageSheetConversationId;
          closeMessageSheet();
          openMessageRegenerate(step, conversationId);
        }
      });
    }
    actions.push({
      icon: 'branch',
      label: isUser ? '从此消息创建分支' : '从此回复创建分支',
      note: running || busy ? '聊天空闲时可用' : (!step.turnId ? '此消息没有可用的回合' : '新会话将包含到这条回复为止的完整内容'),
      disabled: running || busy || !step.turnId,
      run: async () => {
        const conversationId = messageSheetConversationId;
        closeMessageSheet();
        await forkFromStep(step, conversationId);
      }
    });
    return actions;
  }

  function closeMessageSheet() {
    const sheet = $('messageSheet');
    if (!sheet || sheet.hidden) {
      messageSheetStep = null;
      trackOverlayClosed('messageSheet');
      return;
    }
    sheet.hidden = true;
    messageSheetStep = null;
    trackOverlayClosed('messageSheet');
  }

  function openMessageSheet(step, conversationId = '') {
    const sheet = $('messageSheet');
    const convId = String(conversationId || currentTraceConversationId()).trim();
    if (!sheet || !step || !convId) return;
    messageSheetStep = step;
    messageSheetConversationId = convId;
    const isUser = step.kind === 'user';
    const checkpoint = Number(step.checkpointIndex) > 0 ? ` · 检查点 #${step.checkpointIndex}` : '';
    const title = $('messageSheetTitle');
    if (title) title.textContent = `${isUser ? '用户消息' : '助手回复'}${isUser ? checkpoint : ''}`;
    const meta = $('messageSheetMeta');
    if (meta) meta.textContent = clockText(step.at);
    const text = messageStepText(step).trim();
    const preview = $('messageSheetPreview');
    if (preview) {
      if (text) {
        preview.hidden = false;
        preview.textContent = text.length > 180 ? `${text.slice(0, 180)}…` : text;
      } else {
        preview.hidden = true;
        preview.textContent = '';
      }
    }
    const box = $('messageSheetActions');
    if (box) {
      box.textContent = '';
      for (const action of messageSheetActions(step)) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'cx-msg-sheet-item';
        item.disabled = Boolean(action.disabled);
        const icon = el('span', 'cx-msg-sheet-icon');
        icon.append(svgIcon(action.icon));
        const copy = el('span', 'cx-msg-sheet-copy');
        copy.append(el('strong', '', action.label));
        if (action.note) copy.append(el('small', '', action.note));
        item.append(icon, copy);
        item.addEventListener('click', () => { if (!item.disabled) void action.run(); });
        box.append(item);
      }
    }
    sheet.hidden = false;
    void sheet.offsetWidth;
    trackOverlayOpen('messageSheet', closeMessageSheet);
  }

  function setMessageEditNote(text, isError = false) {
    const note = $('messageEditNote');
    if (!note) return;
    note.textContent = text;
    note.classList.toggle('is-error', Boolean(isError));
  }

  function syncMessageEditHeight() {
    const input = $('messageEditInput');
    if (!input || !input.offsetParent) return;
    input.style.height = 'auto';
    const max = Math.max(120, Math.round(window.innerHeight * 0.42));
    input.style.height = `${Math.min(Math.max(input.scrollHeight, 120), max)}px`;
    input.style.overflowY = input.scrollHeight > max ? 'auto' : 'hidden';
  }

  function closeMessageEdit({immediate = false} = {}) {
    const modal = $('messageEditModal');
    if (!modal || modal.hidden) {
      messageEditStep = null;
      messageEditConversationId = '';
      messageEditMode = 'edit';
      trackOverlayClosed('messageEditModal');
      return;
    }
    if (messageEditBusy && !immediate) return;
    modal.hidden = true;
    messageEditStep = null;
    messageEditConversationId = '';
    messageEditMode = 'edit';
    trackOverlayClosed('messageEditModal');
  }

  // 找到某条回复之前最近的一条用户消息（重新生成 = 用同一 user 消息重跑这一回合）
  function previousUserStepFor(step) {
    const steps = Array.isArray(state.data?.trace?.steps) ? state.data.trace.steps : [];
    const index = steps.findIndex((item) => item.kind === step.kind && item.id === step.id);
    if (index >= 0) {
      for (let i = index - 1; i >= 0; i -= 1) {
        if (steps[i].kind === 'user') return steps[i];
      }
      return null;
    }
    const at = Number(step?.at) || 0;
    let found = null;
    for (const item of steps) {
      if (item.kind !== 'user') continue;
      if (at && Number(item.at) > at) break;
      found = item;
    }
    return found;
  }

  function openMessageEdit(step, conversationId = '') {
    if (!step || step.kind !== 'user') return;
    if (!step.turnId) {
      showCenterTip('该消息没有可用的检查点，无法编辑重发', 'error');
      return;
    }
    const modal = $('messageEditModal');
    if (!modal) return;
    messageEditMode = 'edit';
    messageEditStep = step;
    messageEditConversationId = String(conversationId || currentTraceConversationId()).trim();
    messageEditBusy = false;
    const title = $('messageEditTitle');
    if (title) title.textContent = '编辑消息';
    const input = $('messageEditInput');
    if (input) {
      input.value = messageStepText(step);
      input.disabled = false;
      input.readOnly = false;
      input.removeAttribute('title');
    }
    const restore = $('messageEditRestoreFiles');
    if (restore) {
      restore.checked = false;
      restore.disabled = false;
    }
    const hasImages = Array.isArray(step.images) && step.images.length > 0;
    setMessageEditNote(hasImages
      ? '重新发送后，此消息之后的内容将被丢弃并重新执行；原消息中的图片不会保留。'
      : '重新发送后，此消息之后的内容将被丢弃并重新执行。');
    const submit = $('messageEditSubmit');
    if (submit) {
      submit.disabled = false;
      submit.textContent = '重新发送';
    }
    const close = $('messageEditClose');
    if (close && !close.firstChild) close.append(svgIcon('close'));
    modal.hidden = false;
    void modal.offsetWidth;
    syncMessageEditHeight();
    trackOverlayOpen('messageEditModal', closeMessageEdit);
    setTimeout(() => {
      try {
        input?.focus();
        input?.setSelectionRange(input.value.length, input.value.length);
      } catch { /* focus is best effort */ }
    }, 30);
  }

  // 重新生成回复：沿用同一 user 消息（只读展示），截断该回合之后的历史并重新执行
  function openMessageRegenerate(roundStep, conversationId = '') {
    const userStep = previousUserStepFor(roundStep);
    if (!userStep) {
      showCenterTip('找不到这条回复对应的用户消息，无法重新生成', 'error');
      return;
    }
    if (!userStep.turnId) {
      showCenterTip('该回合没有可用的检查点，无法重新生成', 'error');
      return;
    }
    const modal = $('messageEditModal');
    if (!modal) return;
    messageEditMode = 'regenerate';
    messageEditStep = userStep;
    messageEditConversationId = String(conversationId || currentTraceConversationId()).trim();
    messageEditBusy = false;
    const title = $('messageEditTitle');
    if (title) title.textContent = '重新生成回复';
    const input = $('messageEditInput');
    if (input) {
      input.value = messageStepText(userStep);
      input.disabled = false;
      input.readOnly = true;
      input.title = '重新生成会沿用相同的用户消息';
    }
    const restore = $('messageEditRestoreFiles');
    if (restore) {
      restore.checked = false;
      restore.disabled = false;
    }
    setMessageEditNote('将截断这条回复及之后的历史，并用相同的用户消息重新执行。');
    const submit = $('messageEditSubmit');
    if (submit) {
      submit.disabled = false;
      submit.textContent = '重新生成';
    }
    const close = $('messageEditClose');
    if (close && !close.firstChild) close.append(svgIcon('close'));
    modal.hidden = false;
    void modal.offsetWidth;
    syncMessageEditHeight();
    trackOverlayOpen('messageEditModal', closeMessageEdit);
  }

  async function submitMessageEdit() {
    if (messageEditBusy) return;
    const step = messageEditStep;
    const conversationId = messageEditConversationId;
    if (!step || !conversationId) return;
    const regenerating = messageEditMode === 'regenerate';
    const text = String($('messageEditInput')?.value || '').trim();
    if (!text) {
      setMessageEditNote(regenerating ? '缺少原始用户消息，无法重新生成' : '请输入消息内容', true);
      return;
    }
    messageEditBusy = true;
    const submit = $('messageEditSubmit');
    if (submit) {
      submit.disabled = true;
      submit.textContent = regenerating ? '重新生成中…' : '重新发送中…';
    }
    const input = $('messageEditInput');
    if (input) input.disabled = true;
    setMessageEditNote(regenerating ? '正在重新生成…' : '正在重新发送…');
    try {
      await apiJson('api/execution/message/edit', {
        method: 'POST',
        body: {
          conversation: conversationId,
          messageId: step.userMessageId || step.id || '',
          turnId: step.turnId || '',
          text,
          restoreFiles: Boolean($('messageEditRestoreFiles')?.checked)
        }
      });
      messageEditBusy = false;
      if (input) input.disabled = false;
      closeMessageEdit({immediate: true});
      showCenterTip(regenerating ? '已重新生成' : '已重新发送', 'info');
      refreshNow({overview: true, live: true, trace: true});
    } catch (error) {
      messageEditBusy = false;
      if (submit) {
        submit.disabled = false;
        submit.textContent = regenerating ? '重新生成' : '重新发送';
      }
      if (input) input.disabled = false;
      setMessageEditNote(String(error?.message || error), true);
    }
  }

  async function forkFromStep(step, conversationId) {
    if (!step?.turnId || !conversationId) {
      showCenterTip('该消息没有可用的回合，无法创建分支', 'error');
      return;
    }
    showCenterTip('正在创建分支会话…', 'info');
    try {
      const result = await apiJson('api/execution/sessions/fork', {
        method: 'POST',
        body: {
          conversation: conversationId,
          turnId: step.turnId,
          messageId: step.userMessageId || ''
        }
      });
      if (!result?.sessionId) throw new Error('未返回新会话');
      showCenterTip('已创建分支会话', 'info');
      state.follow = false;
      navigateTo(result.sessionId);
      refreshNow({overview: true, live: true, trace: true});
    } catch (error) {
      showCenterTip(String(error?.message || error), 'error');
    }
  }

  function messageGestureTarget(event) {
    const target = event?.target;
    if (!target || typeof target.closest !== 'function') return null;
    if (target.closest('button, a, summary, input, textarea, select, img, video, .cx-user-images, .cx-file-viewer, .cx-modal, .cx-msg-sheet, .cx-attach-sheet')) return null;
    const node = target.closest('[data-step-key]');
    if (!node) return null;
    if (!target.closest('.cx-user-text, .cx-user-head-main, .cx-assistant .cx-md, .cx-round-head')) return null;
    return node;
  }

  function openMessageSheetForNode(node) {
    const step = timelineStepByKey(node?.dataset?.stepKey || '');
    const conversationId = currentTraceConversationId();
    if (!step || !conversationId) return false;
    openMessageSheet(step, conversationId);
    messageClickSuppressUntil = Date.now() + 420;
    return true;
  }

  function setupMessageGestures() {
    const timeline = $('timeline');
    if (!timeline) return;
    timeline.addEventListener('contextmenu', (event) => {
      const node = messageGestureTarget(event);
      if (!node) return;
      if (openMessageSheetForNode(node)) event.preventDefault();
    });
    timeline.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      const node = messageGestureTarget(event);
      if (!node) return;
      clearTimeout(messagePress.timer);
      messagePress = {timer: 0, node, x: event.clientX, y: event.clientY, pointerId: event.pointerId, key: node.dataset.stepKey || ''};
      messagePress.timer = setTimeout(() => {
        messagePress.timer = 0;
        if (!messagePress.node || !messagePress.node.isConnected) return;
        if (openMessageSheetForNode(messagePress.node)) {
          try { window.getSelection?.()?.removeAllRanges?.(); } catch { /* ignore */ }
        }
      }, 520);
    }, {passive: true});
    const cancelPress = (event) => {
      if (!messagePress.timer) return;
      if (event && event.pointerId !== undefined && messagePress.pointerId !== undefined
        && event.pointerId !== messagePress.pointerId) return;
      clearTimeout(messagePress.timer);
      messagePress.timer = 0;
      messagePress.node = null;
    };
    timeline.addEventListener('pointermove', (event) => {
      if (!messagePress.timer) return;
      if (Math.hypot((event.clientX || 0) - messagePress.x, (event.clientY || 0) - messagePress.y) > 10) cancelPress(event);
    }, {passive: true});
    timeline.addEventListener('pointerup', cancelPress, {passive: true});
    timeline.addEventListener('pointercancel', cancelPress, {passive: true});
    timeline.addEventListener('scroll', cancelPress, {passive: true, capture: true});
    timeline.addEventListener('click', (event) => {
      if (Date.now() < messageClickSuppressUntil) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, true);
  }

  function renderUserStep(step, conversationId = '') {
    const card = el('article', 'cx-user');
    const head = el('div', 'cx-user-head');
    const main = el('div', 'cx-user-head-main');
    main.append(el('span', 'cx-user-role', '用户'));
    if (Number.isInteger(step.checkpointIndex) && step.checkpointIndex > 0) {
      const checkpoint = document.createElement('button');
      checkpoint.type = 'button';
      checkpoint.className = 'cx-user-checkpoint';
      checkpoint.title = `检查点 #${step.checkpointIndex} · 点击回溯、编辑或创建分支`;
      checkpoint.append(svgIcon('flag'), el('span', '', `检查点 #${step.checkpointIndex}`));
      checkpoint.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openMessageSheet(step, conversationId || currentTraceConversationId());
      });
      main.append(checkpoint);
    }
    main.append(el('time', 'cx-user-time', clockText(step.at)));
    const text = step.text?.text || '';
    const actions = el('div', 'cx-msg-actions');
    if (text) {
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'cx-msg-action cx-user-copy';
      copy.title = '复制消息';
      copy.setAttribute('aria-label', '复制消息');
      copy.append(svgIcon('copy'), el('span', '', '复制'));
      copy.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        void copyMessageText(text);
      });
      actions.append(copy);
    }
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'cx-msg-action cx-msg-more';
    more.title = '消息操作';
    more.setAttribute('aria-label', '消息操作');
    more.append(svgIcon('more'));
    more.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openMessageSheet(step, conversationId || currentTraceConversationId());
    });
    actions.append(more);
    head.append(main, actions);
    card.append(head);
    const images = Array.isArray(step.images) ? step.images : [];
    if (!text && !images.length) {
      card.append(el('div', 'cx-user-text', '（空输入）'));
      return card;
    }
    if (text) {
      const wrap = el('div', 'cx-user-text');
      // 用户自己输入的内容不做提醒词高亮，只高亮助手正文 / 思考
      appendPlainWithFileRefs(wrap, text, {keywords: false});
      const long = text.length > USER_CLAMP || step.text.truncated;
      if (!long) {
        card.append(wrap);
      } else {
        const isOpen = state.moreOpen.has(step.id);
        if (!isOpen) wrap.classList.add('is-clamped');
        card.append(wrap);
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'cx-more';
        more.textContent = isOpen ? '收起' : `展开全部（${countText(text.length)} 字）`;
        more.addEventListener('click', () => {
          if (state.moreOpen.has(step.id)) {
            state.moreOpen.delete(step.id);
            wrap.classList.add('is-clamped');
            more.textContent = `展开全部（${countText(text.length)} 字）`;
          } else {
            state.moreOpen.add(step.id);
            wrap.classList.remove('is-clamped');
            more.textContent = '收起';
          }
        });
        card.append(more);
        if (step.text.truncated) card.append(el('div', 'cx-inline-note', `输入较长：仅保留前 ${countText(text.length)} 个字符`));
      }
    }
    annotateStepImages(card, step, conversationId);
    return card;
  }

  function renderThought(round, thinking, openKeys) {
    const key = `think:${round.id}`;
    const details = makeFold('cx-thought', key, {open: foldOpen(key, openKeys)});
    const summary = document.createElement('summary');
    const icon = el('span', 'cx-thought-icon');
    icon.append(svgIcon('sparkle'));
    summary.append(icon);
    summary.append(el('span', 'cx-thought-label', '思考'));
    const bits = [];
    const ttft = round.llm?.ttftMs;
    if (Number(ttft) > 0) bits.push(durationText(ttft));
    bits.push(`${countText(round.thinking?.length || thinking.length || 0)} 字`);
    summary.append(el('span', 'cx-thought-meta', bits.join(' · ')));
    details.append(summary);
    const body = el('div', 'cx-thought-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      const paint = (target, bodyText, truncated, totalLength) => {
        target.textContent = '';
        if (!bodyText) {
          target.append(el('div', 'cx-empty-body', '（无思考内容）'));
          return;
        }
        appendPlainWithFileRefs(target, bodyText);
        if (truncated) {
          target.append(el('div', 'cx-inline-note', `思考内容较长：显示前 ${countText(bodyText.length)} / 共 ${countText(totalLength || bodyText.length)} 字符`));
        }
      };
      if (thinking) {
        paint(container, thinking, Boolean(round.thinking?.truncated), Number(round.thinking?.length) || thinking.length);
        return;
      }
      renderWithRoundDetail(container, round, (target, view) => {
        const bodyText = view?.thinking?.text || '';
        paint(target, bodyText, Boolean(view?.thinking?.truncated), Number(view?.thinking?.length) || bodyText.length);
      });
    });
    return details;
  }

  function renderRoundStep(round, openKeys) {
    const wrap = el('article', 'cx-round');
    wrap.dataset.round = round.id;
    const head = el('div', 'cx-round-head');
    head.append(el('span', 'cx-round-index', `第 ${Number(round.index) + 1} 轮`));
    const llm = round.llm;
    if (llm?.model) head.append(el('span', 'cx-model-chip', llm.model));
    const meta = [];
    if (llm) {
      if (llm.inputTokens || llm.outputTokens) meta.push(`↑ ${tokenText(llm.inputTokens)} ↓ ${tokenText(llm.outputTokens)}`);
    }
    // 轮次耗时：优先 llm_calls 的真实计时；缺失时（agent-host 回退 / 异常轮次）用轮次起止时间差估算，
    // 仍没有（updatedAt 与 at 相同或相等）则不显示，避免出现无意义的 0ms。
    const roundDuration = Number(llm?.durationMs) > 0
      ? Number(llm.durationMs)
      : (Number(round.updatedAt) > Number(round.at) ? Number(round.updatedAt) - Number(round.at) : 0);
    if (roundDuration > 0) meta.unshift(`耗时 ${durationText(roundDuration)}`);
    if (meta.length) head.append(el('span', '', meta.join(' · ')));
    const failed = llm?.status === 'error' || llm?.status === 'cancelled';
    if (round.status === 'pending' || failed) {
      const chip = el('span', 'cx-round-status', round.status === 'pending' ? '等待工具结果' : '模型错误');
      chip.dataset.state = round.status === 'pending' ? 'waiting' : 'error';
      head.append(chip);
    }
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'cx-msg-action cx-round-more';
    more.title = '消息操作';
    more.setAttribute('aria-label', '消息操作');
    more.append(svgIcon('more'));
    more.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openMessageSheet(round, currentTraceConversationId());
    });
    head.append(more);
    wrap.append(head);
    if (llm?.error) wrap.append(el('div', 'cx-round-error', `模型调用错误：${llm.error}`));

    const thinking = round.thinking?.text || '';
    const hasThinking = Boolean(thinking) || Boolean(round.thinking?.deferred) || Number(round.thinking?.length) > 0;
    if (hasThinking) wrap.append(renderThought(round, thinking, openKeys));

    const text = round.text?.text || '';
    if (text) {
      const box = el('div', 'cx-assistant');
      const md = el('div', 'cx-md');
      md.append(renderMarkdown(text));
      box.append(md);
      if (round.text.truncated) box.append(el('div', 'cx-inline-note', `正文较长：显示前 ${countText(text.length)} / 共 ${countText(round.text.length)} 字符`));
      wrap.append(box);
    }

    for (const call of round.calls || []) wrap.append(renderToolCall(round, call, openKeys));
    if (!hasThinking && !text && !(round.calls || []).length) wrap.append(el('div', 'cx-inline-note', '本轮没有思考、正文或工具调用。'));
    return wrap;
  }

  // ---------- render: tool cards (Cursor style) ----------
  // 文件操作类型标识：新增（绿色）/ 编辑（蓝色）/ 读取（灰色）/ 删除（红色）
  const FILE_OP_LABELS = {create: '新增', edit: '编辑', read: '读取', delete: '删除'};

  function fileSummary({path, stats = [], meta, metaState = '', actions = [], op = ''}) {
    const summary = document.createElement('summary');
    const {name, dir, full} = splitPath(path);
    summary.title = full;
    if (op) {
      const tag = el('span', 'cx-file-op', FILE_OP_LABELS[op] || op);
      tag.dataset.op = op;
      summary.append(tag);
      summary.dataset.fileOp = op;
    }
    summary.append(fileBadge(path), el('span', 'cx-file-name', name), el('span', 'cx-file-path', dir));
    for (const stat of stats) summary.append(el('span', `cx-file-stat ${stat.cls || ''}`.trim(), stat.text));
    if (meta) {
      const node = el('span', 'cx-card-meta', meta);
      if (metaState) node.dataset.state = metaState;
      summary.append(node);
    }
    const bar = actionBar(actions);
    if (bar) summary.append(bar);
    const chev = el('span', 'cx-chevron');
    chev.append(svgIcon('chevron'));
    summary.append(chev);
    return summary;
  }

  function pathExtension(path) {
    return (/\.([A-Za-z0-9]+)$/.exec(String(path || ''))?.[1] || '').toLowerCase();
  }

  function isMarkdownPath(path) {
    // .mdc 是 Cursor 规则文件（YAML frontmatter + Markdown 正文），同样按 Markdown 预览
    return ['md', 'markdown', 'mdx', 'mdc'].includes(pathExtension(path));
  }

  function isSvgPath(path) {
    return pathExtension(path) === 'svg';
  }

  // SVG 在文件查看器里渲染成图片：文本过大时不生成 data URL，避免卡顿
  const SVG_IMAGE_MAX_CHARS = 640 * 1024;

  function svgImageText(view) {
    if (!isSvgPath(view.path)) return '';
    const text = view.sourceText !== null ? view.sourceText : String(view.diff?.afterText || '');
    if (!text || text.length > SVG_IMAGE_MAX_CHARS) return '';
    return /<svg[\s>]/i.test(text) ? text : '';
  }

  function svgDataUrl(text) {
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(String(text || ''))}`;
  }

  function lcsDiffRows(oldLines, newLines, oldOffset = 0, newOffset = 0) {
    const n = oldLines.length;
    const m = newLines.length;
    if (!n) return newLines.map((text, j) => ({type: 'add', text, oldNum: null, newNum: newOffset + j + 1, oldIndex: null, newIndex: newOffset + j}));
    if (!m) return oldLines.map((text, i) => ({type: 'del', text, oldNum: oldOffset + i + 1, newNum: null, oldIndex: oldOffset + i, newIndex: null}));
    const table = Array.from({length: n + 1}, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        table[i][j] = oldLines[i] === newLines[j]
          ? table[i + 1][j + 1] + 1
          : Math.max(table[i + 1][j], table[i][j + 1]);
      }
    }
    const rows = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (oldLines[i] === newLines[j]) {
        rows.push({type: 'same', text: oldLines[i], oldNum: oldOffset + i + 1, newNum: newOffset + j + 1, oldIndex: oldOffset + i, newIndex: newOffset + j});
        i += 1;
        j += 1;
      } else if (table[i + 1][j] >= table[i][j + 1]) {
        rows.push({type: 'del', text: oldLines[i], oldNum: oldOffset + i + 1, newNum: null, oldIndex: oldOffset + i, newIndex: null});
        i += 1;
      } else {
        rows.push({type: 'add', text: newLines[j], oldNum: null, newNum: newOffset + j + 1, oldIndex: null, newIndex: newOffset + j});
        j += 1;
      }
    }
    while (i < n) {
      rows.push({type: 'del', text: oldLines[i], oldNum: oldOffset + i + 1, newNum: null, oldIndex: oldOffset + i, newIndex: null});
      i += 1;
    }
    while (j < m) {
      rows.push({type: 'add', text: newLines[j], oldNum: null, newNum: newOffset + j + 1, oldIndex: null, newIndex: newOffset + j});
      j += 1;
    }
    return rows;
  }

  function computeLineDiffRows(oldText, newText) {
    const oldLines = splitLines(oldText);
    const newLines = splitLines(newText);
    let prefix = 0;
    while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
    let suffix = 0;
    while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix
      && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) suffix += 1;
    const rows = [];
    for (let i = 0; i < prefix; i += 1) {
      rows.push({type: 'same', text: oldLines[i], oldNum: i + 1, newNum: i + 1, oldIndex: i, newIndex: i});
    }
    const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
    const newMid = newLines.slice(prefix, newLines.length - suffix);
    if (oldMid.length * newMid.length <= 2000000) {
      rows.push(...lcsDiffRows(oldMid, newMid, prefix, prefix));
    } else {
      for (let i = 0; i < oldMid.length; i += 1) {
        rows.push({type: 'del', text: oldMid[i], oldNum: prefix + i + 1, newNum: null, oldIndex: prefix + i, newIndex: null});
      }
      for (let j = 0; j < newMid.length; j += 1) {
        rows.push({type: 'add', text: newMid[j], oldNum: null, newNum: prefix + j + 1, oldIndex: null, newIndex: prefix + j});
      }
    }
    for (let i = 0; i < suffix; i += 1) {
      const oldIndex = oldLines.length - suffix + i;
      const newIndex = newLines.length - suffix + i;
      rows.push({type: 'same', text: oldLines[oldIndex], oldNum: oldIndex + 1, newNum: newIndex + 1, oldIndex, newIndex});
    }
    return rows;
  }

  function diffStats(rows) {
    let added = 0;
    let removed = 0;
    for (const row of rows || []) {
      if (row.type === 'add') added += 1;
      else if (row.type === 'del') removed += 1;
    }
    return {added, removed};
  }

  function applyStringReplacement(text, oldText, newText, replaceAll) {
    if (!oldText) return null;
    const index = text.indexOf(oldText);
    if (index < 0) return null;
    if (replaceAll) return text.split(oldText).join(newText);
    return text.slice(0, index) + newText + text.slice(index + oldText.length);
  }

  function buildFileChanges(trace) {
    const changes = new Map();
    const snapshots = new Map();
    for (const step of trace?.steps || []) {
      if (step.kind !== 'round') continue;
      for (const call of step.calls || []) {
        const key = callKey(step, call);
        const fields = fieldsOf(call);
        const path = String(fields.path || '').trim();
        if (!path) continue;
        const success = !callIsPending(call) && !callIsError(call);
        if (call.name === 'Read') {
          if (success && !fields.offset && !fields.limit && !call.result?.truncated) {
            snapshots.set(path, {text: call.result?.text || '', truncated: false});
          }
          continue;
        }
        if (call.name === 'Write') {
          const after = fields.contents?.text || '';
          const afterTruncated = Boolean(fields.contents?.truncated);
          const snapshot = snapshots.get(path);
          const knownBefore = Boolean(snapshot && !snapshot.truncated);
          changes.set(key, {
            kind: 'Write', path, knownBefore,
            before: knownBefore ? snapshot.text : '',
            after,
            oldText: '', newText: '',
            replaceAll: false,
            beforeTruncated: false,
            afterTruncated
          });
          if (success && !afterTruncated) snapshots.set(path, {text: after, truncated: false});
          continue;
        }
        if (call.name === 'StrReplace') {
          const oldText = fields.oldString?.text || '';
          const newText = fields.newString?.text || '';
          const replaceAll = Boolean(fields.replaceAll);
          const snapshot = snapshots.get(path);
          const knownBefore = Boolean(snapshot && !snapshot.truncated);
          const beforeFull = knownBefore ? snapshot.text : null;
          const afterFull = beforeFull !== null ? applyStringReplacement(beforeFull, oldText, newText, replaceAll) : null;
          changes.set(key, {
            kind: 'StrReplace', path, knownBefore,
            before: beforeFull, after: afterFull,
            oldText, newText, replaceAll,
            beforeTruncated: Boolean(fields.oldString?.truncated || fields.newString?.truncated),
            afterTruncated: false
          });
          if (success && afterFull !== null && !fields.oldString?.truncated && !fields.newString?.truncated) {
            snapshots.set(path, {text: afterFull, truncated: false});
          }
          continue;
        }
        if (call.name === 'Delete') {
          const snapshot = snapshots.get(path);
          changes.set(key, {
            kind: 'Delete', path, knownBefore: Boolean(snapshot),
            before: snapshot?.text || '', after: '',
            oldText: '', newText: '', replaceAll: false,
            beforeTruncated: false, afterTruncated: false
          });
          if (success) snapshots.delete(path);
        }
      }
    }
    return changes;
  }

  function refreshFoldBody(details) {
    if (!details || !details.open) return;
    const body = details.querySelector('[data-body]');
    const builder = state.folds.get(details.dataset.fold);
    if (!body || !builder) return;
    body.textContent = '';
    builder(body);
  }

  const CODE_KEYWORDS = {
    php: 'abstract|and|array|as|break|callable|case|catch|class|clone|const|continue|declare|default|do|echo|else|elseif|empty|enum|extends|final|finally|fn|for|foreach|function|global|goto|if|implements|include|include_once|instanceof|insteadof|interface|isset|list|match|namespace|new|or|print|private|protected|public|readonly|require|require_once|return|static|switch|throw|trait|try|unset|use|var|while|xor|yield|true|false|null|int|float|string|bool|void|mixed|self|parent|this',
    js: 'async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|export|extends|finally|for|from|function|get|if|import|in|instanceof|let|new|of|return|set|static|super|switch|this|throw|try|typeof|var|void|while|with|yield|true|false|null|undefined',
    json: 'true|false|null',
    sql: 'SELECT|FROM|WHERE|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|ALTER|DROP|TABLE|INDEX|PRIMARY|KEY|FOREIGN|REFERENCES|JOIN|LEFT|RIGHT|INNER|OUTER|ON|AND|OR|NOT|NULL|IS|IN|LIKE|BETWEEN|ORDER|BY|GROUP|HAVING|LIMIT|OFFSET|AS|DISTINCT|UNION|ALL|CASE|WHEN|THEN|ELSE|END|DEFAULT|CONSTRAINT|UNIQUE|ENGINE|CHARSET|AUTO_INCREMENT|COMMENT|USE|DATABASE|SHOW|DESCRIBE|EXISTS',
    py: 'and|as|assert|async|await|break|class|continue|def|elif|else|except|False|finally|for|from|global|if|import|in|is|lambda|None|nonlocal|not|or|pass|raise|return|True|try|while|with|yield',
    sh: 'if|then|else|elif|fi|for|in|do|done|while|until|case|esac|function|export|local|return|exit|echo|set|unset|readonly|declare|source|eval|exec|shift|trap',
    c: 'auto|bool|break|case|catch|char|class|const|constexpr|continue|default|delete|do|double|else|enum|explicit|export|extern|false|final|float|for|friend|func|go|goto|if|impl|import|inline|int|interface|let|long|map|match|mod|mut|namespace|new|null|nullptr|operator|override|package|private|protected|pub|public|range|register|return|select|self|short|signed|sizeof|static|struct|switch|template|this|throw|trait|true|try|type|typedef|typename|union|unsigned|use|using|var|virtual|void|volatile|where|while'
  };
  const CODE_PATTERN_CACHE = new Map();

  function codePattern(ext) {
    if (CODE_PATTERN_CACHE.has(ext)) return CODE_PATTERN_CACHE.get(ext);
    let entries = null;
    const make = (list, flags = '') => {
      const kinds = list.map((item) => item.kind);
      const regex = new RegExp(list.map((item) => `(${item.source})`).join('|'), `${flags}g`);
      return {regex, kinds};
    };
    if (ext === 'php') {
      entries = make([
        {kind: 'comment', source: '\\/\\*[\\s\\S]*?\\*\\/'},
        {kind: 'comment', source: '(?://|#(?!\\[))[^\\n]*'},
        {kind: 'string', source: "'(?:\\\\.|[^'\\\\])*'"},
        {kind: 'string', source: '"(?:\\\\.|[^"\\\\])*"'},
        {kind: 'variable', source: '\\$[A-Za-z_]\\w*'},
        {kind: 'number', source: '\\b(?:0x[0-9A-Fa-f]+|\\d+(?:\\.\\d+)?)\\b'},
        {kind: 'keyword', source: `\\b(?:${CODE_KEYWORDS.php})\\b`}
      ], 'i');
    } else if (['js', 'ts', 'jsx', 'tsx', 'mjs', 'cjs'].includes(ext)) {
      entries = make([
        {kind: 'comment', source: '\\/\\*[\\s\\S]*?\\*\\/'},
        {kind: 'comment', source: '//[^\\n]*'},
        {kind: 'string', source: "'(?:\\\\.|[^'\\\\])*'"},
        {kind: 'string', source: '"(?:\\\\.|[^"\\\\])*"'},
        {kind: 'string', source: '`(?:\\\\.|[^`\\\\])*`'},
        {kind: 'number', source: '\\b(?:0x[0-9A-Fa-f]+|\\d+(?:\\.\\d+)?)\\b'},
        {kind: 'keyword', source: `\\b(?:${CODE_KEYWORDS.js})\\b`}
      ]);
    } else if (ext === 'json') {
      entries = make([
        {kind: 'string', source: '"(?:\\\\.|[^"\\\\])*"'},
        {kind: 'number', source: '-?\\b\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?\\b'},
        {kind: 'keyword', source: `\\b(?:${CODE_KEYWORDS.json})\\b`}
      ]);
    } else if (ext === 'sql') {
      entries = make([
        {kind: 'comment', source: '\\/\\*[\\s\\S]*?\\*\\/'},
        {kind: 'comment', source: '--[^\\n]*'},
        {kind: 'string', source: "'(?:''|[^'])*'"},
        {kind: 'string', source: '"(?:""|[^"])*"'},
        {kind: 'number', source: '\\b\\d+(?:\\.\\d+)?\\b'},
        {kind: 'keyword', source: `\\b(?:${CODE_KEYWORDS.sql})\\b`}
      ], 'i');
    } else if (ext === 'py') {
      entries = make([
        {kind: 'comment', source: '#[^\\n]*'},
        {kind: 'string', source: "'''[\\s\\S]*?'''"},
        {kind: 'string', source: '"""[\\s\\S]*?"""'},
        {kind: 'string', source: "'(?:\\\\.|[^'\\\\])*'"},
        {kind: 'string', source: '"(?:\\\\.|[^"\\\\])*"'},
        {kind: 'number', source: '\\b\\d+(?:\\.\\d+)?\\b'},
        {kind: 'keyword', source: `\\b(?:${CODE_KEYWORDS.py})\\b`}
      ]);
    } else if (['sh', 'bash', 'zsh'].includes(ext)) {
      entries = make([
        {kind: 'comment', source: '#[^\\n]*'},
        {kind: 'string', source: "'(?:\\\\.|[^'\\\\])*'"},
        {kind: 'string', source: '"(?:\\\\.|[^"\\\\])*"'},
        {kind: 'variable', source: '\\$\\{?[A-Za-z_]\\w*\\}?|\\$\\d+'},
        {kind: 'flag', source: '(?:^|\\s)--?[A-Za-z0-9][\\w-]*'},
        {kind: 'punct', source: '&&|\\|\\||[|;<>]'},
        {kind: 'number', source: '\\b\\d+\\b'},
        {kind: 'keyword', source: `\\b(?:${CODE_KEYWORDS.sh})\\b`}
      ]);
    } else if (ext === 'terminal') {
      entries = make([
        {kind: 'error', source: '\\b(?:ERROR|Error|error|FAILED|Failed|failed|FATAL|Fatal|fatal|Exception|exception|DENIED|Denied|denied|BLOCKED|Blocked|blocked|not found|NOT FOUND)\\b'},
        {kind: 'ok', source: '\\b(?:PASSED|Passed|passed|SUCCESS|Success|success|OK|ok|DONE|Done|done)\\b'},
        {kind: 'warn', source: '\\b(?:WARN|Warn|warn|WARNING|Warning|warning|DEPRECATED|Deprecated|deprecated)\\b'},
        {kind: 'string', source: "'(?:\\\\.|[^'\\\\\\n])*'"},
        {kind: 'string', source: '"(?:\\\\.|[^"\\\\\\n])*"'},
        {kind: 'path', source: '(?:\\.{0,2}\\/)?(?:[\\w.@+-]+\\/)+[\\w.@+-]*|\\b[\\w.-]+\\.(?:php|md|js|ts|json|vue|sql|log|txt|yml|yaml|css|html|sh)\\b'},
        {kind: 'attr', source: '\\b[A-Za-z_][\\w.-]*(?==)'},
        {kind: 'number', source: '\\b\\d+(?:\\.\\d+)?(?:%|ms|s|KB|MB|GB|k|M)?\\b'}
      ]);
    } else if (['html', 'xml', 'vue', 'svelte'].includes(ext)) {
      entries = make([
        {kind: 'comment', source: '<!--[\\s\\S]*?-->'},
        {kind: 'tag', source: '<\\/?[A-Za-z][\\w:-]*|\\/?>'},
        {kind: 'attr', source: '[A-Za-z_][\\w:-]*(?=\\s*=)'},
        {kind: 'string', source: "'(?:\\\\.|[^'\\\\])*'"},
        {kind: 'string', source: '"(?:\\\\.|[^"\\\\])*"'},
        {kind: 'number', source: '\\b\\d+(?:\\.\\d+)?\\b'}
      ]);
    } else if (['css', 'scss', 'less'].includes(ext)) {
      entries = make([
        {kind: 'comment', source: '\\/\\*[\\s\\S]*?\\*\\/'},
        {kind: 'comment', source: '//[^\\n]*'},
        {kind: 'string', source: "'(?:\\\\.|[^'\\\\])*'"},
        {kind: 'string', source: '"(?:\\\\.|[^"\\\\])*"'},
        {kind: 'keyword', source: '@[\\w-]+|!important'},
        {kind: 'attr', source: '[A-Za-z-]+(?=\\s*:)'},
        {kind: 'number', source: '#[0-9A-Fa-f]{3,8}|\\b\\d+(?:\\.\\d+)?(?:px|em|rem|%|vh|vw|vmin|vmax|deg|s|ms)?\\b'}
      ]);
    } else if (['yml', 'yaml', 'toml'].includes(ext)) {
      entries = make([
        {kind: 'comment', source: '#[^\\n]*'},
        {kind: 'string', source: "'(?:''|[^'])*'"},
        {kind: 'string', source: '"(?:\\\\.|[^"\\\\])*"'},
        {kind: 'attr', source: '[A-Za-z_][\\w.-]*(?=\\s*[:=])'},
        {kind: 'number', source: '\\b\\d+(?:\\.\\d+)?\\b'},
        {kind: 'keyword', source: '\\b(?:true|false|null)\\b'}
      ]);
    } else if (ext && !['md', 'markdown', 'mdx', 'mdc', 'txt'].includes(ext)) {
      entries = make([
        {kind: 'comment', source: '\\/\\*[\\s\\S]*?\\*\\/'},
        {kind: 'comment', source: '//[^\\n]*'},
        {kind: 'string', source: "'(?:\\\\.|[^'\\\\])*'"},
        {kind: 'string', source: '"(?:\\\\.|[^"\\\\])*"'},
        {kind: 'number', source: '\\b(?:0x[0-9A-Fa-f]+|\\d+(?:\\.\\d+)?)\\b'},
        {kind: 'keyword', source: `\\b(?:${CODE_KEYWORDS.c})\\b`}
      ]);
    }
    CODE_PATTERN_CACHE.set(ext, entries);
    return entries;
  }

  function scanCodeTokens(text, ext) {
    const source = String(text ?? '').replace(/\r\n?/g, '\n');
    const pattern = codePattern(String(ext || '').toLowerCase());
    const tokens = [];
    if (!pattern) {
      if (source) tokens.push({kind: 'plain', text: source});
      return tokens;
    }
    let last = 0;
    for (const match of source.matchAll(pattern.regex)) {
      if (match.index > last) tokens.push({kind: 'plain', text: source.slice(last, match.index)});
      let kind = 'plain';
      for (let i = 0; i < pattern.kinds.length; i += 1) {
        if (match[i + 1] !== undefined) { kind = pattern.kinds[i]; break; }
      }
      tokens.push({kind, text: match[0]});
      last = match.index + match[0].length;
    }
    if (last < source.length) tokens.push({kind: 'plain', text: source.slice(last)});
    return tokens;
  }

  function tokenizeCode(text, ext) {
    const source = String(text ?? '').replace(/\r\n?/g, '\n');
    const tokens = scanCodeTokens(source, ext);
    const lines = [[]];
    for (const token of tokens) {
      const chunks = token.text.split('\n');
      chunks.forEach((chunk, index) => {
        if (index > 0) lines.push([]);
        if (chunk) lines[lines.length - 1].push({kind: token.kind, text: chunk});
      });
    }
    if (lines.length > 1 && lines[lines.length - 1].length === 0 && source.endsWith('\n')) lines.pop();
    return lines;
  }

  function appendTerminalTokens(container, text, mode = 'output') {
    const tokens = scanCodeTokens(text, mode === 'command' ? 'sh' : 'terminal');
    appendTokenSpans(container, tokens);
  }

  function appendTerminalOutput(container, text, {className = 'cx-pre', error = false} = {}) {
    const pre = el('pre', `${className} cx-terminal-pre${error ? ' is-error' : ''}`);
    appendTerminalTokens(pre, text, 'output');
    container.append(pre);
  }

  function appendTokenSpans(container, tokens) {
    for (const token of tokens || []) {
      if (!token.text) continue;
      if (token.kind && token.kind !== 'plain') container.append(el('span', `cx-tok-${token.kind}`, token.text));
      else container.append(document.createTextNode(token.text));
    }
  }

  function appendHighlightedCode(container, text, ext, {lineStart = 1, focusLine = 0} = {}) {
    const lines = tokenizeCode(text, ext);
    const box = el('div', 'cx-code-body');
    const start = Number(lineStart) > 0 ? Number(lineStart) : 1;
    const focus = Number(focusLine) > 0 ? Number(focusLine) : 0;
    const count = Math.max(lines.length, text ? 1 : 0);
    for (let i = 0; i < count; i += 1) {
      const row = el('div', 'cx-code-line');
      if (focus && start + i === focus) row.classList.add('is-focus');
      row.append(el('span', 'cx-code-num', String(start + i)));
      const code = el('span', 'cx-code-text');
      appendTokenSpans(code, lines[i] || []);
      row.append(code);
      box.append(row);
    }
    container.append(box);
  }

  function appendDiffRows(container, rows, {cap = Infinity, onlyChanges = true, highlight = false, beforeTokens = null, afterTokens = null} = {}) {
    const selected = onlyChanges ? rows.filter((row) => row.type !== 'same') : rows;
    const shown = Number.isFinite(cap) ? Math.min(selected.length, cap) : selected.length;
    for (let i = 0; i < shown; i += 1) {
      const row = selected[i];
      const sign = row.type === 'add' ? '+' : row.type === 'del' ? '-' : ' ';
      const node = el('div', `cx-diff-row ${row.type === 'add' ? 'add' : row.type === 'del' ? 'del' : 'same'}`);
      node.append(el('span', 'cx-diff-sign', sign));
      node.append(el('span', 'cx-diff-num', String(row.type === 'del' ? (row.oldNum ?? '') : (row.newNum ?? ''))));
      const code = el('span', 'cx-diff-code');
      if (highlight) {
        let tokens = null;
        if (row.type === 'del' && row.oldIndex !== null && row.oldIndex !== undefined && beforeTokens) tokens = beforeTokens[row.oldIndex];
        else if (row.type === 'add' && row.newIndex !== null && row.newIndex !== undefined && afterTokens) tokens = afterTokens[row.newIndex];
        else if (row.type === 'same') {
          tokens = (afterTokens && row.newIndex !== null && row.newIndex !== undefined ? afterTokens[row.newIndex] : null)
            || (beforeTokens && row.oldIndex !== null && row.oldIndex !== undefined ? beforeTokens[row.oldIndex] : null);
        }
        if (tokens && tokens.length) appendTokenSpans(code, tokens);
        else code.textContent = row.text;
      } else {
        code.textContent = row.text;
      }
      node.append(code);
      container.append(node);
    }
    return selected.length > shown ? selected.length : 0;
  }

  function viewerDiff(beforeText, afterText, path, note = '') {
    const ext = pathExtension(path);
    const highlight = !isMarkdownPath(path) && Boolean(ext);
    return {
      rows: computeLineDiffRows(beforeText, afterText),
      highlight,
      beforeTokens: highlight ? tokenizeCode(beforeText, ext) : null,
      afterTokens: highlight ? tokenizeCode(afterText, ext) : null,
      afterText: String(afterText || ''),
      note
    };
  }

  function closeFileViewer() {
    const viewer = $('fileViewer');
    if (!viewer || viewer.hidden) return;
    viewer.hidden = true;
    document.body.classList.remove('cx-file-viewer-open');
    const body = $('fileViewerBody');
    if (body) body.textContent = '';
    state.fileViewer = null;
    trackOverlayClosed('fileViewer');
  }

  function appendViewerTabs(container, view, onChange) {
    container.textContent = '';
    container.hidden = view.modes.length <= 1;
    for (const mode of view.modes) {
      const button = el('button', 'cx-file-viewer-tab', mode.label);
      button.type = 'button';
      button.dataset.active = mode.id === view.mode ? '1' : '0';
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-selected', mode.id === view.mode ? 'true' : 'false');
      button.addEventListener('click', () => {
        view.mode = mode.id;
        if (typeof onChange === 'function') onChange();
      });
      container.append(button);
    }
  }

  // 全屏查看器与工作区右列内嵌预览共用的正文渲染（body/foot 由调用方提供）
  function renderViewerBody(body, foot, view) {
    if (!body) return;
    const {name} = splitPath(view.path);
    body.textContent = '';
    body.classList.toggle('is-md', view.mode === 'preview');
    body.classList.toggle('is-terminal', view.mode === 'terminal');
    body.classList.toggle('is-image', view.mode === 'image');
    if (foot) foot.textContent = '';
    if (view.loading) {
      body.append(el('div', 'cx-empty-body', '正在读取文件…'));
      return;
    }
    if (view.errorText) {
      body.append(el('div', 'cx-empty-body cx-file-viewer-error', view.errorText));
      return;
    }
    if (view.mode === 'image') {
      const url = svgDataUrl(view.image?.svgText || '');
      const wrap = el('div', 'cx-svg-preview');
      const img = document.createElement('img');
      img.className = 'cx-svg-preview-img';
      img.alt = name || 'SVG 图片';
      img.draggable = false;
      img.src = url;
      img.addEventListener('error', () => {
        wrap.textContent = '';
        wrap.append(el('div', 'cx-empty-body cx-file-viewer-error', '图片渲染失败，可切换到变更或代码视图查看源码'));
      });
      img.addEventListener('click', () => {
        if (!img.naturalWidth && !img.naturalHeight) return;
        openImageViewer({items: [{url, name: name || 'image.svg', label: 'SVG 预览', mimeType: ''}], index: 0});
      });
      wrap.append(img);
      body.append(wrap);
      if (foot) foot.append(el('span', '', '点击图片可全屏缩放'));
    } else if (view.mode === 'terminal') {
      const term = el('div', 'cx-terminal');
      const cmd = el('div', 'cx-terminal-cmd');
      cmd.append(el('span', 'cx-terminal-prompt', '$'));
      const cmdText = el('span', 'cx-terminal-command-text');
      appendTerminalTokens(cmdText, view.terminal.command || '', 'command');
      cmd.append(cmdText);
      term.append(cmd);
      const output = el('pre', `cx-terminal-output${view.terminal.error ? ' is-error' : ''}`);
      if (view.terminal.output) appendTerminalTokens(output, view.terminal.output, 'output');
      else output.textContent = '（无输出）';
      term.append(output);
      body.append(term);
      if (foot && view.terminal.note) foot.append(el('span', '', view.terminal.note));
    } else if (view.mode === 'preview') {
      const md = el('div', 'cx-md');
      md.append(renderMarkdown(view.sourceText || ''));
      body.append(md);
      if (foot && view.sourceNote) foot.append(el('span', '', view.sourceNote));
    } else if (view.mode === 'source') {
      if (view.sourceText === null) body.append(el('div', 'cx-empty-body', '（无源码）'));
      else {
        appendHighlightedCode(body, view.sourceText, pathExtension(view.path), {lineStart: view.lineStart, focusLine: view.focusLine});
        if (view.focusLine) {
          requestAnimationFrame(() => {
            const row = body.querySelector('.cx-code-line.is-focus');
            if (!row) return;
            const rect = row.getBoundingClientRect();
            const box = body.getBoundingClientRect();
            body.scrollTop += toLayoutPx(rect.top - box.top - Math.max(0, (box.height - rect.height) / 2));
          });
        }
      }
      if (foot && view.sourceNote) foot.append(el('span', '', view.sourceNote));
    } else if (view.mode === 'diff') {
      const rows = view.diff?.rows || [];
      let hiddenRows = 0;
      if (rows.length) {
        const box = el('div', 'cx-diff');
        hiddenRows = appendDiffRows(box, rows, {
          onlyChanges: false,
          cap: view.rowCap || Infinity,
          highlight: Boolean(view.diff?.highlight),
          beforeTokens: view.diff?.beforeTokens || null,
          afterTokens: view.diff?.afterTokens || null
        });
        body.append(box);
      } else {
        body.append(el('div', 'cx-empty-body', '（无内容变化）'));
      }
      if (foot) {
        const stats = diffStats(rows);
        const note = [
          `+${countText(stats.added)} -${countText(stats.removed)}`,
          view.diff?.note,
          hiddenRows ? `仅显示前 ${countText(view.rowCap)} 行（共 ${countText(rows.length)} 行）` : ''
        ].filter(Boolean).join(' · ');
        foot.append(el('span', '', note));
      }
    }
  }

  function renderFileViewer() {
    const view = state.fileViewer;
    if (!view) return;
    const {name, dir} = splitPath(view.path);
    const ext = view.terminal ? 'terminal' : (pathExtension(view.path) || 'file');
    const badge = $('fileViewerBadge');
    if (badge) {
      badge.textContent = view.badge ? view.badge.slice(0, 4).toUpperCase() : ext.slice(0, 4).toUpperCase();
      badge.dataset.ext = ext;
    }
    const title = $('fileViewerTitle');
    if (title) title.textContent = view.title || name || '文件';
    const meta = $('fileViewerMeta');
    if (meta) meta.textContent = [view.terminal ? '' : dir, view.meta].filter(Boolean).join(' · ');
    const tabs = $('fileViewerTabs');
    if (tabs) appendViewerTabs(tabs, view, renderFileViewer);
    const body = $('fileViewerBody');
    if (!body) return;
    const foot = $('fileViewerFoot');
    renderViewerBody(body, foot, view);
    if (foot) foot.append(el('span', '', 'Esc 关闭'));
  }

  // 由 options 构造查看器数据模型（全屏 openFileViewer 与工作区右列内嵌预览共用）
  function buildViewerModel(options) {
    const view = {
      path: String(options.path || ''),
      title: String(options.title || ''),
      badge: String(options.badge || ''),
      meta: String(options.meta || ''),
      loading: Boolean(options.loading),
      errorText: String(options.errorText || ''),
      markdown: Boolean(options.markdown),
      sourceText: options.sourceText === undefined ? null : options.sourceText,
      sourceNote: String(options.sourceNote || ''),
      lineStart: Number(options.lineStart) > 0 ? Number(options.lineStart) : 1,
      focusLine: Number(options.focusLine) > 0 ? Number(options.focusLine) : 0,
      diff: options.diff || null,
      rowCap: Number(options.rowCap) > 0 ? Number(options.rowCap) : 0,
      terminal: options.terminal || null,
      image: null,
      modes: [],
      mode: ''
    };
    if (!view.loading && !view.errorText) {
      const svgText = svgImageText(view);
      if (svgText) view.image = {svgText};
    }
    if (view.image) view.modes.push({id: 'image', label: '图片'});
    if (view.terminal) view.modes.push({id: 'terminal', label: '终端'});
    if (view.diff) view.modes.push({id: 'diff', label: '变更'});
    if (view.markdown && view.sourceText !== null) view.modes.push({id: 'preview', label: '预览'});
    if (view.sourceText !== null) view.modes.push({id: 'source', label: view.markdown ? '源码' : '代码'});
    if (!view.loading && !view.errorText && !view.modes.length) return null;
    const preferred = view.image ? 'image' : options.defaultMode;
    view.mode = view.modes.some((mode) => mode.id === preferred)
      ? preferred
      : (view.modes[0]?.id || '');
    return view;
  }

  function openFileViewer(options) {
    const viewer = $('fileViewer');
    if (!viewer) return 0;
    const view = buildViewerModel(options);
    if (!view) return 0;
    view.seq = ++viewerSeq;
    state.fileViewer = view;
    renderFileViewer();
    viewer.hidden = false;
    document.body.classList.add('cx-file-viewer-open');
    trackOverlayOpen('fileViewer', closeFileViewer);
    return view.seq;
  }

  function knownFileRefPath(filePath) {
    if (/[\\/]/.test(filePath)) return '';
    const wanted = filePath.toLowerCase();
    const matches = new Set();
    for (const step of state.data?.trace?.steps || []) {
      if (step.kind !== 'round') continue;
      for (const call of step.calls || []) {
        const candidate = String(fieldsOf(call).path || '').trim();
        if (!candidate) continue;
        const name = candidate.split(/[\\/]/).pop() || '';
        if (name.toLowerCase() === wanted) matches.add(candidate);
        if (matches.size > 1) return '';
      }
    }
    return matches.size === 1 ? [...matches][0] : '';
  }

  async function fetchFilePreview(conversation, filePath) {
    const params = new URLSearchParams({conversation, path: filePath});
    const response = await apiFetch(`api/execution/file?${params.toString()}`, {
      headers: authHeaders()
    });
    let data = null;
    try { data = await response.json(); } catch { /* handled below */ }
    if (response.status === 401) noteAccessRequired();
    return {response, data};
  }

  async function openFileRef(info) {
    if (!info?.path) return;
    const nav = state.data?.trace?.navigation;
    const conversation = nav?.parent?.conversationId
      || state.data?.selected
      || state.data?.trace?.conversation?.id
      || '';
    const {name} = splitPath(info.path);
    const seq = openFileViewer({
      path: info.path,
      title: name,
      meta: info.line ? `读取中… · 第 ${info.line} 行` : '读取中…',
      loading: true
    });
    if (!seq) return;
    try {
      let result = await fetchFilePreview(conversation, info.path);
      if (!result.response.ok && result.response.status === 404) {
        const known = knownFileRefPath(info.path);
        if (known && known !== info.path) result = await fetchFilePreview(conversation, known);
      }
      const {response, data} = result;
      if (!response.ok || !data || data.ok === false) throw new Error(data?.error || `HTTP ${response.status}`);
      if (!state.fileViewer || state.fileViewer.seq !== seq) return;
      const filePath = String(data.path || info.path);
      const markdown = isMarkdownPath(filePath);
      const lineCount = Math.max(0, Number(data.lines) || 0);
      const range = info.line ? `第 ${info.line}${info.lineEnd && info.lineEnd !== info.line ? `-${info.lineEnd}` : ''} 行` : '';
      const meta = [range, `${countText(lineCount)} 行`, data.truncated ? '已截断' : ''].filter(Boolean).join(' · ');
      openFileViewer({
        path: filePath,
        title: splitPath(filePath).name,
        meta,
        markdown,
        sourceText: String(data.text ?? ''),
        sourceNote: data.truncated
          ? `文件较大：仅显示前 ${countText(String(data.text ?? '').length)} 字符（共 ${countText(Number(data.bytes) || 0)} 字节）`
          : '',
        defaultMode: markdown ? 'preview' : 'source',
        focusLine: info.line
      });
    } catch (error) {
      if (!state.fileViewer || state.fileViewer.seq !== seq) return;
      openFileViewer({
        path: info.path,
        title: name,
        errorText: `无法预览文件：${String(error?.message || error)}`
      });
    }
  }

  // ---------- workspace panel (源代码管理 / 文件 / 检查项) ----------
  const WS_POLL_MS = 4000;
  const WS_DIFF_ROW_CAP = 4000;
  const WS_COMMIT_DRAFT_PREFIX = 'bridge-execution-ws-commit:';
  let wsStatusSeq = 0;

  function wsState() {
    return state.workspace;
  }

  function conversationIdForWorkspace(workspace) {
    const target = String(workspace || '').trim();
    if (!target) return '';
    const overview = state.caches.overview?.data;
    const projects = overview?.projects?.length ? overview.projects : (state.data?.projects || []);
    let best = null;
    const consider = (session, fallback) => {
      if (!session?.id) return;
      const ws = String(session.workspace || fallback || '').trim();
      if (ws !== target) return;
      const updatedAt = Number(session.updatedAt) || 0;
      if (!best || updatedAt > best.updatedAt) best = {id: session.id, updatedAt};
    };
    for (const project of projects) {
      for (const session of project?.sessions || []) consider(session, project?.path);
    }
    for (const session of overview?.active || []) consider(session, '');
    return best?.id || '';
  }

  function wsConversationId() {
    if (state.pane === 'home' && state.newSessionDraft) {
      return conversationIdForWorkspace(state.newSessionDraft.workspace);
    }
    const trace = state.data?.trace;
    const nav = trace?.navigation;
    if (nav?.parent?.conversationId) return nav.parent.conversationId;
    return state.data?.selected || trace?.conversation?.id || state.conversation || '';
  }

  function wsRepoName(value) {
    const parts = String(value || '').replace(/[\\/]+$/, '').split(/[\\/]+/).filter(Boolean);
    return parts.at(-1) || '';
  }

  function wsDateText(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value <= 0) return '';
    try {
      return new Date(value * 1000).toLocaleString('zh-CN', {hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'});
    } catch { return ''; }
  }

  function wsDraftKey(conversationId) {
    return `${WS_COMMIT_DRAFT_PREFIX}${conversationId}`;
  }

  function wsLoadCommitDraft(conversationId) {
    try { return sessionStorage.getItem(wsDraftKey(conversationId)) || ''; } catch { return ''; }
  }

  function wsSaveCommitDraft() {
    const ws = wsState();
    try {
      const key = wsDraftKey(ws.conversationId);
      if (ws.commitMessage) sessionStorage.setItem(key, ws.commitMessage);
      else sessionStorage.removeItem(key);
    } catch { /* storage is optional */ }
  }

  function updateWorkspaceEntry() {
    const button = $('workspaceOpen');
    const id = wsConversationId();
    const home = state.pane === 'home';
    const visible = home || (state.pane === 'detail' && Boolean(id));
    if (button) {
      button.hidden = !visible;
      button.title = '工作区';
      button.setAttribute('aria-label', '工作区');
    }
    const ws = state.workspace;
    if (ws?.open && (!id || (ws.conversationId && ws.conversationId !== id))) closeWorkspacePanel();
  }

  function wsTopEntry() {
    const ws = wsState();
    return ws.stack.length ? ws.stack[ws.stack.length - 1] : {view: 'hub', token: 'workspacePanel', params: {}};
  }

  function wsTopView() {
    return wsTopEntry().view;
  }

  // 桌面端（≥861px 且非紧凑缩放）才启用工作区双栏内嵌预览；移动端保持原全屏浮层
  function wsSplitAvailable() {
    return !isMobileView() && !isCompactMode();
  }

  function wsViewSupportsSplit(entry) {
    if (!entry) return false;
    if (entry.view === 'files' || entry.view === 'commit') return true;
    if (entry.view === 'source') return wsState().sourceTab !== 'pr';
    return false;
  }

  function wsIsSplit(entry = wsTopEntry()) {
    return wsSplitAvailable() && wsViewSupportsSplit(entry);
  }

  function wsClearPreview() {
    const ws = wsState();
    ws.preview = null;
    ws.previewSeq += 1;
    ws.sideSig = '';
  }

  // 视口 / 缩放变化后（跨 861px 断点或进入/退出紧凑模式）同步工作区双栏状态
  function syncWorkspaceLayoutOnResize() {
    const ws = wsState();
    if (!ws.open) return;
    const panel = $('workspacePanel');
    if (!panel) return;
    const split = wsIsSplit(wsTopEntry());
    if ((panel.dataset.split === '1') !== split) {
      if (!split) wsClearPreview();
      ws.lastSig = '';
      renderWorkspace();
    }
  }

  function wsResetScroll() {
    const body = $('wsBody');
    if (body) body.scrollTop = 0;
  }

  function wsApiError(error) {
    if (error?.code === 'git_timeout') return `${error.message || '操作超时'}：可能已完成，请刷新查看最新状态`;
    return String(error?.message || error);
  }

  async function wsFetch(pathname, {method = 'GET', body, signal} = {}) {
    const response = await apiFetch(pathname, {
      method,
      headers: authHeaders(),
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(signal ? {signal} : {})
    });
    let data = null;
    try { data = await response.json(); } catch { /* handled below */ }
    if (response.status === 401) noteAccessRequired();
    if (!response.ok || !data || data.ok === false) {
      const error = new Error(data?.error || `HTTP ${response.status}`);
      error.status = response.status;
      error.code = typeof data?.code === 'string' ? data.code : '';
      error.payload = data;
      throw error;
    }
    return data;
  }

  function wsLoadingNode(text) {
    const node = el('div', 'cx-ws-loading');
    node.append(spinnerSpan(), el('span', '', text));
    return node;
  }

  function wsLoadingCard(text) {
    const card = el('div', 'cx-ws-section');
    card.append(wsLoadingNode(text));
    return card;
  }

  function wsErrorCard(text, retry) {
    const card = el('div', 'cx-ws-section');
    card.append(el('div', 'cx-ws-error', text));
    if (typeof retry === 'function') {
      const actions = el('div', 'cx-ws-error-actions');
      const button = el('button', 'cx-ws-btn', '重试');
      button.type = 'button';
      button.addEventListener('click', retry);
      actions.append(button);
      card.append(actions);
    }
    return card;
  }

  function wsOpenPanel() {
    const conversationId = wsConversationId();
    if (!conversationId) {
      if (state.pane === 'home') showCenterTip('当前工作区暂无可用的会话目录，请先进入会话后再打开工作区', 'error');
      return;
    }
    const ws = wsState();
    if (ws.open) return;
    ws.open = true;
    ws.stack = [];
    ws.seq = 0;
    ws.conversationId = conversationId;
    ws.workspace = (state.pane === 'home' && state.newSessionDraft ? state.newSessionDraft.workspace : state.data?.trace?.conversation?.workspace) || '';
    ws.status = null;
    ws.statusLoading = false;
    ws.statusError = '';
    ws.tree = new Map();
    ws.expanded = new Set();
    ws.search = {query: '', results: [], loading: false, error: ''};
    ws.searchSeq += 1;
    if (ws.searchTimer) { clearTimeout(ws.searchTimer); ws.searchTimer = null; }
    ws.commits = null;
    ws.commitsLoading = false;
    ws.commitsError = '';
    ws.commitDetail = null;
    ws.commitDetailLoading = false;
    ws.commitDetailError = '';
    ws.branches = null;
    ws.branchesLoading = false;
    ws.branchesError = '';
    ws.pr = null;
    ws.prLoading = false;
    ws.prError = '';
    ws.sourceTab = 'changes';
    ws.branchCompare = null;
    ws.branchCompareError = '';
    wsCompareKey = '';
    ws.actionsSheetOpen = false;
    wsCommitOptimizeReset();
    ws.commitMessage = wsLoadCommitDraft(conversationId);
    ws.busy = '';
    ws.lastSig = '';
    ws.preview = null;
    ws.previewSeq += 1;
    ws.sideSig = '';
    const panel = $('workspacePanel');
    if (!panel) return;
    panel.hidden = false;
    document.body.classList.add('cx-ws-panel-open');
    trackOverlayOpen('workspacePanel', closeWorkspacePanel);
    hideGlobalBusy();
    renderWorkspace();
    refreshWorkspaceStatus({silent: false});
    startWorkspacePoll();
  }

  function closeWorkspacePanel() {
    const ws = wsState();
    if (!ws.open) return;
    if (confirmUi.busy) return;
    if (state.fileViewer) closeFileViewer();
    const commitOverlay = $('commitFullscreen');
    if (commitOverlay && !commitOverlay.hidden) closeCommitFullscreen({sync: false});
    const modal = $('confirmModal');
    if (modal && !modal.hidden) closeConfirmDialog();
    const entries = [...ws.stack].reverse();
    ws.stack = [];
    for (const entry of entries) trackOverlayClosed(entry.token);
    trackOverlayClosed('workspacePanel');
    ws.open = false;
    ws.actionsSheetOpen = false;
    wsCommitOptimizeReset();
    ws.busy = '';
    hideGlobalBusy();
    stopWorkspacePoll();
    if (ws.searchTimer) { clearTimeout(ws.searchTimer); ws.searchTimer = null; }
    ws.searchSeq += 1;
    ws.lastSig = '';
    const panel = $('workspacePanel');
    if (panel) {
      panel.hidden = true;
      delete panel.dataset.split;
      delete panel.dataset.view;
    }
    const body = $('wsBody');
    if (body) body.textContent = '';
    const side = $('wsSide');
    if (side) { side.hidden = true; side.textContent = ''; }
    const foot = $('wsFoot');
    if (foot) { foot.hidden = true; foot.textContent = ''; }
    ws.preview = null;
    ws.previewSeq += 1;
    ws.sideSig = '';
    document.body.classList.remove('cx-ws-panel-open');
    renderWsActionSheet();
  }

  function workspacePush(view, params = {}) {
    const ws = wsState();
    if (!ws.open) return;
    const token = `workspace:${++ws.seq}`;
    ws.stack.push({token, view, params: {...params}});
    trackOverlayOpen(token, () => workspaceBack(token));
    wsClearPreview();
    ws.lastSig = '';
    renderWorkspace();
    wsResetScroll();
    wsAfterNavigate();
  }

  function workspaceBack(token) {
    const ws = wsState();
    if (!ws.open) return;
    let target = token;
    if (!target) {
      if (!ws.stack.length) { closeWorkspacePanel(); return; }
      target = ws.stack[ws.stack.length - 1].token;
    }
    const index = ws.stack.findIndex((entry) => entry.token === target);
    if (index < 0) return;
    const removed = ws.stack.splice(index);
    for (let i = removed.length - 1; i >= 0; i -= 1) trackOverlayClosed(removed[i].token);
    ws.actionsSheetOpen = false;
    wsClearPreview();
    ws.lastSig = '';
    renderWorkspace();
    wsResetScroll();
    wsAfterNavigate();
  }

  function workspaceHeaderBack() {
    const ws = wsState();
    if (!ws.open) return;
    if (ws.stack.length) workspaceBack(ws.stack[ws.stack.length - 1].token);
    else closeWorkspacePanel();
  }

  function workspaceBackToView(view) {
    const ws = wsState();
    const top = ws.stack[ws.stack.length - 1];
    if (!top) return;
    if (top.view === view) { wsClearPreview(); ws.lastSig = ''; renderWorkspace(); wsAfterNavigate(); return; }
    const target = [...ws.stack].reverse().find((entry) => entry.view === view);
    if (!target) return;
    const index = ws.stack.indexOf(target);
    const removed = ws.stack.splice(index + 1);
    for (let i = removed.length - 1; i >= 0; i -= 1) trackOverlayClosed(removed[i].token);
    wsClearPreview();
    ws.lastSig = '';
    renderWorkspace();
    wsResetScroll();
    wsAfterNavigate();
  }

  function wsAfterNavigate() {
    const ws = wsState();
    if (!ws.open) return;
    const entry = wsTopEntry();
    if (entry.view === 'hub' || entry.view === 'source') {
      refreshWorkspaceStatus({silent: false});
      if (entry.view === 'source' && ws.sourceTab === 'pr') loadWsPr();
    } else if (entry.view === 'files') {
      loadWsTree('');
      refreshWorkspaceStatus({silent: true});
    } else if (entry.view === 'commits') {
      loadWsLog();
    } else if (entry.view === 'commit') {
      loadWsCommitDetail(entry.params?.sha || '');
    } else if (entry.view === 'branches') {
      loadWsBranches();
    } else if (entry.view === 'checks') {
      loadWsPr();
    }
  }

  function startWorkspacePoll() {
    const ws = wsState();
    stopWorkspacePoll();
    const tick = () => {
      ws.pollTimer = null;
      if (!ws.open) return;
      const view = wsTopView();
      if (!document.hidden && (view === 'source' || view === 'hub') && !ws.busy) {
        refreshWorkspaceStatus({silent: true});
      }
      if (ws.open) ws.pollTimer = setTimeout(tick, WS_POLL_MS);
    };
    ws.pollTimer = setTimeout(tick, WS_POLL_MS);
  }

  function stopWorkspacePoll() {
    const ws = wsState();
    if (ws.pollTimer) { clearTimeout(ws.pollTimer); ws.pollTimer = null; }
  }

  async function refreshWorkspaceStatus({silent = false} = {}) {
    const ws = wsState();
    if (!ws.open) return;
    const conversationId = ws.conversationId;
    const seq = ++wsStatusSeq;
    if (!silent) ws.statusLoading = true;
    try {
      const data = await wsFetch(`api/execution/git/status?conversation=${encodeURIComponent(conversationId)}`);
      if (!ws.open || ws.conversationId !== conversationId || seq !== wsStatusSeq) return;
      ws.status = data;
      ws.statusError = '';
      if (data.workspace) ws.workspace = data.workspace;
      wsPrunePreview(data);
    } catch (error) {
      if (!ws.open || ws.conversationId !== conversationId || seq !== wsStatusSeq) return;
      ws.statusError = wsApiError(error);
    } finally {
      if (ws.open && ws.conversationId === conversationId && seq === wsStatusSeq) {
        ws.statusLoading = false;
        ws.lastSig = '';
        renderWorkspace();
        void loadWsBranchCompare();
      }
    }
  }

  // ---------- branch compare（此分支上 N 个文件 / 对比 origin/master） ----------
  let wsCompareSeq = 0;
  let wsCompareKey = '';
  function wsBranchCompareKey() {
    const ws = wsState();
    const repo = ws.status?.repo;
    if (!repo) return '';
    return `${repo.branch || ''}|${repo.head || ''}|${repo.ahead || 0}|${repo.behind || 0}|${repo.upstream || ''}`;
  }
  async function loadWsBranchCompare({force = false} = {}) {
    const ws = wsState();
    if (!ws.open) return;
    const key = wsBranchCompareKey();
    if (!key) return;
    if (!force && key === wsCompareKey) return;
    wsCompareKey = key;
    const conversationId = ws.conversationId;
    const seq = ++wsCompareSeq;
    try {
      const data = await wsFetch(`api/execution/git/branch-compare?conversation=${encodeURIComponent(conversationId)}`);
      if (!ws.open || ws.conversationId !== conversationId || seq !== wsCompareSeq) return;
      ws.branchCompare = data;
      ws.branchCompareError = '';
    } catch (error) {
      if (!ws.open || ws.conversationId !== conversationId || seq !== wsCompareSeq) return;
      ws.branchCompareError = wsApiError(error);
    }
    ws.lastSig = '';
    renderWorkspace();
  }

  // 选中文件经暂存/取消暂存或外部改动离开当前分区后，清空右列内嵌预览（避免展示过时 diff）
  function wsPrunePreview(status) {
    const ws = wsState();
    const pv = ws.preview;
    if (!pv || pv.kind !== 'diff' || !status?.files || pv.scope === 'commit' || pv.scope === 'branch') return;
    const pool = pv.scope === 'staged' ? status.files.staged : status.files.unstaged;
    if (Array.isArray(pool) && !pool.some((item) => item.path === pv.path)) wsClearPreview();
  }

  // 慢操作点击后显示的全局遮罩文案；未列出的（暂存/取消暂存）为毫秒级操作，不弹遮罩
  const WS_BUSY_LABELS = {
    fetch: '正在获取…',
    push: '正在推送…',
    publish: '正在发布分支…',
    pull: '正在拉取…',
    'fast-forward': '正在快进…',
    sync: '正在同步…',
    rebase: '正在变基…',
    'force-push': '正在强制推送…',
    checkout: '正在切换分支…',
    commit: '正在提交…',
    'commit-push': '正在提交…',
    refresh: '正在刷新…'
  };

  async function wsRunAction(action, fn, {successMessage = ''} = {}) {
    const ws = wsState();
    if (ws.busy) return null;
    ws.busy = action;
    ws.lastSig = '';
    const busyText = WS_BUSY_LABELS[action] || '';
    if (busyText) showGlobalBusy(busyText);
    renderWorkspace();
    try {
      const result = await fn();
      if (result?.status) ws.status = result.status;
      wsPrunePreview(result?.status);
      ws.busy = '';
      hideGlobalBusy();
      if (successMessage) showCenterTip(successMessage, 'info');
      ws.lastSig = '';
      renderWorkspace();
      void loadWsBranchCompare();
      return result;
    } catch (error) {
      if (error?.payload?.status) ws.status = error.payload.status;
      ws.busy = '';
      ws.lastSig = '';
      hideGlobalBusy();
      showCenterTip(wsApiError(error), 'error');
      renderWorkspace();
      void loadWsBranchCompare();
      return null;
    }
  }

  function wsViewSignature(entry) {
    const ws = wsState();
    const split = wsIsSplit(entry) ? 's' : 'n';
    const base = `${entry.token}|${entry.view}|${ws.busy}|${split}|`;
    if (entry.view === 'hub') {
      return base + JSON.stringify({status: ws.status ? {repo: ws.status.repo, totals: ws.status.totals} : null, err: ws.statusError, loading: ws.statusLoading, pr: ws.pr ? {available: ws.pr.available, number: ws.pr.pr?.number || 0, state: ws.pr.pr?.checks?.state || ''} : null});
    }
    if (entry.view === 'source') {
      return base + `${ws.sourceTab}|${JSON.stringify(ws.status)}|${ws.statusError}|${ws.statusLoading}|${JSON.stringify(ws.branchCompare)}|${ws.branchCompareError}|${ws.prLoading ? 1 : 0}|${ws.pr ? JSON.stringify({a: ws.pr.available, r: ws.pr.reason, n: ws.pr.pr?.number || 0, s: ws.pr.pr?.checks?.state || '', e: ws.pr.message || ''}) : ''}|${ws.preview?.key || ''}`;
    }
    if (entry.view === 'files') {
      const treeState = [...ws.tree.entries()].map(([dir, node]) => [dir, Boolean(node.loading), node.error || '', node.entries.length]);
      return base + JSON.stringify({
        tree: treeState,
        expanded: [...ws.expanded],
        q: ws.search.query,
        sl: ws.search.loading,
        se: ws.search.error,
        sr: (ws.search.results || []).map((item) => item.path),
        sm: ws.status ? ws.status.files : null,
        pv: ws.preview?.key || ''
      });
    }
    if (entry.view === 'checks') return base + JSON.stringify(ws.pr) + ws.prError + ws.prLoading;
    if (entry.view === 'commits') return base + JSON.stringify(ws.commits) + ws.commitsError + ws.commitsLoading;
    if (entry.view === 'commit') return base + JSON.stringify(ws.commitDetail) + ws.commitDetailError + ws.commitDetailLoading + (ws.preview?.key || '');
    if (entry.view === 'branches') return base + JSON.stringify(ws.branches) + ws.branchesError + ws.branchesLoading;
    return base;
  }

  function updateWsHeader(entry = wsTopEntry()) {
    const ws = wsState();
    const view = entry.view;
    const status = ws.status;
    const branch = status ? (status.repo.detached ? '' : (status.repo.branch || '')) : '';
    const repoName = wsRepoName(ws.workspace || status?.workspace || '');
    let title = '工作区';
    let subtitle = repoName;
    if (view === 'hub') {
      title = branch || repoName || '工作区';
      subtitle = repoName || ws.workspace || '';
    } else if (view === 'source') {
      title = '源代码控制';
      subtitle = branch || (status?.repo.detached ? '无分支' : '') || repoName;
    } else if (view === 'files') {
      title = '文件';
      subtitle = branch || repoName;
    } else if (view === 'checks') {
      title = '检查项';
      subtitle = branch || repoName;
    } else if (view === 'commits') {
      title = '提交记录';
      subtitle = branch || repoName;
    } else if (view === 'commit') {
      title = '提交';
      subtitle = String(entry.params?.sha || '').slice(0, 7);
    } else if (view === 'branches') {
      title = '分支';
      subtitle = branch || repoName;
    }
    const titleNode = $('wsTitle');
    if (titleNode) titleNode.textContent = title;
    const subNode = $('wsSubtitle');
    if (subNode) subNode.textContent = subtitle || '';
    const back = $('wsBack');
    if (back) back.setAttribute('aria-label', ws.stack.length ? '返回' : '关闭工作区');
    const refresh = $('wsRefresh');
    if (refresh) {
      refresh.hidden = view === 'source';
      refresh.disabled = Boolean(ws.busy);
    }
    const more = $('wsMore');
    if (more) {
      more.hidden = view !== 'source';
      more.disabled = Boolean(ws.busy);
    }
  }

  function renderWorkspace() {
    const ws = wsState();
    if (!ws.open) return;
    const entry = wsTopEntry();
    const view = entry.view;
    const split = wsIsSplit(entry);
    const panel = $('workspacePanel');
    if (!split && ws.preview) wsClearPreview();
    if (panel) {
      panel.dataset.view = view;
      panel.dataset.split = split ? '1' : '0';
    }
    const sig = wsViewSignature(entry);
    if (sig === ws.lastSig) { updateWsHeader(entry); renderWsActionSheet(); renderWsSide(); return; }
    ws.lastSig = sig;
    updateWsHeader(entry);
    const body = $('wsBody');
    if (!body) return;
    const active = document.activeElement;
    let focusInfo = null;
    if (active && body.contains(active) && active.id && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
      focusInfo = {id: active.id, start: active.selectionStart, end: active.selectionEnd};
    }
    const scrollTop = body.scrollTop;
    body.textContent = '';
    const stack = el('div', 'cx-ws-stack');
    body.append(stack);
    if (view === 'hub') renderWsHub(stack);
    else if (view === 'source') renderWsSource(stack);
    else if (view === 'files') renderWsFiles(stack);
    else if (view === 'checks') renderWsChecks(stack);
    else if (view === 'commits') renderWsCommits(stack);
    else if (view === 'commit') renderWsCommitDetail(stack);
    else if (view === 'branches') renderWsBranches(stack);
    renderWsFoot();
    renderWsActionSheet();
    if (focusInfo) {
      const node = $(focusInfo.id);
      if (node) {
        try {
          node.focus({preventScroll: true});
          if (Number.isInteger(focusInfo.start) && typeof node.setSelectionRange === 'function') node.setSelectionRange(focusInfo.start, focusInfo.end);
        } catch { /* focus is best effort */ }
      }
    }
    body.scrollTop = scrollTop;
    renderWsSide();
  }

  // 桌面端工作区右列：内嵌文件/差异预览（无选中时显示空态提示）
  function wsSideEmpty(kind) {
    const copy = kind === 'files'
      ? {icon: 'file', title: '选择文件查看预览', desc: '点击左侧文件在右侧预览内容'}
      : kind === 'commit'
        ? {icon: 'check', title: '选择文件查看提交差异', desc: '点击左侧文件在右侧查看该提交的改动'}
        : {icon: 'branch', title: '选择文件查看差异', desc: '点击左侧文件在右侧查看改动'};
    const empty = el('div', 'cx-ws-side-empty');
    const icon = el('span', 'cx-ws-side-empty-icon');
    icon.append(svgIcon(copy.icon));
    empty.append(icon, el('strong', 'cx-ws-side-empty-title', copy.title), el('span', 'cx-ws-side-empty-desc', copy.desc));
    return empty;
  }

  function openPreviewFullscreen(preview) {
    if (!preview?.view) return;
    const view = preview.view;
    openFileViewer({
      path: view.path,
      title: view.title,
      meta: view.meta,
      markdown: view.markdown,
      sourceText: view.sourceText === null ? null : view.sourceText,
      sourceNote: view.sourceNote,
      lineStart: view.lineStart,
      focusLine: view.focusLine,
      diff: view.diff,
      rowCap: view.rowCap,
      terminal: view.terminal,
      defaultMode: view.mode
    });
  }

  function renderWsSide({force = false} = {}) {
    const side = $('wsSide');
    if (!side) return;
    const ws = wsState();
    const panel = $('workspacePanel');
    if (!ws.open || panel?.dataset.split !== '1') {
      side.hidden = true;
      ws.sideSig = '';
      return;
    }
    side.hidden = false;
    const preview = ws.preview;
    const sig = preview
      ? `${preview.key}|${preview.loading ? 1 : 0}|${preview.errorText || ''}|${preview.view ? 1 : 0}|${preview.view?.mode || ''}`
      : 'empty';
    if (!force && sig === ws.sideSig) return;
    ws.sideSig = sig;
    side.textContent = '';
    if (!preview) {
      side.append(wsSideEmpty(wsTopView()));
      return;
    }
    const head = el('header', 'cx-ws-side-head');
    const titlewrap = el('div', 'cx-ws-side-titlewrap');
    titlewrap.append(el('strong', 'cx-ws-side-title', preview.title || '预览'));
    if (preview.meta) titlewrap.append(el('span', 'cx-ws-side-meta', preview.meta));
    head.append(titlewrap);
    const tools = el('div', 'cx-ws-side-tools');
    if (preview.view) {
      const tabs = el('div', 'cx-file-viewer-tabs');
      appendViewerTabs(tabs, preview.view, () => renderWsSide({force: true}));
      tools.append(tabs);
      if (!preview.loading) {
        const expand = el('button', 'cx-icon-btn cx-ws-side-expand');
        expand.type = 'button';
        expand.title = '全屏查看';
        expand.setAttribute('aria-label', '全屏查看');
        expand.append(svgIcon('expand'));
        expand.addEventListener('click', () => openPreviewFullscreen(ws.preview));
        tools.append(expand);
      }
    }
    if (tools.childNodes.length) head.append(tools);
    side.append(head);
    const body = el('div', 'cx-file-viewer-body cx-ws-side-body');
    if (preview.view) renderViewerBody(body, null, preview.view);
    else if (preview.loading) body.append(el('div', 'cx-empty-body', '正在读取…'));
    else if (preview.errorText) body.append(el('div', 'cx-empty-body cx-file-viewer-error', preview.errorText));
    side.append(body);
  }

  function refreshCurrentWorkspaceView() {
    const ws = wsState();
    if (ws.busy) return;
    const entry = wsTopEntry();
    if (entry.view === 'hub' || entry.view === 'source') refreshWorkspaceStatus({silent: false});
    else if (entry.view === 'files') {
      const dirs = ws.tree.size ? [...ws.tree.keys()] : [''];
      if (!dirs.includes('')) dirs.push('');
      for (const dir of dirs) loadWsTree(dir, {force: true});
      refreshWorkspaceStatus({silent: true});
    } else if (entry.view === 'commits') loadWsLog();
    else if (entry.view === 'commit') loadWsCommitDetail(entry.params?.sha || '');
    else if (entry.view === 'branches') loadWsBranches();
    else if (entry.view === 'checks') loadWsPr({fresh: true});
  }

  // ----- hub -----

  function wsChecksLabel(stateValue) {
    if (stateValue === 'failing') return '检查失败';
    if (stateValue === 'pending') return '检查等待中';
    if (stateValue === 'passing') return '检查通过';
    if (stateValue === 'neutral') return '中性';
    return '无检查项';
  }

  function renderWsHub(container) {
    const ws = wsState();
    const status = ws.status;
    const metaText = ws.workspace || status?.workspace || '';
    if (metaText) container.append(el('div', 'cx-ws-hub-meta', metaText));
    if (ws.statusError) container.append(wsErrorCard(ws.statusError, () => refreshWorkspaceStatus({silent: false})));
    const card = el('div', 'cx-ws-section cx-ws-hub');
    const addItem = ({icon, name, desc, badge, onClick}) => {
      const button = el('button', 'cx-ws-hub-item');
      button.type = 'button';
      const iconBox = el('span', 'cx-ws-hub-icon');
      iconBox.append(svgIcon(icon));
      const copy = el('span', 'cx-ws-hub-copy');
      copy.append(el('span', 'cx-ws-hub-name', name), el('span', 'cx-ws-hub-desc', desc || ''));
      button.append(iconBox, copy);
      if (badge) button.append(el('span', 'cx-ws-hub-count', String(badge)));
      const chev = el('span', 'cx-ws-hub-chevron');
      chev.append(svgIcon('chevron'));
      button.append(chev);
      button.addEventListener('click', onClick);
      card.append(button);
    };
    const totals = status?.totals;
    const changeCount = totals ? (totals.unstaged + totals.staged + totals.conflicted) : 0;
    let branchDesc = '查看更改与提交';
    if (status) branchDesc = status.repo.detached ? '无分支' : (status.repo.branch ? `分支 ${status.repo.branch}` : branchDesc);
    else if (ws.statusLoading) branchDesc = '读取中…';
    addItem({icon: 'branch', name: '源代码管理', desc: branchDesc, badge: changeCount || '', onClick: () => workspacePush('source')});
    addItem({icon: 'folder', name: '文件', desc: wsRepoName(ws.workspace || status?.workspace) || '浏览工作区文件', onClick: () => workspacePush('files')});
    let checksDesc = 'PR 与 CI 检查';
    if (ws.pr?.available && ws.pr.pr) checksDesc = `#${ws.pr.pr.number} · ${wsChecksLabel(ws.pr.pr.checks?.state)}`;
    else if (ws.pr && ws.pr.available === false) checksDesc = 'PR 与 CI 检查（需 GitHub CLI）';
    addItem({icon: 'check', name: '检查项', desc: checksDesc, onClick: () => workspacePush('checks')});
    container.append(card);
  }

  // ----- source control -----

  function wsRepoStateLabel(repo) {
    switch (repo?.state) {
      case 'uptodate': return '已是最新';
      case 'ahead': return `${repo.ahead} 个未推送`;
      case 'behind': return `落后 ${repo.behind}`;
      case 'diverged': return `已分叉（领先 ${repo.ahead}，落后 ${repo.behind}）`;
      case 'unpublished': return '未发布';
      case 'unborn': return '尚无提交';
      case 'detached': return '无分支';
      default: return '';
    }
  }

  function wsRepoAction(repo) {
    if (!repo) return null;
    if (repo.behind > 0 && repo.ahead === 0) return {id: 'pull', label: '拉取'};
    if (repo.ahead > 0 && repo.behind === 0) return {id: 'push', label: '推送'};
    if (repo.state === 'unpublished' && !repo.unborn && !repo.detached) return {id: 'push', label: '发布分支'};
    return null;
  }

  function wsRunRepoAction(id) {
    const ws = wsState();
    const endpoint = id === 'pull' ? 'pull' : 'push';
    wsRunAction(id, () => wsFetch(`api/execution/git/${endpoint}`, {method: 'POST', body: {conversation: ws.conversationId}}), {
      successMessage: id === 'pull' ? '已拉取' : '已推送'
    });
  }

  function wsStagePath(entry) {
    const ws = wsState();
    return wsRunAction('stage', () => wsFetch('api/execution/git/stage', {method: 'POST', body: {conversation: ws.conversationId, paths: [entry.path]}}));
  }

  function wsUnstagePath(entry) {
    const ws = wsState();
    const body = {conversation: ws.conversationId, paths: [entry.path]};
    if (entry.origPath) body.origPath = entry.origPath;
    return wsRunAction('unstage', () => wsFetch('api/execution/git/unstage', {method: 'POST', body}));
  }

  function wsDiscardEntry(entry) {
    const ws = wsState();
    if (ws.busy) return;
    const message = entry.untracked
      ? `放弃对 ${entry.path} 的更改？未跟踪文件将被删除。`
      : `放弃对 ${entry.path} 的更改？`;
    openConfirmDialog({
      title: '放弃更改',
      message,
      detail: entry.path,
      confirmLabel: '放弃更改',
      danger: true,
      onConfirm: async () => {
        const result = await wsFetch('api/execution/git/discard', {method: 'POST', body: {conversation: state.workspace.conversationId, paths: [entry.path]}});
        if (result?.status) state.workspace.status = result.status;
        state.workspace.lastSig = '';
        renderWorkspace();
      }
    });
  }

  // 源代码管理文件操作徽标：区分新增 / 修改 / 删除 / 重命名 / 冲突
  function wsFileOpInfo(entry, {conflicted = false} = {}) {
    if (conflicted) return {op: 'conflict', label: '冲突'};
    if (entry.untracked) return {op: 'create', label: '新增'};
    const status = String(entry.status || '').toUpperCase();
    if (status === 'A' || status === 'C') return {op: 'create', label: '新增'};
    if (status === 'D') return {op: 'delete', label: '删除'};
    if (status === 'R') return {op: 'rename', label: '重命名'};
    if (status === 'U') return {op: 'conflict', label: '冲突'};
    return {op: 'edit', label: '修改'};
  }

  function wsFileRow(entry, scope, {conflicted = false} = {}) {
    const ws = wsState();
    const disabled = Boolean(entry.unsupported) || conflicted || scope === 'commit';
    const row = el('div', `cx-ws-row${conflicted ? ' is-conflict' : ''}${entry.unsupported ? ' is-disabled' : ''}`);
    const rowScope = scope === 'unstaged' && entry.untracked ? 'untracked' : scope;
    if (ws.preview && ws.preview.key === wsDiffPreviewKey(entry, rowScope)) row.classList.add('is-selected');
    const opInfo = wsFileOpInfo(entry, {conflicted});
    const opBadge = el('span', 'cx-ws-op', opInfo.label);
    opBadge.dataset.op = opInfo.op;
    if (entry.status) opBadge.title = `git 状态：${entry.status}`;
    row.append(opBadge);
    const {name, dir} = splitPath(entry.path);
    const copy = el('div', 'cx-ws-row-copy');
    copy.append(el('span', 'cx-ws-row-name', name || entry.path));
    if (dir) copy.append(el('span', 'cx-ws-row-path', dir));
    row.append(copy);
    if (entry.binary) {
      row.append(el('span', 'cx-ws-row-tag', '二进制'));
    } else if (Number.isFinite(entry.additions) || Number.isFinite(entry.deletions)) {
      const stats = el('span', 'cx-ws-stats');
      if (Number.isFinite(entry.additions)) stats.append(el('span', 'cx-ws-stat-add', `+${countText(entry.additions)}`));
      if (Number.isFinite(entry.deletions) && entry.deletions > 0) stats.append(el('span', 'cx-ws-stat-del', `-${countText(entry.deletions)}`));
      if (stats.childNodes.length) row.append(stats);
    }
    const actions = el('div', 'cx-ws-row-actions');
    if (conflicted) {
      row.classList.add('is-disabled');
    } else if (scope === 'commit') {
      if (!entry.unsupported) {
        row.classList.add('is-tap');
        row.addEventListener('click', () => wsOpenDiffTarget({path: entry.path, origPath: entry.origPath, commit: entry.commit}, 'commit'));
      }
    } else if (!entry.unsupported && scope === 'unstaged') {
      const stageBtn = el('button', 'cx-ws-row-btn');
      stageBtn.type = 'button';
      stageBtn.title = '暂存';
      stageBtn.setAttribute('aria-label', `暂存 ${entry.path}`);
      stageBtn.append(svgIcon('plus'));
      stageBtn.disabled = Boolean(ws.busy);
      stageBtn.addEventListener('click', (event) => { event.stopPropagation(); wsStagePath(entry); });
      actions.append(stageBtn);
      if (!entry.untrackedDir) {
        const discardBtn = el('button', 'cx-ws-row-btn');
        discardBtn.type = 'button';
        discardBtn.title = '放弃更改';
        discardBtn.setAttribute('aria-label', `放弃 ${entry.path} 的更改`);
        discardBtn.append(svgIcon('trash'));
        discardBtn.disabled = Boolean(ws.busy);
        discardBtn.addEventListener('click', (event) => { event.stopPropagation(); wsDiscardEntry(entry); });
        actions.append(discardBtn);
      }
      row.classList.add('is-tap');
      row.addEventListener('click', () => wsOpenDiffTarget(entry, rowScope));
    } else if (!entry.unsupported && scope === 'staged') {
      const unstageBtn = el('button', 'cx-ws-row-btn');
      unstageBtn.type = 'button';
      unstageBtn.title = '取消暂存';
      unstageBtn.setAttribute('aria-label', `取消暂存 ${entry.path}`);
      unstageBtn.append(svgIcon('minus'));
      unstageBtn.disabled = Boolean(ws.busy);
      unstageBtn.addEventListener('click', (event) => { event.stopPropagation(); wsUnstagePath(entry); });
      actions.append(unstageBtn);
      row.classList.add('is-tap');
      row.addEventListener('click', () => wsOpenDiffTarget(entry, 'staged'));
    } else if (disabled) {
      row.classList.add('is-disabled');
    }
    if (actions.childNodes.length) row.append(actions);
    return row;
  }

  function wsDiffPreviewKey(entry, scope) {
    return scope === 'commit' ? `commit:${entry.commit || ''}:${entry.path}` : `${scope}:${entry.path}`;
  }

  // 桌面端双栏可用时在右列内嵌展示，否则沿用全屏查看器（移动端行为不变）
  function wsOpenDiffTarget(entry, scope) {
    if (wsIsSplit()) openWorkspaceDiffInSide(entry, scope);
    else openWorkspaceDiff(entry, scope);
  }

  async function fetchWorkspaceDiff(entry, scope) {
    const ws = wsState();
    const params = new URLSearchParams({conversation: ws.conversationId, path: entry.path, scope});
    if (entry.origPath) params.set('origPath', entry.origPath);
    if (entry.commit) params.set('commit', entry.commit);
    if (entry.base) params.set('base', entry.base);
    return wsFetch(`api/execution/git/diff?${params.toString()}`);
  }

  function workspaceDiffViewerOptions(data, entry) {
    const diff = viewerDiff(data.before || '', data.after || '', entry.path, data.note || '');
    const stats = diffStats(diff.rows);
    const metaParts = [`+${countText(stats.added)} -${countText(stats.removed)}`];
    if (data.scope === 'staged') metaParts.unshift('已暂存');
    if (data.scope === 'commit') metaParts.unshift('提交变更');
    if (data.scope === 'branch') metaParts.unshift('已提交的更改');
    const resolvedPath = String(data.path || entry.path);
    const title = data.origPath ? `${splitPath(data.origPath).name} → ${splitPath(resolvedPath).name}` : splitPath(resolvedPath).name;
    const markdown = isMarkdownPath(resolvedPath);
    const svgSource = isSvgPath(resolvedPath) && data.after ? String(data.after) : null;
    // 与文件面板 / 工具卡保持一致：Markdown 默认渲染预览，同时保留「变更」「源码」页签
    const markdownSource = markdown ? String(data.after ?? '') : null;
    return {
      path: resolvedPath,
      title,
      meta: metaParts.join(' · '),
      markdown,
      diff,
      sourceText: svgSource ?? markdownSource,
      sourceNote: markdown && data.truncated ? '文件较大：已截断显示' : '',
      rowCap: WS_DIFF_ROW_CAP,
      defaultMode: markdown && markdownSource ? 'preview' : 'diff'
    };
  }

  async function openWorkspaceDiff(entry, scope) {
    const ws = wsState();
    if (!entry?.path || !ws.conversationId) return;
    const {name} = splitPath(entry.path);
    const seq = openFileViewer({path: entry.path, title: name, meta: '读取差异…', loading: true});
    if (!seq) return;
    try {
      const data = await fetchWorkspaceDiff(entry, scope);
      if (!state.fileViewer || state.fileViewer.seq !== seq) return;
      if (data.binary) {
        openFileViewer({path: entry.path, title: name, meta: '二进制文件', errorText: '二进制文件，不支持文本差异'});
        return;
      }
      openFileViewer(workspaceDiffViewerOptions(data, entry));
    } catch (error) {
      if (!state.fileViewer || state.fileViewer.seq !== seq) return;
      openFileViewer({path: entry.path, title: name, errorText: `无法读取差异：${error?.message || error}`});
    }
  }

  async function openWorkspaceDiffInSide(entry, scope) {
    const ws = wsState();
    if (!entry?.path || !ws.conversationId) return;
    const {name} = splitPath(entry.path);
    const seq = ++ws.previewSeq;
    ws.preview = {
      kind: 'diff',
      key: wsDiffPreviewKey(entry, scope),
      path: entry.path,
      scope,
      loading: true,
      errorText: '',
      view: null,
      title: name,
      meta: '读取差异…'
    };
    ws.lastSig = '';
    renderWorkspace();
    try {
      const data = await fetchWorkspaceDiff(entry, scope);
      if (!ws.open || ws.previewSeq !== seq || !ws.preview) return;
      if (data.binary) {
        ws.preview = {...ws.preview, loading: false, meta: '二进制文件', errorText: '二进制文件，不支持文本差异'};
      } else {
        const options = workspaceDiffViewerOptions(data, entry);
        const view = buildViewerModel(options);
        if (!view) throw new Error('无法渲染差异');
        ws.preview = {...ws.preview, loading: false, view, title: options.title || name, meta: options.meta};
      }
    } catch (error) {
      if (!ws.open || ws.previewSeq !== seq || !ws.preview) return;
      ws.preview = {...ws.preview, loading: false, meta: '', errorText: `无法读取差异：${error?.message || error}`};
    }
    if (ws.open && ws.previewSeq === seq) renderWsSide();
  }

  // ---------- 源代码控制（更改）：对齐 Orca 移动端 Source Control 页面 ----------
  function wsScKind(letter, entry, conflicted) {
    if (conflicted) return 'error';
    if (entry?.untracked) return 'untracked';
    const code = String(letter || '').toUpperCase();
    if (code === 'A' || code === 'C') return 'added';
    if (code === 'D') return 'deleted';
    if (code === 'R') return 'renamed';
    if (code === 'U') return 'untracked';
    return 'modified';
  }

  function wsScSection(title, trailing, rows) {
    const wrap = el('div', 'cx-sc-section');
    const head = el('div', 'cx-sc-section-head');
    head.append(el('span', 'cx-sc-section-title', title));
    const trail = el('span', 'cx-sc-section-trail');
    for (const node of trailing || []) if (node) trail.append(node);
    if (trail.childNodes.length) head.append(trail);
    wrap.append(head);
    for (const row of rows) wrap.append(row);
    return wrap;
  }

  function wsScRowActionButton(entry, icon, title, onClick) {
    const button = el('button', 'cx-sc-row-btn');
    button.type = 'button';
    button.title = title;
    button.setAttribute('aria-label', `${title} ${entry.path}`);
    button.append(svgIcon(icon));
    button.disabled = Boolean(wsState().busy);
    button.addEventListener('click', (event) => { event.stopPropagation(); onClick(); });
    return button;
  }

  // 文件行（Orca 风格）：状态字母 + 文件名/目录 + 统计 + 行尾操作；未暂存行左滑露出「放弃」。
  function wsScRow(entry, scope, {conflicted = false} = {}) {
    const ws = wsState();
    const rowScope = scope === 'unstaged' && entry.untracked ? 'untracked' : scope;
    const row = el('div', `cx-sc-row${conflicted ? ' is-conflict' : ''}${entry.unsupported ? ' is-disabled' : ''}`);
    if (ws.preview && ws.preview.key === wsDiffPreviewKey(entry, rowScope)) row.classList.add('is-selected');
    row.dataset.scope = scope;
    const canDiscard = scope === 'unstaged' && !conflicted && !entry.unsupported && !entry.untrackedDir;
    if (canDiscard) {
      const swipe = el('div', 'cx-sc-row-swipe');
      const discard = el('button', 'cx-sc-row-discard', '放弃');
      discard.type = 'button';
      discard.disabled = Boolean(ws.busy);
      discard.setAttribute('aria-label', `放弃 ${entry.path} 的更改`);
      discard.addEventListener('click', (event) => { event.stopPropagation(); wsDiscardEntry(entry); });
      swipe.append(discard);
      row.append(swipe);
    }
    const content = el('div', 'cx-sc-row-content');
    const rawStatus = String(entry.status || 'M').toUpperCase();
    const letter = conflicted || entry.untracked ? 'U' : (rawStatus === 'C' ? 'C' : rawStatus.slice(0, 1));
    const glyph = el('span', 'cx-sc-glyph', letter);
    glyph.dataset.kind = wsScKind(letter, entry, conflicted);
    content.append(glyph);
    const copy = el('div', 'cx-sc-row-copy');
    const {name, dir} = splitPath(entry.path);
    copy.append(el('span', 'cx-sc-row-name', name || entry.path));
    let detail = '';
    if (entry.origPath) detail = `原路径 ${entry.origPath}`;
    else if (conflicted) detail = '未解决的冲突';
    const metaParts = [detail, dir].filter(Boolean);
    if (metaParts.length) copy.append(el('span', 'cx-sc-row-meta', metaParts.join(' · ')));
    content.append(copy);
    if (!entry.binary && (Number.isFinite(entry.additions) || Number.isFinite(entry.deletions))) {
      const stats = el('span', 'cx-sc-stats');
      if (Number.isFinite(entry.additions)) stats.append(el('span', 'cx-sc-stat-add', `+${countText(entry.additions)}`));
      if (Number.isFinite(entry.deletions)) stats.append(el('span', 'cx-sc-stat-del', `-${countText(entry.deletions)}`));
      if (stats.childNodes.length) content.append(stats);
    }
    if (!entry.unsupported && !conflicted) {
      if (scope === 'unstaged') {
        content.append(wsScRowActionButton(entry, 'plus', '暂存', () => wsStagePath(entry)));
      } else if (scope === 'staged') {
        content.append(wsScRowActionButton(entry, 'minus', '取消暂存', () => wsUnstagePath(entry)));
      }
      let resetSwipe = null;
      if (canDiscard) {
        let startX = 0;
        let startY = 0;
        let tracking = false;
        let moved = false;
        let swiped = false;
        const setOffset = (value) => { content.style.transform = value ? `translateX(${value}px)` : ''; };
        content.addEventListener('pointerdown', (event) => {
          if (event.button !== undefined && event.button !== 0) return;
          if (wsState().busy) return;
          startX = event.clientX;
          startY = event.clientY;
          tracking = true;
          moved = false;
          try { content.setPointerCapture?.(event.pointerId); } catch { /* optional */ }
        });
        content.addEventListener('pointermove', (event) => {
          if (!tracking) return;
          const dx = event.clientX - startX;
          const dy = event.clientY - startY;
          if (!moved && Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 6) { tracking = false; return; }
          if (!moved && Math.abs(dx) > 8) moved = true;
          if (!moved) return;
          const base = swiped ? -84 : 0;
          setOffset(Math.max(-96, Math.min(0, base + dx)));
        });
        const finish = (event) => {
          if (!tracking) return;
          tracking = false;
          if (!moved) return;
          const base = swiped ? -84 : 0;
          const pos = base + ((event.clientX ?? startX) - startX);
          swiped = pos <= -42;
          setOffset(swiped ? -84 : 0);
          row.classList.toggle('is-swiped', swiped);
          if (swiped) row.dataset.swipedAt = String(Date.now());
        };
        content.addEventListener('pointerup', finish);
        content.addEventListener('pointercancel', finish);
        resetSwipe = () => {
          swiped = false;
          setOffset(0);
          row.classList.remove('is-swiped');
        };
      }
      content.addEventListener('click', () => {
        if (row.classList.contains('is-swiped')) {
          if (resetSwipe) resetSwipe();
          else { row.classList.remove('is-swiped'); content.style.transform = ''; }
          return;
        }
        if (Date.now() - Number(row.dataset.swipedAt || 0) < 350) return;
        wsOpenDiffTarget(entry, rowScope);
      });
    }
    row.append(content);
    return row;
  }

  function wsScSyncMeta(status) {
    const repo = status?.repo;
    if (!repo) return null;
    const op = status.operation?.kind || '';
    if (op === 'merge' || op === 'rebase' || op === 'cherry-pick') {
      const label = op === 'merge' ? '正在合并' : op === 'rebase' ? '正在变基' : '正在挑选';
      const unresolved = Number(status.totals?.conflicted) || 0;
      return {kind: 'text', text: unresolved > 0 ? `${label} · 有 ${unresolved} 个待解决` : label};
    }
    if (repo.detached || repo.unborn) return null;
    if (!repo.upstream) return {kind: 'text', text: '未发布'};
    const ahead = Number(repo.ahead) || 0;
    const behind = Number(repo.behind) || 0;
    if (ahead > 0 || behind > 0) return {kind: 'counts', ahead, behind};
    return {kind: 'text', text: '已是最新'};
  }

  function wsScTextAction(label, onClick, disabled = false) {
    const button = el('button', 'cx-sc-section-action', label);
    button.type = 'button';
    button.disabled = Boolean(disabled);
    button.addEventListener('click', onClick);
    return button;
  }

  function renderWsSource(container) {
    const ws = wsState();
    const busy = Boolean(ws.busy);
    const tabs = el('div', 'cx-sc-seg');
    for (const [id, label] of [['changes', '更改'], ['pr', 'PR']]) {
      const button = el('button', 'cx-sc-seg-btn', label);
      button.type = 'button';
      button.setAttribute('aria-pressed', ws.sourceTab === id ? 'true' : 'false');
      button.addEventListener('click', () => {
        if (ws.sourceTab === id) return;
        ws.sourceTab = id;
        wsClearPreview();
        ws.lastSig = '';
        renderWorkspace();
        if (id === 'pr') loadWsPr();
        if (id === 'changes') void loadWsBranchCompare({force: true});
      });
      tabs.append(button);
    }
    container.append(tabs);
    if (ws.sourceTab === 'pr') {
      const card = el('div', 'cx-ws-section');
      const wrap = el('div', 'cx-ws-prwrap');
      appendWsPrContent(wrap);
      card.append(wrap);
      container.append(card);
      return;
    }
    const status = ws.status;
    if (!status) {
      if (ws.statusError) container.append(wsErrorCard(ws.statusError, () => refreshWorkspaceStatus({silent: false})));
      else container.append(wsLoadingCard('正在读取更改…'));
      return;
    }
    const repo = status.repo;
    const operation = status.operation || {};
    if (ws.statusError) container.append(wsErrorCard(ws.statusError, () => refreshWorkspaceStatus({silent: false})));
    const branchLabel = repo.detached ? '无分支' : (repo.branch || (repo.unborn ? '（尚未提交）' : '无分支'));
    const statusLine = el('div', 'cx-sc-statusline');
    const branchBtn = el('button', 'cx-sc-branchbtn');
    branchBtn.type = 'button';
    branchBtn.disabled = busy;
    branchBtn.setAttribute('aria-label', `从 ${branchLabel} 切换分支`);
    branchBtn.append(svgIcon('branch'));
    branchBtn.append(el('span', 'cx-sc-branch-name', branchLabel));
    const chev = el('span', 'cx-sc-branch-chevron');
    chev.append(svgIcon('chevronDown'));
    branchBtn.append(chev);
    branchBtn.addEventListener('click', () => workspacePush('branches'));
    statusLine.append(branchBtn);
    const meta = wsScSyncMeta(status);
    if (meta?.kind === 'text') statusLine.append(el('span', 'cx-sc-sync-text', meta.text));
    else if (meta?.kind === 'counts') {
      const counts = el('span', 'cx-sc-sync-counts');
      if (meta.ahead > 0) {
        const item = el('span', 'cx-sc-sync-count');
        item.append(svgIcon('arrowUp'), el('span', '', String(meta.ahead)));
        counts.append(item);
      }
      if (meta.behind > 0) {
        const item = el('span', 'cx-sc-sync-count');
        item.append(svgIcon('arrowDown'), el('span', '', String(meta.behind)));
        counts.append(item);
      }
      statusLine.append(counts);
    }
    container.append(statusLine);
    if ((operation.kind === 'rebase' || operation.kind === 'cherry-pick') && !(Number(status.totals?.conflicted) > 0)) {
      container.append(el('div', 'cx-sc-note', '请在电脑上继续完成'));
    }
    const compare = ws.branchCompare;
    const commitsAhead = Number(compare?.commitsAhead) || 0;
    if (commitsAhead > 0) {
      const commitsRow = el('button', 'cx-sc-commits-row');
      commitsRow.type = 'button';
      commitsRow.append(svgIcon('commit'));
      commitsRow.append(el('span', 'cx-sc-commits-text', `${commitsAhead} 个提交`));
      const right = el('span', 'cx-sc-commits-chevron');
      right.append(svgIcon('chevron'));
      commitsRow.append(right);
      commitsRow.addEventListener('click', () => workspacePush('commits'));
      container.append(commitsRow);
    }
    const conflicts = status.files.conflicted || [];
    const unstaged = status.files.unstaged || [];
    const staged = status.files.staged || [];
    if (!conflicts.length && !unstaged.length && !staged.length) {
      const empty = el('div', 'cx-sc-empty');
      const icon = el('span', 'cx-sc-empty-icon');
      icon.append(svgIcon('checkCircle'));
      empty.append(icon, el('div', 'cx-sc-empty-title', '没有更改'));
      container.append(empty);
      appendWsBranchCompareSection(container);
      return;
    }
    if (conflicts.length) {
      const rows = conflicts.map((entry) => wsScRow(entry, 'conflict', {conflicted: true}));
      container.append(wsScSection(`冲突 ${conflicts.length}`, [], rows));
    }
    if (unstaged.length) {
      const stageAll = wsScTextAction(busy && ws.busy === 'stage-all' ? '暂存中…' : '全部暂存', () => {
        const currentWs = wsState();
        void wsRunAction('stage-all', () => wsFetch('api/execution/git/stage', {method: 'POST', body: {conversation: currentWs.conversationId, all: true}}));
      }, busy || conflicts.length > 0);
      container.append(wsScSection(`未提交 ${unstaged.length}`, [stageAll], unstaged.map((entry) => wsScRow(entry, 'unstaged'))));
    }
    if (staged.length) {
      const unstageAll = wsScTextAction(busy && ws.busy === 'unstage-all' ? '处理中…' : '全部取消暂存', () => {
        const currentWs = wsState();
        void wsRunAction('unstage-all', () => wsFetch('api/execution/git/unstage', {method: 'POST', body: {conversation: currentWs.conversationId, all: true}}));
      }, busy || conflicts.length > 0);
      container.append(wsScSection(`已暂存 ${staged.length}`, [unstageAll], staged.map((entry) => wsScRow(entry, 'staged'))));
    }
    appendWsBranchCompareSection(container);
  }

  function appendWsBranchCompareSection(container) {
    const ws = wsState();
    const compare = ws.branchCompare;
    if (!compare) return;
    if (compare.status !== 'ready') {
      if (compare.message) container.append(el('div', 'cx-sc-note', compare.message));
      return;
    }
    const files = Array.isArray(compare.files) ? compare.files : [];
    if (!files.length) return;
    const baseRef = String(compare.baseRef || '');
    const baseShort = baseRef.replace(/^origin\//, '');
    const rows = files.map((entry) => wsScRow({...entry, base: baseRef}, 'branch'));
    container.append(wsScSection(
      `此分支上 ${files.length}`,
      baseShort ? [el('span', 'cx-sc-section-meta', `对比 ${baseShort}`)] : [],
      rows
    ));
  }

  // 「···」操作菜单（对齐 Orca 移动端 PullDownMenu 的中文动作与顺序）：
  // 已发布分支始终展示 推送/获取/拉取/快进/同步/变基/切换分支/打开提交记录/刷新/强制推送；
  // 未发布分支展示 推送 + 发布分支（拉取/快进/同步不适用时与 Orca 一样不列出）。
  function wsActionItems() {
    const ws = wsState();
    const status = ws.status;
    const repo = status?.repo;
    if (!status || !repo) return [];
    const busy = Boolean(ws.busy);
    const hasBranch = !repo.detached && !repo.unborn;
    const hasUpstream = Boolean(repo.upstream);
    const baseRef = String(ws.branchCompare?.baseRef || '');
    const shortBase = baseRef.replace(/^origin\//, '');
    const items = [];
    if (hasBranch) {
      items.push({id: 'push', label: '推送', icon: 'arrowUp', disabled: busy, run: () => wsRunGitOp('push', 'push', '已推送')});
      if (!hasUpstream) {
        items.push({id: 'publish', label: '发布分支', icon: 'arrowUp', disabled: busy, run: () => wsRunGitOp('publish', 'push', '已发布分支')});
      }
    }
    items.push({id: 'fetch', label: '获取', icon: 'refresh', disabled: busy, run: () => wsRunGitOp('fetch', 'fetch', '已获取')});
    if (hasBranch && hasUpstream) {
      items.push({id: 'pull', label: '拉取', icon: 'arrowDown', disabled: busy, run: () => wsRunGitOp('pull', 'pull', '已拉取')});
      items.push({id: 'fast-forward', label: '快进', icon: 'arrowDown', disabled: busy, run: () => wsRunGitOp('fast-forward', 'fast-forward', '已快进')});
      items.push({id: 'sync', label: '同步', icon: 'arrowUpDown', disabled: busy, run: () => wsRunGitOp('sync', 'sync', '已同步')});
    }
    if (hasBranch && baseRef) {
      items.push({id: 'rebase', label: `从 ${shortBase} 变基`, icon: 'branch', disabled: busy, run: () => wsRunGitOp('rebase', 'rebase', '已变基', {baseRef})});
    }
    items.push({id: 'checkout', label: '切换分支', icon: 'branch', disabled: busy, run: () => workspacePush('branches')});
    items.push({id: 'history', label: '打开提交记录', icon: 'history', disabled: busy, run: () => workspacePush('commits')});
    items.push({id: 'refresh', label: '刷新源代码控制', icon: 'refresh', disabled: busy, run: () => { void wsRunRefresh(); }});
    items.push({id: 'force-push', label: '强制推送', icon: 'arrowUp', destructive: true, disabled: busy || !hasBranch, run: () => wsRunGitOp('force-push', 'force-push', '已强制推送')});
    return items;
  }

  function wsRunGitOp(actionId, endpoint, successMessage, bodyExtra = {}) {
    const ws = wsState();
    const body = {conversation: ws.conversationId, ...bodyExtra};
    return wsRunAction(actionId, () => wsFetch(`api/execution/git/${endpoint}`, {method: 'POST', body}), {successMessage});
  }

  async function wsRunRefresh() {
    const ws = wsState();
    if (ws.busy) return;
    const conversationId = ws.conversationId;
    ws.busy = 'refresh';
    ws.lastSig = '';
    showGlobalBusy(WS_BUSY_LABELS.refresh);
    renderWorkspace();
    try {
      await Promise.all([
        refreshWorkspaceStatus({silent: false}),
        loadWsBranchCompare({force: true})
      ]);
    } catch { /* 状态/对比错误各自写入 ws.statusError / ws.branchCompareError */ }
    if (!ws.open || ws.conversationId !== conversationId) { hideGlobalBusy(); return; }
    ws.busy = '';
    ws.lastSig = '';
    hideGlobalBusy();
    renderWorkspace();
    if (ws.statusError) showCenterTip(ws.statusError, 'error');
    else showCenterTip('已刷新', 'info');
  }

  function renderWsActionSheet() {
    const sheet = $('wsActionSheet');
    const panel = $('wsActionSheetPanel');
    if (!sheet || !panel) return;
    const ws = wsState();
    const open = Boolean(ws.open && ws.actionsSheetOpen && wsTopView() === 'source' && ws.sourceTab === 'changes');
    sheet.hidden = !open;
    panel.textContent = '';
    if (!open) return;
    for (const item of wsActionItems()) {
      const button = el('button', 'cx-sc-sheet-item');
      button.type = 'button';
      button.setAttribute('role', 'menuitem');
      if (item.destructive) button.classList.add('is-destructive');
      button.disabled = Boolean(item.disabled);
      button.dataset.action = item.id;
      button.append(el('span', 'cx-sc-sheet-label', item.label));
      const icon = el('span', 'cx-sc-sheet-icon');
      icon.append(svgIcon(item.icon));
      button.append(icon);
      button.addEventListener('click', () => {
        if (button.disabled) return;
        closeWsActionSheet();
        item.run();
      });
      panel.append(button);
    }
  }

  function openWsActionSheet() {
    const ws = wsState();
    if (!ws.open || wsTopView() !== 'source' || ws.sourceTab !== 'changes') return;
    ws.actionsSheetOpen = true;
    renderWsActionSheet();
  }

  function closeWsActionSheet() {
    const ws = wsState();
    if (!ws.actionsSheetOpen) return;
    ws.actionsSheetOpen = false;
    renderWsActionSheet();
  }

  function wsHistoryEntryButton() {
    const button = el('button', 'cx-ws-btn cx-ws-more-btn', '提交记录');
    button.type = 'button';
    button.addEventListener('click', () => workspacePush('commits'));
    return button;
  }

  // 底部「下一步」操作条（对齐 Orca 移动端 Source Control NextStepBar）
  function wsNextStepModel() {
    const ws = wsState();
    const status = ws.status;
    const repo = status?.repo;
    if (!status || !repo) return null;
    const totals = status.totals || {};
    const conflicts = (Number(status.operation?.conflicts) || 0) + (Number(totals.conflicted) || 0);
    const busy = Boolean(ws.busy);
    const staged = Number(totals.staged) || 0;
    const unstaged = Number(totals.unstaged) || 0;
    if (conflicts > 0) {
      return {kind: 'composer', reason: '提交前解决冲突', inputDisabled: true, label: '提交', disabled: true, loading: false, action: 'commit'};
    }
    if (unstaged + staged > 0) {
      if (staged > 0) {
        const message = String(ws.commitMessage || '').trim();
        const committing = ws.busy === 'commit' || ws.busy === 'commit-push';
        return {
          kind: 'composer',
          reason: message ? '' : '请输入提交信息后再提交',
          inputDisabled: busy,
          label: committing ? '提交中…' : `提交 ${staged} 个文件`,
          disabled: busy || !message,
          loading: committing,
          action: 'commit'
        };
      }
      return {
        kind: 'composer',
        reason: '',
        // 尚未暂存时也允许编辑/全屏/生成提交信息，暂存后可直接提交
        inputDisabled: busy,
        label: ws.busy === 'stage-all' ? '暂存中…' : '全部暂存',
        disabled: busy || !unstaged,
        loading: ws.busy === 'stage-all',
        action: 'stage'
      };
    }
    if (repo.detached || repo.unborn) return null;
    const ahead = Number(repo.ahead) || 0;
    const behind = Number(repo.behind) || 0;
    if (!repo.upstream) {
      return {kind: 'button', icon: 'arrowUp', label: ws.busy === 'push' ? '发布中…' : '发布分支', disabled: busy, loading: ws.busy === 'push', action: 'push'};
    }
    if (ahead > 0 && behind > 0) {
      return {kind: 'button', icon: 'arrowUpDown', label: ws.busy === 'sync' ? '同步中…' : '同步', disabled: busy, loading: ws.busy === 'sync', action: 'sync'};
    }
    if (ahead > 0) {
      return {kind: 'button', icon: 'arrowUp', label: ws.busy === 'push' ? '推送中…' : `推送 ${ahead} 个提交`, disabled: busy, loading: ws.busy === 'push', action: 'push'};
    }
    if (behind > 0) {
      return {kind: 'button', icon: 'arrowDown', label: ws.busy === 'pull' ? '拉取中…' : `拉取 ${behind} 个提交`, disabled: busy, loading: ws.busy === 'pull', action: 'pull'};
    }
    return null;
  }

  function wsRunNextAction(action) {
    if (action === 'stage') {
      const ws = wsState();
      void wsRunAction('stage-all', () => wsFetch('api/execution/git/stage', {method: 'POST', body: {conversation: ws.conversationId, all: true}}));
    } else if (action === 'commit') {
      wsCommitCurrent(false);
    } else if (action === 'push') {
      void wsRunGitOp('push', 'push', '已推送');
    } else if (action === 'pull') {
      void wsRunGitOp('pull', 'pull', '已拉取');
    } else if (action === 'sync') {
      void wsRunGitOp('sync', 'sync', '已同步');
    } else if (action === 'force-push') {
      void wsRunGitOp('force-push', 'force-push', '已强制推送');
    }
  }

  function renderWsFoot() {
    const foot = $('wsFoot');
    if (!foot) return;
    const ws = wsState();
    const entry = wsTopEntry();
    foot.textContent = '';
    if (entry.view !== 'source' || ws.sourceTab !== 'changes' || !ws.status) {
      foot.hidden = true;
      return;
    }
    const model = wsNextStepModel();
    if (!model) {
      foot.hidden = true;
      return;
    }
    foot.hidden = false;
    const bar = el('div', 'cx-sc-next');
    const reason = el('div', 'cx-sc-next-reason');
    reason.id = 'wsCommitHint';
    bar.append(reason);
    const row = el('div', 'cx-sc-next-row');
    if (model.kind === 'composer') {
      const field = el('div', 'cx-sc-composer-field');
      const input = document.createElement('textarea');
      input.id = 'wsCommitInput';
      input.className = 'cx-sc-composer-input';
      input.rows = 1;
      input.maxLength = 5000;
      input.placeholder = '提交信息';
      input.value = ws.commitMessage || '';
      input.disabled = Boolean(model.inputDisabled);
      const grow = () => {
        input.style.height = 'auto';
        input.style.height = `${Math.min(120, Math.max(22, input.scrollHeight))}px`;
      };
      input.addEventListener('input', () => {
        ws.commitMessage = input.value;
        if (ws.commitMessageUndo && input.value !== ws.commitMessageUndo.optimized) ws.commitMessageUndo = null;
        wsSaveCommitDraft();
        grow();
        syncWsCommitControls();
      });
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          wsPrimaryCommitAction();
        }
      });
      field.append(input);
      const clear = el('button', 'cx-icon-btn cx-sc-composer-optimize cx-clear-btn');
      clear.id = 'wsCommitClear';
      clear.type = 'button';
      clear.title = '清空提交信息';
      clear.setAttribute('aria-label', '清空提交信息');
      clear.append(svgIcon('close'));
      clear.hidden = true;
      clear.addEventListener('click', () => wsCommitInputClear());
      field.append(clear);
      const optimizeUndo = el('button', 'cx-icon-btn cx-sc-composer-optimize cx-optimize-undo');
      optimizeUndo.id = 'wsCommitOptimizeUndo';
      optimizeUndo.type = 'button';
      optimizeUndo.title = '撤销';
      optimizeUndo.setAttribute('aria-label', '撤销生成的提交信息');
      optimizeUndo.append(svgIcon('undo'));
      optimizeUndo.hidden = true;
      optimizeUndo.addEventListener('click', () => wsCommitOptimizeUndo());
      field.append(optimizeUndo);
      const optimize = el('button', 'cx-icon-btn cx-sc-composer-optimize');
      optimize.id = 'wsCommitOptimize';
      optimize.type = 'button';
      optimize.title = '生成提交信息';
      optimize.setAttribute('aria-label', '生成提交信息');
      optimize.append(svgIcon('sparkle'));
      optimize.addEventListener('click', () => { void wsCommitOptimizeRun(); });
      field.append(optimize);
      const expand = el('button', 'cx-icon-btn cx-sc-composer-expand');
      expand.id = 'wsCommitExpand';
      expand.type = 'button';
      expand.title = '全屏输入';
      expand.setAttribute('aria-label', '全屏输入提交信息');
      expand.append(svgIcon('expand'));
      expand.disabled = Boolean(model.inputDisabled);
      expand.addEventListener('click', openCommitFullscreen);
      field.append(expand);
      row.append(field);
    }
    const primary = el('button', 'cx-sc-next-btn');
    primary.id = 'wsCommitPrimary';
    primary.type = 'button';
    if (model.icon) primary.append(svgIcon(model.icon));
    primary.append(el('span', 'cx-sc-next-label', model.label));
    primary.disabled = Boolean(model.disabled);
    primary.addEventListener('click', () => {
      const current = wsNextStepModel();
      if (!current || current.disabled) return;
      wsRunNextAction(current.action);
    });
    row.append(primary);
    bar.append(row);
    foot.append(bar);
    syncWsCommitControls();
    if (model.kind === 'composer') {
      const input = $('wsCommitInput');
      if (input) {
        input.style.height = 'auto';
        input.style.height = `${Math.min(120, Math.max(22, input.scrollHeight))}px`;
      }
    }
  }

  function syncWsCommitControls() {
    const ws = wsState();
    const model = wsNextStepModel();
    const hint = $('wsCommitHint');
    const input = $('wsCommitInput');
    const expand = $('wsCommitExpand');
    const primary = $('wsCommitPrimary');
    if (hint) hint.textContent = model?.reason || '';
    if (input) input.disabled = !model || model.kind !== 'composer' || Boolean(model.inputDisabled);
    if (expand) expand.disabled = !model || model.kind !== 'composer' || Boolean(model.inputDisabled);
    if (primary) {
      primary.disabled = !model || Boolean(model.disabled);
      const labelNode = primary.querySelector('.cx-sc-next-label');
      if (labelNode && model) labelNode.textContent = model.label;
    }
    syncCommitOptimizeButtons();
  }

  // 提交信息自动生成（Alma 提交信息提示词 / staged diff → Conventional Commits）
  function commitOptimizeCanGenerate() {
    const ws = wsState();
    if (!ws.open || !ws.status || ws.busy) return false;
    const totals = ws.status.totals || {};
    const conflicts = (Number(ws.status.operation?.conflicts) || 0) + (Number(totals.conflicted) || 0);
    if (conflicts > 0) return false;
    const staged = Number(totals.staged) || 0;
    const unstaged = Number(totals.unstaged) || 0;
    return staged + unstaged > 0;
  }

  function commitOptimizeDisabledLabel() {
    const ws = wsState();
    if (ws.busy) return '当前操作进行中…';
    const totals = ws.status?.totals || {};
    const conflicts = (Number(ws.status?.operation?.conflicts) || 0) + (Number(totals.conflicted) || 0);
    if (conflicts > 0) return '请先解决冲突';
    return '没有可提交的更改';
  }

  function syncCommitOptimizeButtons() {
    const ws = wsState();
    const loading = Boolean(ws.commitMessageGenerating);
    const canGenerate = commitOptimizeCanGenerate();
    const busy = Boolean(ws.busy);
    const model = wsNextStepModel();
    const inputDisabled = Boolean(model?.inputDisabled);
    const fullscreenInput = $('commitFullscreenInput');
    const rows = [
      ['wsCommitOptimize', 'wsCommitOptimizeUndo', 'wsCommitClear', ws.commitMessage || ''],
      ['commitFullscreenOptimize', 'commitFullscreenOptimizeUndo', 'commitFullscreenClear', fullscreenInput ? fullscreenInput.value : (ws.commitMessage || '')]
    ];
    for (const [buttonId, undoId, clearId, text] of rows) {
      const button = $(buttonId);
      const undo = $(undoId);
      const clear = $(clearId);
      if (button) {
        button.classList.toggle('is-loading', loading);
        button.disabled = !loading && !canGenerate;
        const label = loading ? '正在生成提交信息…（点击取消）' : (canGenerate ? '生成提交信息' : commitOptimizeDisabledLabel());
        button.title = label;
        button.setAttribute('aria-label', label);
      }
      if (undo) {
        undo.hidden = loading || !ws.commitMessageUndo;
        undo.disabled = busy && !loading;
      }
      if (clear) {
        clear.hidden = !String(text || '').trim();
        clear.disabled = busy || inputDisabled;
        clear.title = '清空提交信息';
        clear.setAttribute('aria-label', '清空提交信息');
      }
    }
  }

  function wsCommitOptimizeCancel() {
    const ws = wsState();
    if (ws.commitMessageController) {
      try { ws.commitMessageController.abort(); } catch { /* ignore */ }
      ws.commitMessageController = null;
    }
    ws.commitMessageGenerating = false;
    syncCommitOptimizeButtons();
  }

  function wsCommitOptimizeReset() {
    const ws = wsState();
    if (ws.commitMessageController) {
      try { ws.commitMessageController.abort(); } catch { /* ignore */ }
    }
    ws.commitMessageController = null;
    ws.commitMessageGenerating = false;
    ws.commitMessageUndo = null;
    syncCommitOptimizeButtons();
  }

  async function wsCommitOptimizeRun() {
    const ws = wsState();
    if (ws.commitMessageGenerating) {
      wsCommitOptimizeCancel();
      return;
    }
    if (!commitOptimizeCanGenerate()) return;
    const conversationId = ws.conversationId;
    const sentMessage = ws.commitMessage || '';
    const controller = new AbortController();
    ws.commitMessageGenerating = true;
    ws.commitMessageController = controller;
    ws.commitMessageUndo = null;
    syncCommitOptimizeButtons();
    try {
      const data = await wsFetch('api/execution/git/commit-message', {method: 'POST', body: {conversation: conversationId}, signal: controller.signal});
      const message = typeof data?.message === 'string' ? data.message.trim() : '';
      if (!message) throw new Error('模型没有返回提交信息');
      if (ws.commitMessageController !== controller) return;
      if (!ws.open || ws.conversationId !== conversationId) return;
      // Never clobber text the user edited (or committed) while generating.
      if ((ws.commitMessage || '') !== sentMessage) return;
      ws.commitMessageUndo = {original: sentMessage, optimized: message};
      ws.commitMessage = message;
      wsSaveCommitDraft();
      const panelInput = $('wsCommitInput');
      if (panelInput) {
        panelInput.value = message;
        panelInput.style.height = 'auto';
        panelInput.style.height = `${Math.min(120, Math.max(22, panelInput.scrollHeight))}px`;
      }
      const fullInput = $('commitFullscreenInput');
      if (fullInput) fullInput.value = message;
      updateCommitFullscreenMeta();
    } catch (error) {
      if (error?.name === 'AbortError' || controller.signal.aborted) return;
      showCenterTip(wsApiError(error), 'error');
    } finally {
      if (ws.commitMessageController === controller) {
        ws.commitMessageController = null;
        ws.commitMessageGenerating = false;
        syncCommitOptimizeButtons();
        syncWsCommitControls();
      }
    }
  }

  function wsCommitOptimizeUndo() {
    const ws = wsState();
    if (!ws.commitMessageUndo || ws.busy) return;
    const {original} = ws.commitMessageUndo;
    ws.commitMessageUndo = null;
    ws.commitMessage = original;
    wsSaveCommitDraft();
    const panelInput = $('wsCommitInput');
    if (panelInput) {
      panelInput.value = original;
      panelInput.style.height = 'auto';
      panelInput.style.height = `${Math.min(120, Math.max(22, panelInput.scrollHeight))}px`;
    }
    const fullInput = $('commitFullscreenInput');
    if (fullInput) fullInput.value = original;
    updateCommitFullscreenMeta();
    syncWsCommitControls();
  }

  // 一键清空提交信息（底部栏与全屏共用；取消进行中的生成、清除撤销态）
  function wsCommitInputClear() {
    const ws = wsState();
    if (!ws.open || ws.busy) return;
    const model = wsNextStepModel();
    if (model?.inputDisabled) return;
    if (ws.commitMessageGenerating) wsCommitOptimizeCancel();
    if (!String(ws.commitMessage || '').trim()) return;
    ws.commitMessage = '';
    ws.commitMessageUndo = null;
    wsSaveCommitDraft();
    const panelInput = $('wsCommitInput');
    if (panelInput) {
      panelInput.value = '';
      panelInput.style.height = 'auto';
      panelInput.style.height = `${Math.min(120, Math.max(22, panelInput.scrollHeight))}px`;
    }
    const fullInput = $('commitFullscreenInput');
    if (fullInput) fullInput.value = '';
    updateCommitFullscreenMeta();
    syncWsCommitControls();
    try { panelInput?.focus(); } catch { /* ignore */ }
  }

  function wsCommitFullscreenClear() {
    const ws = wsState();
    const input = $('commitFullscreenInput');
    if (!input || !ws.open || ws.busy) return;
    const model = wsNextStepModel();
    if (model?.inputDisabled) return;
    if (ws.commitMessageGenerating) wsCommitOptimizeCancel();
    if (!String(input.value || '').trim()) return;
    input.value = '';
    syncCommitFullscreenInput();
    try { input.focus(); } catch { /* ignore */ }
  }

  // ----- commit message fullscreen input -----

  function updateCommitFullscreenMeta() {
    const ws = wsState();
    const input = $('commitFullscreenInput');
    const meta = $('commitFullscreenMeta');
    if (meta) {
      const length = input ? input.value.length : String(ws.commitMessage || '').length;
      meta.textContent = `${length} / 5000 · Ctrl/⌘ + Enter 提交`;
    }
    const done = $('commitFullscreenDone');
    if (done) done.textContent = ws.busy === 'commit' || ws.busy === 'commit-push' ? '提交中…' : '完成';
    syncCommitOptimizeButtons();
  }

  function syncCommitFullscreenInput() {
    const input = $('commitFullscreenInput');
    if (!input) return;
    const ws = wsState();
    ws.commitMessage = input.value;
    if (ws.commitMessageUndo && input.value !== ws.commitMessageUndo.optimized) ws.commitMessageUndo = null;
    wsSaveCommitDraft();
    const panelInput = $('wsCommitInput');
    if (panelInput && panelInput.value !== input.value) panelInput.value = input.value;
    updateCommitFullscreenMeta();
    syncWsCommitControls();
  }

  function openCommitFullscreen() {
    const overlay = $('commitFullscreen');
    const input = $('commitFullscreenInput');
    if (!overlay || !input) return;
    const ws = wsState();
    if (!ws.open || !ws.status) return;
    input.value = ws.commitMessage || '';
    updateCommitFullscreenMeta();
    syncCommitOptimizeButtons();
    overlay.hidden = false;
    document.body.classList.add('cx-fullscreen-open');
    trackOverlayOpen('commitFullscreen', closeCommitFullscreen);
    setTimeout(() => input.focus(), 30);
  }

  function closeCommitFullscreen({sync = true} = {}) {
    const overlay = $('commitFullscreen');
    if (!overlay || overlay.hidden) return;
    if (sync) syncCommitFullscreenInput();
    overlay.hidden = true;
    document.body.classList.remove('cx-fullscreen-open');
    trackOverlayClosed('commitFullscreen');
  }

  function wsPrimaryCommitAction() {
    const ws = wsState();
    const status = ws.status;
    if (!status || ws.busy) return;
    if (!status.totals.staged) {
      wsRunAction('stage-all', () => wsFetch('api/execution/git/stage', {method: 'POST', body: {conversation: ws.conversationId, all: true}}));
      return;
    }
    wsCommitCurrent(false);
  }

  async function wsCommitCurrent(andPush) {
    const ws = wsState();
    if (ws.busy) return;
    wsCommitOptimizeCancel();
    const message = String(ws.commitMessage || '').trim();
    if (!message) {
      showCenterTip('请输入提交信息', 'error');
      return;
    }
    ws.busy = andPush ? 'commit-push' : 'commit';
    ws.lastSig = '';
    syncWsCommitControls();
    showGlobalBusy(WS_BUSY_LABELS.commit);
    renderWorkspace();
    let committed = null;
    try {
      const result = await wsFetch('api/execution/git/commit', {method: 'POST', body: {conversation: ws.conversationId, message}});
      committed = result;
      if (result.status) ws.status = result.status;
      ws.commitMessage = '';
      ws.commitMessageUndo = null;
      wsSaveCommitDraft();
    } catch (error) {
      if (error?.payload?.status) ws.status = error.payload.status;
      ws.busy = '';
      ws.lastSig = '';
      hideGlobalBusy();
      showCenterTip(wsApiError(error), 'error');
      renderWorkspace();
      return;
    }
    const sha = committed?.commit?.sha ? committed.commit.sha.slice(0, 7) : '';
    const subject = committed?.commit?.subject ? `（${committed.commit.subject}）` : '';
    let tip = sha ? `已提交 ${sha}${subject}` : '已提交';
    let tipKind = 'info';
    if (andPush) {
      ws.busy = 'push';
      ws.lastSig = '';
      showGlobalBusy(WS_BUSY_LABELS.push);
      renderWorkspace();
      try {
        const pushed = await wsFetch('api/execution/git/push', {method: 'POST', body: {conversation: ws.conversationId}});
        if (pushed.status) ws.status = pushed.status;
        tip = sha ? `已提交 ${sha} 并推送` : '已提交并推送';
      } catch (error) {
        if (error?.payload?.status) ws.status = error.payload.status;
        tip = sha ? `已提交 ${sha}，推送失败：${wsApiError(error)}` : `已提交，推送失败：${wsApiError(error)}`;
        tipKind = 'error';
      }
    }
    ws.busy = '';
    ws.lastSig = '';
    hideGlobalBusy();
    showCenterTip(tip, tipKind);
    renderWorkspace();
    void loadWsBranchCompare();
  }

  // ----- files -----

  function wsStatusLetterMap() {
    const map = new Map();
    const status = wsState().status;
    if (!status) return map;
    for (const list of [status.files.staged, status.files.unstaged, status.files.conflicted]) {
      for (const entry of list || []) {
        if (!map.has(entry.path)) map.set(entry.path, entry.status || 'M');
      }
    }
    return map;
  }

  function wsDirStatusLetter(prefix, map) {
    const letters = new Set();
    const head = `${prefix}/`;
    for (const [filePath, letter] of map) {
      if (filePath.startsWith(head)) letters.add(letter);
    }
    for (const candidate of ['D', 'M', 'A', 'R', 'U', 'C', 'T']) {
      if (letters.has(candidate)) return candidate;
    }
    return '';
  }

  function wsTreeMessageRow(depth, text, retry) {
    const row = el('div', 'cx-ws-tree-row is-static');
    row.style.paddingLeft = `${10 + depth * 16}px`;
    row.append(el('span', 'cx-ws-row-path', text));
    if (typeof retry === 'function') {
      const button = el('button', 'cx-ws-btn', '重试');
      button.type = 'button';
      button.addEventListener('click', () => retry());
      row.append(button);
    }
    return row;
  }

  function renderWsFiles(container) {
    const ws = wsState();
    const bar = el('div', 'cx-ws-search');
    const icon = el('span', 'cx-icon');
    icon.append(svgIcon('search'));
    bar.append(icon);
    const input = document.createElement('input');
    input.id = 'wsSearchInput';
    input.className = 'cx-ws-search-input';
    input.type = 'search';
    input.placeholder = '搜索文件';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.value = ws.search.query || '';
    input.setAttribute('aria-label', '搜索文件');
    input.addEventListener('input', () => wsOnSearchInput(input.value));
    const clear = el('button', 'cx-ws-search-clear', '✕');
    clear.id = 'wsSearchClear';
    clear.type = 'button';
    clear.setAttribute('aria-label', '清空搜索');
    clear.hidden = !ws.search.query;
    clear.addEventListener('click', () => {
      const field = $('wsSearchInput');
      if (field) { field.value = ''; try { field.focus(); } catch { /* ignore */ } }
      wsOnSearchInput('');
    });
    bar.append(input, clear);
    container.append(bar);
    const list = el('div', 'cx-ws-section cx-ws-tree-list');
    list.id = 'wsFilesList';
    container.append(list);
    renderWsFilesList();
  }

  function renderWsFilesList() {
    const node = $('wsFilesList');
    if (!node) return;
    const ws = wsState();
    node.textContent = '';
    const query = String(ws.search.query || '').trim();
    if (query) {
      if (ws.search.loading) { node.append(wsLoadingNode('正在搜索…')); return; }
      if (ws.search.error) { node.append(el('div', 'cx-ws-error', ws.search.error)); return; }
      const results = ws.search.results || [];
      if (!results.length) {
        node.append(el('div', 'cx-ws-empty', '未找到匹配文件（搜索不包含 node_modules / vendor 等目录）'));
        return;
      }
      for (const item of results) node.append(wsSearchRow(item));
      return;
    }
    const root = ws.tree.get('');
    if (!root) { node.append(wsLoadingNode('正在加载文件…')); return; }
    if (root.error && !root.entries.length) { node.append(wsTreeMessageRow(0, `加载失败：${root.error}`, () => loadWsTree('', {force: true}))); return; }
    if (root.loading && !root.entries.length) { node.append(wsLoadingNode('正在加载文件…')); return; }
    if (!root.entries.length) { node.append(el('div', 'cx-ws-empty', '空目录')); return; }
    const map = wsStatusLetterMap();
    appendWsTreeEntries(node, '', 0, map);
    if (root.truncated) node.append(el('div', 'cx-ws-tree-note', '仅显示前 1000 项'));
  }

  function appendWsTreeEntries(container, dir, depth, map) {
    const ws = wsState();
    const node = ws.tree.get(dir);
    if (!node) return;
    if (node.loading && !node.entries.length) { container.append(wsTreeMessageRow(depth, '正在加载…')); return; }
    if (node.error && !node.entries.length) { container.append(wsTreeMessageRow(depth, `加载失败：${node.error}`, () => loadWsTree(dir, {force: true}))); return; }
    for (const entry of node.entries || []) {
      const row = el('div', 'cx-ws-tree-row');
      if (entry.type === 'symlink') row.classList.add('is-static');
      if (entry.ignored) row.classList.add('is-ignored');
      if (ws.preview && ws.preview.kind === 'file' && ws.preview.path === entry.path) row.classList.add('is-selected');
      row.style.paddingLeft = `${10 + depth * 16}px`;
      const chev = el('span', 'cx-ws-tree-chevron');
      if (entry.type === 'dir') {
        chev.append(svgIcon('chevron'));
        chev.dataset.open = ws.expanded.has(entry.path) ? '1' : '0';
      } else {
        chev.classList.add('is-empty');
      }
      const icon = el('span', 'cx-ws-tree-icon');
      icon.append(svgIcon(entry.type === 'dir' ? 'folder' : entry.type === 'symlink' ? 'link' : 'file'));
      const name = el('span', 'cx-ws-tree-name', entry.name);
      row.append(chev, icon, name);
      const letter = entry.type === 'dir' ? wsDirStatusLetter(entry.path, map) : map.get(entry.path);
      if (letter) {
        const badge = el('span', 'cx-ws-glyph', letter);
        badge.dataset.status = letter;
        row.append(badge);
      }
      if (entry.ignored) row.append(el('span', 'cx-ws-tree-ignored', '⊘'));
      if (entry.type === 'dir') {
        row.addEventListener('click', () => wsToggleDir(entry.path));
      } else if (entry.type === 'file') {
        row.addEventListener('click', () => wsOpenPreviewTarget(entry.path));
      }
      container.append(row);
      if (entry.type === 'dir' && ws.expanded.has(entry.path)) {
        appendWsTreeEntries(container, entry.path, depth + 1, map);
      }
    }
  }

  function wsSearchRow(item) {
    const {name, dir} = splitPath(item.path);
    const row = el('div', 'cx-ws-tree-row');
    const wsPv = wsState().preview;
    if (wsPv && wsPv.kind === 'file' && wsPv.path === item.path) row.classList.add('is-selected');
    const icon = el('span', 'cx-ws-tree-icon');
    icon.append(svgIcon(item.type === 'dir' ? 'folder' : 'file'));
    const copy = el('div', 'cx-ws-row-copy');
    copy.append(el('span', 'cx-ws-tree-name', name || item.path));
    if (dir) copy.append(el('span', 'cx-ws-row-path', dir));
    row.append(icon, copy);
    const map = wsStatusLetterMap();
    const letter = item.type === 'dir' ? wsDirStatusLetter(item.path, map) : map.get(item.path);
    if (letter) {
      const badge = el('span', 'cx-ws-glyph', letter);
      badge.dataset.status = letter;
      row.append(badge);
    }
    if (item.type === 'file') row.addEventListener('click', () => wsOpenPreviewTarget(item.path));
    else row.classList.add('is-static');
    return row;
  }

  function wsToggleDir(dir) {
    const ws = wsState();
    if (ws.expanded.has(dir)) {
      ws.expanded.delete(dir);
      ws.lastSig = '';
      renderWorkspace();
      return;
    }
    ws.expanded.add(dir);
    ws.lastSig = '';
    if (!ws.tree.has(dir)) {
      renderWorkspace();
      loadWsTree(dir);
    } else {
      renderWorkspace();
    }
  }

  async function loadWsTree(dir = '', {force = false} = {}) {
    const ws = wsState();
    const key = dir || '';
    const existing = ws.tree.get(key);
    if (!force && existing && !existing.error && (existing.loading || existing.entries)) {
      if (!existing.loading) return;
    }
    const conversationId = ws.conversationId;
    ws.tree.set(key, {entries: existing?.entries || [], loading: true, error: '', truncated: Boolean(existing?.truncated)});
    ws.lastSig = '';
    if (wsTopView() === 'files') renderWorkspace();
    try {
      const data = await wsFetch(`api/execution/workspace/tree?conversation=${encodeURIComponent(conversationId)}&dir=${encodeURIComponent(key)}`);
      if (!ws.open || ws.conversationId !== conversationId) return;
      ws.tree.set(key, {entries: data.entries || [], loading: false, error: '', truncated: Boolean(data.truncated)});
    } catch (error) {
      if (!ws.open || ws.conversationId !== conversationId) return;
      ws.tree.set(key, {entries: existing?.entries || [], loading: false, error: wsApiError(error), truncated: false});
    }
    ws.lastSig = '';
    if (ws.open && wsTopView() === 'files') renderWorkspace();
  }

  function wsOnSearchInput(value) {
    const ws = wsState();
    ws.search.query = value;
    const clear = $('wsSearchClear');
    if (clear) clear.hidden = !value;
    if (ws.searchTimer) { clearTimeout(ws.searchTimer); ws.searchTimer = null; }
    const query = String(value || '').trim();
    ws.searchSeq += 1;
    if (!query) {
      ws.search.results = [];
      ws.search.loading = false;
      ws.search.error = '';
      renderWsFilesList();
      return;
    }
    ws.search.loading = true;
    ws.search.error = '';
    renderWsFilesList();
    ws.searchTimer = setTimeout(() => {
      ws.searchTimer = null;
      wsFetchSearch(query);
    }, 250);
  }

  async function wsFetchSearch(query) {
    const ws = wsState();
    const conversationId = ws.conversationId;
    const seq = ++ws.searchSeq;
    try {
      const data = await wsFetch(`api/execution/workspace-files?conversation=${encodeURIComponent(conversationId)}&q=${encodeURIComponent(query)}`);
      if (!ws.open || ws.conversationId !== conversationId || seq !== ws.searchSeq) return;
      ws.search.results = Array.isArray(data.items) ? data.items : [];
      ws.search.error = '';
    } catch (error) {
      if (!ws.open || ws.conversationId !== conversationId || seq !== ws.searchSeq) return;
      ws.search.results = [];
      ws.search.error = wsApiError(error);
    }
    ws.search.loading = false;
    if (ws.open && wsTopView() === 'files') renderWsFilesList();
  }

  function wsOpenPreviewTarget(filePath) {
    if (wsIsSplit()) openWorkspacePreviewInSide(filePath);
    else openWorkspacePreview(filePath);
  }

  function workspaceFileViewerOptions(data, filePath) {
    const resolvedPath = String(data.path || filePath);
    const markdown = isMarkdownPath(resolvedPath);
    const lineCount = Math.max(0, Number(data.lines) || 0);
    const meta = [`${countText(lineCount)} 行`, data.truncated ? '已截断' : ''].filter(Boolean).join(' · ');
    return {
      path: resolvedPath,
      title: splitPath(resolvedPath).name,
      meta,
      markdown,
      sourceText: String(data.text ?? ''),
      sourceNote: data.truncated ? '文件较大：已截断显示' : '',
      defaultMode: markdown ? 'preview' : 'source'
    };
  }

  async function openWorkspacePreview(filePath) {
    const ws = wsState();
    if (!filePath || !ws.conversationId) return;
    const {name} = splitPath(filePath);
    const seq = openFileViewer({path: filePath, title: name, meta: '读取中…', loading: true});
    if (!seq) return;
    try {
      const {response, data} = await fetchFilePreview(ws.conversationId, filePath);
      if (!response.ok || !data || data.ok === false) throw new Error(data?.error || `HTTP ${response.status}`);
      if (!state.fileViewer || state.fileViewer.seq !== seq) return;
      openFileViewer(workspaceFileViewerOptions(data, filePath));
    } catch (error) {
      if (!state.fileViewer || state.fileViewer.seq !== seq) return;
      openFileViewer({path: filePath, title: name, errorText: `无法预览文件：${String(error?.message || error)}`});
    }
  }

  async function openWorkspacePreviewInSide(filePath) {
    const ws = wsState();
    if (!filePath || !ws.conversationId) return;
    const {name} = splitPath(filePath);
    const seq = ++ws.previewSeq;
    ws.preview = {
      kind: 'file',
      key: `file:${filePath}`,
      path: filePath,
      scope: 'file',
      loading: true,
      errorText: '',
      view: null,
      title: name,
      meta: '读取中…'
    };
    ws.lastSig = '';
    renderWorkspace();
    try {
      const {response, data} = await fetchFilePreview(ws.conversationId, filePath);
      if (!response.ok || !data || data.ok === false) throw new Error(data?.error || `HTTP ${response.status}`);
      if (!ws.open || ws.previewSeq !== seq || !ws.preview) return;
      const options = workspaceFileViewerOptions(data, filePath);
      const view = buildViewerModel(options);
      if (!view) throw new Error('无法渲染文件');
      const meta = [splitPath(options.path).dir, options.meta].filter(Boolean).join(' · ');
      ws.preview = {...ws.preview, loading: false, view, title: options.title, meta};
    } catch (error) {
      if (!ws.open || ws.previewSeq !== seq || !ws.preview) return;
      ws.preview = {...ws.preview, loading: false, meta: '', errorText: `无法预览文件：${String(error?.message || error)}`};
    }
    if (ws.open && ws.previewSeq === seq) renderWsSide();
  }

  // ----- commits / commit detail / branches -----

  async function loadWsLog() {
    const ws = wsState();
    const conversationId = ws.conversationId;
    ws.commitsLoading = true;
    ws.commitsError = '';
    ws.lastSig = '';
    if (wsTopView() === 'commits') renderWorkspace();
    try {
      const data = await wsFetch(`api/execution/git/log?conversation=${encodeURIComponent(conversationId)}&limit=20`);
      if (!ws.open || ws.conversationId !== conversationId) return;
      ws.commits = data;
    } catch (error) {
      if (!ws.open || ws.conversationId !== conversationId) return;
      ws.commitsError = wsApiError(error);
    }
    if (!ws.open || ws.conversationId !== conversationId) return;
    ws.commitsLoading = false;
    ws.lastSig = '';
    if (wsTopView() === 'commits') renderWorkspace();
  }

  async function loadWsLogMore() {
    const ws = wsState();
    if (!ws.commits || ws.commitsLoading) return;
    const conversationId = ws.conversationId;
    const skip = (ws.commits.commits || []).length;
    ws.commitsLoading = true;
    ws.lastSig = '';
    if (wsTopView() === 'commits') renderWorkspace();
    try {
      const data = await wsFetch(`api/execution/git/log?conversation=${encodeURIComponent(conversationId)}&limit=20&skip=${skip}`);
      if (!ws.open || ws.conversationId !== conversationId) return;
      const seen = new Set((ws.commits.commits || []).map((item) => item.sha));
      const more = (data.commits || []).filter((item) => !seen.has(item.sha));
      ws.commits = {commits: [...(ws.commits.commits || []), ...more], ahead: data.ahead, hasMore: data.hasMore};
    } catch (error) {
      showCenterTip(wsApiError(error), 'error');
    }
    ws.commitsLoading = false;
    ws.lastSig = '';
    if (ws.open && wsTopView() === 'commits') renderWorkspace();
  }

  async function loadWsCommitDetail(sha) {
    const ws = wsState();
    if (!sha) { ws.commitDetailError = '缺少提交 ID'; return; }
    const conversationId = ws.conversationId;
    ws.commitDetailLoading = true;
    ws.commitDetailError = '';
    ws.commitDetail = null;
    ws.lastSig = '';
    if (wsTopView() === 'commit') renderWorkspace();
    try {
      const data = await wsFetch(`api/execution/git/commit?conversation=${encodeURIComponent(conversationId)}&sha=${encodeURIComponent(sha)}`);
      if (!ws.open || ws.conversationId !== conversationId) return;
      ws.commitDetail = data;
    } catch (error) {
      if (!ws.open || ws.conversationId !== conversationId) return;
      ws.commitDetailError = wsApiError(error);
    }
    if (!ws.open || ws.conversationId !== conversationId) return;
    ws.commitDetailLoading = false;
    ws.lastSig = '';
    if (wsTopView() === 'commit') renderWorkspace();
  }

  async function loadWsBranches() {
    const ws = wsState();
    const conversationId = ws.conversationId;
    ws.branchesLoading = true;
    ws.branchesError = '';
    ws.lastSig = '';
    if (wsTopView() === 'branches') renderWorkspace();
    try {
      const data = await wsFetch(`api/execution/git/branches?conversation=${encodeURIComponent(conversationId)}`);
      if (!ws.open || ws.conversationId !== conversationId) return;
      ws.branches = data;
    } catch (error) {
      if (!ws.open || ws.conversationId !== conversationId) return;
      ws.branchesError = wsApiError(error);
    }
    if (!ws.open || ws.conversationId !== conversationId) return;
    ws.branchesLoading = false;
    ws.lastSig = '';
    if (wsTopView() === 'branches') renderWorkspace();
  }

  async function wsPerformCheckout(name) {
    const ws = wsState();
    if (ws.busy) return;
    ws.busy = 'checkout';
    ws.lastSig = '';
    showGlobalBusy(WS_BUSY_LABELS.checkout);
    renderWorkspace();
    let result = null;
    try {
      result = await wsFetch('api/execution/git/checkout', {method: 'POST', body: {conversation: ws.conversationId, branch: name}});
    } catch (error) {
      if (error?.payload?.status) ws.status = error.payload.status;
      ws.busy = '';
      ws.lastSig = '';
      hideGlobalBusy();
      showCenterTip(wsApiError(error), 'error');
      renderWorkspace();
      return;
    }
    if (result?.status) ws.status = result.status;
    ws.busy = '';
    hideGlobalBusy();
    showCenterTip(`已切换到 ${name}`, 'info');
    workspaceBackToView('source');
  }

  function wsCheckoutBranch(name) {
    const ws = wsState();
    const status = ws.status;
    const dirty = Boolean(status && (status.totals.unstaged + status.totals.staged + status.totals.conflicted) > 0);
    if (!dirty) { wsPerformCheckout(name); return; }
    openConfirmDialog({
      title: '切换分支',
      message: `切换到 ${name}？当前有未提交的更改。`,
      detail: '若更改会与目标分支冲突，git 将拒绝切换。',
      confirmLabel: '切换分支',
      danger: true,
      onConfirm: async () => {
        const result = await wsFetch('api/execution/git/checkout', {method: 'POST', body: {conversation: state.workspace.conversationId, branch: name}});
        if (result?.status) state.workspace.status = result.status;
      },
      afterConfirm: () => { workspaceBackToView('source'); }
    });
  }

  // ----- checks / PR -----

  async function loadWsPr({fresh = false} = {}) {
    const ws = wsState();
    const conversationId = ws.conversationId;
    ws.prLoading = true;
    ws.prError = '';
    ws.lastSig = '';
    if (wsTopView() === 'checks' || (wsTopView() === 'source' && ws.sourceTab === 'pr')) renderWorkspace();
    try {
      const data = await wsFetch(`api/execution/git/pr?conversation=${encodeURIComponent(conversationId)}${fresh ? '&fresh=1' : ''}`);
      if (!ws.open || ws.conversationId !== conversationId) return;
      ws.pr = data;
    } catch (error) {
      if (!ws.open || ws.conversationId !== conversationId) return;
      ws.prError = wsApiError(error);
    }
    if (!ws.open || ws.conversationId !== conversationId) return;
    ws.prLoading = false;
    ws.lastSig = '';
    if (wsTopView() === 'checks' || (wsTopView() === 'source' && ws.sourceTab === 'pr') || wsTopView() === 'hub') renderWorkspace();
  }

  function appendWsPrContent(container) {
    const ws = wsState();
    if (ws.prError) { container.append(el('div', 'cx-ws-error', ws.prError)); return; }
    if (!ws.pr) { container.append(wsLoadingNode(ws.prLoading ? '正在查询 PR…' : '正在加载…')); return; }
    const data = ws.pr;
    if (!data.available) {
      const guide = el('div', 'cx-ws-pr-guide');
      guide.append(el('div', 'cx-ws-pr-guide-title', '检查项不可用'));
      guide.append(el('div', 'cx-ws-pr-guide-text', data.message || 'GitHub CLI 不可用'));
      if (data.reason === 'gh_missing') guide.append(el('div', 'cx-ws-pr-guide-code', '安装后执行：gh auth login'));
      else if (data.reason === 'gh_unauthenticated') guide.append(el('div', 'cx-ws-pr-guide-code', '在电脑上执行：gh auth login'));
      container.append(guide);
      return;
    }
    const pr = data.pr;
    if (!pr) { container.append(el('div', 'cx-ws-empty', '当前分支还没有关联 PR')); return; }
    const summary = el('div', 'cx-ws-pr');
    const titleRow = el('div', 'cx-ws-pr-title');
    const stateBadge = el('span', 'cx-ws-pr-state', pr.state === 'OPEN' ? '打开' : pr.state === 'MERGED' ? '已合并' : pr.state === 'CLOSED' ? '已关闭' : (pr.state || 'PR'));
    stateBadge.dataset.state = pr.state || '';
    titleRow.append(stateBadge, el('span', 'cx-ws-pr-number', `#${pr.number}`), el('span', 'cx-ws-pr-name', pr.title || ''));
    summary.append(titleRow);
    const meta = el('div', 'cx-ws-pr-meta');
    meta.append(el('span', '', `${pr.headRefName || ''} → ${pr.baseRefName || ''}`));
    if (pr.url) {
      const link = el('a', 'cx-ws-link', '在 GitHub 上打开');
      link.href = pr.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      meta.append(link);
    }
    summary.append(meta);
    const checks = pr.checks || {state: 'none', failing: [], pending: [], passed: [], neutral: []};
    let any = false;
    for (const [key, label] of [['failing', '失败'], ['pending', '等待'], ['passed', '通过'], ['neutral', '中性']]) {
      const list = checks[key] || [];
      if (!list.length) continue;
      any = true;
      const section = el('div', 'cx-ws-checks');
      section.append(el('div', 'cx-ws-checks-head', `${label} ${list.length}`));
      for (const item of list) {
        const row = el('div', 'cx-ws-check-row');
        const dot = el('span', 'cx-ws-check-dot');
        dot.dataset.state = key;
        row.append(dot);
        const copy = el('div', 'cx-ws-row-copy');
        copy.append(el('span', 'cx-ws-check-name', item.name));
        if (item.workflow) copy.append(el('span', 'cx-ws-row-path', item.workflow));
        row.append(copy);
        if (item.url) {
          const link = el('a', 'cx-ws-link', '打开');
          link.href = item.url;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          row.append(link);
        }
        section.append(row);
      }
      summary.append(section);
    }
    if (!any) summary.append(el('div', 'cx-ws-empty', '无检查项'));
    container.append(summary);
  }

  // ----- views: checks / commits / commit detail / branches -----

  function renderWsChecks(container) {
    const ws = wsState();
    const card = el('div', 'cx-ws-section');
    const wrap = el('div', 'cx-ws-prwrap');
    appendWsPrContent(wrap);
    card.append(wrap);
    container.append(card);
    if (!ws.pr && !ws.prLoading && !ws.prError) loadWsPr();
  }

  function renderWsCommits(container) {
    const ws = wsState();
    if (ws.commitsError) { container.append(wsErrorCard(ws.commitsError, () => loadWsLog())); return; }
    const data = ws.commits;
    if (!data) { container.append(wsLoadingCard('正在读取提交记录…')); return; }
    const section = el('div', 'cx-ws-section');
    if (!(data.commits || []).length) {
      section.append(el('div', 'cx-ws-empty', '暂无提交'));
      container.append(section);
      return;
    }
    (data.commits || []).forEach((commit, index) => {
      const row = el('div', 'cx-ws-row is-tap');
      const glyph = el('span', 'cx-ws-glyph');
      glyph.append(svgIcon('check'));
      row.append(glyph);
      const copy = el('div', 'cx-ws-row-copy');
      copy.append(el('span', 'cx-ws-row-name', commit.subject || '（无提交信息）'));
      const metaParts = [commit.author || '', wsDateText(commit.date), commit.short].filter(Boolean);
      copy.append(el('span', 'cx-ws-row-path', metaParts.join(' · ')));
      row.append(copy);
      if (index < (data.ahead || 0)) row.append(el('span', 'cx-ws-row-tag', '未推送'));
      if (commit.isHead) row.append(el('span', 'cx-ws-row-tag cx-ws-row-tag-ok', 'HEAD'));
      row.addEventListener('click', () => workspacePush('commit', {sha: commit.sha}));
      section.append(row);
    });
    container.append(section);
    if (data.hasMore) {
      const more = el('button', 'cx-ws-btn cx-ws-more-btn', ws.commitsLoading ? '加载中…' : '加载更多');
      more.type = 'button';
      more.disabled = ws.commitsLoading;
      more.addEventListener('click', loadWsLogMore);
      container.append(more);
    }
  }

  function renderWsCommitDetail(container) {
    const ws = wsState();
    if (ws.commitDetailError) {
      const sha = wsTopEntry().params?.sha || '';
      container.append(wsErrorCard(ws.commitDetailError, () => loadWsCommitDetail(sha)));
      return;
    }
    const detail = ws.commitDetail;
    if (!detail) { container.append(wsLoadingCard('正在读取提交详情…')); return; }
    const commit = detail.commit;
    const card = el('div', 'cx-ws-section cx-ws-commitcard');
    const head = el('div', 'cx-ws-commitcard-head');
    head.append(el('div', 'cx-ws-commitcard-subject', commit.subject || '（无提交信息）'));
    if (commit.body) head.append(el('div', 'cx-ws-commitcard-body', commit.body));
    card.append(head);
    const meta = el('div', 'cx-ws-commitcard-meta');
    if (commit.author) meta.append(el('span', '', commit.author));
    const dateText = wsDateText(commit.date);
    if (dateText) meta.append(el('span', '', dateText));
    meta.append(el('span', 'cx-mono', commit.short));
    if (detail.pushed === true) meta.append(el('span', 'cx-ws-row-tag cx-ws-row-tag-ok', '已推送'));
    else if (detail.pushed === false) meta.append(el('span', 'cx-ws-row-tag', '未推送'));
    card.append(meta);
    container.append(card);
    const section = el('div', 'cx-ws-section');
    section.append(el('div', 'cx-ws-section-head', `文件 ${(detail.files || []).length}`));
    for (const file of detail.files || []) {
      section.append(wsFileRow({...file, commit: commit.sha}, 'commit'));
    }
    container.append(section);
  }

  function renderWsBranches(container) {
    const ws = wsState();
    if (ws.branchesError) { container.append(wsErrorCard(ws.branchesError, () => loadWsBranches())); return; }
    const data = ws.branches;
    if (!data) { container.append(wsLoadingCard('正在读取分支…')); return; }
    const section = el('div', 'cx-ws-section');
    for (const branch of data.branches || []) {
      const row = el('div', 'cx-ws-row');
      const icon = el('span', 'cx-ws-glyph');
      icon.append(svgIcon('branch'));
      row.append(icon);
      const copy = el('div', 'cx-ws-row-copy');
      copy.append(el('span', 'cx-ws-row-name', branch.name));
      const metaParts = [];
      if (branch.upstream) metaParts.push(branch.upstream);
      else metaParts.push('未发布');
      if (branch.occupiedBy) metaParts.push('已在其他工作区签出');
      copy.append(el('span', 'cx-ws-row-path', metaParts.join(' · ')));
      row.append(copy);
      if (branch.current) {
        row.append(el('span', 'cx-ws-row-tag cx-ws-row-tag-ok', '当前'));
      } else if (branch.occupiedBy) {
        row.classList.add('is-disabled');
      } else {
        row.classList.add('is-tap');
        row.addEventListener('click', () => wsCheckoutBranch(branch.name));
      }
      section.append(row);
    }
    container.append(section);
  }

  function toggleMdPreview(key) {
    if (state.mdPreview.has(key)) state.mdPreview.delete(key);
    else state.mdPreview.add(key);
  }

  function renderWriteCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const path = args.path || '';
    const change = call.change || null;
    const knownBefore = Boolean(change?.knownBefore);
    const markdown = isMarkdownPath(path);
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const details = makeFold('cx-card cx-file', key, {open: foldOpen(key, openKeys, firstTime && error), locked: toolCardLocked(pending, error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    const stats = [];
    if (knownBefore) {
      const added = Number(change?.added) || 0;
      const removed = Number(change?.removed) || 0;
      if (added) stats.push({cls: 'add', text: `+${countText(added)}`});
      if (removed) stats.push({cls: 'del', text: `-${countText(removed)}`});
      if (!added && !removed) stats.push({cls: 'muted', text: '无变更'});
    } else {
      const added = Number(change?.added) || Math.max(0, Number(args.contentsLines) || 0);
      stats.push({cls: 'add', text: `+${countText(added)}`});
    }
    const meta = pending ? '写入中…' : (error ? '写入失败' : (Number(call.durationMs) > 0 ? durationText(call.durationMs) : ''));
    const actions = [];
    if (!pending && !error) {
      if (markdown) {
        actions.push({
          label: state.mdPreview.has(key) ? '差异' : '预览',
          title: '切换 Markdown 预览 / 变更差异',
          onClick: (button) => {
            toggleMdPreview(key);
            button.textContent = state.mdPreview.has(key) ? '差异' : '预览';
            refreshFoldBody(details);
          }
        });
      }
      actions.push({
        label: '全屏',
        title: '全屏查看（代码高亮 / 前后变更）',
        onClick: () => openWithDetail(call, (view) => {
          const fullFields = fieldsOf(view);
          const after = fullFields.contents || {text: '', truncated: false, length: 0};
          const afterText = after.text || '';
          const lines = splitLines(afterText);
          const totalLines = Math.max(lines.length, Number(fullFields.contentsLines) || 0);
          const changeView = view.change || null;
          const known = Boolean(changeView?.knownBefore);
          const beforeText = known ? (changeView.before || '') : '';
          openFileViewer({
            path,
            meta: `${countText(totalLines)} 行${Number(call.durationMs) > 0 ? ` · ${durationText(call.durationMs)}` : ''}`,
            markdown,
            sourceText: afterText,
            sourceNote: after.truncated ? `文件内容较长：显示前 ${countText(afterText.length)} / 共 ${countText(after.length)} 字符（共 ${countText(totalLines)} 行）` : '',
            lineStart: 1,
            defaultMode: known ? 'diff' : (markdown ? 'preview' : 'source'),
            diff: viewerDiff(beforeText, afterText, path, known ? '' : '未找到变更前内容，按新增内容展示')
          });
        })
      });
    }
    details.append(fileSummary({
      path,
      stats,
      meta,
      metaState: pending ? 'waiting' : (error ? 'error' : ''),
      actions,
      op: knownBefore ? 'edit' : 'create'
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      renderWithDetail(container, call.detailKey || callKey(round, call), call.detailHash || '', (target, detail) => {
        target.textContent = '';
        const view = mergeCallView(call, detail);
        const fullFields = fieldsOf(view);
        const contents = fullFields.contents || {text: '', truncated: false, length: 0};
        const afterText = contents.text || '';
        const lines = splitLines(afterText);
        const totalLines = Math.max(lines.length, Number(fullFields.contentsLines) || 0);
        const changeView = view.change || null;
        const known = Boolean(changeView?.knownBefore);
        const beforeText = known ? (changeView.before || '') : '';
        const rows = computeLineDiffRows(beforeText, afterText);
        if (!lines.length) {
          target.append(el('div', 'cx-empty-body', pending ? '等待写入…' : '（空文件）'));
        } else if (markdown && state.mdPreview.has(key)) {
          const preview = el('div', 'cx-md cx-md-doc-preview');
          preview.append(renderMarkdown(afterText));
          target.append(preview);
        } else if (!rows.some((row) => row.type !== 'same')) {
          target.append(el('div', 'cx-empty-body', '（内容无变化）'));
        } else {
          const diff = el('div', 'cx-diff');
          const more = appendDiffRows(diff, rows, {onlyChanges: true, cap: LINE_CAP});
          target.append(diff);
          if (more) appendNote(target, `仅预览前 ${countText(LINE_CAP)} 行变更，共 ${countText(more)} 行变更`);
        }
        if (contents.truncated) appendNote(target, `文件内容较长：仅显示前 ${countText(afterText.length)} / 共 ${countText(contents.length)} 字符（共 ${countText(totalLines)} 行）`);
        if (error && view.result?.text) {
          target.append(el('div', 'cx-section-label', '错误'));
          const err = el('pre', 'cx-error-text');
          err.textContent = view.result.text;
          target.append(err);
        }
      });
    });
    return details;
  }

  function renderReplaceCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const path = args.path || '';
    const change = call.change || null;
    const fullKnown = Boolean(change?.fullKnown);
    const markdown = isMarkdownPath(path);
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const details = makeFold('cx-card cx-file cx-replace', key, {open: foldOpen(key, openKeys, firstTime && error), locked: toolCardLocked(pending, error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    const stats = [];
    const added = Number(change?.added) || 0;
    const removed = Number(change?.removed) || 0;
    if (added) stats.push({cls: 'add', text: `+${countText(added)}`});
    if (removed) stats.push({cls: 'del', text: `-${countText(removed)}`});
    stats.push({cls: 'muted', text: args.replaceAll ? '全部替换' : '替换'});
    const meta = pending ? '替换中…' : (error ? '替换失败' : (Number(call.durationMs) > 0 ? durationText(call.durationMs) : ''));
    const actions = [];
    if (!pending && !error) {
      if (markdown) {
        actions.push({
          label: state.mdPreview.has(key) ? '差异' : '预览',
          title: '切换 Markdown 预览 / 变更差异',
          onClick: (button) => {
            toggleMdPreview(key);
            button.textContent = state.mdPreview.has(key) ? '差异' : '预览';
            refreshFoldBody(details);
          }
        });
      }
      actions.push({
        label: '全屏',
        title: '全屏查看（代码高亮 / 前后变更）',
        onClick: () => openWithDetail(call, (view) => {
          const fullFields = fieldsOf(view);
          const changeView = view.change || null;
          const known = Boolean(changeView?.fullKnown);
          const beforeText = known ? (changeView.before || '') : (fullFields.oldString?.text || '');
          const afterText = known ? (changeView.after || '') : (fullFields.newString?.text || '');
          openFileViewer({
            path,
            meta: `${fullFields.replaceAll ? '全部替换' : '替换'}${Number(call.durationMs) > 0 ? ` · ${durationText(call.durationMs)}` : ''}`,
            markdown,
            sourceText: afterText,
            sourceNote: known ? '' : '未读取到完整文件，源码视图仅显示替换后的新片段',
            lineStart: 1,
            defaultMode: 'diff',
            diff: viewerDiff(beforeText, afterText, path, known ? '基于已读取的完整文件内容' : '按替换片段展示前后变更')
          });
        })
      });
    }
    details.append(fileSummary({
      path,
      stats,
      meta,
      metaState: pending ? 'waiting' : (error ? 'error' : ''),
      actions,
      op: 'edit'
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      renderWithDetail(container, call.detailKey || callKey(round, call), call.detailHash || '', (target, detail) => {
        target.textContent = '';
        const view = mergeCallView(call, detail);
        const fullFields = fieldsOf(view);
        const changeView = view.change || null;
        const known = Boolean(changeView?.fullKnown);
        const beforeText = known ? (changeView.before || '') : (fullFields.oldString?.text || '');
        const afterText = known ? (changeView.after || '') : (fullFields.newString?.text || '');
        const rows = computeLineDiffRows(beforeText, afterText);
        if (markdown && state.mdPreview.has(key)) {
          const preview = el('div', 'cx-md cx-md-doc-preview');
          preview.append(renderMarkdown(afterText));
          target.append(preview);
          if (!known) appendNote(target, '未读取到完整文件，仅预览替换后的新片段');
        } else if (!rows.some((row) => row.type !== 'same')) {
          target.append(el('div', 'cx-empty-body', '（替换前后完全一致）'));
        } else {
          const box = el('div', 'cx-diff');
          const more = appendDiffRows(box, rows, {onlyChanges: true, cap: LINE_CAP});
          target.append(box);
          if (more) appendNote(target, `仅预览前 ${countText(LINE_CAP)} 行变更，共 ${countText(more)} 行变更`);
          const notes = [];
          const firstChange = rows.find((row) => row.type !== 'same');
          if (firstChange) {
            const line = firstChange.type === 'del' ? firstChange.oldNum : firstChange.newNum;
            if (line && line > 1) notes.push(`第 ${line} 行起变更`);
          }
          if (fullFields.replaceAll) notes.push('replace_all：全部匹配位置替换');
          if (!known) notes.push('未读取到完整文件，按替换片段展示');
          if (notes.length) appendNote(target, notes.join(' · '));
        }
        const oldField = fullFields.oldString || {text: '', truncated: false, length: 0};
        const newField = fullFields.newString || {text: '', truncated: false, length: 0};
        if (oldField.truncated || newField.truncated) {
          appendNote(target, `替换文本较长：旧 ${countText((oldField.text || '').length)}/${countText(oldField.length)} 字符，新 ${countText((newField.text || '').length)}/${countText(newField.length)} 字符`);
        }
        if (error && view.result?.text) {
          target.append(el('div', 'cx-section-label', '错误'));
          const err = el('pre', 'cx-error-text');
          err.textContent = view.result.text;
          target.append(err);
        }
      });
    });
    return details;
  }

  function renderDeleteCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const path = args.path || '';
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const details = makeFold('cx-card cx-file cx-delete', key, {open: foldOpen(key, openKeys, firstTime && error), locked: toolCardLocked(pending, error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    const approval = pending ? approvalForCall(call) : null;
    const waitingApproval = Boolean(approval) && !approvalDecision(approval);
    details.append(fileSummary({
      path,
      stats: [],
      meta: pending ? (waitingApproval ? '等待授权…' : '删除中…') : (error ? '删除失败' : (Number(call.durationMs) > 0 ? durationText(call.durationMs) : '')),
      metaState: pending ? 'waiting' : (error ? 'error' : ''),
      op: 'delete'
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      renderWithDetail(container, call.detailKey || callKey(round, call), call.detailHash || '', (target, detail) => {
        target.textContent = '';
        const view = mergeCallView(call, detail);
        const resultText = view.result?.text || '';
        if (pending && !resultText) target.append(el('div', 'cx-empty-body', waitingApproval ? '等待授权后执行删除…' : '等待删除结果…'));
        else appendPre(target, resultText || '（空）');
        if (view.result?.truncated) appendNote(target, `结果较长：显示前 ${countText(resultText.length)} / 共 ${countText(view.result.length)} 字符`);
      });
    });
    return details;
  }

  function renderReadCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const path = args.path || '';
    const preview = call.preview || {};
    const lineCount = Number.isFinite(Number(preview.resultLines)) ? Number(preview.resultLines) : 0;
    const markdown = isMarkdownPath(path);
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const details = makeFold('cx-card cx-file cx-read', key, {open: foldOpen(key, openKeys, firstTime && error), locked: toolCardLocked(pending, error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    const offset = args.offset > 0 ? args.offset : 0;
    const limit = args.limit > 0 ? args.limit : 0;
    const startLine = offset > 0 ? offset : 1;
    const hints = [];
    if (pending) hints.push('读取中…');
    else if (error) hints.push('读取失败');
    else {
      if (offset || limit) {
        const start = offset || 1;
        hints.push(limit ? `${countText(start)}–${countText(start + Math.max(lineCount, 1) - 1)} 行` : `第 ${countText(start)} 行起 · ${countText(lineCount)} 行`);
      } else {
        hints.push(`${countText(lineCount)} 行`);
      }
      if (Number(call.durationMs) > 0) hints.push(durationText(call.durationMs));
    }
    const actions = [];
    if (!pending && !error) {
      if (markdown && lineCount) {
        actions.push({
          label: state.mdPreview.has(key) ? '源码' : '预览',
          title: '切换 Markdown 预览 / 源码',
          onClick: (button) => {
            toggleMdPreview(key);
            button.textContent = state.mdPreview.has(key) ? '源码' : '预览';
            refreshFoldBody(details);
          }
        });
      }
      actions.push({
        label: '全屏',
        title: markdown ? '全屏查看（Markdown 预览 / 源码）' : '全屏查看（代码语法高亮）',
        onClick: () => openWithDetail(call, (view) => {
          const resultText = view.result?.text || '';
          const lines = splitLines(resultText);
          openFileViewer({
            path,
            meta: `${countText(lines.length)} 行${Number(call.durationMs) > 0 ? ` · ${durationText(call.durationMs)}` : ''}`,
            markdown,
            sourceText: resultText,
            sourceNote: view.result?.truncated ? `内容较长：显示前 ${countText(resultText.length)} / 共 ${countText(view.result.length)} 字符` : '',
            lineStart: startLine,
            defaultMode: markdown ? 'preview' : 'source'
          });
        })
      });
    }
    details.append(fileSummary({
      path,
      stats: [{cls: 'muted', text: hints.join(' · ')}],
      actions,
      op: 'read'
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      renderWithDetail(container, call.detailKey || callKey(round, call), call.detailHash || '', (target, detail) => {
        target.textContent = '';
        const view = mergeCallView(call, detail);
        const text = view.result?.text || '';
        const lines = splitLines(text);
        if (error && text) {
          const err = el('pre', 'cx-error-text');
          err.textContent = text;
          target.append(err);
          return;
        }
        if (!lines.length) {
          target.append(el('div', 'cx-empty-body', pending ? '等待读取结果…' : '（空文件）'));
          return;
        }
        if (markdown && state.mdPreview.has(key)) {
          const previewBox = el('div', 'cx-md cx-md-doc-preview');
          previewBox.append(renderMarkdown(text));
          target.append(previewBox);
          if (offset || limit) appendNote(target, `预览仅包含本次读取范围（第 ${countText(startLine)} 行起）`);
          if (view.result?.truncated) appendNote(target, `内容较长：显示前 ${countText(text.length)} / 共 ${countText(view.result.length)} 字符`);
          return;
        }
        const box = el('div', 'cx-code-body');
        const shown = Math.min(lines.length, LINE_CAP);
        for (let i = 0; i < shown; i += 1) {
          const row = el('div', 'cx-code-line');
          row.append(el('span', 'cx-code-num', String(startLine + i)));
          row.append(el('span', 'cx-code-text', lines[i]));
          box.append(row);
        }
        target.append(box);
        if (lines.length > LINE_CAP) appendNote(target, `仅预览前 ${countText(LINE_CAP)} 行，共 ${countText(lines.length)} 行`);
        if (view.result?.truncated) appendNote(target, `内容较长：显示前 ${countText(text.length)} / 共 ${countText(view.result.length)} 字符`);
      });
    });
    return details;
  }

  function renderShellCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const preview = call.preview || {};
    const description = String(args.description ?? '').trim();
    const commandHead = preview.commandHead || firstNonEmptyLine(args.command?.text || '');
    const hasCommand = Boolean(commandHead || Number(args.command?.length) > 0);
    const hasResult = Number(call.result?.length) > 0 || callIsPending(call);
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const details = makeFold('cx-card cx-shell', key, {open: foldOpen(key, openKeys, firstTime && (pending || error)), locked: toolCardLocked(pending, error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    const status = toolStatusMeta(call);
    const actions = [];
    if (hasCommand || hasResult) {
      actions.push({
        label: '全屏',
        title: '全屏查看终端（命令与输出高亮）',
        onClick: () => openWithDetail(call, (view) => {
          const fullFields = fieldsOf(view);
          const commandField = fullFields.command || {text: '', truncated: false, length: 0};
          const command = commandField.text || '';
          const resultText = view.result?.text || '';
          openFileViewer({
            title: description || firstNonEmptyLine(command) || '终端命令',
            badge: 'TERM',
            meta: status.text,
            defaultMode: 'terminal',
            terminal: {
              command,
              output: resultText,
              error,
              note: [
                commandField.truncated ? `命令较长：显示前 ${countText(command.length)} / 共 ${countText(commandField.length)} 字符` : '',
                view.result?.truncated ? `输出较长：显示前 ${countText(resultText.length)} / 共 ${countText(view.result.length)} 字符` : ''
              ].filter(Boolean).join(' · ')
            }
          });
        })
      });
    }
    details.append(cardSummary({
      icon: 'terminal',
      title: description || commandHead || '命令',
      sub: description ? commandHead : '',
      meta: status.text,
      metaState: status.state,
      actions
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      renderWithDetail(container, call.detailKey || callKey(round, call), call.detailHash || '', (target, detail) => {
        target.textContent = '';
        const view = mergeCallView(call, detail);
        const fullFields = fieldsOf(view);
        const commandField = fullFields.command || {text: '', truncated: false, length: 0};
        const command = commandField.text || '';
        const resultText = view.result?.text || '';
        if (command) {
          const cmd = el('div', 'cx-shell-cmd');
          cmd.append(el('span', 'cx-shell-prompt', '$'));
          const cmdText = el('span', 'cx-shell-command');
          appendTerminalTokens(cmdText, command, 'command');
          cmd.append(cmdText);
          target.append(cmd);
        }
        if (pending && !resultText) {
          target.append(el('div', 'cx-empty-body', '等待命令输出…'));
        } else if (error) {
          if (resultText) appendTerminalOutput(target, resultText, {className: 'cx-error-text', error: true});
          else {
            const err = el('pre', 'cx-error-text');
            err.textContent = '（无输出）';
            target.append(err);
          }
        } else if (!resultText) {
          target.append(el('div', 'cx-empty-body', '（无输出）'));
        } else {
          appendTerminalOutput(target, resultText);
        }
        if (commandField.truncated) appendNote(target, `命令较长：显示前 ${countText(command.length)} / 共 ${countText(commandField.length)} 字符`);
        if (view.result?.truncated) appendNote(target, `输出较长：显示前 ${countText(resultText.length)} / 共 ${countText(view.result.length)} 字符`);
      });
    });
    return details;
  }

  function renderSearchCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const preview = call.preview || {};
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    let icon = 'search';
    let title = call.summary || call.name || '搜索';
    let sub = '';
    if (call.name === 'Grep') {
      title = `Grep ${args.pattern ? `“${String(args.pattern)}”` : ''}`.trim();
      sub = shortPathText(args.path || '');
    } else if (call.name === 'Glob') {
      title = `Glob ${String(args.globPattern || args.pattern || '')}`.trim();
      sub = shortPathText(args.targetDirectory || args.path || '');
    } else if (call.name === 'WebSearch') {
      title = `搜索 ${String(args.searchTerm || args.query || preview.queryHead || '')}`.trim();
    } else if (call.name === 'WebFetch') {
      icon = 'globe';
      title = '抓取网页';
      sub = String(args.url || '');
    }
    const lineCount = Number.isFinite(Number(preview.resultLines)) ? Number(preview.resultLines) : 0;
    const status = toolStatusMeta(call);
    const meta = pending ? status.text
      : error ? status.text
        : `${countText(lineCount)} 行${Number(call.durationMs) > 0 ? ` · ${durationText(call.durationMs)}` : ''}`;
    const details = makeFold('cx-card cx-search', key, {open: foldOpen(key, openKeys, firstTime && error), locked: toolCardLocked(pending, error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    details.append(cardSummary({icon, title, sub, meta, metaState: pending ? 'waiting' : (error ? 'error' : '')}));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      renderWithDetail(container, call.detailKey || callKey(round, call), call.detailHash || '', (target, detail) => {
        target.textContent = '';
        appendArgsResult(target, mergeCallView(call, detail));
      });
    });
    return details;
  }

  function taskDetailBuilder(call) {
    const pending = callIsPending(call);
    const error = callIsError(call);
    return (container) => {
      renderWithDetail(container, call.detailKey || '', call.detailHash || '', (target, detail) => {
        target.textContent = '';
        const view = mergeCallView(call, detail);
        const fields = fieldsOf(view);
        const promptField = fields.prompt || {text: '', truncated: false, length: 0};
        target.append(el('div', 'cx-section-label', '提示词（prompt）'));
        appendPre(target, promptField.text || '（无）', {wrap: true});
        if (promptField.truncated) appendNote(target, `提示词较长：显示前 ${countText(promptField.text.length)} / 共 ${countText(promptField.length)} 字符`);
        const resultText = view.result?.text || '';
        target.append(el('div', 'cx-section-label', error ? '结果（错误）' : '结果'));
        if (pending && !resultText) target.append(el('div', 'cx-empty-body', '等待子代理完成…'));
        else if (error) {
          const err = el('pre', 'cx-error-text');
          err.textContent = resultText || '（空）';
          target.append(err);
        } else appendPre(target, resultText || '（空）', {taskResult: true});
        if (view.result?.truncated) appendNote(target, `结果较长：显示前 ${countText(resultText.length)} / 共 ${countText(view.result.length)} 字符`);
      });
    };
  }

  function renderTaskCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const preview = call.preview || {};
    const description = String(args.description || '').trim() || '子代理任务';
    const sub = call.subagent || null;
    const pending = callIsPending(call);
    const error = callIsError(call);
    const cancelled = !sub && Boolean(preview.resultCancelled);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const builder = taskDetailBuilder(call);

    if (sub) {
      const card = el('div', 'cx-task');
      card.dataset.state = sub.running ? 'running' : (error ? 'error' : (pending ? 'waiting' : 'done'));
      if (call.id) card.dataset.taskCallId = String(call.id);
      if (sub.conversationId) card.dataset.subagentId = String(sub.conversationId);
      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'cx-task-main';
      main.title = `打开子代理会话：${sub.title || description}`;
      main.append(iconSpan('sparkle', 'cx-task-icon'));
      main.append(el('span', 'cx-task-chip', '子代理'));
      main.append(el('span', 'cx-task-title', sub.title || description));
      const meta = el('span', 'cx-task-meta');
      if (sub.running) meta.append(spinnerSpan());
      meta.append(el('span', '', sub.running ? '子代理运行中' : pending ? '等待子代理' : error ? '失败' : '已完成'));
      if (sub.durationMs !== null && sub.durationMs !== undefined) meta.append(el('span', '', durationText(sub.durationMs)));
      main.append(meta);
      main.append(el('span', 'cx-task-go', '查看子代理 →'));
      main.addEventListener('click', () => navigateTo(sub.conversationId));
      card.append(main);
      const details = makeFold('cx-task-more', key, {open: foldOpen(key, openKeys, false, {ignoreDensity: true}), locked: toolCardLocked(pending, error)});
      const summary = document.createElement('summary');
      const chev = el('span', 'cx-chevron');
      chev.append(svgIcon('chevron'));
      summary.append(chev, el('span', '', '任务详情（提示词与结果）'));
      details.append(summary);
      const body = el('div', 'cx-task-more-body');
      body.dataset.body = '';
      details.append(body);
      state.folds.set(key, builder);
      card.append(details);
      return card;
    }

    const card = makeFold('cx-card cx-task-card', key, {open: foldOpen(key, openKeys, firstTime && (pending || error)), locked: toolCardLocked(pending, error)});
    if (pending) card.dataset.state = 'pending';
    else if (error) card.dataset.state = 'error';
    card.append(cardSummary({
      icon: 'sparkle',
      chip: '子代理',
      title: description,
      meta: pending ? '等待子代理' : cancelled ? '已取消' : error ? '失败' : '已完成',
      metaState: pending ? 'waiting' : (error ? 'error' : '')
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    card.append(body);
    state.folds.set(key, builder);
    return card;
  }

  function renderAskCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const preview = call.preview || {};
    let questions = [];
    if (args.questionsRaw) {
      try { const parsed = JSON.parse(args.questionsRaw || '[]'); if (Array.isArray(parsed)) questions = parsed; } catch { questions = []; }
    }
    const questionText = (question) => String(question?.prompt || question?.question || question?.title || question?.id || '');
    const formTitle = String(args.title || '').trim();
    const firstQuestion = formTitle || questionText(questions[0]) || preview.firstQuestion || '提问';
    const pending = callIsPending(call);
    const error = callIsError(call);
    const interaction = pendingInteractionForCall(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    if (!pending) {
      if (call.id) state.answeredCalls.delete(call.id);
      const existingDraftKey = [...state.askDrafts.entries()].find(([, draft]) => draft.toolCallId === call.id);
      if (existingDraftKey) state.askDrafts.delete(existingDraftKey[0]);
    }
    const details = makeFold('cx-card cx-ask', key, {open: foldOpen(key, openKeys, firstTime && error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    const status = toolStatusMeta(call);
    const answerStatus = interaction
      ? (state.answering === interaction.interactionId ? '提交中…'
        : state.answeredInteractions.has(interaction.interactionId) ? '已提交' : '等待回答')
      : status.text;
    details.append(cardSummary({
      icon: 'question',
      title: `向用户提问 · ${firstQuestion}`,
      meta: answerStatus,
      metaState: interaction ? 'waiting' : status.state
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    const paintBody = (target, view, questionList) => {
      target.textContent = '';
      if (!questionList.length) appendPre(target, prettyArgs(view.args?.text || ''));
      for (const question of questionList) {
        const wrap = el('div', 'cx-ask-q');
        wrap.append(el('div', 'cx-ask-question', questionText(question)));
        const options = Array.isArray(question?.options) ? question.options : [];
        if (options.length) {
          const row = el('div', 'cx-ask-options');
          for (const option of options) row.append(el('span', 'cx-ask-option', String(option?.label || option?.id || option || '')));
          wrap.append(row);
        }
        target.append(wrap);
      }
      const resultText = view.result?.text || '';
      target.append(el('div', 'cx-section-label', '回答'));
      if (pending && !resultText) {
        const hint = call.id && state.answeredCalls.has(call.id)
          ? '回答已提交，等待会话继续…'
          : interaction ? '请在输入框上方的提问面板中作答' : '等待用户回答…';
        target.append(el('div', 'cx-empty-body', hint));
        return;
      }
      if (!resultText) {
        target.append(el('div', 'cx-empty-body', '（空）'));
        return;
      }
      const answerLines = resultText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const mapped = answerLines.map((line) => {
        const at = line.indexOf(':');
        if (at <= 0) return null;
        const id = line.slice(0, at).trim();
        const value = line.slice(at + 1).trim();
        const question = questionList.find((item) => String(item?.id || '') === id);
        if (!question) return null;
        const options = Array.isArray(question.options) ? question.options : [];
        const labelFor = (candidate) => {
          const option = options.find((item) => String(item?.id || '') === candidate || String(item?.label || '') === candidate);
          return String(option?.label || candidate);
        };
        const answer = value.split(/,\s*/).filter(Boolean).map(labelFor).join(', ') || value;
        return {question: questionText(question), answer, id, value};
      });
      if (mapped.length && mapped.every(Boolean)) {
        const box = el('div', 'cx-ask-answers');
        for (const item of mapped) {
          const row = el('div', 'cx-ask-answer');
          row.append(el('span', 'cx-ask-answer-q', `${item.question} →`));
          row.append(el('span', 'cx-ask-answer-a', item.answer));
          box.append(row);
        }
        target.append(box);
      } else {
        appendPre(target, resultText, {wrap: true});
      }
    };
    state.folds.set(key, (container) => {
      renderWithDetail(container, call.detailKey || callKey(round, call), call.detailHash || '', (target, detail) => {
        const view = mergeCallView(call, detail);
        const fullFields = fieldsOf(view);
        let fullQuestions = [];
        try { const parsed = JSON.parse(fullFields.questionsRaw || '[]'); if (Array.isArray(parsed)) fullQuestions = parsed; } catch { fullQuestions = []; }
        if (!fullQuestions.length) {
          const fallback = parseArgs(view);
          if (Array.isArray(fallback.questions)) fullQuestions = fallback.questions;
        }
        paintBody(target, view, fullQuestions);
      });
    });
    return details;
  }

  function renderGenericCall(round, call, openKeys) {
    const key = callKey(round, call);
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const details = makeFold('cx-card', key, {open: foldOpen(key, openKeys, firstTime && error), locked: toolCardLocked(pending, error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    const status = toolStatusMeta(call);
    details.append(cardSummary({
      icon: 'wrench',
      title: call.name || '工具',
      sub: call.summary || '',
      meta: status.text,
      metaState: status.state
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      renderWithDetail(container, call.detailKey || callKey(round, call), call.detailHash || '', (target, detail) => {
        target.textContent = '';
        appendArgsResult(target, mergeCallView(call, detail));
      });
    });
    return details;
  }

  // ---------- render: extra tool adapters ----------
  // Many Cursor tools return JSON row arrays (MySQL MCP lists and queries).
  // Render those as a scrollable table instead of a raw JSON wall.
  function appendJsonRows(container, text, {rowCap = 200, colCap = 12} = {}) {
    let parsed = null;
    try { parsed = JSON.parse(String(text || '')); } catch { return false; }
    if (!Array.isArray(parsed) || !parsed.length) return false;
    if (!parsed.every((row) => row && typeof row === 'object' && !Array.isArray(row))) return false;
    const keys = [];
    for (const row of parsed.slice(0, 20)) {
      for (const key of Object.keys(row)) if (!keys.includes(key)) keys.push(key);
    }
    if (!keys.length) return false;
    const cols = keys.slice(0, colCap);
    const rows = parsed.slice(0, rowCap);
    const wrap = el('div', 'cx-md-table-wrap cx-json-table');
    const table = el('table', 'cx-md-table');
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const key of cols) headRow.append(el('th', '', key));
    thead.append(headRow);
    table.append(thead);
    const tbody = document.createElement('tbody');
    for (const row of rows) {
      const tr = document.createElement('tr');
      for (const key of cols) {
        const value = row[key];
        let cellText = value === null || value === undefined ? '' : (typeof value === 'object' ? JSON.stringify(value) : String(value));
        if (cellText.length > 240) cellText = `${cellText.slice(0, 240)}…`;
        tr.append(el('td', '', cellText));
      }
      tbody.append(tr);
    }
    table.append(tbody);
    wrap.append(table);
    container.append(wrap);
    if (parsed.length > rows.length) appendNote(container, `共 ${countText(parsed.length)} 行，仅显示前 ${countText(rows.length)} 行`);
    if (keys.length > cols.length) appendNote(container, `共 ${countText(keys.length)} 列，仅显示前 ${countText(cols.length)} 列`);
    return true;
  }

  function appendResultBlock(container, call, {emptyText = '（空）'} = {}) {
    const resultText = call.result?.text || '';
    if (callIsPending(call) && !resultText) {
      container.append(el('div', 'cx-empty-body', emptyText));
      return;
    }
    if (callIsError(call)) {
      const err = el('pre', 'cx-error-text');
      err.textContent = resultText || '（空）';
      container.append(err);
      return;
    }
    if (!resultText) {
      container.append(el('div', 'cx-empty-body', '（空）'));
      return;
    }
    if (appendJsonRows(container, resultText)) return;
    const pre = el('pre', 'cx-pre');
    pre.textContent = resultText;
    container.append(pre);
  }

  function renderTodoCall(round, call, openKeys) {
    const key = callKey(round, call);
    const preview = call.preview || {};
    const counts = preview.todos || {total: 0, completed: 0, active: 0, waiting: 0};
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const metaBits = [`${countText(Number(counts.total) || 0)} 项`];
    if (counts.completed) metaBits.push(`${countText(counts.completed)} 完成`);
    if (counts.active) metaBits.push(`${countText(counts.active)} 进行中`);
    if (counts.waiting) metaBits.push(`${countText(counts.waiting)} 待办`);
    const details = makeFold('cx-card cx-todo', key, {open: foldOpen(key, openKeys, firstTime && error), locked: toolCardLocked(pending, error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    const status = toolStatusMeta(call);
    details.append(cardSummary({
      icon: 'list',
      title: '待办清单',
      meta: error ? status.text : metaBits.join(' · '),
      metaState: error ? 'error' : (pending ? 'waiting' : '')
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      renderWithDetail(container, call.detailKey || callKey(round, call), call.detailHash || '', (target, detail) => {
        target.textContent = '';
        const view = mergeCallView(call, detail);
        const fullFields = fieldsOf(view);
        let todos = [];
        try {
          const parsed = JSON.parse(fullFields.todosRaw || '[]');
          if (Array.isArray(parsed)) todos = parsed;
        } catch { todos = []; }
        if (!todos.length) {
          const fallback = parseArgs(view);
          if (Array.isArray(fallback.todos)) todos = fallback.todos;
        }
        if (error && view.result?.text) {
          const err = el('pre', 'cx-error-text');
          err.textContent = view.result.text;
          target.append(err);
          return;
        }
        if (!todos.length) {
          target.append(el('div', 'cx-empty-body', pending ? '等待待办更新…' : '（空待办）'));
          return;
        }
        const completed = todos.filter((item) => item?.status === 'completed').length;
        const list = el('ul', 'cx-todo-list');
        for (const item of todos) {
          const statusValue = String(item?.status || 'pending');
          const row = el('li', 'cx-todo-item');
          row.dataset.status = statusValue;
          const mark = el('span', 'cx-todo-mark', statusValue === 'completed' ? '✓' : statusValue === 'in_progress' ? '◐' : '○');
          row.append(mark, el('span', 'cx-todo-text', String(item?.content || item?.title || '')));
          list.append(row);
        }
        const progress = el('div', 'cx-todo-progress');
        const fill = el('span', 'cx-todo-progress-fill');
        fill.style.width = `${todos.length ? Math.round((completed / todos.length) * 100) : 0}%`;
        progress.append(fill);
        target.append(progress);
        target.append(list);
        if (fullFields.merge) appendNote(target, 'merge：合并更新现有清单');
      });
    });
    return details;
  }

  function renderStepCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const status = toolStatusMeta(call);
    const details = makeFold('cx-card cx-step', key, {open: foldOpen(key, openKeys, firstTime && error), locked: toolCardLocked(pending, error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    details.append(cardSummary({
      icon: 'flag',
      title: args.currentStep || '更新当前步骤',
      sub: args.completedSubtitle ? `已完成：${args.completedSubtitle}` : '',
      meta: status.text,
      metaState: status.state
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      renderWithDetail(container, call.detailKey || callKey(round, call), call.detailHash || '', (target, detail) => {
        target.textContent = '';
        const view = mergeCallView(call, detail);
        const fullFields = fieldsOf(view);
        const summary = fullFields.finalSummary || {text: '', truncated: false, length: 0};
        const resultText = view.result?.text || '';
        if (error && resultText && !summary.text) {
          const err = el('pre', 'cx-error-text');
          err.textContent = resultText;
          target.append(err);
          return;
        }
        if (fullFields.completedSubtitle) {
          target.append(el('div', 'cx-section-label', '已完成'));
          target.append(el('div', 'cx-plain-text', fullFields.completedSubtitle));
        }
        if (summary.text) {
          target.append(el('div', 'cx-section-label', '总结'));
          const md = el('div', 'cx-md cx-plain-md');
          md.append(renderMarkdown(summary.text));
          target.append(md);
          if (summary.truncated) appendNote(target, `总结较长：显示前 ${countText(summary.text.length)} / 共 ${countText(summary.length)} 字符`);
        }
        if (!fullFields.currentStep && !fullFields.completedSubtitle && !summary.text) appendArgsResult(target, view);
      });
    });
    return details;
  }

  function renderDatetimeCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const preview = call.preview || {};
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const shortStamp = preview.datetimeStamp || '';
    const status = toolStatusMeta(call);
    const details = makeFold('cx-card cx-datetime', key, {open: foldOpen(key, openKeys, firstTime && error), locked: toolCardLocked(pending, error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    details.append(cardSummary({
      icon: 'clock',
      title: '当前时间',
      sub: args.timezone ? `时区 ${args.timezone}` : '本地时间',
      meta: pending ? status.text : (error ? status.text : (shortStamp || status.text)),
      metaState: pending ? 'waiting' : (error ? 'error' : '')
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      renderWithDetail(container, call.detailKey || callKey(round, call), call.detailHash || '', (target, detail) => {
        target.textContent = '';
        const view = mergeCallView(call, detail);
        const resultText = view.result?.text || '';
        if (error) {
          const err = el('pre', 'cx-error-text');
          err.textContent = resultText || '（空）';
          target.append(err);
          return;
        }
        if (!resultText) {
          target.append(el('div', 'cx-empty-body', pending ? '等待时间结果…' : '（空）'));
          return;
        }
        const pre = el('pre', 'cx-pre is-wrap');
        pre.textContent = resultText;
        target.append(pre);
      });
    });
    return details;
  }

  function renderComputerCall(round, call, openKeys) {
    const key = callKey(round, call);
    const preview = call.preview || {};
    const scope = preview.targetScope || '';
    const tool = String(call.name || '').split('-').pop();
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const status = toolStatusMeta(call);
    const details = makeFold('cx-card cx-computer', key, {open: foldOpen(key, openKeys, firstTime && error), locked: toolCardLocked(pending, error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    details.append(cardSummary({
      icon: 'monitor',
      title: tool.includes('screenshot') ? '电脑截图' : '电脑控制',
      sub: scope ? `目标 ${scope}` : '',
      meta: status.text,
      metaState: status.state
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      renderWithDetail(container, call.detailKey || callKey(round, call), call.detailHash || '', (target, detail) => {
        target.textContent = '';
        appendArgsResult(target, mergeCallView(call, detail));
      });
    });
    return details;
  }

  function renderMcpCall(round, call, openKeys) {
    const key = callKey(round, call);
    const fields = fieldsOf(call);
    const preview = call.preview || {};
    const name = String(call.name || '');
    const tool = name.split('-').pop();
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const toolTitles = {
      list_databases: '数据库列表',
      list_tables: '数据表列表',
      execute_query: '执行 SQL 查询',
      describe_table: '表结构',
      list_columns: '字段列表'
    };
    const sqlHead = preview.sqlHead || fields.sql?.text || fields.query || '';
    let sub = '';
    if (tool === 'execute_query') {
      sub = sqlHead;
    } else {
      const project = /^project-\d+-([^-]+)/.exec(name)?.[1] || '';
      sub = project && !/^_+$/.test(project) ? project : '';
    }
    const status = toolStatusMeta(call);
    const details = makeFold('cx-card cx-mcp', key, {open: foldOpen(key, openKeys, firstTime && error), locked: toolCardLocked(pending, error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    details.append(cardSummary({
      icon: 'database',
      title: `MySQL · ${toolTitles[tool] || tool || '查询'}`,
      sub,
      meta: status.text,
      metaState: status.state
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      renderWithDetail(container, call.detailKey || callKey(round, call), call.detailHash || '', (target, detail) => {
        target.textContent = '';
        const view = mergeCallView(call, detail);
        const fullFields = fieldsOf(view);
        const sqlText = fullFields.sql?.text || fullFields.query || '';
        if (sqlText) {
          target.append(el('div', 'cx-section-label', 'SQL'));
          const sqlPre = el('pre', 'cx-pre is-wrap');
          sqlPre.textContent = sqlText;
          target.append(sqlPre);
        }
        target.append(el('div', 'cx-section-label', error ? '结果（错误）' : '结果'));
        appendResultBlock(target, view, {emptyText: '等待查询结果…'});
        if (view.result?.truncated) appendNote(target, `结果较长：显示前 ${countText((view.result.text || '').length)} / 共 ${countText(view.result.length)} 字符`);
        if (fullFields.sql?.truncated) appendNote(target, 'SQL 较长：仅显示前 4,000 字符');
      });
    });
    return details;
  }

  function renderToolCall(round, call, openKeys) {
    const node = renderToolCallCard(round, call, openKeys);
    // 待授权工具（Delete/Write/Shell/Read/MCP/Task 子代理）卡片内嵌审批条与按钮
    if (node && callIsPending(call)) {
      const approval = approvalForCall(call);
      if (approval) attachApprovalBar(node, approval);
    }
    return node;
  }

  function renderToolCallCard(round, call, openKeys) {
    switch (call.name) {
      case 'Write': return renderWriteCall(round, call, openKeys);
      case 'StrReplace': return renderReplaceCall(round, call, openKeys);
      case 'Delete': return renderDeleteCall(round, call, openKeys);
      case 'Read': return renderReadCall(round, call, openKeys);
      case 'Shell': return renderShellCall(round, call, openKeys);
      case 'Grep':
      case 'Glob':
      case 'WebSearch':
      case 'WebFetch': return renderSearchCall(round, call, openKeys);
      case 'Task': return renderTaskCall(round, call, openKeys);
      case 'AskQuestion': return renderAskCall(round, call, openKeys);
      case 'TodoWrite': return renderTodoCall(round, call, openKeys);
      case 'UpdateCurrentStep': return renderStepCall(round, call, openKeys);
      default: {
        const lower = String(call.name || '').toLowerCase();
        if (lower.includes('datetime')) return renderDatetimeCall(round, call, openKeys);
        if (lower.includes('computer') || lower.includes('screenshot')) return renderComputerCall(round, call, openKeys);
        if (lower.includes('mysql') || lower.includes('sql') || lower.includes('database')) return renderMcpCall(round, call, openKeys);
        return renderGenericCall(round, call, openKeys);
      }
    }
  }

  // ---------- render: live / timeline / page ----------
  // ---------- scrolling: inner pane on desktop, page on narrow screens ----------
  let jumpFrame = 0;

  function scrollView() {
    const node = $('scroll');
    let innerScroll = false;
    if (node) {
      try {
        const overflow = getComputedStyle(node).overflowY;
        innerScroll = overflow === 'auto' || overflow === 'scroll';
      } catch { innerScroll = false; }
    }
    if (node && innerScroll) {
      return {
        top: () => node.scrollTop,
        height: () => node.clientHeight,
        full: () => node.scrollHeight,
        setTop: (value) => { node.scrollTop = value; },
        to: (value, smooth) => {
          if (smooth && typeof node.scrollTo === 'function') node.scrollTo({top: value, behavior: 'smooth'});
          else node.scrollTop = value;
        }
      };
    }
    return {
      top: () => window.scrollY || document.documentElement.scrollTop || 0,
      height: () => window.innerHeight || document.documentElement.clientHeight,
      full: () => document.documentElement.scrollHeight,
      setTop: (value) => { try { window.scrollTo(0, value); } catch { /* ignore */ } },
      to: (value, smooth) => {
        try { window.scrollTo({top: value, behavior: smooth ? 'smooth' : 'auto'}); }
        catch { window.scrollTo(0, value); }
      }
    };
  }

  function isNearBottom(margin = 160) {
    const view = scrollView();
    return view.top() + view.height() >= view.full() - margin;
  }

  // ----- 粘底跟随（sticky bottom）-----
  // state.stickBottom 表示「用户意图跟随最新」：由真实滚动事件（scroll）维护，
  // 不依赖每次渲染前实时测距。内容异步增高（live 卡/图片/composer 留白/后台恢复）
  // 不会把跟随状态甩掉，只有用户上滑离开底部（或显式回到顶部）才解除。
  const STICK_BOTTOM_MARGIN = 160;
  let stickLockUntil = 0;
  let stickSyncFrame = 0;
  let stickyFollowFrame = 0;
  // 用户主动滚动手势窗口：只有触摸/滚轮/拖滚动条/键盘滚动期间才按实时距底改写粘底状态，
  // 程序滚动（回到最新/回顶/恢复位置）与内容增高触发的 scroll anchoring 不改写跟随意图。
  let userScrollUntil = 0;

  function detailScrollActive() {
    if (state.pane !== 'detail') return false;
    if (state.detailLoading) return false;
    return true;
  }

  function markUserScroll() {
    userScrollUntil = Date.now() + 350;
    // 用户主动手势优先于程序平滑滚动的锁定
    if (Date.now() < stickLockUntil) stickLockUntil = 0;
  }

  function syncStickFromScroll() {
    if (!detailScrollActive()) return;
    const now = Date.now();
    if (now < stickLockUntil) return;
    if (now >= userScrollUntil) return;
    // 惯性滚动/拖动滚动条期间 scroll 事件陆续到来 → 持续续期
    userScrollUntil = now + 350;
    state.stickBottom = isNearBottom(STICK_BOTTOM_MARGIN);
  }

  function scheduleStickSync() {
    if (stickSyncFrame) return;
    stickSyncFrame = requestAnimationFrame(() => {
      stickSyncFrame = 0;
      syncStickFromScroll();
    });
  }

  // 内容或留白增长后，若仍处于粘底状态则补滚到最新（合并到下一帧）
  function followLatestIfSticky() {
    if (!state.stickBottom || !detailScrollActive()) return;
    if (!state.data?.trace) return;
    if (stickyFollowFrame) return;
    stickyFollowFrame = requestAnimationFrame(() => {
      stickyFollowFrame = 0;
      if (!state.stickBottom || !detailScrollActive()) return;
      syncComposerOffset();
      scrollToLatest(false);
      updateJump();
    });
  }

  function scrollToLatest(smooth = false) {
    // 显式回到最新 → 重新进入粘底跟随
    state.stickBottom = true;
    stickLockUntil = Date.now() + (smooth ? 900 : 150);
    const view = scrollView();
    const distance = view.full() - (view.top() + view.height());
    // A 7000px smooth scroll takes a noticeable while on phones and leaves the
    // pill visible mid-flight; only ease short hops.
    view.to(view.full(), smooth && distance < 2400);
  }

  function scrollToTop(smooth = false) {
    state.stickBottom = false;
    const view = scrollView();
    const distance = view.top();
    view.to(0, smooth && distance < 2400);
  }

  function findTaskCard(focus) {
    const cards = document.querySelectorAll('#timeline .cx-task');
    if (focus.taskCallId) {
      for (const card of cards) if (card.dataset.taskCallId === focus.taskCallId) return card;
    }
    if (focus.subagentId) {
      for (const card of cards) if (card.dataset.subagentId === focus.subagentId) return card;
    }
    return null;
  }

  function scrollToTaskCard(card) {
    const scroller = $('scroll');
    const rect = card.getBoundingClientRect();
    if (scroller && scroller.scrollHeight > scroller.clientHeight + 8) {
      const box = scroller.getBoundingClientRect();
      const target = scroller.scrollTop + toLayoutPx(rect.top - box.top) - 12;
      scroller.scrollTop = Math.max(0, target);
      return;
    }
    const topbar = document.querySelector('.cx-topbar');
    const headerBottom = topbar ? Math.max(0, topbar.getBoundingClientRect().bottom) : 0;
    const target = (window.scrollY || document.documentElement.scrollTop || 0) + rect.top - headerBottom - 12;
    try { window.scrollTo({top: Math.max(0, target), behavior: 'auto'}); } catch { window.scrollTo(0, Math.max(0, target)); }
  }

  function markTaskCardLocated(card) {
    if (!card) return;
    clearTimeout(card._locateTimer);
    card.classList.remove('is-located');
    void card.offsetWidth;
    card.classList.add('is-located');
    card._locateTimer = setTimeout(() => card.classList.remove('is-located'), 1500);
  }

  function loadJumpPosition() {
    try {
      const saved = JSON.parse(localStorage.getItem(JUMP_POSITION_STORAGE) || 'null');
      if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
        return {left: Number(saved.left), top: Number(saved.top)};
      }
    } catch { /* storage is optional */ }
    return null;
  }

  // 跳转按钮组固定屏幕位置：反向补偿 html 的 zoom，让按钮组以视觉像素（viewport px）
  // 显示与定位，不随字体大小 / 缩放比例放大缩小或移动；位置一律按屏幕视觉坐标保存。
  function applyJumpZoom() {
    const stack = $('jumpStack');
    if (!stack) return;
    const z = displayTotalZoom();
    if (Math.abs(z - 1) < 0.0001) stack.style.removeProperty('zoom');
    else stack.style.zoom = String(1 / z);
  }

  // 缩放变化前把当前位置冻结成视觉坐标（未拖动过的默认位置也从此固定，不再随缩放移动）
  function freezeJumpPosition() {
    const stack = $('jumpStack');
    if (!stack || state.jumpPosition) return;
    const rect = stack.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    state.jumpPosition = {left: Math.round(rect.left), top: Math.round(rect.top)};
  }

  function applyJumpPosition() {
    const stack = $('jumpStack');
    if (!stack) return;
    if (!state.jumpPosition) {
      stack.style.removeProperty('left');
      stack.style.removeProperty('top');
      stack.style.removeProperty('right');
      stack.style.removeProperty('bottom');
      return;
    }
    const rect = stack.getBoundingClientRect();
    const width = rect.width || 40;
    const height = rect.height || 86;
    const margin = 8;
    const viewWidth = window.innerWidth;
    const viewHeight = window.innerHeight;
    let left = Math.max(margin, Math.min(viewWidth - width - margin, state.jumpPosition.left));
    let top = Math.max(margin, Math.min(viewHeight - height - margin, state.jumpPosition.top));
    // 固定屏幕坐标仍避开输入岛：底部被输入岛盖住时顶到输入岛上方 10px（不改写记住的位置，
    // 缩放恢复后回到原屏幕位置）。
    const composerBox = $('composer');
    if (composerBox && !composerBox.hidden) {
      const composerTop = composerBox.getBoundingClientRect().top;
      const limit = Math.floor(composerTop - height - 10);
      if (limit >= margin && top > limit) top = limit;
    }
    stack.style.left = `${Math.round(left)}px`;
    stack.style.top = `${Math.round(top)}px`;
    stack.style.right = 'auto';
    stack.style.bottom = 'auto';
  }

  function setupJumpDrag() {
    const stack = $('jumpStack');
    if (!stack) return;
    let drag = null;
    let suppressClick = false;
    const onMove = (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      // 按钮组已反向补偿 zoom，指针与尺寸都按视觉像素直接计算
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) < 6) return;
      if (!drag.moved) {
        drag.moved = true;
        // Capture only after a real drag starts; capturing on pointerdown
        // retargets pointerup/click to the stack and swallows plain clicks.
        try { stack.setPointerCapture?.(drag.pointerId); } catch { /* optional */ }
      }
      stack.dataset.dragging = '1';
      event.preventDefault();
      const margin = 8;
      const left = Math.max(margin, Math.min(window.innerWidth - drag.width - margin, drag.left + dx));
      const top = Math.max(margin, Math.min(window.innerHeight - drag.height - margin, drag.top + dy));
      stack.style.left = `${Math.round(left)}px`;
      stack.style.top = `${Math.round(top)}px`;
      stack.style.right = 'auto';
      stack.style.bottom = 'auto';
    };
    const finish = (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const moved = drag.moved;
      drag = null;
      stack.dataset.dragging = '0';
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      try { stack.releasePointerCapture?.(event.pointerId); } catch { /* optional */ }
      if (!moved) return;
      const rect = stack.getBoundingClientRect();
      state.jumpPosition = {left: Math.round(rect.left), top: Math.round(rect.top)};
      try { localStorage.setItem(JUMP_POSITION_STORAGE, JSON.stringify(state.jumpPosition)); } catch { /* storage is optional */ }
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 80);
    };
    stack.addEventListener('pointerdown', (event) => {
      if (event.button !== undefined && event.button !== 0) return;
      const rect = stack.getBoundingClientRect();
      drag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        left: rect.left,
        top: rect.top,
        width: rect.width || 40,
        height: rect.height || 86,
        moved: false
      };
      window.addEventListener('pointermove', onMove, {passive: false});
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    });
    stack.addEventListener('click', (event) => {
      if (!suppressClick) return;
      suppressClick = false;
      event.preventDefault();
      event.stopPropagation();
    }, true);
    stack.addEventListener('dragstart', (event) => event.preventDefault());
  }

  // Floating arrow-only shortcuts on the detail page: up when scrolled down,
  // down when away from the bottom (live state is exposed through data/title).
  function updateJump() {
    const topButton = $('jumpTop');
    const latestButton = $('jumpLatest');
    if (!topButton || !latestButton) return;
    topButton.textContent = '↑';
    topButton.dataset.live = '0';
    topButton.setAttribute('aria-label', '回到顶部');
    topButton.title = '回到顶部（拖动可移动位置）';
    latestButton.textContent = '↓';
    latestButton.dataset.live = '0';
    latestButton.setAttribute('aria-label', '回到最新');
    latestButton.title = '回到最新（拖动可移动位置）';
    const trace = state.data?.trace;
    const listPage = isMobileView() && (state.pane === 'list' || state.pane === 'home');
    if (!trace || listPage || state.pane === 'home' || state.detailLoading) {
      topButton.hidden = true;
      latestButton.hidden = true;
      return;
    }
    const view = scrollView();
    const nearTop = view.top() <= 140;
    const nearBottom = state.stickBottom || view.top() + view.height() >= view.full() - 160;
    topButton.hidden = nearTop;
    if (nearBottom) {
      latestButton.hidden = true;
      return;
    }
    latestButton.hidden = false;
    const live = trace.live;
    if (live && live.state !== 'idle') {
      const label = live.state === 'model' ? '思考中' : live.state === 'tool' ? '等待工具' : '执行中';
      latestButton.dataset.live = '1';
      latestButton.setAttribute('aria-label', `回到最新（${label}）`);
      latestButton.title = `回到最新（${label}，拖动可移动位置）`;
    }
  }

  function scheduleJump() {
    if (jumpFrame) return;
    jumpFrame = requestAnimationFrame(() => { jumpFrame = 0; updateJump(); });
  }

  function renderLive(live) {
    const card = el('div', 'cx-live-card');
    card.append(spinnerSpan());
    const waitingApproval = approvalList().length > 0;
    let label = '运行中…';
    if (live.state === 'model') label = `思考中…${live.model ? ` · ${live.model}` : ''}`;
    else if (live.state === 'tool') label = `${waitingApproval ? '等待授权' : '等待工具结果'}…${live.names?.length ? ` · ${live.names.join('、')}` : ''}`;
    else if (live.state === 'waiting') label = '等待客户端响应…';
    card.append(el('span', 'cx-live-label', label));
    const sub = el('span', 'cx-live-sub');
    sub.append(document.createTextNode('已 '));
    const elapsed = el('span', '', '0s');
    elapsed.id = 'liveElapsed';
    sub.append(elapsed);
    const note = live.state === 'tool'
      ? (waitingApproval ? ' · 等待用户授权后继续' : ' · 可能正在执行长命令或等待审批')
      : '';
    sub.append(document.createTextNode(` · 开始于 ${clockText(live.startedAt)}${note}`));
    card.append(sub);
    return card;
  }

  let timelineNodes = new Map();
  let timelineLiveNode = null;
  let timelineConversationId = '';

  function resetTimelineState() {
    if (stepImageObserver) {
      try { stepImageObserver.disconnect(); } catch { /* ignore */ }
      stepImageObserver = null;
    }
    timelineNodes = new Map();
    timelineLiveNode = null;
    timelineConversationId = '';
    state.folds.clear();
    state._renderedTrace = null;
    state._renderedConversationId = '';
    state._interactionSig = undefined;
  }

  function dropNodeFoldKeys(node) {
    if (!node) return;
    for (const details of node.querySelectorAll('details[data-fold]')) state.folds.delete(details.dataset.fold);
  }

  function stepNodeKey(step) {
    return `${step.kind === 'user' ? 'u' : 'r'}:${step.id}`;
  }

  function syncLiveNode(trace) {
    const timeline = $('timeline');
    if (!timeline) return;
    const live = trace?.live && trace.live.state !== 'idle' ? trace.live : null;
    if (!live) {
      if (timelineLiveNode?.node?.isConnected) timelineLiveNode.node.remove();
      timelineLiveNode = null;
      return;
    }
    const sig = `${JSON.stringify(live)}|${approvalList().map((item) => item.interactionId).join(',')}`;
    if (timelineLiveNode && timelineLiveNode.sig === sig && timelineLiveNode.node?.isConnected) return;
    const node = renderLive(live);
    node.dataset.stepKey = 'l:live';
    if (timelineLiveNode?.node?.isConnected) timelineLiveNode.node.replaceWith(node);
    else timeline.append(node);
    timelineLiveNode = {node, sig};
  }

  function renderTimelineLive(trace) {
    const timeline = $('timeline');
    if (!timeline) return;
    const viewId = state.activeUiId || state.activeConversationId || '';
    if (timelineConversationId !== viewId) return;
    syncLiveNode(trace);
  }

  function renderTimeline(trace) {
    const timeline = $('timeline');
    if (!timeline) return;
    const viewId = state.activeUiId || state.activeConversationId || '';
    const conversationChanged = timelineConversationId !== viewId;
    let openKeys;
    if (state.foldReset) {
      openKeys = new Set();
    } else if (conversationChanged) {
      openKeys = new Set(restoredOpenKeys || []);
    } else {
      openKeys = new Set([...timeline.querySelectorAll('article details[data-fold][open]')].map((node) => node.dataset.fold));
    }
    restoredOpenKeys = null;
    if (conversationChanged) {
      if (stepImageObserver) {
        try { stepImageObserver.disconnect(); } catch { /* ignore */ }
        stepImageObserver = null;
      }
      timelineNodes = new Map();
      timelineLiveNode = null;
      timelineConversationId = viewId;
      timeline.textContent = '';
      state.folds.clear();
    }
    state.foldReset = false;
    const steps = Array.isArray(trace.steps) ? trace.steps : [];
    const ordered = [];
    const nextNodes = new Map();
    const activeKeys = new Set();
    const stepConversationId = trace?.conversation?.id || viewId;
    for (const step of steps) {
      const key = stepNodeKey(step);
      activeKeys.add(key);
      let sig;
      try { sig = JSON.stringify(step); } catch { sig = `${step.id}:${step.updatedAt || step.at || ''}`; }
      // 审批交互（出现/消失/已提交）也参与签名：只影响含匹配工具调用的 step，避免整页重绘
      sig += approvalStepSig(step);
      const record = timelineNodes.get(key);
      if (record && record.sig === sig && record.node?.isConnected) {
        nextNodes.set(key, record);
        ordered.push(record.node);
        continue;
      }
      const oldNode = record?.node || null;
      let stepOpenKeys = openKeys;
      if (oldNode && !conversationChanged) {
        const oldOpen = [...oldNode.querySelectorAll('details[data-fold][open]')].map((node) => node.dataset.fold);
        if (oldOpen.length) stepOpenKeys = new Set([...openKeys, ...oldOpen]);
        dropNodeFoldKeys(oldNode);
      }
      if (oldNode) releaseStepImageNodes(oldNode);
      const node = step.kind === 'user' ? renderUserStep(step, stepConversationId) : renderRoundStep(step, stepOpenKeys);
      node.dataset.stepKey = key;
      nextNodes.set(key, {node, sig});
      ordered.push(node);
    }
    for (const [key, record] of timelineNodes) {
      if (activeKeys.has(key)) continue;
      dropNodeFoldKeys(record.node);
      releaseStepImageNodes(record.node);
      if (record.node?.parentNode === timeline) record.node.remove();
    }
    const stepSet = new Set(ordered);
    const liveChild = timelineLiveNode?.node?.isConnected ? timelineLiveNode.node : null;
    for (const child of [...timeline.children]) {
      if (!stepSet.has(child) && child !== liveChild) child.remove();
    }
    let anchor = liveChild;
    for (let i = ordered.length - 1; i >= 0; i -= 1) {
      const node = ordered[i];
      if (node.parentNode !== timeline || node.nextSibling !== anchor) timeline.insertBefore(node, anchor);
      anchor = node;
    }
    timelineNodes = nextNodes;
    syncLiveNode(trace);
    for (const node of ordered) {
      for (const details of node.querySelectorAll('details[data-fold][open]')) hydrate(details);
    }
  }

  // Loading skeleton for the detail pane while a conversation switch is in
  // flight; render() replaces it as soon as real trace data arrives.
  function renderDetailLoading(message = '正在加载会话…') {
    const timeline = $('timeline');
    if (!timeline) return;
    state.detailLoading = true;
    closeFileViewer();
    resetTimelineState();
    uiSigs.summary = '';
    uiSigs.crumb = '';
    uiSigs.subagentBar = '';
    uiSigs.askDock = '';
    uiSigs.approvalDock = '';
    uiSigs.todoDock = '';
    uiSigs.composerQueue = '';
    const summary = $('summary');
    if (summary) { summary.hidden = true; summary.textContent = ''; }
    const todoDockNode = $('todoDock');
    if (todoDockNode) { todoDockNode.hidden = true; todoDockNode.dataset.collapsed = '0'; }
    const bar = $('subagentBar');
    if (bar) { bar.hidden = true; bar.textContent = ''; }
    const emptyBox = $('empty');
    if (emptyBox) { emptyBox.hidden = true; emptyBox.removeAttribute('data-loading'); }
    const composer = $('composer');
    if (composer) composer.hidden = true;
    const crumb = $('crumb');
    if (crumb) {
      crumb.textContent = '';
      crumb.append(el('span', 'cx-crumb-label', '加载中…'));
    }
    const badge = $('crumbMode');
    if (badge) badge.hidden = true;
    const switchMain = $('switchMain');
    if (switchMain) switchMain.hidden = true;
    const fixed = $('fixedTitle');
    if (fixed) {
      fixed.hidden = false;
      fixed.textContent = '加载中…';
      fixed.title = '';
    }
    timeline.textContent = '';
    const box = el('div', 'cx-detail-loading');
    box.setAttribute('aria-busy', 'true');
    const head = el('div', 'cx-detail-loading-head');
    head.append(spinnerSpan(), el('span', '', message));
    box.append(head);
    for (let i = 0; i < 3; i += 1) {
      const card = el('div', 'cx-skeleton-card');
      card.style.setProperty('--cx-i', String(i));
      card.append(el('div', 'cx-skeleton-line'), el('div', 'cx-skeleton-line'), el('div', 'cx-skeleton-line'));
      box.append(card);
    }
    timeline.append(box);
    for (const id of ['jumpTop', 'jumpLatest']) {
      const button = $(id);
      if (button) button.hidden = true;
    }
    const timelineHead = $('timelineHead');
    if (timelineHead) { timelineHead.hidden = true; timelineHead.textContent = ''; }
    updateLiveHeader();
  }

  function showEmpty(message) {
    const box = $('empty');
    box.hidden = false;
    box.removeAttribute('data-loading');
    box.textContent = message;
  }

  function hideTrace() {
    closeFileViewer();
    $('summary').hidden = true;
    $('summary').textContent = '';
    $('subagentBar').hidden = true;
    $('subagentBar').textContent = '';
    const timeline = $('timeline');
    timeline.textContent = '';
    resetTimelineState();
    uiSigs.summary = '';
    uiSigs.crumb = '';
    uiSigs.subagentBar = '';
    uiSigs.askDock = '';
    uiSigs.approvalDock = '';
    uiSigs.todoDock = '';
    uiSigs.composerQueue = '';
    const hiddenTodoDock = $('todoDock');
    if (hiddenTodoDock) { hiddenTodoDock.hidden = true; hiddenTodoDock.dataset.collapsed = '0'; }
    for (const id of ['jumpTop', 'jumpLatest']) {
      const button = $(id);
      if (button) button.hidden = true;
    }
    const timelineHead = $('timelineHead');
    if (timelineHead) { timelineHead.hidden = true; timelineHead.textContent = ''; }
  }

  function render(data) {
    state.detailLoading = false;
    finishBootLoading();
    if (state.pane === 'home') {
      renderHomeState(data);
      return;
    }
    if (renderPendingState(data)) return;
    renderNotice(data);
    const viewId = data.selected || '';
    if (viewId && state.activeUiId !== viewId) activateEntryUi(viewId);
    const conversationChanged = viewId !== (state._renderedConversationId || '');
    if (conversationChanged) closeFileViewer();
    renderSessions(data);
    updateCloseListButton();
    const activeEntry = viewId ? state.caches.conversations.get(viewId) : null;
    const activeInteractionIds = new Set((Array.isArray(data.interactions) ? data.interactions : []).map((item) => item.interactionId));
    for (const id of state.answeredInteractions) {
      if (!activeInteractionIds.has(id)) state.answeredInteractions.delete(id);
    }
    for (const id of state.approvalResults.keys()) {
      if (!activeInteractionIds.has(id)) state.approvalResults.delete(id);
    }
    renderCrumb(data);
    const trace = data.trace;
    if (!data.exists) {
      hideTrace();
      showEmpty('尚未生成 bridge.db：轻量模式不落盘，或桥接刚刚启动还没有写过会话。切回默认模式并在 Grok Build（Cursor）中发起对话后，这里会出现实时执行过程。');
      updateLiveHeader();
      updateComposer();
      scheduleJump();
      return;
    }
    if (!trace) {
      hideTrace();
      showEmpty('尚无执行记录：在 Grok Build（Cursor）中发起一次对话，执行过程会自动出现在这里。');
      updateLiveHeader();
      updateComposer();
      scheduleJump();
      return;
    }
    $('empty').hidden = true;
    renderSummary(trace);
    renderSubagentBar(trace);
    const hiddenDetail = isMobileView() && state.pane === 'list';
    const focus = state.focusReturn && viewId === state.focusReturn.conversationId && !hiddenDetail
      ? state.focusReturn
      : null;
    const restoring = state._restoreScroll;
    state._restoreScroll = null;
    // 跟随判定用粘底状态（scroll 事件维护）而非渲染前实时测距：
    // 异步内容增高或后台挂起导致滚动没跟上时，测距会误判「用户已离开底部」并永久停更。
    const nearBottom = !hiddenDetail && !focus && restoring === null && (state.firstRender || state.stickBottom);
    const view = scrollView();
    const prevTop = view.top();
    // Typing in an AskQuestion freeform box must survive transcript re-renders
    // triggered by polls; capture the field and restore focus/caret below.
    let askFocus = null;
    const activeNode = document.activeElement;
    if (activeNode && activeNode.closest) {
      const askForm = activeNode.closest('.cx-ask-form, #askDock');
      if (askForm && activeNode.classList.contains('cx-ask-other')) {
        askFocus = {
          callId: askForm.dataset.callId || '',
          questionId: activeNode.dataset.questionId || '',
          start: activeNode.selectionStart,
          end: activeNode.selectionEnd
        };
      }
    }
    state.fileChanges = activeEntry?.fileChanges || new Map();
    renderAskDock();
    renderApprovalDock();
    renderTodoDock();
    renderComposerQueue();
    const traceChanged = trace !== state._renderedTrace || viewId !== state._renderedConversationId || state._forceTimeline;
    state._forceTimeline = false;
    if (traceChanged) {
      renderTimeline(trace);
      state._renderedTrace = trace;
      state._renderedConversationId = viewId;
    } else {
      syncLiveNode(trace);
    }
    state._interactionSig = interactionSignature();
    if (conversationChanged && restoring === null) {
      const timelineNode = $('timeline');
      timelineNode.classList.remove('cx-trace-enter');
      void timelineNode.offsetWidth;
      timelineNode.classList.add('cx-trace-enter');
    }
    if (askFocus) {
      const formNode = [...document.querySelectorAll('.cx-ask-form, #askDock')].find((node) => (node.dataset.callId || '') === askFocus.callId);
      const field = formNode
        ? [...formNode.querySelectorAll('.cx-ask-other')].find((node) => (node.dataset.questionId || '') === askFocus.questionId)
        : null;
      if (field) {
        try {
          field.focus({preventScroll: true});
          if (Number.isInteger(askFocus.start) && Number.isInteger(askFocus.end)) field.setSelectionRange(askFocus.start, askFocus.end);
        } catch { /* focus is best effort */ }
      }
    }
    if (focus) {
      state.focusReturn = null;
      if (activeEntry) activeEntry.ui.focusReturn = null;
      const card = findTaskCard(focus);
      if (!card && activeEntry?.window?.hasMore && !activeEntry.olderLoading) {
        loadOlderForFocus(focus, viewId, 0);
      } else {
        requestAnimationFrame(() => {
          if (card) {
            scrollToTaskCard(card);
            markTaskCardLocated(card);
            state.stickBottom = isNearBottom(STICK_BOTTOM_MARGIN);
          } else {
            scrollToLatest(false);
          }
          updateJump();
        });
      }
    } else if (restoring !== null) {
      const targetTop = Number(restoring) || 0;
      try { scrollView().setTop(targetTop); } catch { /* ignore */ }
      requestAnimationFrame(() => {
        // composer 同步后页面高度可能才最终确定，rAF 里再校准一次再恢复位置
        syncComposerOffset();
        try { scrollView().setTop(targetTop); } catch { /* ignore */ }
        state.stickBottom = isNearBottom(STICK_BOTTOM_MARGIN);
        updateJump();
      });
    } else if (nearBottom) {
      requestAnimationFrame(() => { syncComposerOffset(); scrollToLatest(false); updateJump(); });
    } else if (!hiddenDetail) {
      view.setTop(prevTop);
    }
    state.firstRender = false;
    if (activeEntry) {
      activeEntry.ui.visited = true;
      activeEntry.ui.foldReset = state.foldReset;
    }
    updateLiveHeader();
    updateTimers();
    updateComposer();
    scheduleJump();
    renderTimelineHead();
  }

  function updateTimers() {
    const nowMs = Date.now() + state.clockOffset;
    const trace = state.data?.trace;
    if (trace?.live && trace.live.state !== 'idle') {
      const elapsed = $('liveElapsed');
      if (elapsed) elapsed.textContent = elapsedText(nowMs - trace.live.startedAt);
    }
    const last = $('lastActivity');
    if (last && trace) {
      const at = trace.conversation.lastActivityAt || trace.conversation.updatedAt;
      last.textContent = at ? `最后活动 ${relativeText(Math.max(0, nowMs - at))}` : '最后活动 —';
    }
    const summaryDuration = $('summaryDuration');
    if (summaryDuration && trace) {
      summaryDuration.textContent = summaryDurationText(trace, nowMs);
    }
    for (const meta of document.querySelectorAll('.cx-session-meta[data-updated], .cx-active-meta[data-updated]')) {
      const updated = Number(meta.dataset.updated) || 0;
      meta.textContent = `${meta.dataset.label || ''} · ${relativeText(Math.max(0, nowMs - updated))}`;
    }
  }

  // ---------- 手机端双指捏合缩放（调整「缩放比例」设置） ----------
  // 与左滑/拖拽手势共存：只在两指触摸时接管，开始捏合先取消进行中的会话左滑；
  // 松手后吸附到 5% 步进并写入服务端同步。iOS Safari 的 gesture 事件一并阻止，
  // 避免系统级页面缩放与页面内缩放同时发生。
  const pinchUi = {active: false, startDist: 0, startZoom: ZOOM_DEFAULT, frame: 0, pending: null};
  const zoomHudUi = {hideTimer: 0};

  // 捏合过程中的比例提示：实时显示当前「缩放比例」，松手后停留约 0.7 秒再淡出。
  function paintZoomHud() {
    const text = $('zoomHudText');
    if (text) text.textContent = `缩放 ${state.zoom}%`;
  }

  function showZoomHud() {
    const node = $('zoomHud');
    if (!node) return;
    clearTimeout(zoomHudUi.hideTimer);
    zoomHudUi.hideTimer = 0;
    paintZoomHud();
    node.classList.add('is-shown');
  }

  function hideZoomHudSoon(delay = 700) {
    const node = $('zoomHud');
    if (!node) return;
    clearTimeout(zoomHudUi.hideTimer);
    zoomHudUi.hideTimer = setTimeout(() => {
      zoomHudUi.hideTimer = 0;
      node.classList.remove('is-shown');
    }, delay);
  }

  function touchDistance(touches) {
    const a = touches[0];
    const b = touches[1];
    if (!a || !b) return 0;
    return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  }

  function setPinchZoom(next) {
    if (!Number.isFinite(next) || state.zoom === next) return;
    state.zoom = next;
    saveDisplayLocal();
    applyDisplayScale();
    paintZoomHud();
  }

  function schedulePinchApply(value) {
    pinchUi.pending = value;
    if (pinchUi.frame) return;
    pinchUi.frame = requestAnimationFrame(() => {
      pinchUi.frame = 0;
      const next = pinchUi.pending;
      pinchUi.pending = null;
      if (next !== null) setPinchZoom(next);
    });
  }

  function finishPinchZoom({sync = true} = {}) {
    if (!pinchUi.active) return;
    pinchUi.active = false;
    if (pinchUi.frame) {
      cancelAnimationFrame(pinchUi.frame);
      pinchUi.frame = 0;
    }
    const pending = pinchUi.pending;
    pinchUi.pending = null;
    if (pending !== null) setPinchZoom(pending);
    const snapped = clampZoom(state.zoom);
    if (snapped !== state.zoom) setPinchZoom(snapped);
    if (sync && state.zoom !== pinchUi.startZoom) queueSettingSync('zoom', state.zoom);
    hideZoomHudSoon();
  }

  function startPinchZoom(touches) {
    cancelSessionSwipe();
    pinchUi.active = true;
    pinchUi.startDist = Math.max(1, touchDistance(touches));
    pinchUi.startZoom = state.zoom;
    pinchUi.pending = null;
    showZoomHud();
  }

  // 手机与触屏设备（平板/横屏等粗指针设备）启用页面内捏合缩放
  function pinchZoomEnabled() {
    if (state.imageViewer) return false;
    if (isMobileView()) return true;
    try { return window.matchMedia('(pointer: coarse)').matches; } catch { return false; }
  }

  function setupPinchZoom() {
    document.addEventListener('touchstart', (event) => {
      if (!pinchZoomEnabled()) return;
      if (event.touches.length !== 2) return;
      startPinchZoom(event.touches);
      if (event.cancelable) event.preventDefault();
    }, {passive: false});
    document.addEventListener('touchmove', (event) => {
      if (!pinchUi.active) return;
      if (event.touches.length < 2) {
        finishPinchZoom();
        return;
      }
      if (event.cancelable) event.preventDefault();
      const ratio = touchDistance(event.touches) / pinchUi.startDist;
      const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(pinchUi.startZoom * ratio)));
      schedulePinchApply(next);
    }, {passive: false});
    const endTouch = (event) => {
      if (!pinchUi.active) return;
      if (event.touches && event.touches.length >= 2) return;
      finishPinchZoom();
    };
    document.addEventListener('touchend', endTouch);
    document.addEventListener('touchcancel', endTouch);
    for (const name of ['gesturestart', 'gesturechange', 'gestureend']) {
      document.addEventListener(name, (event) => {
        if (!pinchZoomEnabled()) return;
        if (event.cancelable !== false) event.preventDefault();
      }, {passive: false});
    }
  }

  // ---------- 移动端下拉手势：轻拉加载更早、拉远松开刷新 ----------
  // 仅会话详情页（pane=detail）、已在页面顶部且无浮层时接管下拉：
  // 轻拉达到 PULL_OLDER_PX 自动触发「加载更早」，拉到 PULL_RELOAD_PX 松开刷新整页；
  // 浏览器原生下拉刷新由 CSS overscroll-behavior-y: contain 屏蔽，避免轻拉误刷新。
  const PULL_OLDER_PX = 56;
  const PULL_RELOAD_PX = 200;
  const PULL_LIST_REFRESH_PX = 80;
  // 首页/列表页整页刷新：轻滑即触发（与左侧栏会话列表刷新阈值一致），
  // 不再沿用详情页 200px 的重拉阈值，避免为了刷新页面需要长距离拖动。
  const PULL_PAGE_REFRESH_PX = 80;
  const pullUi = {active: false, mode: '', startX: 0, startY: 0, olderTriggered: false, reloadArmed: false};

  function pullOlderAvailable() {
    const id = state.activeUiId || state.activeConversationId || state.conversation;
    const entry = id ? state.caches.conversations.get(id) : null;
    return Boolean(entry && entry.trace && entry.window?.hasMore && !entry.olderLoading);
  }

  function showPullHint(text, tone = 'older') {
    const hint = $('pullHint');
    if (!hint) return;
    if (hint.textContent !== text) hint.textContent = text;
    if (hint.dataset.state !== tone) hint.dataset.state = tone;
    if (hint.hidden) hint.hidden = false;
  }

  function hidePullHint() {
    const hint = $('pullHint');
    if (!hint || hint.hidden) return;
    hint.hidden = true;
    hint.textContent = '';
    delete hint.dataset.state;
  }

  function resetPullGesture() {
    pullUi.active = false;
    pullUi.mode = '';
    pullUi.olderTriggered = false;
    pullUi.reloadArmed = false;
  }

  // 下拉手势的场景：detail = 当前会话（轻拉加载更早 / 远拉刷新整页）；
  // list = 手机左侧栏抽屉或首页（下拉刷新会话列表）。
  function pullGestureMode(event) {
    if (!isMobileView()) return '';
    const drawerOpen = sidebarDrawerOpen();
    // 左侧栏抽屉本身是 overlay（用来让系统返回键先关抽屉），但下拉刷新就发生在
    // 抽屉内部，它不能像模态/附件面板那样阻塞手势；其它浮层仍然阻塞。
    if (overlays.some((entry) => entry.id !== 'sidebarDrawer')) return '';
    const target = event.target;
    if (target && typeof target.closest === 'function'
      && target.closest('.cx-composer, .cx-modal, .cx-attach-sheet, .cx-fullscreen, input, textarea, select')) return '';
    if (drawerOpen) {
      const list = document.querySelector('.cx-session-list');
      return !list || list.scrollTop <= 0 ? 'list' : '';
    }
    if (state.pane === 'detail') return scrollView().top() <= 0 ? 'detail' : '';
    // 首页/列表页（抽屉未开）：全局下拉刷新整页；刷新会话列表只在左侧栏抽屉里下拉。
    // 首页现在带有可滚动的会话快捷列表：页面不在顶部时下滑只是正常回滚，不能误触发整页重载。
    if (state.pane === 'home' || state.pane === 'list') return scrollView().top() <= 0 ? 'page' : '';
    return '';
  }

  async function refreshSessionListFromPull() {
    showPullHint('正在刷新会话列表…', 'older');
    try {
      if (state.caches.overview) state.caches.overview.etag = '';
      await loadOverview();
    } catch { /* loadOverview records failures through the polling loop */ }
    setTimeout(() => hidePullHint(), 260);
  }

  function setupPullGestures() {
    document.addEventListener('touchstart', (event) => {
      resetPullGesture();
      if (!event.touches || event.touches.length !== 1) return;
      const mode = pullGestureMode(event);
      if (!mode) return;
      const touch = event.touches[0];
      pullUi.active = true;
      pullUi.mode = mode;
      pullUi.startX = touch.clientX;
      pullUi.startY = touch.clientY;
    }, {passive: true, capture: true});

    document.addEventListener('touchmove', (event) => {
      if (!pullUi.active) return;
      if (!event.touches || event.touches.length !== 1) { resetPullGesture(); hidePullHint(); return; }
      const touch = event.touches[0];
      const dx = touch.clientX - pullUi.startX;
      const dy = touch.clientY - pullUi.startY;
      if (dy <= 0) {
        // 向上滑或横向滑：放弃本次下拉，交还正常滚动
        if (dy < 0 || Math.abs(dx) > Math.abs(dy)) { resetPullGesture(); hidePullHint(); }
        return;
      }
      if (Math.abs(dx) > Math.abs(dy) * 1.2) { resetPullGesture(); hidePullHint(); return; }
      if (event.cancelable) event.preventDefault();
      if (pullUi.mode === 'list') {
        // 左侧栏抽屉内：下拉刷新会话列表，松开即触发。
        if (dy >= PULL_LIST_REFRESH_PX) {
          pullUi.reloadArmed = true;
          showPullHint('松开刷新会话列表', 'reload');
        } else {
          pullUi.reloadArmed = false;
          showPullHint('下拉刷新会话列表', 'older');
        }
        return;
      }
      if (pullUi.mode === 'page') {
        // 首页/列表页全局下拉：轻滑即可刷新整页（重载页面），不刷新会话列表。
        if (dy >= PULL_PAGE_REFRESH_PX) {
          pullUi.reloadArmed = true;
          showPullHint('松开刷新页面', 'reload');
        } else {
          pullUi.reloadArmed = false;
          showPullHint('下拉刷新页面', 'older');
        }
        return;
      }
      if (dy >= PULL_RELOAD_PX) {
        pullUi.reloadArmed = true;
        showPullHint('松开刷新页面', 'reload');
        return;
      }
      pullUi.reloadArmed = false;
      if (dy >= PULL_OLDER_PX) {
        if (!pullUi.olderTriggered) {
          pullUi.olderTriggered = true;
          if (pullOlderAvailable()) loadOlder({auto: false});
        }
        showPullHint('继续下拉松开刷新页面', 'older');
        return;
      }
      showPullHint(pullOlderAvailable() ? '下拉加载更早内容' : '继续下拉松开刷新页面', 'older');
    }, {passive: false, capture: true});

    const finishPull = (event) => {
      if (!pullUi.active) return;
      const shouldReload = pullUi.reloadArmed && event.type === 'touchend';
      const mode = pullUi.mode;
      resetPullGesture();
      hidePullHint();
      if (!shouldReload) return;
      if (mode === 'list') void refreshSessionListFromPull();
      else location.reload();
    };
    document.addEventListener('touchend', finishPull, {passive: true, capture: true});
    document.addEventListener('touchcancel', finishPull, {passive: true, capture: true});
  }

  // 手机端整屏左侧栏：从右往左滑动关闭
  function setupDrawerSwipeClose() {
    let start = null;
    document.addEventListener('touchstart', (event) => {
      start = null;
      if (!sidebarDrawerOpen()) return;
      if (!event.touches || event.touches.length !== 1) return;
      const touch = event.touches[0];
      start = {x: touch.clientX, y: touch.clientY};
    }, {passive: true, capture: true});
    document.addEventListener('touchmove', (event) => {
      if (!start) return;
      if (!event.touches || event.touches.length !== 1) { start = null; return; }
      const touch = event.touches[0];
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      if (Math.abs(dy) > 60 && Math.abs(dy) > Math.abs(dx)) { start = null; return; }
      if (dx <= -56 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        start = null;
        closeSidebarDrawer();
      }
    }, {passive: true, capture: true});
    document.addEventListener('touchend', () => { start = null; }, {passive: true, capture: true});
    document.addEventListener('touchcancel', () => { start = null; }, {passive: true, capture: true});
  }

  // ---------- wiring ----------
  function wire() {
    setupSelectPickers();
    const topMoreOpen = $('topMoreOpen');
    if (topMoreOpen) {
      if (!topMoreOpen.firstChild) topMoreOpen.append(svgIcon('more'));
      topMoreOpen.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openTopMenu(topMoreOpen);
      });
    }
    const wsBackBtn = $('wsBack');
    if (wsBackBtn) {
      if (!wsBackBtn.firstChild) wsBackBtn.append(svgIcon('back'));
      wsBackBtn.addEventListener('click', workspaceHeaderBack);
    }
    const wsRefreshBtn = $('wsRefresh');
    if (wsRefreshBtn) {
      if (!wsRefreshBtn.firstChild) wsRefreshBtn.append(svgIcon('refresh'));
      wsRefreshBtn.addEventListener('click', refreshCurrentWorkspaceView);
    }
    const wsMoreBtn = $('wsMore');
    if (wsMoreBtn) {
      if (!wsMoreBtn.firstChild) wsMoreBtn.append(svgIcon('more'));
      wsMoreBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        const ws = wsState();
        if (ws.actionsSheetOpen) closeWsActionSheet();
        else openWsActionSheet();
      });
    }
    const wsActionBackdrop = $('wsActionSheetBackdrop');
    if (wsActionBackdrop) wsActionBackdrop.addEventListener('click', closeWsActionSheet);
    const commitFullscreenCloseBtn = $('commitFullscreenClose');
    if (commitFullscreenCloseBtn) {
      if (!commitFullscreenCloseBtn.firstChild) commitFullscreenCloseBtn.append(svgIcon('close'));
      commitFullscreenCloseBtn.addEventListener('click', () => closeCommitFullscreen());
    }
    $('commitFullscreenDone')?.addEventListener('click', () => closeCommitFullscreen());
    $('commitFullscreenOptimize')?.addEventListener('click', () => { void wsCommitOptimizeRun(); });
    $('commitFullscreenOptimizeUndo')?.addEventListener('click', () => wsCommitOptimizeUndo());
    $('commitFullscreenClear')?.addEventListener('click', () => wsCommitFullscreenClear());
    const commitFullscreenInput = $('commitFullscreenInput');
    if (commitFullscreenInput) {
      commitFullscreenInput.addEventListener('input', syncCommitFullscreenInput);
      commitFullscreenInput.addEventListener('keydown', (event) => {
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          closeCommitFullscreen();
          return;
        }
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          closeCommitFullscreen();
          wsPrimaryCommitAction();
        }
      });
    }
    try { state.composerCollapsed = localStorage.getItem(COMPOSER_COLLAPSED_STORAGE) === '1'; } catch { /* storage is optional */ }
    applyComposerCollapsed();
    const follow = $('followToggle');
    follow.checked = state.follow;
    follow.addEventListener('change', () => {
      state.follow = follow.checked;
      const displayed = state.data?.selected || state.conversation || '';
      if (state.follow) {
        const defaultId = state.caches.overview?.data?.selected || displayed;
        state.conversation = defaultId || '';
        state.etag = '';
        syncUrl();
        updateCloseListButton();
        if (defaultId && defaultId !== displayed) {
          state.firstRender = true;
          state.stickBottom = true;
          selectConversation(defaultId, {source: 'follow'});
        } else {
          refreshNow({overview: true, live: true});
        }
      } else {
        state.conversation = displayed;
        state.etag = '';
        syncUrl();
        updateCloseListButton();
        refreshNow({overview: true, live: true, trace: true});
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (state.awaitingAccess) return;
      if (document.visibilityState === 'visible') {
        if (polling.paused) {
          resumeAllLoops();
          followLatestIfSticky();
          return;
        }
        const context = composerContext();
        if (context && !context.draft && !context.subagent
          && (!state.composerOptions?.available || state.composerOptions?.error)) {
          clearComposerOptionsRetry();
          loadComposerOptions(context.conversationId, context.workspace, {force: true});
        }
        if (state.newSessionOpen && (!state.newSessionOptions?.available || state.newSessionOptions?.error)) {
          refreshNewSessionOptions();
        }
        if (state.stream.enabled) {
          state.stream.failures = 0;
          syncStreamTarget({resetFailures: true});
        }
        refreshNow({overview: true, live: true, trace: true});
        loadPendingInteractions();
        // 后台期间页面被挂起，滚动可能没跟上内容增长；回前台恢复跟随
        followLatestIfSticky();
      } else {
        clearTimeout(polling.live.timer);
        polling.live.timer = null;
        if (state.stream.enabled) stopStream({status: 'idle', resetFailures: true});
        if (!polling.overview.loading) scheduleOverview();
        if (!polling.pending.loading) schedulePendingInteractions();
      }
    });
    addEventListener('pagehide', () => {
      for (const [key, value] of settingsPending) {
        try {
          fetch(apiPath('api/execution/settings'), {
            method: 'PUT',
            headers: authHeaders(),
            body: JSON.stringify({key, value}),
            cache: 'no-store',
            keepalive: true
          }).catch(() => {});
        } catch { /* best effort */ }
      }
      if (!state.awaitingAccess) pauseAllLoops();
    });
    addEventListener('pageshow', (event) => {
      if (event.persisted && !state.awaitingAccess) resumeAllLoops();
    });
    addEventListener('online', () => {
      if (!state.awaitingAccess && !polling.paused) {
        if (state.stream.enabled) {
          state.stream.failures = 0;
          syncStreamTarget({resetFailures: true});
        }
        refreshNow({overview: true, live: true, trace: true});
      }
    });
    addEventListener('offline', () => {
      if (state.awaitingAccess) return;
      if (state.stream.enabled) {
        clearTimeout(polling.live.timer);
        polling.live.timer = null;
        stopStream({status: 'idle', resetFailures: true});
      }
    });
    const scroll = $('scroll');
    scroll.addEventListener('scroll', scheduleJump, {passive: true});
    scroll.addEventListener('scroll', scheduleOlderAutoCheck, {passive: true});
    scroll.addEventListener('scroll', scheduleStickSync, {passive: true});
    window.addEventListener('scroll', scheduleJump, {passive: true});
    window.addEventListener('scroll', scheduleOlderAutoCheck, {passive: true});
    window.addEventListener('scroll', scheduleStickSync, {passive: true});
    // 用户滚动手势标记：只有主动滚动才改写粘底状态（smooth 程序滚动、scroll anchoring 不算）
    window.addEventListener('touchstart', markUserScroll, {passive: true});
    window.addEventListener('touchmove', markUserScroll, {passive: true});
    window.addEventListener('wheel', markUserScroll, {passive: true});
    // 点中滚动容器本身（桌面滚动条拖拽）；点内容子节点的冒泡不算
    scroll.addEventListener('pointerdown', (event) => { if (event.target === scroll) markUserScroll(); });
    scroll.addEventListener('mousedown', (event) => { if (event.target === scroll) markUserScroll(); });
    window.addEventListener('keydown', (event) => {
      if (event.target?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) markUserScroll();
    });
    $('jumpLatest').addEventListener('click', () => {
      scrollToLatest(true);
      scheduleJump();
      setTimeout(scheduleJump, 380);
    });
    $('jumpTop').addEventListener('click', () => {
      scrollToTop(true);
      scheduleJump();
      setTimeout(scheduleJump, 380);
    });
    // Double-click / double-tap the session title scrolls the conversation
    // back to the top (same target as the ↑ jump button).
    for (const titleId of ['fixedTitle', 'crumb']) {
      const titleNode = $(titleId);
      if (!titleNode) continue;
      let lastTitleClick = 0;
      titleNode.addEventListener('click', (event) => {
        if (state.pane !== 'detail') return;
        if (event.target?.closest?.('button, a')) return;
        const stamp = Date.now();
        if (stamp - lastTitleClick < 380) {
          lastTitleClick = 0;
          scrollToTop(true);
          scheduleJump();
          setTimeout(scheduleJump, 380);
        } else {
          lastTitleClick = stamp;
        }
      });
    }
    $('closeList').addEventListener('click', () => {
      if (sidebarDrawerOpen()) {
        closeSidebarDrawer();
        return;
      }
      if (compactSidebarOpen()) {
        closeCompactSidebar();
        return;
      }
    });
    $('sidebarBackdrop')?.addEventListener('click', closeSidebarDrawer);
    $('switchMain').addEventListener('click', () => {
      const nav = state.data?.trace?.navigation;
      if (nav?.parent?.conversationId) returnToMain(nav);
    });
    $('sidebarToggle').addEventListener('click', handleSidebarToggle);
    $('homeOpen')?.addEventListener('click', () => { showHome(); });
    for (const button of document.querySelectorAll('#displayTheme [data-theme-choice]')) {
      button.addEventListener('click', () => setThemeChoice(button.dataset.themeChoice));
    }
    for (const button of document.querySelectorAll('.cx-display-toggle')) button.addEventListener('click', openDisplaySettings);
    $('displaySettingsClose')?.addEventListener('click', closeDisplaySettings);
    $('displaySettingsDone')?.addEventListener('click', closeDisplaySettings);
    $('displaySettingsBackdrop')?.addEventListener('click', closeDisplaySettings);
    $('displaySettingsModal')?.addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') closeDisplaySettings();
    });
    $('displaySettingsReset')?.addEventListener('click', resetDisplaySettings);
    $('displayVoiceRecords')?.addEventListener('click', () => {
      closeDisplaySettings({immediate: true});
      openVoiceRecords();
    });
    $('displayPromptTemplates')?.addEventListener('click', () => {
      closeDisplaySettings({immediate: true});
      openPromptTemplatesModal();
    });
    $('displayFavorites')?.addEventListener('click', () => {
      closeDisplaySettings({immediate: true});
      openFavoritesModal();
    });
    $('promptTemplatesBackdrop')?.addEventListener('click', closePromptTemplatesModal);
    $('promptTemplatesClose')?.addEventListener('click', closePromptTemplatesModal);
    $('promptTemplatesDone')?.addEventListener('click', closePromptTemplatesModal);
    $('promptTemplateAdd')?.addEventListener('click', () => openTemplateEditor(''));
    $('promptTemplateCancel')?.addEventListener('click', closeTemplateEditor);
    $('promptTemplateSave')?.addEventListener('click', saveTemplateEditor);
    $('promptTemplatesModal')?.addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') closePromptTemplatesModal();
    });
    $('favoritesBackdrop')?.addEventListener('click', closeFavoritesModal);
    $('favoritesClose')?.addEventListener('click', closeFavoritesModal);
    $('favoritesDone')?.addEventListener('click', closeFavoritesModal);
    $('favoritesModal')?.addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') closeFavoritesModal();
    });
    $('composerQuoteClear')?.addEventListener('click', () => clearComposerQuote());
    $('composerFullscreenQuoteClear')?.addEventListener('click', () => clearComposerQuote());
    setupDisplayTips();
    $('sessionSummaryBackdrop')?.addEventListener('click', closeSessionSummary);
    $('sessionSummaryClose')?.addEventListener('click', closeSessionSummary);
    $('sessionSummaryCopy')?.addEventListener('click', () => { void copySessionSummary(); });
    $('sessionSummaryContinue')?.addEventListener('click', () => { void continueFromSummary(); });
    $('sessionSummaryRegenerate')?.addEventListener('click', () => { void runSessionSummary(); });
    $('sessionSummaryModal')?.addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') closeSessionSummary();
    });
    $('sessionOutlineBackdrop')?.addEventListener('click', closeSessionOutline);
    $('sessionOutlineClose')?.addEventListener('click', closeSessionOutline);
    $('sessionOutlineDone')?.addEventListener('click', closeSessionOutline);
    $('sessionOutlineModal')?.addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') closeSessionOutline();
    });
    $('sessionHistoryBack')?.addEventListener('click', handleSessionHistoryBack);
    $('sessionHistoryRefresh')?.addEventListener('click', refreshSessionHistory);
    const sessionHistorySearch = $('sessionHistorySearch');
    if (sessionHistorySearch) {
      sessionHistorySearch.addEventListener('input', () => {
        const h = state.sessionHistory;
        const value = sessionHistorySearch.value;
        const clear = $('sessionHistorySearchClear');
        if (clear) clear.hidden = !value;
        if (sessionHistorySearchTimer) clearTimeout(sessionHistorySearchTimer);
        sessionHistorySearchTimer = setTimeout(() => {
          sessionHistorySearchTimer = null;
          if (!h.open) return;
          h.search = String(value || '').trim();
          renderSessionHistory({resetScroll: true});
          if (h.search && h.hasMore && !h.loadingAll) void fillSessionHistoryForSearch();
        }, 160);
      });
    }
    $('sessionHistorySearchClear')?.addEventListener('click', () => {
      const input = $('sessionHistorySearch');
      const clear = $('sessionHistorySearchClear');
      if (input) input.value = '';
      if (clear) clear.hidden = true;
      state.sessionHistory.search = '';
      renderSessionHistory({resetScroll: true});
    });
    $('sessionHistoryBody')?.addEventListener('scroll', () => {
      const h = state.sessionHistory;
      if (!h.open || h.loading || h.search || !h.hasMore) return;
      const body = $('sessionHistoryBody');
      if (!body) return;
      if (body.scrollHeight - body.scrollTop - body.clientHeight <= 160) void loadSessionHistoryPage();
    });
    $('displayVoiceInput')?.addEventListener('change', (event) => setVoiceButtonSetting('input', event.target?.checked === true, {sync: true}));
    $('displayVoiceChat')?.addEventListener('change', (event) => setVoiceButtonSetting('chat', event.target?.checked === true, {sync: true}));
    $('displayHomeLast')?.addEventListener('change', (event) => setHomeSectionSetting('showLast', event.target?.checked === true, {sync: true}));
    $('displayHomeActive')?.addEventListener('change', (event) => setHomeSectionSetting('showActive', event.target?.checked === true, {sync: true}));
    $('displayHomeActiveLimit')?.addEventListener('change', (event) => setHomeActiveCount(event.target?.value, {sync: true}));
    $('homeActiveMore')?.addEventListener('click', () => {
      state.homeActiveExpanded = !state.homeActiveExpanded;
      renderHomeSections(state.data);
      scheduleJump();
    });
    $('composerVoiceInput')?.addEventListener('click', () => { void toggleVoiceInput(); });
    $('voiceCallStop')?.addEventListener('click', () => stopVoiceCall());
    $('voiceCallMute')?.addEventListener('click', toggleVoiceCallMute);
    $('voiceCallMode')?.addEventListener('click', () => {
      setVoiceCallMode(state.voice.callMode === 'full' ? 'half' : 'full');
    });
    $('voiceCallWave')?.addEventListener('click', () => interruptVoiceCall());
    $('voiceCallSettings')?.addEventListener('click', () => {
      const menu = $('voiceConfigMenu');
      if (menu && !menu.hidden) closeVoiceConfigMenu();
      else openVoiceConfigMenu();
    });
    $('voiceCallHistory')?.addEventListener('click', openVoiceRecords);
    $('voiceInputCancel')?.addEventListener('click', () => cancelVoiceInput());
    addEventListener('resize', () => {
      const menu = $('voiceConfigMenu');
      if (menu && !menu.hidden) positionVoiceConfigMenu();
    });
    $('voiceConfigRoot')?.addEventListener('click', (event) => {
      const row = event.target.closest('[data-voice-config]');
      if (row) void showVoiceConfigOptions(row.dataset.voiceConfig);
    });
    $('voiceRecordsClose')?.addEventListener('click', closeVoiceRecords);
    $('voiceRecordsBackdrop')?.addEventListener('click', closeVoiceRecords);
    $('voiceRecordBack')?.addEventListener('click', showVoiceRecordsList);
    $('voiceRecordsModal')?.addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeVoiceRecords();
      }
    });
    document.addEventListener('click', (event) => {
      const menu = $('voiceConfigMenu');
      if (!menu || menu.hidden) return;
      if (event.target.closest('#voiceConfigMenu, #voiceCallSettings')) return;
      closeVoiceConfigMenu();
    });
    const fontRange = $('displayFontSize');
    if (fontRange) {
      fontRange.addEventListener('input', () => applyDisplayValue('fontSize', fontRange.value));
      fontRange.addEventListener('change', () => queueSettingSync('fontSize', state.fontSize));
    }
    const zoomRange = $('displayZoom');
    if (zoomRange) {
      zoomRange.addEventListener('input', () => applyDisplayValue('zoom', zoomRange.value));
      zoomRange.addEventListener('change', () => queueSettingSync('zoom', state.zoom));
    }
    const codeFontRange = $('displayCodeFontSize');
    if (codeFontRange) {
      codeFontRange.addEventListener('input', () => applyDisplayValue('codeFontSize', codeFontRange.value));
      codeFontRange.addEventListener('change', () => queueSettingSync('codeFontSize', state.codeFontSize));
    }
    $('displayKeywordEnabled')?.addEventListener('change', (event) => {
      setKeywordHighlight({...state.keywordHighlight, enabled: event.target?.checked === true}, {sync: true});
    });
    $('displayKeywords')?.addEventListener('change', (event) => {
      setKeywordHighlight({...state.keywordHighlight, keywords: String(event.target?.value || '')}, {sync: true});
      if (event.target) event.target.value = (state.keywordHighlight?.keywords || []).join(', ');
    });
    for (const button of document.querySelectorAll('#displayDensity .cx-seg-btn')) {
      button.addEventListener('click', () => setConversationDensity(button.dataset.density, {sync: true}));
    }
    setupPinchZoom();
    setupPullGestures();
    setupDrawerSwipeClose();
    setupMessageGestures();
    setupHomeSwipeGesture();
    $('displayLogout')?.addEventListener('click', logoutConnection);
    try { for (const key of LEGACY_JUMP_POSITION_STORAGE) localStorage.removeItem(key); } catch { /* storage is optional */ }
    state.jumpPosition = loadJumpPosition();
    setupJumpDrag();
    applyJumpPosition();

    composerSlash = setupSlashMenu({
      input: $('composerInput'),
      menu: $('composerSlash'),
      includeModes: true,
      onMode: (modeId) => {
        state.composerMode = modeId;
        const select = $('composerMode');
        if (select) select.value = modeId;
        saveConversationMode(state.composerConversation, modeId);
        updateComposerUsage();
      },
      optionsFor: () => {
        const context = composerContext();
        if (context?.draft) return Promise.resolve(state.composerOptions || {available: true, modes: FALLBACK_MODES, models: [], skills: [], commands: []});
        return loadOptions({conversation: context?.conversationId || '', workspace: context?.workspace || ''});
      }
    });
    composerFullscreenSlash = setupSlashMenu({
      input: $('composerFullscreenInput'),
      menu: $('composerFullscreenSlash'),
      includeModes: true,
      allow: () => state.fullscreenMode !== 'queue',
      onMode: (modeId) => {
        state.composerMode = modeId;
        const select = $('composerMode');
        if (select) select.value = modeId;
        saveConversationMode(state.composerConversation, modeId);
        updateComposerUsage();
        renderComposerSettings();
      },
      optionsFor: () => {
        const context = composerContext();
        if (context?.draft) return Promise.resolve(state.composerOptions || {available: true, modes: FALLBACK_MODES, models: [], skills: [], commands: []});
        return loadOptions({conversation: context?.conversationId || '', workspace: context?.workspace || ''});
      }
    });
    composerMention = setupMentionMenu({
      input: $('composerInput'),
      menu: $('composerMention'),
      allow: () => {
        const context = composerContext();
        return Boolean(context && !context.subagent && !state.pendingConversation && !state.composerCollapsed);
      },
      workspaceFor: () => {
        const context = composerContext();
        return context ? {conversation: context.draft ? '' : context.conversationId, workspace: context.workspace} : null;
      }
    });
    composerFullscreenMention = setupMentionMenu({
      input: $('composerFullscreenInput'),
      menu: $('composerFullscreenMention'),
      allow: () => state.fullscreenMode !== 'queue',
      workspaceFor: () => {
        const context = composerContext();
        return context ? {conversation: context.draft ? '' : context.conversationId, workspace: context.workspace} : null;
      }
    });

    $('newSessionOpen').addEventListener('click', () => openHome({resetInput: true}));
    $('newProjectGroup').addEventListener('click', () => openProjectGroupModal({mode: 'create'}));
    $('projectCollapseAll').addEventListener('click', toggleAllProjects);
    const searchIcon = $('sideSearchIcon');
    if (searchIcon && !searchIcon.firstChild) searchIcon.append(svgIcon('search'));
    const searchInput = $('sessionSearchInput');
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        state.sessionSearch = searchInput.value;
        state.filterCollapsedProjects.clear();
        state.filterCollapsedGroups.clear();
        updateSideFilterUi();
        state.sessionsKey = '';
        state.activeKey = '';
        if (state.data) renderSessions(state.data);
        updateCollapseAllButton();
      });
      searchInput.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); clearSessionFilter(); }
      });
    }
    $('sessionSearchClear')?.addEventListener('click', () => {
      clearSessionFilter();
      $('sessionSearchInput')?.focus();
    });
    bindSessionSwipe();
    setupSessionLongPress();
    updateSideFilterUi();
    $('projectGroupClose').addEventListener('click', closeProjectGroupModal);
    $('projectGroupCancel').addEventListener('click', closeProjectGroupModal);
    $('projectGroupBackdrop').addEventListener('click', closeProjectGroupModal);
    $('projectGroupSubmit').addEventListener('click', submitProjectGroupModal);
    $('projectGroupName').addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') { event.preventDefault(); submitProjectGroupModal(); }
      else if (event.key === 'Escape') { event.preventDefault(); closeProjectGroupModal(); }
    });
    $('projectGroupModal').addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') closeProjectGroupModal();
    });
    $('projectRenameClose')?.addEventListener('click', closeProjectRenameModal);
    $('projectRenameCancel')?.addEventListener('click', closeProjectRenameModal);
    $('projectRenameBackdrop')?.addEventListener('click', closeProjectRenameModal);
    $('projectRenameSave')?.addEventListener('click', saveProjectRename);
    $('projectRenameInput')?.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') { event.preventDefault(); saveProjectRename(); }
      else if (event.key === 'Escape') { event.preventDefault(); closeProjectRenameModal(); }
    });
    $('projectRenameModal')?.addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') closeProjectRenameModal();
    });
    $('projectNoteClose')?.addEventListener('click', closeProjectNoteModal);
    $('projectNoteCancel')?.addEventListener('click', closeProjectNoteModal);
    $('projectNoteBackdrop')?.addEventListener('click', closeProjectNoteModal);
    $('projectNoteSave')?.addEventListener('click', saveProjectNoteModal);
    $('projectNoteClear')?.addEventListener('click', () => {
      const key = projectNoteUi.projectKey;
      if (!key) return;
      setProjectNote(key, '');
      closeProjectNoteModal();
      showCenterTip('已清空项目说明', 'info');
    });
    $('projectNoteInput')?.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); saveProjectNoteModal(); }
    });
    $('projectNoteModal')?.addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') closeProjectNoteModal();
    });
    $('projectNotesClose')?.addEventListener('click', closeProjectNotesModal);
    $('projectNotesCancel')?.addEventListener('click', closeProjectNotesModal);
    $('projectNotesBackdrop')?.addEventListener('click', closeProjectNotesModal);
    $('projectNotesInsert')?.addEventListener('click', insertProjectNotes);
    $('projectNotesModal')?.addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') closeProjectNotesModal();
    });
    $('dirPickerClose')?.addEventListener('click', closeDirPicker);
    $('dirPickerCancel')?.addEventListener('click', closeDirPicker);
    $('dirPickerBackdrop')?.addEventListener('click', closeDirPicker);
    $('dirPickerSelect')?.addEventListener('click', confirmDirPicker);
    $('dirPickerUp')?.addEventListener('click', () => { if (dirPickerUi.parent) void loadDirPicker(dirPickerUi.parent); });
    $('dirPickerHome')?.addEventListener('click', () => { if (dirPickerUi.home) void loadDirPicker(dirPickerUi.home); });
    $('dirPickerGo')?.addEventListener('click', submitDirPickerInput);
    $('dirPickerPath')?.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') { event.preventDefault(); submitDirPickerInput(); }
      else if (event.key === 'Escape') { event.preventDefault(); closeDirPicker(); }
    });
    $('dirPickerModal')?.addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') closeDirPicker();
    });
    $('sessionRenameClose')?.addEventListener('click', closeSessionRename);
    $('sessionRenameCancel')?.addEventListener('click', closeSessionRename);
    $('sessionRenameBackdrop')?.addEventListener('click', () => {
      if (Date.now() < longPressUi.ignoreClickUntil) return;
      closeSessionRename();
    });
    $('sessionRenameSave')?.addEventListener('click', saveSessionRename);
    $('sessionRenameInput')?.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') { event.preventDefault(); saveSessionRename(); }
      else if (event.key === 'Escape') { event.preventDefault(); closeSessionRename(); }
    });
    $('sessionRenameModal')?.addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') closeSessionRename();
    });
    $('confirmClose').addEventListener('click', closeConfirmDialog);
    $('confirmCancel').addEventListener('click', closeConfirmDialog);
    $('confirmBackdrop').addEventListener('click', closeConfirmDialog);
    $('confirmSubmit').addEventListener('click', submitConfirmDialog);
    $('confirmModal').addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') closeConfirmDialog();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      const wsNow = wsState();
      if (wsNow.open && wsNow.actionsSheetOpen) { event.preventDefault(); closeWsActionSheet(); return; }
      if (projectMenuUi.layer && !projectMenuUi.layer.hidden) closeProjectMenu();
    });
    $('newSessionClose').addEventListener('click', closeNewSession);
    $('newSessionCancel').addEventListener('click', closeNewSession);
    $('newSessionBackdrop').addEventListener('click', closeNewSession);
    $('newSessionSubmit').addEventListener('click', submitNewSession);
    loadNewSessionPrefs();
    const workspaceInput = $('newSessionWorkspace');
    const workspacePicker = workspaceInput?.closest('.cx-workspace-picker');
    workspaceInput.addEventListener('focus', () => openWorkspaceMenu(false));
    workspaceInput.addEventListener('click', () => openWorkspaceMenu(false));
    workspaceInput.addEventListener('input', () => {
      state.newSessionWorkspace = workspaceInput.value.trim();
      updateNewSessionWorkspaceHint();
      updateFullscreenMeta();
      openWorkspaceMenu(true);
    });
    workspaceInput.addEventListener('blur', () => {
      setTimeout(() => {
        if (!workspacePicker || !workspacePicker.contains(document.activeElement)) closeWorkspaceMenu();
      }, 130);
    });
    workspaceInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.preventDefault(); closeWorkspaceMenu(); }
    });
    workspaceInput.addEventListener('change', () => {
      state.newSessionWorkspace = workspaceInput.value.trim();
      state.newSessionOptions = null;
      saveNewSessionPrefs();
      updateFullscreenMeta();
      refreshNewSessionOptions();
    });
    $('newSessionWorkspaceToggle')?.addEventListener('mousedown', (event) => event.preventDefault());
    $('newSessionWorkspaceToggle')?.addEventListener('click', () => {
      const menu = $('newSessionWorkspaceMenu');
      if (menu && !menu.hidden) { closeWorkspaceMenu(); return; }
      workspaceInput.focus();
      openWorkspaceMenu(false);
    });
    $('newSessionWorkspaceBrowse')?.addEventListener('click', () => {
      closeWorkspaceMenu();
      openDirPicker({initial: state.newSessionWorkspace.trim(), onSelect: (path) => chooseWorkspace(path)});
    });
    $('newSessionModel').addEventListener('change', () => {
      state.newSessionModel = $('newSessionModel').value;
      applyNewSessionModelParams(state.newSessionOptions || {models: []}, state.newSessionParameters);
      saveNewSessionPrefs();
      updateFullscreenMeta();
    });
    for (const [fieldId, paramId] of NEW_SESSION_PARAM_FIELDS) {
      $(fieldId)?.addEventListener('change', () => {
        state.newSessionParameters = {...state.newSessionParameters, [paramId]: $(fieldId).value};
        saveNewSessionPrefs();
        updateFullscreenMeta();
      });
    }
    $('composerMode').addEventListener('change', () => {
      state.composerMode = $('composerMode').value;
      saveConversationMode(state.composerConversation, state.composerMode);
      rememberComposerChoice();
      updateComposerUsage();
      renderComposerSettings();
    });
    $('composerModel').addEventListener('change', () => {
      const modelId = $('composerModel').value;
      state.composerModel = modelId;
      const model = (state.composerOptions?.models || []).find((item) => item.id === modelId) || null;
      if (model) applyComposerModel(model, state.composerParameters);
      rememberComposerChoice();
    });
    for (const [fieldId, paramId] of COMPOSER_PARAM_FIELDS) {
      $(fieldId)?.addEventListener('change', () => {
        state.composerParameters = {...state.composerParameters, [paramId]: $(fieldId).value};
        rememberComposerChoice();
        updateComposerUsage();
        renderComposerSettings();
      });
    }
    $('composerSettingsOpen').addEventListener('click', openComposerSettings);
    $('composerSettingsClose').addEventListener('click', closeComposerSettings);
    $('composerSettingsDone').addEventListener('click', closeComposerSettings);
    $('composerSettingsBackdrop').addEventListener('click', closeComposerSettings);
    $('composerSettingsModal').addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') closeComposerSettings();
    });
    $('composerSettingsModel').addEventListener('change', () => {
      state.composerModel = $('composerSettingsModel').value;
      const composerModelSelect = $('composerModel');
      if (composerModelSelect && [...composerModelSelect.options].some((option) => option.value === state.composerModel)) {
        composerModelSelect.value = state.composerModel;
      }
      const model = (state.composerOptions?.models || []).find((item) => item.id === state.composerModel) || null;
      if (model) applyComposerModel(model, state.composerParameters);
      rememberComposerChoice();
      renderComposerSettings();
    });
    for (const [fieldId, paramId] of COMPOSER_SETTINGS_PARAM_FIELDS) {
      $(fieldId)?.addEventListener('change', () => {
        const value = $(fieldId).value;
        state.composerParameters = {...state.composerParameters, [paramId]: value};
        const targetId = paramId === 'context' ? 'composerContext' : paramId === 'reasoning' ? 'composerEffort' : 'composerFast';
        const target = $(targetId);
        if (target && [...target.options].some((option) => option.value === value)) target.value = value;
        rememberComposerChoice();
        updateComposerUsage();
      });
    }
    $('composerUsage').addEventListener('click', (event) => {
      event.stopPropagation();
      const pop = $('composerUsagePop');
      if (!pop) return;
      if (pop.hidden) {
        pop.hidden = false;
        updateComposerUsage();
        trackOverlayOpen('composerUsagePop', closeUsagePop);
      } else {
        closeUsagePop();
      }
    });
    document.addEventListener('click', (event) => {
      const pop = $('composerUsagePop');
      if (!pop || pop.hidden) return;
      const ring = $('composerUsage');
      if (pop.contains(event.target) || ring?.contains(event.target)) return;
      closeUsagePop();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      closeUsagePop();
    });
    $('newSessionModal').addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') closeNewSession();
    });
    $('messageEditModal')?.addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMessageEdit();
      }
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const sheet = $('messageSheet');
      if (sheet && !sheet.hidden) {
        event.preventDefault();
        closeMessageSheet();
      }
    }, true);
    const composerInput = $('composerInput');
    setupComposerVoiceLongPress(composerInput);
    const composerWorkspace = $('composerWorkspace');
    if (composerWorkspace) {
      const wsIcon = $('composerWorkspaceIcon');
      if (wsIcon && !wsIcon.firstChild) wsIcon.append(svgIcon('folder'));
      const wsCaret = $('composerWorkspaceCaret');
      if (wsCaret && !wsCaret.firstChild) wsCaret.append(svgIcon('chevron'));
      composerWorkspace.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (sidebarDrawerOpen()) return;
        const pop = $('composerWorkspacePop');
        if (pop && !pop.hidden) closeComposerWorkspacePop();
        else openComposerWorkspacePop();
      });
    }
    $('composerWorkspaceQuery')?.addEventListener('input', renderComposerWorkspaceList);
    $('composerWorkspaceQuery')?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        const value = String(event.currentTarget.value || '').trim();
        if (value) void switchHomeWorkspace(value);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        closeComposerWorkspacePop();
      }
    });
    document.addEventListener('click', (event) => {
      const pop = $('composerWorkspacePop');
      if (!pop || pop.hidden) return;
      const chip = $('composerWorkspace');
      if (pop.contains(event.target) || chip?.contains(event.target)) return;
      closeComposerWorkspacePop();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      const pop = $('composerWorkspacePop');
      if (pop && !pop.hidden) {
        event.preventDefault();
        closeComposerWorkspacePop();
        return;
      }
      if (!sidebarDrawerOpen()) return;
      if (document.querySelector('.cx-modal:not([hidden]), .cx-attach-sheet:not([hidden]), .cx-fullscreen:not([hidden]), #workspacePanel:not([hidden]), .cx-file-viewer:not([hidden])')) return;
      event.preventDefault();
      closeSidebarDrawer();
    }, true);
    composerInput.addEventListener('input', () => {
      if (state.composerNote) {
        state.composerNote = '';
        updateComposer();
      }
      const optimize = promptOptimizeState.composer;
      if (optimize.undo && composerInput.value !== optimize.undo.optimized) optimize.undo = null;
      updateComposerPrimaryAction();
      syncComposerHeight();
      composerMention?.reposition();
      promptOptimizeRefresh();
    });
    composerInput.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (composerSlash?.handleKey(event)) return;
      if (composerMention?.handleKey(event)) return;
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        sendComposerMessage();
      }
    });
    $('composerSend').addEventListener('click', () => sendComposerMessage());
    $('composerStop').addEventListener('click', stopConversation);
    $('composerExpand').addEventListener('click', openFullscreenInput);
    $('composerOptimize')?.addEventListener('click', () => { void promptOptimizeRun('composer'); });
    $('composerOptimizeUndo')?.addEventListener('click', () => promptOptimizeUndo('composer'));
    $('composerClear')?.addEventListener('click', () => composerInputClear('composer'));
    $('composerFullscreenOptimize')?.addEventListener('click', () => { void promptOptimizeRun('fullscreen'); });
    $('composerFullscreenOptimizeUndo')?.addEventListener('click', () => promptOptimizeUndo('fullscreen'));
    $('composerFullscreenClear')?.addEventListener('click', () => composerInputClear('fullscreen'));
    $('composerPlus')?.addEventListener('click', () => openAttachSheet());
    $('composerFullscreenAttach')?.addEventListener('click', () => openAttachSheet());
    $('composerProjectNotes')?.addEventListener('click', openProjectNotesModal);
    $('attachSheetBackdrop')?.addEventListener('click', closeAttachSheet);
    $('messageSheetBackdrop')?.addEventListener('click', closeMessageSheet);
    $('messageEditBackdrop')?.addEventListener('click', () => closeMessageEdit());
    $('messageEditClose')?.addEventListener('click', () => closeMessageEdit());
    $('messageEditCancel')?.addEventListener('click', () => closeMessageEdit());
    $('messageEditSubmit')?.addEventListener('click', () => { void submitMessageEdit(); });
    $('messageEditInput')?.addEventListener('input', syncMessageEditHeight);
    $('messageEditInput')?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        void submitMessageEdit();
      }
    });
    for (const item of document.querySelectorAll('#attachSheet [data-attach-action]')) {
      item.addEventListener('click', (event) => {
        const action = item.dataset.attachAction || '';
        // camera / image / file rows host the real file input as a transparent
        // full-row overlay; the tap lands on the native control directly, so
        // the sheet must stay visible until after the picker opens (hiding it
        // here would cancel the activation in mobile browsers).
        if (action === 'camera' || action === 'image' || action === 'file') {
          const input = item.querySelector('input[type=file]');
          if (event && input && event.target !== input) {
            // Overlay was not the hit target (keyboard, zoom/hit-testing quirk
            // or some PWA shells): trigger the picker explicitly inside the
            // same user gesture instead of relying on label forwarding.
            event.preventDefault();
            openPickerInput(input);
          }
          // Label-level probe covers shells where the input click is swallowed.
          probeBrokenPicker();
          setTimeout(() => { closeAttachSheet(); }, 200);
          return;
        }
        closeAttachSheet();
        if (action === 'mention') {
          insertMentionToken();
        } else if (action === 'skill') {
          openSlashPicker('skill');
        } else if (action === 'command') {
          openSlashPicker('command');
        } else if (action === 'template') {
          openSlashPicker('template');
        } else if (action === 'project-notes') {
          openProjectNotesModal();
        }
      });
    }
    $('attachPlanRow')?.addEventListener('click', () => {
      setComposerPlanMode(state.composerMode !== 'plan');
    });
    for (const picker of [$('composerCameraInput'), $('composerImageInput'), $('composerFileInput')]) {
      if (!picker) continue;
      picker.addEventListener('click', () => {
        probeBrokenPicker();
        // Close the sheet shortly after the native chooser is invoked; change
        // still fires on the input even once its panel is hidden.
        setTimeout(() => { closeAttachSheet(); }, 200);
      });
      picker.addEventListener('change', (event) => {
        notePickerActivity('change');
        const files = Array.from(event.currentTarget?.files || []);
        if (event.currentTarget) event.currentTarget.value = '';
        closePwaOpenFallback();
        closeAttachSheet();
        if (files.length) addAttachmentFiles(files);
      });
    }
    window.addEventListener('blur', () => notePickerActivity('blur'));
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) notePickerActivity('hidden');
    });
    // Native visible file inputs inside the PWA fallback modal: if the shell
    // does support plain native pickers, users can still upload from here.
    for (const picker of [$('pwaNativeCamera'), $('pwaNativeImage'), $('pwaNativeFile')]) {
      if (!picker) continue;
      picker.addEventListener('change', (event) => {
        const files = Array.from(event.currentTarget?.files || []);
        if (event.currentTarget) event.currentTarget.value = '';
        closePwaOpenFallback();
        if (files.length) addAttachmentFiles(files);
      });
    }
    $('pwaOpenClose')?.addEventListener('click', closePwaOpenFallback);
    $('pwaOpenBackdrop')?.addEventListener('click', closePwaOpenFallback);
    $('pwaOpenCopy')?.addEventListener('click', copyPwaLink);
    $('pwaOpenBrowser')?.addEventListener('click', () => {
      const href = String(location.href || '');
      if (!href) return;
      const intent = pwaBrowserIntentUrl(href);
      const note = $('pwaOpenNote');
      if (note) {
        note.hidden = false;
        note.textContent = '若未自动跳转到浏览器，请点击「复制链接」后粘贴到浏览器标签页打开';
      }
      try { location.href = intent; } catch { /* fallback link is shown in the modal */ }
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      const sheet = $('attachSheet');
      if (sheet && !sheet.hidden) {
        event.preventDefault();
        closeAttachSheet();
        return;
      }
      const pwaModal = $('pwaOpenModal');
      if (pwaModal && !pwaModal.hidden) {
        event.preventDefault();
        closePwaOpenFallback();
        return;
      }
      if (state.imageViewer) {
        event.preventDefault();
        // 图片查看器可能叠在文件查看器 / 工作区面板之上：Esc 只关闭最上层
        event.stopImmediatePropagation();
        closeImageViewer();
      }
    });
    $('composerFold').addEventListener('click', () => setComposerCollapsed(true));
    $('composerUnfold').addEventListener('click', () => setComposerCollapsed(false));
    $('composerFullscreenClose').addEventListener('click', () => closeFullscreenInput());
    const fullscreenInput = $('composerFullscreenInput');
    fullscreenInput.addEventListener('input', () => {
      const note = $('composerFullscreenNote');
      if (note) {
        note.hidden = true;
        note.textContent = '';
      }
      const optimize = promptOptimizeState.fullscreen;
      if (optimize.undo && fullscreenInput.value !== optimize.undo.optimized) optimize.undo = null;
      if (state.fullscreenMode === 'queue') {
        const turnId = state.fullscreenQueueTurnId;
        if (turnId) state.queueDrafts.set(turnId, fullscreenInput.value);
      }
      updateFullscreenAction();
      updateFullscreenMeta();
      promptOptimizeRefresh();
    });
    fullscreenInput.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (composerFullscreenSlash?.handleKey(event)) return;
      if (composerFullscreenMention?.handleKey(event)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        closeFullscreenInput();
        return;
      }
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        sendFullscreenMessage();
      }
    });
    $('composerFullscreenSend').addEventListener('click', sendFullscreenMessage);
    $('accessGateForm')?.addEventListener('submit', submitAccessGate);
    $('accessGateTabKey')?.addEventListener('click', () => selectAccessMode('key'));
    $('accessGateTabCode')?.addEventListener('click', () => selectAccessMode('code'));
    $('accessGateTabBoth')?.addEventListener('click', () => selectAccessMode('both'));
    $('accessGateRecovery')?.addEventListener('click', () => {
      accessFlow.recovery = !accessFlow.recovery;
      applyTotpInputMode();
      const input = $('accessGateTotpInput');
      if (input) {
        input.value = '';
        try { input.focus(); } catch { /* ignore */ }
      }
      setAccessNote('');
    });
    $('fileViewerClose').addEventListener('click', closeFileViewer);
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !state.fileViewer) return;
      event.preventDefault();
      // 工作区面板在文件查看器之下：Esc 只关闭文件查看器，不连带返回上一级
      event.stopImmediatePropagation();
      closeFileViewer();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !state.workspace.open) return;
      if (state.fileViewer) return;
      const commitOverlay = $('commitFullscreen');
      if (commitOverlay && !commitOverlay.hidden) {
        event.preventDefault();
        closeCommitFullscreen();
        return;
      }
      const confirmModal = $('confirmModal');
      if (confirmModal && !confirmModal.hidden) return;
      event.preventDefault();
      workspaceHeaderBack();
    });
    syncComposerHeight();
    updateComposer();
    ensureAskMinButton();
    const todoDockToggle = $('todoDockToggle');
    if (todoDockToggle) todoDockToggle.append(svgIcon('chevron'));
    const todoDockHead = $('todoDockHead');
    if (todoDockHead) {
      todoDockHead.addEventListener('click', () => {
        todoDockCollapsed = !todoDockCollapsed;
        uiSigs.todoDock = '';
        renderTodoDock();
      });
    }
    syncComposerOffset();
    if (typeof ResizeObserver === 'function' && $('composer')) {
      composerOffsetObserver = new ResizeObserver(() => syncComposerOffset());
      composerOffsetObserver.observe($('composer'));
    }
    // 时间线/摘要的异步增高（live 卡替换、图片加载、折叠展开）也要在粘底状态下补滚到最新
    if (typeof ResizeObserver === 'function') {
      contentGrowthObserver = new ResizeObserver(() => followLatestIfSticky());
      if ($('timeline')) contentGrowthObserver.observe($('timeline'));
      if ($('summary')) contentGrowthObserver.observe($('summary'));
    }

    setInterval(() => { if (!document.hidden) updateTimers(); }, 250);
    addEventListener('popstate', handlePopState);
    addEventListener('resize', () => {
      updateCompactMode();
      if (!isMobileView() && $('app')?.dataset.drawer) {
        delete $('app').dataset.drawer;
        const bd = $('sidebarBackdrop');
        if (bd) bd.hidden = true;
        document.body.classList.remove('cx-drawer-open');
      }
      applySidebarWidth();
      syncComposerHeight();
      updateCloseListButton();
      applyJumpPosition();
      syncComposerOffset();
      scheduleJump();
      syncWorkspaceLayoutOnResize();
      syncOverlayHistoryForViewport();
      const mobileNow = isMobileView();
      if (mobileNow && mobileViewportWas === false) scheduleArmHomeGuard();
      mobileViewportWas = mobileNow;
    });
  }

  // PWA 安装适配：注册透传型 Service Worker，让 Chromium 内核浏览器（小米浏览器、
  // Chrome、Edge 等）把远程控制页识别为可安装的网页应用。仅在安全上下文（HTTPS /
  // 本机 localhost）注册；Worker 不拦截 API，登录态与实时轮询不受影响。
  function registerPwaServiceWorker() {
    if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
    try {
      navigator.serviceWorker.register('/sw.js', {scope: '/'}).catch(() => {});
    } catch { /* ignore */ }
  }

  // 壳模式（?shell=1）：宿主壳提供 window.__bridgeShellOpenDeviceList() 时，
  // 在侧栏头部显示「返回设备列表」入口（由宿主关闭设备页回设备列表）。
  // 旧版宿主壳没有该函数时保持隐藏，避免出现点了无反应的按钮。
  function setupShellDeviceList() {
    const button = $('shellDeviceList');
    if (!button) return;
    if (typeof window.__bridgeShellOpenDeviceList !== 'function') return;
    button.hidden = false;
    button.addEventListener('click', () => {
      try { window.__bridgeShellOpenDeviceList(); } catch { /* 宿主壳已处理 */ }
    });
  }

  // 壳模式（?shell=1）：宿主壳通过 Page.Eval 调用此函数询问「页面能否自行返回」。
  // 返回 true 表示页面已处理（关闭顶层弹窗 / 抽屉，或从会话详情回到列表）；
  // 返回 false 表示已在首页且无浮层，由宿主壳接管（关闭机器页回机器列表）。
  if (SHELL_MODE) {
    window.__bridgeShellBack = function __bridgeShellBack() {
      try {
        if (overlays.length) {
          const top = overlays[overlays.length - 1];
          if (top && typeof top.close === 'function') {
            const before = overlays.length;
            top.close();
            if (overlays.length < before) return true;
          }
          return true;
        }
        if (typeof sidebarDrawerOpen === 'function' && sidebarDrawerOpen()) {
          closeSidebarDrawer();
          return true;
        }
        if (state.pane === 'detail') {
          showHome();
          return true;
        }
        return false;
      } catch {
        return false;
      }
    };
    setupShellDeviceList();
  }

  initSidebar();
  initLocationState();
  initDisplaySettings();
  applyTheme();
  initStreamConfig();
  wire();
  renderNotice(null);
  startSession();
  registerPwaServiceWorker();
})();
