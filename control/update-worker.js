// Runs one installer action outside the control host. Magpie replaces its
// plugin host when the environment changes, which used to kill a one-click
// upgrade in the middle of activation. The worker is spawned detached with its
// output on disk, so the installer survives and the console can poll the result.
import fs from 'node:fs';
import {spawn} from 'node:child_process';

const [command, argsJson, logFile, exitFile] = process.argv.slice(2);
const finish = (code) => {
  try { fs.writeFileSync(exitFile, String(code ?? -1)); } catch { /* best effort */ }
  try { fs.closeSync(fd); } catch { /* already closed */ }
  process.exit(0);
};
let fd = -1;
try {
  const args = JSON.parse(argsJson);
  fd = fs.openSync(logFile, 'a', 0o600);
  const child = spawn(command, args, {
    stdio: ['ignore', fd, fd],
    windowsHide: true,
    env: {...process.env, TERM: 'dumb'}
  });
  child.once('error', (error) => {
    try { fs.writeSync(fd, `[update] 无法启动安装器：${error.message}\n`); } catch { /* best effort */ }
    finish(-1);
  });
  child.once('close', (code) => finish(code));
} catch (error) {
  try { fs.writeSync(fd, `[update] ${error.message}\n`); } catch { /* best effort */ }
  finish(-1);
}
