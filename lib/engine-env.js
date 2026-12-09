// The engine's outbound requests to the Magpie gateway go to loopback.
// reqwest reads the system proxy (Clash/mihomo and friends) and, unlike
// browsers, has no implicit loopback exemption; the request is handed to the
// proxy and dies as an empty 502 before it ever reaches Magpie.
//
// The supervisor may inherit NO_PROXY from launchd/systemd, or none at all, so
// the child environment is built explicitly. Existing exceptions are kept: a
// user's company-internal direct routes must not be dropped just because the
// bridge adds its own loopback entries.
export const LOOPBACK_NO_PROXY = '127.0.0.1,localhost,::1';

export function withLoopbackNoProxy(env = {}, {platform = process.platform} = {}) {
  const current = env.NO_PROXY || env.no_proxy || '';
  const entries = String(current)
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const seen = new Set(entries.map((entry) => entry.toLowerCase()));
  for (const entry of LOOPBACK_NO_PROXY.split(',')) {
    if (seen.has(entry.toLowerCase())) continue;
    entries.push(entry);
    seen.add(entry.toLowerCase());
  }
  const merged = entries.join(',');
  const result = {...env, NO_PROXY: merged};
  // reqwest reads NO_PROXY first, but other runtimes in the same process tree
  // only know the lowercase spelling. Windows environment names are
  // case-insensitive, so writing both there would create a duplicate variable.
  if (platform !== 'win32') result.no_proxy = merged;
  return result;
}
