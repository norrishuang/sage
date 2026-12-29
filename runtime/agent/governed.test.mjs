import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { makeServer } from './agent.mjs';
import { planTurn, renderTurn } from './governed.mjs';

const ask = (question, previous) => planTurn({ question, contextId: 'replenishment', previous });
const scope = { plantName: '华东工厂', dataAsOf: '2026-06-15T01:00:00.000Z' };

test('plans stock, demand, shortage, BOM, supply and aggregate questions as distinct operations', async () => {
  const detail = await ask('组件 A 库存和需求多少，缺口多大，会影响哪些成品，谁能供货？');
  assert.deepEqual(detail, { status: 'ready', intents: ['stock', 'demand', 'shortage', 'bom', 'supply'],
    component: 'A', modelStatus: 'fixed' });
  const total = await ask('华东有几种组件缺料，共缺多少？');
  assert.deepEqual(total, { status: 'ready', intents: ['shortage', 'shortage_count'], modelStatus: 'fixed' });
  assert.equal((await ask('Which components are in shortage?')).component, undefined);
  assert.deepEqual(await planTurn({ question: '合格多少批？', contextId: 'quality' }),
    { status: 'ready', intents: ['quality'], modelStatus: 'fixed' });
});

test('clarifies missing or ambiguous components and handles short follow-up replies', async () => {
  const pending = await ask('会影响哪些成品，哪家能供货？');
  assert.equal(pending.status, 'clarification_required');
  assert.match(pending.clarification, /组件/);
  assert.deepEqual(pending.intents, ['bom', 'supply']);
  const followUp = await ask('B？', { intents: pending.intents });
  assert.deepEqual(followUp, { status: 'ready', intents: ['bom', 'supply'], component: 'B', modelStatus: 'fixed' });
  const carried = await ask('供应商呢？', { component: 'A', intents: ['stock'] });
  assert.equal(carried.component, 'A');
  assert.deepEqual(carried.intents, ['supply']);
  assert.equal((await ask('组件 A 或组件 B 的 BOM')).status, 'clarification_required');
  assert.equal((await ask('2026 年 2 月 30 日，组件 A 谁供货')).status, 'clarification_required');
  assert.equal((await ask('2026年6月15日', { component: 'A', intents: ['supply'] })).businessDate, '2026-06-15');
});

test('sends only the opted-in original question through the existing model relay', async () => {
  const question = '华东第一个原料的缺料情况';
  const fixed = await planTurn({ question, contextId: 'replenishment' }, () => assert.fail('model called'));
  assert.equal(fixed.modelStatus, 'fixed');
  const model = async (...args) => {
    assert.deepEqual(args, [question]);
    return 'A';
  };
  const chosen = await planTurn({ question, contextId: 'replenishment', useModel: true,
    previous: { component: 'B', intents: ['stock'] } }, model);
  assert.equal(chosen.modelStatus, 'used');
  assert.equal(chosen.component, 'A');
  const fallback = await planTurn({ question: '第一种组件的库存', contextId: 'replenishment', useModel: true }, () => {
    throw new Error('relay unavailable');
  });
  assert.equal(fallback.component, 'A');
  assert.equal(fallback.modelStatus, 'fallback');
});

test('renders scoped facts with quantities, eligible supplier evidence, and missing records', async () => {
  const plan = await ask('组件 A 库存、需求、缺口、影响成品、供应商及华东一共有几种组件缺料？');
  const result = renderTurn({ plan, facts: { ...scope, inventory: { stock: 80, available: 80, demand: 120, shortage: 40 },
    metrics: { shortage: 40, shortageComponents: 1 }, bom: [{ productId: 'P-01', name: '成品甲' }],
    supply: { eligible: [{ supplierId: 'S-01', name: '供应商甲', qualificationId: 'QF-1', price: '350.00',
      currency: 'CNY', quoteId: 'QT-1', version: 'V1' }], sopClause: '4.2' },
  } });
  assert.equal(result.status, 'answered');
  for (const mention of ['2026-06-15', '库存 80 件', '需求 120 件', '缺口 40 件', '1 种组件', '成品甲',
    '供应商甲', 'QF-1', '350.00 元', '版本 V1', 'SOP 4.2']) assert.ok(result.answer.includes(mention), mention);
  const shortage = await ask('组件 B 缺多少？');
  assert.match(renderTurn({ plan: shortage, facts: { ...scope, inventory: { shortage: 0 } } }).answer, /缺口 0 件/);
  const missing = renderTurn({ plan: shortage, facts: { ...scope, inventory: null } });
  assert.equal(missing.status, 'no_records');
  assert.match(missing.answer, /没有找到缺口记录/);
  const supply = renderTurn({ plan: await ask('组件 B 谁能供货？'),
    facts: { ...scope, supply: { eligible: [], missing: ['qualification', 'quote', 'sop'] } } });
  assert.equal(supply.status, 'no_records');
  assert.match(supply.answer, /适用日期的供应商资质、有版本的报价、适用的 SOP 条款/);
});

test('AgentCore HTTP protocol keeps governed planning and rendering separate from legacy tools', async t => {
  const server = makeServer({ runtime: true, contextUrl: 'http://127.0.0.1:1',
    query: () => assert.fail('legacy tool called'), model: () => assert.fail('model called without opt-in') });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const invoke = async payload => {
    const reply = await fetch('http://127.0.0.1:' + server.address().port + '/invocations', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ protocol: 'sage-t9', requestId: '53aa26ad-c2d3-428c-a70a-96f85abca94e', plant: 'EAST',
        ...payload }),
    });
    assert.equal(reply.status, 200);
    return reply.json();
  };
  const request = { action: 'plan', contextId: 'replenishment', question: '组件 A 库存和需求' };
  assert.equal((await invoke({ ...request, releaseId: 'untrusted' })).status, 400);
  assert.equal((await invoke({ ...request, previous: { role: 'admin' } })).status, 400);
  assert.equal((await invoke({ ...request, useModel: 'true' })).status, 400);
  assert.equal((await invoke({ ...request, requestId: 'bad' })).status, 400);
  const { status, body } = await invoke(request);
  assert.equal(status, 200);
  assert.equal(body.backend, 'agentcore');
  const rendered = await invoke({ action: 'render', plan: body.plan,
    facts: { ...scope, inventory: { stock: 80, demand: 120 } } });
  assert.equal(rendered.body.backend, 'agentcore');
  assert.match(rendered.body.result.answer, /库存 80 件.*需求 120 件/);
});
