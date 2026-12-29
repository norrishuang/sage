// Trial runs: executes a metric, a verified query or ad-hoc SQL of one stored revision under the caller's own row
// scope, before a review. The latest result of each element is kept so reviewers can see what it returned.
import { createHash } from 'node:crypto';
import { permits } from '../authz/identity.mjs';
import { fail, SageError } from '../errors.mjs';
import { tableKey } from './draft-guard.mjs';
import { compileMetricQuery, readMetricResult } from './metric-compiler.mjs';
import { metricExpression, parseReference, timeGrains } from './metric-definition.mjs';

export const trialRows = 50;
// What is kept with the semantic state. The caller gets the complete result.
const keptRows = 10;
const keptColumns = 30;
const keptCell = 200;
const keptBytes = 8 * 1024;
const elements = { metric: 'metrics', verifiedQuery: 'verifiedQueries' };
const revisionPattern = /^[a-f0-9]{64}$/;

// Metric trials compile through the metric compiler, so they read joined dimensions and filters the way
// query_metric does. Without a choice, a trial groups by the dimensions on the metric's own table.
const ownColumn = reference => !parseReference(reference)?.concept;

// A chosen grain buckets the metric's time dimension, which is added to the groups when it is not among them.
function groupBy(metric, dimensions, grain) {
  if (!grain) return dimensions;
  if (!metric.timeDimension) throw Object.assign(new SageError('METRIC_GRAIN_NOT_ALLOWED'), { detail: 'grain:' + grain });
  const time = { dimension: metric.timeDimension, grain };
  return dimensions.includes(metric.timeDimension) ? dimensions.map(item => item === metric.timeDimension ? time : item)
    : [...dimensions, time];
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

const timeBound = value => value === undefined || (typeof value === 'string' && value.length >= 1 && value.length <= 40);
const timeRangeFits = range => range !== null && typeof range === 'object' && !Array.isArray(range)
  && Object.keys(range).every(key => ['from', 'to'].includes(key)) && (range.from !== undefined || range.to !== undefined)
  && timeBound(range.from) && timeBound(range.to);

function checkRequest({ revision, kind, id, sql, dimensions, grain, timeRange }) {
  const listed = Object.hasOwn(elements, kind ?? '');
  if (!revisionPattern.test(revision ?? '') || (!listed && kind !== 'sql')
    || (listed ? typeof id !== 'string' || !id || id.length > 64 || sql !== undefined
      : id !== undefined || typeof sql !== 'string' || !sql.trim() || sql.length > 20_000)
    || (dimensions !== undefined && (kind !== 'metric' || !Array.isArray(dimensions) || dimensions.length > 32
      || new Set(dimensions).size !== dimensions.length
      || !dimensions.every(item => parseReference(item))))
    || (grain !== undefined && (kind !== 'metric' || !timeGrains.includes(grain)))
    || (timeRange !== undefined && (kind !== 'metric' || !timeRangeFits(timeRange)))) fail('BAD_REQUEST');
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
    const { grain, timeRange } = payload;
    const outcome = { kind, ...(id ? { id } : {}), revision, at: now().toISOString(),
      by: { issuer: identity.issuer, subject: identity.subject }, ...(dimensions ? { dimensions } : {}),
      ...(grain ? { grain } : {}), ...(timeRange ? { timeRange } : {}) };
    let sql = kind === 'metric' ? undefined : element?.sql ?? payload.sql;
    let compiled;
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
        try {
          compiled = compileMetricQuery(model, { metrics: [id], groupBy: groupBy(element, dimensions, grain), limit: trialRows,
            ...(timeRange ? { timeRange } : {}) }, { scopeValues: caller.values });
        } catch (error) {
          // A joined table that the guard left out looks unreachable to the compiler.
          if (error.code === 'METRIC_DIMENSION_UNREACHABLE' && blocked.length) throw Object.assign(new SageError('SQL_TABLE_FORBIDDEN'), { tables: blocked });
          throw error;
        }
        sql = compiled.sql;
      }
      const executed = await scopedSql.execute(sql, { model, database: stored.sources[0].database, identity, caller, maxRows: trialRows });
      let result = executed;
      try {
        if (compiled) result = readMetricResult(compiled, executed);
      } catch (error) {
        throw Object.assign(error, { queryExecutionId: executed.queryExecutionId });
      }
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
      if (error.code.startsWith('SQL_') || error.code.startsWith('METRIC_')) {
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
