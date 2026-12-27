import { freshDatabase, freshStack } from './t10-fresh-target.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { chinaAws, withTunnel } from './t4-tunnel.mjs';
import { signTestIdentity, signerKeyArn } from './t2-identity.mjs';

const [action, path = '/v1/ask'] = process.argv.slice(2);
const actions = ['register', 'prepare', 'publish', 'probe', 'checks', 'dual', 'race-prepare', 'race', 'restore', 'outage'];
assert(actions.includes(action), 'Usage: node scripts/t9-api.mjs {' + actions.join('|') + '} [/v1/ask|/v1/ask/t9]');
assert(['/v1/ask', '/v1/ask/t9'].includes(path));
assert(!process.env.NODE_DEBUG && !process.env.NODE_DEBUG_NATIVE);
process.env.AWS_PROFILE = 'cn';
process.env.SAGE_T2_SIGNING_KEY_ARN ??= chinaAws('cloudformation', 'describe-stacks',
  '--stack-name', freshStack('Identity', 'SageDomainsTestIdentity'), '--query',
  "Stacks[0].Outputs[?OutputKey=='SigningKeyArn'].OutputValue | [0]", '--output', 'text');

const domain = '/v1/domains/replenishment';
const candidate = domain + '/candidates/ontology';
const releases = domain + '/releases';
const owner = 'data-owner-east';
const editor = 'editor-east';
const reviewer = 'reviewer-east';
const publisher = 'publisher-east';
const planner = 'planner-east';
const snapshotId = 'replenishment-east-2026-06-15t0100z';
const dataAsOf = '2026-06-15T01:00:00.000Z';
const summary = '华东未来七天有多少种组件缺料，共缺多少件？';
const detail = '华东组件 A 有多少库存和需求、缺多少件？';
const combined = '华东未来七天共有几种组件缺料？组件 A 的库存和需求是多少，影响哪些成品，哪家供应商能供货？请引用 SOP。';
const op = () => 't9-ningxia-' + randomUUID();
const report = (scenario, data) => console.log(JSON.stringify({ scenario, at: new Date().toISOString(), ...data }));
const askFields = ({ status, domainId, plant, releaseId, contentSha256, snapshotId, dataAsOf, numbers, evidence, mode }) =>
  ({ outcome: status, domainId, plant, releaseId, contentSha256, snapshotId, dataAsOf, numbers, evidence, mode });
const eventFields = ({ event, manifest }) => ({ event, releaseId: manifest?.releaseId, contentSha256: manifest?.contentSha256 });
const fixture = { id: 'supply-t9-east', database: freshDatabase('sage_t9_replenishment'), table: 'supply_snapshot' };

