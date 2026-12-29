// Structured metric definitions: column references, join paths over declared relationships, typed filter literals.
// The model checker, induction, trial runs and the metric compiler share these rules, so a metric that validates
// always means the same SQL.
//
// References: a bare column name is a column of the metric's source. "Concept.column" is a column of the source of
// another concept, reached from the metric's source through exactly one path of many-to-one (or one-to-one) hops.

export const aggregates = ['SUM', 'COUNT', 'COUNT_DISTINCT', 'AVG', 'MIN', 'MAX'];
export const timeGrains = ['day', 'week', 'month', 'quarter', 'year'];
export const comparisons = ['=', '!=', '<', '<=', '>', '>='];
export const listOperators = ['in', 'not_in'];
export const nullOperators = ['is_null', 'is_not_null'];
export const filterOperators = [...comparisons, ...listOperators, 'between', ...nullOperators];
export const maxHops = 4;

const reference = /^(?:([A-Z][A-Za-z0-9]{0,63})\.)?([a-z_][a-z0-9_]{0,127})$/;
const numericAggregates = new Set(['SUM', 'AVG']);
const ordered = new Set(['<', '<=', '>', '>=', 'between']);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function parseReference(text) {
  const match = typeof text === 'string' ? reference.exec(text) : null;
  return match ? { concept: match[1], column: match[2] } : null;
}

// Type families decide join compatibility, aggregate inputs and filter literals.
export function typeFamily(type) {
  const text = String(type ?? '').trim().toLowerCase();
  if (/^(?:tinyint|smallint|int|integer|bigint|float|real|double|decimal|numeric)\b/.test(text)) return 'numeric';
  if (/^(?:string|varchar|char)\b/.test(text)) return 'string';
  if (text === 'boolean') return 'boolean';
  if (text === 'date') return 'date';
  if (/^timestamp\b/.test(text)) return 'timestamp';
  return 'other';
}

const temporal = new Set(['date', 'timestamp']);
export function comparableTypes(a, b) {
  const [left, right] = [typeFamily(a), typeFamily(b)];
  if (temporal.has(left) && temporal.has(right)) return true;
  if (left !== right) return false;
  return left !== 'other' || String(a).replace(/\s+/g, '').toLowerCase() === String(b).replace(/\s+/g, '').toLowerCase();
}

// Directed hops that never repeat rows of the side they start from: many-to-one forwards, one-to-many backwards and
// one-to-one both ways. many-to-many is kept for older models and never traversed.
function hopsOf(relationships = []) {
  const hops = new Map();
  const add = (from, step) => (hops.get(from) ?? hops.set(from, []).get(from)).push(step);
  for (const relationship of relationships) {
    const forward = { relationship: relationship.id, from: relationship.from, to: relationship.to, reversed: false };
    const backward = { relationship: relationship.id, from: relationship.to, to: relationship.from, reversed: true };
    if (['many-to-one', 'one-to-one'].includes(relationship.cardinality)) add(relationship.from, forward);
    if (['one-to-many', 'one-to-one'].includes(relationship.cardinality)) add(relationship.to, backward);
  }
  return hops;
}

// Lookups for one model. The model only needs the shape of sources, concepts and relationships.
export function metricContext(model) {
  const sources = new Map((model.sources ?? []).map(source => [source.id,
    new Map((source.columns ?? []).map(column => [column.name, column]))]));
  const concepts = new Map((model.concepts ?? []).map(concept => [concept.id, concept]));
  return { sources, concepts, hops: hopsOf(model.relationships), paths: new Map() };
}

// Paths from any concept of the source to the target concept, up to `limit` of them. Visits are bounded, and a
// search that runs out of budget reports itself as such, so a dense graph fails closed instead of hanging.
export function joinPaths(context, sourceId, target, { limit = 2, budget = 10_000 } = {}) {
  const key = JSON.stringify([sourceId, target, limit]);
  if (context.paths.has(key)) return context.paths.get(key);
  const found = [];
  let steps = 0;
  let exhausted = false;
  const visit = (concept, path, seen) => {
    if (found.length >= limit || exhausted) return;
    if (concept === target && path.length) return void found.push(path);
    if (path.length >= maxHops) return;
    for (const hop of context.hops.get(concept) ?? []) {
      if (++steps > budget) return void (exhausted = true);
      const next = context.concepts.get(hop.to);
      if (!next || seen.has(hop.to) || next.source === sourceId) continue;
      visit(hop.to, [...path, hop], new Set(seen).add(hop.to));
    }
  };
  for (const concept of context.concepts.values()) {
    if (concept.source === sourceId) visit(concept.id, [], new Set([concept.id]));
  }
  const result = { paths: found, exhausted };
  context.paths.set(key, result);
  return result;
}

