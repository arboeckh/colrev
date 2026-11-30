import * as http from 'http';

/** Headers of one connection, which the agentixxx gateway does not pass on. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

const passOn = (headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => !HOP_BY_HOP.has(name)));

/**
 * What stands between a viewer and the preview: agentixxx's gateway, and
 * Cloudflare with its two limits: the time until a response starts, and a
 * request body's size. They are read at each request.
 */
export function startGateway(target: number, limits: { ms: number; body: number }) {
  const server = http.createServer((req, res) => {
    if (Number(req.headers['content-length'] ?? 0) > limits.body) {
      req.resume();
      res.writeHead(413).end('Payload Too Large');
      return;
    }
    const upstream = http.request({
      host: '127.0.0.1',
      // One connection a request: a kept one that a refused upload broke would fail the next.
      agent: false,
      port: target,
      method: req.method,
      path: req.url,
      headers: { ...passOn(req.headers), 'x-forwarded-proto': 'https' },
    });
    const timer = setTimeout(() => {
      if (res.headersSent) return;
      res.writeHead(524).end('A timeout occurred');
      upstream.destroy();
    }, limits.ms);
    upstream.on('response', (answer) => {
      clearTimeout(timer);
      if (res.headersSent) return answer.resume();
      res.writeHead(answer.statusCode ?? 502, passOn(answer.headers));
      return answer.pipe(res);
    });
    upstream.on('error', () => {
      clearTimeout(timer);
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end('Not answering');
    });
    res.on('close', () => {
      clearTimeout(timer);
      if (!res.writableFinished) upstream.destroy();
    });
    req.pipe(upstream);
  });
  server.listen(0, 'localhost');
  return server;
}
