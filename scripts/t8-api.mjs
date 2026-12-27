import { freshStack } from './t10-fresh-target.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { chinaAws, withTunnel } from './t4-tunnel.mjs';
import { signTestIdentity, signerKeyArn } from './t2-identity.mjs';
import { inventoryExample } from '../runtime/domains/t8-prepare-inventory.mjs';

const [action = 'status', operationId, preparationId, version] = process.argv.slice(2);
const actions = ['status', 'seed', 'validate', 'prepare', 'approve', 'change', 'stale',
  'outage', 'publish', 'interrupt', 'race', 'rollback', 'pinned', 'publish-pinned'];
assert(actions.includes(action), 'Usage: node scripts/t8-api.mjs {' + actions.join('|') + '} [operationId preparationId pointerVersion]');
assert(!process.env.NODE_DEBUG && !process.env.NODE_DEBUG_NATIVE);
process.env.AWS_PROFILE = 'cn';
process.env.AWS_REGION = 'cn-northwest-1';
process.env.SAGE_T2_SIGNING_KEY_ARN ??= chinaAws('cloudformation', 'describe-stacks',
  '--stack-name', freshStack('Identity', 'SageDomainsTestIdentity'), '--query',
  "Stacks[0].Outputs[?OutputKey=='SigningKeyArn'].OutputValue | [0]", '--output', 'text');

const domain = '/v1/domains/replenishment';
const workspace = domain + '/ontologies/workspaces/EAST';
const candidate = domain + '/candidates/ontology';
const releases = domain + '/releases';
const validation = candidate + '/validation';
const editor = 'editor-east';
const reviewer = 'reviewer-east';
const publisher = 'publisher-east';
const owner = 'data-owner-east';
const quality = 'quality-owner-east';
const planner = 'planner-east';
const baseline = 'replenishment-2026-12-26.1';
const baselineSha256 = 'b6a412a7b375a74f608f261081d9d362a2887d11325f6ad98b06989d255f3888';
const sopId = 't8-release-sop';
const sha256 = value => createHash('sha256').update(value).digest('hex');
const op = () => 't8-ningxia-' + randomUUID();
const log = (scenario, fields) => console.log(JSON.stringify({ scenario, at: new Date().toISOString(), ...fields }));
const shortReport = ({ report }) => ({ reportId: report?.reportId, outcome: report?.status, sample: report?.input?.sample });
const readPreparation = ({ prepared, pointerVersion }) => ({ pointerVersion, preparationId: prepared?.preparationId,
  approvedBy: prepared?.approval?.actor?.subject, materialSha256: prepared?.manifest?.contentSha256,
  ontology: prepared?.manifest?.ontology, mapping: prepared?.manifest?.mapping, sops: prepared?.manifest?.sops,
  cube: prepared?.manifest?.cubeModel, tools: prepared?.manifest?.tools, evidence: prepared?.evidence });
const eventFields = ({ event, manifest, replayed }) => ({ event, replayed, releaseId: manifest?.releaseId,
  manifestSha256: manifest && sha256(JSON.stringify(manifest)) });
const milestones = { plant: 'EAST', groupBy: 'plant' };

