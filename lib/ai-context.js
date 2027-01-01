import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';

// Builds the `<workspace_context>` fed to the prompt optimizer before it
// rewrites a draft: current workspace state (git branch/changes/commits) plus
// the rules the coding agent would actually follow — the global User Rules
// (home-level: ~/.grok/AGENTS.md, ~/.claude/CLAUDE.md, ~/.grok/rules,
// ~/.claude/rules, ~/.cursor/rules, extra_rule_dirs) and the project's
// Cursor Rules (.cursor/rules/*.mdc|md, .cursorrules, AGENTS.md/CLAUDE.md,
// .grok/rules, .claude/rules). Everything is read from trusted server-side
// paths and bounded so the optimizer call stays fast.

export const AI_CONTEXT_LIMITS = Object.freeze({
  globalRules: 12000,
  projectInstructions: 24000,
  ruleIndex: 6000,
  ruleExcerpts: 14000,
  excerptPerFile: 4500,
  changedFiles: 60,
  recentCommits: 6,
  workspaceEntries: 140,
  layoutDepth: 3,
  maxTotal: 60000
});

const WORKSPACE_LAYOUT_SKIP = new Set([
  'node_modules', '.git', 'vendor', 'dist', 'build', 'target', '.next', '.nuxt',
  '.cache', 'coverage', '.idea', '.vscode', '__pycache__', '.venv', 'venv'
]);

const RULE_EXTENSIONS = ['.mdc', '.md'];
const INSTRUCTION_NAMES = ['AGENTS.md', 'AGENT.md', 'CLAUDE.md', 'CLAUDE.local.md', 'Agents.md'];
const TRUNCATED_MARKER = '\n... [truncated]';

// Common Chinese bigrams that say nothing about a rule's topic.
const DRAFT_TERM_STOP = new Set([
  '使用', '管理', '实现', '功能', '开发', '需要', '可以', '怎么', '一个', '支持', '处理', '问题',
  '代码', '文件', '进行', '这个', '我们', '项目', '以下', '相关', '通过', '根据', '以及', '或者',
  '如果', '不要', '不能', '必须', '时候', '现在', '帮我', '添加', '修改', '删除', '查询', '列表',
  '详情', '数据', '系统', '接口', '方法', '逻辑', '优化', '提示', '词'
]);

function clipChars(text, max) {
  const value = String(text ?? '');
  if (max <= 0) return '';
  if (value.length <= max) return value;
  if (max <= TRUNCATED_MARKER.length) return value.slice(0, max);
  return `${value.slice(0, max - TRUNCATED_MARKER.length)}${TRUNCATED_MARKER}`;
}

function oneLine(text, max = 180) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

function readTextFile(file, maxBytes = 256 * 1024) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return '';
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

export function parseRuleFrontmatter(text) {
  const raw = String(text ?? '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!match) return {meta: {}, body: raw};
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    meta[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
  }
  return {meta, body: raw.slice(match[0].length)};
}

function listRuleFiles(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, {withFileTypes: true}); } catch { return []; }
  const out = [];
  for (const entry of entries) {
    if (!entry?.name || entry.name.startsWith('.')) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!RULE_EXTENSIONS.includes(ext)) continue;
    const full = path.join(dir, entry.name);
    try { if (!fs.statSync(full).isFile()) continue; } catch { continue; }
    out.push(full);
  }
  return out.sort();
}

