import http from 'node:http';
import {
  assert,
  createRealEngine,
  engineCa,
  errorReply,
  httpRequest,
  proxyProbe,
  runReport,
  runText,
  textReply,
  untestedCommon
} from './helpers.mjs';

// C1/C5 cross-layer: the same probe group runs through the official direct
// path, the real engine's official passthrough (CURSOR_BRIDGE_OFFICIAL_UPSTREAM
// pointing at a loopback stand-in) and the BYOK path. Also records the actual
// HTTP versions negotiated with the engine backend and the MITM proxy.

async function startOfficialMock() {
  const recorded = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = JSON.parse(bodyText);
      } catch {
        body = bodyText;
      }
      const url = new URL(req.url, 'http://127.0.0.1');
      recorded.push({
        method: req.method,
        path: url.pathname,
        query: url.search ? url.search.slice(1) : null,
        headers: req.headers,
        body
      });
      const respond = () => {
        if (url.pathname === '/probe/echo') {
          res.writeHead(200, {'content-type': 'application/json'});
          res.end(JSON.stringify({ok: true, path: 'echo'}));
          return;
        }
        if (url.pathname === '/probe/error') {
          res.writeHead(429, {'content-type': 'application/json'});
          res.end(JSON.stringify({error: {message: 'official rate limit'}}));
          return;
        }
        if (url.pathname === '/probe/slow') {
          res.writeHead(200, {'content-type': 'text/plain'});
          res.end('late');
          return;
        }
        res.writeHead(404, {'content-type': 'application/json'});
        res.end(JSON.stringify({error: 'not found'}));
      };
      if (url.pathname === '/probe/slow') setTimeout(respond, 80);
      else respond();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    base: `http://127.0.0.1:${port}`,
    requests: () => recorded.slice(),
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    })
  };
}

