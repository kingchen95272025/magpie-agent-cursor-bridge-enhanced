import fs from 'node:fs';

// Log tailing and redaction live here so the control API and the diagnostics
// bundle share one implementation. Logs are local, but they can contain
// gateway keys and Authorization headers copied from failed requests, so every
// byte that leaves the panel passes through redact().
const MAX_LINES = 2000;
const DEFAULT_BYTES = 512 * 1024;
const MAX_BYTES = 2 * 1024 * 1024;

export function tailFile(file, {lines = 200, maxBytes = DEFAULT_BYTES} = {}) {
  const cap = Math.min(MAX_LINES, Math.max(1, Number(lines) || 200));
  const limit = Math.min(MAX_BYTES, Math.max(4096, Number(maxBytes) || DEFAULT_BYTES));
  let info;
  try {
    info = fs.statSync(file);
  } catch {
    return {exists: false, text: '', lines: 0, size: 0, updated: null, truncated: false};
  }
  if (!info.isFile()) {
    return {exists: false, text: '', lines: 0, size: 0, updated: null, truncated: false};
  }
  const start = Math.max(0, info.size - limit);
  const length = info.size - start;
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(file, 'r');
  try {
    if (length) fs.readSync(fd, buffer, 0, length, start);
  } finally {
    fs.closeSync(fd);
  }
  let text = buffer.toString('utf8');
  // A tail that starts mid-line would show a partial record; drop it.
  if (start > 0) {
    const newline = text.indexOf('\n');
    text = newline >= 0 ? text.slice(newline + 1) : '';
  }
  const all = text.split(/\r?\n/);
  if (all.length && all[all.length - 1] === '') all.pop();
  const selected = all.slice(-cap);
  return {
    exists: true,
    text: selected.join('\n'),
    lines: selected.length,
    size: info.size,
    updated: info.mtime.toISOString(),
    truncated: start > 0 || all.length > cap
  };
}

const SECRET_SEGMENTS = new Set(['key', 'apikey', 'token', 'accesstoken', 'secret', 'password']);

// A name is secret when its *last* separator/camelCase segment is a secret
// word: `apiKey`, `x-api-key` and `gateway_key` match, while `monkey`,
// `hockey`, `apiBaseUrl` and `token_count` stay intact. The old whole-word
// alternation only matched these at the end of a name too, so prefixed keys
// gain coverage without redacting ordinary identifiers.
function secretName(name) {
  const parts = String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  return parts.length > 0 && SECRET_SEGMENTS.has(parts[parts.length - 1].toLowerCase());
}

