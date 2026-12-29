// 本体 tab: the concepts and relationships of one revision as a graph and a list, their labels and column mappings, and
// the import and export of OWL. Editors get the ontology editor instead of the read-only view; it edits the same draft
// as the 语义模型 tab.
import { contextPath } from './routes.mjs';
import { el, facts, link, panel, state as emptyState } from './views.mjs';
import { code, hash, joined, muted, table } from './parts.mjs';
import { notConnected, semanticAccess, semanticState } from './semantic.mjs';
import { originBadge } from './context-model.mjs';
import { graph } from './context-ontology-graph.mjs';
import { cardinalities, importPanel, tableName } from './context-ontology-import.mjs';
import { ontologyEditor } from './context-ontology-editor.mjs';
import { suggestionPanel } from './context-ontology-suggest.mjs';
import { coveragePanel } from './context-ontology-coverage.mjs';

function conceptItem(item, model) {
  const source = model.sources.find(entry => entry.id === item.source);
  const types = new Map(source?.columns.map(column => [column.name, column.type]));
  return el('div', { class: 'semantic-item', 'data-concept': item.id },
    el('div', {}, el('strong', {}, item.label), ' ', code(item.id), ' ', originBadge(item.origin)),
    item.description && el('p', {}, item.description),
    facts([['同义词', joined(item.synonyms)], ['来源表', code(source ? tableName(source) : item.source)], ['主键', code(item.key.join('，'))],
      ['名称列', code(item.labelColumn)], ['IRI', code(item.iri)]]),
    item.properties?.length > 0 && el('details', { class: 'expandable' }, el('summary', {}, '属性（' + item.properties.length + '）'),
      table(['属性', '列', '同义词', '描述'], item.properties.map(property => el('tr', {}, el('th', { scope: 'row' }, property.label, ' ', code(property.id)),
        el('td', {}, code(property.column), types.get(property.column) && el('small', {}, ' ' + types.get(property.column))),
        el('td', {}, joined(property.synonyms) ?? '无'), el('td', {}, property.description ?? '无'))))));
}

function relationshipItem(item, model) {
  const end = id => el('strong', {}, model.concepts.find(concept => concept.id === id)?.label ?? id);
  return el('div', { class: 'semantic-item', 'data-relationship': item.id },
    el('div', {}, end(item.from), ' —' + item.label + '→ ', end(item.to), ' （' + (cardinalities[item.cardinality] ?? item.cardinality) + '，',
      code(item.join.map(pair => pair.from + ' = ' + pair.to).join('，')), '） ', originBadge(item.origin)),
    item.description && el('p', {}, item.description), item.synonyms?.length > 0 && el('p', {}, '同义词 ' + joined(item.synonyms)));
}

// The graph or the list of concepts, then the relationships. view keeps the chosen tab and concept between redraws.
function ontologyView(model, view) {
  const area = el('div');
  const tabs = Object.entries({ graph: '关系图', list: '列表' }).map(([key, label]) => el('button', { type: 'button', role: 'tab', 'data-view': key,
    onclick: () => {
      if (view.tab === key) return;
      view.tab = key;
      draw();
    } }, label));
  function draw() {
    tabs.forEach(tab => tab.setAttribute('aria-selected', String(tab.getAttribute('data-view') === view.tab)));
    if (view.tab === 'list') {
      area.replaceChildren(...model.concepts.map(item => conceptItem(item, model)));
      return;
    }
    const chosen = model.concepts.find(concept => concept.id === view.selected);
    const card = el('div', { 'aria-live': 'polite' }, chosen ? conceptItem(chosen, model) : muted('选择一个概念，查看属性和列映射。'));
    const names = new Map(model.sources.map(source => [source.id, source.table]));
    area.replaceChildren(graph(model.concepts, model.relationships ?? [], { selected: view.selected, note: concept => names.get(concept.source) ?? concept.source,
      select: id => {
        if (view.selected === id) return;
        view.selected = id;
        draw();
        area.querySelector('[aria-pressed="true"]')?.focus();
      } }), card);
  }
  draw();
  const relationships = model.relationships ?? [];
  return [el('div', { role: 'tablist', class: 'semantic-tabs', 'aria-label': '概念视图' }, tabs), area,
    el('h3', {}, '关系（' + relationships.length + '）'),
    relationships.length ? relationships.map(item => relationshipItem(item, model)) : muted('暂无关系。')];
}

