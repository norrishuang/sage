import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Parser } from 'n3';
import { createGraphStore, graphIri } from './graph-store.mjs';

const url = 'http://rdf4j:8080/rdf4j-server/';
const repository = url + 'repositories/sage-semantic';
const graph = 'https://data.example.com/ontology/replenishment/semantic/' + 'a'.repeat(64);
const service = repository + '/rdf-graphs/service?graph=' + encodeURIComponent(graph);
const turtle = '<urn:a> <urn:b> "c" .';
const unavailable = { code: 'GRAPH_STORE_UNAVAILABLE', message: 'GRAPH_STORE_UNAVAILABLE' };
const reply = (status, body = null, type) => new Response(body, { status, headers: type ? { 'content-type': type } : {} });
const turtleReply = body => reply(200, body, 'text/turtle;charset=UTF-8');
const jsonReply = body => reply(200, JSON.stringify(body), 'application/sparql-results+json;charset=UTF-8');

function setup(responses, options = {}) {
  const requests = [];
  const fetchImpl = async (target, init) => {
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    requests.push({ url: target.href, method: init.method, headers: init.headers, body: init.body });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next(init) : next;
  };
  return { store: createGraphStore({ url, fetchImpl, ...options }), requests };
}

test('ensureRepository creates the native store only when it is missing', async () => {
  const existing = setup([reply(200, '12', 'text/plain')]);
  await existing.store.ensureRepository();
  assert.deepEqual(existing.requests.map(r => [r.method, r.url]), [['GET', repository + '/size']]);

  for (const status of [204, 409]) {
    const missing = setup([reply(404, 'Unknown repository'), reply(status)]);
    await missing.store.ensureRepository();
    assert.deepEqual(missing.requests.map(r => [r.method, r.url]), [['GET', repository + '/size'], ['PUT', repository]]);
    const [, create] = missing.requests;
    assert.equal(create.headers['Content-Type'], 'text/turtle');
    const values = new Parser({ format: 'Turtle' }).parse(create.body).map(q => q.object.value);
    assert.ok(values.includes('sage-semantic') && values.includes('openrdf:NativeStore'));
  }
  const broken = setup([reply(500)]);
  await assert.rejects(broken.store.ensureRepository(), unavailable);
  assert.equal(broken.requests.length, 1);
});

test('graphs are written, read and deleted through the graph store protocol', async () => {
  const { store, requests } = setup([reply(204), turtleReply(turtle), reply(204), reply(404)]);
  await store.putGraph(graph, turtle);
  assert.equal(await store.getGraph(graph), turtle);
  await store.deleteGraph(graph);
  await store.deleteGraph(graph);
  assert.deepEqual(requests, [
    { url: service, method: 'PUT', headers: { 'Content-Type': 'text/turtle' }, body: turtle },
    { url: service, method: 'GET', headers: { Accept: 'text/turtle' }, body: undefined },
    { url: service, method: 'DELETE', headers: undefined, body: undefined },
    { url: service, method: 'DELETE', headers: undefined, body: undefined }
  ]);
});

test('missing and empty graphs read as null', async () => {
  const { store } = setup([reply(404), turtleReply('@prefix a: <urn:a> .\n'), turtleReply(''), reply(200)]);
  for (let i = 0; i < 4; i++) assert.equal(await store.getGraph(graph), null);
});

test('select sends the query and dataset and returns bindings', async () => {
  const bindings = [{ s: { type: 'uri', value: 'urn:a' } }];
  const { store, requests } = setup([jsonReply({ head: { vars: ['s'] }, results: { bindings } }),
    jsonReply({ results: { bindings: [] } }), jsonReply({ boolean: true })]);
  const query = 'SELECT ?s WHERE { ?s ?p "a&b=中" }';
  assert.deepEqual(await store.select(query, { graphs: [graph, 'urn:sage:vocab'] }), bindings);
  const [request] = requests;
  assert.equal(request.url, repository);
  assert.equal(request.method, 'POST');
  assert.deepEqual(request.headers, { Accept: 'application/sparql-results+json', 'Content-Type': 'application/x-www-form-urlencoded' });
  const params = new URLSearchParams(request.body);
  assert.equal(params.get('query'), query);
  assert.equal(params.get('timeout'), '15');
  assert.deepEqual(params.getAll('default-graph-uri'), [graph, 'urn:sage:vocab']);
  assert.deepEqual(params.getAll('named-graph-uri'), [graph, 'urn:sage:vocab']);
  assert.deepEqual(await store.select(query), []);
  assert.equal(new URLSearchParams(requests[1].body).has('default-graph-uri'), false);
  await assert.rejects(store.select(query), unavailable);
});

