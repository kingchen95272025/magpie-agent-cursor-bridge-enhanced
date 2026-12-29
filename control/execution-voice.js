import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http2 from 'node:http2';
import crypto, {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import platform, {cursorUserDirFor} from '../lib/platform.js';
import {powershellExecutable} from '../lib/install.js';
import {sqlite, quoteText} from './database.js';

// Voice capabilities for the remote execution page (Voice Input + Voice
// Chat), see docs/remote-voice-design.md.
//
// Two independent channels:
//
//   Voice Input  browser PCM16 24 kHz → StreamStt (Connect bidi over h2c to the
//                local engine backend) → transcript text.
//   Voice Chat   MintRealtimeVoiceSecret (engine backend → api2.cursor.sh) →
//                xAI Realtime WebSocket (api.x.ai) with PCM16 24 kHz in/out,
//                server VAD, `send_task` function tool bridged to Agent Host.
//
// Credentials never leave this process: the Cursor access token is read from
// Cursor's state.vscdb and decrypted locally with the platform's safeStorage
// secret — macOS Keychain (`Cursor Safe Storage`) or, on Windows, the DPAPI
// key in Cursor's `Local State` — the same way Cursor's own safeStorage does it.

export const VOICE_SAMPLE_RATE = 24000;
export const VOICE_BYTES_PER_SAMPLE = 2;
// Voice Chat 默认省流格式：G.711 μ-law 8 kHz（1 字节/样本），24 kHz PCM16 的
// 带宽约为其 6 倍，公网隧道下更容易保持实时；高清格式（pcm 24 kHz）可切换。
export const VOICE_PCMU_RATE = 8000;
export const VOICE_DEFAULT_AUDIO_FORMAT = 'pcmu';
// 60 s of PCM16 mono is the longest single Voice Input recording accepted.
export const VOICE_MAX_PCM_BYTES = VOICE_SAMPLE_RATE * VOICE_BYTES_PER_SAMPLE * 60;
export const VOICE_MAX_AUDIO_CHUNK_BYTES = 256 * 1024;
export const VOICE_REALTIME_HOST = 'api.x.ai';
export const VOICE_REALTIME_ALLOWED_PREFIX = 'wss://api.x.ai/';
export const VOICE_DOH_URL = 'https://cloudflare-dns.com/dns-query?name=api.x.ai&type=A';
export const VOICE_TRANSCRIBE_MODEL = 'grok-transcribe';
export const VOICE_MAX_ACTIVE_CALLS = 2;
// 有序音频上传：允许浏览器并发发送多个分块（按 RTT 隐藏延迟），服务端按 seq
// 重排后转发；缺失分块超过 VOICE_AUDIO_GAP_MS 后跳过，避免单个丢包卡死整条语音流。
const VOICE_AUDIO_PENDING_LIMIT = 512;
const VOICE_AUDIO_PENDING_BYTES = 8 * 1024 * 1024;
const VOICE_AUDIO_GAP_MS = 1500;

const ACCESS_TOKEN_KEY = 'cursorAuth/accessToken';
const LEGACY_ACCESS_TOKEN_KEY = 'cursor.accessToken';
const SAFE_STORAGE_PREFIX = 'cursor-safe-storage:v1:';
const KEYCHAIN_SERVICE = 'Cursor Safe Storage';
const KEYCHAIN_ACCOUNT = 'Cursor Key';
const SAFE_STORAGE_SALT = 'saltysalt';
const SAFE_STORAGE_ITERATIONS = 1003;
const ACCOUNT_BACKUP_FILE = 'account-backup.json';
const ACCOUNT_DATA_DIR = '.cursor-byok-v3';
const CONNECT_FLAG_END_STREAM = 0x02;
const STT_CHUNK_BYTES = 3200;
const DOH_TTL_MS = 5 * 60 * 1000;
const STATUS_PROBE_TTL_MS = 30 * 1000;
const TOKEN_REFRESH_MARGIN_MS = 60 * 1000;
const CALL_OPEN_TIMEOUT_MS = 10000;
const DEFAULT_LANGUAGE = 'zh';

function voiceError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code ?? '';
  return error;
}

// ---------- Cursor credential decoding ----------

// Cursor stores `cursorAuth/accessToken` as `<prefix><base64(v10|payload)>`
// where the payload is Electron safeStorage AES-128-CBC data keyed by the
// macOS Keychain secret (`PBKDF2-SHA1`, salt `saltysalt`, 1003 iterations,
// 16-byte key, IV = 16 spaces). `v10` is Chromium's macOS key-derivation tag.
export function decryptCursorSafeStorage(encoded, keychainPassword) {
  if (typeof encoded !== 'string' || !encoded.startsWith(SAFE_STORAGE_PREFIX)) {
    throw new Error('凭据编码格式不支持');
  }
  if (!keychainPassword) throw new Error('缺少钥匙串密钥');
  const raw = Buffer.from(encoded.slice(SAFE_STORAGE_PREFIX.length), 'base64');
  if (raw.length < 4) throw new Error('凭据内容无效');
  const data = raw[0] === 0x76 && raw[1] === 0x31 && raw[2] === 0x30 ? raw.subarray(3) : raw;
  const key = crypto.pbkdf2Sync(String(keychainPassword), SAFE_STORAGE_SALT, 1003, 16, 'sha1');
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

// Windows: Electron's os_crypt keeps a random 256-bit AES key in `Local State`
// as `os_crypt.encrypted_key` (base64, `DPAPI` prefix + DPAPI blob, current-user
// scope) and encrypts each value as `v10 || 12-byte nonce || AES-256-GCM
// (ciphertext || 16-byte tag)` — Chromium's Windows v10 format. Cursor wraps
// that buffer with the same `cursor-safe-storage:v1:` prefix it uses on macOS.
export function decryptCursorWindowsSafeStorage(encoded, aesKey) {
  if (typeof encoded !== 'string' || !encoded.startsWith(SAFE_STORAGE_PREFIX)) {
    throw new Error('凭据编码格式不支持');
  }
  const key = Buffer.isBuffer(aesKey) ? aesKey : (aesKey instanceof Uint8Array ? Buffer.from(aesKey) : null);
  if (!key || key.length !== 32) throw new Error('缺少 Windows 凭据密钥');
  const raw = Buffer.from(encoded.slice(SAFE_STORAGE_PREFIX.length), 'base64');
  if (raw.length < 3 + 12 + 16) throw new Error('凭据内容无效');
  if (!(raw[0] === 0x76 && raw[1] === 0x31 && raw[2] === 0x30)) throw new Error('凭据编码格式不支持');
  const nonce = raw.subarray(3, 15);
  const body = raw.subarray(15, raw.length - 16);
  const tag = raw.subarray(raw.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}

export function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const parsed = JSON.parse(payload);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function runCommand(file, args, {timeout = 6000} = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, {encoding: 'utf8', timeout, windowsHide: true}, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(String(stderr || error.message || error).trim() || '命令执行失败'));
        return;
      }
      resolve(String(stdout || '').trim());
    });
  });
}

