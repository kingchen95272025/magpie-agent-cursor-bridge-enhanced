import {
  assert,
  createRealEngine,
  errorReply,
  runReport,
  runText,
  textReply,
  untestedCommon
} from './helpers.mjs';
import {heartbeatThenTextReply, midStreamDisconnectReply, usageOnlyReply} from '../../harness/mock-gateway.mjs';

// C3/C4 cross-layer: a real engine binary talks to a scripted mock Magpie
// gateway. Verifies retry classification, retry count, partial output across
// a mid-stream disconnect, usage-only streams and TTFR excluding heartbeats.

export default {
  id: 'real-engine-injection',
  title: 'Real engine fault-injection matrix (C3/C4)',
  async run() {
    const real = await createRealEngine({
      responses: [
        textReply('nightly ok', {delayMs: 120}),
        errorReply(429, 'rate limited'),
        textReply('recovered after 429'),
        errorReply(401, 'invalid api key'),
        midStreamDisconnectReply('partial '),
        textReply('recovered'),
        usageOnlyReply(),
        heartbeatThenTextReply('heartbeat excluded', {heartbeatMs: 300, gapMs: 50})
      ]
    });
    if (!real) {
      return {status: 'skipped', error: 'no engine binary available (set CURSOR_BRIDGE_ENGINE_BIN)'};
    }
    const samples = [];
    const dbPath = `${real.dataDir}/bridge.db`;
    const hits = () => real.gateway.responseHits();
    try {
      // 1. Normal delayed response: TTFR follows the injected delay.
      let before = hits();
      const normal = await runText(real, {
        runId: 'inject-normal',
        conversationId: 'inject-normal-conv',
        text: 'hello normal'
      });
      assert(normal.text === 'nightly ok', `normal text: ${JSON.stringify(normal.text)}`);
      assert(normal.turnEnded, 'normal run ended');
      assert(hits() - before === 1, 'normal run used one gateway call');
      const normalReport = await runReport(real.ready.backend, dbPath, 'inject-normal');
      assert(normalReport.report, `normal run report missing: ${JSON.stringify(normalReport)}`);
      const normalCall = normalReport.report.llm_calls[0];
      assert(normalCall?.status === 'completed', `normal call status: ${normalCall?.status}`);
      assert(normalCall.ttfr_ms >= 100, `normal ttfr must include the 120ms delay: ${normalCall.ttfr_ms}`);
      assert(normalCall.ttfb_ms < 150, `normal ttfb arrived early: ${normalCall.ttfb_ms}`);
      samples.push({
        name: 'normal-delayed',
        text: normal.text,
        hits: 1,
        ttfbMs: normalCall.ttfb_ms,
        ttfrMs: normalCall.ttfr_ms,
        durationMs: normal.durationMs
      });

      // 2. 429 retries once, then completes.
      before = hits();
      const rateLimited = await runText(real, {
        runId: 'inject-429',
        conversationId: 'inject-429-conv',
        text: 'hello 429'
      });
      assert(rateLimited.text === 'recovered after 429', `429 text: ${JSON.stringify(rateLimited.text)}`);
      assert(!rateLimited.errorCode, `429 recovered without error: ${JSON.stringify(rateLimited.error)}`);
      assert(hits() - before === 2, `429 must retry exactly once (hits=${hits() - before})`);
      assert(rateLimited.durationMs >= 4500, `429 backoff waited: ${rateLimited.durationMs}ms`);
      const rateReport = await runReport(real.ready.backend, dbPath, 'inject-429');
      const rateCalls = rateReport.report?.llm_calls ?? [];
      assert(rateCalls.length === 2, `429 attempts recorded: ${rateCalls.length}`);
      assert(rateCalls[0].status === 'error' && rateCalls[0].http_status === 429, `429 first attempt: ${JSON.stringify(rateCalls[0])}`);
      assert(rateCalls[1].status === 'completed' && rateCalls[1].http_status === 200, `429 second attempt: ${JSON.stringify(rateCalls[1])}`);
      samples.push({
        name: '429-retry-once',
        hits: 2,
        attempts: rateCalls.length,
        firstStatus: rateCalls[0].http_status,
        durationMs: rateLimited.durationMs
      });

      // 3. 401 fails fast without retry and reports a classified provider error.
      before = hits();
      const rejected = await runText(real, {
        runId: 'inject-401',
        conversationId: 'inject-401-conv',
        text: 'hello 401'
      });
      assert(rejected.errorCode === 'unavailable', `401 error code: ${rejected.errorCode}`);
      assert(hits() - before === 1, `401 must not retry (hits=${hits() - before})`);
      assert(rejected.durationMs < 3000, `401 failed fast: ${rejected.durationMs}ms`);
      const rejectReport = await runReport(real.ready.backend, dbPath, 'inject-401');
      const rejectCalls = rejectReport.report?.llm_calls ?? [];
      assert(rejectCalls.length === 1, `401 attempts recorded: ${rejectCalls.length}`);
      assert(rejectCalls[0].http_status === 401, `401 status recorded: ${rejectCalls[0].http_status}`);
      assert(
        String(rejectCalls[0].error_message || '').includes('401'),
        `401 error message: ${rejectCalls[0].error_message}`
      );
      samples.push({
        name: '401-fail-fast',
        hits: 1,
        errorCode: rejected.errorCode,
        httpStatus: rejectCalls[0].http_status,
        durationMs: rejected.durationMs
      });

      // 4. Mid-stream disconnect keeps partial output visible and retries once.
      before = hits();
      const disconnected = await runText(real, {
        runId: 'inject-disconnect',
        conversationId: 'inject-disconnect-conv',
        text: 'hello disconnect'
      });
      assert(
        disconnected.text === 'partial recovered',
        `partial output across retry: ${JSON.stringify(disconnected.text)}`
      );
      assert(!disconnected.errorCode, `disconnect recovered: ${JSON.stringify(disconnected.error)}`);
      assert(hits() - before === 2, `disconnect must retry once (hits=${hits() - before})`);
      assert(disconnected.durationMs >= 4500, `disconnect retry backoff waited: ${disconnected.durationMs}ms`);
      const disconnectReport = await runReport(real.ready.backend, dbPath, 'inject-disconnect');
      const disconnectCalls = disconnectReport.report?.llm_calls ?? [];
      assert(disconnectCalls.length === 2, `disconnect attempts recorded: ${disconnectCalls.length}`);
      assert(disconnectCalls[0].status === 'error', `disconnect first attempt: ${disconnectCalls[0].status}`);
      assert(disconnectCalls[0].ttfr_ms !== null, 'partial text counts as a valid response');
      assert(disconnectCalls[1].status === 'completed', `disconnect second attempt: ${disconnectCalls[1].status}`);
      samples.push({
        name: 'mid-stream-disconnect',
        hits: 2,
        partialVisible: disconnected.text,
        firstTtfrMs: disconnectCalls[0].ttfr_ms,
        durationMs: disconnected.durationMs
      });

      // 5. Usage + completion without content: no visible response, no error.
      before = hits();
      const usageOnly = await runText(real, {
        runId: 'inject-usage-only',
        conversationId: 'inject-usage-only-conv',
        text: 'hello usage only'
      });
      assert(usageOnly.text === '', `usage-only produced text: ${JSON.stringify(usageOnly.text)}`);
      assert(!usageOnly.errorCode, `usage-only must not error: ${JSON.stringify(usageOnly.error)}`);
      assert(hits() - before === 1, 'usage-only used one gateway call');
      const usageReport = await runReport(real.ready.backend, dbPath, 'inject-usage-only');
      const usageCalls = usageReport.report?.llm_calls ?? [];
      assert(usageCalls.length === 1 && usageCalls[0].status === 'completed', `usage call: ${JSON.stringify(usageCalls)}`);
      assert(usageCalls[0].ttfr_ms === null, `usage-only ttfr must be null: ${usageCalls[0].ttfr_ms}`);
      samples.push({
        name: 'usage-and-done-only',
        hits: 1,
        text: usageOnly.text,
        ttfrMs: usageCalls[0].ttfr_ms
      });

      // 6. Heartbeat comments are excluded from TTFR (first text after 300ms).
      before = hits();
      const heartbeat = await runText(real, {
        runId: 'inject-heartbeat-ttfr',
        conversationId: 'inject-heartbeat-ttfr-conv',
        text: 'hello heartbeat'
      });
      assert(heartbeat.text === 'heartbeat excluded', `heartbeat text: ${JSON.stringify(heartbeat.text)}`);
      assert(hits() - before === 1, 'heartbeat run used one gateway call');
      const heartbeatReport = await runReport(real.ready.backend, dbPath, 'inject-heartbeat-ttfr');
      const heartbeatCall = heartbeatReport.report?.llm_calls?.[0];
      assert(heartbeatCall?.status === 'completed', `heartbeat call: ${JSON.stringify(heartbeatCall)}`);
      assert(
        heartbeatCall.ttfr_ms >= 250,
        `heartbeat wait must not count as first valid response: ttfr ${heartbeatCall.ttfr_ms}ms`
      );
      assert(heartbeatCall.ttfb_ms < 250, `heartbeat headers arrived early: ${heartbeatCall.ttfb_ms}ms`);
      samples.push({
        name: 'heartbeat-excluded-from-ttfr',
        injectedHeartbeatMs: 300,
        ttfbMs: heartbeatCall.ttfb_ms,
        ttfrMs: heartbeatCall.ttfr_ms,
        ttftMs: heartbeatCall.ttft_ms,
        durationMs: heartbeat.durationMs
      });

      return {status: 'pass', samples, untested: [...untestedCommon]};
    } finally {
      await real.cleanup();
    }
  }
};
