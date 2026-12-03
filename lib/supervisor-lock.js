import fs from 'node:fs';
import path from 'node:path';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// An owner writes its pid immediately after mkdir. A missing or unreadable pid
// inside a brand-new lock is usually that initialization gap (or a torn write),
// not a crash, so wait out the grace window before declaring it stale.
async function readOwner(pidFile, {now, wait, initGraceMs, retryDelayMs}) {
  const started = now();
  for (;;) {
    const owner = ownerOf(pidFile);
    if (owner !== null) return owner;
    try {
      // The directory disappeared while we looked: the owner released it, so
      // there is nothing left to wait for; otherwise it may still be between
      // mkdir and its pid write.
      if (!fs.existsSync(path.dirname(pidFile))) return null;
    } catch { /* the next read decides */ }
    if (now() - started >= initGraceMs) return null;
    await wait(retryDelayMs);
  }
}

function ownerOf(pidFile) {
  try {
    const value = fs.readFileSync(pidFile, 'utf8').trim();
    const owner = Number(value);
    return value && Number.isInteger(owner) && owner > 0 ? owner : null;
  } catch { return null; }
}

// dev:ino identifies the directory itself, not just the path. A reclaimer that
// raced our mkdir replaces the dirent; comparing identity catches the swap even
// when the rival's pid file is written before we get to our own write.
function identity(file) {
  try {
    const info = fs.statSync(file);
    return `${info.dev}:${info.ino}`;
  } catch { return ''; }
}

// The lock is a directory holding the owner's pid: mkdir is atomic, and the
// console and installer already read supervisor.lock/pid, so the layout stays.
// A confirmed dead owner is moved aside with rename, which is atomic too: only
// the contender that wins the rename may delete it, so two reclaimers cannot
// remove each other's freshly created lock.
export async function acquireSupervisorLock(lock, {
  pid = process.pid,
  isLive = () => false,
  wait = sleep,
  now = () => Date.now(),
  initGraceMs = 2000,
  retryDelayMs = 100,
  attempts = 5
} = {}) {
  const pidFile = path.join(lock, 'pid');
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      fs.mkdirSync(lock);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const owner = await readOwner(pidFile, {now, wait, initGraceMs, retryDelayMs});
      if (owner !== null) {
        const live = isLive(owner);
        // A live owner (or one that became readable while we waited) wins.
        if (live === true) throw new Error('bridge supervisor already running');
        // The process exists but its command line could not be inspected
        // (transient ps/PowerShell failure). Reclaiming here could start a
        // second supervisor, so fail the start instead.
        if (live === 'unknown') {
          throw new Error(`bridge supervisor lock owner (pid ${owner}) cannot be verified; refusing to reclaim it`);
        }
      }
      const stale = `${lock}.stale-${pid}-${now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      try {
        fs.renameSync(lock, stale);
      } catch (renameError) {
        if (renameError.code === 'ENOENT') continue; // a rival claimed it first
        throw renameError;
      }
      // The path may have been replaced between the liveness check and the
      // rename (a fresh owner finished its initialization). Reclaim only the
      // exact lock that was inspected; put a newer one back untouched.
      if (ownerOf(path.join(stale, 'pid')) !== owner) {
        try { fs.renameSync(stale, lock); } catch { /* a newer lock is already in place */ }
        throw new Error('bridge supervisor already running');
      }
      try { fs.rmSync(stale, {recursive: true, force: true}); } catch { /* best effort */ }
      continue;
    }
    // mkdir is the claim, but a reclaimer that declared the old lock dead may
    // still replace this directory during its initialization grace. Record the
    // identity immediately after mkdir and check it again before the pid write,
    // so a late write cannot land in a rival's fresh lock.
    const claimed = identity(lock);
    if (!claimed) continue;
    if (identity(lock) !== claimed) continue;
    try {
      // wx refuses to overwrite a pid a rival may have written meanwhile.
      fs.writeFileSync(pidFile, String(pid), {flag: 'wx'});
      if (identity(lock) !== claimed || fs.readFileSync(pidFile, 'utf8').trim() !== String(pid)) {
        throw new Error('bridge supervisor lock was reclaimed during initialization');
      }
    } catch (error) {
      // Never remove the directory here: it may belong to a rival now.
      throw error;
    }
    return {release: () => releaseSupervisorLock(lock, pid)};
  }
  // A rival reclaimed the stale lock first; the atomic mkdir decides the owner.
  throw new Error('bridge supervisor already running');
}

// Only the owner may remove the lock: a stale lock may have been reclaimed by
// a newer supervisor while this one was shutting down.
export function releaseSupervisorLock(lock, pid = process.pid) {
  try {
    if (fs.readFileSync(path.join(lock, 'pid'), 'utf8').trim() !== String(pid)) return false;
  } catch { return false; }
  fs.rmSync(lock, {recursive: true, force: true});
  return true;
}
