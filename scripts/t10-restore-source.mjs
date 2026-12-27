import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chinaAws, withTunnel } from './t4-tunnel.mjs';
import { signTestIdentity } from './t2-identity.mjs';

process.env.AWS_PROFILE = 'cn';
process.env.AWS_REGION = 'cn-northwest-1';

async function fetchOk(base, route, options = {}) {
  const response = await fetch(base + route, { signal: AbortSignal.timeout(230_000), ...options });
  assert.equal(response.status, 200, route);
  return response;
}

const [action] = process.argv.slice(2);
if (action === 'rdf4j') {
  await withTunnel(async base => {
    const prefix = '/rdf4j-server';
    const protocol = (await (await fetchOk(base, prefix + '/protocol')).text()).trim();
    const repository = prefix + '/repositories/sage-qualification';
    const size = Number(await (await fetchOk(base, repository + '/size', { headers: { accept: 'text/plain' } })).text());
    const response = await fetchOk(base, repository + '/statements', { headers: { accept: 'application/n-quads' } });
    const graph = await response.text();
    assert(!/(^|\s)_:/m.test(graph), 'The scoped RDF4J comparison requires ground statements');
    const lines = graph.split('\n').filter(Boolean).map(line => Buffer.from(line)).sort(Buffer.compare);
    assert(size > 0 && lines.length === size);
    const sha256 = createHash('sha256').update(lines.join('\n')).digest('hex');
    console.log(JSON.stringify({ protocol, size, sha256, observedAt: new Date().toISOString() }));
  }, ['scripts/open-extension.sh', 'rdf4j']);
} else if (action === 'ask') {
  const signingKey = chinaAws('cloudformation', 'describe-stacks', '--stack-name', 'SageDomainsTestIdentity',
    '--query', 'Stacks[0].Outputs[?OutputKey==\x60SigningKeyArn\x60].OutputValue | [0]', '--output', 'text');
  assert.match(signingKey, /^arn:aws-cn:kms:cn-northwest-1:\d{12}:key\//);
  const token = signTestIdentity(signingKey, 'planner-east');
  await withTunnel(async base => {
    const data = await (await fetchOk(base, '/v1/ask', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ question: '华东未来七天有多少种组件缺料，共缺多少件？' }),
    })).json();
    const { requestId, releaseId, contentSha256, status, plant, snapshotId, dataAsOf, numbers } = data;
    assert.equal(status, 'answered');
    assert.equal(plant, 'EAST');
    console.log(JSON.stringify({ requestId, releaseId, contentSha256, plant, snapshotId, dataAsOf,
      numbers, observedAt: new Date().toISOString() }));
  });
} else {
  throw new Error('Usage: node scripts/t10-restore-source.mjs {rdf4j|ask}');
}
