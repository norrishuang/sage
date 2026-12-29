import assert from 'node:assert/strict';
import test from 'node:test';
import { Parser, Store } from 'n3';
import { loadRegistry } from '../release/registry.mjs';
import { induceModel } from './induce.mjs';
import { checkSemanticModel, loadSemanticModel } from './model.mjs';
import { importOntology } from './ontology-import.mjs';
import { modelToTurtle } from './rdf.mjs';
import { configureSemantic, overlayHuman } from './service.mjs';

const baseIri = 'https://data.example.com/ontology/';
const demo = () => structuredClone(loadSemanticModel(new URL('../../../fixtures/demo/replenishment/semantic-model.json', import.meta.url)));
const column = (name, type = 'string', role) => ({ name, type, ...(role ? { role } : {}) });
const shop = () => ({
  schemaVersion: 'sage.semantic/v1', domain: { id: 'shop', name: '电商' },
  sources: [
    { id: 'orders', kind: 'glue-table', database: 'mart', table: 'orders', origin: 'scan', columns: [column('order_id', 'string', 'identifier'),
      column('customer_id'), column('order_date', 'date'), column('amount', 'double')] },
    { id: 'customers', kind: 'glue-table', database: 'mart', table: 'customers', origin: 'scan',
      columns: [column('customer_id'), column('region'), column('full_name')] }
  ],
  concepts: [{ id: 'Orders', label: 'orders', source: 'orders', key: ['order_id'], origin: 'scan' }]
});
const prefixes = `@prefix : <https://example.org/shop#> .
@prefix owl: <http://www.w3.org/2002/07/owl#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> .
@prefix sage: <urn:sage:vocab#> .
`;
const sample = prefixes + `
<https://example.org/shop> a owl:Ontology .
:Order a owl:Class ; rdfs:label "Order"@en, "订单"@zh ; skos:altLabel "销售单"@zh, "purchase"@en ;
  rdfs:comment "One order"@en, "一次下单"@zh-CN ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty :placedBy ] .
:Customer a owl:Class ; rdfs:label "Customer"@en ; skos:prefLabel "客户" ; skos:definition "A buyer" .
:order_date a owl:DatatypeProperty ; rdfs:domain :Order ; rdfs:label "下单日期"@zh .
:amount a owl:DatatypeProperty ; rdfs:domain :Order .
:placedBy a owl:ObjectProperty, owl:FunctionalProperty ; rdfs:domain :Order ; rdfs:range :Customer ; rdfs:label "下单客户"@zh ; skos:altLabel "买家" .
`;
const annotated = sample + `
:Order sage:mappedTo "orders" .
:order_date sage:column "order_date" .
:amount sage:column "AMOUNT" .
:Customer sage:mappedTo "mart.customers" ; sage:keyColumn "customer_id" .
:placedBy sage:join [ sage:fromColumn "customer_id" ; sage:toColumn "customer_id" ] .
`;
const mappings = {
  concepts: { Order: { source: 'orders', key: ['order_id'], properties: { orderDate: 'order_date', 'https://example.org/shop#amount': 'amount' } },
    'https://example.org/shop#Customer': { source: 'customers', key: ['customer_id'], labelColumn: 'full_name' } },
  relationships: { placedBy: { join: [{ from: 'customer_id', to: 'customer_id' }] } }
};
const run = (text, extra = {}) => importOntology({ model: shop(), text, baseIri, ...extra });
const by = (items, id) => items.find(item => item.id === id);
const invalid = (code, detail) => error => error.code === code && error.details.some(item => detail.test(item));

test('annotated classes, properties and relationships become confirmed elements', () => {
  const { model, counts, pending, skipped, removed } = run(annotated);
  assert.deepEqual({ pending, skipped, removed }, { pending: [], skipped: [], removed: [] });
  assert.deepEqual(counts, { concepts: 2, properties: 2, relationships: 1, pending: 0, skipped: 0 });
  assert.deepEqual(by(model.concepts, 'Order'), { id: 'Order', label: '订单', description: '一次下单', synonyms: ['销售单', 'purchase'],
    iri: 'https://example.org/shop#Order', source: 'orders', key: ['order_id'], origin: 'import', properties: [
      { id: 'amount', label: 'amount', column: 'amount', iri: 'https://example.org/shop#amount' },
      { id: 'orderDate', label: '下单日期', column: 'order_date', iri: 'https://example.org/shop#order_date' }] });
  // Untagged text comes before English, wherever it is given.
  assert.deepEqual([by(model.concepts, 'Customer').label, by(model.concepts, 'Customer').description], ['客户', 'A buyer']);
  assert.deepEqual(model.relationships, [{ id: 'placedBy', label: '下单客户', synonyms: ['买家'], iri: 'https://example.org/shop#placedBy',
    from: 'Order', to: 'Customer', cardinality: 'many-to-one', join: [{ from: 'customer_id', to: 'customer_id' }], origin: 'import' }]);
  assert.ok(by(model.concepts, 'Orders'), 'scan elements stay');
  assert.deepEqual(checkSemanticModel(model), []);
});

