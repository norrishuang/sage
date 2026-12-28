import assert from 'node:assert/strict';
import test from 'node:test';
import { createChatModel } from './llm.mjs';

const apiKey = 'sk-test-secret';
const completion = (content, extra = {}) => ({
  choices: [{ finish_reason: 'stop', message: { content }, ...extra }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7, note: 'ignored' }
});
const chat = (fetchImpl, options = {}) => createChatModel({ model: 'm1', apiKey, fetchImpl, ...options });
const ask = (model, signal) => model.completeJson({ system: 'json', user: '{}', signal });
const rejects = (promise, code) => assert.rejects(promise, error => {
  assert.equal(error.code, code);
  assert.doesNotMatch(error.stack + JSON.stringify(error) + String(error.cause), /sk-test-secret|upstream text/);
  return true;
});
// AbortSignal.timeout does not keep the process alive, so a pending request needs a referenced timer.
const hanging = (_, { signal }) => new Promise((_, reject) => {
  const timer = setTimeout(() => {}, 10_000);
  signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

test('returns the parsed object and sends the key only in the Authorization header', async () => {
  const calls = [];
  const model = chat(async (url, init) => {
    calls.push([url, init]);
    return Response.json(completion('{"a":"中文"}'));
  }, { baseUrl: 'https://gateway.example/v1/', extraBody: { thinking: { type: 'disabled' }, temperature: 1 } });
  assert.deepEqual(await ask(model), {
    value: { a: '中文' }, usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }, model: 'm1'
  });
  const [[url, { headers, body, ...init }]] = calls;
  assert.equal(url, 'https://gateway.example/v1/chat/completions');
  assert.equal(init.redirect, 'error');
  const { authorization, ...otherHeaders } = headers;
  assert.equal(authorization, 'Bearer ' + apiKey);
  assert.doesNotMatch(url + body + JSON.stringify(otherHeaders) + JSON.stringify(model), /sk-test-secret/);
  const request = JSON.parse(body);
  assert.equal(request.temperature, 0);
  assert.equal(request.max_tokens, 4096);
  assert.deepEqual(request.response_format, { type: 'json_object' });
  assert.deepEqual(request.thinking, { type: 'disabled' });
});

test('maps unusable responses to MODEL_UNAVAILABLE', async () => {
  const responses = {
    status: () => new Response('upstream text', { status: 500 }),
    oversize: () => new Response('x'.repeat(2000)),
    truncated: () => Response.json(completion('{}', { finish_reason: 'length' })),
    envelope: () => new Response('upstream text'),
    content: () => Response.json(completion('upstream text')),
    array: () => Response.json(completion('[]')),
    empty: () => new Response(null),
    network: () => { throw new Error('upstream text ' + apiKey); }
  };
  for (const respond of Object.values(responses)) {
    await rejects(ask(chat(async () => respond(), { maxResponseBytes: 1000 })), 'MODEL_UNAVAILABLE');
  }
});

test('stops reading an oversize body', async () => {
  let cancelled = false;
  const body = new ReadableStream({
    pull: controller => controller.enqueue(new Uint8Array(600)), cancel: () => { cancelled = true; }
  });
  await rejects(ask(chat(async () => new Response(body), { maxResponseBytes: 1000 })), 'MODEL_UNAVAILABLE');
  assert.equal(cancelled, true);
});

test('separates a timeout from a caller abort', async () => {
  await rejects(ask(chat(hanging, { timeoutMs: 10 })), 'MODEL_TIMEOUT');
  const controller = new AbortController();
  const pending = ask(chat(hanging), controller.signal);
  controller.abort(new Error('stopped by caller'));
  await assert.rejects(pending, /stopped by caller/);
});

test('validates the configuration', () => {
  for (const baseUrl of ['http://api.example.com', 'https://u:p@api.example.com', 'https://api.example.com/?a=1',
    'https://api.example.com/#x', 'ftp://localhost', 'nonsense']) {
    assert.throws(() => chat(fetch, { baseUrl }), /base URL/, baseUrl);
  }
  for (const baseUrl of ['http://localhost:8000/v1', 'http://127.0.0.1:8000', 'https://api.example.com']) chat(fetch, { baseUrl });
  assert.throws(() => chat(fetch, { apiKey: '' }), /API key/);
  assert.throws(() => chat(fetch, { model: undefined }), /model name/);
});