// Minimal reader for `[paths] extra_rule_dirs = ["~/team-rules", ...]` in
// ~/.grok/config.toml (the same extra home rule roots Grok loads).
function grokExtraRuleDirs(home) {
  const file = path.join(home, '.grok', 'config.toml');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const section = /^\[paths\]\s*$/m.exec(text);
  if (!section) return [];
  const after = text.slice(section.index + section[0].length);
  const next = /^\s*\[/m.exec(after);
  const block = next ? after.slice(0, next.index) : after;
  const match = /extra_rule_dirs\s*=\s*\[([\s\S]*?)\]/m.exec(block);
  if (!match) return [];
  const dirs = [];
  for (const quoted of match[1].matchAll(/["']([^"']+)["']/g)) {
    let dir = String(quoted[1] || '').trim();
    if (!dir) continue;
    if (dir === '~') dir = home;
    else if (dir.startsWith('~/') || dir.startsWith('~\\')) dir = path.join(home, dir.slice(2));
    if (!path.isAbsolute(dir)) continue;
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  return dirs;
}

function displayLabel(file, root, home) {
  const normalized = path.resolve(file);
  const rootNorm = path.resolve(root || '');
  if (root && (normalized === rootNorm || normalized.startsWith(rootNorm + path.sep))) {
    return path.relative(rootNorm, normalized).split(path.sep).join('/');
  }
  const homeNorm = path.resolve(home);
  if (normalized === homeNorm || normalized.startsWith(homeNorm + path.sep)) {
    const rel = path.relative(homeNorm, normalized).split(path.sep).join('/');
    return `~/${rel}`;
  }
  return normalized;
}

function createRuleEntry(file, {scope, label, kind = 'rule'}) {
  let real = '';
  try { real = fs.realpathSync(file); } catch { real = path.resolve(file); }
  const raw = readTextFile(file);
  if (!raw.trim()) return null;
  const hash = createHash('sha1').update(raw).digest('hex');
  const {meta, body} = parseRuleFrontmatter(raw);
  const heading = /^#{1,3}\s+(.+)$/m.exec(body);
  const description = String(meta.description || heading?.[1] || '').trim();
  return {
    scope,
    kind,
    file: path.resolve(file),
    real,
    hash,
    label,
    name: path.basename(file),
    description,
    alwaysApply: /^true$/i.test(String(meta.alwaysApply || '').trim()),
    globs: typeof meta.globs === 'string' ? meta.globs : '',
    body: body.trim()
  };
}

function draftTerms(draft) {
  const text = String(draft || '').toLowerCase();
  const terms = new Set();
  for (const match of text.matchAll(/[a-z0-9][a-z0-9_.-]{1,30}/g)) {
    if (match[0].length >= 2) terms.add(match[0]);
  }
  for (const match of text.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = match[0];
    if (run.length >= 2) terms.add(run);
    for (let i = 0; i + 2 <= run.length; i += 1) {
      const bigram = run.slice(i, i + 2);
      if (!DRAFT_TERM_STOP.has(bigram)) terms.add(bigram);
    }
  }
  return [...terms].slice(0, 80);
}

function scoreRule(rule, terms) {
  let score = rule.alwaysApply ? 0.25 : 0;
  const head = `${rule.name} ${rule.description}`.toLowerCase();
  const body = rule.body.toLowerCase();
  for (const term of terms) {
    if (term.length < 2) continue;
    if (head.includes(term)) score += 3;
    let pos = body.indexOf(term);
    let hits = 0;
    while (pos >= 0 && hits < 3) {
      hits += 1;
      pos = body.indexOf(term, pos + term.length);
    }
    if (hits) score += hits * 0.5;
  }
  return score;
}

// Top-level workspace layout (breadth-first, depth-limited) so the optimizer
// can name real modules/directories when proposing what to benchmark against.
function workspaceLayout(workspace, {limit = 140, depth = 3} = {}) {
  const lines = [];
  let count = 0;
  let truncated = false;
  let current = [{dir: workspace, prefix: ''}];
  for (let level = 1; level <= depth && current.length && !truncated; level += 1) {
    const next = [];
    for (const {dir, prefix} of current) {
      let entries;
      try { entries = fs.readdirSync(dir, {withFileTypes: true}); } catch { continue; }
      entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));
      for (const entry of entries) {
        if (count >= limit) { truncated = true; break; }
        const name = String(entry?.name || '');
        if (!name || name.startsWith('.')) continue;
        if (!entry.isDirectory() && !entry.isFile()) continue;
        const line = `${prefix}${name}${entry.isDirectory() ? '/' : ''}`;
        lines.push(line);
        count += 1;
        if (entry.isDirectory() && level < depth && !WORKSPACE_LAYOUT_SKIP.has(name)) {
          next.push({dir: path.join(dir, name), prefix: line});
        }
      }
      if (truncated) break;
    }
    current = next;
  }
  if (truncated) lines.push('... (truncated)');
  return lines;
}

