// 本体 tab: the concepts and relationships of one revision as a graph and a list, their labels and column mappings, and
// the import and export of OWL. It edits the same draft as the 语义模型 tab.
import { contextPath } from './routes.mjs';
import { el, facts, link, panel, state as emptyState } from './views.mjs';
import { button, code, field, hash, joined, muted, table, terms, textArea, textInput } from './parts.mjs';
import { writer } from './writer.mjs';
import { notConnected, semanticAccess, semanticState } from './semantic.mjs';
import { originBadge } from './context-model.mjs';
import { graph } from './context-ontology-graph.mjs';
import { cardinalities, columnOptions, importPanel, joinFields, select, sourceOptions, tableName } from './context-ontology-import.mjs';
import { suggestionPanel } from './context-ontology-suggest.mjs';

const draftBytes = 1024 * 1024;
const propertyId = /^[a-z][A-Za-z0-9]{0,63}$/;
const lines = value => [...new Set(value.split('\n').map(item => item.trim()).filter(Boolean))];

// Empty optional fields are left out of the model.
function assign(item, values) {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined || value === '' || (Array.isArray(value) && !value.length)) delete item[key];
    else item[key] = value;
  }
}

function describeFields(item) {
  const label = textInput('label', item.label, { maxlength: 200 });
  const description = textArea('description', item.description, { rows: 3, maxlength: 4000 });
  const synonyms = textArea('synonyms', (item.synonyms ?? []).join('\n'), { rows: 3 });
  return { nodes: [field('名称', label), field('描述', description), field('同义词（每行一个）', synonyms)],
    read: () => ({ label: label.value.trim(), description: description.value.trim(), synonyms: lines(synonyms.value) }) };
}

function formShell(name, content, submit, cancel) {
  const feedback = el('p', { role: 'alert' });
  return el('form', { class: 'semantic-form', 'data-form': name, onsubmit: event => {
    event.preventDefault();
    feedback.textContent = submit() ?? '';
  } }, content, muted('应用后，此项标记为人工确认。后续扫描和本体导入都不会覆盖它。'), feedback,
  el('div', { class: 'semantic-actions' }, el('button', { type: 'submit', class: 'secondary', 'data-action': 'apply-edit' }, '应用'),
    button('取消', cancel, 'cancel-edit')));
}

function conceptForm(item, model, apply, cancel) {
  const sources = new Map(model.sources.map(source => [source.id, source]));
  const describe = describeFields(item);
  const source = select('source', item.source, sourceOptions(model), { onchange: () => pickers.forEach(run => run()) });
  const columns = empty => columnOptions(sources.get(source.value), empty);
  const pickers = [];
  const picker = (name, value, empty, label) => {
    const node = select(name, value, columns(empty), label ? { 'aria-label': label } : {});
    const update = () => node.fill(columns(empty), node.value);
    pickers.push(update);
    return node;
  };

  const keyArea = el('div', { class: 'admin-rows' });
  const keys = [];
  function addKey(value) {
    const row = { input: picker('key', value, '选择列', '主键列') };
    row.node = el('div', { class: 'semantic-actions' }, row.input, button('删除', () => { keys.splice(keys.indexOf(row), 1); row.node.remove(); }, 'remove-key'));
    keys.push(row);
    keyArea.append(row.node);
  }
  item.key.forEach(addKey);
  const labelColumn = picker('labelColumn', item.labelColumn, '不指定');

  const rows = [];
  const body = el('tbody');
  function addProperty(property) {
    const known = property.synonyms?.join('、') ?? '';
    const row = { property, id: property.id ? null : textInput('propertyId', '', { placeholder: '例如 orderDate', 'aria-label': '属性标识' }),
      label: textInput('propertyLabel', property.label, { maxlength: 200, 'aria-label': '属性名称' }),
      column: picker('propertyColumn', property.column, '选择列', '属性对应的列'),
      synonyms: textInput('propertySynonyms', known, { 'aria-label': '属性同义词' }),
      description: textInput('propertyDescription', property.description, { 'aria-label': '属性描述' }) };
    row.read = () => {
      const next = { ...property };
      assign(next, { id: property.id ?? row.id.value.trim(), label: row.label.value.trim(), column: row.column.value,
        description: row.description.value.trim(), ...(row.synonyms.value === known ? {} : { synonyms: terms(row.synonyms.value) }) });
      return next;
    };
    row.node = el('tr', { 'data-property': property.id ?? '' }, el('th', { scope: 'row' }, property.id ? code(property.id) : row.id), el('td', {}, row.label),
      el('td', {}, row.column), el('td', {}, row.synonyms), el('td', {}, row.description),
      el('td', {}, button('删除', () => { rows.splice(rows.indexOf(row), 1); row.node.remove(); }, 'remove-property')));
    rows.push(row);
    body.append(row.node);
  }
  (item.properties ?? []).forEach(addProperty);

  function submit() {
    const values = describe.read();
    const key = keys.map(row => row.input.value);
    const properties = rows.map(row => row.read());
    if (!values.label) return '请输入名称。';
    if (!key.length || key.includes(undefined) || key.includes('')) return '请选择主键列。';
    if (new Set(key).size !== key.length) return '主键列不能重复。';
    if (properties.some(property => !propertyId.test(property.id ?? ''))) return '属性标识须以小写字母开头，只含字母和数字，最多 64 个字符。';
    if (new Set(properties.map(property => property.id)).size !== properties.length) return '属性标识不能重复。';
    const incomplete = properties.find(property => !property.label || !property.column);
    if (incomplete) return '请填写属性 ' + incomplete.id + ' 的名称和列。';
    return apply(() => assign(item, { ...values, source: source.value, key, labelColumn: labelColumn.value, properties }));
  }
  return formShell('edit-concept', [describe.nodes,
    el('div', { class: 'source-fields' }, field('来源表', source), field('名称列（可选）', labelColumn)),
    el('div', { class: 'semantic-field' }, el('span', {}, '主键列'), keyArea, el('div', {}, button('添加主键列', () => addKey(''), 'add-key'))),
    el('div', { class: 'semantic-field' }, el('span', {}, '属性与列映射'), el('div', { class: 'semantic-scroll' }, el('table', { class: 'semantic-table' },
      el('thead', {}, el('tr', {}, ['标识', '名称', '列', '同义词（用顿号分隔）', '描述', '操作'].map(label => el('th', { scope: 'col' }, label)))), body)),
    el('div', {}, button('添加属性', () => addProperty({}), 'add-property')))], submit, cancel);
}