export function normalizePcmInput(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'string') {
    const cleaned = value.trim();
    if (!cleaned) return Buffer.alloc(0);
    return Buffer.from(cleaned, 'base64');
  }
  return Buffer.alloc(0);
}

export function encodeConnectFrame(value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  const head = Buffer.alloc(5);
  head[0] = 0;
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

export function encodeEndStreamFrame() {
  return Buffer.concat([Buffer.from([CONNECT_FLAG_END_STREAM, 0, 0, 0, 2]), Buffer.from('{}', 'utf8')]);
}

export function decodeConnectEnvelopes(buffer) {
  const frames = [];
  let offset = 0;
  while (buffer.length - offset >= 5) {
    const flags = buffer[offset];
    const length = buffer.readUInt32BE(offset + 1);
    if (buffer.length - offset < 5 + length) break;
    const payload = buffer.subarray(offset + 5, offset + 5 + length).toString('utf8');
    offset += 5 + length;
    let value = null;
    try { value = payload ? JSON.parse(payload) : null; } catch { value = null; }
    frames.push({flags, value});
  }
  return {frames, rest: buffer.subarray(offset)};
}

export function parseDohAnswer(payload) {
  const answers = Array.isArray(payload?.Answer) ? payload.Answer : [];
  const ips = [];
  for (const answer of answers) {
    if (!answer || answer.type !== 1) continue;
    const data = String(answer.data || '').trim();
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(data)) continue;
    if (!ips.includes(data)) ips.push(data);
  }
  return ips;
}

export function buildSendTaskTool() {
  return {
    type: 'function',
    name: 'send_task',
    description: '把用户的任务发送到当前编程会话执行；适合查看代码、修改文件、运行命令、查询状态等需要操作当前会话的请求。结果会在任务完成后作为进展送达，不要用它回答本通话里已经说过的内容。',
    parameters: {
      type: 'object',
      properties: {
        request: {type: 'string', description: '要发送给编程会话的任务内容（中文，尽量完整；保留全部约束与禁止项）'},
      },
      required: ['request'],
    },
  };
}

export function buildRecallTextMessagesTool() {
  return {
    type: 'function',
    name: 'recall_text_messages',
    description: '读取当前会话的书面聊天记录（从旧到新），用于回答“我之前说过什么 / 你之前回答了什么”等聊天里已有的事实。不要用它查看代码或工作区，那些用 send_task。',
    parameters: {type: 'object', properties: {}},
  };
}

export function buildSearchConversationsTool() {
  return {
    type: 'function',
    name: 'search_conversations',
    description: '搜索当前会话与历史会话的消息（含更早的通话记录）；当答案可能在更早的会话或通话里时先用它，最多返回 6 条命中。',
    parameters: {
      type: 'object',
      properties: {
        query: {type: 'string', description: '要查找的事实关键词（简短几个词，不要整句）'},
        scope: {
          type: 'string',
          enum: ['this-chat', 'earlier', 'everything'],
          description: '搜索范围：this-chat 仅当前会话，earlier 仅更早的会话与通话，everything 全部；省略默认 everything',
        },
        id: {type: 'string', description: '已有命中的 id，用于展开或重新定位'},
        from: {type: 'string', description: '开始日期 YYYY-MM-DD（可选）'},
        to: {type: 'string', description: '结束日期 YYYY-MM-DD（可选）'},
        if_missing: {type: 'string', enum: ['say-no-record', 'send-task'], description: '结果缺失时的处理策略'},
      },
      required: ['query', 'if_missing'],
    },
  };
}

export function buildPeekChangesTool() {
  return {
    type: 'function',
    name: 'peek_changes',
    description: '只读查看当前工作区的未提交变更：修改文件列表、+新增/-删除行数与差异片段（不返回完整文件内容）。适合作答改了什么、有没有未提交改动；不在变更视图里的内容用 send_task。',
    parameters: {
      type: 'object',
      properties: {
        file: {type: 'string', description: '可选：按文件路径或文件名过滤差异片段'},
      },
    },
  };
}

export function buildPeekRunsTool() {
  return {
    type: 'function',
    name: 'peek_runs',
    description: '只读查看当前会话最近的命令与测试运行（命令、退出码、输出尾部）以及 PR CI 检查状态。适合作答测试跑得怎么样、CI 是否通过；不在运行视图里的执行用 send_task。',
    parameters: {
      type: 'object',
      properties: {
        query: {type: 'string', description: '可选：按关键词或命令过滤'},
      },
    },
  };
}

export function buildPeekAgentsTool() {
  return {
    type: 'function',
    name: 'peek_agents',
    description: '只读查看当前项目里的协作代理（子代理）、活跃会话、PR 与跟踪任务的最新状态。',
    parameters: {type: 'object', properties: {}},
  };
}

export function buildStaySilentTool() {
  return {
    type: 'function',
    name: 'stay_silent',
    description: '本轮不说话。仅用于刚收到进展、没有新信息可播报的那一轮；不要对用户刚说的话使用，也不要和要说的内容同时调用。',
    parameters: {type: 'object', properties: {}},
  };
}

export function buildEndTheCallTool() {
  return {
    type: 'function',
    name: 'end_the_call',
    description: '挂断并结束本次语音通话。仅当用户明确道别或要求结束（再见、挂了、谢谢就这样等）时使用；先说出告别语再调用，调用后通话立即断开。',
    parameters: {type: 'object', properties: {}},
  };
}

// Mirrors Cursor's default voice session plan (tool names + parameters), see
// docs/remote-voice-design.md §5.4: local tools run in this service against
// the same bridge.db / Agent Host data the remote page already shows.
export function buildVoiceTools() {
  return [
    buildSendTaskTool(),
    buildRecallTextMessagesTool(),
    buildSearchConversationsTool(),
    buildPeekChangesTool(),
    buildPeekRunsTool(),
    buildPeekAgentsTool(),
    buildStaySilentTool(),
    buildEndTheCallTool(),
  ];
}

export function buildVoiceInstructions({title = '', workspace = ''} = {}) {
  const parts = [
    '你是远程控制页面的语音助手，用简洁、适合朗读的中文回答。',
    '用户说话结束后你会收到转写文本，请直接口语化回应。',
  ];
  const trimmedTitle = String(title || '').trim();
  const trimmedWorkspace = String(workspace || '').trim();
  if (trimmedTitle) parts.push(`当前会话标题：${trimmedTitle.slice(0, 120)}。`);
  if (trimmedWorkspace) parts.push(`当前工作区：${trimmedWorkspace.slice(0, 300)}。`);
  parts.push('只读问题优先直接查：本会话聊天记录用 recall_text_messages，跨会话或更早通信用 search_conversations，当前变更用 peek_changes，命令/测试/CI 用 peek_runs，协作代理与任务状态用 peek_agents。把这些结果当作自己查看后的发现来回答，不要说出工具名或“peek”这类词。');
  parts.push('需要操作电脑、修改文件、运行命令或查询外部信息时，调用 send_task 把任务发给当前编程会话；任务完成后的结果会作为进展送达，再用一两句口语播报，不要编造尚未返回的进展。');
  parts.push('用户明确道别或要求挂断时，先说完告别语再调用 end_the_call。若刚收到的进展没有新信息可说，可以调用 stay_silent 保持安静。');
  return parts.join('\n');
}

