import {execFileSync, spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import platform from '../../../lib/platform.js';
import {read as readBridgeSettings, write as writeBridgeSettings} from '../../../lib/bridge-settings.js';
import {readTimeline, recordTimeline} from '../../../lib/timeline.js';
import {resolveConnection} from '../../../lib/config.js';
import {applyProxy, restoreProxy} from '../../../lib/settings.js';
import {pruneTempDumps} from '../../../lib/capacity.js';
import {shellConfigFor} from '../../../lib/cursor-agent.js';
import {createControlServer} from '../../../control/server.js';
import {createMockGateway, textReply} from '../../harness/mock-gateway.mjs';
import {modelHash, startRun} from '../../harness/connect-client.mjs';
import {prepareEngineData} from '../../harness/engine-runtime.mjs';
import {assert, sleep, untestedCommon} from './helpers.mjs';

// F3 boundary exploration (issue #62 batch 5): special-character paths,
// half-written configuration, read-only roots, timezone/time skew and
// concurrent settings writers. Every check returns pass/found/untested so the
// report carries the exploration outcome, not just a stack trace.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SPECIAL_HOME_NAME = "主目录 space 'quoted' $#";
const SPECIAL_ROOT_NAME = "配置 目录 (a'b) $# $$ 100%";

function tempBase(prefix = 'cursor-bridge-boundary-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir) {
  fs.rmSync(dir, {recursive: true, force: true, maxRetries: 6, retryDelay: 50});
}

function request(port, {method = 'GET', pathname = '/', headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: pathname, method, headers}, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => resolve({status: res.statusCode, body: data}));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function fileSha(file) {
  try {
    return execFileSync('shasum', ['-a', '1', file], {encoding: 'utf8'}).split(/\s+/)[0];
  } catch {
    return null;
  }
}

function stopProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    child.once('exit', finish);
    child.kill('SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      setTimeout(finish, 1000);
    }, 4000);
  });
}

async function waitForPidGone(pid, timeoutMs = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      process.kill(pid, 0);
      await sleep(50);
    } catch {
      return true;
    }
  }
  return false;
}

// ---- 1. special-character paths: filesystem level -------------------------

async function checkSpecialPathData() {
  const base = tempBase();
  try {
    const home = path.join(base, SPECIAL_HOME_NAME);
    const root = path.join(home, SPECIAL_ROOT_NAME);
    const settingsFile = path.join(home, 'Cursor 设置', 'settings.json');
    fs.mkdirSync(root, {recursive: true});
    fs.mkdirSync(path.dirname(settingsFile), {recursive: true});
    fs.writeFileSync(settingsFile, '{}\n');

    writeBridgeSettings(root, {refreshSeconds: 7, runMode: 'lite'});
    const settings = readBridgeSettings(root);
    assert(settings.refreshSeconds === 7 && settings.runMode === 'lite', `settings round-trip failed: ${JSON.stringify(settings)}`);

    const entry = recordTimeline(root, {type: 'explore', state: 'connected'});
    assert(entry && typeof entry.at === 'string', 'timeline entry missing at');
    const timeline = readTimeline(root);
    assert(timeline.events.length === 1 && timeline.events[0].type === 'explore', `timeline lost: ${JSON.stringify(timeline)}`);

    const connectionFile = path.join(root, 'connection.json');
    fs.writeFileSync(connectionFile, JSON.stringify({enabled: true, gateway: 'http://127.0.0.1:9', key: 'test-key', model: 'group/opus', models: [{id: 'group/opus'}]}));
    const resolved = resolveConnection(fs.readFileSync(connectionFile, 'utf8'), {gateway: 'http://127.0.0.1:9', empty: false});
    assert(resolved.includes('group/opus'), `connection lost under special path: ${resolved}`);

    const journalFile = path.join(root, 'settings-journal.json');
    applyProxy(settingsFile, journalFile, 'http://127.0.0.1:18888');
    const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
    assert(journal.entries['http.proxy'].applied.value === 'http://127.0.0.1:18888', 'proxy journal not written under special path');
    const skipped = restoreProxy(journalFile);
    assert(Array.isArray(skipped) && skipped.length === 0, `restore skipped: ${JSON.stringify(skipped)}`);
    assert(fs.readFileSync(settingsFile, 'utf8').trim() === '{}', 'settings not restored to original text');
    return 'settings/timeline/connection/proxy journal round-trip';
  } finally {
    cleanup(base);
  }
}

