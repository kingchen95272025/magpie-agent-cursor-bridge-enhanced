import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {readTimeline} from '../lib/timeline.js';
import {version} from '../version.js';
import {tailFile, redact, classify, extractAssociations} from './diagnostics.js';

// Per-Run diagnostics export (issue #62): the bridge asks the native engine for
// one Run's ownership, provider calls, tool rounds and route trace, then joins
// the local timeline, engine.log associations and hints into one redacted JSON
// document that can be attached to a bug report. Request and response bodies
// stay in bridge.db; the engine report omits them too.
//
// `POST /api/diagnostics` with {run} writes the document next to the full
// bundle, and `node bridge.js run-report <run_id>` prints it from the CLI.

export const FIELD_LIMIT = 400;
// Timeline events are joined around the Run window; supervisor transitions run
// on a two-second poll and are timestamped on the same clock as run rows.
const TIMELINE_WINDOW_MS = 60_000;
const ASSOCIATION_TAIL_LINES = 2000;
const ASSOCIATION_TAIL_BYTES = 2 * 1024 * 1024;
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// The engine report carries error messages, request URLs and model names. Run
// them through the same redaction as the diagnostics bundle and cap long
// strings so one error body cannot dominate the export.
function sanitize(value, depth = 0) {
  if (typeof value === 'string') return redact(value).slice(0, FIELD_LIMIT);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 8) return undefined;
  if (Array.isArray(value)) {
    return value
      .slice(0, 500)
      .map((entry) => sanitize(entry, depth + 1))
      .filter((entry) => entry !== undefined);
  }
  const clean = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue;
    const next = sanitize(entry, depth + 1);
    if (next !== undefined) clean[key] = next;
  }
  return clean;
}

async function fetchEngineReport(base, runId, {timeoutMs, fetchImpl}) {
  let response;
  try {
    response = await fetchImpl(`${base}/__byok-api__/runs/${encodeURIComponent(runId)}`, {
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    throw new Error(`无法连接桥接引擎（${base}）：${error?.message || error}`);
  }
  let payload = null;
  try { payload = await response.json(); } catch { /* non-JSON body handled below */ }
  if (response.status === 404) {
    const error = new Error(
      `未找到 Run ${runId}，或当前引擎不支持按 Run 导出（需要引擎 0.2.65 及以上）；请确认 Run ID 后重试`
    );
    error.statusCode = 404;
    throw error;
  }
  if (!response.ok) {
    throw new Error(`引擎返回 HTTP ${response.status}${payload?.message ? `：${payload.message}` : ''}`);
  }
  if (!payload || typeof payload.report !== 'object' || payload.report === null) {
    throw new Error('引擎返回了无法识别的 Run 报告');
  }
  return payload.report;
}

function filterAssociations(extracted, keys, conversationId) {
  let requests = extracted.requests.filter((entry) => keys.has(entry.requestId));
  let toolCalls = extracted.toolCalls.filter((entry) => !entry.requestId || keys.has(entry.requestId));
  let matchedBy = 'request';
  if (!requests.length && !toolCalls.length && conversationId) {
    requests = extracted.requests.filter((entry) => entry.conversationId === conversationId);
    toolCalls = extracted.toolCalls.filter((entry) => entry.conversationId === conversationId);
    matchedBy = requests.length || toolCalls.length ? 'conversation' : 'none';
  }
  return {requests, toolCalls, truncated: Boolean(extracted.truncated), matchedBy};
}

export async function buildRunReport({
  root,
  repoRoot = packageRoot,
  backend = null,
  runId,
  timeoutMs = 5000,
  fetchImpl = fetch,
  now = Date.now()
} = {}) {
  const id = String(runId ?? '').trim();
  if (!id) throw new Error('缺少 Run ID');
  const status = readJson(path.join(root, 'status.json')) || {};
  const base = String(backend || status.backend || '').replace(/\/+$/, '');
  if (!base) {
    throw new Error('桥接引擎未运行：status.json 中没有 backend 地址，无法导出 Run 报告');
  }
  const report = await fetchEngineReport(base, id, {timeoutMs, fetchImpl});
  const run = report.run || {};
  const createdAt = Number(run.created_at_ms);
  const updatedAt = Number(run.updated_at_ms);
  const from = Number.isFinite(createdAt) ? createdAt - TIMELINE_WINDOW_MS : null;
  const to = Number.isFinite(updatedAt) ? updatedAt + TIMELINE_WINDOW_MS : null;
  const timeline = readTimeline(root).events.filter((event) => {
    if (from === null || to === null) return true;
    const at = Date.parse(event.at);
    return Number.isFinite(at) && at >= from && at <= to;
  });
  let associations = {requests: [], toolCalls: [], truncated: false, matchedBy: 'none'};
  let hints = [];
  try {
    const tail = tailFile(path.join(root, 'engine.log'), {
      lines: ASSOCIATION_TAIL_LINES,
      maxBytes: ASSOCIATION_TAIL_BYTES
    });
    if (tail.exists) {
      hints = classify(tail.text);
      const extracted = extractAssociations(redact(tail.text));
      const keys = new Set([id, String(run.cursor_request_id || '')].filter(Boolean));
      const conversationId = typeof run.conversation_id === 'string' ? run.conversation_id : '';
      associations = filterAssociations(extracted, keys, conversationId);
    }
  } catch { /* engine.log is best-effort; the engine report still stands */ }
  const integrity = readJson(path.join(repoRoot, 'integrity.json'));
  return sanitize({
    ok: true,
    kind: 'run-report',
    generated: new Date(now).toISOString(),
    versions: {plugin: version, engine: integrity?.engineVersion || null},
    runId: id,
    engine: report,
    timeline,
    associations,
    hints,
    redacted: true
  });
}
