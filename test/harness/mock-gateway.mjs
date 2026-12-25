import http from 'node:http';

// Minimal Magpie gateway double for cross-layer and random-operation tests.
// Serves GET /v1/models and counts requests; `delayMs` and `failFirst` let
// tests simulate a slow or failing catalogue without a real gateway.
export async function createMockGateway({
  models = [{id: 'group/opus', name: 'group/opus'}],
  delayMs = 0,
  status = 200,
  failFirst = 0
} = {}) {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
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
      if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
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
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    base: `http://127.0.0.1:${port}`,
    port,
    requests: () => requests,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    })
  };
}
