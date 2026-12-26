import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const server = new URL(process.argv[2] ?? 'http://127.0.0.1:28082/rdf4j-server/');
assert.ok(server.protocol === 'http:' && server.hostname === '127.0.0.1' &&
  server.pathname === '/rdf4j-server/' && !server.username && !server.password &&
  !server.search && !server.hash, 'Use the loopback RDF4J Server URL on the SSM tunnel');
const store = process.argv[3] ?? 'memory';
assert.ok(store === 'memory' || store === 'native', 'Use memory or native for the isolated store');

const repositoryId = `sage-t1-shacl-${randomUUID()}`;
const repository = new URL(`repositories/${repositoryId}`, server);
const size = new URL(`${repository.href}/size`);
const statements = new URL(`${repository.href}/statements`);
const transactions = new URL(`${repository.href}/transactions`);
const sc = 'https://example.org/ontology/replenishment#';
const sh = 'http://www.w3.org/ns/shacl#';
const rdfType = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const qualification = 'https://example.org/data/qualification/';
const reportType = 'application/shacl-validation-report+rdf+json';
const ruleParameters = new Map([
  [`${sh}MinCountConstraintComponent`, { predicate: `${sh}minCount`, type: 'literal' }],
  [`${sh}LessThanOrEqualsConstraintComponent`, { predicate: `${sh}lessThanOrEquals`, type: 'uri' }],
]);

function log(event, details) {
  console.log(JSON.stringify({ at: new Date().toISOString(), repositoryId, event, ...details }));
}

async function request(url, label, expected, options) {
  const response = await fetch(url, {
    ...options, redirect: 'error', signal: AbortSignal.timeout(20_000),
  });
  if (!(Array.isArray(expected) ? expected : [expected]).includes(response.status)) {
    await response.body?.cancel();
    throw new Error(`${label}: HTTP ${response.status}, expected ${expected}`);
  }
  return response;
}

const readFixture = path => readFile(new URL(path, import.meta.url), 'utf8');
const turtle = { 'Content-Type': 'text/turtle' };

async function loadGraph(graph, path) {
  const url = new URL(statements);
  url.searchParams.set('context', `<${graph}>`);
  await request(url, path, 204, { method: 'POST', headers: turtle, body: await readFixture(path) });
}

function term(node, property, type) {
  const terms = node?.[property];
  assert.ok(Array.isArray(terms) && terms.length === 1, `Expected one RDF value for ${property}`);
  const [value] = terms;
  assert.ok((Array.isArray(type) ? type : [type]).includes(value.type), `RDF term type of ${property}`);
  assert.equal(typeof value.value, 'string', `RDF value of ${property}`);
  return value.value;
}

async function extractReport(response) {
  const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  assert.equal(contentType, reportType);
  const graph = await response.json();
  const reports = Object.values(graph).filter(node =>
    node[rdfType]?.some(type => type.type === 'uri' && type.value === `${sh}ValidationReport`));
  assert.equal(reports.length, 1, 'Expected one sh:ValidationReport');
  const [report] = reports;
  assert.equal(term(report, `${sh}conforms`, 'literal'), 'false');
  const results = report[`${sh}result`];
  assert.ok(Array.isArray(results) && results.length > 0, 'Expected linked SHACL results');
  const violations = results.map(({ type, value: id }) => {
    assert.ok(type === 'bnode' || type === 'uri', 'Expected a SHACL result node reference');
    const result = graph[id];
    assert.equal(term(result, rdfType, 'uri'), `${sh}ValidationResult`);
    const constraint = term(result, `${sh}sourceConstraintComponent`, 'uri');
    const sourceShape = term(result, `${sh}sourceShape`, ['bnode', 'uri']);
    const parameter = ruleParameters.get(constraint);
    assert.ok(parameter, `Unexpected constraint for these fixtures: ${constraint}`);
    return {
      focusNode: term(result, `${sh}focusNode`, 'uri'),
      resultPath: term(result, `${sh}resultPath`, 'uri'),
      constraint,
      ruleParameter: term(graph[sourceShape], parameter.predicate, parameter.type),
    };
  });
  return { contentType, conforms: false, violations };
}

async function snapshot() {
  const query = new URL(repository);
  query.searchParams.set('query', `SELECT ?record ?start ?end WHERE {
    ?record a <${sc}SupplierQualification> .
    OPTIONAL { ?record <${sc}validFrom> ?start }
    OPTIONAL { ?record <${sc}validTo> ?end }
  } ORDER BY ?record`);
  const response = await request(query, 'SPARQL qualification snapshot', 200, {
    headers: { Accept: 'application/sparql-results+json' },
  });
  const { results } = await response.json();
  const count = await (await request(size, 'Repository size', 200)).text();
  assert.match(count, /^\d+\s*$/u);
  return { statements: Number(count), records: results.bindings };
}

