// Deterministic metric queries: compiles metrics, group-by dimensions and filters of one semantic model into one
// Athena (Trino) statement. No model writes SQL here. Joins follow declared relationships only, from the metric's
// source along many-to-one hops (metric-definition.mjs), and anything else is refused with a METRIC_* code.
//
// The statement still goes through the EXPLAIN check and the caller's data role (mcp/scoped-sql.mjs), so the row
// scope predicates are written on every scanned table, the way execute_sql requires them.
//
// Declared cardinalities can be wrong, and a many-to-one join need not cover the target's key (the demo joins quotes
// to qualifications by plant, component and supplier). Statements with joins therefore return check columns, and
// readMetricResult refuses a result in which any base row was joined more than once.
import { SageError } from '../errors.mjs';
import { lexicalCheck } from '../mcp/sql-guard.mjs';
import { tableKey } from './draft-guard.mjs';
import {
  filterOperators, filterProblems, filterSql, filterText, joinPaths, literalFits, literalSql, maxHops, measureSql, metricContext,
  metricProblems, parseReference, quoted, timeGrains, typeFamily
} from './metric-definition.mjs';

export const defaultLimit = 100;
export const maxLimit = 1000;
const maxMetrics = 16;
const maxGroups = 16;
const maxFilters = 32;
const maxOpaque = 4000;
const checks = { rows: 'sage_rows', keys: 'sage_keys', joinRows: 'sage_join_rows' };
const definitionFields = new Set(['source', 'measure', 'timeDimension', 'timeGrains', 'defaultTimeGrain']);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const refuse = (code, fields = {}) => { throw Object.assign(new SageError(code), fields); };
const badRequest = detail => refuse('BAD_REQUEST', { detail });
const onlyKeys = (value, keys) => isObject(value) && Object.keys(value).every(key => keys.includes(key));

function checkRequest(request) {
  if (!onlyKeys(request, ['metrics', 'groupBy', 'filters', 'timeRange', 'limit'])) badRequest('request');
  const { metrics, groupBy = [], filters = [], timeRange, limit = defaultLimit } = request;
  if (!Array.isArray(metrics) || !metrics.length || metrics.length > maxMetrics || new Set(metrics).size !== metrics.length
    || !metrics.every(id => typeof id === 'string' && id.length <= 64)) badRequest('metrics');
  if (!Array.isArray(groupBy) || groupBy.length > maxGroups) badRequest('groupBy');
  const groups = groupBy.map(item => typeof item === 'string' ? { dimension: item } : item);
  for (const group of groups) {
    if (!onlyKeys(group, ['dimension', 'grain']) || !parseReference(group.dimension)
      || (group.grain !== undefined && !timeGrains.includes(group.grain))) badRequest('groupBy');
  }
  if (new Set(groups.map(({ dimension }) => dimension)).size !== groups.length) badRequest('groupBy');
  if (!Array.isArray(filters) || filters.length > maxFilters) badRequest('filters');
  for (const filter of filters) {
    if (!onlyKeys(filter, ['dimension', 'op', 'value', 'values']) || !parseReference(filter.dimension)
      || !filterOperators.includes(filter.op)) badRequest('filters');
    // Only strings (dates are strings) and numbers reach SQL as literals.
    const values = 'values' in filter ? filter.values : 'value' in filter ? [filter.value] : [];
    if (!Array.isArray(values) || !values.every(value => typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)))) {
      badRequest('filters');
    }
  }
  if (timeRange !== undefined && (!onlyKeys(timeRange, ['from', 'to']) || (timeRange.from === undefined && timeRange.to === undefined)
    || ![timeRange.from, timeRange.to].every(value => value === undefined || typeof value === 'string'))) badRequest('timeRange');
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) badRequest('limit');
  return { metrics, groups, filters, timeRange, limit };
}