function relationshipForm(item, model, apply, cancel) {
  const describe = describeFields(item);
  const cardinality = select('cardinality', item.cardinality, Object.entries(cardinalities));
  const sourceOf = id => model.sources.find(source => source.id === model.concepts.find(concept => concept.id === id)?.source);
  const joins = joinFields(item.join, () => [sourceOf(item.from), sourceOf(item.to)]);
  return formShell('edit-relationship', [describe.nodes, field('基数', cardinality), joins.node], () => {
    const values = describe.read();
    const join = joins.read();
    if (!values.label) return '请输入名称。';
    if (!join?.length) return '请选择连接列。';
    return apply(() => assign(item, { ...values, cardinality: cardinality.value, join }));
  }, cancel);
}

// One element with its form. Only this element is replaced when its form opens, so other open forms keep their input.
function editable(item, editor, render, form) {
  let node;
  let opened;
  const draw = () => {
    const next = render(editor && !opened && el('div', { class: 'semantic-actions' }, button('编辑', open, 'edit-item'),
      !['human', 'import'].includes(item.origin) && button('标记为已确认', () => editor.change(item, () => {}), 'confirm-item')), opened);
    node?.replaceWith(next);
    node = next;
  };
  function open() {
    editor.forms.add(item);
    opened = form(item, editor.model, change => editor.change(item, change), () => {
      editor.forms.delete(item);
      opened = undefined;
      draw();
      node.querySelector('button')?.focus();
    });
    draw();
    opened.querySelector('input')?.focus();
  }
  draw();
  return node;
}

function conceptItem(item, model, editor) {
  const source = model.sources.find(entry => entry.id === item.source);
  const types = new Map(source?.columns.map(column => [column.name, column.type]));
  return editable(item, editor, (tools, form) => el('div', { class: 'semantic-item', 'data-concept': item.id },
    el('div', {}, el('strong', {}, item.label), ' ', code(item.id), ' ', originBadge(item.origin)),
    form ?? [item.description && el('p', {}, item.description),
      facts([['同义词', joined(item.synonyms)], ['来源表', code(source ? tableName(source) : item.source)], ['主键', code(item.key.join('，'))],
        ['名称列', code(item.labelColumn)], ['IRI', code(item.iri)]]),
      item.properties?.length > 0 && el('details', { class: 'expandable' }, el('summary', {}, '属性（' + item.properties.length + '）'),
        table(['属性', '列', '同义词', '描述'], item.properties.map(property => el('tr', {}, el('th', { scope: 'row' }, property.label, ' ', code(property.id)),
          el('td', {}, code(property.column), types.get(property.column) && el('small', {}, ' ' + types.get(property.column))),
          el('td', {}, joined(property.synonyms) ?? '无'), el('td', {}, property.description ?? '无'))))), tools]), conceptForm);
}

function relationshipItem(item, model, editor) {
  const end = id => el('strong', {}, model.concepts.find(concept => concept.id === id)?.label ?? id);
  return editable(item, editor, (tools, form) => el('div', { class: 'semantic-item', 'data-relationship': item.id },
    el('div', {}, end(item.from), ' —' + item.label + '→ ', end(item.to), ' （' + (cardinalities[item.cardinality] ?? item.cardinality) + '，',
      code(item.join.map(pair => pair.from + ' = ' + pair.to).join('，')), '） ', originBadge(item.origin)),
    form ?? [item.description && el('p', {}, item.description), item.synonyms?.length > 0 && el('p', {}, '同义词 ' + joined(item.synonyms)), tools]),
  relationshipForm);
}