test('request mappings replace annotations, by id or IRI', () => {
  const { model, pending } = run(sample, { mappings });
  assert.deepEqual(pending, []);
  assert.equal(by(model.concepts, 'Customer').labelColumn, 'full_name');
  const moved = run(annotated, { mappings: { concepts: { Order: { properties: { amount: 'order_id' } } } } });
  assert.deepEqual(by(moved.model.concepts, 'Order').properties.map(item => item.column), ['order_id', 'order_date']);
});

test('elements without a usable mapping are reported and not written', () => {
  const nothing = run(sample);
  assert.equal(nothing.model, null);
  assert.deepEqual(nothing.pending.map(({ kind, id, reason, concept }) => [kind, id, reason, concept]), [
    ['concept', 'Customer', 'mapping_missing', undefined], ['concept', 'Order', 'mapping_missing', undefined],
    ['property', 'amount', 'concept_pending', 'Order'], ['property', 'orderDate', 'concept_pending', 'Order'],
    ['relationship', 'placedBy', 'concept_pending', undefined]]);
  assert.deepEqual(nothing.pending[1], { kind: 'concept', id: 'Order', iri: 'https://example.org/shop#Order', label: '订单', reason: 'mapping_missing' });

  const partial = run(sample, { mappings: { concepts: { Order: { source: 'orders', properties: { amount: 'missing' } },
    Customer: { source: 'customers' } } } });
  assert.deepEqual(partial.pending.map(({ id, reason, detail }) => [id, reason, detail]),
    [['Customer', 'key_missing', undefined], ['amount', 'column_unknown', 'missing'], ['orderDate', 'mapping_missing', undefined],
      ['placedBy', 'concept_pending', undefined]]);
  assert.deepEqual(partial.counts, { concepts: 1, properties: 0, relationships: 0, pending: 4, skipped: 0 });

  const odd = run(annotated + `:free a owl:DatatypeProperty . :far a owl:DatatypeProperty ; rdfs:domain :Elsewhere .
    :any a owl:ObjectProperty ; rdfs:domain [ a owl:Class ; owl:unionOf (:Order :Customer) ] ; rdfs:range :Customer .
    :open a owl:ObjectProperty ; rdfs:domain :Order . :out a owl:ObjectProperty ; rdfs:domain :Order ; rdfs:range :Elsewhere .
    :Bad a owl:Class ; sage:mappedTo "nowhere" . :bare a owl:ObjectProperty ; rdfs:domain :Order ; rdfs:range :Customer .
    :wrong a owl:ObjectProperty ; rdfs:domain :Order ; rdfs:range :Customer ; sage:join [ sage:fromColumn "x" ; sage:toColumn "region" ] .`);
  assert.deepEqual(Object.fromEntries(odd.pending.map(({ id, reason }) => [id, reason])), { free: 'domain_missing', far: 'domain_unknown',
    any: 'domain_ambiguous', open: 'range_missing', out: 'concept_unknown', Bad: 'table_unknown', bare: 'mapping_missing', wrong: 'column_unknown' });
});

test('a property of several classes belongs to each of them, and hasKey names the key', () => {
  const { model, pending } = run(annotated + `:cid a owl:DatatypeProperty ; sage:column "customer_id" ; rdfs:domain [ owl:unionOf (:Order :Customer) ] .
    :Buyer a owl:Class ; sage:mappedTo "customers" ; owl:hasKey (:buyerName) . :buyerName a owl:DatatypeProperty ; rdfs:domain :Buyer ; sage:column "full_name" .`);
  assert.deepEqual(pending, []);
  for (const id of ['Order', 'Customer']) assert.deepEqual(by(by(model.concepts, id).properties, 'cid'), { id: 'cid', label: 'cid', column: 'customer_id' });
  assert.deepEqual(by(model.concepts, 'Buyer').key, ['full_name']);
});

