import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {findExecutable} from '../lib/platform.js';

// Git execution layer for the remote control page's 工作区 panel.
//
// Every command runs through execFile-like spawning with an argument array
// (never a shell), `-C <repoRoot>` so pathspecs, `rev:path` and `:path` share
// one base, and `--literal-pathspecs` so filenames with `[id]` / `*` work
// without pathspec magic. Paths crossing the API boundary are workspace-relative
// POSIX paths; conversion to repo-root-relative paths happens here only.
//
// The caller resolves a conversation to its workspace directory; every
// operation re-validates the workspace stays inside a git repository and every
// mutation runs inside a per-repository serial queue (see design doc
// docs/remote-control-sidebar-design.md §5).

export const GIT_STATUS_CACHE_MS = 2000;
export const GIT_REPO_CACHE_MS = 30000;
export const GIT_PR_CACHE_MS = 60000;
export const GIT_PR_FRESH_MIN_MS = 10000;
export const GIT_DIFF_MAX_BYTES = 128 * 1024;
// Upper bound for the staged diff read before commit-message generation. The
// text is clipped to 8,000 characters afterwards, so a bounded read is enough.
export const GIT_STAGED_DIFF_MAX_BYTES = 256 * 1024;
// Bounds for the fallback commit-message input when nothing is staged yet:
// list untracked paths and preview a few small text files.
const GIT_UNTRACKED_LIST_LIMIT = 200;
const GIT_UNTRACKED_SNIPPET_FILES = 6;
const GIT_UNTRACKED_SNIPPET_LINES = 12;
const GIT_UNTRACKED_SNIPPET_BYTES = 64 * 1024;
export const GIT_LOCAL_TIMEOUT_MS = 8000;
export const GIT_COMMIT_TIMEOUT_MS = 15000;
export const GIT_NETWORK_TIMEOUT_MS = 45000;
export const GIT_FETCH_TIMEOUT_MS = 30000;
export const GIT_GH_TIMEOUT_MS = 15000;
export const GIT_MAX_BUFFER = 2 * 1024 * 1024;
export const GIT_MAX_PATHS = 200;
export const GIT_UNTRACKED_STATS_FILES = 30;
export const GIT_UNTRACKED_STATS_BYTES = 128 * 1024;
export const GIT_MAX_PROCS = 4;
const INITIAL_GITIGNORE = '.DS_Store\nThumbs.db\n';
const INITIAL_COMMIT_MESSAGE = 'Initial commit';

const GIT_BIN_CANDIDATES = ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git', 'git'];
const GH_BIN_CANDIDATES = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', 'gh'];
const UNMERGED_PORCELAIN = /^[UAD]{2}$/;
// gh 未配置远端时的英文提示（不同子命令/版本措辞不同：`no git remotes found`、
// `none of the git remotes ...` 等）统一映射为 no_github_remote。
const GH_NO_REMOTE_PATTERN = /none of the git remotes|no git remotes?\b|not a github repository|could not resolve to a repository|no github remote|remote.*not.*github/;

export function gitError(message, statusCode = 400, code = 'invalid_request') {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function conflictsError() {
  return gitError('存在未解决的冲突，请先在桌面端解决', 409, 'conflicts_unresolved');
}

// ---------- child process environment (whitelist, never process.env wholesale) ----------

function pickEnv(environment, keys) {
  const out = {};
  for (const key of keys) {
    const value = environment?.[key];
    if (value !== undefined && value !== '') out[key] = value;
  }
  return out;
}

export function gitEnv(environment = process.env, plat = process.platform) {
  const proxy = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'];
  const keys = plat === 'win32'
    ? ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'COMSPEC', 'PATHEXT', 'HOME', 'USERPROFILE', 'USERNAME',
       'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID', ...proxy]
    : ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID', ...proxy];
  return {
    ...pickEnv(environment, keys),
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
    LANG: 'C'
  };
}

