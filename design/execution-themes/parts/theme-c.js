/* ==========================================================================
 * 方案 C · 通透浮岛（Soft Bento）—— 模板与视图函数
 * 仅通过 renderApp / renderSessionList 与 ctx 协作，所有动作走约定 data-action。
 * ========================================================================== */
(function () {
  function pill(text, tone, dotState) {
    const dot = dotState ? `<span class="c-dot" data-state="${dotState}"></span>` : '';
    return `<span class="c-pill" data-tone="${tone || 'muted'}">${dot}${text}</span>`;
  }

  function chev(open, size = 15) {
    return `<span class="c-chev${open ? ' open' : ''}">${ctxIcon('chevron', size)}</span>`;
  }

  let _ctx = null;
  function ctxIcon(name, size = 16) { return _ctx.icon(name, size); }

  function statusTone(state) {
    return {running: 'ok', waiting: 'warn', error: 'err', done: 'muted', idle: 'muted'}[state] || 'muted';
  }

  function sessionCard(sess, s, ctx, isMobile) {
    const selected = s.currentConvId === sess.id || (ctx.mainConvId() === sess.id && ctx.isSubView() && s.pane === 'detail' && false);
    const dot = ctx.dotState(sess);
    const stLabel = sess.status === 'waiting' ? '待回答' : (sess.statusLabel || '已完成');
    const inner = `<div class="c-sess-inner">
      <button type="button" class="c-sess-btn" data-action="open-session" data-id="${ctx.esc(sess.id)}">
        <span class="c-sess-top"><span class="c-dot" data-state="${dot}"></span><span class="c-sess-title">${ctx.esc(sess.title)}</span></span>
        <span class="c-sess-meta">${ctx.esc(stLabel)} · ${ctx.esc(sess.rel || '刚刚')}</span>
      </button>
      <button type="button" class="c-sess-more" data-action="session-menu" data-id="${ctx.esc(sess.id)}" aria-label="会话操作">${ctx.icon('more', 16)}</button>
    </div>`;
    return `<div class="c-sess-card swipe-wrap" data-selected="${selected ? '1' : '0'}" data-swipe="1">
      ${isMobile ? `<div class="swipe-actions"><button type="button" class="swipe-pin-btn" data-action="pin-session" data-id="${ctx.esc(sess.id)}">${ctx.icon('pin', 15)}<span>${sess.pinned ? '取消' : '钉住'}</span></button><button type="button" class="swipe-del-btn" data-action="delete-session" data-id="${ctx.esc(sess.id)}">${ctx.icon('trash', 15)}<span>删除</span></button></div>` : ''}
      <div class="swipe-track">${inner}</div>
    </div>`;
  }

  function subagentTree(sess, s, ctx) {
    if (!sess.subagents || !sess.subagents.length) return '';
    const subs = sess.subagents.map((id) => ctx.data.subagents[id]).filter(Boolean);
    const runningCount = subs.filter((x) => x.running).length;
    const hasActiveSub = subs.some((x) => x.id === s.currentConvId);
    const key = `subs:${sess.id}`;
    const open = (key in s.folds) ? s.folds[key] : hasActiveSub;
    return `<div class="c-sub-tree">
      <button type="button" class="c-tree-sub" data-action="toggle-subs" data-id="${ctx.esc(sess.id)}">
        ${ctx.icon('sparkle', 13)}<span>子代理 · ${subs.length}${runningCount ? `（${runningCount} 运行中）` : ''}</span>
        ${chev(open, 12)}
      </button>
      ${open ? `<div class="c-sub-list">${subs.map((sub) => `<button type="button" class="c-sub-item" data-action="open-session" data-id="${ctx.esc(sub.id)}" data-active="${s.currentConvId === sub.id ? '1' : '0'}">
        <span class="c-dot" data-state="${ctx.dotState(sub)}"></span><span class="c-sub-item-title">${ctx.esc(sub.title)}</span><span style="font-size:10.5px;color:var(--muted)">${ctx.esc(sub.duration)}</span>
      </button>`).join('')}</div>` : ''}
    </div>`;
  }

  function projectChildren(proj, s, ctx, isMobile) {
    const all = ctx.data.sessions.filter((x) => x.projectId === proj.id);
    const pinned = all.filter((x) => x.pinned);
    const normal = all.filter((x) => !x.pinned);
    const q = (s.search || '').trim().toLowerCase();
    const filterFn = (x) => {
      if (s.statusFilter === 'running' && !x.running) return false;
      if (s.statusFilter === 'waiting' && x.status !== 'waiting') return false;
      if (q && !x.title.toLowerCase().includes(q)) return false;
      return true;
    };
    const pinnedShown = pinned.filter(filterFn);
    const normalShown = normal.filter(filterFn);
    const showMore = s.folds[`more:${proj.id}`];

    let html = '';
    if (pinned.length) {
      const pk = `pinned-tree:${proj.id}`;
      const pOpen = (pk in s.folds) ? s.folds[pk] : pinnedShown.some((x) => x.id === s.currentConvId);
      html += `<button type="button" class="c-tree-sub" style="color:var(--fg-2)" data-action="toggle-pinned" data-id="${ctx.esc(proj.id)}">
        ${ctx.icon('pin', 12)}<span>钉住的会话 · ${pinned.length}</span>${chev(pOpen, 12)}
      </button>`;
      if (pOpen) html += `<div style="margin-left:8px">${pinnedShown.map((x) => sessionCard(x, s, ctx, isMobile)).join('') || '<div style="padding:6px 10px;font-size:11px;color:var(--muted)">当前筛选下无钉住会话</div>'}</div>`;
    }
    const limit = (q || s.statusFilter !== 'all' || showMore) ? normalShown.length : Math.min(4, normalShown.length);
    html += normalShown.slice(0, limit).map((x) => sessionCard(x, s, ctx, isMobile)).join('');
    if (limit < normalShown.length) {
      html += `<button type="button" class="c-link-btn" style="width:100%;text-align:left;padding:8px 12px;font-size:11.5px;color:var(--muted)" data-action="load-more" data-id="${ctx.esc(proj.id)}">加载更多（还有 ${normalShown.length - limit} 个会话）</button>`;
    } else if (!html) {
      html += `<div style="padding:10px;font-size:12px;color:var(--muted);text-align:center">暂无匹配会话</div>`;
    }
    html += subagentTree(ctx.data.sessions.find((x) => x.projectId === proj.id && x.id === s.currentConvId) || all.find((x) => x.subagents) || {}, s, ctx);
    return html;
  }

  function renderSessionList(s, ctx) {
    _ctx = ctx;
    const q = (s.search || '').trim().toLowerCase();
    const groups = ctx.data.groups;
    const sortedProjects = [...ctx.data.projects].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));

    const renderProjBlock = (proj, isMobile) => {
      const cnt = ctx.data.sessions.filter((x) => x.projectId === proj.id).length;
      const matched = !q || proj.name.toLowerCase().includes(q) || ctx.data.sessions.some((x) => x.projectId === proj.id && x.title.toLowerCase().includes(q));
      if (!matched) return '';
      return `<div class="${isMobile ? 'c-ml-card' : 'c-proj-block'}" data-proj="${ctx.esc(proj.id)}">
        <div class="c-proj-row">
          <button type="button" class="c-proj-main" data-action="toggle-project" data-id="${ctx.esc(proj.id)}">
            ${chev(!proj.collapsed, 13)}
            ${ctx.icon('folder', 15)}
            <span class="c-proj-name">${ctx.esc(proj.name)}</span>
            ${proj.pinned ? ctx.icon('pin', 11) : ''}
            <span class="c-proj-count">${cnt}</span>
          </button>
          <button type="button" class="c-sess-more" data-action="new-session-in-project" data-ws="${ctx.esc(proj.path)}" aria-label="在此项目新建会话">${ctx.icon('plus', 15)}</button>
          <button type="button" class="c-sess-more" data-action="project-menu" data-id="${ctx.esc(proj.id)}" aria-label="项目菜单">${ctx.icon('more', 15)}</button>
        </div>
        ${!proj.collapsed ? `<div class="c-proj-children">${projectChildren(proj, s, ctx, isMobile)}</div>` : ''}
      </div>`;
    };

    if (s.device === 'mobile') {
      // 手机一级页列表内容（外层负责大标题、搜索框与 Tab Bar）
      const actives = ctx.data.sessions.filter((x) => x.running || x.status === 'waiting');
      let html = '';
      if (!q && s.statusFilter === 'all') {
        html += `<div class="c-ml-section"><span>正在工作 · ${actives.length}</span><span style="font-weight:500;color:var(--accent)">实时</span></div>
          <div class="c-ml-active-rail">${actives.map((a) => `<button type="button" class="c-ml-active-card" data-action="open-session" data-id="${ctx.esc(a.id)}">
            <span class="c-ml-active-top"><span class="c-dot" data-state="${ctx.dotState(a)}"></span><span class="c-ml-active-name">${ctx.esc(a.title)}</span></span>
            <span class="c-ml-active-meta" style="display:block">${a.status === 'waiting' ? '等待你的回答' : '正在运行'} · ${ctx.esc(a.rel)}</span>
          </button>`).join('')}</div>`;
      }
      const grouped = new Set();
      for (const g of groups) {
        const inGroup = sortedProjects.filter((p) => p.groupId === g.id);
        if (!inGroup.length) continue;
        const blocks = inGroup.map((p) => { grouped.add(p.id); return renderProjBlock(p, true); }).join('');
        if (blocks.trim()) {
          const gOpen = !s.folds[`group:${g.id}`];
          html += `<button type="button" class="c-ml-section" style="width:100%;border:0;background:none;cursor:pointer;text-align:left" data-action="toggle-group" data-id="${ctx.esc(g.id)}">
            <span>${ctx.esc(g.name)}</span><span style="display:flex;align-items:center;gap:4px">${inGroup.length} 个项目 ${chev(gOpen, 12)}</span>
          </button>`;
          if (gOpen) html += blocks;
        }
      }
      const ungrouped = sortedProjects.filter((p) => !p.groupId || !groups.some((g) => g.id === p.groupId));
      const ugHtml = ungrouped.map((p) => renderProjBlock(p, true)).join('');
      if (ugHtml.trim()) html += `<div class="c-ml-section"><span>未分组项目</span></div>${ugHtml}`;
      if (!html.trim()) html += `<div class="c-card" style="padding:28px 16px;text-align:center;color:var(--muted);font-size:13px">没有匹配的会话或项目</div>`;
      return html;
    }

    // 桌面侧栏列表内容
    const actives = ctx.data.sessions.filter((x) => x.running || x.status === 'waiting');
    let html = `<div class="c-sec-head"><span class="c-sec-head-left">活跃会话 ${actives.length ? `<span class="c-pill" data-tone="accent" style="height:18px;font-size:10px">${actives.length}</span>` : ''}</span>
      <button type="button" class="c-link-btn" style="color:${s.followActive ? 'var(--accent)' : 'var(--muted)'}" data-action="toggle-follow">${s.followActive ? '● 跟随活跃' : '○ 跟随已暂停'}</button></div>`;
    html += actives.map((a) => `<button type="button" class="c-live-card" data-action="open-session" data-id="${ctx.esc(a.id)}" data-selected="${s.currentConvId === a.id ? '1' : '0'}">
      <span class="c-live-top"><span class="c-dot" data-state="${ctx.dotState(a)}"></span><span class="c-live-title">${ctx.esc(a.title)}</span>${a.status === 'waiting' ? '<span class="c-pill" data-tone="warn">待回答</span>' : ''}</span>
      <span class="c-live-meta" style="display:block">${a.running ? '运行中' : '待回答'} · ${ctx.esc(a.rel)}</span>
    </button>`).join('');

    html += `<div class="c-sec-head"><span>项目与会话</span><button type="button" class="c-link-btn" data-action="collapse-all">${s.allCollapsed ? '全部展开' : '全部收起'}</button></div>`;
    for (const g of groups) {
      const inGroup = sortedProjects.filter((p) => p.groupId === g.id);
      if (!inGroup.length) continue;
      const gOpen = !s.folds[`group:${g.id}`];
      html += `<button type="button" class="c-group-h" data-action="toggle-group" data-id="${ctx.esc(g.id)}">${chev(gOpen, 12)}${ctx.icon('layers', 13)}<span>${ctx.esc(g.name)}</span><span style="margin-left:auto;font-weight:500">${inGroup.length}</span></button>`;
      if (gOpen) html += inGroup.map((p) => renderProjBlock(p, false)).join('');
    }
    const ungrouped = sortedProjects.filter((p) => !p.groupId || !groups.some((g) => g.id === p.groupId));
    if (ungrouped.length) html += ungrouped.map((p) => renderProjBlock(p, false)).join('');
    return html;
  }

  function renderMobileListPage(s, ctx) {
    const waitingCount = ctx.data.sessions.filter((x) => x.status === 'waiting').length;
    const runningCount = ctx.data.sessions.filter((x) => x.running).length;
    return `<div class="c-mobile-list">
      <div class="c-ml-head">
        <div>
          <div class="c-ml-title">远程控制</div>
          <div class="c-ml-sub"><span class="c-dot" data-state="running" class="breath"></span><span>局域网已连接 · ${runningCount} 个会话运行中</span><span class="c-beta-tag">BETA</span></div>
        </div>
        <button type="button" class="c-icon-btn c-top-hit" data-action="toggle-theme" aria-label="切换主题" style="background:var(--surface);box-shadow:var(--sh-card)">${ctx.icon(s.theme === 'dark' ? 'sun' : 'moon', 18)}</button>
      </div>
      <div class="c-ml-toolbar">
        <div class="c-ml-search-row">
          <div class="c-side-search">${ctx.icon('search', 15)}<input class="c-search-input" data-role="search" placeholder="搜索项目或会话…" value="${ctx.esc(s.search)}"></div>
          <button type="button" class="c-icon-btn c-top-hit" data-action="open-group-modal" aria-label="新建项目组" title="新建项目组" style="background:var(--surface);box-shadow:var(--sh-card)">${ctx.icon('layers', 18)}</button>
        </div>
        <div class="c-ml-filters">
          <button type="button" class="c-chip ${s.statusFilter === 'all' ? 'on' : ''}" data-action="set-filter" data-value="all">全部</button>
          <button type="button" class="c-chip ${s.statusFilter === 'running' ? 'on' : ''}" data-action="set-filter" data-value="running">运行中</button>
          <button type="button" class="c-chip ${s.statusFilter === 'waiting' ? 'on' : ''}" data-action="set-filter" data-value="waiting">待我回答${waitingCount ? ` (${waitingCount})` : ''}</button>
          <button type="button" class="c-chip" data-action="collapse-all">${s.allCollapsed ? '全部展开' : '全部收起'}</button>
        </div>
      </div>
      <div class="c-ml-scroll" data-scroll><div data-slot="session-list">${renderSessionList(s, ctx)}</div></div>
      <div class="c-tabbar">
        <button type="button" class="c-tabbar-item ${s.statusFilter !== 'waiting' ? 'on' : ''}" data-action="set-filter" data-value="all">${ctx.icon('layers', 20)}<span>会话</span></button>
        <button type="button" class="c-tabbar-item ${s.statusFilter === 'waiting' ? 'on' : ''}" data-action="set-filter" data-value="waiting">${ctx.icon('bell', 20)}<span>待处理</span>${waitingCount ? `<span class="c-tabbar-badge">${waitingCount}</span>` : ''}</button>
        <button type="button" class="c-tabbar-fab" data-action="new-session" aria-label="新建会话">${ctx.icon('plus', 22)}</button>
        <button type="button" class="c-tabbar-item" data-action="toggle-settings">${ctx.icon('sliders', 20)}<span>设置</span></button>
        <button type="button" class="c-tabbar-item" data-action="toggle-theme">${ctx.icon(s.theme === 'dark' ? 'sun' : 'moon', 20)}<span>${s.theme === 'dark' ? '浅色' : '暗黑'}</span></button>
      </div>
    </div>`;
  }

  function renderUsageDetail(s, ctx) {
    if (!s.usageOpen) return '';
    const u = ctx.usage();
    const body = `<div style="display:flex;align-items:center;gap:16px;padding:4px 0 14px">
        <div style="font-size:30px;font-weight:800;color:${u.level === 'bad' ? 'var(--err)' : (u.level === 'warn' ? 'var(--warn)' : 'var(--accent)')};letter-spacing:-.02em">${u.pctText}</div>
        <div style="flex:1"><div class="c-progress-track" style="margin:0;height:8px"><div class="c-progress-fill" style="width:${u.pctNum}%;background:${u.level === 'bad' ? 'var(--err)' : (u.level === 'warn' ? 'var(--warn)' : 'var(--accent-solid)')}"></div></div>
        <div style="font-size:11.5px;color:var(--muted);margin-top:7px">已用 ${u.used} / 窗口 ${u.limit}</div></div>
      </div>
      <div class="c-usage-row"><span>最近请求输入</span><strong>${u.used}</strong></div>
      <div class="c-usage-row"><span>上下文窗口</span><strong>${u.limit}</strong></div>
      <div class="c-usage-row"><span>占用比例</span><strong>${u.pctText}</strong></div>
      <div class="c-usage-hint">${ctx.esc(u.hint)}</div>`;
    if (s.device === 'mobile') {
      return `<div class="c-mask" data-action="toggle-usage" style="z-index:270"></div><div class="c-sheet-wrap" style="z-index:271"><div class="c-sheet" style="max-height:60%">
        <div class="ctx-grab"></div>
        <div class="c-sheet-head"><span class="c-sheet-title">上下文占用</span><button type="button" class="c-icon-btn" data-action="toggle-usage">${ctx.icon('close', 18)}</button></div>
        <div class="c-sheet-body">${body}</div>
        <div class="c-sheet-foot"><button type="button" class="c-btn primary" data-action="toggle-usage">知道了</button></div>
      </div></div>`;
    }
    return `<div class="c-usage-pop">${body}</div>`;
  }

  function renderTopbar(s, ctx) {
    const sum = ctx.summary();
    const isMobile = s.device === 'mobile';
    const subs = ctx.subagentsOfMain();
    if (isMobile) {
      return `<header class="c-topbar">
        <button type="button" class="c-icon-btn c-top-hit" data-action="go-list" aria-label="返回会话列表">${ctx.icon('back', 20)}</button>
        <div class="c-crumb">
          <div class="c-crumb-title"><span style="overflow:hidden;text-overflow:ellipsis">${ctx.esc(sum.title)}</span></div>
        </div>
        ${sum.isSub ? `<button type="button" class="c-chip on" data-action="go-main" style="height:32px;padding:0 10px">主代理</button>` : (subs.length ? `<button type="button" class="c-icon-btn" data-action="toggle-agents" aria-label="代理编队" title="代理编队" style="width:36px;height:36px">${ctx.icon('sparkle', 17)}</button>` : '')}
        <button type="button" class="c-icon-btn" data-action="toggle-settings" aria-label="会话设置">${ctx.icon('sliders', 18)}</button>
      </header>`;
    }
    return `<header class="c-topbar">
      <button type="button" class="c-icon-btn" data-action="toggle-sidebar" aria-label="侧栏开关" title="显示 / 隐藏侧栏">${ctx.icon('panel', 18)}</button>
      <div class="c-crumb">
        <div class="c-crumb-path"><span>${ctx.esc(sum.shortWs)}</span><span>›</span><span>Grok Build</span></div>
        <div class="c-crumb-title"><span style="overflow:hidden;text-overflow:ellipsis">${ctx.esc(sum.title)}</span><span class="c-pill" data-tone="${sum.isSub ? 'sub' : 'accent'}">${sum.modeBadge}</span></div>
      </div>
      ${sum.isSub ? `<button type="button" class="c-chip on" data-action="go-main">${ctx.icon('back', 14)}<span>主代理</span></button>` : ''}
      <div class="c-top-right">
        <span class="c-live-status"><span class="c-dot breath" data-state="${sum.statusState}"></span><span>${ctx.esc(sum.statusLabel === '待回答' ? '等待回答' : (sum.statusLabel === '运行中' ? '实时执行中' : '在线'))}</span></span>
        ${subs.length ? `<button type="button" class="c-chip" data-action="toggle-agents" title="查看主代理与子代理编队">${ctx.icon('sparkle', 14)}<span>编队 ${subs.length + 1}</span></button>` : ''}
        <button type="button" class="c-icon-btn" data-action="toggle-settings" title="会话设置" aria-label="会话设置">${ctx.icon('sliders', 17)}</button>
        <button type="button" class="c-icon-btn" data-action="toggle-theme" title="切换明暗主题" aria-label="切换主题">${ctx.icon(s.theme === 'dark' ? 'sun' : 'moon', 17)}</button>
      </div>
    </header>`;
  }

  function renderSummary(s, ctx) {
    const sum = ctx.summary();
    if (s.device === 'mobile') {
      return `<section class="c-card c-hero-compact">
        <button type="button" class="c-hero-c-row" data-action="toggle-summary">
          <span class="c-dot" data-state="${sum.statusState}"></span>
          <span class="c-hero-c-ws">${ctx.esc(sum.shortWs)} · ${sum.roundsText} · ${ctx.esc(sum.model)}</span>
          ${pill(sum.statusLabel, statusTone(sum.statusState))}
          ${ctx.icon(s.summaryExpanded ? 'chevron-up' : 'chevron-down', 14)}
        </button>
        ${s.summaryExpanded ? `<div class="c-stats">${sum.stats.map((st) => `<div class="c-stat"><span class="c-stat-label">${ctx.esc(st.label)}</span><span class="c-stat-val">${ctx.esc(st.value)}</span></div>`).join('')}</div>
          <div style="display:flex;align-items:center;gap:8px;margin-top:10px;font-size:11px;color:var(--muted)"><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${ctx.esc(sum.workspace)}</span><button type="button" class="c-link-btn" data-action="copy-id" data-id="${ctx.esc(sum.id)}">复制 ID</button></div>` : ''}
      </section>`;
    }
    return `<section class="c-card c-hero">
      <div class="c-hero-top">
        <span class="c-hero-title">${ctx.esc(sum.title)}</span>
        ${pill(sum.statusLabel, statusTone(sum.statusState), sum.statusState)}
        <span class="c-pill" data-tone="${sum.isSub ? 'sub' : 'accent'}">${sum.modeBadge}</span>
        <button type="button" class="c-btn sm" data-action="copy-id" data-id="${ctx.esc(sum.id)}">${ctx.icon('link', 13)}<span>复制会话 ID</span></button>
      </div>
      <div class="c-hero-meta">
        <span class="c-ws">${ctx.icon('folder', 13)}<span>${ctx.esc(sum.workspace)}</span></span>
        <span class="c-mono">${ctx.esc(sum.roundsText)} · ${ctx.esc(sum.runsText)}</span>
        <span class="c-mono">${ctx.esc(sum.model)}</span>
        <span class="c-mono">${ctx.esc(sum.usageText)}</span>
      </div>
      <div class="c-stats">${sum.stats.map((st, i) => `<div class="c-stat">
        <span class="c-stat-label">${ctx.esc(st.label)}</span>
        <span class="c-stat-val"${i === 2 ? ' style="color:var(--accent)"' : ''}>${ctx.esc(st.value)}</span>
      </div>`).join('')}</div>
    </section>`;
  }

  function renderAgentsStrip(s, ctx) {
    const subs = ctx.subagentsOfMain();
    if (!subs.length) return '';
    const mainActive = !ctx.isSubView();
    const mainConv = ctx.mainConv();
    const canShowOnDesktop = s.device !== 'mobile' || mainActive || true;
    if (!canShowOnDesktop) return '';
    return `<div class="c-agents-strip" role="navigation" aria-label="主会话与子代理切换">
      <button type="button" class="c-agent-tab ${mainActive ? 'on' : ''}" data-action="open-session" data-id="${ctx.esc(mainConv.id)}">
        ${ctx.icon('layers', 14)}<span>主会话</span>${!mainActive && mainConv.running ? '<span class="c-dot" data-state="running"></span>' : ''}
      </button>
      ${subs.map((sub) => `<button type="button" class="c-agent-tab ${sub.active ? 'on' : ''}" data-action="open-session" data-id="${ctx.esc(sub.id)}" title="${ctx.esc(sub.title)}">
        <span class="c-dot" data-state="${sub.dot}"></span><span>${ctx.esc(sub.title)}</span><span class="dur">${ctx.esc(sub.duration)}</span>
      </button>`).join('')}
      <button type="button" class="c-agent-tab" data-action="toggle-agents" title="展开完整编队列表">${ctx.icon('menu', 14)}<span>全部</span></button>
    </div>`;
  }

  function renderCall(item, s, ctx) {
    if (item.toolType === 'task') {
      const detOpen = ctx.isOpen(`task-detail:${item.subagentId}`);
      return `<div class="c-task-card">
        <div class="c-task-head">
          <span class="c-ic-box" data-tone="sub">${ctx.icon('sparkle', 18)}</span>
          <div class="c-task-copy">
            <div class="c-task-chip-row"><span class="c-pill" data-tone="sub">子代理</span>${item.running ? '<span class="spin" style="color:var(--accent)"></span>' : ''}</div>
            <div class="c-task-title" title="${ctx.esc(item.title)}">${ctx.esc(item.title)}</div>
          </div>
          ${pill(item.meta, item.running ? 'accent' : 'ok')}
        </div>
        <div class="c-task-actions">
          <button type="button" class="c-task-go" data-action="open-session" data-id="${ctx.esc(item.subagentId)}"><span>查看子代理</span>${ctx.icon('arrow-right', 14)}</button>
          <span style="font-size:11.5px;color:var(--muted);margin-left:4px">${ctx.esc(item.duration)}</span>
          <div style="flex:1"></div>
          <button type="button" class="c-btn sm" data-action="toggle-fold" data-key="task-detail:${ctx.esc(item.subagentId)}">${detOpen ? '收起详情' : '任务详情'}</button>
        </div>
        ${detOpen ? `<div class="c-task-detail">
          <div class="c-task-detail-sec" style="margin-top:2px"><div class="c-task-detail-label">任务提示词</div><div>${ctx.esc(item.prompt)}</div></div>
          ${item.result ? `<div class="c-task-detail-sec"><div class="c-task-detail-label">返回结果</div><div>${ctx.esc(item.result)}</div></div>` : `<div class="c-task-detail-sec" style="color:var(--accent)">子代理正在执行中，可点击「查看子代理」实时跟踪其工具调用。</div>`}
        </div>` : ''}
      </div>`;
    }

    // 通用卡片头部：主折叠按钮与操作按钮并列（不嵌套 button）
    const isTerm = item.toolType === 'shell';
    const tone = item.error ? 'warn' : (isTerm ? 'term' : (item.toolType === 'todo' ? 'ok' : (item.toolType === 'ask' || item.toolType === 'delete' ? 'warn' : (item.toolType === 'task' ? 'sub' : ''))));
    let title = item.title;
    let sub = item.sub || (item.dir && item.name ? item.dir + item.title : (item.path || ''));
    if (item.toolType === 'read' || item.toolType === 'write' || item.toolType === 'replace') {
      sub = (item.dir || '') + (item.title || '');
      title = item.title;
    }
    let rightMeta = '';
    if (item.error) {
      rightMeta = pill(item.meta || '失败', 'err');
    } else if (item.toolType === 'delete') {
      rightMeta = `<span class="c-pill" data-tone="err">删除</span>` + pill(item.meta || '已完成', item.metaState === 'wait' ? 'warn' : (item.metaState === 'run' ? 'accent' : 'muted'));
    } else if (item.toolType === 'write' || item.toolType === 'replace') {
      rightMeta = (item.add != null ? `<span class="c-pill" data-tone="ok">+${item.add}</span>` : '') + (item.del ? `<span class="c-pill" data-tone="err">−${item.del}</span>` : '');
    } else if (item.toolType === 'todo') {
      rightMeta = pill(`${item.todos.filter((t) => t.status === 'completed').length}/${item.todos.length} 完成`, 'accent');
    } else if (item.toolType === 'ask') {
      rightMeta = pill(item.meta, item.metaState === 'ok' ? 'ok' : 'warn');
    } else if (item.meta) {
      rightMeta = `<span class="c-card-meta-pill">${pill(s.device === 'mobile' && item.metaState === 'run' ? item.meta.split(' · ')[0] : item.meta, item.metaState === 'run' ? 'accent' : (item.metaState === 'wait' ? 'warn' : 'muted'))}</span>`;
    }

    let actions = '';
    if (isTerm && (item.command || item.output)) {
      actions += `<button type="button" class="c-btn sm c-open-btn" data-action="open-terminal" data-title="${ctx.esc(item.title)}" data-command="${ctx.esc(item.command || '')}" data-meta="${ctx.esc(item.meta || '')}">${ctx.icon('expand', 12)}<span class="c-top-hide-m">全屏</span></button>`;
    } else if ((item.toolType === 'write' || item.toolType === 'replace' || item.toolType === 'read') && item.path) {
      actions += `<button type="button" class="c-btn sm c-open-btn" data-action="open-file" data-kind="${item.canDiff ? 'diff' : 'code'}" data-path="${ctx.esc(item.path)}" data-title="${ctx.esc(item.title)}" data-line="${ctx.esc(item.line || '')}" data-meta="${ctx.esc(item.meta || '')}">${ctx.icon('expand', 12)}<span class="c-top-hide-m">全屏</span></button>`;
    }
    actions += `<button type="button" class="c-icon-btn" data-action="toggle-fold" data-key="${ctx.esc(item.foldKey)}" aria-label="展开或收起" style="width:32px;height:34px"><span class="c-chev" style="${item.open ? 'transform:rotate(90deg)' : ''}">${ctx.icon('chevron', 15)}</span></button>`;

    let body = '';
    if (item.open) {
      if (item.error && item.errorText) {
        body = `<div style="padding:12px 14px"><div class="c-err-box">${ctx.icon('info', 15)}<span>${ctx.esc(item.errorText)}</span></div></div>`;
      } else if (item.toolType === 'shell') {
        body = `<div class="c-term-wrap"><div class="c-term">${ctx.termHtml(item.command, item.output)}</div>${item.pending && !s.runStopped ? `<div class="c-term-foot"><span class="spin"></span><span>命令执行中，正在实时读取标准输出…</span></div>` : ''}</div>`;
      } else if (item.diff && (item.toolType === 'write' || item.toolType === 'replace')) {
        body = `<div class="c-diff-box">${ctx.diffHtml(item.diff)}</div>`;
      } else if (item.toolType === 'read') {
        body = item.mdText ? `<div style="padding:12px 16px" class="c-md">${ctx.md(item.mdText)}</div>` : `<div class="c-code-box">${ctx.codeHtml(item.codeLines, item.startLine || 1, 0)}</div>`;
      } else if (item.toolType === 'todo') {
        const done = item.todos.filter((t) => t.status === 'completed').length;
        body = `<div class="c-todo-box"><div class="c-progress-track"><div class="c-progress-fill" style="width:${Math.round(done / item.todos.length * 100)}%"></div></div>
          ${item.todos.map((t) => `<div class="c-todo-row" data-status="${ctx.esc(t.status)}"><span class="c-todo-mark">${t.status === 'completed' ? '✓' : (t.status === 'in_progress' ? '◐' : '')}</span><span class="c-todo-text">${ctx.esc(t.text)}</span></div>`).join('')}
          ${!item.open ? '' : ''}
        </div>`;
      } else if (item.toolType === 'ask') {
        body = `<div style="padding:12px 14px 4px">${(item.questions || []).map((q) => `<div style="margin-bottom:10px"><div style="font-size:13px;font-weight:600;color:var(--fg);margin-bottom:6px">${ctx.esc(q.prompt)}</div><div class="c-ask-tl-opts" style="padding:0">${(q.options || []).map((o) => `<span class="c-pill" data-tone="muted" style="height:28px;font-size:12px">${ctx.esc(o.label)}</span>`).join('')}</div></div>`).join('')}</div>
          <div class="c-ask-tl-foot"><span>${item.pendingAsk ? '请在下方提问面板中作答' : '回答已提交'}</span>${item.pendingAsk ? `<button type="button" class="c-btn sm primary" data-action="ask-open">前往作答</button>` : ''}</div>`;
      } else if (item.toolType === 'search') {
        body = item.pending && !(item.matches || []).length
          ? `<div style="padding:12px 14px;color:var(--muted);font-size:12.5px">等待客户端返回结果…</div>`
          : `<div class="c-match-list">${(item.matches || []).map((m) => `<button type="button" class="file-ref" style="text-align:left;padding:5px 8px;border-radius:8px;background:var(--surface-2);border:0" data-action="open-file" data-kind="code" data-path="${ctx.esc(m.split(':')[0])}" data-line="${ctx.esc(m.split(':')[1] || '')}">${ctx.esc(m)}</button>`).join('') || '<div style="padding:8px 0;color:var(--muted);font-size:12.5px">未找到匹配内容</div>'}</div>`;
      } else if (item.toolType === 'write' || item.toolType === 'replace') {
        if (item.diff && item.diff.length) body = `<div class="c-diff-box">${ctx.diffHtml(item.diff)}</div>`;
        else body = `<div style="padding:14px;color:var(--muted);font-size:12.5px">${item.toolType === 'write' ? '（空文件）' : '（内容无变化）'}</div>`;
      } else if (item.toolType === 'delete') {
        body = `<div style="padding:12px 14px;font-size:12.5px;color:var(--fg-2);font-family:ui-monospace,Menlo,monospace;background:var(--surface-2)">${ctx.esc(item.resultText || (item.pending ? '等待删除结果…' : '（空）'))}</div>`;
      } else if (item.toolType === 'mcp' || item.toolType === 'generic' || item.toolType === 'computer' || item.toolType === 'step' || item.toolType === 'datetime') {
        body = `<div style="padding:12px 14px"><pre class="c-pre">${ctx.esc(item.bodyText || item.resultText || '（空）')}</pre></div>`;
      }
    }
    return `<div class="c-card">
      <div class="c-card-head">
        <button type="button" class="c-card-main" data-action="toggle-fold" data-key="${ctx.esc(item.foldKey)}">
          <span class="c-ic-box" data-tone="${tone}">${ctx.icon(item.icon || 'file', 17)}</span>
          <span class="c-card-titles">
            <span class="c-card-title">${ctx.esc(title)}</span>
            ${sub ? `<span class="c-card-sub">${ctx.esc(sub)}</span>` : ''}
          </span>
        </button>
        ${rightMeta}
        <div class="c-card-actions">${actions}</div>
      </div>
      ${body ? `<div class="c-card-body">${body}</div>` : ''}
    </div>`;
  }

  function renderEmptyState(s, ctx) {
    if (!s.emptyState) return '';
    const map = {
      loading: {title: '正在准备执行数据', text: '正在创建新会话并等待执行数据…', icon: 'refresh', skel: true},
      nodb: {title: '尚未生成 bridge.db', text: '尚未生成 bridge.db：轻量模式不落盘，或桥接刚刚启动还没有写过会话。切回默认模式并在 Grok Build（Cursor）中发起对话后，这里会出现实时执行过程。', icon: 'database', cta: '返回会话列表'},
      norecords: {title: '尚无执行记录', text: '尚无执行记录：在 Grok Build（Cursor）中发起一次对话，执行过程会自动出现在这里。', icon: 'layers', cta: '新建会话'},
      empty: {title: '暂无会话', text: '当前还没有可显示的会话记录，点击「新建会话」开始第一段远程协作。', icon: 'folder', cta: '新建会话'}
    };
    const m = map[s.emptyState] || map.empty;
    const skel = m.skel ? `<div class="c-skl-wrap"><div class="c-skl" style="width:88%"></div><div class="c-skl" style="width:96%"></div><div class="c-skl" style="width:72%"></div><div class="c-skl" style="width:90%;height:72px;margin-top:14px"></div></div>` : '';
    return `<div class="c-card c-empty-state">
      <div class="c-empty-ico">${m.skel ? '<span class="spin" style="width:22px;height:22px;border-width:2.5px;color:var(--accent)"></span>' : ctx.icon(m.icon, 26)}</div>
      <div class="c-empty-title">${ctx.esc(m.title)}</div>
      <div class="c-empty-desc">${ctx.esc(m.text)}</div>
      ${skel}
      ${!m.skel ? `<div style="display:flex;gap:8px;margin-top:16px;justify-content:center">${m.cta === '新建会话' ? `<button type="button" class="c-btn primary" data-action="new-session">${ctx.icon('plus', 15)}<span>新建会话</span></button>` : `<button type="button" class="c-btn" data-action="go-list">${ctx.esc(m.cta)}</button>`}</div>` : ''}
    </div>`;
  }

  function renderBanner(s, ctx) {
    if (!s.banner) return '';
    const b = s.banner;
    const ic = b.kind === 'error' ? 'info' : (b.kind === 'warn' ? 'flag' : 'info');
    return `<div class="c-banner-wrap"><div class="c-banner" data-kind="${b.kind || 'info'}">
      ${ctx.icon(ic, 16)}<span class="c-banner-t">${ctx.esc(b.text)}</span>
      ${b.actionLabel ? `<button type="button" class="c-btn sm" data-action="go-list">${ctx.esc(b.actionLabel)}</button>` : ''}
      <button type="button" class="c-icon-btn" style="width:28px;height:28px" data-action="dismiss-banner" aria-label="关闭提示">${ctx.icon('close', 14)}</button>
    </div></div>`;
  }

  function renderFlow(s, ctx) {
    if (s.emptyState) return renderEmptyState(s, ctx);
    const flow = ctx.flow();
    let html = '';
    for (const item of flow) {
      if (item.type === 'section-label') {
        html += `<div class="c-flow-section">${ctx.esc(item.text)}</div>`;
      } else if (item.type === 'user') {
        html += `<article class="c-user">
          <div class="c-user-head"><span>${ctx.esc(item.role || '用户')}</span><span class="c-user-time">${ctx.esc(item.time || '')}</span></div>
          <div class="c-user-text">${ctx.esc(item.text)}</div>
        </article>`;
      } else if (item.type === 'round-head') {
        html += `<div class="c-round-head"><span class="c-round-tag">${ctx.esc(item.label)}</span><span class="c-model-chip">${ctx.esc(item.model)}</span><span>${ctx.esc(item.meta || '')}</span>${item.status ? `<span class="c-pill" data-tone="accent">${ctx.esc(item.status)}</span>` : ''}</div>`;
      } else if (item.type === 'thought') {
        html += `<div class="c-thought">
          <button type="button" class="c-thought-h" data-action="toggle-fold" data-key="${ctx.esc(item.foldKey)}">
            ${ctx.icon('sparkle', 14)}<span class="label">思考</span><span style="color:var(--muted);font-size:11.5px">${ctx.esc(item.meta)}</span>
            <span style="flex:1"></span><span class="c-chev" style="${item.open ? 'transform:rotate(90deg)' : ''}">${ctx.icon('chevron', 13)}</span>
          </button>
          ${item.open ? `<div class="c-thought-body">${ctx.esc(item.text)}</div>` : ''}
        </div>`;
      } else if (item.type === 'assistant') {
        html += `<div class="c-assistant c-md">${ctx.md(item.text)}</div>`;
      } else if (item.type === 'call') {
        html += renderCall(item, s, ctx);
      }
    }
    if (!s.runStopped && !s.customFlow && ctx.currentItem().running && !s.askVisible) {
      html += `<div class="c-live-line"><span class="c-dot breath" data-state="running"></span><span>正在执行与生成回复 · 实时读取 bridge.db</span></div>`;
    }
    return html;
  }

  function renderOverview(s, ctx) {
    const running = ctx.data.sessions.filter((x) => x.running);
    const waiting = ctx.data.sessions.filter((x) => x.status === 'waiting');
    return `<div class="c-scroll" data-scroll><div class="c-ov">
      <div class="c-ov-head">
        <div>
          <div class="c-ov-title">项目与会话</div>
          <div class="c-ov-sub">Grok Build（Cursor）· Magpie Bridge —— 局域网远程控制总览，布局与偏好跨设备同步</div>
        </div>
        <div style="display:flex;gap:8px">
          <button type="button" class="c-btn" data-action="open-group-modal">${ctx.icon('layers', 15)}<span>新建项目组</span></button>
          <button type="button" class="c-btn primary" data-action="new-session">${ctx.icon('plus', 15)}<span>新建会话</span></button>
        </div>
      </div>
      <div class="c-ov-kpis">
        <div class="c-card c-ov-kpi"><span class="c-ov-kpi-label" style="color:var(--ok)">正在运行的会话</span><span class="c-ov-kpi-num">${running.length}</span><span style="font-size:12px;color:var(--muted)">实时执行中，可远程停止或插话</span></div>
        <div class="c-card c-ov-kpi"><span class="c-ov-kpi-label" style="color:var(--warn)">等待你回答</span><span class="c-ov-kpi-num">${waiting.length}</span><span style="font-size:12px;color:var(--muted)">AskQuestion 交互待处理</span></div>
        <div class="c-card c-ov-kpi"><span class="c-ov-kpi-label">项目与会话总数</span><span class="c-ov-kpi-num">${ctx.data.projects.length} / ${ctx.data.sessions.length}</span><span style="font-size:12px;color:var(--muted)">设置已同步到本机与移动端</span></div>
      </div>
      <div class="c-ov-sec-title"><span class="c-dot" data-state="running"></span><span>正在运行的会话</span></div>
      <div class="c-ov-grid">${running.map((r) => `<div class="c-card c-ov-card">
        <div class="c-ov-card-top"><span class="c-dot" data-state="running"></span><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${ctx.esc(r.title)}</span>${r.pinned ? ctx.icon('pin', 13) : ''}</div>
        <div style="font-size:12px;color:var(--muted)">${ctx.esc((ctx.data.projects.find((p) => p.id === r.projectId) || {}).name || '')} · ${ctx.esc(r.rel)}</div>
        <div style="display:flex;gap:8px;margin-top:4px">
          <button type="button" class="c-btn sm primary" data-action="open-session" data-id="${ctx.esc(r.id)}">进入会话 ${ctx.icon('arrow-right', 13)}</button>
          <button type="button" class="c-btn sm" data-action="new-session-in-project" data-ws="${ctx.esc((ctx.data.projects.find((p) => p.id === r.projectId) || {}).path || '')}">同项目新建</button>
        </div>
      </div>`).join('')}</div>
      <div class="c-ov-sec-title"><span>按项目浏览</span></div>
      <div class="c-ov-grid">${ctx.data.projects.map((p) => {
        const list = ctx.data.sessions.filter((x) => x.projectId === p.id).slice(0, 3);
        return `<div class="c-card c-ov-card">
          <div class="c-ov-card-top">${ctx.icon('folder', 16)}<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${ctx.esc(p.path)}">${ctx.esc(p.name)}</span>
            <button type="button" class="c-icon-btn" style="width:30px;height:30px" data-action="new-session-in-project" data-ws="${ctx.esc(p.path)}" title="在此项目新建会话">${ctx.icon('plus', 15)}</button>
          </div>
          <div class="c-ov-mini-list">${list.map((x) => `<button type="button" data-action="open-session" data-id="${ctx.esc(x.id)}" style="display:flex;align-items:center;gap:8px;width:100%;border:0;background:var(--surface-2);border-radius:10px;padding:9px 10px;cursor:pointer;text-align:left">
            <span class="c-dot" data-state="${ctx.dotState(x)}"></span><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px;font-weight:600;color:var(--fg)">${ctx.esc(x.title)}</span><span style="font-size:11px;color:var(--muted)">${ctx.esc(x.rel)}</span>
          </button>`).join('')}</div>
        </div>`;
      }).join('')}</div>
    </div></div>`;
  }

  function renderUsageRing(s, ctx) {
    const u = ctx.usage();
    const r = 18.4;
    const c = 2 * Math.PI * r;
    const dash = (u.pctNum / 100) * c;
    const col = u.level === 'bad' ? 'var(--err)' : (u.level === 'warn' ? 'var(--warn)' : 'var(--accent)');
    return `<button type="button" class="c-ring-btn" data-action="toggle-usage" aria-label="上下文占用 ${u.pctText}" title="上下文占用 ${u.pctText}（点击查看详情）">
      <svg width="44" height="44" viewBox="0 0 44 44">
        <circle cx="22" cy="22" r="${r}" fill="none" stroke="var(--line-strong)" stroke-width="3.4"/>
        <circle cx="22" cy="22" r="${r}" fill="none" stroke="${col}" stroke-width="3.4" stroke-linecap="round" stroke-dasharray="${dash.toFixed(1)} ${c.toFixed(1)}"/>
      </svg>
      <span class="c-ring-pct">${Math.round(u.pctNum)}</span>
    </button>`;
  }

  function renderAskDock(s, ctx) {
    if (!s.askVisible) return '';
    if (s.askMin) {
      return `<button type="button" class="c-ask-min" data-action="ask-min-toggle">
        ${ctx.icon('question', 18)}<span class="sp">向用户提问 · 点击展开作答</span><span class="c-pill" data-tone="warn">待回答</span>${ctx.icon('chevron-up', 15)}
      </button>`;
    }
    const questions = ctx.ASK_QUESTIONS;
    const d = s.askDraft;
    return `<section class="c-ask-dock" aria-label="向用户提问">
      <div class="c-ask-head">
        ${ctx.icon('question', 18)}
        <span class="c-ask-title">向用户提问 · ${s.askSubmitted ? '已提交' : '等待回答'}</span>
        ${s.askSubmitted ? '<span class="spin" style="color:var(--accent)"></span>' : ''}
        <button type="button" class="c-btn sm" data-action="ask-min-toggle" title="最小化为胶囊，方便查看上方代码">${ctx.icon('chevron-down', 13)}<span>收起</span></button>
      </div>
      <div class="c-ask-body">
        ${questions.map((q, idx) => `<div class="c-ask-q">
          <div class="c-ask-q-text">${idx + 1}. ${ctx.esc(q.prompt)}</div>
          <div class="c-ask-opts">
            ${q.options.map((opt) => {
              const selected = (d.sel[q.id] || []).includes(opt.id);
              return `<button type="button" class="c-ask-opt" data-selected="${selected ? '1' : '0'}" data-multiple="${q.allowMultiple ? '1' : '0'}" data-action="ask-choose" data-qid="${q.id}" data-opt="${opt.id}" data-multi="${q.allowMultiple ? '1' : '0'}">
                <span class="c-ask-ring">${ctx.icon('check', 12)}</span>
                <span style="flex:1;min-width:0"><span class="c-ask-opt-label">${ctx.esc(opt.label)}</span><div class="c-ask-opt-desc">${ctx.esc(opt.desc || '')}</div></span>
              </button>`;
            }).join('')}
          </div>
          <textarea class="c-ask-other" rows="1" data-ask-text="${q.id}" placeholder="${q.options.length ? '其他 / 补充说明（可选）' : '请输入回答'}" ${s.askSubmitted ? 'disabled' : ''}>${ctx.esc(d.text[q.id] || '')}</textarea>
        </div>`).join('')}
      </div>
      <div class="c-ask-foot">
        <span class="ask-err" style="display:${d.error ? 'block' : 'none'}">${ctx.esc(d.error || '')}</span>
        ${d.error ? '' : `<span style="font-size:11.5px;color:var(--muted)">${s.askSubmitted ? '回答已提交，等待会话继续…' : '支持单选、多选与补充说明'}</span>`}
        <button type="button" class="c-btn primary" data-action="ask-submit" ${s.askSubmitted ? 'disabled' : ''} style="${s.askSubmitted ? 'opacity:.65' : ''}">${s.askSubmitted ? '已提交' : '提交回答'}</button>
      </div>
    </section>`;
  }

  function renderParamPopDesktop(s, ctx) {
    if (!s.paramPop || s.device === 'mobile') return '';
    const field = s.paramPop;
    const meta = ctx.PARAM_META[field];
    return `<div class="c-param-pop">
      <div style="padding:6px 11px 8px;font-size:11.5px;font-weight:600;color:var(--muted)">选择${ctx.esc(meta.label)}</div>
      ${ctx.PARAM_OPTIONS[field].map((opt) => {
        const on = s.params[field] === opt.value;
        return `<button type="button" class="c-param-opt ${on ? 'on' : ''}" data-action="pick-param" data-field="${field}" data-value="${opt.value}">
          <span class="c-param-opt-copy"><span class="c-param-opt-label">${ctx.esc(opt.label)}</span>${opt.hint ? `<span class="c-param-opt-hint">${ctx.esc(opt.hint)}</span>` : ''}</span>
          ${on ? ctx.icon('check', 15) : ''}
        </button>`;
      }).join('')}
    </div>`;
  }

  function renderComposer(s, ctx) {
    if (s.pane !== 'detail' || s.hideComposer) return '';
    const queueBar = s.queue.length ? `<button type="button" class="c-queue-bar" data-action="toggle-queue">
      ${ctx.icon('list', 15)}<span>消息队列 · ${s.queue.length} 条待发送</span><span class="sp"></span>
      <span style="font-size:11px;font-weight:500;color:var(--muted)">${s.queueOpen ? '点击收起' : '编辑 / 排序 / 立即发送'}</span>${ctx.icon(s.queueOpen ? 'chevron-down' : 'chevron-up', 14)}
    </button>` : '';
    const queuePanel = s.queueOpen && s.queue.length ? `<div class="c-queue-panel">
      ${s.queue.map((q, i) => `<div class="c-queue-item">
        <span style="color:var(--muted);font-size:11px">${i + 1}.</span><span class="c-queue-text" title="${ctx.esc(q.text)}">${ctx.esc(q.text)}</span>
        <button type="button" class="c-btn sm" data-action="queue-edit" data-id="${ctx.esc(q.id)}">编辑</button>
        <button type="button" class="c-btn sm" data-action="queue-top" data-id="${ctx.esc(q.id)}">置顶</button>
        <button type="button" class="c-btn sm" data-action="queue-now" data-id="${ctx.esc(q.id)}">立即发</button>
        <button type="button" class="c-icon-btn" style="width:28px;height:28px" data-action="queue-remove" data-id="${ctx.esc(q.id)}" aria-label="移除">${ctx.icon('close', 14)}</button>
      </div>`).join('')}
    </div>` : '';

    const isRunning = !s.runStopped && ctx.currentItem().running;
    const collapsed = s.composerCollapsed && !s.askVisible;
    const composerBox = collapsed
      ? `<button type="button" class="c-collapsed-bar" data-action="toggle-composer"><span>输入消息…</span><span style="display:flex;align-items:center;gap:6px;color:var(--accent);font-weight:600;font-size:12px">${ctx.icon('chevron-up', 15)} 展开</span></button>`
      : `<div class="c-composer">
          <div class="c-tools">
            ${['mode', 'model', 'context', 'effort', 'fast'].map((f) => `<button type="button" class="c-tool-pill ${s.paramPop === f ? 'open' : ''} ${f === 'fast' ? 'c-tool-fast' : ''}" data-action="param-pop" data-field="${f}">
              <span class="k">${ctx.PARAM_META[f].label}</span><span>${ctx.esc(ctx.paramLabel(f))}</span>
            </button>`).join('')}
            <span class="c-tool-spacer"></span>
            <button type="button" class="c-icon-btn" style="width:32px;height:32px" data-action="toggle-settings" title="会话设置" aria-label="会话设置">${ctx.icon('sliders', 16)}</button>
            <button type="button" class="c-icon-btn" style="width:32px;height:32px" data-action="toggle-composer" title="收起输入框" aria-label="收起输入框">${ctx.icon('chevron-down', 16)}</button>
          </div>
          <div class="c-input-row">
            <button type="button" class="c-icon-btn" style="width:38px;height:42px;background:var(--surface-2);border-radius:14px;${ctx.isSubView() ? 'opacity:.4' : ''}" data-action="mention-toggle" title="${ctx.isSubView() ? '子代理会话不支持 @ 引用文件' : '引用文件（@）'}" aria-label="引用文件" ${ctx.isSubView() ? 'disabled' : ''}>${ctx.icon('plus', 18)}</button>
            <div class="c-input-field">
              <textarea class="c-input" data-role="composer-input" rows="1" placeholder="输入消息…">${ctx.esc(s.draft)}</textarea>
              <button type="button" class="c-input-expand" data-action="toggle-fullscreen-input" title="全屏输入" aria-label="全屏输入">${ctx.icon('expand', 13)}</button>
            </div>
            <div class="c-input-ring-wrap" title="上下文占用，点击查看详情">${renderUsageRing(s, ctx)}</div>
            ${isRunning && !(s.draft || '').trim()
              ? `<button type="button" class="c-send is-stop" data-action="stop-run" title="停止当前执行" aria-label="停止当前执行">${ctx.icon('stop', 14)}</button>`
              : `<button type="button" class="c-send" data-action="send" aria-label="发送消息">${ctx.icon('up', 19)}</button>`}
          </div>
          ${renderParamPopDesktop(s, ctx)}
          <div data-slot="menus-composer"></div>
        </div>`;

    return `<div class="c-composer-zone">
      <div class="c-composer-stack">
        ${queuePanel}
        ${!collapsed ? queueBar : ''}
        ${renderAskDock(s, ctx)}
        ${composerBox}
      </div>
    </div>`;
  }

  function fieldSegOptions(field, current, action, extraClass) {
    const opts = {
      context: [{value: '200K', label: '200K'}, {value: '1M', label: '1M'}],
      effort: [{value: 'low', label: 'Low'}, {value: 'medium', label: 'Medium'}, {value: 'high', label: 'High'}, {value: 'xhigh', label: 'Extra High'}, {value: 'max', label: 'Max'}],
      fast: [{value: 'off', label: '关闭'}, {value: 'on', label: '开启'}]
    }[field] || [];
    return `<div class="c-seg-wrap ${extraClass || ''}">${opts.map((o) => `<button type="button" class="c-seg-btn ${current === o.value ? 'on' : ''}" data-action="${action}" data-field="${field}" data-value="${o.value}">${o.label}</button>`).join('')}</div>`;
  }

  function renderModalShell(s, ctx, {title, body, foot, sm, group}) {
    const isMobile = s.device === 'mobile';
    const closeAction = group ? 'close-modal' : 'close-modal';
    return `<div class="c-mask" data-action="${closeAction}"></div>
      <div class="c-modal-wrap">
        <section class="c-modal ${sm ? 'sm' : ''}" role="dialog" aria-modal="true">
          <div class="c-modal-head">
            <span class="c-modal-title">${ctx.esc(title)}</span>
            <button type="button" class="c-icon-btn" data-action="${closeAction}" aria-label="关闭">${ctx.icon('close', 18)}</button>
          </div>
          <div class="c-modal-body">${body}</div>
          ${foot ? `<div class="c-modal-foot">${foot}</div>` : ''}
        </section>
      </div>`;
  }

  function renderNewSession(s, ctx) {
    const ns = s.ns;
    const body = `
      <div class="c-field">
        <div class="c-field-label"><span>工作区</span><span style="font-weight:400;color:var(--muted);font-size:11.5px">支持选择已有项目或输入路径</span></div>
        <div class="c-select-box">
          <input class="c-input-text" data-role="ns-workspace" value="${ctx.esc(ns.workspace)}" placeholder="输入或选择工作区路径" autocomplete="off">
          <button type="button" class="c-btn" style="width:44px;padding:0" data-action="ns-ws-menu" aria-label="展开工作区列表">${ctx.icon('chevron-down', 16)}</button>
        </div>
        ${ns.wsMenu ? `<div class="c-ws-menu" style="position:relative;top:6px;margin-bottom:4px;box-shadow:none;background:var(--surface-2)">${ctx.WORKSPACES.map((w) => `<button type="button" class="c-ws-item" data-action="ns-ws-pick" data-value="${ctx.esc(w.path)}"><strong>${ctx.esc(w.label)}</strong><span>${ctx.esc(w.path)}</span></button>`).join('')}</div>` : ''}
      </div>
      <div class="c-field">
        <div class="c-field-label"><span>运行模式</span></div>
        <div class="c-modes-grid">${ctx.MODES.map((m) => `<button type="button" class="c-mode-card ${ns.mode === m.id ? 'on' : ''}" data-action="ns-param" data-field="mode" data-value="${m.id}"><strong>${m.label}</strong><span>${ctx.esc(m.hint.split('：')[1] || m.hint)}</span></button>`).join('')}</div>
      </div>
      <div class="c-field">
        <div class="c-field-label"><span>模型</span></div>
        <div class="c-seg-wrap">${ctx.MODELS.map((m) => `<button type="button" class="c-seg-btn ${ns.model === m.id ? 'on' : ''}" data-action="ns-param" data-field="model" data-value="${m.id}" style="font-family:ui-monospace,Menlo,monospace">${m.label}</button>`).join('')}</div>
      </div>
      <div class="c-field">
        <div class="c-field-label"><span>上下文窗口</span><span style="font-weight:400;color:var(--muted);font-size:11px">影响可用上下文长度</span></div>
        ${fieldSegOptions('context', ns.context, 'ns-param')}
      </div>
      <div class="c-field">
        <div class="c-field-label"><span>推理深度</span></div>
        ${fieldSegOptions('effort', ns.effort, 'ns-param')}
      </div>
      <div class="c-field">
        <div class="c-field-label"><span>Fast 模式</span><span style="font-weight:400;color:var(--muted);font-size:11px">更快响应，适合明确的小步修改</span></div>
        ${fieldSegOptions('fast', ns.fast, 'ns-param')}
      </div>
      <div class="c-field" style="margin-bottom:4px">
        <div class="c-field-label"><span>提示词</span><button type="button" class="c-link-btn" data-action="ns-fullscreen">${ctx.icon('expand', 12)} 全屏输入</button></div>
        <div class="c-prompt-wrap">
          <textarea class="c-prompt-ta" data-role="ns-prompt" placeholder="输入提示词；/ 选择命令或技能，@ 引用文件或文件夹">${ctx.esc(ns.prompt)}</textarea>
          <div data-slot="menus-ns"></div>
        </div>
        <div class="c-field-hint">提示：支持 / 切换模式与调用技能，@ 引用当前工作区文件（路径经工作区安全校验）。</div>
      </div>`;
    const foot = `<span class="sp">Beta 测试版 · 经本机 Cursor Agent Host 发起</span><button type="button" class="c-btn" data-action="close-modal">取消</button><button type="button" class="c-btn primary" data-action="ns-submit">开始会话</button>`;
    return renderModalShell(s, ctx, {title: '新建会话', body, foot});
  }

  function renderSettings(s, ctx) {
    const u = ctx.usage();
    const body = `
      <div class="c-field">
        <div class="c-field-label"><span>运行模式</span></div>
        <div class="c-seg-wrap">${ctx.MODES.map((m) => `<button type="button" class="c-seg-btn ${s.params.mode === m.id ? 'on' : ''}" data-action="set-param" data-field="mode" data-value="${m.id}">${m.label}</button>`).join('')}</div>
        <div class="c-field-hint">${ctx.esc(ctx.MODES.find((m) => m.id === s.params.mode)?.hint || '')}</div>
      </div>
      <div class="c-field">
        <div class="c-field-label"><span>模型</span></div>
        <div class="c-seg-wrap">${ctx.MODELS.map((m) => `<button type="button" class="c-seg-btn ${s.params.model === m.id ? 'on' : ''}" data-action="set-param" data-field="model" data-value="${m.id}" style="font-family:ui-monospace,Menlo,monospace">${m.label}</button>`).join('')}</div>
      </div>
      <div class="c-field"><div class="c-field-label"><span>上下文窗口</span></div>${fieldSegOptions('context', s.params.context, 'set-param')}</div>
      <div class="c-field"><div class="c-field-label"><span>推理深度</span></div>${fieldSegOptions('effort', s.params.effort, 'set-param')}</div>
      <div class="c-field"><div class="c-field-label"><span>Fast 模式</span></div>${fieldSegOptions('fast', s.params.fast, 'set-param')}</div>
      <div class="c-field">
        <div class="c-field-label"><span>当前上下文占用</span><span style="color:var(--accent);font-weight:700">${u.pctText}</span></div>
        <div class="c-progress-track" style="margin-bottom:6px"><div class="c-progress-fill" style="width:${u.pctNum}%"></div></div>
        <div class="c-field-hint">最近请求输入 ${u.used} / 上下文窗口 ${u.limit} · ${ctx.esc(u.hint)}</div>
      </div>
      <div class="c-beta-box">
        <strong style="color:var(--fg-2)">Beta 与隐私说明</strong><br>${ctx.esc(ctx.BETA_NOTE)}<br>${ctx.esc(ctx.BETA_NOTE_2)}<br>${ctx.esc(ctx.BETA_NOTE_3)}
      </div>`;
    const foot = `<span class="sp">参数与布局已开启多端同步</span><button type="button" class="c-btn primary" data-action="toggle-settings">完成</button>`;
    return renderModalShell(s, ctx, {title: '会话设置', body, foot, sm: true});
  }

  function renderGroupModal(s, ctx) {
    const isRename = s.groupMode === 'rename';
    const body = `
      <div class="c-field">
        <div class="c-field-label"><span>项目组名称</span><span style="font-weight:400;color:var(--muted);font-size:11px">最多 60 字</span></div>
        <input class="c-input-text" data-role="group-name" placeholder="例如：工作 / 个人 / 关联项目" value="${ctx.esc(s.groupName)}" style="width:100%">
      </div>
      ${isRename ? `<div class="c-field-hint" style="margin-bottom:8px">重命名仅修改分组显示名称，组内项目归属与排序保持不变。</div>` : `<div class="c-field">
        <div class="c-field-label"><span>包含项目</span><span style="font-weight:400;color:var(--muted);font-size:11px">可多选，之后可拖动调整</span></div>
        <div class="c-pick-list">${ctx.data.projects.map((p) => {
          const on = Boolean(s.groupPicked[p.path]);
          return `<button type="button" class="c-pick-row ${on ? 'on' : ''}" data-action="toggle-group-proj" data-ws="${ctx.esc(p.path)}">
            <span class="c-ask-ring" style="${on ? 'background:var(--accent-solid);border-color:var(--accent-solid);color:#fff' : ''}">${ctx.icon('check', 12)}</span>
            <span style="flex:1;min-width:0"><strong style="display:block;font-size:13px">${ctx.esc(p.name)}</strong><span style="font-size:11px;color:var(--muted)">${ctx.esc(p.path)}</span></span>
          </button>`;
        }).join('') || '<div style="padding:10px;color:var(--muted);font-size:12px">暂无项目</div>'}</div>
      </div>`}`;
    const foot = `<button type="button" class="c-btn" data-action="close-modal">取消</button><button type="button" class="c-btn primary" data-action="submit-group">${isRename ? '保存' : '创建项目组'}</button>`;
    return renderModalShell(s, ctx, {title: isRename ? '重命名项目组' : '新建项目组', body, foot, sm: true});
  }

  function renderConfirm(s, ctx) {
    const sess = ctx.data.sessions.find((x) => x.id === s.confirmId);
    const title = sess ? sess.title : '该会话';
    const running = sess && sess.running;
    const body = `<p style="margin:4px 0 12px;font-size:14px;line-height:1.65;color:var(--fg)">确定删除这个会话吗？删除后无法恢复。</p>
      <div style="background:var(--surface-2);border-radius:12px;padding:10px 12px;margin-bottom:10px">
        <div style="font-size:13px;font-weight:600;color:var(--fg)">${ctx.esc(title)}</div>
        <div style="font-size:11.5px;color:var(--muted);font-family:ui-monospace,Menlo,monospace;margin-top:4px">${ctx.esc('conv_8f3a2c91e4b7d1')}</div>
      </div>
      <p style="margin:0;font-size:12.5px;color:${running ? 'var(--err)' : 'var(--muted)'};line-height:1.6">${running ? '该会话正在运行中，无法删除；请先停止会话后再试。' : '将同时清理 bridge.db 中的会话记录与 Agent Host 会话数据。'}</p>`;
    const foot = `<button type="button" class="c-btn" data-action="close-modal">取消</button><button type="button" class="c-btn danger" data-action="do-delete" ${running ? 'disabled' : ''}>确认删除</button>`;
    return renderModalShell(s, ctx, {title: '删除会话', body, foot, sm: true});
  }

  function renderViewer(s, ctx) {
    const v = ctx.viewerData();
    if (!v) return '';
    return `<div class="c-viewer" role="dialog" aria-label="文件查看器">
      <header class="c-viewer-head">
        ${s.device === 'mobile' ? `<button type="button" class="c-icon-btn c-top-hit" data-action="close-viewer" aria-label="返回">${ctx.icon('back', 20)}</button>` : ''}
        <span class="c-v-badge">${ctx.esc(v.badge)}</span>
        <div class="c-v-titles"><div class="c-v-title">${ctx.esc(v.title)}</div><div class="c-v-meta">${ctx.esc(v.path ? v.path + ' · ' : '')}${ctx.esc(v.meta)}</div></div>
        ${v.tabs.length ? `<div class="c-seg-tabs" role="tablist">${v.tabs.map((t) => `<button type="button" class="c-seg-tab ${v.tab === t.id ? 'on' : ''}" data-action="viewer-tab" data-tab="${t.id}" role="tab">${ctx.esc(t.label)}</button>`).join('')}</div>` : ''}
        ${s.device !== 'mobile' ? `<button type="button" class="c-icon-btn" data-action="close-viewer" title="关闭（Esc）" aria-label="关闭">${ctx.icon('close', 19)}</button>` : ''}
      </header>
      <div class="c-viewer-body ${v.isTerminal ? 'is-term' : ''}" data-viewer-body>
        ${v.loading ? `<div class="c-v-state"><span class="spin" style="width:24px;height:24px;border-width:2.5px;color:var(--accent)"></span><div class="c-v-state-t">正在读取文件…</div><div class="c-skl-wrap" style="max-width:560px;width:100%"><div class="c-skl"></div><div class="c-skl" style="width:92%"></div><div class="c-skl" style="width:85%"></div><div class="c-skl" style="width:96%"></div></div></div>`
          : (v.errorText ? `<div class="c-v-state"><div class="c-empty-ico" style="background:var(--err-soft);color:var(--err)">${ctx.icon('info', 26)}</div><div class="c-v-state-t" style="color:var(--err)">${ctx.esc(v.errorText)}</div><div style="font-size:12.5px;color:var(--muted);max-width:420px;text-align:center;line-height:1.6;margin-top:8px">请从会话中的文件卡片或完整路径重新打开；文件读取受工作区边界与安全类型校验保护。</div></div>`
          : `${v.truncatedNote ? `<div class="c-trunc-note">${ctx.icon('info', 14)}<span>${ctx.esc(v.truncatedNote)}</span></div>` : ''}${v.isTerminal || v.tab === 'diff' || v.tab === 'code' ? `<div class="${v.isTerminal ? '' : 'c-code-box'}" style="max-height:none;background:transparent">${v.bodyHtml}</div>` : v.bodyHtml}`)}
      </div>
      <footer class="c-viewer-foot"><span>${ctx.esc((v.loading || v.errorText) ? 'Esc 关闭' : (v.foot || v.meta))}</span><span>${(v.loading || v.errorText) ? '' : '仅限当前工作区内文件'}</span></footer>
    </div>`;
  }

  function renderFullInput(s, ctx, isNs) {
    return `<div class="c-full-input" role="dialog" aria-label="全屏输入">
      <div class="c-full-head">
        <strong>${isNs ? '全屏输入提示词' : '全屏输入'}</strong>
        <button type="button" class="c-icon-btn" data-action="${isNs ? 'ns-fullscreen' : 'close-fullscreen-input'}" aria-label="退出全屏">${ctx.icon('close', 20)}</button>
      </div>
      <div class="c-full-body">
        <textarea class="c-full-ta" data-role="${isNs ? 'ns-prompt' : 'composer-input'}" ${isNs ? '' : 'data-fullscreen="1"'} placeholder="输入消息；/ 选择命令或技能，@ 引用文件或文件夹">${ctx.esc(isNs ? s.ns.prompt : s.draft)}</textarea>
        <div data-slot="${isNs ? 'menus-ns' : 'menus-composer'}"></div>
      </div>
      <div class="c-full-foot">
        <span style="font-size:12px;color:var(--muted)">${ctx.paramLabel('mode')} · ${ctx.esc(ctx.paramLabel('model'))} · ${s.device === 'mobile' ? '点击下方按钮发送' : 'Ctrl/⌘ + Enter 发送，Esc 退出'}</span>
        <button type="button" class="c-btn primary" data-action="${isNs ? 'ns-fullscreen' : 'send'}" style="min-width:108px;height:44px">${isNs ? '完成编辑' : '发送'}</button>
      </div>
    </div>`;
  }

  function renderAgentsSheet(s, ctx) {
    if (!s.agentsOpen) return '';
    const mainConv = ctx.mainConv();
    const subs = ctx.subagentsOfMain();
    const isMobile = s.device === 'mobile';
    const mainActive = !ctx.isSubView();
    const inner = `
      <div class="c-roster-list">
        <button type="button" class="c-roster-item ${mainActive ? 'on' : ''}" data-action="open-session" data-id="${ctx.esc(mainConv.id)}">
          <span class="c-ic-box">${ctx.icon('layers', 18)}</span>
          <span class="c-roster-copy"><span class="c-roster-title">${ctx.esc(mainConv.title)}</span><span class="c-roster-meta" style="display:block">主代理 · 负责整体规划与汇总</span></span>
          ${mainActive ? ctx.icon('check', 18) : ''}
        </button>
        <div style="display:flex;align-items:center;justify-content:space-between;padding:10px 2px 2px;font-size:12px;font-weight:700;color:var(--muted)">
          <span>子代理编队（运行中优先）</span><span>${subs.filter((x) => x.running).length} 个运行中 / 共 ${subs.length} 个</span>
        </div>
        ${subs.map((sub) => `<button type="button" class="c-roster-item ${sub.active ? 'on' : ''}" data-action="open-session" data-id="${ctx.esc(sub.id)}">
          <span class="c-ic-box" data-tone="sub">${sub.running ? '<span class="spin"></span>' : ctx.icon('sparkle', 17)}</span>
          <span class="c-roster-copy"><span class="c-roster-title">${ctx.esc(sub.title)}</span><span class="c-roster-meta" style="display:block">${sub.running ? '运行中' : '已完成'} · 耗时 ${ctx.esc(sub.duration)}</span></span>
          ${sub.active ? ctx.icon('check', 18) : `<span class="c-dot" data-state="${sub.dot}"></span>`}
        </button>`).join('')}
      </div>`;
    if (isMobile) {
      return `<div class="c-mask" data-action="toggle-agents"></div><div class="c-sheet-wrap"><div class="c-sheet">
        <div class="ctx-grab"></div>
        <div class="c-sheet-head"><span class="c-sheet-title">代理编队</span><button type="button" class="c-icon-btn" data-action="toggle-agents">${ctx.icon('close', 18)}</button></div>
        <div class="c-sheet-body">${inner}</div>
      </div></div>`;
    }
    return `<div class="c-mask" data-action="toggle-agents" style="background:rgba(0,0,0,.12);backdrop-filter:none"></div><div class="c-modal-wrap" style="align-items:flex-start;justify-content:flex-end;padding-top:80px;padding-right:60px"><div class="c-modal sm"><div class="c-modal-head"><span class="c-modal-title">代理编队</span><button type="button" class="c-icon-btn" data-action="toggle-agents">${ctx.icon('close', 18)}</button></div><div class="c-modal-body">${inner}</div></div></div>`;
  }

  function renderMobileParamSheet(s, ctx) {
    if (!s.paramPop || s.device !== 'mobile') return '';
    const field = s.paramPop;
    const meta = ctx.PARAM_META[field];
    return `<div class="c-mask" data-action="close-menus"></div><div class="c-sheet-wrap"><div class="c-sheet" style="max-height:66%">
      <div class="ctx-grab"></div>
      <div class="c-sheet-head"><span class="c-sheet-title">${ctx.esc(meta.label)}</span><button type="button" class="c-icon-btn" data-action="close-menus">${ctx.icon('close', 18)}</button></div>
      <div class="c-sheet-body">
        ${ctx.PARAM_OPTIONS[field].map((opt) => {
          const on = s.params[field] === opt.value;
          return `<button type="button" class="c-pick-row ${on ? 'on' : ''}" style="margin-bottom:8px;padding:13px 14px" data-action="pick-param" data-field="${field}" data-value="${opt.value}">
            <span style="flex:1;min-width:0"><strong style="font-size:14.5px">${ctx.esc(opt.label)}</strong>${opt.hint ? `<div style="font-size:12px;color:var(--muted);margin-top:3px">${ctx.esc(opt.hint)}</div>` : ''}</span>
            ${on ? ctx.icon('check', 18) : ''}
          </button>`;
        }).join('')}
      </div>
    </div></div>`;
  }

  function renderOverlays(s, ctx) {
    let html = '';
    if (s.viewer) html += renderViewer(s, ctx);
    if (s.newSessionOpen) html += renderNewSession(s, ctx);
    if (s.settingsOpen) html += renderSettings(s, ctx);
    if (s.groupModal) html += renderGroupModal(s, ctx);
    if (s.confirmId) html += renderConfirm(s, ctx);
    if (s.fullscreenInput) html += renderFullInput(s, ctx, false);
    if (s.nsFullscreen) html += renderFullInput(s, ctx, true);
    html += renderAgentsSheet(s, ctx);
    html += renderMobileParamSheet(s, ctx);
    html += renderUsageDetail(s, ctx);
    return html;
  }

  function renderDesktopShell(s, ctx) {
    const side = s.sidebarOpen
      ? `<aside class="c-side" aria-label="项目与会话">
          <div class="c-side-brand">
            <div class="c-brand-copy">
              <div class="c-brand-title">远程控制 <span class="c-beta-tag">BETA</span></div>
              <div class="c-brand-sub">Grok Build（Cursor）· Magpie Bridge</div>
            </div>
            <button type="button" class="c-icon-btn" data-action="toggle-theme" title="切换明暗主题">${ctx.icon(s.theme === 'dark' ? 'sun' : 'moon', 17)}</button>
          </div>
          <div class="c-side-search">${ctx.icon('search', 14)}<input class="c-search-input" data-role="search" placeholder="搜索项目或会话…" value="${ctx.esc(s.search)}"></div>
          <div class="c-side-cta">
            <button type="button" class="c-btn primary c-new-btn" data-action="new-session" style="height:38px">${ctx.icon('plus', 15)}<span>新建会话</span></button>
            <button type="button" class="c-btn" data-action="open-group-modal" title="新建项目组" style="height:38px;padding:0 11px">${ctx.icon('layers', 15)}<span>项目组</span></button>
          </div>
          <div class="c-filter-row">
            ${[['all', '全部'], ['running', '运行中'], ['waiting', '待回答']].map(([v, l]) => `<button type="button" class="c-chip ${s.statusFilter === v ? 'on' : ''}" style="height:26px;font-size:11px;padding:0 10px" data-action="set-filter" data-value="${v}">${l}</button>`).join('')}
          </div>
          <div class="c-side-scroll" data-scroll><div data-slot="session-list">${renderSessionList(s, ctx)}</div></div>
          <div class="c-side-foot"><span>局域网连接正常</span><button type="button" class="c-link-btn" data-action="go-list">会话总览 →</button></div>
        </aside>`
      : '';
    const main = s.pane === 'list'
      ? renderOverview(s, ctx)
      : `<div class="c-scroll" data-scroll data-main-scroll><div class="c-stream">${s.emptyState ? '' : renderSummary(s, ctx)}${s.emptyState || s.customFlow ? '' : renderAgentsStrip(s, ctx)}${renderFlow(s, ctx)}</div></div>`;
    return `<div class="c-shell">${side}<section class="c-main">${renderTopbar(s, ctx)}${renderBanner(s, ctx)}${main}${renderComposer(s, ctx)}${s.pane === 'detail' && !s.askVisible ? `<button type="button" class="c-jump" style="bottom:142px" data-action="jump-top" title="回到顶部" aria-label="回到顶部">${ctx.icon('up', 16)}</button><button type="button" class="c-jump latest" style="bottom:96px" data-action="jump-latest" title="回到最新" aria-label="回到最新">${ctx.icon('down', 16)}</button>` : ''}</section></div>
      ${s.pane === 'detail' ? `<div class="c-foot-note" style="padding:0 16px 6px;text-align:center;font-size:10px;color:var(--muted)">${ctx.esc(ctx.BETA_NOTE)} ${ctx.esc(ctx.BETA_NOTE_3)}</div>` : ''}`;
  }

  function renderApp(s, ctx) {
    _ctx = ctx;
    if (s.device === 'mobile') {
      if (s.pane === 'list') return renderMobileListPage(s, ctx) + renderOverlays(s, ctx);
      return `${renderTopbar(s, ctx)}
        ${renderBanner(s, ctx)}
        ${ctx.subagentsOfMain().length ? `<div style="padding:8px 10px 0;background:var(--bg)">${renderAgentsStrip(s, ctx)}</div>` : ''}
        <div class="c-scroll" data-scroll data-main-scroll><div class="c-stream">${s.emptyState ? '' : renderSummary(s, ctx)}${s.emptyState || s.customFlow ? '' : ''}${renderFlow(s, ctx)}</div></div>
        ${!s.askVisible ? `<button type="button" class="c-jump latest" style="bottom:176px" data-action="jump-latest" title="回到最新" aria-label="回到最新">${ctx.icon('down', 16)}</button>` : ''}
        ${renderComposer(s, ctx)}
        ${renderOverlays(s, ctx)}`;
    }
    return renderDesktopShell(s, ctx) + renderOverlays(s, ctx);
  }

  window.THEME_CFG = {
    meta: {
      completeHref: 'c-complete.html',
      name: '方案 C · 通透浮岛',
      tagline: 'Soft Bento —— 大圆角浮卡、柔和阴影与原生级单手触屏手感',
      desc: '以淡蓝雾灰 / 石墨深灰画布承托纯白或深灰浮卡，用双层柔和阴影拉开层级；圆角图标方块与胶囊控件让功能一目了然。手机端针对拇指热区、iOS 输入缩放、左滑手势与底部弹层做了系统重构。',
      swatches: [
        {label: '画布底色', light: '#F1F4F9', dark: '#101217'},
        {label: '浮卡表面', light: '#FFFFFF', dark: '#191C24'},
        {label: '内嵌底色', light: '#F4F6FB', dark: '#21252F'},
        {label: '主 Accent 钴蓝', light: '#2B5BFF', dark: '#4B77FF'},
        {label: '运行信号绿', light: '#14966B', dark: '#43C392'},
        {label: '待办琥珀', light: '#BD740E', dark: '#E8B458'}
      ],
      highlights: [
        '悬浮 Bento 骨架：桌面侧栏与主区都是浮在画布上的 20px 圆角大卡，底部输入区为悬浮 Dock 岛，层级清晰不贴边。',
        '手机会话卡左滑露出「钉住 / 删除」大按钮（宽 68px 全高），替代 28px 小图标；同时保留 44px 热区「⋯」菜单（手机端自动变成 Action Sheet）。',
        '底部输入框字号 16px 防 iOS 聚焦放大，圆环上下文仪表实时联动（切换 200K 窗口可看琥珀预警），「Fast」收进会话设置保持手机工具条清爽。',
        'AskQuestion 面板支持「收起」为 46px 高的琥珀胶囊，用户可以安心上滑看代码再展开作答，彻底消灭底部 60dvh 留白黑洞。',
        '子代理切换双通道：顶部 40px 高的大胶囊横滑条（带状态点与耗时）+ 「编队」弹出的 Bottom Sheet 编队列表（运行中优先，一屏纵览）。',
        '移动端所有弹层（会话设置、新建会话、参数选择、会话操作菜单）统一为带抓手、安全区 padding、底部固定大按钮的 Bottom Sheet。'
      ],
      tokens: [
        ['--surface / --bg 圆角', '卡片 18px · 大容器 20–24px · 胶囊 999px'],
        ['--sh-card', '0 1px 2px 3%, 0 6px 20px -8px 7%（深色改内高光）'],
        ['--accent-solid', '浅色 #2B5BFF / 深色 #4B77FF（白字对比度达标）'],
        ['触控目标', '返回/发送/Tab ≥44px · 菜单项 ≥54px · 行高 ≥56px'],
        ['对应现有变量', '--cx-bg/--cx-card/--cx-fg/--cx-accent/--cx-line 直接映射']
      ]
    },
    renderApp,
    renderSessionList
  };
})();
