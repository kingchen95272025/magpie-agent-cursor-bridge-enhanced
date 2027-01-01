import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {atomic} from './settings.js';
import {normalizeRemoteSsh, DEFAULT_REMOTE_PORT} from './remote-ssh.js';
import {AI_ASSIST_INSTRUCTIONS_LIMIT} from './ai-assist.js';

// User-editable bridge parameters. They live beside the other runtime state so
// the supervisor (bridge.js) and the control panel read the same file. Every
// read tolerates a missing or malformed file and falls back to the defaults;
// only an explicit write from the control panel is validated strictly.
export const defaults = Object.freeze({
  runMode: 'default',
  subagentMode: 'async',
  // Orca writes its own cursor override; the panel only records the intent
  // here and the supervisor keeps the file in sync (Orca rewrites it on exit).
  orcaTakeover: 'on',
  // Grok CLI takeover is a durable intent too: the supervisor re-injects the
  // model block on every reconnect, so switching it off must survive a restart.
  grokTakeover: 'on',
  // Off keeps the picker bridge-only (Cursor's own catalogue is never polled).
  // On merges the Cursor catalogue with the Magpie models: official models stay
  // selectable and bill to the Cursor plan, Magpie models keep the MAGPIE badge.
  // The engine chooses the catalogue mode at startup, so changing this restarts
  // the engine (conversations are not interrupted by the catalogue refresh).
  showOfficialModels: false,
  // Request protocol compatibility for Grok Build (old and new versions):
  // `auto` leaves Cursor's own cursor.general.disableHttp2 / disableHttp1SSE
  // settings alone and lets Grok Build use its default (HTTP/2 on 3.34.19);
  // the explicit modes pin those two keys (HTTP/1.1 is the explicit fallback;
  // HTTP/1.0 maps to the poll transport; HTTP/2 pins h2). Both Grok Build
  // layouts read the same keys (3.34+ maps them to the grok-agents daemon
  // --http-compatibility flag). Changing it restarts the engine.
  httpProtocol: 'auto',
  refreshSeconds: 15,
  gatewayGraceSeconds: 60,
  logLimitMB: 4,
  // Capacity budgets (issue #62 batch 4): logs other than engine.log
  // (supervisor*.log, execution-service.log) rotate at logsMaxMB; diagnostics
  // exports keep the newest diagnosticsKeep files and diagnosticsMaxMB bytes;
  // bridge.db + WAL are pruned (traces first, then the oldest sessions) once
  // their used bytes exceed databaseSoftLimitMB (0 disables that budget).
  logsMaxMB: 4,
  diagnosticsKeep: 20,
  diagnosticsMaxMB: 50,
  databaseSoftLimitMB: 4096,
  // Automatic retention runs in the supervisor without stopping the engine.
  // 0 disables a scope; sessions stay off by default because deleting history
  // is destructive, while call traces are diagnostics with a short useful life.
  tracesRetentionDays: 7,
  sessionsRetentionDays: 0,
  // Model id -> display name. Only the name handed to Cursor changes; ids keep
  // driving routing and billing.
  modelNames: Object.freeze({}),
  // Preferred menu order. Ids not listed keep their catalogue order after the
  // listed ones, so adding a model in Magpie never hides it.
  modelOrder: Object.freeze([]),
  // Model ids hidden from the Cursor menu. The selected model is always kept
  // so the engine never loses the id it is currently routing.
  modelHidden: Object.freeze([]),
  // Model id -> request format (chat / responses / anthropic). An absent or
  // empty entry means "keep the bridge default", so a distributed plugin never
  // changes its behaviour until the user explicitly picks a format per model.
  modelEndpoints: Object.freeze({}),
  // Model id -> default Context / Effort / Fast preset for that model's default
  // variant. Absent fields keep the engine's computed default. Saved beside the
  // other settings so plugin/engine updates and bridge restarts keep the user's
  // choice instead of regenerating the catalogue defaults.
  modelPresets: Object.freeze({}),
  // Agent Review (bugbot) model source. `official` keeps the Cursor upstream
  // and its billing; `magpie` runs the review loop locally on the named Magpie
  // model. The native engine reads this at startup, so changing it restarts it.
  // `budget` caps how much review context the engine sends to the model;
  // `instructions` is a custom review prompt (empty keeps the engine default).
  agentReview: Object.freeze({mode: 'official', model: '', budget: 'standard', instructions: ''}),
  // Auto-Review (Run Mode "Auto-Review") classifier source. `official` uses
  // Cursor's own ClassifyAgentAutoReview service with the user's subscription
  // and fails closed to manual approval when it cannot be reached; `magpie`
  // classifies locally with the named Magpie model. The timeouts bound one
  // classifier call, `retryOnce` retries a transient classifier failure once
  // (only the classify RPC, never the tool call) and the opt-in `backup` lets
  // the named Magpie model review when the official classifier ends without a
  // verdict. The engine reads this at startup, so changing it restarts it.
  autoReview: Object.freeze({
    mode: 'official',
    model: '',
    officialTimeoutSeconds: 15,
    magpieTimeoutSeconds: 15,
    retryOnce: true,
    backup: Object.freeze({enabled: false, model: ''}),
    plainApprovalOnFailure: false
  }),
  // Remote control AI assist: custom prompts for the composer's 优化提示词
  // button and the source-control commit-message generator. Empty keeps the
  // built-in defaults (adapted from yetone/alma) so future default updates
  // propagate without touching users who never customized them.
  aiAssist: Object.freeze({promptOptimize: '', commitMessage: ''}),
  // Independent Agents Window Remote-SSH hosts. Disabled by default; hosts
  // are opted in from the console. The supervisor runs an `ssh -N -R` tunnel
  // per host and writes a guarded proxy/CA block into the remote bash login
  // profile so the remote agent host routes model calls back to the local
  // bridge. The remote port defaults to 18672 and can be changed in the panel.
  remoteSsh: Object.freeze({hosts: Object.freeze([]), port: DEFAULT_REMOTE_PORT}),
  // Display name for this machine. Empty falls back to os.hostname(); the
  // console header, browser tab title, tunnel change emails and the remote
  // execution page all use it, so multiple computers stay distinguishable
  // (each computer keeps its own bridge-settings.json).
  hostLabel: '',
  // Standalone 执行过程（实时） service: the page runs on its own loopback
  // port (control/execution-server.js), not inside the console. The console
  // button opens the saved remote link when set (reserved for a future remote
  // access/control endpoint), otherwise http://127.0.0.1:<executionPort>/.
  executionPort: 3590,
  executionRemoteUrl: '',
  // Durable intent for the standalone execution service: the bridge
  // supervisor starts and keeps execution-server.js alive while `on`, and
  // stops it when `off` or when the bridge itself stops.
  executionService: 'off',
  // Remote-control access control (multi-key). `executionAccessRequired` is
  // the master switch. Adding the first key turns it on; while required=true
  // even an empty or fully disabled list rejects every /api/* request
  // (fail-closed). Keys are stored in plaintext (0600 file) so the console can
  // copy links and QR codes; redactSettingsForLog() strips them from logs.
  // `executionDefaultKeyId` picks the key embedded in console links/QR (empty
  // or disabled falls back to the first enabled key).
  executionAccessRequired: false,
  executionAccessKeys: Object.freeze([]),
  executionDefaultKeyId: '',
  // Bridge-supervised Cloudflare tunnel (lib/execution-tunnel.js):
  // `executionTunnel` is the durable intent and provider selects the shape:
  // quick (random trycloudflare.com URL) / named-token (fixed domain, token
  // via TUNNEL_TOKEN_FILE) / named-config (fixed domain, local config.yml).
  // The named-tunnel token is NOT stored here: it lives in a 0600 file beside
  // the settings (see docs/remote-control-design.md).
  executionTunnel: 'off',
  executionTunnelProvider: 'quick',
  executionTunnelHostname: '',
  executionTunnelConfigPath: '',
  executionTunnelBinary: '',
  // Remote HTML preview tunnel (lib/html-preview-tunnel.js): a second fixed
  // Cloudflare named tunnel that publishes the HTML preview service (a
  // loopback static server inside the execution service) so the remote
  // control page can open a workspace HTML file in the phone's system
  // browser. `htmlPreviewTunnel` is the durable intent; the tunnel token is
  // NOT stored here: it lives in a 0600 file beside the settings
  // (html-preview-tunnel.token), mirroring the execution tunnel's token.
  htmlPreviewTunnel: 'off',
  htmlPreviewTunnelName: '',
  htmlPreviewHostname: '',
  htmlPreviewPort: 3591,
  // Quick-tunnel URL change notification by email (lib/mail-notify.js): the
  // bridge supervisor sends a message whenever the random trycloudflare.com
  // address changes (and on first activation). The SMTP auth code is NOT
  // stored here: it lives in a 0600 file beside the settings, mirroring the
  // named-tunnel token. `executionNotifySmtpUser` is both the login and the
  // sender; an empty `executionNotifyEmailTo` sends to that same mailbox.
  executionNotifyEmail: 'off',
  executionNotifyEmailTo: '',
  executionNotifySmtpHost: '',
  executionNotifySmtpPort: 465,
  executionNotifySmtpUser: ''
});

