import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
// Vendored UMD build: it loads unchanged under Node and Magpie's Bun, unlike
// the package's ESM entry which relies on extensionless imports.
const require = createRequire(import.meta.url);
const { parse, modify, applyEdits } = require('../vendor/jsonc-parser/lib/umd/main.js');

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function replace(temp, file) {
  for (let attempt = 0; ; attempt += 1) {
    try { fs.renameSync(temp, file); return; } catch (error) {
      // Windows refuses to rename over a file another process has open
      // (EPERM/EBUSY). Back off briefly and retry instead of losing the write.
      const retry = process.platform === 'win32'
        && ['EPERM', 'EBUSY', 'EACCES'].includes(error.code)
        && attempt < 4;
      if (!retry) throw error;
      sleep(20 * (attempt + 1));
    }
  }
}
// Rename replaces the named dirent, so writing to a symlinked dotfile would
// lose the link itself. Callers that manage user dotfiles ask for writeTarget
// explicitly; secret-bearing configs keep the default replace semantics so a
// link into a dotfiles repository never receives an API key.
function writeTarget(file) {
  try {
    if (!fs.lstatSync(file).isSymbolicLink()) return file;
  } catch { return file; }
  try { return fs.realpathSync(file); } catch { /* dangling link */ }
  try { return path.resolve(path.dirname(file), fs.readlinkSync(file)); } catch { return file; }
}
// Options:
// - mode: permission bits for the replacement (default 0600). The umask still
//   trims a newly created file, exactly like the old open()-with-mode did.
// - keepMode: reuse the target's existing bits (a user-owned rc file must not
//   be tightened or loosened).
// - followSymlinks: write through a link instead of replacing it (rc files).
// - inPlaceFallback: when the directory forbids creating temp entries, fall
//   back to writing the target itself (a read-only rc dir with a writable rc).
export function atomic(file, text, {mode = 0o600, keepMode = false, followSymlinks = false, inPlaceFallback = false} = {}) {
  const target = followSymlinks ? writeTarget(file) : file;
  let fileMode = mode & ~process.umask();
  if (keepMode) {
    try { fileMode = fs.statSync(target).mode & 0o777; } catch { /* new file */ }
  }
  fs.mkdirSync(path.dirname(target), {recursive:true, mode:0o700});
  const temp = `${target}.${process.pid}.tmp`;
  try {
    const fd = fs.openSync(temp, 'w', fileMode);
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    // open() applies mode only to a fresh temp and the umask may trim it; a
    // temp left by a crashed write keeps its old bits. Normalise before rename.
    try { fs.chmodSync(temp, fileMode); } catch { /* best effort outside POSIX */ }
    replace(temp, target);
  } catch (error) {
    try { fs.rmSync(temp, {force: true}); } catch { /* temp was already renamed */ }
    if (!inPlaceFallback || !['EACCES', 'EPERM', 'EXDEV'].includes(error.code)) throw error;
    fs.writeFileSync(target, text, {mode: fileMode});
    try { fs.chmodSync(target, fileMode); } catch { /* best effort outside POSIX */ }
  }
}
// The supervisor re-reads Cursor's settings every couple of seconds. Parsing
// the same 10–50 KB JSONC document over and over is pure overhead, so keep
// the last parse keyed by the file identity. External edits change mtime/size
// and invalidate it; our own atomic writes replace the inode.
const documents = new Map();
export function document(file) {
  let info = null;
  try { info = fs.statSync(file, {bigint: true}); } catch { /* missing file */ }
  // Millisecond timestamps can collide on Windows when a same-size file is
  // written twice in quick succession (the Cursor settings case: a user edit
  // right after the bridge's own write). Nanosecond timestamps plus ctime keep
  // the cache from returning the previous document.
  const signature = info ? `${info.mtimeNs ?? info.mtimeMs}:${info.ctimeNs ?? info.ctimeMs}:${info.size}:${info.ino}` : '';
  const cached = documents.get(file);
  if (cached && signature && cached.signature === signature) return {text: cached.text, data: cached.data};
  const text = info ? fs.readFileSync(file,'utf8') : '{}\n';
  const errors = [];
  const data = parse(text, errors, {allowTrailingComma:true});
  if (errors.length || !data || Array.isArray(data) || typeof data !== 'object') throw new Error('invalid settings JSONC');
  if (signature) documents.set(file, {signature, text, data});
  else documents.delete(file);
  return {text,data};
}
const equal = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const state = (data,k) => Object.hasOwn(data,k) ? {exists:true,value:data[k]} : {exists:false};
function edit(text,k,s) {
  return applyEdits(text, modify(text,[k],s.exists ? s.value : undefined,{formattingOptions:{insertSpaces:true,tabSize:2,eol:text.includes('\r\n')?'\r\n':'\n'}}));
}
// The whole-file restore is only safe while the snapshot still describes this
// file: applying our recorded values to originalText must reproduce the text
// on disk. A journal left by an older bridge refreshed appliedText without
// rebasing originalText, so this check keeps its stale snapshot from being
// written back over edits made while connected.
function snapshotMatches(journal, data) {
  try {
    let text = journal.originalText;
    for (const [key,entry] of Object.entries(journal.entries || {})) text = edit(text,key,entry.applied);
    const errors = [];
    const parsed = parse(text, errors, {allowTrailingComma:true});
    return !errors.length && equal(parsed, data);
  } catch { return false; }
}
// While connected, Cursor's AI hosts must go through the local proxy; a
// bypass entry for them (or a bare "*") makes every Magpie model unreachable.
// Keep the user's other direct routes and drop only entries that would
// disable the takeover itself.
function bypassesBridge(entry) {
  const value=entry.trim().toLowerCase();
  if(value==='*') return true;
  const host=value.startsWith('*.')?value.slice(2):value.startsWith('.')?value.slice(1):value;
  return host==='cursor.sh'||host.endsWith('.cursor.sh');
}
function managedNoProxy(value) {
  if(!Array.isArray(value)) return [];
  return value.filter((entry)=>typeof entry!=='string'||!bypassesBridge(entry));
}
// 0.2.66 stopped writing http.proxyKerberosServicePrincipal: the key takes a
// Kerberos service principal name, not a proxy URL, and the local proxy never
// challenges with 407 + Negotiate. Journals from older versions still record
// the URL in this key, so the first round restores the user's value instead of
// leaving a bogus setting behind until the next disconnect.
const RETIRED_PROXY_KEYS=['http.proxyKerberosServicePrincipal'];
export function applyProxy(settings, journalFile, proxy) {
  const {text,data} = document(settings);
  const previous = fs.existsSync(journalFile) ? JSON.parse(fs.readFileSync(journalFile,'utf8')) : null;
  if (previous && previous.settings !== settings) throw new Error('journal settings path differs');
  const journal = previous || {settings,entries:{},originalText:text};
  // The managed value must be derived from the user's own list, not from what
  // the bridge wrote last round: merging into our own output would keep
  // re-adding entries the user has since removed.
  const userNoProxy=journal.entries['http.noProxy']?.before||state(data,'http.noProxy');
  const desired = {
    'http.proxy':proxy,
    'http.proxySupport':'on', 'cursor.general.disableHttp2':true,
    'http.experimental.systemCertificatesV2':true,
    'http.noProxy':userNoProxy.exists?managedNoProxy(userNoProxy.value):[]
  };
  let updated = text;
  for (const [key,value] of Object.entries(desired)) {
    const applied = value === undefined ? {exists:false} : {exists:true,value};
    const prior = journal.entries[key];
    if (prior && !equal(state(data,key),prior.applied)) {
      // Name the key and both values: "changed externally" alone left issue #18
      // (Clash proxy toggling) impossible to diagnose from the console output.
      const found = state(data,key);
      throw new Error(`Cursor proxy settings changed externally (${key}: expected ${JSON.stringify(prior.applied.value)}, found ${JSON.stringify(found.exists ? found.value : null)}); bridge paused`);
    }
    journal.entries[key] = {before:prior?.before || state(data,key), applied};
    updated = edit(updated,key,applied);
  }
  // Durable undo information precedes the settings write. The journal's
  // originalText describes the text the bridge last wrote; once the file on
  // disk differs, the user edited something while connected. Rebuild the undo
  // snapshot from their current text (undoing just our keys) even when this
  // round rewrites the managed values too (an engine restart can move the
  // proxy to a new port): otherwise appliedText absorbs their edit while
  // originalText stays stale and the restore fast path drops it.
  if (previous && previous.appliedText !== text) {
    journal.originalText=text;
    for (const [key,entry] of Object.entries(journal.entries)) journal.originalText=edit(journal.originalText,key,entry.before);
  }
  // Retire keys the bridge used to manage. Only a value the bridge itself
  // wrote is reverted; a user edit made while connected wins and is kept.
  let retired=false;
  for (const key of RETIRED_PROXY_KEYS) {
    const entry=journal.entries[key];
    if (!entry) continue;
    if (equal(state(data,key),entry.applied)) updated=edit(updated,key,entry.before);
    delete journal.entries[key];
    retired=true;
  }
  if (previous && updated === text) {
    if (previous.appliedText === updated && !retired) return;
    journal.appliedText=updated;
    atomic(journalFile,JSON.stringify(journal,null,2));
    return;
  }
  journal.appliedText=updated;
  atomic(journalFile,JSON.stringify(journal,null,2));
  if (updated !== text) atomic(settings,updated);
}
export function restoreProxy(journalFile) {
  if (!fs.existsSync(journalFile)) return [];
  const journal=JSON.parse(fs.readFileSync(journalFile,'utf8'));
  const {text,data}=document(journal.settings);
  if (text===journal.appliedText && typeof journal.originalText==='string' && snapshotMatches(journal,data)) {
    atomic(journal.settings,journal.originalText);fs.unlinkSync(journalFile);return [];
  }
  let updated=text;
  const skipped=[];
  for (const [key,entry] of Object.entries(journal.entries)) {
    if (equal(state(data,key),entry.applied)) updated=edit(updated,key,entry.before);
    else if (!equal(state(data,key),entry.before)) skipped.push(key);
  }
  if (updated!==text) atomic(journal.settings,updated);
  fs.unlinkSync(journalFile);
  return skipped;
}
