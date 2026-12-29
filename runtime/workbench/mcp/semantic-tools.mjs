// MCP tools over approved semantic models: discover Contexts, retrieve context for a question,
// describe tables and run agent-written SQL under the caller's row scope.
import { z } from 'zod';
import { SageError } from '../errors.mjs';
import { permits, permitted } from '../authz/identity.mjs';

const contextId = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const readOnly = { readOnlyHint: true, openWorldHint: false };

// Codes an agent can act on. Everything else becomes TOOL_UNAVAILABLE without detail.
const agentErrors = {
  FORBIDDEN: 'The Context is not authorized for this identity.',
  NO_SEMANTIC_MODEL: 'The Context has no approved semantic model yet.',
  RELEASE_STALE: 'The approved semantic model changed. Call search_context again.',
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
  RATE_LIMITED: 'This identity sent too many queries. Retry after retryAfter seconds.'
};
const errorFields = ['reason', 'detail', 'tables', 'table', 'column', 'allowed', 'groups', 'retryAfter'];

export function createSemanticTools({ semantic, retrieval, executor, catalog, dataAccess, limitSql = async () => {}, audit = () => {} }) {
  const indexes = new Map();

  // Empty for a Context without a row-level dimension: its models have no scopes, so no filter is required. A model
  // that still has scopes then allows no value and every statement is refused.
  function allowedScopes(grants, domain) {
    return [...new Set(grants.filter(grant => grant.domainId === domain && permits(grant, 'ask'))
      .flatMap(grant => grant.plants))];
  }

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

  // The scope values execute_sql enforces. In group mode only the plants of the resolved group count.
  function effectiveAccess(identity, grants, domain, groups) {
    const values = allowedScopes(grants, domain);
    if (!dataAccess) return { values };
    const resolved = dataAccess.resolve(identity, domain, ...groups ? [groups] : []);
    return { resolved, access: { mode: resolved.mode, groupId: resolved.groupId ?? null },
      values: resolved.mode === 'group' ? values.filter(value => resolved.plants.includes(value)) : values };
  }

  // Every model scope uses the caller's scope values for the domain (for example plants).
  function scopeGrants(model, values) {
    return Object.fromEntries((model.scopes ?? []).map(scope => [scope.id, values]));
  }

  function allowedTables(model) {
    return new Map(model.sources.map(source => [(source.database + '.' + source.table).toLowerCase(),
      { sourceId: source.id, rowScopes: source.rowScopes ?? {} }]));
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
          ({ values } = effectiveAccess(identity, grants, domain.id, groups));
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
      inputSchema: { contextId, question: z.string().min(1).max(2000) }, annotations: readOnly
    }, wrap('mcp.search_context', requestId, async ({ contextId: domain, question }, event) => {
      const current = await approved(domain, grants, undefined, known);
      event.revision = current.revision;
      const { values, access } = effectiveAccess(identity, grants, domain, groups);
      if (access) event.dataAccess = access;
      const { domain: summary, ...context } = retrieval.searchContext(current.index, question);
      event.matched = context.matched?.length ?? 0;
      return { contextId: domain, revision: current.revision, approvedAt: current.approvedAt,
        sqlDialect: 'Amazon Athena engine version 3 (Trino SQL)',
        allowedScopeValues: scopeGrants(current.model, values), context: summary, ...context,
        rules: [
          'Send one SELECT statement. Qualify tables as "database"."table".',
          ...(current.model.scopes?.length ? ['Every table with a row scope column must be filtered to allowed scope values, for example WHERE plant_id IN (\'EAST\').'] : []),
          'Results are capped at 1000 rows. Aggregate in SQL instead of returning raw rows.',
          'Use metric expressions as given. Content with origin llm or scan is unconfirmed; prefer human content.'
        ] };
    }));

    server.registerTool('describe_table', {
      description: 'Return every column of one table in the approved semantic model with types, roles, '
        + 'descriptions, sample values and relationships.',
      inputSchema: { contextId, table: z.string().min(1).max(200) }, annotations: readOnly
    }, wrap('mcp.describe_table', requestId, async ({ contextId: domain, table }, event) => {
      const current = await approved(domain, grants, undefined, known);
      const entry = retrieval.describeTable(current.index, table);
      if (!entry) throw new SageError('NOT_FOUND');
      event.revision = current.revision;
      return { contextId: domain, revision: current.revision, table: entry };
    }));

    server.registerTool('execute_sql', {
      description: 'Run one read-only Athena SELECT over the approved tables of a Context. The server checks the '
        + 'statement with Athena EXPLAIN, rejects tables outside the model and requires filters on row scope columns, if any, then '
        + 'returns up to 1000 rows with the Athena query execution ID.',
      inputSchema: { contextId, sql: z.string().min(1).max(20000), revision: revision.optional() },
      annotations: readOnly
    }, wrap('mcp.execute_sql', requestId, async ({ contextId: domain, sql, revision: expected }, event) => {
      if (!executor) throw new SageError('TOOL_UNAVAILABLE');
      await limitSql(identity, event);
      const current = await approved(domain, grants, expected, known);
      event.revision = current.revision;
      const { values, access, resolved } = effectiveAccess(identity, grants, domain, groups);
      if (access) event.dataAccess = access;
      const connection = resolved?.mode === 'group'
        ? { athena: await dataAccess.athenaFor(identity, resolved), workgroup: resolved.workgroup } : {};
      const result = await executor.execute(sql, { database: current.model.sources[0].database,
        allowedTables: allowedTables(current.model), grants: scopeGrants(current.model, values), ...connection });
      Object.assign(event, { queryExecutionId: result.queryExecutionId, bytesScanned: result.bytesScanned,
        rows: result.rows.length, tables: result.check?.tables });
      return { contextId: domain, revision: current.revision, ...result, ...(access ? { dataAccess: access } : {}) };
    }));
  }

  return { register, allowedTables };
}
