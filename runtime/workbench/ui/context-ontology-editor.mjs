// The ontology editor of the 本体 tab, for identities that may write the ontology. The relationship graph selects a
// concept or a relationship, the inspector beside it edits that element, the toolbar adds, merges, deletes, undoes and
// redoes, and the history lists the changes of the draft. Every change goes through the typed operations API, which
// writes it to the draft at once; the page then redraws with the new draft.
import { el, timestamp } from './views.mjs';
import { actor, button, code, muted } from './parts.mjs';
import { writer } from './writer.mjs';
import { graph } from './context-ontology-graph.mjs';
import { conceptInspector, deleteForm, mergeForm, newConceptForm, newRelationshipForm, relationshipInspector }
  from './context-ontology-inspector.mjs';

const opsBytes = 256 * 1024;
const conflict = '其他人已修改草稿。重新加载后再编辑，此表单中未应用的输入会丢失。';
const operationNames = {
  addConcept: '新增概念', updateConcept: '修改概念', deleteConcept: '删除概念', mergeConcepts: '合并概念',
  addRelationship: '新增关系', updateRelationship: '修改关系', deleteRelationship: '删除关系',
  mapProperty: '映射属性', unmapProperty: '取消属性映射', addSynonym: '添加同义词', removeSynonym: '移除同义词'
};
const verbs = { undo: '撤销', redo: '重做' };

// Server details name the operation by its position: "/ops/0 updateConcept: ..." becomes "第 1 项（修改概念）：...".
export function describeDetail(detail) {
  if (typeof detail !== 'string') return detail;
  return detail.replace(/^\/ops\/(\d+)(\S*)(?: (\w+):)? ?/, (_, index, path, name) =>
    '第 ' + (Number(index) + 1) + ' 项' + (operationNames[name] ? '（' + operationNames[name] + '）' : '') + (path ? ' ' + path : '') + '：');
}

// The writers of the editor show the error code next to the message, and the operation of each detail in Chinese.
function editorActions(actions) {
  return { ...actions,
    async write(...args) {
      try {
        return await actions.write(...args);
      } catch (error) {
        if (error.code === 'ONTOLOGY_OPS_INVALID' && Array.isArray(error.details)) error.details = error.details.map(describeDetail);
        throw error;
      }
    },
    error(error, retry) {
      const node = actions.error(error, retry);
      if (error.code) node.append(el('small', { class: 'muted', 'data-code': error.code }, ' 错误码 ', code(error.code)));
      return node;
    } };
}

const find = (model, selection) => selection && (selection.kind === 'concept' ? model.concepts
  : model.relationships ?? []).find(item => item.id === selection.id);

function changeSummary({ summary = [], count }) {
  const more = count > summary.length ? '等 ' + count + ' 项' : '';
  return summary.length ? summary.join('；') + (more ? '，' + more : '') : more || '本体编辑';
}