// ---- 2. special-character paths: real supervisor + engine ----------------

async function checkSpecialPathSupervisor() {
  const enginePackage = platform.enginePathFor(repoRoot);
  if (!fs.existsSync(enginePackage)) {
    return {status: 'untested', detail: `package engine missing at ${path.relative(repoRoot, enginePackage)}`};
  }
  const base = tempBase();
  const gateway = await createMockGateway({models: [{id: 'group/opus', name: 'Opus'}]});
  gateway.pushResponse(textReply('special path ok'));
  let supervisor = null;
  try {
    const home = path.join(base, SPECIAL_HOME_NAME);
    const root = path.join(home, SPECIAL_ROOT_NAME);
    const share = path.join(home, '数据 share');
    const cursorSettings = path.join(home, 'Cursor 设置 (用户)', 'settings.json');
    for (const dir of [root, share, path.dirname(cursorSettings)]) fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(cursorSettings, '{}\n');
    const connection = {
      enabled: true,
      gateway: gateway.url,
      key: 'test-key',
      model: 'group/opus',
      models: [{id: 'group/opus', name: 'Opus', context: 200000}]
    };
    fs.writeFileSync(path.join(root, 'connection.json'), JSON.stringify(connection));
    fs.writeFileSync(path.join(root, 'bridge-settings.json'), JSON.stringify({refreshSeconds: 5, runMode: 'default'}));
    prepareEngineData({engineBin: enginePackage, dataDir: path.join(root, 'data'), env: process.env});

    // Keep the real HOME on macOS so the engine can resolve the login keychain
    // for its CA; every bridge path is steered by the CURSOR_BRIDGE_* overrides.
    const env = {
      ...process.env,
      CURSOR_BRIDGE_HOME: home,
      CURSOR_BRIDGE_ROOT: root,
      CURSOR_BRIDGE_SETTINGS: cursorSettings,
      ...(process.platform === 'darwin' ? {} : {HOME: home})
    };
    // Sentinel: the rc hook must land in the isolated home, never in HOME's.
    const realRc = shellConfigFor({home: process.env.HOME || os.homedir(), environment: process.env});
    const realRcBefore = realRc ? fileSha(realRc) : null;

    supervisor = spawn(process.execPath, [path.join(repoRoot, 'bridge.js'), 'supervise'], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderrTail = '';
    supervisor.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-4000);
    });
    let status = null;
    const started = Date.now();
    while (Date.now() - started < 20000) {
      try {
        status = JSON.parse(fs.readFileSync(path.join(root, 'status.json'), 'utf8'));
        if (status.state === 'connected' && status.backend) break;
      } catch {
        /* not written yet */
      }
      await sleep(50);
    }
    assert(status?.state === 'connected' && status.backend, `supervisor did not connect under special path: ${stderrTail.slice(-600)}`);

    const hash = modelHash({gateway: connection.gateway, modelId: 'group/opus', apiKey: connection.key});
    const outcome = await startRun({
      backend: status.backend,
      modelId: hash,
      conversationId: 'bnd-conv',
      runId: 'bnd-run',
      messageId: 'bnd-msg',
      text: 'hi',
      timeoutMs: 20000
    });
    assert(outcome.text === 'special path ok', `run text under special path: ${JSON.stringify(outcome.text)}`);

    const isolatedRc = shellConfigFor({home, environment: env});
    const rcText = fs.existsSync(isolatedRc) ? fs.readFileSync(isolatedRc, 'utf8') : '';
    assert(rcText.includes('cursor-bridge agents-window'), `isolated rc hook missing at ${isolatedRc}`);
    assert(rcText.includes(path.join(root, 'agent-env').replace(/'/g, `'\\''`)), 'isolated rc hook must reference the special root agent-env');
    if (process.platform === 'darwin' && realRc && realRcBefore) {
      assert(fileSha(realRc) === realRcBefore, `supervisor with CURSOR_BRIDGE_HOME rewrote the real rc file ${realRc}`);
    }
    return {status: 'pass', detail: `connected + run ok under special path; rc hook in isolated home`, backend: status.backend};
  } catch (error) {
    return {status: 'found', detail: String(error?.message || error)};
  } finally {
    if (supervisor) {
      const enginePid = (() => {
        try {
          return JSON.parse(fs.readFileSync(path.join(base, SPECIAL_HOME_NAME, SPECIAL_ROOT_NAME, 'status.json'), 'utf8')).pid;
        } catch {
          return null;
        }
      })();
      await stopProcess(supervisor);
      if (enginePid) await waitForPidGone(enginePid, 5000);
    }
    await gateway.close().catch(() => {});
    cleanup(base);
  }
}

// ---- 3. half-written configuration ---------------------------------------

async function checkHalfWrittenConfigs() {
  const base = tempBase();
  try {
    const root = path.join(base, 'root');
    fs.mkdirSync(root, {recursive: true});
    const notes = [];

    // bridge-settings.json truncated mid-write → defaults, then a write recovers.
    const settingsPath = path.join(root, 'bridge-settings.json');
    fs.writeFileSync(settingsPath, '{"refreshSeconds": 9, "run');
    const settings = readBridgeSettings(root);
    assert(settings.refreshSeconds === 15 && settings.runMode === 'default', `truncated settings did not fall back to defaults: ${JSON.stringify(settings)}`);
    writeBridgeSettings(root, {refreshSeconds: 11});
    assert(readBridgeSettings(root).refreshSeconds === 11, 'settings did not recover after rewrite');
    notes.push('bridge-settings: defaults → rewrite recovers');

    // timeline.json truncated → empty history, next record rewrites valid JSON.
    const timelinePath = path.join(root, 'timeline.json');
    fs.writeFileSync(timelinePath, '{"version":1,"events":[{"at":');
    const timeline = readTimeline(root);
    assert(timeline.events.length === 0, `truncated timeline returned events: ${JSON.stringify(timeline)}`);
    recordTimeline(root, {type: 'explore', state: 'connected'});
    const repaired = JSON.parse(fs.readFileSync(timelinePath, 'utf8'));
    assert(repaired.events.length === 1 && repaired.events[0].type === 'explore', 'timeline repair failed');
    notes.push('timeline: empty → rewrite recovers');

    // connection.json truncated: with an existing catalogue the raw text passes
    // through (supervisor keeps the engine alive during its grace window);
    // without any models it falls back to standby instead of crashing.
    const raw = '{"enabled":true,"gateway":"http://127.0.0.1:1","key":"k","model":"m"';
    const passthrough = resolveConnection(raw, {gateway: 'http://127.0.0.1:1', empty: false});
    assert(passthrough === raw, 'half connection must pass through while models exist');
    const standby = JSON.parse(resolveConnection(raw, {gateway: 'http://127.0.0.1:1', empty: true}));
    assert(standby.models?.length === 0 && standby.gateway === 'http://127.0.0.1:1', `standby fallback failed: ${JSON.stringify(standby)}`);
    notes.push('connection: pass-through / standby fallback');

    // settings-journal.json truncated: both applyProxy and restoreProxy parse
    // the journal. Corrupt journal must be isolated instead of permanently
    // breaking connect/disconnect/uninstall.
    const settingsFile = path.join(base, 'settings.json');
    fs.writeFileSync(settingsFile, '{}\n');
    const journalFile = path.join(root, 'settings-journal.json');
    fs.writeFileSync(journalFile, '{"settings":"x","entries":');
    let applyError = null;
    try {
      applyProxy(settingsFile, journalFile, 'http://127.0.0.1:18889');
    } catch (error) {
      applyError = error;
    }
    assert(!applyError, `applyProxy throws on truncated journal: ${applyError?.message}`);
    let restoreError = null;
    try {
      restoreProxy(journalFile);
    } catch (error) {
      restoreError = error;
    }
    assert(!restoreError, `restoreProxy throws on truncated journal: ${restoreError?.message}`);
    notes.push('journal: corrupt → isolated, apply/restore continue');
    return notes.join('; ');
  } catch (error) {
    return {status: 'found', detail: String(error?.message || error)};
  } finally {
    cleanup(base);
  }
}

// ---- 4. read-only directories ---------------------------------------------

async function checkReadonlyRoot() {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    return {status: 'untested', detail: 'running as root bypasses read-only permissions'};
  }
  const base = tempBase();
  const root = path.join(base, 'root');
  fs.mkdirSync(root, {recursive: true});
  try {
    writeBridgeSettings(root, {refreshSeconds: 5});
    fs.writeFileSync(path.join(root, 'timeline.json'), JSON.stringify({version: 1, updated: null, events: []}));
    fs.chmodSync(root, 0o555);
    try {
      let error = null;
      try {
        writeBridgeSettings(root, {refreshSeconds: 9});
      } catch (caught) {
        error = caught;
      }
      assert(error, 'writing settings into a read-only root must fail');
      assert(/保存设置失败/.test(error.message), `unclear write error: ${error.message}`);
      const timelineEntry = recordTimeline(root, {type: 'explore', state: 'connected'});
      assert(timelineEntry && timelineEntry.at, 'recordTimeline must not throw when the timeline cannot be written');
      const unchanged = readBridgeSettings(root);
      assert(unchanged.refreshSeconds === 5, `settings changed despite read-only root: ${JSON.stringify(unchanged)}`);
    } finally {
      fs.chmodSync(root, 0o700);
    }
    return 'read-only settings root: clear error, timeline silent, no partial state';
  } catch (error) {
    return {status: 'found', detail: String(error?.message || error)};
  } finally {
    cleanup(base);
  }
}

// ---- 5. timezone + time skew ---------------------------------------------

async function checkTimezoneAndSkew() {
  const base = tempBase();
  try {
    const root = path.join(base, 'root');
    fs.mkdirSync(root, {recursive: true});
    const timelineUrl = pathToFileURL(path.join(repoRoot, 'lib/timeline.js')).href;
    const stamp = (tz) =>
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import {recordTimeline} from ${JSON.stringify(timelineUrl)}; const e=recordTimeline(${JSON.stringify(root)}, {type:'explore', state:'connected'}); console.log(e.at);`
        ],
        {env: {...process.env, TZ: tz}, encoding: 'utf8'}
      ).trim();
    const shanghai = stamp('Asia/Shanghai');
    const losAngeles = stamp('America/Los_Angeles');
    const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    assert(iso.test(shanghai) && iso.test(losAngeles), `timeline stamps are not UTC ISO: ${shanghai} / ${losAngeles}`);
    assert(Math.abs(Date.parse(shanghai) - Date.parse(losAngeles)) < 5000, `TZ changed the recorded instant: ${shanghai} vs ${losAngeles}`);

    // Temp dumps with a future mtime (clock jumped backwards) must survive the
    // age cutoff; stale ones are still pruned.
    const tmp = path.join(base, 'tmp');
    fs.mkdirSync(tmp, {recursive: true});
    const future = path.join(tmp, 'bidi-dump-future.bin');
    const old = path.join(tmp, 'bidi-dump-old.bin');
    const fresh = path.join(tmp, 'bidi-dump-fresh.bin');
    for (const file of [future, old, fresh]) fs.writeFileSync(file, 'x');
    fs.utimesSync(future, new Date(Date.now() + 2 * 86400000), new Date(Date.now() + 2 * 86400000));
    fs.utimesSync(old, new Date(Date.now() - 30 * 86400000), new Date(Date.now() - 30 * 86400000));
    pruneTempDumps({tmpDir: tmp, now: Date.now()});
    assert(fs.existsSync(future), 'temp dump with future mtime was pruned by age');
    assert(!fs.existsSync(old), 'stale temp dump was not pruned');
    assert(fs.existsSync(fresh), 'fresh temp dump was pruned');

    // Retention cutoff is epoch based: rows in the future survive an old-row sweep.
    const {pruneDatabase} = await import('../../../control/database.js');
    const dbPath = path.join(base, 'future.db');
    const sqlite = platform.current.sqlite3();
    if (!sqlite) return {status: 'untested', detail: 'sqlite3 CLI unavailable'};
    const futureAt = Date.now() + 5 * 86400000;
    const pastAt = Date.now() - 40 * 86400000;
    // Minimal tables required by pruneDatabase's trace sweep.
    const schema = `
CREATE TABLE messages(conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, role TEXT NOT NULL, origin TEXT NOT NULL, payload_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL, PRIMARY KEY(conversation_id, message_id));
CREATE TABLE runs(run_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
CREATE TABLE tool_rounds(round_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, status TEXT NOT NULL, assistant_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
CREATE TABLE llm_calls(call_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, conversation_id TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, finished_at_ms INTEGER);
INSERT INTO runs VALUES ('run-future','conv-future','completed',${futureAt},${futureAt});
INSERT INTO runs VALUES ('run-past','conv-past','completed',${pastAt},${pastAt});
INSERT INTO llm_calls VALUES ('call-future','run-future','conv-future','completed',${futureAt},${futureAt});
INSERT INTO llm_calls VALUES ('call-past','run-past','conv-past','completed',${pastAt},${pastAt});
`;
    execFileSync(sqlite, ['-cmd', '.timeout 10000', dbPath], {input: schema, encoding: 'utf8'});
    await pruneDatabase(dbPath, {tracesDays: 7, sessionsDays: 0, check: false});
    const left = execFileSync(sqlite, ['-json', dbPath, 'SELECT call_id FROM llm_calls ORDER BY call_id'], {encoding: 'utf8'});
    const ids = JSON.parse(left || '[]').map((row) => row.call_id);
    assert(ids.includes('call-future'), `future-dated row was swept: ${JSON.stringify(ids)}`);
    assert(!ids.includes('call-past'), `stale row survived the trace sweep: ${JSON.stringify(ids)}`);
    return 'TZ-independent UTC stamps; future mtime/rows survive; stale rows pruned';
  } catch (error) {
    return {status: 'found', detail: String(error?.message || error)};
  } finally {
    cleanup(base);
  }
}

