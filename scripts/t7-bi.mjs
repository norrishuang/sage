#!/usr/bin/env node
import { request } from 'node:http';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { signTestIdentity, signerKeyArn } from './t2-identity.mjs';
import { chinaAws, withTunnel } from './t4-tunnel.mjs';

export async function queryBi(base, input, identity) {
  const target = new URL(base);
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || !target.port ||
    target.username || target.password || target.pathname !== '/' || target.search || target.hash) {
    throw new Error('BI requires the local SAGE Domains tunnel.');
  }
  const body = JSON.stringify(input);
  const response = await new Promise((resolve, reject) => {
    const req = request(new URL('/v1/domains/replenishment/metrics/query', target), {
      method: 'POST', agent: false, signal: AbortSignal.timeout(120_000), headers: {
        authorization: `Bearer ${identity()}`, 'content-type': 'application/json', accept: 'application/json',
        'content-length': Buffer.byteLength(body)
      }
    }, resolve);
    req.once('error', reject);
    req.end(body);
  });
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  let result;
  try { result = JSON.parse(Buffer.concat(chunks)); } catch {}
  const requestId = response.headers['x-request-id'];
  if (response.statusCode !== 200) {
    const code = /^[A-Z_]{1,64}$/.test(result?.error?.code ?? '') ? ` ${result.error.code}` : '';
    const trace = /^[a-f0-9-]{36}$/.test(requestId ?? '') ? ` (${requestId})` : '';
    throw new Error(`Metrics API returned ${response.statusCode}${code}${trace}.`);
  }
  if (!['answered', 'no_records'].includes(result?.status) || !Array.isArray(result.rows) ||
    result.view !== 'published' || !/^[a-f0-9-]{36}$/.test(requestId ?? '') || result.requestId !== requestId) {
    throw new Error('Metrics API returned an unexpected payload.');
  }
  return result;
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: { snapshot: { type: 'string' }, component: { type: 'string' },
      detail: { type: 'boolean' }, help: { type: 'boolean' } } }));
  } catch {
    throw new Error('Unsupported BI arguments. Run node scripts/t7-bi.mjs --help.');
  }
  if (values.help) {
    console.log('Usage: node scripts/t7-bi.mjs [--snapshot ID] [--detail | --component ID]');
    return;
  }
  if (process.env.NODE_DEBUG || process.env.NODE_DEBUG_NATIVE) throw new Error('Disable Node.js debug logging before running the BI example.');
  if ((values.snapshot !== undefined && !/^[a-z0-9][a-z0-9.-]{0,127}$/.test(values.snapshot)) ||
    (values.component !== undefined && !/^[A-Za-z0-9-]{1,40}$/.test(values.component))) {
    throw new Error('Invalid business snapshot or component ID.');
  }
  const input = { plant: 'EAST', groupBy: values.component || values.detail ? 'component' : 'plant',
    ...(values.snapshot && { snapshotId: values.snapshot }),
    ...(values.component && { component: values.component.toUpperCase() }) };
  process.env.AWS_REGION = 'cn-northwest-1';
  process.env.SAGE_T2_SIGNING_KEY_ARN ??= chinaAws('cloudformation', 'describe-stacks', '--stack-name', 'SageDomainsTestIdentity',
    '--query', "Stacks[0].Outputs[?OutputKey=='SigningKeyArn'].OutputValue | [0]", '--output', 'text');
  const key = signerKeyArn();
  const result = await withTunnel(base => queryBi(base, input, () => signTestIdentity(key, 'bi-east')));
  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    const known = /^(?:Unsupported BI arguments|Disable Node.js debug logging|Invalid business snapshot|Metrics API returned)/;
    console.error(known.test(error.message) ? error.message : 'BI request failed. Check the Ningxia profile, signing permissions, tunnel and Domains service.');
    process.exitCode = 1;
  });
}