await withTunnel(async base => {
  const signer = signerKeyArn();
  const sessions = new Map();
  async function call(scenario, route, { actor = planner, body, expected = 200, code, fields = () => ({}) } = {}) {
    let session = sessions.get(actor);
    if (actor && (!session || session.expiry <= Date.now())) {
      session = { token: signTestIdentity(signer, actor), expiry: Date.now() + 170_000 };
      sessions.set(actor, session);
    }
    const response = await fetch(base + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(session ? { authorization: 'Bearer ' + session.token } : {}), 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(230_000),
    });
    const data = await response.json();
    const { requestId } = data;
    assert.match(requestId, /^[a-f0-9-]{36}$/);
    assert.equal(response.headers.get('x-request-id'), requestId);
    report(scenario, { actor, route, requestId, status: response.status, code: data.error?.code, ...fields(data) });
    assert.equal(response.status, expected, scenario);
    if (code) assert.equal(data.error?.code, code, scenario);
    return data;
  }
  const ask = (scenario, question, options = {}) => call(scenario, path, {
    ...options, body: { question, ...options.body }, fields: askFields,
  });
  const view = () => call('Read candidate and active pointer', candidate + '/release', { actor: editor,
    fields: ({ prepared, pointerVersion, activeReleaseId }) =>
      ({ preparationId: prepared?.preparationId, pointerVersion, activeReleaseId }) });
  const publish = ({ prepared, pointerVersion }) => call('Publish T9 candidate', candidate + '/publish', {
    actor: publisher, body: { operationId: op(), preparationId: prepared.preparationId, expectedPointerVersion: pointerVersion },
    fields: eventFields,
  });
  const rollback = (releaseId, pointerVersion) => call('Roll back via T8 governance', releases + '/' + releaseId + '/rollback', {
    actor: publisher, body: { operationId: op(), expectedPointerVersion: pointerVersion }, fields: eventFields,
  });
  async function sopRevision() {
    const { managedSops } = await call('Read managed SOP and source', domain + '/sources', { actor: owner });
    const existing = managedSops.find(item => item.id === 't9-release-sop');
    const text = '4.2 加急补货供应商核验\n按同一工厂、组件及数据时点核实有效资质和仍适用的版本化报价；排除已过期资质或报价。\n'
      + (existing ? '复核记录须关联报价版本及当前数据时点。\n' : '');
    return call('Upload controlled SOP revision', domain + '/sops', { actor: owner,
      body: { operationId: op(), sop: { id: 't9-release-sop', title: '宁夏加急补货 SOP',
        text, expectedRevision: existing?.revision ?? null } },
      fields: ({ sop }) => ({ sopRevision: sop?.revision, sopSha256: sop?.contentSha256 }),
    });
  }
  async function prepare() {
    const { pointerVersion } = await view();
    const { prepared } = await call('Prepare governed supply release', candidate + '/prepare', {
      actor: editor, body: { operationId: op(), expectedPointerVersion: pointerVersion },
      fields: ({ prepared }) => ({ preparationId: prepared?.preparationId, manifest: prepared?.manifest,
        regression: prepared?.evidence?.regression }),
    });
    assert(prepared?.manifest.tools.some(tool => tool.operationId === 'supply-detail'), 'Missing live supply binding');
    return call('Approve precise preparation as independent reviewer', candidate + '/review', {
      actor: reviewer, body: { operationId: op(), preparationId: prepared.preparationId, decision: 'approved' },
      fields: ({ prepared }) => ({ preparationId: prepared?.preparationId, approval: prepared?.approval }),
    });
  }
  const sameScope = (record, expected, observedRelease) => {
    assert.equal(record.mode, 'agentcore');
    assert.equal(record.domainId, 'replenishment');
    assert.equal(record.plant, 'EAST');
    assert.equal(record.snapshotId, snapshotId);
    assert.equal(record.dataAsOf, dataAsOf);
    assert.equal(record.status, expected);
    if (observedRelease) assert.equal(record.releaseId, observedRelease);
    assert.match(record.contentSha256, /^[a-f0-9]{64}$/);
    for (const evidence of record.evidence) {
      assert.equal(evidence.snapshotId, snapshotId);
      assert.equal(evidence.dataAsOf, dataAsOf);
    }
  };

  if (action === 'register') {
    const { managedSources, managedSops } = await call('Read existing managed records', domain + '/sources', { actor: owner });
    if (!managedSops.some(item => item.id === 't9-release-sop')) await sopRevision();
    let source = managedSources.find(item => item.id === fixture.id);
    if (!source) {
      ({ source } = await call('Register private Glue fixture through T4', domain + '/sources', { actor: owner,
        body: { operationId: op(), sourceBinding: fixture }, fields: ({ source }) => ({ source }) }));
    }
    assert.equal(source.database, fixture.database);
    assert.equal(source.table, fixture.table);
    assert.equal(source.scan.readable, true);
    assert.equal(source.scan.columns.length, 14);
    return;
  }
  if (action === 'prepare') {
    await prepare();
    return;
  }
  if (action === 'publish') {
    await publish(await view());
    return;
  }
  if (action === 'restore') {
    const { pointerVersion } = await view();
    await rollback('replenishment-2026-12-26.1', pointerVersion);
    return;
  }
  if (action === 'outage') {
    await ask('Real supply data outage', '华东组件 A 哪家供应商能供货？',
      { expected: 503, code: 'TOOL_UNAVAILABLE' });
    sameScope(await ask('Independent Cube still serves during supply outage', summary), 'answered');
    return;
  }
  if (action === 'race' || action === 'race-prepare') {
    const before = await view();
    assert.match(before.activeReleaseId, /^release-/, 'Publish the stock T9 product before the race.');
    if (before.prepared?.pointerVersion !== before.pointerVersion || !before.prepared?.approval) {
      await sopRevision();
      await prepare();
    }
    if (action === 'race-prepare') return;
    const prepared = await view();
    assert.equal(prepared.activeReleaseId, before.activeReleaseId);
    let switchedAt;
    const running = publish(prepared).finally(() => { switchedAt = Date.now(); });
    void running.catch(() => {});
    const turns = [];
    try {
      await delay(200);
      while (!switchedAt) {
        const startedAt = Date.now();
        const data = await ask('Combined formal turn while publishing', combined);
        turns.push({ data, startedAt, finishedAt: Date.now() });
      }
      const changed = await running;
      const eventAt = Date.parse(changed.event.at);
      const last = turns.find(turn => turn.data.releaseId === before.activeReleaseId
        && turn.startedAt < eventAt && turn.finishedAt > eventAt);
      assert(last, 'No formal answer held the previous release across the switch.');
      sameScope(last.data, 'answered', before.activeReleaseId);
      const fresh = await ask('Fresh formal turn after publish', combined);
      sameScope(fresh, 'answered', changed.event.releaseId);
      assert.notEqual(fresh.contentSha256, last.data.contentSha256);
      assert.notEqual(fresh.evidence.find(item => item.sop)?.sop.revision,
        last.data.evidence.find(item => item.sop)?.sop.revision);
      report('Client overlap window', { requestId: last.data.requestId, event: changed.event,
        previousReleaseId: before.activeReleaseId, switchedAt, startedAt: last.startedAt, finishedAt: last.finishedAt });
    } finally {
      const changed = await running.catch(() => undefined);
      if (changed) {
        const reverted = await rollback(before.activeReleaseId, changed.event.pointerVersion);
        sameScope(await ask('Fresh formal turn after rollback', combined), 'answered', reverted.event.releaseId);
      }
    }
    return;
  }

  const aggregate = await ask('Free-language EAST aggregate', summary);
  sameScope(aggregate, 'answered');
  assert.equal(aggregate.numbers.shortage, 40);
  assert.equal(aggregate.numbers.affected, 1);
  const bi = await call('Independent BI identity and same Cube scope', domain + '/metrics/query', { actor: 'bi-east',
    body: { plant: 'EAST', groupBy: 'plant' }, fields: ({ rows, plant, domainId, snapshotId, dataAsOf, provenance }) =>
      ({ rows, plant, domainId, snapshotId, dataAsOf, provenance }),
  });
  assert.equal(bi.provenance.definitionReleaseId, aggregate.releaseId);
  assert.equal(bi.provenance.definitionContentSha256, aggregate.contentSha256);
  assert.equal(bi.snapshotId, aggregate.snapshotId);
  assert.equal(bi.dataAsOf, aggregate.dataAsOf);
  assert.equal(bi.rows[0].shortageUnits, aggregate.numbers.shortage);
  assert.equal(bi.rows[0].shortageComponents, aggregate.numbers.affected);
  if (action === 'probe') return;
  if (action === 'dual') {
    assert.equal(path, '/v1/ask/t9', 'Use the candidate path for the T9 side of the dual run.');
    const previous = await call('Normal formal route during dual run', '/v1/ask',
      { body: { question: summary }, fields: askFields });
    assert.equal(previous.domainId, aggregate.domainId);
    assert.equal(previous.plant, aggregate.plant);
    assert.equal(previous.releaseId, aggregate.releaseId);
    assert.equal(previous.contentSha256, aggregate.contentSha256);
    assert.equal(previous.dataAsOf, aggregate.dataAsOf);
    assert.equal(previous.numbers.shortage, aggregate.numbers.shortage);
    assert.equal(previous.numbers.affected, aggregate.numbers.affected);
    return;
  }
  const stock = await ask('Component A stock and demand', detail);
  sameScope(stock, 'answered', aggregate.releaseId);
  assert.equal(stock.numbers.stock, 80);
  assert.equal(stock.numbers.demand, 120);
  const zero = await ask('Recorded zero for B', '华东组件 B 需要补货吗？');
  sameScope(zero, 'answered', aggregate.releaseId);
  assert.equal(zero.numbers.shortage, 0);
  const missing = await ask('No record for Z', '华东组件 Z 缺多少件？');
  sameScope(missing, 'no_records', aggregate.releaseId);
  assert.equal(missing.numbers, undefined);
  const both = await ask('Combined Cube, Ontop inventory, BOM, and supply in one turn', combined);
  sameScope(both, 'answered', aggregate.releaseId);
  assert.equal(both.numbers.stock, 80);
  assert.equal(both.numbers.demand, 120);
  assert.equal(both.numbers.affected, 1);
  assert.deepEqual(new Set(both.evidence.map(item => item.toolKind)), new Set(['cube', 'ontop']));
  const supply = both.evidence.find(item => item.bom);
  assert.deepEqual(supply.bom.map(item => item.productName).sort(), ['成品乙', '成品甲'].sort());
  assert(supply.qualifications.some(item => item.recordId === 'QF-001' && item.applicable));
  assert(supply.qualifications.some(item => item.recordId === 'QF-002' && !item.applicable));
  assert(supply.quotes.some(item => item.recordId === 'QT-001' && item.applicable
    && item.version === 'V1' && Number(item.price) === 350 && item.currency === 'CNY'));
  assert(supply.quotes.some(item => item.recordId === 'QT-002' && !item.applicable));
  assert.equal(supply.sop.clause, '4.2');
  assert.match(both.answer, /供应商甲/);
  assert.doesNotMatch(both.answer, /供应商乙/);
  const ambiguous = await ask('Two authorized business domains require clarification',
    '华东库存缺口是多少以及华南质量检验通过率是多少？', { actor: 'admin' });
  assert.equal(ambiguous.status, 'clarification_required');
  const selected = ambiguous.options.find(option => option.domainId === 'replenishment' && option.plant === 'EAST');
  assert(ambiguous.options.some(option => option.domainId === 'quality' && option.plant === 'SOUTH'));
  assert(selected?.optionId && ambiguous.conversationId);
  await ask('An independent identity cannot resume the clarification', '华东补货',
    { body: { conversationId: ambiguous.conversationId, optionId: selected.optionId },
      expected: 409, code: 'CONVERSATION_EXPIRED' });
  const scoped = await ask('Reply in the same authorized conversation', '华东补货', { actor: 'admin',
    body: { conversationId: ambiguous.conversationId, optionId: selected.optionId } });
  sameScope(scoped, 'answered', aggregate.releaseId);
  const unsupported = await ask('Unmatched business subject', '今天的天气预报是什么？');
  assert.equal(unsupported.status, 'clarification_required');
  assert.deepEqual(unsupported.options, []);
  await ask('Authorized scope without an active release', '华南组件 A 的补货缺口是多少？',
    { actor: 'admin', expected: 409, code: 'NO_ACTIVE_RELEASE' });
  await ask('Forbidden other plant', '华南组件 A 缺多少？', { expected: 403, code: 'FORBIDDEN' });
  await ask('Forbidden client-selected draft', summary, { body: { candidateId: 'ontology' }, expected: 403, code: 'FORBIDDEN' });
  await ask('Anonymous formal entry', summary, { actor: null, expected: 401 });
  if (path === '/v1/ask') {
    await call('Candidate route closes after normal cutover', '/v1/ask/t9', {
      body: { question: summary }, expected: 404, code: 'NOT_FOUND',
    });
    const retainedQuality = await ask('Existing authorized quality fixture contract', '华南质量检验情况如何？',
      { actor: 'planner-south' });
    assert.equal(retainedQuality.mode, 'fixture');
    assert.match(retainedQuality.answer, /检查 20 批，合格 18 批/);
  }
});