// ---- 6. concurrent settings writers and control API ----------------------

async function checkConcurrentSettings() {
  const base = tempBase();
  const previous = {
    CURSOR_BRIDGE_HOME: process.env.CURSOR_BRIDGE_HOME,
    CURSOR_BRIDGE_ROOT: process.env.CURSOR_BRIDGE_ROOT,
    CURSOR_BRIDGE_SETTINGS: process.env.CURSOR_BRIDGE_SETTINGS,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA
  };
  let started = null;
  try {
    const home = path.join(base, 'home');
    process.env.CURSOR_BRIDGE_HOME = home;
    process.env.CURSOR_BRIDGE_SETTINGS = path.join(home, 'settings.json');
    if (process.platform === 'win32') {
      process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
      process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
      fs.mkdirSync(process.env.APPDATA, {recursive: true});
      fs.mkdirSync(process.env.LOCALAPPDATA, {recursive: true});
    } else {
      process.env.XDG_CONFIG_HOME = path.join(home, 'xdg-config');
      process.env.XDG_DATA_HOME = path.join(home, 'xdg-data');
    }
    // The control server resolves its root through platform.pathsFor(home),
    // which follows the platform layout (and XDG on Linux) rather than CURSOR_BRIDGE_ROOT.
    const root = platform.pathsFor(home).config;
    process.env.CURSOR_BRIDGE_ROOT = root;
    fs.mkdirSync(root, {recursive: true});
    writeBridgeSettings(root, {refreshSeconds: 5});
    started = await createControlServer({repoRoot, port: 0, log: () => {}});
    // The console token is only inlined into the page HTML; read it from there
    // like a real browser session would.
    const page = await request(started.port, {pathname: '/'});
    const tokenMatch = /__BRIDGE_TOKEN__="([0-9a-f]+)"/.exec(page.body);
    assert(page.status === 200 && tokenMatch, `console page missing token: ${page.status}`);
    const tokenHeader = 'x-magpiebridge-token';
    const postSettings = (body) =>
      request(started.port, {
        method: 'POST',
        pathname: '/api/settings',
        headers: {'content-type': 'application/json', [tokenHeader]: tokenMatch[1]},
        body: typeof body === 'string' ? body : JSON.stringify(body)
      });

    // Two concurrent saves must merge, not lose one payload.
    const [first, second] = await Promise.all([postSettings({refreshSeconds: 11}), postSettings({runMode: 'lite'})]);
    assert(first.status === 200 && second.status === 200, `concurrent save status: ${first.status}/${second.status}`);
    const merged = readBridgeSettings(root);
    assert(merged.refreshSeconds === 11 && merged.runMode === 'lite', `concurrent saves lost a field: ${JSON.stringify(merged)}`);

    // An external edit made between saves must survive the next save.
    const settingsPath = path.join(root, 'bridge-settings.json');
    const external = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    external.refreshSeconds = 13;
    fs.writeFileSync(settingsPath, JSON.stringify(external, null, 2));
    const third = await postSettings({runMode: 'default'});
    assert(third.status === 200, `save after external edit: ${third.status} ${third.body.slice(0, 200)}`);
    const afterExternal = readBridgeSettings(root);
    assert(afterExternal.refreshSeconds === 13 && afterExternal.runMode === 'default', `external edit overwritten: ${JSON.stringify(afterExternal)}`);

    // Invalid value: 400 and the file is untouched.
    const before = fs.readFileSync(settingsPath, 'utf8');
    const invalid = await postSettings({refreshSeconds: 999});
    assert(invalid.status === 400, `out-of-range value status: ${invalid.status}`);
    assert(fs.readFileSync(settingsPath, 'utf8') === before, 'rejected save changed the settings file');

    // Malformed JSON body: 400, not a 500.
    const malformed = await postSettings('{"refreshSeconds":');
    assert(malformed.status === 400, `malformed JSON status: ${malformed.status} ${malformed.body.slice(0, 200)}`);

    // Prototype key in the JSON body must not pollute prototypes or file.
    const proto = await postSettings('{"__proto__": {"polluted": true}, "refreshSeconds": 15}');
    assert(({}).polluted === undefined, 'prototype pollution through /api/settings');
    if (proto.status === 200) {
      const stored = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      assert(!Object.hasOwn(stored, 'polluted') && Object.getPrototypeOf(stored) === Object.prototype, 'prototype key leaked into settings file');
    }

    // Read-only root: 400 with the write error and the file stays intact.
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const intact = fs.readFileSync(settingsPath, 'utf8');
      fs.chmodSync(root, 0o555);
      try {
        const denied = await postSettings({refreshSeconds: 17});
        assert(denied.status === 400 && /保存设置失败/.test(denied.body), `read-only save response: ${denied.status} ${denied.body.slice(0, 200)}`);
        assert(fs.readFileSync(settingsPath, 'utf8') === intact, 'read-only rejected save changed the settings file');
      } finally {
        fs.chmodSync(root, 0o700);
      }
    }
    return 'concurrent merge, external edit kept, invalid/malformed/read-only rejected, proto safe';
  } catch (error) {
    return {status: 'found', detail: String(error?.message || error)};
  } finally {
    if (started) {
      try {
        started.server.closeAllConnections?.();
      } catch {
        /* best effort */
      }
      await new Promise((resolve) => started.server.close(resolve));
    }
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    cleanup(base);
  }
}

