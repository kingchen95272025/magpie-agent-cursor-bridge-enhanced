import {createInterface} from 'node:readline';
import {validate, resolveStaleSelection} from './config.js';

// Turn the engine's stderr tail into an actionable startup error. The engine
// used to be blamed on certificate trust for every early exit, which hid a
// database migrated by a newer engine: sqlx refuses to open an unknown future
// migration, and an older engine cannot be downgraded onto that file.
export function engineStartFailureMessage(stderr, code = null, signal = null) {
  const status = signal || (code ?? 'unknown');
  const text = String(stderr || '');
  const migration = /Migration\(VersionMissing\((\d+)\)\)/.exec(text)
    || /migration\s+(\d+)\s+was previously applied but is missing/i.exec(text);
  if (migration) {
    return `bridge engine stopped (${status}): 数据库已被更新版本的引擎迁移（缺少迁移 ${migration[1]}），当前引擎无法降级启动；请升级到最新版插件后重启，或在控制台「强制重置」备份后重建数据库`;
  }
  const lines = text.replace(/\r/g, '\n').split('\n').map((line) => line.trim()).filter(Boolean);
  const detail = [...lines].reverse().find((line) =>
    /^(Error|error|panicked|thread|bridge requires)\b/i.test(line)
    || /trusted CA|certificate/i.test(line)) || lines.at(-1) || '';
  if (!detail) return `bridge engine stopped (${status}); check certificate trust`;
  const certificate = /certificate|trusted ca|证书/i.test(`${text}\n${detail}`);
  return `bridge engine stopped (${status}): ${detail.slice(0, 300)}${certificate ? '; check certificate trust' : ''}`;
}

