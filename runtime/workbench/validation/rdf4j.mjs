import { randomUUID } from 'node:crypto';
import { DataFactory, Parser, Store } from 'n3';
import { checkQualificationRows, sha256, ValidationAdapterError } from './sample.mjs';

const rdf = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const rdfs = 'http://www.w3.org/2000/01/rdf-schema#';
const owl = 'http://www.w3.org/2002/07/owl#';
const rr = 'http://www.w3.org/ns/r2rml#';
const sc = 'https://example.org/ontology/replenishment#';
const sh = 'http://www.w3.org/ns/shacl#';
const xsd = 'http://www.w3.org/2001/XMLSchema#';
const qualification = 'https://example.org/data/qualification/';
const qualificationClass = sc + 'SupplierQualification';
const shapesGraph = 'urn:sage:t6:qualification-shapes';
const dataGraph = 'urn:sage:t6:qualification-sample';
const ontologyGraph = 'urn:sage:t6:sealed-ontology';
const type = rdf + 'type';
const reportMediaType = 'application/shacl-validation-report+rdf+json';
const sparqlMediaType = 'application/sparql-results+json';
const turtleMediaType = 'text/turtle';

const fields = {
  validFrom: { column: 'valid_from', path: sc + 'validFrom', shape: sc + 'QualificationValidFromShape' },
  validTo: { column: 'valid_to', path: sc + 'validTo', shape: sc + 'QualificationValidToShape' }
};
const { literal } = DataFactory;
const fixedRules = ['MinCountConstraintComponent', 'MaxCountConstraintComponent', 'DatatypeConstraintComponent'];

const shapes = [
  '@prefix sh: <' + sh + '> .',
  '@prefix xsd: <' + xsd + '> .',
  '<' + dataGraph + '> sh:shapesGraph <' + shapesGraph + '> .',
  '<' + sc + 'QualificationShape> a sh:NodeShape ;',
  '  sh:targetClass <' + qualificationClass + '> ;',
  '  sh:property <' + fields.validFrom.shape + '>, <' + fields.validTo.shape + '> .',
  ...Object.values(fields).map(({ shape, path }) => '<' + shape + '> sh:path <' + path + '> ;'
    + ' sh:minCount 1 ; sh:maxCount 1 ; sh:datatype xsd:date'
    + (path === fields.validFrom.path ? ' ; sh:lessThanOrEquals <' + fields.validTo.path + '>' : '') + ' .'),
  ''
].join('\n');

export const SHACL_RULES_SHA256 = sha256(shapes);
const expectedShapes = new Parser({ format: 'Turtle' }).parse(shapes);
const invalidArtifact = () => { throw new ValidationAdapterError('T6_ARTIFACT_INVALID'); };
const rdfFailure = () => { throw new ValidationAdapterError('T6_RDF4J_FAILED'); };

