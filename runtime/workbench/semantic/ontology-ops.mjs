// Typed edits of the ontology in a semantic model: concepts, their properties (concept attributes mapped to columns),
// relationships and synonyms. A change is a list of operations that applies completely or not at all. People make
// them in the Workbench, and a model can propose them, so every operation is checked as strictly as the model itself.
//
// Each operation is a JSON object with an "op" field and no other fields than those listed. Fields marked ? are
// optional; null clears an optional field. IDs follow the semantic model: concepts PascalCase, properties and
// relationships camelCase, columns snake_case names of the concept's table.
//   { op: "addConcept", concept: { id, label, description?, synonyms?, source, key: [column], labelColumn?,
//       properties?: [{ id, label, column, description?, synonyms? }] } }
//   { op: "updateConcept", id, label?, description?, synonyms?, key?, labelColumn? }            at least one change
//   { op: "deleteConcept", id, cascade? }       cascade: true also deletes its relationships; otherwise they block it
//   { op: "mergeConcepts", from, into }         from disappears: its label and synonyms become synonyms of into, its
//                                               relationships and references point at into, its properties move to
//                                               into where into's table has a compatible column
//   { op: "addRelationship", relationship: { id, label, description?, synonyms?, from, to, cardinality,
//       join: [{ from: column of from, to: column of to }] } }
//   { op: "updateRelationship", id, label?, description?, synonyms?, from?, to?, cardinality?, join? }
//   { op: "deleteRelationship", id }
//   { op: "mapProperty", concept, id, column, label?, description?, synonyms? }   adds the property (label required)
//                                               or maps an existing one to another column of a compatible type
//   { op: "unmapProperty", concept, id }
//   { op: "addSynonym" | "removeSynonym", target: { concept } | { concept, property } | { relationship }, synonym }
// cardinality is one-to-one, one-to-many, many-to-one or many-to-many. Every element an operation touches gets
// origin "human", so a later scan keeps it.
import { metricContext, parseReference, resolveReference } from './metric-definition.mjs';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { fail, SageError } from '../errors.mjs';
import { checkSemanticModel } from './model.mjs';
import { ruleOperations, ruleOperationSchemas } from './rule-ops.mjs';

const { $defs } = JSON.parse(readFileSync(new URL('./model.schema.json', import.meta.url), 'utf8'));
export const operationLimit = 100;

// --- Shapes ---
// The definitions come from the model schema and are copied, so each operation schema stands alone, for example in a
// prompt.
const def = name => structuredClone($defs[name]);
const closed = (properties, required = [], extra = {}) => ({ type: 'object', additionalProperties: false, properties, required, ...extra });
const nullable = schema => ({ anyOf: [schema, { type: 'null' }] });
const key = { type: 'array', minItems: 1, maxItems: 8, uniqueItems: true, items: def('identifier') };
const join = { type: 'array', minItems: 1, maxItems: 8, items: closed({ from: def('identifier'), to: def('identifier') }, ['from', 'to']) };
const cardinality = { enum: ['one-to-one', 'one-to-many', 'many-to-one', 'many-to-many'] };
const property = closed({ id: def('camelId'), label: def('text'), column: def('identifier'), description: def('longText'),
  synonyms: def('terms') }, ['id', 'label', 'column']);
const target = { oneOf: [closed({ concept: def('conceptId') }, ['concept']),
  closed({ concept: def('conceptId'), property: def('camelId') }, ['concept', 'property']),
  closed({ relationship: def('camelId') }, ['relationship'])] };
const synonym = { type: 'string', minLength: 1, maxLength: 100 };
const operation = (name, properties, required, extra) => closed({ op: { const: name }, ...properties }, ['op', ...required], extra);

