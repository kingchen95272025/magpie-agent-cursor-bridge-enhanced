// Mirrors sessions created or forked outside the IDE (remote control page,
// Agents Window) into Cursor's own chat history.
//
// Cursor's Chat History reads `composerHeaders` (one row per chat); opening a
// chat needs `cursorDiskKV`'s `composerData:<id>` plus transcript rows:
//
//   bubbleId:<id>:<bubbleId>             one message bubble (human / thinking / text)
//   composerData.fullConversationHeadersOnly   ordered header descriptors
//
// The conversation state travels as "~" + base64(ConversationStateStructure)
// (fetched verbatim from the Agent Host, see agent-host.js) and the message
// texts are derived from the root prompt message blobs inside the Agent Host
// session's own sqlite store. Only the newest Cursor layout is written: the
// inline header list, no `headerLog` — a chunked header log written by hand
// gets reset to chunkCount 0 by the IDE on reload, taking the transcript with
// it.
//
// Every write is best effort: failures are logged and never thrown into API
// responses, the sync registry (`cursor-ide-sync.json` under the bridge config
// root) remembers which chats this module created, and chats the IDE natively
// owns (already present in composerHeaders) are never touched.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomBytes} from 'node:crypto';
import platform from '../lib/platform.js';
import {atomic} from '../lib/settings.js';
import {quoteText, sqlite} from './database.js';
import {cursorStorePaths, listWorkspaces} from './cursor-store.js';
import {scanProtoFields} from './agent-host.js';

export const IDE_SYNC_FILE = 'cursor-ide-sync.json';
export const SYNC_VERSION = 1;
export const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const READ_TIMEOUT = 20000;
const WRITE_TIMEOUT = 30000;
const BUSY_TIMEOUT = 15000;
const TEMPLATE_CACHE_MS = 10 * 60 * 1000;
const SWEEP_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const SWEEP_LIMIT = 4;
const FAIL_COOLDOWN_MS = 60 * 1000;
// Answers that cannot succeed until the session itself changes (no Agent Host
// state on disk any more, nothing displayable, no template yet). Without a
// cooldown these old or half-written sessions would sit at the head of the
// newest-first sweep queue and starve every other candidate.
const SKIP_COOLDOWN_MS = 30 * 60 * 1000;
const SKIP_COOLDOWN_KEYS = new Set(['no-state', 'no-messages', 'empty-transcript', 'no-template']);
const SCHEDULE_DELAYS_MS = [0, 2500, 8000, 20000, 45000];
const TITLE_LIMIT = 120;
const SUBTITLE_LIMIT = 120;
const SQL_CHUNK_CHARS = 90000;
const MAX_TEMPLATE_CANDIDATES = 24;
const MAX_STATE_MESSAGES = 400;
const MAX_CHUNK_READS = 8;
const QUERY_BUFFER = 64 * 1024 * 1024;

// ---------- small helpers ----------

export function cleanTitle(value, cap = TITLE_LIMIT) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > cap ? `${text.slice(0, Math.max(1, cap - 1))}…` : text;
}

function subtitleOf(value, cap = SUBTITLE_LIMIT) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > cap ? text.slice(0, cap) : text;
}

export function isoFromMs(ms) {
  const value = Number(ms);
  const safe = Number.isFinite(value) && value > 0 ? Math.floor(value) : Date.now();
  return new Date(safe).toISOString();
}

