import assert from 'node:assert/strict';
import test from 'node:test';
import { SageError } from '../errors.mjs';
import { createScopedSql } from '../mcp/scoped-sql.mjs';
import { checkPlan, lexicalCheck } from '../mcp/sql-guard.mjs';
import { loadRegistry } from '../release/registry.mjs';
import { guardRevision } from './draft-guard.mjs';
import { loadSemanticModel } from './model.mjs';
import { configureSemantic } from './service.mjs';
import { createTrials, metricSql } from './trial.mjs';

const demo = () => structuredClone(loadSemanticModel(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
const domainId = 'replenishment';
const editor = { issuer: 'https://idp', subject: 'editor', accessGroups: [] };
const grant = (role, ...plants) => ({ role, domainId, plants });
const queryExecutionId = '20000000-0000-4000-8000-000000000001';
const stock = 'sage_demo.inventory_snapshot';

function memoryStore() {
  const files = new Map([['state', JSON.stringify({ sequence: 0, version: 0, draft: null, review: null, approved: null, scans: [], history: [], operations: {} })]]);
  let etag = 0;
  return {
    load: async () => ({ state: JSON.parse(files.get('state')), etag: String(etag) }),
    save: async (scope, tag, state) => tag === String(etag) && Boolean(files.set('state', JSON.stringify(state)) && ++etag),
    putArtifact: async (scope, kind, id, value) => { files.set(id, value); },
    getArtifact: async (scope, kind, id) => files.get(id) ?? null
  };
}

// The executor applies the real lexical and plan checks to a scripted plan: the tables the SQL names and the plants it filters.
function setup({ scopes = [{ id: 'plant', label: '工厂', column: 'plant_id' }], execute, dataAccess, limitSql } = {}) {
  const calls = [];
  const store = memoryStore();
  const semantic = configureSemantic({ SAGE_SEMANTIC_DOMAINS_JSON: JSON.stringify({ [domainId]: { databases: ['sage_demo'], scopes } }) },
    loadRegistry().catalog, { store });
  const executor = { async execute(sql, options) {
    calls.push({ sql, options });
    lexicalCheck(sql);
    const plants = [...sql.matchAll(/'([A-Z]+)'/g)].map(match => match[1]);
    const tables = [...new Set([...sql.matchAll(/"([a-z_]+)"\."([a-z_]+)"/g)].map(match => match[1] + '.' + match[2]))].map(key => {
      const [schema, table] = key.split('.');
      return { catalog: 'awsdatacatalog', schema, table, none: false,
        constraints: plants.length ? { plant_id: { values: plants, nullsAllowed: false, none: false } } : {} };
    });
    const check = checkPlan({ tables }, options);
    return execute?.(sql, options) ?? { columns: [{ name: 'plant_id', type: 'varchar' }, { name: 'value', type: 'bigint' }],
      rows: [{ plant_id: plants[0] ?? 'EAST', value: 40 }], truncated: false, queryExecutionId, bytesScanned: 10, executionMs: 5, check };
  } };
  const trials = createTrials({ semantic, scopedSql: createScopedSql({ executor, dataAccess }), limitSql, now: () => new Date('2026-12-29T00:00:00.000Z') });
  let version = 0;
  const save = async model => (await semantic.handle({ action: 'semantic.draft', domainId, actor: editor,
    payload: { operationId: 'op-' + version, expectedVersion: version++, model } })).draft.revision;
  const run = (payload, grants = [grant('editor', 'EAST')]) => trials.run({ domainId, payload, identity: editor, grants });
  const list = async (grants = [grant('reviewer', 'EAST', 'SOUTH')]) => (await trials.list({ domainId, grants })).trials;
  return { semantic, trials, calls, save, run, list };
}

test('a metric trial groups by the chosen dimensions within the caller scope', async () => {
  const { calls, save, run, list, semantic } = setup();
  const model = demo();
  model.metrics[0].filters = ['available_units > 0 OR component_id IS NOT NULL'];
  const revision = await save(model);
  const result = await run({ revision, kind: 'metric', id: 'shortageUnits', dimensions: ['plant_id'] });
  assert.equal(calls[0].sql, 'SELECT "plant_id", SUM(GREATEST(net_demand_7d_units - available_units, 0)) AS value\n'
    + 'FROM "sage_demo"."inventory_snapshot"\n'
    + 'WHERE (available_units > 0 OR component_id IS NOT NULL) AND "plant_id" IN (\'EAST\')\nGROUP BY "plant_id"\nLIMIT 50');
  assert.deepEqual([calls[0].options.maxRows, calls[0].options.grants, calls[0].options.database], [50, { plant: ['EAST'] }, 'sage_demo']);
  assert.deepEqual([result.status, result.rows, result.bytesScanned, result.queryExecutionId, result.dimensions, result.sql],
    ['succeeded', [{ plant_id: 'EAST', value: 40 }], 10, queryExecutionId, ['plant_id'], calls[0].sql]);
  // A trial does not change the draft or its version.
  const state = await semantic.handle({ action: 'semantic.state', domainId });
  assert.deepEqual([state.version, state.draft.revision, state.approved], [1, revision, null]);
  const [stored] = await list();
  assert.deepEqual([stored.id, stored.current, stored.rowCount, stored.by.subject], ['shortageUnits', ['draft'], 1, 'editor']);

  await run({ revision, kind: 'metric', id: 'shortageUnits', dimensions: [] });
  assert.match(calls[1].sql, /^SELECT SUM\(.*\) AS value\nFROM .*\nWHERE .*\nLIMIT 50$/);
  assert.equal((await list()).length, 1);
  // Another definition makes the stored trial outdated, another label does not.
  model.metrics[0].label = '缺口';
  await save(model);
  assert.deepEqual((await list())[0].current, ['draft']);
  model.metrics[0].expression = 'SUM(available_units)';
  await save(model);
  assert.deepEqual((await list())[0].current, []);
});

test('scope values are quoted, and a caller without values gets no statement', () => {
  const source = demo().sources[0];
  const metric = demo().metrics[0];
  assert.match(metricSql(metric, source, { grants: { plant: ["O'X"] } }), /IN \('O''X'\)/);
  assert.throws(() => metricSql(metric, source, { grants: {} }), { code: 'SQL_SCOPE_REQUIRED', table: stock, column: 'plant_id' });
});

test('structured metrics render their measure and typed filters; joined parts wait for the compiler', () => {
  const model = demo();
  const source = model.sources[3];
  const metric = { ...model.metrics.find(item => item.id === 'lowestQuotePrice'),
    filters: [{ column: 'supplier_id', op: 'in', values: ["S'1", 'S2'] }, { column: 'unit_price_cny', op: '>', value: 0 }] };
  assert.equal(metricSql(metric, source, { grants: { plant: ['EAST'] } }), [
    'SELECT "plant_id", "component_id", "supplier_id", MIN("unit_price_cny") AS value',
    'FROM "sage_demo"."supplier_quote"',
    `WHERE ("supplier_id" IN ('S''1', 'S2')) AND ("unit_price_cny" > 0) AND "plant_id" IN ('EAST')`,
    'GROUP BY "plant_id", "component_id", "supplier_id"', 'LIMIT 50'].join('\n'));
  metric.filters.push({ column: 'SupplierQualification.valid_to', op: '>=', value: '2026-01-01' });
  assert.throws(() => metricSql(metric, source, { grants: { plant: ['EAST'] } }), { code: 'NOT_IMPLEMENTED' });
});

test('verified queries and ad-hoc SQL run under the caller scope, and only elements keep their result', async () => {
  const { calls, save, run, list } = setup();
  const revision = await save(demo());
  const id = 'plant-shortage-summary';
  await run({ revision, kind: 'verifiedQuery', id });
  assert.equal(calls[0].sql, demo().verifiedQueries[0].sql);
  await assert.rejects(run({ revision, kind: 'verifiedQuery', id }, [grant('editor', 'SOUTH')]), { code: 'SQL_SCOPE_REQUIRED', details: [
    { field: 'table', message: stock }, { field: 'column', message: 'plant_id' }, { field: 'allowed', message: 'SOUTH' }] });
  const [failed] = await list();
  assert.deepEqual([failed.status, failed.errorCode, failed.details.map(({ field }) => field)], ['failed', 'SQL_SCOPE_REQUIRED', ['table', 'column']]);

  const sql = (text, grants) => run({ revision, kind: 'sql', sql: text }, grants);
  assert.equal((await sql(`SELECT 1 FROM "sage_demo"."inventory_snapshot" WHERE plant_id = 'EAST'`)).kind, 'sql');
  await assert.rejects(sql('SELECT 1 FROM "sage_demo"."inventory_snapshot"'), { code: 'SQL_SCOPE_REQUIRED' });
  await assert.rejects(sql(`SELECT 1 FROM "other"."payroll" WHERE plant_id = 'EAST'`), { code: 'SQL_TABLE_FORBIDDEN' });
  await assert.rejects(sql('DROP TABLE t'), { code: 'SQL_REJECTED', details: [{ field: 'reason', message: 'not_select' }] });
  assert.deepEqual((await list()).map(trial => trial.id), [id]);
});

test('results are capped, stored in short form and hidden from viewers without the scope', async () => {
  const wide = { columns: [{ name: 'note', type: 'varchar' }], rows: Array.from({ length: 60 }, () => ({ note: 'x'.repeat(500) })), truncated: false,
    queryExecutionId, bytesScanned: 1, check: { tables: [stock], scopes: { [stock]: { plant: ['EAST'] } } } };
  const { save, run, list } = setup({ execute: () => wide });
  const revision = await save(demo());
  const result = await run({ revision, kind: 'metric', id: 'shortageUnits' });
  assert.deepEqual([result.rows.length, result.truncated], [50, true]);
  const [stored] = await list();
  assert.deepEqual([stored.rows.length, stored.rowCount, stored.rows[0].note.length], [10, 50, 201]);
  const [other] = await list([grant('reviewer', 'SOUTH')]);
  assert.deepEqual([other.rowsHidden, 'rows' in other, other.queryExecutionId], [true, false, queryExecutionId]);
});

test('requests are checked, and failures keep their codes without leaking internals', async () => {
  const revision = 'a'.repeat(64);
  const broken = [undefined, Object.assign(new SageError('SQL_FAILED'), { detail: 'DIVISION_BY_ZERO', queryExecutionId }), new Error('arn:aws-cn:secret')];
  const { save, run, list, calls } = setup({ execute: () => { const error = broken.shift(); if (error) throw error; } });
  const saved = await save(demo());
  for (const payload of [{ kind: 'metric', id: 'x' }, { revision: 'x', kind: 'sql', sql: 'SELECT 1' }, { revision, kind: 'other', id: 'x' },
    { revision, kind: 'constructor', id: 'x' }, { revision, kind: 'metric' }, { revision, kind: 'metric', id: 'x', sql: 'SELECT 1' }, { revision, kind: 'sql' },
    { revision, kind: 'sql', sql: ' ' }, { revision, kind: 'sql', sql: 'SELECT 1', dimensions: [] }, { revision, kind: 'metric', id: 'x', dimensions: ['a"b'] },
    { revision: saved, kind: 'metric', id: 'shortageUnits', dimensions: ['available_units'] }]) {
    await assert.rejects(run(payload), { code: 'BAD_REQUEST' }, JSON.stringify(payload));
  }
  await assert.rejects(run({ revision, kind: 'sql', sql: 'SELECT 1' }), { code: 'NOT_FOUND' });
  await assert.rejects(run({ revision: saved, kind: 'metric', id: 'missing' }), { code: 'NOT_FOUND' });
  assert.equal(calls.length, 0);
  const metric = { revision: saved, kind: 'metric', id: 'shortageUnits' };
  await run(metric);
  await assert.rejects(run(metric), { code: 'SQL_FAILED' });
  assert.deepEqual((await list())[0].details, [{ field: 'detail', message: 'DIVISION_BY_ZERO' }, { field: 'queryExecutionId', message: queryExecutionId }]);
  await assert.rejects(run(metric), error => error.code === 'TOOL_UNAVAILABLE' && !/arn/.test(JSON.stringify(error)));
  assert.equal((await list())[0].errorCode, 'SQL_FAILED');

  const limited = setup({ limitSql: async () => { throw new SageError('RATE_LIMITED'); } });
  const kept = await limited.save(demo());
  await assert.rejects(limited.run({ ...metric, revision: kept }), { code: 'RATE_LIMITED' });
  assert.deepEqual([limited.calls.length, (await limited.list()).length], [0, 0]);
});

test('members of an access group run trials with the role and plants of the group', async () => {
  const athena = {};
  const { calls, save, run } = setup({ dataAccess: { resolve: () => ({ mode: 'group', groupId: 'g', workgroup: 'wg', plants: ['EAST'] }), athenaFor: async () => athena } });
  const revision = await save(demo());
  await run({ revision, kind: 'metric', id: 'shortageUnits' }, [grant('editor', 'EAST', 'SOUTH')]);
  const { options } = calls[0];
  assert.deepEqual([options.workgroup, options.athena === athena, options.grants], ['wg', true, { plant: ['EAST'] }]);
});

test('a draft cannot widen what its editor may read', async () => {
  const { semantic, save, run } = setup();
  const tampered = demo();
  delete tampered.scopes;
  for (const source of tampered.sources) {
    delete source.rowScopes;
    // Hiding the column does not hide it from the configuration.
    source.columns = source.columns.filter(({ name }) => name !== 'plant_id' || source.id !== 'supplier-quote');
  }
  tampered.sources.push({ ...tampered.sources[0], id: 'payroll', database: 'hr', table: 'payroll' });
  tampered.concepts = tampered.concepts.filter(({ source }) => source === 'inventory-snapshot').map(({ relationships: _, ...concept }) => concept);
  delete tampered.relationships;
  tampered.metrics = tampered.metrics.filter(({ source }) => source === 'inventory-snapshot');
  tampered.documents = [];
  tampered.verifiedQueries = [];
  const revision = await save(tampered);
  const sql = text => run({ revision, kind: 'sql', sql: text });
  for (const table of ['inventory_snapshot', 'supplier_quote']) {
    await assert.rejects(sql(`SELECT * FROM "sage_demo"."${table}"`), { code: 'SQL_SCOPE_REQUIRED', allowed: ['EAST'] });
  }
  await assert.rejects(sql(`SELECT * FROM "hr"."payroll" WHERE plant_id = 'EAST'`), { code: 'SQL_TABLE_FORBIDDEN' });
  const draft = await semantic.draft(domainId, ['EAST']);
  assert.deepEqual([draft.blocked, draft.model.scopes, draft.model.sources[0].rowScopes], [['hr.payroll'], [{ id: 'plant', label: '工厂' }], { plant: 'plant_id' }]);
});

test('the approved revision, the configuration and the scan decide the row scope of a draft table', () => {
  const domain = { id: domainId, plants: ['EAST', 'SOUTH'] };
  const [source] = demo().sources;
  const { rowScopes: _, ...open } = source;
  const draft = { ...demo(), sources: [open], concepts: [], relationships: [], metrics: [], verifiedQueries: [], documents: [] };
  const config = (extra = {}, scopes = [{ id: 'plant', label: '工厂' }]) => ({ sources: [{ database: 'sage_demo', ...extra }], scopes });
  const guard = (options, values = ['EAST'], model = draft) => {
    const { model: { sources }, blocked, unbound } = guardRevision(model, { domain, values, ...options });
    return [sources[0]?.rowScopes, blocked, unbound];
  };
  const bound = [{ plant: 'plant_id' }, [], []];
  assert.deepEqual(guard({ approved: demo() }), bound);
  assert.deepEqual(guard({ config: config({ scopeColumn: 'plant_id' }) }), bound);
  assert.deepEqual(guard({ config: config({ scopeColumn: 'region' }), scanned: demo() }), [undefined, [], []]);
  // Nothing confirms the scope: only someone who may read every value can use the table.
  assert.deepEqual(guard({ config: config() }), [undefined, [stock], []]);
  assert.deepEqual(guard({ config: config() }, ['EAST', 'SOUTH']), [undefined, [], [stock]]);
  assert.deepEqual(guard({ config: config() }, ['EAST'], { ...draft, sources: [source] }), bound);
  assert.deepEqual(guard({ config: config({ scopeColumn: 'plant_id', exclude: ['inventory_*'] }) }), [undefined, [stock], []]);
  assert.deepEqual(guard({}), [undefined, [stock], []]);
  // A managed Context without a dimension is open to every grant, whatever an older approved revision says.
  assert.deepEqual(guard({ approved: demo(), config: config({}, []), domain: { managed: true, plants: [] } }, []), [undefined, [], []]);
});
