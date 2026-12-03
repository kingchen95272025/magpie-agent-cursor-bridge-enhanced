import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import platform from './platform.js';
import {atomic} from './settings.js';
import {applyModelPreferences} from './bridge-settings.js';

// Grok Build's TUI (`grok`) and the older `cursor-agent` share one binary but
// not one model source: once a `[model.*]` table exists, grok stops fetching
// the remote catalogue and shows only the locally configured models. The
// bridge therefore cannot reuse the HTTPS_PROXY/BYOK injection that works for
// cursor-agent; it writes the Magpie gateway as a custom OpenAI-compatible
// model endpoint instead. The official `grok-4.7` stays usable through
// `-m grok-4.7` (grok accepts unlisted ids) but cannot share the picker.
//
// Everything lives in one marked block inside ~/.grok/config.toml, so the
// user's other settings and models are never touched and the takeover can be
// reversed byte-for-byte.
export const BLOCK_BEGIN = '# >>> magpie-bridge >>>';
export const BLOCK_END = '# <<< magpie-bridge <<<';
export const MODEL_PREFIX = 'magpie-';
export const GROK_COMMAND = 'grok';

const joinFor = (plat) => (plat === 'win32' ? path.win32 : path.posix);
const isWin = (plat) => plat === 'win32';
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function grokHomeFor({home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  const custom = String(environment.GROK_HOME || '').trim();
  // Use the target platform's join semantics so a darwin/win32 simulation in
  // tests never mixes separators with grokConfigFor's joinFor(plat).
  return custom ? custom : joinFor(plat).join(home, '.grok');
}

export function grokConfigFor({home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  return joinFor(plat).join(grokHomeFor({home, plat, environment}), 'config.toml');
}

// `grok` is normally linked into ~/.local/bin (installer) or ~/.grok/bin; the
// versioned directory keeps a login shell working when the link is missing.
export function grokExecutable({home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  const names = isWin(plat) ? ['grok.exe', 'grok.cmd', 'grok'] : ['grok'];
  const found = platform.findExecutable(names, {plat, environment});
  if (found) return found;
  const p = joinFor(plat);
  const candidate = p.join(grokHomeFor({home, plat, environment}), 'bin', isWin(plat) ? 'grok.exe' : 'grok');
  try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { return null; }
}

// `--version` starts the full TUI binary (~1 s) and the console polls status,
// so the answer is cached briefly. Output: "grok 2.0.9 (<rev>, public ...) [unified]".
let versionCache = {key: '', at: 0, value: null};
export function grokVersion(executable, {timeout = 8000} = {}) {
  if (!executable) return null;
  if (versionCache.key === executable && Date.now() - versionCache.at < 60000) return versionCache.value;
  let value = null;
  try {
    const result = spawnSync(executable, ['--version'], {encoding: 'utf8', timeout, windowsHide: true});
    const text = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
    const match = /(?:^|\s)(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(text);
    value = match ? match[1] : (text ? text.split(/\s+/)[1] || null : null);
  } catch { /* report "not detected" instead of failing the console */ }
  versionCache = {key: executable, at: Date.now(), value};
  return value;
}

// TOML basic strings and JSON strings share the escapes Grok's ids and keys
// need (quotes, backslashes, control characters). Chinese names stay literal.
const tomlString = (value) => JSON.stringify(String(value));

// `group/opus` is not a valid bare TOML key, so every model gets a stable
// slug; a collision (two ids differing only in punctuation) gets a numeric
// suffix instead of silently overwriting a table.
export function modelSlug(id, used = new Set()) {
  const base = String(id).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'model';
  let slug = `${MODEL_PREFIX}${base}`;
  let n = 2;
  while (used.has(slug)) slug = `${MODEL_PREFIX}${base}-${n++}`;
  used.add(slug);
  return slug;
}

export function grokBlockLines({gateway, key, models = []} = {}) {
  const lines = [
    BLOCK_BEGIN,
    '# Managed by Magpie Bridge: Magpie models for the Grok CLI.',
    '# Restore the official menu from the bridge console; edits inside this block are overwritten.'
  ];
  const used = new Set();
  for (const model of models) {
    const id = String(model?.id || '').trim();
    if (!id) continue;
    const slug = modelSlug(id, used);
    lines.push(
      '',
      `[model.${tomlString(slug)}]`,
      `model = ${tomlString(id)}`,
      `base_url = ${tomlString(gateway)}`,
      `name = ${tomlString(model?.name || id)}`,
      `api_key = ${tomlString(key)}`,
      'api_backend = "chat_completions"'
    );
    const context = Number(model?.context);
    if (Number.isFinite(context) && context > 0) lines.push(`context_window = ${Math.round(context)}`);
  }
  lines.push('', BLOCK_END);
  return lines;
}

function blockPattern() {
  // Both boundary newlines are part of the match, in either EOL style: install
  // adds exactly one newline before the block, and the block ends with one.
  // A CRLF-converted config keeps its `\r\n` pairs intact instead of leaving a
  // bare `\r` behind.
  return new RegExp(`(?:\\r?\\n)?${escape(BLOCK_BEGIN)}[\\s\\S]*?${escape(BLOCK_END)}(?:\\r?\\n)?`, 'g');
}

// Removing returns the file to its pre-takeover shape. The block and the
// newlines install added around it are dropped; everything outside is kept
// byte-for-byte, including whitespace inside multi-line strings and runs of
// blank lines. When the user appended their own section after the block, one
// line break is kept so the two neighbours are never glued together. A BEGIN
// without a matching END is not a removable block, so callers never rewrite
// the file or claim a change that did not happen.
export function stripBlock(text) {
  const source = String(text || '');
  const matches = [...source.matchAll(blockPattern())];
  if (!matches.length) return {text: source, removed: false};
  let next = source;
  // Right-to-left keeps every earlier match offset valid.
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    const {index: start, 0: match} = matches[index];
    const before = next.slice(0, start);
    const after = next.slice(start + match.length);
    let join = '';
    if (before && after && !before.endsWith('\n') && !after.startsWith('\n')) join = '\n';
    next = before + join + after;
  }
  return {text: next, removed: true};
}

// Returns the managed model slugs, or null when no block is present.
export function blockModels(text) {
  const source = String(text || '');
  const start = source.indexOf(BLOCK_BEGIN);
  if (start < 0) return null;
  const end = source.indexOf(BLOCK_END, start);
  if (end < 0) return null;
  const body = source.slice(start, end);
  const found = [];
  const re = /^\s*\[model\.(?:"([^"]+)"|([A-Za-z0-9_-]+))\]\s*$/gm;
  for (const match of body.matchAll(re)) found.push(match[1] || match[2]);
  return found;
}

function readConfig(configPath) {
  try { return fs.readFileSync(configPath, 'utf8'); } catch { return ''; }
}

// A user-owned `magpie-*` table would make the generated block a duplicate
// table, which TOML rejects wholesale; refuse instead of corrupting the file.
function hasForeignMagpieModels(text) {
  return /^\s*\[model\s*\.\s*"?magpie-/m.test(stripBlock(text).text);
}

// Grok's picker should mirror the Cursor menu, so the bridge's display names,
// order and hidden list apply here too; the currently selected model is always
// kept, exactly as the engine catalogue does.
function effectiveModels(connection, preferences) {
  const models = Array.isArray(connection?.models) ? connection.models : [];
  if (!preferences) return models;
  return applyModelPreferences(models, {
    modelNames: preferences.modelNames,
    modelOrder: preferences.modelOrder,
    modelHidden: preferences.modelHidden,
    keep: connection?.model || null
  });
}

export function installGrokConfig({home = os.homedir(), plat = platform.platform, environment = process.env, connection = null, preferences = null} = {}) {
  const configPath = grokConfigFor({home, plat, environment});
  const gateway = String(connection?.gateway || '').trim();
  const key = String(connection?.key || '').trim();
  const models = effectiveModels(connection, preferences);
  if (!gateway || !key || !models.length) return {ok: false, reason: 'no-connection', path: configPath};
  const current = readConfig(configPath);
  if (hasForeignMagpieModels(current)) return {ok: false, reason: 'conflict', path: configPath};
  // Keep the base byte-for-byte: the block's own leading/trailing newlines are
  // consumed again on removal, so no trailing newline normalisation is needed
  // (or allowed) here.
  const base = stripBlock(current).text;
  const block = `${grokBlockLines({gateway, key, models}).join('\n')}\n`;
  const next = `${base ? `${base}\n` : ''}${block}`;
  if (next === current) return {ok: true, path: configPath, changed: false, models: models.length};
  atomic(configPath, next);
  return {ok: true, path: configPath, changed: true, models: models.length};
}

export function removeGrokConfig({home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  const configPath = grokConfigFor({home, plat, environment});
  const current = readConfig(configPath);
  const stripped = stripBlock(current);
  if (!stripped.removed) return {ok: true, removed: false, path: configPath};
  atomic(configPath, stripped.text);
  return {ok: true, removed: true, path: configPath};
}

export function grokCliStatus({home = os.homedir(), plat = platform.platform, environment = process.env, connection = null, proxy = null, preferences = null} = {}) {
  const executable = grokExecutable({home, plat, environment});
  const version = grokVersion(executable);
  const configPath = grokConfigFor({home, plat, environment});
  const text = readConfig(configPath);
  const models = blockModels(text);
  // The expected count must use the same names/order/hidden preferences as the
  // writer, otherwise a hidden model reads as "catalogue out of sync" forever.
  const expected = connection?.enabled === true ? effectiveModels(connection, preferences).length : 0;
  const injected = models !== null;
  return {
    installed: !!executable,
    executable,
    version,
    configPath,
    configExists: !!text,
    // The first model in the block becomes grok's default when no [models]
    // default is set; showing it keeps the panel honest about what opens.
    injected,
    models: models || [],
    modelCount: models?.length || 0,
    expectedModels: expected,
    stale: injected && expected > 0 && models.length !== expected,
    gateway: connection?.gateway || null,
    enabled: connection?.enabled === true,
    // Unlike cursor-agent, grok is not excluded from proxy use; the local
    // gateway call simply goes direct, so the proxy is informational only.
    proxy,
    command: GROK_COMMAND
  };
}

// Bridge start/stop hook: inject while a Magpie connection exists, restore the
// official config when it goes away. Never throws, so a malformed config or a
// missing grok install cannot take the supervisor down.
export function syncGrokConfig({home = os.homedir(), plat = platform.platform, environment = process.env, connection = null, takeover = 'on', preferences = null} = {}) {
  try {
    const installed = grokExecutable({home, plat, environment}) || fs.existsSync(grokHomeFor({home, plat, environment}));
    if (!installed) return {ok: true, reason: 'not-installed', changed: false};
    // A user who switched the takeover off must stay off across reconnects;
    // otherwise every supervisor status change would silently re-inject.
    if (takeover === 'off') return removeGrokConfig({home, plat, environment});
    if (connection?.enabled === true && Array.isArray(connection.models) && connection.models.length) {
      return installGrokConfig({home, plat, environment, connection, preferences});
    }
    return removeGrokConfig({home, plat, environment});
  } catch (error) {
    return {ok: false, reason: 'error', error: String(error.message || error)};
  }
}