function formatWorkspaceStatus({workspace, root, status, commits, limits}) {
  const lines = [];
  if (workspace) lines.push(`Workspace: ${workspace}`);
  if (root && root !== workspace) lines.push(`Repository root: ${root}`);
  const repo = status?.repo || null;
  if (repo) {
    const parts = [];
    if (repo.branch) parts.push(`branch ${repo.branch}`);
    else if (repo.detached) parts.push('detached HEAD');
    if (repo.unborn) parts.push('unborn (no commits yet)');
    if (Number(repo.ahead) > 0) parts.push(`ahead ${Number(repo.ahead)}`);
    if (Number(repo.behind) > 0) parts.push(`behind ${Number(repo.behind)}`);
    if (parts.length) lines.push(`Git: ${parts.join(' · ')}`);
  }
  const totals = status?.totals;
  if (totals) {
    lines.push(`Uncommitted: staged ${Number(totals.staged) || 0}, unstaged ${Number(totals.unstaged) || 0}, conflicted ${Number(totals.conflicted) || 0}`);
  }
  const changed = [];
  for (const [kind, list] of [
    ['staged', status?.files?.staged],
    ['unstaged', status?.files?.unstaged],
    ['conflicted', status?.files?.conflicted]
  ]) {
    for (const entry of Array.isArray(list) ? list : []) {
      if (!entry?.path) continue;
      changed.push({kind, path: String(entry.path), status: String(entry.status || '?')});
    }
  }
  if (changed.length) {
    lines.push('Changed files:');
    for (const item of changed.slice(0, limits.changedFiles)) {
      lines.push(`- [${item.kind}] ${item.status} ${item.path}`);
    }
    if (changed.length > limits.changedFiles) {
      lines.push(`... (${changed.length - limits.changedFiles} more)`);
    }
  }
  const layout = workspace
    ? workspaceLayout(workspace, {limit: limits.workspaceEntries, depth: limits.layoutDepth})
    : [];
  if (layout.length) {
    lines.push('Workspace layout (top levels):');
    for (const item of layout) lines.push(`- ${item}`);
  }
  const commitList = Array.isArray(commits) ? commits : (Array.isArray(commits?.commits) ? commits.commits : []);
  if (commitList.length) {
    lines.push('Recent commits:');
    for (const commit of commitList.slice(0, limits.recentCommits)) {
      const sha = String(commit.short || commit.sha || '').slice(0, 7);
      lines.push(`- ${sha} ${oneLine(commit.subject || '', 120)}`);
    }
  }
  if (!lines.length) return '';
  return `## Workspace status\n${lines.join('\n')}`;
}

/**
 * Collects the prompt-optimizer context string (without the outer
 * `<workspace_context>` wrapper). Returns '' when nothing useful is found.
 */