export const EXECUTION_REMOTE_URL_LIMIT = 500;
export const EXECUTION_ACCESS_KEY_MAX = 20;
export const EXECUTION_ACCESS_NAME_LIMIT = 40;
export const EXECUTION_ACCESS_KEY_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
export const EXECUTION_ACCESS_KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
// Per-key login mode for the execution service:
//   key       connection key only (the default; unchanged behaviour)
//   totp      TOTP only — the key only identifies the device (#k= in links),
//             a 6-digit code from the authenticator app is required
//   key+totp  both factors: key plus a 6-digit code
// The totp modes require a confirmed binding (lib/execution-totp.js); the
// settings layer only validates the enum, the console API checks the binding.
export const EXECUTION_AUTH_MODES = Object.freeze(['key', 'totp', 'key+totp']);
export const EXECUTION_TUNNEL_PROVIDERS = Object.freeze(['quick', 'named-token', 'named-config']);
export const EXECUTION_TUNNEL_PATH_LIMIT = 500;
export const EXECUTION_TUNNEL_HOSTNAME_LIMIT = 253;
export const HTML_PREVIEW_DEFAULT_PORT = 3591;
export const HTML_PREVIEW_TUNNEL_NAME_LIMIT = 64;
export const HOST_LABEL_LIMIT = 60;

// Optional custom machine name: single-line text, trimmed, no control chars.
export function validHostLabel(value) {
  const label = typeof value === 'string' ? value.trim() : '';
  if (!label || label.length > HOST_LABEL_LIMIT) return '';
  if (/[\u0000-\u001f\u007f]/.test(label)) return '';
  return label;
}

// What the console header, emails and the execution page display:
// custom label when set, otherwise the OS hostname. `system` always carries
// the OS hostname so notifications can show both when they differ.
export function hostIdentity(settings = {}, systemHostname = os.hostname()) {
  const system = String(systemHostname || '').trim();
  const custom = validHostLabel(settings?.hostLabel);
  return {name: custom || system, system, custom: custom !== ''};
}

export const MODEL_NAME_LIMIT = 80;
export const MODEL_NAME_MAX_ENTRIES = 200;

// Per-model request formats the engine can map onto. Values are sent verbatim
// into effective.json and interpreted by the native catalogue().
export const modelEndpointModes = Object.freeze({
  chat: 'OpenAI（chat-completions）',
  responses: 'Responses',
  anthropic: 'Anthropic'
});

