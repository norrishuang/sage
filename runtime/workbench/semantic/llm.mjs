// Minimal JSON-mode client for any OpenAI-compatible /chat/completions endpoint.
import { fail } from '../errors.mjs';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function endpoint(baseUrl) {
  let url;
  try { url = new URL(baseUrl); } catch { throw new Error('The model base URL is not a valid URL.'); }
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('The model base URL must use https.');
  if (url.username || url.password || /[?#]/.test(baseUrl)) {
    throw new Error('The model base URL cannot contain credentials, a query or a fragment.');
  }
  return url.origin + url.pathname.replace(/\/+$/, '') + '/chat/completions';
}

async function readBounded(response, limit) {
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    bytes += value.byteLength;
    if (bytes > limit) {
      await reader.cancel();
      fail('MODEL_UNAVAILABLE');
    }
    chunks.push(value);
  }
}

// extraBody carries provider switches such as DeepSeek's { thinking: { type: 'disabled' } }. It cannot override fixed fields.
export function createChatModel({
  baseUrl = 'https://api.deepseek.com', model, apiKey, fetchImpl = fetch,
  timeoutMs = 60_000, maxResponseBytes = 262_144, maxTokens = 4096, extraBody = {}
}) {
  const url = endpoint(baseUrl);
  if (!model) throw new Error('A chat model name is required.');
  if (!apiKey) throw new Error('A chat model API key is required.');

  return {
    model,
    async completeJson({ system, user, signal }) {
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(timeoutMs);
      try {
        const response = await fetchImpl(url, {
          method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
          body: JSON.stringify({
            ...extraBody, model, temperature: 0, max_tokens: maxTokens, stream: false,
            response_format: { type: 'json_object' },
            messages: [{ role: 'system', content: system }, { role: 'user', content: user }]
          })
        });
        if (!response.ok) {
          await response.body?.cancel();
          fail('MODEL_UNAVAILABLE');
        }
        const completion = JSON.parse(await readBounded(response, maxResponseBytes));
        const choice = completion.choices?.[0];
        if (choice?.finish_reason !== 'stop') fail('MODEL_UNAVAILABLE');
        const value = JSON.parse(choice.message?.content);
        if (!isObject(value)) fail('MODEL_UNAVAILABLE');
        const usage = Object.fromEntries(['prompt_tokens', 'completion_tokens', 'total_tokens']
          .filter(name => Number.isFinite(completion.usage?.[name])).map(name => [name, completion.usage[name]]));
        return { value, usage, model };
      } catch {
        // The original error may quote request headers or response text, so only a code leaves this function.
        signal?.throwIfAborted();
        return fail(timeout.aborted ? 'MODEL_TIMEOUT' : 'MODEL_UNAVAILABLE');
      }
    }
  };
}
