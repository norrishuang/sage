// Runs a Workbench page against a fake upstream behind the local login proxy, as one fixture identity.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { problem } from '../ui/views.mjs';
import { proxy } from './workbench-proxy.mjs';

export async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return server.address().port;
}

// respond(call, calls) returns [status, body] or nothing for 404.
export async function launch(t, { subject = 'admin', base, respond }) {
  const calls = [];
  const upstream = await listen(t, createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const call = { method: req.method, url: req.url, path: req.url.startsWith(base) ? req.url.slice(base.length) : req.url,
      body: body ? JSON.parse(body) : undefined };
    calls.push(call);
    const [status, reply] = respond(call, calls) ?? [404, { error: { code: 'NOT_FOUND' } }];
    res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'req-' + calls.length }).end(JSON.stringify(reply));
  }));
  const origin = 'http://127.0.0.1:' + await listen(t, proxy(upstream, undefined, subject));
  const controller = new AbortController();
  t.after(() => controller.abort());
  const events = [];
  async function api(path, body, method = 'POST') {
    const response = await fetch(origin + base + path, { signal: controller.signal,
      headers: { 'sec-fetch-site': 'same-origin', ...(body ? { origin, 'content-type': 'application/json' } : {}) },
      ...(body ? { method, body: JSON.stringify(body) } : {}) });
    const reply = await response.json();
    if (response.ok) return reply;
    throw Object.assign(new Error(reply.error.code), { ...reply.error, status: response.status,
      requestId: response.headers.get('x-request-id') });
  }
  const actions = { signal: controller.signal, read: path => api(path), write: api, error: problem,
    refresh: notice => events.push(['refresh', notice]), open: (href, notice) => events.push(['open', href, ...(notice ? [notice] : [])]) };
  return { origin, calls, events, controller, actions, writes: () => calls.filter(call => call.method !== 'GET') };
}

// Sends a raw write through the proxy and returns the status.
export async function rawWrite(port, method, path, { body = '{}', headers } = {}) {
  const origin = 'http://127.0.0.1:' + port;
  const response = await fetch(origin + path, { method, body,
    headers: { origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...headers } });
  await response.arrayBuffer();
  return response.status;
}