// Context/Effort options the engine offers for every bridge model. Numeric
// Context presets are only supported while they equal the model's declared
// window; other values fall back to the default with a hint in the console.
export const modelPresetContexts = Object.freeze(['200k', '356k', '500k', '800k', '1m']);
export const modelPresetEfforts = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const PRESET_CONTEXT_TOKENS = Object.freeze({'200k': 200000, '356k': 356000, '500k': 500000, '800k': 800000, '1m': 1000000});
const PRESET_EFFORT_LABELS = Object.freeze({low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max'});
export {PRESET_EFFORT_LABELS};

// Standard Context values offered by the engine for every model; mirrors
// `context_options()` in the native catalogue (standard values + the declared
// window's numeric value).
export function supportedPresetContexts(declaredTokens) {
  const values = [...modelPresetContexts];
  const tokens = Number(declaredTokens);
  if (Number.isFinite(tokens) && tokens > 0 && !Object.values(PRESET_CONTEXT_TOKENS).includes(tokens)) {
    values.push(String(tokens));
  }
  return values;
}

export function presetSupported(preset, declaredTokens) {
  if (!preset || typeof preset !== 'object') return {context: true, effort: true};
  const context = typeof preset.context === 'string' ? preset.context : '';
  const effort = typeof preset.effort === 'string' ? preset.effort : '';
  return {
    context: !context || supportedPresetContexts(declaredTokens).includes(context),
    effort: !effort || modelPresetEfforts.includes(effort)
  };
}

// Run modes are intentionally a closed set: the native engine switches its
// storage strategy from this value, so an unknown mode must never fall through
// to a half-configured state.
export const modes = Object.freeze({
  default: '默认模式',
  lite: '轻量模式'
});

// HTTP protocol compatibility. `auto` keeps Grok Build's own settings and
// follows its default protocol (HTTP/2 on 3.34+); the explicit values map onto
// the two Cursor settings keys read by both old (extension host) and new
// (grok-agents daemon) Agent Hosts. HTTP/1.1 is the explicit fallback.
export const httpProtocols = Object.freeze({
  auto: '自动（跟随 Grok Build 默认，不改写设置）',
  'http1.1': 'HTTP/1.1（SSE，兜底）',
  'http1.0': 'HTTP/1.0（轮询）',
  http2: 'HTTP/2'
});

// Subagent modes decide how Task calls reach the client. `async` keeps the
// model's own run_in_background intent and lets the bridge wake the parent when
// the subagent finishes; `sync` forces run_in_background=false so the parent
// turn waits for an inline result.
export const subagentModes = Object.freeze({
  async: '异步后台（默认）',
  sync: '同步阻塞'
});

// Orca takeover is a durable preference rather than a one-shot action: the
// supervisor re-applies it after Orca rewrites orca-data.json on exit. `off`
// only stops the bridge's fallback override; the official cursor-agent entry
// stays independently managed by its own switch.
export const takeoverModes = Object.freeze({
  on: '开启（自动维持）',
  off: '关闭'
});

// Agent Review model source. `official` keeps the Cursor upstream; `magpie`
// runs the review loop in the engine with the selected Magpie model.
export const agentReviewModes = Object.freeze({
  official: 'Cursor 官方模型',
  magpie: 'Magpie 模型'
});

// Input context ceiling for a local review. The engine still lowers it to fit
// the selected model's window.
export const agentReviewBudgets = Object.freeze({
  economy: '省（约 50K token）',
  standard: '标准（约 100K token）',
  deep: '深入（约 200K token）'
});

// Auto-Review classifier source. `official` calls Cursor's official classifier
// with the user's Cursor account (subscription); `magpie` classifies with the
// selected Magpie model locally.
export const autoReviewModes = Object.freeze({
  official: 'Cursor 官方分类器',
  magpie: 'Magpie 模型'
});

// The engine keeps the built-in prompt at 32K; the panel is stricter so the
// textarea stays responsive.
export const AGENT_REVIEW_INSTRUCTIONS_LIMIT = 16000;

export function normalizeAgentReview(input, strict = false) {
  const out = {
    mode: defaults.agentReview.mode,
    model: '',
    budget: defaults.agentReview.budget,
    instructions: ''
  };
  const mode = input?.mode;
  if (mode !== undefined && mode !== null && mode !== '') {
    if (Object.hasOwn(agentReviewModes, mode)) out.mode = mode;
    else if (strict) throw new Error(`Agent Review 模型来源需为 ${Object.keys(agentReviewModes).join(' 或 ')}`);
  }
  if (typeof input?.instructions === 'string') {
    if (input.instructions.length > AGENT_REVIEW_INSTRUCTIONS_LIMIT) {
      if (strict) throw new Error(`Agent Review 提示词不能超过 ${AGENT_REVIEW_INSTRUCTIONS_LIMIT} 个字符`);
    } else {
      out.instructions = input.instructions;
    }
  } else if (input?.instructions !== undefined && input?.instructions !== null && strict) {
    throw new Error('Agent Review 提示词需为文本');
  }
  if (typeof input?.budget === 'string' && input.budget.trim() !== '') {
    const budget = input.budget.trim();
    if (Object.hasOwn(agentReviewBudgets, budget)) out.budget = budget;
    else if (strict) throw new Error(`Agent Review 上下文预算需为 ${Object.keys(agentReviewBudgets).join(' 或 ')}`);
  } else if (input?.budget !== undefined && input?.budget !== null && strict) {
    throw new Error('Agent Review 上下文预算需为文本');
  }
  if (typeof input?.model === 'string') {
    const model = input.model.trim();
    if (model.length > MODEL_NAME_LIMIT) {
      if (strict) throw new Error(`Agent Review 模型 ID 不能超过 ${MODEL_NAME_LIMIT} 个字符`);
    } else {
      out.model = model;
    }
  } else if (input?.model !== undefined && input?.model !== null && strict) {
    throw new Error('Agent Review 模型 ID 需为文本');
  }
  // A Magpie review without a model could never run; the panel rejects it and
  // a corrupted file falls back to the official path instead of hanging.
  if (out.mode === 'magpie' && !out.model) {
    if (strict) throw new Error('选择 Magpie 模型作为 Agent Review 来源时必须指定模型');
    out.mode = 'official';
  }
  return out;
}

// Custom prompts for the remote control page's AI helpers (优化提示词 / 生成提交
// 信息). Empty strings mean "keep the built-in default"; each prompt is capped
// at AI_ASSIST_INSTRUCTIONS_LIMIT so the console textarea stays responsive.
export function normalizeAiAssist(input, strict = false) {
  const out = {promptOptimize: '', commitMessage: ''};
  for (const [key, label] of [['promptOptimize', '优化提示词'], ['commitMessage', '提交信息提示词']]) {
    const raw = input?.[key];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== 'string') {
      if (strict) throw new Error(`${label}需为文本`);
      continue;
    }
    if (raw.length > AI_ASSIST_INSTRUCTIONS_LIMIT) {
      if (strict) throw new Error(`${label}不能超过 ${AI_ASSIST_INSTRUCTIONS_LIMIT} 个字符`);
      continue;
    }
    out[key] = raw;
  }
  return out;
}

export const AUTO_REVIEW_TIMEOUT_MIN = 5;
export const AUTO_REVIEW_TIMEOUT_MAX = 120;

function normalizeAutoReviewTimeout(value, fallback, label, strict) {
  if (value === undefined || value === null || value === '') return fallback;
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < AUTO_REVIEW_TIMEOUT_MIN || seconds > AUTO_REVIEW_TIMEOUT_MAX) {
    if (strict) throw new Error(`${label}需为 ${AUTO_REVIEW_TIMEOUT_MIN}–${AUTO_REVIEW_TIMEOUT_MAX} 的整数秒`);
    return fallback;
  }
  return seconds;
}

export function normalizeAutoReview(input, strict = false) {
  const out = {
    mode: defaults.autoReview.mode,
    model: '',
    officialTimeoutSeconds: defaults.autoReview.officialTimeoutSeconds,
    magpieTimeoutSeconds: defaults.autoReview.magpieTimeoutSeconds,
    retryOnce: defaults.autoReview.retryOnce,
    backup: {enabled: defaults.autoReview.backup.enabled, model: defaults.autoReview.backup.model},
    plainApprovalOnFailure: defaults.autoReview.plainApprovalOnFailure
  };
  const mode = input?.mode;
  if (mode !== undefined && mode !== null && mode !== '') {
    if (Object.hasOwn(autoReviewModes, mode)) out.mode = mode;
    else if (strict) throw new Error(`Auto-Review 分类器来源需为 ${Object.keys(autoReviewModes).join(' 或 ')}`);
  }
  if (typeof input?.model === 'string') {
    const model = input.model.trim();
    if (model.length > MODEL_NAME_LIMIT) {
      if (strict) throw new Error(`Auto-Review 分类器模型 ID 不能超过 ${MODEL_NAME_LIMIT} 个字符`);
    } else {
      out.model = model;
    }
  } else if (input?.model !== undefined && input?.model !== null && strict) {
    throw new Error('Auto-Review 分类器模型 ID 需为文本');
  }
  out.officialTimeoutSeconds = normalizeAutoReviewTimeout(
    input?.officialTimeoutSeconds,
    out.officialTimeoutSeconds,
    'Auto-Review 官方分类超时',
    strict
  );
  out.magpieTimeoutSeconds = normalizeAutoReviewTimeout(
    input?.magpieTimeoutSeconds,
    out.magpieTimeoutSeconds,
    'Auto-Review Magpie 分类超时',
    strict
  );
  if (typeof input?.retryOnce === 'boolean') {
    out.retryOnce = input.retryOnce;
  } else if (input?.retryOnce !== undefined && input?.retryOnce !== null && input?.retryOnce !== '') {
    if (strict) throw new Error('Auto-Review 瞬时失败重试需为开关值');
  }
  if (typeof input?.plainApprovalOnFailure === 'boolean') {
    out.plainApprovalOnFailure = input.plainApprovalOnFailure;
  } else if (input?.plainApprovalOnFailure !== undefined && input?.plainApprovalOnFailure !== null && input?.plainApprovalOnFailure !== '') {
    if (strict) throw new Error('Auto-Review 普通手动审批兼容开关需为开关值');
  }
  const backup = input?.backup;
  if (backup !== undefined && backup !== null && backup !== '') {
    if (typeof backup !== 'object' || Array.isArray(backup)) {
      if (strict) throw new Error('Auto-Review 备用审核需为对象');
    } else {
      if (typeof backup.enabled === 'boolean') out.backup.enabled = backup.enabled;
      else if (backup.enabled !== undefined && backup.enabled !== null && backup.enabled !== '') {
        if (strict) throw new Error('Auto-Review 备用审核开关需为开关值');
      }
      if (typeof backup.model === 'string') {
        const model = backup.model.trim();
        if (model.length > MODEL_NAME_LIMIT) {
          if (strict) throw new Error(`Auto-Review 备用审核模型 ID 不能超过 ${MODEL_NAME_LIMIT} 个字符`);
        } else {
          out.backup.model = model;
        }
      } else if (backup.model !== undefined && backup.model !== null && strict) {
        throw new Error('Auto-Review 备用审核模型 ID 需为文本');
      }
    }
  }
  // A backup review without a model could never run; the panel rejects it
  // and a corrupted file falls back to disabling backup instead of failing.
  if (out.backup.enabled && !out.backup.model) {
    if (strict) throw new Error('开启 Auto-Review 备用审核时必须指定备用模型');
    out.backup.enabled = false;
  }
  if (out.mode === 'magpie' && !out.model) {
    if (strict) throw new Error('选择 Magpie 模型作为 Auto-Review 分类器时必须指定模型');
    out.mode = 'official';
  }
  return out;
}

