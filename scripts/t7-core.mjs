import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chinaAws, withTunnel } from './t4-tunnel.mjs';
import { signTestIdentity, signerKeyArn } from './t2-identity.mjs';

assert(!process.env.NODE_DEBUG && !process.env.NODE_DEBUG_NATIVE, 'Disable Node.js debug logging before using the test identity.');
process.env.AWS_PROFILE = 'cn';
process.env.AWS_REGION = 'cn-northwest-1';
const run = promisify(execFile);
process.env.SAGE_T2_SIGNING_KEY_ARN ??= chinaAws('cloudformation', 'describe-stacks',
  '--stack-name', 'SageDomainsTestIdentity',
  '--query', "Stacks[0].Outputs[?OutputKey=='SigningKeyArn'].OutputValue | [0]", '--output', 'text');
await Promise.all([
  withTunnel(async base => {
    const { stdout } = await run(process.execPath, ['scripts/smoke.mjs', base, '--agentcore'], { timeout: 170_000 });
    const { component, shortage, backend, modelStatus } = JSON.parse(stdout);
    console.log(JSON.stringify({ scenario: 'Existing Agent regression', component, shortage, backend, modelStatus }));
  }, ['scripts/open-web.sh']),
  withTunnel(async base => {
    const response = await fetch(base + '/api/versions', { signal: AbortSignal.timeout(15_000) });
    assert.equal(response.status, 200);
    const { published } = await response.json();
    assert.equal(published.id, '14bbf352-57ff-4693-96b3-72998613b45d');
    console.log(JSON.stringify({ scenario: 'Existing Context pointer', id: published.id }));
  }, ['scripts/open-context.sh']),
  withTunnel(async base => {
    const { stdout } = await run(process.execPath, ['extensions/cube/smoke.mjs', base], { timeout: 150_000 });
    const { total, components, south } = JSON.parse(stdout);
    console.log(JSON.stringify({ scenario: 'Existing Cube extension regression', total, components, south }));
  }, ['scripts/open-extension.sh', 'cube']),
  withTunnel(async base => {
    const authorization = 'Bearer ' + signTestIdentity(signerKeyArn(), 'quality-owner-east');
    const path = '/v1/domains/replenishment/candidates/ontology/validation';
    const read = async suffix => {
      const response = await fetch(base + path + suffix, { headers: { authorization }, signal: AbortSignal.timeout(30_000) });
      assert.equal(response.status, 200);
      return response.json();
    };
    const { candidate } = await read('');
    assert.equal(candidate.gateStatus, 'passed');
    const { reportId } = candidate.latestReport;
    assert.match(reportId, /^[a-f0-9]{64}$/);
    const { report } = await read('/' + reportId);
    assert.equal(report.reportId, reportId);
    assert.equal(report.status, 'passed');
    console.log(JSON.stringify({ scenario: 'Existing T6 validation retained', reportId, status: report.status,
      revision: candidate.revision, sampleId: report.sampleId }));
  }),
]);