function verifyMapping(mappingTurtle, mappingSha256, database, table) {
  if (typeof mappingTurtle !== 'string' || Buffer.byteLength(mappingTurtle) > 64 * 1024
    || !mappingTurtle.isWellFormed() || sha256(mappingTurtle) !== mappingSha256) invalidArtifact();

  let graph;
  try { graph = new Store(new Parser({ format: 'Turtle' }).parse(mappingTurtle)); } catch { invalidArtifact(); }
  // T6 validates only the configured qualification map in a multi-source seal.
  // T5 and the T6 coordinator check all other maps against their T4 registrations.
  const roots = graph.getQuads(null, rr + 'logicalTable', null, null);
  if (roots.length > 1) {
    const selected = roots.filter(({ object }) => graph.countQuads(object, rr + 'tableName', literal(database + '.' + table), null));
    if (selected.length !== 1) invalidArtifact();
    const pending = [selected[0].subject];
    const visited = new Set();
    const subgraph = new Store();
    while (pending.length) {
      const node = pending.pop();
      if (visited.has(node.id)) continue;
      visited.add(node.id);
      for (const quad of graph.getQuads(node, null, null, null)) {
        subgraph.addQuad(quad);
        if (['logicalTable', 'subjectMap', 'predicateObjectMap', 'objectMap'].some(name => quad.predicate.value === rr + name)) {
          pending.push(quad.object);
        }
      }
    }
    graph = subgraph;
  }
  function take(subject, predicate, object = null) {
    const matches = graph.getQuads(subject, predicate, object, null);
    if (matches.length !== 1) invalidArtifact();
    graph.removeQuad(matches[0]);
    return matches[0];
  }
  const { subject: map, object: logicalTable } = take(null, rr + 'logicalTable');
  const subjectMap = take(map, rr + 'subjectMap').object;
  if (graph.countQuads(map, type, rr + 'TriplesMap', null)) take(map, type, rr + 'TriplesMap');
  take(logicalTable, rr + 'tableName', literal(database + '.' + table));
  const template = take(subjectMap, rr + 'template', literal(qualification + '{qualification_id}')).object.value;
  const targetClass = take(subjectMap, rr + 'class', qualificationClass).object.value;
  const properties = {};
  for (const { column, path } of Object.values(fields)) {
    const { subject: propertyMap, object: predicate } = take(null, rr + 'predicate', path);
    take(map, rr + 'predicateObjectMap', propertyMap);
    const objectMap = take(propertyMap, rr + 'objectMap').object;
    const columnName = take(objectMap, rr + 'column', literal(column)).object.value;
    const datatype = take(objectMap, rr + 'datatype', xsd + 'date').object.value;
    properties[columnName] = { predicate: predicate.value, datatype };
  }
  if (graph.size !== 0) invalidArtifact();
  return { template, targetClass, properties };
}

function verifyOntologyBytes(bytes, digest) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 2 * 1024 * 1024 || sha256(bytes) !== digest) invalidArtifact();
  let xml;
  try { xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { invalidArtifact(); }
  if (xml.includes('\0') || /<!\s*(DOCTYPE|ENTITY)\b/i.test(xml)) invalidArtifact();
}

function buildRdf(rows, mapping) {
  const targets = rows.map(row => mapping.template.replace('{qualification_id}', row.id));
  const triples = rows.flatMap((row, i) => {
    const subject = '<' + targets[i] + '>';
    const facts = [subject + ' a <' + mapping.targetClass + '> .'];
    for (const [field, { column }] of Object.entries(fields)) {
      if (row[field] === null) continue;
      const { predicate, datatype } = mapping.properties[column];
      facts.push(subject + ' <' + predicate + '> "' + row[field] + '"^^<' + datatype + '> .');
    }
    return facts;
  });
  return { targets: new Set(targets), body: triples.join('\n') };
}

const ontologyCheck = [
  'ASK { GRAPH <' + ontologyGraph + '> {',
  '  <' + qualificationClass + '> a <' + owl + 'Class> .',
  ...Object.values(fields).map(({ path }) => '  <' + path + '> a <' + owl + 'DatatypeProperty>'
    + ' ; <' + rdfs + 'domain> <' + qualificationClass + '> ; <' + rdfs + 'range> <' + xsd + 'date> .'),
  '} }'
].join('\n');

function repositoryConfig(id) {
  return [
    '@prefix config: <tag:rdf4j.org,2023:config/> .',
    '[] a config:Repository ; config:rep.id "' + id + '" ; config:rep.impl [',
    '  config:rep.type "openrdf:SailRepository" ; config:sail.impl [',
    '    config:sail.type "rdf4j:ShaclSail" ;',
    '    config:shacl.shapesGraph <' + shapesGraph + '> ;',
    '    config:shacl.validationResultsLimitTotal 1000 ;',
    '    config:shacl.validationResultsLimitPerConstraint 1000 ;',
    '    config:delegate [ config:sail.type "openrdf:MemoryStore" ]',
    '  ]',
    '] .'
  ].join('\n');
}

function term(node, predicate, ...types) {
  const terms = node?.[predicate];
  if (!Array.isArray(terms) || terms.length !== 1 || !types.includes(terms[0]?.type)
    || typeof terms[0].value !== 'string') rdfFailure();
  return terms[0].value;
}

