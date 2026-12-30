// The static catalog of business domains (Contexts) and scope values, from catalog.json and the deployment.
import { readFileSync } from 'node:fs';

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

const scopeValue = /^[A-Z][A-Z0-9-]{0,31}$/;
const domainId = /^[a-z][a-z0-9-]{0,63}$/;
const label = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 100;
const aliases = value => Array.isArray(value) && value.length <= 64 && value.every(label);

// Adds deployment-defined business domains and scope values (for example plants or regions) to the catalog.
export function extendCatalog(catalog, json) {
  if (!json) return catalog;
  let extension;
  try { extension = JSON.parse(json); } catch { throw new Error('Domain configuration is invalid'); }
  const plants = extension?.plants ?? [];
  const domains = extension?.domains ?? [];
  if (!Array.isArray(plants) || !Array.isArray(domains)
    || !plants.every(item => scopeValue.test(item?.id) && label(item.name) && aliases(item.aliases ?? []))
    || !domains.every(item => domainId.test(item?.id) && label(item.name) && aliases(item.aliases ?? [])
      && Array.isArray(item.plants) && item.plants.length > 0 && item.plants.every(plant => scopeValue.test(plant))
      && (item.exampleQuestions ?? []).every(question => typeof question === 'string' && question.length <= 200))) {
    throw new Error('Domain configuration is invalid');
  }
  const plantIds = new Set(catalog.plants.map(({ id }) => id));
  const domainIds = new Set(catalog.domains.map(({ id }) => id));
  for (const plant of plants) {
    if (plantIds.has(plant.id)) throw new Error('Domain configuration repeats scope ' + plant.id);
    plantIds.add(plant.id);
  }
  for (const domain of domains) {
    if (domainIds.has(domain.id)) throw new Error('Domain configuration repeats domain ' + domain.id);
    if (!domain.plants.every(plant => plantIds.has(plant))) throw new Error('Domain configuration uses an unknown scope');
    domainIds.add(domain.id);
  }
  return {
    plants: [...catalog.plants, ...plants.map(({ id, name, aliases: names = [] }) => ({ id, name, aliases: names }))],
    domains: [...catalog.domains, ...domains.map(({ id, name, aliases: names = [], plants: scope, exampleQuestions = [] }) => ({
      id, name, plants: scope, aliases: [name, ...names], exampleQuestions }))]
  };
}

export function loadRegistry({ production = false, domains } = {}) {
  let catalog = JSON.parse(readFileSync(new URL('./catalog.json', import.meta.url), 'utf8'));
  // Question matching recognises every known domain and plant, including those a production catalog leaves out.
  const known = { plants: catalog.plants, domains: catalog.domains };
  if (production) {
    catalog.plants = catalog.plants.filter(({ id }) => id === 'EAST');
    catalog.domains = catalog.domains.filter(({ id }) => id === 'replenishment')
      .map(domain => ({ ...domain, plants: ['EAST'], exampleQuestions: [] }));
  }
  catalog = extendCatalog(catalog, domains);
  freeze(catalog);
  const byId = items => [...new Map(items.map(item => [item.id, item])).values()];
  const scopeCatalog = freeze({ plants: byId([...known.plants, ...catalog.plants]), domains: byId([...known.domains, ...catalog.domains]) });
  return { catalog, scopeCatalog };
}
