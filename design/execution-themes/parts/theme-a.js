/* ==========================================================================
 * 方案 A · 暖纸书室（Editorial Paper）—— 模板与视图函数
 * 视觉 DNA：暖米纸 / 奶油纸 / 内凹纸槽 + 陶土赭 + 衬线标题 + 书签目录 + 章节叙事
 * 所有辅助函数显式接收 (s, ctx)，纯函数渲染，不修改 state、不缓存跨实例上下文。
 * ========================================================================== */
(function () {
  const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const PARAM_FIELDS = ['mode', 'model', 'context', 'effort', 'fast'];
  const FILTERS = [['all', '全部'], ['running', '运行中'], ['waiting', '待回答']];

  function stamp(text, cls) {
    return `<span class="a-stamp${cls ? ' ' + cls : ''}">${text}</span>`;
  }

  function dot(state, extra) {
    return `<span class="a-dot${extra ? ' ' + extra : ''}" data-state="${state || 'idle'}"></span>`;
  }

  function chev(ctx, open, size) {
    return `<span class="a-chev${open ? ' is-open' : ''}">${ctx.icon('chevron', size || 13)}</span>`;
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function shortModel(s, ctx) {
    return ctx.paramLabel('model');
  }

  function sessStatus(sess, s, ctx) {
    let state = ctx.dotState(sess);
    let label = sess.status === 'waiting' ? '待回答' : (sess.statusLabel || '已完成');
    if (!sess.parentId && sess.id === 's-main' && s.runStopped) {
      state = 'error';
      label = '已取消';
    } else if (!sess.parentId && sess.id === s.currentConvId && s.pane === 'detail' && s.askVisible && !s.askSubmitted) {
      state = 'waiting';
      label = '待回答';
    }
    return {state, label};
  }

  function passesFilter(sess, s, ctx) {
    const st = sessStatus(sess, s, ctx);
    if (s.statusFilter === 'running' && st.state !== 'running') return false;
    if (s.statusFilter === 'waiting' && st.state !== 'waiting') return false;
    return true;
  }

  function passesQuery(sess, s, q) {
    if (!q) return true;
    return String(sess.title || '').toLowerCase().includes(q)
      || String(sess.statusLabel || '').toLowerCase().includes(q);
  }

  function subagentsOf(sess, s, ctx) {
    const ids = sess.subagents || [];
    const stoppedMain = Boolean(s.runStopped);
    return ids.map((id) => ctx.data.subagents[id]).filter(Boolean)
      .slice()
      .sort((a, b) => {
        const ra = a.running && !(a.parentId === 's-main' && stoppedMain) ? 1 : 0;
        const rb = b.running && !(b.parentId === 's-main' && stoppedMain) ? 1 : 0;
        return rb - ra;
      });
  }

  /* ---------------- 会话行 / 书签卡（手机含左滑结构） ---------------- */

  function sessionInner(sess, s, ctx, isMobile, withProj) {
    const st = sessStatus(sess, s, ctx);
    const selected = s.pane === 'detail' && s.currentConvId === sess.id;
    const proj = withProj ? ctx.data.projects.find((p) => p.id === sess.projectId) : null;
    const metaLine = isMobile
      ? `<span class="a-sess-state" data-state="${st.state}">${ctx.esc(st.label)}</span><span class="a-dot-sep">·</span><span>${ctx.esc(sess.rel || '刚刚')}</span>${proj ? `<span class="a-dot-sep">·</span><span class="a-sess-proj">${ctx.esc(proj.short || proj.name)}</span>` : ''}`
      : `<span class="a-sess-state" data-state="${st.state}">${ctx.esc(st.label)}</span><span class="a-dot-sep">·</span><span>${ctx.esc(sess.rel || '刚刚')}</span>`;
    const mainBtn = `<button type="button" class="a-sess-open" data-action="open-session" data-id="${ctx.esc(sess.id)}">
      <span class="a-sess-line1">${dot(st.state)}<span class="a-sess-title">${ctx.esc(sess.title)}</span></span>
      <span class="a-sess-line2">${metaLine}</span>
    </button>`;
    const moreBtn = `<button type="button" class="a-more-btn" data-action="session-menu" data-id="${ctx.esc(sess.id)}" aria-label="会话操作菜单">${ctx.icon('more', 16)}</button>`;
    return {mainBtn, moreBtn, selected, st};
  }

  function mobileSessionCard(sess, s, ctx, withProj) {
    const info = sessionInner(sess, s, ctx, true, withProj);
    const id = ctx.esc(sess.id);
    const pinLabel = sess.pinned ? '取消钉住' : '钉住';
    return `<div class="a-sess swipe-wrap${info.selected ? ' is-selected' : ''}" data-selected="${info.selected ? '1' : '0'}">
      <div class="swipe-actions">
        <button type="button" class="a-sw-pin" data-action="pin-session" data-id="${id}">${pinLabel}</button>
        <button type="button" class="a-sw-del" data-action="delete-session" data-id="${id}">删除</button>
      </div>
      <div class="swipe-track">
        <div class="a-sess-solid" style="background:${info.selected ? 'var(--a-sel-solid)' : 'var(--a-card)'}">
          ${info.mainBtn}${info.moreBtn}
        </div>
      </div>
    </div>`;
  }

  function desktopSessionRow(sess, s, ctx) {
    const info = sessionInner(sess, s, ctx, false, false);
    return `<div class="a-d-sess${info.selected ? ' is-sel' : ''}" data-selected="${info.selected ? '1' : '0'}">
      ${info.mainBtn}${info.moreBtn}
    </div>`;
  }

  function bookmarkCard(sess, s, ctx, isMobile, withProj) {
    if (isMobile) return `<div class="a-bm-card a-bm-card-m">${mobileSessionCard(sess, s, ctx, withProj)}</div>`;
    const info = sessionInner(sess, s, ctx, false, withProj);
    const proj = withProj ? ctx.data.projects.find((p) => p.id === sess.projectId) : null;
    return `<div class="a-bm-card${info.selected ? ' is-sel' : ''}">
      <div class="a-bm-solid">
        <button type="button" class="a-sess-open" data-action="open-session" data-id="${ctx.esc(sess.id)}">
          <span class="a-sess-line1"><span class="a-sess-title">${ctx.esc(sess.title)}</span></span>
          <span class="a-sess-line2"><span class="a-sess-state" data-state="${info.st.state}">${ctx.esc(info.st.label)}</span><span class="a-dot-sep">·</span><span>${ctx.esc(sess.rel || '刚刚')}</span>${proj ? `<span class="a-dot-sep">·</span><span class="a-sess-proj">${ctx.esc(proj.short || proj.name)}</span>` : ''}</span>
        </button>
        ${info.moreBtn}
      </div>
    </div>`;
  }

  function subTreeBlock(sess, s, ctx) {
    const subs = subagentsOf(sess, s, ctx);
    if (!subs.length) return '';
    const key = `subs:${sess.id}`;
    const open = Boolean(s.folds[key]);
    const runCount = subs.filter((x) => x.running && !(x.parentId === 's-main' && s.runStopped)).length;
    const activeSub = subs.some((x) => x.id === s.currentConvId && s.pane === 'detail');
    return `<div class="a-sub-tree${activeSub ? ' has-active' : ''}">
      <button type="button" class="a-tree-btn" data-action="toggle-subs" data-id="${ctx.esc(sess.id)}">
        ${chev(ctx, open, 12)}<span>子代理分册 · ${subs.length}</span>${runCount ? `<span class="a-tree-run">${runCount} 运行中</span>` : '<span class="a-tree-all-done">已全部完成</span>'}
      </button>
      ${open ? `<div class="a-sub-list">${subs.map((sub, i) => {
        const st = sessStatus(sub, s, ctx);
        const on = s.pane === 'detail' && s.currentConvId === sub.id;
        return `<button type="button" class="a-sub-row${on ? ' is-on' : ''}" data-action="open-session" data-id="${ctx.esc(sub.id)}" data-active="${on ? '1' : '0'}">
          <span class="a-sub-idx">${pad2(i + 1)}</span>
          ${dot(st.state)}
          <span class="a-sub-name">${ctx.esc(sub.title)}</span>
          <span class="a-sub-dur">${ctx.esc(sub.duration || '')}</span>
        </button>`;
      }).join('')}</div>` : ''}
    </div>`;
  }

  function sessionWithTree(sess, s, ctx, isMobile) {
    const row = isMobile ? mobileSessionCard(sess, s, ctx, false) : desktopSessionRow(sess, s, ctx);
    const subs = subTreeBlock(sess, s, ctx);
    return subs ? `<div class="a-sess-group">${row}${subs}</div>` : row;
  }

  function projectBlock(proj, s, ctx, isMobile) {
    const q = (s.search || '').trim().toLowerCase();
    const projHit = Boolean(q) && (proj.name.toLowerCase().includes(q) || String(proj.path || '').toLowerCase().includes(q) || String(proj.short || '').toLowerCase().includes(q));
    const matchFn = (x) => passesFilter(x, s, ctx) && (!q || projHit || passesQuery(x, s, q));
    const all = ctx.data.sessions.filter((x) => x.projectId === proj.id);
    const pinnedShown = all.filter((x) => x.pinned && matchFn(x));
    const normalShown = all.filter((x) => !x.pinned && matchFn(x));

    if ((q || s.statusFilter !== 'all') && pinnedShown.length + normalShown.length === 0) return '';

    const expanded = q ? true : !proj.collapsed;
    const pk = `pinned-tree:${proj.id}`;
    const pOpen = q ? true : Boolean(s.folds[pk]);
    const showMore = Boolean(s.folds[`more:${proj.id}`]) || Boolean(q) || s.statusFilter !== 'all';
    const limit = showMore ? normalShown.length : Math.min(5, normalShown.length);
    const shownNormal = normalShown.slice(0, limit);
    const renderRow = (x) => sessionWithTree(x, s, ctx, isMobile);

    let children = '';
    if (pinnedShown.length) {
      children += `<div class="a-pin-tree">
        <button type="button" class="a-tree-btn a-pin-tree-btn" data-action="toggle-pinned" data-id="${ctx.esc(proj.id)}">
          ${chev(ctx, pOpen, 12)}<span>钉住的会话 · ${pinnedShown.length}</span>
        </button>
        ${pOpen ? `<div class="a-pin-list">${pinnedShown.map(renderRow).join('')}</div>` : ''}
      </div>`;
    }
    children += shownNormal.map(renderRow).join('');
    if (limit < normalShown.length) {
      children += `<button type="button" class="a-load-more" data-action="load-more" data-id="${ctx.esc(proj.id)}">加载更多（其余 ${normalShown.length - limit} 个会话）</button>`;
    }
    if (!children) children = `<div class="a-empty-mini">当前筛选下暂无会话</div>`;

    return `<div class="a-proj${isMobile ? ' a-m-proj' : ''}" data-proj="${ctx.esc(proj.id)}">
      <div class="a-proj-head">
        <button type="button" class="a-proj-main" data-action="toggle-project" data-id="${ctx.esc(proj.id)}" title="${ctx.esc(proj.path)}">
          ${chev(ctx, expanded, 12)}
          <span class="a-proj-name">${ctx.esc(proj.name)}</span>
          ${proj.pinned ? `<span class="a-pin-word">钉</span>` : ''}
          <span class="a-proj-cnt">${pinnedShown.length + normalShown.length}</span>
        </button>
        <button type="button" class="a-proj-more" data-action="project-menu" data-id="${ctx.esc(proj.id)}" aria-label="项目菜单">${ctx.icon('more', 15)}</button>
      </div>
      ${expanded ? `<div class="a-proj-body">${children}</div>` : ''}
    </div>`;
  }

  function renderSessionList(s, ctx) {
    const isMobile = s.device === 'mobile';
    const q = (s.search || '').trim().toLowerCase();
    const groups = ctx.data.groups || [];
    const projects = ctx.data.projects || [];
    const sortedProjects = projects.slice().sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));

    const actives = ctx.data.sessions
      .filter((x) => (x.running || x.status === 'waiting') && passesFilter(x, s, ctx) && passesQuery(x, s, q));
    const activeHtml = actives.length
      ? `<section class="a-live-sec">
          <div class="a-sec-line"><span class="a-sec-title">正在工作</span><span class="a-sec-count">${actives.length} 册</span><span class="a-sec-rule"></span><span class="a-sec-note">实时</span></div>
          <div class="a-bm-list">${actives.map((x) => bookmarkCard(x, s, ctx, isMobile, isMobile)).join('')}</div>
        </section>`
      : '';

    let groupsHtml = '';
    const grouped = new Set();
    for (const g of groups) {
      const inGroup = sortedProjects.filter((p) => p.groupId === g.id);
      if (!inGroup.length) continue;
      const blocks = inGroup.map((p) => { grouped.add(p.id); return projectBlock(p, s, ctx, isMobile); }).filter(Boolean);
      if (!blocks.length) continue;
      const gOpen = !s.folds[`group:${g.id}`];
      groupsHtml += `<section class="a-grp-sec">
        <button type="button" class="a-grp-btn" data-action="toggle-group" data-id="${ctx.esc(g.id)}">
          <span class="a-grp-name">${ctx.esc(g.name)}</span>
          <span class="a-grp-meta">${inGroup.length} 个项目 ${chev(ctx, gOpen, 11)}</span>
        </button>
        ${gOpen ? `<div class="a-grp-body">${blocks.join('')}</div>` : ''}
      </section>`;
    }
    const ungrouped = sortedProjects.filter((p) => !grouped.has(p.id));
    const ugBlocks = ungrouped.map((p) => projectBlock(p, s, ctx, isMobile)).filter(Boolean);
    if (ugBlocks.length) {
      groupsHtml += `<section class="a-grp-sec">
        <div class="a-grp-btn a-grp-static"><span class="a-grp-name">未分组</span><span class="a-grp-meta">${ungrouped.length} 个项目</span></div>
        <div class="a-grp-body">${ugBlocks.join('')}</div>
      </section>`;
    }

    const projPart = groupsHtml
      ? `<div class="a-catalog-head"><span class="a-sec-title">书目目录</span><span class="a-sec-rule"></span>${isMobile ? '' : `<button type="button" class="a-mini-link" data-action="collapse-all">${s.allCollapsed ? '全部展开' : '全部收起'}</button>`}</div>${groupsHtml}`
      : `<div class="a-empty-card"><div class="a-empty-title">架上未找到匹配书目</div><div class="a-empty-desc">换个关键词，或切换到「全部」状态再试。</div>${s.statusFilter !== 'all' ? `<button type="button" class="a-btn a-btn-sm" data-action="set-filter" data-value="all">显示全部状态</button>` : ''}</div>`;

    return activeHtml + projPart;
  }

  /* ---------------- 手机一级页与详情头部 ---------------- */

  function renderMobileListPage(s, ctx) {
    const runningCount = ctx.data.sessions.filter((x) => x.running && !(x.id === 's-main' && s.runStopped)).length;
    const waitingCount = ctx.data.sessions.filter((x) => x.status === 'waiting').length;
    const totalCount = ctx.data.sessions.length;
    const filterCount = (v) => v === 'all' ? totalCount : (v === 'running' ? runningCount : waitingCount);

    return `<div class="a-m-page">
      <header class="a-m-list-top">
        <div class="a-m-title-row">
          <div class="a-m-brand-wrap">
            <h1 class="a-m-brand">远程控制</h1>
            <span class="a-beta-tag">Beta</span>
          </div>
          <button type="button" class="a-icon-hit a-paper-hit" data-action="toggle-theme" aria-label="切换明暗主题" title="切换明暗主题">${ctx.icon(s.theme === 'dark' ? 'sun' : 'moon', 18)}</button>
        </div>
        <div class="a-m-live-line">${dot('running', 'breath')}<span>局域网已连接</span><span class="a-dot-sep">·</span><span>${runningCount} 个会话运行中</span></div>
        <div class="a-m-search-row">
          <div class="a-search-paper">
            ${ctx.icon('search', 15)}
            <input type="text" class="a-search-input" data-role="search" placeholder="搜索会话或项目…" value="${ctx.esc(s.search)}">
          </div>
          <button type="button" class="a-btn a-btn-paper a-m-grp-btn" data-action="open-group-modal">项目组</button>
        </div>
        <div class="a-m-filter-row">
          <div class="a-m-filters">
            ${FILTERS.map(([v, label]) => `<button type="button" class="a-m-chip${s.statusFilter === v ? ' is-on' : ''}" data-action="set-filter" data-value="${v}"><span>${label}</span>${v === 'all' ? '' : `<em>${filterCount(v)}</em>`}</button>`).join('')}
          </div>
          <button type="button" class="a-mini-link" data-action="collapse-all">${s.allCollapsed ? '展开' : '收起'}</button>
        </div>
      </header>
      <div class="a-m-list-scroll" data-scroll>
        <div class="a-m-swipe-tip">左滑书签卡可钉住或删除 · 右侧 ⋯ 打开更多操作</div>
        <div data-slot="session-list">${renderSessionList(s, ctx)}</div>
      </div>
      <footer class="a-m-colophon">
        <div class="a-m-colophon-info">
          <span class="a-m-colophon-n">${totalCount} 册在架</span>
          <span class="a-m-colophon-sub">${runningCount} 运行 · ${waitingCount} 待答</span>
        </div>
        <button type="button" class="a-btn a-btn-primary a-m-new-btn" data-action="new-session">${ctx.icon('plus', 16)}<span>新建会话</span></button>
        <button type="button" class="a-btn a-btn-paper a-m-set-btn" data-action="toggle-settings">设置</button>
      </footer>
    </div>`;
  }

  function renderMobileDetailTop(s, ctx) {
    const sum = ctx.summary();
    return `<header class="a-m-top">
      <div class="a-m-top-row">
        <button type="button" class="a-icon-hit" data-action="go-list" aria-label="返回会话列表">${ctx.icon('back', 20)}</button>
        <div class="a-m-top-mid">
          <div class="a-m-top-title-row">
            ${sum.isSub ? '<span class="a-outline-tag a-tag-xs">子代理</span>' : ''}
            <span class="a-m-top-title">${ctx.esc(sum.title)}</span>
          </div>
          <div class="a-m-top-sub">${dot(sum.statusState)}<span>${ctx.esc(sum.statusLabel)} · ${ctx.esc(sum.lastActive)}</span></div>
        </div>
        <button type="button" class="a-m-toc-btn" data-action="toggle-agents">目录</button>
      </div>
    </header>
    ${sum.isSub ? `<div class="a-sub-banner">
      <button type="button" class="a-back-main" data-action="go-main">‹ 返回主会话</button>
      <span class="a-sub-banner-title">${ctx.esc(sum.parent ? sum.parent.title : '')}</span>
    </div>` : ''}`;
  }

  function renderMobileSummary(s, ctx) {
    const sum = ctx.summary();
    const u = ctx.usage();
    return `<section class="a-m-sum">
      <button type="button" class="a-m-sum-bar" data-action="toggle-summary">
        ${dot(sum.statusState)}
        <span class="a-m-sum-txt">${ctx.esc(sum.shortWs)} · ${ctx.esc(sum.roundsText)} · 上下文 ${ctx.esc(u.pctText)}</span>
        ${ctx.icon(s.summaryExpanded ? 'chevron-up' : 'chevron-down', 14)}
      </button>
      ${s.summaryExpanded ? `<div class="a-m-sum-panel">
        <div class="a-m-sum-title">${ctx.esc(sum.title)}</div>
        <div class="a-m-sum-stats">${sum.stats.map((st) => `<div class="a-m-sum-stat"><span class="a-m-sum-v">${ctx.esc(st.value)}</span><span class="a-m-sum-l">${ctx.esc(st.label)}</span></div>`).join('')}</div>
        <div class="a-m-sum-meta">${ctx.esc(sum.model)} · ${ctx.esc(sum.usageText)} · ${sum.modeBadge}</div>
        <div class="a-m-sum-ws">
          <span class="a-m-sum-path" title="${ctx.esc(sum.workspace)}">${ctx.esc(sum.workspace)}</span>
          <button type="button" class="a-text-link" data-action="copy-id" data-id="${ctx.esc(sum.id)}">复制 ID</button>
        </div>
      </div>` : ''}
    </section>`;
  }

  /* ---------------- 桌面刊头、面包屑、总览、档案卡、目录签 ---------------- */

  function renderDesktopMasthead(s, ctx) {
    const isList = s.pane === 'list';
    return `<header class="a-mast">
      <div class="a-mast-left">
        <button type="button" class="a-icon-hit a-side-toggle" data-action="toggle-sidebar" title="显示 / 隐藏目录侧栏" aria-label="显示或隐藏目录侧栏">${ctx.icon('panel', 16)}</button>
        <div class="a-mast-brand">
          <span class="a-mast-title">远程控制</span>
          <span class="a-beta-tag">Beta</span>
          <span class="a-mast-vline"></span>
          <span class="a-mast-sub">Grok Build（Cursor）· Magpie Bridge</span>
        </div>
      </div>
      <div class="a-mast-right">
        <span class="a-conn">${dot('running', 'breath')}<span>局域网已连接</span></span>
        ${isList
          ? `<button type="button" class="a-btn a-btn-ghost a-btn-sm" data-action="open-session" data-id="${ctx.esc(ctx.mainConvId())}">${ctx.icon('back', 14)}<span>返回会话</span></button>`
          : `<button type="button" class="a-btn a-btn-ghost a-btn-sm" data-action="go-list">${ctx.icon('layers', 14)}<span>会话总览</span></button>`}
        <button type="button" class="a-btn a-btn-ghost a-btn-sm" data-action="toggle-theme">${ctx.icon(s.theme === 'dark' ? 'sun' : 'moon', 14)}<span>${s.theme === 'dark' ? '浅色' : '暗色'}</span></button>
        <button type="button" class="a-btn a-btn-ghost a-btn-sm" data-action="toggle-settings">${ctx.icon('sliders', 14)}<span>会话设置</span></button>
      </div>
    </header>`;
  }

  function renderCrumbBar(s, ctx) {
    if (s.pane === 'list') {
      return `<div class="a-crumbbar"><div class="a-crumb-inner">
        <span class="a-crumb-ws">书室</span><span class="a-crumb-slash">/</span><span class="a-crumb-cur">会话与项目总览</span>
        <span class="a-outline-tag">档案索引</span>
        <span class="a-crumb-right">演示数据 · 局域网实时同步</span>
      </div></div>`;
    }
    const sum = ctx.summary();
    return `<div class="a-crumbbar"><div class="a-crumb-inner">
      <span class="a-crumb-ws">${ctx.esc(sum.shortWs)}</span>
      <span class="a-crumb-slash">/</span>
      <span class="a-crumb-cur">${ctx.esc(sum.title)}</span>
      <span class="a-outline-tag">${ctx.esc(sum.modeBadge)}</span>
      ${sum.isSub ? `<button type="button" class="a-text-link a-crumb-back" data-action="go-main">‹ 返回主会话</button>` : ''}
      <span class="a-crumb-right">最后活动 ${ctx.esc(sum.lastActive)}</span>
    </div></div>`;
  }

  function renderOverview(s, ctx) {
    const running = ctx.data.sessions.filter((x) => x.running && !(x.id === 's-main' && s.runStopped));
    const waiting = ctx.data.sessions.filter((x) => x.status === 'waiting' || (x.id === s.currentConvId && s.pane === 'detail' && s.askVisible && !s.askSubmitted));
    const active = ctx.data.sessions.filter((x) => running.some((r) => r.id === x.id) || waiting.some((w) => w.id === x.id));
    const allSubs = Object.keys(ctx.data.subagents || {}).map((k) => ctx.data.subagents[k]);
    const runningSubs = allSubs.filter((x) => x.running).length;
    const groups = ctx.data.groups || [];
    const projects = ctx.data.projects || [];
    const pinnedCount = ctx.data.sessions.filter((x) => x.pinned).length;

    const workingCards = active.length
      ? active.map((x) => {
        const st = sessStatus(x, s, ctx);
        const proj = projects.find((p) => p.id === x.projectId) || projects[0];
        return `<article class="a-ov-book">
          <div class="a-ov-book-top">
            <span class="a-ov-book-st" data-state="${st.state}">${st.state === 'running' ? dot('running', 'breath') : dot(st.state)}<span>${ctx.esc(st.label)}</span></span>
            <span class="a-ov-book-rel">${ctx.esc(proj ? proj.short : '')} · ${ctx.esc(x.rel || '刚刚')}</span>
            <button type="button" class="a-more-btn" data-action="session-menu" data-id="${ctx.esc(x.id)}" aria-label="会话操作菜单">${ctx.icon('more', 15)}</button>
          </div>
          <h3 class="a-ov-book-title">${ctx.esc(x.title)}</h3>
          <div class="a-ov-book-sub">${x.subagents && x.subagents.length ? `含 ${x.subagents.length} 个并行子代理 · ` : ''}模型 ${ctx.esc(s.params.model)} · ${x.running ? '实时读取执行轨迹' : '等待你的批注后继续'}</div>
          <div class="a-ov-book-foot">
            <button type="button" class="a-go-sub" data-action="open-session" data-id="${ctx.esc(x.id)}">继续阅读 →</button>
            <button type="button" class="a-mini-link" data-action="new-session-in-project" data-ws="${ctx.esc(proj ? proj.path : '')}">同项目新建</button>
          </div>
        </article>`;
      }).join('')
      : `<div class="a-empty-card"><div class="a-empty-title">此刻书室安静，没有在途会话</div><div class="a-empty-desc">可从下方项目档案中挑一个项目发起新会话。</div></div>`;

    const renderGroupDossiers = (title, list) => {
      if (!list.length) return '';
      return `<div class="a-ov-grp">
        <div class="a-ov-grp-head"><span class="a-ov-grp-name">${ctx.esc(title)}</span><span class="a-sec-rule"></span><span class="a-sec-note">${list.length} 个项目</span></div>
        <div class="a-dossier-grid">${list.map((p) => {
          const listSess = ctx.data.sessions.filter((x) => x.projectId === p.id);
          const top = listSess.slice(0, 3);
          const pRun = listSess.filter((x) => x.running).length;
          const gi = projects.indexOf(p) + 1;
          return `<article class="a-dossier">
            <div class="a-dossier-top">
              <span class="a-dossier-no">档案 ${pad2(gi)}</span>
              ${p.pinned ? '<span class="a-pin-word">钉住项目</span>' : `<span class="a-stamp">${ctx.esc(p.short ? p.short.slice(0, 4).toUpperCase() : 'DIR')}</span>`}
              <button type="button" class="a-more-btn" data-action="project-menu" data-id="${ctx.esc(p.id)}" aria-label="项目菜单">${ctx.icon('more', 15)}</button>
            </div>
            <h4 class="a-dossier-name" title="${ctx.esc(p.name)}">${ctx.esc(p.name)}</h4>
            <div class="a-dossier-path">${ctx.esc(p.path)}</div>
            <div class="a-dossier-counts"><span>${listSess.length} 个会话</span><span class="a-dot-sep">·</span><span class="${pRun ? 'a-olive' : ''}">${pRun} 运行中</span></div>
            <div class="a-dossier-list">${top.map((x) => {
              const st = sessStatus(x, s, ctx);
              return `<button type="button" class="a-dossier-row" data-action="open-session" data-id="${ctx.esc(x.id)}">
                ${dot(st.state)}<span class="a-dossier-rt">${ctx.esc(x.title)}</span><span class="a-dossier-rel">${ctx.esc(x.rel)}</span>
              </button>`;
            }).join('') || '<div class="a-empty-mini">暂无会话</div>'}</div>
            <div class="a-dossier-foot">
              <button type="button" class="a-mini-link a-accent-link" data-action="new-session-in-project" data-ws="${ctx.esc(p.path)}">＋ 在此项目新建</button>
              <button type="button" class="a-mini-link" data-action="open-group-modal">归入项目组</button>
            </div>
          </div>`;
        }).join('')}</div>
      </div>`;
    };

    return `<div class="a-ov-scroll" data-scroll><div class="a-ov-page">
      <div class="a-ov-head">
        <div>
          <div class="a-ov-kicker">Grok Build（Cursor）· Magpie Bridge — 执行书目</div>
          <h2 class="a-ov-title">书室总览</h2>
          <p class="a-ov-desc">所有会话按项目装订成册。运行中的在途卷宗、待回答的批注纸签与子代理插页都在这里归档。</p>
        </div>
        <div class="a-ov-actions">
          <button type="button" class="a-btn a-btn-paper" data-action="open-group-modal">新建项目组</button>
          <button type="button" class="a-btn a-btn-primary" data-action="new-session">${ctx.icon('plus', 15)}<span>新建会话</span></button>
        </div>
      </div>
      <div class="a-double-rule"></div>

      <section class="a-ledger">
        <div class="a-ledger-item"><span class="a-ledger-num a-num-olive">${pad2(running.length)}</span><span class="a-ledger-label">正在执行</span><span class="a-ledger-sub">另有 ${runningSubs} 个子代理在途</span></div>
        <div class="a-ledger-item"><span class="a-ledger-num ${waiting.length ? 'a-num-warn' : ''}">${pad2(waiting.length)}</span><span class="a-ledger-label">待你批注</span><span class="a-ledger-sub">AskQuestion 等待回复</span></div>
        <div class="a-ledger-item"><span class="a-ledger-num">${pad2(projects.length)}</span><span class="a-ledger-label">在册项目</span><span class="a-ledger-sub">${groups.length} 个项目组归档</span></div>
        <div class="a-ledger-item"><span class="a-ledger-num">${pad2(ctx.data.sessions.length)}</span><span class="a-ledger-label">执行分册</span><span class="a-ledger-sub">其中 ${pinnedCount} 册已钉住</span></div>
      </section>

      <section class="a-ov-sec">
        <div class="a-ov-sec-head"><span class="a-ov-sec-title">正在工作</span><span class="a-sec-rule"></span><span class="a-sec-note">${active.length} 册在途</span></div>
        <div class="a-ov-books">${workingCards}</div>
      </section>

      <section class="a-ov-sec">
        <div class="a-ov-sec-head"><span class="a-ov-sec-title">项目档案</span><span class="a-sec-rule"></span><span class="a-sec-note">按项目组分架</span></div>
        ${groups.map((g) => renderGroupDossiers(g.name, projects.filter((p) => p.groupId === g.id))).join('')}
        ${renderGroupDossiers('未分组', projects.filter((p) => !p.groupId || !groups.some((g) => g.id === p.groupId)))}
      </section>
    </div></div>`;
  }

  function renderArchiveCard(s, ctx) {
    const sum = ctx.summary();
    return `<section class="a-archive" aria-label="会话档案卡">
      <div class="a-arch-top">
        <span class="a-arch-kicker">执行档案 · ${ctx.esc(sum.shortWs)}</span>
        <div class="a-arch-tags">
          <span class="a-status-tag" data-state="${sum.statusState}">${dot(sum.statusState)}<span>${ctx.esc(sum.statusLabel)}</span></span>
          <span class="a-outline-tag">${ctx.esc(sum.modeBadge)}</span>
        </div>
      </div>
      <h1 class="a-arch-title">${ctx.esc(sum.title)}</h1>
      <div class="a-arch-rows">
        <div class="a-arch-row"><span class="a-arch-label">工作区</span><span class="a-mono a-arch-ws" title="${ctx.esc(sum.workspace)}">${ctx.esc(sum.workspace)}</span></div>
        <div class="a-arch-row">
          <span class="a-arch-label">会话号</span>
          <span class="a-mono a-arch-id">${ctx.esc(sum.id)}</span>
          <button type="button" class="a-copy-btn" data-action="copy-id" data-id="${ctx.esc(sum.id)}" title="复制完整会话 ID">${ctx.icon('link', 12)}<span>复制 ID</span></button>
        </div>
      </div>
      <div class="a-arch-meta">${ctx.esc(sum.roundsText)} · ${ctx.esc(sum.runsText)} · ${ctx.esc(sum.model)} · ${ctx.esc(sum.usageText)} · 最后活动 ${ctx.esc(sum.lastActive)}</div>
      <div class="a-arch-stats">${sum.stats.map((st, i) => `<div class="a-arch-stat${i === 2 ? ' is-accent' : ''}">
        <span class="a-arch-stat-v">${ctx.esc(st.value)}</span>
        <span class="a-arch-stat-l">${ctx.esc(st.label)}</span>
      </div>`).join('')}</div>
    </section>`;
  }

  function renderTocStrip(s, ctx) {
    const main = ctx.mainConv();
    const subs = ctx.subagentsOfMain();
    const mainOn = !ctx.isSubView();
    return `<nav class="a-toc" aria-label="代理目录签">
      <span class="a-toc-cap">目录</span>
      <div class="a-toc-track">
        <button type="button" class="a-toc-link${mainOn ? ' is-on' : ''}" data-action="open-session" data-id="${ctx.esc(main.id)}" title="${ctx.esc(main.title)}">
          <span>主会话</span>${main.running && !s.runStopped && !mainOn ? dot('running') : ''}
        </button>
        ${subs.map((sub) => `<button type="button" class="a-toc-link${sub.active ? ' is-on' : ''}" data-action="open-session" data-id="${ctx.esc(sub.id)}" title="${ctx.esc(sub.title)}">
          ${dot(sub.running && !s.runStopped ? 'running' : (sub.dot || 'done'))}
          <span class="a-toc-link-t">${ctx.esc(sub.title)}</span>
          <span class="a-toc-dur">${ctx.esc(sub.duration || '')}</span>
        </button>`).join('')}
      </div>
      <button type="button" class="a-toc-all" data-action="toggle-agents">全部代理 →</button>
    </nav>`;
  }

  /* ---------------- 时间线叙事与工具附录纸卡 ---------------- */

  function renderNote(item, s, ctx) {
    const raw = String(item.text || '');
    const long = raw.length > 160;
    const open = long && ctx.isOpen(`note:${item.id}`);
    const text = long && !open ? `${raw.slice(0, 160)}…` : raw;
    const who = item.role || '用户';
    return `<article class="a-note">
      <div class="a-note-head"><span>${ctx.esc(who)}${item.time ? ` · ${ctx.esc(item.time)}` : ''}</span><span class="a-note-tag">便签</span></div>
      <div class="a-note-text">${ctx.esc(text)}</div>
      ${long ? `<button type="button" class="a-text-link a-note-more" data-action="toggle-fold" data-key="note:${ctx.esc(item.id)}">${open ? '收起' : `展开全部（${raw.length} 字）`}</button>` : ''}
    </article>`;
  }

  function toolStampText(item, ctx) {
    if (item.toolType === 'shell') return 'SH';
    if (item.toolType === 'todo') return 'TODO';
    if (item.toolType === 'task') return 'TASK';
    if (item.toolType === 'ask') return 'ASK';
    if (item.toolType === 'search') return 'FIND';
    if (item.badge) return item.badge;
    if (item.path) return ctx.extBadge(item.path).label;
    if (item.ext) return String(item.ext).toUpperCase().slice(0, 4);
    return 'NOTE';
  }

  function renderCall(item, s, ctx) {
    if (item.toolType === 'task') return renderTaskCard(item, s, ctx);

    const isMobile = s.device === 'mobile';
    let title = item.title || '工具调用';
    let subLine = '';
    let metaHtml = '';

    if (item.toolType === 'read' || item.toolType === 'write' || item.toolType === 'replace') {
      subLine = item.path || `${item.dir || ''}${item.title || ''}`;
      if (item.toolType === 'write' || item.toolType === 'replace') {
        const add = item.add != null ? item.add : 0;
        const del = item.del != null ? item.del : 0;
        metaHtml = `<span class="a-delta-add">+${add}</span><span class="a-delta-del">−${del}</span>`;
      } else {
        metaHtml = `<span class="a-meta-txt">${ctx.esc(item.meta || '')}</span>`;
      }
    } else if (item.toolType === 'shell') {
      subLine = item.command || item.sub || '';
      const live = item.pending && !s.runStopped;
      metaHtml = live
        ? `<span class="a-meta-run"><span class="spin"></span><span>${isMobile ? '运行中' : ctx.esc(item.meta || '运行中')}</span></span>`
        : `<span class="a-meta-txt">${ctx.esc(s.runStopped ? '已取消' : (item.meta || '已结束'))}</span>`;
    } else if (item.toolType === 'todo') {
      const todos = item.todos || [];
      const done = todos.filter((t) => t.status === 'completed').length;
      metaHtml = `<span class="a-meta-txt">${ctx.esc(isMobile ? `${done}/${todos.length} 完成` : (item.meta || `${done}/${todos.length}`))}</span>`;
    } else if (item.toolType === 'ask') {
      const qs = item.questions || ctx.ASK_QUESTIONS || [];
      subLine = `AskQuestion · ${qs.length} 个问题`;
      metaHtml = `<span class="a-meta-wait" data-state="${item.metaState === 'ok' ? 'done' : 'waiting'}">${ctx.esc(item.meta || '等待回答')}</span>`;
    } else if (item.toolType === 'search') {
      subLine = item.sub || item.path || '';
      metaHtml = `<span class="a-meta-txt">${ctx.esc(item.meta || '')}</span>`;
    } else {
      subLine = item.sub || item.path || '';
      metaHtml = `<span class="a-meta-txt">${ctx.esc(item.meta || '')}</span>`;
    }

    let actionBtn = '';
    if (item.toolType === 'shell' && (item.command || (item.output && item.output.length))) {
      actionBtn = `<button type="button" class="a-head-open" data-action="open-terminal" data-title="${ctx.esc(title)}" data-command="${ctx.esc(item.command || '')}" data-meta="${ctx.esc(item.meta || '')}" title="全屏查看终端" aria-label="全屏查看终端">${ctx.icon('expand', 13)}<span class="a-head-open-t">全屏</span></button>`;
    } else if ((item.toolType === 'read' || item.toolType === 'write' || item.toolType === 'replace') && item.path) {
      actionBtn = `<button type="button" class="a-head-open" data-action="open-file" data-kind="${item.canDiff ? 'diff' : 'code'}" data-path="${ctx.esc(item.path)}" data-title="${ctx.esc(title)}" data-line="${ctx.esc(item.line || '')}" data-meta="${ctx.esc(item.meta || '')}" title="全屏查看文件" aria-label="全屏查看文件">${ctx.icon('expand', 13)}<span class="a-head-open-t">全屏</span></button>`;
    }

    let body = '';
    if (item.open) {
      if (item.toolType === 'shell') {
        body = `<div class="a-card-body"><div class="a-term-well">${ctx.termHtml(item.command, item.output)}${item.pending && !s.runStopped ? `<div class="a-term-live"><span class="spin"></span><span>命令执行中，正在实时读取标准输出…</span></div>` : ''}</div></div>`;
      } else if ((item.toolType === 'write' || item.toolType === 'replace') && item.diff) {
        body = `<div class="a-card-body"><div class="a-well a-code-well">${ctx.diffHtml(item.diff)}</div></div>`;
      } else if (item.toolType === 'read' && item.codeLines) {
        body = `<div class="a-card-body"><div class="a-well a-code-well">${ctx.codeHtml(item.codeLines, item.startLine || 1, item.line ? Number(item.line) : 0)}</div></div>`;
      } else if (item.toolType === 'todo') {
        const todos = item.todos || [];
        const done = todos.length ? todos.filter((t) => t.status === 'completed').length : 0;
        const pct = todos.length ? Math.round((done / todos.length) * 100) : 0;
        body = `<div class="a-card-body"><div class="a-well a-todo-well">
          <div class="a-todo-prog-row"><span>完成进度</span><span class="a-mono">${done} / ${todos.length}</span></div>
          <div class="a-thin-track"><div class="a-thin-fill" style="width:${pct}%"></div></div>
          <div class="a-todo-list">${todos.map((t) => {
            const st = t.status === 'completed' ? 'done' : (t.status === 'in_progress' ? 'doing' : 'todo');
            const mark = st === 'done' ? '✓' : (st === 'doing' ? '◐' : '○');
            return `<div class="a-todo-item" data-st="${st}"><span class="a-todo-mark">${mark}</span><span class="a-todo-txt">${ctx.esc(t.text)}</span></div>`;
          }).join('')}</div>
        </div></div>`;
      } else if (item.toolType === 'ask') {
        const qs = item.questions || ctx.ASK_QUESTIONS || [];
        body = `<div class="a-card-body"><div class="a-ask-tl-box">
          ${qs.map((q, qi) => `<div class="a-ask-tl-q">
            <div class="a-ask-tl-prompt">${ctx.esc(q.prompt)}</div>
            <div class="a-ask-tl-opts">${(q.options || []).map((o, oi) => {
              const picked = (s.askDraft.sel[q.id] || []).includes(o.id);
              return `<div class="a-ask-tl-opt${picked ? ' is-picked' : ''}"><span class="a-serif-idx">${LETTERS[oi] || oi + 1}</span><span class="a-ask-tl-lbl">${ctx.esc(o.label)}</span>${picked ? '<span class="a-picked-tag">已选</span>' : ''}</div>`;
            }).join('')}</div>
          </div>`).join('')}
          <div class="a-ask-tl-foot">
            <span class="a-ask-tl-hint">${item.pendingAsk ? '请在下方提问面板中作答' : '回答已提交，会话将继续执行'}</span>
            ${item.pendingAsk || !s.askVisible ? `<button type="button" class="a-btn a-btn-primary a-btn-sm" data-action="ask-open">前往作答</button>` : ''}
          </div>
        </div></div>`;
      } else if (item.toolType === 'search') {
        body = `<div class="a-card-body"><div class="a-well a-match-well">
          ${(item.matches || []).map((m) => {
            const str = String(m);
            const idx = str.lastIndexOf(':');
            const p = idx > -1 ? str.slice(0, idx) : str;
            const ln = idx > -1 ? str.slice(idx + 1) : '';
            return `<button type="button" class="a-match-row" data-action="open-file" data-kind="code" data-path="${ctx.esc(p)}" data-line="${ctx.esc(ln)}">
              <span class="a-match-p">${ctx.esc(p)}</span><span class="a-match-leader"></span><span class="a-match-l">:${ctx.esc(ln)}</span>
            </button>`;
          }).join('') || '<div class="a-empty-mini">没有匹配结果</div>'}
        </div></div>`;
      } else if (item.output || item.text) {
        body = `<div class="a-card-body"><div class="a-well a-plain-well">${ctx.esc(item.text || (item.output || []).map((r) => (typeof r === 'string' ? r : r.text)).join('\n'))}</div></div>`;
      }
    }

    return `<div class="a-tool${item.toolType === 'shell' ? ' is-shell' : ''}" data-tool="${ctx.esc(item.toolType || '')}">
      <div class="a-card-head">
        <button type="button" class="a-card-head-main" data-action="toggle-fold" data-key="${ctx.esc(item.foldKey)}" aria-expanded="${item.open ? 'true' : 'false'}">
          ${stamp(ctx.esc(toolStampText(item, ctx)))}
          <span class="a-ch-text">
            <span class="a-ch-title" title="${ctx.esc(title)}">${ctx.esc(title)}</span>
            ${subLine ? `<span class="a-ch-sub">${ctx.esc(subLine)}</span>` : ''}
          </span>
          <span class="a-ch-right">${metaHtml}</span>
          ${chev(ctx, item.open, 13)}
        </button>
        ${actionBtn}
      </div>
      ${body}
    </div>`;
  }

  function renderTaskCard(item, s, ctx) {
    const running = Boolean(item.running && !s.runStopped);
    const stLabel = running ? '运行中' : (s.runStopped && item.running ? '已停止' : '已完成');
    const detOpen = item.open;
    return `<article class="a-insert" data-tool="task">
      <div class="a-ins-top">
        ${stamp('子代理', 'a-stamp-terra')}
        <span class="a-ins-st" data-state="${running ? 'running' : 'done'}">${running ? '<span class="spin"></span>' : dot('done')}<span>${stLabel}</span></span>
        <span class="a-ins-dur">耗时 ${ctx.esc(item.duration || '—')}</span>
      </div>
      <h4 class="a-ins-title">${ctx.esc(item.title)}</h4>
      ${item.prompt ? `<p class="a-ins-brief">${ctx.esc(item.prompt)}</p>` : ''}
      <div class="a-ins-foot">
        <button type="button" class="a-go-sub" data-action="open-session" data-id="${ctx.esc(item.subagentId)}">查看子代理 →</button>
        <button type="button" class="a-det-btn" data-action="toggle-fold" data-key="${ctx.esc(item.foldKey)}" aria-expanded="${detOpen ? 'true' : 'false'}">
          <span>${detOpen ? '收起任务详情' : '任务详情'}</span>${chev(ctx, detOpen, 11)}
        </button>
      </div>
      ${detOpen ? `<div class="a-ins-det">
        <div class="a-ins-sec-label">任务提示词</div>
        <div class="a-well a-ins-well">${ctx.esc(item.prompt || '')}</div>
        <div class="a-ins-sec-label">返回结果</div>
        <div class="a-well a-ins-well">${item.result ? ctx.esc(item.result) : '<span class="a-muted-t">子代理正在执行中，可点击「查看子代理 →」实时跟踪其工具调用。</span>'}</div>
      </div>` : ''}
    </article>`;
  }

  function renderFlow(s, ctx) {
    const flow = ctx.flow();
    let html = '';
    for (const item of flow) {
      if (item.type === 'user') {
        html += renderNote(item, s, ctx);
      } else if (item.type === 'round-head') {
        html += `<div class="a-chapter">
          <span class="a-ch-num">${ctx.esc(item.label || `第 ${item.round} 轮`)}</span>
          ${item.status ? `<span class="a-ch-status${item.status === '已取消' ? ' is-muted' : ''}">${ctx.esc(item.status)}</span>` : ''}
          <span class="a-ch-rule"></span>
          <span class="a-ch-meta">${ctx.esc(item.model)}${item.meta ? ` · ${ctx.esc(item.meta)}` : ''}</span>
        </div>`;
      } else if (item.type === 'thought') {
        html += `<div class="a-thought">
          <button type="button" class="a-thought-btn" data-action="toggle-fold" data-key="${ctx.esc(item.foldKey)}" aria-expanded="${item.open ? 'true' : 'false'}">
            <span class="a-thought-label">思考</span><span class="a-thought-sep">·</span><span class="a-thought-meta">${ctx.esc(item.meta || '')}</span>
            ${chev(ctx, item.open, 12)}
          </button>
          ${item.open ? `<div class="a-well a-thought-well">${ctx.esc(item.text)}</div>` : ''}
        </div>`;
      } else if (item.type === 'assistant') {
        html += `<div class="a-assistant a-md">${ctx.md(item.text)}</div>`;
      } else if (item.type === 'call') {
        html += renderCall(item, s, ctx);
      }
    }
    const cur = ctx.currentItem();
    if (!s.runStopped && cur && cur.running && !s.askVisible) {
      html += `<div class="a-live-tail">${dot('running', 'breath')}<span>正在执行与生成回复 · 实时读取 bridge.db（演示数据）</span></div>`;
    }
    return html;
  }

  /* ---------------- 输入区、队列与上下文仪表 ---------------- */

  function renderUsageRing(s, ctx) {
    const u = ctx.usage();
    const r = 18.4;
    const c = 2 * Math.PI * r;
    const dash = (u.pctNum / 100) * c;
    return `<button type="button" class="a-ring-btn a-ring-44" data-action="toggle-usage" data-level="${u.level}" title="上下文占用 ${u.pctText}（点击查看详情）" aria-label="上下文占用 ${u.pctText}">
      <svg width="44" height="44" viewBox="0 0 44 44" aria-hidden="true">
        <circle class="a-ring-bg" cx="22" cy="22" r="${r}" fill="none" stroke-width="3.2"/>
        <circle class="a-ring-val" cx="22" cy="22" r="${r}" fill="none" stroke-width="3.2" stroke-linecap="round" stroke-dasharray="${dash.toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 22 22)"/>
      </svg>
      <span class="a-ring-center">${Math.round(u.pctNum)}</span>
    </button>`;
  }

  function expandBtn(ctx) {
    return `<button type="button" class="a-inline-expand" data-action="toggle-fullscreen-input" title="全屏输入" aria-label="全屏输入">${ctx.icon('expand', 13)}</button>`;
  }

  function renderDesktopComposerPops(s, ctx) {
    if (s.device !== 'mobile' && s.paramPop) {
      const field = s.paramPop;
      const meta = ctx.PARAM_META[field] || {label: field};
      const opts = ctx.PARAM_OPTIONS[field] || [];
      return `<div class="a-param-pop" role="menu" aria-label="选择${ctx.esc(meta.label)}">
        <div class="a-pop-cap">选择${ctx.esc(meta.label)}</div>
        ${opts.map((opt) => {
          const on = s.params[field] === opt.value;
          return `<button type="button" class="a-pop-opt${on ? ' is-on' : ''}" data-action="pick-param" data-field="${ctx.esc(field)}" data-value="${ctx.esc(opt.value)}">
            <span class="a-pop-opt-copy"><span class="a-pop-opt-l">${ctx.esc(opt.label)}</span>${opt.hint ? `<span class="a-pop-opt-h">${ctx.esc(opt.hint)}</span>` : ''}</span>
            ${on ? ctx.icon('check', 14) : ''}
          </button>`;
        }).join('')}
      </div>`;
    }
    if (s.device !== 'mobile' && s.usageOpen) {
      const u = ctx.usage();
      return `<div class="a-usage-pop">
        <div class="a-pop-cap">上下文占用</div>
        <div class="a-up-big-row"><span class="a-up-big">${ctx.esc(u.pctText)}</span><span class="a-up-frac">最近输入 ${ctx.esc(u.used)} / 窗口 ${ctx.esc(u.limit)}</span></div>
        <div class="a-thin-track"><div class="a-thin-fill" style="width:${Math.min(100, u.pctNum)}%"></div></div>
        <div class="a-up-kv"><span>上下文窗口</span><div class="a-up-ctx-btns">${['200K', '1M'].map((c) => `<button type="button" class="a-seg-mini${s.params.context === c ? ' is-on' : ''}" data-action="pick-param" data-field="context" data-value="${c}">${c}</button>`).join('')}</div></div>
        <div class="a-up-kv"><span>推理 / Fast</span><strong>${ctx.esc(ctx.paramLabel('effort'))} · ${s.params.fast === 'on' ? '开' : '关'}</strong></div>
        <div class="a-up-hint">${ctx.esc(u.hint)}</div>
      </div>`;
    }
    return '';
  }

  function renderQueue(s, ctx) {
    if (!s.queue || !s.queue.length) return '';
    if (s.device === 'mobile' && s.askVisible && !s.askMin) return '';
    const bar = `<button type="button" class="a-queue-bar" data-action="toggle-queue">
      <span class="a-queue-tag">排队</span>
      <span class="a-queue-count">${s.queue.length} 条待发</span>
      <span class="a-queue-prev">${ctx.esc(s.queue[0].text)}</span>
      ${ctx.icon(s.queueOpen ? 'chevron-down' : 'chevron-up', 13)}
    </button>`;
    const panel = s.queueOpen ? `<div class="a-queue-panel">
      ${s.queue.map((q, i) => `<div class="a-queue-row">
        <span class="a-queue-idx">${pad2(i + 1)}</span>
        <span class="a-queue-txt" title="${ctx.esc(q.text)}">${ctx.esc(q.text)}</span>
        <div class="a-queue-ops">
          <button type="button" class="a-q-btn" data-action="queue-edit" data-id="${ctx.esc(q.id)}">编辑</button>
          ${i > 0 ? `<button type="button" class="a-q-btn" data-action="queue-top" data-id="${ctx.esc(q.id)}">置顶</button>` : ''}
          <button type="button" class="a-q-btn" data-action="queue-now" data-id="${ctx.esc(q.id)}">即发</button>
          <button type="button" class="a-q-btn a-q-del" data-action="queue-remove" data-id="${ctx.esc(q.id)}" aria-label="移除排队消息">${ctx.icon('close', 13)}</button>
        </div>
      </div>`).join('')}
    </div>` : '';
    return `<div class="a-queue-wrap">${panel}${bar}</div>`;
  }

  function renderComposer(s, ctx) {
    if (s.pane !== 'detail') return '';
    if (s.fullscreenInput) return '';
    if (s.device === 'mobile' && s.askVisible && !s.askMin) return '';

    if (s.composerCollapsed) {
      return `<div class="a-comp-collapsed-wrap"><button type="button" class="a-comp-collapsed" data-action="toggle-composer">
        ${ctx.icon('chevron-up', 14)}<span>展开输入框</span>
        <span class="a-comp-collapsed-hint">${s.draft ? `草稿：${ctx.esc(s.draft.slice(0, 28))}` : '继续批注或下发下一步'}</span>
      </button></div>`;
    }

    const cur = ctx.currentItem();
    const isRunning = Boolean(cur && cur.running && !s.runStopped);
    const hasDraft = Boolean((s.draft || '').trim());
    const roundBtn = isRunning && !hasDraft
      ? `<button type="button" class="a-send-circle is-stop" data-action="stop-run" title="停止当前执行" aria-label="停止当前执行">${ctx.icon('stop', 14)}</button>`
      : `<button type="button" class="a-send-circle" data-action="send" title="${isRunning ? '加入排队消息' : '发送'}" aria-label="发送消息">${ctx.icon('up', 18)}</button>`;

    if (s.device === 'mobile') {
      return `<div class="a-composer a-composer-m">
        <div class="a-c-m-top">
          <button type="button" class="a-c-chain" data-action="toggle-settings" title="打开会话设置">
            <span>${ctx.esc(ctx.paramLabel('mode'))} · ${ctx.esc(shortModel(s, ctx))} · ${ctx.esc(s.params.context)} · ${ctx.esc(ctx.paramLabel('effort'))}</span>
          </button>
        </div>
        <div class="a-m-input-row">
          <div class="a-capsule">
            <button type="button" class="a-cap-at" data-action="mention-toggle" title="引用文件（也可输入 @）" aria-label="引用文件">@</button>
            <textarea class="a-ta a-comp-ta" data-role="composer-input" rows="1" placeholder="输入消息…">${ctx.esc(s.draft)}</textarea>
            ${expandBtn(ctx)}
          </div>
          ${renderUsageRing(s, ctx)}
          ${roundBtn}
        </div>
        <div data-slot="menus-composer"></div>
      </div>`;
    }

    return `<div class="a-composer">
      <div class="a-c-tools">
        <div class="a-c-params">
          ${PARAM_FIELDS.map((f, i) => `${i ? '<span class="a-c-dotsep">·</span>' : ''}<button type="button" class="a-c-param${s.paramPop === f ? ' is-on' : ''}" data-action="param-pop" data-field="${f}"><span class="a-c-pk">${ctx.esc(ctx.PARAM_META[f].label)}</span><span class="a-c-pv">${ctx.esc(ctx.paramLabel(f))}</span></button>`).join('')}
        </div>
        <div class="a-c-side">
          <button type="button" class="a-icon-btn-sm" data-action="toggle-settings" title="会话设置" aria-label="会话设置">${ctx.icon('sliders', 15)}</button>
          <button type="button" class="a-icon-btn-sm" data-action="toggle-composer" title="收起输入框" aria-label="收起输入框">${ctx.icon('chevron-down', 15)}</button>
        </div>
      </div>
      <div class="a-c-text-wrap a-c-line">
        <div class="a-ta-field">
          <textarea class="a-ta a-comp-ta" data-role="composer-input" rows="1" placeholder="输入消息…">${ctx.esc(s.draft)}</textarea>
          ${expandBtn(ctx)}
        </div>
        ${renderUsageRing(s, ctx)}
        ${roundBtn}
      </div>
      <div class="a-c-bottom">
        <div class="a-c-quick">
          <button type="button" class="a-q-tool" data-action="mention-toggle">@ 引用文件</button>
          <button type="button" class="a-q-tool" data-action="slash-toggle">/ 命令与技能</button>
        </div>
        <span class="a-c-kbd">Enter 发送 · Shift+Enter 换行${isRunning && hasDraft ? ' · 当前发送将加入队列' : ''}</span>
      </div>
      ${renderDesktopComposerPops(s, ctx)}
      <div data-slot="menus-composer"></div>
    </div>`;
  }

  /* ---------------- AskQuestion「批注纸签」 ---------------- */

  function renderAskDock(s, ctx) {
    if (!s.askVisible) return '';
    if (s.askMin) {
      return `<div class="a-ask-min-wrap"><button type="button" class="a-ask-min" data-action="ask-min-toggle">
        ${stamp('批注', 'a-stamp-warn')}
        <span class="a-ask-min-t">待回答批注 · 点击展开</span>
        ${ctx.icon('chevron-up', 15)}
      </button></div>`;
    }

    const qs = ctx.ASK_QUESTIONS || [];
    const d = s.askDraft;
    const isMobile = s.device === 'mobile';
    return `<section class="a-ask${isMobile ? ' a-ask-m' : ''}" aria-label="批注纸签">
      ${isMobile ? '<div class="a-grab a-grab-static"></div>' : ''}
      <div class="a-ask-head">
        <div class="a-ask-head-copy">
          <span class="a-ask-title">批注纸签</span>
          <span class="a-ask-sub">向用户提问 · 共 ${qs.length} 题${s.askSubmitted ? ' · 正在下发' : ''}</span>
        </div>
        <button type="button" class="a-ask-min-btn" data-action="ask-min-toggle" title="收起为批注条，方便查看上方代码">${ctx.icon('chevron-down', 14)}<span>收起</span></button>
      </div>
      <div class="a-ask-body">
        ${qs.map((q, qi) => `<div class="a-ask-q">
          <div class="a-ask-q-top">
            <span class="a-ask-q-tag">问题 ${pad2(qi + 1)}</span>
            <span class="a-ask-multi-tag">${q.allowMultiple ? '可多选' : '单选'}</span>
          </div>
          <div class="a-ask-q-text">${ctx.esc(q.prompt)}</div>
          <div class="a-ask-opts">
            ${(q.options || []).map((opt, oi) => {
              const on = (d.sel[q.id] || []).includes(opt.id);
              return `<button type="button" class="a-ask-opt${on ? ' is-on' : ''}" data-action="ask-choose" data-qid="${ctx.esc(q.id)}" data-opt="${ctx.esc(opt.id)}" data-multi="${q.allowMultiple ? '1' : '0'}" aria-pressed="${on ? 'true' : 'false'}" ${s.askSubmitted ? 'disabled' : ''}>
                <span class="a-ask-letter">${LETTERS[oi] || oi + 1}</span>
                <span class="a-ask-opt-copy">
                  <span class="a-ask-opt-label">${ctx.esc(opt.label)}</span>
                  ${opt.desc ? `<span class="a-ask-opt-desc">${ctx.esc(opt.desc)}</span>` : ''}
                </span>
                <span class="a-ask-check">${on ? ctx.icon('check', 15) : ''}</span>
              </button>`;
            }).join('')}
          </div>
          <textarea class="a-ta a-ask-ta" rows="1" data-ask-text="${ctx.esc(q.id)}" placeholder="补充说明（可选），也可直接输入文字回答…" ${s.askSubmitted ? 'disabled' : ''}>${ctx.esc(d.text[q.id] || '')}</textarea>
        </div>`).join('')}
      </div>
      <div class="a-ask-foot">
        <span class="ask-err a-ask-err" style="display:${d.error ? 'block' : 'none'}">${ctx.esc(d.error || '')}</span>
        <div class="a-ask-foot-row">
          <span class="a-ask-foot-note">${s.askSubmitted ? '正在下发回答，会话即将继续…' : '回答将经本机 Cursor Agent Host 下发'}</span>
          <button type="button" class="a-btn a-btn-primary a-ask-submit" data-action="ask-submit" ${s.askSubmitted ? 'disabled' : ''}>${s.askSubmitted ? '已提交' : '提交回答'}</button>
        </div>
      </div>
    </section>`;
  }

  /* ---------------- 弹层通用骨架（桌面 Dialog / 手机 Bottom Sheet） ---------------- */

  function sheetFrame(s, ctx, {title, sub, body, foot, sm, closeAction}) {
    const ca = closeAction || 'close-modal';
    const isMobile = s.device === 'mobile';
    const head = `<div class="a-d-head">
      <div class="a-d-head-copy">
        <div class="a-d-title">${ctx.esc(title)}</div>
        ${sub ? `<div class="a-d-sub">${ctx.esc(sub)}</div>` : ''}
      </div>
      <button type="button" class="a-icon-btn-sm" data-action="${ca}" aria-label="关闭">${ctx.icon('close', 18)}</button>
    </div>`;
    const footHtml = foot ? `<div class="a-d-foot">${foot}</div>` : '';
    if (isMobile) {
      return `<div class="a-overlay a-overlay-bottom">
        <div class="a-mask" data-action="${ca}"></div>
        <section class="a-sheet" role="dialog" aria-modal="true" aria-label="${ctx.esc(title)}">
          <div class="a-grab"></div>
          ${head}
          <div class="a-d-body">${body}</div>
          ${footHtml}
        </section>
      </div>`;
    }
    return `<div class="a-overlay">
      <div class="a-mask" data-action="${ca}"></div>
      <section class="a-dialog${sm ? ' a-dialog-sm' : ''}" role="dialog" aria-modal="true" aria-label="${ctx.esc(title)}">
        ${head}
        <div class="a-d-body">${body}</div>
        ${footHtml}
      </section>
    </div>`;
  }

  function fieldSeg(ctx, field, current, action, extraClass) {
    const opts = ctx.PARAM_OPTIONS[field] || [];
    return `<div class="a-seg${extraClass ? ' ' + extraClass : ''}">${opts.map((o) => `<button type="button" class="a-seg-btn${current === o.value ? ' is-on' : ''}" data-action="${action}" data-field="${ctx.esc(field)}" data-value="${ctx.esc(o.value)}">${ctx.esc(o.label)}</button>`).join('')}</div>`;
  }

  function renderNewSession(s, ctx) {
    const ns = s.ns;
    const body = `
      <div class="a-field">
        <div class="a-field-label"><span>工作区</span><span class="a-field-hint-r">可输入路径或从常用项目选择</span></div>
        <div class="a-ws-box">
          <input type="text" class="a-text-input" data-role="ns-workspace" value="${ctx.esc(ns.workspace)}" placeholder="输入工作区绝对路径" autocomplete="off">
          <button type="button" class="a-ws-arrow" data-action="ns-ws-menu" aria-label="展开工作区候选">${ctx.icon(ns.wsMenu ? 'chevron-up' : 'chevron-down', 15)}</button>
        </div>
        ${ns.wsMenu ? `<div class="a-ws-list">${ctx.WORKSPACES.map((w) => `<button type="button" class="a-ws-item${ns.workspace === w.path ? ' is-on' : ''}" data-action="ns-ws-pick" data-value="${ctx.esc(w.path)}"><strong>${ctx.esc(w.label)}</strong><span>${ctx.esc(w.path)}</span></button>`).join('')}</div>` : ''}
      </div>
      <div class="a-field">
        <div class="a-field-label"><span>运行模式</span></div>
        <div class="a-mode-list">${ctx.MODES.map((m) => {
          const on = ns.mode === m.id;
          return `<button type="button" class="a-mode-row${on ? ' is-on' : ''}" data-action="ns-param" data-field="mode" data-value="${m.id}">
            <span class="a-mode-copy"><strong>${ctx.esc(m.label)}</strong><span>${ctx.esc(m.hint)}</span></span>
            <span class="a-mode-check">${on ? ctx.icon('check', 15) : ''}</span>
          </button>`;
        }).join('')}</div>
      </div>
      <div class="a-field">
        <div class="a-field-label"><span>模型</span></div>
        ${fieldSeg(ctx, 'model', ns.model, 'ns-param', 'a-seg-model')}
      </div>
      <div class="a-field-stack">
        <div class="a-field">
          <div class="a-field-label"><span>上下文</span></div>
          ${fieldSeg(ctx, 'context', ns.context, 'ns-param')}
        </div>
        <div class="a-field">
          <div class="a-field-label"><span>推理深度</span></div>
          ${fieldSeg(ctx, 'effort', ns.effort, 'ns-param', 'a-seg-wrap')}
        </div>
        <div class="a-field">
          <div class="a-field-label"><span>Fast</span></div>
          ${fieldSeg(ctx, 'fast', ns.fast, 'ns-param')}
        </div>
      </div>
      <div class="a-field">
        <div class="a-field-label">
          <span>提示词</span>
          <button type="button" class="a-text-link a-fs-link" data-action="ns-fullscreen">${ctx.icon('expand', 12)}<span>全屏编辑</span></button>
        </div>
        <div class="a-prompt-rel">
          <textarea class="a-ta a-ns-ta" data-role="ns-prompt" rows="3" placeholder="输入提示词；输入 / 选择模式与技能，@ 引用工作区文件">${ctx.esc(ns.prompt)}</textarea>
          <div data-slot="menus-ns"></div>
        </div>
        <div class="a-field-note">支持 / 切换模式与调用技能、@ 引用工作区文件；文件访问受工作区边界约束。</div>
      </div>`;
    const foot = `<span class="a-foot-note">经本机 Cursor Agent Host 发起</span><div class="a-foot-btns"><button type="button" class="a-btn a-btn-paper" data-action="close-modal">取消</button><button type="button" class="a-btn a-btn-primary" data-action="ns-submit">开始会话</button></div>`;
    return sheetFrame(s, ctx, {title: '新建会话', sub: '选一卷新的执行册，装订到你的书室', body, foot});
  }

  function renderSettings(s, ctx) {
    const u = ctx.usage();
    const body = `
      <div class="a-field">
        <div class="a-field-label"><span>运行模式</span></div>
        <div class="a-mode-list a-mode-list-compact">${ctx.MODES.map((m) => {
          const on = s.params.mode === m.id;
          return `<button type="button" class="a-mode-row${on ? ' is-on' : ''}" data-action="set-param" data-field="mode" data-value="${m.id}">
            <span class="a-mode-copy"><strong>${ctx.esc(m.label)}</strong><span>${ctx.esc(m.hint)}</span></span>
            <span class="a-mode-check">${on ? ctx.icon('check', 15) : ''}</span>
          </button>`;
        }).join('')}</div>
      </div>
      <div class="a-field">
        <div class="a-field-label"><span>模型</span></div>
        ${fieldSeg(ctx, 'model', s.params.model, 'set-param', 'a-seg-model')}
      </div>
      <div class="a-field">
        <div class="a-field-label"><span>上下文窗口</span><span class="a-field-hint-r">当前 ${ctx.esc(s.params.context)}</span></div>
        ${fieldSeg(ctx, 'context', s.params.context, 'set-param')}
      </div>
      <div class="a-field">
        <div class="a-field-label"><span>推理深度</span></div>
        ${fieldSeg(ctx, 'effort', s.params.effort, 'set-param', 'a-seg-wrap')}
      </div>
      <div class="a-field">
        <div class="a-field-label"><span>Fast 模式</span><span class="a-field-hint-r">更快响应，适合明确的小步修改</span></div>
        ${fieldSeg(ctx, 'fast', s.params.fast, 'set-param')}
      </div>
      <div class="a-field a-usage-field">
        <div class="a-field-label"><span>当前上下文占用</span><strong class="a-accent-text">${ctx.esc(u.pctText)}</strong></div>
        <div class="a-thin-track"><div class="a-thin-fill" style="width:${Math.min(100, u.pctNum)}%"></div></div>
        <div class="a-field-note">最近请求输入 ${ctx.esc(u.used)} / 上下文窗口 ${ctx.esc(u.limit)} · ${ctx.esc(u.hint)}</div>
      </div>
      <div class="a-beta-box">
        <div class="a-beta-box-title">Beta 与隐私说明</div>
        <p>${ctx.esc(ctx.BETA_NOTE)}</p>
        <p>${ctx.esc(ctx.BETA_NOTE_2)}</p>
        <p>${ctx.esc(ctx.BETA_NOTE_3)}</p>
      </div>`;
    const foot = `<span class="a-foot-note">参数调整即时生效</span><div class="a-foot-btns a-foot-btns-full"><button type="button" class="a-btn a-btn-primary" data-action="toggle-settings">完成</button></div>`;
    return sheetFrame(s, ctx, {title: '会话设置', sub: `${ctx.paramLabel('mode')} · ${ctx.paramLabel('model')} · 偏好多端同步`, body, foot, sm: true});
  }

  function renderGroupModal(s, ctx) {
    const body = `
      <div class="a-field">
        <div class="a-field-label"><span>项目组名称</span></div>
        <input type="text" class="a-text-input" data-role="group-name" placeholder="例如：核心项目 / 工具链" value="${ctx.esc(s.groupName)}">
      </div>
      <div class="a-field">
        <div class="a-field-label"><span>归入项目</span><span class="a-field-hint-r">可多选</span></div>
        <div class="a-pick-list">${ctx.data.projects.map((p) => {
          const on = Boolean(s.groupPicked[p.path]);
          return `<button type="button" class="a-pick-row${on ? ' is-on' : ''}" data-action="toggle-group-proj" data-ws="${ctx.esc(p.path)}">
            <span class="a-pick-box">${on ? ctx.icon('check', 13) : ''}</span>
            <span class="a-pick-copy"><strong>${ctx.esc(p.name)}</strong><span>${ctx.esc(p.path)}</span></span>
          </button>`;
        }).join('')}</div>
      </div>`;
    const foot = `<div class="a-foot-btns a-foot-btns-full"><button type="button" class="a-btn a-btn-paper" data-action="close-modal">取消</button><button type="button" class="a-btn a-btn-primary" data-action="submit-group">创建项目组</button></div>`;
    return sheetFrame(s, ctx, {title: '新建项目组', sub: '把相关项目放到同一层书架上', body, foot, sm: true});
  }

  function renderConfirm(s, ctx) {
    const sess = ctx.data.sessions.find((x) => x.id === s.confirmId);
    const title = sess ? sess.title : '该会话';
    const running = Boolean(sess && sess.running && !(sess.id === 's-main' && s.runStopped));
    const body = `
      <p class="a-confirm-lead">确定从书室移除会话「<strong>${ctx.esc(title)}</strong>」吗？</p>
      <p class="a-confirm-desc">${running ? '该会话正在运行中。请先进入会话停止执行后再删除，避免轨迹中断。' : '删除后将清理这条会话的本地记录与展示索引，操作不可撤销。'}</p>`;
    const foot = `<div class="a-foot-btns a-foot-btns-full"><button type="button" class="a-btn a-btn-paper" data-action="close-modal">取消</button><button type="button" class="a-btn a-btn-danger" data-action="do-delete" ${running ? 'disabled' : ''}>确认删除</button></div>`;
    return sheetFrame(s, ctx, {title: '删除会话', body, foot, sm: true});
  }

  /* ---------------- 查看器、全屏输入、代理目录 ---------------- */

  function renderViewer(s, ctx) {
    const v = ctx.viewerData();
    if (!v) return '';
    const isMobile = s.device === 'mobile';
    let bodyInner = '';
    if (v.isTerminal) {
      bodyInner = `<div class="a-viewer-body is-term" data-viewer-body>${v.bodyHtml}</div>`;
    } else if (v.tab === 'diff' || v.tab === 'code' || v.tab === 'preview') {
      if (v.tab === 'preview') {
        bodyInner = `<div class="a-viewer-body is-md" data-viewer-body><div class="a-md-doc">${v.bodyHtml}</div></div>`;
      } else {
        bodyInner = `<div class="a-viewer-body is-code" data-viewer-body><div class="a-viewer-pad">${v.bodyHtml}</div></div>`;
      }
    } else {
      bodyInner = `<div class="a-viewer-body is-md" data-viewer-body><div class="a-md-doc">${v.bodyHtml}</div></div>`;
    }
    const tabsHtml = v.tabs && v.tabs.length
      ? `<div class="a-v-tabs" role="tablist">${v.tabs.map((t) => `<button type="button" class="a-v-tab${v.tab === t.id ? ' is-on' : ''}" data-action="viewer-tab" data-tab="${ctx.esc(t.id)}" role="tab" aria-selected="${v.tab === t.id ? 'true' : 'false'}">${ctx.esc(t.label)}</button>`).join('')}</div>`
      : '';
    return `<div class="a-viewer" role="dialog" aria-modal="true" aria-label="文件查看器">
      <header class="a-v-head${isMobile ? ' a-v-head-m' : ''}">
        <div class="a-v-head-row">
          ${isMobile
            ? `<button type="button" class="a-icon-hit" data-action="close-viewer" aria-label="返回">${ctx.icon('back', 20)}</button>`
            : ''}
          <span class="a-stamp">${ctx.esc(v.badge)}</span>
          <div class="a-v-titles">
            <div class="a-v-title">${ctx.esc(v.title)}</div>
            <div class="a-v-meta">${v.path ? `${ctx.esc(v.path)} · ` : ''}${ctx.esc(v.meta)}</div>
          </div>
          ${!isMobile ? tabsHtml : ''}
          <button type="button" class="a-v-close" data-action="close-viewer" title="关闭（Esc）" aria-label="关闭查看器">${ctx.icon('close', 18)}</button>
        </div>
        ${isMobile ? tabsHtml : ''}
      </header>
      ${bodyInner}
      <footer class="a-viewer-foot">
        <span class="a-v-foot-main">${ctx.esc(v.foot || v.meta)}</span>
        <span class="a-v-foot-sub">${isMobile ? '仅限工作区内文件' : 'Esc 关闭 · 仅限当前工作区内文件 · 1.5MB 截断保护'}</span>
      </footer>
    </div>`;
  }

  function renderFullInput(s, ctx, isNs) {
    const taProps = isNs
      ? 'data-role="ns-prompt"'
      : 'data-role="composer-input" data-fullscreen="1"';
    const closeAct = isNs ? 'ns-fullscreen' : 'close-fullscreen-input';
    return `<div class="a-full-input" role="dialog" aria-modal="true" aria-label="${isNs ? '全屏编辑提示词' : '全屏输入'}">
      <header class="a-fi-head">
        <div class="a-fi-head-copy">
          <div class="a-fi-title">${isNs ? '全屏编辑提示词' : '全屏批注'}</div>
          <div class="a-fi-sub">${isNs ? ctx.esc(s.ns.workspace) : `${ctx.esc(ctx.paramLabel('mode'))} · ${ctx.esc(ctx.paramLabel('model'))}`}</div>
        </div>
        <button type="button" class="a-icon-btn-sm" data-action="${closeAct}" aria-label="退出全屏">${ctx.icon('close', 20)}</button>
      </header>
      <div class="a-full-body">
        <textarea class="a-ta a-full-ta" ${taProps} placeholder="输入内容；/ 选择命令与技能，@ 引用文件">${ctx.esc(isNs ? s.ns.prompt : s.draft)}</textarea>
        <div data-slot="${isNs ? 'menus-ns' : 'menus-composer'}"></div>
      </div>
      <footer class="a-fi-foot">
        <span class="a-fi-hint">${s.device === 'mobile' ? '支持 / 命令与 @ 文件引用' : 'Ctrl/⌘ + Enter 发送 · Esc 退出'}</span>
        <button type="button" class="a-btn a-btn-primary a-fi-done" data-action="${isNs ? 'ns-fullscreen' : 'send'}">${isNs ? '完成编辑' : '发送'}</button>
      </footer>
    </div>`;
  }

  function rosterBody(s, ctx) {
    const main = ctx.mainConv();
    const subs = ctx.subagentsOfMain().slice().sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0));
    const mainOn = !ctx.isSubView();
    return `<div class="a-roster">
      <button type="button" class="a-roster-row${mainOn ? ' is-on' : ''}" data-action="open-session" data-id="${ctx.esc(main.id)}">
        <span class="a-roster-idx a-roster-main-idx">主</span>
        <span class="a-roster-copy">
          <span class="a-roster-title">${ctx.esc(main.title)}</span>
          <span class="a-roster-meta">主会话 · 统筹规划与结果汇总</span>
        </span>
        <span class="a-roster-right">${mainOn ? ctx.icon('check', 17) : dot(main.running && !s.runStopped ? 'running' : 'done')}</span>
      </button>
      <div class="a-roster-sec"><span>子代理分册</span><span>${subs.filter((x) => x.running && !s.runStopped).length} 运行中 / 共 ${subs.length} 册</span></div>
      ${subs.length ? subs.map((sub, i) => {
        const on = sub.id === s.currentConvId;
        const running = sub.running && !s.runStopped;
        return `<button type="button" class="a-roster-row${on ? ' is-on' : ''}" data-action="open-session" data-id="${ctx.esc(sub.id)}">
          <span class="a-roster-idx">${pad2(i + 1)}</span>
          <span class="a-roster-copy">
            <span class="a-roster-title">${ctx.esc(sub.title)}</span>
            <span class="a-roster-meta">${running ? '运行中' : '已完成'} · 耗时 ${ctx.esc(sub.duration || '—')}</span>
          </span>
          <span class="a-roster-right">${on ? ctx.icon('check', 17) : dot(running ? 'running' : 'done')}</span>
        </button>`;
      }).join('') : '<div class="a-empty-mini">当前主会话尚无子代理分册</div>'}
    </div>`;
  }

  function renderAgentsOverlay(s, ctx) {
    if (!s.agentsOpen) return '';
    return sheetFrame(s, ctx, {
      title: '代理目录',
      sub: '主会话与各子代理分册一览（当前项已勾选）',
      body: rosterBody(s, ctx),
      sm: true
    });
  }

  /* ---------------- 移动端参数与用量底部弹层 ---------------- */

  function renderMobileFloatSheets(s, ctx) {
    if (s.device !== 'mobile') return '';
    if (s.paramPop) {
      const field = s.paramPop;
      const meta = ctx.PARAM_META[field] || {label: field};
      const opts = ctx.PARAM_OPTIONS[field] || [];
      const body = `<div class="a-mpick-list">${opts.map((opt) => {
        const on = s.params[field] === opt.value;
        return `<button type="button" class="a-mpick-row${on ? ' is-on' : ''}" data-action="pick-param" data-field="${ctx.esc(field)}" data-value="${ctx.esc(opt.value)}">
          <span class="a-mpick-copy"><strong>${ctx.esc(opt.label)}</strong>${opt.hint ? `<span>${ctx.esc(opt.hint)}</span>` : ''}</span>
          ${on ? ctx.icon('check', 17) : ''}
        </button>`;
      }).join('')}</div>`;
      return `<div class="a-overlay a-overlay-bottom a-overlay-sheet">
        <div class="a-mask" data-action="close-menus"></div>
        <section class="a-sheet a-sheet-sm" role="dialog" aria-modal="true">
          <div class="a-grab"></div>
          <div class="a-d-head">
            <div class="a-d-head-copy"><div class="a-d-title">选择${ctx.esc(meta.label)}</div></div>
            <button type="button" class="a-icon-btn-sm" data-action="close-menus" aria-label="关闭">${ctx.icon('close', 18)}</button>
          </div>
          <div class="a-d-body a-d-body-sheet-tail">${body}</div>
        </section>
      </div>`;
    }
    if (s.usageOpen) {
      const u = ctx.usage();
      const body = `<div class="a-mu-box">
        <div class="a-mu-hero"><span class="a-mu-big">${ctx.esc(u.pctText)}</span><div class="a-mu-kv"><span>最近请求输入 <strong>${ctx.esc(u.used)}</strong></span><span>上下文窗口 <strong>${ctx.esc(u.limit)}</strong></span></div></div>
        <div class="a-thin-track"><div class="a-thin-fill" style="width:${Math.min(100, u.pctNum)}%"></div></div>
        <div class="a-mu-switch"><span>切换上下文窗口</span><div class="a-up-ctx-btns">${['200K', '1M'].map((c) => `<button type="button" class="a-seg-mini${s.params.context === c ? ' is-on' : ''}" data-action="pick-param" data-field="context" data-value="${c}">${c}</button>`).join('')}</div></div>
        <div class="a-field-note">${ctx.esc(u.hint)}</div>
      </div>`;
      const foot = `<div class="a-foot-btns a-foot-btns-full"><button type="button" class="a-btn a-btn-paper" data-action="close-menus">关闭</button><button type="button" class="a-btn a-btn-primary" data-action="toggle-settings">会话设置</button></div>`;
      return `<div class="a-overlay a-overlay-bottom a-overlay-sheet">
        <div class="a-mask" data-action="close-menus"></div>
        <section class="a-sheet a-sheet-sm" role="dialog" aria-modal="true">
          <div class="a-grab"></div>
          <div class="a-d-head"><div class="a-d-head-copy"><div class="a-d-title">上下文占用</div></div><button type="button" class="a-icon-btn-sm" data-action="close-menus" aria-label="关闭">${ctx.icon('close', 18)}</button></div>
          <div class="a-d-body">${body}</div>
          <div class="a-d-foot">${foot}</div>
        </section>
      </div>`;
    }
    return '';
  }

  function renderOverlays(s, ctx) {
    let html = '';
    if (s.viewer) html += renderViewer(s, ctx);
    if (s.settingsOpen) html += renderSettings(s, ctx);
    if (s.groupModal) html += renderGroupModal(s, ctx);
    if (s.confirmId) html += renderConfirm(s, ctx);
    if (s.nsFullscreen) html += renderFullInput(s, ctx, true);
    else if (s.newSessionOpen) html += renderNewSession(s, ctx);
    if (s.fullscreenInput) html += renderFullInput(s, ctx, false);
    if (s.agentsOpen) html += renderAgentsOverlay(s, ctx);
    html += renderMobileFloatSheets(s, ctx);
    return html;
  }

  function renderJumps(s, ctx) {
    if (s.pane !== 'detail') return '';
    const showLatest = !(s.askVisible && !s.askMin);
    return `<div class="a-jumps">
      <button type="button" class="a-jump-btn" data-action="jump-top" title="回到顶部" aria-label="回到顶部">${ctx.icon('up', 15)}</button>
      ${showLatest ? `<button type="button" class="a-jump-btn" data-action="jump-latest" title="回到最新" aria-label="回到最新">${ctx.icon('down', 15)}</button>` : ''}
    </div>`;
  }

  /* ---------------- 组装入口 ---------------- */

  function renderDesktopApp(s, ctx) {
    const side = s.sidebarOpen ? `<aside class="a-side" aria-label="目录书签侧栏">
      <div class="a-side-top">
        <div class="a-search-paper a-side-search">
          ${ctx.icon('search', 14)}
          <input type="text" class="a-search-input" data-role="search" placeholder="搜索会话或项目…" value="${ctx.esc(s.search)}">
        </div>
        <div class="a-side-cta">
          <button type="button" class="a-btn a-btn-primary a-side-new" data-action="new-session">${ctx.icon('plus', 15)}<span>新建会话</span></button>
          <button type="button" class="a-btn a-btn-paper a-side-grp" data-action="open-group-modal">项目组</button>
        </div>
        <div class="a-side-filters">
          ${FILTERS.map(([v, label]) => `<button type="button" class="a-s-filter${s.statusFilter === v ? ' is-on' : ''}" data-action="set-filter" data-value="${v}">${label}</button>`).join('')}
        </div>
      </div>
      <div class="a-side-scroll" data-scroll><div data-slot="session-list">${renderSessionList(s, ctx)}</div></div>
      <div class="a-side-foot">
        <button type="button" class="a-mini-link" data-action="toggle-follow"><span class="a-follow-dot${s.followActive ? ' is-on' : ''}"></span>${s.followActive ? '跟随活跃' : '跟随已停'}</button>
        <button type="button" class="a-mini-link" data-action="collapse-all">${s.allCollapsed ? '全部展开' : '全部收起'}</button>
      </div>
    </aside>` : '';

    const mainBody = s.pane === 'list'
      ? renderOverview(s, ctx)
      : `<div class="a-stream-wrap">
          <div class="a-reader" data-scroll data-main-scroll><div class="a-page">${renderArchiveCard(s, ctx)}${renderTocStrip(s, ctx)}${renderFlow(s, ctx)}</div></div>
          ${renderJumps(s, ctx)}
        </div>
        ${s.pane === 'detail' ? `<div class="a-dock">${s.askVisible && !s.askMin ? '' : renderQueue(s, ctx)}${renderAskDock(s, ctx)}${renderComposer(s, ctx)}</div>` : ''}`;

    const clickAway = (s.paramPop || s.usageOpen) ? '<div class="a-click-away" data-action="close-menus"></div>' : '';

    return `<div class="a-desk-root">
      ${renderDesktopMasthead(s, ctx)}
      <div class="a-body">
        <section class="a-main">${renderCrumbBar(s, ctx)}${mainBody}</section>
        ${side}
      </div>
      <footer class="a-beta-colophon">
        <span>${ctx.esc(ctx.BETA_NOTE)}</span>
        <span>${ctx.esc(ctx.BETA_NOTE_2)}</span>
        <span>${ctx.esc(ctx.BETA_NOTE_3)}</span>
      </footer>
    </div>${clickAway}`;
  }

  function renderMobileApp(s, ctx) {
    if (s.pane === 'list') return renderMobileListPage(s, ctx);
    const askExpanded = s.askVisible && !s.askMin;
    return `<div class="a-m-detail">
      ${renderMobileDetailTop(s, ctx)}
      ${renderMobileSummary(s, ctx)}
      <div class="a-stream-wrap">
        <div class="a-reader a-m-reader" data-scroll data-main-scroll><div class="a-m-flow-pad">${renderFlow(s, ctx)}</div></div>
        ${renderJumps(s, ctx)}
      </div>
      <div class="a-m-bottom">
        ${renderAskDock(s, ctx)}
        ${askExpanded ? '' : renderQueue(s, ctx) + renderComposer(s, ctx)}
      </div>
    </div>`;
  }

  function renderApp(s, ctx) {
    const rootHtml = s.device === 'mobile' ? renderMobileApp(s, ctx) : renderDesktopApp(s, ctx);
    return `${rootHtml}${renderOverlays(s, ctx)}`;
  }

  window.THEME_CFG = {
    meta: {
      name: '方案 A · 暖纸书室',
      tagline: 'Editorial Paper —— 像一本装订精良的执行日志，安静、温润、适合阅读',
      desc: '暖米纸画布承托奶油纸卡与内凹纸槽，陶土赭点缀书签与批注，衬线标题与章节细线组织长文阅读。桌面为通栏刊头 + 312px 书签目录叠 + 居中 820px 书页阅读流；手机端以批注纸签、可展开档案签与底部目录 Sheet 收敛交互，弹层统一为带安全区的 Bottom Sheet。',
      swatches: [
        {label: '暖米纸画布', light: '#F4EFE6', dark: '#1D1916'},
        {label: '奶油纸卡', light: '#FCF9F3', dark: '#28231E'},
        {label: '内凹纸槽', light: '#EFE8DC', dark: '#211D18'},
        {label: '陶土赭主色', light: '#B54E2B', dark: '#E58B62'},
        {label: '终端暖墨底', light: '#211C18', dark: '#171310'},
        {label: '正文墨色', light: '#28241E', dark: '#EDE6DA'}
      ],
      highlights: [
        '通栏刊头 + 目录书签叠 + 居中 820px 阅读流：会话概览是衬线档案卡，子代理切换收敛为文字「目录签」与底部代理目录 Sheet，不再堆叠悬浮白条。',
        '章节式叙事：Serif「第 N 轮」细线小标、右上角折角便签纸卡承载用户消息、助手正文直接排版在纸面；工具附录按 toolType 用扩展名小纸章标识，代码与 diff 进内凹纸槽，Shell 进暖墨终端槽。',
        'Task 子代理做成「插页卡」：常显「查看子代理 →」直达子会话，详情折叠展开提示词与结果；搜索结果用「路径……:行号」目录引线样式，点击直达行号锚点。',
        '手机会话书签卡支持左滑露出 68px「钉住 / 删除」大按钮与 44px 热区「⋯」菜单；一级页底部为书封式操作栏而非五格 Tab Bar。',
        'AskQuestion「批注纸签」最大高度 46% 视口高、正文独立滚动、衬线 A/B/C 大纸签选项与固定提交栏，可一键最小化为 46px「待回答批注」纸签条，彻底消除底部遮挡叠罗汉。',
        'Ask 展开时移动端专注作答、其余底部组件自动让位；所有弹层（设置、新建、项目组、参数选择、删除确认、代理目录）在手机端统一为 22px 上圆角抓手 Bottom Sheet，并保留完整三行 Beta 说明。'
      ],
      tokens: [
        ['--a-bg / --a-card', '#F4EFE6 / #FCF9F3（暗色 #1D1916 / #28231E）'],
        ['--a-well 内凹纸槽', '#EFE8DC + inset 暖阴影（暗色 #211D18）'],
        ['--a-accent / --a-accent-text', '#B54E2B / #9E3E1F（暗色统一暖杏 #E58B62）'],
        ['--a-font-serif', 'Songti SC, Iowan Old Style, Noto Serif SC, Georgia'],
        ['纸卡分层阴影', '0 1px 2px 4%, 0 10px 26px -14px 12%（暗色仅色阶）'],
        ['触控与尺寸', '侧栏 312px · 阅读流 820px · 会话卡 ≥58px · 发送/返回 ≥44px']
      ]
    },
    renderApp,
    renderSessionList
  };
})();
