import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { prepareQuery, validateArtifacts } from './validation.mjs';

test('validates the packaged ontology and R2RML against the declared Athena fixture', async () => {
  const [sql, ontology, mapping] = await Promise.all([
    '../../fixtures/athena/create-tables.sql', '../ontop/replenishment-ontology.ttl',
    '../ontop/replenishment.r2rml.ttl',
  ].map(path => readFile(new URL(path, import.meta.url), 'utf8')));
  const tables = [...sql.matchAll(/CREATE TABLE (\w+)[\s\S]*?\) AS t\(([\s\S]*?)\);/g)]
    .map(([, name, columns]) => ({ name, columns: columns.split(',').map(value => ({ name: value.trim() })) }));
  assert.equal(validateArtifacts(ontology, mapping, 'replenishment_poc', tables).length, 4);
  assert.throws(() => validateArtifacts(ontology, mapping, 'replenishment_poc', tables.slice(1)), /未选择的表/);
  assert.throws(() => validateArtifacts(ontology, mapping.replace('replenishment_poc.inventory_snapshot',
    'replenishment_poc.unknown_table'), 'replenishment_poc', tables), /未选择的表/);
  assert.throws(() => validateArtifacts(ontology, mapping.replace('rr:column "available_units"',
    'rr:column "missing_column"'), 'replenishment_poc', tables), /不存在的列/);
});

test('bounds SELECT results and restricts the query to the approved data source', () => {
  assert.match(prepareQuery('SELECT * WHERE {?s ?p ?o}'), /LIMIT 100/);
  assert.match(prepareQuery('SELECT * WHERE {?s ?p ?o} LIMIT 1'), /LIMIT 1$/);
  assert.match(prepareQuery('ASK WHERE {?s ?p ?o}'), /^ASK/);
  assert.throws(() => prepareQuery('CONSTRUCT {?s ?p ?o} WHERE {?s ?p ?o}'), /只运行 SELECT 和 ASK/);
  assert.throws(() => prepareQuery('SELECT * FROM <https://example.org/graph> WHERE {?s ?p ?o}'), /当前版本/);
});
