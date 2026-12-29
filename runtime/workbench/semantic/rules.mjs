// Business rules: SQL assertions that return violating rows. They run with the service identity over the full data of
// the Context, inside the governed workgroup and its scan limit. Samples reach only viewers who could read every row.
import { createHash, randomUUID } from 'node:crypto';
import { permits } from '../authz/identity.mjs';
import { fail, SageError } from '../errors.mjs';
import { allowedTables } from '../mcp/scoped-sql.mjs';
import { lexicalCheck } from '../mcp/sql-guard.mjs';
import { tableKey } from './draft-guard.mjs';

export const sampleLimit = 5;
export const dryRunRows = 1000;
const keptCell = 200;
const concurrency = 4;
const revisionPattern = /^[a-f0-9]{64}$/;
const rulePattern = /^[a-z][A-Za-z0-9]{0,63}$/;
const runPattern = /^[a-f0-9-]{36}$/;

const quoted = name => '"' + name + '"';
const tableOf = source => quoted(source.database) + '.' + quoted(source.table);
const column = (alias, name) => quoted(alias) + '.' + quoted(name);

function literal(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : fail('BAD_REQUEST');
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return "'" + String(value).replaceAll("'", "''") + "'";
}

// The columns that identify a violating row in samples: the concept key of the table, else its identifier columns.
export function keyColumns(rule, model) {
  if (rule.kind === 'unique' || rule.kind === 'custom_sql') return rule.columns ?? [];
  const concept = model.concepts?.find(item => item.source === rule.source);
  const identifiers = model.sources.find(item => item.id === rule.source)?.columns
    .filter(item => item.role === 'identifier').map(item => item.name) ?? [];
  return concept?.key ?? (identifiers.length ? identifiers.slice(0, 8) : rule.columns);
}

const forbidden = table => Object.assign(new SageError('SQL_TABLE_FORBIDDEN'), { tables: [table] });

// One statement per rule: the violation count and the smallest few sample keys, in one scan with bounded memory.
// subset: check only the first dryRunRows rows of the rule's table, or the first dryRunRows violations of custom SQL.
// tables names a source the model lacks, for the error.
export function ruleSql(rule, model, { subset = false, tables = id => id } = {}) {
  const sources = new Map(model.sources.map(source => [source.id, source]));
  const find = id => {
    if (!sources.has(id)) throw forbidden(tables(id));
    return sources.get(id);
  };
  const params = rule.params ?? {};
  const columns = rule.columns ?? [];
  const keys = keyColumns(rule, model);
  const sample = names => (names.length ? 'ARRAY[' + names.map(name => 'CAST(' + name + ' AS varchar)').join(', ') + ']'
    : 'CAST(ARRAY[] AS array(varchar))') + ' AS "sample"';
  const t = name => column('t', name);
  let inner;
  if (rule.kind === 'custom_sql') {
    const checked = lexicalCheck(params.sql);
    inner = 'SELECT ' + sample(columns.map(name => column('custom', name))) + ' FROM (' + checked + ') AS "custom"'
      + (subset ? ' LIMIT ' + dryRunRows : '');
  } else {
    const source = find(rule.source);
    const from = 'FROM ' + (subset ? '(SELECT * FROM ' + tableOf(source) + ' LIMIT ' + dryRunRows + ')' : tableOf(source)) + ' AS "t"';
    const present = columns.map(name => t(name) + ' IS NOT NULL').join(' AND ');
    const where = {
      not_null: () => columns.map(name => t(name) + ' IS NULL').join(' OR '),
      accepted_values: () => t(columns[0]) + ' NOT IN (' + params.values.map(literal).join(', ') + ')',
      range: () => [params.min !== undefined && t(columns[0]) + ' < ' + literal(params.min),
        params.max !== undefined && t(columns[0]) + ' > ' + literal(params.max)].filter(Boolean).join(' OR '),
      reference: () => {
        const target = find(params.reference.source);
        return present + ' AND NOT EXISTS (SELECT 1 FROM ' + tableOf(target) + ' AS "r" WHERE '
          + params.reference.columns.map((name, index) => column('r', name) + ' = ' + t(columns[index])).join(' AND ') + ')';
      }
    };
    inner = rule.kind === 'unique'
      ? 'SELECT ' + sample(columns.map(t)) + ' ' + from + ' WHERE ' + present
        + ' GROUP BY ' + columns.map(t).join(', ') + ' HAVING COUNT(*) > 1'
      : 'SELECT ' + sample(keys.map(t)) + ' ' + from + ' WHERE ' + where[rule.kind]();
  }
  const sql = 'SELECT COUNT(*) AS "violations", json_format(CAST(min_by("sample", json_format(CAST("sample" AS JSON)), '
    + sampleLimit + ') AS JSON)) AS "samples"\nFROM (\n' + inner + '\n) AS "violations"';
  return { sql, keys: rule.kind === 'unique' ? columns : keys };
}