export const operationSchemas = {
  addConcept: operation('addConcept', { concept: closed({ id: def('conceptId'), label: def('text'), description: def('longText'),
    synonyms: def('terms'), source: def('slug'), key, labelColumn: def('identifier'),
    properties: { type: 'array', maxItems: 256, items: property } }, ['id', 'label', 'source', 'key']) }, ['concept']),
  updateConcept: operation('updateConcept', { id: def('conceptId'), label: def('text'), description: nullable(def('longText')),
    synonyms: nullable(def('terms')), key, labelColumn: nullable(def('identifier')) }, ['id'], { minProperties: 3 }),
  deleteConcept: operation('deleteConcept', { id: def('conceptId'), cascade: { type: 'boolean' } }, ['id']),
  mergeConcepts: operation('mergeConcepts', { from: def('conceptId'), into: def('conceptId') }, ['from', 'into']),
  addRelationship: operation('addRelationship', { relationship: closed({ id: def('camelId'), label: def('text'),
    description: def('longText'), synonyms: def('terms'), from: def('conceptId'), to: def('conceptId'), cardinality, join },
  ['id', 'label', 'from', 'to', 'cardinality', 'join']) }, ['relationship']),
  updateRelationship: operation('updateRelationship', { id: def('camelId'), label: def('text'), description: nullable(def('longText')),
    synonyms: nullable(def('terms')), from: def('conceptId'), to: def('conceptId'), cardinality, join }, ['id'], { minProperties: 3 }),
  deleteRelationship: operation('deleteRelationship', { id: def('camelId') }, ['id']),
  mapProperty: operation('mapProperty', { concept: def('conceptId'), id: def('camelId'), column: def('identifier'), label: def('text'),
    description: nullable(def('longText')), synonyms: nullable(def('terms')) }, ['concept', 'id', 'column']),
  unmapProperty: operation('unmapProperty', { concept: def('conceptId'), id: def('camelId') }, ['concept', 'id']),
  addSynonym: operation('addSynonym', { target, synonym }, ['target', 'synonym']),
  removeSynonym: operation('removeSynonym', { target, synonym }, ['target', 'synonym']),
  ...ruleOperationSchemas
};
// The request body field "ops".
export const operationListSchema = { type: 'array', minItems: 1, maxItems: operationLimit,
  items: { oneOf: Object.values(operationSchemas) } };

const ajv = new Ajv2020({ strictRequired: false, strictTypes: false });
addFormats(ajv);
const validators = Object.fromEntries(Object.entries(operationSchemas).map(([name, schema]) => [name, ajv.compile(schema)]));

// --- References ---
// Elements outside the ontology that name a concept, a property ("Concept.property") or a relationship. When an
// operation deletes or merges what they name, rewrite gets renames: each old id with its new id, or null when it is
// gone. A required reference cannot lose its target, so the operation fails and names the element instead. Metrics
// and verified queries name tables, columns and metrics, which these operations never remove; a model field that
// names ontology elements adds an entry here.
const renamed = (ids, renames) => [...new Set(ids.map(id => renames.has(id) ? renames.get(id) : id).filter(Boolean))];
export const references = [
  { target: 'concept', owner: 'document',
    find: model => (model.documents ?? []).flatMap(document => (document.concepts ?? []).map(id => ({ owner: document.id, id }))),
    rewrite(model, renames) {
      for (const document of model.documents ?? []) {
        if (!document.concepts) continue;
        document.concepts = renamed(document.concepts, renames);
        if (!document.concepts.length) delete document.concepts;
      }
    } },
  // Metric dimensions and structured filters may name a column of another concept's table as "Concept.column". A
  // dimension that loses its concept is dropped; a filter cannot be, because dropping it would widen the metric.
  { target: 'concept', owner: 'metric dimension',
    find: model => (model.metrics ?? []).flatMap(metric => (metric.dimensions ?? []).map(parseReference).filter(Boolean)
      .map(({ concept }) => ({ owner: metric.id, id: concept }))),
    rewrite(model, renames) {
      for (const metric of model.metrics ?? []) {
        if (!metric.dimensions) continue;
        // A dimension whose concept is gone stays for unreachableDimensions, which drops it with a warning.
        metric.dimensions = [...new Set(metric.dimensions.map(item => renamedReference(item, renames) ?? item))];
      }
    } },
  { target: 'concept', owner: 'metric filter', required: true,
    find: model => (model.metrics ?? []).flatMap(metric => (metric.filters ?? []).map(filter => parseReference(filter?.column))
      .filter(Boolean).map(({ concept }) => ({ owner: metric.id, id: concept }))),
    rewrite(model, renames) {
      for (const metric of model.metrics ?? []) {
        for (const filter of metric.filters ?? []) {
          if (typeof filter?.column === 'string') filter.column = renamedReference(filter.column, renames) ?? filter.column;
        }
      }
    } }
];

