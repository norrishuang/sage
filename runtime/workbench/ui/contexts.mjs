import { helpPath, tabSections } from './help-links.mjs';
// The Context list, and the detail page with its tabs. Tab contents with their own backend live in their own modules.
import { allowedDomains, contextPath, contextTabs, pagePath, tabAllowed } from './routes.mjs';
import { el, facts, heading, link, panel, plantName, rememberPlants, roleNames, state, timestamp } from './views.mjs';
import { invalid, writer } from './writer.mjs';
import { actor, badge, button, code, confirmation, conflictNote, contextApi, editable, field, hash, joined, muted,
  readOnlyNote, table, terms, textArea, textInput } from './parts.mjs';
import { accessTab, scopeFields, syncNotice } from './context-access.mjs';
import { sourcesTab } from './context-sources.mjs';
import { documentsTab } from './documents.mjs';
import { overviewTab } from './context-overview.mjs';
import { releasesTab } from './context-releases.mjs';
import { ontologyTab } from './context-ontology.mjs';
import { qualityTab } from './context-quality.mjs';
import { modelTab, semanticAccess, semanticState } from './semantic.mjs';

const idPattern = /^[a-z][a-z0-9-]{0,63}$/;
const canReadModel = member => Boolean(member && allowedDomains([member], 'semantic').length);

// A Context can be effective and have newer work at the same time, so each state is shown.
function statusBadges(semantic) {
  if (!semantic) return '—';
  if (semantic.error) return badge('暂时无法读取', 'access-static');
  const { draft, review, approved } = semantic;
  const items = [approved && badge('已生效', 'access-ready'), review && badge('待审核', 'access-warning'),
    draft && ![approved?.revision, review?.revision].includes(draft.revision) && badge('草稿', 'access-static')].filter(Boolean);
  return items.length ? items : badge('未建模', 'access-static');
}

const latest = values => values.filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
const updatedAt = ({ record, semantic }) => latest([record?.updatedAt, record?.createdAt, semantic?.draft?.updatedAt,
  semantic?.review?.submittedAt, semantic?.approved?.approvedAt]);
const sourceCount = ({ record, semantic }) => record?.sources?.length ?? semantic?.databases?.length;
const description = ({ member, record }) => record?.description || member?.description;
const badges = ({ record }) => record && [record.archived && badge('已归档', 'access-blocked'),
  !record.managed && badge('静态 · 只读', 'access-static')];

// The sheet's title block: the Context and its row-level dimension, then the survey state when the reader may see the
// model: the draft version, the live revision, and on 概览 the metric count and how many tables are modelled.
function titleBlock(context, semantic, stats = {}) {
  const { id, name, member, record } = context;
  const values = member?.plants?.length ? member.plants.map(plantName).join('、') : null;
  const scope = record ? record.scope ? record.scope.label + (values ? '：' + values : '') : '无' : values;
  const cell = (label, value, hook) => value !== null && value !== undefined && el('div', { 'data-cell': hook }, el('span', {}, label), el('b', {}, value));
  const short = revision => revision.slice(0, 8);
  return el('header', { class: 'title-block' },
    el('div', { class: 'title-main' }, el('div', { class: 'title-name' }, el('h1', {}, name), el('code', {}, id), record && badges(context)),
      el('p', {}, record?.description || member?.description || '暂无说明')),
    el('div', { class: 'title-cells' },
      semantic && cell('版次', semantic.draft ? '第 ' + semantic.version + ' 版' : '无草稿', 'version'),
      semantic && cell('生效', semantic.approved ? short(semantic.approved.revision) : '尚未发布', 'live'),
      cell('指标', stats.metrics, 'metrics'),
      stats.tables !== undefined && cell('覆盖', stats.modelled + ' / ' + stats.tables + ' 表', 'coverage'),
      cell('行级权限维度', scope, 'scope')));
}

