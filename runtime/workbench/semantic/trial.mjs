// Trial runs: executes a metric, a verified query or ad-hoc SQL of one stored revision under the caller's own row
// scope, before a review. The latest result of each element is kept so reviewers can see what it returned.
import { createHash } from 'node:crypto';
import { permits } from '../authz/identity.mjs';
import { fail, SageError } from '../errors.mjs';
import { tableKey } from './draft-guard.mjs';
import { filterSql, metricExpression, parseReference } from './metric-definition.mjs';

export const trialRows = 50;
// What is kept with the semantic state. The caller gets the complete result.
const keptRows = 10;
const keptColumns = 30;
const keptCell = 200;
const keptBytes = 8 * 1024;
const elements = { metric: 'metrics', verifiedQuery: 'verifiedQueries' };
const revisionPattern = /^[a-f0-9]{64}$/;
const identifier = /^[a-z_][a-z0-9_]{0,127}$/;

const quoted = name => '"' + name + '"';
const literal = value => "'" + String(value).replaceAll("'", "''") + "'";

// The metric as Athena runs it. grants: the allowed values per scope of the model.
// Trials read the metric's own table only: dimensions and filters on joined tables wait for the metric compiler.
const ownColumn = reference => !parseReference(reference)?.concept;

export function metricSql(metric, source, { dimensions = (metric.dimensions ?? []).filter(ownColumn), grants = {} } = {}) {
  const table = tableKey(source);
  const scoped = Object.entries(source.rowScopes ?? {}).map(([scope, column]) => {
    const values = Object.hasOwn(grants, scope) ? grants[scope] : [];
    if (!values.length) throw Object.assign(new SageError('SQL_SCOPE_REQUIRED'), { table, column, allowed: [] });
    return quoted(column) + ' IN (' + values.map(literal).join(', ') + ')';
  });
  const typeOf = name => source.columns.find(column => column.name === name)?.type;
  const filters = [...(metric.filters ?? []).map(filter => {
    if (typeof filter === 'string') return '(' + filter + ')';
    if (!ownColumn(filter.column) || !typeOf(filter.column)) fail('NOT_IMPLEMENTED');
    return '(' + filterSql(filter, typeOf(filter.column), quoted(filter.column)) + ')';
  }), ...scoped];
  const columns = dimensions.map(quoted);
  return ['SELECT ' + [...columns, metricExpression(metric) + ' AS value'].join(', '),
    'FROM ' + quoted(source.database) + '.' + quoted(source.table),
    ...(filters.length ? ['WHERE ' + filters.join(' AND ')] : []),
    ...(columns.length ? ['GROUP BY ' + columns.join(', ')] : []), 'LIMIT ' + trialRows].join('\n');
}

// The part of an element that decides its result. A trial counts for every revision with the same definition.
function definition(model, kind, id) {
  const element = model?.[elements[kind]]?.find(item => item.id === id);
  if (!element) return null;
  const source = kind === 'metric' && model.sources.find(item => item.id === element.source);
  const parts = kind === 'metric' ? [source && tableKey(source), metricExpression(element), element.filters ?? []] : [element.sql];
  return createHash('sha256').update(JSON.stringify([kind, ...parts])).digest('hex');
}

const clip = value => {
  const text = typeof value === 'object' && value !== null ? JSON.stringify(value) : value;
  return typeof text === 'string' && text.length > keptCell ? text.slice(0, keptCell) + '…' : text;
};

function preview({ columns, rows }) {
  const names = columns.slice(0, keptColumns);
  const kept = [];
  let size = 0;
  for (const row of rows.slice(0, keptRows)) {
    const short = Object.fromEntries(names.map(({ name }) => [name, clip(row[name])]));
    size += Buffer.byteLength(JSON.stringify(short));
    if (size > keptBytes) break;
    kept.push(short);
  }
  return { columns: names, rows: kept, rowCount: rows.length };
}

const detailFields = ['reason', 'keyword', 'detail', 'tables', 'table', 'column', 'allowed', 'groups', 'queryExecutionId'];
const describeError = error => detailFields.filter(field => error[field] !== undefined)
  .map(field => ({ field, message: [error[field]].flat().map(String).join(', ') }));

function checkRequest({ revision, kind, id, sql, dimensions }) {
  const listed = Object.hasOwn(elements, kind ?? '');
  if (!revisionPattern.test(revision ?? '') || (!listed && kind !== 'sql')
    || (listed ? typeof id !== 'string' || !id || id.length > 64 || sql !== undefined
      : id !== undefined || typeof sql !== 'string' || !sql.trim() || sql.length > 20_000)
    || (dimensions !== undefined && (kind !== 'metric' || !Array.isArray(dimensions) || dimensions.length > 32
      || new Set(dimensions).size !== dimensions.length
      || !dimensions.every(item => typeof item === 'string' && identifier.test(item))))) fail('BAD_REQUEST');
}

