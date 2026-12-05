'use strict';
// Minimal fake of the Anthropic Messages API (SSE + JSON) for offline tests.
const http = require('http');

function startMock({ chunks = ['Olá', ', banca.'], usage, status = 200, errorBody, delayMs = 0 } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      const json = body ? JSON.parse(body) : {};
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: json });
      if (status !== 200) {
        res.writeHead(status, { 'content-type': 'application/json', 'retry-after': '7' });
        res.end(JSON.stringify(errorBody || { type: 'error', error: { type: 'api_error', message: 'boom' } }));
        return;
      }
      if (req.url.startsWith('/v1/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-5-5', type: 'model' }], has_more: false, first_id: 'claude-sonnet-5-5', last_id: 'claude-sonnet-5-5' }));
        return;
      }
      const u = usage || { input_tokens: 40, cache_read_input_tokens: 22000, cache_creation_input_tokens: 0, output_tokens: 12 };
      const msg = { id: 'msg_1', type: 'message', role: 'assistant', model: json.model, content: [], stop_reason: null, stop_sequence: null, usage: { ...u, output_tokens: 0 } };
      if (!json.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...msg, content: [], stop_reason: 'max_tokens', usage: { ...u, output_tokens: 0 } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
      send('message_start', { message: msg });
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      for (const c of chunks) {
        if (delayMs) await new Promise(r => setTimeout(r, delayMs));
        if (res.destroyed) return;
        send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: c } });
      }
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: u.output_tokens } });
      send('message_stop', {});
      res.end();
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    resolve({ url: `http://127.0.0.1:${port}`, requests, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }) });
  }));
}

module.exports = { startMock };
