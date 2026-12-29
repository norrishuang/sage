// The catalog, grants and semantic domain configuration a request sees: the static deployment configuration plus the
// managed catalog. A task caches the managed catalog for 15 seconds and reloads it after its own admin writes.
import { rolePermissions } from '../authz/identity.mjs';

const ttlDefault = 15_000;
// After a failed reload the last catalog stays in use for this long; then only static configuration applies.
const staleDefault = 5 * 60_000;

function staticView(staticCatalog, scopeCatalog, accessGroups, status) {
  return {
    status, version: 0, catalog: staticCatalog, scopeCatalog, groups: accessGroups, managed: new Map(), plants: new Map(),
    grantsFor: () => [], semanticConfig: () => undefined, state: null
  };
}

// Builds the effective view from a managed catalog state. Entries that the static configuration already defines,
// archived domains and grants that do not match the effective catalog are left out.
export function buildView({ state, staticCatalog, scopeCatalog, accessGroups }) {
  const staticPlantIds = new Set(staticCatalog.plants.map(({ id }) => id));
  const staticDomainIds = new Set(scopeCatalog.domains.map(({ id }) => id));
  const plants = state.plants.filter(plant => !staticPlantIds.has(plant.id))
    .map(({ id, name, aliases = [] }) => ({ id, name, aliases }));
  const plantIds = new Set([...staticPlantIds, ...plants.map(({ id }) => id)]);
  const managed = new Map();
  for (const domain of state.domains) {
    if (domain.archived || staticDomainIds.has(domain.id) || managed.has(domain.id)
      // A dimension needs values. Without one (scope: null) there are none, and grants cover the whole Context.
      || Boolean(domain.scope) !== domain.plants.length > 0 || !domain.plants.every(plant => plantIds.has(plant))) continue;
    managed.set(domain.id, domain);
  }
  const domains = [...managed.values()].map(({ id, name, aliases = [], plants: scope, description }) => ({
    id, name, plants: scope, aliases: [name, ...aliases.filter(alias => alias !== name)], activeReleaseId: null,
    candidates: [], exampleQuestions: [], managed: true, ...(description ? { description } : {}) }));
  const groupIds = new Set(accessGroups.map(({ id }) => id));
  const byGroup = new Map();
  const bySubject = new Map();
  for (const domain of managed.values()) {
    for (const { principal, role, plants: values } of domain.grants ?? []) {
      if (!Object.hasOwn(rolePermissions, role) || !Array.isArray(values)
        || Boolean(domain.scope) !== values.length > 0 || !values.every(value => domain.plants.includes(value))) continue;
      const grant = { role, domainId: domain.id, plants: [...new Set(values)] };
      const [index, key] = principal?.type === 'group' && groupIds.has(principal.id) ? [byGroup, principal.id]
        : principal?.type === 'subject' && typeof principal.id === 'string' && principal.id ? [bySubject, principal.id] : [];
      if (!index) continue;
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(grant);
    }
  }
  const catalog = { plants: [...staticCatalog.plants, ...plants], domains: [...staticCatalog.domains, ...domains] };
  const known = new Set(scopeCatalog.plants.map(({ id }) => id));
  return {
    status: 'managed', version: state.version, catalog, managed, state,
    scopeCatalog: { plants: [...scopeCatalog.plants, ...plants.filter(({ id }) => !known.has(id))],
      domains: [...scopeCatalog.domains, ...domains] },
    groups: accessGroups.map(group => byGroup.has(group.id) ? { ...group, grants: [...group.grants, ...byGroup.get(group.id)] } : group),
    // Managed grants of one identity, in addition to its static grants.
    grantsFor: identity => [...(identity.accessGroups ?? []).flatMap(id => byGroup.get(id) ?? []),
      ...bySubject.get(identity.subject) ?? []],
    semanticConfig(domainId) {
      const domain = managed.get(domainId);
      if (!domain?.sources?.length) return undefined;
      return { sources: domain.sources.map(({ database, include, exclude, scopeColumn, access }) => ({ database,
        ...(include?.length ? { include } : {}), ...(exclude?.length ? { exclude } : {}),
        ...(scopeColumn && domain.scope ? { scopeColumn } : {}), access })),
      scopes: domain.scope ? [{ id: domain.scope.id, label: domain.scope.label }] : [] };
    }
  };
}

export function createEffectiveCatalog({ staticCatalog, scopeCatalog = staticCatalog, accessGroups = [], store,
  ttlMs = ttlDefault, staleMs = staleDefault, now = Date.now, onError = () => {} }) {
  const fixed = staticView(staticCatalog, scopeCatalog, accessGroups, 'static');
  let cached;
  let pending;
  // A reload that started before an invalidation must not overwrite the newer state.
  let generation = 0;

  async function reload() {
    const started = generation;
    const state = await store.read();
    const view = buildView({ state, staticCatalog, scopeCatalog, accessGroups });
    if (started === generation) cached = { view, at: now() };
    return view;
  }

  return {
    managed: Boolean(store),
    // fresh: read the store now and fail when it cannot be read (used where a stale view could revoke access).
    async get({ fresh = false } = {}) {
      if (!store) return fixed;
      if (fresh) return reload();
      if (cached && now() - cached.at < ttlMs) return cached.view;
      pending ??= reload().finally(() => { pending = undefined; });
      try {
        return await pending;
      } catch (error) {
        onError(error);
        // Missing managed grants only remove access, so the static view is the safe fallback.
        if (cached && now() - cached.at < staleMs) return { ...cached.view, status: 'stale' };
        return staticView(staticCatalog, scopeCatalog, accessGroups, 'unavailable');
      }
    },
    invalidate() {
      generation += 1;
      cached = undefined;
      pending = undefined;
    }
  };
}