function redactOnce(text, depth) {
  return String(text ?? '')
    .replace(/(authorization\s*:\s*bearer\s+)[^\s"',}]+/gi, '$1[redacted]')
    // Tolerate the quoted spellings a JSON request dump produces:
    // `"Authorization": "Basic ..."`.
    .replace(/(authorization["']?\s*:\s*["']?\s*basic\s+)[^\s"',}]+/gi, '$1[redacted]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/=-]{8,}/gi, '$1[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-[redacted]')
    // JSON keys can carry prefixes (`x-api-key`, `gateway_key`, `access_token`);
    // match any quoted key and let the segment check decide. The separator is
    // preserved so a pretty-printed log keeps its spacing.
    .replace(/"([A-Za-z0-9_.-]+)"(\s*:\s*)"[^"]*"/g, (match, key, separator) => (
      secretName(key) ? `"${key}"${separator}"[redacted]"` : match
    ))
    // Unquoted assignments (`gateway_key=...`, `x-auth-token: ...`) get the
    // same segment check instead of the old whole-word alternation. A quoted
    // value (`x-api-key: "..."`) is accepted as well. A non-secret key can
    // still wrap a secret in its value (`https://h/v1?token=...`), so the
    // remainder is scanned again instead of being skipped with the match.
    .replace(/\b([A-Za-z][A-Za-z0-9_.-]*)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s"',}]+)/g, (match, key) => {
      if (secretName(key)) return `${key}=[redacted]`;
      if (depth >= 4 || match.length <= key.length) return match;
      return key + redactOnce(match.slice(key.length), depth + 1);
    });
}

export function redact(text) {
  return redactOnce(text, 0);
}

// Summarises the session / request / tool-call identifiers already present in
// the (redacted) engine log tail, so a diagnostics bundle can be read per run
// without scrolling log lines. Only identifiers, actions and outcomes are
// copied; request bodies and message contents are never included.
const ASSOCIATION_FIELDS = new Set([
  'request_id', 'run_id', 'conversation_id', 'model_id', 'action', 'outcome',
  'completion_tool_call_id', 'tool_call_id', 'call_id', 'exec_id', 'agent_id', 'timeout_ms',
  'active_request_id', 'user_message_id', 'injection_id', 'expected_run_id', 'event_id',
  'pending_tool_calls', 'resume_with_pending_tools', 'trailing_user_message', 'continue_tail',
  'provider_call_index', 'interrupted_resolutions', 'resolution_tool_call_ids',
  'resolved_by_client', 'using_store_head', 'resolved', 'stored_records',
  'origin_run_id', 'origin_conversation_id', 'origin_run_status', 'origin_cursor_request_id',
  'origin_created_at_ms', 'verdict', 'reason', 'stale', 'duplicate', 'valid',
  'progress_only', 'unknown_origin', 'executable', 'only_duplicate', 'batch_size',
  'frames', 'has_parent_request_id', 'has_parent_tool_call_id', 'has_root_parent_request_id',
  'simulated_messages', 'pending_depth', 'active_request_id', 'elapsed_ms'
]);

function parseFields(line) {
  const fields = {};
  const pattern = /\b([a-z][a-z0-9_]*)=("([^"]*)"|[^\s,}]+)/g;
  let match;
  while ((match = pattern.exec(line))) {
    const key = match[1];
    if (!ASSOCIATION_FIELDS.has(key) || key in fields) continue;
    const value = match[3] !== undefined ? match[3] : match[2];
    if (value && value !== '""' && value !== 'None') fields[key] = value;
  }
  return fields;
}

function pushUnique(list, value, limit) {
  if (!value || list.includes(value)) return;
  list.push(value);
  if (list.length > limit) list.shift();
}