// The part of a rule that decides its result. A result counts for every revision with the same definition.
export function ruleDefinition(rule, model) {
  const table = id => {
    const source = model.sources.find(item => item.id === id);
    return source ? tableKey(source) : id;
  };
  const reference = rule.params?.reference;
  const parts = [rule.kind, rule.source && table(rule.source), rule.columns ?? [], { ...rule.params,
    ...(reference ? { reference: { ...reference, source: table(reference.source) } } : {}) }, keyColumns(rule, model)];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

const clip = value => typeof value === 'string' && value.length > keptCell ? value.slice(0, keptCell) + '…' : value;
const detailFields = ['reason', 'keyword', 'detail', 'tables', 'table', 'column', 'queryExecutionId'];
const describeError = error => detailFields.filter(field => error[field] !== undefined)
  .map(field => ({ field, message: [error[field]].flat().map(String).join(', ') }));

function readSamples(text, keys) {
  if (text === null || text === undefined) return [];
  try {
    const parsed = JSON.parse(text);
    // Athena formats min_by(array, key, n) as an array of arrays; older fakes sent each sample as JSON text.
    return parsed.slice(0, sampleLimit).map(item => Array.isArray(item) ? item : JSON.parse(item))
      .filter(values => Array.isArray(values) && values.length)
      .map(values => Object.fromEntries(keys.map((key, index) => [key, clip(values[index] ?? null)])));
  } catch {
    throw Object.assign(new SageError('SQL_FAILED'), { detail: 'Athena returned an unexpected result.' });
  }
}

// Runs rules of one model and returns one result per rule, in the order given. model: the revision as the guard limits
// it, so a rule cannot read a table the Context does not confirm. stored: the revision as saved, for definitions.
export async function runRules({ executor, model, stored = model, rules, subset = false }) {
  const grants = Object.fromEntries((model.scopes ?? []).map(scope => [scope.id, '*']));
  const tables = id => {
    const source = stored.sources.find(item => item.id === id);
    return source ? tableKey(source) : id;
  };
  const options = { database: stored.sources[0].database, allowedTables: allowedTables(model), grants, maxRows: 2 };
  async function check(rule) {
    const base = { ruleId: rule.id, kind: rule.kind, severity: rule.severity, status: rule.status,
      definition: ruleDefinition(rule, stored) };
    try {
      const { sql, keys } = ruleSql(rule, model, { subset, tables });
      const result = await executor.execute(sql, options);
      const row = result.rows[0];
      const violations = Number(row?.violations);
      if (!row || !Number.isSafeInteger(violations)) throw Object.assign(new SageError('SQL_FAILED'), { detail: 'Athena returned an unexpected result.' });
      return { ...base, outcome: violations ? 'violated' : 'passed', violations, keyColumns: keys,
        samples: readSamples(row.samples, keys), bytesScanned: result.bytesScanned ?? 0, executionMs: result.executionMs ?? null,
        queryExecutionId: result.queryExecutionId };
    } catch (error) {
      const known = error instanceof SageError && (error.code.startsWith('SQL_') || error.code === 'BAD_REQUEST');
      return { ...base, outcome: 'error', errorCode: known ? error.code : 'TOOL_UNAVAILABLE',
        details: known ? describeError(error) : [], ...(error?.queryExecutionId ? { queryExecutionId: error.queryExecutionId } : {}) };
    }
  }
  const results = new Array(rules.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, rules.length) }, async () => {
    while (next < rules.length) {
      const index = next++;
      results[index] = await check(rules[index]);
    }
  }));
  return results;
}

// Editors, reviewers and administrators see samples when their scope values cover every value the check read.
export function showsSamples(grants, domainId, values) {
  const viewer = grants.filter(grant => grant.domainId === domainId
    && (permits(grant, 'ontologies.write') || permits(grant, 'candidates.review')));
  const covered = new Set(viewer.flatMap(grant => grant.plants ?? []));
  return viewer.length > 0 && values.every(value => covered.has(value));
}

export const trimResults = (results, show) => results.map(({ samples, ...result }) =>
  samples === undefined ? result : show ? { ...result, samples } : { ...result, samplesHidden: true });

