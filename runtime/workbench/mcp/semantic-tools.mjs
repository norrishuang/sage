// MCP tools over approved semantic models: discover Contexts, retrieve context for a question,
// describe tables and run agent-written SQL under the caller's row scope.
import { z } from 'zod';
import { SageError } from '../errors.mjs';
import { permitted } from '../authz/identity.mjs';
import { allowedTables, askValues, createScopedSql, scopeGrants } from './scoped-sql.mjs';
import { readMetricResult } from '../semantic/metric-compiler.mjs';
import { filterOperators, timeGrains } from '../semantic/metric-definition.mjs';
import { compileForCaller, metricCatalog } from '../semantic/metric-query.mjs';

const contextId = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const target = z.enum(['approved', 'draft']).optional()
  .describe('The model revision to use. Default: approved. draft is limited to editors of the Context, for checks before a review.');
const readOnly = { readOnlyHint: true, openWorldHint: false };
const reference = z.string().regex(/^(?:[A-Z][A-Za-z0-9]{0,63}\.)?[a-z_][a-z0-9_]{0,127}$/);
const literal = z.union([z.string().max(1000), z.number().finite()]);
// Mirrors the request of semantic/metric-compiler.mjs, which checks it again.
const metricRequest = {
  metrics: z.array(z.string().min(1).max(64)).min(1).max(16).describe('Metric ids from search_context.'),
  groupBy: z.array(z.union([reference, z.object({ dimension: reference, grain: z.enum(timeGrains).optional() }).strict()])).max(16).optional()
    .describe('Dimensions of every listed metric; a grain applies to the time dimension only.'),
  filters: z.array(z.object({ dimension: reference, op: z.enum(filterOperators), value: literal.optional(),
    values: z.array(literal).max(100).optional() }).strict()).max(32).optional(),
  timeRange: z.object({ from: z.string().max(40).optional(), to: z.string().max(40).optional() }).strict().optional()
    .describe('On the time dimension of the metrics: from inclusive, to exclusive.'),
  limit: z.number().int().min(1).max(1000).optional().describe('Default 100.'),
  scopeValues: z.record(z.string(), z.array(z.string().max(200)).min(1).max(100)).optional()
    .describe('Narrow a row scope to some of the allowed scope values. Never widens them.'),
  dry: z.boolean().optional().describe('Compile only: return the SQL without running it.')
};

// Codes an agent can act on. Everything else becomes TOOL_UNAVAILABLE without detail.
const agentErrors = {
  FORBIDDEN: 'The Context is not authorized for this identity.',
  NO_SEMANTIC_MODEL: 'The Context has no approved semantic model yet.',
  NO_DRAFT: 'The Context has no draft semantic model.',
  RELEASE_STALE: 'The semantic model changed. Call search_context again.',
  NOT_FOUND: 'The table is not part of the approved semantic model.',
  SQL_REJECTED: 'Send exactly one read-only SELECT statement without comments.',
  SQL_INVALID: 'Athena could not compile the statement. Fix it using detail.',
  SQL_TABLE_FORBIDDEN: 'The statement reads tables outside the approved semantic model.',
  SQL_SCOPE_REQUIRED: 'Filter the listed table by the allowed scope values.',
  SQL_PLAN_INVALID: 'The statement could not be checked. Simplify it and retry.',
  SQL_TIMEOUT: 'The query exceeded the time limit. Narrow the filters or aggregate.',
  SQL_SCAN_LIMIT: 'The query exceeded the scan limit. Filter partitions or aggregate.',
  SQL_FAILED: 'Athena could not run the statement. Fix it using detail.',
  ACCESS_AMBIGUOUS: 'More than one access group of this identity covers the Context. An administrator must leave one.',
  ACCESS_UNAVAILABLE: 'The data role of this identity is unavailable. Retry later.',
  RATE_LIMITED: 'This identity sent too many queries. Retry after retryAfter seconds.',
  BAD_REQUEST: 'The metric request is malformed. Fix the field named in detail.',
  METRIC_NOT_FOUND: 'The metric is not in this revision. Use a metric id from search_context.',
  METRIC_DEFINITION_INVALID: 'The metric definition cannot be compiled. Write SQL with execute_sql instead.',
  METRIC_MIXED_BASE: 'The metrics do not share one base table or their filters conflict. Query them one at a time.',
  METRIC_DIMENSION_NOT_ALLOWED: 'The dimension is not allowed for every listed metric. Use the dimensions search_context lists.',
  METRIC_DIMENSION_UNREACHABLE: 'No declared relationship reaches the dimension from the metric. Use the dimensions search_context lists.',
  METRIC_AMBIGUOUS_JOIN: 'More than one relationship path reaches the dimension. Choose another dimension or write SQL.',
  METRIC_FAN_OUT: 'The dimension needs a one-to-many join that would count rows twice. Choose another dimension or write SQL.',
  METRIC_FAN_OUT_DETECTED: 'The joined result repeated base rows, so the metric would be counted twice. Group by fewer joined dimensions or write SQL.',
  METRIC_GRAIN_NOT_ALLOWED: 'The time grain does not apply. Use a grain from the metric timeGrains on its time dimension.',
  METRIC_FILTER_INVALID: 'A filter or time range does not fit the column type. Fix it using detail.'
};
const errorFields = ['reason', 'detail', 'tables', 'table', 'column', 'allowed', 'groups', 'retryAfter'];