export function extractAssociations(text, {limit = 40} = {}) {
  const requests = new Map();
  const toolCalls = new Map();
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!/request_id=|run_id=|conversation_id=|tool_call_id=|call_id=|exec_id=/.test(line)) continue;
    const stamp = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/.exec(line)?.[1] || null;
    const fields = parseFields(line);
    const runRequestId = fields.run_id ? fields.run_id.split(':')[0] : null;
    const requestId = fields.request_id || runRequestId || null;
    const conversationId = fields.conversation_id || null;
    const modelId = fields.model_id || null;
    const isRoute = /routing .* to (BYOK provider|Cursor upstream)/.test(line);
    const isTimeout = /no append registered a route before the wait timeout/.test(line);
    const isAppend = /bidi append received|agent run stream message received/.test(line);
    const isClassified = /classified Cursor RunRequest action/.test(line);
    const isCancelReceived = /cancel action received|RunRequest carries runtime action/.test(line);
    const isCancelForwarded = /forwarding conversation action to active run transport/.test(line);
    const isCancelApplied = /cancelling active run on cancel action/.test(line);
    const isCancelDropped = /cancel action dropped: no conversation binding/.test(line);
    const isModelContext = /model context prepared/.test(line);
    const isEnded = /Run ended /.test(line);
    const isPendingSettled = /pending tool call settled as interrupted/.test(line);
    const isReplaySkipped = /skipping replay of pending tool round/.test(line);
    const isReplayAllowed = /replaying pending tool round from conversation state/.test(line);
    const isResumeTimedOut = /resumed tool round timed out/.test(line);
    const isToolWait = /tool round still waiting for client tool results/.test(line);
    const isInjectionRejected = /context injection rejected/.test(line);
    const isInjectionRetargeted = /retargeting context injection/.test(line);
    const isUserMessageDropped = /user message action dropped/.test(line);
    const isNewGeneration = /starting new generation for (queued|forwarded|background)/.test(line);
    const isQueuedGeneration = /starting next generation for queued runtime messages/.test(line);
    const isCompletionVerdict = /background completion item verdict/.test(line);
    const isCompletionEvaluated = /background completion evaluated/.test(line);
    const isStaleCompletionConsumed =
      /background completion consumed without execution|background completion run consumed without execution|stale background completion skipped without execution|background completion wake skipped without execution|background completion consumed; finishing stream without execution/.test(line);
    const isGenerationInvalidated = /generation invalidated for background completions/.test(line);
    const isStreamOpened = /agent run stream opened/.test(line);
    const isStreamClosed = /agent run stream closed/.test(line);
    const toolCallId = fields.tool_call_id || fields.call_id || fields.exec_id || fields.completion_tool_call_id || null;
    let request = null;
    if (requestId) {
      request = requests.get(requestId);
      if (!request) {
        request = {
          requestId,
          conversationId: null,
          modelId: null,
          route: null,
          actions: [],
          toolCallIds: [],
          outcome: null,
          routeTimeouts: 0,
          pendingToolCalls: null,
          resumedPendingTools: false,
          injectionIds: [],
          cancelReceived: 0,
          cancelForwardedTo: null,
          cancelApplied: false,
          cancelDropped: false,
          modelContexts: 0,
          trailingUserMessage: null,
          continueTail: null,
          interruptedResolutions: 0,
          resolutionToolCallIds: [],
          pendingSettled: 0,
          clientResolvedTools: 0,
          replaySkipped: false,
          replayAllowed: false,
          resumeTimedOut: false,
          toolWaitLogs: 0,
          injectionRejected: 0,
          injectionsRetargeted: 0,
          userMessagesDropped: 0,
          newGenerations: 0,
          queuedGenerations: 0,
          completionsEvaluated: 0,
          completionVerdicts: 0,
          staleCompletionsConsumed: 0,
          generationsInvalidated: 0,
          streamsOpened: 0,
          streamsClosed: 0,
          usingStoreHead: false,
          firstSeen: stamp,
          lastSeen: stamp
        };
      }
      if (conversationId) request.conversationId = conversationId;
      if (modelId) request.modelId = modelId;
      if (isRoute) request.route = /BYOK provider/.test(line) ? 'local_byok' : 'cursor_official';
      if ((isAppend || isClassified) && fields.action && fields.action !== 'none') pushUnique(request.actions, fields.action, 8);
      if (fields.pending_tool_calls !== undefined && /^\d+$/.test(fields.pending_tool_calls)) {
        request.pendingToolCalls = Number(fields.pending_tool_calls);
      }
      if (fields.resume_with_pending_tools === 'true') request.resumedPendingTools = true;
      if (fields.interrupted_resolutions !== undefined && /^\d+$/.test(fields.interrupted_resolutions)) {
        request.interruptedResolutions = Math.max(request.interruptedResolutions, Number(fields.interrupted_resolutions));
      }
      if (fields.resolution_tool_call_ids) {
        for (const id of fields.resolution_tool_call_ids.split(',')) pushUnique(request.resolutionToolCallIds, id, 16);
      }
      if (fields.injection_id) pushUnique(request.injectionIds, fields.injection_id, 8);
      if (isCancelReceived) request.cancelReceived += 1;
      if (isCancelForwarded && fields.active_request_id) request.cancelForwardedTo = fields.active_request_id;
      if (isCancelApplied) request.cancelApplied = true;
      if (isCancelDropped) request.cancelDropped = true;
      if (isModelContext) {
        request.modelContexts += 1;
        if (fields.trailing_user_message) request.trailingUserMessage = fields.trailing_user_message === 'true';
        if (fields.continue_tail) request.continueTail = fields.continue_tail === 'true';
      }
      if (isPendingSettled) {
        request.pendingSettled += 1;
        if (fields.resolved_by_client === 'true') request.clientResolvedTools += 1;
      }
      if (isReplaySkipped) {
        request.replaySkipped = true;
        if (fields.using_store_head === 'true') request.usingStoreHead = true;
      }
      if (isReplayAllowed) request.replayAllowed = true;
      if (isResumeTimedOut) request.resumeTimedOut = true;
      if (isToolWait) request.toolWaitLogs += 1;
      if (isInjectionRejected) request.injectionRejected += 1;
      if (isInjectionRetargeted) request.injectionsRetargeted += 1;
      if (isUserMessageDropped) request.userMessagesDropped += 1;
      if (isNewGeneration) request.newGenerations += 1;
      if (isQueuedGeneration) request.queuedGenerations += 1;
      if (isCompletionVerdict) request.completionVerdicts += 1;
      if (isCompletionEvaluated) request.completionsEvaluated += 1;
      if (isStaleCompletionConsumed) request.staleCompletionsConsumed += 1;
      if (isGenerationInvalidated) request.generationsInvalidated += 1;
      if (isStreamOpened) request.streamsOpened += 1;
      if (isStreamClosed) request.streamsClosed += 1;
      if (isEnded && fields.outcome) request.outcome = fields.outcome;
      if (isTimeout) request.routeTimeouts += 1;
      if (toolCallId) pushUnique(request.toolCallIds, toolCallId, 16);
      if (stamp) {
        if (!request.firstSeen) request.firstSeen = stamp;
        request.lastSeen = stamp;
      }
      // Keep the map ordered by most recent activity.
      requests.delete(requestId);
      requests.set(requestId, request);
    }
    if (toolCallId) {
      const toolCall = toolCalls.get(toolCallId) || {
        toolCallId,
        requestId: requestId || null,
        conversationId: conversationId || null,
        agentId: fields.agent_id || null,
        lastSeen: stamp
      };
      if (!toolCall.requestId && requestId) toolCall.requestId = requestId;
      if (!toolCall.conversationId && conversationId) toolCall.conversationId = conversationId;
      if (!toolCall.agentId && fields.agent_id) toolCall.agentId = fields.agent_id;
      if (stamp) toolCall.lastSeen = stamp;
      toolCalls.delete(toolCallId);
      toolCalls.set(toolCallId, toolCall);
    }
  }
  const requestList = [...requests.values()];
  const toolCallList = [...toolCalls.values()];
  return {
    requests: requestList.slice(-limit),
    toolCalls: toolCallList.slice(-limit),
    truncated: requestList.length > limit || toolCallList.length > limit
  };
}