// state lives as long as the tab: what is selected, the view, and the notice of the last change. reload redraws the tab
// from the server.
export async function ontologyEditor({ model, data, actions, state, reload }) {
  const wrapped = editorActions(actions);
  let history;
  let historyError;
  try {
    history = await actions.read('semantic/ontology/history');
  } catch (error) {
    if (actions.signal.aborted) throw error;
    historyError = error;
  }
  if (!find(model, state.selected)) state.selected = undefined;

  const warning = el('div');
  const notice = el('div', { role: 'status' });
  const inspector = el('div', { class: 'ontology-inspector', 'aria-live': 'polite' });
  const area = el('div', { class: 'ontology-canvas' });
  const progress = el('div');
  let form;
  let busy = false;

  if (state.notice) {
    const { verb, change, warnings = [] } = state.notice;
    notice.append(el('div', { class: 'semantic-pending', 'data-notice': true }, el('p', {}, verb + '：' + changeSummary(change)),
      warnings.length > 0 && el('ul', { class: 'source-list' }, warnings.map(text => el('li', {}, text)))));
    state.notice = undefined;
  }

  // Leaving a form with input that was not applied needs the user to apply or cancel it first.
  function leave() {
    if (!form?.dirty()) {
      warning.replaceChildren();
      return true;
    }
    warning.replaceChildren(el('div', { role: 'alert', class: 'problem' }, el('p', {}, '请先应用或还原检查器中未应用的修改。')));
    return false;
  }

  const ctx = {
    model, writer: () => writer(wrapped),
    commit(control, ops, selection) {
      return control.send('semantic/ontology/ops', { expectedVersion: data.version, ops }, { limit: opsBytes, conflict, pending: '正在应用…',
        onSuccess: ({ change }) => finish('已应用', change ?? {}, selection === null ? undefined : selection ?? state.selected) });
    },
    cancel() {
      form = undefined;
      warning.replaceChildren();
      drawInspector();
    }
  };

  function finish(verb, change, selection) {
    busy = true;
    tools.forEach(item => { item.disabled = true; });
    state.selected = selection;
    state.notice = { verb, change, warnings: change.warnings };
    reload();
  }

  function drawInspector(opened) {
    const item = find(model, state.selected);
    form = opened ?? (item && (state.selected.kind === 'concept' ? conceptInspector(item, ctx) : relationshipInspector(item, ctx)));
    inspector.replaceChildren(form?.node ?? muted('在关系图中选择概念或关系，在此编辑其名称、同义词、列映射和基数。也可以用上方的工具新增、合并或删除。'));
    refreshTools();
  }

  function choose(selection) {
    const same = state.selected?.kind === selection.kind && state.selected?.id === selection.id;
    if (same && form && !form.opened) return;
    if (!leave()) return;
    state.selected = selection;
    draw();
  }

  function open(build) {
    if (!leave()) return;
    const opened = build();
    opened.opened = true;
    drawInspector(opened);
    opened.node.querySelector('input, select')?.focus();
  }

  // Undoes or redoes the newest count changes, one request each. A retry of a failed step continues the run.
  function step(via, count, version = data.version, done = []) {
    if (done.length === 0 && !leave()) return undefined;
    busy = true;
    refreshTools();
    progress.replaceChildren();
    let moved = false;
    const run = control.send('semantic/ontology/' + via, { expectedVersion: version }, { conflict,
      pending: count > 1 ? '正在' + verbs[via] + '（' + (done.length + 1) + '/' + count + '）…' : '正在' + verbs[via] + '…',
      onSuccess: result => {
        moved = true;
        const all = [...done, result.change ?? {}];
        if (all.length < count) queueMicrotask(() => step(via, count, result.version, all));
        else finish('已' + verbs[via], all.length === 1 ? all[0] : { summary: all.map(changeSummary) }, state.selected);
      } });
    return run.then(() => {
      if (moved) return;
      busy = false;
      refreshTools();
      if (done.length) {
        progress.replaceChildren(el('div', { role: 'alert', class: 'semantic-pending' },
          el('p', {}, '已' + verbs[via] + ' ' + done.length + ' 步，其余未完成。草稿已变化，请重新加载后再继续。'),
          button('重新加载', () => reload(), 'reload')));
      }
    });
  }

  const control = writer(wrapped);
  const selectedConcept = () => state.selected?.kind === 'concept' ? state.selected.id : undefined;
  const tools = [
    button('新增概念', () => open(() => newConceptForm(ctx)), 'add-concept'),
    button('新增关系', () => open(() => newRelationshipForm(ctx, selectedConcept())), 'add-relationship'),
    button('合并…', () => open(() => mergeForm(find(model, state.selected), ctx)), 'merge-concept'),
    button('删除…', () => open(() => deleteForm(state.selected, ctx)), 'delete-item'),
    button('撤销', () => step('undo', 1), 'undo'),
    button('重做', () => step('redo', 1), 'redo')
  ];
  const [, addRelationship, merge, remove, undo, redo] = tools;
  const [nextUndo, nextRedo] = [history?.undo?.[0], history?.redo?.[0]];
  if (nextUndo) undo.setAttribute('title', '撤销：' + changeSummary(nextUndo));
  if (nextRedo) redo.setAttribute('title', '重做：' + changeSummary(nextRedo));
  function refreshTools() {
    const selected = find(model, state.selected);
    const enabled = new Map([[addRelationship, model.concepts.length > 0], [merge, Boolean(selectedConcept()) && model.concepts.length > 1],
      [remove, Boolean(selected)], [undo, Boolean(nextUndo)], [redo, Boolean(nextRedo)]]);
    for (const item of tools) item.disabled = busy || enabled.get(item) === false;
    for (const item of historyButtons) item.disabled = busy;
  }

  const views = Object.entries({ graph: '关系图', list: '列表' }).map(([key, label]) => el('button', { type: 'button', role: 'tab', 'data-view': key,
    'aria-selected': String((state.tab ?? 'graph') === key), onclick: () => {
      if ((state.tab ?? 'graph') === key) return;
      state.tab = key;
      draw();
    } }, label));

  function choices(kind, items, label) {
    return el('ul', { class: 'ontology-choices', 'aria-label': label }, items.map(item => el('li', {}, el('button', { type: 'button',
      class: 'secondary', 'data-choose': kind + ':' + item.id,
      'aria-pressed': String(state.selected?.kind === kind && state.selected.id === item.id), onclick: () => choose({ kind, id: item.id }) },
    item.label, ' ', code(item.id)))));
  }

  function draw() {
    views.forEach(tab => tab.setAttribute('aria-selected', String(tab.getAttribute('data-view') === (state.tab ?? 'graph'))));
    const relationships = model.relationships ?? [];
    if (state.tab === 'list') {
      area.replaceChildren(el('h3', {}, '概念（' + model.concepts.length + '）'), choices('concept', model.concepts, '概念'),
        el('h3', {}, '关系（' + relationships.length + '）'), relationships.length ? choices('relationship', relationships, '关系') : muted('暂无关系。'));
    } else {
      const names = new Map(model.sources.map(source => [source.id, source.table]));
      area.replaceChildren(model.concepts.length ? graph(model.concepts, relationships, {
        selected: selectedConcept(), select: id => choose({ kind: 'concept', id }),
        selectedEdge: state.selected?.kind === 'relationship' ? state.selected.id : undefined,
        selectEdge: id => choose({ kind: 'relationship', id }), note: concept => names.get(concept.source) ?? concept.source
      }) : muted('暂无概念。用「新增概念」从已扫描的数据表开始。'));
    }
    drawInspector();
  }

  // --- History ---
  const historyButtons = [];
  function entry(item, index, via) {
    const action = button(via === 'undo' ? (index ? '撤销到此处（' + (index + 1) + ' 步）' : '撤销此步') : (index ? '重做到此处（' + (index + 1) + ' 步）' : '重做此步'),
      () => step(via, index + 1), via + '-to');
    historyButtons.push(action);
    const more = el('div');
    const detail = item.count > (item.summary?.length ?? 0) && button('查看全部 ' + item.count + ' 项', async () => {
      try {
        const { change } = await actions.read('semantic/ontology/history/' + item.change);
        if (!actions.signal.aborted) more.replaceChildren(el('ul', { class: 'source-list' }, (change.summary ?? []).map(text => el('li', {}, text))));
      } catch (error) {
        if (!actions.signal.aborted) more.replaceChildren(wrapped.error(error));
      }
    }, 'change-detail');
    return el('li', { 'data-change': item.change }, el('div', {}, el('p', {}, changeSummary(item)),
      el('small', {}, [actor(item.actor), timestamp(item.at)].filter(Boolean).join(' · ')), more),
    el('div', { class: 'semantic-actions' }, detail, action));
  }
  function historyPanel() {
    if (historyError) return [el('h3', {}, '编辑历史'), wrapped.error(historyError, () => reload())];
    const { undo: done = [], redo: undone = [] } = history;
    return [el('h3', {}, '编辑历史'),
      muted('列出当前草稿上的本体编辑，最新的在前。保存草稿、扫描采用或导入本体后，历史重新开始。'),
      done.length ? el('ol', { class: 'ontology-changes', 'data-history': 'undo' }, done.map((item, index) => entry(item, index, 'undo')))
        : muted('暂无可撤销的编辑。'),
      undone.length > 0 && [el('h3', {}, '已撤销（可重做）'),
        el('ol', { class: 'ontology-changes', 'data-history': 'redo' }, undone.map((item, index) => entry(item, index, 'redo')))]];
  }
  const historyNodes = historyPanel();

  draw();
  state.focus = () => (area.querySelector('[aria-pressed="true"]') ?? tools[0]).focus();
  return {
    unsaved: () => form?.dirty() ? '本体编辑器中有未应用的修改。请先应用或还原。' : null,
    nodes: [notice, data.review && el('p', { class: 'semantic-pending' }, '草稿正在审核中。应用新的修改会撤回这次提交。'),
      el('div', { class: 'ontology-toolbar', role: 'toolbar', 'aria-label': '本体编辑' }, tools.slice(0, 4),
        el('span', { class: 'ontology-divider', 'aria-hidden': 'true' }), tools.slice(4), control.status),
      control.feedback, progress, warning,
      el('div', { role: 'tablist', class: 'semantic-tabs', 'aria-label': '概念视图' }, views),
      el('div', { class: 'ontology-editor' }, area, inspector), historyNodes]
  };
}
