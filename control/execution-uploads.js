import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomBytes} from 'node:crypto';

// Temporary spool for attachments uploaded from the remote control page.
//
// Files live under <config>/data/execution-uploads/ with opaque random ids:
// the user-supplied name is only kept as metadata (display + message text),
// never as a path component. After a message is sent the engine persists
// images inside bridge.db (messages.payload_json), so the spool copy is only
// needed until the engine/deamon consumed it (short TTL). Uploaded files stay
// longer because the model may read them later by their local path.

export const UPLOADS_DIR_NAME = 'execution-uploads';
// Cursor's Read tool allows the conversation workspace plus its per-project
// data folder <home>/.cursor/projects/<slug(workspace)> (see Cursor's
// resolveWorkspaceReadRoots). Uploaded files are placed under that project
// folder instead of polluting the repository with a .magpie-uploads directory.
// WORKSPACE_UPLOADS_DIR is the legacy location, still cleaned up on expiry.
export const CURSOR_PROJECT_UPLOADS_DIR = 'magpie-uploads';
export const WORKSPACE_UPLOADS_DIR = '.magpie-uploads';

// Same slug rule Cursor uses for ~/.cursor/projects/<slug>: replace every
// non-alphanumeric character with '-', collapse runs, trim edge dashes.
export function cursorProjectSlug(workspace) {
  return String(workspace || '').replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
}

export function cursorProjectUploadsDir(workspace, homeDir = os.homedir()) {
  const slug = cursorProjectSlug(workspace);
  if (!slug) return '';
  return path.join(homeDir, '.cursor', 'projects', slug, CURSOR_PROJECT_UPLOADS_DIR);
}
export const ATTACHMENT_ID = /^[a-f0-9]{24}$/;
export const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const FILE_MAX_BYTES = 50 * 1024 * 1024;
export const ATTACHMENT_TOTAL_LIMIT = 8;
export const IMAGE_PER_MESSAGE_LIMIT = 6;
export const FILE_PER_MESSAGE_LIMIT = 5;
export const INLINE_TEXT_MAX_BYTES = 64 * 1024;
export const IMAGE_TTL_MS = 24 * 60 * 60 * 1000;
export const FILE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const QUEUED_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|yaml|yml|toml|ini|conf|cfg|log|xml|html?|css|scss|sass|less|js|mjs|cjs|jsx|ts|tsx|vue|svelte|py|rb|go|rs|java|kt|kts|swift|m|mm|c|h|cc|cpp|cxx|hpp|hh|cs|php|pl|pm|lua|r|sh|bash|zsh|fish|ps1|bat|sql|graphql|gql|proto|dockerfile|gitignore|gitattributes|editorconfig|env|properties|lua)$/i;
const TEXT_NAMES = /^(dockerfile|makefile|readme|license|changelog|agents|claude)(\.[a-z0-9]+)?$/i;
const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.wav': 'audio/wav'
};

function uploadError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

export function sniffImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return '';
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) return 'image/png';
  // WebP: RIFF....WEBP
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  // GIF: GIF87a / GIF89a
  if (/^GIF8[79]a$/.test(buffer.subarray(0, 6).toString('ascii'))) return 'image/gif';
  return '';
}

export function sanitizeAttachmentName(raw, fallback = '文件') {
  let name = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  // Keep the basename only: the name is never used as a path, but showing a
  // full local path in the message text would confuse the model.
  name = name.replace(/\\/g, '/').split('/').pop() || '';
  name = name.replace(/^\.+/, '').trim().slice(0, 120);
  return name || fallback;
}

export function formatAttachmentSize(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 * 1024) {
    const mb = value / (1024 * 1024);
    return `${mb >= 10 ? mb.toFixed(0) : mb.toFixed(1)} MB`;
  }
  if (value >= 1024) return `${Math.max(1, Math.round(value / 1024))} KB`;
  return `${Math.max(0, Math.round(value))} B`;
}