// The supervisor is the bridge's state machine: it decides when the native
// engine runs, when it restarts, and when Cursor's proxy must be restored.
// Every side effect is injected so each transition can be tested with a fake
// engine; bridge.js owns process wiring (lock, log rotation, signals).
export function createSupervisor({
  spawnEngine,
  publish,
  readSettings,
  readConnection,
  fetchCatalogue,
  writeEffective,
  applyProxy,
  restoreProxy,
  pruneDatabase = null,
  onPrune = () => {},
  // Orca rewrites its own data file on exit, so the console stores the intent
  // and this hook keeps the external file in sync. It is optional and
  // independent of the connection state; failures never stop the engine.
  reconcileOrca = null,
  orcaIntervalMs = 30 * 1000,
  // Optional hook for the Remote-SSH tunnel/profile manager. Called every
  // loop pass (including while paused/disconnected) with the current engine
  // proxy; it must schedule its own work and never block the state machine.
  reconcileRemoteSsh = null,
  // Optional hook that watches the Agents Window daemon and repairs a missing
  // bridge proxy by relaunching Grok Build once the engine reports no active
  // run. Called every loop pass; the hook throttles its own probes and never
  // blocks the state machine.
  reconcileAgentsWindow = null,
  // Bridge-supervised standalone 实时执行 service. Called every loop pass
  // with the current settings and `active` (the engine is running); the
  // manager serialises its own async passes and never blocks the state machine.
  // active=false (disconnected/stopped) stops the service so it cannot keep
  // Cursor's Agent Host daemon alive with the dead bridge proxy (issue #52).
  reconcileExecutionService = null,
  // Bridge-supervised Cloudflare tunnel for the standalone execution service.
  // Same contract as reconcileExecutionService: called every loop pass with the
  // current settings and `active`; the manager serialises its own passes.
  reconcileExecutionTunnel = null,
  onEngineStderr = () => {},
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  isEnding = () => false,
  initialProxyPort = '',
  platformName = process.platform,
  engineReadyTimeoutMs = 30000,
  engineStopTimeoutMs = 12000,
  // A connection file caught mid-rewrite is not a disconnect: while an engine
  // is running, one unreadable poll must not restore Cursor's proxy.
  connectionGraceMs = 5000,
  loopIntervalMs = 2000,
  retentionIntervalMs = 6 * 60 * 60 * 1000,
  retentionInitialDelayMs = 60 * 1000
} = {}) {
  let child = null;
  let ready = null;
  let running = false;
  let runningMode = '';
  let runningSubagentMode = '';
  // The catalogue mode is decided when the engine starts: `false` keeps the
  // bridge-only catalogue, `true` merges Cursor's own models into it.
  let runningShowOfficialModels = false;
  // Agent Review mode is a startup flag in the native engine (the proxy routes
  // bugbot traffic locally only in magpie mode), so a change restarts it.
  let runningAgentReview = '';
  const agentReviewSignature = (value) => JSON.stringify({
    mode: value?.mode || 'official',
    model: value?.model || '',
    budget: value?.budget || 'standard',
    instructions: value?.instructions || ''
  });
  // Auto-Review classifier source, timeouts, retry and backup review are
  // startup flags in the native engine too, so a change restarts it.
  let runningAutoReview = '';
  const autoReviewSignature = (value) => JSON.stringify({
    mode: value?.mode || 'official',
    model: value?.model || '',
    officialTimeoutSeconds: value?.officialTimeoutSeconds ?? 15,
    magpieTimeoutSeconds: value?.magpieTimeoutSeconds ?? 15,
    retryOnce: value?.retryOnce ?? true,
    backup: {
      enabled: Boolean(value?.backup?.enabled),
      model: value?.backup?.model || ''
    },
    plainApprovalOnFailure: Boolean(value?.plainApprovalOnFailure)
  });
  let activeMode = 'default';
  let lastConfig = '';
  let nextRefresh = 0;
  let paused = false;
  let catalogueDownSince = 0;
  let lastModelCount = 0;
  let lastModelPrefs = '';
  let lastEffective = '';
  let preferredProxyPort = initialProxyPort;
  let nextPruneAt = null;
  let pruning = false;
  let nextOrcaAt = null;
  let orcaTakeover = '';
  let reconcilingOrca = false;
  let connectionInvalidSince = 0;
  // Stable text (no timestamp) for a stale selected model so status.json is
  // not rewritten on every poll; cleared as soon as a valid selection returns.
  let selectionWarning = '';
  let lastStaleModel = '';
  // Consecutive engine startup failures back off instead of respawning every
  // two seconds and flooding engine.log with the same crash.
  let startFailures = 0;

  // A child that has exited keeps its exitCode/signalCode; a fake process in
  // tests follows the same contract.
  const exited = (proc) => !!proc && (
    (proc.exitCode !== null && proc.exitCode !== undefined)
    || (proc.signalCode !== null && proc.signalCode !== undefined)
  );
  const engineAlive = () => !!(child && running);
  // publish() always carries the configured mode and the engine's running mode,
  // so the control panel can tell "saved but not applied" apart. A stale
  // selection warning is attached to every published state unless the state
  // itself carries a more specific warning (for example a catalogue outage).
  const update = (state, extra = {}) => publish(state, {mode: activeMode, engineMode: runningMode || null, engineOfficialModels: running ? runningShowOfficialModels : null, ...(selectionWarning && !('warning' in extra) ? {warning: selectionWarning} : {}), ...extra});

  async function terminate(proc) {
    if (!proc || exited(proc)) return;
    try {
      const done = new Promise((resolve) => proc.once('exit', resolve));
      proc.kill('SIGTERM');
      // Clear the grace timer once the engine exits: a lingering referenced
      // timer would keep the supervisor process alive for the full
      // engineStopTimeoutMs after it already published "stopped", making
      // launchd/systemd/console stops look stuck for up to 12 s.
      let graceTimer;
      const grace = new Promise((resolve) => {
        graceTimer = setTimeout(resolve, engineStopTimeoutMs);
        graceTimer.unref?.();
      });
      await Promise.race([done, grace]);
      clearTimeout(graceTimer);
      if (!exited(proc)) {
        proc.kill('SIGKILL');
        await new Promise((resolve) => proc.once('exit', resolve));
      }
    } catch { /* the process is already gone */ }
  }

  async function stop() {
    // Restore before stopping the listener so Cursor does not point at a dead port.
    const old = child;
    child = null;
    ready = null;
    running = false;
    runningMode = '';
    runningSubagentMode = '';
    runningShowOfficialModels = false;
    try {
      return await restoreProxy();
    } finally {
      await terminate(old);
    }
  }

  // Replacing a crashed engine (or applying a mode switch) is not a
  // disconnect. Re-applying Cursor's http.proxy makes Cursor rebuild every
  // transport, which kills the conversation in flight; the replacement engine
  // reuses the recorded port, so the existing proxy stays valid throughout.
  async function restartEngine() {
    const old = child;
    child = null;
    ready = null;
    running = false;
    runningMode = '';
    runningSubagentMode = '';
    runningShowOfficialModels = false;
    await terminate(old);
  }

  async function start(connection, mode, subagentMode, showOfficialModels, rawConnection = '') {
    const serialized = JSON.stringify(connection);
    writeEffective(serialized);
    lastEffective = serialized;
    console.log(`[bridge] starting engine (mode=${mode}, subagent=${subagentMode}, officialModels=${showOfficialModels})`);
    const engine = spawnEngine({mode, subagentMode, showOfficialModels, preferredProxyPort});
    runningMode = mode;
    runningSubagentMode = subagentMode;
    runningShowOfficialModels = showOfficialModels;
    runningAgentReview = agentReviewSignature(connection.agentReview);
    runningAutoReview = autoReviewSignature(connection.autoReview);
    child = engine;
    running = true;
    // Keep the latest engine stderr locally so an early exit can explain why;
    // the injected hook still receives every chunk for engine.log.
    let stderrTail = '';
    engine.stderr?.on('data', (chunk) => {
      stderrTail = `${stderrTail}${String(chunk)}`.slice(-4096);
      try { onEngineStderr(chunk); } catch { /* diagnostics must not break startup */ }
    });
    const startFailure = (message) => {
      const error = new Error(message);
      error.engineStartFailure = true;
      return error;
    };
    engine.once('exit', (code, signal) => {
      if (child === engine) {
        running = false;
        console.error(`[bridge] engine exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
      }
    });
    ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(startFailure('bridge startup timed out')), engineReadyTimeoutMs);
      const finish = (settle, value) => { clearTimeout(timer); settle(value); };
      const lines = createInterface({input: engine.stdout});
      lines.on('line', (line) => {
        try {
          const message = JSON.parse(line);
          if (message.event === 'ready') finish(resolve, message);
        } catch { /* engine diagnostics are not JSON */ }
      });
      engine.once('error', (error) => finish(reject, startFailure(`cannot start bridge engine (${error.code || error.message}); this build ships a ${platformName} engine only when its binary matches the platform`)));
      engine.once('exit', (code, signal) => finish(reject, startFailure(engineStartFailureMessage(stderrTail, code, signal))));
    });
    try { const url = new URL(ready.proxy); if (url.port) preferredProxyPort = url.port; } catch { /* keep the previous port */ }
    try {
      applyProxy(ready.proxy);
    } catch (error) {
      // The engine is already running, so letting the caller retry would spawn
      // and kill it every two seconds while settings.json or the journal stays
      // corrupt. Paused has to be set before the caller's stop(), whose failed
      // restore must not send the next pass back into "engine not running".
      paused = true;
      lastConfig = rawConnection;
      throw error;
    }
    console.log(`[bridge] engine ready pid=${engine.pid} proxy=${ready.proxy}`);
  }

  async function run() {
    try {
      // A settings.json caught mid-write (some programs rewrite it while a
      // proxy switch is in flight) must not crash the supervisor: launchd
      // respawns it into the same failure, which surfaces as "后台监视器未运行"
      // with a stale connected status. stop() retries the restore.
      try {
        await restoreProxy();
      } catch (error) {
        console.error(`[bridge] startup restore skipped: ${error.message}`);
      }
      while (!isEnding()) {
        const config = readSettings();
        activeMode = config.runMode;
        if (reconcileRemoteSsh) {
          try {
            reconcileRemoteSsh({settings: config, proxy: engineAlive() && ready ? ready.proxy : null});
          } catch (error) {
            console.error(`[bridge] remote ssh reconcile failed: ${error.message}`);
          }
        }
        if (reconcileAgentsWindow) {
          try {
            const result = reconcileAgentsWindow({
              settings: config,
              proxy: engineAlive() && ready ? ready.proxy : null,
              backend: engineAlive() && ready ? ready.backend : null
            });
            if (result && typeof result.catch === 'function') {
              result.catch((error) => console.error(`[bridge] agents window reconcile failed: ${error.message}`));
            }
          } catch (error) {
            console.error(`[bridge] agents window reconcile failed: ${error.message}`);
          }
        }
        if (reconcileExecutionService) {
          try {
            const result = reconcileExecutionService({settings: config, active: engineAlive()});
            if (result && typeof result.catch === 'function') {
              result.catch((error) => console.error(`[bridge] execution service reconcile failed: ${error.message}`));
            }
          } catch (error) {
            console.error(`[bridge] execution service reconcile failed: ${error.message}`);
          }
        }
        if (reconcileExecutionTunnel) {
          try {
            const result = reconcileExecutionTunnel({settings: config, active: engineAlive()});
            if (result && typeof result.catch === 'function') {
              result.catch((error) => console.error(`[bridge] execution tunnel reconcile failed: ${error.message}`));
            }
          } catch (error) {
            console.error(`[bridge] execution tunnel reconcile failed: ${error.message}`);
          }
        }
        // Retention is independent of the connection state and must never stall
        // the loop: bridge.js runs the prune in a separate runtime process, and
        // the next pass starts only after the previous one settles. Lite mode
        // has no on-disk database, so there is nothing to retain.
        const tracesDays = Number(config.tracesRetentionDays) || 0;
        const sessionsDays = Number(config.sessionsRetentionDays) || 0;
        const softLimitMB = Number(config.databaseSoftLimitMB) || 0;
        // Capacity budgets (logs/diagnostics/temp dumps) always need the
        // worker, even when both day-based retention scopes are disabled.
        if (pruneDatabase && !pruning && config.runMode !== 'lite') {
          if (nextPruneAt === null) nextPruneAt = now() + retentionInitialDelayMs;
          if (now() >= nextPruneAt) {
            nextPruneAt = now() + retentionIntervalMs;
            pruning = true;
            Promise.resolve()
              .then(() => pruneDatabase({tracesDays, sessionsDays, softLimitMB}))
              .then((result) => onPrune(result))
              .catch((error) => {
                // A locked or busy database is worth retrying sooner than the
                // normal interval; the console still records the failure.
                nextPruneAt = now() + 60 * 60 * 1000;
                // Recording the failure is best effort: an unwritable
                // retention.json must not escape as an unhandled rejection.
                try {
                  onPrune({at: new Date().toISOString(), error: String(error?.message || error)});
                } catch (recordError) {
                  console.error(`[bridge] retention result not recorded: ${recordError.message}`);
                }
              })
              .finally(() => { pruning = false; })
              // .finally() forwards the rejection, so keep the chain settled.
              .catch(() => {});
          }
        }
        // Orca takeover is independent of the connection state too. A saved
        // change applies on the next pass; otherwise the check is throttled
        // because each pass probes a process and may touch an external file.
        // The retry also covers "Orca was running when the user switched".
        const takeover = config.orcaTakeover === 'off' ? 'off' : 'on';
        if (reconcileOrca && !reconcilingOrca
          && (takeover !== orcaTakeover || nextOrcaAt === null || now() >= nextOrcaAt)) {
          orcaTakeover = takeover;
          nextOrcaAt = now() + orcaIntervalMs;
          reconcilingOrca = true;
          Promise.resolve()
            .then(() => reconcileOrca({takeover}))
            .catch(() => { /* the hook owns logging; never stall the loop */ })
            .finally(() => { reconcilingOrca = false; });
        }
        try {
          let raw = await readConnection();
          let connection = null;
          let parseError = null;
          let staleModel = '';
          try {
            connection = validate(JSON.parse(raw));
          } catch (error) {
            parseError = error;
            if (/selected model missing from catalogue/.test(String(error?.message || ''))) {
              // The catalogue still has other models; only the saved selection
              // is stale. Drop the selection and keep the engine, proxy and
              // official models running instead of failing the whole chain.
              const degraded = resolveStaleSelection(raw);
              if (degraded) {
                try {
                  connection = validate(JSON.parse(degraded.text));
                  raw = degraded.text;
                  staleModel = degraded.model;
                  parseError = null;
                } catch { /* fall through to the regular invalid-connection path */ }
              }
            }
          }
          selectionWarning = staleModel
            ? `selected model missing from catalogue: ${staleModel}; reselect the model in Magpie → Agents (other models and official models remain available)`
            : '';
          if (staleModel) {
            if (staleModel !== lastStaleModel) console.warn(`[bridge] ${selectionWarning}`);
            lastStaleModel = staleModel;
          } else {
            lastStaleModel = '';
          }
          if (!connection) {
            // Magpie rewrites connection.json when the model or catalogue
            // changes. One poll that catches the file mid-write (or between
            // unlink and rename) is not a disconnect: tearing the engine down
            // here restores Cursor's proxy and kills the turn in flight.
            if (!connectionInvalidSince) connectionInvalidSince = now();
            if (engineAlive() && now() - connectionInvalidSince < connectionGraceMs) {
              if (now() - connectionInvalidSince <= loopIntervalMs) {
                console.error(`[bridge] connection file is temporarily unusable (${parseError?.message || 'inactive'}); keeping the running engine`);
              }
              await wait(loopIntervalMs);
              continue;
            }
            connectionInvalidSince = 0;
            if (parseError) throw parseError;
            const wasRunning = engineAlive();
            await stop();
            if (wasRunning) console.log('[bridge] connection inactive; engine stopped');
            update('disconnected');
            paused = false;
            lastConfig = '';
          } else if (paused && raw === lastConfig) {
            update('paused', {reason: 'Grok Build 代理设置由其他程序改动；请在 Magpie 中断开后重新连接。'});
          } else {
            connectionInvalidSince = 0;
            const changed = raw !== lastConfig;
            const alive = engineAlive();
            // A saved run mode is applied by restarting the engine once; the
            // supervisor never rewrites effective.json just for a mode switch.
            const modeChanged = alive && runningMode !== config.runMode;
            const subagentModeChanged = alive && runningSubagentMode !== config.subagentMode;
            // The catalogue mode is a startup flag in the native engine, so it
            // shares the restart path with the run modes instead of hot-swapping.
            const officialModelsChanged = alive && runningShowOfficialModels !== Boolean(config.showOfficialModels);
            // Agent Review mode is read by the native engine at startup, so it
            // shares the restart path instead of hot-swapping.
            const agentReviewChanged = alive && runningAgentReview !== agentReviewSignature(config.agentReview);
            // Auto-Review classifier source is read at engine startup too.
            const autoReviewChanged = alive && runningAutoReview !== autoReviewSignature(config.autoReview);
            // The HTTP protocol switch needs no engine restart: applyProxy
            // rewrites the two Cursor settings keys every pass, Grok Build
            // hot-swaps its transport, and bridge.js reloads the grok-agents
            // daemon when necessary. The engine always follows the client.
            // Display names, menu order, hidden models and per-model request
            // formats live in bridge-settings.json: a change rewrites
            // effective.json and the engine hot-swaps the catalogue, so neither
            // Cursor nor the running conversation restarts.
            const modelPrefsSignature = JSON.stringify({
              names: config.modelNames || {},
              order: config.modelOrder || [],
              hidden: config.modelHidden || [],
              endpoints: config.modelEndpoints || {},
              presets: config.modelPresets || {}
            });
            const modelPrefsChanged = modelPrefsSignature !== lastModelPrefs;
            if (changed || now() >= nextRefresh || !alive || modeChanged || subagentModeChanged || officialModelsChanged || agentReviewChanged || autoReviewChanged || modelPrefsChanged) {
              let effective = null;
              let failure = null;
              try {
                effective = await fetchCatalogue(connection, config);
              } catch (error) {
                failure = error;
              }
              nextRefresh = now() + config.refreshSeconds * 1000;
              if (failure) {
                if (!catalogueDownSince) {
                  catalogueDownSince = now();
                  console.error(`[bridge] Magpie catalogue unavailable: ${failure.message}`);
                }
                const downFor = now() - catalogueDownSince;
                // A rolling "for Ns" counter would change the status signature
                // on every poll, rewriting status.json, agent-env and the grok
                // config every two seconds. The outage start time is stable for
                // the whole episode and still tells the user since when.
                const unavailable = `Magpie gateway unavailable since ${new Date(catalogueDownSince).toISOString()}: ${failure.message}`;
                if (engineAlive() && ready) {
                  // The running engine still has the last complete catalogue
                  // and keeps serving. Stopping it would restore the proxy and
                  // rebuild every Cursor transport mid-conversation, which is
                  // exactly the "断开" this branch used to cause.
                  update(lastModelCount ? 'connected' : 'standby', {
                    model: connection.model || null,
                    models: lastModelCount,
                    proxy: ready.proxy,
                    backend: ready.backend,
                    pid: child.pid,
                    warning: unavailable
                  });
                  await wait(2000);
                  continue;
                }
                // No engine is running, so there is no conversation to
                // protect: fall back to Cursor's own backend once the outage
                // outlasts the configured grace window.
                if (downFor >= config.gatewayGraceSeconds * 1000) throw failure;
                update('error', {reason: unavailable});
                await wait(2000);
                continue;
              }
              if (catalogueDownSince) {
                catalogueDownSince = 0;
                console.log('[bridge] Magpie catalogue recovered');
              }
              if (!engineAlive() || modeChanged || subagentModeChanged || officialModelsChanged || agentReviewChanged || autoReviewChanged) {
                if (!engineAlive()) console.log('[bridge] engine is not running; restarting in place');
                else console.log('[bridge] restarting engine for a settings change');
                await restartEngine();
                await start(effective, config.runMode, config.subagentMode, Boolean(config.showOfficialModels), raw);
                startFailures = 0;
              } else {
                const serialized = JSON.stringify(effective);
                if (serialized !== lastEffective) {
                  writeEffective(serialized);
                  lastEffective = serialized;
                }
              }
              lastConfig = raw;
              paused = false;
              lastModelCount = effective.models.length;
              lastModelPrefs = modelPrefsSignature;
              update(effective.models.length ? 'connected' : 'standby', {
                model: connection.model || null,
                models: effective.models.length,
                proxy: ready.proxy,
                backend: ready.backend,
                pid: child.pid
              });
            }
            try {
              applyProxy(ready.proxy);
            } catch (error) {
              // Enter the paused state before restoring: settings.json and the
              // journal may both be unreadable, and a failing restore must not
              // send the next pass back into "engine is not running; restart"
              // every two seconds.
              paused = true;
              lastConfig = raw;
              try {
                await stop();
              } catch (stopError) {
                console.error(`[bridge] stop after proxy failure failed: ${stopError.message}`);
              }
              throw error;
            }
          }
        } catch (error) {
          try { await stop(); } catch { /* keep the journal for recovery after malformed settings are fixed */ }
          startFailures = error?.engineStartFailure ? startFailures + 1 : 0;
          console.error(`[bridge] error: ${error.message}`);
          update('error', {reason: error.message});
        }
        if (!isEnding()) {
          const retryDelay = startFailures > 0
            ? Math.min(30000, loopIntervalMs * 2 ** Math.min(startFailures - 1, 4))
            : loopIntervalMs;
          await wait(retryDelay);
        }
      }
    } finally {
      try {
        await stop();
      } catch (error) {
        console.error(`[bridge] stop failed: ${error.message}`);
      }
      console.log('[bridge] supervisor stopped');
      update('stopped');
    }
  }

  return {run, stop};
}