export function normalizeVoiceAudioFormat(value, fallback = VOICE_DEFAULT_AUDIO_FORMAT) {
  const normalized = String(value || '').trim().toLowerCase();
  if (['pcm', 'pcm16', 'hd', 'high', '24k'].includes(normalized)) return 'pcm';
  if (['pcmu', 'ulaw', 'standard', '8k'].includes(normalized)) return 'pcmu';
  return fallback === 'pcm' ? 'pcm' : 'pcmu';
}

export function buildVoiceSessionUpdate({voiceId = '', instructions = '', tools = [], language = DEFAULT_LANGUAGE, speed = 1, audioFormat = VOICE_DEFAULT_AUDIO_FORMAT} = {}) {
  const outputSpeed = Number.isFinite(Number(speed)) && Number(speed) > 0
    ? Math.min(2, Math.max(0.5, Number(speed)))
    : 1;
  const format = normalizeVoiceAudioFormat(audioFormat);
  const inputFormat = format === 'pcm' ? {type: 'audio/pcm', rate: VOICE_SAMPLE_RATE} : {type: 'audio/pcmu'};
  const outputFormat = format === 'pcm' ? {type: 'audio/pcm', rate: VOICE_SAMPLE_RATE} : {type: 'audio/pcmu'};
  return {
    type: 'session.update',
    session: {
      voice: voiceId,
      instructions,
      turn_detection: {type: 'server_vad'},
      audio: {
        input: {
          format: inputFormat,
          transport: 'json',
          transcription: {model: VOICE_TRANSCRIBE_MODEL, ...(language && language !== 'auto' ? {language_hint: language} : {})},
        },
        output: {format: outputFormat, transport: 'json', speed: outputSpeed},
      },
      tools,
    },
  };
}

// ---------- StreamStt (Connect bidi over h2c to the engine backend) ----------

// Incremental StreamStt session (Connect bidi over h2c): Voice Input feeds PCM
// while the user is still speaking, so only the tail + recognition wait remain
// after the user stops. `finish()` writes STOP + end-stream and resolves the
// final transcript text.
export function createStreamSttSession({
  backendUrl,
  token,
  language = '',
  http2Impl = http2,
  timeoutMs = 120000,
  chunkBytes = STT_CHUNK_BYTES,
  onText = null,
} = {}) {
  let client;
  try {
    client = http2Impl.connect(new URL(backendUrl).origin);
  } catch (error) {
    throw new Error(`无法连接引擎：${error?.message || error}`);
  }
  let settled = false;
  let closed = false;
  let status = 0;
  let buffer = Buffer.alloc(0);
  let pending = Buffer.alloc(0);
  let totalBytes = 0;
  let lastText = '';
  let finalText = '';
  let streamError = '';
  let resolveFinish = null;
  let rejectFinish = null;
  const finishPromise = new Promise((resolve, reject) => {
    resolveFinish = resolve;
    rejectFinish = reject;
  });
  finishPromise.catch(() => { /* aborted without a consumer */ });
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    try { client.close(); } catch { /* ignore */ }
  };
  const finishWith = (error) => {
    if (settled) return;
    settled = true;
    cleanup();
    if (error) rejectFinish(error);
    else resolveFinish(finalText || lastText || '');
  };
  const timer = setTimeout(() => finishWith(new Error('语音转写超时')), timeoutMs);
  client.on('error', (error) => finishWith(error));
  let request;
  try {
    request = client.request({
      ':method': 'POST',
      ':path': '/aiserver.v1.AiService/StreamStt',
      'content-type': 'application/connect+json',
      'connect-protocol-version': '1',
      authorization: `Bearer ${token}`,
    });
  } catch (error) {
    finishWith(error);
  }
  if (request) {
    request.on('response', (headers) => { status = Number(headers[':status']) || 0; });
    request.on('data', (chunk) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      const {frames, rest} = decodeConnectEnvelopes(buffer);
      buffer = rest;
      for (const frame of frames) {
        if (frame.flags & CONNECT_FLAG_END_STREAM) {
          if (frame.value?.error?.message) streamError = String(frame.value.error.message);
          continue;
        }
        const message = frame.value;
        if (!message || typeof message !== 'object') continue;
        if (typeof message.text === 'string') {
          lastText = message.text;
          const isFinal = message.isFinal === true || message.kind === 'KIND_FINAL';
          if (isFinal) finalText = message.text;
          if (typeof onText === 'function') {
            try { onText(message.text, isFinal); } catch { /* ignore listener errors */ }
          }
        }
      }
    });
    request.on('end', () => {
      if (status && status !== 200) {
        finishWith(new Error(`语音转写被拒绝（HTTP ${status}）${streamError ? `：${streamError}` : ''}`));
        return;
      }
      if (streamError && !finalText && !lastText) {
        finishWith(new Error(streamError));
        return;
      }
      finishWith(null);
    });
    request.on('error', (error) => finishWith(error));
    const config = {language: String(language || '').trim()};
    try {
      request.write(encodeConnectFrame(config.language ? {config} : {config: {}}));
    } catch (error) {
      finishWith(error);
    }
  }
  const writeOne = (pcm) => {
    if (!pcm.length || !request) return;
    request.write(encodeConnectFrame({audio: {pcm16: pcm.toString('base64')}}));
  };
  return {
    write(pcm) {
      if (settled || !request) return;
      const chunk = normalizePcmInput(pcm);
      if (!chunk.length) return;
      totalBytes += chunk.length;
      if (totalBytes > VOICE_MAX_PCM_BYTES) {
        finishWith(voiceError(413, 'too_large', '录音过长（最多 60 秒）'));
        return;
      }
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      try {
        while (pending.length >= chunkBytes) {
          writeOne(pending.subarray(0, chunkBytes));
          pending = pending.subarray(chunkBytes);
        }
      } catch (error) {
        finishWith(error);
      }
    },
    finish() {
      if (!settled && request) {
        try {
          if (pending.length) {
            writeOne(pending);
            pending = Buffer.alloc(0);
          }
          request.write(encodeConnectFrame({control: {type: 'TYPE_STOP'}}));
          request.write(encodeEndStreamFrame());
          request.end();
        } catch (error) {
          finishWith(error);
        }
      }
      return finishPromise;
    },
    abort(reason = 'aborted') {
      if (settled) return;
      const message = reason === 'too_large' ? '录音过长（最多 60 秒）' : '语音转写已中止';
      finishWith(voiceError(reason === 'too_large' ? 413 : 409, reason, message));
    },
    text() {
      return {text: finalText || lastText || '', final: Boolean(finalText)};
    },
  };
}