// Legacy expressions and string filters are SQL text written by editors. They may read the base table only: one
// expression without subqueries, clauses or qualified names, so they cannot reach the joined tables or other data.
export function opaqueProblem(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > maxOpaque) return 'empty_or_too_long';
  try { lexicalCheck('SELECT ' + text); } catch (error) { return error.reason ?? 'rejected'; }
  let invalidName = false;
  const code = text.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, name => {
    if (!/^"[a-z_][a-z0-9_]*"$/i.test(name)) invalidName = true;
    return name.slice(1, -1);
  });
  if (invalidName) return 'quoted_name';
  let depth = 0;
  for (const char of code) {
    depth += char === '(' ? 1 : char === ')' ? -1 : 0;
    if (depth < 0) return 'parentheses';
  }
  if (depth) return 'parentheses';
  if (/(?<![\w$])(?:select|from|join|union|intersect|except|with|where|having|group|order|limit|offset|fetch|window|lateral|unnest|values)(?![\w$])/i.test(code)) {
    return 'clause';
  }
  if (/(?<![\w$])sage_/i.test(code)) return 'reserved_name';
  if (/[\w$]\s*\.\s*[A-Za-z_]/.test(code)) return 'qualified_name';
  return null;
}

// Whether any declared relationship, in either direction, links the base to the concept within maxHops.
function connected(model, sourceId, target) {
  const concepts = new Map((model.concepts ?? []).map(concept => [concept.id, concept]));
  let frontier = [...concepts.values()].filter(concept => concept.source === sourceId).map(({ id }) => id);
  const seen = new Set(frontier);
  for (let hop = 0; hop < maxHops && frontier.length; hop++) {
    frontier = (model.relationships ?? []).flatMap(({ from, to }) => [frontier.includes(from) && to, frontier.includes(to) && from])
      .filter(id => id && concepts.has(id) && !seen.has(id) && seen.add(id));
    if (seen.has(target)) return true;
  }
  return false;
}

const snake = id => id.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[^a-z0-9_]/g, '_');

