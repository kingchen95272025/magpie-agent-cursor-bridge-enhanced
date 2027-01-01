// System / environment HTTP proxy detection for outbound voice connections.
//
// The remote execution service runs without HTTPS_PROXY in its environment, and
// neither Node/Bun fetch nor Bun's WebSocket read the OS proxy settings by
// default. On desktops with a local proxy client (Clash, Surge, v2ray, ...)
// enabled as the system proxy, the voice relay (DoH + xAI Realtime WebSocket)
// must route through that proxy explicitly or it silently hangs on blocked
// direct connections. Everything here degrades to an empty string.
import {runCommand} from './cursor-credentials.js';

function normalizeProxyUrl(raw) {
  let value = String(raw ?? '').trim();
  if (!value) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `http://${value}`;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    if (!url.hostname) return '';
    return url.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

// HTTPS_PROXY / ALL_PROXY / HTTP_PROXY (both cases), first non-empty wins.
export function proxyFromEnv(env = process.env) {
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'HTTP_PROXY', 'http_proxy']) {
    const value = normalizeProxyUrl(env?.[key]);
    if (value) return value;
  }
  return '';
}

// macOS `scutil --proxy` output → http://host:port (HTTPS preferred over HTTP).
export function parseScutilProxy(text) {
  const values = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^\s*([A-Za-z]+)\s*:\s*(.+?)\s*$/.exec(line);
    if (match) values[match[1]] = match[2];
  }
  const pick = (scheme) => {
    if (String(values[`${scheme}Enable`] ?? '').trim() !== '1') return '';
    const host = String(values[`${scheme}Proxy`] ?? '').trim();
    const port = String(values[`${scheme}Port`] ?? '').trim();
    if (!host || !port) return '';
    return normalizeProxyUrl(`http://${host}:${port}`);
  };
  return pick('HTTPS') || pick('HTTP') || '';
}

// Windows `reg query "HKCU\...\Internet Settings"` output → http://host:port.
// ProxyServer may be "host:port" or per-scheme "http=host:port;https=host:port".
export function parseWindowsProxyOutput(text) {
  const values = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^\s*([A-Za-z]+)\s+REG_(?:DWORD|SZ|EXPAND_SZ)\s+(.+?)\s*$/i.exec(line);
    if (match) values[match[1]] = match[2];
  }
  if (String(values.ProxyEnable ?? '').trim() === '0x0') return '';
  const server = String(values.ProxyServer ?? '').trim();
  if (!server) return '';
  if (server.includes('=')) {
    const parts = {};
    for (const item of server.split(';')) {
      const index = item.indexOf('=');
      if (index <= 0) continue;
      parts[item.slice(0, index).trim().toLowerCase()] = item.slice(index + 1).trim();
    }
    return normalizeProxyUrl(parts.https || parts.http || '');
  }
  return normalizeProxyUrl(server);
}

// Resolve the proxy to use for outbound voice traffic:
//   1. explicit environment variables (HTTPS_PROXY / ALL_PROXY / HTTP_PROXY)
//   2. OS system proxy (macOS scutil / Windows Internet Settings registry)
// Returns '' when no proxy is configured or detection fails.
export async function detectSystemProxy({env = process.env, platformName = process.platform, runCommandImpl = runCommand} = {}) {
  const fromEnv = proxyFromEnv(env);
  if (fromEnv) return fromEnv;
  try {
    if (platformName === 'darwin') {
      return parseScutilProxy(await runCommandImpl('scutil', ['--proxy'], {timeout: 4000}));
    }
    if (platformName === 'win32') {
      const output = await runCommandImpl('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], {timeout: 4000});
      return parseWindowsProxyOutput(output);
    }
  } catch { /* detection is best-effort */ }
  return '';
}

export {normalizeProxyUrl};