export const rules = Object.freeze({
  refreshSeconds: {min: 5, max: 300, step: 1, label: '模型目录同步间隔（秒）'},
  gatewayGraceSeconds: {min: 10, max: 600, step: 1, label: '网关断线容错（秒）'},
  logLimitMB: {min: 1, max: 64, step: 1, label: '引擎日志上限（MB）'},
  logsMaxMB: {min: 1, max: 64, step: 1, label: '后台/执行服务日志上限（MB）'},
  diagnosticsKeep: {min: 1, max: 200, step: 1, label: '诊断包保留份数'},
  diagnosticsMaxMB: {min: 1, max: 1024, step: 1, label: '诊断包总容量上限（MB）'},
  databaseSoftLimitMB: {min: 0, max: 65536, step: 1, label: '数据库容量软上限（MB，0=关闭）'},
  tracesRetentionDays: {min: 0, max: 3650, step: 1, label: '调用日志保留天数（0=不自动清理）'},
  sessionsRetentionDays: {min: 0, max: 3650, step: 1, label: '历史会话保留天数（0=不自动清理）'},
  executionPort: {min: 1024, max: 65535, step: 1, label: '实时执行端口'},
  executionNotifySmtpPort: {min: 1, max: 65535, step: 1, label: '邮件通知 SMTP 端口'}
});

export function settingsFile(root) {
  return path.join(root, 'bridge-settings.json');
}

// A map shaped like {"group/opus": "Opus 4.5"} is the only accepted form.
// Empty values mean "remove the override", so clearing an input and saving is
// how a user returns that model to Magpie's own name.
function normalizeModelNames(raw, strict) {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    if (strict) throw new Error('模型显示名需为「模型 ID → 名称」的对象');
    return {};
  }
  const out = {};
  let count = 0;
  for (const [rawId, rawName] of Object.entries(raw)) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id) {
      if (strict) throw new Error('模型显示名的模型 ID 不能为空');
      continue;
    }
    if (typeof rawName !== 'string') {
      if (strict) throw new Error(`模型 ${id} 的显示名需为文本`);
      continue;
    }
    const name = rawName.trim();
    if (!name) continue;
    if (name.length > MODEL_NAME_LIMIT) {
      if (strict) throw new Error(`模型 ${id} 的显示名不能超过 ${MODEL_NAME_LIMIT} 个字符`);
      continue;
    }
    if (count >= MODEL_NAME_MAX_ENTRIES) {
      if (strict) throw new Error(`模型显示名最多 ${MODEL_NAME_MAX_ENTRIES} 条`);
      break;
    }
    out[id] = name;
    count += 1;
  }
  return out;
}

function normalizeModelHidden(raw, strict) {
  if (raw === undefined || raw === null || raw === '') return [];
  if (!Array.isArray(raw)) {
    if (strict) throw new Error('隐藏模型需为模型 ID 数组');
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') {
      if (strict) throw new Error('隐藏模型中的模型 ID 需为文本');
      continue;
    }
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    if (out.length >= MODEL_NAME_MAX_ENTRIES) {
      if (strict) throw new Error(`隐藏模型最多 ${MODEL_NAME_MAX_ENTRIES} 条`);
      break;
    }
    out.push(id);
    seen.add(id);
  }
  return out;
}

function normalizeModelOrder(raw, strict) {
  if (raw === undefined || raw === null || raw === '') return [];
  if (!Array.isArray(raw)) {
    if (strict) throw new Error('模型顺序需为模型 ID 数组');
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') {
      if (strict) throw new Error('模型顺序中的模型 ID 需为文本');
      continue;
    }
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    if (out.length >= MODEL_NAME_MAX_ENTRIES) {
      if (strict) throw new Error(`模型顺序最多 ${MODEL_NAME_MAX_ENTRIES} 条`);
      break;
    }
    out.push(id);
    seen.add(id);
  }
  return out;
}

// Per-model request formats. Empty or absent means "keep the bridge default":
// a distributed plugin must never flip a model's protocol until the user picks
// one explicitly, so unknown ids and empty values are dropped, not defaulted.
function normalizeModelEndpoints(raw, strict) {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    if (strict) throw new Error('模型请求格式需为「模型 ID → 格式」的对象');
    return {};
  }
  const out = {};
  let count = 0;
  for (const [rawId, rawValue] of Object.entries(raw)) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id) {
      if (strict) throw new Error('模型请求格式的模型 ID 不能为空');
      continue;
    }
    if (typeof rawValue !== 'string') {
      if (strict) throw new Error(`模型 ${id} 的请求格式需为文本`);
      continue;
    }
    const value = rawValue.trim();
    if (!value) continue; // clearing a select removes the override
    if (!Object.hasOwn(modelEndpointModes, value)) {
      if (strict) throw new Error(`模型 ${id} 的请求格式需为 ${Object.keys(modelEndpointModes).join(' 或 ')}`);
      continue;
    }
    if (count >= MODEL_NAME_MAX_ENTRIES) {
      if (strict) throw new Error(`模型请求格式最多 ${MODEL_NAME_MAX_ENTRIES} 条`);
      break;
    }
    out[id] = value;
    count += 1;
  }
  return out;
}

