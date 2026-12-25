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

function query(dbPath, sql) {
  return sqlite(dbPath, sql, {readonly: true, json: true, timeout: 15000}).then(parseRows);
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

function cleanWorkspace(raw) {
  return decodeJsonStringPrefix(raw);
}

function projectKeyFor(workspace) {
  return workspace || NO_PROJECT_KEY;
}

function projectNameFor(workspace) {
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

export async function readExecutionTrace(dbPath, {conversationId} = {}) {
  if (!validConversationId(conversationId)) return null;
  const q = quoteText(conversationId);
  const [metaRows, workspaceRows, runRows, userRows, roundRows, assistantRows, callRows, llmRows, modelConfigRows] = await Promise.all([
    query(dbPath, `SELECT c.conversation_id, c.active_run_id, c.updated_at_ms,
      (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.conversation_id AND m.role='user' AND m.origin='runtime' AND instr(m.payload_json,'Task subagent')>0) AS subagent_hits
      FROM conversations c WHERE c.conversation_id = ${q};`),
    query(dbPath, `SELECT substr(text, instr(text,'Workspace Path: ')+16, 300) AS workspace_raw
      FROM (SELECT ${TEXT_EXPR} AS text FROM messages WHERE conversation_id = ${q} AND role='user' AND origin='prompt' ORDER BY created_at_ms, message_id)
      WHERE instr(text,'Workspace Path: ')>0 LIMIT 1;`),
    query(dbPath, `SELECT run_id, status, created_at_ms, updated_at_ms,
        substr(COALESCE(failure_summary,''), 1, ${SUMMARY_CAP}) AS failure_summary,
        substr(COALESCE(failure_category,''), 1, 120) AS failure_category
      FROM runs WHERE conversation_id = ${q} ORDER BY created_at_ms, run_id;`),
    query(dbPath, `SELECT message_id, created_at_ms, substr(text, instr(text,'<user_query>'), ${QUERY_CAP}) AS query_raw
      FROM (SELECT message_id, created_at_ms, ${TEXT_EXPR} AS text FROM messages
        WHERE conversation_id = ${q} AND role='user' AND origin='runtime' AND instr(payload_json,'<user_query>')>0)
      WHERE instr(text,'<user_query>')>0 ORDER BY created_at_ms, message_id;`),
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
    readModelConfigs(dbPath)
  ]);
  const meta = metaRows[0];
  if (!meta) return null;

  const workspaceRaw = String(workspaceRows[0]?.workspace_raw || '');
  const workspace = workspaceRaw.split(/\r?\n/)[0].trim();

  const runs = runRows.map((row) => ({
    id: String(row.run_id || ''),
    status: String(row.status || 'unknown'),
    createdAt: Number(row.created_at_ms) || 0,
    updatedAt: Number(row.updated_at_ms) || 0,
    failure: [row.failure_category, row.failure_summary].filter(Boolean).join(': ').trim()
  }));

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
    steps.push({
      kind: 'user',
      id: String(row.message_id || ''),
      at: Number(row.created_at_ms) || 0,
      text: {text, truncated, length: text.length}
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
    steps.push({
      kind: 'round',
      id: roundId,
      runId: String(row.run_id || ''),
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

  let lastActivityAt = Number(meta.updated_at_ms) || 0;
  for (const run of runs) lastActivityAt = Math.max(lastActivityAt, run.updatedAt, run.createdAt);
  for (const call of llmCalls) lastActivityAt = Math.max(lastActivityAt, call.createdAt, call.finishedAt || 0);
  for (const round of steps) {
    if (round.kind !== 'round') continue;
    lastActivityAt = Math.max(lastActivityAt, round.at, round.updatedAt);
    for (const call of round.calls) if (call.completedAt) lastActivityAt = Math.max(lastActivityAt, call.completedAt);
  }

  const firstUser = steps.find((step) => step.kind === 'user' && step.text.text);
  const title = firstUser ? snippet(firstUser.text.text) : '（无用户输入）';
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
  let live = {state: 'idle'};
  if (runningCall) {
    live = {state: 'model', label: '模型生成中', model: runningCall.model, callId: runningCall.id, runId: runningCall.runId, startedAt: runningCall.createdAt};
  } else {
    for (const round of pendingRounds) {
      const pending = round.calls.filter((call) => call.status === 'pending');
      if (!pending.length) continue;
      live = {state: 'tool', label: '等待客户端返回工具结果', names: pending.map((call) => call.name), callIds: pending.map((call) => call.id), runId: round.runId, startedAt: round.at, roundId: round.id};
      break;
    }
    if (live.state === 'idle' && pendingRounds.length) {
      live = {state: 'waiting', label: '等待客户端响应', runId: pendingRounds[0].runId, startedAt: pendingRounds[0].updatedAt, roundId: pendingRounds[0].id};
    }
    if (live.state === 'idle') {
      const runningRun = runs.filter((run) => run.status === 'running').sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (runningRun) live = {state: 'waiting', label: '等待客户端响应', runId: runningRun.id, startedAt: runningRun.updatedAt};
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
