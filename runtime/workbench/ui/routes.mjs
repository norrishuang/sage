export const modules = {
  contexts: { label: 'Context', icon: 'spark', roles: [] },
  playground: { label: 'Playground', icon: 'chat', roles: ['planner', 'editor', 'admin'] },
  settings: { label: '系统设置', icon: 'settings', roles: [] },
  // Reading the semantic model of a Context: its documents, model, ontology and releases tabs.
  semantic: { label: '语义模型', roles: ['editor', 'reviewer', 'quality_owner', 'admin'] }
};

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

export function parseRoute(pathname) {
  if (pathname === '/') return { module: 'home' };
  const top = topRoute.exec(pathname);
  if (top) return { module: top[1] };
  const context = contextRoute.exec(pathname);
  return context ? { module: 'contexts', id: context[1], tab: context[2] ?? 'overview' } : null;
}

export function allowedDomains(contexts, module) {
  // The server lists the modules it has a backend for. Older responses have no list.
  return contexts.filter(context => (context.modules?.includes(module) ?? true) &&
    context.grants.some(grant => modules[module].roles.includes(grant.role)));
}

// Everyone with a Context starts at the list. Catalog administrators start there to create the first one.
export function homeModule(contexts, capabilities) {
  return contexts.length || capabilities?.catalogAdmin === true ? 'contexts' : undefined;
}

// The modules shown in the sidebar.
export function navigation(contexts, capabilities) {
  return [homeModule(contexts, capabilities), allowedDomains(contexts, 'playground').length > 0 && 'playground', 'settings']
    .filter(Boolean);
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

export function pagePath(module, context) {
  return '/' + module + (context ? '?' + new URLSearchParams({ context }) : '');
}

export function semanticPath(context, revision) {
  return contextPath(context, 'model', revision ? { revision } : undefined);
}