function summarize(results) {
  const count = outcome => results.filter(item => item.outcome === outcome).length;
  return { rules: results.length, passed: count('passed'), violated: count('violated'), error: count('error'),
    // Error rules that failed or could not be checked; a release gate fails closed on both.
    blocking: results.filter(item => item.severity === 'error' && item.outcome !== 'passed').length };
}

// limitSql counts one run or dry run like one execute_sql call.
export function createRules({ semantic, executor, limitSql = async () => {}, now = () => new Date(), newId = randomUUID }) {
  async function load(domainId, revision) {
    if (!executor) fail('NOT_IMPLEMENTED');
    const { stored, model, plants } = await semantic.guarded(domainId, revision, '*');
    return { stored, model, values: plants };
  }

  // Runs the selected rules of one revision and records the run. Returns every result with its samples untrimmed,
  // so callers trim them for their viewer. select picks rules when ruleIds is absent: active rules by default.
  async function execute({ domainId, revision, ruleIds, select = rule => rule.status === 'active', by = null, trigger = 'manual' }) {
    const { stored, model, values } = await load(domainId, revision);
    const all = stored.rules ?? [];
    const rules = ruleIds ? ruleIds.map(id => all.find(rule => rule.id === id) ?? fail('NOT_FOUND')) : all.filter(select);
    const at = now().toISOString();
    const results = await runRules({ executor, model, stored, rules });
    const run = { id: newId(), revision, trigger, at, finishedAt: now().toISOString(), by, values,
      counts: summarize(results), bytesScanned: results.reduce((sum, item) => sum + (item.bytesScanned ?? 0), 0) };
    await semantic.recordRuleRun(domainId, { ...run, results });
    return { ...run, results };
  }

  function checkRevision(payload) {
    if (!revisionPattern.test(payload.revision ?? '')) fail('BAD_REQUEST');
  }

  async function run({ domainId, payload, identity, grants, record = {} }) {
    checkRevision(payload);
    const { ruleIds } = payload;
    if (ruleIds !== undefined && (!Array.isArray(ruleIds) || !ruleIds.length || ruleIds.length > 256
      || new Set(ruleIds).size !== ruleIds.length || !ruleIds.every(id => typeof id === 'string' && rulePattern.test(id)))) fail('BAD_REQUEST');
    if (!executor) fail('NOT_IMPLEMENTED');
    Object.assign(record, { revision: payload.revision });
    await limitSql(identity, record);
    const result = await execute({ domainId, revision: payload.revision, ruleIds,
      by: { issuer: identity.issuer, subject: identity.subject } });
    Object.assign(record, { ruleRun: result.id, counts: result.counts, bytesScanned: result.bytesScanned });
    return { ...result, results: trimResults(result.results, showsSamples(grants, domainId, result.values)) };
  }

  // One rule on a subset of its table, while it is being written. Nothing is recorded.
  async function dryRun({ domainId, ruleId, payload, identity, grants, record = {} }) {
    checkRevision(payload);
    if (!rulePattern.test(ruleId ?? '')) fail('BAD_REQUEST');
    Object.assign(record, { revision: payload.revision, ruleId });
    const { stored, model, values } = await load(domainId, payload.revision);
    const rule = stored.rules?.find(item => item.id === ruleId) ?? fail('NOT_FOUND');
    await limitSql(identity, record);
    const [result] = await runRules({ executor, model, stored, rules: [rule], subset: true });
    Object.assign(record, { outcome: result.outcome, bytesScanned: result.bytesScanned, queryExecutionId: result.queryExecutionId });
    return { revision: payload.revision, at: now().toISOString(),
      subset: { rows: dryRunRows, of: rule.kind === 'custom_sql' ? 'violations' : 'table' },
      ...trimResults([result], showsSamples(grants, domainId, values))[0] };
  }

  // Run summaries, newest first. They carry no samples.
  const list = async ({ domainId }) => ({ runs: await semantic.ruleRuns(domainId) });

  async function detail({ domainId, runId, grants }) {
    if (!runPattern.test(runId ?? '')) fail('NOT_FOUND');
    const found = await semantic.ruleRun(domainId, runId);
    const current = semantic.plants ? await semantic.plants(domainId) : [];
    return { run: { ...found, results: trimResults(found.results,
      showsSamples(grants, domainId, [...new Set([...found.values, ...current])])) } };
  }

  return { execute, run, dryRun, list, detail };
}
