import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DataFactory, Parser, Store } from 'n3';
import { checkSemanticModel, loadSemanticModel } from './model.mjs';
import { modelToQuads, modelToTurtle, quadsToModel } from './rdf.mjs';

const { literal, namedNode, quad } = DataFactory;
const demo = loadSemanticModel(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url));
const baseIri = 'https://data.example.com/ontology/';
const root = baseIri + 'replenishment/';
const rdfType = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const rdfs = 'http://www.w3.org/2000/01/rdf-schema#';
const owl = 'http://www.w3.org/2002/07/owl#';
const sage = 'urn:sage:vocab#';
const parse = turtle => new Parser({ format: 'Turtle' }).parse(turtle);
const roundTrip = (model, base = baseIri) =>
  quadsToModel(parse(modelToTurtle(model, { baseIri: base })), { baseIri: base, domainId: model.domain.id });

// Exercises every optional field plus the values RDF would lose without care.
const full = {
  schemaVersion: 'sage.semantic/v1',
  domain: { id: 'full', name: 'Full', description: '', aliases: [], iri: 'https://example.org/domains/full' },
  scopes: [{ id: 'region', label: 'Region' }, { id: 'plant', label: '工厂' }],
  sources: [
    { id: 'z-orders', kind: 'glue-table', catalogId: '012345678901', database: 'db', table: 'orders', grain: 'One row',
      rowScopes: { region: 'area', plant: 'area' }, origin: 'scan', columns: [
        { name: 'z', type: 'string', role: 'identifier', partitionKey: true, sensitivity: 'restricted', origin: 'llm',
          synonyms: ['z', 'a', '中'], description: 'quote " \\ \n\r\t <x> 😀 \u0000',
          sampleValues: ['1', 1, true, 'true', false, -2.5, 1e21, 1e-7, 1, '', '中'] },
        { name: 'area', type: 'struct<a:int,b:array<string>>', partitionKey: false, unit: '', sampleValues: [], synonyms: [] }
      ] },
    { id: 'a-items', kind: 'glue-table', database: 'db', table: 'items', rowScopes: {}, columns: [{ name: 'z', type: 'string' },
      { name: 'w', type: 'struct<a:int, b:array<string>>' }, { name: 'n', type: 'int' }, { name: 'at', type: 'date' }] }
  ],
  concepts: [
    { id: 'Order', label: 'Order', source: 'z-orders', key: ['z', 'area'], iri: 'https://schema.org/Order', properties: [] },
    { id: 'Item', label: 'Item', source: 'a-items', key: ['z'], synonyms: [], origin: 'llm',
      properties: [{ id: 'z', label: 'Z', column: 'z', description: 'd', synonyms: ['y', 'x'] }] }
  ],
  relationships: [{ id: 'contains', label: 'contains', from: 'Order', to: 'Item', cardinality: 'many-to-many',
    join: [{ from: 'z', to: 'z' }, { from: 'area', to: 'w' }, { from: 'z', to: 'z' }] },
  { id: 'itemOrder', label: 'order', from: 'Item', to: 'Order', cardinality: 'many-to-one', join: [{ from: 'z', to: 'z' }] }],
  metrics: [{ id: 'total', label: 'Total', source: 'z-orders', expression: 'COUNT(*)', dimensions: [],
    filters: ["z <> 'x'", "area = 'a'", "z <> 'x'"] },
  { id: 'items', label: 'Items', source: 'a-items', measure: { agg: 'SUM', column: 'n' }, dimensions: ['Order.z', 'z', 'Order.area'],
    filters: [{ op: 'in', column: 'Order.z', values: ['a', '{"x":1}'] }, { column: 'n', op: 'between', values: [-1.5, 2] },
      { column: 'z', op: 'is_not_null' }, { column: 'n', op: 'between', values: [-1.5, 2] }],
    timeDimension: 'at', timeGrains: ['month', 'day'], defaultTimeGrain: 'day' },
  { id: 'rows', label: 'Rows', source: 'a-items', measure: { agg: 'COUNT' }, timeDimension: 'at' }],
  verifiedQueries: [{ id: 'q', question: '', sql: 'SELECT 1', sources: ['z-orders', 'a-items'], metrics: [] }],
  documents: [{ id: 'd', kind: 'glossary', title: 'D', concepts: ['Order', 'Item'],
    sections: [{ id: '2', title: 'two', summary: '' }, { id: '1.a', title: 'one' }] },
  { id: 'c', kind: 'policy', title: 'C', concepts: [], sections: [] }]
};