function validationIssues(graph, targets) {
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) rdfFailure();
  const reports = Object.values(graph).filter(node => Array.isArray(node?.[type])
    && node[type].some(value => value?.value === sh + 'ValidationReport' && value.type === 'uri'));
  if (reports.length !== 1 || term(reports[0], sh + 'conforms', 'literal') !== 'false') rdfFailure();
  const [report] = reports;
  const results = report[sh + 'result'];
  if (!Array.isArray(results) || !results.length || results.length > 1000
    || Object.entries(report).some(([predicate, values]) => predicate.endsWith('#truncated')
      && (!Array.isArray(values) || values.some(value => value?.value !== 'false')))) rdfFailure();

  return results.map(result => {
    if (!['bnode', 'uri'].includes(result?.type) || typeof result.value !== 'string') rdfFailure();
    const node = graph[result.value];
    if (term(node, type, 'uri') !== sh + 'ValidationResult') rdfFailure();
    const object = term(node, sh + 'focusNode', 'uri');
    const path = term(node, sh + 'resultPath', 'uri');
    const rule = term(node, sh + 'sourceConstraintComponent', 'uri');
    const shape = term(node, sh + 'sourceShape', 'uri');
    const field = Object.values(fields).find(field => field.path === path);
    if (!targets.has(object) || !field || shape !== field.shape
      || !(fixedRules.some(component => rule === sh + component)
        || path === fields.validFrom.path && rule === sh + 'LessThanOrEqualsConstraintComponent')) rdfFailure();

    return { object, path, rule, sourceField: field.column };
  });
}