// Stable bubble ids across re-syncs: the same session + turn index always
// maps to the same id, so a re-write replaces rows instead of piling up
// orphans.
export function deterministicUuid(seed, key) {
  const hex = createHash('sha1').update(`${seed}:${key}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// The Lexical JSON Cursor keeps beside a human bubble's plain text.
export function richTextJson(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const children = lines.map((line) => ({
    children: [{detail: 0, format: 0, mode: 'normal', style: '', text: line, type: 'text', version: 1}],
    direction: 'ltr',
    format: '',
    indent: 0,
    type: 'paragraph',
    version: 1
  }));
  return JSON.stringify({
    root: {children, direction: 'ltr', format: '', indent: 0, type: 'root', version: 1}
  });
}

// ---------- transcript ----------

// The real prompt sits in the runtime user message: context blocks first, then
// <user_query>...</user_query>. Only messages carrying the tag are real turns.
export function extractUserQueryText(text) {
  const raw = String(text ?? '');
  const open = raw.lastIndexOf('<user_query>');
  if (open < 0) return '';
  const after = raw.slice(open + '<user_query>'.length);
  const close = after.indexOf('</user_query>');
  return (close >= 0 ? after.slice(0, close) : after).trim();
}

export function messageTextParts(message) {
  const content = message?.content;
  if (typeof content === 'string') return content ? [{type: 'text', text: content}] : [];
  if (!Array.isArray(content)) return [];
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (typeof part.text !== 'string' || !part.text) continue;
    parts.push({type: String(part.type || 'text'), text: part.text});
  }
  return parts;
}

// Collapses root prompt messages into displayable turns: one human text plus
// the reasoning and answer blocks of the assistant messages that followed.
export function buildTranscriptTurns(messages, {fallbackTitle = ''} = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const turns = [];
  let current = null;
  for (const message of list) {
    if (!message || typeof message !== 'object') continue;
    const role = String(message.role || '').toLowerCase();
    if (role === 'user') {
      const joined = messageTextParts(message).map((part) => part.text).join('\n');
      const query = extractUserQueryText(joined);
      if (query) {
        current = {user: query, thinking: [], text: []};
        turns.push(current);
      }
      continue;
    }
    if (role === 'assistant' && current) {
      for (const part of messageTextParts(message)) {
        if (part.type === 'reasoning') current.thinking.push(part.text.trim());
        else if (part.type === 'text') current.text.push(part.text.trim());
      }
    }
  }
  let result = turns.map((turn) => ({
    user: turn.user,
    thinking: turn.thinking.filter(Boolean).join('\n\n').trim(),
    final: turn.text.filter(Boolean).join('\n\n').trim()
  })).filter((turn) => turn.user || turn.final);
  if (!result.length && fallbackTitle) {
    const thinking = [];
    const text = [];
    for (const message of list) {
      if (!message || String(message.role || '').toLowerCase() !== 'assistant') continue;
      for (const part of messageTextParts(message)) {
        if (part.type === 'reasoning') thinking.push(part.text.trim());
        else if (part.type === 'text') text.push(part.text.trim());
      }
    }
    result = [{
      user: fallbackTitle,
      thinking: thinking.filter(Boolean).join('\n\n').trim(),
      final: text.filter(Boolean).join('\n\n').trim()
    }];
  }
  return result;
}

// ---------- conversation state ----------

// state field 1 = root_prompt_messages_json: a message blob id (32 bytes,
// agentKv:blob:<hex> in the Agent Host store) or, for short messages, the
// JSON bytes themselves.
export function stateMessageRefs(stateStr) {
  const text = String(stateStr || '');
  if (!text.startsWith('~')) return [];
  let bytes;
  try {
    bytes = Buffer.from(text.slice(1), 'base64');
  } catch {
    return [];
  }
  if (!bytes.length) return [];
  const refs = [];
  for (const field of scanProtoFields(bytes)) {
    if (field.tag !== 1 || field.wire !== 2 || !field.bytes || !field.bytes.length) continue;
    if (field.bytes.length === 32) {
      refs.push({hex: field.bytes.toString('hex')});
      continue;
    }
    try {
      const parsed = JSON.parse(field.bytes.toString('utf8'));
      if (parsed && typeof parsed === 'object') refs.push({message: parsed});
    } catch { /* not inline JSON: ignore */ }
    if (refs.length >= MAX_STATE_MESSAGES) break;
  }
  return refs.slice(0, MAX_STATE_MESSAGES);
}

export function findAhSessionDb(home, sessionId) {
  const roots = [
    path.join(home, '.grok', 'agent-host-daemon'),
    path.join(home, '.molten-glass', 'agent-host-daemon')
  ];
  for (const root of roots) {
    const file = path.join(root, 'sessions', sessionId, 'session.sqlite');
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch { /* try next root */ }
  }
  return '';
}

// The Agent Host session db may be in WAL mode without sidecars, which the
// sqlite3 CLI refuses to open read-only; a temporary copy reads cleanly and
// never disturbs the daemon's file.
export async function readAhSessionMessages({home, sessionId, refs, sql = sqlite, log = () => {}}) {
  const list = Array.isArray(refs) ? refs : [];
  if (!list.length) return [];
  const hexList = [];
  for (const ref of list) {
    if (ref?.hex && !hexList.includes(ref.hex)) hexList.push(ref.hex);
  }
  const blobs = new Map();
  if (hexList.length) {
    const source = findAhSessionDb(home, sessionId);
    if (!source) return [];
    const temp = path.join(os.tmpdir(), `magpie-ah-${sessionId.slice(0, 8)}-${randomBytes(4).toString('hex')}.sqlite`);
    try {
      fs.copyFileSync(source, temp);
      // The daemon keeps recent writes in the WAL; copying only the main file
      // would miss every message written since the last checkpoint.
      try {
        if (fs.statSync(`${source}-wal`).isFile()) fs.copyFileSync(`${source}-wal`, `${temp}-wal`);
      } catch { /* no WAL: nothing to carry over */ }
      const keys = hexList.map((hex) => quoteText(`agentKv:blob:${hex}`)).join(', ');
      const rows = await sqliteQueryJson(temp,
        `SELECT key, CAST(value AS TEXT) AS value FROM cursorDiskKV WHERE key IN (${keys});`,
        {sql, timeout: READ_TIMEOUT, maxBuffer: QUERY_BUFFER});
      for (const row of rows) {
        const key = String(row?.key || '');
        if (!key.startsWith('agentKv:blob:')) continue;
        try {
          const message = JSON.parse(String(row.value ?? ''));
          if (message && typeof message === 'object') blobs.set(key.slice('agentKv:blob:'.length), message);
        } catch { /* not a JSON message blob */ }
      }
    } catch (error) {
      log(`cursor ide sync: reading agent host messages failed (${sessionId}): ${error?.message || error}`);
    } finally {
      for (const suffix of ['', '-wal', '-shm']) {
        try { fs.rmSync(`${temp}${suffix}`, {force: true}); } catch { /* ignore */ }
      }
    }
  }
  const messages = [];
  for (const ref of list) {
    if (ref?.message) messages.push(ref.message);
    else if (ref?.hex && blobs.has(ref.hex)) messages.push(blobs.get(ref.hex));
  }
  return messages;
}

// ---------- cursor store access ----------

function parseJsonArray(text) {
  try {
    const value = JSON.parse(String(text || ''));
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

async function sqliteQueryJson(dbPath, sqlText, {sql = sqlite, timeout = READ_TIMEOUT, maxBuffer = QUERY_BUFFER} = {}) {
  const output = await sql(dbPath, sqlText, {
    readonly: true,
    json: true,
    timeout,
    busyTimeout: 5000,
    maxBuffer
  });
  return parseJsonArray(output);
}

async function composerExists(stateDb, sessionId, {sql = sqlite} = {}) {
  const rows = await sqliteQueryJson(stateDb,
    `SELECT composerId FROM composerHeaders WHERE composerId = ${quoteText(sessionId)} LIMIT 1;`, {sql});
  return rows.length > 0;
}

// workspaceId is the directory name of workspaceStorage/<id>; workspace.json
// there maps it back to the project folder. Matching the session's workspace
// keeps the chat in the same project group as its IDE-native neighbours.
export function resolveWorkspaceId(workspace, {home = os.homedir(), workspaces = null} = {}) {
  const target = String(workspace || '').trim();
  if (!target) return {id: '', folder: ''};
  let list = workspaces;
  if (!list) {
    try { list = listWorkspaces(cursorStorePaths(home).workspaceStorage); } catch { list = []; }
  }
  const normalize = (value) => {
    let text = path.resolve(String(value || '')).replace(/[\\/]+$/, '');
    try { text = fs.realpathSync(text); } catch { /* keep lexical path */ }
    return process.platform === 'win32' ? text.toLowerCase() : text;
  };
  const wanted = normalize(target);
  for (const entry of list || []) {
    if (!entry?.folder) continue;
    if (normalize(entry.folder) === wanted) return {id: String(entry.id || ''), folder: String(entry.folder)};
  }
  return {id: '', folder: ''};
}

function workspaceIdentifierFor(workspaceId, folder) {
  const fsPath = String(folder || '');
  if (!workspaceId && !fsPath) return null;
  const external = fsPath
    ? `file://${fsPath.split('/').map((segment) => encodeURIComponent(segment)).join('/')}`
    : '';
  return {id: workspaceId, uri: {$mid: 1, fsPath, external, path: fsPath, scheme: 'file'}};
}

async function readChunkHeaders(stateDb, composerId, headerLog, {sql = sqlite} = {}) {
  const chunkCount = Math.min(MAX_CHUNK_READS, Math.max(0, Number(headerLog?.chunkCount) || 0));
  if (!chunkCount) return [];
  const keys = [];
  for (let index = 0; index < chunkCount; index += 1) {
    keys.push(`composerConvHeaders:${composerId}:${String(index).padStart(6, '0')}`);
  }
  const rows = await sqliteQueryJson(stateDb,
    `SELECT key, value FROM cursorDiskKV WHERE key IN (${keys.map((key) => quoteText(key)).join(', ')});`, {sql});
  const byKey = new Map(rows.map((row) => [String(row.key), row.value]));
  const headers = [];
  for (const key of keys) {
    const raw = byKey.get(key);
    if (!raw) continue;
    const parsed = parseJsonArray(raw);
    for (const item of parsed) {
      if (item && typeof item === 'object' && typeof item.bubbleId === 'string') headers.push(item);
    }
  }
  return headers;
}

// Templates come from real chats already in the local store, so every field
// Cursor 3.x expects (including `_v`) is present without hard-coding a schema.
// The same workspace is preferred so workspaceIdentifier is already right.
export async function loadCursorTemplates({stateDb, workspaceId = '', sql = sqlite} = {}) {
  const heads = await sqliteQueryJson(stateDb,
    `SELECT composerId, workspaceId, value FROM composerHeaders WHERE isSubagent = 0 ORDER BY lastUpdatedAt DESC LIMIT 40;`, {sql});
  if (!heads.length) return null;
  const ranked = [...heads].sort((a, b) => Number(String(b?.workspaceId || '') === workspaceId) - Number(String(a?.workspaceId || '') === workspaceId));
  const ids = ranked.slice(0, MAX_TEMPLATE_CANDIDATES).map((row) => String(row?.composerId || '')).filter(Boolean);
  if (!ids.length) return null;
  const dataRows = await sqliteQueryJson(stateDb,
    `SELECT key, value FROM cursorDiskKV WHERE key IN (${ids.map((id) => quoteText(`composerData:${id}`)).join(', ')});`, {sql});
  const dataById = new Map(dataRows.map((row) => [String(row.key || '').slice('composerData:'.length), row.value]));

  let headTpl = null;
  let dataTpl = null;
  let humanTpl = null;
  let thinkTpl = null;
  let textTpl = null;
  for (const row of ranked.slice(0, MAX_TEMPLATE_CANDIDATES)) {
    if (headTpl && dataTpl && humanTpl && textTpl) break;
    const id = String(row?.composerId || '');
    const rawData = dataById.get(id);
    if (!id || !rawData) continue;
    let data;
    try { data = JSON.parse(rawData); } catch { continue; }
    if (!headTpl) {
      try { headTpl = JSON.parse(row.value); } catch { headTpl = null; }
    }
    if (!dataTpl) dataTpl = data;
    if (humanTpl && textTpl) continue;

    let headers = [];
    if (data.headerLog && Number(data.headerLog.count) > 0) {
      try { headers = await readChunkHeaders(stateDb, id, data.headerLog, {sql}); } catch { headers = []; }
    } else if (Array.isArray(data.fullConversationHeadersOnly) && data.fullConversationHeadersOnly.length) {
      headers = data.fullConversationHeadersOnly;
    }
    if (!headers.length) continue;
    const wanted = [];
    if (!humanTpl) {
      const hit = headers.find((item) => Number(item?.type) === 1 && typeof item?.bubbleId === 'string');
      if (hit) wanted.push([hit.bubbleId, 'human']);
    }
    if (!thinkTpl) {
      const hit = headers.find((item) => item?.grouping?.hasThinking && typeof item?.bubbleId === 'string');
      if (hit) wanted.push([hit.bubbleId, 'think']);
    }
    if (!textTpl) {
      const hit = headers.find((item) => Number(item?.type) === 2 && item?.grouping?.hasText
        && !item?.grouping?.hasThinking && typeof item?.bubbleId === 'string');
      if (hit) wanted.push([hit.bubbleId, 'text']);
    }
    if (!wanted.length) continue;
    const bubbleRows = await sqliteQueryJson(stateDb,
      `SELECT key, value FROM cursorDiskKV WHERE key IN (${wanted.map(([bubbleId]) => quoteText(`bubbleId:${id}:${bubbleId}`)).join(', ')});`, {sql});
    const byKey = new Map(bubbleRows.map((item) => [String(item.key), item.value]));
    for (const [bubbleId, kind] of wanted) {
      const raw = byKey.get(`bubbleId:${id}:${bubbleId}`);
      if (!raw) continue;
      let obj;
      try { obj = JSON.parse(raw); } catch { continue; }
      if (!obj || typeof obj !== 'object') continue;
      if (kind === 'human' && !humanTpl) humanTpl = obj;
      else if (kind === 'think' && !thinkTpl) thinkTpl = obj;
      else if (kind === 'text' && !textTpl) textTpl = obj;
    }
  }
  if (!headTpl || !dataTpl || !humanTpl || !textTpl) return null;
  return {head: headTpl, data: dataTpl, human: humanTpl, think: thinkTpl || null, text: textTpl};
}

// ---------- record building (pure) ----------

// Produces the three record shapes Cursor's chat history expects. Returns
// null when nothing displayable can be built. `messages` are the root prompt
// message JSON objects in conversation order.
export function buildIdeSessionRecords({
  sessionId,
  title = '',
  stateStr = '',
  messages = [],
  createdAt = 0,
  updatedAt = 0,
  workspaceId = '',
  workspaceFolder = '',
  templates = null
} = {}) {
  if (!CONVERSATION_ID.test(String(sessionId || ''))) return null;
  if (!templates?.head || !templates?.data || !templates?.human || !templates?.text) return null;
  const turns = buildTranscriptTurns(messages, {fallbackTitle: title});
  if (!turns.length) return null;

  const createdFallback = Math.floor(Number(updatedAt) || 0) || Date.now();
  const created = Math.max(0, Math.floor(Number(createdAt) || 0)) || createdFallback;
  const updated = Math.max(created, Math.floor(Number(updatedAt) || 0) || created);

  const bubbles = [];
  const headers = [];
  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index];
    const span = updated - created;
    const turnStart = created + Math.floor((span * index) / turns.length);
    const turnEnd = created + Math.floor((span * (index + 1)) / turns.length);
    const thinkAt = Math.min(turnEnd, turnStart + Math.floor((turnEnd - turnStart) / 3));
    const textAt = Math.min(turnEnd, turnStart + Math.floor(((turnEnd - turnStart) * 2) / 3));
    const humanId = deterministicUuid(sessionId, `human:${index}`);

    const human = {
      ...templates.human,
      bubbleId: humanId,
      text: turn.user,
      richText: richTextJson(turn.user),
      createdAt: isoFromMs(turnStart),
      startedAtMs: turnStart,
      completedAtMs: turnStart,
      requestId: deterministicUuid(sessionId, `request:${index}`),
      checkpointId: deterministicUuid(sessionId, `checkpoint:${index}`)
    };
    bubbles.push({key: `bubbleId:${sessionId}:${humanId}`, value: JSON.stringify(human)});
    headers.push({
      bubbleId: humanId,
      type: 1,
      grouping: {isRenderable: true, hasText: true, isShortPlainText: true, toolDisplayComputed: true},
      contentHeightHint: 42,
      createdAt: isoFromMs(turnStart),
      startedAtMs: turnStart,
      completedAtMs: turnStart
    });

    let sub = 0;
    if (turn.thinking && templates.think) {
      const durationMs = Math.max(500, textAt - thinkAt);
      const thinkId = `${humanId}/s:${sub}`;
      const think = {
        ...templates.think,
        bubbleId: thinkId,
        thinking: {text: turn.thinking},
        thinkingDurationMs: durationMs,
        createdAt: isoFromMs(thinkAt)
      };
      bubbles.push({key: `bubbleId:${sessionId}:${thinkId}`, value: JSON.stringify(think)});
      headers.push({
        bubbleId: thinkId,
        type: 2,
        grouping: {isRenderable: true, capabilityType: 30, hasThinking: true, thinkingDurationMs: durationMs, toolDisplayComputed: true},
        createdAt: isoFromMs(thinkAt)
      });
      sub += 1;
    }
    if (turn.final) {
      const textId = `${humanId}/s:${sub}`;
      const text = {
        ...templates.text,
        bubbleId: textId,
        text: turn.final,
        createdAt: isoFromMs(textAt)
      };
      bubbles.push({key: `bubbleId:${sessionId}:${textId}`, value: JSON.stringify(text)});
      headers.push({
        bubbleId: textId,
        type: 2,
        grouping: {isRenderable: true, hasText: true, hasReplyText: true, isKeptFinalAiVisibleOutsideWorkedForGroup: true, toolDisplayComputed: true},
        createdAt: isoFromMs(textAt),
        contentHeightHint: 298
      });
    }
  }

  const lastFinal = turns[turns.length - 1]?.final || '';
  const subtitle = subtitleOf(lastFinal);
  const workspaceIdentifier = workspaceIdentifierFor(workspaceId, workspaceFolder);

  const head = {
    ...templates.head,
    composerId: sessionId,
    name: title,
    subtitle,
    createdAt: created,
    lastUpdatedAt: updated,
    conversationCheckpointLastUpdatedAt: updated,
    hasUnreadMessages: false,
    hasBlockingPendingActions: false,
    hasPendingPlan: false,
    isDraft: false,
    isWorktree: false,
    worktreeStartedReadOnly: false,
    isSpec: false,
    isProject: false,
    isBestOfNsubcomposer: false,
    numSubComposers: 0,
    contextUsagePercent: 0,
    totalLinesAdded: 0,
    totalLinesRemoved: 0,
    filesChangedCount: 0,
    referencedPlans: [],
    trackedGitRepos: []
  };
  if (workspaceIdentifier) head.workspaceIdentifier = workspaceIdentifier;

  const data = {
    ...templates.data,
    composerId: sessionId,
    name: title,
    subtitle,
    createdAt: created,
    lastUpdatedAt: updated,
    conversationCheckpointLastUpdatedAt: updated,
    conversationState: stateStr,
    blobEncryptionKey: randomBytes(32).toString('base64'),
    conversationMap: {},
    fullConversationHeadersOnly: headers,
    latestChatGenerationUUID: '',
    status: 'completed',
    hasLoaded: true,
    isNAL: true,
    isAgentic: true,
    usageData: {},
    contextUsagePercent: 0,
    contextTokensUsed: 0,
    promptTokenBreakdown: {},
    capabilities: [],
    todos: [],
    subComposerIds: [],
    subagentComposerIds: [],
    capabilityContexts: [],
    isDraft: false,
    isSpec: false,
    isProject: false,
    isBestOfNsubcomposer: false,
    isBestOfNParent: false,
    isArchived: false,
    text: '',
    richText: '',
    generatingBubbleIds: [],
    queueItems: [],
    hasUnreadMessages: false,
    filesChangedCount: 0,
    totalLinesAdded: 0,
    totalLinesRemoved: 0,
    addedFiles: 0,
    removedFiles: 0,
    allAttachedFileCodeChunksUris: [],
    originalFileStates: {},
    newlyCreatedFiles: [],
    newlyCreatedFolders: [],
    trackedGitRepos: []
  };
  delete data.headerLog;
  if (workspaceIdentifier) data.workspaceIdentifier = workspaceIdentifier;

  return {
    head: JSON.stringify(head),
    data: JSON.stringify(data),
    bubbles,
    headers,
    turns: turns.length,
    hasFinal: Boolean(lastFinal)
  };
}