test('the demo model produces the expected classes', () => {
  const store = new Store(parse(modelToTurtle(demo, { baseIri })));
  const typed = (iri, type) => assert.equal(store.countQuads(iri, rdfType, type, null), 1, iri);
  typed(root, sage + 'Domain');
  typed(root + 'concept/InventoryPosition', owl + 'Class');
  typed(root + 'concept/InventoryPosition/property/plant', owl + 'DatatypeProperty');
  typed(root + 'relationship/usedInProduct', owl + 'ObjectProperty');
  typed(root + 'relationship/usedInProduct/join/plant_id/plant_id', sage + 'Join');
  typed(root + 'table/inventory-snapshot', sage + 'Table');
  typed(root + 'table/inventory-snapshot/column/plant_id', sage + 'Column');
  typed(root + 'metric/shortageUnits', sage + 'Metric');
  typed(root + 'query/plant-shortage-summary', sage + 'VerifiedQuery');
  typed(root + 'document/expedited-replenishment', sage + 'Document');
  typed(root + 'document/expedited-replenishment/section/4.2', sage + 'DocumentSection');
  const has = (subject, predicate, object) => assert.equal(store.countQuads(root + subject, predicate, root + object, null), 1);
  has('concept/InventoryPosition', sage + 'mappedTo', 'table/inventory-snapshot');
  has('relationship/quotedBy', rdfs + 'domain', 'concept/SupplierQualification');
  has('relationship/quotedBy', rdfs + 'range', 'concept/SupplierQuote');
  assert.equal(store.countQuads(root + 'concept/BomEntry', sage + 'origin', literal('human'), null), 1);
  assert.ok(store.getQuads().every(q => q.subject.termType === 'NamedNode' && q.object.termType !== 'BlankNode'));
});

test('every term used is declared with a label and comment in the vocabulary', () => {
  const vocabulary = new Store(parse(readFileSync(new URL('./vocabulary.ttl', import.meta.url), 'utf8')));
  const used = new Set([demo, full].flatMap(model => modelToQuads(model, { baseIri }))
    .flatMap(q => [q.predicate, q.object]).filter(t => t.termType === 'NamedNode' && t.value.startsWith(sage)).map(t => t.value));
  const declared = new Set(vocabulary.getSubjects(rdfs + 'comment').map(t => t.value));
  assert.deepEqual([...used].sort(), [...declared].sort());
  for (const term of used) assert.equal(vocabulary.countQuads(term, rdfs + 'label'), 1, term);
});

test('round trips are lossless through quads and Turtle', () => {
  assert.deepEqual(checkSemanticModel(full), []);
  for (const model of [demo, full]) {
    const direct = quadsToModel(modelToQuads(model, { baseIri }), { baseIri, domainId: model.domain.id });
    assert.deepEqual(direct, model);
    assert.deepEqual(checkSemanticModel(direct), []);
    assert.deepEqual(roundTrip(model), model);
    assert.deepEqual(roundTrip(model, 'https://data.example.com/ontology#'), model);
  }
});

test('output is deterministic and independent of object key order', () => {
  const reversed = value => Array.isArray(value) ? value.map(reversed)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reversed(v)])) : value;
  for (const model of [demo, full]) {
    const turtle = modelToTurtle(model, { baseIri });
    assert.equal(modelToTurtle(structuredClone(model), { baseIri }), turtle);
    assert.equal(modelToTurtle(reversed(model), { baseIri }), turtle);
    assert.equal(modelToTurtle(roundTrip(model), { baseIri }), turtle);
  }
  const subjects = modelToQuads(demo, { baseIri }).map(q => q.subject.value);
  assert.deepEqual(subjects, subjects.toSorted());
});

