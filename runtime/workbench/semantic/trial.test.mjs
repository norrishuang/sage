import assert from 'node:assert/strict';
import test from 'node:test';
import { SageError } from '../errors.mjs';
import { createScopedSql } from '../mcp/scoped-sql.mjs';
import { checkPlan, lexicalCheck } from '../mcp/sql-guard.mjs';
import { loadRegistry } from '../release/registry.mjs';
import { guardRevision } from './draft-guard.mjs';
import { loadSemanticModel } from './model.mjs';
import { configureSemantic } from './service.mjs';
import { createTrials } from './trial.mjs';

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
    // A compiled metric returns its own columns; anything else a plant and a value.
    const names = /AS "shortage_units"$/m.test(sql) ? [...sql.split('\n')[0].matchAll(/"(\w+)"(?=,|$)/g)].map(match => match[1]) : ['plant_id', 'value'];
    const numeric = name => name === 'value' || name === 'shortage_units';
    return execute?.(sql, options) ?? { columns: names.map(name => ({ name, type: numeric(name) ? 'bigint' : 'varchar' })),
      rows: [Object.fromEntries(names.map(name => [name, numeric(name) ? 40 : plants[0] ?? 'EAST']))], truncated: false,
      queryExecutionId, bytesScanned: 10, executionMs: 5, check };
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
  assert.equal(calls[0].sql, 'SELECT "plant_id", (SUM(GREATEST(net_demand_7d_units - available_units, 0))) AS "shortage_units"\n'
    + 'FROM "sage_demo"."inventory_snapshot"\n'
    + 'WHERE (available_units > 0 OR component_id IS NOT NULL) AND "plant_id" IN (\'EAST\')\nGROUP BY 1\nORDER BY 1\nLIMIT 50');
  assert.deepEqual([calls[0].options.maxRows, calls[0].options.grants, calls[0].options.database], [50, { plant: ['EAST'] }, 'sage_demo']);
  assert.deepEqual([result.status, result.rows, result.bytesScanned, result.queryExecutionId, result.dimensions, result.sql],
    ['succeeded', [{ plant_id: 'EAST', shortage_units: 40 }], 10, queryExecutionId, ['plant_id'], calls[0].sql]);
  // A trial does not change the draft or its version.
  const state = await semantic.handle({ action: 'semantic.state', domainId });
  assert.deepEqual([state.version, state.draft.revision, state.approved], [1, revision, null]);
  const [stored] = await list();
  assert.deepEqual([stored.id, stored.current, stored.rowCount, stored.by.subject], ['shortageUnits', ['draft'], 1, 'editor']);

  await run({ revision, kind: 'metric', id: 'shortageUnits', dimensions: [] });
  assert.match(calls[1].sql, /^SELECT \(SUM\(.*\)\) AS "shortage_units"\nFROM .*\nWHERE .*\nLIMIT 50$/);
  assert.equal((await list()).length, 1);
  // Another definition makes the stored trial outdated, another label does not.
  model.metrics[0].label = '缺口';
  await save(model);
  assert.deepEqual((await list())[0].current, ['draft']);
  model.metrics[0].expression = 'SUM(available_units)';
  await save(model);
  assert.deepEqual((await list())[0].current, []);
});

test('metric trials compile joined dimensions and filters, and refuse repeated base rows', async () => {
  const repeated = [];
  const { calls, save, run, list } = setup({ execute: sql => repeated.shift()?.(sql) });
  const model = demo();
  model.metrics.find(item => item.id === 'lowestQuotePrice').filters = [{ column: 'SupplierQualification.valid_to', op: '>=', value: '2026-01-01' }];
  const revision = await save(model);
  const trial = { revision, kind: 'metric', id: 'lowestQuotePrice', dimensions: ['SupplierQualification.supplier_name'] };
  const result = (rows, keys, joinRows) => () => ({ columns: ['supplier_name', 'lowest_quote_price', 'sage_rows', 'sage_keys', 'sage_join_rows']
    .map(name => ({ name, type: 'varchar' })), rows: [{ supplier_name: 'S', lowest_quote_price: 9.5, sage_rows: rows, sage_keys: keys, sage_join_rows: joinRows }],
    truncated: false, queryExecutionId, bytesScanned: 1 });
  repeated.push(result(2, 2, 1), result(3, 2, 2));
  const ok = await run(trial);
  assert.match(calls[0].sql, /LEFT JOIN \(SELECT .* FROM "sage_demo"\."supplier_qualification" WHERE "plant_id" IN \('EAST'\)\) "sage_j1" ON /);
  assert.match(calls[0].sql, /WHERE \("sage_j1_valid_to" >= DATE '2026-01-01'\) AND "plant_id" IN \('EAST'\)/);
  assert.deepEqual([ok.columns.map(({ name }) => name), ok.rows], [['supplier_name', 'lowest_quote_price'], [{ supplier_name: 'S', lowest_quote_price: 9.5 }]]);
  await assert.rejects(run(trial), { code: 'METRIC_FAN_OUT_DETECTED' });
  const [failed] = await list();
  assert.deepEqual([failed.status, failed.errorCode], ['failed', 'METRIC_FAN_OUT_DETECTED']);
  await assert.rejects(run({ ...trial, dimensions: [] }, []), { code: 'SQL_SCOPE_REQUIRED', table: 'sage_demo.supplier_quote', column: 'plant_id' });
});

