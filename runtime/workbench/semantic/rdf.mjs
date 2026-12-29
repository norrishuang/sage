// SAGE semantic model <-> RDF. Terms are documented in vocabulary.ttl.
//
// RDF has no array order, so each resource with array fields carries sage:listOrder, a JSON object that maps the
// model field to its ordered values or child ids. The triples are authoritative: listOrder only orders them, keeps
// repeated values and tells an empty array from an absent one. Values it does not list follow in sorted order.
//
// Round trip normalisation: object keys come back in the order built below (equal under deepStrictEqual, not under
// JSON.stringify), and an explicit iri equal to the generated IRI is dropped as redundant.
import { DataFactory, Store, Writer } from 'n3';
import { fail } from '../errors.mjs';
import { validateSemanticModel } from './model.mjs';

const { namedNode, literal, quad } = DataFactory;
const prefixes = {
  owl: 'http://www.w3.org/2002/07/owl#',
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  rdfs: 'http://www.w3.org/2000/01/rdf-schema#',
  sage: 'urn:sage:vocab#',
  skos: 'http://www.w3.org/2004/02/skos/core#',
  xsd: 'http://www.w3.org/2001/XMLSchema#'
};
const term = name => {
  const [prefix, local] = name.split(':');
  return namedNode(prefixes[prefix] + local);
};
const sage = name => term('sage:' + name);
const type = term('rdf:type');
const domainOf = term('rdfs:domain');
const rangeOf = term('rdfs:range');
const xsd = name => prefixes.xsd + name;
const invalidGraph = () => fail('SEMANTIC_GRAPH_INVALID');

const string = {
  write: value => literal(value),
  read: object => object.termType === 'Literal' ? object.value : invalidGraph()
};
// Human-readable text. The tag is derived from the text, so reading ignores it.
const text = { ...string, write: value => /\p{Script=Han}/u.test(value) ? literal(value, 'zh') : literal(value) };
const scalar = {
  write(value) {
    if (typeof value === 'string') return literal(value);
    const datatype = typeof value === 'boolean' ? 'boolean' : Number.isSafeInteger(value) ? 'integer' : 'double';
    return literal(String(value), term('xsd:' + datatype));
  },
  read(object) {
    const value = string.read(object);
    const datatype = object.datatype.value;
    if (datatype === xsd('boolean')) return ['true', '1'].includes(value) || (['false', '0'].includes(value) ? false : invalidGraph());
    if (![xsd('integer'), xsd('decimal'), xsd('double')].includes(datatype)) return value;
    const number = Number(value);
    return value.trim() && Number.isFinite(number) ? number : invalidGraph();
  }
};

// Sorts object keys so equal values always serialize to the same text.
const canonical = value => Array.isArray(value) ? value.map(canonical) : value !== null && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort(byCodeUnit).map(key => [key, canonical(value[key])])) : value;
const jsonType = prefixes.rdf + 'JSON';
// Legacy filters are SQL text; structured filters are rdf:JSON literals.
const filter = {
  write: value => typeof value === 'string' ? literal(value) : literal(JSON.stringify(canonical(value)), namedNode(jsonType)),
  read(object) {
    const value = string.read(object);
    if (object.datatype?.value !== jsonType) return value;
    try { return JSON.parse(value); } catch { return invalidGraph(); }
  },
  order: canonical
};

const description = ['description', term('rdfs:comment'), text];
const label = ['label', term('rdfs:label'), text];
const origin = ['origin', sage('origin'), string];
const unit = ['unit', sage('unit'), text];
const synonyms = ['synonyms', term('skos:altLabel'), text];
const own = (name, codec = string) => [name, sage(name), codec];