// Leftovers that keep Cursor broken after the bridge stops or the Magpie
// plugin is removed (issue #52): a Cursor http.proxy still pointing at a dead
// local proxy, a stale agent-env file, Windows shortcuts left on the bridge
// launcher, or a settings journal that was never restored.
export function diagnoseInjection({
  connected = false,
  cursorProxy = null,
  journalExists = false,
  agentEnvExists = false,
  launchEntryInstalled = false,
  agentHostDaemon = null
} = {}) {
  const hints = [];
  const proxy = typeof cursorProxy === 'string' ? cursorProxy : '';
  const loopbackProxy = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+(?:\/|$)/i.test(proxy);
  if (!connected && loopbackProxy) {
    hints.push({
      id: 'stale-cursor-proxy',
      label: 'Cursor 代理设置残留',
      hint: `Cursor 的 settings.json 仍指向本地代理 ${proxy}，但桥接未连接。请完全退出 Cursor，在控制台点「停止」或「强制重置」还原代理设置，再重新打开 Cursor。`
    });
  }
  if (!connected && agentEnvExists) {
    hints.push({
      id: 'stale-agent-env',
      label: '代理环境文件残留',
      hint: '桥接未连接，但 agent-env / agent-env.cmd 仍存在，Cursor / grok-agents 启动时可能注入已失效的 HTTPS_PROXY。请在控制台点「停止」或「强制重置」，或删除该文件后完全退出并重新打开 Cursor。'
    });
  }
  if (!connected && launchEntryInstalled) {
    hints.push({
      id: 'stale-windows-launch',
      label: 'Windows 启动入口未恢复',
      hint: '桥接未连接，但 Windows 开始菜单快捷方式仍指向桥接启动器（grok-build-launch.vbs）。在控制台「Cursor CLI 接管」点「恢复 Windows 官方入口」或运行 setup.command uninstall；若快捷方式被占用，请完全退出 Cursor 后重试。'
    });
  }
  if (!connected && journalExists) {
    hints.push({
      id: 'pending-proxy-journal',
      label: '存在未还原的代理记录',
      hint: '检测到 settings-journal.json，说明上次连接写入的 Cursor 代理设置尚未还原（后台未运行或被强杀）。请在控制台点「强制重置」以还原 Cursor 代理并重新启动后台。'
    });
  }
  // Cursor 3.34+ caches its model list in the grok-agents daemon and reads
  // the proxy from its own process environment; a daemon spawned while the
  // bridge was connected keeps showing the Magpie list after the plugin is
  // removed (issue #52).
  const daemonCount = Number(agentHostDaemon?.count) || 0;
  if (!connected && daemonCount > 0) {
    const pids = Array.isArray(agentHostDaemon?.pids) && agentHostDaemon.pids.length
      ? `（PID ${agentHostDaemon.pids.join(', ')}）`
      : '';
    hints.push({
      id: 'stale-agent-daemon',
      label: 'Cursor Agent Host 守护进程仍在运行',
      hint: agentHostDaemon?.usesBridgeProxy
        ? `桥接未连接，但 grok-agents 守护进程仍在用桥接代理 ${agentHostDaemon.proxy || ''} 运行${pids}，会继续显示缓存里的 Magpie 模型列表并让官方模型请求失败。请完全退出 Cursor（等待数秒让守护进程退出）后重新打开。`
        : `桥接未连接，但 grok-agents 守护进程仍在运行${pids}。若 Cursor 仍显示 Magpie 模型列表或官方模型不可用，请完全退出 Cursor（等待数秒）后重新打开。`
    });
  }
  return hints;
}

