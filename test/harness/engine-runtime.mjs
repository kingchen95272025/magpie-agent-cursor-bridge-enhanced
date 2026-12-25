import {spawn, spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Locates and launches the real headless engine binary inside an isolated data
// directory for the nightly cross-layer scenarios (issue #62 batch 3).
//
// Resolution order: `CURSOR_BRIDGE_ENGINE_BIN`, the newest installed release
// under `<share>/releases`, then a local engine build cache. Returns null when
// no binary is available so callers can mark the scenario skipped with a
// reason instead of failing the run.

export function resolveEngineBinary({env = process.env, home = os.homedir()} = {}) {
  if (env.CURSOR_BRIDGE_ENGINE_BIN && fs.existsSync(env.CURSOR_BRIDGE_ENGINE_BIN)) {
    return env.CURSOR_BRIDGE_ENGINE_BIN;
  }
  const candidates = [];
  const share = env.XDG_DATA_HOME
    ? path.join(env.XDG_DATA_HOME, 'magpie-cursor-bridge')
    : path.join(home, '.local/share/magpie-cursor-bridge');
  const releases = path.join(share, 'releases');
  try {
    for (const entry of fs.readdirSync(releases)) {
      const binary = path.join(releases, entry, 'bin', 'cursor-magpie-bridge');
      if (fs.existsSync(binary)) {
        candidates.push({binary, mtime: fs.statSync(binary).mtimeMs});
      }
    }
  } catch {
    /* no installed releases */
  }
  const cache = path.join(home, '.cache/cursor-bridge-engine/target');
  const names = process.platform === 'win32' ? ['cursor-magpie-bridge.exe'] : ['cursor-magpie-bridge'];
  for (const relative of ['darwin-arm64/release', 'darwin-x64/x86_64-apple-darwin/release', 'release']) {
    for (const name of names) {
      const binary = path.join(cache, relative, name);
      if (fs.existsSync(binary)) {
        candidates.push({binary, mtime: fs.statSync(binary).mtimeMs});
      }
    }
  }
  candidates.sort((left, right) => right.mtime - left.mtime);
  return candidates[0]?.binary ?? null;
}

export function writeConnection(file, connection) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify(connection, null, 2) + '\n');
}

export function initCa(engineBin, dataDir, {timeoutMs = 15000, env = process.env} = {}) {
  const result = spawnSync(engineBin, ['--init-ca'], {
    env: {...env, CURSOR_BYOK_DATA_DIR: dataDir},
    encoding: 'utf8',
    timeout: timeoutMs
  });
  if (result.status !== 0) {
    throw new Error(
      `engine --init-ca failed (status ${result.status}): ${result.stderr || result.stdout || result.error?.message || ''}`
    );
  }
  return result.stdout;
}

/**
 * Prepares `<dataDir>/ca/` so the engine accepts a proxy listener:
 * - `CURSOR_BRIDGE_NIGHTLY_CA_DIR` (pre-seeded, trusted in CI) takes precedence;
 * - on macOS a locally installed bridge CA (trusted in the login keychain) is
 *   reused so local runs need no root;
 * - otherwise a fresh CA is generated with `--init-ca`;
 * - on Linux the per-data-dir `ca/trusted.json` marker marks the certificate
 *   installed without touching the system trust store.
 */
export function prepareEngineData({engineBin, dataDir, env = process.env, home = os.homedir()}) {
  const caDir = path.join(dataDir, 'ca');
  fs.mkdirSync(caDir, {recursive: true});
  const certDest = path.join(caDir, 'ca.crt');
  const keyDest = path.join(caDir, 'ca.key');
  const seeded = env.CURSOR_BRIDGE_NIGHTLY_CA_DIR;
  const localCa = path.join(home, '.config/magpie-cursor-bridge/data/ca');
  let source = null;
  if (seeded && fs.existsSync(path.join(seeded, 'ca/ca.crt'))) {
    source = path.join(seeded, 'ca');
  } else if (process.platform === 'darwin' && fs.existsSync(path.join(localCa, 'ca.crt'))) {
    source = localCa;
  }
  if (source) {
    fs.copyFileSync(path.join(source, 'ca.crt'), certDest);
    fs.copyFileSync(path.join(source, 'ca.key'), keyDest);
    try {
      fs.chmodSync(keyDest, 0o600);
    } catch {
      /* best effort on non-POSIX */
    }
  } else {
    initCa(engineBin, dataDir, {env});
  }
  if (process.platform === 'linux') {
    const cert = fs.readFileSync(certDest, 'utf8');
    const sha256 = crypto.createHash('sha256').update(cert.trim(), 'utf8').digest('hex');
    fs.writeFileSync(path.join(caDir, 'trusted.json'), JSON.stringify({sha256}) + '\n');
  }
  return certDest;
}

/**
 * Starts the real engine with `connectionFile`. Resolves on the `ready` JSON
 * line (`{event, proxy, backend, models, mode}`) and keeps a bounded stderr
 * tail for failure reports.
 */
export function startEngine({
  engineBin,
  connectionFile,
  dataDir,
  env = {},
  timeoutMs = 20000,
  log = () => {}
}) {
  const child = spawn(engineBin, [connectionFile], {
    env: {
      ...process.env,
      ...env,
      CURSOR_BYOK_DATA_DIR: dataDir,
      CURSOR_BRIDGE_LOG_FILTER: env.CURSOR_BRIDGE_LOG_FILTER || 'cursor_server=info'
    },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let stdoutBuffer = '';
  let stderrTail = '';
  let exited = false;
  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exited = true;
      resolve({code, signal});
    });
  });
  const readyPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`engine did not emit ready within ${timeoutMs}ms; stderr tail:\n${stderrTail.slice(-2000)}`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      let index;
      while ((index = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, index).trim();
        stdoutBuffer = stdoutBuffer.slice(index + 1);
        if (!line) continue;
        log(line);
        try {
          const event = JSON.parse(line);
          if (event.event === 'ready') {
            clearTimeout(timer);
            resolve(event);
            return;
          }
        } catch {
          /* non-JSON stdout line */
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-16000);
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`engine exited before ready (code=${code} signal=${signal}); stderr tail:\n${stderrTail.slice(-2000)}`));
    });
  });
  // Keep the promise rejection observed when the caller stops the engine
  // before ready is awaited.
  readyPromise.catch(() => {});
  const stop = async (signal = 'SIGTERM', graceMs = 5000) => {
    if (exited) return exitPromise;
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
    const waitExit = Promise.race([
      exitPromise,
      new Promise((resolve) => setTimeout(() => resolve(null), graceMs))
    ]);
    const result = await waitExit;
    if (result === null && !exited) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      return exitPromise;
    }
    return result;
  };
  return {
    child,
    ready: readyPromise,
    exited: () => exited,
    exit: exitPromise,
    stderr: () => stderrTail,
    stop
  };
}
