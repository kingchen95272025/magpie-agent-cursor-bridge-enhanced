import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Capacity budgets for the bridge runtime (issue #62 batch 4, E3/E8).
// Logs, diagnostics exports and protocol temp dumps grow without bound unless
// something trims them. Every helper is synchronous, best effort and never
// throws for a missing or locked file: capacity cleanup must not take the
// supervisor or the retention worker down.

export const MB = 1024 * 1024;
export const DEFAULT_LOGS_MAX_MB = 4;
export const DEFAULT_DIAGNOSTICS_KEEP = 20;
export const DEFAULT_DIAGNOSTICS_MAX_MB = 50;
export const DEFAULT_DATABASE_SOFT_LIMIT_MB = 4096;
export const DEFAULT_TEMP_DUMPS_MAX_FILES = 20;
export const DEFAULT_TEMP_DUMPS_MAX_BYTES = 32 * MB;
export const DEFAULT_TEMP_DUMPS_MAX_AGE_DAYS = 7;

function listFiles(directory, pattern) {
  let names;
  try {
    names = fs.readdirSync(directory);
  } catch {
    return [];
  }
  const entries = [];
  for (const name of names) {
    if (!pattern.test(name)) continue;
    const full = path.join(directory, name);
    try {
      const info = fs.statSync(full);
      if (info.isFile()) entries.push({name, path: full, size: info.size, mtimeMs: info.mtimeMs});
    } catch {
      /* raced with another pruner */
    }
  }
  return entries;
}

/**
 * Copy-truncates one log file to `limitBytes`: the newest bytes go to
 * `<file>.1` and the original inode is truncated in place, so an already open
 * append descriptor (launchd/systemd or the execution child) keeps writing to
 * the same file instead of a rotated inode.
 */
export function trimLogFile(file, limitBytes) {
  const limit = Number(limitBytes);
  if (!Number.isFinite(limit) || limit <= 0) return {trimmed: false, beforeBytes: 0, keptBytes: 0};
  let info;
  try {
    info = fs.statSync(file);
  } catch {
    return {trimmed: false, beforeBytes: 0, keptBytes: 0};
  }
  if (!info.isFile() || info.size <= limit) {
    return {trimmed: false, beforeBytes: info.isFile() ? info.size : 0, keptBytes: info.isFile() ? info.size : 0};
  }
  const before = info.size;
  const buffer = Buffer.alloc(limit);
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    fs.readSync(fd, buffer, 0, limit, before - limit);
  } catch {
    return {trimmed: false, beforeBytes: before, keptBytes: before};
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
  // Starting mid-line would show a partial record; drop everything before the
  // first newline just like the diagnostics tail reader does.
  let tail = buffer;
  const newline = tail.indexOf(0x0a);
  if (newline >= 0 && before - limit > 0) tail = tail.subarray(newline + 1);
  try {
    fs.writeFileSync(`${file}.1`, tail, {mode: 0o600});
  } catch {
    /* rotation copy is best effort */
  }
  try {
    fs.truncateSync(file, 0);
  } catch {
    return {trimmed: false, beforeBytes: before, keptBytes: before};
  }
  return {trimmed: true, beforeBytes: before, keptBytes: tail.length, rotated: `${file}.1`};
}

/**
 * Keeps the newest diagnostics exports within count and byte budgets. The
 * newest file is always kept even when it alone exceeds maxBytes.
 */
export function pruneDiagnostics(directory, {keep = DEFAULT_DIAGNOSTICS_KEEP, maxBytes = DEFAULT_DIAGNOSTICS_MAX_MB * MB} = {}) {
  const limitCount = Math.max(1, Number(keep) || DEFAULT_DIAGNOSTICS_KEEP);
  const limitBytes = Math.max(0, Number(maxBytes) || 0);
  const files = listFiles(directory, /^(diagnostics|run)-.*\.json$/).sort(
    (left, right) => right.mtimeMs - left.mtimeMs || right.name.localeCompare(left.name)
  );
  let kept = 0;
  let keptBytes = 0;
  let deleted = 0;
  let freedBytes = 0;
  const removed = [];
  for (const entry of files) {
    const overCount = kept >= limitCount;
    const overBytes = limitBytes > 0 && kept > 0 && keptBytes + entry.size > limitBytes;
    if (overCount || overBytes) {
      try {
        fs.unlinkSync(entry.path);
        deleted += 1;
        freedBytes += entry.size;
        removed.push(entry.name);
      } catch {
        /* in use or already gone */
      }
      continue;
    }
    kept += 1;
    keptBytes += entry.size;
  }
  return {deleted, freedBytes, kept, keptBytes, removed};
}

/** Bounds `$TMPDIR/bidi-dump-*.bin` by age, count and total bytes. */
export function pruneTempDumps({
  tmpDir = os.tmpdir(),
  maxFiles = DEFAULT_TEMP_DUMPS_MAX_FILES,
  maxBytes = DEFAULT_TEMP_DUMPS_MAX_BYTES,
  maxAgeDays = DEFAULT_TEMP_DUMPS_MAX_AGE_DAYS,
  now = Date.now()
} = {}) {
  const limitFiles = Math.max(1, Number(maxFiles) || DEFAULT_TEMP_DUMPS_MAX_FILES);
  const limitBytes = Math.max(0, Number(maxBytes) || 0);
  const ageDays = Number(maxAgeDays);
  const ageCutoff = Number.isFinite(ageDays) && ageDays > 0 ? now - ageDays * 86400000 : null;
  const files = listFiles(tmpDir, /^bidi-dump-.*\.bin$/).sort(
    (left, right) => right.mtimeMs - left.mtimeMs || right.name.localeCompare(left.name)
  );
  let kept = 0;
  let keptBytes = 0;
  let deleted = 0;
  let freedBytes = 0;
  const removed = [];
  for (const entry of files) {
    const tooOld = ageCutoff !== null && entry.mtimeMs < ageCutoff;
    const overCount = kept >= limitFiles;
    const overBytes = limitBytes > 0 && kept > 0 && keptBytes + entry.size > limitBytes;
    if (tooOld || overCount || overBytes) {
      try {
        fs.unlinkSync(entry.path);
        deleted += 1;
        freedBytes += entry.size;
        removed.push(entry.name);
      } catch {
        /* already gone */
      }
      continue;
    }
    kept += 1;
    keptBytes += entry.size;
  }
  return {deleted, freedBytes, kept, keptBytes, removed};
}

/**
 * Runs all file-level capacity budgets for one bridge root and returns a
 * summary suitable for `retention.json`.
 */
export function pruneCapacity({root, settings = {}, tmpDir = os.tmpdir(), now = Date.now} = {}) {
  const stamp = now();
  const summary = {
    at: new Date(stamp).toISOString(),
    logs: [],
    diagnostics: null,
    tempDumps: null,
    freedBytes: 0
  };
  const logLimitBytes = Math.max(1, Number(settings?.logsMaxMB) || DEFAULT_LOGS_MAX_MB) * MB;
  for (const name of ['supervisor.log', 'supervisor-error.log', 'execution-service.log', 'execution-tunnel.log']) {
    const result = trimLogFile(path.join(root, name), logLimitBytes);
    if (result.trimmed) {
      summary.logs.push({name, beforeBytes: result.beforeBytes, keptBytes: result.keptBytes});
      summary.freedBytes += result.beforeBytes - result.keptBytes;
    }
  }
  const diagnostics = pruneDiagnostics(path.join(root, 'data', 'diagnostics'), {
    keep: Number(settings?.diagnosticsKeep) || DEFAULT_DIAGNOSTICS_KEEP,
    maxBytes: Math.max(1, Number(settings?.diagnosticsMaxMB) || DEFAULT_DIAGNOSTICS_MAX_MB) * MB
  });
  summary.diagnostics = diagnostics;
  summary.freedBytes += diagnostics.freedBytes;
  const tempDumps = pruneTempDumps({tmpDir, now: stamp});
  summary.tempDumps = tempDumps;
  summary.freedBytes += tempDumps.freedBytes;
  return summary;
}

export function capacitySummaryLine(summary) {
  if (!summary || summary.freedBytes <= 0) return '';
  const parts = [];
  if (summary.logs?.length) parts.push(`日志 ${summary.logs.length} 份`);
  if (summary.diagnostics?.deleted) parts.push(`诊断包 ${summary.diagnostics.deleted} 份`);
  if (summary.tempDumps?.deleted) parts.push(`临时转储 ${summary.tempDumps.deleted} 个`);
  const mb = (summary.freedBytes / MB).toFixed(2);
  return `capacity pruned ${parts.join('、') || 'files'}: freed ${mb}MB`;
}
