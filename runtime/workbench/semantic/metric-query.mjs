// What a metric query may name, and the checks that query_metric and the model relay apply before the compiler runs.
// The compiler (metric-compiler.mjs) decides the SQL. These rules decide which values a caller, or a model binding a
// question on the caller's behalf, may put into a request.
import { SageError } from '../errors.mjs';
import { tableKey } from './draft-guard.mjs';
import { compileMetricQuery } from './metric-compiler.mjs';
import { filterOperators, metricContext, parseReference, resolveReference, timeGrains, typeFamily } from './metric-definition.mjs';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isSensitive = column => ['confidential', 'restricted'].includes(column.sensitivity);
// Operators whose values say which rows the caller wants to see. The others only narrow the rows further.
const selecting = new Set(['=', 'in']);

// The source and column a reference of the metric's source names, or null.
function locate(model, context, sourceId, dimension) {
  const parsed = parseReference(dimension);
  if (!parsed) return null;
  const concept = parsed.concept && context.concepts.get(parsed.concept);
  if (parsed.concept && !concept) return null;
  if (!parsed.concept || concept.source === sourceId) {
    const column = context.sources.get(sourceId)?.get(parsed.column);
    return column ? { source: model.sources.find(({ id }) => id === sourceId), column, joined: false } : null;
  }
  const target = resolveReference(context, sourceId, dimension);
  return target.error ? null : { source: model.sources.find(({ id }) => id === target.source), column: target.column, joined: true };
}

const scopeOf = (source, column) => Object.entries(source?.rowScopes ?? {}).find(([, name]) => name === column.name)?.[0];

// The dimensions, time dimension and grains of each metric, resolved to tables and columns. withSamples adds the
// sample values of columns that are not sensitive, for a model to pick literal values from.
export function metricCatalog(model, ids, { withSamples = false } = {}) {
  const context = metricContext(model);
  const wanted = ids ? new Set(ids) : null;
  return (model.metrics ?? []).filter(metric => !wanted || wanted.has(metric.id)).map(metric => {
    const dimensions = [...new Set([...(metric.dimensions ?? []), ...metric.timeDimension ? [metric.timeDimension] : []])]
      .flatMap(dimension => {
        const found = locate(model, context, metric.source, dimension);
        if (!found) return [];
        const scope = scopeOf(found.source, found.column);
        return [{ dimension, table: tableKey(found.source), column: found.column.name, type: found.column.type,
          ...found.joined ? { joined: true } : {}, ...scope ? { scope } : {},
          ...withSamples && !scope && !isSensitive(found.column) && found.column.sampleValues?.length
            ? { sampleValues: found.column.sampleValues.slice(0, 20) } : {} }];
      });
    return { id: metric.id, label: metric.label, ...metric.unit ? { unit: metric.unit } : {}, dimensions,
      ...metric.timeDimension ? { timeDimension: metric.timeDimension, timeGrains: metric.timeGrains ?? timeGrains,
        ...metric.defaultTimeGrain ? { defaultTimeGrain: metric.defaultTimeGrain } : {} } : {} };
  });
}

// The scope values to compile with: the caller's values, narrowed per scope by `narrow`. Narrowing never widens: a
// value outside the caller's values, or an unknown scope, is refused like a missing scope filter.
export function narrowScopes(model, values, narrow = {}) {
  const scopes = model.scopes ?? [];
  for (const [scope, chosen] of Object.entries(narrow)) {
    if (!scopes.some(({ id }) => id === scope) || !Array.isArray(chosen) || !chosen.length
      || !chosen.every(value => values.includes(value))) {
      throw Object.assign(new SageError('SQL_SCOPE_REQUIRED'), { detail: 'scopeValues.' + scope, allowed: values });
    }
  }
  return Object.fromEntries(scopes.map(({ id }) => [id, narrow[id] ?? values]));
}

