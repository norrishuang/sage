import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chinaAws, withTunnel } from './t4-tunnel.mjs';
import { signTestIdentity, signerKeyArn } from './t2-identity.mjs';

const [action, run, pointer, target, ...extra] = process.argv.slice(2);
const pointerVersion = Number(pointer);
const digestPattern = /^[a-f0-9]{64}$/;
const releasePattern = /^release-[a-f0-9]{64}$/;
assert(extra.length === 0 && (action === 'read' ? !run :
  /^[a-z0-9][a-z0-9-]{0,39}$/.test(run ?? '') && /^\d+$/.test(pointer ?? '') &&
  Number.isSafeInteger(pointerVersion) &&
  ((action === 'prepare' && !target) || (action === 'publish' && digestPattern.test(target ?? '')) ||
    (action === 'switch' && releasePattern.test(target ?? '')))),
'Usage: node scripts/t10-release.mjs {read|prepare RUN POINTER|publish RUN POINTER PREPARATION|switch RUN POINTER RELEASE}');
assert(!process.env.NODE_DEBUG && !process.env.NODE_DEBUG_NATIVE, 'Disable Node.js debug logging before signing test requests.');
process.env.AWS_PROFILE = 'cn';
process.env.AWS_REGION = 'cn-northwest-1';
process.env.SAGE_T2_SIGNING_PROFILE = 'cn';
process.env.SAGE_T2_SIGNING_KEY_ARN = chinaAws('cloudformation', 'describe-stacks',
  '--stack-name', 'SageDomainsTestIdentity',
  '--query', "Stacks[0].Outputs[?OutputKey=='SigningKeyArn'].OutputValue | [0]", '--output', 'text');

const domain = '/v1/domains/replenishment';
const candidate = domain + '/candidates/ontology';
const sopId = 't9-release-sop';
const text = '4.2 加急补货供应商核验\n'
  + '按同一工厂、组件及数据时点核实有效资质和仍适用的版本化报价；排除已过期资质或报价。\n'
  + '复核记录须保存工厂、组件、资格记录编号、报价编号和版本，以及核验所用的业务数据时点。\n';
const sopDigest = createHash('sha256').update(text).digest('hex');
const op = step => `t10-${run}-${step}`;

await withTunnel(async base => {
  const signer = signerKeyArn();
  async function call(actor, route, body) {
    const response = await fetch(base + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + signTestIdentity(signer, actor), 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(230_000),
    });
    const data = await response.json();
    const requestId = response.headers.get('x-request-id');
    assert.match(requestId ?? '', /^[a-f0-9-]{36}$/);
    assert.equal(data.requestId, requestId);
    if (!response.ok) throw new Error(`${route} returned ${response.status} (${requestId})`);
    return data;
  }
  const report = (stage, result) => console.log(JSON.stringify({ stage, at: new Date().toISOString(), ...result }));
  const view = () => call('editor-east', candidate + '/release');

  if (action === 'read') {
    const [state, published, sources, ontology] = await Promise.all([
      view(),
      call('planner-east', domain + '/manifest'),
      call('data-owner-east', domain + '/sources'),
      call('editor-east', domain + '/ontologies/workspaces/EAST'),
    ]);
    const { requestId, pointerVersion, activeReleaseId, prepared } = state;
    const { manifest } = published;
    assert.equal(manifest.releaseId, activeReleaseId, 'The pointer moved during the read. Run the inventory again.');
    report('pointer', { requestId, pointerVersion, activeReleaseId, preparationId: prepared?.preparationId });
    report('published artifacts', { requestId: published.requestId, releaseId: manifest.releaseId,
      contentSha256: manifest.contentSha256, ontology: manifest.ontology.sha256, mapping: manifest.mapping.sha256,
      cube: manifest.cubeModel.sha256, sops: manifest.sops.map(({ id, artifact }) => ({ id, revision: artifact.revision,
        contentSha256: artifact.sha256 })) });
    report('managed sources', { requestId: sources.requestId, sources: sources.managedSources.map(source => ({
      id: source.id, revision: source.sourceRevision, readable: source.scan.readable,
    })) });
    const { workspace } = ontology;
    report('ontology workspace', { requestId: ontology.requestId, revision: workspace.revision, status: workspace.status,
      ontology: workspace.artifact?.sha256, mapping: workspace.mapping?.sha256 });
    return;
  }
  if (action === 'switch' || action === 'publish') {
    const route = action === 'switch' ? `${domain}/releases/${target}/rollback` : candidate + '/publish';
    const { requestId, event, manifest, replayed } = await call('publisher-east', route, {
      operationId: op(action), expectedPointerVersion: pointerVersion,
      ...(action === 'publish' && { preparationId: target }),
    });
    if (action === 'switch') assert.equal(event.releaseId, target);
    assert.equal(event.pointerVersion, pointerVersion + 1);
    report(action, { scenario: `Governed release ${action}`, requestId, status: 200, event, releaseId: event.releaseId,
      contentSha256: manifest.contentSha256, replayed });
    return;
  }

  const current = await view();
  assert.equal(current.pointerVersion, pointerVersion, 'Review the live pointer before preparing.');
  assert.match(current.activeReleaseId, releasePattern, 'An existing governed T9 release is required.');
  const { managedSops, managedSources } = await call('data-owner-east', domain + '/sources');
  assert(managedSources.some(source => source.id === 'supply-t9-east' && source.scan.readable));
  let sop = managedSops.find(item => item.id === sopId);
  assert(sop, 'The existing managed SOP is required.');
  if (sop.contentSha256 !== sopDigest) {
    const revision = await call('data-owner-east', domain + '/sops', {
      operationId: op('sop'), sop: { id: sopId, title: sop.title, text, expectedRevision: sop.revision },
    });
    sop = revision.sop;
    report('SOP revision', { requestId: revision.requestId, revision: sop.revision, contentSha256: sop.contentSha256 });
  }
  assert.equal(sop.contentSha256, sopDigest);
  const matchesSop = prepared => prepared?.manifest?.tools?.some(tool => tool.operationId === 'supply-detail') &&
    prepared.manifest.sops.some(item => item.id === sopId && item.artifact.revision === String(sop.revision) &&
      item.artifact.sha256 === sopDigest);
  let { prepared } = current;
  if (prepared?.pointerVersion !== pointerVersion || !matchesSop(prepared)) {
    const staged = await call('editor-east', candidate + '/prepare', {
      operationId: op('prepare'), expectedPointerVersion: pointerVersion,
    });
    prepared = staged.prepared;
    assert(matchesSop(prepared), 'The preparation did not bind the T10 SOP and managed supply tool.');
    report('preparation', { requestId: staged.requestId, preparationId: prepared.preparationId,
      contentSha256: prepared.manifest.contentSha256, pointerVersion });
  }
  if (!prepared.approval) {
    const reviewed = await call('reviewer-east', candidate + '/review', {
      operationId: op('review'), preparationId: prepared.preparationId, decision: 'approved',
    });
    prepared = reviewed.prepared;
    assert(prepared.approval);
    report('approval', { requestId: reviewed.requestId, preparationId: prepared.preparationId, pointerVersion });
  }
  report('ready', { preparationId: prepared.preparationId, pointerVersion, sopRevision: sop.revision });
}, ['scripts/t2-ningxia.sh', 'tunnel']);
