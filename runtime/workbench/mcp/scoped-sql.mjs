// Runs SQL over one semantic model with the row scope and data role of the caller. Used by execute_sql and trial runs.
import { SageError } from '../errors.mjs';
import { permits } from '../authz/identity.mjs';

// Empty for a Context without a row-level dimension: its models have no scopes, so no filter is required. A model
// that still has scopes then allows no value and every statement is refused.
export const askValues = (grants, domainId) => [...new Set(grants.filter(grant => grant.domainId === domainId && permits(grant, 'ask'))
  .flatMap(grant => grant.plants))];

// Every model scope uses the caller's scope values for the domain (for example plants).
export const scopeGrants = (model, values) => Object.fromEntries((model.scopes ?? []).map(scope => [scope.id, values]));

export const allowedTables = model => new Map(model.sources.map(source => [(source.database + '.' + source.table).toLowerCase(),
  { sourceId: source.id, rowScopes: source.rowScopes ?? {} }]));

export function createScopedSql({ executor, dataAccess }) {
  return {
    available: Boolean(executor),
    // The scope values that SQL enforces. In group mode only the plants of the resolved group count.
    access(identity, grants, domainId, groups) {
      const values = askValues(grants, domainId);
      if (!dataAccess) return { values };
      const resolved = dataAccess.resolve(identity, domainId, ...groups ? [groups] : []);
      return { resolved, access: { mode: resolved.mode, groupId: resolved.groupId ?? null },
        values: resolved.mode === 'group' ? values.filter(value => resolved.plants.includes(value)) : values };
    },
    // caller: the result of access(). The executor checks the plan before it runs the statement.
    async execute(sql, { model, database = model.sources[0]?.database, identity, caller: { values, resolved }, maxRows }) {
      if (!executor) throw new SageError('TOOL_UNAVAILABLE');
      const connection = resolved?.mode === 'group'
        ? { athena: await dataAccess.athenaFor(identity, resolved), workgroup: resolved.workgroup } : {};
      return executor.execute(sql, { database, allowedTables: allowedTables(model), grants: scopeGrants(model, values),
        ...(maxRows ? { maxRows } : {}), ...connection });
    }
  };
}