async function boundedBody(response, limit, mediaType) {
  if (!response.body || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== mediaType) {
    await response.body?.cancel();
    rdfFailure();
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        rdfFailure();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export function createShaclValidator({ env = process.env, fetchImpl = fetch, deadlineMs = 20_000 } = {}) {
  let server;
  try {
    const value = new URL(env.SAGE_T6_RDF4J_URL);
    if (['http:', 'https:'].includes(value.protocol) && value.pathname === '/rdf4j-server/'
      && !value.username && !value.password && !value.search && !value.hash) server = value;
  } catch { /* Invalid configuration fails when requested. */ }

  return async ({ sample, owlBytes, owlSha256, mappingTurtle, mappingSha256 }) => {
    if (!server) throw new ValidationAdapterError('T6_UNAVAILABLE');
    const rows = checkQualificationRows(sample?.rows);
    const evidence = sample?.evidence;
    if (rows.length !== evidence?.sampleCount || sha256(JSON.stringify(rows)) !== evidence.sampleSha256) {
      throw new ValidationAdapterError('T6_SAMPLE_STRUCTURE');
    }
    verifyOntologyBytes(owlBytes, owlSha256);
    const mapping = verifyMapping(mappingTurtle, mappingSha256, evidence.database, evidence.table);
    const { targets, body } = buildRdf(rows, mapping);
    const id = 'sage-t6-shacl-' + randomUUID();
    const repository = new URL('repositories/' + id, server);
    const statements = new URL(repository.href + '/statements');
    const size = new URL(repository.href + '/size');
    const transactions = new URL(repository.href + '/transactions');
    const signal = AbortSignal.timeout(deadlineMs);

    async function request(url, statuses, options = {}, { cleanup = false, content = false } = {}) {
      const response = await fetchImpl(url, {
        ...options, redirect: 'error', signal: cleanup ? AbortSignal.timeout(3_000) : signal
      });
      if (!statuses.includes(response.status) || !content) await response.body?.cancel();
      if (!statuses.includes(response.status)) rdfFailure();
      return response;
    }

    function inContext(graph) {
      const url = new URL(statements);
      url.searchParams.set('context', '<' + graph + '>');
      return url;
    }

    async function putGraph(graph, mediaType, bytes, statuses = [204]) {
      return request(inContext(graph), statuses, {
        method: 'POST', headers: { 'Content-Type': mediaType }, body: bytes
      });
    }

    async function query(url, method, queryText) {
      url.searchParams.set('query', queryText);
      url.searchParams.set('timeout', '5');
      const response = await request(url, [200], { method, headers: { Accept: sparqlMediaType } },
        { content: true });
      return JSON.parse(await boundedBody(response, 128 * 1024, sparqlMediaType));
    }

    let cleanupRepository = false;
    try {
      await request(size, [404]);
      // Even if the create response is lost, delete only this preflighted UUID.
      cleanupRepository = true;
      const creation = await request(repository, [204, 409], {
        method: 'PUT', headers: { 'Content-Type': turtleMediaType }, body: repositoryConfig(id)
      });
      if (creation.status === 409) {
        cleanupRepository = false;
        rdfFailure();
      }

      const loaded = await putGraph(ontologyGraph, 'application/rdf+xml', owlBytes, [204, 400]);
      if (loaded.status === 400) invalidArtifact();
      const ontology = await query(new URL(repository), 'GET', ontologyCheck);
      if (ontology.boolean === false) invalidArtifact();
      if (ontology.boolean !== true) rdfFailure();

      await putGraph(shapesGraph, turtleMediaType, shapes);
      const readShapes = await request(inContext(shapesGraph), [200], { headers: { Accept: turtleMediaType } },
        { content: true });
      const actualShapes = new Store(new Parser({ format: 'Turtle' })
        .parse(await boundedBody(readShapes, 32 * 1024, turtleMediaType)));
      if (actualShapes.size !== expectedShapes.length || expectedShapes.some(quad => !actualShapes.has(quad))) rdfFailure();

      const start = await request(transactions, [201], { method: 'POST' });
      const location = start.headers.get('location');
      if (!location) rdfFailure();
      const transaction = new URL(location, transactions);
      const transactionId = transaction.pathname.slice(transactions.pathname.length + 1);
      if (transaction.origin !== server.origin || !transaction.pathname.startsWith(transactions.pathname + '/')
        || !/^[0-9a-f-]{36}$/i.test(transactionId) || transaction.search || transaction.hash
        || transaction.username || transaction.password) rdfFailure();

      let committed = false;
      try {
        const action = new URL(transaction);
        action.searchParams.set('action', 'ADD');
        action.searchParams.set('context', '<' + dataGraph + '>');
        await request(action, [200], { method: 'PUT', headers: { 'Content-Type': turtleMediaType }, body });
        action.searchParams.delete('context');
        action.searchParams.set('action', 'QUERY');
        const result = await query(new URL(action), 'PUT',
          'SELECT DISTINCT ?target WHERE { GRAPH <' + dataGraph + '> { ?target a <' + qualificationClass + '> } }');
        const bindings = result?.results?.bindings;
        if (!Array.isArray(bindings)) rdfFailure();
        if (bindings.length === 0) throw new ValidationAdapterError("T6_NO_TARGETS");
        if (bindings.length !== targets.size) rdfFailure();
        const observed = new Set(bindings.map(binding => {
          if (binding?.target?.type !== 'uri' || !targets.has(binding.target.value)) rdfFailure();
          return binding.target.value;
        }));
        if (!observed.size || observed.size !== targets.size) rdfFailure();

        action.searchParams.set('action', 'COMMIT');
        const commit = await request(action, [200, 204, 409], { method: 'PUT', headers: { Accept: reportMediaType } },
          { content: true });
        committed = commit.status !== 409;
        let issues = [];
        if (committed) {
          await commit.body?.cancel();
        } else {
          const report = await boundedBody(commit, 2 * 1024 * 1024, reportMediaType);
          issues = validationIssues(JSON.parse(report), targets);
        }
        return {
          conforms: committed, targetCount: observed.size, issues,
          rulesSha256: SHACL_RULES_SHA256, validatedAt: new Date().toISOString()
        };
      } finally {
        if (!committed) await request(transaction, [204, 404], { method: 'DELETE' }, { cleanup: true });
      }
    } catch (error) {
      if (error instanceof ValidationAdapterError) throw error;
      rdfFailure();
    } finally {
      if (cleanupRepository) {
        try {
          await request(repository, [204, 404], { method: 'DELETE' }, { cleanup: true });
          await request(size, [404], {}, { cleanup: true });
        } catch {
          rdfFailure();
        }
      }
    }
  };
}
