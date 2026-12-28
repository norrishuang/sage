import { DataFactory, Parser, Store } from 'n3';
import { fail } from '../errors.mjs';

const rr = 'http://www.w3.org/ns/r2rml#';
const type = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const xsd = 'http://www.w3.org/2001/XMLSchema#';
const sc = 'https://example.org/ontology/replenishment#';
const inventoryClass = sc + 'T8InventorySnapshot';
const inventoryNamespace = 'https://example.org/data/t8-inventory/';
const fields = [
  ['plant', 't8Plant', 'plant_id', 'string'],
  ['snapshotId', 't8SnapshotId', 'snapshot_id', 'string'],
  ['snapshotAt', 't8SnapshotAt', 'snapshot_at_utc', 'dateTime'],
  ['component', 't8Component', 'component_id', 'string'],
  ['stock', 't8Stock', 'stock_units', 'integer'],
  ['receipts', 't8ScheduledReceipt', 'scheduled_receipt_units', 'integer'],
  ['demand', 't8Demand', 'demand_units', 'integer']
];
const { literal } = DataFactory;
export const inventoryColumns = ['inventory_snapshot_id', ...fields.map(([, , column]) => column)].sort();

// Generated Turtle is for example setup through T5. Execution always uses the approved artifacts.
export function inventoryExample(database, table) {
  const mapping = [
    '@prefix rr: <' + rr + '> .',
    '<urn:sage:t8:inventory-map> a rr:TriplesMap ;',
    '  rr:logicalTable [ rr:tableName "' + database + '.' + table + '" ] ;',
    '  rr:subjectMap [ rr:template "' + inventoryNamespace + '{inventory_snapshot_id}" ; rr:class <' + inventoryClass + '> ] ;',
    ...fields.map(([, predicate, column, datatype], i) => '  rr:predicateObjectMap [ rr:predicate <' + sc + predicate
      + '> ; rr:objectMap [ rr:column "' + column + '" ; rr:datatype <' + xsd + datatype + '> ] ]'
      + (i === fields.length - 1 ? ' .' : ' ;'))
  ].join('\n');
  const ontology = [
    '@prefix owl: <http://www.w3.org/2002/07/owl#> .',
    '@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .',
    '<' + inventoryClass + '> a owl:Class .',
    ...fields.map(([, predicate, , datatype]) => '<' + sc + predicate
      + '> a owl:DatatypeProperty ; rdfs:domain <' + inventoryClass + '> ; rdfs:range <' + xsd + datatype + '> .')
  ].join('\n');
  return { mapping, ontology, columns: inventoryColumns };
}

export function checkInventoryMapping(mapping, source, qualification) {
  let graph;
  try {
    graph = new Store(new Parser({ format: 'Turtle' }).parse(mapping));
  } catch {
    fail('INVALID_MAPPING_BINDING');
  }
  const roots = graph.getQuads(null, rr + 'logicalTable', null, null);
  const name = ({ object }) => graph.getObjects(object, rr + 'tableName', null)[0]?.value;
  const selected = roots.find(quad => name(quad) === source.database + '.' + source.table);
  if (roots.length !== 2 || !selected || !roots.some(quad => quad !== selected
    && name(quad) === qualification.database + '.' + qualification.table)) fail('INVALID_MAPPING_BINDING');

  // Reject additional producers of the inventory facts or unpinned transformations.
  const pending = [selected.subject];
  const inventory = new Store();
  const visited = new Set();
  while (pending.length) {
    const node = pending.pop();
    if (visited.has(node.id)) continue;
    visited.add(node.id);
    for (const quad of graph.getQuads(node, null, null, null)) {
      inventory.addQuad(quad);
      if (['logicalTable', 'subjectMap', 'predicateObjectMap', 'objectMap'].some(part => quad.predicate.value === rr + part)) {
        pending.push(quad.object);
      }
    }
  }
  function take(subject, predicate, object = null) {
    const found = inventory.getQuads(subject, predicate, object, null);
    if (found.length !== 1) fail('INVALID_MAPPING_BINDING');
    inventory.removeQuad(found[0]);
    return found[0].object;
  }
  const { subject } = selected;
  if (inventory.countQuads(subject, type, rr + 'TriplesMap', null)) take(subject, type, rr + 'TriplesMap');
  take(take(subject, rr + 'logicalTable'), rr + 'tableName', literal(name(selected)));
  const subjectMap = take(subject, rr + 'subjectMap');
  take(subjectMap, rr + 'template', literal(inventoryNamespace + '{inventory_snapshot_id}'));
  take(subjectMap, rr + 'class', inventoryClass);
  for (const [, predicate, column, datatype] of fields) {
    const property = inventory.getQuads(null, rr + 'predicate', sc + predicate, null)[0]?.subject;
    if (!property) fail('INVALID_MAPPING_BINDING');
    take(subject, rr + 'predicateObjectMap', property);
    take(property, rr + 'predicate', sc + predicate);
    const objectMap = take(property, rr + 'objectMap');
    take(objectMap, rr + 'column', literal(column));
    take(objectMap, rr + 'datatype', xsd + datatype);
  }
  if (inventory.size) fail('INVALID_MAPPING_BINDING');
}

