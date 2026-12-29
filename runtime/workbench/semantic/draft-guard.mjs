// Limits what an unreviewed revision can read. An editor writes the draft, including its table list and row scope
// columns, so the draft cannot decide its own permissions: the approved revision and the Context configuration do.
import { matches } from '../scan/catalog.mjs';

export const tableKey = source => (source.database + '.' + source.table).toLowerCase();

const passes = (name, { include, exclude }) => (!include?.length || include.some(pattern => matches(pattern, name)))
  && !exclude?.some(pattern => matches(pattern, name));

// Elements of a removed table would point at nothing.
function prune(model, sources) {
  const ids = new Set(sources.map(({ id }) => id));
  const concepts = model.concepts.filter(({ source }) => ids.has(source));
  const conceptIds = new Set(concepts.map(({ id }) => id));
  return { ...model, sources, concepts,
    relationships: model.relationships?.filter(({ from, to }) => conceptIds.has(from) && conceptIds.has(to)),
    metrics: model.metrics?.filter(({ source }) => ids.has(source)),
    verifiedQueries: model.verifiedQueries?.filter(query => query.sources.every(id => ids.has(id))),
    documents: model.documents?.map(document => document.concepts
      ? { ...document, concepts: document.concepts.filter(id => conceptIds.has(id)) } : document) };
}

// approved: the approved model, if any. scanned: the model of the latest scan, whose columns come from Glue.
// values: the scope values of the caller. Returns the model to query with, the tables left out of it, and the tables
// without a confirmed row scope that remain because the caller may read every row of the Context.
export function guardRevision(model, { approved, config, scanned, domain, values }) {
  const approvedTables = new Map((approved?.sources ?? []).map(source => [tableKey(source), source.rowScopes ?? {}]));
  const columns = new Map((scanned?.sources ?? []).map(source => [tableKey(source), new Set(source.columns.map(({ name }) => name))]));
  // A grant on a managed Context without a row-level dimension covers the whole Context.
  const dimension = !domain.managed || domain.plants.length > 0;
  const unrestricted = (domain.plants ?? []).every(plant => values.includes(plant));
  const blocked = [];
  const unbound = [];
  const required = new Set();

  // The columns the Context configuration names for a table that no approved revision has.
  function configured(source, database) {
    const table = tableKey(source);
    const named = (config.scopes ?? []).map((scope, index) => [scope.id, (index === 0 && database.scopeColumn) || scope.column])
      .filter(([, column]) => column);
    // Without a configured column, only a binding in the draft itself limits the rows.
    if (!named.length && !Object.keys(source.rowScopes ?? {}).length) {
      if (!unrestricted) return null;
      unbound.push(table);
    }
    // The draft can hide a column, so only a scan proves that the table does not have it.
    return Object.fromEntries(named.filter(([, column]) => !columns.has(table) || columns.get(table).has(column)));
  }

  // Bindings of a dimension that the Context no longer has say nothing about its current values.
  const current = known => known && !(domain.managed && Object.keys(known).some(id => !config?.scopes.some(scope => scope.id === id)))
    ? known : undefined;

  const sources = model.sources.flatMap(source => {
    const table = tableKey(source);
    const database = config?.sources.find(item => item.database === source.database);
    const attached = Boolean(database) && passes(source.table, database);
    const known = current(approvedTables.get(table));
    const trusted = !approvedTables.has(table) && !attached ? null
      : !dimension ? {} : known ?? (attached ? configured(source, database) : null);
    if (!trusted) {
      blocked.push(table);
      return [];
    }
    Object.keys(trusted).forEach(id => required.add(id));
    const rowScopes = { ...source.rowScopes, ...trusted };
    return [Object.keys(rowScopes).length ? { ...source, rowScopes } : source];
  });
  const present = new Set((model.scopes ?? []).map(({ id }) => id));
  const restored = [...approved?.scopes ?? [], ...(config?.scopes ?? []).map(({ id, label }) => ({ id, label }))]
    .filter(({ id }) => required.has(id) && !present.has(id) && present.add(id));
  const guarded = restored.length ? { ...model, scopes: [...model.scopes ?? [], ...restored] } : model;
  return { model: blocked.length ? prune(guarded, sources) : { ...guarded, sources }, blocked, unbound };
}
