/* ==========================================================================
 * 内容渲染与轨迹组装层：Markdown / 代码 / diff / 终端 HTML、时间流、摘要、查看器数据
 * ========================================================================== */

function highlightLine(raw) {
  const text = esc(raw);
  const re = /(\/\/[^<]*|\/\*[^<]*?\*\/)|(&#39;[^&]*?&#39;|&quot;[^&]*?&quot;|'[^']*'|"[^"]*")|\b(function|const|let|var|return|if|else|for|of|in|new|import|from|export|async|await|def|class)\b|\b(\d+(?:\.\d+)?)\b/g;
  return text.replace(re, (m, c, s, k, n) => {
    if (c) return `<span class="tk-c">${m}</span>`;
    if (s) return `<span class="tk-s">${m}</span>`;
    if (k) return `<span class="tk-k">${m}</span>`;
    if (n) return `<span class="tk-n">${m}</span>`;
    return m;
  });
}

function codeHtml(lines, startLine = 1, highlightNo = 0) {
  return `<div class="code-lines">${lines.map((line, i) => {
    const no = startLine + i;
    return `<div class="cl${no === highlightNo ? ' is-hl' : ''}" id="pv-line-${no}"><span class="ln">${no}</span><code class="lc">${highlightLine(line) || ' '}</code></div>`;
  }).join('')}</div>`;
}

function diffHtml(rows) {
  return `<div class="diff-rows">${rows.map((r) => {
    const cls = r.t === '+' ? 'add' : (r.t === '-' ? 'del' : 'ctx');
    return `<div class="dr ${cls}"><span class="dn">${esc(r.n)}</span><span class="ds">${r.t === ' ' ? '' : r.t}</span><span class="dc">${highlightLine(r.s) || ' '}</span></div>`;
  }).join('')}</div>`;
}

function termHtml(command, output) {
  const cmdRow = command
    ? `<div class="term-line term-cmd"><span class="tp">$</span><span class="tc">${highlightLine(command)}</span></div>`
    : '';
  const rows = (output || []).map((row) => {
    const obj = typeof row === 'string' ? {text: row, cls: ''} : row;
    return `<div class="term-line ${obj.cls || ''}">${esc(obj.text) || ' '}</div>`;
  }).join('');
  return `<div class="term-block">${cmdRow}${rows}</div>`;
}

function inlineMd(raw) {
  // 先按行内代码切分，代码段原样转义，普通文本再做粗体与文件引用识别
  return String(raw).split(/(`[^`]+`)/g).map((seg) => {
    if (seg.startsWith('`') && seg.endsWith('`')) {
      return `<code class="ic-code">${esc(seg.slice(1, -1))}</code>`;
    }
    let html = esc(seg).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/((?:[\w.-]+\/)+[\w.-]+\.(?:css|js|html|md|json|ts|py)(?::\d+(?:-\d+)?)?)/g, (full) => {
      const [p, linePart] = full.split(':');
      const line = linePart ? linePart.split('-')[0] : '';
      return `<button type="button" class="file-ref" data-action="open-file" data-path="${esc(p)}" data-line="${esc(line)}" data-kind="code">${esc(full)}</button>`;
    });
    return html;
  }).join('');
}

function md(text) {
  const lines = String(text || '').split('\n');
  const out = [];
  let listType = null;
  const closeList = () => { if (listType) { out.push(listType === 'ul' ? '</ul>' : '</ol>'); listType = null; } };
  for (const line of lines) {
    if (!line.trim()) { closeList(); continue; }
    if (line.startsWith('## ')) { closeList(); out.push(`<h3 class="md-h">${inlineMd(line.slice(3))}</h3>`); continue; }
    if (line.startsWith('- ')) {
      if (listType !== 'ul') { closeList(); out.push('<ul class="md-ul">'); listType = 'ul'; }
      out.push(`<li>${inlineMd(line.slice(2))}</li>`); continue;
    }
    if (/^\d+\. /.test(line)) {
      if (listType !== 'ol') { closeList(); out.push('<ol class="md-ol">'); listType = 'ol'; }
      out.push(`<li>${inlineMd(line.replace(/^\d+\. /, ''))}</li>`); continue;
    }
    closeList();
    out.push(`<p class="md-p">${inlineMd(line)}</p>`);
  }
  closeList();
  return out.join('');
}

const TODOS_SAMPLE = [
  {status: 'completed', text: '梳理移动端样式冲突与触控热区清单'},
  {status: 'completed', text: '确定卡片化视觉契约（卡头网格、纸槽/浮层、状态徽标）'},
  {status: 'in_progress', text: '实现移动端 Bottom Sheet 通用容器与提问面板最小化'},
  {status: 'pending', text: '替换原生 select 为自定义胶囊 Popover 与底部选项弹层'},
  {status: 'pending', text: '在 390px 与桌面 1440px 下跑端到端回归测试'}
];

const SHELL_OUT_OK = [
  {cls: 'dim', text: 'TAP version 13'},
  {cls: 'ok', text: 'ok 1 - console keeps an execution entry and settings card'},
  {cls: 'ok', text: 'ok 2 - file viewer rejects paths escaping workspace root'},
  {cls: 'ok', text: 'ok 3 - AskQuestion draft survives collapse and expand'},
  {cls: 'dim', text: '# pass 47 · fail 0 · duration_ms 3812'},
  {cls: 'ok', text: '✔ 全部 47 项用例通过'}
];

const SHELL_OUT_LIVE = [
  {cls: 'dim', text: 'TAP version 13'},
  {cls: 'ok', text: 'ok 1 - mobile list keeps 44px touch targets'},
  {cls: 'ok', text: 'ok 2 - bottom sheet traps focus and closes on Esc'},
  {cls: '', text: '# 正在运行子测试：composer queue interactions …'}
];

function defaultFolds() {
  return {
    'think:r1': false,
    'call:read1': false,
    'call:wr1': true,
    'call:todo': true,
    'task-detail:sub-1': false,
    'task-detail:sub-2': false,
    'call:shell-done': false,
    'call:shell-live': true,
    'ask-tl': true
  };
}

function makeHelpers(inst) {
  const ctx = {
    esc, icon, md, codeHtml, diffHtml, termHtml,
    MODES, MODELS, PARAM_OPTIONS, PARAM_META, FILES, SLASH_ITEMS, WORKSPACES, ASK_QUESTIONS,
    BETA_NOTE, BETA_NOTE_2, BETA_NOTE_3, BRAND_TITLE, BRAND_SUB, extBadge, dotState
  };
  Object.defineProperty(ctx, 'state', {get: () => inst.s});
  Object.defineProperty(ctx, 'data', {get: () => inst.data});
  Object.defineProperty(ctx, 'isMobile', {get: () => inst.s.device === 'mobile'});

  ctx.paramLabel = (field) => {
    const val = inst.s.params[field];
    const opt = (PARAM_OPTIONS[field] || []).find((o) => o.value === val);
    return opt ? opt.label : String(val || '');
  };

  ctx.currentItem = () => {
    const s = inst.s;
    if (inst.data.subagents[s.currentConvId]) return inst.data.subagents[s.currentConvId];
    return inst.data.sessions.find((x) => x.id === s.currentConvId) || inst.data.sessions[0] || {id: s.currentConvId || '', title: '暂无会话', status: 'idle', statusLabel: '未选择', running: false, rel: ''};
  };

  ctx.isSubView = () => Boolean(inst.data.subagents[inst.s.currentConvId]);

  ctx.mainConvId = () => {
    if (ctx.isSubView()) return inst.data.subagents[inst.s.currentConvId].parentId;
    return inst.s.currentConvId;
  };

  ctx.mainConv = () => {
    const mid = ctx.mainConvId();
    return inst.data.sessions.find((x) => x.id === mid) || inst.data.sessions[0] || {id: mid || '', title: '远程控制', projectId: '', running: false, subagents: []};
  };

  ctx.projectOfCurrent = () => findProject(inst.data, ctx.mainConv().projectId);

  ctx.subagentsOfMain = () => {
    const main = ctx.mainConv();
    const ids = main.subagents || [];
    return ids.map((id) => inst.data.subagents[id]).filter(Boolean).map((sub) => ({
      ...sub, dot: dotState(sub), active: inst.s.currentConvId === sub.id
    }));
  };

  ctx.todos = () => TODOS_SAMPLE;

  ctx.usage = () => {
    const usedTokens = 168000;
    const limit = inst.s.params.context === '200K' ? 200000 : 1000000;
    const limitLabel = inst.s.params.context;
    const pctNum = Math.min(100, Math.round((usedTokens / limit) * 1000) / 10);
    const level = pctNum >= 90 ? 'bad' : (pctNum >= 70 ? 'warn' : 'ok');
    return {
      used: '168K', limit: limitLabel, pctNum, pctText: `${pctNum}%`, level,
      hint: '按最近一次模型请求输入 token / 当前所选上下文窗口估算'
    };
  };

  ctx.summary = () => {
    const s = inst.s;
    const rawItem = ctx.currentItem();
    const item = rawItem && rawItem.title !== undefined ? rawItem : {id: '', title: '远程控制', statusLabel: '未选择', running: false, rel: ''};
    const isSub = ctx.isSubView() && Boolean(inst.data.subagents[s.currentConvId]);
    const main = ctx.mainConv() || {projectId: '', id: '', title: ''};
    const proj = findProject(inst.data, main.projectId) || {path: '局域网远程控制', short: '远程控制'};
    let stLabel = item.statusLabel || '运行中';
    let stState = dotState(item);
    if (!isSub && s.runStopped) { stLabel = '已取消'; stState = 'error'; }
    if (!isSub && s.askVisible && !s.askSubmitted) { stLabel = '待回答'; stState = 'waiting'; }
    return {
      title: item.title || '（无标题）',
      statusLabel: stLabel,
      statusState: stState,
      modeBadge: isSub ? '子代理' : '主代理',
      isSub,
      parent: isSub ? {id: main.id, title: main.title} : null,
      workspace: proj.path,
      shortWs: proj.short,
      id: isSub ? `conv_sub_${item.id}_9f2c` : 'conv_8f3a2c91e4b7d1',
      roundsText: isSub ? '4 轮' : '12 轮',
      runsText: '3 次对话',
      model: s.params.model,
      usageText: '↑ 186.2K ↓ 14.8K · 缓存 142.0K',
      lastActive: item.running && !s.runStopped ? '刚刚' : (item.rel || '刚刚'),
      stats: [
        {label: '开始执行', value: '14:32'},
        {label: '执行时间', value: isSub ? item.duration || '48s' : '08m 24s'},
        {label: '上下文', value: ctx.usage().pctText},
        {label: '推理深度', value: ctx.paramLabel('effort')},
        {label: 'Fast', value: s.params.fast === 'on' ? '开' : '关'}
      ]
    };
  };

  const isOpen = (key) => (key in inst.s.folds ? Boolean(inst.s.folds[key]) : false);
  ctx.isOpen = isOpen;

  ctx.flow = () => {
    const s = inst.s;
    if (Array.isArray(s.customFlow)) return s.customFlow;
    const out = [];
    const pushCall = (roundIdx, call) => {
      out.push({
        ...call, type: 'call', toolType: call.type, id: call.foldKey, round: roundIdx, foldKey: call.foldKey,
        open: isOpen(call.foldKey)
      });
    };

    if (ctx.isSubView()) {
      const sub = ctx.currentItem();
      out.push({type: 'user', id: 'su-1', role: '任务提示词', time: '14:36', text: sub.prompt});
      out.push({type: 'round-head', id: 'sr1', round: 1, label: '第 1 轮', model: s.params.model, meta: '耗时 8.6s · ↑ 12.4K ↓ 380'});
      out.push({type: 'thought', id: 'sth1', round: 1, foldKey: `think:${sub.id}:1`, open: isOpen(`think:${sub.id}:1`), meta: `2.1s · 246 字`, text: `先定位与「${sub.title}」直接相关的选择器，确认现有 DOM 顺序与约束，避免修改到桌面端既有行为。重点检查 control/execution.css 与 test/execution.test.js 中断言。`});
      pushCall(1, {type: 'read', foldKey: `call:sub:${sub.id}:read`, icon: 'file', title: 'execution.css', dir: 'control/', path: 'control/execution.css', ext: 'css', badge: 'CSS', meta: '已读取 64 行', metaState: 'ok', codeLines: CODE_CSS_LINES, startLine: 900});
      if (sub.running) {
        out.push({type: 'round-head', id: 'sr2', round: 2, label: '第 2 轮', model: s.params.model, meta: '正在执行 · ↑ 14.1K ↓ 512', status: '运行中'});
        pushCall(2, {type: 'write', foldKey: `call:sub:${sub.id}:wr`, icon: 'file', title: 'execution.css', dir: 'control/', path: 'control/execution.css', ext: 'css', badge: 'CSS', meta: '+38 −9', metaState: 'ok', add: 38, del: 9, diff: DIFF_CSS, canDiff: true});
      } else {
        out.push({type: 'assistant', id: 'sa1', round: 2, text: `已完成「${sub.title}」。${sub.result} 相关结论已同步给主会话，可点击右上角「主代理 →」返回查看整体进度。`});
      }
      return out;
    }

    // 其他普通会话（非主会话、非子代理）：按会话自身主题与状态生成对应时间流
    if (s.currentConvId !== 's-main') {
      const conv = ctx.currentItem();
      const firstText = s.sentMessages.length ? s.sentMessages[0].text : `请处理「${conv.title}」，完成后给出变更摘要与验证结果。`;
      out.push({type: 'user', id: 'cu1', role: '用户', time: '13:58', text: firstText});
      out.push({type: 'round-head', id: 'cr1', round: 1, label: '第 1 轮', model: s.params.model, meta: conv.running ? '正在执行 · ↑ 24.6K ↓ 640' : '耗时 46.2s · ↑ 28.4K ↓ 1.8K', status: conv.running ? '运行中' : ''});
      out.push({type: 'thought', id: 'cth1', round: 1, foldKey: `think:${conv.id}:1`, open: isOpen(`think:${conv.id}:1`), meta: '1.8s · 192 字', text: '先检索相关实现与现有测试覆盖范围，确认修改边界后再动手，避免影响已有配置兼容性。'});
      pushCall(1, {
        type: 'search', foldKey: `call:${conv.id}:search`, icon: 'search', title: '代码搜索',
        sub: conv.title.slice(0, 12), path: 'control/', meta: '12 处匹配', metaState: 'ok',
        matches: ['control/execution-server.js:629', 'control/execution-server.js:694', 'control/execution-ui.js:2331'], open: isOpen(`call:${conv.id}:search`)
      });
      if (conv.status === 'waiting') {
        out.push({type: 'assistant', id: 'ca-w', round: 1, text: '方案整理完成，在动手修改前有两个关键取舍需要与你确认，确认后我会立即继续实现。'});
        pushCall(1, {
          type: 'ask', foldKey: 'ask-tl', icon: 'question', title: `向用户提问 · ${ASK_QUESTIONS[0].prompt.slice(0, 14)}…`,
          meta: s.askSubmitted ? '已提交' : '等待回答', metaState: s.askSubmitted ? 'ok' : 'wait',
          questions: ASK_QUESTIONS, open: isOpen('ask-tl'), pendingAsk: !s.askSubmitted
        });
      } else if (conv.running) {
        pushCall(1, {
          type: 'shell', foldKey: `call:${conv.id}:sh`, icon: 'terminal', title: '执行相关检查脚本',
          sub: 'node --test test/execution.test.js', command: 'node --test test/execution.test.js',
          output: SHELL_OUT_LIVE, pending: !s.runStopped, meta: s.runStopped ? '已取消' : '运行中', metaState: s.runStopped ? 'muted' : 'run', open: isOpen(`call:${conv.id}:sh`)
        });
      } else {
        pushCall(1, {
          type: 'replace', foldKey: `call:${conv.id}:wr`, icon: 'file', title: 'execution-server.js', dir: 'control/', path: 'control/execution-server.js',
          ext: 'js', badge: 'JS', meta: '+18 −4', metaState: 'ok', add: 18, del: 4, diff: DIFF_CSS, canDiff: true, canPreview: true
        });
        out.push({type: 'assistant', id: 'ca-done', round: 1, text: `「${conv.title}」已完成并通过验证，变更已写入对应文件。你可以继续追问或下发下一步任务。`});
      }
      for (const m of s.sentMessages.slice(1)) {
        out.push({type: 'user', id: m.id, role: '用户', time: m.time, text: m.text});
      }
      return out;
    }

    // 主会话完整时间流
    out.push({
      type: 'user', id: 'u1', role: '用户', time: '14:32',
      text: '把远程控制页改成更适合阅读的卡片化风格，重点优化手机端操作体验。先看 control/execution.html 和 control/execution.css 现在的布局问题，给出改造方案并落地。'
    });
    out.push({type: 'round-head', id: 'r1', round: 1, label: '第 1 轮', model: s.params.model, meta: '耗时 18.6s · ↑ 42.8K ↓ 1.2K'});
    out.push({
      type: 'thought', id: 'th1', round: 1, foldKey: 'think:r1', open: isOpen('think:r1'), meta: '3.2s · 418 字',
      text: '用户希望卡片化并优化手机端交互。先检查 control/execution.css 的移动端断点（913 行附近）与底部输入区占位规则，确认现状中 28px 小按钮、summary 换行与底部大面积 padding 的来源，再决定卡片层级与 Bottom Sheet 复用方案。'
    });
    out.push({
      type: 'assistant', id: 'a1', round: 1,
      text: '已完成现状梳理，主要问题集中在移动端：**底部面板叠加预留空间过大**、**会话操作按钮仅 28px 容易误触**、**工具卡头部换行碎裂**。我会在 control/execution.css 中引入统一的卡片头部契约，并把提问与设置面板改为可最小化的底部弹层。'
    });
    pushCall(1, {
      type: 'read', foldKey: 'call:read1', icon: 'file', title: 'execution.css', dir: 'control/', path: 'control/execution.css',
      ext: 'css', badge: 'CSS', meta: '已读取 120 行 · :913', metaState: 'ok', codeLines: CODE_CSS_LINES, startLine: 900, line: 913
    });
    pushCall(1, {
      type: 'replace', foldKey: 'call:wr1', icon: 'file', title: 'execution.css', dir: 'control/', path: 'control/execution.css',
      ext: 'css', badge: 'CSS', meta: '+11 −5', metaState: 'ok', add: 11, del: 5, diff: DIFF_CSS, canDiff: true, canPreview: true
    });

    out.push({type: 'round-head', id: 'r2', round: 2, label: '第 2 轮', model: s.params.model, meta: '耗时 2m 04s · ↑ 68.4K ↓ 3.6K'});
    out.push({type: 'assistant', id: 'a2', round: 2, text: '我把移动端断点与底部弹层拆给子代理并行处理，主会话同步维护待办清单，避免多线程修改相互覆盖。'});
    for (const subId of ['sub-1', 'sub-2']) {
      const sub = inst.data.subagents[subId];
      if (!sub) continue;
      const pending = sub.running && !s.runStopped;
      pushCall(2, {
        type: 'task', foldKey: `task-detail:${subId}`, icon: 'sparkle', chip: '子代理',
        title: sub.title, subagentId: sub.id, running: pending,
        meta: pending ? '子代理运行中' : '已完成', metaState: pending ? 'run' : 'ok',
        duration: pending ? '1m 12s' : sub.duration, prompt: sub.prompt, result: sub.result,
        open: isOpen(`task-detail:${subId}`)
      });
    }
    pushCall(2, {
      type: 'todo', foldKey: 'call:todo', icon: 'list', title: '待办清单',
      meta: '5 项 · 2 完成 · 1 进行中 · 2 待办', metaState: '', todos: TODOS_SAMPLE, open: isOpen('call:todo')
    });

    out.push({type: 'round-head', id: 'r3', round: 3, label: '第 3 轮', model: s.params.model, meta: '耗时 4.2s · ↑ 76.1K ↓ 820', status: s.runStopped ? '已取消' : '正在执行'});
    if (s.runStopped) {
      out.push({type: 'assistant', id: 'a-stop', round: 3, text: '已收到停止指令，当前命令执行已中断。你可以调整输入或参数后继续发送。'});
    } else {
      pushCall(3, {
        type: 'shell', foldKey: 'call:shell-live', icon: 'terminal', title: '运行执行页样式与交互回归测试',
        sub: 'node --test test/execution.test.js', command: 'node --test test/execution.test.js',
        output: SHELL_OUT_LIVE, pending: true, meta: '运行中 · 4.2s', metaState: 'run', open: isOpen('call:shell-live')
      });
    }

    if (s.hasAsk || s.scene === 'ask') {
      pushCall(3, {
        type: 'ask', foldKey: 'ask-tl', icon: 'question', title: `向用户提问 · ${ASK_QUESTIONS[0].prompt.slice(0, 14)}…`,
        meta: s.askSubmitted ? '已提交' : '等待回答', metaState: s.askSubmitted ? 'ok' : 'wait',
        questions: ASK_QUESTIONS, open: isOpen('ask-tl'), pendingAsk: !s.askSubmitted
      });
    }

    for (const m of s.sentMessages) {
      out.push({type: 'user', id: m.id, role: '用户', time: m.time, text: m.text});
    }
    return out;
  };

  ctx.viewerData = () => {
    const v = inst.s.viewer;
    if (!v) return null;
    if (v.kind === 'terminal') {
      return {
        badge: 'TERM', ext: 'terminal', title: v.title, path: '', meta: v.meta || '运行中',
        isTerminal: true, tabs: [], tab: 'terminal',
        bodyHtml: termHtml(v.command || 'node --test test/execution.test.js', SHELL_OUT_OK)
      };
    }
    const isMd = v.ext === 'md';
    if (v.loading || v.errorText) {
      return {
        badge: v.badge || 'FILE', ext: (v.badge || 'file').toLowerCase(), title: v.title || '文件',
        path: v.path || '', meta: v.meta || '', isTerminal: false, tabs: [], tab: '',
        loading: Boolean(v.loading), errorText: v.errorText || '', bodyHtml: '', foot: ''
      };
    }
    const tabs = v.canDiff
      ? [{id: 'preview', label: '预览'}, {id: 'code', label: '源码'}, {id: 'diff', label: '变更'}]
      : (isMd ? [{id: 'preview', label: '预览'}, {id: 'code', label: '源码'}] : [{id: 'code', label: '代码'}, {id: 'preview', label: '预览'}]);
    const tab = v.tab || tabs[0].id;
    let bodyHtml = '';
    if (tab === 'diff') bodyHtml = diffHtml(v.canDiff ? v.diff || DIFF_CSS : DIFF_CSS);
    else if (tab === 'preview' || (isMd && tab === 'preview')) {
      bodyHtml = isMd
        ? `<div class="md-doc">${md(MD_SAMPLE)}</div>`
        : `<div class="code-wrap">${codeHtml(CODE_CSS_LINES, 913, 0)}</div>`;
    } else {
      const lines = v.path && v.path.endsWith('.js') ? CODE_UI_JS : CODE_CSS_LINES;
      bodyHtml = `<div class="code-wrap">${codeHtml(lines, v.path && v.path.endsWith('.js') ? 6468 : 913, v.line ? Number(v.line) : (v.path && v.path.endsWith('.js') ? 6468 : 0))}</div>`;
    }
    const truncText = v.truncatedNote ? `文件较大：仅显示前 ${v.truncatedChars || '48,000'} 字符（共 ${v.bytesText || '1,728,214'} 字节）` : '';
    const baseFoot = tab === 'diff' ? `${v.add || 11} 行新增 · ${v.del || 5} 行删除 · 行级 diff 对比` : (truncText || 'UTF-8 · 普通文本文件');
    return {
      badge: v.badge || 'FILE', ext: (v.badge || 'file').toLowerCase(), title: v.title || '文件',
      path: v.path || '', meta: (v.meta || '工作区内文件') + (v.truncatedNote ? ' · 已截断' : ''), isTerminal: false,
      tabs, tab, bodyHtml, truncatedNote: v.truncatedNote ? truncText : '', loading: false, errorText: '',
      foot: baseFoot
    };
  };

  return ctx;
}
