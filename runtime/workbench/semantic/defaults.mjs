// Production adapters for the semantic model lifecycle, configured from the task environment.
import { applyAccess, planAccess } from '../authz/lake-formation-sync.mjs';
import * as retrieval from '../context/retrieval.mjs';
import { createSqlExecutor } from '../mcp/athena-executor.mjs';
import { createCatalogScanner } from '../scan/catalog.mjs';
import { applyProfile, createProfiler } from '../scan/profile.mjs';
import { graphIri, createGraphStore } from './graph-store.mjs';
import { draftModel, induceModel } from './induce.mjs';
import { createChatModel } from './llm.mjs';
import { modelToTurtle } from './rdf.mjs';

export function semanticDefaults(env) {
  const {
    SAGE_SEMANTIC_CATALOG_ID: catalogId, SAGE_SEMANTIC_WORKGROUP: workgroup, SAGE_SEMANTIC_GRAPH_URL: graphUrl,
    SAGE_CONTEXT_SQL_WORKGROUP: sqlWorkgroup, SAGE_ACCESS_GROUPS_JSON: accessGroupsJson,
    SAGE_SEMANTIC_MODEL: semanticModel, SAGE_CONTEXT_DEEPSEEK_MODEL: contextModel,
    SAGE_SEMANTIC_MODEL_BASE_URL: baseUrl, DEEPSEEK_API_KEY: apiKey
  } = env;
  const model = semanticModel ?? contextModel;
  const profiler = workgroup && createProfiler({ workgroup });
  const executor = sqlWorkgroup && createSqlExecutor({ workgroup: sqlWorkgroup });
  // Access groups are validated against the catalog by configureIdentity at startup.
  const groups = accessGroupsJson ? JSON.parse(accessGroupsJson) : [];
  // Lake Formation grants live in the account that owns the group roles.
  const accountId = groups[0]?.roleArn.split(':')[4];
  const tablesOf = model => new Map(model.sources.map(source => [(source.database + '.' + source.table).toLowerCase(),
    { sourceId: source.id, rowScopes: source.rowScopes ?? {} }]));
  return {
    scanner: createCatalogScanner({ catalogId }),
    profiler: profiler && { profileSource: profiler.profileSource, applyProfile },
    draftModel,
    induceModel: input => induceModel({ maxSources: 30, ...input }),
    // Only table metadata, column statistics and permitted sample values reach the model endpoint.
    chat: model && apiKey ? createChatModel({ baseUrl, model, apiKey, timeoutMs: 120_000, maxTokens: 8192,
      ...(/^deepseek-/.test(model) && !baseUrl ? { extraBody: { thinking: { type: 'disabled' } } } : {}) }) : undefined,
    graphStore: graphUrl ? createGraphStore({ url: graphUrl }) : undefined,
    toTurtle: modelToTurtle,
    graphIri,
    retrieval,
    executor,
    // Tables of the previously approved revision stay in the plan so removed tables lose their grants and filters.
    // effective.groups carries the access groups with their managed grants added; it defaults to the static groups.
    syncAccess: groups.length ? (model, previous, effective) => {
      const current = effective?.groups ?? groups;
      const plan = planAccess({ model, groups: current, catalogId: accountId });
      if (previous) {
        const old = planAccess({ model: previous, groups: current, catalogId: accountId });
        const merge = (current, previous, key) => {
          const known = new Set(current.map(key));
          return [...current, ...previous.filter(item => !known.has(key(item)))];
        };
        plan.tables = merge(plan.tables, old.tables, item => item.catalogId + '.' + item.database + '.' + item.table);
        plan.databases = merge(plan.databases, old.databases, item => item.catalogId + '.' + item.database);
      }
      return applyAccess({ plan, groups: current, catalogId: accountId, signal: AbortSignal.timeout(45_000) });
    } : undefined,
    // Approval compiles verified queries without a caller scope; execute_sql enforces scopes per caller.
    verifyQuery: executor && ((sql, model) => executor.validate(sql, { database: model.sources[0].database,
      allowedTables: tablesOf(model), grants: Object.fromEntries((model.scopes ?? []).map(scope => [scope.id, '*'])) }))
  };
}
