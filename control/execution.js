import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {sqlite, quoteText, quoteIdent} from './database.js';

// Live execution trace for the console's standalone 执行过程 page.
//
// The native engine already persists everything Grok Build (Cursor) does on
// its way through the bridge: conversations, runs, tool rounds (thinking +
// text), tool calls (arguments + results) and model call timings. This module
// only reads bridge.db (same read-only sqlite3 path as database.js) and folds
// those rows into a viewer-friendly timeline. It never writes and never talks
// to the engine, so polling it cannot disturb a running conversation.
//
// Field caps keep one poll cheap: a single long Opus thinking block can reach
// 78K characters and a Read result 50K. SQL truncates per field (never the
// JSON blob itself, which would corrupt it) and reports the original length so
// the page can say what was cut.

const PROJECT_LIMIT_DEFAULT = 5;
const PROJECT_LIMIT_MAX = 100;
const NO_PROJECT_KEY = '__none__';
const PROJECT_QUERY_CHUNK = 200;
const FIELD_CAP = 32768;
const QUERY_CAP = 16384;
const TITLE_CAP = 96;
const ERROR_CAP = 1000;
const SUMMARY_CAP = 500;
const CONVERSATION_ID = /^[A-Za-z0-9_.:-]{1,160}$/;

const TEXT_EXPR = "CASE WHEN json_valid(payload_json) THEN COALESCE(json_extract(payload_json,'$.content.parts[0].text'),'') ELSE '' END";

function parseRows(output) {
  const text = String(output || '').trim();
  if (!text) return [];
  try {
    const value = JSON.parse(text);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

export function isMissingSchema(error) {
  return /no such table|no such column/i.test(String(error?.message || error));
}

function query(dbPath, sql, extra = {}) {
  return sqlite(dbPath, sql, {readonly: true, json: true, timeout: 15000, ...extra}).then(parseRows);
}

// User-message image parts are stored by the engine as base64 inside
// messages.payload_json next to the text part. Trace polling must never carry
// those bytes (the page only needs a count/mime per step); the dedicated image
// endpoint reads one part on demand.
const MESSAGE_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const MESSAGE_IMAGE_MAX_BASE64 = 48 * 1024 * 1024;

export async function readMessageImage(dbPath, {conversationId, messageId, index = 0} = {}) {
  if (!validConversationId(conversationId)) return null;
  const message = String(messageId || '');
  if (!message || message.length > 300 || /[\u0000-\u001f]/.test(message)) return null;
  const offset = Number(index);
  if (!Number.isInteger(offset) || offset < 0 || offset > 63) return null;
  const q = quoteText(conversationId);
  const mq = quoteText(message);
  let rows;
  try {
    rows = await query(dbPath, `SELECT COALESCE(json_extract(p.value,'$.mime_type'), json_extract(p.value,'$.mimeType'), '') AS mime_type,
        COALESCE(json_extract(p.value,'$.data'), '') AS data
      FROM messages m,
           json_each(CASE WHEN json_valid(m.payload_json) AND json_type(m.payload_json,'$.content.parts')='array'
                          THEN json_extract(m.payload_json,'$.content.parts') ELSE '[]' END) p
      WHERE m.conversation_id = ${q} AND m.message_id = ${mq} AND m.role = 'user'
        AND json_extract(p.value,'$.type') = 'image'
      ORDER BY p.key LIMIT 1 OFFSET ${offset};`, {maxBuffer: 64 * 1024 * 1024});
  } catch (error) {
    if (isMissingSchema(error)) return null;
    throw error;
  }
  const row = rows[0];
  if (!row) return null;
  const mimeType = String(row.mime_type || '').trim().toLowerCase();
  if (!MESSAGE_IMAGE_MIMES.has(mimeType)) return null;
  const encoded = String(row.data || '').trim();
  if (!encoded || encoded.length > MESSAGE_IMAGE_MAX_BASE64) return null;
  const data = Buffer.from(encoded, 'base64');
  if (!data.length) return null;
  return {mimeType, data};
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseTokenCount(value) {
  const match = /^(\d+(?:\.\d+)?)\s*([kmg])?$/i.exec(String(value ?? '').trim());
  if (!match) return 0;
  const unit = String(match[2] || '').toLowerCase();
  const multiplier = unit === 'g' ? 1e9 : unit === 'm' ? 1e6 : unit === 'k' ? 1e3 : 1;
  return Math.round(Number(match[1]) * multiplier);
}

function booleanOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const text = String(value).trim().toLowerCase();
  if (['1', 'true', 'on', 'yes'].includes(text)) return true;
  if (['0', 'false', 'off', 'no'].includes(text)) return false;
  return null;
}

// Model presets (context window / default effort / fast) live in model_configs
// on newer engines; older databases may not have the table or preset columns,
// so every probe degrades to an empty list instead of breaking the trace.
async function readModelConfigs(dbPath) {
  try {
    return await query(dbPath, `SELECT model_id, display_name, context_window_tokens, preset_context, preset_effort, preset_fast FROM model_configs;`);
  } catch (error) {
    if (!isMissingSchema(error)) return [];
    try {
      return await query(dbPath, `SELECT model_id, display_name, context_window_tokens FROM model_configs;`);
    } catch { return []; }
  }
}

function modelConfigFor(rows, {modelId = '', modelName = ''} = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const id = String(modelId || '').trim();
  const name = String(modelName || '').trim();
  return list.find((row) => id && String(row.model_id || '') === id)
    || list.find((row) => name && String(row.display_name || '') === name)
    || list.find((row) => name && row.display_name && (name.startsWith(`${row.display_name} ·`) || name.startsWith(`${row.display_name}·`)))
    || null;
}

function validConversationId(id) {
  return CONVERSATION_ID.test(String(id || ''));
}

// Returns the text actually fetched by SQL plus whether the row was cut and
// the full original length (0 when unknown).
function cappedField(raw, length) {
  const text = raw === null || raw === undefined ? '' : String(raw);
  const total = Math.max(Number(length) || 0, text.length);
  return {text, truncated: total > text.length, length: total};
}

function cleanLine(value, cap = 140) {
  const line = String(value || '').replace(/\s+/g, ' ').trim();
  return line.length > cap ? `${line.slice(0, cap)}…` : line;
}

export function extractUserQuery(text) {
  const raw = String(text || '');
  const match = /<user_query>([\s\S]*?)<\/user_query>/.exec(raw);
  if (match) return match[1].trim();
  const open = raw.indexOf('<user_query>');
  if (open >= 0) return raw.slice(open + '<user_query>'.length).replace(/<\/user_query>\s*$/, '').trim();
  return '';
}

function snippet(text, cap = TITLE_CAP) {
  const line = String(text || '').replace(/\s+/g, ' ').trim();
  return line.length > cap ? `${line.slice(0, cap)}…` : line;
}

function firstLine(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    if (line.trim()) return line.trim();
  }
  return '';
}

function shortPath(value) {
  const path = String(value || '').trim();
  if (!path) return '';
  const parts = path.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 3) return path;
  // Keep the tail so the file name stays visible when CSS ellipsis cuts it.
  return `…/${parts.slice(-3).join('/')}`;
}

// One-line argument summary shown on the collapsed tool row. Falls back to the
// first string argument for tools this list does not know (MCP tools, etc.).
export function toolSummary(name, argsText) {
  const tool = String(name || '');
  const raw = String(argsText || '');
  let args = null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
  } catch { /* malformed arguments stay visible in the expanded body */ }
  const pick = (...keys) => {
    for (const key of keys) {
      const value = args?.[key];
      if (typeof value === 'string' && value.trim()) return value;
    }
    return '';
  };
  const clean = (value, cap = 140) => cleanLine(value, cap);
  if (tool === 'Shell') return clean(firstLine(pick('command')));
  if (tool === 'Read') return clean(shortPath(pick('path', 'file_path')));
  if (tool === 'Write') return clean(shortPath(pick('path', 'file_path')));
  if (tool === 'StrReplace') return clean(shortPath(pick('path', 'file_path')));
  if (tool === 'Delete') return clean(shortPath(pick('path', 'file_path')));
  if (tool === 'Grep') {
    const pattern = pick('pattern');
    const where = shortPath(pick('path'));
    return clean(pattern ? (where ? `${pattern} · ${where}` : pattern) : where);
  }
  if (tool === 'Glob') {
    const pattern = pick('glob_pattern', 'pattern');
    const where = shortPath(pick('target_directory', 'path'));
    return clean(pattern ? (where ? `${pattern} · ${where}` : pattern) : where);
  }
  if (tool === 'Task') return clean(pick('description') || pick('prompt'), 120);
  if (tool === 'WebSearch') return clean(pick('search_term', 'query'));
  if (tool === 'WebFetch') return clean(pick('url'));
  if (tool === 'AskQuestion') {
    const question = args?.questions?.[0]?.question || args?.questions?.[0]?.title || '';
    return clean(question || raw, 120);
  }
  for (const key of ['description', 'command', 'path', 'file_path', 'query', 'pattern', 'url', 'prompt', 'title', 'name']) {
    const value = pick(key);
    if (value) return clean(value, 120);
  }
  if (args) {
    for (const value of Object.values(args)) {
      if (typeof value === 'string' && value.trim()) return clean(value, 120);
    }
    if (Object.keys(args).length) return clean(JSON.stringify(args), 120);
    return '';
  }
  return clean(raw, 120);
}

function runtimeQuerySql(list, cap) {
  return `SELECT conversation_id, message_id, created_at_ms, substr(text, instr(text,'<user_query>'), ${cap}) AS query_raw
    FROM (SELECT conversation_id, message_id, created_at_ms, ${TEXT_EXPR} AS text FROM messages
      WHERE conversation_id IN (${list}) AND role='user' AND origin='runtime' AND instr(payload_json,'<user_query>')>0)
    WHERE instr(text,'<user_query>')>0
    ORDER BY conversation_id, created_at_ms, message_id;`;
}

function promptQuerySql(list, cap) {
  return `SELECT conversation_id, message_id, created_at_ms, substr(text, 1, ${cap}) AS text_raw
    FROM (SELECT conversation_id, message_id, created_at_ms, ${TEXT_EXPR} AS text FROM messages
      WHERE conversation_id IN (${list}) AND role='user' AND origin='prompt')
    ORDER BY conversation_id, created_at_ms, message_id;`;
}

function assistantField(name, cap, mode = 'substr') {
  const expr = `json_extract(assistant_json,'$.${name}')`;
  const value = mode === 'plain'
    ? `COALESCE(${expr},'')`
    : mode === 'length'
      ? `COALESCE(length(${expr}),0)`
      : `COALESCE(substr(${expr},1,${cap}),'')`;
  return `CASE WHEN json_valid(assistant_json) THEN ${value} ELSE ${mode === 'length' ? '0' : "''"} END AS ${name}${mode === 'length' ? '_length' : ''}`;
}

// Agent tool arguments live in JSON, and a Write/Shell payload can exceed the
// 32K display cap; parsing a truncated JSON string would lose the file path
// and contents. SQLite extracts the fields the viewer needs before the cap,
// with the original length alongside so the page can mark truncation.
const ARG_TEXT_FIELDS = [
  ['path', 1000], ['contents', FIELD_CAP], ['old_string', FIELD_CAP], ['new_string', FIELD_CAP],
  ['command', FIELD_CAP], ['description', 500], ['prompt', FIELD_CAP], ['pattern', 1000],
  ['glob_pattern', 1000], ['target_directory', 1000], ['url', 1000], ['search_term', 1000],
  ['query', 4000], ['questions', 16000], ['todos', 16000], ['sql', 4000],
  ['current_step', 500], ['completed_subtitle', 500], ['final_summary', 4000],
  ['title', 500], ['timezone', 120], ['database', 200], ['table', 200]
];

function argumentsFieldsSql() {
  const valid = 'json_valid(rc.arguments_json)';
  const expr = (key) => `json_extract(rc.arguments_json,'$.${key}')`;
  const parts = [];
  for (const [key, cap] of ARG_TEXT_FIELDS) {
    parts.push(`'${key}', substr(COALESCE(CASE WHEN ${valid} THEN ${expr(key)} END,''),1,${cap})`);
    parts.push(`'${key}Length', COALESCE(CASE WHEN ${valid} THEN length(${expr(key)}) END,0)`);
  }
  for (const key of ['offset', 'limit', 'replace_all', 'merge']) {
    parts.push(`'${key}', CASE WHEN ${valid} THEN ${expr(key)} END`);
  }
  // Line count of the full (possibly capped) file contents for Write cards.
  const contents = `COALESCE(${expr('contents')},'')`;
  parts.push(`'contentsLines', CASE WHEN ${valid} THEN (length(${contents}) - length(replace(${contents}, char(10), '')) + CASE WHEN length(${contents})>0 AND substr(${contents},-1,1) <> char(10) THEN 1 ELSE 0 END) ELSE 0 END`);
  return `CASE WHEN ${valid} THEN json_object(${parts.join(', ')}) ELSE NULL END AS arguments_fields`;
}

function normalizeFields(rawJson) {
  let obj = {};
  try {
    const parsed = JSON.parse(rawJson || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) obj = parsed;
  } catch { /* malformed fields degrade to empty */ }
  const text = (key) => {
    const value = typeof obj[key] === 'string' ? obj[key] : '';
    const length = Math.max(Number(obj[`${key}Length`]) || 0, value.length);
    return {text: value, truncated: length > value.length, length};
  };
  const plain = (key) => (typeof obj[key] === 'string' ? obj[key] : '');
  const numeric = (key) => {
    const value = obj[key];
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  return {
    path: plain('path'),
    contents: text('contents'),
    oldString: text('old_string'),
    newString: text('new_string'),
    command: text('command'),
    description: plain('description'),
    prompt: text('prompt'),
    pattern: plain('pattern'),
    globPattern: plain('glob_pattern'),
    targetDirectory: plain('target_directory'),
    url: plain('url'),
    searchTerm: plain('search_term'),
    query: plain('query'),
    offset: numeric('offset'),
    limit: numeric('limit'),
    replaceAll: Boolean(obj.replace_all),
    merge: Boolean(obj.merge),
    questionsRaw: plain('questions'),
    todosRaw: plain('todos'),
    sql: text('sql'),
    currentStep: plain('current_step'),
    completedSubtitle: plain('completed_subtitle'),
    finalSummary: text('final_summary'),
    title: plain('title'),
    timezone: plain('timezone'),
    database: plain('database'),
    table: plain('table'),
    contentsLines: Math.max(0, Math.round(Number(obj.contentsLines) || 0))
  };
}

const SUMMARY_TOOLS = new Set(['Shell', 'Read', 'Write', 'StrReplace', 'Delete', 'Grep', 'Glob', 'Task', 'WebSearch', 'WebFetch', 'AskQuestion']);

// Rebuild a small JSON object from the extracted fields so toolSummary keeps a
// single implementation even when the raw arguments were capped.
function summarySource(name, argsText, fields) {
  if (!SUMMARY_TOOLS.has(name)) return argsText;
  const args = {
    path: fields.path, command: fields.command.text, description: fields.description,
    prompt: fields.prompt.text, pattern: fields.pattern, glob_pattern: fields.globPattern,
    target_directory: fields.targetDirectory, url: fields.url, search_term: fields.searchTerm,
    query: fields.query
  };
  if (name === 'AskQuestion') {
    try { args.questions = JSON.parse(fields.questionsRaw || '[]'); } catch { args.questions = []; }
  }
  return JSON.stringify(args);
}

// Project -> conversation grouping. A conversation's project is the
// "Workspace Path: ..." line of its first user prompt. The raw payload is cut
// with SQLite substr + instr (no JSON parse: parsing 40 × 380K prompt bodies
// costs ~450ms, while the raw scan takes ~24ms) and the JSON string prefix is
// decoded here.
function decodeJsonStringPrefix(raw) {
  const text = String(raw || '');
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = text[i + 1];
    if (next === undefined) break;
    if (next === 'n' || next === 'r' || next === 't' || next === '"' || next === 'b' || next === 'f') break;
    if (next === '\\') { out += '\\'; i += 1; continue; }
    if (next === '/') { out += '/'; i += 1; continue; }
    if (next === 'u') {
      const code = Number.parseInt(text.slice(i + 2, i + 6), 16);
      if (Number.isFinite(code)) {
        out += String.fromCharCode(code);
        i += 5;
        continue;
      }
    }
    out += next;
    i += 1;
  }
  return out.trim();
}

export function cleanWorkspace(raw) {
  return decodeJsonStringPrefix(raw);
}

export function projectKeyFor(workspace) {
  return workspace || NO_PROJECT_KEY;
}

export function projectNameFor(workspace) {
  if (!workspace) return '未识别项目';
  const parts = String(workspace).split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return workspace;
  return parts.slice(-2).join('/');
}