export function buildWorkspaceContext({
  workspace = '',
  root = '',
  home = os.homedir(),
  draft = '',
  status = null,
  commits = [],
  limits = {}
} = {}) {
  const budget = {...AI_CONTEXT_LIMITS, ...(limits || {})};
  const seenReal = new Set();
  const seenHash = new Set();
  const claim = (entry) => {
    if (!entry) return false;
    if (seenReal.has(entry.real) || seenHash.has(entry.hash)) return false;
    seenReal.add(entry.real);
    seenHash.add(entry.hash);
    return true;
  };

  const projectDirs = [];
  for (const dir of [root, workspace]) {
    const resolved = String(dir || '').trim();
    if (!resolved) continue;
    const abs = path.resolve(resolved);
    if (!projectDirs.includes(abs)) projectDirs.push(abs);
  }

  const projectInstructions = [];
  for (const dir of projectDirs) {
    for (const name of INSTRUCTION_NAMES) {
      const file = path.join(dir, name);
      const entry = createRuleEntry(file, {scope: 'project', kind: 'instruction', label: displayLabel(file, root || workspace, home)});
      if (entry && claim(entry)) projectInstructions.push(entry);
    }
    const legacy = path.join(dir, '.cursorrules');
    const entry = createRuleEntry(legacy, {scope: 'project', kind: 'instruction', label: displayLabel(legacy, root || workspace, home)});
    if (entry && claim(entry)) projectInstructions.push(entry);
  }

  const projectRules = [];
  for (const dir of projectDirs) {
    for (const sub of ['.cursor/rules', '.grok/rules', '.claude/rules']) {
      for (const file of listRuleFiles(path.join(dir, sub))) {
        const entry = createRuleEntry(file, {scope: 'project', label: displayLabel(file, root || workspace, home)});
        if (entry && claim(entry)) projectRules.push(entry);
      }
    }
  }

  const globalRules = [];
  const addGlobal = (file) => {
    if (!file) return;
    const entry = createRuleEntry(file, {scope: 'global', label: displayLabel(file, '', home)});
    if (entry && claim(entry)) globalRules.push(entry);
  };
  addGlobal(path.join(home, '.grok', 'AGENTS.md'));
  addGlobal(path.join(home, '.grok', 'CLAUDE.md'));
  addGlobal(path.join(home, '.claude', 'CLAUDE.md'));
  for (const dir of [
    path.join(home, '.grok', 'rules'),
    path.join(home, '.claude', 'rules'),
    path.join(home, '.cursor', 'rules'),
    ...grokExtraRuleDirs(home)
  ]) {
    for (const file of listRuleFiles(dir)) addGlobal(file);
  }

  const sections = [];
  const statusText = formatWorkspaceStatus({workspace, root, status, commits, limits: budget});
  if (statusText) sections.push(statusText);

  if (globalRules.length) {
    let used = 0;
    const blocks = [];
    for (const entry of globalRules) {
      const remain = budget.globalRules - used;
      if (remain <= 160) break;
      const header = `--- ${entry.label} ---\n`;
      const text = clipChars(entry.body, remain - header.length);
      const block = `${header}${text}`;
      blocks.push(block);
      used += block.length + 2;
    }
    if (blocks.length) sections.push(`## Global User Rules\n\n${blocks.join('\n\n')}`);
  }

  if (projectInstructions.length) {
    let used = 0;
    const blocks = [];
    for (const entry of projectInstructions) {
      const remain = budget.projectInstructions - used;
      if (remain <= 160) break;
      const header = `--- ${entry.label} ---\n`;
      const text = clipChars(entry.body, remain - header.length);
      const block = `${header}${text}`;
      blocks.push(block);
      used += block.length + 2;
    }
    if (blocks.length) sections.push(`## Project instructions\n\n${blocks.join('\n\n')}`);
  }

  if (projectRules.length) {
    const indexLines = projectRules.map((rule) => {
      const flags = [
        rule.alwaysApply ? 'alwaysApply' : '',
        rule.globs ? `globs: ${oneLine(rule.globs, 60)}` : ''
      ].filter(Boolean).join('; ');
      const desc = oneLine(rule.description || rule.name, 180);
      return `- ${rule.label}${flags ? ` [${flags}]` : ''} — ${desc}`;
    });
    sections.push(`## Project rules index\n\n${clipChars(indexLines.join('\n'), budget.ruleIndex)}`);
  }

  if (projectRules.length) {
    const terms = draftTerms(draft);
    const ranked = projectRules
      .map((rule) => ({rule, score: scoreRule(rule, terms)}))
      .sort((a, b) => b.score - a.score
        || Number(b.rule.alwaysApply) - Number(a.rule.alwaysApply)
        || a.rule.label.localeCompare(b.rule.label));
    let used = 0;
    const blocks = [];
    const included = new Set();
    for (const {rule, score} of ranked) {
      if (included.has(rule.label)) continue;
      if (score <= 0 && !rule.alwaysApply) continue;
      const remain = Math.min(budget.excerptPerFile, budget.ruleExcerpts - used);
      if (remain <= 200) break;
      const header = `--- ${rule.label}${rule.alwaysApply ? ' [alwaysApply]' : ''} — ${oneLine(rule.description || rule.name, 140)} ---\n`;
      const text = clipChars(rule.body, remain - header.length);
      const block = `${header}${text}`;
      blocks.push(block);
      included.add(rule.label);
      used += block.length + 2;
    }
    if (blocks.length) sections.push(`## Relevant project rules\n\n${blocks.join('\n\n')}`);
  }

  const text = sections.join('\n\n').trim();
  if (!text) return '';
  return clipChars(text, budget.maxTotal);
}

