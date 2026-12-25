// Repairs a grok-agents daemon that started without the bridge proxy.
//
// Grok Build (Cursor) spawns its Agents Window daemon through launchd with an
// environment file built from the app's own environment. After an in-app
// restart/update that environment can lack HTTPS_PROXY / NODE_USE_ENV_PROXY /
// NODE_EXTRA_CA_CERTS, so the daemon talks to api2.cursor.sh directly and every
// BYOK model fails with "AI Model Not Found" (issue #64 follow-up). The proxy
// variables cannot be injected into a running daemon, so the only reliable fix
// is a fresh Grok Build launch with the bridge environment — done here only
// while the engine reports no active run, so a turn in flight is never cut.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import platform from './platform.js';
import {agentsWindowStatus} from './cursor-agent.js';

const LOOPBACK_NO_PROXY = '127.0.0.1,localhost,::1';
const CURSOR_DARWIN_PATTERN = 'Cursor.app/Contents/MacOS/Cursor';

// Variables the daemon (Node) reads from its process environment. The same
// names the shell hook exports through agent-env.
export function cursorProxyEnv({proxy, caPath = null} = {}) {
  if (!proxy) return {};
  const env = {
    HTTPS_PROXY: proxy,
    https_proxy: proxy,
    NODE_USE_ENV_PROXY: '1'
  };
  if (caPath) env.NODE_EXTRA_CA_CERTS = caPath;
  env.NO_PROXY = LOOPBACK_NO_PROXY;
  env.no_proxy = LOOPBACK_NO_PROXY;
  return env;
}

// Number of generations the engine currently owns, or null when that cannot
// be determined. Unknown activity is treated as busy: restarting the client
// then could cut a running turn.
export async function fetchActiveRuns(backend, {timeoutMs = 4000} = {}) {
  if (!backend) return null;
  try {
    const url = `${String(backend).replace(/\/$/, '')}/__byok-api__/runs`;
    const response = await fetch(url, {signal: AbortSignal.timeout(timeoutMs)});
    if (!response.ok) return null;
    const body = await response.json();
    const active = Number(body?.active);
    return Number.isInteger(active) && active >= 0 ? active : null;
  } catch {
    return null;
  }
}

function cursorAppRunning() {
  const result = spawnSync('pgrep', ['-f', CURSOR_DARWIN_PATTERN], {encoding: 'utf8', timeout: 5000, windowsHide: true});
  return result.status === 0 && String(result.stdout || '').trim().length > 0;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Graceful quit only: a forced kill could discard work the user still has in
// the editor, so an app that ignores the quit request is left untouched.
export async function quitCursorGracefully({
  home = os.homedir(),
  environment = process.env,
  plat = platform.platform,
  isRunning = cursorAppRunning,
  timeoutMs = 12000
} = {}) {
  if (!isRunning()) return {ok: true, wasRunning: false};
  const graceful = platform.cursorQuitFor({plat, environment});
  if (!graceful) return {ok: false, wasRunning: true, error: 'no quit command for this platform'};
  try {
    spawnSync(graceful.command, graceful.args, {encoding: 'utf8', timeout: 8000, windowsHide: true});
  } catch { /* the exit poll decides */ }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(300);
    if (!isRunning()) return {ok: true, wasRunning: true};
  }
  return {ok: false, wasRunning: true, error: 'Grok Build did not quit within the timeout'};
}

// Relaunches on macOS with the bridge variables in the app's own environment:
// `open --env` passes them to the launched app (macOS 13+), so the daemon's
// launchd environment file inherits them. Falls back to spawning the bundle
// executable with the same environment when `open` rejects the flag.
export function launchCursorWithEnv({
  home = os.homedir(),
  environment = process.env,
  plat = platform.platform,
  env = {}
} = {}) {
  const appPath = platform.cursorDirFor(home, plat, environment);
  if (!appPath || !fs.existsSync(appPath)) {
    return {ok: false, error: `Grok Build app not found at ${appPath || 'unknown path'}`};
  }
  const pairs = Object.entries(env).map(([key, value]) => `${key}=${value}`);
  const opener = platform.findExecutable(['/usr/bin/open', 'open'], {plat, environment});
  if (opener) {
    const result = spawnSync(opener, ['-na', appPath, ...pairs.flatMap((pair) => ['--env', pair])], {encoding: 'utf8', timeout: 8000, windowsHide: true});
    if (result.status === 0) return {ok: true, via: 'open', appPath};
  }
  const executable = path.join(appPath, 'Contents', 'MacOS', path.basename(appPath, '.app'));
  if (!fs.existsSync(executable)) {
    return {ok: false, error: `Grok Build executable not found at ${executable}`};
  }
  try {
    const child = spawn(executable, [], {detached: true, stdio: 'ignore', env: {...process.env, ...env}});
    child.unref();
    return {ok: true, via: 'spawn', appPath};
  } catch (error) {
    return {ok: false, error: String(error?.message || error)};
  }
}

