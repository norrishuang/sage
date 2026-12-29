export const modules = {
  contexts: { label: 'Context', icon: 'spark', roles: [] },
  playground: { label: 'Playground', icon: 'chat', roles: ['planner', 'editor', 'admin'] },
  settings: { label: '系统设置', icon: 'settings', roles: [] },
  // Reading the semantic model of a Context: its documents, model, ontology and releases tabs.
  semantic: { label: '语义模型', roles: ['editor', 'reviewer', 'quality_owner', 'admin'] },
  sources: { label: '数据源', icon: 'database', roles: ['data_owner', 'editor', 'quality_owner', 'admin'] },
  ontologies: { label: '本体', icon: 'network', roles: ['editor', 'reviewer', 'quality_owner', 'admin'] },
  metrics: { label: '指标', icon: 'chart', roles: ['planner', 'editor', 'metric_owner', 'admin'] },
  validation: { label: '校验', icon: 'check', roles: ['editor', 'reviewer', 'publisher', 'quality_owner', 'admin'] },
  releases: { label: '发布', icon: 'layers', roles: ['editor', 'reviewer', 'publisher', 'quality_owner', 'admin'] },
  preview: { label: '草稿预览', roles: ['editor', 'admin'] }
};

// The T4-T8 replenishment pipeline, under /advanced. Lightweight deployments have no backend for these pages.
export const legacyModules = ['sources', 'ontologies', 'metrics', 'validation', 'releases', 'preview'];

// admin: needs catalog.admin. module: needs a role of that module on the Context, and its backend.
export const contextTabs = {
  overview: { label: '概览' },
  sources: { label: '数据源', admin: true },
  documents: { label: '文档', module: 'semantic' },
  model: { label: '语义模型', module: 'semantic' },
  ontology: { label: '本体', module: 'semantic' },
  releases: { label: '发布', module: 'semantic' },
  quality: { label: '质量', module: 'semantic' },
  access: { label: '访问控制', admin: true },
  ask: { label: '试问', module: 'playground' },
  settings: { label: '设置', admin: true }
};

const topRoute = /^\/(contexts|playground|settings)\/?$/;
const contextRoute = /^\/contexts\/([a-z0-9][a-z0-9-]{0,63})(?:\/(sources|documents|model|ontology|releases|quality|access|ask|settings))?\/?$/;
const moduleRoute = /^\/(sources|ontologies|metrics|validation|releases)\/?$/;
const detailRoute = /^\/(sources|ontologies|validation|releases)\/([a-z0-9.-]{1,128})\/?$/;
const metricRoute = /^\/metrics\/([a-z0-9][a-z0-9._-]{0,127})\/?$/;
const managedRoute = /^\/sources\/(glue|sop)\/([a-z0-9][a-z0-9.-]{0,63})(?:\/revisions\/([1-9]\d{0,15}))?\/?$/;
const previewRoute = /^\/releases\/([a-z0-9.-]{1,128})\/preview\/?$/;
const ontologyWorkspaceRoute = /^\/ontologies\/workspaces\/([A-Z][A-Z0-9_-]{0,31})(?:\/(editor|history)|\/artifacts\/([a-f0-9]{64}))?\/?$/;

export function parseRoute(pathname) {
  if (pathname === '/') return { module: 'home' };
  const top = topRoute.exec(pathname);
  if (top) return { module: top[1] };
  const context = contextRoute.exec(pathname);
  if (context) return { module: 'contexts', id: context[1], tab: context[2] ?? 'overview' };
  return pathname.startsWith('/advanced/') ? parseLegacyRoute(pathname.slice('/advanced'.length)) : null;
}

function parseLegacyRoute(pathname) {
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

export function allowedDomains(contexts, module) {
  // The server lists the modules it has a backend for. Older responses have no list.
  return contexts.filter(context => (context.modules?.includes(module) ?? true) &&
    context.grants.some(grant => modules[module].roles.includes(grant.role)));
}

export function moduleEnabled(capabilities, module) {
  return !legacyModules.includes(module) || capabilities?.legacyModules === true;
}

// Everyone with a Context starts at the list. Catalog administrators start there to create the first one.
export function homeModule(contexts, capabilities) {
  return contexts.length || capabilities?.catalogAdmin === true ? 'contexts' : undefined;
}

// The modules shown in the sidebar. Advanced deployments also have the replenishment pipeline under its own heading.
export function navigation(contexts, capabilities) {
  const allowed = module => allowedDomains(contexts, module).length > 0;
  return {
    core: [homeModule(contexts, capabilities), allowed('playground') && 'playground', 'settings'].filter(Boolean),
    legacy: legacyModules.filter(module => module !== 'preview' && moduleEnabled(capabilities, module) && allowed(module))
  };
}

// member is the Context as /v1/me lists it, with the grants of this identity. A catalog administrator may have none.
export function tabAllowed(tab, member, capabilities) {
  const { admin, module } = contextTabs[tab];
  if (admin) return capabilities?.catalogAdmin === true;
  return !module || Boolean(member && allowedDomains([member], module).length);
}

export function contextPath(id, tab = 'overview', params) {
  const path = '/contexts/' + encodeURIComponent(id) + (tab === 'overview' ? '' : '/' + tab);
  return params ? path + '?' + new URLSearchParams(params) : path;
}

const advanced = (path, context) => '/advanced/' + path + (context ? '?' + new URLSearchParams({ context }) : '');

export function pagePath(module, id, context) {
  if (module === 'preview') return advanced('releases/' + encodeURIComponent(id) + '/preview', context);
  if (legacyModules.includes(module)) return advanced(module + (id ? '/' + encodeURIComponent(id) : ''), context);
  return '/' + module + (context ? '?' + new URLSearchParams({ context }) : '');
}

export function managedPath(kind, id, context, revision) {
  return advanced('sources/' + kind + '/' + encodeURIComponent(id) +
    (revision ? '/revisions/' + encodeURIComponent(revision) : ''), context);
}

export function ontologyPath(context, plant, view = '') {
  return advanced('ontologies/workspaces/' + encodeURIComponent(plant) + (view ? '/' + view : ''), context);
}

export function semanticPath(context, revision) {
  return contextPath(context, 'model', revision ? { revision } : undefined);
}
