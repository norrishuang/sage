// SAGE semantic model: structural validation plus the cross references JSON Schema cannot express.
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { ruleErrors, ruleFits } from './rule-check.mjs';
import { evaluationErrors } from './evaluation-check.mjs';

const ajv = new Ajv2020({ allErrors: true, strictRequired: false, strictTypes: false });
addFormats(ajv);
const schema = JSON.parse(readFileSync(new URL('./model.schema.json', import.meta.url), 'utf8'));
const validateShape = ajv.compile(schema);

const sqlStart = /^\s*(?:select|with)\b/i;
// Matches "db"."table" and db.table references in FROM and JOIN clauses.
const tableReference = /\b(?:from|join)\s+("?)([a-z_][a-z0-9_]*)\1\s*\.\s*("?)([a-z_][a-z0-9_]*)\3/gi;

export class SemanticModelError extends Error {
  constructor(errors) {
    super('Invalid semantic model: ' + errors.slice(0, 5).join('; ') + (errors.length > 5 ? '; …' : ''));
    this.errors = errors;
  }
}

// Content a person stands behind: edited or confirmed in the Workbench, or imported as an ontology. Scans keep it.
export const confirmed = item => item?.origin === 'human' || item?.origin === 'import';

function indexById(items = [], kind, errors) {
  const index = new Map();
  for (const item of items) {
    if (index.has(item.id)) errors.push(`duplicate ${kind} id ${item.id}`);
    index.set(item.id, item);
  }
  return index;
}

export function checkSemanticModel(model) {
  if (!validateShape(model)) {
    return validateShape.errors.map(error => `${error.instancePath || '/'} ${error.message}`);
  }
  const errors = [];
  const scopes = indexById(model.scopes, 'scope', errors);
  const sources = indexById(model.sources, 'source', errors);
  const concepts = indexById(model.concepts, 'concept', errors);
  indexById(model.relationships, 'relationship', errors);
  const metrics = indexById(model.metrics, 'metric', errors);
  indexById(model.verifiedQueries, 'verified query', errors);
  indexById(model.documents, 'document', errors);
  indexById(model.rules, 'rule', errors);
  indexById(model.evaluations, 'evaluation', errors);

  const columnsOf = new Map([...sources].map(([id, source]) => [id, new Set(source.columns.map(column => column.name))]));
  const tables = new Map();
  for (const source of model.sources) {
    if (columnsOf.get(source.id).size !== source.columns.length) errors.push(`source ${source.id} repeats a column`);
    const table = source.database + '.' + source.table;
    if (tables.has(table)) errors.push(`sources ${tables.get(table)} and ${source.id} both bind ${table}`);
    tables.set(table, source.id);
    for (const [scope, column] of Object.entries(source.rowScopes ?? {})) {
      if (!scopes.has(scope)) errors.push(`source ${source.id} binds unknown scope ${scope}`);
      if (!columnsOf.get(source.id).has(column)) errors.push(`source ${source.id} scope ${scope} uses missing column ${column}`);
    }
  }
  const requireColumns = (owner, sourceId, columns) => {
    const available = columnsOf.get(sourceId);
    if (!available) return errors.push(`${owner} references unknown source ${sourceId}`);
    for (const column of columns) if (!available.has(column)) errors.push(`${owner} references missing column ${sourceId}.${column}`);
  };

  for (const concept of model.concepts) {
    requireColumns(`concept ${concept.id}`, concept.source,
      [...concept.key, ...(concept.labelColumn ? [concept.labelColumn] : []), ...(concept.properties ?? []).map(p => p.column)]);
    const properties = new Set();
    for (const property of concept.properties ?? []) {
      if (properties.has(property.id)) errors.push(`concept ${concept.id} repeats property ${property.id}`);
      properties.add(property.id);
    }
  }
  for (const relationship of model.relationships ?? []) {
    const from = concepts.get(relationship.from);
    const to = concepts.get(relationship.to);
    if (!from) errors.push(`relationship ${relationship.id} starts at unknown concept ${relationship.from}`);
    if (!to) errors.push(`relationship ${relationship.id} ends at unknown concept ${relationship.to}`);
    if (from) requireColumns(`relationship ${relationship.id}`, from.source, relationship.join.map(pair => pair.from));
    if (to) requireColumns(`relationship ${relationship.id}`, to.source, relationship.join.map(pair => pair.to));
  }
  for (const metric of model.metrics ?? []) {
    requireColumns(`metric ${metric.id}`, metric.source, metric.dimensions ?? []);
  }
  for (const query of model.verifiedQueries ?? []) {
    for (const source of query.sources) if (!sources.has(source)) errors.push(`verified query ${query.id} references unknown source ${source}`);
    for (const metric of query.metrics ?? []) if (!metrics.has(metric)) errors.push(`verified query ${query.id} references unknown metric ${metric}`);
    if (!sqlStart.test(query.sql) || /;\s*\S/.test(query.sql)) errors.push(`verified query ${query.id} must be one SELECT statement`);
    const declared = new Set(query.sources.map(id => sources.get(id)).filter(Boolean).map(s => s.database + '.' + s.table));
    for (const match of query.sql.matchAll(tableReference)) {
      const table = (match[2] + '.' + match[4]).toLowerCase();
      if (!declared.has(table)) errors.push(`verified query ${query.id} reads undeclared table ${table}`);
    }
  }
  for (const document of model.documents ?? []) {
    for (const concept of document.concepts ?? []) if (!concepts.has(concept)) errors.push(`document ${document.id} references unknown concept ${concept}`);
    const sections = new Set();
    for (const section of document.sections ?? []) {
      if (sections.has(section.id)) errors.push(`document ${document.id} repeats section ${section.id}`);
      sections.add(section.id);
    }
  }
  errors.push(...ruleErrors(model));
  errors.push(...evaluationErrors(model));
  const iris = new Map();
  for (const item of [model.domain, ...model.concepts, ...model.relationships ?? [], ...model.concepts.flatMap(concept =>
    (concept.properties ?? []).map(({ id, iri }) => ({ id: concept.id + '.' + id, iri })))].filter(entry => entry.iri)) {
    if (iris.has(item.iri)) errors.push(`${iris.get(item.iri)} and ${item.id} share IRI ${item.iri}`);
    iris.set(item.iri, item.id);
  }
  return errors;
}

