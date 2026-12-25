import http from 'node:http';

// Magpie gateway double for cross-layer, fault-injection and random-operation
// tests (issue #62). Serves the model catalogue (`GET /v1/models`) and an
// OpenAI Responses-compatible streaming endpoint (`POST /v1/responses`) whose
// replies are scripted per scenario: status errors, delayed first bytes,
// comment heartbeats, usage-only completions and mid-stream disconnects.

export function responsesTextSteps(text, {delayMs = 0, usage = null} = {}) {
  const steps = [];
  if (delayMs > 0) steps.push({sleep: delayMs});
  if (text) steps.push({data: {type: 'response.output_text.delta', delta: text}});
  steps.push({data: {type: 'response.output_text.done', text}});
  steps.push({
    data: {
      type: 'response.completed',
      response: {usage: usage || {input_tokens: 12, output_tokens: 4, total_tokens: 16}}
    }
  });
  steps.push({done: true});
  return steps;
}

/** Normal completed text reply; `delayMs` waits before the first text event. */
export function textReply(text, {delayMs = 0, usage = null} = {}) {
  return {steps: responsesTextSteps(text, {delayMs, usage})};
}

/** Error reply with a JSON body (used for 429/500/401 injections). */
export function errorReply(status, message = 'mock gateway error') {
  return {status, body: JSON.stringify({error: {message, type: 'mock_gateway_error'}})};
}

/** SSE stream of comment heartbeats that never completes on its own. */
export function heartbeatOnlyReply({count = 20, gapMs = 40} = {}) {
  const steps = [];
  for (let index = 0; index < count; index += 1) {
    steps.push({sleep: gapMs}, {comment: 'keep-alive'});
  }
  steps.push({done: true});
  return {steps};
}

/** Heartbeat comments followed by a completed text reply. */
export function heartbeatThenTextReply(text, {heartbeatMs = 300, gapMs = 50} = {}) {
  const steps = [];
  const beats = Math.max(1, Math.round(heartbeatMs / gapMs));
  for (let index = 0; index < beats; index += 1) {
    steps.push({comment: 'keep-alive'}, {sleep: gapMs});
  }
  steps.push(...responsesTextSteps(text));
  return {steps};
}

/** Usage + completion without any content event. */
export function usageOnlyReply() {
  return {
    steps: [
      {
        data: {
          type: 'response.completed',
          response: {usage: {input_tokens: 12, output_tokens: 0, total_tokens: 12}}
        }
      },
      {done: true}
    ]
  };
}

/** Streams partial text and then resets the connection mid-body. */
export function midStreamDisconnectReply(partial = 'partial ', {afterMs = 100} = {}) {
  return {
    steps: [
      {data: {type: 'response.output_text.delta', delta: partial}},
      {sleep: afterMs},
      {disconnect: true}
    ]
  };
}

/** Sleeps before writing any response headers (no first packet). */
export function stallReply(ms = 5000) {
  return {stallMs: ms, body: 'late'};
}

function normalizeReply(spec) {
  if (typeof spec === 'string') return textReply(spec);
  if (!spec) return null;
  if (spec.steps) return spec;
  if (spec.text !== undefined && spec.status === undefined) return textReply(spec.text, spec);
  return spec;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function createMockGateway({
  models = [{id: 'group/opus', name: 'group/opus'}],
  delayMs = 0,
  status = 200,
  failFirst = 0,
  responses = []
} = {}) {
  let requests = 0;
  let responseHits = 0;
  const responseScript = [];
  let lastResponse = null;
  const recorded = [];
  const recordedResponses = [];
  let lastResponseSpec = null;

  const queue = (spec) => {
    const reply = normalizeReply(spec);
    if (!reply) throw new Error('invalid mock response reply');
    lastResponse = reply;
    responseScript.push(reply);
    return reply;
  };
  for (const spec of responses) queue(spec);

  const nextResponse = () => {
    if (responseScript.length) return responseScript.shift();
    return lastResponse;
  };

  const handleResponse = async (req, res, body) => {
    res.on('error', () => { /* client cancelled mid-stream */ });
    responseHits += 1;
    let parsed = null;
    try {
      parsed = JSON.parse(body.toString('utf8'));
    } catch {
      parsed = null;
    }
    const record = {method: req.method, url: req.url, headers: req.headers, body: parsed};
    recordedResponses.push(record);
    lastResponseSpec = nextResponse();
    const spec = lastResponseSpec;
    if (!spec) {
      res.writeHead(500, {'content-type': 'application/json'});
      res.end(JSON.stringify({error: {message: 'mock gateway has no scripted response'}}));
      return;
    }
    if (spec.stallMs) await sleep(spec.stallMs);
    const statusCode = spec.status ?? 200;
    if (spec.status && spec.status !== 200) {
      res.writeHead(spec.status, {'content-type': 'application/json'});
      res.end(spec.body ?? JSON.stringify({error: {message: 'mock gateway error'}}));
      return;
    }
    if (spec.body !== undefined && !spec.steps) {
      res.writeHead(statusCode, {'content-type': 'text/plain'});
      res.end(spec.body);
      return;
    }
    res.writeHead(statusCode, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive'
    });
    res.flushHeaders?.();
    for (const step of spec.steps ?? []) {
      if (step.sleep) await sleep(step.sleep);
      if (step.comment !== undefined) {
        res.write(`: ${step.comment}\n\n`);
      }
      if (step.data !== undefined) {
        res.write(`data: ${JSON.stringify(step.data)}\n\n`);
      }
      if (step.raw !== undefined) res.write(step.raw);
      if (step.done) res.write('data: [DONE]\n\n');
      if (step.disconnect) {
        res.destroy();
        return;
      }
    }
    res.end();
  };

  const server = http.createServer((req, res) => {
    requests += 1;
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const path = (req.url || '').split('?')[0];
      if (req.method === 'POST' && (path === '/v1/responses' || path.endsWith('/responses'))) {
        await handleResponse(req, res, body);
        return;
      }
      recorded.push({method: req.method, url: req.url, body: body.toString('utf8')});
      const respond = () => {
        if (requests <= failFirst) {
          res.writeHead(503, {'content-type': 'application/json'});
          res.end(JSON.stringify({error: 'mock gateway unavailable'}));
          return;
        }
        if (status !== 200) {
          res.writeHead(status, {'content-type': 'application/json'});
          res.end(JSON.stringify({error: `mock gateway HTTP ${status}`}));
          return;
        }
        if (req.method === 'GET' && path.startsWith('/v1/models')) {
          res.writeHead(200, {'content-type': 'application/json'});
          res.end(JSON.stringify({
            object: 'list',
            data: models.map((model) => (typeof model === 'string' ? {id: model, object: 'model'} : model))
          }));
          return;
        }
        res.writeHead(404, {'content-type': 'application/json'});
        res.end(JSON.stringify({error: 'not found'}));
      };
      if (delayMs > 0) setTimeout(respond, delayMs);
      else respond();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    base: `http://127.0.0.1:${port}`,
    port,
    requests: () => requests,
    responseHits: () => responseHits,
    responses: () => recordedResponses.slice(),
    recorded: () => recorded.slice(),
    lastResponseSpec: () => lastResponseSpec,
    pushResponse: queue,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    })
  };
}