// Fields stored as literals on the element itself, shared by both directions. References are handled explicitly.
const shapes = {
  domain: { fields: [['name', term('rdfs:label'), text], description], lists: [['aliases', term('skos:altLabel'), text]] },
  scope: { types: [sage('Scope')], fields: [label, description] },
  source: { types: [sage('Table')],
    fields: [own('kind'), own('catalogId'), own('database'), own('table'), description, own('grain', text), origin] },
  column: { types: [sage('Column')], fields: [['type', sage('dataType'), string], description, own('role'),
    own('partitionKey', scalar), unit, own('sensitivity'), origin],
    lists: [synonyms, ['sampleValues', sage('sampleValue'), scalar]] },
  concept: { types: [term('owl:Class')], fields: [label, description, origin], lists: [synonyms] },
  property: { types: [term('owl:DatatypeProperty')], fields: [label, description], lists: [synonyms] },
  relationship: { types: [term('owl:ObjectProperty')], fields: [label, description, own('cardinality'), origin],
    lists: [synonyms] },
  metric: { types: [sage('Metric')], fields: [label, description, own('expression'), own('defaultTimeGrain'), unit, origin],
    lists: [synonyms, ['filters', sage('filter'), filter], ['timeGrains', sage('timeGrain'), string]] },
  query: { types: [sage('VerifiedQuery')], fields: [own('question', text), description, own('sql'), origin] },
  document: { types: [sage('Document')], fields: [own('kind'), ['title', term('rdfs:label'), text], own('version'), own('uri')] },
  section: { types: [sage('DocumentSection')], fields: [['title', term('rdfs:label'), text], own('summary', text)] }
};