// The graph or the list of concepts, then the relationships. view keeps the chosen tab and concept between redraws.
function ontologyView(model, editor, view) {
  const area = el('div');
  const tabs = Object.entries({ graph: '关系图', list: '列表' }).map(([key, label]) => el('button', { type: 'button', role: 'tab', 'data-view': key,
    onclick: () => {
      if (view.tab === key || editor?.blocked()) return;
      view.tab = key;
      draw();
    } }, label));
  function draw() {
    tabs.forEach(tab => tab.setAttribute('aria-selected', String(tab.getAttribute('data-view') === view.tab)));
    if (view.tab === 'list') {
      area.replaceChildren(...model.concepts.map(item => conceptItem(item, model, editor)));
      return;
    }
    const chosen = model.concepts.find(concept => concept.id === view.selected);
    const card = el('div', { 'aria-live': 'polite' }, chosen ? conceptItem(chosen, model, editor) : muted('选择一个概念，查看属性和列映射。'));
    const names = new Map(model.sources.map(source => [source.id, source.table]));
    area.replaceChildren(graph(model.concepts, model.relationships ?? [], { selected: view.selected, note: concept => names.get(concept.source) ?? concept.source,
      select: id => {
        if (view.selected === id || editor?.blocked()) return;
        view.selected = id;
        draw();
        area.querySelector('[aria-pressed="true"]')?.focus();
      } }), card);
  }
  draw();
  const relationships = model.relationships ?? [];
  return [el('div', { role: 'tablist', class: 'semantic-tabs', 'aria-label': '概念视图' }, tabs), area,
    el('h3', {}, '关系（' + relationships.length + '）'),
    relationships.length ? relationships.map(item => relationshipItem(item, model, editor)) : muted('暂无关系。')];
}

function draftEditor(stored, data, actions, view) {
  const model = structuredClone(stored);
  const control = writer(actions);
  const notice = el('p', { role: 'status', class: 'muted' });
  const area = el('div');
  let changed = false;
  const discard = button('放弃修改', () => actions.refresh(), 'discard-draft');
  const editor = {
    model, forms: new Set(),
    // Redrawing would close the other open forms, so switching views waits for them.
    blocked() {
      if (!editor.forms.size) return false;
      control.warn('请先应用或取消正在编辑的内容。');
      return true;
    },
    // Runs one edit. Another open form would lose its input in the redraw, so the text of the refusal is returned.
    change(item, update) {
      if ([...editor.forms].some(other => other !== item)) {
        const message = '请先应用或取消其他正在编辑的内容。';
        control.warn(message);
        return message;
      }
      update();
      item.origin = 'human';
      editor.forms.clear();
      control.clear();
      changed = true;
      draw();
      return undefined;
    }
  };
  function draw() {
    notice.textContent = changed ? '有未保存的修改。' : '';
    discard.hidden = !changed;
    area.replaceChildren(...ontologyView(model, editor, view).flat());
  }
  function save() {
    if (editor.blocked()) return undefined;
    if (!changed) return control.warn('没有需要保存的修改。');
    return control.send('semantic/draft', { expectedVersion: data.version, model }, { method: 'PUT', limit: draftBytes,
      conflict: '重新加载会放弃未保存的修改。', onSuccess: () => {
        changed = false;
        actions.refresh('草稿已保存。');
      } });
  }
  draw();
  return { unsaved: () => changed || editor.forms.size ? '当前草稿有未保存的修改。请先保存或放弃修改。' : null,
    nodes: [area, notice, el('div', { class: 'form-actions' }, control.status, discard, control.button('保存草稿', save, 'save-ontology', 'primary')), control.feedback] };
}

// A download by the browser itself, which sends the session of the page.
const exportLink = (id, revision, label) => el('a', { class: 'button', download: true, 'data-export': revision,
  href: '/v1/contexts/' + encodeURIComponent(id) + '/semantic/revisions/' + revision + '/ontology.ttl' }, label);

export async function ontologyTab(domain, actions) {
  const page = el('div');
  const access = semanticAccess(domain);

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
    const editor = access.edit && draftEditor(model, data, actions, view);
    const { approved } = data;
    const imports = editor ? importPanel({ data, model, session, actions, unsaved: editor.unsaved, done }) : [];
    const suggestions = editor && await suggestionPanel({ data, actions, unsaved: editor.unsaved, done: notice => actions.refresh(notice) });
    return [session && imports[0],
      panel('概念与关系', el('p', { class: 'muted' }, label + ' ', hash(current.revision), access.edit
        ? '。修改保存为草稿，与语义模型一起提交审核。' : '。当前身份只能查看。'),
      editor ? editor.nodes : ontologyView(model, null, view)),
      suggestions,
      panel('导出', muted('导出为 Turtle，包含概念、关系、数据表和映射，可由 Protégé 等工具打开。'), el('div', { class: 'suggestions' },
        approved && exportLink(domain.id, approved.revision, '导出已生效修订'),
        current.revision !== approved?.revision && exportLink(domain.id, current.revision, '导出' + label))),
      imports.at(-1),
      access.edit && data.draft && link(contextPath(domain.id, 'releases'), '前往发布页提交审核', 'button')].filter(Boolean);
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