test('a metric trial buckets its time column by the chosen grain and keeps to the chosen range', async () => {
  const { calls, save, run, list } = setup();
  const model = demo();
  model.metrics[0].timeGrains = ['day', 'month'];
  const revision = await save(model);
  const trial = { revision, kind: 'metric', id: 'shortageUnits', dimensions: ['plant_id'], grain: 'month',
    timeRange: { from: '2026-12-01', to: '2027-01-01' } };
  const result = await run(trial);
  assert.match(calls[0].sql, /^SELECT "plant_id", date_trunc\('month', "snapshot_at_utc"\) AS "snapshot_at_utc_month", /);
  assert.match(calls[0].sql, /WHERE \("snapshot_at_utc" >= TIMESTAMP '2026-12-01'\) AND \("snapshot_at_utc" < TIMESTAMP '2027-01-01'\) AND "plant_id" IN \('EAST'\)\nGROUP BY 1, 2/);
  assert.deepEqual([result.grain, result.timeRange, (await list())[0].grain], ['month', trial.timeRange, 'month']);
  // A grain on a chosen time column replaces its default grain.
  await run({ ...trial, dimensions: ['snapshot_at_utc'], timeRange: undefined });
  assert.match(calls[1].sql, /^SELECT date_trunc\('month', "snapshot_at_utc"\) AS "snapshot_at_utc_month", [^]*\nGROUP BY 1\n/);
  await assert.rejects(run({ ...trial, grain: 'week' }), { code: 'METRIC_GRAIN_NOT_ALLOWED' });
  await assert.rejects(run({ ...trial, timeRange: { from: "2026-12-01' OR 1=1 --" } }), { code: 'METRIC_FILTER_INVALID' });
  await assert.rejects(run({ revision, kind: 'metric', id: 'lowestQuotePrice', grain: 'day' }), { code: 'METRIC_GRAIN_NOT_ALLOWED' });
  assert.equal(calls.length, 2);
  for (const payload of [{ ...trial, grain: 'hour' }, { ...trial, timeRange: {} }, { ...trial, timeRange: { from: 1 } },
    { ...trial, timeRange: { from: '2026-12-01', until: '2027-01-01' } }, { ...trial, timeRange: ['2026-12-01'] },
    { revision, kind: 'verifiedQuery', id: 'plant-shortage-summary', grain: 'day' }]) {
    await assert.rejects(run(payload), { code: 'BAD_REQUEST' }, JSON.stringify(payload));
  }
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
  const wide = { columns: [{ name: 'shortage_units', type: 'varchar' }], rows: Array.from({ length: 60 }, () => ({ shortage_units: 'x'.repeat(500) })), truncated: false,
    queryExecutionId, bytesScanned: 1, check: { tables: [stock], scopes: { [stock]: { plant: ['EAST'] } } } };
  const { save, run, list } = setup({ execute: () => wide });
  const revision = await save(demo());
  const result = await run({ revision, kind: 'metric', id: 'shortageUnits', dimensions: [] });
  assert.deepEqual([result.rows.length, result.truncated], [50, true]);
  const [stored] = await list();
  assert.deepEqual([stored.rows.length, stored.rowCount, stored.rows[0].shortage_units.length], [10, 50, 201]);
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