// Model id -> {context?, effort?, fast?}. Empty fields are dropped; a numeric
// Context equal to a standard option is canonicalised ("1000000" -> "1m")
// because the engine's catalogue only offers the standard spelling. Fast is a
// boolean when pinned; absent follows the engine default (not fast).
function normalizeModelPresets(raw, strict) {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    if (strict) throw new Error('模型预设需为「模型 ID → {context, effort, fast}」的对象');
    return {};
  }
  const out = {};
  let count = 0;
  for (const [rawId, rawValue] of Object.entries(raw)) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id) {
      if (strict) throw new Error('模型预设的模型 ID 不能为空');
      continue;
    }
    if (rawValue === undefined || rawValue === null || rawValue === '') continue;
    if (typeof rawValue !== 'object' || Array.isArray(rawValue)) {
      if (strict) throw new Error(`模型 ${id} 的预设需为 {context, effort, fast} 对象`);
      continue;
    }
    const preset = {};
    const contextRaw = rawValue.context;
    if (typeof contextRaw === 'string' && contextRaw.trim()) {
      const value = contextRaw.trim().toLowerCase();
      if (modelPresetContexts.includes(value)) preset.context = value;
      else if (/^[1-9]\d*$/.test(value)) {
        const tokens = Number(value);
        const standard = Object.entries(PRESET_CONTEXT_TOKENS).find(([, candidate]) => candidate === tokens);
        preset.context = standard ? standard[0] : value;
      } else if (strict) {
        throw new Error(`模型 ${id} 的 Context 预设需为 ${modelPresetContexts.join(' / ')} 或正整数 token 数`);
      }
    } else if (contextRaw !== undefined && contextRaw !== null && contextRaw !== '' && strict) {
      throw new Error(`模型 ${id} 的 Context 预设需为文本`);
    }
    const effortRaw = rawValue.effort;
    if (typeof effortRaw === 'string' && effortRaw.trim()) {
      const value = effortRaw.trim().toLowerCase();
      if (modelPresetEfforts.includes(value)) preset.effort = value;
      else if (strict) {
        throw new Error(`模型 ${id} 的 Effort 预设需为 ${modelPresetEfforts.join(' / ')}`);
      }
    } else if (effortRaw !== undefined && effortRaw !== null && effortRaw !== '' && strict) {
      throw new Error(`模型 ${id} 的 Effort 预设需为文本`);
    }
    const fastRaw = rawValue.fast;
    if (typeof fastRaw === 'boolean') {
      preset.fast = fastRaw;
    } else if (fastRaw !== undefined && fastRaw !== null && fastRaw !== '' && strict) {
      throw new Error(`模型 ${id} 的 Fast 预设需为 true / false`);
    }
    if (!preset.context && !preset.effort && preset.fast === undefined) continue;
    if (count >= MODEL_NAME_MAX_ENTRIES) {
      if (strict) throw new Error(`模型预设最多 ${MODEL_NAME_MAX_ENTRIES} 条`);
      break;
    }
    out[id] = preset;
    count += 1;
  }
  return out;
}

// Applied right before the catalogue goes to the engine, so the Cursor menu
// shows the custom name while every request still carries the original id.
// `alias: true` tells the engine the name is user-authored and must be shown
// verbatim (no provider suffix derived from Magpie, nothing stripped).
export function applyModelNames(models, modelNames = {}) {
  return models.map((model) => {
    const custom = modelNames?.[model.id];
    return custom ? {...model, name: custom, alias: true} : model;
  });
}

// Order first, then names. Listed ids win in the given order; everything else
// keeps its catalogue order and follows. The sort is explicit about its
// tie-break so the result does not depend on engine-v8 sort stability.
export function applyModelPreferences(models, {modelNames = {}, modelOrder = [], modelHidden = [], modelEndpoints = {}, modelPresets = {}, keep = null} = {}) {
  const rank = new Map((modelOrder || []).map((id, index) => [id, index]));
  const ordered = models
    .map((model, index) => ({model, index}))
    .sort((a, b) => {
      const ra = rank.has(a.model.id) ? rank.get(a.model.id) : Number.MAX_SAFE_INTEGER;
      const rb = rank.has(b.model.id) ? rank.get(b.model.id) : Number.MAX_SAFE_INTEGER;
      return ra === rb ? a.index - b.index : ra - rb;
    })
    .map((entry) => entry.model);
  // Hiding a model only removes it from the menu; the currently selected id is
  // always kept, otherwise validate() would reject the catalogue and the
  // engine would stop on the next sync.
  const hidden = new Set((modelHidden || []).filter((id) => id !== keep));
  const named = applyModelNames(ordered.filter((model) => !hidden.has(model.id)), modelNames);
  // A per-model endpoint only rides along when the user set one; an absent
  // entry leaves the model untouched so the engine keeps its own default.
  // The preset object is always attached (empty fields when unset) so the
  // engine can distinguish an explicit clear from an older catalogue that
  // predates presets and must keep the stored preset. Fast keeps the same
  // text protocol ("true"/"false"/"") so older engines ignore the extra key
  // and newer engines still distinguish unset from an explicit clear.
  return named.map((model) => {
    const endpoint = modelEndpoints?.[model.id];
    const preset = modelPresets?.[model.id] || {};
    return {
      ...model,
      ...(endpoint ? {endpoint} : {}),
      preset: {
        context: preset.context || '',
        effort: preset.effort || '',
        fast: preset.fast === true ? 'true' : preset.fast === false ? 'false' : ''
      }
    };
  });
}

// Remote access/control link (https only, no credentials, no fragment). The
// execution service whitelists this origin for Host/Origin checks; the console
// appends the access key as a URL fragment when it builds links/QR codes.
function normalizeExecutionRemoteUrl(raw, strict) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') {
    if (strict) throw new Error('公网远程控制链接需为文本');
    return '';
  }
  const value = raw.trim();
  if (!value) return '';
  if (value.length > EXECUTION_REMOTE_URL_LIMIT) {
    if (strict) throw new Error(`公网远程控制链接不能超过 ${EXECUTION_REMOTE_URL_LIMIT} 个字符`);
    return '';
  }
  if (/\s/.test(value)) {
    if (strict) throw new Error('公网远程控制链接不能包含空白字符');
    return '';
  }
  if (value.includes('#')) {
    if (strict) throw new Error('公网远程控制链接不能包含 # 片段');
    return '';
  }
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') throw new Error('scheme');
    if (url.username || url.password) throw new Error('credentials');
  } catch {
    if (strict) throw new Error('公网远程控制链接需为 https:// 开头的地址（不能包含用户名密码）');
    return '';
  }
  return value;
}

// Access keys: {id, name, key, enabled, createdAt}. Invalid entries are
// dropped on lenient reads and rejected on strict writes. Duplicates (id or
// key) and more than EXECUTION_ACCESS_KEY_MAX entries are rejected.
function normalizeExecutionAccessKeys(raw, strict) {
  if (raw === undefined || raw === null || raw === '') return [];
  if (!Array.isArray(raw)) {
    if (strict) throw new Error('连接密钥列表需为数组');
    return [];
  }
  const out = [];
  const ids = new Set();
  const keys = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      if (strict) throw new Error('连接密钥条目需为对象');
      continue;
    }
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || !EXECUTION_ACCESS_KEY_ID_PATTERN.test(id)) {
      if (strict) throw new Error('连接密钥 ID 格式无效');
      continue;
    }
    if (ids.has(id)) {
      if (strict) throw new Error(`连接密钥 ID 重复：${id}`);
      continue;
    }
    const key = typeof item.key === 'string' ? item.key.trim() : '';
    if (!EXECUTION_ACCESS_KEY_PATTERN.test(key)) {
      if (strict) throw new Error('连接密钥需为 16–64 位字母、数字、下划线或连字符');
      continue;
    }
    if (keys.has(key)) {
      if (strict) throw new Error('连接密钥不能重复');
      continue;
    }
    if (out.length >= EXECUTION_ACCESS_KEY_MAX) {
      if (strict) throw new Error(`连接密钥最多 ${EXECUTION_ACCESS_KEY_MAX} 个`);
      break;
    }
    let name = typeof item.name === 'string' ? item.name.trim() : '';
    if (name.length > EXECUTION_ACCESS_NAME_LIMIT) {
      if (strict) throw new Error(`连接密钥名称不能超过 ${EXECUTION_ACCESS_NAME_LIMIT} 个字符`);
      name = name.slice(0, EXECUTION_ACCESS_NAME_LIMIT);
    }
    let enabled = true;
    if (typeof item.enabled === 'boolean') enabled = item.enabled;
    else if (item.enabled !== undefined && item.enabled !== null && item.enabled !== '' && strict) {
      throw new Error('连接密钥启用状态需为开关值');
    }
    const createdNumber = Number(item.createdAt);
    const createdAt = Number.isFinite(createdNumber) && createdNumber > 0 ? Math.floor(createdNumber) : 0;
    let authMode = 'key';
    if (item.authMode !== undefined && item.authMode !== null && item.authMode !== '') {
      if (EXECUTION_AUTH_MODES.includes(item.authMode)) authMode = item.authMode;
      else if (strict) throw new Error('认证方式需为 key、totp 或 key+totp');
    }
    ids.add(id);
    keys.add(key);
    out.push({id, name, key, enabled, createdAt, authMode});
  }
  return out;
}