export default {
  id: 'three-way',
  title: 'Three-way comparison: official direct / passthrough / BYOK (C1/C5)',
  async run() {
    const official = await startOfficialMock();
    let real = null;
    try {
      real = await createRealEngine({
        responses: [textReply('byok-three-way-ok'), errorReply(401, 'invalid api key')],
        env: {CURSOR_BRIDGE_OFFICIAL_UPSTREAM: official.base}
      });
      if (!real) {
        return {status: 'skipped', error: 'no engine binary available (set CURSOR_BRIDGE_ENGINE_BIN)'};
      }
      const backend = real.ready.backend;
      const probe = (base, path, {method = 'POST', body, headers = {}} = {}) =>
        httpRequest(`${base}${path}`, {method, headers, body});
      const samples = [];

      // --- Group 1: 200 echo through direct and passthrough.
      const probeBody = JSON.stringify({probe: 1});
      const directOk = await probe(official.base, '/probe/echo?tag=alpha', {
        method: 'POST',
        body: probeBody,
        headers: {'content-type': 'application/json', 'x-probe': '1'}
      });
      const passOk = await probe(backend, '/probe/echo?tag=alpha', {
        method: 'POST',
        body: probeBody,
        headers: {'content-type': 'application/json', 'x-probe': '1'}
      });
      assert(directOk.status === 200, `direct probe status: ${directOk.status}`);
      assert(passOk.status === 200, `passthrough probe status: ${passOk.status} (official hits=${official.requests().length})`);
      assert(passOk.body === directOk.body, `passthrough body mismatch: ${passOk.body} vs ${directOk.body}`);
      const forwarded = official.requests().find((entry) => entry.path === '/probe/echo' && entry.headers['x-probe'] === '1' && official.requests().indexOf(entry) > 0);
      assert(forwarded, `official mock saw no forwarded probe: ${JSON.stringify(official.requests())}`);
      assert(forwarded.query === 'tag=alpha', `forwarded query: ${forwarded.query}`);
      assert(forwarded.headers['x-probe'] === '1', 'forwarded custom header');
      assert(forwarded.body?.probe === 1, `forwarded body: ${JSON.stringify(forwarded.body)}`);

      // --- Group 2: 429 propagation through both paths.
      const directError = await probe(official.base, '/probe/error', {
        method: 'POST',
        body: JSON.stringify({probe: 'error'}),
        headers: {'content-type': 'application/json'}
      });
      const passError = await probe(backend, '/probe/error', {
        method: 'POST',
        body: JSON.stringify({probe: 'error'}),
        headers: {'content-type': 'application/json'}
      });
      assert(directError.status === 429, `direct 429 status: ${directError.status}`);
      assert(passError.status === 429, `passthrough 429 status: ${passError.status}`);
      assert(passError.body === directError.body, 'passthrough error body relayed');

      // --- Group 3: upstream wait vs passthrough overhead (80ms injected).
      const directSlow = await probe(official.base, '/probe/slow', {method: 'GET'});
      const passSlow = await probe(backend, '/probe/slow', {method: 'GET'});
      assert(directSlow.status === 200 && passSlow.status === 200, 'slow probes succeed');
      assert(directSlow.durationMs >= 70, `direct slow probe waited: ${directSlow.durationMs}ms`);
      assert(passSlow.durationMs >= 70, `passthrough slow probe waited: ${passSlow.durationMs}ms`);
      const overheadMs = passSlow.durationMs - directSlow.durationMs;

      // --- Group 4: BYOK run + tools list + 401 classification.
      const byok = await runText(real, {
        runId: 'three-way-byok',
        conversationId: 'three-way-conv',
        text: 'hello byok'
      });
      assert(byok.text === 'byok-three-way-ok', `BYOK text: ${JSON.stringify(byok.text)}`);
      assert(!byok.errorCode, `BYOK error: ${JSON.stringify(byok.error)}`);
      const providerRequests = real.gateway.responses();
      assert(providerRequests.length >= 1, 'BYOK gateway received a request');
      const tools = (providerRequests[0].body?.tools ?? [])
        .map((tool) => tool?.name)
        .filter((name) => typeof name === 'string');
      for (const expected of ['Shell', 'Read', 'Task']) {
        assert(tools.includes(expected), `BYOK tool list must include ${expected}: ${tools.join(',')}`);
      }
      const byokReport = await runReport(backend, `${real.dataDir}/bridge.db`, 'three-way-byok');
      const byokCall = byokReport.report?.llm_calls?.[0];
      assert(byokCall?.status === 'completed', `BYOK call: ${JSON.stringify(byokCall)}`);

      const byokError = await runText(real, {
        runId: 'three-way-byok-401',
        conversationId: 'three-way-byok-401-conv',
        text: 'hello byok error'
      });
      assert(byokError.errorCode === 'unavailable', `BYOK 401 error code: ${byokError.errorCode}`);
      assert(real.gateway.responses().length === 2, 'BYOK 401 used one gateway call');
      const byokErrorReport = await runReport(backend, `${real.dataDir}/bridge.db`, 'three-way-byok-401');
      const byokErrorCall = byokErrorReport.report?.llm_calls?.[0];
      assert(
        String(byokErrorCall?.error_message || '').includes('401'),
        `BYOK 401 detail: ${byokErrorCall?.error_message}`
      );

      // --- Group 5: actual HTTP versions (backend h1 + MITM proxy h1/h2).
      const backendProbe = await httpRequest(new URL('/__byok-api__/runs', backend).toString());
      assert(backendProbe.status === 200, `runs endpoint status: ${backendProbe.status}`);
      const ca = engineCa(real);
      const localPath = '/aiserver.v1.AiService/GetServerConfig';
      const proxyH1 = await proxyProbe({
        proxyUrl: real.ready.proxy,
        ca,
        probePath: localPath,
        protocol: 'h1'
      });
      const proxyH2 = await proxyProbe({
        proxyUrl: real.ready.proxy,
        ca,
        probePath: localPath,
        protocol: 'h2'
      });
      assert(proxyH1.status === 200, `proxy h1 probe status: ${proxyH1.status}`);
      assert(proxyH1.alpn === 'http/1.1', `proxy h1 ALPN: ${proxyH1.alpn}`);
      assert(proxyH2.status === 200, `proxy h2 probe status: ${proxyH2.status}`);
      assert(proxyH2.alpn === 'h2', `proxy h2 ALPN: ${proxyH2.alpn}`);

      samples.push({
        name: 'three-way-probe-group',
        direct: {
          status: directOk.status,
          httpVersion: directOk.httpVersion,
          errorStatus: directError.status,
          slowMs: directSlow.durationMs
        },
        passthrough: {
          status: passOk.status,
          httpVersion: passOk.httpVersion,
          errorStatus: passError.status,
          slowMs: passSlow.durationMs,
          forwardedPath: forwarded.path,
          forwardedQuery: forwarded.query
        },
        byok: {
          text: byok.text,
          httpVersion: byok.httpVersion,
          toolCount: tools.length,
          tools,
          ttfrMs: byokCall.ttfr_ms,
          errorCode: byokError.errorCode,
          errorDetail: byokErrorCall?.error_message
        },
        timing: {
          injectedUpstreamMs: 80,
          directMs: directSlow.durationMs,
          passthroughMs: passSlow.durationMs,
          overheadMs
        },
        httpVersions: {
          directBackend: directOk.httpVersion,
          engineBackend: backendProbe.httpVersion,
          proxyH1: proxyH1.alpn,
          proxyH2: proxyH2.alpn
        }
      });

      return {
        status: 'pass',
        samples,
        untested: [
          ...untestedCommon,
          'Official upstream HTTP/2 forwarding through the MITM proxy is not exercised; h2 negotiation is asserted on a locally handled Cursor path and upstream passthrough runs over the engine backend.'
        ]
      };
    } finally {
      if (real) await real.cleanup();
      await official.close();
    }
  }
};