// ---- runner ---------------------------------------------------------------

export default {
  id: 'boundary',
  title: 'Boundary conditions: special paths, half-written config, read-only, TZ, concurrent (F3)',
  async run() {
    const checks = [];
    const record = (id, title, outcome) => {
      const normalized = typeof outcome === 'string' ? {status: 'pass', detail: outcome} : outcome;
      checks.push({id, title, status: normalized.status, detail: normalized.detail ?? null});
    };
    record('special-path-data', 'special-character paths: settings/timeline/connection/journal', await checkSpecialPathData().catch((error) => ({status: 'found', detail: String(error?.message || error)})));
    record('special-path-supervisor', 'special-character paths: real supervisor + engine + isolated rc hook', await checkSpecialPathSupervisor());
    record('half-written-config', 'half-written settings/timeline/connection/journal', await checkHalfWrittenConfigs());
    record('readonly-root', 'read-only root: clear failure, no partial state', await checkReadonlyRoot());
    record('timezone-skew', 'timezone shifts, future mtime and future-dated rows', await checkTimezoneAndSkew());
    record('concurrent-settings', 'concurrent/control-API settings saves and invalid input', await checkConcurrentSettings());

    const found = checks.filter((check) => check.status === 'found');
    const untested = [
      ...untestedCommon,
      ...checks.filter((check) => check.status === 'untested').map((check) => `${check.id}: ${check.detail}`),
      'Slow-disk write latency is not simulated (no fault-capable filesystem in nightly runners).',
      'Third-party Magpie plugins writing bridge-settings.json concurrently remain outside the harness.'
    ];
    if (found.length) {
      return {
        status: 'fail',
        samples: checks,
        untested,
        error: `boundary findings: ${found.map((check) => `${check.id}: ${check.detail}`).join(' | ')}`
      };
    }
    return {status: 'pass', samples: checks, untested};
  }
};