/**
 * Structured rule inventory for the context-source list (㉔-1): same discovery
 * as buildWorkspaceContext(), but returns per-file metadata instead of the
 * assembled context text. Never throws; missing directories yield no entries.
 * `bytes` is the UTF-8 byte length of the rule body (frontmatter excluded).
 */
export function listWorkspaceRuleEntries({
  workspace = '',
  root = '',
  home = os.homedir()
} = {}) {
  const seenReal = new Set();
  const seenHash = new Set();
  const out = [];
  const push = (entry) => {
    if (!entry) return;
    if (seenReal.has(entry.real) || seenHash.has(entry.hash)) return;
    seenReal.add(entry.real);
    seenHash.add(entry.hash);
    out.push({
      scope: entry.scope,
      kind: entry.kind,
      name: entry.name,
      label: entry.label,
      description: oneLine(entry.description || '', 140),
      alwaysApply: entry.alwaysApply,
      globs: entry.globs,
      bytes: Buffer.byteLength(entry.body || '', 'utf8')
    });
  };
  const projectDirs = [];
  for (const dir of [root, workspace]) {
    const resolved = String(dir || '').trim();
    if (!resolved) continue;
    const abs = path.resolve(resolved);
    if (!projectDirs.includes(abs)) projectDirs.push(abs);
  }
  for (const dir of projectDirs) {
    for (const name of INSTRUCTION_NAMES) {
      const file = path.join(dir, name);
      push(createRuleEntry(file, {scope: 'project', kind: 'instruction', label: displayLabel(file, root || workspace, home)}));
    }
    const legacy = path.join(dir, '.cursorrules');
    push(createRuleEntry(legacy, {scope: 'project', kind: 'instruction', label: displayLabel(legacy, root || workspace, home)}));
  }
  for (const dir of projectDirs) {
    for (const sub of ['.cursor/rules', '.grok/rules', '.claude/rules']) {
      for (const file of listRuleFiles(path.join(dir, sub))) {
        push(createRuleEntry(file, {scope: 'project', label: displayLabel(file, root || workspace, home)}));
      }
    }
  }
  const addGlobal = (file) => {
    if (!file) return;
    push(createRuleEntry(file, {scope: 'global', label: displayLabel(file, '', home)}));
  };
  addGlobal(path.join(home, '.grok', 'AGENTS.md'));
  addGlobal(path.join(home, '.grok', 'CLAUDE.md'));
  addGlobal(path.join(home, '.claude', 'CLAUDE.md'));
  for (const dir of [
    path.join(home, '.grok', 'rules'),
    path.join(home, '.claude', 'rules'),
    path.join(home, '.cursor', 'rules'),
    ...grokExtraRuleDirs(home)
  ]) {
    for (const file of listRuleFiles(dir)) addGlobal(file);
  }
  return out;
}