async function rejectCase(path, expected, baseline) {
  const body = await readFixture(path);
  const start = await request(transactions, `${path} begin`, 201, { method: 'POST' });
  const location = start.headers.get('location');
  assert.ok(location, `${path}: missing transaction Location`);
  const transaction = new URL(location, transactions);
  assert.ok(transaction.origin === server.origin && transaction.pathname.startsWith(`${transactions.pathname}/`),
    `${path}: Location origin ${transaction.origin} or path is outside the isolated repository`);

  let rolledBack;
  try {
    const action = new URL(transaction);
    action.searchParams.set('action', 'ADD');
    await request(action, `${path} ADD`, 200, { method: 'PUT', headers: turtle, body });
    action.searchParams.set('action', 'COMMIT');
    const response = await request(action, `${path} COMMIT`, 409, {
      method: 'PUT', headers: { Accept: reportType },
    });
    const report = await extractReport(response);
    log('validation', { fixture: path, status: response.status, ...report });
    assert.deepEqual(report.violations, [expected], `${path}: unexpected SHACL violations`);
  } finally {
    const rollback = await request(transaction, `${path} rollback`, 204, { method: 'DELETE' });
    rolledBack = rollback.status;
  }
  const persisted = await snapshot();
  assert.deepEqual(persisted, baseline, `${path}: rejected data changed the committed snapshot`);
  const query = new URL(repository);
  query.searchParams.set('query', `ASK { <${expected.focusNode}> ?p ?o }`);
  const response = await request(query, `${path} SPARQL ASK`, 200, {
    headers: { Accept: 'application/sparql-results+json' },
  });
  const rejectedSubjectPresent = (await response.json()).boolean;
  assert.equal(rejectedSubjectPresent, false, `${path}: rejected subject is visible after rollback`);
  log('rollback', { fixture: path, status: rolledBack, rejectedSubjectPresent, ...persisted });
}

async function cleanupRepository() {
  const deleteStatuses = [];
  for (let attempt = 0; attempt <= 12; attempt += 1) {
    const deletion = await request(repository, 'Delete isolated repository', [204, 400, 404, 500], {
      method: 'DELETE',
    });
    deleteStatuses.push(deletion.status);
    const body = await deletion.text();
    if (deletion.status === 500 && body.includes('Unable to delete file') && body.includes(`/${repositoryId}/.nfs`)) {
      assert.ok(attempt < 12, 'Isolated repository EFS files remain after 60 seconds of cleanup retries');
      await delay(5000);
      continue;
    }
    assert.ok(deletion.status === 204 || deletion.status === 404 ||
      (deletion.status === 400 && body.includes('could not locate repository configuration')),
      `Isolated repository deletion failed with HTTP ${deletion.status}`);
    const absent = await request(size, 'Verify isolated repository removed', 404);
    await absent.body?.cancel();
    log('cleanup', { deleteStatuses, sizeStatus: absent.status });
    return;
  }
}

async function main() {
  const protocol = await request(new URL('protocol', server), 'RDF4J protocol', 200);
  log('start', { protocol: (await protocol.text()).trim(), store });
  let config = (await readFixture('repository.ttl')).replace('"sage-qualification"', `"${repositoryId}"`);
  if (store === 'memory') config = config.replace('openrdf:NativeStore', 'openrdf:MemoryStore');
  const absent = await request(size, 'Isolated repository preflight', 404);
  await absent.body?.cancel();
  let failure;
  try {
    await request(repository, 'Create isolated repository', 204, {
      method: 'PUT', headers: turtle, body: config,
    });
    await loadGraph('http://rdf4j.org/schema/rdf4j#SHACLShapeGraph', 'qualification-shapes.ttl');
    await loadGraph('https://example.org/graph/replenishment-ontology', '../../runtime/ontop/replenishment-ontology.ttl');
    const valid = await request(statements, 'valid.ttl', 204, {
      method: 'POST', headers: turtle, body: await readFixture('valid.ttl'),
    });
    const baseline = await snapshot();
    const date = value => ({ type: 'literal', datatype: 'http://www.w3.org/2001/XMLSchema#date', value });
    assert.deepEqual(baseline.records, [{
      record: { type: 'uri', value: `${qualification}QF-001` },
      start: date('2026-06-01'), end: date('2026-06-30'),
    }]);
    log('valid', { fixture: 'valid.ttl', status: valid.status, ...baseline });

    await rejectCase('missing-end.ttl', {
      focusNode: `${qualification}QF-MISSING-END`, resultPath: `${sc}validTo`,
      constraint: `${sh}MinCountConstraintComponent`, ruleParameter: '1',
    }, baseline);
    await rejectCase('reversed-dates.ttl', {
      focusNode: `${qualification}QF-REVERSED`, resultPath: `${sc}validFrom`,
      constraint: `${sh}LessThanOrEqualsConstraintComponent`, ruleParameter: `${sc}validTo`,
    }, baseline);
  } catch (error) {
    failure = error;
  }
  try {
    await cleanupRepository();
  } catch (error) {
    if (failure) throw new AggregateError([failure, error], 'Validation and repository cleanup failed');
    throw error;
  }
  if (failure) throw failure;
}

await main();