// Resolves a reference from the metric's source: { source, column, path } or { error }.
export function resolveReference(context, sourceId, text) {
  const parsed = parseReference(text);
  if (!parsed) return { error: `${JSON.stringify(String(text).slice(0, 200))} is not a column reference` };
  if (!parsed.concept) {
    const column = context.sources.get(sourceId)?.get(parsed.column);
    return column ? { source: sourceId, column, path: [] } : { error: `references missing column ${sourceId}.${parsed.column}` };
  }
  const concept = context.concepts.get(parsed.concept);
  if (!concept) return { error: `references unknown concept ${parsed.concept}` };
  const column = context.sources.get(concept.source)?.get(parsed.column);
  if (!column) return { error: `references missing column ${concept.source}.${parsed.column}` };
  if (concept.source === sourceId) return { error: `${text} is a column of the metric's own source; write ${parsed.column}` };
  const { paths, exhausted } = joinPaths(context, sourceId, concept.id);
  if (exhausted) return { error: `${text}: too many join paths to search` };
  if (!paths.length) return { error: `${text}: no many-to-one path from ${sourceId} to ${concept.id}` };
  if (paths.length > 1) return { error: `${text}: more than one many-to-one path from ${sourceId} to ${concept.id}` };
  return { source: concept.source, column, path: paths[0] };
}

const isoDate = /^(\d{4})-(\d{2})-(\d{2})$/;
const isoTimestamp = /^(\d{4}-\d{2}-\d{2})(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)?$/;
function realDate(text) {
  const [, year, month, day] = isoDate.exec(text) ?? [];
  if (!year) return false;
  const date = new Date(Date.UTC(+year, month - 1, +day));
  return date.getUTCFullYear() === +year && date.getUTCMonth() === month - 1 && date.getUTCDate() === +day;
}

export function literalFits(value, family) {
  switch (family) {
    case 'numeric': return typeof value === 'number' && Number.isFinite(value);
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    case 'date': return typeof value === 'string' && realDate(value);
    case 'timestamp': return typeof value === 'string' && isoTimestamp.test(value) && realDate(isoTimestamp.exec(value)[1]);
    default: return false;
  }
}

function filterValues(filter) {
  if (comparisons.includes(filter.op)) return 'value' in filter && !('values' in filter) ? [filter.value] : null;
  if (nullOperators.includes(filter.op)) return 'value' in filter || 'values' in filter ? null : [];
  if ('value' in filter || !Array.isArray(filter.values)) return null;
  if (filter.op === 'between') return filter.values.length === 2 ? filter.values : null;
  return filter.values.length >= 1 && filter.values.length <= 100 ? filter.values : null;
}

// Problems of one structured filter, or [] when it is valid. Legacy string filters are checked by the caller.
export function filterProblems(context, sourceId, filter) {
  if (!isObject(filter)) return ['is not a filter object'];
  if (!filterOperators.includes(filter.op)) return [`operator ${JSON.stringify(String(filter.op).slice(0, 20))} is not supported`];
  const target = resolveReference(context, sourceId, filter.column);
  if (target.error) return [target.error];
  const values = filterValues(filter);
  if (!values) return [`operator ${filter.op} has the wrong number of values`];
  const family = typeFamily(target.column.type);
  if (family === 'other' && values.length) return [`column ${filter.column} of type ${target.column.type} cannot be compared`];
  if (ordered.has(filter.op) && family === 'boolean') return [`operator ${filter.op} does not apply to boolean ${filter.column}`];
  const wrong = values.find(value => !literalFits(value, family));
  if (wrong !== undefined) return [`value ${JSON.stringify(wrong)?.slice(0, 100)} does not fit ${filter.column} (${target.column.type})`];
  return [];
}

