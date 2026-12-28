// RDF4J client for semantic model graphs: one persistent repository, one named graph per model revision.
import { Parser } from 'n3';
import { fail, SageError } from '../errors.mjs';
import { domainIri } from './rdf.mjs';

const turtleMediaType = 'text/turtle';
const sparqlMediaType = 'application/sparql-results+json';
const unavailable = () => fail('GRAPH_STORE_UNAVAILABLE');

export function graphIri({ baseIri, domainId, revision }) {
  const root = domainIri({ baseIri, domainId });
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) fail('REVISION_INVALID');
  return root + 'semantic/' + revision;
}

const repositoryConfig = id => [
  '@prefix config: <tag:rdf4j.org,2023:config/> .',
  '@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .',
  '[] a config:Repository ; config:rep.id "' + id + '" ; rdfs:label "SAGE semantic models" ; config:rep.impl [',
  '  config:rep.type "openrdf:SailRepository" ; config:sail.impl [',
  '    config:sail.type "openrdf:NativeStore" ;',
  '    config:native.tripleIndexes "spoc,posc,cspo"',
  '  ]',
  '] .'
].join('\n');

function serverUrl(url) {
  try {
    const value = new URL(url);
    if (['http:', 'https:'].includes(value.protocol) && value.pathname === '/rdf4j-server/'
      && !value.username && !value.password && !value.search && !value.hash) return value;
  } catch { /* Invalid configuration fails when requested. */ }
}

function checkGraph(iri) {
  if (typeof iri !== 'string' || iri.length > 1024 || !/^(?:https:\/\/|urn:)[^\s<>"{}|\\^`\p{Cc}]+$/u.test(iri)
    || !iri.isWellFormed()) fail('GRAPH_IRI_INVALID');
  return iri;
}

async function boundedText(response, limit, mediaType) {
  if (!response.body) return '';
  const actual = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (actual !== mediaType) {
    await response.body.cancel();
    unavailable();
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      unavailable();
    }
    chunks.push(value);
  }
}

export function createGraphStore({ url, repository = 'sage-semantic', fetchImpl = fetch, deadlineMs = 15_000,
  maxResponseBytes = 4_194_304 }) {
  const server = serverUrl(url);
  const validRepository = typeof repository === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(repository);

  // Runs one operation under one deadline, including reading response bodies.
  async function run(operation) {
    if (!server || !validRepository) unavailable();
    const signal = AbortSignal.timeout(deadlineMs);
    // Returns null for 404 when the caller accepts it, otherwise the body text when a media type is expected.
    async function request(path, { params = {}, statuses, mediaType, ...options }) {
      const target = new URL('repositories/' + repository + path, server);
      for (const [name, value] of Object.entries(params)) target.searchParams.set(name, value);
      const response = await fetchImpl(target, { ...options, redirect: 'error', signal });
      if (response.status === 200 && mediaType) return boundedText(response, maxResponseBytes, mediaType);
      await response.body?.cancel();
      if (!statuses.includes(response.status)) unavailable();
      return response.status === 404 ? null : '';
    }
    try {
      return await operation(request);
    } catch (error) {
      if (error instanceof SageError) throw error;
      fail(signal.aborted || error?.name === 'TimeoutError' ? 'GRAPH_STORE_TIMEOUT' : 'GRAPH_STORE_UNAVAILABLE');
    }
  }
  const graphService = '/rdf-graphs/service';

  return {
    graphIri,

    ensureRepository: () => run(async request => {
      if (await request('/size', { method: 'GET', statuses: [200, 404] }) !== null) return;
      // 409: another process created the repository after the check.
      await request('', { method: 'PUT', statuses: [200, 204, 409],
        headers: { 'Content-Type': turtleMediaType }, body: repositoryConfig(repository) });
    }),

    async putGraph(graph, turtle) {
      const params = { graph: checkGraph(graph) };
      // A larger graph could be stored but not read back.
      if (typeof turtle !== 'string' || Buffer.byteLength(turtle) > maxResponseBytes) fail('GRAPH_CONTENT_INVALID');
      await run(request => request(graphService, { method: 'PUT', params, statuses: [200, 201, 204],
        headers: { 'Content-Type': turtleMediaType }, body: turtle }));
    },

    async getGraph(graph) {
      const params = { graph: checkGraph(graph) };
      return run(async request => {
        const turtle = await request(graphService, { method: 'GET', params, statuses: [204, 404],
          headers: { Accept: turtleMediaType }, mediaType: turtleMediaType });
        // RDF4J answers 200 with only prefixes for a graph that does not exist.
        return turtle && new Parser({ format: 'Turtle' }).parse(turtle).length ? turtle : null;
      });
    },

    async deleteGraph(graph) {
      const params = { graph: checkGraph(graph) };
      await run(request => request(graphService, { method: 'DELETE', params, statuses: [200, 204, 404] }));
    },

    // Without graphs the query sees every graph in the repository.
    async select(sparql, { graphs = [] } = {}) {
      if (typeof sparql !== 'string' || !sparql.trim() || Buffer.byteLength(sparql) > 65_536) fail('SPARQL_INVALID');
      const body = new URLSearchParams({ query: sparql, timeout: String(Math.ceil(deadlineMs / 1000)) });
      for (const graph of graphs) {
        body.append('default-graph-uri', checkGraph(graph));
        body.append('named-graph-uri', graph);
      }
      return run(async request => {
        const result = JSON.parse(await request('', { method: 'POST', statuses: [], mediaType: sparqlMediaType,
          headers: { Accept: sparqlMediaType, 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() }));
        return Array.isArray(result?.results?.bindings) ? result.results.bindings : unavailable();
      });
    }
  };
}
