import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fakeDynamo } from '../fake-dynamo.test.mjs';
import { createDynamoConversationStore } from './dynamo-conversations.mjs';
import { clarificationOptions, conversationStore, resolveAskScope, semanticPrevious, semanticSummary } from './turn.mjs';

const user = { issuer: 'https://idp', subject: 'alice' };
const start = 1_800_000_000_000;

function stores() {
  const clock = { time: start };
  const client = fakeDynamo();
  const open = () => createDynamoConversationStore({ table: 'conversations', client, now: () => clock.time });
  return { clock, client, open };
}

for (const [name, create] of [['memory', () => {
  const clock = { time: start };
  const store = conversationStore(() => clock.time);
  return { clock, open: () => store };
}], ['DynamoDB', stores]]) {
  test(name + ' conversations keep state, serialize turns and expire for their owner only', async () => {
    const { clock, open } = create();
    const [first, second] = [open(), open()];
    const begin = async (store, request = {}, identity = user) => store.begin(request, identity);
    const turn = await begin(first);
    const { id: conversationId } = turn;
    await assert.rejects(begin(second, { conversationId }), { code: 'CONVERSATION_BUSY' });
    await assert.rejects(begin(second, { conversationId }, { ...user, subject: 'bob' }), { code: 'CONVERSATION_EXPIRED' });
    await turn.done({ selected: 'replenishment/EAST', semantic: { questions: ['q'] } });

    const next = await begin(second, { conversationId });
    assert.deepEqual([next.id, next.selected, next.semantic, next.pending], [conversationId, 'replenishment/EAST', { questions: ['q'] }, undefined]);
    await next.done({ semantic: undefined });
    const last = await begin(first, { conversationId });
    assert.deepEqual([last.selected, last.semantic], ['replenishment/EAST', undefined]);
    await last.done();
    await assert.rejects(begin(first, { conversationId }, { ...user, issuer: 'https://other' }), { code: 'CONVERSATION_EXPIRED' });
    clock.time += 15 * 60_000 + 1000;
    await assert.rejects(begin(first, { conversationId }), { code: 'CONVERSATION_EXPIRED' });
    for (const request of [{ conversationId: 'x' }, { conversationId: 7 }, { optionId: conversationId }, { conversationId, optionId: 'x' }]) {
      await assert.rejects(begin(first, request), { code: 'BAD_REQUEST' });
    }
  });
}

test('concurrent tasks claim a conversation once and an abandoned claim ends with its lease', async () => {
  const { clock, client, open } = stores();
  const created = await open().begin({}, user);
  await created.done({ selected: 'a/EAST' });
  const request = { conversationId: created.id };
  const claims = await Promise.allSettled([open().begin(request, user), open().begin(request, user), open().begin(request, user)]);
  assert.deepEqual(claims.map(({ status, reason }) => reason?.code ?? status).sort(), ['CONVERSATION_BUSY', 'CONVERSATION_BUSY', 'fulfilled']);
  const abandoned = claims.find(({ status }) => status === 'fulfilled').value;

  clock.time += 3 * 60_000 + 1;
  const taken = await open().begin(request, user);
  assert.equal(taken.selected, 'a/EAST');
  // The first task comes back late and must not overwrite the turn that replaced it.
  assert.equal(await abandoned.done({ selected: 'stale' }), false);
  assert.equal(client.items.get(created.id).busy.BOOL, true);
  assert.equal(await taken.done({ selected: 'b/EAST' }), true);
  const item = client.items.get(created.id);
  assert.deepEqual(JSON.parse(item.state.S), { selected: 'b/EAST' });
  assert.equal(item.busy.BOOL, false);
  assert.equal(Number(item.expiresAt.N), Math.floor(clock.time / 1000) + 900);
});

test('oversized state drops context first, lost responses keep the claim and outages are reported', async () => {
  const { client, open } = stores();
  const turn = await open().begin({}, user);
  await turn.done({ selected: 'a/EAST', semantic: { sql: '长'.repeat(30_000) }, pending: { question: 'q', options: [] } });
  const { S: text } = client.items.get(turn.id).state;
  assert.ok(Buffer.byteLength(text) <= 64 * 1024);
  assert.deepEqual(JSON.parse(text), { selected: 'a/EAST', pending: { question: 'q', options: [] } });

  client.lostResponse = true;
  const repeated = await open().begin({ conversationId: turn.id }, user);
  assert.equal(repeated.selected, 'a/EAST');
  client.failure = new Error('unavailable');
  await assert.rejects(repeated.done(), /unavailable/);
  await assert.rejects(open().begin({}, user), { code: 'TOOL_UNAVAILABLE' });
});

const matching = (items, question) => items.filter(item => item.aliases.some(alias => question.includes(alias)));
const catalog = { plants: [{ id: 'EAST', name: '华东工厂', aliases: ['华东'] }, { id: 'SOUTH', name: '华南工厂', aliases: ['华南'] }],
  domains: [{ id: 'replenishment', name: '补货', aliases: ['补货'] }, { id: 'quality', name: '质量', aliases: ['质量'] }] };