// Problems with the structured parts of one metric, each tagged with the field (and item index) it belongs to.
export function metricProblems(context, metric) {
  const problems = [];
  const report = (field, message, index) => problems.push({ field, ...(index === undefined ? {} : { index }), message });
  const base = context.sources.get(metric.source);
  if (!base) return [{ field: 'source', message: `references unknown source ${metric.source}` }];

  if (metric.measure !== undefined) {
    const { agg, column } = isObject(metric.measure) ? metric.measure : {};
    const type = column === undefined ? undefined : base.get(column)?.type;
    if (!aggregates.includes(agg)) report('measure', `aggregate ${JSON.stringify(String(agg).slice(0, 20))} is not supported`);
    else if (column === undefined) { if (agg !== 'COUNT') report('measure', `${agg} needs a column`); }
    else if (type === undefined) report('measure', `references missing column ${metric.source}.${String(column).slice(0, 128)}`);
    else if (numericAggregates.has(agg) && typeFamily(type) !== 'numeric') report('measure', `${agg} needs a numeric column, ${column} is ${type}`);
  }
  if (metric.measure !== undefined && metric.expression !== undefined) report('measure', 'a metric has either measure or expression, not both');

  const dimensions = Array.isArray(metric.dimensions) ? metric.dimensions : [];
  const columns = new Set();
  dimensions.forEach((dimension, index) => {
    const target = resolveReference(context, metric.source, dimension);
    if (target.error) return report('dimensions', target.error, index);
    const id = target.source + '.' + target.column.name;
    if (columns.has(id)) report('dimensions', `${dimension} repeats another dimension`, index);
    columns.add(id);
  });

  (Array.isArray(metric.filters) ? metric.filters : []).forEach((filter, index) => {
    if (typeof filter === 'string') {
      if (metric.measure !== undefined) report('filters', 'a metric with a measure takes structured filters only', index);
      return;
    }
    for (const message of filterProblems(context, metric.source, filter)) report('filters', message, index);
  });

  if (metric.timeDimension !== undefined) {
    const column = base.get(metric.timeDimension);
    if (!column) report('timeDimension', `references missing column ${metric.source}.${String(metric.timeDimension).slice(0, 128)}`);
    else if (!temporal.has(typeFamily(column.type))) report('timeDimension', `${column.name} is ${column.type}, not a date or timestamp`);
  }
  const grains = Array.isArray(metric.timeGrains) ? metric.timeGrains : undefined;
  if (grains && metric.timeDimension === undefined) report('timeGrains', 'time grains need a timeDimension');
  grains?.forEach((grain, index) => { if (!timeGrains.includes(grain)) report('timeGrains', `grain ${JSON.stringify(grain)} is not supported`, index); });
  if (metric.defaultTimeGrain !== undefined) {
    if (metric.timeDimension === undefined) report('defaultTimeGrain', 'a default time grain needs a timeDimension');
    else if (!(grains ?? timeGrains).includes(metric.defaultTimeGrain)) report('defaultTimeGrain', `${metric.defaultTimeGrain} is not one of the time grains`);
  }
  return problems;
}

// --- SQL text. Column and table names come from the model; literal values are typed and escaped. ---

export const quoted = name => '"' + name + '"';

export function measureSql(measure, column = quoted) {
  if (measure.agg === 'COUNT' && measure.column === undefined) return 'COUNT(*)';
  if (measure.agg === 'COUNT_DISTINCT') return 'COUNT(DISTINCT ' + column(measure.column) + ')';
  return measure.agg + '(' + column(measure.column) + ')';
}

// The aggregate a metric computes, as Athena text: the legacy expression or the rendered measure.
export const metricExpression = metric => metric.expression ?? (metric.measure ? measureSql(metric.measure) : undefined);

export function literalSql(value, family) {
  if (!literalFits(value, family)) throw new TypeError('literal does not fit its column');
  if (family === 'numeric') return String(value);
  if (family === 'boolean') return value ? 'TRUE' : 'FALSE';
  const text = "'" + value.replaceAll("'", "''") + "'";
  return family === 'date' ? 'DATE ' + text : family === 'timestamp' ? 'TIMESTAMP ' + text.replace('T', ' ') : text;
}

const sqlOperators = { '=': '=', '!=': '<>', '<': '<', '<=': '<=', '>': '>', '>=': '>=' };
// One structured filter as a predicate. columnSql renders the column; type is the column's declared type.
export function filterSql(filter, type, columnSql) {
  const family = typeFamily(type);
  const value = item => literalSql(item, family);
  if (filter.op === 'is_null') return columnSql + ' IS NULL';
  if (filter.op === 'is_not_null') return columnSql + ' IS NOT NULL';
  if (filter.op === 'between') return columnSql + ' BETWEEN ' + value(filter.values[0]) + ' AND ' + value(filter.values[1]);
  if (listOperators.includes(filter.op)) {
    return columnSql + (filter.op === 'in' ? ' IN (' : ' NOT IN (') + filter.values.map(value).join(', ') + ')';
  }
  return columnSql + ' ' + sqlOperators[filter.op] + ' ' + value(filter.value);
}

// A filter as people read it: legacy text as written, structured filters as compact text.
export function filterText(filter) {
  if (typeof filter === 'string') return filter;
  const shown = value => JSON.stringify(value);
  if (nullOperators.includes(filter.op)) return filter.column + ' ' + filter.op.replace(/_/g, ' ').toUpperCase();
  if (filter.op === 'between') return `${filter.column} BETWEEN ${shown(filter.values[0])} AND ${shown(filter.values[1])}`;
  if (listOperators.includes(filter.op)) return `${filter.column} ${filter.op === 'in' ? 'IN' : 'NOT IN'} (${filter.values.map(shown).join(', ')})`;
  return `${filter.column} ${filter.op} ${shown(filter.value)}`;
}