test('ids are valid, unique and stable for any IRI', () => {
  const text = prefixes + `@prefix b: <https://other.example/> .
    b:Order a owl:Class ; sage:mappedTo "orders" . :Order a owl:Class ; sage:mappedTo "orders" .
    <https://example.org/shop#订单> a owl:Class ; sage:mappedTo "orders" . <https://example.org/shop#2nd-order> a owl:Class ; sage:mappedTo "orders" .
    <https://example.org/shop#SKUCode> a owl:DatatypeProperty ; rdfs:domain :Order ; sage:column "amount" .`;
  const first = run(text);
  const ids = model => Object.fromEntries(model.concepts.filter(item => item.iri).map(item => [item.iri, item.id]));
  assert.deepEqual(Object.values(ids(first.model)).filter(id => /^Order/.test(id)).sort(), ['Order', 'Order2']);
  assert.equal(ids(first.model)['https://example.org/shop#2nd-order'], 'C2ndOrder');
  assert.match(ids(first.model)['https://example.org/shop#%E8%AE%A2%E5%8D%95'], /^C[0-9a-f]{10}$/);
  assert.equal(first.model.concepts.find(item => item.properties).properties[0].id, 'skuCode');
  // Without the class that took the plain id, the other one still keeps its own.
  const again = run(text.replace('b:Order a owl:Class', 'b:Thing a owl:Class'), { model: first.model });
  assert.equal(ids(again.model)['https://example.org/shop#Order'], ids(first.model)['https://example.org/shop#Order']);
});

test('a second import replaces imported and scanned elements but not those people edited', () => {
  const first = run(annotated).model;
  const next = annotated.replace('"订单"@zh', '"销售订单"@zh').replace(':amount sage:column "AMOUNT" .', '');
  const second = run(next, { model: first });
  assert.equal(by(second.model.concepts, 'Order').label, '销售订单');
  assert.equal(second.model.concepts.length, first.concepts.length);
  // The property lost its mapping, so the earlier version stays and it is reported.
  assert.deepEqual(second.pending.map(item => item.id), ['amount']);
  assert.equal(by(by(second.model.concepts, 'Order').properties, 'amount').column, 'amount');

  const edited = structuredClone(first);
  Object.assign(by(edited.concepts, 'Order'), { label: '人工名称', origin: 'human' });
  edited.relationships[0].origin = 'human';
  const third = run(next, { model: edited });
  assert.deepEqual(by(third.model.concepts, 'Order'), by(edited.concepts, 'Order'));
  assert.deepEqual(third.skipped.map(({ kind, id, reason }) => [kind, id, reason]), [['concept', 'Order', 'human'], ['relationship', 'placedBy', 'human']]);

  const scanned = shop();
  scanned.concepts.push({ id: 'Order', label: 'x', source: 'orders', key: ['order_id'], origin: 'llm' });
  assert.equal(by(run(annotated, { model: scanned }).model.concepts, 'Order').origin, 'import');
});

test('a concept that moves to another table drops scanned joins that no longer fit', () => {
  const model = shop();
  model.concepts.push({ id: 'Customer', label: 'c', source: 'orders', key: ['order_id'], origin: 'scan' });
  model.relationships = [{ id: 'old', label: 'old', from: 'Orders', to: 'Customer', cardinality: 'many-to-one', join: [{ from: 'amount', to: 'amount' }], origin: 'scan' }];
  const result = run(annotated, { model });
  assert.deepEqual(result.removed, [{ kind: 'relationship', id: 'old' }]);
  assert.deepEqual(result.model.relationships.map(item => item.id), ['placedBy']);
  model.relationships[0].origin = 'human';
  assert.throws(() => run(annotated, { model }), invalid('SEMANTIC_MODEL_INVALID', /relationship old references missing column/));
});

