import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {randomBytes} from 'node:crypto';

// Remote HTML preview service: a small loopback-only static file server hosted
// by the execution service (control/execution-server.js). The bridge
// supervisor's HTML-preview tunnel (lib/html-preview-tunnel.js) points a fixed
// Cloudflare hostname at this server's port, and each shared HTML file gets an
// unguessable slug URL (`/p/<slug>/<file>`):
//
//   - Only the shared file's own directory tree is readable, so relative
//     assets (css/js/images next to the page) load while the rest of the
//     workspace stays private.
//   - Path traversal, symlink escapes and dot-prefixed files/directories
//     (.env, .git, .DS_Store, ...) are rejected.
//   - Links slide-expire after 24h without access and are evicted when the
//     registry exceeds its cap.
//   - The server binds 127.0.0.1 only: public access goes through cloudflared,
//     which connects from this same machine, so no Host whitelist is needed
//     (and Cloudflare's forwarded Host header cannot trip a 421).

export const HTML_PREVIEW_TTL_MS = 24 * 60 * 60 * 1000;
export const HTML_PREVIEW_MAX_ENTRIES = 200;
export const HTML_PREVIEW_MAX_FILE_BYTES = 64 * 1024 * 1024;
export const HTML_PREVIEW_SLUG_BYTES = 16;
export const HTML_PREVIEW_PATH_PREFIX = '/p/';

const CONTENT_TYPES = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.wasm': 'application/wasm'
}));

export function htmlPreviewContentType(filePath) {
  return CONTENT_TYPES.get(path.extname(String(filePath || '')).toLowerCase()) || 'application/octet-stream';
}

export function htmlPreviewSlug() {
  return randomBytes(HTML_PREVIEW_SLUG_BYTES).toString('base64url');
}

export function htmlPreviewPublicPath(slug, fileName) {
  return `${HTML_PREVIEW_PATH_PREFIX}${slug}/${encodeURIComponent(String(fileName || 'index.html'))}`;
}

export function htmlPreviewPublicUrl(hostname, slug, fileName) {
  return `https://${String(hostname || '').trim().toLowerCase()}${htmlPreviewPublicPath(slug, fileName)}`;
}

export function validHtmlPreviewSlug(slug) {
  return typeof slug === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(slug);
}

// Resolve a request path under an entry's base directory. Returns the real
// file path, or '' when the request escapes the directory, targets a dotfile
// or does not exist. `relative` is the raw (still URL-encoded) remainder of
// the request path after `/p/<slug>/`.
export function resolveHtmlPreviewEntryPath(entry, relative = '') {
  let raw = String(relative || '');
  if (raw === '') return entry.filePath;
  try { raw = decodeURIComponent(raw); } catch { return ''; }
  raw = raw.replace(/\\/g, '/');
  if (raw.includes('\0')) return '';
  const segments = raw.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (!segments.length) return entry.filePath;
  // The shared HTML file itself is always allowed (even if its name starts
  // with a dot); everything else below the base directory goes through the
  // dotfile/traversal checks.
  if (segments.length === 1 && segments[0] === entry.name) return entry.filePath;
  // Dot-prefixed names hide .env/.git/.DS_Store and friends; `..` blocks
  // traversal. Both are rejected before touching the filesystem.
  if (segments.some((segment) => segment === '..' || segment.startsWith('.'))) return '';
  const candidate = path.resolve(entry.baseDir, ...segments);
  const rel = path.relative(entry.baseDir, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return '';
  let real;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    return '';
  }
  const realRel = path.relative(entry.baseDir, real);
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return '';
  return real;
}

