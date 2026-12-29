// Reads an OWL ontology in Turtle and merges it into a semantic model as elements of origin "import".
//
// owl:Class becomes a concept, owl:DatatypeProperty a property of the concepts in its rdfs:domain, and owl:ObjectProperty
// a relationship. OWL says nothing about tables, so each element also needs a mapping, either in the request:
//   { concepts: { <id or IRI>: { source, key?, labelColumn?, properties?: { <id or IRI>: column } } },
//     relationships: { <id or IRI>: { from?, to?, cardinality?, join: [{ from, to }] } } }
// or as annotations in the file, with a table given as its source id or database.table and a column by its name:
//   :Order sage:mappedTo "orders" ; sage:keyColumn "order_id" .   :orderDate sage:column "order_date" .
//   :placedBy sage:join [ sage:fromColumn "customer_id" ; sage:toColumn "customer_id" ] .
// The request wins. The table and column IRIs of a SAGE export work as well. Elements without a usable mapping are not
// written; "pending" lists them with a reason. Elements that people edited in the Workbench are never replaced.
import { createHash } from 'node:crypto';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { Parser, Store } from 'n3';
import { fail, SageError } from '../errors.mjs';
import { checkSemanticModel, dropDangling } from './model.mjs';
import { domainIri, modelToQuads } from './rdf.mjs';

const owl = 'http://www.w3.org/2002/07/owl#';
const rdf = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const rdfs = 'http://www.w3.org/2000/01/rdf-schema#';
const skos = 'http://www.w3.org/2004/02/skos/core#';
const sage = 'urn:sage:vocab#';
const reserved = [owl, rdf, rdfs, skos, sage, 'http://www.w3.org/2001/XMLSchema#'];
const limits = { classes: 2000, properties: 10_000 };
const cardinalities = ['one-to-one', 'one-to-many', 'many-to-one', 'many-to-many'];
const kinds = {
  concept: { pattern: /^[A-Z][A-Za-z0-9]{0,63}$/, prefix: 'C' },
  other: { pattern: /^[a-z][A-Za-z0-9]{0,63}$/, prefix: 'p' }
};

const ajv = new Ajv2020();
addFormats(ajv);
const validIri = ajv.compile({ type: 'string', format: 'uri', maxLength: 512 });
const name = { type: 'string', minLength: 1, maxLength: 256 };
const names = { type: 'array', minItems: 1, maxItems: 8, items: name };
const closed = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
const validMappings = ajv.compile(closed({
  concepts: { type: 'object', additionalProperties: closed({ source: name, key: names, labelColumn: name,
    properties: { type: 'object', additionalProperties: name } }) },
  relationships: { type: 'object', additionalProperties: closed({ from: name, to: name, cardinality: { enum: cardinalities },
    join: { ...names, items: closed({ from: name, to: name }, ['from', 'to']) } }) }
}));

const invalid = (...details) => { throw Object.assign(new SageError('ONTOLOGY_INVALID'), { details }); };
const byCodeUnit = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const clip = (value, length) => value.length <= length ? value : [...value].slice(0, length).join('');
const defined = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
const unique = values => [...new Set(values)];
const own = (object, ...keys) => keys.filter(key => Object.hasOwn(object ?? {}, key)).map(key => object[key])[0];

function parse(text, format, baseIRI) {
  if (typeof text !== 'string' || !text.trim() || ![undefined, 'turtle', 'rdfxml'].includes(format)) fail('BAD_REQUEST');
  if (format === 'rdfxml' || /^\uFEFF?\s*<(?:\?xml|!--|!DOCTYPE|rdf:RDF)\b/i.test(text)) {
    throw Object.assign(new SageError('ONTOLOGY_FORMAT_UNSUPPORTED'),
      { details: ['RDF/XML is not supported. Save the ontology as Turtle (.ttl), for example with Protégé or ROBOT, and import that file.'] });
  }
  if (!text.isWellFormed()) invalid('The text contains invalid Unicode.');
  try {
    return new Store(new Parser({ format: 'Turtle', baseIRI }).parse(text.replace(/^\uFEFF/, '')));
  } catch (error) {
    return invalid('Turtle: ' + clip(String(error.message), 300));
  }
}

