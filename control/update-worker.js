// Runs one installer action outside the control host. Magpie replaces its
// plugin host when the environment changes, which used to kill a one-click
// upgrade (and the console's 180-second capture killed slow engine downloads)
// in the middle of activation. The worker is spawned detached with its output
// on disk, so the installer survives and the console can poll the result.
//
// BRIDGE_WORKER_TIMEOUT_MS optionally bounds the total runtime; the child runs
// in its own process group so a timeout also stops the curl subprocess instead
// of leaving an orphan that keeps writing temp files.
import fs from 'node:fs';
import {spawn, spawnSync} from 'node:child_process';

const [command, argsJson, logFile, exitFile] = process.argv.slice(2);
const timeoutMs = Number(process.env.BRIDGE_WORKER_TIMEOUT_MS) || 0;
let fd = -1;
let child = null;
let finished = false;
let timedOut = false;

function writeLog(text) {
  try { if (fd >= 0) fs.writeSync(fd, text); } catch { /* best effort */ }
}

function killTree(signal) {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {windowsHide: true});
    else process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

const finish = (code) => {
  if (finished) return;
  finished = true;
  try { fs.writeFileSync(exitFile, String(code ?? -1)); } catch { /* best effort */ }
  try { fs.closeSync(fd); } catch { /* already closed */ }
  process.exit(0);
};
try {
  const args = JSON.parse(argsJson);
  fd = fs.openSync(logFile, 'a', 0o600);
  child = spawn(command, args, {
    stdio: ['ignore', fd, fd],
    windowsHide: true,
    detached: process.platform !== 'win32',
    env: {...process.env, TERM: 'dumb'}
  });
  let timer = null;
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      writeLog(`\n[安装器] 超过总时限（${Math.round(timeoutMs / 60000)} 分钟），已终止\n`);
      killTree('SIGTERM');
      const escalate = setTimeout(() => { killTree('SIGKILL'); finish(124); }, 5000);
      escalate.unref?.();
    }, timeoutMs);
    timer.unref?.();
  }
  child.once('error', (error) => {
    if (timer) clearTimeout(timer);
    writeLog(`[update] 无法启动安装器：${error.message}\n`);
    finish(-1);
  });
  child.once('close', (code) => {
    if (timer) clearTimeout(timer);
    finish(timedOut ? 124 : code);
  });
} catch (error) {
  writeLog(`[update] ${error.message}\n`);
  finish(-1);
}