export function inventoryQuery({ plant, snapshotId, dataAsOf }) {
  return [
    'SELECT ?row ?' + fields.map(([name]) => name).join(' ?') + ' WHERE {',
    '  ?row a <' + inventoryClass + '> ;',
    ...fields.map(([name, predicate], i) => '    <' + sc + predicate + '> ?' + name
      + (i === fields.length - 1 ? ' .' : ' ;')),
    '  FILTER(?plant = ' + JSON.stringify(plant) + ' && ?snapshotId = ' + JSON.stringify(snapshotId)
      + ' && ?snapshotAt = ' + JSON.stringify(dataAsOf.replace(/(?:\.000)?Z$/, '')) + '^^<' + xsd + 'dateTime>)',
    '} LIMIT 251'
  ].join('\n');
}

const integerDatatypes = new Set(['integer', 'int', 'long', 'nonNegativeInteger'].map(name => xsd + name));
function number(term) {
  const value = Number(term?.value);
  if (term?.type !== 'literal' || !integerDatatypes.has(term.datatype) || !/^\d{1,16}$/.test(term.value)
    || !Number.isSafeInteger(value)) fail('TOOL_UNAVAILABLE');
  return value;
}

function text(term, datatype = xsd + 'string') {
  if (term?.type !== 'literal' || (term.datatype ?? xsd + 'string') !== datatype
    || term['xml:lang'] || typeof term.value !== 'string') fail('TOOL_UNAVAILABLE');
  return term.value;
}

export function inventorySqlBindings(rows) {
  return { results: { bindings: rows.map(row => {
    const id = row.inventory_snapshot_id;
    if (typeof id !== 'string' || !id.length) fail('TOOL_UNAVAILABLE');
    // Match Ontop 5.5's R2RML template encoding so published row IRIs keep their digest.
    const iriId = id.replace(/[\x20-\x7E]/g, char => /[A-Za-z0-9._~-]/.test(char)
      ? char : '%' + char.charCodeAt(0).toString(16).toUpperCase());
    return {
      row: { type: 'uri', value: inventoryNamespace + iriId },
      ...Object.fromEntries(fields.map(([name, , column, datatype]) => [name,
        { type: 'literal', datatype: xsd + datatype, value: row[column] }]))
    };
  }) } };
}

export function inventoryRows(result, { plant, snapshotId, dataAsOf }, availableBasis) {
  const rows = result?.results?.bindings;
  if (!Array.isArray(rows) || rows.length > 250
    || !['stock', 'stock-and-scheduled-receipts'].includes(availableBasis)) fail('TOOL_UNAVAILABLE');
  const components = new Set();
  const rowIds = new Set();
  return rows.map(row => {
    const component = text(row.component);
    const snapshotAt = text(row.snapshotAt, xsd + 'dateTime');
    const rowId = row.row?.value;
    // Athena exposes this UTC column as a timestamp without time zone.
    const utcTimestamp = snapshotAt.replace(' ', 'T');
    const normalizedTime = /(?:Z|[+-]\d\d:\d\d)$/.test(utcTimestamp) ? utcTimestamp : utcTimestamp + 'Z';
    if (row.row?.type !== 'uri' || typeof rowId !== 'string' || !rowId.startsWith(inventoryNamespace)
      || rowId.length <= inventoryNamespace.length || rowIds.has(rowId) || !/^[A-Z0-9-]{1,40}$/.test(component)
      || components.has(component) || text(row.plant) !== plant || text(row.snapshotId) !== snapshotId
      || !/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d{1,3}0{0,6})?(?:Z|[+-]\d\d:\d\d)?$/.test(snapshotAt)
      || Date.parse(normalizedTime) !== Date.parse(dataAsOf)) fail('TOOL_UNAVAILABLE');
    rowIds.add(rowId);
    components.add(component);
    const stockUnits = number(row.stock);
    const receipts = number(row.receipts);
    const availableUnits = stockUnits + (availableBasis === 'stock' ? 0 : receipts);
    const demandUnits = number(row.demand);
    if (!Number.isSafeInteger(availableUnits)) fail('TOOL_UNAVAILABLE');
    const shortageUnits = Math.max(demandUnits - availableUnits, 0);
    return { plant, component, rowId, stockUnits, availableUnits, demandUnits, shortageUnits,
      shortageComponents: Number(shortageUnits > 0) };
  }).sort((a, b) => a.component.localeCompare(b.component));
}

const measures = ['stockUnits', 'availableUnits', 'demandUnits', 'shortageUnits', 'shortageComponents'];
export function reconcile(plant, summary, cubeRows, ontopRows) {
  if (!ontopRows.length || summary.length !== 1 || cubeRows.length !== ontopRows.length) fail('RECONCILIATION_FAILED');
  const indexed = new Map(cubeRows.map(row => [row.component, row]));
  const totals = { plant, ...Object.fromEntries(measures.map(measure => [measure, 0])) };
  for (const row of ontopRows) {
    const cube = indexed.get(row.component);
    if (!cube || cube.plant !== plant || measures.some(measure => cube[measure] !== row[measure])) {
      fail('RECONCILIATION_FAILED');
    }
    for (const measure of measures) totals[measure] += row[measure];
  }
  if (summary[0].plant !== plant || measures.some(measure => !Number.isSafeInteger(totals[measure])
    || summary[0][measure] !== totals[measure])) fail('RECONCILIATION_FAILED');
  return totals;
}
