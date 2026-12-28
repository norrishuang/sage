export const modules = {
  playground: { label: 'Playground', icon: 'chat', roles: ['planner', 'editor', 'admin'] },
  sources: { label: '数据源', icon: 'database', roles: ['data_owner', 'editor', 'quality_owner', 'admin'] },
  ontologies: { label: '本体', icon: 'network', roles: ['editor', 'reviewer', 'quality_owner', 'admin'] },
  semantic: { label: '语义模型', icon: 'spark', roles: ['editor', 'reviewer', 'quality_owner', 'admin'] },
  metrics: { label: '指标', icon: 'chart', roles: ['planner', 'editor', 'metric_owner', 'admin'] },
  validation: { label: '校验', icon: 'check', roles: ['editor', 'reviewer', 'publisher', 'quality_owner', 'admin'] },
  releases: { label: '发布', icon: 'layers', roles: ['editor', 'reviewer', 'publisher', 'quality_owner', 'admin'] },
  preview: { label: '草稿预览', roles: ['editor', 'admin'] }
};

const moduleRoute = /^\/(playground|sources|ontologies|semantic|metrics|validation|releases)\/?$/;
const detailRoute = /^\/(sources|ontologies|validation|releases)\/([a-z0-9.-]{1,128})\/?$/;
const metricRoute = /^\/metrics\/([a-z0-9][a-z0-9._-]{0,127})\/?$/;
const managedRoute = /^\/sources\/(glue|sop)\/([a-z0-9][a-z0-9.-]{0,63})(?:\/revisions\/([1-9]\d{0,15}))?\/?$/;
const previewRoute = /^\/releases\/([a-z0-9.-]{1,128})\/preview\/?$/;
const ontologyWorkspaceRoute = /^\/ontologies\/workspaces\/([A-Z][A-Z0-9_-]{0,31})(?:\/(editor|history)|\/artifacts\/([a-f0-9]{64}))?\/?$/;
const legacy = new Map(Object.entries({
  playground: 'playground', serve: 'playground', source: 'sources', sources: 'sources',
  artifacts: 'ontologies', ontology: 'ontologies', ontologies: 'ontologies',
  metrics: 'metrics', validation: 'validation', release: 'releases', releases: 'releases'
}));

export function parseRoute(pathname) {
  if (pathname === '/') return { module: 'home' };
  const moduleMatch = moduleRoute.exec(pathname);
  if (moduleMatch) return { module: moduleMatch[1] };
  const metric = metricRoute.exec(pathname);
  if (metric) return { module: 'metrics', id: metric[1] };
  const workspace = ontologyWorkspaceRoute.exec(pathname);
  if (workspace) return { module: 'ontologies', plant: workspace[1], view: workspace[2], digest: workspace[3] };
  const managed = managedRoute.exec(pathname);
  if (managed && (managed[1] === 'sop' || !managed[3])) {
    return { module: 'sources', kind: managed[1], id: managed[2], revision: managed[3] };
  }
  const detail = detailRoute.exec(pathname);
  if (detail && !['.', '..'].includes(detail[2])) return { module: detail[1], id: detail[2] };
  const preview = previewRoute.exec(pathname);
  if (preview && !['.', '..'].includes(preview[1])) return { module: 'preview', id: preview[1] };
  return null;
}

export function legacyPath(hash) {
  const module = legacy.get(hash.replace(/^#\/?/, '').replace(/\/$/, ''));
  return module ? '/' + module : null;
}

export function allowedDomains(domains, module) {
  // The server lists the modules it has a backend for. Older responses have no list.
  return domains.filter(domain => (domain.modules?.includes(module) ?? true) &&
    domain.grants.some(grant => modules[module].roles.includes(grant.role) && grant.plants.length));
}

export function homeModule(domains) {
  return ['playground', 'releases', 'sources', 'ontologies', 'metrics', 'validation', 'semantic']
    .find(module => allowedDomains(domains, module).length);
}

export function pagePath(module, id, domain) {
  const path = module === 'preview' ? '/releases/' + encodeURIComponent(id) + '/preview'
    : '/' + module + (id ? '/' + encodeURIComponent(id) : '');
  return domain ? path + '?' + new URLSearchParams({ domain }) : path;
}

export function managedPath(kind, id, domain, revision) {
  const path = '/sources/' + kind + '/' + encodeURIComponent(id) +
    (revision ? '/revisions/' + encodeURIComponent(revision) : '');
  return path + '?' + new URLSearchParams({ domain });
}

export function ontologyPath(domain, plant, view = '') {
  return '/ontologies/workspaces/' + encodeURIComponent(plant) + (view ? '/' + view : '') +
    '?' + new URLSearchParams({ domain });
}

export function semanticPath(domain, revision) {
  return '/semantic?' + new URLSearchParams({ domain, ...(revision ? { revision } : {}) });
}
