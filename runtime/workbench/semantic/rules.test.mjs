import assert from 'node:assert/strict';
import test from 'node:test';
import { SageError } from '../errors.mjs';
import { checkPlan, lexicalCheck } from '../mcp/sql-guard.mjs';
import { loadRegistry } from '../release/registry.mjs';
import { checkSemanticModel, dropDangling, loadSemanticModel } from './model.mjs';
import { createRules, dryRunRows, ruleDefinition, ruleSql, runRules, showsSamples } from './rules.mjs';
import { configureSemantic, overlayHuman } from './service.mjs';

const demo = () => structuredClone(loadSemanticModel(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
const domainId = 'replenishment';
const editor = { issuer: 'https://idp', subject: 'editor' };
const grant = (role, ...plants) => ({ role, domainId, plants });
const queryExecutionId = '20000000-0000-4000-8000-000000000001';
const rule = (id, kind, fields) => ({ id, label: id, kind, severity: 'error', status: 'active', origin: 'human', ...fields });

const rules = [
  rule('quoteKeyPresent', 'not_null', { source: 'supplier-quote', columns: ['supplier_id', 'quote_version'] }),
  rule('quoteKeyUnique', 'unique', { source: 'supplier-quote', columns: ['supplier_quote_id'] }),
  rule('knownPlant', 'accepted_values', { source: 'supplier-quote', columns: ['plant_id'], params: { values: ['EAST', "SO'UTH"] } }),
  rule('priceRange', 'range', { source: 'supplier-quote', columns: ['unit_price_cny'], params: { min: 0, max: 100000 }, severity: 'warning' }),
  rule('quoteHasSupplier', 'reference', { source: 'supplier-quote', columns: ['plant_id', 'supplier_id'],
    params: { reference: { source: 'supplier-qualification', columns: ['plant_id', 'supplier_id'] } } }),
  rule('quoteWithinValidity', 'custom_sql', { source: 'supplier-quote', columns: ['supplier_quote_id'],
    documents: [{ document: 'expedited-replenishment', section: '4.1' }],
    params: { sql: 'SELECT q.supplier_quote_id FROM sage_demo.supplier_quote q JOIN sage_demo.supplier_qualification s '
      + 'ON q.supplier_id = s.supplier_id WHERE current_date NOT BETWEEN s.valid_from AND s.valid_to;' } })
];
const withRules = (list = rules) => ({ ...demo(), rules: structuredClone(list) });

test('rules are checked against the tables, columns and documents of the model', () => {
  assert.deepEqual(checkSemanticModel(withRules()), []);
  const bad = withRules([
    rule('a', 'not_null', { source: 'supplier-quote', columns: ['ghost'] }),
    rule('b', 'accepted_values', { source: 'supplier-quote', columns: ['plant_id', 'supplier_id'], params: { values: ['EAST', 1] } }),
    rule('c', 'range', { source: 'supplier-quote', columns: ['unit_price_cny'], params: { min: 5, max: 1 } }),
    rule('d', 'reference', { source: 'supplier-quote', columns: ['plant_id'], params: { reference: { source: 'nowhere', columns: ['x', 'y'] } } }),
    rule('e', 'custom_sql', { params: { sql: 'SELECT 1 FROM other_db.secrets' } }),
    rule('f', 'custom_sql', { params: { sql: 'SELECT 1; DROP TABLE x' }, documents: [{ document: 'expedited-replenishment', section: '9.9' }] }),
    rule('g', 'unique', { columns: ['plant_id'], params: { values: ['x'] } }),
    rule('g', 'range', { source: 'supplier-quote', columns: ['unit_price_cny'] })
  ]);
  const errors = checkSemanticModel(bad);
  for (const expected of ['rule a references missing column supplier-quote.ghost', 'rule b of kind accepted_values must check 1 columns', 'rule b mixes value types',
    'rule c has min above max', 'rule d references unknown source nowhere', 'rule d matches 1 columns to 2',
    'rule e reads table other_db.secrets outside the model', 'rule f must be one SELECT statement',
    'rule f references unknown section expedited-replenishment#9.9', 'rule g requires source', 'rule g of kind unique does not take values',
    'duplicate rule id g', 'rule g requires min or max']) {
    assert.ok(errors.includes(expected), `expected ${expected} in ${errors.join('\n')}`);
  }
  assert.ok(checkSemanticModel({ ...demo(), rules: [{ ...rules[0], kind: 'regex' }] }).some(error => error.startsWith('/rules/0/kind')));
});

test('every kind compiles to one counting statement over the model tables', () => {
  const model = withRules();
  const sql = Object.fromEntries(model.rules.map(item => [item.id, ruleSql(item, model)]));
  const wrap = inner => 'SELECT COUNT(*) AS "violations", json_format(CAST(min_by("sample", json_format(CAST("sample" AS JSON)), 5) AS JSON)) AS "samples"\n'
    + 'FROM (\n' + inner + '\n) AS "violations"';
  const key = 'ARRAY[CAST("t"."supplier_quote_id" AS varchar)] AS "sample"';
  const quote = 'FROM "sage_demo"."supplier_quote" AS "t"';
  assert.deepEqual(sql.quoteKeyPresent, { keys: ['supplier_quote_id'],
    sql: wrap(`SELECT ${key} ${quote} WHERE "t"."supplier_id" IS NULL OR "t"."quote_version" IS NULL`) });
  assert.deepEqual(sql.quoteKeyUnique, { keys: ['supplier_quote_id'], sql: wrap(`SELECT ${key} ${quote} WHERE "t"."supplier_quote_id" IS NOT NULL `
    + 'GROUP BY "t"."supplier_quote_id" HAVING COUNT(*) > 1') });
  // Values are escaped literals.
  assert.equal(sql.knownPlant.sql, wrap(`SELECT ${key} ${quote} WHERE "t"."plant_id" NOT IN ('EAST', 'SO''UTH')`));
  assert.equal(sql.priceRange.sql, wrap(`SELECT ${key} ${quote} WHERE "t"."unit_price_cny" < 0 OR "t"."unit_price_cny" > 100000`));
  assert.equal(sql.quoteHasSupplier.sql, wrap(`SELECT ${key} ${quote} WHERE "t"."plant_id" IS NOT NULL AND "t"."supplier_id" IS NOT NULL `
    + 'AND NOT EXISTS (SELECT 1 FROM "sage_demo"."supplier_qualification" AS "r" WHERE "r"."plant_id" = "t"."plant_id" AND "r"."supplier_id" = "t"."supplier_id")'));
  assert.equal(sql.quoteWithinValidity.sql, wrap('SELECT ARRAY[CAST("custom"."supplier_quote_id" AS varchar)] AS "sample" FROM ('
    + model.rules[5].params.sql.slice(0, -1) + ') AS "custom"'));
  for (const { sql: text } of Object.values(sql)) assert.equal(lexicalCheck(text), text);

  // A dry run reads a subset of the rule's own table, or the first violations of custom SQL.
  assert.match(ruleSql(model.rules[4], model, { subset: true }).sql,
    new RegExp(`FROM \\(SELECT \\* FROM "sage_demo"\\."supplier_quote" LIMIT ${dryRunRows}\\) AS "t" WHERE .* FROM "sage_demo"\\."supplier_qualification" AS "r"`));
  assert.match(ruleSql(model.rules[5], model, { subset: true }).sql, new RegExp(`\\) AS "custom" LIMIT ${dryRunRows}\\n\\) AS "violations"$`));
  // A rule without key columns still counts.
  assert.match(ruleSql(rule('x', 'custom_sql', { params: { sql: 'SELECT 1 AS one' } }), model).sql, /CAST\(ARRAY\[\] AS array\(varchar\)\)/);
  // The definition ignores labels and status.
  assert.equal(ruleDefinition({ ...model.rules[0], label: 'other', status: 'disabled' }, model), ruleDefinition(model.rules[0], model));
  assert.notEqual(ruleDefinition({ ...model.rules[0], columns: ['supplier_id'] }, model), ruleDefinition(model.rules[0], model));
});

// The executor applies the real lexical and plan checks to the tables the SQL names, as EXPLAIN would list them.
function fakeExecutor({ answer } = {}) {
  const calls = [];
  return { calls, async execute(sql, options) {
    calls.push({ sql, options });
    const checked = lexicalCheck(sql);
    const tables = [...new Set([...checked.matchAll(/("?)([a-z_]+)\1\.("?)([a-z_]+)\3(?=\s|\)|$)/g)]
      .filter(match => !['t', 'r', 'custom', 'q', 's'].includes(match[2])).map(match => match[2] + '.' + match[4]))]
      .map(key => ({ catalog: 'awsdatacatalog', schema: key.split('.')[0], table: key.split('.')[1], none: false, constraints: {} }));
    const check = checkPlan({ tables }, options);
    return answer?.(sql) ?? { columns: [{ name: 'violations', type: 'bigint' }, { name: 'samples', type: 'varchar' }],
      rows: [{ violations: 2, samples: JSON.stringify([JSON.stringify(['Q-1']), JSON.stringify([null])]) }],
      truncated: false, queryExecutionId, bytesScanned: 100, executionMs: 7, check };
  } };
}

test('custom SQL outside the Context, write statements and several statements are refused when they run', async () => {
  const model = withRules();
  const executor = fakeExecutor();
  const custom = sql => rule('custom', 'custom_sql', { params: { sql } });
  const results = await runRules({ executor, model, rules: [
    custom('SELECT * FROM other_db.payroll'),
    custom('DELETE FROM sage_demo.supplier_quote'),
    custom('SELECT 1 FROM sage_demo.supplier_quote; SELECT 2'),
    custom('WITH x AS (SELECT 1) INSERT INTO sage_demo.supplier_quote SELECT * FROM x'),
    custom('SELECT supplier_quote_id FROM sage_demo.supplier_quote -- comment')
  ] });
  assert.deepEqual(results.map(({ outcome, errorCode, details }) => [outcome, errorCode, details[0]?.message]), [
    ['error', 'SQL_TABLE_FORBIDDEN', 'other_db.payroll'],
    ['error', 'SQL_REJECTED', 'not_select'],
    ['error', 'SQL_REJECTED', 'multiple_statements'],
    ['error', 'SQL_REJECTED', 'forbidden_keyword'],
    ['error', 'SQL_REJECTED', 'comment']
  ]);
  // Only the first reached the executor; its plan check refused the table.
  assert.equal(executor.calls.length, 1);
});

test('rules run with the service identity on every scope value and keep five sample keys', async () => {
  const model = withRules();
  const executor = fakeExecutor({ answer: sql => /quote_version/.test(sql)
    ? { rows: [{ violations: 0, samples: null }], bytesScanned: 5, queryExecutionId }
    : /broken/.test(sql) ? (() => { throw Object.assign(new SageError('SQL_SCAN_LIMIT'), { queryExecutionId }); })()
      : /NOT IN/.test(sql) ? (() => { throw new Error('socket hang up'); })() : undefined });
  const results = await runRules({ executor, model, rules: model.rules });
  assert.deepEqual(results.map(({ ruleId, outcome, violations, errorCode }) => [ruleId, outcome, violations ?? errorCode]), [
    ['quoteKeyPresent', 'passed', 0], ['quoteKeyUnique', 'violated', 2], ['knownPlant', 'error', 'TOOL_UNAVAILABLE'],
    ['priceRange', 'violated', 2], ['quoteHasSupplier', 'violated', 2], ['quoteWithinValidity', 'violated', 2]]);
  assert.deepEqual(results[1].samples, [{ supplier_quote_id: 'Q-1' }, { supplier_quote_id: null }]);
  assert.deepEqual(results[0].samples, []);
  // No caller role or workgroup: the executor's own identity and workgroup, whose scan limit applies.
  for (const { options } of executor.calls) {
    assert.deepEqual(Object.keys(options).sort(), ['allowedTables', 'database', 'grants', 'maxRows']);
    assert.deepEqual([options.grants, options.maxRows, options.database], [{ plant: '*' }, 2, 'sage_demo']);
  }
  const [limited] = await runRules({ executor, model, rules: [rule('broken', 'custom_sql', { params: { sql: 'SELECT 1 AS broken' } })] });
  assert.deepEqual([limited.outcome, limited.errorCode, limited.queryExecutionId], ['error', 'SQL_SCAN_LIMIT', queryExecutionId]);
  // A table the guard left out of the model cannot be checked.
  const [missing] = await runRules({ executor, model: { ...model, sources: model.sources.filter(({ id }) => id !== 'supplier-quote') },
    stored: model, rules: [model.rules[0]] });
  assert.deepEqual([missing.errorCode, missing.details], ['SQL_TABLE_FORBIDDEN', [{ field: 'tables', message: 'sage_demo.supplier_quote' }]]);
});

test('samples are shown to editors, reviewers and administrators whose scope values cover every value', () => {
  const values = ['EAST', 'SOUTH'];
  assert.equal(showsSamples([grant('editor', 'EAST', 'SOUTH')], domainId, values), true);
  assert.equal(showsSamples([grant('reviewer', 'EAST'), grant('admin', 'SOUTH')], domainId, values), true);
  assert.equal(showsSamples([grant('editor', 'EAST')], domainId, values), false);
  assert.equal(showsSamples([grant('quality_owner', 'EAST', 'SOUTH')], domainId, values), false);
  assert.equal(showsSamples([grant('planner', 'EAST', 'SOUTH'), grant('editor', 'EAST')], domainId, values), false);
  assert.equal(showsSamples([{ role: 'editor', domainId: 'other', plants: values }], domainId, values), false);
  // A Context without a row-level dimension has no values to cover.
  assert.equal(showsSamples([{ role: 'editor', domainId, plants: [] }], domainId, []), true);
});

function memoryStore() {
  const files = new Map([['state', JSON.stringify({ sequence: 0, version: 0, draft: null, review: null, approved: null, scans: [], history: [], operations: {} })]]);
  let etag = 0;
  return {
    files,
    load: async () => ({ state: JSON.parse(files.get('state')), etag: String(etag) }),
    save: async (scope, tag, state) => tag === String(etag) && Boolean(files.set('state', JSON.stringify(state)) && ++etag),
    putArtifact: async (scope, kind, id, value) => { files.set(kind + ':' + id, value); },
    getArtifact: async (scope, kind, id) => files.get(kind + ':' + id) ?? null
  };
}

function setup({ executor = fakeExecutor(), limitSql } = {}) {
  const store = memoryStore();
  const semantic = configureSemantic({ SAGE_SEMANTIC_DOMAINS_JSON: JSON.stringify({ [domainId]: { databases: ['sage_demo'],
    scopes: [{ id: 'plant', label: '工厂', column: 'plant_id' }] } }) }, loadRegistry().catalog, { store });
  let id = 0;
  const checks = createRules({ semantic, executor, limitSql, now: () => new Date('2026-12-29T00:00:00.000Z'),
    newId: () => '30000000-0000-4000-8000-00000000000' + id++ });
  const save = async model => (await semantic.handle({ action: 'semantic.draft', domainId, actor: editor,
    payload: { operationId: 'op', expectedVersion: 0, model } })).draft.revision;
  return { semantic, checks, executor, save, store };
}

test('a run checks the active rules of a revision, records them and trims samples for each viewer', async () => {
  const limited = [];
  const { checks, executor, save, semantic } = setup({ limitSql: async (identity, record) => { limited.push(identity.subject); record.rateLimit = 'sql'; } });
  const model = withRules();
  model.rules[3].status = 'disabled';
  model.rules[2].status = 'pending';
  const revision = await save(model);
  const record = {};
  const run = await checks.run({ domainId, payload: { revision }, identity: editor, grants: [grant('editor', 'EAST')], record });
  assert.deepEqual(run.results.map(({ ruleId }) => ruleId), ['quoteKeyPresent', 'quoteKeyUnique', 'quoteHasSupplier', 'quoteWithinValidity']);
  assert.deepEqual([run.id, run.revision, run.trigger, run.by, run.values, run.counts, run.bytesScanned],
    ['30000000-0000-4000-8000-000000000000', revision, 'manual', editor, ['EAST', 'SOUTH'],
      { rules: 4, passed: 0, violated: 4, error: 0, blocking: 4 }, 400]);
  // This editor reads EAST only, so the service-identity samples are hidden.
  assert.ok(run.results.every(result => result.samplesHidden && !result.samples && result.violations === 2));
  assert.deepEqual([limited, record.ruleRun, record.rateLimit], [['editor'], run.id, 'sql']);
  assert.equal(executor.calls.length, 4);
  // A run leaves the draft and its version alone.
  const state = await semantic.handle({ action: 'semantic.state', domainId });
  assert.deepEqual([state.version, state.draft.revision], [1, revision]);

  const { runs } = await checks.list({ domainId });
  assert.deepEqual(runs.map(item => [item.id, item.counts.violated, typeof item.results]), [[run.id, 4, 'string']]);
  const shown = (await checks.detail({ domainId, runId: run.id, grants: [grant('reviewer', 'EAST', 'SOUTH')] })).run;
  assert.deepEqual(shown.results[1].samples, [{ supplier_quote_id: 'Q-1' }, { supplier_quote_id: null }]);
  const hidden = (await checks.detail({ domainId, runId: run.id, grants: [grant('quality_owner', 'EAST', 'SOUTH')] })).run;
  assert.ok(hidden.results.every(result => result.samplesHidden && result.violations === 2));

  // Named rules run whatever their status. Unknown ones are refused.
  const named = await checks.run({ domainId, payload: { revision, ruleIds: ['priceRange'] }, identity: editor,
    grants: [grant('admin', 'EAST', 'SOUTH')] });
  assert.deepEqual([named.results.map(({ ruleId, severity }) => [ruleId, severity]), named.counts.blocking, named.results[0].samples.length],
    [[['priceRange', 'warning']], 0, 2]);
  assert.deepEqual((await checks.list({ domainId })).runs.map(item => item.id), [named.id, run.id]);
  for (const payload of [{ revision, ruleIds: ['ghost'] }]) {
    await assert.rejects(checks.run({ domainId, payload, identity: editor, grants: [] }), { code: 'NOT_FOUND' });
  }
  for (const payload of [{ revision: 'x' }, { revision, ruleIds: [] }, { revision, ruleIds: ['a', 'a'] }, { revision, ruleIds: 'priceRange' }]) {
    await assert.rejects(checks.run({ domainId, payload, identity: editor, grants: [] }), { code: 'BAD_REQUEST' });
  }
  await assert.rejects(checks.detail({ domainId, runId: '30000000-0000-4000-8000-000000000009', grants: [] }), { code: 'NOT_FOUND' });

  // The reusable executor takes any selection, for example the active error rules before an approval.
  const gate = await checks.execute({ domainId, revision, trigger: 'approval',
    select: item => item.status === 'active' && item.severity === 'error' });
  assert.deepEqual([gate.trigger, gate.by, gate.results.length, gate.results[0].samples.length], ['approval', null, 4, 2]);
});

test('a dry run checks one rule on a subset and records nothing', async () => {
  const { checks, executor, save, semantic } = setup();
  const revision = await save(withRules());
  const result = await checks.dryRun({ domainId, ruleId: 'quoteHasSupplier', payload: { revision }, identity: editor,
    grants: [grant('editor', 'EAST', 'SOUTH')] });
  assert.deepEqual([result.ruleId, result.outcome, result.violations, result.subset, result.samples.length],
    ['quoteHasSupplier', 'violated', 2, { rows: dryRunRows, of: 'table' }, 2]);
  assert.match(executor.calls[0].sql, /LIMIT 1000\) AS "t"/);
  assert.deepEqual((await semantic.ruleRuns(domainId)), []);
  const custom = await checks.dryRun({ domainId, ruleId: 'quoteWithinValidity', payload: { revision }, identity: editor,
    grants: [grant('editor', 'EAST')] });
  assert.deepEqual([custom.subset.of, custom.samplesHidden, 'samples' in custom], ['violations', true, false]);
  await assert.rejects(checks.dryRun({ domainId, ruleId: 'ghost', payload: { revision }, identity: editor, grants: [] }), { code: 'NOT_FOUND' });
  await assert.rejects(checks.dryRun({ domainId, ruleId: 'Bad!', payload: { revision }, identity: editor, grants: [] }), { code: 'BAD_REQUEST' });
});

test('without an executor rule checks are not available', async () => {
  const { semantic } = setup();
  const checks = createRules({ semantic });
  await assert.rejects(checks.run({ domainId, payload: { revision: 'a'.repeat(64) }, identity: editor, grants: [] }), { code: 'NOT_IMPLEMENTED' });
});

test('scans keep confirmed rules and drop the ones whose columns are gone', () => {
  const current = withRules([rules[0], { ...rules[1], origin: 'llm' }, rules[4]]);
  const fresh = demo();
  delete fresh.documents;
  const kept = overlayHuman(fresh, current);
  assert.deepEqual(kept.rules.map(({ id }) => id), ['quoteKeyPresent', 'quoteHasSupplier']);
  const without = demo();
  without.sources[3].columns = without.sources[3].columns.filter(({ name }) => name !== 'quote_version');
  assert.deepEqual(dropDangling({ ...without, rules: current.rules }).rules.map(({ id }) => id), ['quoteKeyUnique', 'quoteHasSupplier']);
});