function publicSession(session) {
  return {
    id: session.id,
    title: session.title,
    running: session.running,
    status: session.status,
    activeRunId: session.activeRunId,
    runId: session.runId,
    updatedAt: session.updatedAt
  };
}

// Every main conversation, grouped by project. Each project carries all of its
// sessions sorted running-first then newest-first; callers decide how many to
// return and page the rest on demand.
async function loadMainProjects(dbPath) {
  const convRows = await query(dbPath, `SELECT c.conversation_id, c.active_run_id, c.updated_at_ms,
      (SELECT substr(m.payload_json, instr(m.payload_json,'Workspace Path: ')+16, 300)
        FROM messages m
        WHERE m.conversation_id = c.conversation_id AND m.role='user' AND m.origin='prompt'
          AND instr(m.payload_json,'Workspace Path: ')>0
        ORDER BY m.created_at_ms, m.message_id LIMIT 1) AS workspace_raw
    FROM conversations c
    WHERE EXISTS (SELECT 1 FROM runs r WHERE r.conversation_id = c.conversation_id)
      AND NOT EXISTS (
        SELECT 1 FROM messages m
        WHERE m.conversation_id = c.conversation_id AND m.role='user' AND m.origin='runtime'
          AND instr(m.payload_json,'Task subagent')>0
      )
    ORDER BY c.updated_at_ms DESC;`);
  const ids = convRows.map((row) => String(row.conversation_id || '')).filter(Boolean);
  if (!ids.length) return [];
  const runsByConversation = new Map();
  const titleByConversation = new Map();
  for (let start = 0; start < ids.length; start += PROJECT_QUERY_CHUNK) {
    const list = ids.slice(start, start + PROJECT_QUERY_CHUNK).map(quoteText).join(', ');
    const [runRows, queryRows, promptRows] = await Promise.all([
      query(dbPath, `SELECT run_id, conversation_id, status, created_at_ms, updated_at_ms FROM runs WHERE conversation_id IN (${list}) ORDER BY created_at_ms, run_id;`),
      query(dbPath, runtimeQuerySql(list, 512)),
      query(dbPath, promptQuerySql(list, 512))
    ]);
    for (const row of runRows) {
      const id = String(row.conversation_id || '');
      if (!runsByConversation.has(id)) runsByConversation.set(id, []);
      runsByConversation.get(id).push({
        id: String(row.run_id || ''),
        status: String(row.status || 'unknown'),
        createdAt: Number(row.created_at_ms) || 0,
        updatedAt: Number(row.updated_at_ms) || 0
      });
    }
    for (const row of queryRows) {
      const id = String(row.conversation_id || '');
      if (titleByConversation.has(id)) continue;
      const text = extractUserQuery(row.query_raw);
      if (text) titleByConversation.set(id, snippet(text));
    }
    for (const row of promptRows) {
      const id = String(row.conversation_id || '');
      if (titleByConversation.has(id)) continue;
      const text = String(row.text_raw || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      titleByConversation.set(id, snippet(text) || '（无用户输入）');
    }
  }
  const groups = new Map();
  for (const row of convRows) {
    const id = String(row.conversation_id || '');
    const runs = runsByConversation.get(id) || [];
    const latest = runs[runs.length - 1] || null;
    const running = runs.some((run) => run.status === 'running');
    const updatedAt = Math.max(Number(row.updated_at_ms) || 0, ...runs.map((run) => run.updatedAt));
    const workspace = cleanWorkspace(row.workspace_raw);
    const key = projectKeyFor(workspace);
    if (!groups.has(key)) groups.set(key, {key, path: workspace, name: projectNameFor(workspace), sessions: []});
    groups.get(key).sessions.push({
      workspace,
      id,
      title: titleByConversation.get(id) || '（无用户输入）',
      running,
      status: running ? 'running' : (latest?.status || 'unknown'),
      activeRunId: row.active_run_id ? String(row.active_run_id) : null,
      runId: row.active_run_id ? String(row.active_run_id) : (latest?.id || ''),
      updatedAt
    });
  }
  const projects = [];
  for (const group of groups.values()) {
    group.sessions.sort((a, b) => Number(b.running) - Number(a.running) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    projects.push({
      key: group.key,
      name: group.name,
      path: group.path,
      total: group.sessions.length,
      running: group.sessions.some((session) => session.running),
      updatedAt: group.sessions.reduce((max, session) => Math.max(max, session.updatedAt), 0),
      sessions: group.sessions.map(publicSession)
    });
  }
  projects.sort((a, b) => Number(b.running) - Number(a.running) || b.updatedAt - a.updatedAt || a.key.localeCompare(b.key));
  return projects;
}

function pickDefaultMain(projects) {
  let best = null;
  for (const project of projects) {
    for (const session of project.sessions) {
      if (!best
        || Number(session.running) > Number(best.running)
        || (session.running === best.running && session.updatedAt > best.updatedAt)
        || (session.running === best.running && session.updatedAt === best.updatedAt && session.id < best.id)) {
        best = session;
      }
    }
  }
  return best?.id || '';
}

function clampProjectLimit(value) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return PROJECT_LIMIT_DEFAULT;
  return Math.min(PROJECT_LIMIT_MAX, n);
}

// First page of every project (default 15 sessions per project). Ordering is
// running projects first, then newest activity; sessions inside a project keep
// running-first then newest-first so the active conversation stays on top.
export async function readExecutionProjects(dbPath, {limitPerProject = PROJECT_LIMIT_DEFAULT} = {}) {
  if (!fs.existsSync(dbPath)) return {exists: false, projects: []};
  const cap = clampProjectLimit(limitPerProject);
  const projects = await loadMainProjects(dbPath);
  return {
    exists: true,
    projects: projects.map((project) => ({...project, sessions: project.sessions.slice(0, cap)}))
  };
}

// Next page for one project ("加载更多"). Offset is the number of sessions the
// page already shows for that project; total stays in the project summary.
export async function readExecutionProjectSessions(dbPath, {project = '', offset = 0, limit = PROJECT_LIMIT_DEFAULT} = {}) {
  const off = Math.max(0, Math.floor(Number(offset)) || 0);
  const cap = clampProjectLimit(limit);
  if (!fs.existsSync(dbPath)) return {project: null, sessions: [], offset: off, limit: cap, hasMore: false};
  const projects = await loadMainProjects(dbPath);
  const found = projects.find((entry) => entry.key === String(project || ''));
  if (!found) return {project: null, sessions: [], offset: off, limit: cap, hasMore: false};
  const sessions = found.sessions.slice(off, off + cap);
  const {sessions: _all, ...summary} = found;
  return {
    project: summary,
    sessions,
    offset: off,
    limit: cap,
    hasMore: off + sessions.length < found.total
  };
}

// Projects + active list + default main conversation, without reading any
// conversation trace. The overview endpoint and its memo use this directly so
// that a session switch no longer pays for a full project scan.
export async function readExecutionOverview(dbPath, {limit = PROJECT_LIMIT_DEFAULT} = {}) {
  if (!fs.existsSync(dbPath)) return {exists: false, selected: null, projects: [], active: [], allProjects: []};
  let loaded;
  try {
    loaded = await loadMainProjects(dbPath);
  } catch (error) {
    if (isMissingSchema(error)) return {exists: true, selected: null, projects: [], active: [], allProjects: []};
    throw error;
  }
  const cap = clampProjectLimit(limit);
  const projects = loaded.map((project) => ({...project, sessions: project.sessions.slice(0, cap)}));
  const active = [];
  for (const project of loaded) {
    for (const session of project.sessions) {
      if (!session.running) continue;
      active.push({...session, projectKey: project.key, projectName: project.name});
    }
  }
  active.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  return {exists: true, selected: pickDefaultMain(loaded) || null, projects, active, allProjects: loaded};
}

// ---------- main <-> subagent linking ----------
// A Task subagent runs in its own conversation. Two links exist:
//   1. the finished Task result starts with "Subagent name: ...\nSubagent ID:
//      <conversation id>" — exact and authoritative;
//   2. while the Task is still pending its result is empty, so match the Task
//      prompt against the subagent's first <user_query> (the prompt is copied
//      verbatim there) and prefer the subagent that started right after the
//      Task call.
const SUBAGENT_MARKER = 'Task subagent';
const TASK_PROMPT_HEAD = 400;
const MIN_PROMPT_MATCH = 12;

function normalizeMatchText(text) {
  return String(text || '').replace(/<\/?user_query>/g, ' ').replace(/\s+/g, ' ').trim();
}

export function promptsMatch(a, b) {
  const left = normalizeMatchText(a);
  const right = normalizeMatchText(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const head = Math.min(left.length, right.length, 120);
  return head >= 60 && left.slice(0, head) === right.slice(0, head);
}

export function subagentIdFromResult(text) {
  const match = /Subagent ID:\s*([A-Za-z0-9_.:-]{4,80})/i.exec(String(text || ''));
  return match ? match[1] : '';
}

function taskSelectSql() {
  const args = "CASE WHEN json_valid(rc.arguments_json) THEN rc.arguments_json ELSE '{}' END";
  return `SELECT r.conversation_id, tr.round_id, tr.created_at_ms AS round_at, rc.call_id, rc.call_index, rc.status, rc.completed_at_ms,
      substr(COALESCE(json_extract(${args},'$.description'),''),1,300) AS description,
      substr(COALESCE(json_extract(${args},'$.prompt'),''),1,${TASK_PROMPT_HEAD}) AS prompt_head,
      CASE WHEN instr(COALESCE(rc.result_content,''),'Subagent ID: ')>0
        THEN substr(rc.result_content, instr(rc.result_content,'Subagent ID: '), 80) ELSE '' END AS subagent_id_raw
    FROM tool_round_calls rc
    JOIN tool_rounds tr ON tr.round_id = rc.round_id
    JOIN runs r ON r.run_id = tr.run_id
    WHERE rc.name = 'Task'`;
}

function taskFromRow(row) {
  return {
    conversationId: String(row.conversation_id || ''),
    roundId: String(row.round_id || ''),
    callId: String(row.call_id || ''),
    index: Number(row.call_index) || 0,
    description: String(row.description || '').trim(),
    promptHead: String(row.prompt_head || ''),
    status: String(row.status || ''),
    roundAt: Number(row.round_at) || 0,
    completedAt: numberOrNull(row.completed_at_ms),
    resultId: subagentIdFromResult(row.subagent_id_raw)
  };
}

async function readTaskCalls(dbPath, conversationId) {
  const rows = await query(dbPath, `${taskSelectSql()}
    AND r.conversation_id = ${quoteText(conversationId)}
    ORDER BY tr.created_at_ms, rc.call_index;`);
  return rows.map(taskFromRow);
}

// Tasks already captured in the trace steps (avoids a second Task query when
// the current conversation is the main one).
function tasksFromSteps(steps) {
  const tasks = [];
  for (const step of steps) {
    if (step.kind !== 'round') continue;
    for (const call of step.calls || []) {
      if (call.name !== 'Task') continue;
      let args = {};
      try {
        const parsed = JSON.parse(call.args?.text || '{}');
        if (parsed && typeof parsed === 'object') args = parsed;
      } catch { /* malformed arguments simply cannot be linked by prompt */ }
      tasks.push({
        conversationId: '',
        roundId: step.id,
        callId: call.id,
        index: call.index,
        description: String(args.description || '').trim(),
        promptHead: String(args.prompt || '').slice(0, TASK_PROMPT_HEAD),
        status: call.status,
        roundAt: step.at,
        completedAt: call.completedAt,
        resultId: subagentIdFromResult(call.result?.text || '')
      });
    }
  }
  return tasks;
}

async function readSubagentCandidates(dbPath, {from, to, limit = 80} = {}) {
  const rows = await query(dbPath, `SELECT c.conversation_id, c.updated_at_ms
    FROM conversations c
    WHERE c.updated_at_ms >= ${Math.floor(from)} AND c.updated_at_ms <= ${Math.floor(to)}
      AND EXISTS (
        SELECT 1 FROM messages m
        WHERE m.conversation_id = c.conversation_id AND m.role='user' AND m.origin='runtime'
          AND instr(m.payload_json,'${SUBAGENT_MARKER}')>0
      )
    ORDER BY c.updated_at_ms DESC LIMIT ${limit};`);
  const ids = rows.map((row) => String(row.conversation_id || '')).filter(Boolean);
  if (!ids.length) return [];
  const list = ids.map(quoteText).join(', ');
  const [queryRows, runRows] = await Promise.all([
    query(dbPath, runtimeQuerySql(list, TASK_PROMPT_HEAD)),
    query(dbPath, `SELECT run_id, conversation_id, status, created_at_ms FROM runs WHERE conversation_id IN (${list}) ORDER BY created_at_ms, run_id;`)
  ]);
  const firstQuery = new Map();
  for (const row of queryRows) {
    const id = String(row.conversation_id || '');
    if (firstQuery.has(id)) continue;
    const text = extractUserQuery(row.query_raw);
    if (text) firstQuery.set(id, text);
  }
  const runsByConversation = new Map();
  for (const row of runRows) {
    const id = String(row.conversation_id || '');
    if (!runsByConversation.has(id)) runsByConversation.set(id, []);
    runsByConversation.get(id).push({status: String(row.status || 'unknown'), createdAt: Number(row.created_at_ms) || 0});
  }
  return rows.map((row) => {
    const id = String(row.conversation_id || '');
    const runs = runsByConversation.get(id) || [];
    const running = runs.some((run) => run.status === 'running');
    return {
      id,
      updatedAt: Number(row.updated_at_ms) || 0,
      createdAt: runs[0]?.createdAt || Number(row.updated_at_ms) || 0,
      query: firstQuery.get(id) || '',
      running,
      status: running ? 'running' : (runs[runs.length - 1]?.status || 'unknown')
    };
  });
}

async function readConversationStatuses(dbPath, ids) {
  const list = [...new Set(ids.filter(Boolean))].map(quoteText).join(', ');
  if (!list) return new Map();
  const rows = await query(dbPath, `SELECT c.conversation_id, c.updated_at_ms,
      EXISTS (SELECT 1 FROM runs r WHERE r.conversation_id = c.conversation_id AND r.status='running') AS running,
      (SELECT r.status FROM runs r WHERE r.conversation_id = c.conversation_id ORDER BY r.created_at_ms DESC, r.run_id DESC LIMIT 1) AS last_status
    FROM conversations c WHERE c.conversation_id IN (${list});`);
  return new Map(rows.map((row) => {
    const running = Number(row.running) > 0;
    const id = String(row.conversation_id || '');
    return [id, {updatedAt: Number(row.updated_at_ms) || 0, running, status: running ? 'running' : String(row.last_status || 'unknown')}];
  }));
}

async function linkSubagents(dbPath, conversationId, {tasks: provided = null, now = Date.now()} = {}) {
  const tasks = provided || await readTaskCalls(dbPath, conversationId);
  if (!tasks.length) return [];
  const links = new Map();
  const claimed = new Set();
  for (const task of tasks) {
    if (!task.resultId || links.has(task.callId)) continue;
    links.set(task.callId, {conversationId: task.resultId, linkedBy: 'result'});
    claimed.add(task.resultId);
  }
  const unresolved = tasks.filter((task) => !links.has(task.callId) && normalizeMatchText(task.promptHead).length >= MIN_PROMPT_MATCH);
  if (unresolved.length) {
    const times = tasks.map((task) => task.roundAt).filter(Boolean);
    const from = Math.min(...times) - 3600000;
    const to = Math.max(...tasks.map((task) => task.completedAt || task.roundAt || 0), now) + 3600000;
    const candidates = await readSubagentCandidates(dbPath, {from, to});
    for (const task of unresolved) {
      let best = null;
      let bestScore = Infinity;
      for (const candidate of candidates) {
        if (claimed.has(candidate.id)) continue;
        if (!promptsMatch(task.promptHead, candidate.query)) continue;
        // Prefer a subagent that started at/after the Task call (within a
        // minute of clock skew), then the one closest to the call time.
        const after = candidate.createdAt >= task.roundAt - 60000 ? 0 : 1e15;
        const score = after + Math.abs(candidate.createdAt - task.roundAt);
        if (score < bestScore) { bestScore = score; best = candidate; }
      }
      if (best) {
        links.set(task.callId, {conversationId: best.id, linkedBy: 'prompt'});
        claimed.add(best.id);
      }
    }
  }
  const statuses = await readConversationStatuses(dbPath, [...links.values()].map((link) => link.conversationId));
  const result = [];
  for (const task of tasks) {
    const link = links.get(task.callId);
    if (!link) continue;
    const status = statuses.get(link.conversationId);
    if (!status) continue;
    result.push({
      conversationId: link.conversationId,
      taskCallId: task.callId,
      roundId: task.roundId,
      description: task.description || '',
      title: task.description || '子代理会话',
      taskStatus: task.status,
      running: status.running,
      status: status.running ? 'running' : status.status,
      updatedAt: status.updatedAt,
      durationMs: task.completedAt !== null && task.completedAt !== undefined ? Math.max(0, task.completedAt - task.roundAt) : null,
      linkedBy: link.linkedBy
    });
  }
  return result;
}

async function findParentTask(dbPath, conversationId, ownQuery, {ownAt = Date.now()} = {}) {
  const idMarker = quoteText(`Subagent ID: ${conversationId}`);
  const rows = await query(dbPath, `${taskSelectSql()}
    AND instr(COALESCE(rc.result_content,''), ${idMarker})>0
    ORDER BY tr.created_at_ms DESC, rc.call_index DESC LIMIT 3;`);
  let match = rows.map(taskFromRow).find((task) => task.conversationId && task.conversationId !== conversationId) || null;
  if (!match && normalizeMatchText(ownQuery).length >= MIN_PROMPT_MATCH) {
    // Pending Task results carry no Subagent ID yet; also cover completed
    // results that never recorded one.
    const pending = await query(dbPath, `${taskSelectSql()}
      AND (rc.status = 'pending' OR instr(COALESCE(rc.result_content,''),'Subagent ID: ')=0)
      AND tr.created_at_ms BETWEEN ${Math.floor(ownAt - 30 * 60000)} AND ${Math.floor(ownAt + 60000)}
      ORDER BY tr.created_at_ms DESC, rc.call_index DESC LIMIT 40;`);
    for (const task of pending.map(taskFromRow)) {
      if (!task.conversationId || task.conversationId === conversationId) continue;
      if (promptsMatch(task.promptHead, ownQuery)) { match = task; break; }
    }
  }
  if (!match) return null;
  return {
    conversationId: match.conversationId,
    roundId: match.roundId,
    callId: match.callId,
    description: match.description,
    promptHead: match.promptHead,
    status: match.status,
    roundAt: match.roundAt,
    completedAt: match.completedAt
  };
}

async function readConversationTitle(dbPath, conversationId) {
  const q = quoteText(conversationId);
  const rows = await query(dbPath, `SELECT substr(text, instr(text,'<user_query>'), 512) AS query_raw
    FROM (SELECT ${TEXT_EXPR} AS text FROM messages WHERE conversation_id = ${q} AND role='user' AND origin='runtime' AND instr(payload_json,'<user_query>')>0 ORDER BY created_at_ms, message_id LIMIT 1)
    WHERE instr(text,'<user_query>')>0;`);
  const userQuery = extractUserQuery(rows[0]?.query_raw);
  if (userQuery) return snippet(userQuery);
  const fallback = await query(dbPath, `SELECT substr(text, 1, 512) AS text_raw
    FROM (SELECT ${TEXT_EXPR} AS text FROM messages WHERE conversation_id = ${q} AND role='user' AND origin='prompt' ORDER BY created_at_ms, message_id LIMIT 1);`);
  const text = String(fallback[0]?.text_raw || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return snippet(text) || '（无用户输入）';
}

function navigationEntry(link) {
  return {
    conversationId: link.conversationId,
    title: link.title,
    description: link.description,
    running: link.running,
    status: link.status,
    taskCallId: link.taskCallId,
    updatedAt: link.updatedAt
  };
}

export async function readExecutionWorkspace(dbPath, conversationId) {
  if (!validConversationId(conversationId)) return '';
  const q = quoteText(conversationId);
  const rows = await query(dbPath, `SELECT substr(text, instr(text,'Workspace Path: ')+16, 300) AS workspace_raw
    FROM (SELECT ${TEXT_EXPR} AS text FROM messages WHERE conversation_id = ${q} AND role='user' AND origin='prompt' ORDER BY created_at_ms, message_id)
    WHERE instr(text,'Workspace Path: ')>0 LIMIT 1;`);
  return String(rows[0]?.workspace_raw || '').split(/\r?\n/)[0].trim();
}

// Runtime user messages carry their input anchor in the message id:
//   runtime:cursor:user:<userMessageId>:<eventHash>
// input_anchors keys use cursor:user:<userMessageId>; the same userMessageId
// is what Agent Host uses as the turn's UserMessage.messageId (bubble id).
function userInputIdOf(messageId) {
  const match = /cursor:user:([0-9a-fA-F-]{36})/.exec(String(messageId || ''));
  return match ? `cursor:user:${match[1]}` : '';
}

function userMessageUuidOf(messageId) {
  const match = /cursor:user:([0-9a-fA-F-]{36})/.exec(String(messageId || ''));
  return match ? match[1] : '';
}

async function selectRunRows(dbPath, q) {
  const extended = `SELECT run_id, status, created_at_ms, updated_at_ms,
      substr(COALESCE(failure_summary,''), 1, ${SUMMARY_CAP}) AS failure_summary,
      substr(COALESCE(failure_category,''), 1, 120) AS failure_category,
      COALESCE(cursor_request_id,'') AS cursor_request_id,
      COALESCE(base_checkpoint_id, 0) AS base_checkpoint_id,
      COALESCE(head_checkpoint_id, 0) AS head_checkpoint_id
    FROM runs WHERE conversation_id = ${q} ORDER BY created_at_ms, run_id;`;
  try {
    return await query(dbPath, extended);
  } catch (error) {
    if (!isMissingSchema(error)) throw error;
    return query(dbPath, `SELECT run_id, status, created_at_ms, updated_at_ms,
        substr(COALESCE(failure_summary,''), 1, ${SUMMARY_CAP}) AS failure_summary,
        substr(COALESCE(failure_category,''), 1, 120) AS failure_category
      FROM runs WHERE conversation_id = ${q} ORDER BY created_at_ms, run_id;`);
  }
}

// Latest checkpoint branch of a conversation. Editing / rewinding a previous
// message branches the checkpoint tree; rows from abandoned branches remain in
// bridge.db, so the trace must follow the newest branch to avoid showing old
// messages next to their edited replacements. Returns null for databases
// without the checkpoint tables (older/lightweight schemas: no filtering).
async function readActiveBranch(dbPath, q) {
  const chainSql = `WITH RECURSIVE chain(id) AS (
      SELECT checkpoint_id FROM conversation_checkpoints
        WHERE conversation_id = ${q}
          AND checkpoint_id = (SELECT MAX(checkpoint_id) FROM conversation_checkpoints WHERE conversation_id = ${q})
      UNION
      SELECT c.parent_checkpoint_id FROM conversation_checkpoints c
        JOIN chain ON c.checkpoint_id = chain.id
        WHERE c.conversation_id = ${q} AND c.parent_checkpoint_id IS NOT NULL
    )`;
  try {
    const chainRows = await query(dbPath, `${chainSql} SELECT id FROM chain;`);
    const checkpointIds = new Set(chainRows.map((row) => Number(row.id) || 0).filter(Boolean));
    if (!checkpointIds.size) return null;
    const msgRows = await query(dbPath, `${chainSql} SELECT DISTINCT cm.message_id AS message_id
      FROM checkpoint_messages cm JOIN chain ON cm.checkpoint_id = chain.id
      WHERE cm.conversation_id = ${q};`);
    const messageIds = new Set(msgRows.map((row) => String(row.message_id || '')).filter(Boolean));
    if (!messageIds.size) return null;
    return {checkpointIds, messageIds};
  } catch {
    return null;
  }
}

async function readInputAnchors(dbPath, q) {
  try {
    const rows = await query(dbPath, `SELECT input_id, base_checkpoint_id, created_at_ms
      FROM input_anchors WHERE conversation_id = ${q};`);
    const map = new Map();
    for (const row of rows) {
      const id = String(row.input_id || '');
      if (!id) continue;
      map.set(id, {
        baseCheckpointId: Number(row.base_checkpoint_id) || 0,
        at: Number(row.created_at_ms) || 0
      });
    }
    return map;
  } catch {
    return new Map();
  }
}

// Map the newest branch's user turns to their engine runs (daemon turn id =
// runs.cursor_request_id). Anchored rows are matched first so imported history
// of a forked session cannot claim the run of the new turn; legacy databases
// without input_anchors fall back to timestamp proximity.
function resolveActiveBranch({branch, anchors, runs, userRows}) {
  if (!branch || !branch.messageIds?.size) return null;
  const activeMessageIds = branch.messageIds;
  const activeRows = userRows.filter((row) => activeMessageIds.has(String(row.message_id || '')));
  if (!activeRows.length) return null;
  const runInfos = runs.map((row) => ({
    id: String(row.run_id || ''),
    turnId: String(row.cursor_request_id || ''),
    baseCheckpointId: Number(row.base_checkpoint_id) || 0,
    headCheckpointId: Number(row.head_checkpoint_id) || 0,
    createdAt: Number(row.created_at_ms) || 0
  }));
  const anchorMap = anchors instanceof Map ? anchors : new Map();
  const claimed = new Set();
  const rowTurnId = new Map();
  const orderedRows = activeRows.slice().sort((a, b) => {
    const aAnchored = anchorMap.has(userInputIdOf(a.message_id)) ? 0 : 1;
    const bAnchored = anchorMap.has(userInputIdOf(b.message_id)) ? 0 : 1;
    return aAnchored - bAnchored || (Number(a.created_at_ms) || 0) - (Number(b.created_at_ms) || 0);
  });
  for (const row of orderedRows) {
    const inputId = userInputIdOf(row.message_id);
    const anchor = inputId ? anchorMap.get(inputId) : null;
    const rowAt = Number(row.created_at_ms) || 0;
    let best = null;
    let bestScore = Infinity;
    for (const run of runInfos) {
      if (!run.id || claimed.has(run.id)) continue;
      const delta = Math.abs((run.createdAt || 0) - rowAt);
      if (anchor) {
        if (!anchor.baseCheckpointId || run.baseCheckpointId !== anchor.baseCheckpointId) continue;
        if (delta < bestScore) { best = run; bestScore = delta; }
      } else if (inputId && anchorMap.size) {
        // The conversation records anchors yet none for this message: it is
        // inherited history (fork), not a turn of this conversation.
        continue;
      } else if (delta <= 20000 && delta < bestScore) {
        best = run;
        bestScore = delta;
      }
    }
    if (!best) continue;
    claimed.add(best.id);
    if (best.turnId) rowTurnId.set(String(row.message_id || ''), best.turnId);
  }
  const activeRuns = new Set();
  for (const run of runInfos) {
    if (run.headCheckpointId && branch.checkpointIds.has(run.headCheckpointId)) activeRuns.add(run.id);
  }
  for (const id of claimed) activeRuns.add(id);
  if (!activeRuns.size) return null;
  return {activeMessageIds, activeRuns, rowTurnId, runInfos};
}

// Resolve a user message row (or daemon turn id) to the identifiers the Agent
// Host edit / fork endpoints need. Only the active branch is considered.
export async function resolveUserTurnTarget(dbPath, conversationId, {messageId = '', turnId = ''} = {}) {
  if (!validConversationId(conversationId) || !fs.existsSync(dbPath)) return null;
  const q = quoteText(conversationId);
  const wantedMessage = String(messageId || '').trim();
  const wantedTurn = String(turnId || '').trim();
  const wantedUuid = userMessageUuidOf(wantedMessage)
    || (/^[0-9a-fA-F-]{36}$/.test(wantedMessage) ? wantedMessage : '');
  try {
    const [runRows, userRows, branch, anchors] = await Promise.all([
      selectRunRows(dbPath, q),
      query(dbPath, `SELECT message_id, created_at_ms FROM messages
        WHERE conversation_id = ${q} AND role='user' AND origin='runtime'
        ORDER BY created_at_ms, message_id;`),
      readActiveBranch(dbPath, q),
      readInputAnchors(dbPath, q)
    ]);
    const active = resolveActiveBranch({branch, anchors, runs: runRows, userRows});
    const rows = active
      ? userRows.filter((row) => active.activeMessageIds.has(String(row.message_id || '')))
      : userRows;
    const turns = rows.map((row) => {
      const rowId = String(row.message_id || '');
      return {
        rowId,
        messageId: userMessageUuidOf(rowId),
        inputId: userInputIdOf(rowId),
        turnId: active?.rowTurnId?.get(rowId) || '',
        at: Number(row.created_at_ms) || 0
      };
    });
    let picked = null;
    if (wantedMessage) {
      picked = turns.find((turn) => turn.rowId === wantedMessage
        || (wantedUuid && turn.messageId === wantedUuid)) || null;
      if (picked && wantedTurn && picked.turnId && picked.turnId !== wantedTurn) picked = null;
    } else if (wantedTurn) {
      picked = turns.find((turn) => turn.turnId === wantedTurn) || null;
    }
    if (!picked && wantedTurn) {
      const run = runRows.find((row) => String(row.cursor_request_id || '') === wantedTurn);
      if (run) {
        picked = {
          rowId: '', messageId: wantedUuid, inputId: wantedUuid ? `cursor:user:${wantedUuid}` : '',
          turnId: wantedTurn, at: Number(run.created_at_ms) || 0
        };
      }
    }
    if (!picked) return null;
    if (picked.turnId) return picked;
    // Fallback when branch mapping was unavailable (legacy schema): anchor base
    // checkpoint + closest run timestamp.
    const anchor = picked.inputId ? anchors.get(picked.inputId) : null;
    let best = null;
    let bestDelta = Infinity;
    for (const run of runRows) {
      const runTurn = String(run.cursor_request_id || '');
      if (!runTurn) continue;
      const base = Number(run.base_checkpoint_id) || 0;
      const delta = Math.abs((Number(run.created_at_ms) || 0) - picked.at);
      if (anchor) {
        if (!anchor.baseCheckpointId || base !== anchor.baseCheckpointId) continue;
        if (delta < bestDelta) { best = run; bestDelta = delta; }
      } else if (!anchors.size && delta <= 20000 && delta < bestDelta) {
        best = run;
        bestDelta = delta;
      }
    }
    if (!best) return null;
    picked.turnId = String(best.cursor_request_id || '');
    return picked;
  } catch {
    return null;
  }
}

// Cut a conversation trace into the preview of a forked session: keep the
// active history up to and including `throughTurnId` (the turn's complete
// reply), drop everything after it and detach subagent links that belong to
// the parent session.
export function cutTraceForFork(trace, {forkId = '', title = '', throughTurnId = ''} = {}) {
  if (!trace || !trace.conversation) return null;
  const conversation = trace.conversation;
  const runs = Array.isArray(conversation.runs) ? conversation.runs : [];
  const ordered = runs.filter((run) => run.cursorRequestId).slice()
    .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
  const targetIndex = ordered.findIndex((run) => run.cursorRequestId === throughTurnId);
  const allowedTurns = new Set(targetIndex >= 0
    ? ordered.slice(0, targetIndex + 1).map((run) => run.cursorRequestId)
    : []);
  const cutRun = targetIndex >= 0 ? ordered[targetIndex] : null;
  const cutAt = cutRun
    ? Math.max(Number(cutRun.updatedAt) || 0, Number(cutRun.createdAt) || 0)
    : Infinity;
  const keepStep = (step) => {
    if (step.turnId) {
      if (!allowedTurns.size) return true;
      return allowedTurns.has(step.turnId);
    }
    return Number(step.at) <= cutAt;
  };
  const steps = (trace.steps || []).filter(keepStep).map((step) => {
    if (step.kind !== 'round') return {...step};
    const calls = (step.calls || []).map((call) => (call.subagent ? {...call, subagent: null} : call));
    return {...step, calls};
  });
  const keptRuns = targetIndex < 0
    ? runs
    : runs.filter((run) => !run.cursorRequestId
      || allowedTurns.has(run.cursorRequestId)
      || (Number(run.createdAt) || 0) <= cutAt);
  let lastAt = 0;
  const usage = {inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0};
  const models = [];
  for (const step of steps) {
    lastAt = Math.max(lastAt, Number(step.at) || 0, Number(step.updatedAt) || 0);
    if (step.kind !== 'round' || !step.llm) continue;
    usage.inputTokens += Number(step.llm.inputTokens) || 0;
    usage.outputTokens += Number(step.llm.outputTokens) || 0;
    usage.cacheReadTokens += Number(step.llm.cacheReadTokens) || 0;
    usage.reasoningTokens += Number(step.llm.reasoningTokens) || 0;
    if (step.llm.model && !models.includes(step.llm.model)) models.push(step.llm.model);
  }
  const updatedAt = Number.isFinite(cutAt)
    ? Math.max(cutAt, lastAt)
    : Math.max(Number(conversation.updatedAt) || 0, lastAt);
  const startedAt = Number(conversation.startedAt) || updatedAt;
  const status = cutRun
    ? (cutRun.status === 'running' ? 'completed' : cutRun.status)
    : (conversation.status === 'running' ? 'completed' : conversation.status);
  const nextId = forkId || conversation.id;
  return {
    conversation: {
      ...conversation,
      id: nextId,
      title: title || conversation.title,
      status,
      activeRunId: null,
      runningSince: null,
      updatedAt,
      lastActivityAt: Math.max(updatedAt, lastAt),
      durationMs: Math.max(0, updatedAt - startedAt),
      completedDurationMs: Math.max(0, updatedAt - startedAt),
      rounds: steps.filter((step) => step.kind === 'round').length,
      runs: keptRuns,
      usage,
      models: models.length ? models : conversation.models
    },
    navigation: {mode: 'main', currentId: nextId, parent: null, subagents: []},
    steps,
    live: {state: 'idle'}
  };
}

// 把 Agent Host 会话消息（fork 自己的历史拷贝）折成与 bridge.db trace 同形的结构。
// 来源：AttachSession.conversationState.rootPromptMessagesJson + GetSessionBlobs，
// 只含消息本身（无 LLM 用量/耗时），用于父会话已删除或不在 bridge.db 时的 fork 预览兜底。
function capTraceText(value, cap = FIELD_CAP) {
  const text = value === null || value === undefined ? '' : String(value);
  if (text.length <= cap) return {text, truncated: false, length: text.length};
  return {text: text.slice(0, cap), truncated: true, length: text.length};
}

function agentHostBlocks(message) {
  const content = message?.content;
  if (typeof content === 'string') return content ? [{type: 'text', text: content}] : [];
  return Array.isArray(content) ? content.filter((block) => block && typeof block === 'object') : [];
}

function agentHostUserRaw(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => (typeof block?.text === 'string' ? block.text : '')).filter(Boolean).join('\n');
}

function agentHostToolResultText(block) {
  if (typeof block?.result === 'string' && block.result) return block.result;
  if (block?.result && typeof block.result === 'object') {
    try { return JSON.stringify(block.result).slice(0, 4000); } catch { /* fall through */ }
  }
  for (const key of ['experimental_content', 'experimentalContent', 'content']) {
    const list = block?.[key];
    if (!Array.isArray(list)) continue;
    const parts = list.map((item) => (typeof item?.text === 'string' ? item.text : '')).filter(Boolean);
    if (parts.length) return parts.join('\n');
  }
  return '';
}

function agentHostCallFields(args) {
  const src = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const plain = (value) => (typeof value === 'string' ? value : value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value));
  const pick = (...keys) => {
    for (const key of keys) {
      const value = src[key];
      if (typeof value === 'string' && value.trim()) return value;
    }
    return '';
  };
  const numeric = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  return {
    path: pick('path', 'file_path', 'target_file', 'targetFile'),
    contents: capTraceText(pick('contents', 'content')),
    oldString: capTraceText(pick('old_string', 'oldString')),
    newString: capTraceText(pick('new_string', 'newString')),
    command: capTraceText(pick('command')),
    description: pick('description'),
    prompt: capTraceText(pick('prompt')),
    pattern: pick('pattern'),
    globPattern: pick('glob_pattern', 'globPattern', 'glob'),
    targetDirectory: pick('target_directory', 'targetDirectory'),
    url: pick('url'),
    searchTerm: pick('search_term', 'searchTerm'),
    query: pick('query', 'pattern'),
    offset: numeric(src.offset),
    limit: numeric(src.limit),
    replaceAll: Boolean(src.replace_all ?? src.replaceAll),
    merge: Boolean(src.merge),
    questionsRaw: plain(src.questions),
    todosRaw: plain(src.todos),
    sql: capTraceText(pick('sql')),
    currentStep: pick('current_step'),
    completedSubtitle: pick('completed_subtitle'),
    finalSummary: capTraceText(pick('final_summary')),
    title: pick('title'),
    timezone: pick('timezone'),
    database: pick('database'),
    table: pick('table'),
    contentsLines: Math.max(0, Math.round(Number(src.contentsLines) || 0))
  };
}

function agentHostTimestampMs(text) {
  const raw = String(text || '');
  const match = /<timestamp>\s*[A-Za-z]+,\s*([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4}),?\s*(\d{1,2}):(\d{2})\s*(AM|PM)?\s*(?:\(UTC([+-]\d{1,2})(?::(\d{2}))?\))?\s*<\/timestamp>/i.exec(raw);
  if (!match) return 0;
  const months = {jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11};
  const month = months[String(match[1] || '').slice(0, 3).toLowerCase()];
  if (month === undefined) return 0;
  const day = Number(match[2]);
  const year = Number(match[3]);
  if (!(year >= 2000 && year <= 2100) || !(day >= 1 && day <= 31)) return 0;
  let hour = Number(match[4]);
  const minute = Number(match[5]);
  const ampm = String(match[6] || '').toUpperCase();
  if (ampm) hour = (hour % 12) + (ampm === 'PM' ? 12 : 0);
  const offsetHours = Number(match[7] || 0);
  const offsetMinutes = (match[8] ? Number(match[8]) : 0) * (offsetHours < 0 ? -1 : 1);
  const offset = offsetHours * 3600000 + Math.sign(offsetHours || 1) * offsetMinutes * 60000;
  const ms = Date.UTC(year, month, day, hour, minute) - offset;
  return Number.isFinite(ms) ? ms : 0;
}

export function traceFromAgentHostMessages(messages, {conversationId = '', title = '', workspace = '', createdAt = 0} = {}) {
  const list = Array.isArray(messages) ? messages.filter((item) => item && typeof item === 'object') : [];
  if (!list.length) return null;
  const toolResults = new Map();
  for (const message of list) {
    if (String(message.role || '').toLowerCase() !== 'tool') continue;
    for (const block of agentHostBlocks(message)) {
      const type = String(block.type || '').toLowerCase();
      if (type !== 'tool-result' && type !== 'tool_result') continue;
      const callId = String(block.toolCallId || block.tool_call_id || '').trim();
      if (!callId) continue;
      toolResults.set(callId, {
        text: agentHostToolResultText(block),
        isError: Boolean(block.isError ?? block.is_error)
      });
    }
  }
  const base = Number(createdAt) > 0 ? Number(createdAt) : Date.now();
  let firstStamp = 0;
  for (const message of list) {
    if (String(message.role || '').toLowerCase() !== 'user') continue;
    const stamp = agentHostTimestampMs(agentHostUserRaw(message));
    if (stamp) { firstStamp = stamp; break; }
  }
  let lastAt = firstStamp ? firstStamp - 1000 : base - Math.max(1000, list.length * 2000);
  const nextAt = (candidate = 0) => {
    const stamp = Number(candidate);
    lastAt = Number.isFinite(stamp) && stamp > lastAt ? stamp : lastAt + 1000;
    return lastAt;
  };
  const steps = [];
  let checkpointIndex = 0;
  let roundSeq = 0;
  for (let i = 0; i < list.length; i += 1) {
    const message = list[i];
    const role = String(message.role || '').toLowerCase();
    const messageId = String(message.id || '').trim();
    if (role === 'system') continue;
    if (role === 'user') {
      if (messageId.startsWith('request-context:')) continue;
      const raw = agentHostUserRaw(message);
      if (/<user_info>/.test(raw) && !/<user_query>/.test(raw)) continue;
      const query = extractUserQuery(raw);
      const text = query || raw.replace(/<system_reminder>[\s\S]*?<\/system_reminder>/g, '').replace(/<timestamp>[\s\S]*?<\/timestamp>/g, '').trim();
      if (!text) continue;
      checkpointIndex += 1;
      const uuidMatch = /user:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(messageId);
      steps.push({
        kind: 'user',
        id: messageId || `ah-user:${i}`,
        at: nextAt(agentHostTimestampMs(raw)),
        turnId: '',
        userMessageId: uuidMatch ? uuidMatch[1] : '',
        text: capTraceText(text, QUERY_CAP),
        checkpointIndex
      });
      continue;
    }
    if (role !== 'assistant') continue;
    const blocks = agentHostBlocks(message);
    const thinkingParts = [];
    const textParts = [];
    const calls = [];
    for (const block of blocks) {
      const type = String(block.type || '').toLowerCase();
      if (type === 'reasoning' || type === 'thinking') {
        if (typeof block.text === 'string' && block.text) thinkingParts.push(block.text);
      } else if (type === 'text') {
        if (typeof block.text === 'string' && block.text) textParts.push(block.text);
      } else if (type === 'tool-call' || type === 'tool_call' || type === 'tool_use' || type === 'tooluse') {
        const name = String(block.toolName || block.tool_name || block.name || '').trim();
        const callId = String(block.toolCallId || block.tool_call_id || block.id || '').trim() || `call-${calls.length}`;
        const rawArgs = block.args && typeof block.args === 'object' ? block.args
          : block.input && typeof block.input === 'object' ? block.input : {};
        let argsText = '';
        try { argsText = JSON.stringify(rawArgs); } catch { argsText = ''; }
        const result = toolResults.get(callId) || null;
        calls.push({
          index: calls.length,
          id: callId,
          name,
          summary: toolSummary(name, argsText),
          status: result ? (result.isError ? 'error' : 'completed') : 'completed',
          completedAt: 0,
          durationMs: 0,
          args: capTraceText(argsText, FIELD_CAP),
          fields: agentHostCallFields(rawArgs),
          result: {...capTraceText(result?.text || '', FIELD_CAP), isError: Boolean(result?.isError)}
        });
      }
    }
    const thinking = thinkingParts.join('\n\n').trim();
    const text = textParts.join('\n\n').trim();
    if (!thinking && !text && !calls.length) continue;
    const at = nextAt();
    for (const call of calls) call.completedAt = at;
    roundSeq += 1;
    steps.push({
      kind: 'round',
      id: `${conversationId || 'agent-host'}:ah:${roundSeq}:assistant:0`,
      runId: `${conversationId || 'agent-host'}:ah-run:${roundSeq}`,
      turnId: '',
      index: 0,
      at,
      updatedAt: at,
      status: 'completed',
      modelCallId: '',
      thinking: capTraceText(thinking, FIELD_CAP),
      text: capTraceText(text, FIELD_CAP),
      llm: null,
      calls
    });
  }
  if (!steps.length) return null;
  const firstAt = Math.min(...steps.map((step) => Number(step.at) || 0));
  const lastAtStep = Math.max(...steps.map((step) => Number(step.updatedAt || step.at) || 0));
  const rounds = steps.filter((step) => step.kind === 'round').length;
  return {
    conversation: {
      id: conversationId,
      title: title || '分支会话',
      workspace: workspace || '',
      subagent: false,
      activeRunId: null,
      status: 'completed',
      updatedAt: lastAtStep,
      lastActivityAt: lastAtStep,
      startedAt: firstAt,
      durationMs: Math.max(0, lastAtStep - firstAt),
      completedDurationMs: Math.max(0, lastAtStep - firstAt),
      runningSince: null,
      rounds,
      models: [],
      usage: {inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0},
      runs: []
    },
    navigation: {mode: 'main', currentId: conversationId, parent: null, subagents: []},
    live: {state: 'idle'},
    steps
  };
}

export async function readExecutionTrace(dbPath, {conversationId} = {}) {
  if (!validConversationId(conversationId)) return null;
  const q = quoteText(conversationId);
  const [metaRows, workspaceRows, rawRunRows, allUserRows, rawRoundRows, rawAssistantRows, rawCallRows, rawLlmRows, modelConfigRows, branch, anchors] = await Promise.all([
    query(dbPath, `SELECT c.conversation_id, c.active_run_id, c.updated_at_ms,
      (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.conversation_id AND m.role='user' AND m.origin='runtime' AND instr(m.payload_json,'Task subagent')>0) AS subagent_hits
      FROM conversations c WHERE c.conversation_id = ${q};`),
    query(dbPath, `SELECT substr(text, instr(text,'Workspace Path: ')+16, 300) AS workspace_raw
      FROM (SELECT ${TEXT_EXPR} AS text FROM messages WHERE conversation_id = ${q} AND role='user' AND origin='prompt' ORDER BY created_at_ms, message_id)
      WHERE instr(text,'Workspace Path: ')>0 LIMIT 1;`),
    selectRunRows(dbPath, q),
    query(dbPath, `SELECT message_id, created_at_ms, substr(text, instr(text,'<user_query>'), ${QUERY_CAP}) AS query_raw, images_json
      FROM (SELECT message_id, created_at_ms, ${TEXT_EXPR} AS text,
          (SELECT json_group_array(COALESCE(json_extract(p.value,'$.mime_type'), json_extract(p.value,'$.mimeType'), 'image/png'))
             FROM json_each(CASE WHEN json_valid(messages.payload_json) AND json_type(messages.payload_json,'$.content.parts')='array'
                            THEN json_extract(messages.payload_json,'$.content.parts') ELSE '[]' END) p
            WHERE json_extract(p.value,'$.type')='image') AS images_json
          FROM messages
          WHERE conversation_id = ${q} AND role='user' AND origin='runtime'
            AND (instr(payload_json,'<user_query>')>0 OR instr(payload_json,'"type":"image"')>0))
      WHERE instr(text,'<user_query>')>0 OR COALESCE(images_json,'[]') <> '[]'
      ORDER BY created_at_ms, message_id;`),
    query(dbPath, `SELECT round_id, run_id, status, created_at_ms, updated_at_ms,
        ${assistantField('text', FIELD_CAP)},
        ${assistantField('text', 0, 'length')},
        ${assistantField('thinking', FIELD_CAP)},
        ${assistantField('thinking', 0, 'length')},
        ${assistantField('model_call_id', 0, 'plain')}
      FROM tool_rounds WHERE run_id IN (SELECT run_id FROM runs WHERE conversation_id = ${q})
      ORDER BY created_at_ms, round_id;`),
    // A final model answer with no tool calls is stored as an assistant
    // checkpoint message (tool rounds only cover prompts that call tools).
    query(dbPath, `SELECT message_id, created_at_ms,
        substr(COALESCE(json_extract(payload_json,'$.content.text'),''), 1, ${FIELD_CAP}) AS text_raw,
        length(COALESCE(json_extract(payload_json,'$.content.text'),'')) AS text_length,
        substr(COALESCE(json_extract(payload_json,'$.content.thinking'),''), 1, ${FIELD_CAP}) AS thinking_raw,
        length(COALESCE(json_extract(payload_json,'$.content.thinking'),'')) AS thinking_length,
        COALESCE(json_extract(payload_json,'$.content.tool_round_id'),'') AS tool_round_id,
        json_array_length(COALESCE(json_extract(payload_json,'$.content.tool_calls'),'[]')) AS tool_call_count
      FROM messages
      WHERE conversation_id = ${q} AND role='assistant' AND origin='assistant'
        AND json_valid(payload_json)
        AND COALESCE(json_extract(payload_json,'$.content.kind'),'')='assistant'
      ORDER BY created_at_ms, message_id;`),
    query(dbPath, `SELECT rc.round_id, rc.call_index, rc.call_id, rc.name, rc.status,
        substr(rc.arguments_json, 1, ${FIELD_CAP}) AS arguments_json, length(rc.arguments_json) AS arguments_length,
        ${argumentsFieldsSql()},
        substr(COALESCE(rc.result_content,''), 1, ${FIELD_CAP}) AS result_content, length(COALESCE(rc.result_content,'')) AS result_length,
        rc.result_is_error, rc.completed_at_ms
      FROM tool_round_calls rc JOIN tool_rounds tr ON tr.round_id = rc.round_id
      WHERE tr.run_id IN (SELECT run_id FROM runs WHERE conversation_id = ${q})
      ORDER BY tr.created_at_ms, tr.round_id, rc.call_index;`),
    (async () => {
      const select = (prefs) => `SELECT call_id, run_id, model_id, display_name, status, duration_ms, ttft_ms,
        input_tokens, output_tokens, cache_read_tokens, reasoning_tokens,
        ${prefs ? 'reasoning_effort, fast,' : ''}
        created_at_ms, finished_at_ms, finish_reason,
        substr(COALESCE(error_kind,''), 1, 120) AS error_kind,
        substr(COALESCE(error_message,''), 1, ${ERROR_CAP}) AS error_message
      FROM llm_calls WHERE conversation_id = ${q} ORDER BY created_at_ms, call_id;`;
      try {
        return await query(dbPath, select(true));
      } catch (error) {
        if (!isMissingSchema(error)) throw error;
        return await query(dbPath, select(false));
      }
    })(),
    readModelConfigs(dbPath),
    readActiveBranch(dbPath, q),
    readInputAnchors(dbPath, q)
  ]);
  const meta = metaRows[0];
  if (!meta) return null;
  // Follow the newest checkpoint branch: messages/runs from abandoned branches
  // (after editing or rewinding an earlier message) stay in bridge.db but must
  // not appear in the current conversation timeline.
  const activeBranch = resolveActiveBranch({branch, anchors, runs: rawRunRows, userRows: allUserRows});
  let runRows = rawRunRows;
  let userRows = allUserRows;
  let roundRows = rawRoundRows;
  let assistantRows = rawAssistantRows;
  let callRows = rawCallRows;
  let llmRows = rawLlmRows;
  let rowTurnId = new Map();
  const runTurnId = new Map();
  if (activeBranch) {
    runRows = rawRunRows.filter((row) => activeBranch.activeRuns.has(String(row.run_id || '')));
    userRows = allUserRows.filter((row) => activeBranch.activeMessageIds.has(String(row.message_id || '')));
    roundRows = rawRoundRows.filter((row) => activeBranch.activeRuns.has(String(row.run_id || '')));
    const activeRoundIds = new Set(roundRows.map((row) => String(row.round_id || '')));
    callRows = rawCallRows.filter((row) => activeRoundIds.has(String(row.round_id || '')));
    llmRows = rawLlmRows.filter((row) => !row.run_id || activeBranch.activeRuns.has(String(row.run_id || '')));
    assistantRows = rawAssistantRows.filter((row) => {
      const mid = String(row.message_id || '');
      if (activeBranch.activeMessageIds.has(mid)) return true;
      const match = /^(.*):assistant:(\d+)$/.exec(mid);
      return Boolean(match && activeBranch.activeRuns.has(match[1]));
    });
    rowTurnId = activeBranch.rowTurnId || new Map();
    for (const run of activeBranch.runInfos) if (run.id && run.turnId) runTurnId.set(run.id, run.turnId);
  }

  const workspaceRaw = String(workspaceRows[0]?.workspace_raw || '');
  const workspace = workspaceRaw.split(/\r?\n/)[0].trim();

  const runs = runRows.map((row) => ({
    id: String(row.run_id || ''),
    cursorRequestId: String(row.cursor_request_id || ''),
    status: String(row.status || 'unknown'),
    createdAt: Number(row.created_at_ms) || 0,
    updatedAt: Number(row.updated_at_ms) || 0,
    failure: [row.failure_category, row.failure_summary].filter(Boolean).join(': ').trim()
  }));
  // bridge.db run_id → turnId（cursor_request_id）：live 状态附带给前端的回合标识
  // （runs 为全量 rawRunRows，不随当前分支过滤；旧库缺列时为空）。
  const turnIdByRunId = new Map();
  for (const row of rawRunRows) {
    const runId = String(row.run_id || '').trim();
    const turnId = String(row.cursor_request_id || '').trim();
    if (runId && turnId) turnIdByRunId.set(runId, turnId);
  }

  const llmCalls = llmRows.map((row) => {
    const error = [row.error_kind, row.error_message].filter(Boolean).join(': ').trim();
    return {
      id: String(row.call_id || ''),
      runId: String(row.run_id || ''),
      model: String(row.display_name || row.model_id || ''),
      modelId: String(row.model_id || ''),
      status: String(row.status || ''),
      durationMs: numberOrNull(row.duration_ms),
      ttftMs: numberOrNull(row.ttft_ms),
      inputTokens: Number(row.input_tokens) || 0,
      outputTokens: Number(row.output_tokens) || 0,
      cacheReadTokens: Number(row.cache_read_tokens) || 0,
      reasoningTokens: Number(row.reasoning_tokens) || 0,
      createdAt: Number(row.created_at_ms) || 0,
      finishedAt: numberOrNull(row.finished_at_ms),
      finishReason: String(row.finish_reason || ''),
      reasoningEffort: String(row.reasoning_effort ?? '').trim().toLowerCase(),
      fast: booleanOrNull(row.fast),
      error: error.slice(0, ERROR_CAP)
    };
  });
  const llmById = new Map(llmCalls.map((call) => [call.id, call]));
  const llmRefOf = (llm) => (llm ? {
    callId: llm.id, model: llm.model, modelId: llm.modelId, status: llm.status,
    durationMs: llm.durationMs, ttftMs: llm.ttftMs,
    inputTokens: llm.inputTokens, outputTokens: llm.outputTokens,
    cacheReadTokens: llm.cacheReadTokens, reasoningTokens: llm.reasoningTokens,
    finishReason: llm.finishReason, error: llm.error
  } : null);

  const callsByRound = new Map();
  for (const row of callRows) {
    const roundId = String(row.round_id || '');
    if (!callsByRound.has(roundId)) callsByRound.set(roundId, []);
    const args = cappedField(row.arguments_json, row.arguments_length);
    const fields = normalizeFields(row.arguments_fields);
    const result = cappedField(row.result_content, row.result_length);
    callsByRound.get(roundId).push({
      index: Number(row.call_index) || 0,
      id: String(row.call_id || ''),
      name: String(row.name || ''),
      summary: toolSummary(row.name, summarySource(row.name, args.text, fields)),
      status: String(row.status || ''),
      args,
      fields,
      result: {...result, isError: Boolean(row.result_is_error)},
      completedAt: numberOrNull(row.completed_at_ms),
      durationMs: null
    });
  }

  const steps = [];
  for (const row of userRows) {
    const raw = String(row.query_raw || '');
    const text = extractUserQuery(raw);
    // The marker substring ends at QUERY_CAP; a query still open there was cut
    // mid-way, while one carrying </user_query> inside the cap is complete.
    const truncated = raw.length >= QUERY_CAP && !raw.includes('</user_query>');
    let imageMimes = [];
    try {
      const parsed = JSON.parse(String(row.images_json || '[]'));
      if (Array.isArray(parsed)) imageMimes = parsed.map((mime) => String(mime || 'image/png'));
    } catch { imageMimes = []; }
    const images = imageMimes.map((mimeType, index) => ({
      index,
      mimeType: MESSAGE_IMAGE_MIMES.has(mimeType.toLowerCase()) ? mimeType.toLowerCase() : 'image/png'
    }));
    const rowMessageId = String(row.message_id || '');
    steps.push({
      kind: 'user',
      id: rowMessageId,
      at: Number(row.created_at_ms) || 0,
      turnId: rowTurnId.get(rowMessageId) || '',
      userMessageId: userMessageUuidOf(rowMessageId),
      text: {text, truncated, length: text.length},
      ...(images.length ? {images} : {})
    });
  }
  let fallbackIndex = 0;
  for (const row of roundRows) {
    const roundId = String(row.round_id || '');
    const at = Number(row.created_at_ms) || 0;
    const calls = callsByRound.get(roundId) || [];
    for (const call of calls) {
      call.durationMs = call.completedAt === null ? null : Math.max(0, call.completedAt - at);
    }
    const modelCallId = String(row.model_call_id || '');
    const llm = llmById.get(modelCallId) || null;
    const indexMatch = /:(\d+)$/.exec(roundId) || /:(\d+)$/.exec(modelCallId);
    const llmRef = llmRefOf(llm);
    const roundRunId = String(row.run_id || '');
    steps.push({
      kind: 'round',
      id: roundId,
      runId: roundRunId,
      turnId: runTurnId.get(roundRunId) || '',
      index: indexMatch ? Number(indexMatch[1]) : fallbackIndex,
      at,
      updatedAt: Number(row.updated_at_ms) || at,
      status: String(row.status || ''),
      modelCallId,
      thinking: cappedField(row.thinking, row.thinking_length),
      text: cappedField(row.text, row.text_length),
      llm: llmRef,
      calls
    });
    fallbackIndex += 1;
  }
  const assistantSteps = [];
  const importedAssistantSteps = [];
  for (const row of assistantRows) {
    if (row.tool_round_id || (Number(row.tool_call_count) || 0) > 0) continue;
    const text = cappedField(row.text_raw, row.text_length);
    const thinking = cappedField(row.thinking_raw, row.thinking_length);
    if (!text.text && !thinking.text) continue;
    const messageId = String(row.message_id || '');
    const match = /^(.*):assistant:(\d+)$/.exec(messageId);
    const runId = match ? match[1] : '';
    const index = match ? Number(match[2]) : 0;
    const modelCallId = runId ? `${runId}:${index}` : '';
    const llm = llmById.get(modelCallId) || null;
    const at = Number(row.created_at_ms) || 0;
    const step = {
      kind: 'round',
      id: messageId,
      runId,
      turnId: runId ? (runTurnId.get(runId) || '') : '',
      index,
      at,
      updatedAt: at,
      status: 'completed',
      modelCallId,
      thinking,
      text,
      llm: llmRefOf(llm),
      calls: []
    };
    if (match) assistantSteps.push(step);
    else importedAssistantSteps.push(step);
  }
  // Cursor root checkpoint recovery mirrors earlier assistant answers into the
  // messages table; keep only imported texts that no engine round already shows.
  const knownAssistantTexts = new Set();
  for (const step of steps) {
    if (step.kind === 'round' && step.text?.text) knownAssistantTexts.add(step.text.text.trim());
  }
  for (const step of assistantSteps) {
    steps.push(step);
    if (step.text?.text) knownAssistantTexts.add(step.text.text.trim());
    fallbackIndex += 1;
  }
  for (const step of importedAssistantSteps) {
    const key = step.text?.text ? step.text.text.trim() : '';
    if (key && knownAssistantTexts.has(key)) continue;
    steps.push(step);
    if (key) knownAssistantTexts.add(key);
    fallbackIndex += 1;
  }
  // Chronological timeline; a user prompt posted in the same millisecond as a
  // round (unlikely) stays in front of it.
  steps.sort((a, b) => a.at - b.at
    || (a.kind === b.kind ? 0 : (a.kind === 'user' ? -1 : 1))
    || String(a.id).localeCompare(String(b.id)));
  let checkpointIndex = 0;
  for (const step of steps) {
    if (step.kind !== 'user') continue;
    checkpointIndex += 1;
    step.checkpointIndex = checkpointIndex;
  }

  let lastActivityAt = Number(meta.updated_at_ms) || 0;
  for (const run of runs) lastActivityAt = Math.max(lastActivityAt, run.updatedAt, run.createdAt);
  for (const call of llmCalls) lastActivityAt = Math.max(lastActivityAt, call.createdAt, call.finishedAt || 0);
  for (const round of steps) {
    if (round.kind !== 'round') continue;
    lastActivityAt = Math.max(lastActivityAt, round.at, round.updatedAt);
    for (const call of round.calls) if (call.completedAt) lastActivityAt = Math.max(lastActivityAt, call.completedAt);
  }

  const firstUser = steps.find((step) => step.kind === 'user' && (step.text.text || step.images?.length));
  const title = firstUser
    ? (firstUser.text.text ? snippet(firstUser.text.text) : '（图片）')
    : '（无用户输入）';
  const latestRun = runs[runs.length - 1] || null;
  const running = runs.some((run) => run.status === 'running');
  const usage = {inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0};
  const models = [];
  for (const call of llmCalls) {
    usage.inputTokens += call.inputTokens;
    usage.outputTokens += call.outputTokens;
    usage.cacheReadTokens += call.cacheReadTokens;
    usage.reasoningTokens += call.reasoningTokens;
    if (call.model && !models.includes(call.model)) models.push(call.model);
  }

  // Overall execution stats for the conversation summary (started time,
  // execution duration, context usage and model settings). Durations stay
  // deterministic from DB rows so polling etags do not churn while a run is
  // live; the page adds the live elapsed time from runningSince + its clock.
  const stepTimes = steps.map((step) => step.at).filter((at) => at > 0);
  const runSpans = runs
    .filter((run) => run.createdAt > 0)
    .map((run) => ({
      createdAt: run.createdAt,
      updatedAt: Math.max(run.createdAt, run.updatedAt || run.createdAt),
      running: run.status === 'running'
    }));
  const startedAt = runSpans.length
    ? Math.min(...runSpans.map((span) => span.createdAt))
    : (stepTimes.length ? Math.min(...stepTimes) : 0);
  const completedDurationMs = runSpans
    .filter((span) => !span.running)
    .reduce((sum, span) => sum + Math.max(0, span.updatedAt - span.createdAt), 0);
  let durationMs = runSpans.reduce((sum, span) => sum + Math.max(0, span.updatedAt - span.createdAt), 0);
  if (!runSpans.length && startedAt) {
    const stepEnds = steps.map((step) => step.updatedAt || step.at || 0).filter((at) => at > 0);
    durationMs = stepEnds.length ? Math.max(0, Math.max(...stepEnds) - startedAt) : 0;
  }
  const runningRun = runs
    .filter((run) => run.status === 'running' && run.createdAt > 0)
    .sort((a, b) => b.createdAt - a.createdAt)[0] || null;
  const runningSince = runningRun ? runningRun.createdAt : null;
  const lastLlmWithTokens = [...llmCalls].reverse().find((call) => call.inputTokens > 0) || null;
  const contextTokens = lastLlmWithTokens ? lastLlmWithTokens.inputTokens : 0;
  const latestModelCall = [...llmCalls].reverse().find((call) => call.modelId || call.model) || null;
  const modelConfig = modelConfigFor(modelConfigRows, {
    modelId: latestModelCall?.modelId || '',
    modelName: latestModelCall?.model || ''
  });
  const contextWindowTokens = (Number(modelConfig?.context_window_tokens) > 0 ? Number(modelConfig.context_window_tokens) : 0)
    || parseTokenCount(modelConfig?.preset_context)
    || 0;
  let reasoningEffort = '';
  const reasoningEfforts = [];
  let fast = null;
  for (const call of llmCalls) {
    if (call.reasoningEffort) {
      reasoningEffort = call.reasoningEffort;
      if (!reasoningEfforts.includes(call.reasoningEffort)) reasoningEfforts.push(call.reasoningEffort);
    }
    if (call.fast !== null) fast = call.fast;
  }
  if (!reasoningEffort && modelConfig?.preset_effort) {
    const preset = String(modelConfig.preset_effort ?? '').trim().toLowerCase();
    if (preset) {
      reasoningEffort = preset;
      if (!reasoningEfforts.includes(preset)) reasoningEfforts.push(preset);
    }
  }
  if (fast === null) fast = booleanOrNull(modelConfig?.preset_fast);

  const pendingRounds = steps
    .filter((step) => step.kind === 'round' && step.status === 'pending')
    .sort((a, b) => b.at - a.at);
  const runningCall = llmCalls.filter((call) => call.status === 'running').sort((a, b) => a.createdAt - b.createdAt).pop() || null;
  // 只有仍处于 running 的 run 的待处理回合 / running 调用才算 live：取消（或异常
  // 结束）的会话可能在库里留下 pending 的 tool_round 或 running 的 llm_call，按
  // run 状态过滤，避免已结束的会话一直显示「等待工具结果 / 模型生成中」。
  const liveRunIds = new Set(runs.filter((run) => run.status === 'running').map((run) => String(run.id || '')));
  const livePendingRounds = pendingRounds.filter((round) => !round.runId || liveRunIds.has(String(round.runId)));
  const liveRunningCall = runningCall && (!runningCall.runId || liveRunIds.has(String(runningCall.runId)))
    ? runningCall
    : null;
  let live = {state: 'idle'};
  const withLiveTurnId = (value) => {
    const turnId = String(turnIdByRunId.get(String(value?.runId || '')) || '');
    return turnId ? {...value, turnId} : value;
  };
  if (liveRunningCall) {
    live = withLiveTurnId({state: 'model', label: '模型生成中', model: liveRunningCall.model, callId: liveRunningCall.id, runId: liveRunningCall.runId, startedAt: liveRunningCall.createdAt});
  } else {
    for (const round of livePendingRounds) {
      const pending = round.calls.filter((call) => call.status === 'pending');
      if (!pending.length) continue;
      live = withLiveTurnId({state: 'tool', label: '等待客户端返回工具结果', names: pending.map((call) => call.name), callIds: pending.map((call) => call.id), runId: round.runId, startedAt: round.at, roundId: round.id});
      break;
    }
    if (live.state === 'idle' && livePendingRounds.length) {
      live = withLiveTurnId({state: 'waiting', label: '等待客户端响应', runId: livePendingRounds[0].runId, startedAt: livePendingRounds[0].updatedAt, roundId: livePendingRounds[0].id});
    }
    if (live.state === 'idle') {
      const runningRun = runs.filter((run) => run.status === 'running').sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (runningRun) live = withLiveTurnId({state: 'waiting', label: '等待客户端响应', runId: runningRun.id, startedAt: runningRun.updatedAt});
    }
  }

  // Navigation: main conversations carry their linked subagents (reachable by
  // clicking a Task card); subagent conversations carry their parent and the
  // parent's full subagent list so switching between siblings needs no round
  // trip through the main view.
  const isSubagent = Number(meta.subagent_hits) > 0;
  let navigation = {mode: 'main', currentId: conversationId, parent: null, subagents: []};
  let displayTitle = title;
  let subagentLinks = [];
  if (isSubagent) {
    navigation.mode = 'subagent';
    const ownQuery = firstUser ? firstUser.text.text : '';
    const ownAt = firstUser ? firstUser.at : Date.now();
    const parentTask = await findParentTask(dbPath, conversationId, ownQuery, {ownAt});
    if (parentTask) {
      const parentTitle = await readConversationTitle(dbPath, parentTask.conversationId);
      const linked = await linkSubagents(dbPath, parentTask.conversationId);
      subagentLinks = linked;
      navigation = {
        mode: 'subagent',
        currentId: conversationId,
        parent: {
          conversationId: parentTask.conversationId,
          title: parentTitle,
          taskCallId: parentTask.callId,
          roundId: parentTask.roundId,
          description: parentTask.description
        },
        subagents: linked.map(navigationEntry)
      };
      if (parentTask.description) displayTitle = parentTask.description;
    }
  } else {
    subagentLinks = await linkSubagents(dbPath, conversationId, {tasks: tasksFromSteps(steps)});
    navigation.subagents = subagentLinks.map(navigationEntry);
  }
  const linkByCall = new Map(subagentLinks.map((link) => [link.taskCallId, link]));
  for (const step of steps) {
    if (step.kind !== 'round') continue;
    for (const call of step.calls || []) {
      const link = linkByCall.get(call.id);
      call.subagent = link ? {
        conversationId: link.conversationId,
        title: link.title,
        running: link.running,
        status: link.status,
        durationMs: link.durationMs
      } : null;
    }
  }

  return {
    conversation: {
      id: String(meta.conversation_id || ''),
      title: displayTitle,
      workspace,
      subagent: isSubagent,
      activeRunId: meta.active_run_id ? String(meta.active_run_id) : null,
      status: running ? 'running' : (latestRun?.status || 'unknown'),
      updatedAt: Number(meta.updated_at_ms) || 0,
      lastActivityAt,
      startedAt,
      durationMs,
      completedDurationMs,
      runningSince,
      contextTokens,
      contextWindowTokens,
      reasoningEffort,
      reasoningEfforts,
      fast,
      rounds: steps.filter((step) => step.kind === 'round').length,
      models,
      usage,
      runs: runs.map((run) => ({...run, failure: run.failure ? run.failure.slice(0, SUMMARY_CAP) : ''}))
    },
    navigation,
    steps,
    live
  };
}

// ---------- per-conversation fingerprint / cheap live state ----------
// The trace cache validates its entries against these rows instead of the
// whole database file: sums (TEXT so 64-bit SQLite integers survive JSON),
// status counts, row counts and the newest rowid/timestamps of every table
// readExecutionTrace and its navigation depend on. tool_round_calls status is
// included because pending tool rows drive the live "等待工具结果" state.
export function conversationFingerprintSql(ids) {
  const values = (Array.isArray(ids) ? ids : [])
    .map((id) => String(id || '').trim())
    .filter(validConversationId);
  const unique = [...new Set(values)];
  if (!unique.length) return '';
  const base = 1700000000000;
  const list = unique.map((id) => `(${quoteText(id)})`).join(', ');
  return `WITH ids(id) AS (VALUES ${list})
SELECT ids.id,
  c.updated_at_ms AS conv_at, c.active_run_id AS conv_run,
  (SELECT COUNT(*) FROM runs r WHERE r.conversation_id = ids.id) AS runs_n,
  (SELECT CAST(COALESCE(SUM(r.updated_at_ms - ${base}), 0) AS TEXT) FROM runs r WHERE r.conversation_id = ids.id) AS runs_sum,
  (SELECT COUNT(*) FROM runs r WHERE r.conversation_id = ids.id AND r.status = 'running') AS runs_running,
  (SELECT COUNT(*) FROM tool_rounds tr JOIN runs r ON r.run_id = tr.run_id WHERE r.conversation_id = ids.id) AS rounds_n,
  (SELECT CAST(COALESCE(SUM(tr.updated_at_ms - ${base}), 0) AS TEXT) FROM tool_rounds tr JOIN runs r ON r.run_id = tr.run_id WHERE r.conversation_id = ids.id) AS rounds_sum,
  (SELECT COUNT(*) FROM tool_rounds tr JOIN runs r ON r.run_id = tr.run_id WHERE r.conversation_id = ids.id AND tr.status = 'pending') AS rounds_pending,
  (SELECT COUNT(*) FROM tool_round_calls rc JOIN tool_rounds tr ON tr.round_id = rc.round_id JOIN runs r ON r.run_id = tr.run_id WHERE r.conversation_id = ids.id) AS calls_n,
  (SELECT CAST(COALESCE(SUM(rc.completed_at_ms - ${base}), 0) AS TEXT) FROM tool_round_calls rc JOIN tool_rounds tr ON tr.round_id = rc.round_id JOIN runs r ON r.run_id = tr.run_id WHERE r.conversation_id = ids.id) AS calls_sum,
  (SELECT COUNT(*) FROM tool_round_calls rc JOIN tool_rounds tr ON tr.round_id = rc.round_id JOIN runs r ON r.run_id = tr.run_id WHERE r.conversation_id = ids.id AND rc.status = 'pending') AS calls_pending,
  (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = ids.id) AS msg_n,
  (SELECT CAST(COALESCE(SUM(m.created_at_ms - ${base}), 0) AS TEXT) FROM messages m WHERE m.conversation_id = ids.id) AS msg_sum,
  (SELECT COALESCE(MAX(m.rowid), 0) FROM messages m WHERE m.conversation_id = ids.id) AS msg_rowid,
  (SELECT CAST(COALESCE(SUM(length(CAST(m.payload_json AS BLOB))), 0) AS TEXT) FROM messages m WHERE m.conversation_id = ids.id) AS msg_chars,
  (SELECT COUNT(*) FROM llm_calls l WHERE l.conversation_id = ids.id) AS llm_n,
  (SELECT CAST(COALESCE(SUM(COALESCE(l.finished_at_ms, l.created_at_ms) - ${base}), 0) AS TEXT) FROM llm_calls l WHERE l.conversation_id = ids.id) AS llm_sum,
  (SELECT COUNT(*) FROM llm_calls l WHERE l.conversation_id = ids.id AND l.status = 'running') AS llm_running
FROM ids LEFT JOIN conversations c ON c.conversation_id = ids.id
ORDER BY ids.id;`;
}

export async function readConversationFingerprints(dbPath, conversationIds) {
  const sql = conversationFingerprintSql(conversationIds);
  if (!sql || !fs.existsSync(dbPath)) return [];
  return query(dbPath, sql);
}

export function fingerprintRevision(rows, modelConfigsSignature = '') {
  const sorted = (Array.isArray(rows) ? rows : []).slice().sort((a, b) => String(a.id || '').localeCompare(String(b.id || '')));
  return createHash('sha1').update(JSON.stringify({rows: sorted, configs: String(modelConfigsSignature || '')})).digest('hex').slice(0, 24);
}

// Global conversation signature used only for "unstable" cache entries
// (unresolved Task subagents / subagents without a known parent) where a new
// child conversation can appear without touching the parent's rows. It is a
// cheap aggregate (measured ~0.01s), unlike the 0.84s Task-candidate scan.
export async function readGlobalConversationsSignature(dbPath) {
  if (!fs.existsSync(dbPath)) return '';
  try {
    const rows = await query(dbPath, `SELECT COUNT(*) AS n,
      CAST(COALESCE(SUM(updated_at_ms - 1700000000000), 0) AS TEXT) AS sum_at,
      COALESCE(MAX(updated_at_ms), 0) AS max_at,
      COALESCE(MAX(rowid), 0) AS max_rowid
      FROM conversations;`);
    return JSON.stringify(rows[0] || {});
  } catch {
    return '';
  }
}

export async function readModelConfigsSignature(dbPath) {
  try {
    const rows = await readModelConfigs(dbPath);
    return createHash('sha1').update(JSON.stringify(rows)).digest('hex').slice(0, 16);
  } catch {
    return '';
  }
}

// Live 状态补回合 turnId（runs.cursor_request_id）：供前端页内提醒在 live 转 idle 时
// 精确匹配自动化 run（bot-runner started 事件记录同一 turnId，避免与 30s 轮询竞态）。
// 旧库可能没有 cursor_request_id 列：读取失败时静默返回原 live（不附加 turnId）。
async function attachLiveTurnId(dbPath, quotedConversation, live) {
  if (!live || live.state === 'idle' || !live.runId) return live;
  try {
    const rows = await query(dbPath, `SELECT COALESCE(cursor_request_id, '') AS turn_id FROM runs
      WHERE conversation_id = ${quotedConversation} AND run_id = ${quoteText(String(live.runId))} LIMIT 1;`);
    const turnId = String(rows[0]?.turn_id || '').trim();
    return turnId ? {...live, turnId} : live;
  } catch {
    return live;
  }
}

// Lightweight live indicator used by /live when no trace cache entry exists
// (or the cached entry is stale). Mirrors readExecutionTrace's live derivation
// so both endpoints return the exact same shape.
export async function readExecutionLiveState(dbPath, conversationId) {
  if (!validConversationId(conversationId) || !fs.existsSync(dbPath)) return {state: 'idle'};
  const q = quoteText(conversationId);
  const [runningCalls, pendingRows, runningRuns] = await Promise.all([
    query(dbPath, `SELECT call_id, run_id, model_id, display_name, created_at_ms FROM llm_calls
      WHERE conversation_id = ${q} AND status = 'running' ORDER BY created_at_ms, call_id;`),
    query(dbPath, `SELECT tr.round_id, tr.run_id, tr.created_at_ms, tr.updated_at_ms, rc.call_id, rc.name, rc.status AS call_status
      FROM tool_rounds tr JOIN runs r ON r.run_id = tr.run_id
      LEFT JOIN tool_round_calls rc ON rc.round_id = tr.round_id
      WHERE r.conversation_id = ${q} AND tr.status = 'pending'
      ORDER BY tr.created_at_ms, tr.round_id, rc.call_index;`),
    query(dbPath, `SELECT run_id, updated_at_ms FROM runs WHERE conversation_id = ${q} AND status = 'running'
      ORDER BY updated_at_ms DESC LIMIT 1;`)
  ]);
  const runningCall = runningCalls[runningCalls.length - 1] || null;
  if (runningCall) {
    return attachLiveTurnId(dbPath, q, {
      state: 'model',
      label: '模型生成中',
      model: String(runningCall.display_name || runningCall.model_id || ''),
      callId: String(runningCall.call_id || ''),
      runId: String(runningCall.run_id || ''),
      startedAt: Number(runningCall.created_at_ms) || 0
    });
  }
  const rounds = [];
  const byRound = new Map();
  for (const row of pendingRows) {
    const id = String(row.round_id || '');
    let round = byRound.get(id);
    if (!round) {
      round = {
        roundId: id,
        runId: String(row.run_id || ''),
        at: Number(row.created_at_ms) || 0,
        updatedAt: Number(row.updated_at_ms) || 0,
        pending: []
      };
      byRound.set(id, round);
      rounds.push(round);
    }
    if (String(row.call_status || '') === 'pending') {
      round.pending.push({callId: String(row.call_id || ''), name: String(row.name || '')});
    }
  }
  rounds.sort((a, b) => b.at - a.at || a.roundId.localeCompare(b.roundId));
  for (const round of rounds) {
    if (!round.pending.length) continue;
    return attachLiveTurnId(dbPath, q, {
      state: 'tool',
      label: '等待客户端返回工具结果',
      names: round.pending.map((call) => call.name),
      callIds: round.pending.map((call) => call.callId),
      runId: round.runId,
      startedAt: round.at,
      roundId: round.roundId
    });
  }
  if (rounds.length) {
    const round = rounds[0];
    return attachLiveTurnId(dbPath, q, {state: 'waiting', label: '等待客户端响应', runId: round.runId, startedAt: round.updatedAt, roundId: round.roundId});
  }
  const runningRun = runningRuns[0] || null;
  if (runningRun) {
    return attachLiveTurnId(dbPath, q, {state: 'waiting', label: '等待客户端响应', runId: String(runningRun.run_id || ''), startedAt: Number(runningRun.updated_at_ms) || 0});
  }
  return {state: 'idle'};
}

export async function conversationExists(dbPath, conversationId) {
  if (!validConversationId(conversationId) || !fs.existsSync(dbPath)) return false;
  const rows = await query(dbPath, `SELECT 1 AS ok FROM conversations WHERE conversation_id = ${quoteText(conversationId)} LIMIT 1;`);
  return rows.length > 0;
}

// Latest running run's cursor request id for a conversation. Agent Host turns
// use the Cursor request id as their turn id, so this lets the stop path name
// the running turn even when ListSessions omits runningTurnId.
export async function readRunningTurnId(dbPath, conversationId) {
  if (!validConversationId(conversationId) || !fs.existsSync(dbPath)) return '';
  try {
    const rows = await query(dbPath, `SELECT COALESCE(cursor_request_id, '') AS turn_id FROM runs
      WHERE conversation_id = ${quoteText(conversationId)} AND status = 'running'
      ORDER BY created_at_ms DESC, run_id DESC LIMIT 1;`);
    return String(rows[0]?.turn_id || '').trim();
  } catch {
    return '';
  }
}

// Runs that ended inside a time window, for the App notification feed.
//
// `since` and `until` are server milliseconds; the window is widened by
// `overlapMs` on the left so a run finished in the same millisecond as the
// previous cursor is never lost (the App dedupes by event id). Only the
// terminal statuses a notification can map are returned: completed / failed /
// error. Cancelled runs (the user stopped the task) stay silent.
//
// latestOnly keeps just runs that are their conversation's newest run and
// whose conversation has no running run: a queued follow-up turn or a newer
// run means the task has not actually stopped yet, so the older run must not
// read as "done". Rows come newest first (so a capped window keeps the latest
// events); callers order them for delivery.
export async function readFinishedRuns(dbPath, {
  since = 0,
  until = 0,
  limit = 50,
  overlapMs = 1000,
  latestOnly = true
} = {}) {
  if (!fs.existsSync(dbPath)) return [];
  const to = Math.max(0, Math.floor(Number(until) || 0));
  if (to <= 0) return [];
  const from = Math.max(0, Math.floor(Number(since) || 0) - Math.max(0, Math.floor(Number(overlapMs) || 0)));
  const cap = Math.min(200, Math.max(1, Math.floor(Number(limit) || 0) || 50));
  const terminal = `r.status IN ('completed', 'failed', 'error')`;
  const latest = latestOnly
    ? `AND NOT EXISTS (
        SELECT 1 FROM runs r2 WHERE r2.conversation_id = r.conversation_id
          AND (r2.created_at_ms > r.created_at_ms
            OR (r2.created_at_ms = r.created_at_ms AND r2.run_id > r.run_id)))
      AND NOT EXISTS (
        SELECT 1 FROM runs r3 WHERE r3.conversation_id = r.conversation_id AND r3.status = 'running')`
    : '';
  const base = `SELECT r.run_id, r.conversation_id, r.status, r.created_at_ms, r.updated_at_ms,
      substr(COALESCE(r.failure_summary,''), 1, ${SUMMARY_CAP}) AS failure_summary,
      substr(COALESCE(r.failure_category,''), 1, 120) AS failure_category
    FROM runs r
    WHERE r.updated_at_ms > ${from} AND r.updated_at_ms <= ${to} AND ${terminal} ${latest}`;
  let rows;
  try {
    rows = await query(dbPath, `${base} ORDER BY r.updated_at_ms DESC, r.run_id DESC LIMIT ${cap};`);
  } catch (error) {
    if (!isMissingSchema(error)) throw error;
    // Older databases have no failure columns; the event still carries the run.
    rows = await query(dbPath, `SELECT r.run_id, r.conversation_id, r.status, r.created_at_ms, r.updated_at_ms
      FROM runs r
      WHERE r.updated_at_ms > ${from} AND r.updated_at_ms <= ${to} AND ${terminal} ${latest}
      ORDER BY r.updated_at_ms DESC, r.run_id DESC LIMIT ${cap};`);
  }
  return rows.map((row) => ({
    runId: String(row.run_id || ''),
    conversationId: String(row.conversation_id || ''),
    status: String(row.status || ''),
    createdAt: Number(row.created_at_ms) || 0,
    updatedAt: Number(row.updated_at_ms) || 0,
    failure: [row.failure_category, row.failure_summary].filter(Boolean).join(': ').trim().slice(0, SUMMARY_CAP)
  })).filter((row) => row.runId && row.conversationId);
}

// Close runs that can no longer make progress (a Cursor/daemon restart or a
// dropped turn leaves runs.status = 'running' in bridge.db forever, which
// keeps the conversation in the active list and blocks stop/delete). Writes
// the same row shape the engine writes when a run ends cancelled: run status
// cancelled, running LLM calls cancelled with a finish timestamp, the
// conversation's active run released, and the generation marked invalidated
// so a late completion cannot start another turn. Returns {runs} settled.
export async function settleStaleRuns(dbPath, conversationId, {now = Date.now(), reason = 'stale_run'} = {}) {
  if (!validConversationId(conversationId) || !fs.existsSync(dbPath)) return {runs: 0};
  const q = quoteText(conversationId);
  let rows;
  try {
    rows = await query(dbPath, `SELECT run_id FROM runs WHERE conversation_id = ${q} AND status = 'running'
      ORDER BY created_at_ms, run_id;`);
  } catch (error) {
    if (isMissingSchema(error)) return {runs: 0};
    throw error;
  }
  const runIds = rows.map((row) => String(row.run_id || '')).filter(Boolean);
  if (!runIds.length) return {runs: 0};
  const stamp = Math.max(1, Math.floor(Number(now) || Date.now()));
  let tables = new Set();
  try {
    const tableRows = await sqlite(dbPath, "SELECT name FROM sqlite_master WHERE type='table';", {
      readonly: true, json: true, timeout: 10000, busyTimeout: 5000
    }).then(parseRows);
    tables = new Set(tableRows.map((row) => String(row.name || '')));
  } catch { tables = new Set(); }
  const list = runIds.map(quoteText).join(', ');
  const statements = ['BEGIN IMMEDIATE;'];
  statements.push(`UPDATE runs SET status = 'cancelled', updated_at_ms = ${stamp}
    WHERE conversation_id = ${q} AND status = 'running';`);
  if (tables.has('llm_calls')) {
    statements.push(`UPDATE llm_calls SET status = 'cancelled', finished_at_ms = ${stamp},
      duration_ms = MAX(0, ${stamp} - created_at_ms)
      WHERE run_id IN (${list}) AND status = 'running';`);
  }
  statements.push(`UPDATE conversations SET active_run_id = NULL, updated_at_ms = ${stamp}
    WHERE conversation_id = ${q} AND active_run_id IN (${list});`);
  if (tables.has('invalidated_generations')) {
    const reasonText = quoteText(reason);
    for (const runId of runIds) {
      statements.push(`INSERT INTO invalidated_generations (run_id, reason, invalidated_at_ms)
        VALUES (${quoteText(runId)}, ${reasonText}, ${stamp})
        ON CONFLICT(run_id) DO UPDATE SET reason = excluded.reason, invalidated_at_ms = excluded.invalidated_at_ms;`);
    }
  }
  statements.push('COMMIT;');
  await sqlite(dbPath, statements.join('\n'), {timeout: 15000, busyTimeout: 10000});
  return {runs: runIds.length};
}

// ---------- voice chat: cross-conversation message search ----------
// Read-only LIKE scan over the written chat (user runtime queries + assistant
// answers) used by the Voice Chat `search_conversations` tool. Keeps the
// excerpt tight: hits say where/when/who plus the words around the match.
function searchMessageTextExpr() {
  return "CASE WHEN json_valid(m.payload_json) THEN COALESCE(json_extract(m.payload_json,'$.content.parts[0].text'), json_extract(m.payload_json,'$.content.text'), '') ELSE '' END";
}

function searchExcerptAround(text, terms, width = 160) {
  const source = String(text || '').replace(/\r\n/g, '\n').trim();
  const lower = source.toLowerCase();
  let index = -1;
  for (const term of terms) {
    const at = lower.indexOf(String(term || '').toLowerCase());
    if (at >= 0 && (index < 0 || at < index)) index = at;
  }
  if (index < 0) return source.length > width * 2 ? `${source.slice(0, width * 2)}…` : source;
  const start = Math.max(0, index - width);
  const end = Math.min(source.length, index + width * 2);
  return `${start > 0 ? '…' : ''}${source.slice(start, end).trim()}${end < source.length ? '…' : ''}`;
}

function searchLocalStamp(ms) {
  const value = Number(ms) || 0;
  if (!value) return '';
  const d = new Date(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export async function searchExecutionMessages(dbPath, {sessionId = '', query: rawQuery = '', scope = 'everything', id = '', from = '', to = '', limit = 0} = {}) {
  if (!fs.existsSync(dbPath)) return {hits: []};
  // 语音工具默认 6 条；全局搜索可调高上限（最多 50 条）。
  const resultLimit = Math.min(50, Math.max(1, Math.floor(Number(limit)) || 6));
  const current = validConversationId(sessionId) ? String(sessionId) : '';
  const q = String(rawQuery || '').trim();
  const messageId = String(id || '').trim();
  if (!q && !messageId) return {hits: []};
  const scopeValue = ['this-chat', 'earlier', 'everything'].includes(scope) ? scope : 'everything';
  const textExpr = searchMessageTextExpr();
  const where = [
    "m.role IN ('user','assistant')",
    "COALESCE(m.origin,'') <> 'prompt'",
    "json_valid(m.payload_json)",
    `${textExpr} <> ''`
  ];
  const dayMs = (value, endOfDay) => {
    const clean = String(value || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return null;
    const ms = Date.parse(`${clean}T00:00:00`);
    if (!Number.isFinite(ms)) return null;
    return endOfDay ? ms + 24 * 60 * 60 * 1000 - 1 : ms;
  };
  const fromMs = dayMs(from, false);
  const toMs = dayMs(to, true);
  if (fromMs !== null) where.push(`m.created_at_ms >= ${fromMs}`);
  if (toMs !== null) where.push(`m.created_at_ms <= ${toMs}`);
  if (scopeValue === 'this-chat') {
    if (!current) return {hits: []};
    where.push(`m.conversation_id = ${quoteText(current)}`);
  } else if (scopeValue === 'earlier' && current) {
    where.push(`m.conversation_id <> ${quoteText(current)}`);
  }
  const terms = q.split(/\s+/).filter(Boolean).slice(0, 5);
  if (messageId) {
    where.push(`m.message_id = ${quoteText(messageId)}`);
  } else {
    for (const term of terms) {
      const escaped = term.replace(/[\\%_]/g, (char) => `\\${char}`);
      where.push(`${textExpr} LIKE ${quoteText(`%${escaped}%`)} ESCAPE '\\'`);
    }
  }
  let rows = [];
  try {
    rows = await query(dbPath, `SELECT m.conversation_id, m.message_id, m.role, m.created_at_ms,
        substr(${textExpr}, 1, 2000) AS text_raw, length(${textExpr}) AS text_length
      FROM messages m
      WHERE ${where.join(' AND ')}
      ORDER BY m.created_at_ms DESC, m.message_id DESC
      LIMIT 200;`);
  } catch {
    return {hits: []};
  }
  const lowerTerms = terms.map((term) => term.toLowerCase());
  const ranked = rows.map((row) => {
    const text = String(row.text_raw || '');
    const lower = text.toLowerCase();
    let score = 0;
    for (const term of lowerTerms) if (term && lower.includes(term)) score += 1;
    return {row, text, score};
  }).sort((a, b) => b.score - a.score || (Number(b.row.created_at_ms) || 0) - (Number(a.row.created_at_ms) || 0)).slice(0, resultLimit);
  const hits = [];
  const titleCache = new Map();
  for (const item of ranked) {
    const conversationId = String(item.row.conversation_id || '');
    let title = titleCache.get(conversationId);
    if (title === undefined) {
      try { title = await readConversationTitle(dbPath, conversationId); } catch { title = ''; }
      titleCache.set(conversationId, title || '');
    }
    const at = Number(item.row.created_at_ms) || 0;
    const excerpt = messageId ? searchExcerptAround(item.text, terms, 800) : searchExcerptAround(item.text, terms, 160);
    hits.push({
      id: String(item.row.message_id || ''),
      conversationId,
      title: title || '',
      role: String(item.row.role || ''),
      at,
      when: searchLocalStamp(at),
      text: excerpt,
      truncated: (Number(item.row.text_length) || item.text.length) > excerpt.length
    });
  }
  return {hits, query: q, scope: scopeValue};
}

// ---------- global search: cross-project session titles + message text ----------
const SEARCH_QUERY_MAX = 100;
const SEARCH_LIMIT_DEFAULT = 20;
const SEARCH_LIMIT_MAX = 50;

function cleanSearchExcerpt(text) {
  return String(text || '')
    .replace(/<system_reminder>[\s\S]*?<\/system_reminder>/g, ' ')
    .replace(/<\/?user_query>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// 全局搜索（跨项目）：会话标题（含用户自定义别名）匹配 + 消息正文匹配。
// 消息命中附带 stepKey，前端打开会话后可直接定位并高亮该条消息；
// 别名优先于数据库标题，与远程控制页列表显示保持一致。
export async function searchExecution(dbPath, {query: rawQuery = '', limit = SEARCH_LIMIT_DEFAULT, sessionNames = {}, projectNames = {}} = {}) {
  const queryText = String(rawQuery || '').trim().slice(0, SEARCH_QUERY_MAX);
  const cap = Math.min(SEARCH_LIMIT_MAX, Math.max(1, Math.floor(Number(limit)) || SEARCH_LIMIT_DEFAULT));
  const empty = {query: queryText, sessions: [], messages: []};
  if (!queryText || !fs.existsSync(dbPath)) return empty;
  const needle = queryText.toLowerCase();
  const aliasOf = (map, id) => (map && typeof map === 'object' ? String(map[id] || '').trim() : '');

  let allProjects = [];
  try {
    const overview = await readExecutionOverview(dbPath, {limit: PROJECT_LIMIT_MAX});
    allProjects = Array.isArray(overview?.allProjects) ? overview.allProjects : [];
  } catch (error) {
    if (!isMissingSchema(error)) throw error;
  }
  const sessionMeta = new Map();
  const sessionHits = [];
  for (const project of allProjects) {
    const projectNameRaw = String(project?.name || '');
    const projectName = aliasOf(projectNames, project?.key) || projectNameRaw || '未识别项目';
    const projectPath = String(project?.path || '');
    for (const session of project?.sessions || []) {
      const id = String(session?.id || '');
      if (!id) continue;
      const alias = aliasOf(sessionNames, id);
      const title = alias || String(session.title || '') || '（无标题）';
      if (!sessionMeta.has(id)) sessionMeta.set(id, {title, projectName, projectPath});
      const titleHit = title.toLowerCase().includes(needle) || String(session.title || '').toLowerCase().includes(needle);
      const projectHit = projectNameRaw.toLowerCase().includes(needle)
        || projectName.toLowerCase().includes(needle)
        || projectPath.toLowerCase().includes(needle);
      if (!titleHit && !projectHit) continue;
      sessionHits.push({
        id,
        title,
        projectName,
        projectPath,
        updatedAt: Number(session.updatedAt) || 0,
        running: Boolean(session.running),
        status: String(session.status || ''),
        matched: titleHit ? 'title' : 'project'
      });
    }
  }
  sessionHits.sort((a, b) => Number(b.matched === 'title') - Number(a.matched === 'title')
    || b.updatedAt - a.updatedAt
    || a.id.localeCompare(b.id));
  const sessions = sessionHits.slice(0, cap);

  let hits = [];
  try {
    const result = await searchExecutionMessages(dbPath, {sessionId: '', query: queryText, scope: 'everything', limit: cap});
    hits = Array.isArray(result?.hits) ? result.hits : [];
  } catch { hits = []; }

  // 助手消息命中携带的是 bridge 消息 ID；时间线上的 round 步在工具轮次场景下
  // 以 tool_round_id 为键，这里批量取回以便前端精确跳转。
  const roundIdByMessage = new Map();
  const assistantByConversation = new Map();
  for (const hit of hits) {
    if (hit.role !== 'assistant' || !hit.id || !hit.conversationId) continue;
    const list = assistantByConversation.get(hit.conversationId) || [];
    list.push(hit.id);
    assistantByConversation.set(hit.conversationId, list);
  }
  for (const [conversationId, ids] of assistantByConversation) {
    try {
      const list = ids.map(quoteText).join(', ');
      const rows = await query(dbPath, `SELECT message_id, COALESCE(json_extract(payload_json,'$.content.tool_round_id'),'') AS tool_round_id
        FROM messages WHERE conversation_id = ${quoteText(conversationId)} AND message_id IN (${list}) AND json_valid(payload_json);`);
      for (const row of rows) {
        const roundId = String(row.tool_round_id || '').trim();
        if (roundId) roundIdByMessage.set(`${conversationId}\u0000${row.message_id}`, roundId);
      }
    } catch { /* stepKey 退回消息 ID */ }
  }
  const messages = hits.map((hit) => {
    const conversationId = String(hit.conversationId || '');
    const meta = sessionMeta.get(conversationId);
    const alias = aliasOf(sessionNames, conversationId);
    const title = alias || meta?.title || String(hit.title || '') || '（无标题）';
    let stepKey = '';
    if (hit.role === 'user' && hit.id) stepKey = `u:${hit.id}`;
    else if (hit.role === 'assistant' && hit.id) {
      const roundId = roundIdByMessage.get(`${conversationId}\u0000${hit.id}`) || '';
      stepKey = `r:${roundId || hit.id}`;
    }
    return {
      messageId: String(hit.id || ''),
      conversationId,
      title,
      projectName: meta?.projectName || '',
      projectPath: meta?.projectPath || '',
      role: String(hit.role || ''),
      at: Number(hit.at) || 0,
      when: String(hit.when || ''),
      text: cleanSearchExcerpt(hit.text),
      truncated: Boolean(hit.truncated),
      stepKey
    };
  });
  return {query: queryText, sessions, messages};
}

// ---------- P1: lightweight trace, window slicing, on-demand call details ----------
const LIGHT_TEXT_KEEP = 2048;
const WINDOW_DEFAULT_ROUNDS = 24;
const WINDOW_DEFAULT_MAX_STEPS = 240;
const STEP_ID_SAFE = /^[^\u0000-\u001f\u007f]{1,200}$/;

export function validStepId(value) {
  return STEP_ID_SAFE.test(String(value ?? '').trim());
}

function splitDiffLines(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  if (!normalized) return [];
  const lines = normalized.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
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

export function computeDiffRows(oldText, newText) {
  const oldLines = splitDiffLines(oldText);
  const newLines = splitDiffLines(newText);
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

function applyReplacement(text, oldText, newText, replaceAll) {
  if (!oldText) return null;
  const index = text.indexOf(oldText);
  if (index < 0) return null;
  if (replaceAll) return text.split(oldText).join(newText);
  return text.slice(0, index) + newText + text.slice(index + oldText.length);
}

function serverCallKey(round, call) {
  return `tool:${round.id}:${call.id || call.index}`;
}

function firstNonEmptyLineText(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    if (line.trim()) return line.trim();
  }
  return '';
}

function parseJsonArraySafe(raw) {
  try {
    const value = JSON.parse(raw || '[]');
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}

function parseArgsObject(call) {
  try {
    const parsed = JSON.parse(call?.args?.text || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

function roundDetailHash(round) {
  return createHash('sha1').update(JSON.stringify({
    updatedAt: round.updatedAt || round.at || 0,
    status: round.status || '',
    thinking: [Number(round.thinking?.length) || 0, Boolean(round.thinking?.truncated)],
    text: [Number(round.text?.length) || 0, Boolean(round.text?.truncated)]
  })).digest('hex').slice(0, 16);
}

function callDetailHash(round, call) {
  const fields = call.fields || {};
  const fieldLens = {};
  for (const key of Object.keys(fields).sort()) {
    const value = fields[key];
    if (value && typeof value === 'object' && typeof value.text === 'string') {
      fieldLens[key] = [Number.isFinite(Number(value.length)) ? Number(value.length) : value.text.length, Boolean(value.truncated)];
    } else if (typeof value === 'string') {
      fieldLens[key] = [value.length, false];
    }
  }
  return createHash('sha1').update(JSON.stringify({
    updatedAt: round.updatedAt || round.at || 0,
    status: call.status || '',
    completedAt: call.completedAt ?? null,
    args: [Number.isFinite(Number(call.args?.length)) ? Number(call.args.length) : 0, Boolean(call.args?.truncated)],
    result: [Number.isFinite(Number(call.result?.length)) ? Number(call.result.length) : 0, Boolean(call.result?.truncated), Boolean(call.result?.isError)],
    fields: fieldLens
  })).digest('hex').slice(0, 16);
}

function traceFileChanges(trace) {
  const changes = new Map();
  const snapshots = new Map();
  for (const step of trace?.steps || []) {
    if (step.kind !== 'round') continue;
    for (const call of step.calls || []) {
      const key = serverCallKey(step, call);
      const fields = call.fields || {};
      const path = String(fields.path || '').trim();
      if (!path) continue;
      const pending = call.status === 'pending';
      const isError = Boolean(call.result?.isError) || call.status === 'error';
      const success = !pending && !isError;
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
        const before = knownBefore ? snapshot.text : '';
        const rows = computeDiffRows(before, after);
        const counts = diffStats(rows);
        const totalLines = Math.max(splitDiffLines(after).length, Number(fields.contentsLines) || 0);
        changes.set(key, {
          kind: 'Write', path, knownBefore, fullKnown: knownBefore,
          before, after, oldText: '', newText: '', replaceAll: false,
          beforeTruncated: false, afterTruncated,
          added: knownBefore ? counts.added : totalLines,
          removed: knownBefore ? counts.removed : 0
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
        const afterFull = beforeFull !== null ? applyReplacement(beforeFull, oldText, newText, replaceAll) : null;
        const fullKnown = beforeFull !== null && afterFull !== null;
        const beforeForDiff = fullKnown ? beforeFull : oldText;
        const afterForDiff = fullKnown ? afterFull : newText;
        const counts = diffStats(computeDiffRows(beforeForDiff, afterForDiff));
        changes.set(key, {
          kind: 'StrReplace', path, knownBefore, fullKnown,
          before: beforeFull, after: afterFull, oldText, newText, replaceAll,
          beforeTruncated: Boolean(fields.oldString?.truncated || fields.newString?.truncated),
          afterTruncated: false,
          added: counts.added, removed: counts.removed
        });
        if (success && afterFull !== null && !fields.oldString?.truncated && !fields.newString?.truncated) {
          snapshots.set(path, {text: afterFull, truncated: false});
        }
        continue;
      }
      if (call.name === 'Delete') {
        const snapshot = snapshots.get(path);
        changes.set(key, {
          kind: 'Delete', path, knownBefore: Boolean(snapshot), fullKnown: Boolean(snapshot),
          before: snapshot?.text || '', after: '', oldText: '', newText: '', replaceAll: false,
          beforeTruncated: false, afterTruncated: false, added: 0, removed: 0
        });
        if (success) snapshots.delete(path);
      }
    }
  }
  return changes;
}

function lightenFields(fields) {
  const out = {};
  const meta = {};
  for (const [key, value] of Object.entries(fields || {})) {
    if (value && typeof value === 'object' && typeof value.text === 'string') {
      const text = value.text;
      const length = Number.isFinite(Number(value.length)) ? Number(value.length) : text.length;
      const truncated = Boolean(value.truncated);
      const deferred = text.length > LIGHT_TEXT_KEEP;
      meta[key] = {length, truncated, deferred};
      out[key] = deferred ? {text: '', truncated, length, deferred: true} : {...value};
    } else if (typeof value === 'string') {
      const deferred = value.length > LIGHT_TEXT_KEEP;
      meta[key] = {length: value.length, truncated: false, deferred};
      out[key] = deferred ? '' : value;
    } else {
      out[key] = value;
    }
  }
  return {fields: out, fieldMeta: meta};
}

function buildCallPreview(call, fields) {
  const resultText = String(call.result?.text || '');
  const parsedArgs = parseArgsObject(call);
  let questions = parseJsonArraySafe(fields.questionsRaw || '');
  if (!questions.length && Array.isArray(parsedArgs.questions)) questions = parsedArgs.questions;
  const questionText = (question) => String(question?.prompt || question?.question || question?.title || question?.id || '');
  let todos = parseJsonArraySafe(fields.todosRaw || '');
  if (!todos.length && Array.isArray(parsedArgs.todos)) todos = parsedArgs.todos;
  const targetScope = parsedArgs.target && typeof parsedArgs.target === 'object' ? String(parsedArgs.target.scope || '') : '';
  const rawStamp = /is:\s*(.+)$/m.exec(resultText)?.[1]?.trim() || '';
  const datetimeStamp = rawStamp ? rawStamp.replace('T', ' ').split('.')[0].slice(0, 19) : '';
  const finalSummary = fields.finalSummary;
  return {
    commandHead: cleanLine(firstNonEmptyLineText(fields.command?.text || ''), 200),
    queryHead: cleanLine(fields.query || '', 200),
    sqlHead: cleanLine(fields.sql?.text || fields.query || '', 200),
    firstQuestion: questionText(questions[0]),
    resultLines: splitDiffLines(resultText).length,
    resultHead: cleanLine(firstNonEmptyLineText(resultText), 200),
    resultCancelled: /cancelled/i.test(resultText),
    todos: {
      total: todos.length,
      completed: todos.filter((item) => item?.status === 'completed').length,
      active: todos.filter((item) => item?.status === 'in_progress').length,
      waiting: todos.filter((item) => item?.status && item.status !== 'completed' && item.status !== 'in_progress').length
    },
    targetScope,
    datetimeStamp,
    finalSummaryLength: Number(finalSummary?.length) || String(finalSummary?.text || '').length,
    finalSummaryTruncated: Boolean(finalSummary?.truncated)
  };
}

function fieldLength(field) {
  return Number.isFinite(Number(field?.length)) ? Number(field.length) : String(field?.text || '').length;
}

export function lightenTrace(fullTrace) {
  const fileChanges = traceFileChanges(fullTrace);
  const steps = [];
  for (const step of fullTrace?.steps || []) {
    if (step.kind !== 'round') {
      steps.push({...step});
      continue;
    }
    const thinkingLength = fieldLength(step.thinking);
    const thinking = {
      text: '',
      truncated: Boolean(step.thinking?.truncated),
      length: thinkingLength,
      deferred: thinkingLength > 0
    };
    const calls = (step.calls || []).map((call) => {
      const originalFields = call.fields || {};
      const {fields, fieldMeta} = lightenFields(originalFields);
      const rawChange = fileChanges.get(serverCallKey(step, call)) || null;
      const change = rawChange ? {
        kind: rawChange.kind,
        path: rawChange.path,
        knownBefore: rawChange.knownBefore,
        fullKnown: rawChange.fullKnown,
        beforeTruncated: rawChange.beforeTruncated,
        afterTruncated: rawChange.afterTruncated,
        added: rawChange.added,
        removed: rawChange.removed
      } : null;
      return {
        index: call.index,
        id: call.id,
        name: call.name,
        summary: call.summary,
        status: call.status,
        completedAt: call.completedAt,
        durationMs: call.durationMs,
        args: {length: fieldLength(call.args), truncated: Boolean(call.args?.truncated), deferred: true},
        result: {
          isError: Boolean(call.result?.isError),
          length: fieldLength(call.result),
          truncated: Boolean(call.result?.truncated),
          deferred: true
        },
        fields,
        fieldMeta,
        preview: buildCallPreview(call, originalFields),
        change,
        subagent: call.subagent || null,
        detailKey: `call:${encodeURIComponent(step.id)}:${call.index}`,
        detailHash: callDetailHash(step, call)
      };
    });
    steps.push({
      kind: 'round',
      id: step.id,
      runId: step.runId,
      turnId: step.turnId || '',
      index: step.index,
      at: step.at,
      updatedAt: step.updatedAt,
      status: step.status,
      modelCallId: step.modelCallId,
      llm: step.llm || null,
      thinking,
      text: step.text ? {...step.text} : step.text,
      calls,
      detailKey: `round:${encodeURIComponent(step.id)}`,
      detailHash: roundDetailHash(step)
    });
  }
  return {
    trace: {...fullTrace, detailMode: 'lazy', steps},
    fileChanges
  };
}

function stepCompare(a, b) {
  const atDiff = (Number(a.at) || 0) - (Number(b.at) || 0);
  if (atDiff) return atDiff;
  if (a.kind !== b.kind) return a.kind === 'user' ? -1 : 1;
  return String(a.id || '').localeCompare(String(b.id || ''));
}

function encodeWindowCursor(conversationId, step) {
  return Buffer.from(JSON.stringify({
    v: 1,
    conversationId,
    at: Number(step.at) || 0,
    kind: step.kind,
    id: String(step.id || '')
  })).toString('base64url');
}

function decodeWindowCursor(raw) {
  try {
    const parsed = JSON.parse(Buffer.from(String(raw || ''), 'base64url').toString('utf8'));
    if (!parsed || parsed.v !== 1) return null;
    if (!parsed.conversationId || !parsed.kind || !parsed.id) return null;
    return parsed;
  } catch { return null; }
}

export function sliceTraceWindow(lightTrace, {conversationId = '', before = '', minRounds = WINDOW_DEFAULT_ROUNDS, maxSteps = WINDOW_DEFAULT_MAX_STEPS} = {}) {
  const rawSteps = Array.isArray(lightTrace?.steps) ? lightTrace.steps : [];
  const steps = rawSteps.slice().sort(stepCompare);
  const totalRounds = steps.filter((step) => step.kind === 'round').length;
  const roundsTarget = Math.min(100, Math.max(1, Math.floor(Number(minRounds) || WINDOW_DEFAULT_ROUNDS)));
  const stepsCap = Math.min(1000, Math.max(10, Math.floor(Number(maxSteps) || WINDOW_DEFAULT_MAX_STEPS)));
  let cursorMissed = false;
  let endExclusive = steps.length;
  const beforeRaw = String(before || '').trim();
  if (beforeRaw) {
    const decoded = decodeWindowCursor(beforeRaw);
    if (!decoded || String(decoded.conversationId) !== String(conversationId)) {
      cursorMissed = true;
    } else {
      const anchor = steps.findIndex((step) => step.kind === decoded.kind && String(step.id) === String(decoded.id));
      if (anchor < 0) cursorMissed = true;
      else endExclusive = anchor;
    }
  }
  let start = endExclusive;
  let rounds = 0;
  let taken = 0;
  for (let i = endExclusive - 1; i >= 0; i -= 1) {
    start = i;
    taken += 1;
    if (steps[i].kind === 'round') rounds += 1;
    if (taken >= stepsCap) break;
    if (rounds >= roundsTarget) break;
  }
  if (start > 0 && start < steps.length && steps[start].kind !== 'user') start -= 1;
  const windowSteps = steps.slice(start, endExclusive);
  const hasMore = start > 0;
  const oldestCursor = hasMore ? encodeWindowCursor(conversationId, steps[start]) : null;
  return {
    steps: windowSteps,
    window: {
      hasMore,
      oldestCursor,
      loadedSteps: windowSteps.length,
      totalSteps: steps.length,
      totalRounds,
      minRounds: roundsTarget,
      maxSteps: stepsCap,
      cursorMissed
    }
  };
}

export function traceCallDetail(fullTrace, fileChanges, {roundId, index = null, callId = ''} = {}) {
  const steps = Array.isArray(fullTrace?.steps) ? fullTrace.steps : [];
  const round = steps.find((step) => step.kind === 'round' && String(step.id) === String(roundId));
  if (!round) return null;
  if (index === null || index === undefined) {
    const thinkingText = String(round.thinking?.text || '');
    return {
      round: String(round.id),
      index: null,
      call: '',
      detailHash: roundDetailHash(round),
      thinking: {
        text: thinkingText,
        truncated: Boolean(round.thinking?.truncated),
        length: Number.isFinite(Number(round.thinking?.length)) ? Number(round.thinking.length) : thinkingText.length
      },
      args: null,
      fields: null,
      result: null,
      change: null
    };
  }
  const call = (round.calls || []).find((item) => Number(item.index) === Number(index));
  if (!call) return null;
  if (callId && String(call.id || '') !== String(callId)) return null;
  const raw = fileChanges instanceof Map ? fileChanges.get(serverCallKey(round, call)) : null;
  const change = raw ? {
    kind: raw.kind,
    path: raw.path,
    knownBefore: raw.knownBefore,
    fullKnown: raw.fullKnown,
    beforeTruncated: raw.beforeTruncated,
    afterTruncated: raw.afterTruncated,
    added: raw.added,
    removed: raw.removed,
    replaceAll: Boolean(raw.replaceAll),
    before: raw.before ?? null,
    after: raw.after ?? null,
    oldText: raw.oldText ?? '',
    newText: raw.newText ?? ''
  } : null;
  const argsText = String(call.args?.text || '');
  const resultText = String(call.result?.text || '');
  return {
    round: String(round.id),
    index: Number(call.index),
    call: String(call.id || ''),
    detailHash: callDetailHash(round, call),
    thinking: null,
    args: {
      text: argsText,
      truncated: Boolean(call.args?.truncated),
      length: Number.isFinite(Number(call.args?.length)) ? Number(call.args.length) : argsText.length
    },
    fields: call.fields || {},
    result: {
      text: resultText,
      truncated: Boolean(call.result?.truncated),
      length: Number.isFinite(Number(call.result?.length)) ? Number(call.result.length) : resultText.length,
      isError: Boolean(call.result?.isError)
    },
    change
  };
}

export function mergeTraceSteps(existingSteps, incomingSteps) {
  const map = new Map();
  for (const step of existingSteps || []) map.set(`${step.kind}\u0000${step.id}`, step);
  for (const step of incomingSteps || []) map.set(`${step.kind}\u0000${step.id}`, step);
  return [...map.values()].sort(stepCompare);
}

export async function deleteExecutionConversations(dbPath, conversationIds) {
  const ids = [...new Set((Array.isArray(conversationIds) ? conversationIds : [])
    .map((id) => String(id || '').trim())
    .filter(validConversationId))];
  if (!ids.length) return {deleted: []};
  const tableRows = await sqlite(dbPath, "SELECT name FROM sqlite_master WHERE type='table';", {
    readonly: true, json: true, timeout: 10000, busyTimeout: 5000
  }).then(parseRows);
  const tables = new Set(tableRows.map((row) => String(row.name || '')));
  const list = ids.map(quoteText).join(', ');
  const runScope = `(SELECT run_id FROM runs WHERE conversation_id IN (${list}))`;
  const roundScope = `(SELECT round_id FROM tool_rounds WHERE run_id IN ${runScope})`;
  const statements = ['PRAGMA foreign_keys=ON;', 'PRAGMA defer_foreign_keys=ON;', 'BEGIN IMMEDIATE;'];
  const del = (table, where) => {
    if (tables.has(table)) statements.push(`DELETE FROM ${quoteIdent(table)} WHERE ${where};`);
  };
  if (tables.has('runs') && tables.has('tool_rounds') && tables.has('tool_round_calls')) {
    del('tool_round_calls', `round_id IN ${roundScope}`);
  }
  if (tables.has('runs') && tables.has('tool_rounds')) {
    del('tool_rounds', `run_id IN ${runScope}`);
  }
  del('runs', `conversation_id IN (${list})`);
  del('checkpoint_messages', `conversation_id IN (${list})`);
  del('input_anchors', `conversation_id IN (${list})`);
  del('conversation_checkpoints', `conversation_id IN (${list})`);
  del('messages', `conversation_id IN (${list})`);
  del('conversations', `conversation_id IN (${list})`);
  statements.push('COMMIT;');
  await sqlite(dbPath, statements.join('\n'), {timeout: 15000, busyTimeout: 10000});
  return {deleted: ids};
}

export async function readExecutionState(dbPath, {conversation = '', now = Date.now(), limit = PROJECT_LIMIT_DEFAULT} = {}) {
  if (!fs.existsSync(dbPath)) return {exists: false, selected: null, projects: [], active: [], trace: null, now};
  let loaded;
  try {
    loaded = await loadMainProjects(dbPath);
  } catch (error) {
    if (isMissingSchema(error)) return {exists: true, selected: null, projects: [], active: [], trace: null, now};
    throw error;
  }
  const cap = clampProjectLimit(limit);
  const projects = loaded.map((project) => ({...project, sessions: project.sessions.slice(0, cap)}));
  // Quick-access list of every main conversation currently working, across
  // projects, ordered by recent activity.
  const active = [];
  for (const project of loaded) {
    for (const session of project.sessions) {
      if (!session.running) continue;
      active.push({...session, projectKey: project.key, projectName: project.name});
    }
  }
  active.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  let selected = '';
  let trace = null;
  if (conversation && validConversationId(conversation)) {
    try {
      trace = await readExecutionTrace(dbPath, {conversationId: conversation});
    } catch (error) {
      if (!isMissingSchema(error)) throw error;
      trace = null;
    }
    if (trace) selected = conversation;
  }
  if (!trace) {
    const fallback = [pickDefaultMain(loaded)];
    for (const project of loaded) for (const session of project.sessions) fallback.push(session.id);
    const tried = new Set();
    for (const id of fallback) {
      if (!id || tried.has(id)) continue;
      tried.add(id);
      try {
        trace = await readExecutionTrace(dbPath, {conversationId: id});
      } catch (error) {
        if (!isMissingSchema(error)) throw error;
        trace = null;
      }
      if (trace) { selected = id; break; }
    }
  }
  return {exists: true, selected: selected || null, projects, active, trace, now};
}

// Short, stable fingerprint of everything the page renders. Mode is included
// so switching between default and lite (the page warns about lite) also
// produces a fresh payload.
export function executionEtag(state) {
  const payload = JSON.stringify({
    exists: state.exists,
    selected: state.selected,
    projects: state.projects,
    active: state.active,
    trace: state.trace,
    mode: state.mode ?? null,
    interactions: state.interactions || [],
    queue: state.queue || null
  });
  return createHash('sha1').update(payload).digest('hex').slice(0, 24);
}