// Master switch. An explicit boolean always wins; when the field is absent it
// defaults to "required" as soon as any key exists (fail-safe for partial
// files that predate the switch).
function normalizeExecutionAccessRequired(raw, keys, strict) {
  if (typeof raw === 'boolean') return raw;
  if (raw === undefined || raw === null || raw === '') return keys.length > 0;
  if (strict) throw new Error('连接密钥校验开关需为开关值');
  return keys.length > 0;
}

function normalizeExecutionDefaultKeyId(raw, keys) {
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (!id) return '';
  return keys.some((entry) => entry.id === id) ? id : '';
}

// 24 random bytes -> 32 URL-safe characters (192 bits). The console offers
// this for every new key; manual keys must still match the 16–64 pattern.
export function generateExecutionAccessKey() {
  return randomBytes(24).toString('base64url');
}

export function generateExecutionKeyId() {
  return `ek_${randomBytes(6).toString('hex')}`;
}

// The key embedded in console links/QR codes: only while access control is
// required; prefers executionDefaultKeyId, falls back to the first enabled
// key, and returns null when nothing usable exists.
export function resolveDefaultExecutionKey(settings) {
  if (!settings || settings.executionAccessRequired !== true) return null;
  const keys = Array.isArray(settings.executionAccessKeys) ? settings.executionAccessKeys : [];
  const enabled = keys.filter((entry) => entry && entry.enabled === true && typeof entry.key === 'string' && entry.key);
  if (!enabled.length) return null;
  return enabled.find((entry) => entry.id === settings.executionDefaultKeyId) || enabled[0];
}

function normalizeExecutionTunnelIntent(raw, strict) {
  if (raw === undefined || raw === null || raw === '') return defaults.executionTunnel;
  if (raw === 'on' || raw === 'off') return raw;
  if (strict) throw new Error('远程隧道需为 on 或 off');
  return defaults.executionTunnel;
}

function normalizeExecutionTunnelProvider(raw, strict) {
  if (raw === undefined || raw === null || raw === '') return defaults.executionTunnelProvider;
  if (typeof raw === 'string' && EXECUTION_TUNNEL_PROVIDERS.includes(raw.trim())) return raw.trim();
  if (strict) throw new Error(`隧道方式需为 ${EXECUTION_TUNNEL_PROVIDERS.join(' / ')}`);
  return defaults.executionTunnelProvider;
}

// Public hostname for a named tunnel: lowercase ASCII labels, at least two of
// them, no IP literals or ports. The console lowercases and validates before
// saving; the tunnel manager treats an invalid value as a missing prerequisite.
export function validExecutionHostname(value) {
  const host = typeof value === 'string' ? value : '';
  if (!host || host.length > EXECUTION_TUNNEL_HOSTNAME_LIMIT) return false;
  if (host.includes(':') || host.includes('/') || host.includes(' ')) return false;
  const labels = host.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return false;
  if (labels.every((label) => /^\d+$/.test(label))) return false;
  return true;
}

function normalizeExecutionTunnelHostname(raw, strict) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') {
    if (strict) throw new Error('固定域名需为文本');
    return '';
  }
  const value = raw.trim().toLowerCase();
  if (!value) return '';
  if (!validExecutionHostname(value)) {
    if (strict) throw new Error('固定域名格式无效（示例：cursor.example.com）');
    return '';
  }
  return value;
}

// Cloudflare tunnel name (`tunnel-html`): a short label, not the public
// hostname. Empty is allowed on read so an unconfigured install stays quiet;
// the tunnel manager reports "请填写隧道名" until it is set.
export function validHtmlPreviewTunnelName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > HTML_PREVIEW_TUNNEL_NAME_LIMIT) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
}

function normalizeHtmlPreviewTunnelName(raw, strict) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') {
    if (strict) throw new Error('隧道名需为文本');
    return '';
  }
  const value = raw.trim();
  if (!value) return '';
  if (!validHtmlPreviewTunnelName(value)) {
    if (strict) throw new Error('隧道名格式无效（字母、数字、连字符、下划线，最长 64 字符）');
    return '';
  }
  return value;
}

function normalizeHtmlPreviewTunnelIntent(raw, strict) {
  if (raw === undefined || raw === null || raw === '') return defaults.htmlPreviewTunnel;
  if (raw === 'on' || raw === 'off') return raw;
  if (strict) throw new Error('远程 HTML 预览隧道需为 on 或 off');
  return defaults.htmlPreviewTunnel;
}

function normalizeHtmlPreviewPort(raw, strict) {
  if (raw === undefined || raw === null || raw === '') return HTML_PREVIEW_DEFAULT_PORT;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1024 || value > 65535) {
    if (strict) throw new Error('远程 HTML 预览端口需为 1024–65535 的整数');
    return HTML_PREVIEW_DEFAULT_PORT;
  }
  return value;
}

// Email address for the tunnel URL notification: one plain addr-spec, no
// display name, no whitespace/control characters (headers are built verbatim
// from these values, so CR/LF can never be smuggled in).
export function validNotifyEmail(value) {
  const email = typeof value === 'string' ? value.trim() : '';
  if (!email || email.length > 254) return '';
  if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(email)) return '';
  return email;
}

// SMTP server host: a hostname or IPv4 literal, lowercase, no scheme/port.
export function validNotifySmtpHost(value) {
  const host = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!host || host.length > 253 || host.includes('..')) return '';
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host)) return '';
  return host;
}

function normalizeNotifyEmailField(raw, strict, label) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') {
    if (strict) throw new Error(`${label}需为文本`);
    return '';
  }
  const value = raw.trim();
  if (!value) return '';
  if (!validNotifyEmail(value)) {
    if (strict) throw new Error(`${label}格式无效（示例：name@example.com）`);
    return '';
  }
  return value;
}

function normalizeNotifySmtpHost(raw, strict) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') {
    if (strict) throw new Error('SMTP 服务器需为文本');
    return '';
  }
  const value = raw.trim();
  if (!value) return '';
  const host = validNotifySmtpHost(value);
  if (!host) {
    if (strict) throw new Error('SMTP 服务器格式无效（示例：smtp.qq.com）');
    return '';
  }
  return host;
}