export function createSemanticTools({ semantic, retrieval, executor, catalog, dataAccess, limitSql = async () => {}, audit = () => {} }) {
  const indexes = new Map();
  const scoped = createScopedSql({ executor, dataAccess });

  async function approved(domain, grants, expected, domains = catalog.domains) {
    if (!domains.some(item => item.id === domain) || !permitted(grants, domain, 'ask')) {
      throw new SageError('FORBIDDEN');
    }
    const current = await semantic.approved(domain);
    if (!current) throw new SageError('NO_SEMANTIC_MODEL');
    if (expected !== undefined && expected !== current.revision) throw new SageError('RELEASE_STALE');
    let index = indexes.get(current.revision);
    if (!index) {
      index = retrieval.buildIndex(current.model);
      indexes.set(current.revision, index);
      if (indexes.size > 32) indexes.delete(indexes.keys().next().value);
    }
    return { ...current, index };
  }

  // Opens the requested revision for the caller. A draft is limited to editors, and to the tables and row scopes that
  // the approved revision and the Context configuration confirm.
  async function open({ domain, target: requested, grants, expected, known, values }) {
    if (requested !== 'draft') return approved(domain, grants, expected, known);
    if (!known.some(item => item.id === domain) || !permitted(grants, domain, 'ask')
      || !permitted(grants, domain, 'ontologies.write')) throw new SageError('FORBIDDEN');
    const draft = await semantic.draft(domain, values());
    if (!draft) throw new SageError('NO_DRAFT');
    if (expected !== undefined && expected !== draft.revision) throw new SageError('RELEASE_STALE');
    if (!draft.model.sources.length) throw Object.assign(new SageError('SQL_TABLE_FORBIDDEN'), { tables: draft.blocked });
    return { ...draft, approvedAt: null, get index() { return retrieval.buildIndex(draft.model); } };
  }

  function wrap(action, requestId, callback) {
    return async input => {
      const event = { action, requestId, contextId: input.contextId };
      try {
        const result = await callback(input, event);
        audit({ ...event, outcome: 'ok' });
        return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        const code = error instanceof SageError && Object.hasOwn(agentErrors, error.code) ? error.code : 'TOOL_UNAVAILABLE';
        const details = Object.fromEntries(errorFields.filter(field => error?.[field] !== undefined)
          .map(field => [field, error[field]]));
        audit({ ...event, outcome: 'error', errorCode: code, ...(details.reason ? { reason: details.reason } : {}) });
        const body = { error: { code, message: agentErrors[code] ?? 'The governed tool is unavailable.',
          ...(code === 'TOOL_UNAVAILABLE' ? {} : details) } };
        return { isError: true, structuredContent: body, content: [{ type: 'text', text: JSON.stringify(body) }] };
      }
    };
  }

  // requestCatalog and groups: the effective catalog and access groups of the request (static plus managed).
  function register(server, { grants, identity, requestId, catalog: requestCatalog = catalog, groups }) {
    const known = requestCatalog.domains;
    server.registerTool('list_contexts', {
      description: 'List the Contexts (business domains) this identity may query, with the approved semantic model revision, '
        + 'row scopes and the scope values the identity may read (none when the Context has no row-level dimension). A Context with accessError cannot be queried.',
      inputSchema: {}, annotations: readOnly
    }, wrap('mcp.list_contexts', requestId, async () => {
      const contexts = [];
      for (const domain of known) {
        if (!permitted(grants, domain.id, 'ask')) continue;
        let values = [];
        let accessError;
        try {
          ({ values } = scoped.access(identity, grants, domain.id, groups));
        } catch (error) {
          if (!(error instanceof SageError) || !Object.hasOwn(agentErrors, error.code)) throw error;
          accessError = { code: error.code, message: agentErrors[error.code], ...(error.groups ? { groups: error.groups } : {}) };
        }
        const current = await semantic.approved(domain.id).catch(() => null);
        contexts.push({ contextId: domain.id, name: domain.name, aliases: domain.aliases.slice(0, 10),
          revision: current?.revision ?? null, approvedAt: current?.approvedAt ?? null,
          scopes: (current?.model.scopes ?? []).map(({ id, label }) => ({ id, label, allowedValues: values })),
          tables: current?.model.sources.length ?? 0, metrics: current?.model.metrics?.length ?? 0,
          ...(accessError ? { accessError } : {}) });
      }
      return { contexts };
    }));

    server.registerTool('search_context', {
      description: 'Return the tables, columns, join paths, metrics, verified queries, SOP clauses and row-scope '
        + 'columns relevant to a natural-language question, from the approved semantic model. Call this before '
        + 'writing SQL and pass the returned revision to execute_sql.',
      inputSchema: { contextId, question: z.string().min(1).max(2000), target }, annotations: readOnly
    }, wrap('mcp.search_context', requestId, async ({ contextId: domain, question, target }, event) => {
      if (target === 'draft') event.target = target;
      const current = await open({ domain, target, grants, known, values: () => scoped.access(identity, grants, domain, groups).values });
      event.revision = current.revision;
      const { values, access } = scoped.access(identity, grants, domain, groups);
      if (access) event.dataAccess = access;
      const { domain: summary, ...context } = retrieval.searchContext(current.index, question);
      event.matched = context.matched?.length ?? 0;
      return { contextId: domain, revision: current.revision, approvedAt: current.approvedAt,
        ...(target === 'draft' ? { target } : {}), sqlDialect: 'Amazon Athena engine version 3 (Trino SQL)',
        allowedScopeValues: scopeGrants(current.model, values), context: summary, ...context,
        // How query_metric can group and filter each offered metric, including dimensions reached through relationships.
        metrics: (context.metrics ?? []).map(metric => {
          const [query] = metricCatalog(current.model, [metric.id]);
          return query ? { ...metric, query: { dimensions: query.dimensions,
            ...query.timeDimension ? { timeDimension: query.timeDimension, timeGrains: query.timeGrains } : {} } } : metric;
        }),
        rules: [
          ...(context.metrics?.length ? ['When a listed metric answers the question, call query_metric with its id, dimensions and filters instead of writing SQL.'] : []),
          'Send one SELECT statement. Qualify tables as "database"."table".',
          ...(current.model.scopes?.length ? ['Every table with a row scope column must be filtered to allowed scope values, for example WHERE plant_id IN (\'EAST\').'] : []),
          'Results are capped at 1000 rows. Aggregate in SQL instead of returning raw rows.',
          'Use metric expressions as given. Content with origin llm or scan is unconfirmed; prefer human content.'
        ] };
    }));

    server.registerTool('describe_table', {
      description: 'Return every column of one table in the approved semantic model with types, roles, '
        + 'descriptions, sample values and relationships.',
      inputSchema: { contextId, table: z.string().min(1).max(200), target }, annotations: readOnly
    }, wrap('mcp.describe_table', requestId, async ({ contextId: domain, table, target }, event) => {
      if (target === 'draft') event.target = target;
      const current = await open({ domain, target, grants, known, values: () => askValues(grants, domain) });
      const entry = retrieval.describeTable(current.index, table);
      if (!entry) throw new SageError('NOT_FOUND');
      event.revision = current.revision;
      return { contextId: domain, revision: current.revision, table: entry };
    }));

    server.registerTool('execute_sql', {
      description: 'Run one read-only Athena SELECT over the approved tables of a Context. The server checks the '
        + 'statement with Athena EXPLAIN, rejects tables outside the model and requires filters on row scope columns, if any, then '
        + 'returns up to 1000 rows with the Athena query execution ID.',
      inputSchema: { contextId, sql: z.string().min(1).max(20000), revision: revision.optional(), target },
      annotations: readOnly
    }, wrap('mcp.execute_sql', requestId, async ({ contextId: domain, sql, revision: expected, target }, event) => {
      if (target === 'draft') event.target = target;
      if (!executor) throw new SageError('TOOL_UNAVAILABLE');
      await limitSql(identity, event);
      const current = await open({ domain, target, grants, expected, known, values: () => scoped.access(identity, grants, domain, groups).values });
      event.revision = current.revision;
      const caller = scoped.access(identity, grants, domain, groups);
      const { access } = caller;
      if (access) event.dataAccess = access;
      const result = await scoped.execute(sql, { model: current.model, identity, caller });
      Object.assign(event, { queryExecutionId: result.queryExecutionId, bytesScanned: result.bytesScanned,
        rows: result.rows.length, tables: result.check?.tables });
      return { contextId: domain, revision: current.revision, ...result, ...(access ? { dataAccess: access } : {}) };
    }));

    server.registerTool('query_metric', {
      description: 'Compute metrics of the approved semantic model deterministically: the server compiles the metrics, '
        + 'group-by dimensions, filters and time range into one Athena statement along declared relationships, adds the '
        + 'row scope filters, checks it with Athena EXPLAIN and runs it like execute_sql. Prefer this to writing SQL when a '
        + 'metric from search_context answers the question. dry returns the compiled SQL without running it.',
      inputSchema: { contextId, ...metricRequest, revision: revision.optional(), target }, annotations: readOnly
    }, wrap('mcp.query_metric', requestId, async ({ contextId: domain, revision: expected, target, scopeValues: narrow, dry, ...request }, event) => {
      if (target === 'draft') event.target = target;
      Object.assign(event, { metrics: request.metrics, ...(dry ? { dry } : {}) });
      if (!executor && !dry) throw new SageError('TOOL_UNAVAILABLE');
      // Compiling reads nothing, so only a run counts against the SQL rate limit.
      if (!dry) await limitSql(identity, event);
      const current = await open({ domain, target, grants, expected, known, values: () => scoped.access(identity, grants, domain, groups).values });
      event.revision = current.revision;
      const caller = scoped.access(identity, grants, domain, groups);
      const { access } = caller;
      if (access) event.dataAccess = access;
      let compiled;
      try {
        compiled = compileForCaller(current.model, request, { values: caller.values, narrow });
      } catch (error) {
        // A joined table that the draft guard left out looks unreachable to the compiler.
        if (error.code === 'METRIC_DIMENSION_UNREACHABLE' && current.blocked?.length) {
          throw Object.assign(new SageError('SQL_TABLE_FORBIDDEN'), { tables: current.blocked });
        }
        throw error;
      }
      const head = { contextId: domain, revision: current.revision, ...(target === 'draft' ? { target } : {}),
        metrics: compiled.metrics, sql: compiled.sql, parameters: compiled.parameters, warnings: compiled.warnings };
      if (dry) return { ...head, dry: true, columns: compiled.columns.filter(({ kind }) => kind !== 'check') };
      const executed = await scoped.execute(compiled.sql, { model: current.model, identity, caller });
      Object.assign(event, { queryExecutionId: executed.queryExecutionId, bytesScanned: executed.bytesScanned, tables: executed.check?.tables });
      const result = readMetricResult(compiled, executed);
      event.rows = result.rows.length;
      return { ...head, ...result, ...(access ? { dataAccess: access } : {}) };
    }));
  }

  return { register, allowedTables };
}
