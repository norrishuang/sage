import { fail } from './t4-aws.mjs';
import { configDigest, ontopVersion } from './t8-prepare-ontop.mjs';
import { sha256 } from './t6-sample.mjs';

const ns = 'https://example.org/sage/t9/supply/';
const stringType = 'http://www.w3.org/2001/XMLSchema#string';
const identifier = /^[A-Z0-9-]{1,64}$/;
const sqlIdentifier = /^[a-z_][a-z0-9_]{0,127}$/;
export const supplyOperation = 'supply-detail';
export const supplyColumns = ['plant_id', 'snapshot_id', 'snapshot_at_utc', 'record_kind', 'record_id',
  'component_id', 'product_id', 'product_name', 'supplier_id', 'supplier_name', 'valid_from', 'valid_to',
  'quote_version', 'unit_price_cny'];

export const supplyOwl = Buffer.from(
  '<?xml version="1.0"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" '
  + 'xmlns:owl="http://www.w3.org/2002/07/owl#"><owl:Ontology rdf:about="' + ns + '"/>'
  + '<owl:Class rdf:about="' + ns + 'Record"/>'
  + supplyColumns.map(column => '<owl:DatatypeProperty rdf:about="' + ns + column + '"/>').join('')
  + '</rdf:RDF>'
);

export function supplyMapping({ database, table }) {
  if (!sqlIdentifier.test(database) || !sqlIdentifier.test(table)) fail('TOOL_UNAVAILABLE');
  return [
    '@prefix rr: <http://www.w3.org/ns/r2rml#> .',
    '<urn:sage:t9:supply-map> a rr:TriplesMap ;',
    '  rr:logicalTable [ rr:tableName "' + database + '.' + table + '" ] ;',
    '  rr:subjectMap [ rr:template "' + ns + '{plant_id}/{record_kind}/{record_id}" ; rr:class <' + ns + 'Record> ] ;',
    ...supplyColumns.map(column => '  rr:predicateObjectMap [ rr:predicate <' + ns + column
      + '> ; rr:objectMap [ rr:column "' + column + '" ; rr:datatype <' + stringType + '> ] ]')
      .map((line, index) => line + (index === supplyColumns.length - 1 ? ' .' : ' ;'))
  ].join('\n');
}

export function supplyQuery({ plant, snapshotId, dataAsOf }) {
  const fields = supplyColumns.map(column => '<' + ns + column + '> ?' + column);
  return [
    'SELECT ?row ?' + supplyColumns.join(' ?') + ' WHERE {',
    '?row a <' + ns + 'Record> ; ' + fields.slice(0, 6).join(' ; ') + ' .',
    ...fields.slice(6).map(field => 'OPTIONAL { ?row ' + field + ' }'),
    'FILTER(?plant_id = ' + JSON.stringify(plant) + ' && ?snapshot_id = ' + JSON.stringify(snapshotId)
      + ' && ?snapshot_at_utc = ' + JSON.stringify(dataAsOf) + ')',
    '} LIMIT 251'
  ].join('\n');
}

function string(term) {
  if (term?.type !== 'literal' || (term.datatype ?? stringType) !== stringType || term['xml:lang']
    || typeof term.value !== 'string' || term.value.length > 128 || /[\u0000-\u001f]/.test(term.value)) fail('TOOL_UNAVAILABLE');
  return term.value;
}

function date(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().startsWith(value);
}

const version = /^[A-Za-z0-9_.-]{1,64}$/;
const recordFields = {
  bom: ['product_id', 'product_name'],
  qualification: ['supplier_id', 'supplier_name', 'valid_from', 'valid_to'],
  quote: ['supplier_id', 'valid_from', 'valid_to', 'quote_version', 'unit_price_cny']
};

export function supplySqlBindings(rows) {
  return { results: { bindings: rows.map(row => ({
    row: { type: 'uri', value: ns + row.plant_id + '/' + row.record_kind + '/' + row.record_id },
    ...Object.fromEntries(supplyColumns.filter(column => row[column] !== undefined)
      .map(column => [column, { type: 'literal', value: row[column] }]))
  })) } };
}

export function supplyRows(result, { plant, snapshotId, dataAsOf }) {
  const rows = result?.results?.bindings;
  if (!Array.isArray(rows) || rows.length > 250) fail('TOOL_UNAVAILABLE');
  const ids = new Set();
  return rows.map(binding => {
    const row = Object.fromEntries(supplyColumns.map(key => [key, binding[key] === undefined ? '' : string(binding[key])]));
    const { record_kind: kind, record_id: id, component_id: component, product_id: product,
      supplier_id: supplier, valid_from: validFrom, valid_to: validTo, quote_version: quoteVersion,
      unit_price_cny: price } = row;
    const required = Object.hasOwn(recordFields, kind) && recordFields[kind];
    const rowId = ns + plant + '/' + kind + '/' + id;
    if (!required || !identifier.test(id) || !identifier.test(component) || binding.row?.type !== 'uri'
      || binding.row.value !== rowId || ids.has(rowId)
      || row.plant_id !== plant || row.snapshot_id !== snapshotId || row.snapshot_at_utc !== dataAsOf
      || supplyColumns.slice(6).some(key => !(kind === 'quote' && key === 'supplier_name')
        && required.includes(key) !== Boolean(row[key]))
      || (kind === 'bom' ? !identifier.test(product) : !identifier.test(supplier)
        || !date(validFrom) || !date(validTo) || validFrom > validTo)
      || (kind === 'quote' && (!version.test(quoteVersion) || !/^\d{1,10}(?:\.\d{1,2})?$/.test(price)))) {
      fail('TOOL_UNAVAILABLE');
    }
    ids.add(rowId);
    return row;
  }).sort((a, b) => a.record_kind.localeCompare(b.record_kind) || a.record_id.localeCompare(b.record_id));
}

export function supplyRuntime(source, scope, sop) {
  const mappingTurtle = supplyMapping(source);
  const queryScope = { plant: scope.plants[0], snapshotId: scope.snapshotId, dataAsOf: scope.dataAsOf };
  const config = {
    engineVersion: ontopVersion, operation: supplyOperation, ...queryScope,
    database: source.database, table: source.table, sourceId: source.id, bindingSha256: source.sha256,
    owlSha256: sha256(supplyOwl), mappingSha256: sha256(mappingTurtle), querySha256: sha256(supplyQuery(queryScope)),
    sop: { id: sop.id, revision: String(sop.revision), sha256: sop.sha256 }
  };
  return { config, revision: configDigest(config), owlBytes: supplyOwl, mappingTurtle };
}