// Drops the elements that removable accepts and whose tables, columns, metrics or concepts the model no longer has.
// Properties, documents and their concepts are trimmed the same way. Works on a shape-valid model.
export function dropDangling(model, removable = () => true) {
  const columns = new Map(model.sources.map(source => [source.id, new Set(source.columns.map(column => column.name))]));
  const has = (source, names) => columns.has(source) && names.every(name => columns.get(source).has(name));
  const keep = (items, valid) => items?.filter(item => !removable(item) || valid(item));
  const concepts = keep(model.concepts, concept => has(concept.source, [...concept.key, ...(concept.labelColumn ? [concept.labelColumn] : [])]))
    .map(concept => concept.properties && removable(concept)
      ? { ...concept, properties: concept.properties.filter(property => has(concept.source, [property.column])) } : concept);
  const sourceOf = new Map(concepts.map(concept => [concept.id, concept.source]));
  const metrics = keep(model.metrics, metric => has(metric.source, metric.dimensions ?? []));
  const metricIds = new Set(metrics?.map(metric => metric.id));
  const parts = { concepts, metrics,
    relationships: keep(model.relationships, ({ from, to, join }) => has(sourceOf.get(from), join.map(pair => pair.from))
      && has(sourceOf.get(to), join.map(pair => pair.to))),
    verifiedQueries: keep(model.verifiedQueries, query => query.sources.every(id => columns.has(id))
      && (query.metrics ?? []).every(id => metricIds.has(id))),
    rules: keep(model.rules, rule => ruleFits(rule, has)),
    documents: model.documents?.map(document => document.concepts
      ? { ...document, concepts: document.concepts.filter(id => sourceOf.has(id)) } : document) };
  return { ...model, ...Object.fromEntries(Object.entries(parts).filter(([, value]) => value !== undefined)) };
}

export function validateSemanticModel(model) {
  const errors = checkSemanticModel(model);
  if (errors.length) throw new SemanticModelError(errors);
  return model;
}

export function loadSemanticModel(url) {
  return validateSemanticModel(JSON.parse(readFileSync(url, 'utf8')));
}

// Replaces the database of every source, for example to place the demo model in a namespaced Glue database.
export function withDatabase(model, database) {
  const rename = new Map(model.sources.map(source => [source.database, database]));
  const sql = text => text.replace(tableReference, (match, q1, db, q2, table) =>
    rename.has(db) ? match.replace(new RegExp(q1 + db + q1 + '(\\s*\\.)'), q1 + database + q1 + '$1') : match);
  return validateSemanticModel({
    ...model,
    sources: model.sources.map(source => ({ ...source, database })),
    verifiedQueries: model.verifiedQueries?.map(query => ({ ...query, sql: sql(query.sql) }))
  });
}