function normalizeExecutionNotifyIntent(raw, strict) {
  if (raw === undefined || raw === null || raw === '') return defaults.executionNotifyEmail;
  if (raw === 'on' || raw === 'off') return raw;
  if (strict) throw new Error('邮件通知需为 on 或 off');
  return defaults.executionNotifyEmail;
}

function normalizeHostLabel(raw, strict) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') {
    if (strict) throw new Error('主机名称需为文本');
    return '';
  }
  const value = raw.trim();
  if (!value) return '';
  if (value.length > HOST_LABEL_LIMIT) {
    if (strict) throw new Error(`主机名称不能超过 ${HOST_LABEL_LIMIT} 个字符`);
    return '';
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    if (strict) throw new Error('主机名称包含无效字符');
    return '';
  }
  return value;
}

function normalizeExecutionPath(raw, strict, label) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') {
    if (strict) throw new Error(`${label}需为文本`);
    return '';
  }
  const value = raw.trim();
  if (!value) return '';
  if (value.length > EXECUTION_TUNNEL_PATH_LIMIT) {
    if (strict) throw new Error(`${label}不能超过 ${EXECUTION_TUNNEL_PATH_LIMIT} 个字符`);
    return '';
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    if (strict) throw new Error(`${label}包含无效字符`);
    return '';
  }
  return value;
}

export function normalize(input, {strict = false} = {}) {
  const out = {};
  const mode = input?.runMode;
  if (mode === undefined || mode === null || mode === '') {
    out.runMode = defaults.runMode;
  } else if (Object.hasOwn(modes, mode)) {
    out.runMode = mode;
  } else if (strict) {
    throw new Error(`运行模式需为 ${Object.keys(modes).join(' 或 ')}`);
  } else {
    out.runMode = defaults.runMode;
  }
  const subagentMode = input?.subagentMode;
  if (subagentMode === undefined || subagentMode === null || subagentMode === '') {
    out.subagentMode = defaults.subagentMode;
  } else if (Object.hasOwn(subagentModes, subagentMode)) {
    out.subagentMode = subagentMode;
  } else if (strict) {
    throw new Error(`子代理模式需为 ${Object.keys(subagentModes).join(' 或 ')}`);
  } else {
    out.subagentMode = defaults.subagentMode;
  }
  const orcaTakeover = input?.orcaTakeover;
  if (orcaTakeover === undefined || orcaTakeover === null || orcaTakeover === '') {
    out.orcaTakeover = defaults.orcaTakeover;
  } else if (Object.hasOwn(takeoverModes, orcaTakeover)) {
    out.orcaTakeover = orcaTakeover;
  } else if (strict) {
    throw new Error(`接管 Orca 需为 ${Object.keys(takeoverModes).join(' 或 ')}`);
  } else {
    out.orcaTakeover = defaults.orcaTakeover;
  }
  const grokTakeover = input?.grokTakeover;
  if (grokTakeover === undefined || grokTakeover === null || grokTakeover === '') {
    out.grokTakeover = defaults.grokTakeover;
  } else if (Object.hasOwn(takeoverModes, grokTakeover)) {
    out.grokTakeover = grokTakeover;
  } else if (strict) {
    throw new Error(`接管 Grok CLI 需为 ${Object.keys(takeoverModes).join(' 或 ')}`);
  } else {
    out.grokTakeover = defaults.grokTakeover;
  }
  // A boolean without a legacy string form: anything that is not a real boolean
  // falls back to off (or is rejected when saving from the panel).
  const showOfficialModels = input?.showOfficialModels;
  if (typeof showOfficialModels === 'boolean') {
    out.showOfficialModels = showOfficialModels;
  } else if (showOfficialModels === undefined || showOfficialModels === null || showOfficialModels === '') {
    out.showOfficialModels = defaults.showOfficialModels;
  } else if (strict) {
    throw new Error('显示 Grok Build 官方模型需为开关值');
  } else {
    out.showOfficialModels = defaults.showOfficialModels;
  }
  const httpProtocol = input?.httpProtocol;
  if (typeof httpProtocol === 'string' && httpProtocol.trim() !== '') {
    const value = httpProtocol.trim();
    if (Object.hasOwn(httpProtocols, value)) out.httpProtocol = value;
    else if (strict) throw new Error(`请求协议选择需为 ${Object.keys(httpProtocols).join(' 或 ')}`);
    else out.httpProtocol = defaults.httpProtocol;
  } else if (httpProtocol === undefined || httpProtocol === null || httpProtocol === '') {
    out.httpProtocol = defaults.httpProtocol;
  } else if (strict) {
    throw new Error('请求协议选择需为文本');
  } else {
    out.httpProtocol = defaults.httpProtocol;
  }
  for (const [key, rule] of Object.entries(rules)) {
    const raw = input?.[key];
    if (raw === undefined || raw === null || raw === '') {
      out[key] = defaults[key];
      continue;
    }
    const value = Number(raw);
    if (!Number.isInteger(value) || value < rule.min || value > rule.max) {
      if (strict) throw new Error(`${rule.label}需为 ${rule.min}–${rule.max} 的整数`);
      out[key] = defaults[key];
      continue;
    }
    out[key] = value;
  }
  const executionService = input?.executionService;
  if (executionService === undefined || executionService === null || executionService === '') {
    out.executionService = defaults.executionService;
  } else if (executionService === 'on' || executionService === 'off') {
    out.executionService = executionService;
  } else if (strict) {
    throw new Error('实时执行服务需为 on 或 off');
  } else {
    out.executionService = defaults.executionService;
  }
  out.executionRemoteUrl = normalizeExecutionRemoteUrl(input?.executionRemoteUrl, strict);
  out.executionAccessKeys = normalizeExecutionAccessKeys(input?.executionAccessKeys, strict);
  out.executionAccessRequired = normalizeExecutionAccessRequired(input?.executionAccessRequired, out.executionAccessKeys, strict);
  out.executionDefaultKeyId = normalizeExecutionDefaultKeyId(input?.executionDefaultKeyId, out.executionAccessKeys);
  out.executionTunnel = normalizeExecutionTunnelIntent(input?.executionTunnel, strict);
  out.executionTunnelProvider = normalizeExecutionTunnelProvider(input?.executionTunnelProvider, strict);
  out.executionTunnelHostname = normalizeExecutionTunnelHostname(input?.executionTunnelHostname, strict);
  out.executionTunnelConfigPath = normalizeExecutionPath(input?.executionTunnelConfigPath, strict, '隧道配置文件路径');
  out.executionTunnelBinary = normalizeExecutionPath(input?.executionTunnelBinary, strict, 'cloudflared 路径');
  out.htmlPreviewTunnel = normalizeHtmlPreviewTunnelIntent(input?.htmlPreviewTunnel, strict);
  out.htmlPreviewTunnelName = normalizeHtmlPreviewTunnelName(input?.htmlPreviewTunnelName, strict);
  out.htmlPreviewHostname = normalizeExecutionTunnelHostname(input?.htmlPreviewHostname, strict);
  out.htmlPreviewPort = normalizeHtmlPreviewPort(input?.htmlPreviewPort, strict);
  out.executionNotifyEmail = normalizeExecutionNotifyIntent(input?.executionNotifyEmail, strict);
  out.executionNotifyEmailTo = normalizeNotifyEmailField(input?.executionNotifyEmailTo, strict, '收件邮箱');
  out.executionNotifySmtpHost = normalizeNotifySmtpHost(input?.executionNotifySmtpHost, strict);
  out.executionNotifySmtpUser = normalizeNotifyEmailField(input?.executionNotifySmtpUser, strict, '发件邮箱');
  out.hostLabel = normalizeHostLabel(input?.hostLabel, strict);
  out.modelNames = normalizeModelNames(input?.modelNames, strict);
  out.modelOrder = normalizeModelOrder(input?.modelOrder, strict);
  out.modelHidden = normalizeModelHidden(input?.modelHidden, strict);
  out.modelEndpoints = normalizeModelEndpoints(input?.modelEndpoints, strict);
  out.modelPresets = normalizeModelPresets(input?.modelPresets, strict);
  out.agentReview = normalizeAgentReview(input?.agentReview, strict);
  out.autoReview = normalizeAutoReview(input?.autoReview, strict);
  out.aiAssist = normalizeAiAssist(input?.aiAssist, strict);
  out.remoteSsh = normalizeRemoteSsh(input?.remoteSsh, strict);
  return out;
}

