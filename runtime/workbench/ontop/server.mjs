import { createServer } from 'node:http';
import { createQueryRuntime } from '../../context/runtime.mjs';
import { supplyMapping, supplyOperation, supplyOwl, supplyQuery } from '../release/supply.mjs';
import { inventoryQuery } from '../release/inventory.mjs';
import { configDigest, ontopVersion } from '../release/ontop.mjs';
import { sha256 } from '../validation/sample.mjs';

const { AWS_REGION, SAGE_T8_ONTOP_WORKGROUP: workgroup, SAGE_OUTPUT } = process.env;
const digest = /^[a-f0-9]{64}$/;
const runtimes = {
  consume: createQueryRuntime({ port: 18081, heapMiB: 1024, utc: true, athenaCatalogMetadata: true }),
  prepare: createQueryRuntime({ port: 18083, heapMiB: 1024, utc: true, athenaCatalogMetadata: true })
};
const inFlight = new Map();
if (!/^cn-(northwest|north)-1$/.test(AWS_REGION ?? '') || !/^[A-Za-z0-9._-]{1,128}$/.test(workgroup ?? '')
  || !/^s3:\/\/[a-z0-9.-]+\/[a-zA-Z0-9_./-]*$/.test(SAGE_OUTPUT ?? '')) throw new Error('Invalid T8 Ontop JDBC configuration');

function send(res, status, body, headers = {}) {
  if (res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') return send(res, 200, { status: 'ok' });
  const [, revision, endpoint] = req.method === 'POST' && /^\/v1\/revisions\/([a-f0-9]{64})\/(inventory|supply)$/.exec(req.url) || [];
  if (!revision) return send(res, 404, { status: 'not_found' });
  const lane = req.headers['x-sage-ontop-lane'] ?? 'consume';
  if (!Object.hasOwn(runtimes, lane)) return send(res, 400, { status: 'invalid_lane' });
  const incomingRequestId = req.headers['x-sage-request-id'];
  const requestId = typeof incomingRequestId === 'string' && /^[0-9a-f-]{36}$/.test(incomingRequestId)
    ? incomingRequestId : undefined;
  let checked = false;
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 3 * 1024 * 1024) return send(res, 413, { status: 'body_too_large' });
      chunks.push(chunk);
    }
    const { config, owl, mapping } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    const owlBytes = Buffer.from(owl, 'base64');
    const xml = new TextDecoder('utf-8', { fatal: true }).decode(owlBytes);
    if (configDigest(config) !== revision || config.engineVersion !== ontopVersion || !digest.test(config.owlSha256)
      || !digest.test(config.mappingSha256) || sha256(owlBytes) !== config.owlSha256 || sha256(mapping) !== config.mappingSha256
      || owlBytes.length === 0 || owlBytes.length > 2 * 1024 * 1024 || !mapping.length || Buffer.byteLength(mapping) > 64 * 1024
      || /<!\s*(DOCTYPE|ENTITY)\b|(?:<|:)imports(?:[\s/>])/i.test(xml) || xml.includes('\0')
      || !/^[a-z_][a-z0-9_]{0,127}$/.test(config.database)
      || !/^[A-Z][A-Z0-9_]*$/.test(config.plant) || !/^[a-z0-9][a-z0-9.-]{0,127}$/.test(config.snapshotId)
      || new Date(config.dataAsOf).toISOString() !== config.dataAsOf) return send(res, 400, { status: 'invalid_revision' });
    const supply = endpoint === 'supply';
    if (supply ? (config.operation !== supplyOperation || !owlBytes.equals(supplyOwl) || mapping !== supplyMapping(config))
      : config.operation !== 't8-inventory-v1') return send(res, 400, { status: 'invalid_revision' });
    const query = supply ? supplyQuery(config) : inventoryQuery(config);
    if (sha256(query) !== config.querySha256) return send(res, 400, { status: 'invalid_revision' });
    checked = true;
    const key = lane + '/' + revision;
    let execution = inFlight.get(key);
    if (!execution) {
      execution = runtimes[lane].runQuery({ id: revision, ontology: owlBytes, ontologyExt: 'owl', mapping,
        quiet: true, source: { database: config.database, workgroup } }, query)
        .finally(() => inFlight.delete(key));
      inFlight.set(key, execution);
    }
    const results = await execution;
    console.log(JSON.stringify({ event: 'sage.ontop.query', requestId, lane, revision, operation: config.operation }));
    send(res, 200, { revision, engineVersion: ontopVersion, results }, { 'x-sage-ontop-revision': revision });
  } catch {
    if (checked) console.warn(JSON.stringify({ event: 'sage.t8.ontop_unavailable', requestId, lane, revision }));
    send(res, 503, { status: 'tool_unavailable' });
  }
});
server.listen(18082, '127.0.0.1');
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, async () => {
  server.close();
  try { await Promise.allSettled(Object.values(runtimes).map(runtime => runtime.closeRuntime())); } finally { process.exit(); }
});
