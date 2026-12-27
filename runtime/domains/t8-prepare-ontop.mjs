import { fail } from './t4-aws.mjs';
import { sha256 } from './t6-sample.mjs';

export const configDigest = input => sha256(JSON.stringify(input));
export const ontopVersion = '5.5.0';
export const defaultOntopOrigin = 'http://127.0.0.1:18082';

export function createOntopAdapter(origin, fetcher = fetch) {
  const url = new URL(origin);
  if (url.origin !== defaultOntopOrigin || url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid T8 Ontop origin');
  }
  return async ({ config, revision, owlBytes, mappingTurtle, lane = 'consume' }) => {
    try {
      const response = await fetcher(url.origin + '/v1/revisions/' + revision + '/inventory', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(115_000),
        headers: { 'content-type': 'application/json', accept: 'application/json', 'x-sage-ontop-lane': lane },
        body: JSON.stringify({ config, owl: owlBytes.toString('base64'), mapping: mappingTurtle })
      });
      if (!response.ok || response.headers.get('x-sage-ontop-revision') !== revision || !response.body
          || response.headers.get('content-type')?.split(';')[0] !== 'application/json') {
        await response.body?.cancel();
        fail('TOOL_UNAVAILABLE');
      }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 1_000_000) fail('TOOL_UNAVAILABLE');
        chunks.push(chunk);
      }
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (payload.revision !== revision || payload.engineVersion !== ontopVersion) fail('TOOL_UNAVAILABLE');
      return payload.results;
    } catch {
      fail('TOOL_UNAVAILABLE');
    }
  };
}