export function isInlineTextCandidate(meta, buffer) {
  if (!meta || meta.kind !== 'file') return false;
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > INLINE_TEXT_MAX_BYTES) return false;
  const head = buffer.subarray(0, Math.min(buffer.length, 8192));
  if (head.includes(0)) return false;
  const name = String(meta.name || '');
  const mime = String(meta.mime || '');
  const looksText = mime.startsWith('text/')
    || /\/json$|\/xml$|\/javascript$|\/x-sh$/.test(mime)
    || TEXT_EXT.test(name)
    || TEXT_NAMES.test(name);
  if (!looksText) return false;
  // Invalid UTF-8 sequences mean binary content despite a text-like extension.
  return !buffer.toString('utf8').includes('\uFFFD');
}

function mimeForFile(name, buffer) {
  const sniffed = sniffImageMime(buffer);
  if (sniffed) return sniffed;
  const ext = path.extname(String(name || '')).toLowerCase();
  if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  if (TEXT_EXT.test(name) || TEXT_NAMES.test(name)) return 'text/plain';
  return 'application/octet-stream';
}

// Reads the raw request body into memory with a hard cap. Content-Length is
// checked up front so an oversized upload is refused before buffering; when a
// stream has no length, chunks past the cap are dropped and the request is
// drained until it ends so a clean 413 response can still be written.
export function readUploadBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      // Keep draining the request so an early 413 cannot leave an unhandled
      // socket/stream error behind while the client still uploads.
      req.on('error', () => {});
      try { req.resume(); } catch { /* ignore */ }
      reject(uploadError(`文件过大（最大 ${formatAttachmentSize(limit)}）`, 413));
      return;
    }
    const chunks = [];
    let size = 0;
    let overflow = false;
    req.on('data', (chunk) => {
      if (overflow) return;
      size += chunk.length;
      if (size > limit) {
        overflow = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (overflow) return reject(uploadError(`文件过大（最大 ${formatAttachmentSize(limit)}）`, 413));
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

export function createUploadStore({dir, homeDir = os.homedir(), now = Date.now, log = () => {}} = {}) {
  if (!dir) throw new Error('上传暂存目录未配置');

  const blobPath = (id) => path.join(dir, id);
  const metaPath = (id) => path.join(dir, `${id}.json`);

  function ensureDir() {
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  }

  function writeMeta(meta) {
    ensureDir();
    const target = metaPath(meta.id);
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(meta, null, 2)}\n`, {mode: 0o600});
    fs.renameSync(temp, target);
  }

  function safeFileName(name, fallback = 'file') {
    const base = sanitizeAttachmentName(name, fallback)
      .replace(/[<>:"|?*]+/g, '_')
      .replace(/\s+/g, ' ')
      .trim();
    return (base.length > 80 ? base.slice(0, 80) : base) || fallback;
  }

  // Copies a file attachment into Cursor's per-project data folder
  // (~/.cursor/projects/<slug(workspace)>/magpie-uploads/) so the model's Read
  // tool can reach it without creating .magpie-uploads inside the repository.
  // The path is remembered in the spool metadata (and cleaned with it); when
  // the workspace is missing the spool path stays in use. A legacy placement
  // from an older version is migrated and its old file removed.
  function placeInWorkspace(id, workspace) {
    const meta = readMeta(id);
    if (!meta || meta.kind !== 'file') return '';
    const previous = String(meta.placedPath || '');
    if (previous) {
      try {
        if (fs.existsSync(previous) && path.basename(path.dirname(previous)) === CURSOR_PROJECT_UPLOADS_DIR) return previous;
      } catch { /* re-place below */ }
    }
    const root = String(workspace || '').trim();
    if (!root || !path.isAbsolute(root)) return '';
    try {
      if (!fs.statSync(root).isDirectory()) return '';
    } catch { return ''; }
    const targetDir = cursorProjectUploadsDir(root, homeDir);
    if (!targetDir) return '';
    const buffer = readBlob(id);
    if (!buffer) return '';
    try {
      fs.mkdirSync(targetDir, {recursive: true, mode: 0o700});
      const target = path.join(targetDir, `${id}__${safeFileName(meta.name)}`);
      fs.writeFileSync(target, buffer, {mode: 0o600});
      writeMeta({...meta, placedPath: target, placedAt: now()});
      if (previous && previous !== target && path.basename(path.dirname(previous)) === WORKSPACE_UPLOADS_DIR) {
        try { fs.unlinkSync(previous); } catch { /* best effort legacy cleanup */ }
      }
      return target;
    } catch (error) {
      log(`project attachment placement failed: ${error?.message || error}`);
      return '';
    }
  }

  function removePlacedFile(meta) {
    const placed = String(meta?.placedPath || '');
    if (!placed) return;
    // Never unlink arbitrary paths: only files inside a managed uploads
    // directory (new Cursor project folder or legacy .magpie-uploads) are
    // removed together with their spool metadata.
    const parentName = path.basename(path.dirname(placed));
    if (parentName !== CURSOR_PROJECT_UPLOADS_DIR && parentName !== WORKSPACE_UPLOADS_DIR) return;
    try { fs.unlinkSync(placed); } catch { /* already gone */ }
  }

  function normalizeId(id) {
    const value = String(id || '').trim();
    return ATTACHMENT_ID.test(value) ? value : '';
  }

  function readMeta(id) {
    const safe = normalizeId(id);
    if (!safe) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath(safe), 'utf8'));
      if (!parsed || parsed.id !== safe) return null;
      return parsed;
    } catch { return null; }
  }

  function readBlob(id) {
    const safe = normalizeId(id);
    if (!safe) return null;
    try { return fs.readFileSync(blobPath(safe)); } catch { return null; }
  }

  // Saves one upload from a raw request body. Images must sniff as a supported
  // raster type (SVG is deliberately rejected: it can carry scripts and the
  // model providers do not accept it as an image part).
  async function saveFromRequest(req, {kind = 'file', name = '', width = 0, height = 0} = {}) {
    const isImage = kind === 'image';
    const limit = isImage ? IMAGE_MAX_BYTES : FILE_MAX_BYTES;
    const buffer = await readUploadBody(req, limit);
    if (!buffer.length) throw uploadError('文件为空');
    let mime;
    if (isImage) {
      mime = sniffImageMime(buffer);
      if (!mime || !IMAGE_MIME_TYPES.has(mime)) {
        throw uploadError('图片格式不支持（仅支持 JPEG / PNG / WebP / GIF）');
      }
    } else {
      mime = mimeForFile(name, buffer);
    }
    const id = randomBytes(12).toString('hex');
    const safeName = sanitizeAttachmentName(name, isImage ? '图片' : '文件');
    const num = (value, max) => {
      const n = Math.trunc(Number(value));
      return Number.isInteger(n) && n > 0 && n <= max ? n : 0;
    };
    const meta = {
      id,
      kind: isImage ? 'image' : 'file',
      name: safeName,
      mime,
      size: buffer.length,
      width: isImage ? num(width, 40000) : 0,
      height: isImage ? num(height, 40000) : 0,
      sha256: createHash('sha256').update(buffer).digest('hex'),
      createdAt: now()
    };
    ensureDir();
    fs.writeFileSync(blobPath(id), buffer, {mode: 0o600});
    writeMeta(meta);
    return meta;
  }

  function deleteOne(id) {
    const safe = normalizeId(id);
    if (!safe) return false;
    let removed = false;
    for (const file of [blobPath(safe), metaPath(safe)]) {
      try { fs.unlinkSync(file); removed = true; } catch { /* missing is fine */ }
    }
    return removed;
  }

  function withBlob(meta) {
    if (!meta) return null;
    const buffer = readBlob(meta.id);
    return buffer ? {...meta, buffer} : null;
  }

  function markSent(ids, patch = {}) {
    const updated = [];
    for (const id of ids || []) {
      const meta = readMeta(id);
      if (!meta) continue;
      const next = {
        ...meta,
        sentAt: now(),
        conversation: String(patch.conversation || ''),
        messageId: String(patch.messageId || ''),
        turnId: String(patch.turnId || ''),
        queued: Boolean(patch.queued)
      };
      try { writeMeta(next); updated.push(next); } catch (error) {
        log(`attachment meta update failed: ${error?.message || error}`);
      }
    }
    return updated;
  }

  function clearQueued(turnId, patch = {}) {
    const wanted = String(turnId || '');
    if (!wanted) return;
    for (const meta of listMetas()) {
      if (meta.turnId !== wanted) continue;
      try {
        writeMeta({
          ...meta,
          turnId: String(patch.turnId || meta.turnId || ''),
          queued: false
        });
      } catch { /* best effort */ }
    }
  }

  function listMetas() {
    ensureDir();
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch { return []; }
    const out = [];
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const meta = readMeta(entry.slice(0, -5));
      if (meta) out.push(meta);
    }
    return out;
  }

  function attachmentsForTurn({conversation = '', turnId = ''} = {}) {
    const conv = String(conversation || '');
    const turn = String(turnId || '');
    if (!turn) return [];
    return listMetas()
      .filter((meta) => meta.turnId === turn && (!conv || meta.conversation === conv))
      .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0))
      .map(withBlob)
      .filter(Boolean);
  }

  function attachmentCountForTurn({conversation = '', turnId = ''} = {}) {
    const conv = String(conversation || '');
    const turn = String(turnId || '');
    if (!turn) return 0;
    return listMetas().filter((meta) => meta.turnId === turn && (!conv || meta.conversation === conv)).length;
  }

  // Removes expired spool entries. Sent images are kept briefly (the displayed
  // copy lives in bridge.db); queued turns keep their copy until sent so the
  // queue path can resend full attachments.
  function cleanup() {
    ensureDir();
    const stamp = now();
    let removed = 0;
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch { return {removed}; }
    const known = new Set();
    for (const entry of entries) {
      if (entry.endsWith('.json') || entry.endsWith('.tmp')) continue;
      known.add(entry);
    }
    const removeFiles = (...files) => {
      for (const file of files) {
        try { fs.unlinkSync(file); removed += 1; } catch { /* ignore */ }
      }
    };
    for (const entry of entries) {
      const full = path.join(dir, entry);
      if (entry.endsWith('.tmp')) {
        removeFiles(full);
        continue;
      }
      if (!entry.endsWith('.json')) continue;
      const id = entry.slice(0, -5);
      const meta = readMeta(id);
      if (!meta) {
        removeFiles(full);
        continue;
      }
      const created = Number(meta.createdAt) || 0;
      const sent = Number(meta.sentAt) || 0;
      const anchor = sent || created;
      const ttl = meta.queued
        ? QUEUED_TTL_MS
        : (meta.kind === 'file' ? FILE_TTL_MS : IMAGE_TTL_MS);
      if (anchor && stamp - anchor <= ttl) continue;
      removePlacedFile(meta);
      removeFiles(blobPath(id), full);
    }
    // Orphan blobs without metadata (crash between the two writes) expire on
    // the same image TTL measured from their mtime.
    for (const id of known) {
      if (fs.existsSync(metaPath(id))) continue;
      try {
        const info = fs.statSync(blobPath(id));
        if (stamp - info.mtimeMs > IMAGE_TTL_MS) removeFiles(blobPath(id));
      } catch { /* already gone */ }
    }
    return {removed};
  }

  return {
    dir,
    saveFromRequest,
    readMeta,
    readBlob,
    withBlob,
    delete: deleteOne,
    markSent,
    clearQueued,
    placeInWorkspace,
    listMetas,
    attachmentsForTurn,
    attachmentCountForTurn,
    cleanup
  };
}
