import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const server = new URL(process.argv[2] ?? 'http://127.0.0.1:18082/rdf4j-server/');
const repository = new URL('repositories/sage-qualification', server);
const statements = new URL(repository.href + '/statements');
const shapes = new URL(statements);
shapes.searchParams.set('context', '<http://rdf4j.org/schema/rdf4j#SHACLShapeGraph>');
const ontologyGraph = new URL(statements);
ontologyGraph.searchParams.set('context', '<https://example.org/graph/replenishment-ontology>');

const request = (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(20_000) });
async function upload(url, path, status, method = 'POST') {
  const response = await request(url, {
    method,
    headers: { 'content-type': 'text/turtle', accept: 'application/rdf+json' },
    body: await readFile(new URL(path, import.meta.url)),
  });
  const report = await response.text();
  assert.equal(response.status, status, report);
  return report;
}

const existing = await request(new URL(repository.href + '/size'));
if (existing.status === 404) await upload(repository, 'repository.ttl', 204, 'PUT');
else assert.ok(existing.ok, `Repository check returned HTTP ${existing.status}`);
await upload(shapes, 'qualification-shapes.ttl', 204);
await upload(ontologyGraph, '../../runtime/ontop/replenishment-ontology.ttl', 204);
await upload(statements, 'valid.ttl', 204);
const missing = await upload(statements, 'missing-end.ttl', 409);
assert.match(missing, /MinCountConstraintComponent/);
const reversed = await upload(statements, 'reversed-dates.ttl', 409);
assert.match(reversed, /LessThanOrEqualsConstraintComponent/);

repository.searchParams.set('query', 'SELECT ?record WHERE { ?record a <https://example.org/ontology/replenishment#SupplierQualification> }');
const response = await request(repository, { headers: { accept: 'application/sparql-results+json' } });
assert.ok(response.ok, `SPARQL returned HTTP ${response.status}`);
const result = await response.json();
const records = result.results.bindings.map(row => row.record.value);
assert.deepEqual(records, ['https://example.org/data/qualification/QF-001']);
console.log(JSON.stringify({ valid: 204, missingEnd: 409, reversedDates: 409, persisted: records }, null, 2));