export function performStreamStt({
  backendUrl,
  token,
  pcm,
  language = '',
  http2Impl = http2,
  timeoutMs = 30000,
  chunkBytes = STT_CHUNK_BYTES,
} = {}) {
  let session;
  try {
    session = createStreamSttSession({backendUrl, token, language, http2Impl, timeoutMs, chunkBytes});
  } catch (error) {
    return Promise.reject(error);
  }
  session.write(pcm);
  return session.finish();
}

// ---------- Voice service ----------

export function createExecutionVoice({
  root,
  homeDir = os.homedir(),
  now = Date.now,
  log = () => {},
  fetchImpl = (...args) => fetch(...args),
  http2Impl = http2,
  runCommandImpl = runCommand,
  readSqlite = sqlite,
  readToken = null,
  keychainPassword = null,
  windowsKey = null,
  platformName = process.platform,
  voiceSocketFactory = null,
  dohResolver = null,
  sendTask = null,
  voiceTools = null,
  watchWork = null,
  maxActiveCalls = VOICE_MAX_ACTIVE_CALLS,
} = {}) {
  const stateDir = root;
  const calls = new Map();
  const sttSessions = new Set();
  let tokenCache = null;
  let keychainCache = null;
  let windowsKeyCache = null;
  let statusCache = null;
  let dohCache = null;

  function readEngineStatus() {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(stateDir, 'status.json'), 'utf8'));
      if (!data || data.state !== 'connected' || !data.backend) return null;
      return {backend: String(data.backend).replace(/\/+$/, '')};
    } catch {
      return null;
    }
  }

  async function keychainSecret() {
    if (keychainCache) return keychainCache;
    if (keychainPassword) {
      keychainCache = String(keychainPassword);
      return keychainCache;
    }
    if (platformName !== 'darwin') {
      throw voiceError(503, 'unsupported_platform', '当前平台暂不支持读取 Cursor 凭据');
    }
    const output = await runCommandImpl('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w']);
    const secret = String(output || '').trim();
    if (!secret) throw voiceError(503, 'no_keychain', '未能读取 Cursor 钥匙串凭据');
    keychainCache = secret;
    return secret;
  }

  async function windowsSafeStorageKey() {
    if (windowsKeyCache) return windowsKeyCache;
    if (windowsKey) {
      const value = Buffer.isBuffer(windowsKey) ? Buffer.from(windowsKey) : Buffer.from(String(windowsKey), 'base64');
      if (value.length !== 32) throw voiceError(503, 'no_keychain', 'Windows 凭据密钥长度无效');
      windowsKeyCache = value;
      return value;
    }
    if (platformName !== 'win32') {
      throw voiceError(503, 'unsupported_platform', '当前平台暂不支持读取 Cursor 凭据');
    }
    const localState = path.join(path.dirname(cursorUserDirFor(homeDir, platformName)), 'Local State');
    // PowerShell is not guaranteed on the plugin host's PATH (issue #53), so
    // resolve it by absolute path; the DPAPI blob never crosses the command
    // line, PowerShell reads `Local State` itself and prints only the base64
    // unwrapped AES key on stdout.
    const quoted = localState.replace(/'/g, "''");
    const script = [
      'Add-Type -AssemblyName System.Security',
      `$s = Get-Content -Raw -LiteralPath '${quoted}'`,
      '$k = [Convert]::FromBase64String(($s | ConvertFrom-Json).os_crypt.encrypted_key)',
      "if ([Text.Encoding]::ASCII.GetString($k, 0, 5) -ne 'DPAPI') { throw 'encrypted_key is not DPAPI' }",
      '[byte[]]$blob = $k[5..($k.Length - 1)]',
      '$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($blob, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
      '[Convert]::ToBase64String($plain)'
    ].join('; ');
    let output;
    try {
      output = await runCommandImpl(powershellExecutable(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {timeout: 15000});
    } catch (error) {
      throw voiceError(503, 'no_keychain', `未能读取 Cursor Windows 凭据密钥：${String(error?.message || error)}`);
    }
    const key = Buffer.from(String(output || '').trim(), 'base64');
    if (key.length !== 32) throw voiceError(503, 'no_keychain', '未能读取 Cursor Windows 凭据密钥');
    windowsKeyCache = key;
    return key;
  }

  async function accountBackupToken() {
    const backupFile = path.join(process.env.CURSOR_BYOK_DATA_DIR || path.join(homeDir, ACCOUNT_DATA_DIR), ACCOUNT_BACKUP_FILE);
    try {
      const backup = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
      const entries = backup && typeof backup.entries === 'object' && backup.entries ? backup.entries : {};
      const value = entries[ACCESS_TOKEN_KEY] || entries[LEGACY_ACCESS_TOKEN_KEY] || '';
      return String(value || '').trim();
    } catch {
      return '';
    }
  }

  async function readStoredTokenText() {
    if (typeof readToken === 'function') {
      const value = String((await readToken()) || '').trim();
      if (!value) throw voiceError(503, 'no_credentials', '未找到 Cursor 登录凭据');
      return value;
    }
    const engine = readEngineStatus();
    if (engine) {
      try {
        const response = await fetchImpl(`${engine.backend}/__byok-api__/account`, {headers: {accept: 'application/json'}});
        if (response?.ok) {
          const data = await response.json();
          if (data?.account?.mode === 'virtual') {
            const token = await accountBackupToken();
            if (token) return token;
            throw voiceError(503, 'virtual_account', '当前为虚拟账号模式，请先在电脑上切回真实账号后重试');
          }
        }
      } catch (error) {
        if (error?.code === 'virtual_account') throw error;
      }
    }
    const stateDb = path.join(platform.current.cursorGlobalStorage(homeDir), 'state.vscdb');
    for (const key of [ACCESS_TOKEN_KEY, LEGACY_ACCESS_TOKEN_KEY]) {
      try {
        const output = await readSqlite(stateDb, `SELECT value FROM ItemTable WHERE key = ${quoteText(key)};`, {
          readonly: true, json: true, timeout: 15000, busyTimeout: 4000
        });
        const rows = JSON.parse(String(output || '[]').trim() || '[]');
        const value = Array.isArray(rows) && rows[0] ? String(rows[0].value || '').trim() : '';
        if (value) return value;
      } catch {
        /* keep trying the legacy slot */
      }
    }
    throw voiceError(503, 'no_credentials', '未找到 Cursor 登录凭据');
  }

  async function accessToken({force = false} = {}) {
    const stamp = now();
    if (!force && tokenCache) {
      const fresh = tokenCache.expMs ? stamp < tokenCache.expMs - TOKEN_REFRESH_MARGIN_MS : stamp - tokenCache.at < 60 * 1000;
      if (fresh) return tokenCache.token;
    }
    const stored = (await readStoredTokenText()).trim();
    let token = stored;
    if (stored.startsWith(SAFE_STORAGE_PREFIX)) {
      token = platformName === 'win32'
        ? decryptCursorWindowsSafeStorage(stored, await windowsSafeStorageKey())
        : decryptCursorSafeStorage(stored, await keychainSecret());
    }
    token = String(token || '').trim();
    if (!token) throw voiceError(503, 'no_credentials', '无法解密 Cursor 登录凭据');
    const payload = decodeJwtPayload(token);
    const expMs = payload && Number.isFinite(Number(payload.exp)) ? Number(payload.exp) * 1000 : 0;
    tokenCache = {token, expMs, at: stamp};
    return token;
  }

  async function engineRpc(method, body, {timeoutMs = 15000} = {}) {
    const engine = readEngineStatus();
    if (!engine) throw voiceError(503, 'engine_offline', '桥接引擎未连接，请先在控制台连接桥接');
    const attempt = async (force) => {
      const token = await accessToken({force});
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      try {
        const response = await fetchImpl(`${engine.backend}/aiserver.v1.AiService/${method}`, {
          method: 'POST',
          headers: {'content-type': 'application/json', 'connect-protocol-version': '1', authorization: `Bearer ${token}`},
          body: JSON.stringify(body ?? {}),
          ...(controller ? {signal: controller.signal} : {}),
        });
        const text = await response.text();
        let data = null;
        try { data = text ? JSON.parse(text) : {}; } catch { data = null; }
        if (response.status === 401 && !force) return {retry: true};
        if (!response.ok) {
          const message = (data && (data.message || data.error)) || `HTTP ${response.status}`;
          throw voiceError(502, 'upstream', String(message));
        }
        if (data === null) throw voiceError(502, 'upstream', '上游响应无法解析');
        return {data};
      } catch (error) {
        if (error?.name === 'AbortError') throw voiceError(504, 'timeout', '语音服务请求超时');
        if (error?.statusCode) throw error;
        if (error?.code === 'engine_offline' || error?.code === 'no_credentials' || error?.code === 'virtual_account' || error?.code === 'no_keychain') throw error;
        throw voiceError(502, 'upstream', String(error?.message || error));
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    const first = await attempt(false);
    if (first.retry) return (await attempt(true)).data;
    return first.data;
  }

  async function status() {
    const stamp = now();
    const ttl = statusCache && !statusCache.value.available ? 5000 : STATUS_PROBE_TTL_MS;
    if (statusCache && stamp - statusCache.at < ttl) return statusCache.value;
    let value;
    if (!readEngineStatus()) {
      value = {ok: true, available: false, voiceChat: false, reason: 'engine_offline'};
    } else {
      try {
        await accessToken();
        const voice = await engineRpc('GetRealtimeVoice', {});
        value = {
          ok: true,
          available: true,
          voiceChat: voice?.voiceChat === 'VOICE_CHAT_STATE_ON',
          voiceId: String(voice?.voiceId || ''),
        };
      } catch (error) {
        value = {
          ok: true,
          available: false,
          voiceChat: false,
          reason: String(error?.code || 'unavailable'),
          detail: String(error?.message || error),
        };
      }
    }
    statusCache = {at: stamp, value};
    return value;
  }

  async function transcribe({pcm, language = DEFAULT_LANGUAGE} = {}) {
    const audio = normalizePcmInput(pcm);
    if (!audio.length) throw voiceError(400, 'invalid_request', '音频内容为空');
    if (audio.length > VOICE_MAX_PCM_BYTES) throw voiceError(413, 'too_large', '录音过长（最多 60 秒）');
    const engine = readEngineStatus();
    if (!engine) throw voiceError(503, 'engine_offline', '桥接引擎未连接，请先在控制台连接桥接');
    const token = await accessToken();
    let text;
    try {
      text = await performStreamStt({
        backendUrl: engine.backend,
        token,
        pcm: audio,
        language: String(language || '').trim().slice(0, 16),
        http2Impl,
      });
    } catch (error) {
      throw voiceError(502, 'stt_failed', String(error?.message || error));
    }
    return {text: String(text || '')};
  }

  // Incremental Voice Input session: the HTTP layer feeds PCM as it arrives and
  // finishes once the user stops recording.
  async function transcribeOpen({language = DEFAULT_LANGUAGE} = {}) {
    const engine = readEngineStatus();
    if (!engine) throw voiceError(503, 'engine_offline', '桥接引擎未连接，请先在控制台连接桥接');
    const token = await accessToken();
    let session;
    try {
      session = createStreamSttSession({
        backendUrl: engine.backend,
        token,
        language: String(language || '').trim().slice(0, 16),
        http2Impl,
        timeoutMs: 120000,
      });
    } catch (error) {
      throw voiceError(502, 'stt_failed', String(error?.message || error));
    }
    let phase = 'open';
    const stream = {
      write(chunk) {
        if (phase !== 'open') return;
        session.write(chunk);
      },
      async finish() {
        if (phase !== 'open') throw voiceError(409, 'closed', '语音转写已结束');
        phase = 'closed';
        sttSessions.delete(stream);
        try {
          const text = await session.finish();
          return {text: String(text || '')};
        } catch (error) {
          if (error?.statusCode) throw error;
          throw voiceError(502, 'stt_failed', String(error?.message || error));
        }
      },
      abort() {
        if (phase !== 'open') return;
        phase = 'closed';
        sttSessions.delete(stream);
        try { session.abort(); } catch { /* ignore */ }
      },
      text() {
        return typeof session.text === 'function' ? session.text() : {text: '', final: false};
      },
    };
    sttSessions.add(stream);
    return stream;
  }

  // ---------- Voice Chat relay ----------

  async function resolveRealtimeIps() {
    if (typeof dohResolver === 'function') return dohResolver();
    const stamp = now();
    if (dohCache && stamp - dohCache.at < DOH_TTL_MS) return dohCache.ips;
    const override = String(process.env.CURSOR_BRIDGE_VOICE_REALTIME_IPS || '')
      .split(',')
      .map((value) => value.trim())
      .filter((value) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value));
    if (override.length) {
      dohCache = {at: stamp, ips: override};
      return override;
    }
    let ips = [];
    try {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 8000) : null;
      try {
        const response = await fetchImpl(VOICE_DOH_URL, {
          headers: {accept: 'application/dns-json'},
          ...(controller ? {signal: controller.signal} : {}),
        });
        if (response?.ok) ips = parseDohAnswer(await response.json());
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch {
      ips = [];
    }
    if (!ips.length) throw voiceError(502, 'dns', '无法解析 api.x.ai（DoH 解析失败），语音对话暂不可用');
    dohCache = {at: stamp, ips};
    return ips;
  }

  function openRealtimeSocket(url, clientSecret) {
    const protocol = `xai-client-secret.${clientSecret}`;
    const options = {
      protocols: [protocol],
      headers: {Host: VOICE_REALTIME_HOST},
      tls: {serverName: VOICE_REALTIME_HOST},
    };
    if (typeof voiceSocketFactory === 'function') return voiceSocketFactory(url, options);
    const Ctor = globalThis.WebSocket;
    if (typeof Ctor !== 'function') throw voiceError(500, 'websocket_unavailable', '当前运行时缺少 WebSocket');
    try {
      return new Ctor(url, options);
    } catch {
      return new Ctor(url, [protocol]);
    }
  }

  function openSocket(ws, timeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => finish(new Error('连接语音服务超时')), timeoutMs);
      function finish(error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      }
      try {
        if (ws.readyState === 1) { finish(null); return; }
        ws.addEventListener('open', () => finish(null), {once: true});
        ws.addEventListener('error', (event) => finish(new Error(String(event?.message || event?.error?.message || '连接失败'))), {once: true});
        ws.addEventListener('close', () => finish(new Error('连接已关闭')), {once: true});
      } catch (error) {
        finish(error);
      }
    });
  }

  function emitCall(call, event) {
    for (const listener of [...call.listeners]) {
      try { listener(event); } catch { /* ignore listener errors */ }
    }
  }

  function sendJson(call, value) {
    try {
      if (call.ws && call.ws.readyState === 1) {
        call.ws.send(JSON.stringify(value));
        return true;
      }
    } catch { /* ignore send errors; the close handler cleans up */ }
    return false;
  }

  function detachCall(call, reason) {
    if (!call || call.closed) return;
    call.closed = true;
    clearTimeout(call.idleTimer);
    call.idleTimer = null;
    clearTimeout(call.audioGapTimer);
    call.audioGapTimer = null;
    call.audioPending?.clear?.();
    call.audioPendingBytes = 0;
    for (const cancel of call.watchers) {
      try { cancel(); } catch { /* ignore watcher cancel errors */ }
    }
    call.watchers.clear();
    try { call.ws?.close?.(); } catch { /* ignore */ }
    calls.delete(call.id);
    emitCall(call, {type: 'state', state: 'closed', reason: reason || ''});
    call.listeners.clear();
  }

  function replyToolOutput(call, toolCallId, payload) {
    if (call.closed) return;
    sendJson(call, {
      type: 'conversation.item.create',
      item: {type: 'function_call_output', call_id: toolCallId, output: JSON.stringify(payload)},
    });
    sendJson(call, {type: 'response.create'});
  }

  // Work landed on the live call (Cursor's async-update.ts frame): the realtime
  // model speaks the agent's finished answer without a user turn.
  let workLandedSeq = 0;
  function sendWorkLanded(call, texts, kind = 'result') {
    if (call.closed) return false;
    const items = (Array.isArray(texts) ? texts : [texts]).map((value) => String(value ?? '').trim()).filter(Boolean);
    if (!items.length) return false;
    const at = now();
    const eventId = `work-landed-${at}-${workLandedSeq++}`;
    const ok = sendJson(call, {
      type: 'async_update.add',
      event_id: eventId,
      async_update: {
        topic: 'work_landed',
        payload: items.map((content) => ({message: {type: 'text', content}, timestampMs: at})),
      },
    });
    if (ok) emitCall(call, {type: 'work-landed', kind, texts: items});
    return ok;
  }

  async function runReadTool(call, toolCallId, name, invoke) {
    if (typeof invoke !== 'function') {
      if (!call.closed) replyToolOutput(call, toolCallId, {ok: false, error: 'unavailable'});
      return;
    }
    try {
      const result = await invoke();
      if (call.closed) return;
      replyToolOutput(call, toolCallId, result ?? {ok: true});
    } catch (error) {
      log(`voice ${name} failed: ${error?.message || error}`);
      if (!call.closed) replyToolOutput(call, toolCallId, {ok: false, error: String(error?.message || error)});
    }
  }

  function toolContext(call) {
    return {sessionId: call.sessionId || '', workspace: call.workspace || ''};
  }

  function runRecallTextMessages(call, toolCallId) {
    const handler = voiceTools?.recallTextMessages;
    void runReadTool(call, toolCallId, 'recall_text_messages', typeof handler === 'function' ? () => handler(toolContext(call)) : null);
  }

  function runSearchConversations(call, toolCallId, args) {
    const query = String(args?.query || '').trim().slice(0, 200);
    if (!query) {
      replyToolOutput(call, toolCallId, {ok: false, error: 'empty_query'});
      return;
    }
    const scope = ['this-chat', 'earlier', 'everything'].includes(args?.scope) ? args.scope : 'everything';
    const payload = {
      ...toolContext(call),
      query,
      scope,
      id: String(args?.id || '').trim().slice(0, 160),
      from: String(args?.from || '').trim().slice(0, 10),
      to: String(args?.to || '').trim().slice(0, 10),
      ifMissing: ['say-no-record', 'send-task'].includes(args?.if_missing) ? args.if_missing : '',
    };
    const handler = voiceTools?.searchConversations;
    void runReadTool(call, toolCallId, 'search_conversations', typeof handler === 'function' ? () => handler(payload) : null);
  }

  function runPeekChanges(call, toolCallId, args) {
    const file = String(args?.file || '').trim().slice(0, 400);
    const handler = voiceTools?.peekChanges;
    void runReadTool(call, toolCallId, 'peek_changes', typeof handler === 'function' ? () => handler({...toolContext(call), file}) : null);
  }

  function runPeekRuns(call, toolCallId, args) {
    const query = String(args?.query || '').trim().slice(0, 200);
    const handler = voiceTools?.peekRuns;
    void runReadTool(call, toolCallId, 'peek_runs', typeof handler === 'function' ? () => handler({...toolContext(call), query}) : null);
  }

  function runPeekAgents(call, toolCallId) {
    const handler = voiceTools?.peekAgents;
    void runReadTool(call, toolCallId, 'peek_agents', typeof handler === 'function' ? () => handler(toolContext(call)) : null);
  }

  // stay_silent: answer the tool call without opening a new model response, so
  // the line stays quiet for this turn.
  function runStaySilent(call, toolCallId) {
    if (call.closed) return;
    sendJson(call, {
      type: 'conversation.item.create',
      item: {type: 'function_call_output', call_id: toolCallId, output: JSON.stringify({ok: true, silent: true})},
    });
    emitCall(call, {type: 'stay-silent'});
  }

  // end_the_call: the goodbye is already spoken; drop the line right away.
  function runEndTheCall(call) {
    if (call.closed) return;
    detachCall(call, 'hangup');
  }

  async function runSendTask(call, toolCallId, args) {
    const request = String(args?.request || '').trim().slice(0, 4000);
    if (!request) {
      replyToolOutput(call, toolCallId, {ok: false, error: 'empty_request'});
      return;
    }
    if (typeof sendTask !== 'function' || (!call.sessionId && !call.workspace)) {
      replyToolOutput(call, toolCallId, {ok: false, error: 'no_session'});
      return;
    }
    try {
      const result = await sendTask(call.sessionId, request, call.workspace);
      if (!call.sessionId && result?.sessionId) call.sessionId = String(result.sessionId);
      if (call.closed) return;
      emitCall(call, {
        type: 'task-sent',
        request,
        deliveredAs: String(result?.deliveredAs || ''),
        turnId: String(result?.turnId || ''),
        sessionId: call.sessionId || String(result?.sessionId || ''),
      });
      replyToolOutput(call, toolCallId, {ok: true, output: '已发送到编程会话，正在执行；完成后会收到进展并播报结果。'});
      if (typeof watchWork === 'function') {
        try {
          const cancel = watchWork({
            callId: call.id,
            sessionId: call.sessionId || '',
            workspace: call.workspace || '',
            request,
            sentAt: now(),
            turnId: String(result?.turnId || ''),
            onWork: (payload) => {
              if (call.closed) return;
              const texts = Array.isArray(payload?.texts) ? payload.texts : [payload?.text];
              sendWorkLanded(call, texts, String(payload?.kind || 'result'));
            },
          });
          if (typeof cancel === 'function') call.watchers.add(cancel);
        } catch (error) {
          log(`voice watchWork failed: ${error?.message || error}`);
        }
      }
    } catch (error) {
      log(`voice send_task failed: ${error?.message || error}`);
      replyToolOutput(call, toolCallId, {ok: false, error: String(error?.message || error)});
    }
  }

  function handleRealtimeEvent(call, message) {
    const type = String(message?.type || '');
    switch (type) {
      case 'session.created':
      case 'session.updated':
        return;
      case 'input_audio_buffer.speech_started':
        emitCall(call, {type: 'speech-started'});
        return;
      case 'input_audio_buffer.speech_stopped':
        emitCall(call, {type: 'speech-stopped'});
        return;
      case 'conversation.item.input_audio_transcription.updated':
        emitCall(call, {type: 'user-transcript', text: String(message.transcript || ''), final: false});
        return;
      case 'conversation.item.input_audio_transcription.completed':
        emitCall(call, {
          type: 'user-transcript',
          text: String(message.transcript || ''),
          final: message.status !== 'in_progress',
        });
        return;
      case 'response.output_audio_transcript.delta':
      case 'response.audio_transcript.delta':
        emitCall(call, {type: 'assistant-transcript', delta: String(message.delta || ''), final: false});
        return;
      case 'response.output_audio_transcript.done':
      case 'response.audio_transcript.done':
        emitCall(call, {type: 'assistant-transcript', transcript: String(message.transcript || ''), final: true});
        return;
      case 'response.cancelled':
      case 'response.canceled':
        emitCall(call, {type: 'response-cancelled'});
        return;
      case 'response.audio.delta':
      case 'response.output_audio.delta':
        if (typeof message.delta === 'string' && message.delta) emitCall(call, {type: 'audio', delta: message.delta});
        return;
      case 'response.function_call_arguments.done': {
        const name = String(message.name || '');
        const toolCallId = String(message.call_id || '');
        let args = {};
        try { args = JSON.parse(String(message.arguments || '{}')) || {}; } catch { args = {}; }
        emitCall(call, {type: 'tool', callId: toolCallId, name, arguments: args});
        if (name === 'send_task') void runSendTask(call, toolCallId, args);
        else if (name === 'recall_text_messages') runRecallTextMessages(call, toolCallId);
        else if (name === 'search_conversations') runSearchConversations(call, toolCallId, args);
        else if (name === 'peek_changes') runPeekChanges(call, toolCallId, args);
        else if (name === 'peek_runs') runPeekRuns(call, toolCallId, args);
        else if (name === 'peek_agents') runPeekAgents(call, toolCallId);
        else if (name === 'stay_silent') runStaySilent(call, toolCallId);
        else if (name === 'end_the_call') runEndTheCall(call);
        else replyToolOutput(call, toolCallId, {ok: false, error: `unknown_tool:${name}`});
        return;
      }
      case 'response.done':
        emitCall(call, {type: 'response-done'});
        return;
      case 'error':
        emitCall(call, {
          type: 'error',
          code: String(message.error?.code || message.error?.type || 'realtime'),
          message: String(message.error?.message || '语音服务错误'),
        });
        return;
      default:
        return;
    }
  }

  function wireRealtimeSocket(call, ws) {
    ws.addEventListener('message', (event) => {
      if (call.closed) return;
      const raw = typeof event?.data === 'string' ? event.data : null;
      if (!raw) return;
      let message;
      try { message = JSON.parse(raw); } catch { return; }
      handleRealtimeEvent(call, message);
    });
    ws.addEventListener('close', () => {
      if (!call.closed) detachCall(call, 'remote-close');
    });
    ws.addEventListener('error', () => {
      if (!call.closed) emitCall(call, {type: 'error', code: 'socket', message: '语音连接异常'});
    });
  }

  function activeCall(callId) {
    const call = calls.get(String(callId || '').trim());
    if (!call || call.closed) throw voiceError(404, 'not_found', '语音通话不存在或已结束');
    return call;
  }

  async function callStart(body = {}) {
    const active = [...calls.values()].filter((call) => !call.closed);
    if (active.length >= maxActiveCalls) {
      throw voiceError(429, 'too_many_calls', '同时进行的语音通话过多，请先结束现有通话');
    }
    const language = String(body.language || '').trim().slice(0, 16) || DEFAULT_LANGUAGE;
    const speedRaw = Number(body.speed);
    const speed = Number.isFinite(speedRaw) && speedRaw > 0 ? Math.min(2, Math.max(0.5, speedRaw)) : 1;
    const audioFormat = normalizeVoiceAudioFormat(body.audioFormat);
    const requestedVoiceId = String(body.voiceId || '').trim().slice(0, 40);
    const sessionId = String(body.sessionId || '').trim().slice(0, 160);
    const title = String(body.title || '').trim().slice(0, 120);
    const workspace = String(body.workspace || '').trim().slice(0, 300);
    const mintBody = {surface: 'desk'};
    if (language && language !== 'auto') mintBody.language = language;
    const mint = await engineRpc('MintRealtimeVoiceSecret', mintBody);
    const websocketUrl = String(mint?.websocketUrl || '');
    const clientSecret = String(mint?.clientSecret || '');
    const model = String(mint?.model || '');
    if (!clientSecret || !websocketUrl.startsWith(VOICE_REALTIME_ALLOWED_PREFIX)) {
      throw voiceError(502, 'mint_invalid', '语音密钥响应格式异常');
    }
    const ips = await resolveRealtimeIps();
    let ws = null;
    let lastError = null;
    for (const ip of ips) {
      try {
        const url = new URL(websocketUrl);
        url.searchParams.set('model', model);
        url.hostname = ip;
        ws = openRealtimeSocket(url.toString(), clientSecret);
        await openSocket(ws, CALL_OPEN_TIMEOUT_MS);
        break;
      } catch (error) {
        lastError = error;
        try { ws?.close?.(); } catch { /* ignore */ }
        ws = null;
      }
    }
    if (!ws) {
      throw voiceError(502, 'realtime_unreachable', `无法连接语音服务：${lastError?.message || 'network'}`);
    }
    const callId = randomUUID();
    const idleSeconds = Number(mint?.idleSeconds) > 0 ? Number(mint.idleSeconds) : 600;
    const voiceId = requestedVoiceId || String(mint?.voiceId || '');
    const instructions = buildVoiceInstructions({title, workspace});
    const tools = buildVoiceTools();
    const call = {
      id: callId,
      sessionId,
      workspace,
      ws,
      listeners: new Set(),
      watchers: new Set(),
      closed: false,
      voiceId,
      speed,
      language,
      audioFormat,
      audioNextSeq: 0,
      audioPending: new Map(),
      audioPendingBytes: 0,
      audioGapTimer: null,
      instructions,
      tools,
      createdAt: now(),
      expiresAt: now() + idleSeconds * 1000,
      idleTimer: null,
    };
    calls.set(callId, call);
    call.idleTimer = setTimeout(() => detachCall(call, 'idle'), idleSeconds * 1000);
    try { call.idleTimer.unref?.(); } catch { /* ignore */ }
    wireRealtimeSocket(call, ws);
    sendJson(call, buildVoiceSessionUpdate({
      voiceId: call.voiceId,
      instructions: call.instructions,
      tools: call.tools,
      language: call.language,
      speed: call.speed,
      audioFormat: call.audioFormat,
    }));
    emitCall(call, {type: 'state', state: 'live', callId, voiceId: call.voiceId});
    return {callId, voiceId: call.voiceId, speed: call.speed, language: call.language, audioFormat: call.audioFormat, expiresAt: call.expiresAt};
  }

  // Updates voice / speed / language / audio format mid-call by re-sending a
  // session.update (xAI applies voice, speed and audio format to the following responses).
  function callConfigure(callId, body = {}) {
    const call = activeCall(callId);
    if (body.voiceId !== undefined) {
      const voiceId = String(body.voiceId || '').trim().slice(0, 40);
      if (voiceId) call.voiceId = voiceId;
    }
    if (body.speed !== undefined) {
      const speedRaw = Number(body.speed);
      if (Number.isFinite(speedRaw) && speedRaw > 0) call.speed = Math.min(2, Math.max(0.5, speedRaw));
    }
    if (body.language !== undefined) {
      const language = String(body.language || '').trim().slice(0, 16) || 'auto';
      call.language = language;
    }
    if (body.audioFormat !== undefined) {
      call.audioFormat = normalizeVoiceAudioFormat(body.audioFormat, call.audioFormat);
    }
    const sent = sendJson(call, buildVoiceSessionUpdate({
      voiceId: call.voiceId,
      instructions: call.instructions,
      tools: call.tools,
      language: call.language,
      speed: call.speed,
      audioFormat: call.audioFormat,
    }));
    emitCall(call, {
      type: 'state',
      state: 'configured',
      voiceId: call.voiceId,
      speed: call.speed,
      language: call.language,
      audioFormat: call.audioFormat,
    });
    return {ok: true, sent, voiceId: call.voiceId, speed: call.speed, language: call.language, audioFormat: call.audioFormat};
  }

  function appendCallAudio(call, audio) {
    return sendJson(call, {type: 'input_audio_buffer.append', audio});
  }

  // 按 seq 顺序把缓存的乱序分块写入实时会话（收到缺失分块后一次性追赶）
  function drainCallAudio(call) {
    while (call.audioPending.has(call.audioNextSeq)) {
      const audio = call.audioPending.get(call.audioNextSeq);
      call.audioPending.delete(call.audioNextSeq);
      call.audioPendingBytes -= audio.length;
      call.audioNextSeq += 1;
      if (!appendCallAudio(call, audio)) break;
    }
    if (call.audioPending.size === 0) {
      if (call.audioGapTimer) {
        clearTimeout(call.audioGapTimer);
        call.audioGapTimer = null;
      }
      return;
    }
    if (!call.audioGapTimer) {
      call.audioGapTimer = setTimeout(() => {
        call.audioGapTimer = null;
        if (call.closed || !call.audioPending.size) return;
        // 缺口超时：跳到待处理的最小 seq，不让单个丢包阻塞后续语音
        let smallest = Infinity;
        for (const key of call.audioPending.keys()) if (key < smallest) smallest = key;
        call.audioNextSeq = smallest;
        drainCallAudio(call);
      }, VOICE_AUDIO_GAP_MS);
      try { call.audioGapTimer.unref?.(); } catch { /* ignore */ }
    }
  }

  function callAudio({callId, pcmBase64, seq} = {}) {
    const call = activeCall(callId);
    const audio = typeof pcmBase64 === 'string' ? pcmBase64.trim() : '';
    if (!audio) throw voiceError(400, 'invalid_request', '音频为空');
    if (audio.length > VOICE_MAX_AUDIO_CHUNK_BYTES) throw voiceError(413, 'too_large', '音频块过大');
    if (seq === undefined || seq === null) {
      if (!appendCallAudio(call, audio)) throw voiceError(409, 'not_open', '语音连接未就绪');
      return {ok: true};
    }
    const index = Number(seq);
    if (!Number.isInteger(index) || index < 0) throw voiceError(400, 'invalid_request', '序号无效');
    if (index < call.audioNextSeq) return {ok: true, duplicate: true, ack: call.audioNextSeq - 1};
    if (index === call.audioNextSeq) {
      if (!appendCallAudio(call, audio)) throw voiceError(409, 'not_open', '语音连接未就绪');
      call.audioNextSeq += 1;
      drainCallAudio(call);
      return {ok: true, ack: call.audioNextSeq - 1};
    }
    if (call.audioPending.size >= VOICE_AUDIO_PENDING_LIMIT || call.audioPendingBytes + audio.length > VOICE_AUDIO_PENDING_BYTES) {
      throw voiceError(429, 'audio_backlog', '音频积压过多');
    }
    if (!call.audioPending.has(index)) {
      call.audioPending.set(index, audio);
      call.audioPendingBytes += audio.length;
    }
    drainCallAudio(call);
    return {ok: true, ack: call.audioNextSeq - 1};
  }

  function callCancelResponse(callId) {
    const call = activeCall(callId);
    sendJson(call, {type: 'response.cancel'});
    return {ok: true};
  }

  function callStop(callId) {
    const call = calls.get(String(callId || '').trim());
    if (call) detachCall(call, 'user');
    return {ok: true};
  }

  function callEvents(callId, listener) {
    const call = activeCall(callId);
    if (typeof listener === 'function') call.listeners.add(listener);
    return () => {
      try { call.listeners.delete(listener); } catch { /* ignore */ }
    };
  }

  function close() {
    for (const stream of [...sttSessions]) {
      try { stream.abort(); } catch { /* ignore */ }
    }
    sttSessions.clear();
    for (const call of [...calls.values()]) detachCall(call, 'shutdown');
    calls.clear();
  }

  return {
    status,
    transcribe,
    transcribeOpen,
    callStart,
    callAudio,
    callConfigure,
    callCancelResponse,
    callStop,
    callEvents,
    close,
    _calls: calls,
  };
}
