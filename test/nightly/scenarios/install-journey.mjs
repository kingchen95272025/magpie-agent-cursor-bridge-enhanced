import {spawn as spawnChild} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import platform from '../../../lib/platform.js';
import {
  paths as installPaths,
  verifyPackageFiles,
  verifyEngine,
  initializeCertificate,
  stage,
  activate,
  stopJob,
  pruneReleases,
  writeActivationJournal,
  clearActivationJournal,
  run as spawnRun
} from '../../../lib/install.js';
import {atomic} from '../../../lib/settings.js';
import {write as writeBridgeSettings} from '../../../lib/bridge-settings.js';
import {
  installWrapper,
  removeWrapper,
  installShellHook,
  removeShellHook,
  installEnvHook,
  removeEnvHook,
  installEntry,
  removeEntry,
  removeAgentEnv,
  removeAgentsWindowLocalLoopFix,
  shellConfigFor
} from '../../../lib/cursor-agent.js';
import {removeGrokConfig} from '../../../lib/grok-cli.js';
import {removeOrca} from '../../../lib/orca.js';
import {createMockGateway, textReply} from '../../harness/mock-gateway.mjs';
import {modelHash, startRun} from '../../harness/connect-client.mjs';
import {prepareEngineData} from '../../harness/engine-runtime.mjs';
import {assert, sleep, untestedCommon} from './helpers.mjs';

// F1 install journey (issue #62 batch 5): fresh install → first configuration
// (standby → connected → real turn) → migrate to a second machine → uninstall
// → reinstall. Runs entirely in a temporary home/root; system commands
// (launchctl/systemctl/security/certutil/magpie) are injected as fakes so the
// real user's launchd domain, keychains or shell files are never touched. The
// real engine --init-ca and the real staged supervisor/engine are used.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SHELL = '/bin/zsh';
const MODEL = {id: 'group/opus', name: 'Opus', context: 200000};
const API_KEY = 'test-key';

function cleanupDir(dir) {
  fs.rmSync(dir, {recursive: true, force: true, maxRetries: 6, retryDelay: 50});
}

function waitForExit(child, ms) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(ms)]);
}

async function stopSupervisor(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await waitForExit(child, 6000);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await waitForExit(child, 2000);
  }
}

async function waitForStatus(root, predicate, timeoutMs = 25000) {
  const started = Date.now();
  let status = null;
  let lastError = '';
  while (Date.now() - started < timeoutMs) {
    try {
      status = JSON.parse(fs.readFileSync(path.join(root, 'status.json'), 'utf8'));
      if (predicate(status)) return status;
    } catch (error) {
      lastError = String(error?.message || error);
    }
    await sleep(50);
  }
  throw new Error(`status condition not reached (${lastError || JSON.stringify(status)}); last=${JSON.stringify(status)}`);
}

// Fake system commands, real engine --init-ca. `onBootstrap` starts the staged
// supervisor for the macOS launchd bootstrap step; `onStop` (bootout) stops it.
function fakeExec({engineBin, onBootstrap, onStop}) {
  const calls = [];
  const exec = (command, args = [], options = {}) => {
    calls.push({command, args});
    if (command === engineBin) return spawnRun(command, args, options);
    const base = path.basename(command);
    if (base === 'security') return {status: 0, stdout: '', stderr: ''};
    if (base === 'launchctl') {
      if (args[0] === 'bootstrap') {
        onBootstrap?.();
        return {status: 0, stdout: '', stderr: ''};
      }
      if (args[0] === 'print') return {status: 1, stdout: '', stderr: 'Could not find service'};
      if (args[0] === 'bootout') {
        onStop?.();
        return {status: 0, stdout: '', stderr: ''};
      }
      return {status: 0, stdout: '', stderr: ''};
    }
    if (base === 'systemctl') return {status: 1, stdout: '', stderr: 'no systemd user manager'};
    if (base === 'certutil') return {status: 1, stdout: '', stderr: 'certutil unavailable'};
    return {status: 0, stdout: '', stderr: ''};
  };
  exec.calls = calls;
  return exec;
}

function supervisorEnv(home, root, settingsFile) {
  const env = {
    ...process.env,
    CURSOR_BRIDGE_HOME: home,
    CURSOR_BRIDGE_ROOT: root,
    CURSOR_BRIDGE_SETTINGS: settingsFile,
    SHELL,
    ZDOTDIR: '',
    GROK_HOME: ''
  };
  // macOS resolves the login keychain through HOME, so the engine's CA trust
  // check needs the real HOME; every bridge path is already steered by the
  // CURSOR_BRIDGE_* overrides plus the fixed rc-hook home.
  if (process.platform !== 'darwin') env.HOME = home;
  if (process.platform === 'win32') delete env.USERPROFILE;
  return env;
}