// compileMetricQuery(model, request, { scopeValues }) → { sql, columns, metrics, warnings, parameters }.
// model: the semantic model to read, with trusted row scopes (the approved revision, or guardRevision of a draft).
// request: { metrics: [id], groupBy?: [dimension | { dimension, grain? }], filters?: [{ dimension, op, value | values }],
//   timeRange?: { from?, to? } (from inclusive, to exclusive, on the metrics' timeDimension), limit? }.
// scopeValues: the caller's values for every scope of the model (an array, as askValues returns), or values per scope
// id, where '*' leaves a scope unfiltered (service identity only).
export function compileMetricQuery(model, request, { scopeValues } = {}) {
  const { metrics: ids, groups, filters: asked, timeRange, limit } = checkRequest(request);
  const grants = Array.isArray(scopeValues) ? Object.fromEntries((model.scopes ?? []).map(scope => [scope.id, scopeValues]))
    : isObject(scopeValues) ? scopeValues : {};
  const context = metricContext(model);
  const metrics = ids.map(id => model.metrics?.find(metric => metric.id === id) ?? refuse('METRIC_NOT_FOUND', { detail: id }));
  const baseId = metrics[0].source;
  if (metrics.some(metric => metric.source !== baseId)) refuse('METRIC_MIXED_BASE', { reason: 'source' });
  const base = model.sources.find(source => source.id === baseId)
    ?? refuse('METRIC_DEFINITION_INVALID', { detail: metrics[0].id, reason: 'source' });
  const baseColumns = context.sources.get(baseId);
  if ([...baseColumns.keys()].some(name => /^sage_j\d/.test(name))) refuse('METRIC_DEFINITION_INVALID', { reason: 'reserved_name' });

  for (const metric of metrics) {
    const problem = metricProblems(context, metric).find(({ field }) => definitionFields.has(field));
    if (problem) refuse('METRIC_DEFINITION_INVALID', { detail: metric.id, reason: problem.field });
    if (metric.measure === undefined) {
      const reason = metric.expression === undefined ? 'measure' : opaqueProblem(metric.expression);
      if (reason) refuse('METRIC_DEFINITION_INVALID', { detail: metric.id, reason });
    }
  }

  // Joins, one per distinct path prefix, aliased sage_j1, sage_j2, ... Their columns are renamed sage_jN_column, so
  // unqualified names in the statement, as legacy expressions write them, always mean the base table.
  const joins = [];
  const warnings = [];
  const joinOf = new Map();
  function joinFor(path) {
    let near = null;
    path.forEach((hop, index) => {
      const key = JSON.stringify(path.slice(0, index + 1).map(({ relationship, reversed }) => [relationship, reversed]));
      if (!joinOf.has(key)) {
        const relationship = model.relationships.find(item => item.id === hop.relationship);
        const concept = context.concepts.get(hop.to);
        const join = { alias: 'sage_j' + (joins.length + 1), hop, relationship, concept,
          source: model.sources.find(source => source.id === concept.source), columns: new Set(), on: [] };
        for (const pair of relationship.join) {
          const [nearColumn, farColumn] = hop.reversed ? [pair.to, pair.from] : [pair.from, pair.to];
          join.on.push([farColumn, near ? near.use(nearColumn) : quoted(nearColumn)]);
          join.columns.add(farColumn);
        }
        join.use = column => (join.columns.add(column), quoted(join.alias + '_' + column));
        const farColumns = join.on.map(([column]) => column);
        if (!concept.key?.every(column => farColumns.includes(column))) {
          warnings.push({ code: 'JOIN_NOT_KEYED', relationship: relationship.id, concept: concept.id });
        }
        joins.push(join);
        joinOf.set(key, join);
      }
      near = joinOf.get(key);
    });
    return near;
  }

  // A reference as SQL: { sql, column }. Errors name the reference in detail.
  function locate(text) {
    const parsed = parseReference(text);
    const unreachable = () => refuse('METRIC_DIMENSION_UNREACHABLE', { detail: text });
    const concept = parsed.concept && context.concepts.get(parsed.concept);
    if (parsed.concept && !concept) unreachable();
    if (!parsed.concept || concept.source === baseId) {
      const column = baseColumns.get(parsed.column) ?? unreachable();
      return { sql: quoted(column.name), column };
    }
    const column = context.sources.get(concept.source)?.get(parsed.column) ?? unreachable();
    const { paths, exhausted } = joinPaths(context, baseId, concept.id);
    if (exhausted || paths.length > 1) refuse('METRIC_AMBIGUOUS_JOIN', { detail: text });
    if (!paths.length) refuse(connected(model, baseId, concept.id) ? 'METRIC_FAN_OUT' : 'METRIC_DIMENSION_UNREACHABLE', { detail: text });
    return { sql: joinFor(paths[0]).use(column.name), column };
  }

  const allowed = dimension => metrics.every(metric => metric.dimensions?.includes(dimension) || metric.timeDimension === dimension);
  for (const { dimension } of [...groups, ...asked]) if (!allowed(dimension)) refuse('METRIC_DIMENSION_NOT_ALLOWED', { detail: dimension });

  const timeDimension = metrics[0].timeDimension;
  const sameTime = metrics.every(metric => metric.timeDimension === timeDimension);
  const used = new Set(Object.values(checks));
  const alias = (...names) => {
    let name = names.find(item => !used.has(item)) ?? names.at(-1);
    for (let index = 2; used.has(name); index++) name = names.at(-1) + '_' + index;
    used.add(name);
    return name;
  };

  const columns = [];
  const select = [];
  for (const { dimension, grain: requested } of groups) {
    const { sql, column } = locate(dimension);
    const isTime = sameTime && dimension === timeDimension;
    const defaults = new Set(metrics.map(metric => metric.defaultTimeGrain));
    const grain = requested ?? (isTime && defaults.size === 1 ? [...defaults][0] : undefined);
    if (grain !== undefined && (!isTime || !metrics.every(metric => (metric.timeGrains ?? timeGrains).includes(grain)))) {
      refuse('METRIC_GRAIN_NOT_ALLOWED', { detail: dimension + (requested ? ':' + requested : '') });
    }
    const { concept } = parseReference(dimension);
    const name = grain ? alias(column.name + '_' + grain)
      : alias(column.name, ...concept ? [snake(concept) + '_' + column.name] : []);
    const value = grain ? `date_trunc('${grain}', ${sql})` : sql;
    select.push(value === quoted(name) ? value : value + ' AS ' + quoted(name));
    columns.push({ name, kind: 'dimension', dimension, ...grain ? { grain } : {}, type: column.type });
  }

  // Filters every metric carries go into WHERE. A filter only some metrics carry limits their aggregate alone.
  const filterKey = filter => JSON.stringify(filter);
  const where = [];
  const shared = (metrics[0].filters ?? []).filter(filter => metrics.every(metric => (metric.filters ?? []).some(item => filterKey(item) === filterKey(filter))));
  const sharedKeys = new Set(shared.map(filterKey));
  const definedFilter = (metric, filter) => {
    if (typeof filter === 'string') {
      const reason = metric.measure !== undefined ? 'filters' : opaqueProblem(filter);
      if (reason) refuse('METRIC_DEFINITION_INVALID', { detail: metric.id, reason });
      return '(' + filter + ')';
    }
    const target = locate(filter.column);
    if (filterProblems(context, baseId, filter).length) refuse('METRIC_DEFINITION_INVALID', { detail: metric.id, reason: 'filters' });
    return '(' + filterSql(filter, target.column.type, target.sql) + ')';
  };
  where.push(...shared.map(filter => definedFilter(metrics[0], filter)));
  for (const filter of asked) {
    const { dimension, ...rest } = filter;
    const target = locate(dimension);
    const [problem] = filterProblems(context, baseId, { column: dimension, ...rest });
    if (problem) refuse('METRIC_FILTER_INVALID', { detail: filterText({ column: dimension, ...rest }).slice(0, 200) });
    where.push('(' + filterSql(filter, target.column.type, target.sql) + ')');
  }
  if (timeRange) {
    const column = sameTime && timeDimension && baseColumns.get(timeDimension);
    if (!column) refuse('METRIC_FILTER_INVALID', { detail: 'timeRange', reason: 'time_dimension' });
    const family = typeFamily(column.type);
    for (const [bound, operator] of [['from', '>='], ['to', '<']]) {
      if (timeRange[bound] === undefined) continue;
      if (!literalFits(timeRange[bound], family)) refuse('METRIC_FILTER_INVALID', { detail: 'timeRange.' + bound });
      where.push('(' + quoted(column.name) + ' ' + operator + ' ' + literalSql(timeRange[bound], family) + ')');
    }
  }

  const metricColumns = metrics.map(metric => {
    const own = (metric.filters ?? []).filter(filter => !sharedKeys.has(filterKey(filter)));
    if (own.length && metric.measure === undefined) refuse('METRIC_MIXED_BASE', { detail: metric.id, reason: 'filters' });
    const aggregate = metric.measure ? measureSql(metric.measure) : '(' + metric.expression + ')';
    const condition = own.map(filter => definedFilter(metric, filter)).join(' AND ');
    const name = alias(snake(metric.id));
    select.push(aggregate + (condition ? ' FILTER (WHERE ' + condition + ')' : '') + ' AS ' + quoted(name));
    columns.push({ name, kind: 'metric', metric: metric.id });
    return { id: metric.id, label: metric.label, ...metric.unit ? { unit: metric.unit } : {}, column: name };
  });

  // Row scope: the caller's values on the permission columns of every table the statement reads.
  const scope = (source, column) => Object.entries(source.rowScopes ?? {}).flatMap(([scopeId, name]) => {
    const values = Object.hasOwn(grants, scopeId) ? grants[scopeId] : [];
    if (values === '*') return [];
    if (!Array.isArray(values) || !values.length || !values.every(value => typeof value === 'string')) {
      refuse('SQL_SCOPE_REQUIRED', { table: tableKey(source), column: name, allowed: [] });
    }
    return [column(name) + ' IN (' + values.map(value => literalSql(value, 'string')).join(', ') + ')'];
  });
  where.push(...scope(base, quoted));

  if (joins.length) {
    const concept = model.concepts.find(item => item.source === baseId && item.key?.length);
    const key = concept?.key.map(quoted);
    select.push('COUNT(*) AS ' + quoted(checks.rows));
    columns.push({ name: checks.rows, kind: 'check', check: 'rows' });
    if (key) {
      select.push('COUNT(DISTINCT ' + (key.length === 1 ? key[0] : 'ROW(' + key.join(', ') + ')') + ') AS ' + quoted(checks.keys));
      columns.push({ name: checks.keys, kind: 'check', check: 'keys' });
    } else warnings.push({ code: 'NO_BASE_KEY', source: baseId });
    const repeats = joins.map(join => 'MAX(COALESCE(' + quoted(join.alias + '_rows') + ', 1))');
    select.push((repeats.length === 1 ? repeats[0] : 'GREATEST(' + repeats.join(', ') + ')') + ' AS ' + quoted(checks.joinRows));
    columns.push({ name: checks.joinRows, kind: 'check', check: 'joinRows' });
  }

  const table = source => quoted(source.database) + '.' + quoted(source.table);
  const joinSql = joins.map(join => {
    const projected = [...join.columns].map(column => quoted(column) + ' AS ' + quoted(join.alias + '_' + column));
    // How many rows of the joined table share one join key: more than one means a base row is repeated.
    const repeats = 'COUNT(*) OVER (PARTITION BY ' + join.on.map(([column]) => quoted(column)).join(', ') + ') AS ' + quoted(join.alias + '_rows');
    const filters = scope(join.source, quoted);
    return 'LEFT JOIN (SELECT ' + [...projected, repeats].join(', ') + ' FROM ' + table(join.source)
      + (filters.length ? ' WHERE ' + filters.join(' AND ') : '') + ') ' + quoted(join.alias)
      + ' ON ' + join.on.map(([column, near]) => quoted(join.alias + '_' + column) + ' = ' + near).join(' AND ');
  });
  const positions = groups.map((_, index) => index + 1).join(', ');
  const sql = ['SELECT ' + select.join(', '), 'FROM ' + table(base), ...joinSql,
    ...where.length ? ['WHERE ' + where.join(' AND ')] : [],
    ...groups.length ? ['GROUP BY ' + positions, 'ORDER BY ' + positions] : [], 'LIMIT ' + limit].join('\n');

  return { sql, columns, metrics: metricColumns, warnings, parameters: {
    base: tableKey(base),
    joins: joins.map(join => ({ relationship: join.relationship.id, concept: join.concept.id, table: tableKey(join.source) })),
    filters: [...shared.map(filterText), ...asked.map(({ dimension, ...rest }) => filterText({ column: dimension, ...rest })),
      ...metrics.flatMap(metric => (metric.filters ?? []).filter(filter => !sharedKeys.has(filterKey(filter)))
        .map(filter => metric.id + ': ' + filterText(filter)))],
    ...timeRange ? { timeRange: { dimension: timeDimension, ...timeRange } } : {},
    limit
  } };
}