// A deleted or changed relationship can leave a metric dimension on another concept without a single many-to-one
// path. The dimension is dropped with a warning; a structured filter in the same state fails validation instead.
function unreachableDimensions(model, warn) {
  const context = metricContext(model);
  for (const metric of model.metrics ?? []) {
    if (!metric.dimensions?.length) continue;
    const kept = metric.dimensions.filter(item => !parseReference(item)?.concept || !resolveReference(context, metric.source, item).error);
    if (kept.length === metric.dimensions.length) continue;
    warn(`指标 ${metric.id} 去掉了无法关联的维度 ${metric.dimensions.filter(item => !kept.includes(item)).join('、')}`);
    metric.dimensions = kept;
  }
}

function renamedReference(text, renames) {
  const parsed = parseReference(text);
  if (!parsed || !renames.has(parsed.concept)) return text;
  const into = renames.get(parsed.concept);
  return into ? into + '.' + parsed.column : null;
}

// --- Checks ---
class Problem extends Error {
  constructor(reasons) {
    super(reasons[0]);
    this.reasons = reasons;
  }
}
const reject = (...reasons) => { throw new Problem(reasons); };
const invalid = details => { throw Object.assign(new SageError('ONTOLOGY_OPS_INVALID'), { details: details.slice(0, 50) }); };
const has = (object, field) => Object.hasOwn(object, field);
const blank = value => typeof value === 'string' && !value.trim();

