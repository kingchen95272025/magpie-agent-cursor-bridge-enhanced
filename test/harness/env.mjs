import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Shared isolated environment for bridge tests and scripts (issue #62).
// Creates a temp home + config root, points every CURSOR_BRIDGE_* variable and
// the platform-specific home variables at it, and restores the previous
// environment when the test finishes.
//
// `t` is optional: node:test passes a test context with `after()`, scripts pass
// nothing and call `cleanup()` themselves.
export function createIsolatedEnvironment(t, {prefix = 'cursor-bridge-harness-', settings} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = path.join(home, 'config');
  const share = path.join(home, 'share');
  fs.mkdirSync(root, {recursive: true});
  fs.mkdirSync(share, {recursive: true});
  const settingsFile = path.join(root, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({editor: {fontSize: 17}}, null, 2) + '\n');

  const keys = [
    'CURSOR_BRIDGE_ROOT',
    'CURSOR_BRIDGE_HOME',
    'CURSOR_BRIDGE_SETTINGS',
    'APPDATA',
    'LOCALAPPDATA',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME'
  ];
  const previous = {};
  for (const key of keys) previous[key] = process.env[key];
  process.env.CURSOR_BRIDGE_ROOT = root;
  process.env.CURSOR_BRIDGE_HOME = home;
  process.env.CURSOR_BRIDGE_SETTINGS = settingsFile;
  if (process.platform === 'win32') {
    process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
    fs.mkdirSync(process.env.APPDATA, {recursive: true});
    fs.mkdirSync(process.env.LOCALAPPDATA, {recursive: true});
  } else {
    process.env.XDG_CONFIG_HOME = path.join(home, 'xdg-config');
    process.env.XDG_DATA_HOME = path.join(home, 'xdg-data');
  }

  const cleanup = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, {recursive: true, force: true, maxRetries: 6, retryDelay: 50});
  };
  if (t && typeof t.after === 'function') t.after(cleanup);

  const environment = {
    root,
    home,
    share,
    settings: settingsFile,
    data: path.join(root, 'data'),
    database: path.join(root, 'data/bridge.db'),
    status: path.join(root, 'status.json'),
    connection: path.join(root, 'connection.json'),
    engineLog: path.join(root, 'engine.log'),
    timeline: path.join(root, 'timeline.json'),
    cleanup,
    env: {
      ...process.env,
      CURSOR_BRIDGE_ROOT: root,
      CURSOR_BRIDGE_HOME: home,
      CURSOR_BRIDGE_SETTINGS: settingsFile
    }
  };
  if (settings !== undefined) writeSettings(environment, settings);
  environment.env = {...process.env};
  return environment;
}

export function writeSettings(env, settings) {
  fs.mkdirSync(path.dirname(env.settings), {recursive: true});
  fs.writeFileSync(env.settings, JSON.stringify(settings, null, 2) + '\n');
}