const byCodeUnit = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function domainIri({ baseIri, domainId }) {
  let base;
  try { base = new URL(baseIri); } catch { fail('ONTOLOGY_BASE_INVALID'); }
  if (typeof baseIri !== 'string' || base.protocol !== 'https:' || base.href !== baseIri || !/^[^?#]*[/#]$/.test(baseIri)
    || /[<>"{}|\\^`\s]/.test(baseIri) || base.username || base.password) fail('ONTOLOGY_BASE_INVALID');
  if (typeof domainId !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(domainId)) fail('DOMAIN_ID_INVALID');
  return baseIri + domainId + '/';
}

// Path segments come from ids that the model schema restricts to IRI-safe characters.
function iris(root) {
  const under = kind => id => root + kind + '/' + id;
  const table = under('table');
  const concept = under('concept');
  const relationship = under('relationship');
  const document = under('document');
  return {
    scope: under('scope'), table, concept, relationship, document, metric: under('metric'), query: under('query'),
    column: (source, name) => table(source) + '/column/' + name,
    property: (id, name) => concept(id) + '/property/' + name,
    join: (id, pair) => relationship(id) + '/join/' + pair,
    section: (id, section) => document(id) + '/section/' + section
  };
}

const joinId = pair => pair.from + '/' + pair.to;

export function modelToQuads(model, { baseIri }) {
  validateSemanticModel(model);
  const root = domainIri({ baseIri, domainId: model.domain.id });
  const iri = iris(root);
  const quads = new Map();
  const claimed = new Set();
  const add = (subject, predicate, object) => {
    if (object.termType === 'Literal' && !object.value.isWellFormed()) fail('SEMANTIC_TEXT_INVALID');
    quads.set(JSON.stringify([subject.value, predicate.value, object.termType, object.value,
      object.language ?? '', object.datatype?.value ?? '']), quad(subject, predicate, object));
  };
  // references: { modelField: [predicate or null when the child links back, values, value -> IRI] }
  function element(subjectIri, id, item, { types, fields, lists = [] }, references = {}) {
    if (claimed.has(subjectIri)) fail('SEMANTIC_IRI_CONFLICT');
    claimed.add(subjectIri);
    const subject = namedNode(subjectIri);
    for (const name of types) add(subject, type, name);
    add(subject, sage('id'), literal(id));
    for (const [field, predicate, codec] of fields) {
      if (item[field] !== undefined) add(subject, predicate, codec.write(item[field]));
    }
    const order = {};
    for (const [field, predicate, codec] of lists) {
      if (!item[field]) continue;
      order[field] = codec.order ? item[field].map(codec.order) : item[field];
      for (const value of item[field]) add(subject, predicate, codec.write(value));
    }
    for (const [field, [predicate, values, target]] of Object.entries(references)) {
      if (!values) continue;
      order[field] = values;
      if (predicate) for (const value of values) add(subject, predicate, namedNode(target(value)));
    }
    if (Object.keys(order).length) add(subject, sage('listOrder'), literal(JSON.stringify(order)));
    return subject;
  }
  const ids = items => items?.map(item => item.id);

  const domain = element(model.domain.iri ?? root, model.domain.id, model.domain,
    { ...shapes.domain, types: [sage('Domain')] }, Object.fromEntries(
      ['scopes', 'sources', 'concepts', 'relationships', 'metrics', 'verifiedQueries', 'documents']
        .map(field => [field, [null, ids(model[field])]])));
  add(domain, sage('schemaVersion'), literal(model.schemaVersion));
  const member = (...args) => {
    const subject = element(...args);
    add(subject, sage('inDomain'), domain);
    return subject;
  };

  for (const scope of model.scopes ?? []) member(iri.scope(scope.id), scope.id, scope, shapes.scope);
  for (const source of model.sources) {
    const column = name => iri.column(source.id, name);
    member(iri.table(source.id), source.id, source, shapes.source, {
      columns: [sage('column'), source.columns.map(({ name }) => name), column],
      rowScopes: [null, source.rowScopes && Object.keys(source.rowScopes).sort(byCodeUnit)]
    });
    for (const item of source.columns) element(column(item.name), item.name, item, shapes.column);
    for (const [scope, name] of Object.entries(source.rowScopes ?? {})) {
      add(namedNode(column(name)), sage('rowScope'), namedNode(iri.scope(scope)));
    }
  }

  const concepts = new Map(model.concepts.map(concept => [concept.id, concept]));
  const conceptIri = id => concepts.get(id).iri ?? iri.concept(id);
  for (const concept of model.concepts) {
    const column = name => iri.column(concept.source, name);
    const subject = member(conceptIri(concept.id), concept.id, concept, shapes.concept, {
      key: [sage('keyColumn'), concept.key, column], properties: [null, ids(concept.properties)]
    });
    add(subject, sage('mappedTo'), namedNode(iri.table(concept.source)));
    if (concept.labelColumn) add(subject, sage('labelColumn'), namedNode(column(concept.labelColumn)));
    for (const item of concept.properties ?? []) {
      const property = element(item.iri ?? iri.property(concept.id, item.id), item.id, item, shapes.property);
      add(property, domainOf, subject);
      add(property, sage('column'), namedNode(column(item.column)));
    }
  }
  for (const item of model.relationships ?? []) {
    const pairs = new Map(item.join.map(pair => [joinId(pair), pair]));
    const relationship = member(item.iri ?? iri.relationship(item.id), item.id, item, shapes.relationship, {
      join: [sage('join'), item.join.map(joinId), id => iri.join(item.id, id)]
    });
    add(relationship, domainOf, namedNode(conceptIri(item.from)));
    add(relationship, rangeOf, namedNode(conceptIri(item.to)));
    for (const [id, pair] of pairs) {
      const join = element(iri.join(item.id, id), id, pair, { types: [sage('Join')], fields: [] });
      add(join, sage('fromColumn'), namedNode(iri.column(concepts.get(item.from).source, pair.from)));
      add(join, sage('toColumn'), namedNode(iri.column(concepts.get(item.to).source, pair.to)));
    }
  }
  for (const metric of model.metrics ?? []) {
    const column = name => namedNode(iri.column(metric.source, name));
    const subject = member(iri.metric(metric.id), metric.id, metric, shapes.metric, { dimensions: [null, metric.dimensions] });
    add(subject, sage('usesTable'), namedNode(iri.table(metric.source)));
    // A dimension on another concept's table is kept as written, because the column alone does not name the concept.
    for (const name of metric.dimensions ?? []) {
      add(subject, ...name.includes('.') ? [sage('joinedDimension'), literal(name)] : [sage('dimension'), column(name)]);
    }
    if (metric.measure) add(subject, sage('aggregate'), literal(metric.measure.agg));
    if (metric.measure?.column) add(subject, sage('measureColumn'), column(metric.measure.column));
    if (metric.timeDimension) add(subject, sage('timeDimension'), column(metric.timeDimension));
  }
  for (const query of model.verifiedQueries ?? []) {
    member(iri.query(query.id), query.id, query, shapes.query, {
      sources: [sage('usesTable'), query.sources, iri.table], metrics: [sage('usesMetric'), query.metrics, iri.metric]
    });
  }
  for (const document of model.documents ?? []) {
    member(iri.document(document.id), document.id, document, shapes.document, {
      concepts: [sage('about'), document.concepts, conceptIri],
      sections: [sage('section'), ids(document.sections), id => iri.section(document.id, id)]
    });
    for (const section of document.sections ?? []) {
      element(iri.section(document.id, section.id), section.id, section, shapes.section);
    }
  }
  return [...quads].sort(([a], [b]) => byCodeUnit(a, b)).map(([, value]) => value);
}

export function modelToTurtle(model, { baseIri }) {
  const writer = new Writer({ prefixes });
  writer.addQuads(modelToQuads(model, { baseIri }));
  let turtle;
  // Without an output stream the writer completes synchronously.
  writer.end((error, result) => { if (error) throw error; turtle = result; });
  return turtle;
}

const defined = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

export function quadsToModel(quads, { baseIri, domainId }) {
  const root = domainIri({ baseIri, domainId });
  const store = new Store(quads);
  const objects = (subject, predicate) => store.getObjects(subject, predicate, null);
  function optional(subject, predicate) {
    const values = objects(subject, predicate);
    return values.length > 1 ? invalidGraph() : values[0];
  }
  const one = (subject, predicate) => optional(subject, predicate) ?? invalidGraph();
  const idOf = subject => string.read(one(subject, sage('id')));

  function orderOf(subject) {
    const value = optional(subject, sage('listOrder'));
    if (!value) return {};
    let order;
    try { order = JSON.parse(string.read(value)); } catch { invalidGraph(); }
    if (!order || typeof order !== 'object' || !Object.values(order).every(Array.isArray)) invalidGraph();
    return order;
  }
  function arrange(order, field, values, keyOf = value => value) {
    const listed = Object.hasOwn(order, field) ? order[field] : undefined;
    if (!values.length && !listed) return undefined;
    const byKey = new Map(values.map(value => [JSON.stringify(keyOf(value)), value]));
    const known = (listed ?? []).map(key => JSON.stringify(key)).filter(key => byKey.has(key));
    const seen = new Set(known);
    return [...known, ...[...byKey.keys()].filter(key => !seen.has(key)).sort(byCodeUnit)].map(key => byKey.get(key));
  }
  function literals(subject, { fields, lists = [] }, order) {
    return Object.fromEntries([
      ...fields.map(([field, predicate, codec]) => {
        const value = optional(subject, predicate);
        return [field, value && codec.read(value)];
      }),
      ...lists.map(([field, predicate, codec]) => [field, arrange(order, field, objects(subject, predicate).map(codec.read))])
    ]);
  }
  // Maps resource IRI -> id for one kind of element, so references resolve only to elements that exist.
  function index(subjects) {
    const ids = new Map(subjects.map(subject => [subject.value, idOf(subject)]));
    return new Set(ids.values()).size === ids.size ? ids : invalidGraph();
  }
  const resolve = (ids, node) => ids.get(node.termType === 'NamedNode' ? node.value : undefined) ?? invalidGraph();
  const optionalRef = (ids, node) => node && resolve(ids, node);
  const resolveAll = (ids, subject, predicate) => objects(subject, predicate).map(node => resolve(ids, node));

  const domains = store.getSubjects(type, sage('Domain'), null).filter(subject => idOf(subject) === domainId);
  if (domains.length !== 1) invalidGraph();
  const [domain] = domains;
  const domainOrder = orderOf(domain);
  const members = new Set(store.getSubjects(sage('inDomain'), domain, null).map(({ value }) => value));
  const membersOf = ({ types }) => index(store.getSubjects(type, types[0], null).filter(({ value }) => members.has(value)));
  const elements = (field, ids, build) => arrange(domainOrder, field, [...ids].map(([value, id]) => {
    const subject = namedNode(value);
    return defined({ id, ...build(subject, id, orderOf(subject)) });
  }), item => item.id);
  const explicitIri = (value, generated) => value === generated ? undefined : value;

  const iri = iris(root);
  const scopes = membersOf(shapes.scope);
  const tables = membersOf(shapes.source);
  const concepts = membersOf(shapes.concept);
  const metrics = membersOf(shapes.metric);
  const columns = new Map([...tables.keys()].map(table => [table, index(objects(namedNode(table), sage('column')))]));
  const tableOf = new Map([...concepts.keys()].map(concept => {
    const { value } = one(namedNode(concept), sage('mappedTo'));
    return [concept, columns.has(value) ? value : invalidGraph()];
  }));

  return validateSemanticModel(defined({
    schemaVersion: string.read(one(domain, sage('schemaVersion'))),
    domain: defined({ id: domainId, ...literals(domain, shapes.domain, domainOrder), iri: explicitIri(domain.value, root) }),
    scopes: elements('scopes', scopes, (subject, id, order) => literals(subject, shapes.scope, order)),
    sources: elements('sources', tables, (subject, id, order) => {
      const names = columns.get(subject.value);
      const bindings = [...names].flatMap(([column, name]) =>
        resolveAll(scopes, namedNode(column), sage('rowScope')).map(scope => [scope, name]));
      if (new Set(bindings.map(([scope]) => scope)).size !== bindings.length) invalidGraph();
      const rowScopes = arrange(order, 'rowScopes', bindings, ([scope]) => scope);
      return {
        ...literals(subject, shapes.source, order),
        rowScopes: rowScopes && Object.fromEntries(rowScopes),
        columns: arrange(order, 'columns', [...names].map(([value, name]) => {
          const column = namedNode(value);
          return defined({ name, ...literals(column, shapes.column, orderOf(column)) });
        }), item => item.name)
      };
    }),
    concepts: elements('concepts', concepts, (subject, id, order) => {
      const table = tableOf.get(subject.value);
      const names = columns.get(table);
      const properties = index(store.getSubjects(domainOf, subject, null)
        .filter(property => store.countQuads(property, type, shapes.property.types[0], null)));
      return {
        ...literals(subject, shapes.concept, order),
        iri: explicitIri(subject.value, iri.concept(id)),
        source: tables.get(table),
        key: arrange(order, 'key', resolveAll(names, subject, sage('keyColumn'))),
        labelColumn: optionalRef(names, optional(subject, sage('labelColumn'))),
        properties: arrange(order, 'properties', [...properties].map(([value, name]) => {
          const property = namedNode(value);
          return defined({ id: name, ...literals(property, shapes.property, orderOf(property)),
            iri: explicitIri(value, iri.property(id, name)), column: resolve(names, one(property, sage('column'))) });
        }), item => item.id)
      };
    }),
    relationships: elements('relationships', membersOf(shapes.relationship), (subject, id, order) => {
      const from = one(subject, domainOf);
      const to = one(subject, rangeOf);
      return {
        ...literals(subject, shapes.relationship, order),
        iri: explicitIri(subject.value, iri.relationship(id)),
        from: resolve(concepts, from),
        to: resolve(concepts, to),
        join: arrange(order, 'join', objects(subject, sage('join')).map(join => ({
          from: resolve(columns.get(tableOf.get(from.value)), one(join, sage('fromColumn'))),
          to: resolve(columns.get(tableOf.get(to.value)), one(join, sage('toColumn')))
        })), joinId)
      };
    }),
    metrics: elements('metrics', metrics, (subject, id, order) => {
      const table = one(subject, sage('usesTable'));
      const names = columns.get(table.value);
      const joined = objects(subject, sage('joinedDimension')).map(string.read);
      if (!joined.every(name => name.includes('.'))) invalidGraph();
      const aggregate = optional(subject, sage('aggregate'));
      const measureColumn = optionalRef(names, optional(subject, sage('measureColumn')));
      if (measureColumn && !aggregate) invalidGraph();
      return {
        ...literals(subject, shapes.metric, order),
        source: resolve(tables, table),
        measure: aggregate && defined({ agg: string.read(aggregate), column: measureColumn }),
        dimensions: arrange(order, 'dimensions', [...resolveAll(names, subject, sage('dimension')), ...joined]),
        timeDimension: optionalRef(names, optional(subject, sage('timeDimension')))
      };
    }),
    verifiedQueries: elements('verifiedQueries', membersOf(shapes.query), (subject, id, order) => ({
      ...literals(subject, shapes.query, order),
      sources: arrange(order, 'sources', resolveAll(tables, subject, sage('usesTable'))),
      metrics: arrange(order, 'metrics', resolveAll(metrics, subject, sage('usesMetric')))
    })),
    documents: elements('documents', membersOf(shapes.document), (subject, id, order) => ({
      ...literals(subject, shapes.document, order),
      concepts: arrange(order, 'concepts', resolveAll(concepts, subject, sage('about'))),
      sections: arrange(order, 'sections', [...index(objects(subject, sage('section')))].map(([value, sectionId]) => {
        const section = namedNode(value);
        return defined({ id: sectionId, ...literals(section, shapes.section, {}) });
      }), item => item.id)
    }))
  }));
}