function localName(iri) {
  const tail = iri.replace(/[/#]+$/, '').split(/[/#]/).at(-1).split(':').at(-1);
  try { return decodeURIComponent(tail); } catch { return tail; }
}

// Names without a faithful ASCII form get an id from their IRI, so it stays the same in the next import.
function idFrom(iri, kind) {
  const { pattern, prefix } = kinds[kind];
  const local = localName(iri).normalize('NFKD').replace(/\p{M}/gu, '');
  const words = local.match(/[A-Za-z0-9]+/g);
  if (!words || /[^\x00-\x7F]/.test(local)) return prefix + createHash('sha256').update(iri).digest('hex').slice(0, 10);
  const pascal = words.map(word => word[0].toUpperCase() + word.slice(1)).join('');
  const id = kind === 'concept' ? pascal
    : pascal.replace(/^[A-Z]+(?=[A-Z][a-z]|\d|$)|^[A-Z]/, start => start.toLowerCase());
  return (pattern.test(id[0]) ? id : prefix + id).slice(0, 64);
}

function claim(base, used) {
  let id = base;
  for (let n = 2; used.has(id); n++) id = base.slice(0, 64 - String(n).length) + n;
  used.add(id);
  return id;
}

export function importOntology({ model, text, format, mappings = {}, baseIri }) {
  if (!validMappings(mappings)) {
    invalid(...validMappings.errors.map(({ instancePath, message }) => '/mappings' + instancePath + ' ' + message));
  }
  const root = domainIri({ baseIri: baseIri ?? 'https://sage.invalid/ontology/', domainId: model.domain.id });
  const store = parse(text, format, root);

  // --- Reading the graph ---
  const objects = (subject, ...predicates) => predicates.flatMap(predicate => store.getObjects(subject, predicate, null));
  const literals = (subject, ...predicates) => objects(subject, ...predicates).filter(term => term.termType === 'Literal');
  const rank = language => /^zh\b/.test(language) ? 0 : !language ? 1 : /^en\b/.test(language) ? 2 : 3;
  // The best language wins, then the first predicate.
  const best = (subject, ...predicates) => predicates.flatMap((predicate, index) => literals(subject, predicate)
    .filter(({ value }) => value.trim()).map(({ value, language }) => ({ value, index, rank: rank(language) })))
    .sort((a, b) => a.rank - b.rank || a.index - b.index || byCodeUnit(a.value, b.value))[0]?.value;
  // SAGE exports carry the order of their lists, which triples do not have.
  function ordered(subject, field, values, key = value => value) {
    let order;
    try { order = JSON.parse(literals(subject, sage + 'listOrder')[0].value)[field]; } catch { return values; }
    if (!Array.isArray(order)) return values;
    const position = value => { const at = order.indexOf(key(value)); return at < 0 ? order.length : at; };
    return values.toSorted((a, b) => position(a) - position(b));
  }
  function texts(subject, iri) {
    const synonyms = unique(ordered(subject, 'synonyms', literals(subject, skos + 'altLabel').map(({ value }) => value))
      .map(value => clip(value.trim(), 100)).filter(Boolean)).slice(0, 64);
    const description = best(subject, rdfs + 'comment', skos + 'definition');
    return defined({ label: clip(best(subject, rdfs + 'label', skos + 'prefLabel')?.trim() ?? localName(iri), 200) || iri.slice(0, 200),
      description: description && clip(description, 4000), synonyms: synonyms.length ? synonyms : undefined });
  }
  function list(node) {
    const items = [];
    const seen = new Set();
    for (let at = node; at && at.value !== rdf + 'nil' && !seen.has(at.value); [at] = objects(at, rdf + 'rest')) {
      seen.add(at.value);
      items.push(...objects(at, rdf + 'first').slice(0, 1));
    }
    return items;
  }
  // The classes in rdfs:domain or rdfs:range, including the members of an owl:unionOf.
  const classesIn = (subject, predicate) => unique(objects(subject, predicate)
    .flatMap(node => node.termType === 'BlankNode' ? objects(node, owl + 'unionOf').flatMap(list) : [node])
    .filter(node => node.termType === 'NamedNode' && !reserved.some(prefix => node.value.startsWith(prefix))).map(node => node.value));
  const typed = type => unique(store.getSubjects(rdf + 'type', owl + type, null)
    .filter(({ termType, value }) => termType === 'NamedNode' && !reserved.some(prefix => value.startsWith(prefix)))
    .map(({ value }) => value)).sort(byCodeUnit);
  const isA = (subject, type) => store.countQuads(subject, rdf + 'type', owl + type, null) > 0;
  const givenId = (iri, kind) => literals(iri, sage + 'id').map(({ value }) => value).find(value => kinds[kind].pattern.test(value));
  // The schema stores URIs, so non-ASCII characters are percent-encoded. A generated IRI is not stored at all.
  const uri = iri => iri.replace(/[^\x00-\x7F]+/gu, encodeURIComponent);

  const classes = typed('Class');
  const datatypeProperties = typed('DatatypeProperty');
  const objectProperties = typed('ObjectProperty');
  if (!classes.length && !datatypeProperties.length && !objectProperties.length) {
    invalid('The file declares no owl:Class, owl:DatatypeProperty or owl:ObjectProperty.');
  }
  if (classes.length > limits.classes) invalid(`The file declares more than ${limits.classes} classes.`);

  // --- Tables and columns ---
  const tables = new Map();
  const tableNames = model.sources.map(source => source.table);
  for (const source of model.sources) {
    if (tableNames.filter(table => table === source.table).length === 1) tables.set(source.table, source);
  }
  for (const source of model.sources) tables.set(source.database + '.' + source.table, source);
  for (const source of model.sources) tables.set(source.id, source);
  const valueOf = term => typeof term === 'string' ? term : term.value;
  function tableOf(term) {
    if (typeof term === 'string' || term.termType === 'Literal') return tables.get(valueOf(term).trim().toLowerCase());
    const [database] = literals(term, sage + 'database');
    const [table] = literals(term, sage + 'table');
    // The physical name of an exported table is reliable in every Context; its id is not.
    return tables.get(database && table ? database.value + '.' + table.value : /\/table\/([^/]+)$/.exec(term.value)?.[1]);
  }
  const columnNames = new Map(model.sources.map(source => [source.id, new Set(source.columns.map(column => column.name))]));
  function columnOf(source, term) {
    let column = valueOf(term).trim().toLowerCase();
    if (term.termType === 'NamedNode') {
      const [, table, tail] = /^(.*\/table\/[^/]+)\/column\/([^/]+)$/.exec(term.value) ?? [];
      const owner = table && tableOf(store.getSubjects(sage + 'column', term, null)[0] ?? { termType: 'NamedNode', value: table });
      if (owner !== source) return undefined;
      column = tail;
    }
    return columnNames.get(source.id).has(column) ? column : undefined;
  }

  const pending = [];
  const skipped = [];
  const wait = (kind, { id, iri, label }, reason, extra) => { pending.push(defined({ kind, id, iri, label, reason, ...extra })); };

  // --- Concepts ---
  const existing = new Map(model.concepts.map(concept => [concept.id, concept]));
  const conceptAt = new Map(model.concepts.map(concept => [concept.iri ?? root + 'concept/' + concept.id, concept]));
  // An id stays with its IRI, then a file can name it, then it comes from the local name.
  function assign(iris, kind, known) {
    const used = new Set();
    const result = new Map();
    const steps = [iri => known(uri(iri))?.id, iri => givenId(iri, kind), iri => idFrom(iri, kind)];
    for (const step of steps) {
      for (const iri of iris) {
        const id = !result.has(iri) && step(iri);
        if (id && (step === steps[2] || !used.has(id))) result.set(iri, claim(id, used));
      }
    }
    return result;
  }
  const conceptIds = assign(classes, 'concept', iri => conceptAt.get(iri));
  const propertiesOf = new Map(classes.map(iri => [iri, []]));
  let attached = 0;
  for (const iri of datatypeProperties) {
    const domains = classesIn(iri, rdfs + 'domain');
    attached += Math.max(domains.length, 1);
    if (attached > limits.properties) invalid(`The file declares more than ${limits.properties} properties.`);
    const property = { iri, ...texts(iri, iri), column: objects(iri, sage + 'column')[0], shared: domains.length > 1 };
    if (!domains.length) wait('property', { ...property, id: idFrom(iri, 'other') }, 'domain_missing');
    for (const domain of domains) {
      if (propertiesOf.has(domain)) propertiesOf.get(domain).push(property);
      else wait('property', { ...property, id: idFrom(iri, 'other') }, 'domain_unknown', { detail: domain });
    }
  }

  const concepts = new Map();
  // What a relationship can point at: the concept in the resulting model, or null while there is none.
  const ends = new Map(conceptAt);
  for (const iri of classes) {
    const id = conceptIds.get(iri);
    const previous = existing.get(id);
    const item = { id, iri, ...texts(iri, iri) };
    // A concept that waits for its mapping keeps an earlier version, if the model has one.
    ends.set(iri, previous ?? null);
    if (previous?.origin === 'human') {
      skipped.push({ kind: 'concept', id, iri, label: item.label, reason: 'human' });
      continue;
    }
    const mapping = own(mappings.concepts, id, iri) ?? {};
    const table = mapping.source ?? objects(iri, sage + 'mappedTo')[0];
    const source = table && tableOf(table);
    const propertyAt = new Map(previous?.properties?.map(property => [property.iri ?? root + 'concept/' + id + '/property/' + property.id, property]));
    const found = propertiesOf.get(iri);
    const propertyIds = assign(found.map(property => property.iri), 'other', value => propertyAt.get(value));
    const properties = ordered(iri, 'properties', found.map(({ iri: at, shared, ...property }) => {
      const propertyId = propertyIds.get(at);
      return { ...property, id: propertyId, iri: at, shared, column: own(mapping.properties, propertyId, at) ?? property.column };
    }), property => property.id);
    const waitAll = (reason, extra) => {
      wait('concept', item, reason, extra);
      for (const property of properties) wait('property', property, 'concept_pending', { concept: id });
    };

    if (!validIri(uri(iri))) { waitAll('iri_invalid'); continue; }
    if (!table) { waitAll('mapping_missing'); continue; }
    if (!source) { waitAll('table_unknown', { detail: valueOf(table) }); continue; }
    const columnsOf = terms => terms.map(term => columnOf(source, term));
    const annotated = objects(iri, sage + 'keyColumn');
    const keyProperties = objects(iri, owl + 'hasKey').slice(0, 1).flatMap(list)
      .map(term => properties.find(property => property.iri === term.value)?.column);
    const keyTerms = mapping.key ?? (annotated.length ? annotated : keyProperties.length && keyProperties.every(Boolean) ? keyProperties : null);
    // Without a key in the mapping, the one that another concept uses for the table applies, then its identifier column.
    const identifiers = source.columns.filter(column => column.role === 'identifier').map(column => column.name);
    const key = keyTerms ? unique(columnsOf(keyTerms))
      : (previous?.source === source.id ? previous : model.concepts.find(concept => concept.source === source.id))?.key
        ?? identifiers.filter((column, _, all) => all.length === 1 || column === source.table + '_id');
    if (key.includes(undefined)) {
      waitAll('column_unknown', { source: source.id, detail: keyTerms.map(valueOf).join(', ') });
      continue;
    }
    if (!key.length) { waitAll('key_missing', { source: source.id }); continue; }
    const labelTerm = mapping.labelColumn ?? objects(iri, sage + 'labelColumn')[0];
    const labelColumn = labelTerm && columnOf(source, labelTerm);
    if (labelTerm && !labelColumn) { waitAll('column_unknown', { source: source.id, detail: valueOf(labelTerm) }); continue; }

    const mapped = properties.flatMap(({ shared, column: term, ...property }) => {
      const column = term && columnOf(source, term);
      if (column && validIri(uri(property.iri))) {
        const generated = root + 'concept/' + id + '/property/' + property.id;
        // One IRI cannot name the properties of several concepts, so a shared one gets generated IRIs.
        return [defined({ ...property, column, iri: shared || uri(property.iri) === generated ? undefined : uri(property.iri) })];
      }
      wait('property', property, column ? 'iri_invalid' : term ? 'column_unknown' : 'mapping_missing',
        { concept: id, source: source.id, ...(term && !column ? { detail: valueOf(term) } : {}) });
      // An earlier import may have mapped it. That version stays.
      const kept = previous?.origin === 'import' && previous.properties?.find(old => old.id === property.id);
      return kept && columnNames.get(source.id).has(kept.column) ? [kept] : [];
    });
    const { iri: _, ...described } = item;
    const concept = defined({ ...described, iri: uri(iri) === root + 'concept/' + id ? undefined : uri(iri), source: source.id,
      key: ordered(iri, 'key', key), labelColumn, properties: mapped.length ? mapped : undefined, origin: 'import' });
    concepts.set(id, concept);
    ends.set(iri, concept);
  }

  // --- Relationships ---
  const relationshipAt = new Map((model.relationships ?? []).map(item => [item.iri ?? root + 'relationship/' + item.id, item]));
  const relationshipIds = assign(objectProperties, 'other', iri => relationshipAt.get(iri));
  const conceptBy = new Map([...ends.values()].filter(Boolean).map(concept => [concept.id, concept]));
  const waiting = new Set(conceptIds.values());
  const relationships = new Map();
  if (objectProperties.length > limits.properties) invalid(`The file declares more than ${limits.properties} properties.`);
  for (const iri of objectProperties) {
    const id = relationshipIds.get(iri);
    const item = { id, iri, ...texts(iri, iri) };
    const previous = model.relationships?.find(relationship => relationship.id === id);
    if (previous?.origin === 'human') {
      skipped.push({ kind: 'relationship', id, iri, label: item.label, reason: 'human' });
      continue;
    }
    const mapping = own(mappings.relationships, id, iri) ?? {};
    const end = (side, predicate) => {
      const wanted = mapping[side] !== undefined ? [mapping[side]] : classesIn(iri, rdfs + predicate);
      if (wanted.length !== 1) return { reason: predicate + (wanted.length ? '_ambiguous' : '_missing') };
      const [value] = wanted;
      const concept = ends.get(value) ?? conceptBy.get(value);
      const pendingId = conceptIds.get(value) ?? (waiting.has(value) ? value : undefined);
      return concept ? { concept } : { id: pendingId, reason: pendingId ? 'concept_pending' : 'concept_unknown', detail: pendingId ? undefined : value };
    };
    const from = end('from', 'domain');
    const to = end('to', 'range');
    const extra = { from: from.concept?.id ?? from.id, to: to.concept?.id ?? to.id };
    const blocked = [from, to].find(side => side.reason && side.reason !== 'concept_pending') ?? [from, to].find(side => side.reason);
    if (blocked) { wait('relationship', item, blocked.reason, { ...extra, detail: blocked.detail }); continue; }
    if (!validIri(uri(iri))) { wait('relationship', item, 'iri_invalid', extra); continue; }
    const pairs = mapping.join ?? objects(iri, sage + 'join').map(node => ({ from: objects(node, sage + 'fromColumn')[0],
      to: objects(node, sage + 'toColumn')[0] }));
    if (!pairs.length || pairs.some(pair => !pair.from || !pair.to)) { wait('relationship', item, 'mapping_missing', extra); continue; }
    const join = ordered(iri, 'join', pairs.map(pair => ({ from: columnOf(tables.get(from.concept.source), pair.from),
      to: columnOf(tables.get(to.concept.source), pair.to) })), pair => pair.from + '/' + pair.to);
    if (join.some(pair => !pair.from || !pair.to)) {
      wait('relationship', item, 'column_unknown', { ...extra, detail: pairs.map(pair => valueOf(pair.from) + ' = ' + valueOf(pair.to)).join(', ') });
      continue;
    }
    const declared = literals(iri, sage + 'cardinality').map(({ value }) => value).find(value => cardinalities.includes(value));
    // OWL leaves the cardinality open unless a property is functional, and many-to-many warns SQL writers of fan-out.
    const cardinality = mapping.cardinality ?? declared ?? (isA(iri, 'InverseFunctionalProperty') ? 'one' : 'many') + '-to-'
      + (isA(iri, 'FunctionalProperty') ? 'one' : 'many');
    relationships.set(id, defined({ ...item, iri: uri(iri) === root + 'relationship/' + id ? undefined : uri(iri),
      from: from.concept.id, to: to.concept.id, cardinality, join, origin: 'import' }));
  }

  // --- Merge ---
  const counts = { concepts: concepts.size, properties: [...concepts.values()].reduce((sum, { properties = [] }) => sum + properties.length, 0),
    relationships: relationships.size, pending: pending.length, skipped: skipped.length };
  if (!concepts.size && !relationships.size) return { model: null, counts, pending, skipped, removed: [] };
  const merge = (items = [], imported) => {
    const ids = new Set(items.map(item => item.id));
    return [...items.map(item => imported.get(item.id) ?? item), ...[...imported.values()].filter(item => !ids.has(item.id))];
  };
  const merged = { ...model, concepts: merge(model.concepts, concepts),
    ...(relationships.size || model.relationships ? { relationships: merge(model.relationships, relationships) } : {}) };
  // A concept that moved to another table can break older joins. Those people wrote stay and fail the check below.
  const errors = checkSemanticModel(merged);
  const result = errors.length && merged.relationships
    ? { ...merged, relationships: dropDangling(merged, item => item.origin !== 'human').relationships } : merged;
  const remaining = new Set(result.relationships?.map(item => item.id));
  const removed = (merged.relationships ?? []).filter(item => !remaining.has(item.id)).map(({ id }) => ({ kind: 'relationship', id }));
  const problems = checkSemanticModel(result);
  if (problems.length) throw Object.assign(new SageError('SEMANTIC_MODEL_INVALID'), { details: problems.slice(0, 50) });
  // Approval writes the graph, so an IRI that collides with a generated one has to surface here.
  try { modelToQuads(result, { baseIri: baseIri ?? 'https://sage.invalid/ontology/' }); } catch (error) { invalid(error.code ?? error.message); }
  return { model: result, counts, pending, skipped, removed };
}