// Athena compares numbers of any width, and character types with each other. Other types must be the same.
function family(type) {
  const name = type.trim().toLowerCase();
  const base = name.replace(/\s*\(.*$/s, '');
  if (/^(tinyint|smallint|int|integer|bigint|decimal|numeric|double|float|real)$/.test(base)) return 'number';
  if (/^(string|varchar|char)$/.test(base)) return 'text';
  return name.replace(/\s+/g, '');
}
const compatible = (a, b) => family(a) === family(b);

function conceptOf(model, id) {
  return model.concepts.find(item => item.id === id) ?? reject(`concept ${id} does not exist`);
}
function relationshipOf(model, id) {
  return model.relationships?.find(item => item.id === id) ?? reject(`relationship ${id} does not exist`);
}
function columnOf(model, sourceId, name) {
  const source = model.sources.find(item => item.id === sourceId) ?? reject(`source ${sourceId} does not exist`);
  return source.columns.find(column => column.name === name) ?? reject(`column ${name} does not exist in source ${sourceId}`);
}
const touch = item => { item.origin = 'human'; };

// Writes the given fields; null and an empty synonym list remove a field.
function assign(item, op, fields) {
  for (const field of fields.filter(name => has(op, name))) {
    const value = op[field];
    if (blank(value) || (Array.isArray(value) && value.some(blank))) reject(`${field} must not be blank`);
    if (value === null || (field === 'synonyms' && !value.length)) delete item[field];
    else item[field] = structuredClone(value);
  }
}

function checkConcept(model, concept) {
  for (const column of [...concept.key, ...(concept.labelColumn ? [concept.labelColumn] : [])]) columnOf(model, concept.source, column);
  const ids = new Set();
  const columns = new Map();
  for (const item of concept.properties ?? []) {
    if (ids.has(item.id)) reject(`concept ${concept.id} repeats property ${item.id}`);
    if (columns.has(item.column)) reject(`properties ${columns.get(item.column)} and ${item.id} both map column ${item.column}`);
    columnOf(model, concept.source, item.column);
    ids.add(item.id);
    columns.set(item.column, item.id);
  }
}

// The same pair of concepts joined on the same columns, in either direction.
function pathKey({ from, to, join: pairs }) {
  const side = (a, b, list) => a + '|' + b + '|' + list.map(pair => pair.from + '=' + pair.to).sort().join(',');
  const forward = side(from, to, pairs);
  const backward = side(to, from, pairs.map(pair => ({ from: pair.to, to: pair.from })));
  return forward < backward ? forward : backward;
}

function checkRelationship(model, relationship) {
  const from = conceptOf(model, relationship.from);
  const to = conceptOf(model, relationship.to);
  const reasons = [];
  for (const pair of relationship.join) {
    const left = columnOf(model, from.source, pair.from);
    const right = columnOf(model, to.source, pair.to);
    if (!compatible(left.type, right.type)) {
      reasons.push(`relationship ${relationship.id} joins ${from.source}.${pair.from} (${left.type}) to ${to.source}.${pair.to} (${right.type})`);
    }
  }
  const path = pathKey(relationship);
  const twin = model.relationships?.find(item => item !== relationship && item.id !== relationship.id && pathKey(item) === path);
  if (twin) reasons.push(`relationship ${relationship.id} repeats relationship ${twin.id}: same concepts and join columns`);
  if (reasons.length) reject(...reasons);
}

function relink(model, kind, renames, all) {
  if (!renames.size) return;
  const handlers = all.filter(handler => handler.target === kind);
  const lost = handlers.filter(handler => handler.required)
    .flatMap(handler => handler.find(model).filter(item => renames.get(item.id) === null)
      .map(item => `${kind} ${item.id} is used by ${handler.owner} ${item.owner}`));
  if (lost.length) reject(...lost);
  for (const handler of handlers) handler.rewrite(model, renames);
}

function targetOf(model, { concept, property: propertyId, relationship }) {
  if (relationship) return { item: relationshipOf(model, relationship), owner: relationshipOf(model, relationship), name: relationship };
  const owner = conceptOf(model, concept);
  if (!propertyId) return { item: owner, owner, name: concept };
  const item = owner.properties?.find(entry => entry.id === propertyId) ?? reject(`concept ${concept} has no property ${propertyId}`);
  return { item, owner, name: concept + '.' + propertyId };
}

const without = (model, field, keep) => {
  if (!model[field]) return;
  model[field] = model[field].filter(keep);
  if (!model[field].length) delete model[field];
};

// --- Operations ---
// Each one changes the working model in place and returns a summary line. Its reasons say why it cannot apply.
const fieldNames = { label: '标签', description: '说明', synonyms: '同义词', key: '主键', labelColumn: '标签列', from: '起点',
  to: '终点', cardinality: '基数', join: '连接列' };
const changedFields = op => Object.keys(op).filter(field => has(fieldNames, field)).map(field => fieldNames[field]).join('、');

const apply = {
  addConcept(model, { concept }) {
    if (model.concepts.some(item => item.id === concept.id)) reject(`concept ${concept.id} already exists`);
    const item = structuredClone(concept);
    if ([item.label, ...(item.synonyms ?? []), ...(item.properties ?? []).flatMap(entry => [entry.label, ...(entry.synonyms ?? [])])].some(blank)) {
      reject('labels and synonyms must not be blank');
    }
    touch(item);
    checkConcept(model, item);
    model.concepts.push(item);
    return `新增概念「${item.label}」（${item.id}）`;
  },
  updateConcept(model, op) {
    const concept = conceptOf(model, op.id);
    assign(concept, op, ['label', 'description', 'synonyms', 'key', 'labelColumn']);
    checkConcept(model, concept);
    touch(concept);
    return `修改概念 ${op.id} 的${changedFields(op)}`;
  },
  deleteConcept(model, { id, cascade = false }, { handlers }) {
    const concept = conceptOf(model, id);
    const used = (model.relationships ?? []).filter(item => item.from === id || item.to === id);
    if (used.length && !cascade) {
      reject(`concept ${id} is used by relationships ${used.map(item => item.id).join(', ')}: delete them first or set cascade`);
    }
    relink(model, 'relationship', new Map(used.map(item => [item.id, null])), handlers);
    relink(model, 'property', new Map((concept.properties ?? []).map(item => [id + '.' + item.id, null])), handlers);
    relink(model, 'concept', new Map([[id, null]]), handlers);
    without(model, 'relationships', item => !used.includes(item));
    model.concepts = model.concepts.filter(item => item !== concept);
    return `删除概念 ${id}` + (used.length ? `及其 ${used.length} 个关系` : '');
  },
  mergeConcepts(model, { from, into }, { handlers, warn }) {
    if (from === into) reject('a concept cannot be merged into itself');
    const gone = conceptOf(model, from);
    const kept = conceptOf(model, into);
    const synonyms = [...new Set([...(kept.synonyms ?? []), gone.label, ...(gone.synonyms ?? [])])].filter(term => term !== kept.label);
    if (synonyms.length > 64) reject(`concept ${into} would have ${synonyms.length} synonyms, more than 64`);
    if (synonyms.length) kept.synonyms = synonyms;

    // A property moves when the table of into has its column with a compatible type and into has neither its id nor
    // a property on that column. A property on the same column is the same attribute.
    const properties = new Map();
    for (const item of gone.properties ?? []) {
      const type = columnOf(model, gone.source, item.column).type;
      const column = model.sources.find(source => source.id === kept.source).columns.find(entry => entry.name === item.column);
      const same = kept.properties?.find(entry => entry.column === item.column);
      if (column && compatible(column.type, type) && same) properties.set(from + '.' + item.id, into + '.' + same.id);
      else if (column && compatible(column.type, type) && !kept.properties?.some(entry => entry.id === item.id)) {
        (kept.properties ??= []).push(item);
        properties.set(from + '.' + item.id, into + '.' + item.id);
      } else {
        properties.set(from + '.' + item.id, null);
        warn(`概念 ${from} 的属性 ${item.id} 无法并入 ${into}，已移除`);
      }
    }

    const reasons = [];
    for (const relationship of model.relationships ?? []) {
      if (relationship.from !== from && relationship.to !== from) continue;
      for (const [side, column] of [['from', 'from'], ['to', 'to']]) {
        if (relationship[side] !== from) continue;
        const missing = relationship.join.map(pair => pair[column]).filter(name =>
          !model.sources.find(source => source.id === kept.source).columns.some(entry => entry.name === name));
        if (missing.length) reasons.push(`relationship ${relationship.id} joins on ${missing.join(', ')}, which source ${kept.source} does not have`);
        relationship[side] = into;
      }
      touch(relationship);
    }
    if (reasons.length) reject(...reasons);
    // Two relationships that now join the same concepts on the same columns are one. The earlier one stays.
    const seen = new Map();
    const duplicates = new Map();
    for (const relationship of model.relationships ?? []) {
      const path = pathKey(relationship);
      if (seen.has(path)) duplicates.set(relationship.id, seen.get(path).id);
      else seen.set(path, relationship);
    }
    if (duplicates.size) warn(`合并后重复的关系 ${[...duplicates.keys()].join('、')} 已并入相同的关系`);
    relink(model, 'relationship', duplicates, handlers);
    relink(model, 'property', properties, handlers);
    relink(model, 'concept', new Map([[from, into]]), handlers);
    without(model, 'relationships', item => !duplicates.has(item.id));
    model.concepts = model.concepts.filter(item => item !== gone);
    for (const relationship of model.relationships ?? []) {
      if (relationship.from === into || relationship.to === into) checkRelationship(model, relationship);
    }
    checkConcept(model, kept);
    touch(kept);
    return `将概念 ${from} 合并到 ${into}`;
  },
  addRelationship(model, { relationship }) {
    if (model.relationships?.some(item => item.id === relationship.id)) reject(`relationship ${relationship.id} already exists`);
    const item = structuredClone(relationship);
    if ([item.label, ...(item.synonyms ?? [])].some(blank)) reject('labels and synonyms must not be blank');
    touch(item);
    checkRelationship(model, item);
    (model.relationships ??= []).push(item);
    return `新增关系「${item.label}」（${item.id}）：${item.from} → ${item.to}`;
  },
  updateRelationship(model, op) {
    const relationship = relationshipOf(model, op.id);
    assign(relationship, op, ['label', 'description', 'synonyms', 'from', 'to', 'cardinality', 'join']);
    checkRelationship(model, relationship);
    touch(relationship);
    return `修改关系 ${op.id} 的${changedFields(op)}`;
  },
  deleteRelationship(model, { id }, { handlers }) {
    const relationship = relationshipOf(model, id);
    relink(model, 'relationship', new Map([[id, null]]), handlers);
    without(model, 'relationships', item => item !== relationship);
    return `删除关系 ${id}`;
  },
  mapProperty(model, op) {
    const concept = conceptOf(model, op.concept);
    const column = columnOf(model, concept.source, op.column);
    const existing = concept.properties?.find(item => item.id === op.id);
    const other = concept.properties?.find(item => item.column === op.column && item.id !== op.id);
    if (other) reject(`column ${op.column} is already mapped by property ${other.id}`);
    if (existing && existing.column !== op.column) {
      const previous = columnOf(model, concept.source, existing.column);
      if (!compatible(previous.type, column.type)) {
        reject(`property ${op.id} maps ${previous.name} (${previous.type}); ${op.column} (${column.type}) is not compatible: unmap it first`);
      }
    }
    if (!existing && !op.label) reject(`property ${op.id} is new and needs a label`);
    const item = existing ?? { id: op.id, label: op.label, column: op.column };
    assign(item, op, ['column', 'label', 'description', 'synonyms']);
    if (!existing) (concept.properties ??= []).push(item);
    touch(concept);
    return `将 ${op.concept}.${op.id} 映射到列 ${op.column}`;
  },
  unmapProperty(model, { concept: conceptId, id }, { handlers }) {
    const concept = conceptOf(model, conceptId);
    const item = concept.properties?.find(entry => entry.id === id) ?? reject(`concept ${conceptId} has no property ${id}`);
    relink(model, 'property', new Map([[conceptId + '.' + id, null]]), handlers);
    without(concept, 'properties', entry => entry !== item);
    touch(concept);
    return `取消 ${conceptId}.${id} 的列映射`;
  },
  addSynonym(model, { target: at, synonym: term }) {
    const { item, owner, name } = targetOf(model, at);
    if (blank(term)) reject('synonym must not be blank');
    if (item.synonyms?.includes(term)) reject(`${name} already has synonym ${term}`);
    (item.synonyms ??= []).push(term);
    touch(owner);
    return `为 ${name} 添加同义词「${term}」`;
  },
  removeSynonym(model, { target: at, synonym: term }) {
    const { item, owner, name } = targetOf(model, at);
    if (!item.synonyms?.includes(term)) reject(`${name} has no synonym ${term}`);
    without(item, 'synonyms', entry => entry !== term);
    touch(owner);
    return `移除 ${name} 的同义词「${term}」`;
  },
  // Business rules: addRule, updateRule, deleteRule and setRuleStatus.
  ...ruleOperations({ reject, assign, touch })
};

// Applies ops in order to a copy of model. Returns the new model with one summary line per operation and warnings
// about what an operation dropped. Fails with ONTOLOGY_OPS_INVALID, whose details start with the path of the operation,
// and leaves model as it was. handlers lists the references to keep in line, by default the ones above.
export function applyOperations(model, ops, { references: handlers = references } = {}) {
  if (!Array.isArray(ops)) invalid(['/ops must be an array']);
  if (!ops.length || ops.length > operationLimit) invalid([`/ops must have 1 to ${operationLimit} operations`]);
  const shapes = ops.flatMap((op, index) => {
    const validate = Object.hasOwn(validators, op?.op ?? '') ? validators[op.op] : null;
    if (!validate) return [`/ops/${index}/op must be one of ${Object.keys(validators).join(', ')}`];
    return validate(op) ? [] : validate.errors.map(({ instancePath, message, params }) =>
      `/ops/${index}${instancePath} ${message}${params?.additionalProperty ? ': ' + params.additionalProperty : ''}`);
  });
  if (shapes.length) invalid(shapes);

  const working = structuredClone(model);
  const summary = [];
  const warnings = [];
  ops.forEach((op, index) => {
    const at = `/ops/${index} ${op.op}: `;
    try {
      const warn = text => warnings.push(`第 ${index + 1} 项：${text}`);
      summary.push(apply[op.op](working, op, { handlers, warn }));
      unreachableDimensions(working, warn);
      const errors = checkSemanticModel(working);
      if (errors.length) reject(...errors);
    } catch (error) {
      if (error instanceof Problem) invalid(error.reasons.map(reason => at + reason));
      throw error;
    }
  });
  return { model: working, summary, warnings };
}

// --- Undo ---
// The inverse of a change is internal and never comes from a request: per top-level field of the model, the elements
// to put back, the ones to take out and the order they had. Each element it replaces must still be the one the
// change wrote, otherwise the draft drifted and the inverse fails.
const sorted = value => Array.isArray(value) ? value.map(sorted)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(name => [name, sorted(value[name])])) : value;
const canonical = value => JSON.stringify(sorted(value));
const digest = value => value === undefined ? 'absent' : createHash('sha256').update(canonical(value)).digest('hex');
const identified = value => Array.isArray(value) && value.every(item => typeof item?.id === 'string')
  && new Set(value.map(item => item.id)).size === value.length;