const resolve = (question, turn, plants = ['EAST', 'SOUTH'], optionId) =>
  resolveAskScope({ catalog, grants: [], question, turn, optionId, plantAccess: () => plants,
    matchScope: text => ({ domains: matching(catalog.domains, text), plants: matching(catalog.plants, text) }) });

test('a follow-up that names only another plant stays in the semantic domain and within the grants', () => {
  const turn = { selected: 'replenishment/EAST', semantic: { domainId: 'replenishment' } };
  const { scope } = resolve('那华南呢？', turn);
  assert.deepEqual([scope.domain.id, scope.plant], ['replenishment', 'SOUTH']);
  assert.deepEqual(resolve('华东和华南对比呢', turn).scopes.map(({ plant }) => plant), ['EAST', 'SOUTH']);
  assert.throws(() => resolve('那华南呢？', turn, ['EAST']), { code: 'FORBIDDEN' });
  assert.deepEqual(resolve('那华南呢？', { selected: 'replenishment/EAST' }).scopes, []);
});

test('a clarification survives storage as JSON and returns the catalog scope', () => {
  const options = clarificationOptions([{ domain: catalog.domains[0], plant: 'EAST' }, { domain: catalog.domains[0], plant: 'SOUTH' }], id => id);
  const pending = JSON.parse(JSON.stringify({ question: '补货多少', options }));
  assert.deepEqual(pending.options[0].scope, { domain: { id: 'replenishment' }, plant: 'EAST' });
  const chosen = resolve('华南', { pending }, undefined, pending.options[1].optionId);
  assert.equal(chosen.scope.domain, catalog.domains[0]);
  assert.deepEqual([chosen.scope.plant, chosen.question], ['SOUTH', '补货多少']);
});

test('a Context without a dimension resolves without a plant, whatever plant names the question holds', () => {
  const finance = { id: 'finance', name: '财务', aliases: ['财务', '费用'], plants: [] };
  const mixed = { ...catalog, domains: [...catalog.domains.map(domain => ({ plants: ['EAST', 'SOUTH'], ...domain })), finance] };
  const grants = [{ role: 'planner', domainId: 'finance', plants: [] }, { role: 'planner', domainId: 'replenishment', plants: ['EAST'] }];
  const ask = (question, turn = {}, { optionId, given = grants } = {}) => resolveAskScope({ catalog: mixed, grants: given, question, turn, optionId,
    plantAccess: (list, id) => list.filter(({ domainId }) => domainId === id).flatMap(({ plants }) => plants),
    matchScope: text => ({ domains: matching(mixed.domains, text), plants: matching(mixed.plants, text) }) });
  const chosen = result => result.scope && [result.scope.domain.id, result.scope.plant];
  assert.deepEqual(chosen(ask('费用多少')), ['finance', null]);
  assert.deepEqual(chosen(ask('华南的费用多少')), ['finance', null]);
  // Follow-ups stay in the Context, and other Contexts keep their checks.
  const follow = { selected: 'finance/', semantic: { domainId: 'finance' } };
  assert.deepEqual(chosen(ask('那华南呢？', follow)), ['finance', null]);
  assert.deepEqual(chosen(ask('按月呢？', follow)), ['finance', null]);
  assert.throws(() => ask('那华南呢？'), { code: 'FORBIDDEN' });
  assert.throws(() => ask('华南补货多少'), { code: 'FORBIDDEN' });
  assert.throws(() => ask('费用多少', {}, { given: grants.slice(1) }), { code: 'FORBIDDEN' });
  assert.throws(() => ask('费用多少', {}, { given: [{ role: 'reviewer', domainId: 'finance', plants: [] }] }), { code: 'FORBIDDEN' });

  const { scopes } = ask('补货和费用');
  const options = JSON.parse(JSON.stringify(clarificationOptions(scopes, id => id)));
  assert.deepEqual(options.map(({ contextId, plant, plantName }) => [contextId, plant, plantName]),
    [['replenishment', 'EAST', 'EAST'], ['finance', null, null]]);
  const pending = { question: '补货和费用', options };
  assert.deepEqual(chosen(ask('财务', { pending }, { optionId: options[1].optionId })), ['finance', null]);
  assert.deepEqual(chosen(ask('华东', { pending })), ['replenishment', 'EAST']);
});

test('the semantic summary is bounded and drops SQL of another revision', () => {
  let summary;
  for (const question of ['一', '二', '三', '四'.repeat(900)]) {
    summary = semanticSummary({ domainId: 'd', revision: 'r1', question, sql: 'SELECT 1', rowCount: 2, previous: summary });
  }
  assert.deepEqual(summary.questions.map(({ length }) => length), [1, 1, 500]);
  assert.deepEqual(semanticPrevious(summary, 'd', 'r1'), { questions: summary.questions, sql: 'SELECT 1', rowCount: 2 });
  assert.deepEqual(semanticPrevious(summary, 'd', 'r2'), { questions: summary.questions });
  assert.equal(semanticPrevious(summary, 'other', 'r1'), undefined);
  assert.equal(semanticPrevious(undefined, 'd', 'r1'), undefined);
  assert.equal(semanticSummary({ domainId: 'd', revision: 'r1', question: 'q', sql: 'x'.repeat(9000), rowCount: 1 }).sql, undefined);
});