// scopedSql runs statements as the caller (mcp/scoped-sql.mjs). limitSql counts a trial like an execute_sql call.
export function createTrials({ semantic, scopedSql, limitSql = async () => {}, now = () => new Date() }) {
  async function run({ domainId, payload, identity, grants, groups, record = {} }) {
    checkRequest(payload);
    if (!scopedSql.available) fail('NOT_IMPLEMENTED');
    const { revision, kind, id } = payload;
    Object.assign(record, { revision, kind, ...(id ? { id } : {}) });
    const caller = scopedSql.access(identity, grants, domainId, groups);
    if (caller.access) record.dataAccess = caller.access;
    const { stored, model, blocked, unbound, plants } = await semantic.guarded(domainId, revision, caller.values);
    const element = kind === 'sql' ? null : stored[elements[kind]]?.find(item => item.id === id);
    if (kind !== 'sql' && !element) fail('NOT_FOUND');
    if (payload.dimensions?.some(item => !element.dimensions?.includes(item))) fail('BAD_REQUEST');
    await limitSql(identity, record);

    const dimensions = kind === 'metric' ? payload.dimensions ?? (element.dimensions ?? []).filter(ownColumn) : undefined;
    const outcome = { kind, ...(id ? { id } : {}), revision, at: now().toISOString(),
      by: { issuer: identity.issuer, subject: identity.subject }, ...(dimensions ? { dimensions } : {}) };
    let sql = kind === 'metric' ? undefined : element?.sql ?? payload.sql;
    const keep = async fields => {
      if (!element) return;
      // The result stands when only its copy for reviewers cannot be saved.
      await semantic.recordTrial(domainId, { ...outcome, ...(dimensions && sql ? { sql } : {}),
        definition: definition(stored, kind, id), ...fields }).catch(() => { record.stored = false; });
    };
    try {
      if (kind === 'metric') {
        const source = model.sources.find(item => item.id === element.source);
        if (!source) throw Object.assign(new SageError('SQL_TABLE_FORBIDDEN'), { tables: blocked });
        const scopes = Object.fromEntries((model.scopes ?? []).map(scope => [scope.id, caller.values]));
        sql = metricSql(element, source, { dimensions, grants: scopes });
      }
      const result = await scopedSql.execute(sql, { model, database: stored.sources[0].database, identity, caller, maxRows: trialRows });
      const { columns, bytesScanned, executionMs = null, queryExecutionId, check } = result;
      const rows = result.rows.slice(0, trialRows);
      // The LIMIT of a metric hides whether more groups exist.
      const truncated = result.truncated || result.rows.length > rows.length || (kind === 'metric' && rows.length === trialRows);
      Object.assign(record, { queryExecutionId, bytesScanned, rows: rows.length, tables: check?.tables });
      // A table without a confirmed row scope may hold rows of every scope value.
      const values = check?.tables?.some(table => unbound.includes(table)) ? plants
        : [...new Set(Object.values(check?.scopes ?? {}).flatMap(scopes => Object.values(scopes)).flat())];
      const summary = { status: 'succeeded', truncated, bytesScanned, executionMs, queryExecutionId };
      await keep({ ...summary, ...preview({ columns, rows }), values });
      return { ...outcome, ...summary, sql, columns, rows };
    } catch (error) {
      if (!(error instanceof SageError)) fail('TOOL_UNAVAILABLE');
      error.details ??= describeError(error);
      if (error.queryExecutionId) record.queryExecutionId = error.queryExecutionId;
      // Access and rate errors say nothing about the element.
      if (error.code.startsWith('SQL_')) {
        await keep({ status: 'failed', errorCode: error.code, details: error.details.filter(({ field }) => field !== 'allowed') });
      }
      throw error;
    }
  }

  // The latest trial of every element, newest first. current names the pointers whose element still has the tried
  // definition. Rows are shown only to viewers whose grants cover every scope value the trial read.
  async function list({ domainId, grants }) {
    const { trials, pointers } = await semantic.trials(domainId);
    const visible = new Set(grants.filter(grant => grant.domainId === domainId && permits(grant, 'ontologies.read'))
      .flatMap(grant => grant.plants));
    return { trials: trials.map(({ definition: tried, values = [], rows, ...trial }) => ({ ...trial,
      current: Object.entries(pointers).filter(([, model]) => definition(model, trial.kind, trial.id) === tried).map(([name]) => name),
      ...(rows === undefined ? {} : values.every(value => visible.has(value)) ? { rows } : { rowsHidden: true })
    })).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)) };
  }

  return { run, list };
}