export function createHtmlPreviewService({
  host = '127.0.0.1',
  ttlMs = HTML_PREVIEW_TTL_MS,
  maxEntries = HTML_PREVIEW_MAX_ENTRIES,
  maxFileBytes = HTML_PREVIEW_MAX_FILE_BYTES,
  createSlug = htmlPreviewSlug,
  now = Date.now,
  log = () => {}
} = {}) {
  const entries = new Map();
  let server = null;
  let listeningPort = 0;
  let starting = null;

  function pruneExpired(stamp = now()) {
    for (const [slug, entry] of entries) {
      if (entry.expiresAt <= stamp) entries.delete(slug);
    }
  }

  function pruneOverflow() {
    while (entries.size > maxEntries) {
      let oldestSlug = '';
      let oldestAt = Infinity;
      for (const [slug, entry] of entries) {
        if (entry.expiresAt < oldestAt) {
          oldestAt = entry.expiresAt;
          oldestSlug = slug;
        }
      }
      if (!oldestSlug) break;
      entries.delete(oldestSlug);
    }
  }

  // Register an HTML file and return its entry. Re-registering the same file
  // keeps its slug (so an already shared link stays valid) and refreshes the
  // sliding expiry.
  function register({filePath, workspace = '', name = ''} = {}) {
    const requested = String(filePath || '');
    if (!requested) {
      const error = new Error('缺少文件路径');
      error.statusCode = 400;
      throw error;
    }
    let real;
    let stat;
    try {
      real = fs.realpathSync(requested);
      stat = fs.statSync(real);
    } catch {
      const error = new Error(`文件不存在：${requested}`);
      error.statusCode = 404;
      throw error;
    }
    if (!stat.isFile()) {
      const error = new Error('仅支持预览普通文件');
      error.statusCode = 400;
      throw error;
    }
    const stamp = now();
    pruneExpired(stamp);
    for (const entry of entries.values()) {
      if (entry.filePath === real) {
        entry.expiresAt = stamp + ttlMs;
        if (workspace) entry.workspace = workspace;
        return entry;
      }
    }
    let slug = createSlug();
    while (!validHtmlPreviewSlug(slug) || entries.has(slug)) slug = createSlug();
    const entry = {
      slug,
      filePath: real,
      baseDir: path.dirname(real),
      name: String(name || path.basename(real) || 'index.html'),
      workspace: String(workspace || ''),
      createdAt: stamp,
      expiresAt: stamp + ttlMs
    };
    entries.set(slug, entry);
    pruneOverflow();
    return entry;
  }

  function sendStatus(res, status, text) {
    res.writeHead(status, {'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff'});
    res.end(text);
  }

  function handle(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, {allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8'});
      res.end('method not allowed');
      return;
    }
    let pathname;
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      sendStatus(res, 400, 'bad request');
      return;
    }
    if (!pathname.startsWith(HTML_PREVIEW_PATH_PREFIX)) {
      sendStatus(res, 404, 'not found');
      return;
    }
    const rest = pathname.slice(HTML_PREVIEW_PATH_PREFIX.length);
    const slash = rest.indexOf('/');
    const slug = slash === -1 ? rest : rest.slice(0, slash);
    if (!validHtmlPreviewSlug(slug)) {
      sendStatus(res, 404, 'not found');
      return;
    }
    const entry = entries.get(slug);
    const stamp = now();
    if (!entry || entry.expiresAt <= stamp) {
      if (entry) entries.delete(slug);
      sendStatus(res, 404, 'not found');
      return;
    }
    if (slash === -1) {
      // /p/<slug> → redirect to the file URL so relative assets resolve
      // against the file's directory instead of the slug root.
      res.writeHead(302, {
        location: `${HTML_PREVIEW_PATH_PREFIX}${slug}/${encodeURIComponent(entry.name)}`,
        'cache-control': 'no-store'
      });
      res.end();
      return;
    }
    const target = resolveHtmlPreviewEntryPath(entry, rest.slice(slash + 1));
    if (!target) {
      sendStatus(res, 404, 'not found');
      return;
    }
    let stat;
    try {
      stat = fs.statSync(target);
    } catch {
      sendStatus(res, 404, 'not found');
      return;
    }
    if (!stat.isFile()) {
      sendStatus(res, 404, 'not found');
      return;
    }
    if (stat.size > maxFileBytes) {
      sendStatus(res, 413, 'file too large');
      return;
    }
    // A successful hit keeps the link alive (sliding expiry).
    entry.expiresAt = stamp + ttlMs;
    res.writeHead(200, {
      'content-type': htmlPreviewContentType(target),
      'content-length': String(stat.size),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer'
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(target);
    stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
    stream.pipe(res);
  }

  async function close() {
    const current = server;
    server = null;
    listeningPort = 0;
    if (!current) return;
    try { current.closeAllConnections?.(); } catch { /* ignore */ }
    await new Promise((resolve) => {
      try { current.close(() => resolve()); } catch { resolve(); }
    });
  }

  // Start (or move) the loopback preview server to `port`. The port comes from
  // bridge-settings (`htmlPreviewPort`) so the Cloudflare Public Hostname
  // target stays aligned with the local listener.
  async function ensureStarted(port) {
    const wanted = Number(port);
    if (!Number.isInteger(wanted) || wanted < 1024 || wanted > 65535) {
      const error = new Error('远程 HTML 预览端口无效');
      error.statusCode = 400;
      error.code = 'invalid_port';
      throw error;
    }
    if (server && listeningPort === wanted) return listeningPort;
    if (starting) {
      try { await starting; } catch { /* retry below */ }
      if (server && listeningPort === wanted) return listeningPort;
    }
    if (server) await close();
    starting = new Promise((resolve, reject) => {
      const next = http.createServer((req, res) => {
        try {
          handle(req, res);
        } catch (error) {
          log(`html preview request failed: ${error?.message || error}`);
          if (!res.headersSent) sendStatus(res, 500, 'internal error');
          else { try { res.destroy(); } catch { /* ignore */ } }
        }
      });
      next.on('clientError', (error, socket) => { try { socket.destroy(); } catch { /* ignore */ } });
      next.once('error', (error) => {
        if (error?.code === 'EADDRINUSE') {
          const conflict = new Error(`远程 HTML 预览端口 ${wanted} 已被占用，请更换端口`);
          conflict.code = 'port_in_use';
          reject(conflict);
          return;
        }
        reject(error);
      });
      next.listen(wanted, host, () => {
        server = next;
        listeningPort = wanted;
        log(`html preview server listening on http://${host}:${listeningPort}`);
        resolve(listeningPort);
      });
    });
    try {
      return await starting;
    } finally {
      starting = null;
    }
  }

  return {
    ensureStarted,
    register,
    close,
    port: () => listeningPort,
    entryCount: () => entries.size,
    describe: () => ({port: listeningPort, entries: entries.size})
  };
}