async function readSemantic(member, actions) {
  if (!canReadModel(member)) return undefined;
  try {
    return await semanticState(actions) ?? undefined;
  } catch (error) {
    if (actions.signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
    return { error };
  }
}

async function readCatalog(admin) {
  const catalog = await admin.read('catalog');
  rememberPlants(catalog.plants);
  return catalog;
}

// Name, aliases and description, shared by the create form and the 设置 tab.
function describeFields(record) {
  const name = textInput('name', record?.name, { maxlength: 100 });
  const aliases = textArea('aliases', (record?.aliases ?? []).join('\n'), { rows: 2, placeholder: '每行一个，或用逗号分隔' });
  const text = textArea('description', record?.description, { rows: 3, maxlength: 2000 });
  return { name, aliases, text, read: () => ({ name: name.value.trim(), aliases: terms(aliases.value), description: text.value.trim() }) };
}

function createForm(catalog, admin, close) {
  const control = writer(admin);
  const id = textInput('id', '', { maxlength: 64, placeholder: '例如 ecommerce' });
  const describe = describeFields();
  const scope = scopeFields(catalog);

  function submit() {
    const contextId = id.value.trim();
    const values = describe.read();
    if (!idPattern.test(contextId)) return control.warn('Context 标识须以小写字母开头，只含小写字母、数字和连字符，最多 64 个字符。');
    if (catalog.contexts.some(item => item.id === contextId)) return control.warn('Context 标识 ' + contextId + ' 已存在。');
    if (!values.name) return control.warn('请输入 Context 名称。');
    const scoped = scope.read(control.warn);
    if (!scoped) return;
    return control.send('contexts', { expectedVersion: catalog.version,
      context: { id: contextId, ...values, scope: scoped.scope, plants: scoped.plants },
      ...(scoped.created.length ? { plants: scoped.created } : {}) }, {
      conflict: conflictNote,
      onSuccess: () => admin.open(contextPath(contextId), '已创建 Context「' + values.name + '」。')
    });
  }

  return el('form', { class: 'semantic-form admin-form', 'data-form': 'create-context', onsubmit: event => {
    event.preventDefault();
    return submit();
  } }, el('h2', {}, '新建 Context'),
  el('div', { class: 'source-fields' }, field('Context 标识', id), field('名称', describe.name)),
  field('别名', describe.aliases), field('说明', describe.text), scope.nodes,
  el('div', { class: 'form-actions' }, control.status, el('div', { class: 'suggestions' }, button('取消', close, 'cancel-create'),
    control.button('创建 Context', submit, 'create-context', 'primary'))), control.feedback);
}

function listTable(items) {
  return table(['名称', '描述', '状态', '生效修订', '数据源', '更新时间'], items.map(item => {
    const { id, name } = item.record ?? item.member;
    return el('tr', { 'data-context': id },
      el('th', { scope: 'row' }, link(contextPath(id), name), ' ', code(id), ' ', badges(item)),
      el('td', {}, description(item) ?? '—'), el('td', {}, statusBadges(item.semantic)),
      el('td', {}, hash(item.semantic?.approved?.revision) ?? '—'), el('td', {}, String(sourceCount(item) ?? '—')),
      el('td', {}, timestamp(updatedAt(item)) ?? '—'));
  }));
}

export async function contextListPage(identity, admin, actionsFor) {
  const head = heading('Context', '每个 Context 汇集一项业务的数据源、文档、语义模型和授权，供 Playground 与数据 Agent 使用。');
  const catalogAdmin = identity.capabilities?.catalogAdmin === true;
  const [catalog, semantics] = await Promise.all([catalogAdmin ? readCatalog(admin) : null,
    Promise.all(identity.contexts.map(member => readSemantic(member, actionsFor(member))))]);
  const members = new Map(identity.contexts.map((member, index) => [member.id, { member, semantic: semantics[index] }]));
  // The catalog lists every Context for an administrator, including those without a role for this identity.
  const items = catalog ? catalog.contexts.map(record => ({ record, ...members.get(record.id) })) : [...members.values()];
  const active = items.filter(item => !item.record?.archived);
  const archived = items.filter(item => item.record?.archived);
  const slot = el('div');

  function openForm() {
    const form = createForm(catalog, admin, () => slot.replaceChildren());
    slot.replaceChildren(form);
    form.querySelector('input')?.focus();
  }

  return [head,
    el('div', { class: 'form-actions admin-toolbar' }, muted('共 ' + active.length + ' 个 Context。'),
      catalog && button('新建 Context', openForm, 'new-context', 'primary')),
    slot,
    active.length ? el('section', { class: 'panel' }, listTable(active))
      : state('尚无 Context', catalog ? '新建 Context 后，可以挂载数据源并配置访问控制。' : '请联系业务管理员获取授权。'),
    archived.length > 0 && el('details', { class: 'expandable' }, el('summary', {}, '已归档的 Context（' + archived.length + '）'),
      listTable(archived))];
}

function settingsTab(catalog, record, admin) {
  if (!editable(record)) {
    return [panel('基本信息', muted(readOnlyNote(record)), facts([['标识', code(record.id)], ['名称', record.name],
      ['别名', joined(record.aliases) ?? '无'], ['说明', record.description || '无'], ['归档人', actor(record.archivedBy)],
      ['归档时间', timestamp(record.archivedAt)]]))];
  }
  const control = writer(admin);
  const fields = describeFields(record);
  function submit() {
    const values = fields.read();
    if (!values.name) return control.warn('请输入 Context 名称。');
    // The update replaces the whole record, so the scope set in 访问控制 is sent back unchanged.
    return control.send(contextApi(record), { expectedVersion: catalog.version,
      context: { ...values, scope: record.scope, plants: record.plants } }, {
      method: 'PUT', conflict: conflictNote, onSuccess: () => admin.refresh('已保存 Context「' + values.name + '」。')
    });
  }
  const archiving = writer(admin);
  const archive = confirmation('归档后，「' + record.name + '」及其授权不再生效，也不会出现在 Playground 和 MCP 中。确认归档？',
    '确认归档', 'confirm-archive', () => archiving.send(contextApi(record, '/archive'), { expectedVersion: catalog.version }, {
      conflict: conflictNote, onSuccess: ({ access }) => admin.open(access?.errors?.length ? contextPath(record.id, 'access') : pagePath('contexts'),
        '已归档 Context「' + record.name + '」。' + syncNotice(access))
    }));
  return [panel('基本信息', el('form', { class: 'semantic-form admin-form', 'data-form': 'edit-context', onsubmit: event => {
    event.preventDefault();
    return submit();
  } }, muted('标识 ' + record.id + ' 创建后不能修改。'), field('名称', fields.name), field('别名', fields.aliases), field('说明', fields.text),
  el('div', { class: 'form-actions' }, control.status, control.button('保存', submit, 'save-context', 'primary')), control.feedback)),
  panel('归档', muted('归档后不能恢复或再次修改。'), el('div', {}, button('归档此 Context', archive.open, 'archive-context')),
    archive.area, archiving.status, archiving.feedback)];
}

function tabBar(id, tab, member, capabilities) {
  const [page, section] = tabSections[tab];
  const guide = el('a', { class: 'tab-help', href: helpPath(page, section), target: '_blank', rel: 'noopener' }, '本页使用说明');
  return el('div', { class: 'context-tabbar' }, tabNav(id, tab, member, capabilities), guide);
}

function tabNav(id, tab, member, capabilities) {
  return el('nav', { class: 'context-tabs', 'aria-label': 'Context 内容' }, Object.entries(contextTabs)
    .filter(([key]) => tabAllowed(key, member, capabilities)).map(([key, { label }]) => {
      const item = link(contextPath(id, key), label);
      if (key === tab) item.setAttribute('aria-current', 'page');
      return item;
    }));
}

export async function contextPage({ id, tab }, identity, admin, actionsFor, { revision = null, pollMs, ask } = {}) {
  const { capabilities } = identity;
  const member = identity.contexts.find(item => item.id === id);
  const catalogAdmin = capabilities?.catalogAdmin === true;
  if (!member && !catalogAdmin) throw invalid('FORBIDDEN');
  // Tabs about the model need no catalog. Everything an administrator edits does.
  const catalog = catalogAdmin && (!member || contextTabs[tab].admin || tab === 'overview') ? await readCatalog(admin) : null;
  const record = catalog?.contexts.find(item => item.id === id);
  if (!member && !record) throw invalid('NOT_FOUND');
  if (!tabAllowed(tab, member, capabilities)) throw invalid('FORBIDDEN');
  const context = { id, name: record?.name ?? member.name, member, record };
  const actions = member && actionsFor(member);
  // The title block and 概览 share one read of the semantic state; stats collects 概览's counts for the block.
  const loading = readSemantic(member, actions);
  const stats = {};
  let block;
  // An edit made in place moves the draft on, so the title block follows.
  const onDraft = async ({ version, draft, review, approved }) => {
    const loaded = await loading;
    if (!block || !loaded || loaded.error) return;
    const next = titleBlock(context, { ...loaded, version, draft, review, approved }, stats);
    block.replaceWith(next);
    block = next;
  };
  const content = {
    overview: () => overviewTab(context, { catalog, capabilities, actions, readable: canReadModel(member), semantic: loading, stats }),
    sources: () => sourcesTab(catalog, record, admin, { platformAdmin: capabilities?.platformAdmin === true }),
    documents: () => documentsTab(semanticAccess(member).edit, actions),
    model: () => modelTab(member, actions, revision, { pollMs }),
    ontology: () => ontologyTab(member, actions),
    releases: () => releasesTab(member, identity, actions),
    quality: () => qualityTab(member, actions, { pollMs, onDraft }),
    access: () => accessTab(catalog, record, admin),
    ask: () => ask(member),
    settings: () => settingsTab(catalog, record, admin)
  };
  const head = async () => {
    const state_ = await loading;
    block = titleBlock(context, state_?.error ? undefined : state_, stats);
    return [block, tabBar(id, tab, member, capabilities)];
  };
  try {
    if (contextTabs[tab].admin && !record) throw invalid('NOT_FOUND');
    const body = await content[tab]();
    return [await head(), body];
  } catch (error) {
    // A failed tab leaves the others reachable.
    const failing = actions ?? admin;
    if (failing.signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
    const retry = !['FORBIDDEN', 'NOT_FOUND', 'NOT_IMPLEMENTED'].includes(error.code) && (() => failing.refresh());
    return [await head().catch(() => [titleBlock(context), tabBar(id, tab, member, capabilities)]), failing.error(error, retry)];
  }
}