// The rows of a compiled statement as { columns, rows } without the check columns, named as compiled. Refuses a
// result in which a base row was counted more than once.
export function readMetricResult(compiled, result) {
  if (result.columns.length !== compiled.columns.length) refuse('SQL_FAILED', { detail: 'Athena returned unexpected columns.' });
  const at = name => compiled.columns.findIndex(column => column.name === name);
  const value = (row, index) => index < 0 ? null : row[result.columns[index].name];
  const count = value => value === null || value === undefined ? null : Number(value);
  for (const row of result.rows) {
    const rows = count(value(row, at(checks.rows)));
    const keys = count(value(row, at(checks.keys)));
    const repeats = count(value(row, at(checks.joinRows)));
    if ((rows !== null && keys !== null && rows !== keys) || (repeats !== null && repeats > 1)) {
      refuse('METRIC_FAN_OUT_DETECTED', { detail: 'rows ' + rows + (keys === null ? '' : ', keys ' + keys) + (repeats === null ? '' : ', join rows ' + repeats) });
    }
  }
  const kept = compiled.columns.map((column, index) => ({ column, index })).filter(({ column }) => column.kind !== 'check');
  return { ...result,
    columns: kept.map(({ column, index }) => ({ name: column.name, type: result.columns[index].type })),
    rows: result.rows.map(row => Object.fromEntries(kept.map(({ column, index }) => [column.name, row[result.columns[index].name]]))) };
}