// Windows can hold a short-lived sharing violation while another process reads
// the file (the supervisor polls it every couple of seconds) or security
// software scans it. A read that fails for that reason must not look like
// "the file is gone": the supervisor would fall back to defaults and restart
// the engine with the wrong catalogue mode. Retry briefly, then reuse the last
// value this process read successfully.
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
function readText(file) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (error) {
      const retry = process.platform === 'win32' && RETRY_CODES.has(error.code) && attempt < 4;
      if (!retry) throw error;
      sleep(20 * (attempt + 1));
    }
  }
}
const lastGood = new Map();

export function read(root) {
  const file = settingsFile(root);
  try {
    const value = normalize(JSON.parse(readText(file)));
    lastGood.set(file, value);
    return value;
  } catch (error) {
    if (RETRY_CODES.has(error?.code) && lastGood.has(file)) return lastGood.get(file);
    return {...defaults, modelNames: {}, modelOrder: [], remoteSsh: normalizeRemoteSsh({})};
  }
}

// Fail-closed read for security decisions (the execution service). Unlike
// read(), a corrupt/unreadable file never falls back to defaults: it returns
// {ok:false} unless this process has a last known good value (which still
// carries required=true et al). A missing file is a fresh install -> defaults.
export function readForEnforcement(root) {
  const file = settingsFile(root);
  // Only a last-known-good snapshot that keeps access control required may
  // bridge a read/parse failure. Reusing a defaults snapshot
  // (executionAccessRequired=false) would silently turn enforcement off.
  const previous = lastGood.has(file) ? lastGood.get(file) : null;
  const enforcedPrevious = previous && previous.executionAccessRequired === true ? previous : null;
  let text;
  try {
    text = readText(file);
  } catch (error) {
    if (enforcedPrevious) return {ok: true, settings: enforcedPrevious};
    if (error?.code === 'ENOENT') {
      // Fresh install: defaults — without remembering them as a fallback, so
      // a later corrupt file fails closed instead of resurrecting this state.
      return {ok: true, settings: normalize({})};
    }
    return {ok: false, error: String(error?.message || error)};
  }
  try {
    const value = normalize(JSON.parse(text));
    lastGood.set(file, value);
    return {ok: true, settings: value};
  } catch (error) {
    if (enforcedPrevious) return {ok: true, settings: enforcedPrevious};
    return {ok: false, error: String(error?.message || error)};
  }
}

// Secret-free view for log lines and diagnostics (the console logs saved
// settings verbatim after a save; keys and tunnel tokens must never reach it).
export function redactSettingsForLog(settings) {
  if (!settings || typeof settings !== 'object') return settings;
  const out = {...settings};
  if (Array.isArray(out.executionAccessKeys)) {
    out.executionAccessKeys = out.executionAccessKeys.map((entry) => (
      entry && typeof entry === 'object' ? {...entry, key: entry.key ? '***' : ''} : entry
    ));
  }
  if (typeof out.executionTunnelToken === 'string' && out.executionTunnelToken) out.executionTunnelToken = '***';
  return out;
}

const SETTINGS_LOCK_FILE = 'bridge-settings.lock';
const SETTINGS_LOCK_STALE_MS = 10000;
const SETTINGS_LOCK_WAIT_MS = 2000;

// Cross-process lock shared by console settings saves, the key API and the
// tunnel manager's executionRemoteUrl backfill so read-modify-write cannot
// lose a just-added key (or any other field). A stale lock (crashed writer) is
// reclaimed after a few seconds.
function acquireSettingsLock(root) {
  fs.mkdirSync(root, {recursive: true, mode: 0o700});
  const file = path.join(root, SETTINGS_LOCK_FILE);
  const deadline = Date.now() + SETTINGS_LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try { fs.writeSync(fd, `${process.pid}\n`); } finally { fs.closeSync(fd); }
      return file;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const stat = fs.statSync(file);
        if (Date.now() - stat.mtimeMs > SETTINGS_LOCK_STALE_MS) {
          fs.rmSync(file, {force: true});
          continue;
        }
      } catch {
        continue; // the lock vanished between open and stat
      }
      if (Date.now() >= deadline) throw new Error('设置文件正被其他进程写入，请稍后重试');
      sleep(20);
    }
  }
}

function releaseSettingsLock(file) {
  try { fs.rmSync(file, {force: true}); } catch { /* best effort */ }
}

function writeNormalized(root, value) {
  fs.mkdirSync(root, {recursive: true, mode: 0o700});
  // atomic() retries the Windows-only EPERM/EBUSY from replacing a file that
  // another process (supervisor poll, antivirus) still has open. The plain
  // rename this used to do failed the whole save in that window.
  try {
    atomic(settingsFile(root), `${JSON.stringify(value, null, 2)}\n`);
  } catch (error) {
    const busy = process.platform === 'win32' && RETRY_CODES.has(error?.code);
    throw new Error(`保存设置失败：${error?.message || error}${busy ? '（文件正被其他程序占用，请稍后重试）' : ''}`);
  }
  lastGood.set(settingsFile(root), value);
  return value;
}

export function write(root, input) {
  const value = normalize(input, {strict: true});
  const lock = acquireSettingsLock(root);
  try {
    return writeNormalized(root, value);
  } finally {
    releaseSettingsLock(lock);
  }
}

// Read-modify-write under the shared lock. `mutate` receives a copy of the
// current normalized settings and returns the next settings object (or the
// same shape). Writes only when the normalized result differs, so watchers do
// not see no-op saves.
export function patch(root, mutate) {
  const lock = acquireSettingsLock(root);
  try {
    const result = readForEnforcement(root);
    if (!result.ok) throw new Error('设置文件损坏或无法读取，请检查后重试');
    const current = result.settings;
    const proposed = typeof mutate === 'function' ? mutate({...current}) : current;
    if (!proposed || typeof proposed !== 'object') throw new Error('设置更新失败');
    const value = normalize(proposed, {strict: true});
    if (JSON.stringify(value) === JSON.stringify(current)) return current;
    return writeNormalized(root, value);
  } finally {
    releaseSettingsLock(lock);
  }
}
