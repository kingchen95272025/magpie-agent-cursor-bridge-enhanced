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
export function atomic(file, text) {
  fs.mkdirSync(path.dirname(file), {recursive:true, mode:0o700});
  const temp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(temp, 'w', 0o600);
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  replace(temp, file);
}
// The supervisor re-reads Cursor's settings every couple of seconds. Parsing
// the same 10–50 KB JSONC document over and over is pure overhead, so keep
// the last parse keyed by the file identity. External edits change mtime/size
// and invalidate it; our own atomic writes replace the inode.
const documents = new Map();
export function document(file) {
  let info = null;
  try { info = fs.statSync(file); } catch { /* missing file */ }
  const signature = info ? `${info.mtimeMs}:${info.size}:${info.ino}` : '';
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
export function applyProxy(settings, journalFile, proxy) {
  const desired = {
    'http.proxy':proxy, 'http.proxyKerberosServicePrincipal':proxy,
    'http.proxySupport':'on', 'cursor.general.disableHttp2':true,
    'http.experimental.systemCertificatesV2':true, 'http.noProxy':[]
  };
  const {text,data} = document(settings);
  const previous = fs.existsSync(journalFile) ? JSON.parse(fs.readFileSync(journalFile,'utf8')) : null;
  if (previous && previous.settings !== settings) throw new Error('journal settings path differs');
  const journal = previous || {settings,entries:{},originalText:text};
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
  if (previous && updated === text) {
    if (previous.appliedText === updated) return;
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