export async function restartGrokBuildWithEnv({
  proxy,
  caPath = null,
  home = os.homedir(),
  environment = process.env,
  plat = platform.platform,
  isRunning = cursorAppRunning
} = {}) {
  const quit = await quitCursorGracefully({home, environment, plat, isRunning});
  if (!quit.ok) return {ok: false, error: quit.error, stage: 'quit'};
  const launched = launchCursorWithEnv({home, environment, plat, env: cursorProxyEnv({proxy, caPath})});
  if (!launched.ok) return {ok: false, error: launched.error, stage: 'launch'};
  return {ok: true, wasRunning: quit.wasRunning, via: launched.via};
}

// Periodic reconcile callback for the supervisor loop. Returns a tick() that
// resolves to a small outcome object for tests/logs and never throws.
//
//   graceMs       how long proxy-missing must persist before acting (a daemon
//                 that is still starting has no sockets yet)
//   checkMs       minimum spacing between status probes (the supervisor loop
//                 runs every two seconds; probes spawn pgrep/ps/lsof)
//   cooldownMs    minimum spacing between restart attempts
export function createAgentsWindowProxyRepair({
  root,
  home = os.homedir(),
  environment = process.env,
  plat = platform.platform,
  log = () => {},
  warn = () => {},
  now = () => Date.now(),
  status = null,
  activeRuns = fetchActiveRuns,
  restart = restartGrokBuildWithEnv,
  isRunning = cursorAppRunning,
  graceMs = 10_000,
  checkMs = 15_000,
  cooldownMs = 10 * 60_000
} = {}) {
  let lastCheckAt = null;
  let firstMissingAt = null;
  let lastAttemptAt = null;
  let busyLogged = false;
  let checking = false;
  let awaitingConfirmation = false;
  const caPath = root ? path.join(root, 'data', 'ca', 'ca.crt') : null;

  async function tick({proxy = null, backend = null} = {}) {
    // Only macOS launches the daemon through an environment file we can
    // rebuild by relaunching the app; other platforms keep their own flow.
    if (plat !== 'darwin') return {skipped: 'platform'};
    if (!proxy) return {skipped: 'no-proxy'};
    if (checking) return {skipped: 'busy-check'};
    const time = now();
    if (lastCheckAt !== null && time - lastCheckAt < checkMs) return {skipped: 'throttled'};
    lastCheckAt = time;
    checking = true;
    try {
      const probe = status
        ? status(proxy)
        : agentsWindowStatus({root, home, plat, environment, proxy});
      if (probe?.health !== 'proxy-missing') {
        if (awaitingConfirmation || firstMissingAt !== null) log('Agents Window daemon proxy environment recovered');
        awaitingConfirmation = false;
        firstMissingAt = null;
        busyLogged = false;
        return {health: probe?.health || 'unknown'};
      }
      // The cooldown only blocks another relaunch attempt; the health probe
      // above keeps running so a repaired daemon is confirmed (and logged)
      // without waiting out the whole cooldown.
      if (lastAttemptAt !== null && time - lastAttemptAt < cooldownMs) {
        return {health: probe.health, cooldown: true};
      }
      if (firstMissingAt === null) firstMissingAt = time;
      if (time - firstMissingAt < graceMs) return {health: probe.health, grace: true};
      const active = backend ? await activeRuns(backend) : null;
      if (active === null) return {health: probe.health, active: null};
      if (active > 0) {
        if (!busyLogged) {
          log(`grok-agents is not using the bridge proxy but ${active} run(s) are active; repairing once idle`);
          busyLogged = true;
        }
        return {health: probe.health, active, waiting: true};
      }
      firstMissingAt = null;
      busyLogged = false;
      lastAttemptAt = time;
      awaitingConfirmation = true;
      const result = await restart({proxy, caPath, home, environment, plat, isRunning});
      if (result?.ok) log(`grok-agents had no bridge proxy; restarted Grok Build with the bridge environment (${result.via || 'relaunch'})`);
      else warn(`grok-agents proxy repair failed${result?.stage ? ` at ${result.stage}` : ''}: ${result?.error || 'unknown error'}`);
      return {health: probe.health, active: 0, repaired: Boolean(result?.ok), error: result?.error};
    } catch (error) {
      warn(`grok-agents proxy repair check failed: ${error?.message || error}`);
      return {error: String(error?.message || error)};
    } finally {
      checking = false;
    }
  }

  return {tick};
}