function launchStagedSupervisor({release, runtime, home, root, settingsFile}) {
  const child = spawnStaged(runtime, release, supervisorEnv(home, root, settingsFile));
  child.stderrTail = '';
  child.stderr.on('data', (chunk) => {
    child.stderrTail = (child.stderrTail + chunk).slice(-4000);
  });
  return child;
}

function spawnStaged(runtime, release, env) {
  return spawnChild(runtime, [path.join(release, 'bridge.js'), 'supervise'], {
    cwd: release,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function connectionFor(gatewayUrl, {models = [MODEL]} = {}) {
  return {
    enabled: true,
    gateway: gatewayUrl,
    key: API_KEY,
    model: models.length ? models[0].id : '',
    models
  };
}

function bridgeSettings(root, settings = {}) {
  writeBridgeSettings(root, {refreshSeconds: 5, ...settings});
}

async function sendTurn({backend, gatewayUrl, conversationId, runId, text}) {
  const hash = modelHash({gateway: gatewayUrl, modelId: MODEL.id, apiKey: API_KEY});
  return startRun({
    backend,
    modelId: hash,
    conversationId,
    runId,
    messageId: `${runId}-user`,
    text,
    timeoutMs: 25000
  });
}

// The engine hot-swaps the catalogue from effective.json on its 2 s poll, so
// `connected` can be published before the running engine has registered the
// new model hash. Poll the engine's own model table before the first Run so
// the client never races the reload (which would forward to Cursor upstream).
async function waitForModel(dbPath, hash, timeoutMs = 8000) {
  const sqlite = platform.current.sqlite3();
  if (!sqlite) {
    await sleep(2500);
    return 'timer';
  }
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const result = spawnRun(sqlite, ['-cmd', '.timeout 5000', '-json', dbPath, `SELECT model_hash FROM model_configs WHERE model_hash = '${hash}'`], {optional: true});
    try {
      const rows = JSON.parse(result.stdout || '[]');
      if (rows.length) return 'model_configs';
    } catch {
      /* busy */
    }
    await sleep(100);
  }
  throw new Error(`engine did not register model ${hash} within ${timeoutMs}ms`);
}

export default {
  id: 'install-journey',
  title: 'Install → first configuration → migrate → uninstall → reinstall journey (F1)',
  async run() {
    if (process.platform === 'win32') {
      return {status: 'skipped', error: 'install journey runs on Linux and macOS nightly runners only'};
    }
    const enginePackage = platform.enginePathFor(repoRoot);
    if (!fs.existsSync(enginePackage)) {
      return {status: 'skipped', error: `no engine binary at ${path.relative(repoRoot, enginePackage)}`};
    }
    // platform.pathsFor(home) honours XDG variables; clear them so every root
    // lives inside the temporary home on Linux too.
    const savedEnv = {
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      GROK_HOME: process.env.GROK_HOME,
      ZDOTDIR: process.env.ZDOTDIR
    };
    for (const key of Object.keys(savedEnv)) delete process.env[key];

    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-journey-'));
    const gateway = await createMockGateway({models: [MODEL]});
    for (const reply of ['journey first reply', 'journey migrated reply', 'journey reinstall reply']) {
      gateway.pushResponse(textReply(reply));
    }
    const shellEnvironment = {...process.env, SHELL};
    const domain = `gui/${process.getuid?.() ?? '0'}`;
    let supervisor = null;
    const samples = [];
    const untested = [...untestedCommon];
    const step = (name, detail) => samples.push({step: name, detail});

    try {
      const {manifest, integrity} = verifyPackageFiles(repoRoot);
      verifyEngine(repoRoot, enginePackage, undefined, integrity);
      step('package-verified', `plugin ${manifest.version}, engine ${integrity.engineVersion}`);

      // ---- machine A: fresh install -------------------------------------
      const homeA = path.join(base, 'machine-a');
      fs.mkdirSync(homeA, {recursive: true});
      const pA = installPaths(homeA);
      fs.mkdirSync(pA.root, {recursive: true, mode: 0o700});
      fs.mkdirSync(pA.target, {recursive: true});
      // Pre-existing user files that setup must preserve.
      const userRcA = shellConfigFor({home: homeA, environment: shellEnvironment});
      fs.writeFileSync(userRcA, '# user zshrc sentinel\nexport KEEP_ME=1\n');
      const entryA = path.join(homeA, '.local', 'bin', 'cursor-agent');
      const officialEntry = '#!/bin/sh\necho official-cursor-agent "$@"\n';
      fs.mkdirSync(path.dirname(entryA), {recursive: true});
      fs.writeFileSync(entryA, officialEntry, {mode: 0o755});
      const cursorSettingsA = path.join(homeA, 'Cursor', 'User', 'settings.json');
      const originalSettingsA = '{\n  "editor.fontSize": 16\n}\n';
      fs.mkdirSync(path.dirname(cursorSettingsA), {recursive: true});
      fs.writeFileSync(cursorSettingsA, originalSettingsA);
      // An outdated release must be pruned after the new one is activated.
      fs.mkdirSync(path.join(pA.target, 'releases', '0.0.1-old'), {recursive: true});

      let execA = fakeExec({engineBin: enginePackage, onBootstrap: () => {
        supervisor = launchStagedSupervisor({
          release: releaseA,
          runtime: path.join(releaseA, 'bin', platform.current.runtimeName()),
          home: homeA,
          root: pA.root,
          settingsFile: cursorSettingsA
        });
      }});
      if (process.platform === 'darwin') {
        // A fresh CA is not trusted in the real keychain without a password; the
        // nightly CA (seeded into the system keychain) is copied first so the
        // engine accepts the proxy.
        prepareEngineData({engineBin: enginePackage, dataDir: path.join(pA.root, 'data'), env: process.env});
      }
      initializeCertificate(enginePackage, pA, execA, {trust: true});
      const caPathA = path.join(pA.root, 'data/ca/ca.crt');
      const caA = fs.readFileSync(caPathA, 'utf8');
      assert(caA.includes('BEGIN CERTIFICATE'), 'initializeCertificate did not create ca.crt');
      bridgeSettings(pA.root);

      const releaseA = stage(repoRoot, pA, manifest.version, process.execPath, enginePackage);
      assert(fs.existsSync(path.join(releaseA, 'bridge.js')), 'staged release missing bridge.js');
      assert(fs.readFileSync(path.join(releaseA, 'package.json'), 'utf8').includes(manifest.version), 'staged package.json version drift');
      assert(fs.existsSync(path.join(releaseA, 'integrity.json')), 'staged release missing integrity.json');
      assert(fs.existsSync(path.join(releaseA, 'bin', platform.current.runtimeName())), 'staged release missing runtime');
      assert(fs.existsSync(path.join(releaseA, platform.engineRelativePathFor())), 'staged release missing engine');

      writeActivationJournal(pA, {version: manifest.version, previous: null});
      assert(fs.existsSync(path.join(pA.root, 'activation.json')), 'activation journal not written');
      const launchA = (release, runtime) => {
        supervisor = launchStagedSupervisor({release, runtime, home: homeA, root: pA.root, settingsFile: cursorSettingsA});
      };
      await activate(pA, releaseA, domain, execA, launchA);
      atomic(path.join(pA.root, 'installation.json'), JSON.stringify({version: manifest.version, release: releaseA, source: repoRoot, installed: new Date().toISOString()}, null, 2));
      clearActivationJournal(pA);
      assert(!fs.existsSync(path.join(pA.root, 'activation.json')), 'activation journal not cleared');
      pruneReleases(pA, releaseA);
      assert(!fs.existsSync(path.join(pA.target, 'releases', '0.0.1-old')), 'old release was not pruned');
      if (process.platform === 'darwin') {
        assert(fs.existsSync(pA.plist), 'launchd plist missing');
        const plist = fs.readFileSync(pA.plist, 'utf8');
        assert(plist.includes(path.join(releaseA, 'bridge.js')), 'plist does not point at the staged release');
        assert(plist.includes(path.join(pA.root, 'supervisor.log')), 'plist does not carry the root log paths');
      } else {
        const unit = fs.readFileSync(pA.systemdUnit, 'utf8');
        assert(unit.includes(path.join(releaseA, 'bridge.js')), 'systemd unit does not point at the staged release');
        assert(unit.includes(`CURSOR_BRIDGE_ROOT=${pA.root}`), 'systemd unit does not carry CURSOR_BRIDGE_ROOT');
      }
      step('install', `release ${path.basename(releaseA)} staged, service definition written, old release pruned`);

      // setup also installs the CLI wrapper, the shell hooks and the entry
      const wrapperA = installWrapper({root: pA.root, home: homeA, environment: shellEnvironment});
      assert(fs.existsSync(wrapperA.path), 'cursor-agent-bridge wrapper missing');
      const shellHookA = installShellHook({root: pA.root, home: homeA, environment: shellEnvironment});
      assert(shellHookA.installed, 'shell hook not installed');
      const envHookA = installEnvHook({root: pA.root, home: homeA, environment: shellEnvironment});
      assert(envHookA.installed, 'agents-window env hook not installed');
      const entryAInstalled = installEntry({root: pA.root, home: homeA, environment: shellEnvironment});
      assert(entryAInstalled.installed && entryAInstalled.backup, 'cursor-agent entry was not taken over');
      const rcAfterSetup = fs.readFileSync(userRcA, 'utf8');
      assert(rcAfterSetup.includes('# user zshrc sentinel') && rcAfterSetup.includes('export KEEP_ME=1'), 'setup lost pre-existing rc content');
      assert(rcAfterSetup.includes('cursor-bridge agents-window') && rcAfterSetup.includes('cursor-bridge >>>'), 'rc hooks missing after setup');
      step('setup-extras', 'wrapper + shell hooks + cursor-agent entry installed; user rc content preserved');

      // ---- first configuration: standby → models → real turn -----------
      const connectionFileA = path.join(pA.root, 'connection.json');
      fs.writeFileSync(connectionFileA, JSON.stringify(connectionFor(gateway.url, {models: []}), null, 2));
      const standby = await waitForStatus(pA.root, (status) => status.state === 'standby');
      assert(standby.models === 0 || standby.models === undefined, `standby carried models: ${JSON.stringify(standby)}`);
      step('first-config-standby', 'supervisor reaches standby without provider models');

      const connectionA = connectionFor(gateway.url);
      fs.writeFileSync(connectionFileA, JSON.stringify(connectionA, null, 2));
      const connectedA = await waitForStatus(pA.root, (status) => status.state === 'connected' && status.backend && status.models === 1);
      await waitForModel(path.join(pA.root, 'data/bridge.db'), modelHash({gateway: gateway.url, modelId: MODEL.id, apiKey: API_KEY}));
      const first = await sendTurn({
        backend: connectedA.backend,
        gatewayUrl: gateway.url,
        conversationId: 'journey-a',
        runId: 'journey-a-1',
        text: 'first message'
      });
      assert(first.text === 'journey first reply', `first turn text: ${JSON.stringify(first.text)}`);
      const appliedA = JSON.parse(fs.readFileSync(cursorSettingsA, 'utf8'));
      assert(appliedA['http.proxy'] === connectedA.proxy, 'proxy was not applied to the isolated Cursor settings');
      assert(fs.existsSync(path.join(pA.root, 'settings-journal.json')), 'proxy journal missing after connect');
      assert(fs.readFileSync(userRcA, 'utf8').includes('cursor-bridge agents-window'), 'agents-window hook missing after supervisor start');
      step('first-config-connected', `standby → connected, proxy applied, real turn replied on ${connectedA.backend}`);

      // ---- migrate to machine B ----------------------------------------
      await stopSupervisor(supervisor);
      supervisor = null;
      const restoredA = fs.readFileSync(cursorSettingsA, 'utf8');
      assert(restoredA === originalSettingsA, `disconnect did not restore Cursor settings: ${JSON.stringify(restoredA)}`);
      step('machine-a-stopped', 'graceful stop restored the original Cursor settings');

      const homeB = path.join(base, 'machine-b');
      fs.mkdirSync(homeB, {recursive: true});
      const pB = installPaths(homeB);
      fs.mkdirSync(path.dirname(pB.root), {recursive: true, mode: 0o700});
      fs.cpSync(pA.root, pB.root, {recursive: true});
      const userRcB = shellConfigFor({home: homeB, environment: shellEnvironment});
      fs.writeFileSync(userRcB, '# machine b sentinel\nexport KEEP_B=1\n');
      const entryB = path.join(homeB, '.local', 'bin', 'cursor-agent');
      fs.mkdirSync(path.dirname(entryB), {recursive: true});
      fs.writeFileSync(entryB, officialEntry, {mode: 0o755});
      const cursorSettingsB = path.join(homeB, 'Cursor', 'User', 'settings.json');
      const originalSettingsB = '{\n  "editor.fontSize": 17\n}\n';
      fs.mkdirSync(path.dirname(cursorSettingsB), {recursive: true});
      fs.writeFileSync(cursorSettingsB, originalSettingsB);

      let releaseB = null;
      let execB = fakeExec({engineBin: enginePackage, onBootstrap: () => {
        supervisor = launchStagedSupervisor({
          release: releaseB,
          runtime: path.join(releaseB, 'bin', platform.current.runtimeName()),
          home: homeB,
          root: pB.root,
          settingsFile: cursorSettingsB
        });
      }});
      initializeCertificate(enginePackage, pB, execB, {trust: true});
      const caB = fs.readFileSync(path.join(pB.root, 'data/ca/ca.crt'), 'utf8');
      assert(caB === caA, 'migration regenerated the CA instead of reusing it');
      releaseB = stage(repoRoot, pB, manifest.version, process.execPath, enginePackage);
      writeActivationJournal(pB, {version: manifest.version, previous: null});
      await activate(pB, releaseB, domain, execB, (release, runtime) => {
        supervisor = launchStagedSupervisor({release, runtime, home: homeB, root: pB.root, settingsFile: cursorSettingsB});
      });
      atomic(path.join(pB.root, 'installation.json'), JSON.stringify({version: manifest.version, release: releaseB, source: repoRoot, installed: new Date().toISOString()}, null, 2));
      clearActivationJournal(pB);
      pruneReleases(pB, releaseB);
      // setup extras on the new machine
      installWrapper({root: pB.root, home: homeB, environment: shellEnvironment});
      installShellHook({root: pB.root, home: homeB, environment: shellEnvironment});
      installEnvHook({root: pB.root, home: homeB, environment: shellEnvironment});
      installEntry({root: pB.root, home: homeB, environment: shellEnvironment});
      const connectedB = await waitForStatus(pB.root, (status) => status.state === 'connected' && status.backend && status.models === 1);
      const dbPathB = path.join(pB.root, 'data/bridge.db');
      await waitForModel(dbPathB, modelHash({gateway: gateway.url, modelId: MODEL.id, apiKey: API_KEY}));
      const migrated = await sendTurn({
        backend: connectedB.backend,
        gatewayUrl: gateway.url,
        conversationId: 'journey-b',
        runId: 'journey-b-1',
        text: 'migrated message'
      });
      assert(migrated.text === 'journey migrated reply', `migrated turn text: ${JSON.stringify(migrated.text)}`);
      assert(fs.existsSync(dbPathB), 'migrated database missing');
      const sqlite = platform.current.sqlite3();
      if (sqlite) {
        const rows = JSON.parse(
          spawnRun(sqlite, ['-cmd', '.timeout 10000', '-json', dbPathB, 'SELECT COUNT(*) AS runs FROM runs'], {optional: true}).stdout || '[]'
        );
        if (rows.length) {
          assert(Number(rows[0].runs) >= 2, `history was not migrated: ${JSON.stringify(rows)}`);
        } else {
          untested.push('sqlite3 CLI returned no rows when counting migrated runs.');
        }
      }
      assert(fs.readFileSync(path.join(pB.root, 'data/ca/ca.crt'), 'utf8') === caA, 'CA changed after the migrated engine started');
      step('migrate', 'config copied to a new home: CA reused, history kept, real turn replied');

      // ---- uninstall ----------------------------------------------------
      await stopSupervisor(supervisor);
      supervisor = null;
      await stopJob(pB, domain, execB);
      assert(fs.readFileSync(cursorSettingsB, 'utf8') === originalSettingsB, 'supervisor stop did not restore Cursor settings on B');
      removeAgentEnv(pB.root);
      if (platform.IS_DARWIN && pB.plist && fs.existsSync(pB.plist)) fs.unlinkSync(pB.plist);
      if (platform.IS_LINUX && pB.systemdUnit && fs.existsSync(pB.systemdUnit)) fs.unlinkSync(pB.systemdUnit);
      const wrapperRemoved = removeWrapper({root: pB.root, home: homeB, environment: shellEnvironment});
      assert(wrapperRemoved.removed, 'wrapper not removed');
      const shellHookRemoved = removeShellHook({home: homeB, environment: shellEnvironment});
      assert(shellHookRemoved.removed, 'shell hook not removed');
      const envHookRemoved = removeEnvHook({home: homeB, environment: shellEnvironment});
      assert(envHookRemoved.removed, 'agents-window hook not removed');
      const entryRemoved = removeEntry({home: homeB, environment: shellEnvironment});
      assert(entryRemoved.removed, 'cursor-agent entry not restored');
      assert(fs.readFileSync(entryB, 'utf8') === officialEntry, 'official cursor-agent entry was not restored byte-for-byte');
      removeGrokConfig({home: homeB});
      removeOrca({home: homeB, root: pB.root, running: false});
      removeAgentsWindowLocalLoopFix({home: homeB, environment: shellEnvironment});
      const rcAfterUninstall = fs.readFileSync(userRcB, 'utf8');
      assert(rcAfterUninstall.includes('# machine b sentinel') && rcAfterUninstall.includes('export KEEP_B=1'), 'uninstall lost user rc content');
      assert(!rcAfterUninstall.includes('cursor-bridge'), `bridge rc blocks survived uninstall: ${JSON.stringify(rcAfterUninstall)}`);
      assert(!fs.existsSync(path.join(pB.root, 'agent-env')), 'agent-env survived uninstall');
      assert(fs.existsSync(path.join(pB.root, 'data/ca/ca.crt')), 'uninstall removed the certificate');
      assert(fs.existsSync(dbPathB), 'uninstall removed the database');
      assert(fs.existsSync(path.join(pB.root, 'installation.json')), 'uninstall dropped the recovery record');
      if (platform.IS_DARWIN) assert(!fs.existsSync(pB.plist), 'uninstall left the launchd plist');
      if (platform.IS_LINUX) assert(!fs.existsSync(pB.systemdUnit), 'uninstall left the systemd unit');
      step('uninstall', 'service definition removed, rc/wrapper/entry restored, CA + data kept');

      // ---- reinstall ----------------------------------------------------
      const execB2 = fakeExec({engineBin: enginePackage, onBootstrap: () => {
        supervisor = launchStagedSupervisor({
          release: releaseB,
          runtime: path.join(releaseB, 'bin', platform.current.runtimeName()),
          home: homeB,
          root: pB.root,
          settingsFile: cursorSettingsB
        });
      }});
      initializeCertificate(enginePackage, pB, execB2, {trust: true});
      assert(fs.readFileSync(path.join(pB.root, 'data/ca/ca.crt'), 'utf8') === caA, 'reinstall regenerated the CA');
      const releaseB2 = stage(repoRoot, pB, manifest.version, process.execPath, enginePackage);
      assert(releaseB2 === releaseB, 'reinstall restaged instead of reusing the identical release');
      writeActivationJournal(pB, {version: manifest.version, previous: null});
      await activate(pB, releaseB2, domain, execB2, (release, runtime) => {
        supervisor = launchStagedSupervisor({release, runtime, home: homeB, root: pB.root, settingsFile: cursorSettingsB});
      });
      atomic(path.join(pB.root, 'installation.json'), JSON.stringify({version: manifest.version, release: releaseB2, source: repoRoot, installed: new Date().toISOString()}, null, 2));
      clearActivationJournal(pB);
      installWrapper({root: pB.root, home: homeB, environment: shellEnvironment});
      installShellHook({root: pB.root, home: homeB, environment: shellEnvironment});
      installEnvHook({root: pB.root, home: homeB, environment: shellEnvironment});
      installEntry({root: pB.root, home: homeB, environment: shellEnvironment});
      const connectedB2 = await waitForStatus(pB.root, (status) => status.state === 'connected' && status.backend && status.models === 1);
      await waitForModel(dbPathB, modelHash({gateway: gateway.url, modelId: MODEL.id, apiKey: API_KEY}));
      const reinstalled = await sendTurn({
        backend: connectedB2.backend,
        gatewayUrl: gateway.url,
        conversationId: 'journey-b',
        runId: 'journey-b-2',
        text: 'reinstalled message'
      });
      assert(reinstalled.text === 'journey reinstall reply', `reinstall turn text: ${JSON.stringify(reinstalled.text)}`);
      if (sqlite) {
        const rows = JSON.parse(
          spawnRun(sqlite, ['-cmd', '.timeout 10000', '-json', dbPathB, 'SELECT COUNT(*) AS runs FROM runs'], {optional: true}).stdout || '[]'
        );
        if (rows.length) assert(Number(rows[0].runs) >= 3, `reinstall lost history: ${JSON.stringify(rows)}`);
      }
      assert(fs.readFileSync(userRcB, 'utf8').includes('cursor-bridge agents-window'), 'reinstall did not restore the agents-window hook');
      step('reinstall', 'release reused, CA/history preserved, connected and replied again');

      return {status: 'pass', samples, untested};
    } finally {
      await stopSupervisor(supervisor).catch(() => {});
      await gateway.close().catch(() => {});
      cleanupDir(base);
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }
};