// A filter that asks for rows of a scope value outside the compiled scope would quietly return nothing. It is refused,
// so the caller learns that the value is not theirs.
export function checkScopeFilters(model, request, grants) {
  const context = metricContext(model);
  const metric = model.metrics?.find(({ id }) => id === request.metrics?.[0]);
  if (!metric) return;
  for (const filter of request.filters ?? []) {
    if (!selecting.has(filter.op)) continue;
    const found = locate(model, context, metric.source, filter.dimension);
    const scope = found && scopeOf(found.source, found.column);
    if (!scope || grants[scope] === '*') continue;
    const values = 'values' in filter ? filter.values : [filter.value];
    const allowed = grants[scope] ?? [];
    if (!values.every(value => allowed.includes(value))) {
      throw Object.assign(new SageError('SQL_SCOPE_REQUIRED'), { table: tableKey(found.source), column: found.column.name, allowed });
    }
  }
}

// Compiles a request for a caller: narrows the scopes, refuses scope values outside them, then compiles.
export function compileForCaller(model, request, { values, narrow }) {
  const grants = narrowScopes(model, values, narrow);
  checkScopeFilters(model, request, grants);
  return compileMetricQuery(model, request, { scopeValues: grants });
}

// Checks a binding a model proposed for a question. Returns { request } when every metric, dimension and value exists
// in the model or among the caller's scope values and the request compiles, otherwise { reason }. Literal strings on
// columns that are not scope columns must be among the column's sample values; numbers and dates must fit the type.
export function checkBinding(model, binding, { values, narrow = {} }) {
  if (!isObject(binding)) return { reason: 'shape' };
  const { metrics, groupBy = [], filters = [], timeRange } = binding;
  if (!Object.keys(binding).every(key => ['metrics', 'groupBy', 'filters', 'timeRange'].includes(key))
    || !Array.isArray(metrics) || !metrics.length || !Array.isArray(groupBy) || !Array.isArray(filters)) return { reason: 'shape' };
  if (!metrics.every(id => typeof id === 'string' && model.metrics?.some(metric => metric.id === id))) return { reason: 'metric' };
  const catalog = metricCatalog(model, metrics);
  const dimensionOf = dimension => {
    const entries = catalog.map(metric => metric.dimensions.find(item => item.dimension === dimension));
    return entries.every(Boolean) ? entries[0] : null;
  };
  const groups = groupBy.map(item => typeof item === 'string' ? { dimension: item } : item);
  if (!groups.every(group => isObject(group) && typeof group.dimension === 'string' && dimensionOf(group.dimension))) {
    return { reason: 'dimension' };
  }
  let grants;
  try {
    grants = narrowScopes(model, values, narrow);
  } catch (error) {
    return { reason: error.code };
  }
  for (const filter of filters) {
    if (!isObject(filter) || typeof filter.dimension !== 'string' || !filterOperators.includes(filter.op)) return { reason: 'shape' };
    const target = dimensionOf(filter.dimension);
    if (!target) return { reason: 'dimension' };
    const literals = 'values' in filter ? filter.values : 'value' in filter ? [filter.value] : [];
    if (!Array.isArray(literals)) return { reason: 'shape' };
    const known = target.scope ? grants[target.scope] : typeFamily(target.type) === 'string' ? sampleValues(model, target) : null;
    if (known && !literals.every(value => known.includes(value))) return { reason: 'value' };
  }
  const request = { metrics, ...groups.length ? { groupBy: groups } : {}, ...filters.length ? { filters } : {},
    ...timeRange !== undefined ? { timeRange } : {} };
  try {
    compileForCaller(model, request, { values, narrow });
  } catch (error) {
    if (!(error instanceof SageError)) throw error;
    return { reason: error.code };
  }
  return { request };
}

function sampleValues(model, { table, column }) {
  const source = model.sources.find(item => tableKey(item) === table);
  return source?.columns.find(({ name }) => name === column)?.sampleValues ?? [];
}