test('unusable files and mappings are refused with an explanation', () => {
  const rdfxml = '<?xml version="1.0"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>';
  for (const [text, extra] of [[rdfxml, {}], [rdfxml.slice(21), {}], ['anything', { format: 'rdfxml' }]]) {
    assert.throws(() => run(text, extra), invalid('ONTOLOGY_FORMAT_UNSUPPORTED', /Turtle/));
  }
  assert.throws(() => run(':Order a'), invalid('ONTOLOGY_INVALID', /^Turtle: .*line 1/));
  assert.throws(() => run(prefixes + ':a rdfs:label "x" .'), invalid('ONTOLOGY_INVALID', /declares no owl:Class/));
  assert.throws(() => run(prefixes + ':a rdfs:label "\ud800" .'), invalid('ONTOLOGY_INVALID', /Unicode/));
  assert.throws(() => run(sample, { mappings: { concepts: { Order: { table: 'x' } } } }), invalid('ONTOLOGY_INVALID', /^\/mappings\/concepts\/Order/));
  assert.throws(() => run(prefixes + Array.from({ length: 2001 }, (_, i) => `:C${i} a owl:Class .`).join('\n')), invalid('ONTOLOGY_INVALID', /2000 classes/));
  for (const input of [{ text: '' }, { text: 1 }, { text: sample, format: 'n3' }]) assert.throws(() => run(input.text, input), { code: 'BAD_REQUEST' });
  // An IRI that SAGE generates for something else cannot name a class.
  assert.throws(() => run(prefixes + `<${baseIri}shop/table/orders> a owl:Class ; sage:mappedTo "orders" .`), invalid('ONTOLOGY_INVALID', /SEMANTIC_IRI_CONFLICT/));
  // A cyclic list ends.
  assert.equal(run(prefixes + ':p a owl:DatatypeProperty ; rdfs:domain [ owl:unionOf _:l ] . _:l <http://www.w3.org/1999/02/22-rdf-syntax-ns#rest> _:l .').pending[0].reason, 'domain_missing');
});

test('an export contains the imported IRIs and imports again without a loss', () => {
  const { model } = run(annotated);
  const turtle = modelToTurtle(model, { baseIri });
  const store = new Store(new Parser({ format: 'Turtle' }).parse(turtle));
  const type = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
  for (const [name, kind] of [['Order', 'Class'], ['Customer', 'Class'], ['amount', 'DatatypeProperty'], ['order_date', 'DatatypeProperty'], ['placedBy', 'ObjectProperty']]) {
    assert.equal(store.countQuads('https://example.org/shop#' + name, type, 'http://www.w3.org/2002/07/owl#' + kind, null), 1, name);
  }
  const bare = shop();
  const again = run(turtle, { model: bare });
  assert.deepEqual(again.pending, []);
  for (const id of ['Order', 'Customer']) assert.deepEqual(by(again.model.concepts, id), by(model.concepts, id));
  assert.deepEqual(again.model.relationships, model.relationships);

  // The demo has only generated IRIs, composite joins and human elements. Another Context resolves its tables by name.
  const source = demo();
  const target = { ...demo(), domain: { id: 'copy', name: 'copy' }, relationships: [], metrics: [], verifiedQueries: [], documents: [],
    concepts: [{ id: 'Placeholder', label: 'x', source: source.sources[0].id, key: [source.sources[0].columns[0].name], origin: 'scan' }] };
  const copy = importOntology({ model: target, text: modelToTurtle(source, { baseIri }), baseIri });
  assert.deepEqual(copy.pending, []);
  const plain = item => ({ ...item, iri: undefined, origin: undefined, properties: item.properties?.map(property => ({ ...property, iri: undefined })) });
  assert.deepEqual(copy.model.concepts.slice(1).map(plain).sort((a, b) => a.id < b.id ? -1 : 1), source.concepts.map(plain).sort((a, b) => a.id < b.id ? -1 : 1));
  assert.deepEqual(copy.model.relationships.map(plain).sort((a, b) => a.id < b.id ? -1 : 1), source.relationships.map(plain).sort((a, b) => a.id < b.id ? -1 : 1));
});