await withTunnel(async base => {
  const signer = signerKeyArn();
  const sessions = new Map();
  async function call(scenario, path, { actor = planner, body, method = body === undefined ? 'GET' : 'POST',
    status = 200, code, fields = () => ({}), signal } = {}) {
    if (!sessions.has(actor) || sessions.get(actor).expiresAt <= Date.now()) {
      sessions.set(actor, { token: signTestIdentity(signer, actor), expiresAt: Date.now() + 170_000 });
    }
    const response = await fetch(base + path, {
      method, headers: { authorization: 'Bearer ' + sessions.get(actor).token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: signal ?? AbortSignal.timeout(230_000),
    });
    const data = await response.json();
    assert.match(data.requestId, /^[a-f0-9-]{36}$/);
    assert.equal(data.requestId, response.headers.get('x-request-id'));
    log(scenario, { actor, requestId: data.requestId, status: response.status, code: data.error?.code,
      operationId: body?.operationId, ...fields(data) });
    if (status !== null) assert.equal(response.status, status, scenario);
    if (code) assert.equal(data.error?.code, code, scenario);
    return { data, status: response.status };
  }
  const get = async (...args) => (await call(...args)).data;
  const pointer = () => get('Effective manifest', domain + '/manifest', { fields: eventFields });
  const list = () => get('Release history', releases, { actor: publisher, fields: data => ({
    pointerVersion: data.pointerVersion, activeReleaseId: data.activeReleaseId, history: data.history,
  }) });
  const candidateView = () => get('Release candidate', candidate + '/release', { actor: editor, fields: readPreparation });
  const query = name => get(name, domain + '/metrics/query', {
    body: milestones, fields: ({ rows, provenance }) => ({ rows, provenance }),
  });
  const ask = (detail = false) => get(detail ? 'Product detail ask' : 'Product summary ask', '/v1/ask', {
    body: { question: detail ? '华东工厂组件 A 缺多少件，需要补货吗？' : '华东工厂缺多少件库存，需要补货吗？' },
    fields: ({ releaseId, contentSha256, answer, evidence, status, numbers }) => ({
      releaseId, contentSha256, answer, evidence, numbers, outcome: status,
    }),
  });
  const rollback = (state, target = baseline) => get('Rollback retained release', releases + '/' + target + '/rollback', {
    actor: publisher, body: { operationId: op(), expectedPointerVersion: state.pointerVersion }, fields: eventFields,
  });
  async function putSop({ revision, previous = null }) {
    const text = revision === 1 ? '4.1 补货审批\n先复查华东库存和供应计划。\n'
      : '4.1 补货审批\n先复查华东库存和供应计划，再由当班计划员确认。\n';
    const { sop } = await get('Commit T8 SOP revision ' + revision, domain + '/sops', { actor: owner, body: {
      operationId: 't8-ningxia-sop-r' + revision, sop: { id: sopId, title: '宁夏 T8 补货验收 SOP',
        text, expectedRevision: previous },
    }, fields: data => ({ revision: data.sop?.revision, sha256: data.sop?.contentSha256 }) });
    assert.equal(sop.contentSha256, sha256(text));
  }

  if (action === 'seed' || action === 'change') {
    const sources = await get('Read existing managed sources and SOPs', domain + '/sources', { actor: owner });
    const sop = sources.managedSops.find(item => item.id === sopId);
    if (action === 'change') {
      assert.equal(sop?.revision, 1, 'Expected first SOP revision before drift acceptance');
      await putSop({ revision: 2, previous: 1 });
      return;
    }
    if (!sop) await putSop({ revision: 1 });
    const inventory = sources.managedSources.find(item => item.id === 'inventory-t7-east');
    const qualification = sources.managedSources.find(item => item.id === 'qualification-t6-east');
    assert(inventory?.scan.readable && qualification?.scan.readable);
    const sample = inventoryExample(inventory.database, inventory.table);
    const history = await get('Read T5 workspace', workspace + '/history', { actor: editor });
    let { workspace: current } = history;
    const readArtifact = (digest = current.artifact?.sha256) => get('Read exact T5 sealed artifact', workspace + '/artifacts/' + digest,
      { actor: editor, fields: data => ({ owlSha256: data.artifact?.sha256, revision: data.workspace?.revision }) });
    const write = async (step, fields = {}, actor = editor, method = 'POST') => {
      ({ workspace: current } = await get('T5 ' + step, workspace + '/' + step, {
        actor, method, body: { operationId: 't8-ningxia-' + step + '-r' + current.revision, expectedRevision: current.revision, ...fields },
        fields: data => ({ revision: data.workspace?.revision, outcome: data.workspace?.status,
          owlSha256: data.workspace?.artifact?.sha256, mappingSha256: data.workspace?.mapping?.sha256 }),
      }));
    };
    if (!current.mapping.bindings.some(item => item.sourceId === inventory.id)) {
      const sealed = current.status === 'exported' ? current : history.history.find(entry =>
        entry.status === 'exported' && entry.mapping?.sha256 === current.mapping.sha256);
      assert(sealed && ['exported', 'draft'].includes(current.status), 'Resolve the incumbent T5 approval first');
      const artifact = await readArtifact(sealed.artifact.sha256);
      const prior = artifact.mappings.find(item => item.sha256 === sealed.mapping.sha256);
      const bindings = sealed.mapping.bindings;
      assert.equal(bindings.length, 1);
      assert.equal(bindings[0].sourceId, qualification.id);
      assert.equal(bindings[0].sourceRevision, qualification.sourceRevision);
      if (current.status === 'exported') await write('import', { artifact: { format: 'turtle', text: sample.ontology } });
      await write('mapping', { mapping: { turtle: prior.turtle + '\n' + sample.mapping, bindings: [
        ...bindings, { sourceId: inventory.id, sourceRevision: inventory.sourceRevision, columns: sample.columns },
      ] } }, editor, 'PUT');
    }
    if (current.status === 'draft') await write('submit');
    if (current.status === 'pending_review') {
      const { diff } = await get('Read actual T5 diff', workspace + '/diff', { actor: reviewer });
      assert(diff.commits.length);
      await write('review', { decision: 'approved' }, reviewer);
    }
    if (current.status === 'approved') await write('export');
    assert.equal(current.status, 'exported');
    const sealed = await readArtifact();
    assert.equal(sha256(Buffer.from(sealed.owlBase64, 'base64')), current.artifact.sha256);
    assert(Buffer.from(sealed.owlBase64, 'base64').includes('T8InventorySnapshot'));
    return;
  }

  if (action === 'validate') {
    const { candidate: checks } = await get('Read T6 candidate', validation, { actor: quality });
    const { report } = await get('Run live T6 qualification validation', validation, { actor: quality, body: {
      operationId: op(), expectedRevision: checks.revision, sampleId: 't6-repaired-4',
    }, fields: shortReport });
    assert.equal(report.status, 'passed');
    await get('Read exact committed T6 validation', validation + '/' + report.reportId, { actor: publisher, fields: shortReport });
    return;
  }

  if (action === 'status') {
    await pointer();
    await list();
    await candidateView();
    await query('Current metric');
    await ask();
    return;
  }
  if (action === 'prepare' || action === 'outage') {
    const state = await list();
    const failed = action === 'outage';
    await get(failed ? 'Candidate-only Cube outage' : 'Prepare actual candidate', candidate + '/prepare', {
      actor: editor, body: { operationId: operationId ?? op(), expectedPointerVersion: state.pointerVersion },
      status: failed ? 503 : 200, code: failed ? 'TOOL_UNAVAILABLE' : undefined, fields: readPreparation,
    });
    if (failed) {
      assert.equal((await pointer()).releaseId, state.activeReleaseId);
      assert.equal((await query('Old metrics while candidate Cube is unavailable')).rows[0].shortageUnits, 40);
      assert.equal((await ask()).releaseId, state.activeReleaseId);
    }
    return;
  }
  if (action === 'approve') {
    const current = await candidateView();
    assert(current.prepared && !current.prepared.approval);
    const body = { operationId: op(), preparationId: current.prepared.preparationId, decision: 'approved' };
    for (const actor of [editor, planner]) {
      await get('Unauthorized review', candidate + '/review', { actor, body, status: 403, code: 'FORBIDDEN' });
    }
    const approved = await get('Independent release review', candidate + '/review', { actor: reviewer, body, fields: readPreparation });
    assert.equal(approved.prepared.approval.actor.subject, reviewer);
    assert.equal(approved.prepared.preparationId, body.preparationId);
    return;
  }
  if (action === 'rollback' || action === 'pinned') {
    const state = await list();
    assert.notEqual(state.activeReleaseId, baseline);
    let running;
    if (action === 'pinned') {
      running = ask(true).then(data => ({ data, finishedAt: Date.now() }));
      await delay(350);
    }
    const result = await rollback(state);
    const switchedAt = Date.now();
    assert.equal(result.event.action, 'rollback');
    assert.equal(result.event.previousReleaseId, state.activeReleaseId);
    assert.equal(result.event.pointerVersion, state.pointerVersion + 1);
    assert(!state.history.some(event => event.eventId === result.event.eventId));
    assert((await list()).history.some(event => event.eventId === result.event.eventId));
    if (running) {
      const { data, finishedAt } = await running;
      assert.equal(data.releaseId, state.activeReleaseId);
      assert(finishedAt > switchedAt, 'Expected the old product request to finish after rollback');
      assert.equal(data.evidence[0].toolKind, 'ontop');
      log('Client observed old request finish after rollback', { requestId: data.requestId,
        switchedAt: new Date(switchedAt).toISOString(), finishedAt: new Date(finishedAt).toISOString(),
        oldReleaseId: data.releaseId, rollbackEventId: result.event.eventId });
    }
    const retained = await get('Read rolled-back candidate release from history', releases + '/' + state.activeReleaseId,
      { actor: publisher, fields: eventFields });
    assert.equal(retained.manifest.releaseId, state.activeReleaseId);
    assert.deepEqual((await pointer()).manifest, result.manifest);
    assert.equal(sha256(JSON.stringify(result.manifest)), baselineSha256);
    assert.equal((await query('Metric after rollback')).rows[0].shortageUnits, 40);
    assert.equal((await ask()).releaseId, baseline);
    return;
  }

  const current = await candidateView();
  assert(current.prepared?.approval);
  const body = { operationId: operationId ?? op(), preparationId: preparationId ?? current.prepared.preparationId,
    expectedPointerVersion: version === undefined ? current.pointerVersion : Number(version) };
  const publish = (name, options = {}) => call(name, candidate + '/publish', { actor: publisher, body, fields: eventFields, ...options });
  if (action === 'race') {
    for (const actor of [planner, editor, reviewer, 'planner-south']) {
      await publish('Unprivileged publish denied by Domains', { actor, status: 403, code: 'FORBIDDEN' });
    }
  }
  if (action === 'publish-pinned') {
    const previous = await pointer();
    assert.notEqual(previous.releaseId, baseline, 'Publish an initial product release before measuring an overlap');
    const running = publish('Switch release during ongoing product requests');
    const completed = running.then(result => ({ result, at: Date.now() }));
    let publishing = true;
    void completed.finally(() => { publishing = false; }).catch(() => {});
    let last;
    try {
      // Queries run serially while the isolated preparation lane verifies the next publish.
      while (publishing) last = { data: await ask(true), finishedAt: Date.now() };
      const { result: { data: published }, at } = await completed;
      assert.equal(published.event.previousReleaseId, previous.releaseId);
      const current = await ask(true);
      assert.equal(current.releaseId, published.manifest.releaseId);
      assert.equal(last?.data.releaseId, previous.releaseId, 'Expected the overlapping query to retain the prior product release');
      assert(last.finishedAt > at, 'Expected the overlapping request to finish after publication');
      log('Client observed old request finish after publication', { requestId: last.data.requestId,
        oldReleaseId: previous.releaseId, newReleaseId: current.releaseId, eventId: published.event.eventId,
        switchedAt: new Date(at).toISOString(), finishedAt: new Date(last.finishedAt).toISOString() });
      return;
    } finally {
      await completed;
    }
  }
  if (action === 'stale') {
    const before = await pointer();
    await publish('Post-approval SOP drift rejected', { status: 409, code: 'RELEASE_STALE' });
    assert.deepEqual((await pointer()).manifest, before.manifest);
    assert.equal((await query('Old metrics after stale candidate')).rows[0].shortageUnits, 40);
    return;
  }
  if (action === 'interrupt') {
    await list();
    assert(operationId && preparationId && version !== undefined, 'Pass the operation and full publish request for cross-process replay');
    try {
      await publish('Publish with intentional client interruption', { signal: AbortSignal.timeout(750) });
      assert.fail('Expected the connection to close before the publish response');
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error;
      log('Client stopped waiting for publish response', body);
    }
    return;
  }
  if (action === 'race') {
    const rival = { ...body, operationId: op() };
    const results = await Promise.all([
      publish('Concurrent publisher A', { status: null }),
      publish('Concurrent publisher B', { body: rival, status: null }),
    ]);
    const codes = results.map(result => result.status).sort();
    assert.deepEqual(codes, [200, 409]);
    assert.equal(results.find(result => result.status === 409).data.error?.code, 'RELEASE_CONFLICT');
    const winner = results.findIndex(result => result.status === 200);
    const committed = [body, rival][winner];
    const replay = await publish('Replay winner without moving the pointer', { body: committed });
    assert.equal(replay.data.replayed, true);
    assert.deepEqual(replay.data.event, results[winner].data.event);
    await publish('Reject a different request reusing the winning operation ID', {
      body: { ...committed, expectedPointerVersion: committed.expectedPointerVersion + 1 },
      status: 409, code: 'OPERATION_CONFLICT',
    });
  } else {
    await publish('Publish or recover the same operation');
  }
  const active = await pointer();
  assert.notEqual(active.releaseId, baseline);
  assert.equal((await query('New metric after publish')).rows[0].shortageUnits, 0);
  const summary = await ask();
  assert.equal(summary.releaseId, active.releaseId);
  assert.equal(summary.evidence[0].toolKind, 'cube');
  assert.equal(summary.numbers.shortage, 0);
});