test('text with Chinese characters is tagged zh and other text is untagged', () => {
  const store = new Store(modelToQuads(full, { baseIri }));
  const labels = iri => store.getObjects(iri, rdfs + 'label').map(o => [o.value, o.language]);
  assert.deepEqual(labels(baseIri + 'full/scope/plant'), [['工厂', 'zh']]);
  assert.deepEqual(labels(baseIri + 'full/scope/region'), [['Region', '']]);
  assert.ok(store.getObjects(null, sage + 'sampleValue').every(o => !o.language));
});

test('a concept iri names the class and every reference to it', () => {
  const store = new Store(modelToQuads(full, { baseIri }));
  const iri = 'https://schema.org/Order';
  assert.equal(store.countQuads(iri, rdfType, owl + 'Class'), 1);
  assert.equal(store.countQuads(baseIri + 'full/relationship/contains', rdfs + 'domain', iri), 1);
  assert.equal(store.countQuads(baseIri + 'full/document/d', sage + 'about', iri), 1);
  assert.equal(store.countQuads(baseIri + 'full/concept/Order'), 0);
});

test('conflicting IRIs, bad text and bad bases are rejected', () => {
  const clash = structuredClone(full);
  clash.concepts[1].iri = clash.concepts[0].iri;
  // checkSemanticModel rejects explicit IRI clashes before RDF generation.
  assert.throws(() => modelToQuads(clash, { baseIri }), /share IRI/);
  const surrogate = structuredClone(full);
  surrogate.domain.name = 'x\ud800';
  assert.throws(() => modelToQuads(surrogate, { baseIri }), { code: 'SEMANTIC_TEXT_INVALID' });
  assert.throws(() => modelToQuads({ ...full, concepts: [] }, { baseIri }), /Invalid semantic model/);
  for (const bad of [undefined, 'x', 'http://a.example/', 'https://a.example/x', 'https://a.example/?q/', 'https://a.example/#a#',
    'https://u:p@a.example/', 'https://a.example/<x>/']) {
    assert.throws(() => modelToQuads(demo, { baseIri: bad }), { code: 'ONTOLOGY_BASE_INVALID' }, String(bad));
  }
});

test('edited graphs keep the triples authoritative and reject broken references', () => {
  const quads = modelToQuads(full, { baseIri });
  const options = { baseIri, domainId: 'full' };
  const item = namedNode(baseIri + 'full/concept/Item');
  const property = namedNode(baseIri + 'full/concept/Item/property/z');
  const altLabel = namedNode('http://www.w3.org/2004/02/skos/core#altLabel');
  const edited = quads.filter(q => !(q.subject.equals(property) && q.object.value === 'y'));
  edited.push(quad(property, altLabel, literal('new')));
  assert.deepEqual(quadsToModel(edited, options).concepts[1].properties[0].synonyms, ['x', 'new']);

  const invalid = { code: 'SEMANTIC_GRAPH_INVALID' };
  assert.throws(() => quadsToModel([], options), invalid);
  assert.throws(() => quadsToModel(quads, { ...options, domainId: 'other' }), invalid);
  assert.throws(() => quadsToModel([...quads, quad(item, namedNode(rdfs + 'label'), literal('Second'))], options), invalid);
  assert.throws(() => quadsToModel([...quads, quad(item, namedNode(sage + 'keyColumn'),
    namedNode(baseIri + 'full/table/z-orders/column/area'))], options), invalid);
  assert.throws(() => quadsToModel(quads.map(q => q.predicate.value === sage + 'listOrder'
    ? quad(q.subject, q.predicate, literal('{')) : q), options), invalid);
});