// A download by the browser itself, which sends the session of the page.
const exportLink = (id, revision, label) => el('a', { class: 'button', download: true, 'data-export': revision,
  href: '/v1/contexts/' + encodeURIComponent(id) + '/semantic/revisions/' + revision + '/ontology.ttl' }, label);

export async function ontologyTab(domain, actions) {
  const page = el('div');
  const access = semanticAccess(domain);
  // The editor's selection, view and notice outlive a redraw.
  const editing = {};

  // Editors work on the draft. Everyone else sees what is effective, or the newest revision while none is approved.
  async function render(session) {
    const data = await semanticState(actions);
    if (!data) return notConnected();
    const revisions = [['已生效修订', data.approved], ['待审核修订', data.review], ['草稿', data.draft]];
    const [label, current] = (access.edit && data.draft ? revisions.toReversed() : revisions).find(([, item]) => item) ?? [];
    if (!current) {
      return [emptyState('尚无本体内容', '扫描数据源并保存草稿后，此处会列出概念与关系。导入本体也需要先有数据表。',
        link(contextPath(domain.id, 'model'), '前往语义模型', 'button'))];
    }
    const { model } = await actions.read('semantic/revisions/' + current.revision);
    const view = { tab: 'graph', selected: undefined };
    const editor = access.edit && await ontologyEditor({ model, data, actions, state: editing, reload });
    const { approved } = data;
    const imports = editor ? importPanel({ data, model, session, actions, unsaved: editor.unsaved, done }) : [];
    const hooks = {};
    const suggestions = editor && await suggestionPanel({ data, actions, unsaved: editor.unsaved, done: notice => actions.refresh(notice), hooks });
    const coverage = await coveragePanel({ domain, revision: current.revision, label, actions, propose: hooks.propose });
    return [session && imports[0],
      panel('概念与关系', el('p', { class: 'muted' }, label + ' ', hash(current.revision), access.edit
        ? '。每次修改立即写入草稿，可以撤销，与语义模型一起提交审核。' : '。当前身份只能查看。'),
      editor ? editor.nodes : ontologyView(model, view)),
      suggestions, coverage,
      panel('导出', muted('导出为 Turtle，包含概念、关系、数据表和映射，可由 Protégé 等工具打开。'), el('div', { class: 'suggestions' },
        approved && exportLink(domain.id, approved.revision, '导出已生效修订'),
        current.revision !== approved?.revision && exportLink(domain.id, current.revision, '导出' + label))),
      imports.at(-1),
      access.edit && data.draft && link(contextPath(domain.id, 'releases'), '前往发布页提交审核', 'button')].filter(Boolean);
  }

  // An edit in the editor redraws the tab in place, so the version, the revision and the import stay current.
  async function reload() {
    try {
      const nodes = await render();
      if (actions.signal.aborted) return;
      page.replaceChildren(...nodes);
      editing.focus?.();
    } catch (error) {
      if (!actions.signal.aborted) page.replaceChildren(actions.error(error, reload));
    }
  }

  // Missing mappings are filled in on this page, so the file stays here until nothing is left to do.
  async function done(session) {
    const { pending, skipped, removed, counts } = session.result;
    if (!pending.length && !skipped.length && !removed.length) {
      actions.refresh('已导入 ' + counts.concepts + ' 个概念和 ' + counts.relationships + ' 个关系到草稿。');
      return;
    }
    try {
      const nodes = await render(session);
      if (!actions.signal.aborted) page.replaceChildren(...nodes);
    } catch (error) {
      if (!actions.signal.aborted) page.replaceChildren(actions.error(error, () => done(session)));
    }
  }
  page.append(...await render());
  return [page];
}
