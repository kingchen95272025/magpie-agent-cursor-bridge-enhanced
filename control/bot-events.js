// Bot 事件与渠道（M4；设计 docs/bot-mode/bot-mode-e2e-design.md §5.6 / §7.3-7.5 / §8.1）。
//
// 两部分能力：
//   1) 通用 webhook（hooks）：hooks.json 只存渠道 source 的 {secret, enabled}
//      （0600 原子写）；入站验签 = HMAC-SHA256(secret, `${timestamp}.${rawBody}`)
//      （X-Bridge-Timestamp 为 Unix 毫秒、±300s 时间窗、timingSafeEqual 常量时间比较）；
//      eventKey 优先级 X-Bridge-Event-Id > body.id > source:<source>:<sha256(rawBody)>；
//      入口限流 60/min/IP + 全局 300/min；命中 automations.json 中 kind:'event' 规则
//      （trigger.source / trigger.event / filter.contains 忽略大小写）后异步派发 runner。
//      Bot 模式关闭时返回 202 skip，不派发、不落事件正文（仅记去重键与状态，恢复后不重放）。
//   2) GitHub 轮询（Phase 2a）：存在启用事件规则（trigger.source:'github'）时每 60s
//      轮询（unref 定时器，随服务启停）；事件集 issue_opened / issue_comment /
//      pr_opened / pr_merged / ci_failed；repo 映射 filter.repo 或 Bot workspace 的
//      origin 远端；游标 since 与去重键 seenEventKeys（每 repo ≤500）落 event-state.json；
//      首次启用 since=启用时间（不回放）；单 repo 失败 2× 退避至 10min；
//      Bot 模式关闭时仍轮询并推进游标/去重集合，但不派发、不补跑。
//
// 本模块不直接触达 Agent Host / git 子进程：gh api、repo 解析、调度器、Bot 模式
// 均由调用方（execution-server.js）注入，便于单测。日志只记 source/规则/状态，不记
// secret、事件正文与会话正文。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {atomicWriteJson} from './bot-store.js';
import {parseGitHubRepoFromUrl} from './execution-git.js';

export const HOOKS_FILE_NAME = 'hooks.json';
export const EVENT_STATE_FILE_NAME = 'event-state.json';
export const HOOK_BODY_LIMIT = 64 * 1024;
export const HOOK_TIMESTAMP_WINDOW_MS = 300 * 1000;
export const HOOK_RATE_PER_IP = 60;
export const HOOK_RATE_GLOBAL = 300;
export const HOOK_RATE_WINDOW_MS = 60 * 1000;
export const EVENT_STATE_SEEN_LIMIT = 500;
export const GITHUB_POLL_INTERVAL_MS = 60 * 1000;
export const GITHUB_POLL_MAX_BACKOFF_MS = 10 * 60 * 1000;
export const GITHUB_EVENTS = Object.freeze([
  'issue_opened', 'issue_comment', 'pr_opened', 'pr_merged', 'ci_failed'
]);
export const HOOK_SOURCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
export const EVENT_TEXT_MAX = 2000;
const EVENT_TITLE_MAX = 200;
const EVENT_AUTHOR_MAX = 80;
const EVENT_URL_MAX = 500;
const EVENT_ID_MAX = 200;
const EVENT_NAME_MAX = 64;
const CI_FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);