export function inverseOf(before, after) {
  const changes = {};
  for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const [old, next] = [before[field], after[field]];
    if (canonical(old) === canonical(next)) continue;
    if (identified(old) && identified(next)) {
      const current = new Map(next.map(item => [item.id, item]));
      const put = old.filter(item => !current.has(item.id) || canonical(current.get(item.id)) !== canonical(item));
      const putIds = new Set(put.map(item => item.id));
      const oldIds = new Set(old.map(item => item.id));
      changes[field] = { order: old.map(item => item.id), put, expect: Object.fromEntries(next
        .filter(item => !oldIds.has(item.id) || putIds.has(item.id)).map(item => [item.id, digest(item)])) };
    } else {
      changes[field] = { value: old ?? null, absent: old === undefined, expect: digest(next) };
    }
  }
  return { op: 'restore', changes };
}

export function applyInverse(model, inverse) {
  const result = structuredClone(model);
  for (const [field, change] of Object.entries(inverse?.changes ?? {})) {
    if (!change.order) {
      if (digest(result[field]) !== change.expect) fail('REVISION_CONFLICT');
      if (change.absent) delete result[field];
      else result[field] = structuredClone(change.value);
      continue;
    }
    if (!identified(result[field])) fail('REVISION_CONFLICT');
    const items = new Map(result[field].map(item => [item.id, item]));
    for (const [id, expected] of Object.entries(change.expect)) {
      if (digest(items.get(id)) !== expected) fail('REVISION_CONFLICT');
      items.delete(id);
    }
    for (const item of change.put) items.set(item.id, structuredClone(item));
    if (change.order.some(id => !items.has(id))) fail('REVISION_CONFLICT');
    const order = new Set(change.order);
    result[field] = [...change.order.map(id => items.get(id)), ...[...items.values()].filter(item => !order.has(item.id))];
  }
  return result;
}