const HINTS = [
  {
    id: 'catalog-upstream',
    pattern: /Cursor catalog upstream (timed out|unavailable)|Cursor catalog merge failed/i,
    label: '官方模型目录上游不可达',
    hint: '开启「显示 Grok Build 官方模型」时需要先请求 Cursor 官方目录；上游慢或不可达（网络/系统代理未覆盖 api2.cursor.sh）会先卡住模型目录。升级到含目录请求超时的版本后会自动使用缓存/本地目录兜底；若持续出现，请检查本机网络或系统代理。'
  },
  {
    id: 'certificate',
    pattern: /requires an already trusted CA|unknown certificate|certificate verify failed|certutil/i,
    label: '证书信任',
    hint: '桥接证书尚未受信任。重新运行 setup.command；Windows 在控制台点「启动」并确认一次管理员授权。'
  },
  {
    id: 'port',
    pattern: /EADDRINUSE|address already in use/i,
    label: '端口占用',
    hint: '代理端口或控制端口被其他进程占用。关闭重复的桥接实例，或在 Magpie 面板修改控制端口。'
  },
  {
    id: 'gateway',
    pattern: /Magpie gateway unavailable|ECONNREFUSED|HTTP 401|unauthorized|invalid api key/i,
    label: 'Magpie 网关',
    hint: 'Magpie 网关不可达或鉴权失败。确认 Magpie 正在运行，并在 Agents 页面重新连接模型。'
  },
  {
    id: 'model-selection',
    pattern: /selected model missing from catalogue/i,
    label: '选中模型已不在目录',
    hint: 'Magpie 目录中已没有当前选中的模型（可能已下架或改名）；桥接已忽略该选择并继续运行，其他模型与官方模型仍可用。请到 Magpie → Agents 重新选择模型后重连。'
  },
  {
    id: 'protocol',
    pattern: /not part of the captured protocol|BidiAppend contains no AgentClientMessage|failed to decode|decode error/i,
    label: '协议不匹配',
    hint: 'Grok Build 私有协议与当前桥接不匹配。升级到最新桥接；若刚升级 Grok Build，先回退 Grok Build 或等待适配。'
  },
  {
    id: 'stalled',
    pattern: /connection stalled|stalled/i,
    label: '连接停滞',
    hint: '下行长时间没有数据。检查 engine.log 中是否有上行解码或网关错误，必要时重启后台。'
  },
  {
    id: 'route-timeout',
    pattern: /no append registered a route before the wait timeout/i,
    label: '路由等待超时',
    hint: '旧窗口或旧会话续接的请求在引擎重启后已不存在，引擎等待 20 秒后返回结束帧（not_found）。客户端会结束该轮，重新发送即可；若反复出现，查看时间线中桥接/引擎是否频繁重启。'
  },
  {
    id: 'cancel-unbound',
    pattern: /cancel action dropped: no conversation binding/i,
    label: '取消未归属',
    hint: '收到 Stop/取消动作但所在流没有会话绑定（新流且 request id 无历史别名），引擎没有猜测目标并已丢弃。请把该时间线日志附到 issue #47，以确认客户端 Stop 的目标 request id。'
  },
  {
    id: 'unsupported-action',
    pattern: /unsupported Cursor RunRequest action/i,
    label: '未支持的 RunRequest 动作',
    hint: '客户端在 RunRequest 中携带了桥接不支持的 ConversationAction 变体；引擎已返回明确错误且不会重放旧工具轮。请升级桥接并把日志中的动作名反馈到 issue。'
  },
  {
    id: 'injection-rejected',
    pattern: /context injection rejected/i,
    label: '追问注入被拒绝',
    hint: '引擎收到流内追问（InjectContextAction），但其 expected_run_id 与当前会话的活跃 run 不匹配（或该会话没有活跃 run）。被拒绝的 injection_id 不会占用去重名额，客户端可用同一 id 重试；请把该行与同 request 的 agent run stream message received、retargeting context injection 日志反馈到 issue。'
  },
  {
    id: 'user-message-dropped',
    pattern: /user message action dropped/i,
    label: '用户消息被丢弃',
    hint: '引擎收到独立的 UserMessageAction，但所在流没有活跃 run、也没有可重放的会话请求模板。请把同一时段的 agent run stream message received、forwarding conversation action、starting new generation 日志反馈到 issue。'
  },
  {
    id: 'resume-settled',
    pattern: /skipping replay of pending tool round|pending tool call settled as interrupted|resumed tool round timed out/i,
    label: '旧工具轮已按中断结清',
    hint: '引擎跳过了对已派发过的有副作用工具调用的重放，把未完成调用结清为 interrupted 结果并继续模型循环；恢复的工具轮在等待上限（默认 120 秒）后会自动结清。若前台仍无输出，请附同 request 的 model context prepared 与 Run ended 日志。'
  },
  {
    id: 'tool-wait',
    pattern: /tool round still waiting for client tool results/i,
    label: '工具轮等待客户端',
    hint: '工具轮仍在等待客户端返回结果（可能卡在审批或客户端未执行）。查看同 request 的 dispatching tool round、auto review manual approval request dispatched 与客户端日志；恢复的工具轮超时后会自动结清。'
  },
  {
    id: 'stale-completion',
    pattern: /background completion consumed without execution|background completion run consumed without execution|stale background completion skipped without execution|background completion wake skipped without execution|background completion consumed; finishing stream without execution/i,
    label: '失效代后台完成已消费',
    hint: '来自已取消或被新 generation 取代的旧代后台任务完成通知已被消费并让客户端出队，未触发模型或工具调用，流以空回合正常结束。若前台仍未继续，请附同 request 的 background completion item verdict、generation invalidated 与 agent run stream opened/closed 日志。'
  },
  {
    id: 'engine-schema-newer',
    pattern: /Migration\(VersionMissing\(\d+\)\)|previously applied but is missing in the resolved migrations/i,
    label: '数据库已被更新版本引擎迁移',
    hint: 'bridge.db 已由更新版本的引擎迁移，当前旧引擎拒绝启动（数据库无法降级）。请升级到最新版插件后点「重启」；仍失败时在控制台「强制重置」（会先备份数据），或恢复 data/bridge.db 的备份。'
  },
  {
    id: 'timeout',
    pattern: /startup timed out|timed out/i,
    label: '启动超时',
    hint: '原生引擎未在 30 秒内就绪。查看 engine.log 的证书、端口与模型配置错误。'
  },
  {
    id: 'proxy',
    pattern: /Cursor proxy settings changed externally|代理设置由其他程序/i,
    label: '代理被改动',
    hint: 'Grok Build 的 http.proxy 被其他程序修改。关闭冲突的代理工具，并在 Magpie 中断开后重新连接。'
  }
];

export function classify(text) {
  const source = String(text ?? '');
  return HINTS.filter((rule) => rule.pattern.test(source)).map(({id, label, hint}) => ({id, label, hint}));
}