test('scans and induction keep imported elements, and lose only those whose columns are gone', async () => {
  const { model } = run(annotated);
  const fresh = { ...shop(), concepts: [...shop().concepts, { id: 'Order', label: 'scan', source: 'orders', key: ['customer_id'], origin: 'scan' }] };
  const merged = overlayHuman(fresh, model);
  for (const id of ['Order', 'Customer']) assert.deepEqual(by(merged.concepts, id), by(model.concepts, id));
  assert.deepEqual(merged.relationships, model.relationships);

  const narrow = structuredClone(fresh);
  narrow.sources[0].columns = narrow.sources[0].columns.filter(item => item.name !== 'amount');
  const trimmed = overlayHuman(narrow, model);
  assert.deepEqual(by(trimmed.concepts, 'Order').properties.map(item => item.id), ['orderDate']);
  assert.equal(trimmed.relationships.length, 1);
  narrow.sources = narrow.sources.slice(0, 1);
  const without = overlayHuman(narrow, model);
  assert.deepEqual(without.concepts.map(item => item.id).sort(), ['Order', 'Orders']);
  assert.equal(without.relationships, undefined);

  const requests = [];
  const chat = { model: 'fake', completeJson: async ({ user }) => {
    requests.push(JSON.parse(user));
    return { value: { concepts: [{ id: 'Order', label: '改' }], relationships: [{ ...model.relationships[0], label: '改' }] } };
  } };
  const induced = await induceModel({ draft: model, chat });
  assert.deepEqual(induced.model, model);
  assert.equal(by(requests[0].concepts, 'Order').locked, true);
  assert.doesNotMatch(JSON.stringify(requests[0]), /example\.org/);
});

test('the service stores the import as a draft, replays it and never writes an empty one', async () => {
  let state = { sequence: 0, version: 0, draft: null, review: null, approved: null, scans: [], history: [], operations: {} };
  const artifacts = new Map();
  const store = { load: async () => ({ state: structuredClone(state), etag: String(state.sequence) }),
    save: async (scope, etag, next) => { if (etag !== String(state.sequence)) return false; state = structuredClone(next); return true; },
    putArtifact: async (scope, kind, id, value) => { artifacts.set(kind + id, value); return value; },
    getArtifact: async (scope, kind, id) => artifacts.get(kind + id) ?? null };
  const semantic = configureSemantic({ SAGE_SEMANTIC_BASE_IRI: baseIri }, loadRegistry().catalog, { store });
  const actor = { issuer: 'idp', subject: 'editor' };
  const call = (action, payload, resourceId) => semantic.handle({ action, domainId: 'replenishment', actor, payload, resourceId });
  const importing = (operationId, expectedVersion, text, extra) => call('semantic.ontology.import', { operationId, expectedVersion, text, ...extra });
  const text = sample + ':Order sage:mappedTo "inventory-snapshot" ; sage:keyColumn "component_id" . :amount sage:column "available_units" .';

  await assert.rejects(importing('a', 0, text), { code: 'WORKFLOW_CONFLICT' });
  await call('semantic.draft', { operationId: 'draft', expectedVersion: 0, model: demo() });
  await assert.rejects(importing('a', 0, text), { code: 'REVISION_CONFLICT' });
  await assert.rejects(importing('a', '1', text), { code: 'BAD_REQUEST' });
  const none = await importing('none', 1, sample);
  assert.deepEqual([none.version, none.draft.via, none.counts.concepts, state.version], [1, 'edit', 0, 1]);

  const result = await importing('a', 1, text);
  assert.deepEqual([result.version, result.draft.via, result.counts.concepts, result.counts.properties], [2, 'import', 1, 1]);
  assert.deepEqual(result.pending.map(item => item.id), ['Customer', 'orderDate', 'placedBy']);
  assert.equal(result.report, undefined);
  assert.equal(state.history.at(-1).event, 'draft.import');
  assert.deepEqual(await importing('a', 1, text), result);
  assert.equal(state.version, 2);
  await assert.rejects(importing('a', 1, text + ' '), { code: 'OPERATION_CONFLICT' });
  await assert.rejects(importing('b', 1, text), { code: 'REVISION_CONFLICT' });

  const exported = await call('semantic.ontology.export', undefined, result.draft.revision);
  assert.match(exported.turtle, /<https:\/\/example\.org\/shop#Order>/);
  await assert.rejects(call('semantic.ontology.export', undefined, 'f'.repeat(64)), { code: 'NOT_FOUND' });

  // The draft goes through the normal review and becomes effective.
  await call('semantic.submit', { operationId: 's', expectedVersion: 2 });
  const approved = await semantic.handle({ action: 'semantic.review', domainId: 'replenishment', actor: { issuer: 'idp', subject: 'reviewer' },
    payload: { operationId: 'r', revision: result.draft.revision, decision: 'approve' } });
  assert.equal(approved.approved.revision, result.draft.revision);
});