export function ghEnv(environment = process.env, plat = process.platform) {
  return {
    ...gitEnv(environment, plat),
    ...pickEnv(environment, ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST', 'GH_CONFIG_DIR', 'GH_ENTERPRISE_TOKEN']),
    GH_PROMPT_DISABLED: '1',
    NO_COLOR: '1'
  };
}

// 从 git remote URL 解析 GitHub 仓库 owner/name：支持 scp 风格
// （git@github.com:owner/name.git）、https/ssh/git 协议以及可选 userinfo / 端口。
export function parseGitHubRepoFromUrl(url) {
  const raw = String(url ?? '').trim();
  if (!raw) return '';
  let owner = '';
  let name = '';
  const scp = /^git@(?:www\.)?github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(raw);
  if (scp) {
    owner = scp[1];
    name = scp[2];
  } else {
    const match = /^(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?(?:www\.)?github\.com(?::\d+)?\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(raw);
    if (!match) return '';
    owner = match[1];
    name = match[2];
  }
  if (!owner || !name || owner === '.' || owner === '..' || name === '.' || name === '..') return '';
  return `${owner}/${name}`;
}

// 从 `gh auth status` 输出解析已登录账号（新版输出在 stderr，形如
// `✓ Logged in to github.com account <name> (keyring)`；旧版为 `as <name>`）。
export function parseGhAuthAccount(text) {
  const source = String(text ?? '');
  const match = /Logged in to \S+ account ([^\s(]+)/i.exec(source)
    || /Logged in to \S+ as ([^\s(]+)/i.exec(source)
    || /account ([A-Za-z0-9][A-Za-z0-9-]*)/i.exec(source);
  return match ? match[1] : '';
}

// ---------- process runner (injectable for tests) ----------

// Returns {code, stdout, stderr, failure} where failure is '' | 'not_found' |
// 'timeout' | 'max_buffer' | 'failed'. When output exceeds maxBuffer the
// process is killed and the first maxBuffer bytes are returned as partial
// output (bounded blob reads rely on that).
export function createProcessRunner() {
  return (binary, args, options = {}) => new Promise((resolve) => {
    const {timeout = GIT_LOCAL_TIMEOUT_MS, maxBuffer = GIT_MAX_BUFFER, encoding = 'utf8', cwd, env, stdin = null} = options;
    let child;
    try {
      child = spawn(binary, args, {cwd, env, windowsHide: true});
    } catch (error) {
      const empty = encoding === 'buffer' ? Buffer.alloc(0) : '';
      return resolve({code: null, stdout: empty, stderr: String(error?.message || error), failure: error?.code === 'ENOENT' ? 'not_found' : 'failed'});
    }
    const chunks = [];
    let collected = 0;
    let stderr = '';
    let failure = '';
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    const serialize = (buffer) => (encoding === 'buffer' ? buffer : buffer.toString('utf8'));
    timer = setTimeout(() => {
      failure = failure || 'timeout';
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, Math.max(1, timeout));
    child.stdout?.on('data', (chunk) => {
      if (failure === 'max_buffer') return;
      const room = maxBuffer - collected;
      if (chunk.length > room) {
        if (room > 0) chunks.push(chunk.subarray(0, room));
        collected = maxBuffer;
        failure = 'max_buffer';
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        return;
      }
      collected += chunk.length;
      chunks.push(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      finish({code: null, stdout: serialize(Buffer.alloc(0)), stderr: String(error?.message || error), failure: error?.code === 'ENOENT' ? 'not_found' : 'failed'});
    });
    child.on('close', (code) => {
      const buffer = Buffer.concat(chunks);
      if (failure) {
        finish({code: null, stdout: serialize(buffer), stderr, failure});
        return;
      }
      finish({code: typeof code === 'number' ? code : 1, stdout: serialize(buffer), stderr});
    });
    try {
      if (stdin !== null && stdin !== undefined) child.stdin.end(stdin);
      else child.stdin.end();
    } catch { /* stdin already closed */ }
  });
}

// ---------- porcelain / numstat / name-status parsers ----------

function decodeSegment(buffer) {
  const text = buffer.toString('utf8');
  const valid = Buffer.from(text, 'utf8').equals(buffer);
  return {text, valid};
}

function splitNulSegments(input) {
  if (Buffer.isBuffer(input)) {
    const segments = [];
    let start = 0;
    for (let i = 0; i < input.length; i += 1) {
      if (input[i] === 0) {
        segments.push(decodeSegment(input.subarray(start, i)));
        start = i + 1;
      }
    }
    if (start < input.length) segments.push(decodeSegment(input.subarray(start)));
    return segments;
  }
  return String(input || '').split('\0').filter((text) => text !== '').map((text) => ({text, valid: true}));
}

function statusLetter(char) {
  if (!char || char === '.') return '';
  if (char === '?') return 'U';
  return char;
}

// Parses `git status --porcelain=v2 --branch -z` output. Returns repo-root
// relative entries with staged/unstaged/untracked/conflicted buckets.
export function parsePorcelainV2Status(input) {
  const segments = splitNulSegments(input);
  const raw = {
    branch: {head: '', oid: '', upstream: '', ahead: 0, behind: 0, detached: false, unborn: false},
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: []
  };
  for (let i = 0; i < segments.length; i += 1) {
    const {text, valid} = segments[i];
    if (!text) continue;
    if (text.startsWith('# ')) {
      const header = text.slice(2);
      if (header.startsWith('branch.oid ')) {
        raw.branch.oid = header.slice('branch.oid '.length).trim();
        if (raw.branch.oid === '(initial)') { raw.branch.unborn = true; raw.branch.oid = ''; }
      } else if (header.startsWith('branch.head ')) {
        raw.branch.head = header.slice('branch.head '.length).trim();
        if (raw.branch.head === '(detached)') { raw.branch.detached = true; raw.branch.head = ''; }
      } else if (header.startsWith('branch.upstream ')) {
        raw.branch.upstream = header.slice('branch.upstream '.length).trim();
      } else if (header.startsWith('branch.ab ')) {
        const match = /branch\.ab \+(\d+) -(\d+)/.exec(header);
        if (match) {
          raw.branch.ahead = Number(match[1]) || 0;
          raw.branch.behind = Number(match[2]) || 0;
        }
      }
      continue;
    }
    if (text.startsWith('? ')) {
      let pathText = text.slice(2);
      let untrackedDir = false;
      if (pathText.endsWith('/')) { untrackedDir = true; pathText = pathText.replace(/\/+$/, ''); }
      if (pathText) raw.untracked.push({path: pathText, unsupported: !valid, untrackedDir});
      continue;
    }
    if (text.startsWith('! ')) continue;
    if (text.startsWith('1 ')) {
      const parts = text.split(' ');
      const xy = parts[1] || '..';
      const filePath = parts.slice(8).join(' ');
      if (!filePath) continue;
      const x = statusLetter(xy[0]);
      const y = statusLetter(xy[1]);
      if (x) raw.staged.push({path: filePath, status: x, origPath: '', unsupported: !valid});
      if (y) raw.unstaged.push({path: filePath, status: y, origPath: '', unsupported: !valid});
      continue;
    }
    if (text.startsWith('2 ')) {
      const parts = text.split(' ');
      const xy = parts[1] || '..';
      const filePath = parts.slice(9).join(' ');
      const orig = segments[i + 1] || {text: '', valid: true};
      i += 1;
      if (!filePath) continue;
      const x = statusLetter(xy[0]);
      const y = statusLetter(xy[1]);
      const unsupported = !valid || !orig.valid;
      if (x) raw.staged.push({path: filePath, status: x, origPath: orig.text, unsupported});
      if (y) raw.unstaged.push({path: filePath, status: y, origPath: orig.text, unsupported});
      continue;
    }
    if (text.startsWith('u ')) {
      const parts = text.split(' ');
      const xy = parts[1] || 'UU';
      const filePath = parts.slice(10).join(' ');
      if (!filePath) continue;
      const unsupported = !valid;
      raw.conflicted.push({path: filePath, status: 'U', xy: UNMERGED_PORCELAIN.test(xy) ? xy : 'UU', unsupported});
      continue;
    }
  }
  return raw;
}

// `git diff --numstat -z` (and --cached): rename entries are `a\td\t\0old\0new\0`.
export function parseNumstatZ(input) {
  const map = new Map();
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input || '');
  if (!text) return map;
  const tokens = text.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const parts = token.split('\t');
    if (parts.length < 3) continue;
    let target = parts[2];
    if (target === '') {
      const oldPath = tokens[i + 1] || '';
      const newPath = tokens[i + 2] || '';
      i += 2;
      target = newPath || oldPath;
    }
    if (!target) continue;
    const binary = parts[0] === '-' || parts[1] === '-';
    map.set(target, {
      additions: binary ? 0 : (Number(parts[0]) || 0),
      deletions: binary ? 0 : (Number(parts[1]) || 0),
      binary
    });
  }
  return map;
}

// `git diff --name-status -z`: `M\0path\0` or `R100\0old\0new\0`.
export function parseNameStatusZ(input) {
  const map = new Map();
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input || '');
  if (!text) return map;
  const tokens = text.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const statusToken = tokens[i];
    if (!statusToken) continue;
    const code = statusToken[0];
    if (code === 'R' || code === 'C') {
      const origPath = tokens[i + 1] || '';
      const newPath = tokens[i + 2] || '';
      i += 2;
      if (newPath || origPath) map.set(newPath || origPath, {status: code, origPath});
    } else {
      const filePath = tokens[i + 1] || '';
      i += 1;
      if (filePath) map.set(filePath, {status: code === 'U' ? 'U' : code, origPath: ''});
    }
  }
  return map;
}

// `gh pr view --json statusCheckRollup` has two item shapes: CheckRun and
// StatusContext. Normalize both into failing/pending/passed/neutral groups.
export function normalizeStatusCheckRollup(rollup) {
  const groups = {failing: [], pending: [], passed: [], neutral: []};
  const FAILING = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
  const NEUTRAL = new Set(['NEUTRAL', 'SKIPPED', 'CANCELLED', 'STALE']);
  for (const item of Array.isArray(rollup) ? rollup : []) {
    if (!item || typeof item !== 'object') continue;
    const isContext = typeof item.context === 'string' && (item.__typename === 'StatusContext' || typeof item.state === 'string');
    const name = String(isContext ? item.context : (item.name || item.context || '')).slice(0, 200);
    if (!name) continue;
    const workflow = String(isContext ? '' : (item.workflowName || '')).slice(0, 200);
    const status = String(isContext ? '' : (item.status || '')).toUpperCase();
    let conclusion = String(isContext ? (item.state || '') : (item.conclusion || '')).toUpperCase();
    if (conclusion === 'EXPECTED') conclusion = 'PENDING';
    const rawUrl = String(isContext ? (item.targetUrl || '') : (item.detailsUrl || item.url || ''));
    const url = /^https:\/\//i.test(rawUrl) ? rawUrl : '';
    const entry = {name, workflow, status, conclusion, url};
    if (FAILING.has(conclusion)) groups.failing.push(entry);
    else if (NEUTRAL.has(conclusion)) groups.neutral.push(entry);
    else if (conclusion === 'SUCCESS') groups.passed.push(entry);
    else if (conclusion === 'PENDING' || (status && status !== 'COMPLETED') || (!conclusion && !status)) groups.pending.push(entry);
    else groups.neutral.push(entry);
  }
  let state = 'none';
  if (groups.failing.length) state = 'failing';
  else if (groups.pending.length) state = 'pending';
  else if (groups.neutral.length) state = 'neutral';
  else if (groups.passed.length) state = 'passing';
  return {state, ...groups};
}

// ---------- path validation ----------

export function normalizeDisplayPath(value, {allowEmpty = false} = {}) {
  let raw = String(value ?? '');
  if (raw.includes('\0')) throw gitError('文件路径无效', 400, 'invalid_request');
  raw = raw.replace(/\\/g, '/');
  if (raw.length > 1024) throw gitError('文件路径过长', 400, 'invalid_request');
  if (!raw) {
    if (allowEmpty) return '';
    throw gitError('文件路径无效', 400, 'invalid_request');
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw gitError('文件路径含控制字符', 400, 'invalid_request');
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) throw gitError('路径越界', 403, 'path_outside_workspace');
  if (raw.startsWith('-') || raw.startsWith(':')) throw gitError('文件路径无效', 400, 'invalid_request');
  const segments = raw.split('/');
  const out = [];
  for (const segment of segments) {
    if (!segment || segment === '.') continue;
    if (segment === '..') throw gitError('路径越界', 403, 'path_outside_workspace');
    if (segment === '.git') throw gitError('不允许操作 .git 目录', 403, 'path_outside_workspace');
    out.push(segment);
  }
  if (!out.length) {
    if (allowEmpty) return '';
    throw gitError('文件路径无效', 400, 'invalid_request');
  }
  return out.join('/');
}

function normalizeRepoPath(repo, displayPath) {
  return repo.prefix ? `${repo.prefix}/${displayPath}` : displayPath;
}

function toDisplayPath(repo, repoPath) {
  if (!repo.prefix) return repoPath;
  const full = String(repoPath || '');
  if (full === repo.prefix) return '';
  if (!full.startsWith(`${repo.prefix}/`)) return null;
  return full.slice(repo.prefix.length + 1);
}

function inScope(repo, repoPath) {
  if (!repo.prefix) return Boolean(repoPath);
  return String(repoPath || '').startsWith(`${repo.prefix}/`);
}

function isInside(base, target) {
  const rel = path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function normalizePathList(paths) {
  if (!Array.isArray(paths)) throw gitError('paths 参数无效', 400, 'invalid_request');
  if (paths.length > GIT_MAX_PATHS) throw gitError(`一次最多操作 ${GIT_MAX_PATHS} 个文件`, 400, 'invalid_request');
  const seen = new Set();
  const list = [];
  for (const item of paths) {
    const display = normalizeDisplayPath(item);
    if (seen.has(display)) continue;
    seen.add(display);
    list.push(display);
  }
  if (!list.length) throw gitError('缺少文件路径', 400, 'invalid_request');
  return list;
}

// ---------- example mapping helpers ----------

function mapGitFailure(args, result) {
  const stderr = String(result?.stderr || '');
  const text = stderr.toLowerCase();
  if (/index\.lock/.test(text)) return gitError('仓库正被其他进程操作，请稍后重试', 409, 'index_locked');
  if (/not a git repository/.test(text)) return gitError('工作区不在 git 仓库内', 409, 'not_a_repo');
  if (/pathspec .* did not match|did not match any files/.test(text)) return gitError('文件不在当前更改列表中', 409, 'path_not_in_status');
  if (/nothing to commit|no changes added to commit/.test(text)) return gitError('没有可提交的更改', 409, 'nothing_to_commit');
  if (/authentication failed|could not read username|terminal prompts disabled|repository not found|invalid username or password|access denied|could not read from remote repository/.test(text)) {
    return gitError('远程鉴权失败，请检查本机 git 凭据', 409, 'auth_failed');
  }
  if (/not possible to fast-forward|diverg|updates were rejected|fetch first|non-fast-forward|refusing to merge unrelated histories/.test(text)) {
    return gitError('远端存在本地没有的提交，无法快进；请在桌面端处理', 409, 'non_fast_forward');
  }
  if (/already checked out at|is already used by worktree/.test(text)) return gitError('该分支已在其他工作区签出', 409, 'branch_in_use');
  if (/conflict|unmerged|you need to resolve your current index first/.test(text)) return gitError('存在未解决的冲突，请先在桌面端处理', 409, 'conflicts_unresolved');
  if (/could not resolve host|unable to access|connection timed out|failed to connect|the remote end hung up|operation timed out|network is unreachable|connection refused/.test(text)) {
    return gitError('无法连接远程仓库，请检查网络或代理', 502, 'remote_failed');
  }
  const line = stderr.split('\n').map((item) => item.trim()).find((item) => item && !/^fatal:?$/i.test(item)) || '';
  return gitError(line ? `git 操作失败：${line}` : 'git 操作失败', 409, 'git_failed');
}

// ---------- service factory ----------

export function createGitService({
  gitRunner = null,
  ghRunner = null,
  now = Date.now,
  log = () => {},
  environment = process.env,
  plat = process.platform,
  statusCacheMs = GIT_STATUS_CACHE_MS
} = {}) {
  const gitBinary = findExecutable(GIT_BIN_CANDIDATES, {plat, environment}) || 'git';
  const ghBinary = findExecutable(GH_BIN_CANDIDATES, {plat, environment}) || 'gh';
  const gitProcess = gitRunner || createProcessRunner();
  const ghProcess = ghRunner || createProcessRunner();
  const gitEnvironment = gitEnv(environment, plat);
  const ghEnvironment = ghEnv(environment, plat);

  const repoCache = new Map();
  const statusCache = new Map();
  const statusInflight = new Map();
  const prCache = new Map();
  const prInflight = new Map();
  const untrackedStatsCache = new Map();
  const repoQueues = new Map();
  const remoteActive = new Set();
  const remoteQueued = new Map();
  let activeProcs = 0;
  const procWaiters = [];

  async function withProcSlot(fn) {
    if (activeProcs >= GIT_MAX_PROCS) await new Promise((resolve) => procWaiters.push(resolve));
    else activeProcs += 1;
    try {
      return await fn();
    } finally {
      const next = procWaiters.shift();
      if (next) next();
      else activeProcs -= 1;
    }
  }

  async function gitExec(repoRoot, args, {timeout = GIT_LOCAL_TIMEOUT_MS, maxBuffer = GIT_MAX_BUFFER, encoding = 'utf8', literalPathspecs = true, stdin = null} = {}) {
    const fullArgs = ['-C', repoRoot];
    if (literalPathspecs) fullArgs.push('--literal-pathspecs');
    fullArgs.push('-c', 'core.fsmonitor=false', ...args);
    const result = await withProcSlot(() => gitProcess(gitBinary, fullArgs, {timeout, maxBuffer, encoding, env: gitEnvironment, stdin}));
    if (result.failure === 'not_found') throw gitError('未安装 git 或无法执行', 424, 'git_unavailable');
    if (result.failure === 'failed') throw gitError('无法执行 git', 424, 'git_unavailable');
    if (result.failure === 'timeout') throw gitError('git 操作超时', 504, 'git_timeout');
    return result;
  }

  async function gitRun(repoRoot, args, options = {}) {
    const result = await gitExec(repoRoot, args, options);
    if (result.failure === 'max_buffer') throw gitError('git 输出过大', 413, 'output_too_large');
    if (result.code !== 0) throw mapGitFailure(args, result);
    return result.stdout;
  }

  function invalidateRepoCaches(repoRoot) {
    statusCache.delete(repoRoot);
    statusInflight.delete(repoRoot);
    for (const key of [...prCache.keys()]) {
      if (key.startsWith(`${repoRoot}::`)) prCache.delete(key);
    }
    for (const key of [...prInflight.keys()]) {
      if (key.startsWith(`${repoRoot}::`)) prInflight.delete(key);
    }
  }

  function assertNoRemote(repoRoot) {
    if (remoteActive.has(repoRoot) || (remoteQueued.get(repoRoot) || 0) > 0) {
      throw gitError('正在执行远程操作，请稍后重试', 409, 'remote_operation_in_progress');
    }
  }

  async function runWrite(repo, {remote = false} = {}, fn) {
    const key = repo.repoRoot;
    assertNoRemote(key);
    if (remote) remoteQueued.set(key, (remoteQueued.get(key) || 0) + 1);
    const previous = repoQueues.get(key) || Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      if (remote) {
        const left = (remoteQueued.get(key) || 1) - 1;
        if (left > 0) remoteQueued.set(key, left);
        else remoteQueued.delete(key);
        remoteActive.add(key);
      }
      try {
        return await fn();
      } finally {
        if (remote) remoteActive.delete(key);
      }
    });
    const settled = task.catch(() => {});
    repoQueues.set(key, settled);
    settled.then(() => { if (repoQueues.get(key) === settled) repoQueues.delete(key); });
    try {
      return await task;
    } finally {
      invalidateRepoCaches(key);
    }
  }

  async function resolveRepo(workspace) {
    const raw = String(workspace || '').trim();
    if (!raw) throw gitError('未找到会话工作区', 404, 'workspace_not_found');
    let workspaceReal;
    try {
      workspaceReal = fs.realpathSync(raw);
      if (!fs.statSync(workspaceReal).isDirectory()) throw new Error('not a directory');
    } catch {
      throw gitError('工作区目录不存在', 404, 'workspace_not_found');
    }
    const cached = repoCache.get(workspaceReal);
    if (cached && now() - cached.at < GIT_REPO_CACHE_MS) return cached.repo;
    // Resolve the repository root by walking up from the canonical workspace
    // path using `git rev-parse --show-prefix` (relative to the toplevel).
    // Comparing two independently normalized paths broke on Windows where
    // fs.realpathSync and git can disagree on 8.3 short names / drive case.
    const prefixRes = await gitExec(workspaceReal, ['rev-parse', '--show-prefix'], {timeout: 5000});
    if (prefixRes.code !== 0) throw gitError('工作区不在 git 仓库内', 409, 'not_a_repo');
    const prefix = String(prefixRes.stdout || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (prefix.startsWith('/') || path.isAbsolute(prefix) || prefix.split('/').includes('..')) {
      throw gitError('工作区不在 git 仓库内', 409, 'not_a_repo');
    }
    let repoRoot = workspaceReal;
    if (prefix) {
      const prefixParts = prefix.split('/');
      for (let i = 0; i < prefixParts.length; i += 1) repoRoot = path.dirname(repoRoot);
      const resolved = path.resolve(repoRoot, ...prefixParts);
      const samePath = plat === 'win32' ? resolved.toLowerCase() === workspaceReal.toLowerCase() : resolved === workspaceReal;
      if (!samePath) throw gitError('工作区不在 git 仓库内', 409, 'not_a_repo');
    }
    const rel = prefix;
    const gitDirRes = await gitExec(repoRoot, ['rev-parse', '--absolute-git-dir'], {timeout: 5000});
    let gitDir = path.join(repoRoot, '.git');
    if (gitDirRes.code === 0 && String(gitDirRes.stdout || '').trim()) {
      try { gitDir = fs.realpathSync(String(gitDirRes.stdout).trim()); } catch { /* keep default */ }
    }
    const repo = {workspaceReal, repoRoot, prefix: rel, gitDir};
    repoCache.set(workspaceReal, {at: now(), repo});
    return repo;
  }

  function readOperationState(gitDir) {
    const exists = (name) => {
      try { fs.statSync(path.join(gitDir, name)); return true; } catch { return false; }
    };
    if (exists('rebase-merge') || exists('rebase-apply')) return {kind: 'rebase'};
    if (exists('MERGE_HEAD')) return {kind: 'merge'};
    if (exists('CHERRY_PICK_HEAD')) return {kind: 'cherry-pick'};
    return {kind: ''};
  }

  async function computeRawStatus(repo) {
    let truncated = false;
    let statusRes = await gitExec(repo.repoRoot, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], {
      timeout: 12000, maxBuffer: GIT_MAX_BUFFER, encoding: 'buffer'
    });
    if (statusRes.failure === 'max_buffer') {
      truncated = true;
      statusRes = await gitExec(repo.repoRoot, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'], {
        timeout: 12000, maxBuffer: GIT_MAX_BUFFER, encoding: 'buffer'
      });
      if (statusRes.failure === 'max_buffer') statusRes = {code: 0, stdout: Buffer.alloc(0), stderr: '', failure: ''};
    }
    if (statusRes.code !== 0) throw mapGitFailure(['status'], statusRes);
    const parsed = parsePorcelainV2Status(statusRes.stdout);
    const [unstagedRes, stagedRes] = await Promise.all([
      gitExec(repo.repoRoot, ['diff', '--numstat', '-z'], {timeout: 10000}).catch(() => ({code: 1, stdout: '', stderr: ''})),
      gitExec(repo.repoRoot, ['diff', '--cached', '--numstat', '-z'], {timeout: 10000}).catch(() => ({code: 1, stdout: '', stderr: ''}))
    ]);
    const unstagedStats = unstagedRes.code === 0 ? parseNumstatZ(unstagedRes.stdout) : new Map();
    const stagedStats = stagedRes.code === 0 ? parseNumstatZ(stagedRes.stdout) : new Map();
    const applyStats = (list, stats) => {
      for (const entry of list) {
        const stat = stats.get(entry.path);
        entry.additions = stat ? stat.additions : 0;
        entry.deletions = stat ? stat.deletions : 0;
        entry.binary = stat ? stat.binary : false;
      }
    };
    applyStats(parsed.staged, stagedStats);
    applyStats(parsed.unstaged, unstagedStats);
    parsed.operation = readOperationState(repo.gitDir);
    parsed.truncated = truncated;
    return parsed;
  }

  function loadRawStatus(repo, {fresh = false} = {}) {
    const key = repo.repoRoot;
    if (!fresh && statusCacheMs > 0) {
      const hit = statusCache.get(key);
      if (hit && now() - hit.at < statusCacheMs) return Promise.resolve(hit.raw);
    }
    const active = statusInflight.get(key);
    if (active) return active;
    const promise = (async () => {
      const raw = await computeRawStatus(repo);
      statusCache.set(key, {at: now(), raw});
      return raw;
    })().finally(() => {
      if (statusInflight.get(key) === promise) statusInflight.delete(key);
    });
    statusInflight.set(key, promise);
    return promise;
  }

  async function untrackedFileStats(repo, repoPath, size, mtimeMs) {
    const key = `${repo.repoRoot}|${repoPath}|${size}|${mtimeMs}`;
    if (untrackedStatsCache.has(key)) return untrackedStatsCache.get(key);
    let value = null;
    if (size <= GIT_UNTRACKED_STATS_BYTES) {
      try {
        const full = path.join(repo.repoRoot, ...repoPath.split('/'));
        const fh = await fs.promises.open(full, 'r');
        try {
          const buf = Buffer.alloc(Math.max(1, size));
          let read = 0;
          while (read < size) {
            const {bytesRead} = await fh.read(buf, read, size - read, read);
            if (!bytesRead) break;
            read += bytesRead;
          }
          const sample = buf.subarray(0, Math.min(read, 8192));
          if (sample.includes(0)) {
            value = {additions: null, binary: true};
          } else {
            let lines = 0;
            for (let i = 0; i < read; i += 1) if (buf[i] === 0x0a) lines += 1;
            if (read > 0 && buf[read - 1] !== 0x0a) lines += 1;
            value = {additions: lines, binary: false};
          }
        } finally {
          await fh.close();
        }
      } catch {
        value = null;
      }
    }
    untrackedStatsCache.set(key, value);
    if (untrackedStatsCache.size > 500) {
      const oldest = untrackedStatsCache.keys().next().value;
      if (oldest !== undefined) untrackedStatsCache.delete(oldest);
    }
    return value;
  }

  function mapEntry(repo, entry) {
    const display = toDisplayPath(repo, entry.path);
    if (!display) return null;
    const origDisplay = entry.origPath ? toDisplayPath(repo, entry.origPath) : '';
    const out = {
      path: display,
      status: entry.status,
      additions: entry.additions ?? 0,
      deletions: entry.deletions ?? 0,
      binary: Boolean(entry.binary)
    };
    if (origDisplay) out.origPath = origDisplay;
    if (entry.unsupported) out.unsupported = true;
    return out;
  }

  async function statusForRepo(repo) {
    const raw = await loadRawStatus(repo);
    const unstaged = [];
    for (const entry of raw.unstaged) {
      const mapped = mapEntry(repo, entry);
      if (!mapped) continue;
      mapped.untracked = false;
      unstaged.push(mapped);
    }
    const staged = [];
    for (const entry of raw.staged) {
      const mapped = mapEntry(repo, entry);
      if (mapped) staged.push(mapped);
    }
    const conflicted = [];
    for (const entry of raw.conflicted) {
      const display = toDisplayPath(repo, entry.path);
      if (!display) continue;
      conflicted.push({path: display, status: 'U', ...(entry.unsupported ? {unsupported: true} : {})});
    }
    // Untracked files land in the same "未提交" bucket as unstaged edits.
    let budget = GIT_UNTRACKED_STATS_FILES;
    for (const entry of raw.untracked) {
      const display = toDisplayPath(repo, entry.path);
      if (!display) continue;
      const item = {path: display, status: 'U', additions: null, deletions: null, binary: false, untracked: true};
      if (entry.unsupported) item.unsupported = true;
      if (entry.untrackedDir) {
        item.untrackedDir = true;
      } else if (budget > 0) {
        budget -= 1;
        try {
          const full = path.join(repo.repoRoot, ...entry.path.split('/'));
          const stat = await fs.promises.stat(full);
          if (stat.isFile()) {
            const stats = await untrackedFileStats(repo, entry.path, stat.size, stat.mtimeMs);
            if (stats) {
              item.binary = stats.binary;
              item.additions = stats.additions;
              item.deletions = stats.binary ? null : 0;
            }
          }
        } catch { /* vanished between status and stat */ }
      }
      unstaged.push(item);
    }
    const byPath = (a, b) => a.path.localeCompare(b.path);
    // 未提交 / 已暂存列表：修改（含删除、重命名）排在前面，新增（未跟踪 / A / C）排在后面，再按路径排序
    const isNewFile = (entry) => Boolean(entry.untracked) || ['A', 'C'].includes(String(entry.status || '').toUpperCase());
    const changeOrder = (a, b) => (Number(isNewFile(a)) - Number(isNewFile(b))) || byPath(a, b);
    unstaged.sort(changeOrder);
    staged.sort(changeOrder);
    conflicted.sort(byPath);
    const sumStats = (list) => {
      let additions = 0;
      let deletions = 0;
      for (const entry of list) {
        if (Number.isFinite(entry.additions)) additions += entry.additions;
        if (Number.isFinite(entry.deletions)) deletions += entry.deletions;
      }
      return {additions, deletions};
    };
    const stats = sumStats([...unstaged, ...staged]);
    const branch = raw.branch;
    const unborn = Boolean(branch.unborn);
    const detached = Boolean(branch.detached);
    const upstream = branch.upstream || '';
    const ahead = Number(branch.ahead) || 0;
    const behind = Number(branch.behind) || 0;
    let state = 'nostatus';
    if (unborn) state = 'unborn';
    else if (detached) state = 'detached';
    else if (!branch.head) state = 'nostatus';
    else if (behind > 0 && ahead > 0) state = 'diverged';
    else if (behind > 0) state = 'behind';
    else if (ahead > 0) state = 'ahead';
    else if (!upstream) state = 'unpublished';
    else state = 'uptodate';
    return {
      workspace: repo.workspaceReal,
      repo: {
        root: repo.repoRoot,
        branch: detached || unborn ? (unborn ? branch.head : '') : branch.head,
        detached,
        unborn,
        head: unborn ? '' : String(branch.oid || '').slice(0, 7),
        upstream,
        ahead,
        behind,
        unpublished: !detached && !unborn && Boolean(branch.head) && !upstream,
        state
      },
      operation: {kind: raw.operation?.kind || '', conflicts: conflicted.length},
      files: {unstaged, staged, conflicted},
      totals: {
        unstaged: unstaged.length,
        staged: staged.length,
        conflicted: conflicted.length,
        additions: stats.additions,
        deletions: stats.deletions
      },
      truncated: Boolean(raw.truncated)
    };
  }

  async function status(workspace) {
    const repo = await resolveRepo(workspace);
    return statusForRepo(repo);
  }

  // ---------- blobs & diff ----------

  function validateDisplayPathArg(value) {
    return normalizeDisplayPath(value, {allowEmpty: false});
  }

  function validateSha(value) {
    const sha = String(value || '').trim().toLowerCase();
    if (!/^[0-9a-f]{4,40}$/.test(sha)) throw gitError('提交 ID 无效', 400, 'invalid_request');
    return sha;
  }

  async function readWorktreeFile(repo, displayPath, maxBytes) {
    const candidate = path.join(repo.workspaceReal, ...displayPath.split('/'));
    let real;
    try {
      real = fs.realpathSync(candidate);
    } catch {
      return null;
    }
    if (!isInside(repo.workspaceReal, real)) throw gitError('路径越界', 403, 'path_outside_workspace');
    if (isInside(repo.gitDir, real)) throw gitError('不允许访问 .git 目录', 403, 'path_outside_workspace');
    let stat;
    try { stat = fs.statSync(real); } catch { return null; }
    if (!stat.isFile()) return null;
    const size = stat.size;
    const want = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(want);
    const fh = await fs.promises.open(real, 'r');
    let read = 0;
    try {
      while (read < want) {
        const {bytesRead} = await fh.read(buffer, read, want - read, read);
        if (!bytesRead) break;
        read += bytesRead;
      }
    } finally {
      await fh.close();
    }
    return {buffer: buffer.subarray(0, read), truncated: size > maxBytes, size};
  }

  async function readGitBlob(repo, spec, maxBytes) {
    const sizeRes = await gitExec(repo.repoRoot, ['cat-file', '-s', spec], {timeout: 8000});
    if (sizeRes.code !== 0) return null;
    const size = Number(String(sizeRes.stdout || '').trim());
    if (!Number.isFinite(size) || size < 0) return null;
    const limit = Math.max(1, Math.min(size, maxBytes));
    const res = await gitExec(repo.repoRoot, ['cat-file', 'blob', spec], {
      timeout: 8000, maxBuffer: limit, encoding: 'buffer'
    });
    if (res.failure === 'max_buffer') {
      const partial = Buffer.isBuffer(res.stdout) ? res.stdout.subarray(0, limit) : Buffer.alloc(0);
      return {buffer: partial, truncated: size > maxBytes, size};
    }
    if (res.code !== 0) return null;
    const buffer = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(String(res.stdout || ''), 'utf8');
    return {buffer, truncated: size > maxBytes, size};
  }

  function toTextSide(blob) {
    if (!blob) return {text: '', binary: false, truncated: false};
    const head = blob.buffer.subarray(0, Math.min(blob.buffer.length, 8192));
    if (head.includes(0)) return {text: '', binary: true, truncated: blob.truncated};
    return {text: blob.buffer.toString('utf8'), binary: false, truncated: blob.truncated};
  }

  async function commitParents(repo, sha) {
    const res = await gitExec(repo.repoRoot, ['show', '-s', '--format=%P', sha], {timeout: 8000});
    if (res.code !== 0) throw gitError('未找到该提交', 404, 'commit_not_found');
    return String(res.stdout || '').trim().split(/\s+/).filter(Boolean);
  }

  async function diffTreeFiles(repo, sha, parents) {
    const base = ['diff-tree', '-M', '-r', '--no-commit-id'];
    const tail = parents.length === 0 ? ['--root', sha] : [`${sha}^1`, sha];
    const [statusRes, numstatRes] = await Promise.all([
      gitExec(repo.repoRoot, [...base, '--name-status', '-z', ...tail], {timeout: 10000}),
      gitExec(repo.repoRoot, [...base, '--numstat', '-z', ...tail], {timeout: 10000})
    ]);
    if (statusRes.code !== 0) throw gitError('无法读取提交文件列表', 409, 'git_failed');
    const statusMap = parseNameStatusZ(statusRes.stdout);
    const numstatMap = numstatRes.code === 0 ? parseNumstatZ(numstatRes.stdout) : new Map();
    const files = [];
    for (const [filePath, info] of statusMap) {
      const stat = numstatMap.get(filePath);
      files.push({
        repoPath: filePath,
        status: info.status,
        origPath: info.origPath,
        additions: stat ? stat.additions : 0,
        deletions: stat ? stat.deletions : 0,
        binary: stat ? stat.binary : false
      });
    }
    return files;
  }

  async function diff(workspace, {path: displayPathRaw, origPath: origPathRaw = '', scope = 'unstaged', commit = '', base = ''} = {}) {
    const displayPath = validateDisplayPathArg(displayPathRaw);
    const scopeValue = ['unstaged', 'staged', 'untracked', 'commit', 'branch'].includes(scope) ? scope : '';
    if (!scopeValue) throw gitError('diff 范围无效', 400, 'invalid_request');
    const repo = await resolveRepo(workspace);
    const repoPath = normalizeRepoPath(repo, displayPath);
    let beforeSpec = null;
    let afterSpec = null;
    let worktreeAfter = false;
    let oldRepoPath = '';
    let resolvedOrigDisplay = '';
    if (scopeValue === 'branch') {
      // 分支对比（此分支上的已提交改动）：merge-base(base, HEAD) → HEAD。
      const baseRef = String(base || '').trim();
      if (!baseRef || baseRef.startsWith('-') || /[\s\u0000-\u001f\u007f]/.test(baseRef)) {
        throw gitError('基础分支无效', 400, 'invalid_request');
      }
      const baseShaRes = await gitExec(repo.repoRoot, ['merge-base', baseRef, 'HEAD'], {timeout: 5000});
      const baseSha = baseShaRes.code === 0 ? String(baseShaRes.stdout || '').trim() : '';
      if (!baseSha) throw gitError('无法解析用于比较的基础分支', 409, 'no_base_branch');
      const namesRes = await gitExec(repo.repoRoot, ['diff', '--name-status', '-z', `${baseRef}...HEAD`], {timeout: 12000, encoding: 'buffer'});
      const names = namesRes.code === 0 ? parseNameStatusZ(namesRes.stdout) : new Map();
      const entry = names.get(repoPath);
      if (!entry) throw gitError('分支对比中未找到该文件', 404, 'file_not_found');
      if (entry.origPath) {
        oldRepoPath = entry.origPath;
        resolvedOrigDisplay = toDisplayPath(repo, entry.origPath) || '';
        if (resolvedOrigDisplay && origPathRaw && normalizeDisplayPath(origPathRaw) !== resolvedOrigDisplay) {
          throw gitError('重命名路径不匹配', 400, 'invalid_request');
        }
      }
      beforeSpec = entry.status === 'A' ? null : `${baseSha}:${oldRepoPath || repoPath}`;
      afterSpec = entry.status === 'D' ? null : `HEAD:${repoPath}`;
    } else if (scopeValue === 'commit') {
      const sha = validateSha(commit);
      const parents = await commitParents(repo, sha);
      const files = await diffTreeFiles(repo, sha, parents);
      const entry = files.find((item) => item.repoPath === repoPath);
      if (!entry) throw gitError('提交中未找到该文件', 404, 'file_not_found');
      if (entry.origPath) {
        oldRepoPath = entry.origPath;
        resolvedOrigDisplay = toDisplayPath(repo, entry.origPath) || '';
        if (resolvedOrigDisplay && origPathRaw && normalizeDisplayPath(origPathRaw) !== resolvedOrigDisplay) {
          throw gitError('重命名路径不匹配', 400, 'invalid_request');
        }
      }
      beforeSpec = parents.length === 0 ? null : `${sha}^1:${oldRepoPath || repoPath}`;
      afterSpec = entry.status === 'D' ? null : `${sha}:${repoPath}`;
    } else if (scopeValue === 'untracked') {
      beforeSpec = null;
      worktreeAfter = true;
    } else {
      const raw = await loadRawStatus(repo);
      const list = scopeValue === 'staged' ? raw.staged : raw.unstaged;
      const entry = list.find((item) => item.path === repoPath);
      if (entry?.origPath) {
        oldRepoPath = entry.origPath;
        resolvedOrigDisplay = toDisplayPath(repo, entry.origPath) || '';
        if (resolvedOrigDisplay && origPathRaw && normalizeDisplayPath(origPathRaw) !== resolvedOrigDisplay) {
          throw gitError('重命名路径不匹配', 400, 'invalid_request');
        }
      }
      if (scopeValue === 'staged') {
        beforeSpec = raw.branch.unborn ? null : `HEAD:${oldRepoPath || repoPath}`;
        afterSpec = `:${repoPath}`;
      } else {
        beforeSpec = `:${oldRepoPath || repoPath}`;
        worktreeAfter = true;
      }
    }
    const [beforeBlob, afterBlob] = await Promise.all([
      beforeSpec ? readGitBlob(repo, beforeSpec, GIT_DIFF_MAX_BYTES) : Promise.resolve(null),
      worktreeAfter
        ? readWorktreeFile(repo, displayPath, GIT_DIFF_MAX_BYTES)
        : (afterSpec ? readGitBlob(repo, afterSpec, GIT_DIFF_MAX_BYTES) : Promise.resolve(null))
    ]);
    const before = toTextSide(beforeBlob);
    const after = toTextSide(afterBlob);
    const binary = before.binary || after.binary;
    const truncated = before.truncated || after.truncated;
    const note = truncated ? `差异过大，仅显示前 ${Math.round(GIT_DIFF_MAX_BYTES / 1024)} KiB` : '';
    return {
      path: displayPath,
      ...(resolvedOrigDisplay ? {origPath: resolvedOrigDisplay} : {}),
      scope: scopeValue,
      binary,
      truncated,
      before: binary ? '' : before.text,
      after: binary ? '' : after.text,
      note
    };
  }

  // Whole staged diff text for the commit-message generator. Scoped to the
  // workspace prefix (same in-scope rule as commit()) and clipped to maxChars
  // with an Alma-style truncation marker. Empty when nothing is staged.
  async function stagedDiff(workspace, {maxChars = 8000} = {}) {
    const repo = await resolveRepo(workspace);
    const args = ['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv'];
    if (repo.prefix) args.push('--', repo.prefix);
    const res = await gitExec(repo.repoRoot, args, {timeout: 15000, maxBuffer: GIT_STAGED_DIFF_MAX_BYTES});
    if (res.code !== 0 && res.failure !== 'max_buffer') throw mapGitFailure(args, res);
    const text = String(res.stdout || '').trim();
    if (!text) return '';
    const cap = Math.max(1, Math.floor(Number(maxChars)) || 8000);
    return text.length > cap ? `${text.slice(0, cap)}\n\n... (diff truncated)` : text;
  }

  // Fallback commit-message input when nothing is staged yet: tracked changes
  // against HEAD plus the untracked file list and a few content previews. The
  // workspace prefix scopes every command, matching stagedDiff/commit().
  async function changesDiff(workspace, {maxChars = 8000} = {}) {
    const repo = await resolveRepo(workspace);
    const scope = repo.prefix ? ['--', repo.prefix] : [];
    const diffArgs = ['diff', '--no-color', '--no-ext-diff', '--no-textconv'];
    const head = await gitExec(repo.repoRoot, ['rev-parse', '--verify', 'HEAD'], {timeout: 5000});
    let tracked = '';
    if (head.code === 0) {
      const res = await gitExec(repo.repoRoot, [...diffArgs, 'HEAD', ...scope], {timeout: 15000, maxBuffer: GIT_STAGED_DIFF_MAX_BYTES});
      if (res.code !== 0 && res.failure !== 'max_buffer') throw mapGitFailure([...diffArgs, 'HEAD'], res);
      tracked = String(res.stdout || '').trim();
    } else {
      // Unborn repository: no HEAD yet — combine the index and worktree diffs.
      const [cached, worktree] = await Promise.all([
        gitExec(repo.repoRoot, [...diffArgs, '--cached', ...scope], {timeout: 12000, maxBuffer: GIT_STAGED_DIFF_MAX_BYTES}),
        gitExec(repo.repoRoot, [...diffArgs, ...scope], {timeout: 12000, maxBuffer: GIT_STAGED_DIFF_MAX_BYTES})
      ]);
      tracked = [String(cached.stdout || '').trim(), String(worktree.stdout || '').trim()].filter(Boolean).join('\n');
    }
    const ls = await gitExec(repo.repoRoot, ['ls-files', '--others', '--exclude-standard', '-z', ...scope], {timeout: 10000, maxBuffer: GIT_STAGED_DIFF_MAX_BYTES});
    const files = String(ls.stdout || '').split('\0').filter(Boolean).sort();
    const parts = [];
    if (tracked) parts.push(tracked);
    if (files.length) {
      const listed = files.slice(0, GIT_UNTRACKED_LIST_LIMIT).map((rel) => `new file: ${rel}`);
      if (files.length > listed.length) listed.push(`... (${files.length - listed.length} more new files)`);
      parts.push(`Untracked files:\n${listed.join('\n')}`);
      const snippets = [];
      for (const rel of files.slice(0, GIT_UNTRACKED_SNIPPET_FILES)) {
        try {
          const full = path.resolve(repo.repoRoot, rel);
          if (!(full === repo.repoRoot || full.startsWith(repo.repoRoot + path.sep))) continue;
          const stat = await fs.promises.stat(full);
          if (!stat.isFile() || stat.size > GIT_UNTRACKED_SNIPPET_BYTES) continue;
          const buf = await fs.promises.readFile(full);
          if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) continue;
          const lines = buf.toString('utf8').replace(/\r\n/g, '\n').split('\n').slice(0, GIT_UNTRACKED_SNIPPET_LINES);
          if (!lines.some((line) => line.trim())) continue;
          snippets.push(`--- new file: ${rel}\n${lines.map((line) => `+${line}`).join('\n')}`);
        } catch { /* unreadable untracked file: keep its path only */ }
      }
      if (snippets.length) parts.push(`Untracked file previews:\n${snippets.join('\n')}`);
    }
    const text = parts.join('\n\n').trim();
    if (!text) return '';
    const cap = Math.max(1, Math.floor(Number(maxChars)) || 8000);
    return text.length > cap ? `${text.slice(0, cap)}\n\n... (diff truncated)` : text;
  }

  // ---------- reads: log / commit detail / branches ----------

  async function log(workspace, {limit = 20, skip = 0} = {}) {
    const repo = await resolveRepo(workspace);
    const lim = Math.max(1, Math.min(50, Number(limit) || 20));
    const off = Math.max(0, Math.min(10000, Number(skip) || 0));
    const headRes = await gitExec(repo.repoRoot, ['rev-parse', '--verify', 'HEAD'], {timeout: 5000});
    if (headRes.code !== 0) return {commits: [], ahead: 0, hasMore: false};
    const headSha = String(headRes.stdout || '').trim();
    const res = await gitExec(repo.repoRoot, ['log', '--format=%H%x1f%an%x1f%at%x1f%s%x1e', '-n', String(lim + 1), `--skip=${off}`], {timeout: 10000});
    if (res.code !== 0) throw mapGitFailure(['log'], res);
    const commits = [];
    for (const record of String(res.stdout || '').split('\x1e')) {
      const trimmed = record.replace(/^\n/, '');
      if (!trimmed) continue;
      const fields = trimmed.split('\x1f');
      if (fields.length < 4) continue;
      const sha = fields[0].trim();
      commits.push({
        sha,
        short: sha.slice(0, 7),
        author: fields[1],
        date: Number(fields[2]) || 0,
        subject: fields.slice(3).join('\x1f').trim(),
        isHead: sha === headSha
      });
    }
    const hasMore = commits.length > lim;
    let ahead = 0;
    try {
      const raw = await loadRawStatus(repo);
      ahead = Number(raw.branch.ahead) || 0;
    } catch { /* ahead is best effort */ }
    return {commits: commits.slice(0, lim), ahead, hasMore};
  }

  async function commitDetail(workspace, {sha: shaRaw} = {}) {
    const sha = validateSha(shaRaw);
    const repo = await resolveRepo(workspace);
    const res = await gitExec(repo.repoRoot, ['show', '-s', '--format=%H%x1f%s%x1f%b%x1f%an%x1f%at%x1f%P', sha], {timeout: 8000});
    if (res.code !== 0) throw gitError('未找到该提交', 404, 'commit_not_found');
    const fields = String(res.stdout || '').trimEnd().split('\x1f');
    const fullSha = (fields[0] || '').trim();
    const subject = (fields[1] || '').trim();
    const body = (fields[2] || '').trim();
    const author = (fields[3] || '').trim();
    const date = Number(fields[4]) || 0;
    const parents = (fields[5] || '').trim().split(/\s+/).filter(Boolean);
    const filesRaw = await diffTreeFiles(repo, fullSha, parents);
    const files = [];
    for (const entry of filesRaw) {
      const display = toDisplayPath(repo, entry.repoPath);
      if (!display) continue;
      const origDisplay = entry.origPath ? toDisplayPath(repo, entry.origPath) : '';
      files.push({
        path: display,
        status: entry.status,
        additions: entry.additions,
        deletions: entry.deletions,
        binary: entry.binary,
        ...(origDisplay ? {origPath: origDisplay} : {})
      });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    let pushed = null;
    const raw = await loadRawStatus(repo).catch(() => null);
    if (raw?.branch.upstream) {
      const mb = await gitExec(repo.repoRoot, ['merge-base', '--is-ancestor', fullSha, '@{upstream}'], {timeout: 8000});
      if (mb.code === 0) pushed = true;
      else if (mb.code === 1) pushed = false;
    }
    return {
      commit: {sha: fullSha, short: fullSha.slice(0, 7), subject, body, author, date, parents},
      files,
      pushed
    };
  }

  // 文件历史版本（⑪-3）：跟随重命名列出某文件在 git 中的提交（sha / 作者 / 时间 /
  // subject / 该提交下该文件的加删行数）。未跟踪或非 git 仓库返回空列表。
  async function fileLog(workspace, {path: displayPathRaw, limit = 30, skip = 0} = {}) {
    const displayPath = validateDisplayPathArg(displayPathRaw);
    const repo = await resolveRepo(workspace);
    const repoPath = normalizeRepoPath(repo, displayPath);
    const lim = Math.max(1, Math.min(50, Number(limit) || 30));
    const off = Math.max(0, Math.min(10000, Number(skip) || 0));
    const headRes = await gitExec(repo.repoRoot, ['rev-parse', '--verify', 'HEAD'], {timeout: 5000});
    if (headRes.code !== 0) return {path: displayPath, commits: [], hasMore: false};
    const res = await gitExec(repo.repoRoot, [
      'log', '--follow', '--format=%x1e%H%x1f%an%x1f%at%x1f%s', '--numstat',
      '-n', String(lim + 1), `--skip=${off}`, '--', repoPath
    ], {timeout: 15000});
    if (res.code !== 0) throw mapGitFailure(['log'], res);
    const commits = [];
    for (const record of String(res.stdout || '').split('\x1e')) {
      const trimmed = record.replace(/^\n+/, '');
      if (!trimmed.trim()) continue;
      const lines = trimmed.split('\n');
      const fields = (lines[0] || '').split('\x1f');
      if (fields.length < 4) continue;
      const sha = fields[0].trim();
      if (!/^[0-9a-f]{7,40}$/i.test(sha)) continue;
      let additions = 0;
      let deletions = 0;
      let binary = false;
      for (const line of lines.slice(1)) {
        const cells = line.split('\t');
        if (cells.length < 3) continue;
        if (cells[0] === '-') { binary = true; continue; }
        const add = Number(cells[0]);
        const del = Number(cells[1]);
        if (Number.isFinite(add)) additions += add;
        if (Number.isFinite(del)) deletions += del;
      }
      commits.push({
        sha,
        short: sha.slice(0, 7),
        author: fields[1],
        date: Number(fields[2]) || 0,
        subject: fields.slice(3).join('\x1f').trim(),
        additions,
        deletions,
        binary
      });
    }
    const hasMore = commits.length > lim;
    return {path: displayPath, commits: commits.slice(0, lim), hasMore};
  }

  // Windows: fs.realpathSync and git can disagree on 8.3 short names / drive
  // case. Canonicalize through the native realpath (long path) and compare
  // case-insensitively so worktree occupancy checks stay consistent.
  function canonicalPath(value) {
    let out = String(value || '');
    try { out = fs.realpathSync.native ? fs.realpathSync.native(out) : fs.realpathSync(out); } catch { return out; }
    if (plat === 'win32') out = out.replace(/^\\\\\?\\/, '');
    return out;
  }

  function sameDir(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    const left = canonicalPath(a);
    const right = canonicalPath(b);
    return plat === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
  }

  async function parseWorktreeList(repo) {
    const res = await gitExec(repo.repoRoot, ['worktree', 'list', '--porcelain'], {timeout: 8000});
    const map = new Map();
    if (res.code !== 0) return map;
    let current = null;
    for (const line of String(res.stdout || '').split('\n')) {
      if (line.startsWith('worktree ')) {
        current = line.slice('worktree '.length).trim();
      } else if (line.startsWith('branch ') && current) {
        const ref = line.slice('branch '.length).trim();
        if (ref.startsWith('refs/heads/')) {
          map.set(ref.slice('refs/heads/'.length), canonicalPath(current));
        }
      } else if (line.trim() === '') {
        current = null;
      }
    }
    return map;
  }

  async function branches(workspace) {
    const repo = await resolveRepo(workspace);
    // ref-filter formats do not understand %x1f; %09 (tab) works and git ref
    // names cannot contain tabs/spaces.
    const res = await gitExec(repo.repoRoot, ['branch', '--format=%(refname:short)%09%(HEAD)%09%(upstream:short)'], {timeout: 8000});
    if (res.code !== 0) throw mapGitFailure(['branch'], res);
    const worktrees = await parseWorktreeList(repo);
    const list = [];
    for (const line of String(res.stdout || '').split('\n')) {
      if (!line.trim()) continue;
      const [name, headMark, upstream] = line.split('\t');
      if (!name) continue;
      const occupied = worktrees.get(name) || '';
      list.push({
        name,
        current: headMark === '*',
        upstream: upstream || '',
        occupiedBy: occupied && !sameDir(occupied, repo.repoRoot) ? occupied : ''
      });
    }
    const raw = await loadRawStatus(repo).catch(() => null);
    const current = list.find((item) => item.current)?.name || (raw?.branch.head || '');
    return {current, branches: list};
  }

  // ---------- writes ----------

  async function freshStatus(repo) {
    invalidateRepoCaches(repo.repoRoot);
    return statusForRepo(repo);
  }

  async function stage(workspace, {paths, all = false} = {}) {
    const repo = await resolveRepo(workspace);
    return runWrite(repo, {}, async () => {
      const raw = await loadRawStatus(repo, {fresh: true});
      const conflictPaths = new Set(raw.conflicted.map((entry) => entry.path));
      if (all) {
        if (raw.conflicted.length) throw conflictsError();
        const scope = repo.prefix || '.';
        await gitRun(repo.repoRoot, ['add', '-A', '--', scope], {timeout: GIT_LOCAL_TIMEOUT_MS});
      } else {
        const displayList = normalizePathList(paths);
        const known = new Set([
          ...raw.unstaged.map((e) => e.path),
          ...raw.untracked.map((e) => e.path)
        ]);
        const unsupported = new Set([
          ...raw.staged, ...raw.unstaged, ...raw.untracked
        ].filter((entry) => entry.unsupported).map((entry) => entry.path));
        const repoPaths = [];
        for (const display of displayList) {
          const repoPath = normalizeRepoPath(repo, display);
          if (conflictPaths.has(repoPath)) throw conflictsError();
          if (unsupported.has(repoPath)) throw gitError('不支持操作该文件（文件名编码异常）', 409, 'unsupported_path');
          if (!known.has(repoPath)) throw gitError('文件不在未提交更改列表中', 409, 'path_not_in_status');
          repoPaths.push(repoPath);
        }
        await gitRun(repo.repoRoot, ['add', '-A', '--', ...repoPaths], {timeout: GIT_LOCAL_TIMEOUT_MS});
      }
      return {status: await freshStatus(repo)};
    });
  }

  async function unstage(workspace, {paths, all = false} = {}) {
    const repo = await resolveRepo(workspace);
    return runWrite(repo, {}, async () => {
      const raw = await loadRawStatus(repo, {fresh: true});
      const conflictPaths = new Set(raw.conflicted.map((entry) => entry.path));
      const unborn = Boolean(raw.branch.unborn);
      if (all) {
        if (raw.conflicted.length) throw conflictsError();
        if (!raw.staged.length) {
          // nothing staged: still return the current snapshot
          return {status: await freshStatus(repo)};
        }
        const scope = repo.prefix || '.';
        if (unborn) await gitRun(repo.repoRoot, ['rm', '--cached', '-r', '--', scope], {timeout: GIT_LOCAL_TIMEOUT_MS});
        else await gitRun(repo.repoRoot, ['restore', '--staged', '--', scope], {timeout: GIT_LOCAL_TIMEOUT_MS});
      } else {
        const displayList = normalizePathList(paths);
        const stagedByPath = new Map(raw.staged.map((entry) => [entry.path, entry]));
        const unsupported = new Set(raw.staged.filter((e) => e.unsupported).map((e) => e.path));
        const repoPaths = [];
        const seen = new Set();
        const addPath = (value) => { if (value && !seen.has(value)) { seen.add(value); repoPaths.push(value); } };
        for (const display of displayList) {
          const repoPath = normalizeRepoPath(repo, display);
          if (conflictPaths.has(repoPath)) throw conflictsError();
          if (unsupported.has(repoPath)) throw gitError('不支持操作该文件（文件名编码异常）', 409, 'unsupported_path');
          const entry = stagedByPath.get(repoPath);
          if (!entry) throw gitError('文件不在已暂存列表中', 409, 'path_not_in_status');
          addPath(repoPath);
          // A staged rename is split across two index entries (old deleted +
          // new added); restoring only the new path leaves the old half staged.
          if (entry.origPath && inScope(repo, entry.origPath)) addPath(entry.origPath);
        }
        if (unborn) await gitRun(repo.repoRoot, ['rm', '--cached', '-r', '--', ...repoPaths], {timeout: GIT_LOCAL_TIMEOUT_MS});
        else await gitRun(repo.repoRoot, ['restore', '--staged', '--', ...repoPaths], {timeout: GIT_LOCAL_TIMEOUT_MS});
      }
      return {status: await freshStatus(repo)};
    });
  }

  async function discard(workspace, {paths} = {}) {
    const repo = await resolveRepo(workspace);
    return runWrite(repo, {}, async () => {
      const raw = await loadRawStatus(repo, {fresh: true});
      const displayList = normalizePathList(paths);
      const unstagedByPath = new Map(raw.unstaged.map((entry) => [entry.path, entry]));
      const untrackedByPath = new Map(raw.untracked.map((entry) => [entry.path, entry]));
      const conflictedPaths = new Set(raw.conflicted.map((entry) => entry.path));
      const trackedToRestore = [];
      const filesToDelete = [];
      for (const display of displayList) {
        const repoPath = normalizeRepoPath(repo, display);
        if (conflictedPaths.has(repoPath)) throw conflictsError();
        const unstagedEntry = unstagedByPath.get(repoPath);
        const untrackedEntry = untrackedByPath.get(repoPath);
        if (!unstagedEntry && !untrackedEntry) throw gitError('文件不在可放弃的更改列表中', 409, 'path_not_in_status');
        const entry = untrackedEntry || unstagedEntry;
        if (entry.unsupported) throw gitError('不支持操作该文件（文件名编码异常）', 409, 'unsupported_path');
        if (untrackedEntry) {
          if (untrackedEntry.untrackedDir) throw gitError('不支持放弃整个未跟踪目录', 409, 'path_not_in_status');
          const candidate = path.join(repo.workspaceReal, ...display.split('/'));
          let parentReal;
          try { parentReal = fs.realpathSync(path.dirname(candidate)); } catch { throw gitError('文件已不存在', 409, 'path_not_in_status'); }
          if (!isInside(repo.workspaceReal, parentReal)) throw gitError('路径越界', 403, 'path_outside_workspace');
          let lst;
          try { lst = fs.lstatSync(candidate); } catch { throw gitError('文件已不存在', 409, 'path_not_in_status'); }
          if (!lst.isFile()) throw gitError('仅支持放弃普通文件', 409, 'path_not_in_status');
          if (isInside(repo.gitDir, candidate)) throw gitError('不允许操作 .git 目录', 403, 'path_outside_workspace');
          filesToDelete.push(candidate);
        } else {
          trackedToRestore.push(repoPath);
        }
      }
      if (trackedToRestore.length) {
        await gitRun(repo.repoRoot, ['restore', '--worktree', '--', ...trackedToRestore], {timeout: GIT_LOCAL_TIMEOUT_MS});
      }
      for (const file of filesToDelete) {
        try { await fs.promises.unlink(file); } catch (error) { if (error?.code !== 'ENOENT') throw gitError('删除文件失败：' + String(error?.message || error), 409, 'git_failed'); }
      }
      return {status: await freshStatus(repo)};
    });
  }

  async function commit(workspace, {message} = {}) {
    const repo = await resolveRepo(workspace);
    const text = typeof message === 'string' ? message.trim() : '';
    if (text.includes('\0')) throw gitError('提交信息包含非法字符', 400, 'invalid_request');
    if (!text) throw gitError('请输入提交信息', 400, 'invalid_request');
    if (text.length > 5000) throw gitError('提交信息过长（最多 5000 字符）', 400, 'invalid_request');
    return runWrite(repo, {}, async () => {
      const raw = await loadRawStatus(repo, {fresh: true});
      if (raw.conflicted.length) throw conflictsError();
      if (repo.prefix) {
        const inPrefix = (value) => inScope(repo, value);
        const outside = raw.staged.some((entry) => !inPrefix(entry.path) || (entry.origPath && !inPrefix(entry.origPath)));
        if (outside) throw gitError('暂存区包含工作区之外的文件，请先在桌面端处理', 409, 'staged_outside_workspace');
        const inScopeStaged = raw.staged.filter((entry) => inPrefix(entry.path) || (entry.origPath && inPrefix(entry.origPath)));
        if (!inScopeStaged.length) throw gitError('没有可提交的已暂存更改', 409, 'nothing_staged');
      } else if (!raw.staged.length) {
        throw gitError('没有可提交的已暂存更改', 409, 'nothing_staged');
      }
      await gitRun(repo.repoRoot, ['commit', '--no-verify', `--message=${text}`], {timeout: GIT_COMMIT_TIMEOUT_MS});
      const shaRes = await gitExec(repo.repoRoot, ['rev-parse', 'HEAD'], {timeout: 5000});
      const sha = shaRes.code === 0 ? String(shaRes.stdout || '').trim() : '';
      let subject = '';
      if (sha) {
        const subjRes = await gitExec(repo.repoRoot, ['log', '-1', '--format=%s', sha], {timeout: 5000});
        subject = subjRes.code === 0 ? String(subjRes.stdout || '').trim() : '';
      }
      return {commit: {sha, subject}, status: await freshStatus(repo)};
    });
  }

  // ---------- repo init（非 Git 工作区兼容 / Bot 默认工作目录）----------

  // 空目录判定：`git init` 后忽略 .git（重试残留），其余条目为空才算空工作区。
  function isWorkspaceEmpty(workspaceReal) {
    try {
      return fs.readdirSync(workspaceReal).filter((name) => name !== '.git').length === 0;
    } catch {
      return false;
    }
  }

  // 全局/系统未配置 user.name / user.email 时写 repo 级兜底（<os 用户名> / <用户名>@localhost）。
  async function ensureInitialIdentity(workspaceReal) {
    const nameRes = await gitExec(workspaceReal, ['config', '--get', 'user.name'], {timeout: 5000});
    const emailRes = await gitExec(workspaceReal, ['config', '--get', 'user.email'], {timeout: 5000});
    let username = '';
    try {
      username = String(os.userInfo().username || '').trim();
    } catch {
      username = '';
    }
    const fallbackName = username || 'user';
    if (nameRes.code !== 0 || !String(nameRes.stdout || '').trim()) {
      await gitRun(workspaceReal, ['config', '--local', 'user.name', fallbackName], {timeout: 5000});
    }
    if (emailRes.code !== 0 || !String(emailRes.stdout || '').trim()) {
      await gitRun(workspaceReal, ['config', '--local', 'user.email', `${fallbackName}@localhost`], {timeout: 5000});
    }
  }

  async function ensureInitialCommit(workspaceReal) {
    await ensureInitialIdentity(workspaceReal);
    const ignorePath = path.join(workspaceReal, '.gitignore');
    if (!fs.existsSync(ignorePath)) {
      try {
        fs.writeFileSync(ignorePath, INITIAL_GITIGNORE, {encoding: 'utf8', mode: 0o644});
      } catch {
        throw gitError('无法写入 .gitignore', 500, 'git_failed');
      }
    }
    await gitRun(workspaceReal, ['add', '-A'], {timeout: GIT_COMMIT_TIMEOUT_MS});
    // 空目录（或文件全被忽略）也确保产生初始提交；-c commit.gpgsign=false 防全局开启签名导致失败
    await gitRun(workspaceReal, [
      '-c', 'commit.gpgsign=false',
      'commit', '--no-verify', '--allow-empty', '--message', INITIAL_COMMIT_MESSAGE
    ], {timeout: GIT_COMMIT_TIMEOUT_MS});
  }

  // 初始化工作区为 Git 仓库（幂等；只作用于服务端解析出的会话 workspace / Bot 工作区）：
  // - 已是仓库根 → already:true，不重复 init/提交；
  // - 位于外层仓库子目录 → 在当前目录建独立嵌套仓库（nested:true），workspace 成为仓库根；
  // - 空工作区（忽略 .git）→ init + 初始提交；非空 → 仅 init 不自动提交；
  // - initialCommit 显式传入布尔值时覆盖空/非空自动判定。
  async function init(workspace, {initialCommit} = {}) {
    const raw = String(workspace || '').trim();
    if (!raw) throw gitError('未找到会话工作区', 404, 'workspace_not_found');
    let workspaceReal;
    try {
      workspaceReal = fs.realpathSync(raw);
      if (!fs.statSync(workspaceReal).isDirectory()) throw new Error('not a directory');
    } catch {
      throw gitError('工作区目录不存在', 404, 'workspace_not_found');
    }
    return runWrite({repoRoot: workspaceReal}, {}, async () => {
      // 非 Git 目录 rev-parse 返回非 0 不抛错；git 缺失/无法执行由 gitExec 抛 424。
      const topRes = await gitExec(workspaceReal, ['rev-parse', '--show-toplevel'], {timeout: 5000});
      let already = false;
      let nested = false;
      let outerRoot = '';
      if (topRes.code === 0 && String(topRes.stdout || '').trim()) {
        const toplevel = String(topRes.stdout).trim();
        if (sameDir(toplevel, workspaceReal)) {
          already = true;
        } else {
          nested = true;
          outerRoot = canonicalPath(toplevel);
        }
      }
      // 嵌套初始化前 workspace 可能被解析/缓存为外层仓库；统一清掉旧缓存
      repoCache.delete(workspaceReal);
      invalidateRepoCaches(workspaceReal);
      if (outerRoot) invalidateRepoCaches(outerRoot);
      if (already) {
        const repo = await resolveRepo(workspaceReal);
        return {ok: true, already: true, initialCommit: false, status: await statusForRepo(repo)};
      }
      const initRes = await gitExec(workspaceReal, ['init', '-b', 'main'], {timeout: GIT_LOCAL_TIMEOUT_MS});
      if (initRes.failure === 'max_buffer') throw gitError('git 输出过大', 413, 'output_too_large');
      if (initRes.code !== 0) throw mapGitFailure(['init'], initRes);
      const shouldCommit = initialCommit === true
        || (initialCommit !== false && isWorkspaceEmpty(workspaceReal));
      let committed = false;
      if (shouldCommit) {
        await ensureInitialCommit(workspaceReal);
        committed = true;
      }
      invalidateRepoCaches(workspaceReal);
      const repo = await resolveRepo(workspaceReal);
      const result = {ok: true, already: false, initialCommit: committed, status: await statusForRepo(repo)};
      if (nested) result.nested = true;
      return result;
    });
  }

  async function resolveRemote(repo, branch) {
    const cfg = await gitExec(repo.repoRoot, ['config', '--get', `branch.${branch}.remote`], {timeout: 5000});
    if (cfg.code === 0) {
      const value = String(cfg.stdout || '').trim();
      if (value && value !== '.') return value;
    }
    const remotesRes = await gitExec(repo.repoRoot, ['remote'], {timeout: 5000});
    if (remotesRes.code !== 0) return '';
    const remotes = String(remotesRes.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
    if (remotes.includes('origin')) return 'origin';
    if (remotes.length === 1) return remotes[0];
    return '';
  }

  function validateRemoteName(name) {
    const value = String(name || '').trim();
    if (!value || value.startsWith('-') || /[\s\u0000-\u001f\u007f]/.test(value)) throw gitError('没有可用的远程仓库', 409, 'no_remote');
    return value;
  }

  async function push(workspace) {
    const repo = await resolveRepo(workspace);
    return runWrite(repo, {remote: true}, async () => {
      const raw = await loadRawStatus(repo, {fresh: true});
      if (raw.branch.detached || raw.branch.unborn || !raw.branch.head) throw gitError('当前没有可推送的分支', 409, 'no_branch');
      if (raw.branch.upstream) {
        await gitRun(repo.repoRoot, ['push', '--no-verify'], {timeout: GIT_NETWORK_TIMEOUT_MS});
      } else {
        const remote = validateRemoteName(await resolveRemote(repo, raw.branch.head));
        await gitRun(repo.repoRoot, ['push', '--no-verify', '-u', remote, 'HEAD'], {timeout: GIT_NETWORK_TIMEOUT_MS});
      }
      return {status: await freshStatus(repo)};
    });
  }

  async function pull(workspace) {
    const repo = await resolveRepo(workspace);
    return runWrite(repo, {remote: true}, async () => {
      const raw = await loadRawStatus(repo, {fresh: true});
      if (raw.branch.detached || raw.branch.unborn || !raw.branch.head) throw gitError('当前没有可拉取的分支', 409, 'no_branch');
      if (!raw.branch.upstream) throw gitError('当前分支没有关联远端', 409, 'no_upstream');
      if (raw.branch.ahead > 0 && raw.branch.behind > 0) {
        throw gitError('本地与远端已分叉，请在桌面端处理', 409, 'non_fast_forward');
      }
      await gitRun(repo.repoRoot, ['pull', '--ff-only'], {timeout: GIT_NETWORK_TIMEOUT_MS});
      return {status: await freshStatus(repo)};
    });
  }

  async function sync(workspace) {
    const repo = await resolveRepo(workspace);
    return runWrite(repo, {remote: true}, async () => {
      const raw = await loadRawStatus(repo, {fresh: true});
      if (raw.branch.detached || raw.branch.unborn || !raw.branch.head) throw gitError('当前没有可同步的分支', 409, 'no_branch');
      if (!raw.branch.upstream) throw gitError('当前分支没有关联远端', 409, 'no_upstream');
      if (raw.branch.ahead > 0 && raw.branch.behind > 0) throw gitError('本地与远端已分叉，请在桌面端处理', 409, 'diverged');
      await gitRun(repo.repoRoot, ['pull', '--ff-only'], {timeout: GIT_NETWORK_TIMEOUT_MS});
      const afterPull = await loadRawStatus(repo, {fresh: true});
      if ((Number(afterPull.branch.ahead) || 0) > 0) {
        await gitRun(repo.repoRoot, ['push', '--no-verify'], {timeout: GIT_NETWORK_TIMEOUT_MS});
      }
      return {status: await freshStatus(repo)};
    });
  }

  async function fetchRemote(workspace) {
    const repo = await resolveRepo(workspace);
    return runWrite(repo, {remote: true}, async () => {
      await gitRun(repo.repoRoot, ['fetch', '--prune'], {timeout: GIT_FETCH_TIMEOUT_MS});
      return {status: await freshStatus(repo)};
    });
  }

  async function checkout(workspace, {branch} = {}) {
    const repo = await resolveRepo(workspace);
    const name = String(branch || '').trim();
    if (!name || name.length > 200 || name.startsWith('-') || /[\s\u0000-\u001f\u007f]/.test(name)) {
      throw gitError('分支名无效', 400, 'invalid_request');
    }
    return runWrite(repo, {}, async () => {
      const check = await gitExec(repo.repoRoot, ['check-ref-format', '--branch', name], {timeout: 5000});
      if (check.code !== 0) throw gitError('分支名无效', 400, 'invalid_request');
      const listRes = await gitExec(repo.repoRoot, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], {timeout: 5000});
      const localBranches = String(listRes.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
      if (!localBranches.includes(name)) throw gitError('分支不存在', 404, 'branch_not_found');
      const worktrees = await parseWorktreeList(repo);
      const occupied = worktrees.get(name) || '';
      if (occupied && !sameDir(occupied, repo.repoRoot)) throw gitError('该分支已在其他工作区签出', 409, 'branch_in_use');
      await gitRun(repo.repoRoot, ['switch', name], {timeout: 10000});
      return {status: await freshStatus(repo)};
    });
  }

  // 快进拉取：只允许 --ff-only（本地有领先提交时会被拒绝）。
  async function fastForward(workspace) {
    const repo = await resolveRepo(workspace);
    return runWrite(repo, {remote: true}, async () => {
      const raw = await loadRawStatus(repo, {fresh: true});
      if (raw.branch.detached || raw.branch.unborn || !raw.branch.head) throw gitError('当前没有可拉取的分支', 409, 'no_branch');
      if (!raw.branch.upstream) throw gitError('当前分支没有关联远端', 409, 'no_upstream');
      await gitRun(repo.repoRoot, ['pull', '--ff-only'], {timeout: GIT_NETWORK_TIMEOUT_MS});
      return {status: await freshStatus(repo)};
    });
  }

  // 远程基准分支：优先 origin/HEAD 指向的分支，其次 origin/main、origin/master。
  async function resolveBaseRef(repo) {
    const sym = await gitExec(repo.repoRoot, ['symbolic-ref', '--short', '--quiet', 'refs/remotes/origin/HEAD'], {timeout: 5000});
    if (sym.code === 0) {
      const value = String(sym.stdout || '').trim();
      if (value) return value;
    }
    for (const candidate of ['origin/main', 'origin/master']) {
      const check = await gitExec(repo.repoRoot, ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], {timeout: 5000});
      if (check.code === 0) return candidate;
    }
    return '';
  }

  // 从基准分支变基：baseRef 省略时取 resolveBaseRef 的结果。
  async function rebase(workspace, {baseRef: baseRefRaw = ''} = {}) {
    const repo = await resolveRepo(workspace);
    let baseRef = String(baseRefRaw || '').trim();
    if (baseRef && (baseRef.startsWith('-') || /[\s\u0000-\u001f\u007f]/.test(baseRef))) {
      throw gitError('基础分支名无效', 400, 'invalid_request');
    }
    return runWrite(repo, {}, async () => {
      const raw = await loadRawStatus(repo, {fresh: true});
      if (raw.branch.detached || raw.branch.unborn || !raw.branch.head) throw gitError('当前没有可变基的分支', 409, 'no_branch');
      if (raw.conflicted.length) throw conflictsError();
      const target = baseRef || (await resolveBaseRef(repo));
      if (!target) throw gitError('没有可作为变基目标的基础分支', 409, 'no_base_branch');
      const verify = await gitExec(repo.repoRoot, ['rev-parse', '--verify', '--quiet', `${target}^{commit}`], {timeout: 5000});
      if (verify.code !== 0) throw gitError('基础分支不存在', 404, 'base_branch_not_found');
      await gitRun(repo.repoRoot, ['rebase', target], {timeout: GIT_NETWORK_TIMEOUT_MS});
      return {status: await freshStatus(repo)};
    });
  }

  // 强制推送：--force-with-lease（没有上游时同时设置上游）。
  async function forcePush(workspace) {
    const repo = await resolveRepo(workspace);
    return runWrite(repo, {remote: true}, async () => {
      const raw = await loadRawStatus(repo, {fresh: true});
      if (raw.branch.detached || raw.branch.unborn || !raw.branch.head) throw gitError('当前没有可推送的分支', 409, 'no_branch');
      if (raw.branch.upstream) {
        await gitRun(repo.repoRoot, ['push', '--no-verify', '--force-with-lease'], {timeout: GIT_NETWORK_TIMEOUT_MS});
      } else {
        const remote = validateRemoteName(await resolveRemote(repo, raw.branch.head));
        await gitRun(repo.repoRoot, ['push', '--no-verify', '--force-with-lease', '-u', remote, 'HEAD'], {timeout: GIT_NETWORK_TIMEOUT_MS});
      }
      return {status: await freshStatus(repo)};
    });
  }

  // 分支对比：相对远程基准分支（如 origin/master）领先的提交数与已提交改动文件列表。
  async function branchCompare(workspace) {
    const repo = await resolveRepo(workspace);
    const baseRef = await resolveBaseRef(repo);
    if (!baseRef) {
      return {status: 'unavailable', baseRef: '', message: '无法解析用于比较的基础分支', commitsAhead: 0, files: [], total: 0};
    }
    const head = await gitExec(repo.repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {timeout: 5000});
    if (head.code !== 0) {
      return {status: 'ready', baseRef, commitsAhead: 0, files: [], total: 0};
    }
    const [aheadRes, namesRes, numsRes] = await Promise.all([
      gitExec(repo.repoRoot, ['rev-list', '--count', `${baseRef}..HEAD`], {timeout: 10000}),
      gitExec(repo.repoRoot, ['diff', '--name-status', '-z', `${baseRef}...HEAD`], {timeout: 12000, encoding: 'buffer'}),
      gitExec(repo.repoRoot, ['diff', '--numstat', '-z', `${baseRef}...HEAD`], {timeout: 12000})
    ]);
    const commitsAhead = aheadRes.code === 0 ? Number.parseInt(String(aheadRes.stdout || '').trim(), 10) || 0 : 0;
    const names = namesRes.code === 0 ? parseNameStatusZ(namesRes.stdout) : new Map();
    const nums = numsRes.code === 0 ? parseNumstatZ(numsRes.stdout) : new Map();
    const files = [];
    for (const [repoPath, meta] of names) {
      const display = toDisplayPath(repo, repoPath);
      if (!display) continue;
      const stat = nums.get(repoPath);
      const entry = {
        path: display,
        status: meta.status,
        additions: stat ? stat.additions : 0,
        deletions: stat ? stat.deletions : 0,
        binary: Boolean(stat && stat.binary)
      };
      if (meta.origPath) {
        const origDisplay = toDisplayPath(repo, meta.origPath);
        if (origDisplay) entry.origPath = origDisplay;
      }
      files.push(entry);
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    return {status: 'ready', baseRef, commitsAhead, files, total: files.length};
  }

  // ---------- gitignore checks for the file tree ----------

  async function ignored(workspace, displayPaths) {
    if (!Array.isArray(displayPaths) || !displayPaths.length) return [];
    let repo;
    try {
      repo = await resolveRepo(workspace);
    } catch (error) {
      if (error?.code === 'not_a_repo' || error?.code === 'workspace_not_found') return [];
      throw error;
    }
    const pairs = [];
    for (const display of displayPaths) {
      try {
        const normalized = normalizeDisplayPath(display, {allowEmpty: false});
        pairs.push({display, repoPath: normalizeRepoPath(repo, normalized)});
      } catch { /* skip invalid */ }
    }
    if (!pairs.length) return [];
    // NOTE: the `--literal-pathspecs` global flag is rejected by check-ignore;
    // pass repo-root-relative paths on stdin without it.
    const stdin = pairs.map((item) => item.repoPath).join('\0') + '\0';
    const res = await gitExec(repo.repoRoot, ['check-ignore', '-z', '--stdin'], {timeout: 8000, literalPathspecs: false, stdin});
    if (res.code !== 0 && res.code !== 1) return [];
    if (res.code === 1) return [];
    const matched = new Set(String(res.stdout || '').split('\0').filter(Boolean));
    return pairs.filter((item) => matched.has(item.repoPath)).map((item) => item.display);
  }

  // ---------- GitHub PR / checks (P2, via gh CLI) ----------

  async function fetchPullRequest(repo) {
    const args = ['pr', 'view', '--json', 'number,title,state,url,headRefName,baseRefName,isDraft,mergeable,reviewDecision,updatedAt,statusCheckRollup'];
    const result = await withProcSlot(() => ghProcess(ghBinary, args, {
      timeout: GIT_GH_TIMEOUT_MS, maxBuffer: 1024 * 1024, env: ghEnvironment, cwd: repo.repoRoot
    }));
    return interpretGhResult(result, repo);
  }

  function interpretGhResult(result, repo) {
    if (result.failure === 'not_found') {
      return {available: false, reason: 'gh_missing', message: '未安装 GitHub CLI（gh），请在电脑上安装并登录后重试', pr: null};
    }
    if (result.failure === 'timeout') {
      return {available: false, reason: 'error', message: '查询 PR 超时，请稍后重试', pr: null};
    }
    if (result.failure === 'failed') {
      return {available: false, reason: 'error', message: '无法运行 GitHub CLI', pr: null};
    }
    const stderr = String(result.stderr || '');
    const text = stderr.toLowerCase();
    if (result.code !== 0) {
      if (/no pull requests found|could not resolve to a pullrequest|no pull request/.test(text)) {
        return {available: true, reason: '', message: '', pr: null};
      }
      if (/auth login|not logged into|bad credentials|http 401|gh_token|authentication|unauthorized/.test(text)) {
        return {available: false, reason: 'gh_unauthenticated', message: 'GitHub CLI 未登录，请在电脑上执行 gh auth login', pr: null};
      }
      if (GH_NO_REMOTE_PATTERN.test(text)) {
        return {available: false, reason: 'no_github_remote', message: '当前仓库没有配置 GitHub 远端', pr: null};
      }
      const line = stderr.split('\n').map((item) => item.trim()).find(Boolean) || '';
      return {available: false, reason: 'error', message: line ? `查询 PR 失败：${line}` : '查询 PR 失败', pr: null};
    }
    let data;
    try { data = JSON.parse(String(result.stdout || '{}')); } catch { data = null; }
    if (!data || typeof data !== 'object' || !data.number) {
      return {available: true, reason: '', message: '', pr: null};
    }
    const checks = normalizeStatusCheckRollup(data.statusCheckRollup);
    return {
      available: true,
      reason: '',
      message: '',
      pr: {
        number: Number(data.number) || 0,
        title: String(data.title || ''),
        state: String(data.state || '').toUpperCase(),
        url: /^https:\/\//i.test(String(data.url || '')) ? String(data.url) : '',
        headRefName: String(data.headRefName || ''),
        baseRefName: String(data.baseRefName || ''),
        isDraft: Boolean(data.isDraft),
        mergeable: String(data.mergeable || ''),
        reviewDecision: String(data.reviewDecision || ''),
        updatedAt: String(data.updatedAt || ''),
        checks
      }
    };
  }

  async function pr(workspace, {fresh = false} = {}) {
    const repo = await resolveRepo(workspace);
    let branch = 'HEAD';
    try {
      const res = await gitExec(repo.repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], {timeout: 5000});
      if (res.code === 0 && String(res.stdout || '').trim()) branch = String(res.stdout).trim();
    } catch { /* fall back to HEAD key */ }
    const key = `${repo.repoRoot}::${branch}`;
    const hit = prCache.get(key);
    const minAge = fresh ? GIT_PR_FRESH_MIN_MS : GIT_PR_CACHE_MS;
    if (hit && now() - hit.at < minAge) return hit.data;
    const active = prInflight.get(key);
    if (active) return active;
    const promise = (async () => {
      const data = await fetchPullRequest(repo);
      prCache.set(key, {at: now(), data});
      return data;
    })().finally(() => {
      if (prInflight.get(key) === promise) prInflight.delete(key);
    });
    prInflight.set(key, promise);
    return promise;
  }

  // ---------- GitHub issues (via gh CLI，⑧-5 Issue → 会话) ----------

  const GIT_ISSUES_CACHE_MS = 30000;
  const GIT_ISSUES_LIMIT_MAX = 50;
  const GIT_ISSUE_BODY_MAX_CHARS = 6000;
  const issuesCache = new Map();
  const issuesInflight = new Map();

  // gh 失败的统一中文解释（issue 路由复用 PR 的判定口径）
  function interpretGhError(result, label) {
    if (result.failure === 'not_found') {
      return {available: false, reason: 'gh_missing', message: '未安装 GitHub CLI（gh），请在电脑上安装并登录后重试'};
    }
    if (result.failure === 'timeout') return {available: false, reason: 'error', message: `${label}超时，请稍后重试`};
    if (result.failure === 'failed') return {available: false, reason: 'error', message: '无法运行 GitHub CLI'};
    const stderr = String(result.stderr || '');
    const text = stderr.toLowerCase();
    if (/auth login|not logged into|bad credentials|http 401|gh_token|authentication|unauthorized/.test(text)) {
      return {available: false, reason: 'gh_unauthenticated', message: 'GitHub CLI 未登录，请在电脑上执行 gh auth login'};
    }
    if (GH_NO_REMOTE_PATTERN.test(text)) {
      return {available: false, reason: 'no_github_remote', message: '当前仓库没有配置 GitHub 远端'};
    }
    const line = stderr.split('\n').map((item) => item.trim()).find(Boolean) || '';
    return {available: false, reason: 'error', message: line ? `${label}失败：${line}` : `${label}失败`};
  }

  // ---------- GitHub 通用 gh api / 认证探测（M4：bot-events 轮询与渠道连接） ----------

  // 通用 `gh api` 封装：args 为 `api` 之后的参数数组（如 ['repos/o/r/issues?state=all']），
  // 经 ghProcess 执行并走 withProcSlot 并发闸；返回 {available, ok, reason, message, data}，不抛错。
  async function ghApi(args, {cwd, timeout = GIT_GH_TIMEOUT_MS, maxBuffer = 1024 * 1024, parseJson = true} = {}) {
    if (!Array.isArray(args) || !args.length || args.some((item) => typeof item !== 'string')) {
      return {available: true, ok: false, reason: 'invalid_args', message: 'gh api 参数无效', data: null};
    }
    const result = await withProcSlot(() => ghProcess(ghBinary, ['api', ...args], {
      timeout, maxBuffer, env: ghEnvironment, ...(cwd ? {cwd} : {})
    }));
    if (result.failure || result.code !== 0) {
      const interpreted = interpretGhError(result, '查询 GitHub');
      return {available: interpreted.available, ok: false, reason: interpreted.reason, message: interpreted.message, data: null};
    }
    const stdout = String(result.stdout || '');
    if (!parseJson) {
      return {available: true, ok: true, reason: '', message: '', data: stdout, stdout};
    }
    try {
      const data = stdout.trim() ? JSON.parse(stdout) : null;
      return {available: true, ok: true, reason: '', message: '', data, stdout};
    } catch {
      return {available: true, ok: false, reason: 'invalid_response', message: 'GitHub 返回内容无法解析', data: null, stdout};
    }
  }

  // 探测本机 `gh` 登录状态（现有 GitHub 能力同源，不新增 OAuth）。
  async function ghAuthStatus() {
    const result = await withProcSlot(() => ghProcess(ghBinary, ['auth', 'status'], {
      timeout: GIT_GH_TIMEOUT_MS, maxBuffer: 256 * 1024, env: ghEnvironment
    }));
    const missing = {available: false, connected: false, account: '', reason: 'gh_missing', message: '未安装 GitHub CLI（gh），请在电脑上安装并登录后重试'};
    if (result.failure === 'not_found') return missing;
    if (result.failure === 'timeout') return {available: false, connected: false, account: '', reason: 'error', message: '检查 GitHub 登录状态超时，请稍后重试'};
    if (result.failure === 'failed') return {available: false, connected: false, account: '', reason: 'error', message: '无法运行 GitHub CLI'};
    const combined = `${String(result.stdout || '')}\n${String(result.stderr || '')}`;
    if (result.code === 0 && !/not logged into/i.test(combined)) {
      return {available: true, connected: true, account: parseGhAuthAccount(combined), reason: '', message: ''};
    }
    const text = combined.toLowerCase();
    if (/not logged into|auth login|no oauth token|not authenticated|authentication|unauthorized|bad credentials/.test(text)) {
      return {available: true, connected: false, account: '', reason: 'gh_unauthenticated', message: '请先在本机执行 gh auth login 登录 GitHub'};
    }
    const line = combined.split('\n').map((item) => item.trim()).find(Boolean) || '';
    return {available: true, connected: false, account: '', reason: 'error', message: line ? `检查 GitHub 登录状态失败：${line}` : '检查 GitHub 登录状态失败'};
  }

  // 工作区 `git remote get-url origin` → GitHub 仓库 owner/name；解析不到返回空串（不抛错）。
  async function githubRepoFor(workspace) {
    let repo;
    try {
      repo = await resolveRepo(workspace);
    } catch {
      return '';
    }
    let result;
    try {
      result = await gitExec(repo.repoRoot, ['remote', 'get-url', 'origin'], {timeout: 5000});
    } catch {
      return '';
    }
    if (!result || result.code !== 0) return '';
    return parseGitHubRepoFromUrl(String(result.stdout || '').trim());
  }

  function normalizeIssueLabels(labels) {
    if (!Array.isArray(labels)) return [];
    return labels.map((label) => String(label?.name || label || '').trim()).filter(Boolean).slice(0, 12);
  }

  async function fetchIssues(repo, {state = 'open', limit = 30} = {}) {
    const args = ['issue', 'list', '--json', 'number,title,state,labels,author,updatedAt,url', '--limit', String(limit)];
    if (state === 'open' || state === 'closed') args.push('--state', state);
    const result = await withProcSlot(() => ghProcess(ghBinary, args, {
      timeout: GIT_GH_TIMEOUT_MS, maxBuffer: 1024 * 1024, env: ghEnvironment, cwd: repo.repoRoot
    }));
    if (result.failure || result.code !== 0) {
      return {...interpretGhError(result, '查询 Issue'), issues: []};
    }
    let list = null;
    try { list = JSON.parse(String(result.stdout || '[]')); } catch { list = null; }
    const issues = (Array.isArray(list) ? list : []).map((item) => ({
      number: Number(item?.number) || 0,
      title: String(item?.title || ''),
      state: String(item?.state || '').toUpperCase(),
      labels: normalizeIssueLabels(item?.labels),
      author: String(item?.author?.login || ''),
      updatedAt: String(item?.updatedAt || ''),
      url: /^https:\/\//i.test(String(item?.url || '')) ? String(item.url) : ''
    })).filter((item) => item.number > 0);
    return {available: true, reason: '', message: '', issues, total: issues.length};
  }

  async function issues(workspace, {state = 'open', limit = 30, fresh = false} = {}) {
    const repo = await resolveRepo(workspace);
    const safeState = state === 'closed' || state === 'all' ? state : 'open';
    const safeLimit = Math.min(GIT_ISSUES_LIMIT_MAX, Math.max(1, Number(limit) || 30));
    const key = `${repo.repoRoot}::${safeState}::${safeLimit}`;
    const hit = issuesCache.get(key);
    const minAge = fresh ? GIT_PR_FRESH_MIN_MS : GIT_ISSUES_CACHE_MS;
    if (hit && now() - hit.at < minAge) return hit.data;
    const active = issuesInflight.get(key);
    if (active) return active;
    const promise = (async () => {
      const data = await fetchIssues(repo, {state: safeState, limit: safeLimit});
      issuesCache.set(key, {at: now(), data});
      return data;
    })().finally(() => {
      if (issuesInflight.get(key) === promise) issuesInflight.delete(key);
    });
    issuesInflight.set(key, promise);
    return promise;
  }

  async function issueDetail(workspace, {number} = {}) {
    const repo = await resolveRepo(workspace);
    const issueNumber = Number(number);
    if (!Number.isInteger(issueNumber) || issueNumber <= 0) throw gitError('Issue 编号无效', 400, 'invalid_request');
    const args = ['issue', 'view', String(issueNumber), '--json', 'number,title,body,state,labels,author,updatedAt,url'];
    const result = await withProcSlot(() => ghProcess(ghBinary, args, {
      timeout: GIT_GH_TIMEOUT_MS, maxBuffer: 1024 * 1024, env: ghEnvironment, cwd: repo.repoRoot
    }));
    if (result.failure || result.code !== 0) {
      const stderr = String(result.stderr || '').toLowerCase();
      if (result.code !== 0 && /could not resolve to an issue|no issues found/.test(stderr)) {
        return {available: true, reason: '', message: '', issue: null};
      }
      return {...interpretGhError(result, '读取 Issue'), issue: null};
    }
    let item = null;
    try { item = JSON.parse(String(result.stdout || 'null')); } catch { item = null; }
    if (!item || !item.number) return {available: true, reason: '', message: '', issue: null};
    const body = String(item.body || '');
    return {
      available: true,
      reason: '',
      message: '',
      issue: {
        number: Number(item.number) || issueNumber,
        title: String(item.title || ''),
        state: String(item.state || '').toUpperCase(),
        labels: normalizeIssueLabels(item.labels),
        author: String(item.author?.login || ''),
        updatedAt: String(item.updatedAt || ''),
        url: /^https:\/\//i.test(String(item.url || '')) ? String(item.url) : '',
        body: body.length > GIT_ISSUE_BODY_MAX_CHARS ? `${body.slice(0, GIT_ISSUE_BODY_MAX_CHARS)}…` : body,
        bodyTruncated: body.length > GIT_ISSUE_BODY_MAX_CHARS
      }
    };
  }

  return {
    resolveRepo,
    init,
    status,
    diff,
    stagedDiff,
    changesDiff,
    log,
    commitDetail,
    fileLog,
    branches,
    stage,
    unstage,
    discard,
    commit,
    push,
    pull,
    sync,
    fetch: fetchRemote,
    checkout,
    fastForward,
    rebase,
    forcePush,
    branchCompare,
    ignored,
    pr,
    issues,
    issueDetail,
    ghApi,
    ghAuthStatus,
    githubRepoFor,
    invalidate: invalidateRepoCaches
  };
}
