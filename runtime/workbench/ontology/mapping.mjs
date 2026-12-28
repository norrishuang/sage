import { Parser, Store } from 'n3';
import { fail } from '../errors.mjs';

const rr = 'http://www.w3.org/ns/r2rml#';
const rdfType = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const column = /^[a-z_][a-z0-9_]{0,254}$/;
const sourceId = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const requiredFields = new Set([
  'logicalTable', 'tableName', 'subject', 'subjectMap', 'predicateObjectMap',
  'predicate', 'predicateMap', 'object', 'objectMap', 'constant', 'column',
  'template', 'termType', 'class', 'datatype', 'language', 'graph', 'graphMap',
  'parentTriplesMap', 'joinCondition', 'child', 'parent'
]);
const termFields = ['constant', 'column', 'template', 'termType'];
const properties = {
  triplesMap: ['logicalTable', 'subject', 'subjectMap', 'predicateObjectMap'],
  logicalTable: ['tableName'],
  subjectMap: [...termFields, 'class', 'graph', 'graphMap'],
  predicateObjectMap: ['predicate', 'predicateMap', 'object', 'objectMap', 'graph', 'graphMap'],
  predicateMap: termFields,
  objectMap: [...termFields, 'datatype', 'language', 'parentTriplesMap', 'joinCondition'],
  graphMap: termFields,
  joinCondition: ['child', 'parent']
};
const nested = new Set(['subjectMap', 'predicateObjectMap', 'predicateMap', 'objectMap', 'graphMap']);

export function mappingRequest(mapping) {
  if (!mapping || typeof mapping !== 'object' || Object.keys(mapping).some(key => !['turtle', 'bindings'].includes(key))
    || typeof mapping.turtle !== 'string' || !mapping.turtle.trim() || !mapping.turtle.isWellFormed()
    || !Array.isArray(mapping.bindings) || !mapping.bindings.length || mapping.bindings.length > 8) fail('BAD_REQUEST');
  if (Buffer.byteLength(mapping.turtle) > 64 * 1024) fail('BODY_TOO_LARGE');

  const seen = new Set();
  const bindings = mapping.bindings.map(binding => {
    if (!binding || typeof binding !== 'object'
      || Object.keys(binding).some(key => !['sourceId', 'sourceRevision', 'columns'].includes(key))
      || typeof binding.sourceId !== 'string' || !sourceId.test(binding.sourceId) || seen.has(binding.sourceId)
      || !Number.isSafeInteger(binding.sourceRevision) || binding.sourceRevision < 1
      || !Array.isArray(binding.columns) || !binding.columns.length || binding.columns.length > 256
      || binding.columns.some(name => typeof name !== 'string' || !column.test(name))
      || new Set(binding.columns).size !== binding.columns.length) fail('BAD_REQUEST');
    seen.add(binding.sourceId);
    return { sourceId: binding.sourceId, sourceRevision: binding.sourceRevision, columns: [...binding.columns].sort() };
  }).sort((a, b) => a.sourceId.localeCompare(b.sourceId));
  return { turtle: mapping.turtle, bindings };
}

// Restrict queryable logical tables to actual T4 bindings. Turtle may describe
// terms and join keys, but cannot embed arbitrary SQL.
export function validateMapping(turtle, sources) {
  let quads;
  try {
    quads = new Parser({ format: 'Turtle' }).parse(turtle);
  } catch {
    fail('BAD_REQUEST');
  }
  if (!quads.length || quads.length > 4096 || quads.some(({ predicate }) =>
    predicate.value.startsWith(rr) && !requiredFields.has(predicate.value.slice(rr.length)))) fail('BAD_REQUEST');

  const graph = new Store(quads);
  const maps = graph.getSubjects(rr + 'logicalTable', null, null);
  if (!maps.length || maps.length > 32) fail('BAD_REQUEST');
  const recognized = new Set();
  const used = new Map();
  const main = new Map();
  const objects = (subject, property) => graph.getObjects(subject, rr + property, null);
  function recognize(node, role) {
    if (node.termType === 'Literal' || graph.getPredicates(node, null, null)
      .some(predicate => predicate.value.startsWith(rr) && !properties[role].includes(predicate.value.slice(rr.length)))) {
      fail('BAD_REQUEST');
    }
    recognized.add(key(node));
  }
  function literal(subject, property) {
    const terms = objects(subject, property);
    if (terms.length !== 1 || terms[0].termType !== 'Literal' || terms[0].language
      || terms[0].datatype.value !== 'http://www.w3.org/2001/XMLSchema#string') fail('BAD_REQUEST');
    return terms[0].value;
  }
  const key = term => term.termType + ':' + term.value;
  for (const map of maps) {
    const tables = objects(map, 'logicalTable');
    if (tables.length !== 1 || tables[0].termType === 'Literal'
      || objects(map, 'subject').length + objects(map, 'subjectMap').length !== 1) fail('BAD_REQUEST');
    const table = literal(tables[0], 'tableName');
    const candidates = sources.filter(source => table === source.table || table === source.database + '.' + source.table);
    if (candidates.length !== 1) fail('INVALID_MAPPING_BINDING');
    const [source] = candidates;
    if (!used.has(source.id)) used.set(source.id, new Set());
    main.set(key(map), source);
    recognize(tables[0], 'logicalTable');
  }

  function use(source, name) {
    if (!column.test(name) || !source.columns.includes(name)) fail('INVALID_MAPPING_BINDING');
    used.get(source.id).add(name);
  }
  function visit(node, source, role) {
    recognize(node, role);
    if (role === 'predicateObjectMap'
      && (!objects(node, 'predicate').length && !objects(node, 'predicateMap').length
        || !objects(node, 'object').length && !objects(node, 'objectMap').length)) fail('BAD_REQUEST');
    if (objects(node, 'column').length) use(source, literal(node, 'column'));
    if (objects(node, 'template').length) {
      const template = literal(node, 'template');
      const fields = /\{([a-z_][a-z0-9_]{0,254})\}/g;
      if (/[{}\\]/.test(template.replace(fields, ''))) fail('BAD_REQUEST');
      for (const [, name] of template.matchAll(fields)) use(source, name);
    }
    const parents = objects(node, 'parentTriplesMap');
    const joins = objects(node, 'joinCondition');
    const generators = ['constant', 'column', 'template', 'parentTriplesMap']
      .reduce((sum, property) => sum + objects(node, property).length, 0);
    if (role.endsWith('Map') && role !== 'triplesMap' && role !== 'predicateObjectMap' && generators !== 1) fail('BAD_REQUEST');
    if (parents.length || joins.length) {
      const parent = parents.length === 1 && main.get(key(parents[0]));
      if (!parent || (!joins.length && parent.id !== source.id)) fail('BAD_REQUEST');
      for (const join of joins) {
        recognize(join, 'joinCondition');
        use(source, literal(join, 'child'));
        use(parent, literal(join, 'parent'));
      }
    }
    for (const property of properties[role].filter(field => nested.has(field))) {
      for (const child of objects(node, property)) visit(child, source, property);
    }
  }

  for (const map of maps) visit(map, main.get(key(map)), 'triplesMap');
  if (quads.some(({ subject, predicate, object }) =>
    (predicate.value.startsWith(rr) || (predicate.value === rdfType && object.value === rr + 'TriplesMap'))
      && !recognized.has(key(subject)))) fail('BAD_REQUEST');
  if (sources.some(source => used.get(source.id)?.size !== source.columns.length)) fail('INVALID_MAPPING_BINDING');
}