// ---------- sqlite writes ----------

async function runSqlWrites(stateDb, statements, {sql = sqlite} = {}) {
  let batch = [];
  let size = 0;
  const flush = async () => {
    if (!batch.length) return;
    const script = ['BEGIN IMMEDIATE;', ...batch, 'COMMIT;'].join('\n');
    await sql(stateDb, script, {timeout: WRITE_TIMEOUT, busyTimeout: BUSY_TIMEOUT});
    batch = [];
    size = 0;
  };
  for (const statement of statements) {
    const length = String(statement).length;
    if (batch.length && size + length > SQL_CHUNK_CHARS) await flush();
    batch.push(statement);
    size += length;
  }
  await flush();
}

// ---------- orchestrator ----------

export function createCursorIdeSync({
  home = os.homedir(),
  root = platform.current.paths(home).config,
  log = () => {},
  now = Date.now,
  readState = null,
  sql = sqlite,
  templateCacheMs = TEMPLATE_CACHE_MS,
  sweepWindowMs = SWEEP_WINDOW_MS,
  sweepLimit = SWEEP_LIMIT,
  scheduleDelaysMs = SCHEDULE_DELAYS_MS
} = {}) {
  const registryFile = path.join(root, IDE_SYNC_FILE);
  let registry = null;
  const inFlight = new Set();
  const failUntil = new Map();
  const templateCache = new Map();
  let sweepBusy = false;

  function loadRegistry() {
    if (registry) return registry;
    try {
      const raw = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
      const sessions = raw && typeof raw === 'object' && raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {};
      registry = {version: SYNC_VERSION, sessions};
    } catch {
      registry = {version: SYNC_VERSION, sessions: {}};
    }
    return registry;
  }

  function saveRegistry() {
    try {
      atomic(registryFile, JSON.stringify(registry, null, 2));
    } catch (error) {
      log(`cursor ide sync: registry write failed: ${error?.message || error}`);
    }
  }

  async function templatesFor(stateDb, workspaceId) {
    const cacheKey = `${stateDb}|${workspaceId}`;
    const cached = templateCache.get(cacheKey);
    if (cached && now() - cached.at < templateCacheMs) return cached.templates;
    const templates = await loadCursorTemplates({stateDb, workspaceId, sql});
    if (templates) templateCache.set(cacheKey, {at: now(), templates});
    return templates;
  }

  async function syncOne(candidate, {ignoreUpdatedAt = false, force = false} = {}) {
    const sessionId = String(candidate?.id || '').trim();
    if (!CONVERSATION_ID.test(sessionId)) return {skipped: 'bad-id'};
    if (typeof readState !== 'function') return {skipped: 'no-state-reader'};
    const updatedAt = Math.max(0, Math.floor(Number(candidate?.updatedAt) || 0));
    const title = cleanTitle(candidate?.title || '');
    const workspace = String(candidate?.workspace || '').trim();
    const stateDb = cursorStorePaths(home).stateDb;
    if (!fs.existsSync(stateDb)) return {skipped: 'no-cursor-db'};

    loadRegistry();
    let marker = registry.sessions[sessionId] || null;
    if (!force && !ignoreUpdatedAt && updatedAt > 0 && marker && Number(marker.updatedAt) >= updatedAt) {
      return {skipped: 'unchanged', hasFinal: Boolean(marker.hasFinal)};
    }
    if (marker?.suppressedAt && !force) return {skipped: 'suppressed'};

    const exists = await composerExists(stateDb, sessionId, {sql});
    if (!marker && exists) return {skipped: 'native'};
    if (marker && !exists) {
      marker.suppressedAt = now();
      marker.updatedAt = Math.max(updatedAt, Number(marker.updatedAt) || 0);
      saveRegistry();
      return {skipped: 'removed'};
    }

    const stateStr = await readState(sessionId);
    if (!stateStr || !stateStr.startsWith('~')) return {skipped: 'no-state'};
    const stateHash = createHash('sha1').update(stateStr).digest('hex');
    if (!force && marker && marker.stateHash === stateHash) {
      if (updatedAt > (Number(marker.updatedAt) || 0)) {
        marker.updatedAt = updatedAt;
        saveRegistry();
      }
      return {skipped: 'same-state', hasFinal: Boolean(marker.hasFinal)};
    }

    const refs = stateMessageRefs(stateStr);
    const messages = await readAhSessionMessages({home, sessionId, refs, sql, log});
    if (!messages.length) return {skipped: 'no-messages'};
    const workspaceMatch = resolveWorkspaceId(workspace, {home});
    const templates = await templatesFor(stateDb, workspaceMatch.id);
    if (!templates) return {skipped: 'no-template'};

    const created = Math.max(0, Math.floor(Number(candidate?.createdAt) || 0))
      || Math.max(0, Number(marker?.createdAt) || 0)
      || updatedAt
      || now();
    const finalUpdated = Math.max(updatedAt || 0, created + 1);
    const records = buildIdeSessionRecords({
      sessionId,
      title,
      stateStr,
      messages,
      createdAt: created,
      updatedAt: finalUpdated,
      workspaceId: workspaceMatch.id,
      workspaceFolder: workspaceMatch.folder || workspace,
      templates
    });
    if (!records) return {skipped: 'empty-transcript'};

    const statements = [
      `DELETE FROM cursorDiskKV WHERE key GLOB ${quoteText(`bubbleId:${sessionId}:*`)};`,
      `DELETE FROM cursorDiskKV WHERE key GLOB ${quoteText(`composerConvHeaders:${sessionId}:*`)};`,
      `INSERT OR REPLACE INTO composerHeaders (composerId, workspaceId, createdAt, lastUpdatedAt, isArchived, isSubagent, recency, checkpointAt, value, subagentTypeName) VALUES (${quoteText(sessionId)}, ${quoteText(workspaceMatch.id)}, ${created}, ${finalUpdated}, 0, 0, ${finalUpdated}, ${finalUpdated}, ${quoteText(records.head)}, '');`,
      `INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (${quoteText(`composerData:${sessionId}`)}, ${quoteText(records.data)});`,
      ...records.bubbles.map((bubble) => `INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (${quoteText(bubble.key)}, ${quoteText(bubble.value)});`)
    ];
    await runSqlWrites(stateDb, statements, {sql});

    registry.sessions[sessionId] = {
      updatedAt: Math.max(finalUpdated, Number(marker?.updatedAt) || 0),
      createdAt: created,
      stateHash,
      title,
      hasFinal: records.hasFinal,
      bubbles: records.bubbles.length,
      syncedAt: now()
    };
    saveRegistry();
    log(`cursor ide sync: session=${sessionId} turns=${records.turns} bubbles=${records.bubbles.length} title=${title.slice(0, 40)}`);
    return {status: 'synced', turns: records.turns, bubbles: records.bubbles.length, hasFinal: records.hasFinal};
  }

  async function syncGuarded(candidate, options) {
    const sessionId = String(candidate?.id || '').trim();
    if (!CONVERSATION_ID.test(sessionId)) return {skipped: 'bad-id'};
    if (inFlight.has(sessionId)) return {skipped: 'inflight'};
    const until = failUntil.get(sessionId) || 0;
    if (until > now()) return {skipped: 'cooldown'};
    inFlight.add(sessionId);
    try {
      const result = await syncOne(candidate, options);
      if (result?.error) failUntil.set(sessionId, now() + FAIL_COOLDOWN_MS);
      return result;
    } catch (error) {
      failUntil.set(sessionId, now() + FAIL_COOLDOWN_MS);
      log(`cursor ide sync failed session=${sessionId}: ${error?.message || error}`);
      return {error: String(error?.message || error)};
    } finally {
      inFlight.delete(sessionId);
    }
  }

  // Quick retry chain after creating / forking a session: the first turn is
  // usually still streaming, so the state grows until the final answer lands.
  function schedule(candidate, {delays = scheduleDelaysMs} = {}) {
    if (typeof readState !== 'function') return;
    const sessionId = String(candidate?.id || '').trim();
    if (!CONVERSATION_ID.test(sessionId)) return;
    const base = {
      id: sessionId,
      title: candidate?.title || '',
      workspace: candidate?.workspace || '',
      createdAt: Math.max(0, Number(candidate?.createdAt) || 0) || now()
    };
    const tracker = {done: false};
    for (const delay of delays) {
      const timer = setTimeout(() => {
        if (tracker.done) return;
        void (async () => {
          const result = await syncGuarded({...base, updatedAt: now()}, {ignoreUpdatedAt: true});
          if (result?.hasFinal) tracker.done = true;
        })();
      }, Math.max(0, Number(delay) || 0));
      timer.unref?.();
    }
  }

  // Candidates come from the overview list (id / title / workspace /
  // updatedAt). Sessions the IDE natively owns are skipped in one batch query;
  // sessions this module created are re-synced when their updatedAt grows.
  async function sweep(candidates, {limit = sweepLimit} = {}) {
    if (typeof readState !== 'function') return {skipped: 'no-state-reader'};
    if (sweepBusy) return {skipped: 'busy'};
    sweepBusy = true;
    try {
      loadRegistry();
      const stateDb = cursorStorePaths(home).stateDb;
      if (!fs.existsSync(stateDb)) return {skipped: 'no-cursor-db'};
      const stamp = now();
      const oldest = sweepWindowMs > 0 ? stamp - sweepWindowMs : 0;
      const pending = [];
      const unknown = [];
      for (const item of Array.isArray(candidates) ? candidates : []) {
        const id = String(item?.id || '').trim();
        if (!CONVERSATION_ID.test(id)) continue;
        const updatedAt = Math.max(0, Number(item?.updatedAt) || 0);
        if (oldest && updatedAt && updatedAt < oldest) continue;
        if ((failUntil.get(id) || 0) > stamp) continue;
        const marker = registry.sessions[id];
        if (marker) {
          if (marker.suppressedAt) continue;
          if (updatedAt > (Number(marker.updatedAt) || 0)) pending.push({...item, id});
        } else {
          unknown.push({...item, id});
        }
      }
      let missing = unknown;
      if (unknown.length) {
        const ids = unknown.slice(0, 200).map((item) => item.id);
        const rows = await sqliteQueryJson(stateDb,
          `SELECT composerId FROM composerHeaders WHERE composerId IN (${ids.map((id) => quoteText(id)).join(', ')});`, {sql});
        const present = new Set(rows.map((row) => String(row.composerId)));
        missing = unknown.filter((item) => !present.has(item.id));
      }
      const order = (a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0) || String(a.id).localeCompare(String(b.id));
      const todo = [...pending.sort(order), ...missing.sort(order)].slice(0, Math.max(0, Number(limit) || 0));
      let synced = 0;
      for (const candidate of todo) {
        const result = await syncGuarded(candidate, {ignoreUpdatedAt: true});
        if (result?.status === 'synced') synced += 1;
        else if (SKIP_COOLDOWN_KEYS.has(result?.skipped)) failUntil.set(candidate.id, now() + SKIP_COOLDOWN_MS);
      }
      return {considered: todo.length, synced};
    } finally {
      sweepBusy = false;
    }
  }

  async function renameSession(sessionId, title) {
    const id = String(sessionId || '').trim();
    const name = cleanTitle(title);
    if (!CONVERSATION_ID.test(id) || !name) return {skipped: 'bad-input'};
    loadRegistry();
    const marker = registry.sessions[id];
    if (!marker) return {skipped: 'untracked'};
    const stateDb = cursorStorePaths(home).stateDb;
    if (!fs.existsSync(stateDb)) return {skipped: 'no-cursor-db'};
    try {
      await runSqlWrites(stateDb, [
        `UPDATE composerHeaders SET value = json_set(value, '$.name', ${quoteText(name)}) WHERE composerId = ${quoteText(id)};`,
        `UPDATE cursorDiskKV SET value = json_set(value, '$.name', ${quoteText(name)}) WHERE key = ${quoteText(`composerData:${id}`)};`
      ], {sql});
      marker.title = name;
      saveRegistry();
      return {renamed: true};
    } catch (error) {
      log(`cursor ide sync: rename failed session=${id}: ${error?.message || error}`);
      return {error: String(error?.message || error)};
    }
  }

  // Deleting the remote session removes the mirrored chat as well — but only
  // when this module created it (registry marker), never a native chat.
  async function forgetSession(sessionId) {
    const id = String(sessionId || '').trim();
    if (!CONVERSATION_ID.test(id)) return {skipped: 'bad-id'};
    loadRegistry();
    const marker = registry.sessions[id];
    if (!marker) return {skipped: 'untracked'};
    const stateDb = cursorStorePaths(home).stateDb;
    if (fs.existsSync(stateDb)) {
      try {
        await runSqlWrites(stateDb, [
          `DELETE FROM composerHeaders WHERE composerId = ${quoteText(id)};`,
          `DELETE FROM cursorDiskKV WHERE key GLOB ${quoteText(`bubbleId:${id}:*`)};`,
          `DELETE FROM cursorDiskKV WHERE key GLOB ${quoteText(`composerConvHeaders:${id}:*`)};`,
          `DELETE FROM cursorDiskKV WHERE key IN (${quoteText(`composerData:${id}`)}, ${quoteText(`composerRootWriterDiagnostic:${id}`)}, ${quoteText(`composerTranscriptHeightTailIde:${id}`)});`
        ], {sql});
      } catch (error) {
        log(`cursor ide sync: delete failed session=${id}: ${error?.message || error}`);
        return {error: String(error?.message || error)};
      }
    }
    delete registry.sessions[id];
    saveRegistry();
    return {forgotten: true};
  }

  return {
    syncSession: syncGuarded,
    schedule,
    sweep,
    renameSession,
    forgetSession,
    registry: () => loadRegistry()
  };
}