export class BotEventsError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'BotEventsError';
    this.status = status;
    this.statusCode = status;
    this.code = code;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clipText(value, max) {
  const text = String(value ?? '').replace(/\r\n?/g, '\n').trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function clipLine(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const text = String(value ?? '').trim();
  if (!text) return NaN;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function httpsUrl(value) {
  const text = String(value ?? '').trim();
  if (!text || !/^https:\/\//i.test(text)) return '';
  return text.slice(0, EVENT_URL_MAX);
}

function sha256Hex(input) {
  const value = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8');
  return crypto.createHash('sha256').update(value).digest('hex');
}

// ---------------------------------------------------------------------------
// hooks / event-state 归一化（读取容错）
// ---------------------------------------------------------------------------

export function normalizeHookSource(raw) {
  const text = String(raw ?? '').trim();
  if (!HOOK_SOURCE_PATTERN.test(text)) return '';
  return text;
}

// 渠道源名大小写不敏感查找（返回已有条目使用的规范 key；找不到返回空串）。
function findHookSourceKey(sources, raw) {
  const lower = String(raw ?? '').trim().toLowerCase();
  if (!lower || !isPlainObject(sources)) return '';
  for (const key of Object.keys(sources)) {
    if (key.toLowerCase() === lower) return key;
  }
  return '';
}

export function normalizeRepoSpec(value) {
  let text = String(value ?? '').trim();
  if (!text) return '';
  const fromUrl = parseGitHubRepoFromUrl(text);
  if (fromUrl) {
    text = fromUrl;
  } else if (/^github\.com\//i.test(text)) {
    text = text.replace(/^github\.com\//i, '');
  }
  text = text.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(text)) return '';
  const [owner, name] = text.split('/');
  if (owner === '.' || owner === '..' || name === '.' || name === '..') return '';
  return `${owner}/${name}`;
}

export function normalizeHooksData(raw) {
  const out = {version: 1, sources: {}};
  if (!isPlainObject(raw)) return out;
  const sources = isPlainObject(raw.sources) ? raw.sources : {};
  for (const [key, value] of Object.entries(sources)) {
    const source = normalizeHookSource(key);
    if (!source || !isPlainObject(value)) continue;
    const secret = typeof value.secret === 'string' ? value.secret.trim() : '';
    const updatedAt = Number(value.updatedAt);
    out.sources[source] = {
      secret,
      enabled: value.enabled !== false,
      updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? Math.floor(updatedAt) : 0
    };
  }
  return out;
}

export function normalizeEventState(raw) {
  const out = {version: 1, repos: {}, sources: {}, hooks: {}};
  if (!isPlainObject(raw)) return out;
  if (isPlainObject(raw.repos)) {
    for (const [key, value] of Object.entries(raw.repos)) {
      const repo = normalizeRepoSpec(key);
      if (!repo || !isPlainObject(value)) continue;
      const since = Number(value.since);
      const seen = Array.isArray(value.seenEventKeys)
        ? value.seenEventKeys.filter((item) => typeof item === 'string' && item).slice(-EVENT_STATE_SEEN_LIMIT)
        : [];
      out.repos[repo.toLowerCase()] = {
        since: Number.isFinite(since) && since > 0 ? Math.floor(since) : 0,
        seenEventKeys: seen
      };
    }
  }
  if (isPlainObject(raw.sources)) {
    for (const [key, value] of Object.entries(raw.sources)) {
      const source = normalizeHookSource(key);
      if (!source || !isPlainObject(value)) continue;
      const seen = Array.isArray(value.seenEventKeys)
        ? value.seenEventKeys.filter((item) => typeof item === 'string' && item).slice(-EVENT_STATE_SEEN_LIMIT)
        : [];
      out.sources[source] = {seenEventKeys: seen};
    }
  }
  if (isPlainObject(raw.hooks)) {
    for (const [key, value] of Object.entries(raw.hooks)) {
      const source = normalizeHookSource(key);
      if (!source || !isPlainObject(value)) continue;
      const lastEventAt = Number(value.lastEventAt);
      out.hooks[source] = {
        lastEventAt: Number.isFinite(lastEventAt) && lastEventAt > 0 ? Math.floor(lastEventAt) : null,
        lastStatus: typeof value.lastStatus === 'string' ? value.lastStatus.slice(0, 40) : ''
      };
    }
  }
  return out;
}

function pushSeen(list, key) {
  const target = Array.isArray(list) ? list : [];
  if (target.includes(key)) return target;
  target.push(key);
  while (target.length > EVENT_STATE_SEEN_LIMIT) target.shift();
  return target;
}

function readJsonFile(file, fallback) {
  let raw;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return fallback;
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return fallback;
    throw error;
  }
  if (!raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// webhook 验签与事件键（纯函数）
// ---------------------------------------------------------------------------

// 签名 = HMAC-SHA256(secret, `${timestamp}.${rawBody}`) 的十六进制（小写）。
export function computeBridgeSignature(secret, timestamp, rawBody) {
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
  return crypto.createHmac('sha256', String(secret ?? ''))
    .update(`${String(timestamp ?? '')}.`)
    .update(body)
    .digest('hex');
}

export function verifyBridgeSignature({
  secret,
  timestamp,
  signature,
  rawBody,
  nowMs = Date.now(),
  windowMs = HOOK_TIMESTAMP_WINDOW_MS
} = {}) {
  const tsRaw = String(timestamp ?? '').trim();
  if (!/^\d{1,16}$/.test(tsRaw)) return {ok: false, reason: 'invalid_signature'};
  const ts = Number(tsRaw);
  if (!Number.isFinite(ts) || Math.abs(Number(nowMs) - ts) > Math.max(0, Number(windowMs) || 0)) {
    return {ok: false, reason: 'signature_expired'};
  }
  const sigRaw = String(signature ?? '').trim();
  const match = /^sha256=([0-9a-fA-F]{64})$/.exec(sigRaw);
  if (!match || !secret) return {ok: false, reason: 'invalid_signature'};
  const expected = computeBridgeSignature(secret, tsRaw, rawBody);
  const given = match[1].toLowerCase();
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return {ok: false, reason: 'invalid_signature'};
  return {ok: true, reason: ''};
}

// eventKey 优先级：X-Bridge-Event-Id 头 > body.id 字段 > source:<source>:<sha256(rawBody)>。
export function extractEventKey({source = '', headers = {}, body = null, rawBody = ''} = {}) {
  const map = isPlainObject(headers) ? headers : {};
  const headerValue = map['x-bridge-event-id'] ?? map['X-Bridge-Event-Id'];
  const fromHeader = String(Array.isArray(headerValue) ? headerValue[0] : (headerValue ?? '')).trim();
  if (fromHeader) return fromHeader.slice(0, EVENT_ID_MAX);
  if (isPlainObject(body)) {
    const rawId = body.id;
    if (typeof rawId === 'string' && rawId.trim()) return rawId.trim().slice(0, EVENT_ID_MAX);
    if (typeof rawId === 'number' && Number.isFinite(rawId)) return String(rawId);
  }
  return `source:${source}:${sha256Hex(rawBody)}`;
}

// filter.contains：事件文本包含（忽略大小写）；空 contains 恒真。
export function eventMatchesContains(event, contains) {
  const needle = String(contains ?? '').trim().toLowerCase();
  if (!needle) return true;
  const haystack = `${String(event?.title ?? '')}\n${String(event?.text ?? '')}`.toLowerCase();
  return haystack.includes(needle);
}

// 规则匹配（webhook / GitHub 共用）：kind:'event' && active && source/event 忽略大小写等值
// && contains 忽略大小写包含；repo 非空时额外校验规则显式 filter.repo 相同（忽略大小写）。
export function ruleMatchesEvent(rule, {source = '', eventName = '', event = null, repo = ''} = {}) {
  if (!rule || rule.kind !== 'event' || rule.active !== true) return false;
  const trigger = isPlainObject(rule.trigger) ? rule.trigger : {};
  const wantSource = String(source || '').trim().toLowerCase();
  if (!wantSource) return false;
  if (String(trigger.source || '').trim().toLowerCase() !== wantSource) return false;
  const wantEvent = String(eventName || '').trim().toLowerCase();
  if (!wantEvent) return false;
  if (String(trigger.event || '').trim().toLowerCase() !== wantEvent) return false;
  const filter = isPlainObject(trigger.filter) ? trigger.filter : {};
  if (repo) {
    const ruleRepo = normalizeRepoSpec(filter.repo);
    if (ruleRepo && ruleRepo.toLowerCase() !== String(repo).trim().toLowerCase()) return false;
  }
  return eventMatchesContains(event || {}, filter.contains);
}

// ---------------------------------------------------------------------------
// GitHub 事件映射（纯函数；供单测与轮询使用）
// ---------------------------------------------------------------------------

function githubEvent({event, repo, number, title = '', url = '', author = '', text = ''}) {
  return {
    source: 'github',
    event,
    repo,
    number: Number(number) || 0,
    title: clipText(title, EVENT_TITLE_MAX),
    url: httpsUrl(url),
    author: clipText(author, EVENT_AUTHOR_MAX),
    text: clipText(text, EVENT_TEXT_MAX)
  };
}

// issues 列表（`state=all&since=...`）同时返回 issue 与 PR：
//   - 非 PR 条目且 created_at > since → issue_opened
//   - PR 条目且 created_at > since → pr_opened；merged_at > since → pr_merged
// 返回 [{eventKey, event}]。
export function mapGitHubIssueItems(items, {repo = '', sinceMs = 0, eventTypes = null} = {}) {
  const out = [];
  const wanted = eventTypes instanceof Set ? eventTypes : null;
  const since = Number(sinceMs) || 0;
  for (const item of Array.isArray(items) ? items : []) {
    if (!isPlainObject(item)) continue;
    const number = Number(item.number) || 0;
    if (!number) continue;
    const title = String(item.title || '');
    const body = String(item.body || '');
    const url = httpsUrl(item.html_url || item.url);
    const author = String(item.user?.login || item.author?.login || '');
    const createdMs = toMs(item.created_at);
    const updatedIso = String(item.updated_at || item.created_at || '');
    const isPull = isPlainObject(item.pull_request);
    if (isPull) {
      if (Number.isFinite(createdMs) && createdMs > since && (!wanted || wanted.has('pr_opened'))) {
        out.push({
          eventKey: `github:${repo}:pr_opened:${number}:${updatedIso}`,
          event: githubEvent({event: 'pr_opened', repo, number, title, url, author, text: body})
        });
      }
      const mergedIso = String(item.pull_request?.merged_at || item.merged_at || '');
      const mergedMs = toMs(mergedIso);
      if (mergedIso && Number.isFinite(mergedMs) && mergedMs > since && (!wanted || wanted.has('pr_merged'))) {
        out.push({
          eventKey: `github:${repo}:pr_merged:${number}:${mergedIso}`,
          event: githubEvent({event: 'pr_merged', repo, number, title, url, author, text: body})
        });
      }
      continue;
    }
    if (Number.isFinite(createdMs) && createdMs > since && (!wanted || wanted.has('issue_opened'))) {
      out.push({
        eventKey: `github:${repo}:issue_opened:${number}:${updatedIso}`,
        event: githubEvent({event: 'issue_opened', repo, number, title, url, author, text: body})
      });
    }
  }
  return out;
}

// issues/comments：updated_at > since → issue_comment（评论 id 作为去重键的 number 段）。
export function mapGitHubCommentItems(items, {repo = '', sinceMs = 0} = {}) {
  const out = [];
  const since = Number(sinceMs) || 0;
  for (const item of Array.isArray(items) ? items : []) {
    if (!isPlainObject(item)) continue;
    const id = item.id !== undefined && item.id !== null ? String(item.id) : '';
    if (!id) continue;
    const updatedIso = String(item.updated_at || item.created_at || '');
    const updatedMs = toMs(updatedIso);
    if (!Number.isFinite(updatedMs) || updatedMs <= since) continue;
    const issueMatch = /\/issues\/(\d+)(?:$|[/?#])/.exec(String(item.issue_url || ''));
    const issueNumber = issueMatch ? Number(issueMatch[1]) : 0;
    out.push({
      eventKey: `github:${repo}:issue_comment:${id}:${updatedIso}`,
      event: githubEvent({
        event: 'issue_comment',
        repo,
        number: issueNumber,
        title: '',
        url: item.html_url || '',
        author: item.user?.login || '',
        text: String(item.body || '')
      })
    });
  }
  return out;
}

// workflow runs：completed 且 conclusion ∈ {failure, timed_out, startup_failure}
// 且 updated_at > since → ci_failed。接口不支持 since 参数，取最近 50 条按 updated_at 过滤增量。
export function mapGitHubWorkflowRuns(payload, {repo = '', sinceMs = 0} = {}) {
  const out = [];
  const since = Number(sinceMs) || 0;
  const runs = Array.isArray(payload?.workflow_runs)
    ? payload.workflow_runs
    : (Array.isArray(payload) ? payload : []);
  for (const run of runs) {
    if (!isPlainObject(run)) continue;
    const conclusion = String(run.conclusion || '').toLowerCase();
    if (!CI_FAILED_CONCLUSIONS.has(conclusion)) continue;
    const status = String(run.status || '').toLowerCase();
    if (status && status !== 'completed') continue;
    const updatedIso = String(run.updated_at || run.run_updated_at || '');
    const updatedMs = toMs(updatedIso);
    if (!Number.isFinite(updatedMs) || updatedMs <= since) continue;
    const runId = run.id !== undefined && run.id !== null ? String(run.id) : '';
    if (!runId) continue;
    const workflowName = String(run.name || run.workflow_name || 'CI');
    const runNumber = Number(run.run_number || run.id) || 0;
    const title = `${workflowName} #${runNumber}`;
    const text = `workflow=${workflowName} branch=${String(run.head_branch || '')} conclusion=${conclusion} sha=${String(run.head_sha || '').slice(0, 7)}`;
    out.push({
      eventKey: `github:${repo}:ci_failed:${runId}:${updatedIso}`,
      event: githubEvent({
        event: 'ci_failed',
        repo,
        number: runNumber,
        title,
        url: run.html_url || '',
        author: run.triggering_actor?.login || run.head_commit?.author?.name || '',
        text
      })
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// createBotEvents
// ---------------------------------------------------------------------------

export function createBotEvents({
  configDir,
  store = null,
  scheduler = null,
  botModeEnabled = null,
  ghApi = null,
  ghAuthStatus = null,
  resolveRepo = null,
  now = () => Date.now(),
  log = () => {},
  timers = null,
  pollIntervalMs = GITHUB_POLL_INTERVAL_MS,
  maxBackoffMs = GITHUB_POLL_MAX_BACKOFF_MS,
  hookRatePerIp = HOOK_RATE_PER_IP,
  hookRateGlobal = HOOK_RATE_GLOBAL,
  hookTimestampWindowMs = HOOK_TIMESTAMP_WINDOW_MS,
  randomBytes = crypto.randomBytes
} = {}) {
  if (typeof configDir !== 'string' || !configDir.trim()) {
    throw new Error('createBotEvents 需要 configDir');
  }
  const root = path.resolve(configDir.trim());
  const hooksFile = path.join(root, HOOKS_FILE_NAME);
  const eventStateFile = path.join(root, EVENT_STATE_FILE_NAME);
  const clock = () => {
    const value = typeof now === 'function' ? Number(now()) : Number(now);
    return Number.isFinite(value) ? value : Date.now();
  };
  const pollTimers = timers || {setInterval, clearInterval};
  const pollInterval = Math.max(1000, Number(pollIntervalMs) || GITHUB_POLL_INTERVAL_MS);
  const backoffCap = Math.max(pollInterval, Number(maxBackoffMs) || GITHUB_POLL_MAX_BACKOFF_MS);
  const ratePerIpLimit = Math.max(1, Number(hookRatePerIp) || HOOK_RATE_PER_IP);
  const rateGlobalLimit = Math.max(1, Number(hookRateGlobal) || HOOK_RATE_GLOBAL);
  const timestampWindow = Math.max(1, Number(hookTimestampWindowMs) || HOOK_TIMESTAMP_WINDOW_MS);

  let started = false;
  let intervalHandle = null;
  let polling = false;
  let pollingPromise = null;
  const backoffByRepo = new Map(); // repoKey → {failures, nextAt}
  const pendingDispatches = new Set();
  const hookRateBuckets = new Map(); // clientId → [timestamps]
  let hookGlobalHits = [];

  function isBotModeOn() {
    try {
      if (typeof botModeEnabled === 'function') return botModeEnabled() === true;
      if (typeof botModeEnabled === 'boolean') return botModeEnabled === true;
      return store && typeof store.botModeEnabled === 'function' ? store.botModeEnabled() === true : true;
    } catch {
      return false;
    }
  }

  // ---- hooks.json ----

  function readHooks() {
    return normalizeHooksData(readJsonFile(hooksFile, null));
  }

  function writeHooks(data) {
    atomicWriteJson(hooksFile, normalizeHooksData(data));
  }

  // ---- event-state.json（repos 游标/去重 + sources 去重 + hooks 状态）----

  function readEventState() {
    return normalizeEventState(readJsonFile(eventStateFile, null));
  }

  function writeEventState(data) {
    atomicWriteJson(eventStateFile, normalizeEventState(data));
  }

  // 哈希/访问状态写盘失败不阻断请求（best effort；下次写入补齐）。
  function persistState(state) {
    try {
      writeEventState(state);
      return true;
    } catch (error) {
      log(`[bot] event-state write failed: ${error?.message || error}`);
      return false;
    }
  }

  // ---- hooks 管理 ----

  function hasSource(rawSource) {
    const source = normalizeHookSource(rawSource);
    if (!source) return false;
    return Boolean(findHookSourceKey(readHooks().sources, source));
  }

  function listHooks() {
    const hooks = readHooks();
    const state = readEventState();
    return Object.keys(hooks.sources).sort().map((source) => {
      const entry = hooks.sources[source];
      const status = state.hooks[source] || {};
      return {
        source,
        enabled: entry.enabled === true,
        configured: typeof entry.secret === 'string' && entry.secret.length > 0,
        lastEventAt: status.lastEventAt ?? null,
        lastStatus: String(status.lastStatus || '')
      };
    });
  }

  function setHookEnabled(rawSource, enabled) {
    const source = normalizeHookSource(rawSource);
    if (!source) throw new BotEventsError(400, 'invalid_request', '渠道源名称无效');
    if (typeof enabled !== 'boolean') throw new BotEventsError(400, 'invalid_request', 'enabled 必须是布尔值');
    const hooks = readHooks();
    const key = findHookSourceKey(hooks.sources, source);
    if (!key) throw new BotEventsError(404, 'hook_not_found', '渠道源不存在');
    hooks.sources[key] = {...hooks.sources[key], enabled, updatedAt: clock()};
    writeHooks(hooks);
    return {source: key, enabled};
  }

  function rotateHookSecret(rawSource) {
    const source = normalizeHookSource(rawSource);
    if (!source) throw new BotEventsError(400, 'invalid_request', '渠道源名称无效');
    if (source.toLowerCase() === 'github') throw new BotEventsError(400, 'invalid_request', 'github 为内置事件源，无需 webhook 密钥');
    const hooks = readHooks();
    const key = findHookSourceKey(hooks.sources, source) || source;
    const existing = hooks.sources[key] || null;
    const secret = randomBytes(32).toString('hex');
    hooks.sources[key] = {
      secret,
      enabled: existing ? existing.enabled : true,
      updatedAt: clock()
    };
    writeHooks(hooks);
    return {source: key, secret};
  }

  // ---- webhook 限流（60/min/IP + 全局 300/min 滑动窗口）----

  function checkHookRateLimit(clientId) {
    const stamp = clock();
    const key = String(clientId || 'unknown').slice(0, 200) || 'unknown';
    const ipList = (hookRateBuckets.get(key) || []).filter((at) => stamp - at < HOOK_RATE_WINDOW_MS);
    hookGlobalHits = hookGlobalHits.filter((at) => stamp - at < HOOK_RATE_WINDOW_MS);
    if (ipList.length >= ratePerIpLimit || hookGlobalHits.length >= rateGlobalLimit) {
      hookRateBuckets.set(key, ipList);
      const hitList = ipList.length >= ratePerIpLimit ? ipList : hookGlobalHits;
      const firstAt = hitList.length ? hitList[0] : stamp;
      const retryAfter = Math.max(1, Math.ceil((HOOK_RATE_WINDOW_MS - (stamp - firstAt)) / 1000));
      return {ok: false, retryAfter};
    }
    ipList.push(stamp);
    hookRateBuckets.set(key, ipList);
    hookGlobalHits.push(stamp);
    if (hookRateBuckets.size > 2000) {
      for (const [bucketKey, stamps] of hookRateBuckets) {
        if (hookRateBuckets.size <= 1000) break;
        if (!stamps.length || stamp - stamps[stamps.length - 1] >= HOOK_RATE_WINDOW_MS) hookRateBuckets.delete(bucketKey);
      }
    }
    return {ok: true, retryAfter: 0};
  }

  // ---- 事件派发（fire-and-forget：scheduler.dispatchEvent 会等到 run 终态，绝不阻塞响应/轮询）----

  function scheduleDispatch(rule, event, meta = {}) {
    if (!scheduler || typeof scheduler.dispatchEvent !== 'function') {
      log(`[bot] event dispatch skipped rule=${rule?.id || '?'}: scheduler unavailable`);
      return null;
    }
    let task = null;
    task = Promise.resolve()
      .then(() => scheduler.dispatchEvent(rule, event))
      .then((result) => {
        const status = String(result?.status || (result?.skipped ? 'skipped' : result?.ok ? 'ok' : 'done'));
        const reason = result?.reason ? ` reason=${result.reason}` : '';
        log(`[bot] event dispatch rule=${rule?.id || '?'} origin=${meta.origin || ''} status=${status}${reason}`);
        return result;
      })
      .catch((error) => {
        log(`[bot] event dispatch failed rule=${rule?.id || '?'} origin=${meta.origin || ''}: ${error?.message || error}`);
        return {ok: false, error: String(error?.message || error)};
      })
      .finally(() => {
        if (task) pendingDispatches.delete(task);
      });
    pendingDispatches.add(task);
    return task;
  }

  async function waitForIdle() {
    while (pendingDispatches.size) {
      const pending = [...pendingDispatches];
      if (!pending.length) break;
      await Promise.allSettled(pending);
    }
    if (scheduler && typeof scheduler.waitForIdle === 'function') {
      try { await scheduler.waitForIdle(); } catch { /* 忽略 */ }
    }
  }

  // ---- 通用 webhook 入站 ----

  function handleInboundHook({source: rawSource, headers = {}, rawBody = Buffer.alloc(0), clientId = 'unknown'} = {}) {
    const headerMap = isPlainObject(headers) ? headers : {};
    const readHeader = (name) => {
      const value = headerMap[name] ?? headerMap[name.toLowerCase()];
      return Array.isArray(value) ? value[0] : value;
    };
    const limit = checkHookRateLimit(clientId);
    if (!limit.ok) {
      return {
        status: 429,
        retryAfter: limit.retryAfter,
        payload: {ok: false, code: 'rate_limited', error: '请求过于频繁，请稍后再试'}
      };
    }
    const requestedSource = normalizeHookSource(rawSource);
    const hooks = readHooks();
    // 渠道源名大小写不敏感查找到已有条目，并以其规范 key 作为事件 source / 状态键。
    const source = requestedSource ? findHookSourceKey(hooks.sources, requestedSource) : '';
    const entry = source ? hooks.sources[source] : null;
    if (!source || !entry || entry.enabled !== true || !entry.secret) {
      return {status: 404, payload: {ok: false, code: 'not_found', error: '事件源不存在或未启用'}};
    }
    const raw = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
    if (raw.length > HOOK_BODY_LIMIT) {
      return {status: 413, payload: {ok: false, code: 'too_large', error: '请求体过大'}};
    }
    const verdict = verifyBridgeSignature({
      secret: entry.secret,
      timestamp: readHeader('x-bridge-timestamp'),
      signature: readHeader('x-bridge-signature'),
      rawBody: raw,
      nowMs: clock(),
      windowMs: timestampWindow
    });
    if (!verdict.ok) {
      return {status: 401, payload: {ok: false, code: verdict.reason, error: '签名校验失败'}};
    }

    const rawText = raw.toString('utf8');
    let body = null;
    let bodyValid = false;
    if (rawText.trim()) {
      try {
        const parsed = JSON.parse(rawText);
        if (isPlainObject(parsed)) {
          body = parsed;
          bodyValid = true;
        }
      } catch {
        body = null;
      }
    } else {
      body = {};
      bodyValid = true;
    }
    const modeOn = isBotModeOn();
    const eventKey = extractEventKey({source, headers: headerMap, body: bodyValid ? body : null, rawBody: raw});
    const stamp = clock();
    const state = readEventState();
    const sourceState = state.sources[source] || {seenEventKeys: []};
    if (sourceState.seenEventKeys.includes(eventKey)) {
      return {status: 202, payload: {ok: true, accepted: true, duplicate: true}};
    }
    if (modeOn && !bodyValid) {
      return {status: 400, payload: {ok: false, code: 'invalid_request', error: '请求体格式无效'}};
    }

    // 去重键先落盘：Bot 模式关闭时也记录（不落事件正文、不派发、不补跑），
    // 恢复后 provider 重试同一事件不会重放。
    sourceState.seenEventKeys = pushSeen(sourceState.seenEventKeys, eventKey);
    state.sources[source] = sourceState;
    if (!modeOn) {
      state.hooks[source] = {lastEventAt: stamp, lastStatus: 'skipped'};
      persistState(state);
      log(`[bot] hook source=${source} skipped=botmode`);
      return {status: 202, payload: {ok: true, accepted: true, skipped: true}};
    }

    const eventName = typeof body.event === 'string' ? body.event.trim().slice(0, EVENT_NAME_MAX) : '';
    const rawTextValue = body.text !== undefined && body.text !== null ? body.text : body.summary;
    const textRaw = typeof rawTextValue === 'string'
      ? rawTextValue
      : (typeof rawTextValue === 'number' || typeof rawTextValue === 'boolean' ? String(rawTextValue) : '');
    const event = {source, event: eventName, text: clipText(textRaw, EVENT_TEXT_MAX)};
    if (typeof body.id === 'string' || typeof body.id === 'number') event.id = String(body.id).slice(0, EVENT_ID_MAX);
    if (typeof body.title === 'string' && body.title.trim()) event.title = clipText(body.title, EVENT_TITLE_MAX);
    if (typeof body.url === 'string' && body.url.trim()) {
      const url = httpsUrl(body.url);
      if (url) event.url = url;
    }
    if (typeof body.author === 'string' && body.author.trim()) event.author = clipLine(body.author, EVENT_AUTHOR_MAX);

    let rules = [];
    try {
      rules = store && typeof store.listAutomations === 'function' ? store.listAutomations({kind: 'event'}) : [];
    } catch (error) {
      log(`[bot] hook source=${source} listAutomations failed: ${error?.message || error}`);
    }
    const matched = (Array.isArray(rules) ? rules : []).filter((rule) => ruleMatchesEvent(rule, {source, eventName, event}));
    state.hooks[source] = {lastEventAt: stamp, lastStatus: matched.length ? 'dispatched' : 'ignored'};
    persistState(state);
    for (const rule of matched) scheduleDispatch(rule, event, {origin: `hook:${source}`});
    log(`[bot] hook source=${source} event=${eventName || '-'} matched=${matched.length}`);
    return {status: 202, payload: {ok: true, accepted: true}};
  }

  // ---- GitHub 轮询 ----

  function listEnabledGithubRules() {
    if (!store || typeof store.listAutomations !== 'function') return [];
    let rules = [];
    try {
      rules = store.listAutomations({kind: 'event'});
    } catch (error) {
      log(`[bot] github poll listAutomations failed: ${error?.message || error}`);
      return [];
    }
    return (Array.isArray(rules) ? rules : []).filter((rule) => {
      if (!rule || rule.kind !== 'event' || rule.active !== true) return false;
      const trigger = isPlainObject(rule.trigger) ? rule.trigger : {};
      if (String(trigger.source || '').trim().toLowerCase() !== 'github') return false;
      const eventName = String(trigger.event || '').trim().toLowerCase();
      return GITHUB_EVENTS.includes(eventName);
    });
  }

  async function resolveRuleRepo(rule) {
    const trigger = isPlainObject(rule?.trigger) ? rule.trigger : {};
    const filter = isPlainObject(trigger.filter) ? trigger.filter : {};
    const explicit = normalizeRepoSpec(filter.repo);
    if (explicit) return explicit;
    if (!store || typeof store.getBot !== 'function' || typeof resolveRepo !== 'function') return '';
    let bot = null;
    try {
      bot = store.getBot(rule.botId);
    } catch {
      bot = null;
    }
    const workspace = String(bot?.workspace || '').trim();
    if (!workspace) return '';
    try {
      return normalizeRepoSpec(await resolveRepo(workspace));
    } catch {
      return '';
    }
  }

  async function fetchGitHubEvents({repo, sinceMs, eventTypes}) {
    if (typeof ghApi !== 'function') throw new Error('GitHub 轮询不可用（缺少 gh api）');
    const encodedRepo = repo.split('/').map((part) => encodeURIComponent(part)).join('/');
    const sinceIso = new Date(Math.max(0, Number(sinceMs) || 0)).toISOString();
    const wants = (name) => eventTypes.has(name);
    const events = [];
    if (wants('issue_opened') || wants('pr_opened') || wants('pr_merged')) {
      const params = new URLSearchParams({
        state: 'all', sort: 'updated', direction: 'desc', since: sinceIso, per_page: '100'
      });
      const res = await ghApi([`repos/${encodedRepo}/issues?${params.toString()}`, '--method', 'GET']);
      if (!res || res.ok !== true) throw new Error(res?.message || '拉取 issues 失败');
      events.push(...mapGitHubIssueItems(Array.isArray(res.data) ? res.data : [], {repo, sinceMs, eventTypes}));
    }
    if (wants('issue_comment')) {
      const params = new URLSearchParams({
        sort: 'updated', direction: 'desc', since: sinceIso, per_page: '100'
      });
      const res = await ghApi([`repos/${encodedRepo}/issues/comments?${params.toString()}`, '--method', 'GET']);
      if (!res || res.ok !== true) throw new Error(res?.message || '拉取 comments 失败');
      events.push(...mapGitHubCommentItems(Array.isArray(res.data) ? res.data : [], {repo, sinceMs}));
    }
    if (wants('ci_failed')) {
      const res = await ghApi([`repos/${encodedRepo}/actions/runs?per_page=50`, '--method', 'GET']);
      if (!res || res.ok !== true) throw new Error(res?.message || '拉取 workflow runs 失败');
      events.push(...mapGitHubWorkflowRuns(res.data, {repo, sinceMs}));
    }
    return events;
  }

  async function pollOnce() {
    if (polling) return {busy: true, polled: [], dispatched: 0, errors: []};
    polling = true;
    pollingPromise = (async () => {
      const rules = listEnabledGithubRules();
      const summary = {polled: [], dispatched: 0, errors: []};
      if (!rules.length) return {...summary, skipped: 'no_rules'};
      const nowMs = clock();
      const groups = new Map(); // repoKey(lower) → {repo, rules}
      for (const rule of rules) {
        const repo = normalizeRepoSpec(await resolveRuleRepo(rule));
        if (!repo) {
          log(`[bot] github poll skipped rule=${rule.id}: repo unresolved`);
          continue;
        }
        const key = repo.toLowerCase();
        if (!groups.has(key)) groups.set(key, {repo, rules: []});
        groups.get(key).rules.push(rule);
      }
      for (const [key, group] of groups) {
        const backoff = backoffByRepo.get(key);
        if (backoff && backoff.nextAt > nowMs) continue;
        // 游标：首次见到该 repo 时 since = 规则启用时间（updatedAt/createdAt），
        // 不回放历史；若规则早于本轮轮询（例如 M4 上线前创建的旧规则），以当前时间
        // 为起点，避免回放陈年事件。之后只增不减。
        let sinceMs = 0;
        {
          const state = readEventState();
          const entry = state.repos[key];
          const existing = Number(entry?.since) || 0;
          if (existing > 0) {
            sinceMs = existing;
          } else {
            const stamps = group.rules
              .map((rule) => Number(rule.updatedAt) || Number(rule.createdAt) || 0)
              .filter((value) => Number.isFinite(value) && value > 0);
            const latest = stamps.length ? Math.max(...stamps) : nowMs;
            // 仅在「刚启用」（一个轮询周期内）时使用规则启用时间；更早的旧规则以 now 起步。
            const effective = latest >= nowMs - pollInterval ? latest : nowMs;
            sinceMs = Math.max(1, Math.min(nowMs, effective));
            state.repos[key] = {since: sinceMs, seenEventKeys: entry?.seenEventKeys || []};
            writeEventState(state);
            log(`[bot] github poll repo=${group.repo} cursor initialized`);
          }
        }
        const eventTypes = new Set();
        for (const rule of group.rules) {
          const name = String(rule.trigger?.event || '').trim().toLowerCase();
          if (name) eventTypes.add(name);
        }
        let fetched = [];
        try {
          fetched = await fetchGitHubEvents({repo: group.repo, sinceMs, eventTypes});
        } catch (error) {
          const failures = (backoff?.failures || 0) + 1;
          const delay = Math.min(backoffCap, pollInterval * 2 ** failures);
          backoffByRepo.set(key, {failures, nextAt: clock() + delay});
          const message = String(error?.message || error).replace(/\s+/g, ' ').slice(0, 200);
          log(`[bot] github poll failed repo=${group.repo} failures=${failures} retryIn=${delay}ms: ${message}`);
          summary.errors.push({repo: group.repo, failures, retryInMs: delay, message});
          continue;
        }
        backoffByRepo.delete(key);
        // 应用结果（重新读盘再同步改写，避免与并发 webhook 写入相互覆盖）。
        const state = readEventState();
        const entry = state.repos[key] || {since: sinceMs, seenEventKeys: []};
        const seen = pushSeenList(entry.seenEventKeys);
        const modeOn = isBotModeOn();
        let dispatched = 0;
        for (const item of fetched) {
          const eventKey = String(item?.eventKey || '').trim();
          const event = item?.event;
          if (!eventKey || !isPlainObject(event)) continue;
          if (seen.includes(eventKey)) continue;
          pushSeen(seen, eventKey);
          if (!modeOn) continue; // Bot 模式关闭：推进游标/去重集合，不派发、不补跑
          const matched = group.rules.filter((rule) => ruleMatchesEvent(rule, {
            source: 'github', eventName: event.event, event, repo: group.repo
          }));
          for (const rule of matched) {
            scheduleDispatch(rule, event, {origin: 'github'});
            dispatched += 1;
          }
        }
        entry.seenEventKeys = seen;
        entry.since = Math.max(Number(entry.since) || 0, sinceMs, nowMs);
        state.repos[key] = entry;
        writeEventState(state);
        summary.polled.push({repo: group.repo, events: fetched.length, dispatched});
        summary.dispatched += dispatched;
        log(`[bot] github poll repo=${group.repo} events=${fetched.length} dispatched=${dispatched} mode=${modeOn ? 'on' : 'off'}`);
      }
      return summary;
    })();
    try {
      return await pollingPromise;
    } finally {
      polling = false;
      pollingPromise = null;
    }
  }

  function start() {
    if (started) return {already: true};
    started = true;
    intervalHandle = pollTimers.setInterval(() => {
      void pollOnce().catch((error) => log(`[bot] github poll failed: ${error?.message || error}`));
    }, pollInterval);
    try {
      intervalHandle?.unref?.();
    } catch {
      // 忽略
    }
    return {started: true};
  }

  function stop() {
    started = false;
    if (intervalHandle !== null) {
      try {
        pollTimers.clearInterval(intervalHandle);
      } catch {
        // 忽略
      }
      intervalHandle = null;
    }
  }

  function isRunning() {
    return started;
  }

  // ---- 渠道连接（GitHub，MVP：仅探测本机 gh 登录状态，无浏览器 OAuth）----

  async function connectorStatus() {
    if (typeof ghAuthStatus !== 'function') {
      return {github: {connected: false, account: '', available: false, reason: 'unavailable', message: '无法探测本机 GitHub 登录状态'}};
    }
    const status = await ghAuthStatus();
    const github = {
      connected: status?.connected === true,
      account: String(status?.account || '')
    };
    if (status?.reason) github.reason = String(status.reason);
    if (status?.message) github.message = String(status.message);
    if (status?.available === false) github.available = false;
    return {github};
  }

  async function connectGitHub() {
    const {github} = await connectorStatus();
    if (github.connected) return {github};
    if (github.available === false || github.reason === 'gh_missing') {
      throw new BotEventsError(424, 'gh_missing', github.message || '未安装 GitHub CLI（gh），请在电脑上安装并登录后重试');
    }
    if (github.reason === 'gh_unauthenticated') {
      throw new BotEventsError(409, 'gh_unauthenticated', github.message || '请先在本机执行 gh auth login 登录 GitHub');
    }
    throw new BotEventsError(502, 'github_unavailable', github.message || '连接 GitHub 失败，请稍后重试');
  }

  return {
    hooksFile,
    eventStateFile,
    readHooks,
    readEventState,
    hasSource,
    listHooks,
    setHookEnabled,
    rotateHookSecret,
    handleInboundHook,
    pollOnce,
    start,
    stop,
    isRunning,
    waitForIdle,
    connectorStatus,
    connectGitHub,
    isPolling: () => polling,
    pendingCount: () => pendingDispatches.size
  };
}

function pushSeenList(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((item) => typeof item === 'string' && item).slice(-EVENT_STATE_SEEN_LIMIT);
}

export default createBotEvents;