test('redirects, upstream errors and malformed responses are unavailable', async () => {
  const failures = [reply(302), reply(500, 'secret detail'), new TypeError('fetch failed: secret'), turtleReply('not turtle'),
    reply(200, turtle, 'text/html'), turtleReply(Buffer.from([0xff]))];
  const { store } = setup([...failures]);
  for (const _ of failures) await assert.rejects(store.getGraph(graph), unavailable);
  await assert.rejects(setup([reply(400, 'MALFORMED QUERY')]).store.select('SELECT'), unavailable);
  await assert.rejects(setup([reply(404)]).store.putGraph(graph, turtle), unavailable);
});

test('oversize responses are cancelled', async () => {
  let cancelled = false;
  const body = new ReadableStream({
    pull: controller => controller.enqueue(new Uint8Array(64)),
    cancel: () => { cancelled = true; }
  });
  const { store } = setup([turtleReply(body)], { maxResponseBytes: 256 });
  await assert.rejects(store.getGraph(graph), unavailable);
  assert.ok(cancelled);
});

test('timeouts before and during the response have their own code', async () => {
  const aborted = signal => new Promise((resolve, reject) => {
    // The interval keeps the process alive: AbortSignal timers do not.
    const alive = setInterval(() => {}, 1000);
    signal.addEventListener('abort', () => { clearInterval(alive); reject(signal.reason); });
  });
  const { store } = setup([({ signal }) => aborted(signal),
    ({ signal }) => turtleReply(new ReadableStream({ pull: () => aborted(signal) }))], { deadlineMs: 20 });
  await assert.rejects(store.getGraph(graph), { code: 'GRAPH_STORE_TIMEOUT' });
  await assert.rejects(store.getGraph(graph), { code: 'GRAPH_STORE_TIMEOUT' });
});

test('invalid configuration and arguments never reach the network', async () => {
  for (const bad of [undefined, 'x', 'ftp://rdf4j/rdf4j-server/', 'http://rdf4j/rdf4j-server', 'http://rdf4j/other/',
    'http://u:p@rdf4j/rdf4j-server/', url + '?a=b', url + '#a']) {
    const { store, requests } = setup([], { url: bad });
    await assert.rejects(store.ensureRepository(), unavailable);
    assert.equal(requests.length, 0);
  }
  await assert.rejects(setup([], { repository: '../x' }).store.ensureRepository(), unavailable);
  const { store, requests } = setup([], { maxResponseBytes: 32 });
  for (const bad of [undefined, 'x', 'https://a/> <b', 'urn:a b']) {
    await assert.rejects(store.getGraph(bad), { code: 'GRAPH_IRI_INVALID' });
    await assert.rejects(store.select('SELECT * {}', { graphs: [bad] }), { code: 'GRAPH_IRI_INVALID' });
  }
  await assert.rejects(store.putGraph(graph, 'x'.repeat(33)), { code: 'GRAPH_CONTENT_INVALID' });
  await assert.rejects(store.select(''), { code: 'SPARQL_INVALID' });
  assert.equal(requests.length, 0);
});

test('graphIri names one revision of one domain', () => {
  const input = { baseIri: 'https://data.example.com/ontology/', domainId: 'replenishment', revision: 'a'.repeat(64) };
  assert.equal(graphIri(input), graph);
  assert.throws(() => graphIri({ ...input, revision: 'A'.repeat(64) }), { code: 'REVISION_INVALID' });
  assert.throws(() => graphIri({ ...input, domainId: '../x' }), { code: 'DOMAIN_ID_INVALID' });
  assert.throws(() => graphIri({ ...input, baseIri: 'http://a/' }), { code: 'ONTOLOGY_BASE_INVALID' });
});
