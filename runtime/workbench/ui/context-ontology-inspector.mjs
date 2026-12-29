// The forms of the ontology editor on the 本体 tab. Each form turns its fields into the typed operations of
// semantic/ontology-ops.mjs and sends only what changed, as one change: one draft revision and one undo step. The
// checks here catch input mistakes early and in Chinese; the server checks every operation again.
import { el, facts } from './views.mjs';
import { button, code, field, joined, muted, terms, textArea, textInput } from './parts.mjs';
import { originBadge } from './context-model.mjs';
import { cardinalities, columnOptions, joinFields, select, sourceOptions, tableName } from './context-ontology-import.mjs';

const conceptId = /^[A-Z][A-Za-z0-9]{0,63}$/;
const camelId = /^[a-z][A-Za-z0-9]{0,63}$/;
const lines = value => [...new Set(value.split('\n').map(item => item.trim()).filter(Boolean))];
const present = value => Array.isArray(value) ? (value.length ? value : undefined) : value || undefined;
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const confirmed = item => ['human', 'import'].includes(item.origin);

// The fields of values that differ from before. An emptied optional field becomes null, which removes it.
function changed(before, values, names) {
  const result = {};
  for (const name of names.filter(item => Object.hasOwn(values, item))) {
    const value = present(values[name]);
    if (!same(value, present(before[name]))) result[name] = value ?? null;
  }
  return result;
}

// values: label, description, synonyms, key, labelColumn and the properties as the form lists them.
export function conceptOps(concept, { properties, ...values }) {
  const update = changed(concept, values, ['label', 'description', 'synonyms', 'key', 'labelColumn']);
  const ops = Object.keys(update).length ? [{ op: 'updateConcept', id: concept.id, ...update }] : [];
  const known = new Map((concept.properties ?? []).map(item => [item.id, item]));
  const kept = new Set(properties.map(item => item.id));
  // Removals go first, so their columns are free for the properties that follow.
  for (const id of known.keys()) if (!kept.has(id)) ops.push({ op: 'unmapProperty', concept: concept.id, id });
  for (const item of properties) {
    const old = known.get(item.id);
    const fields = changed(old ?? {}, item, ['label', 'column', 'description', 'synonyms']);
    if (old && !Object.keys(fields).length) continue;
    ops.push({ op: 'mapProperty', concept: concept.id, id: item.id, ...fields, column: item.column });
  }
  return ops;
}

export function relationshipOps(relationship, values) {
  const update = changed(relationship, values, ['label', 'description', 'synonyms', 'from', 'to', 'cardinality', 'join']);
  return Object.keys(update).length ? [{ op: 'updateRelationship', id: relationship.id, ...update }] : [];
}

// Marking an element as confirmed rewrites one of its fields with the same value, which sets origin human.
export const confirmOp = (kind, item) => kind === 'concept'
  ? { op: 'updateConcept', id: item.id, label: item.label } : { op: 'updateRelationship', id: item.id, label: item.label };

const sourceOf = (model, conceptIdValue) => model.sources.find(source =>
  source.id === model.concepts.find(concept => concept.id === conceptIdValue)?.source);
const conceptOptions = (model, empty, skip) => [...(empty ? [['', empty]] : []),
  ...model.concepts.filter(concept => concept.id !== skip).map(concept => [concept.id, concept.label + '（' + concept.id + '）'])];

function describeFields(item = {}) {
  const label = textInput('label', item.label, { maxlength: 200 });
  const description = textArea('description', item.description, { rows: 2, maxlength: 4000 });
  const synonyms = textArea('synonyms', (item.synonyms ?? []).join('\n'), { rows: 2 });
  return { nodes: [field('名称', label), field('描述（可选）', description), field('同义词（可选，每行一个）', synonyms)],
    read: () => ({ label: label.value.trim(), description: description.value.trim(), synonyms: lines(synonyms.value) }) };
}

// Rows of column choices, for the key of a concept. columns returns the options of the current table.
function columnRows(name, values, columns, label) {
  const area = el('div', { class: 'admin-rows' });
  const rows = [];
  function add(value) {
    const row = { input: select(name, value, columns(), { 'aria-label': label }) };
    row.node = el('div', { class: 'semantic-actions' }, row.input,
      button('删除', () => { rows.splice(rows.indexOf(row), 1); row.node.remove(); }, 'remove-key'));
    rows.push(row);
    area.append(row.node);
  }
  (values.length ? values : ['']).forEach(add);
  return { node: el('div', { class: 'semantic-field' }, el('span', {}, label), area, el('div', {}, button('添加主键列', () => add(''), 'add-key'))),
    read: () => rows.map(row => row.input.value),
    refresh: () => rows.forEach(row => row.input.fill(columns(), row.input.value)) };
}

function checkKey(key) {
  if (!key.length || key.includes('')) return '请选择主键列。';
  if (new Set(key).size !== key.length) return '主键列不能重复。';
  return undefined;
}

// The frame of every form: its fields, the buttons, and the status and feedback of its own writer.
function shell(name, title, nodes, control, { label, hook, submit, extra = [] }) {
  return el('form', { class: 'semantic-form', 'data-form': name, onsubmit: event => {
    event.preventDefault();
    return submit();
  } }, el('h3', {}, title), nodes,
  el('div', { class: 'form-actions' }, control.status, extra, control.button(label, submit, hook, 'primary')), control.feedback);
}

function propertyTable(concept, source) {
  const rows = [];
  const body = el('tbody');
  const columns = () => columnOptions(source, '选择列');
  function add(property = {}) {
    const known = (property.synonyms ?? []).join('、');
    const row = { id: property.id ? null : textInput('propertyId', '', { placeholder: '例如 orderDate', 'aria-label': '属性标识' }),
      label: textInput('propertyLabel', property.label, { maxlength: 200, 'aria-label': '属性名称' }),
      column: select('propertyColumn', property.column, columns(), { 'aria-label': '属性对应的列' }),
      synonyms: textInput('propertySynonyms', known, { 'aria-label': '属性同义词' }),
      description: textInput('propertyDescription', property.description, { 'aria-label': '属性描述' }) };
    row.read = () => ({ id: property.id ?? row.id.value.trim(), label: row.label.value.trim(), column: row.column.value,
      description: row.description.value.trim(), synonyms: row.synonyms.value === known ? property.synonyms ?? [] : terms(row.synonyms.value) });
    row.node = el('tr', { 'data-property': property.id ?? '' }, el('th', { scope: 'row' }, property.id ? code(property.id) : row.id),
      el('td', {}, row.label), el('td', {}, row.column), el('td', {}, row.synonyms), el('td', {}, row.description),
      el('td', {}, button('删除', () => { rows.splice(rows.indexOf(row), 1); row.node.remove(); }, 'remove-property')));
    rows.push(row);
    body.append(row.node);
  }
  (concept.properties ?? []).forEach(add);
  return {
    node: el('div', { class: 'semantic-field' }, el('span', {}, '属性与列映射'), el('div', { class: 'semantic-scroll' },
      el('table', { class: 'semantic-table' }, el('thead', {}, el('tr', {}, ['标识', '名称', '列', '同义词（顿号分隔）', '描述', '操作']
        .map(text => el('th', { scope: 'col' }, text)))), body)), el('div', {}, button('添加属性', () => add(), 'add-property'))),
    read: () => rows.map(row => row.read())
  };
}

function checkProperties(properties) {
  const wrong = properties.find(item => !camelId.test(item.id));
  if (wrong) return '属性标识须以小写字母开头，只含字母和数字，最多 64 个字符' + (wrong.id ? '：' + wrong.id : '') + '。';
  if (new Set(properties.map(item => item.id)).size !== properties.length) return '属性标识不能重复。';
  const incomplete = properties.find(item => !item.label || !item.column);
  if (incomplete) return '请填写属性 ' + incomplete.id + ' 的名称和列。';
  const columns = new Map();
  for (const item of properties) {
    if (columns.has(item.column)) return '列 ' + item.column + ' 同时映射到属性 ' + columns.get(item.column) + ' 和 ' + item.id + '。';
    columns.set(item.column, item.id);
  }
  return undefined;
}

// ctx: model, writer() for a new writer, commit(control, ops, selection) to send ops, and cancel().
export function conceptInspector(concept, ctx) {
  const { model } = ctx;
  const control = ctx.writer();
  const source = model.sources.find(item => item.id === concept.source);
  const describe = describeFields(concept);
  const columns = () => columnOptions(source, '选择列');
  const key = columnRows('key', concept.key, columns, '主键列');
  const labelColumn = select('labelColumn', concept.labelColumn, columnOptions(source, '不指定'));
  const properties = propertyTable(concept, source);
  const read = () => ({ ...describe.read(), key: key.read(), labelColumn: labelColumn.value, properties: properties.read() });
  function submit() {
    const values = read();
    const problem = (!values.label && '请输入名称。') || checkKey(values.key) || checkProperties(values.properties);
    if (problem) return control.warn(problem);
    const ops = conceptOps(concept, values);
    if (!ops.length) return control.warn('没有需要应用的修改。');
    return ctx.commit(control, ops, { kind: 'concept', id: concept.id });
  }
  const confirm = !confirmed(concept) && button('标记为已确认', () => ctx.commit(control, [confirmOp('concept', concept)],
    { kind: 'concept', id: concept.id }), 'confirm-item');
  const node = el('div', { 'data-inspect': 'concept', 'data-concept': concept.id },
    el('div', {}, el('strong', {}, concept.label), ' ', code(concept.id), ' ', originBadge(concept.origin)),
    facts([['来源表', code(source ? tableName(source) : concept.source)], ['IRI', code(concept.iri)]]),
    shell('edit-concept', '编辑概念', [describe.nodes, key.node, field('名称列（可选）', labelColumn), properties.node,
      muted('来源表不能在此更换。可以新增使用其他表的概念，再把此概念合并过去。')],
    control, { label: '应用修改', hook: 'apply-edit', submit, extra: [confirm, button('还原', ctx.cancel, 'cancel-edit')] }));
  return { node, dirty: () => conceptOps(concept, read()).length > 0 };
}

export function relationshipInspector(relationship, ctx) {
  const { model } = ctx;
  const control = ctx.writer();
  const describe = describeFields(relationship);
  const ends = () => [sourceOf(model, from.value), sourceOf(model, to.value)];
  const from = select('from', relationship.from, conceptOptions(model), { onchange: () => joins.refresh() });
  const to = select('to', relationship.to, conceptOptions(model), { onchange: () => joins.refresh() });
  const cardinality = select('cardinality', relationship.cardinality, Object.entries(cardinalities));
  const joins = joinFields(relationship.join, ends);
  const read = () => ({ ...describe.read(), from: from.value, to: to.value, cardinality: cardinality.value, join: joins.read() });
  function submit() {
    const values = read();
    if (!values.label) return control.warn('请输入名称。');
    if (!values.join?.length) return control.warn('请选择连接列。');
    const ops = relationshipOps(relationship, values);
    if (!ops.length) return control.warn('没有需要应用的修改。');
    return ctx.commit(control, ops, { kind: 'relationship', id: relationship.id });
  }
  const end = id => model.concepts.find(concept => concept.id === id)?.label ?? id;
  const confirm = !confirmed(relationship) && button('标记为已确认', () => ctx.commit(control, [confirmOp('relationship', relationship)],
    { kind: 'relationship', id: relationship.id }), 'confirm-item');
  const node = el('div', { 'data-inspect': 'relationship', 'data-relationship': relationship.id },
    el('div', {}, el('strong', {}, end(relationship.from)), ' —' + relationship.label + '→ ', el('strong', {}, end(relationship.to)), ' ',
      code(relationship.id), ' ', originBadge(relationship.origin)),
    shell('edit-relationship', '编辑关系', [describe.nodes, el('div', { class: 'source-fields' }, field('起点概念', from), field('终点概念', to)),
      field('基数', cardinality), joins.node], control,
    { label: '应用修改', hook: 'apply-edit', submit, extra: [confirm, button('还原', ctx.cancel, 'cancel-edit')] }));
  return { node, dirty: () => { const values = read(); return !values.join || relationshipOps(relationship, values).length > 0; } };
}

export function newConceptForm(ctx) {
  const { model } = ctx;
  const control = ctx.writer();
  const id = textInput('conceptId', '', { placeholder: '例如 PurchaseOrder', 'aria-label': '概念标识' });
  const describe = describeFields();
  const source = select('source', '', sourceOptions(model, '选择来源表'), { onchange: () => {
    key.refresh();
    labelColumn.fill(columnOptions(chosen(), '不指定'), labelColumn.value);
  } });
  const chosen = () => model.sources.find(item => item.id === source.value);
  const key = columnRows('key', [], () => columnOptions(chosen(), '选择列'), '主键列');
  const labelColumn = select('labelColumn', '', columnOptions(undefined, '不指定'));
  function submit() {
    const values = describe.read();
    const value = id.value.trim();
    if (!conceptId.test(value)) return control.warn('概念标识须以大写字母开头，只含字母和数字，最多 64 个字符。');
    if (model.concepts.some(item => item.id === value)) return control.warn('概念标识 ' + value + ' 已存在。');
    if (!values.label) return control.warn('请输入名称。');
    if (!source.value) return control.warn('请选择来源表。');
    const problem = checkKey(key.read());
    if (problem) return control.warn(problem);
    const concept = { id: value, label: values.label, source: source.value, key: key.read() };
    for (const [name, item] of Object.entries({ description: values.description, synonyms: values.synonyms, labelColumn: labelColumn.value })) {
      if (present(item)) concept[name] = item;
    }
    return ctx.commit(control, [{ op: 'addConcept', concept }], { kind: 'concept', id: value });
  }
  const node = shell('add-concept', '新增概念', [field('标识', id), describe.nodes, field('来源表', source), key.node,
    field('名称列（可选）', labelColumn), muted('属性与列映射可在新增后选中此概念编辑。')], control,
  { label: '新增概念', hook: 'apply-add-concept', submit, extra: [button('取消', ctx.cancel, 'cancel-edit')] });
  return { node, dirty: () => Boolean(id.value.trim() || describe.read().label || source.value) };
}

export function newRelationshipForm(ctx, start) {
  const { model } = ctx;
  const control = ctx.writer();
  const id = textInput('relationshipId', '', { placeholder: '例如 placedBy', 'aria-label': '关系标识' });
  const describe = describeFields();
  const from = select('from', start ?? '', conceptOptions(model, '选择起点概念'), { onchange: () => joins.refresh() });
  const to = select('to', '', conceptOptions(model, '选择终点概念'), { onchange: () => joins.refresh() });
  const cardinality = select('cardinality', 'many-to-one', Object.entries(cardinalities));
  const joins = joinFields([], () => [sourceOf(model, from.value), sourceOf(model, to.value)]);
  function submit() {
    const values = describe.read();
    const value = id.value.trim();
    const join = joins.read();
    if (!camelId.test(value)) return control.warn('关系标识须以小写字母开头，只含字母和数字，最多 64 个字符。');
    if (model.relationships?.some(item => item.id === value)) return control.warn('关系标识 ' + value + ' 已存在。');
    if (!values.label) return control.warn('请输入名称。');
    if (!from.value || !to.value) return control.warn('请选择起点和终点概念。');
    if (!join?.length) return control.warn('请选择连接列。');
    const relationship = { id: value, label: values.label, from: from.value, to: to.value, cardinality: cardinality.value, join };
    if (values.description) relationship.description = values.description;
    if (values.synonyms.length) relationship.synonyms = values.synonyms;
    return ctx.commit(control, [{ op: 'addRelationship', relationship }], { kind: 'relationship', id: value });
  }
  const node = shell('add-relationship', '新增关系', [field('标识', id), describe.nodes,
    el('div', { class: 'source-fields' }, field('起点概念', from), field('终点概念', to)), field('基数', cardinality), joins.node], control,
  { label: '新增关系', hook: 'apply-add-relationship', submit, extra: [button('取消', ctx.cancel, 'cancel-edit')] });
  return { node, dirty: () => Boolean(id.value.trim() || describe.read().label || to.value) };
}

export function mergeForm(concept, ctx) {
  const { model } = ctx;
  const control = ctx.writer();
  const into = select('into', '', conceptOptions(model, '选择保留的概念', concept.id));
  const related = (model.relationships ?? []).filter(item => item.from === concept.id || item.to === concept.id);
  function submit() {
    if (!into.value) return control.warn('请选择要并入的概念。');
    return ctx.commit(control, [{ op: 'mergeConcepts', from: concept.id, into: into.value }], { kind: 'concept', id: into.value });
  }
  const node = shell('merge-concept', '合并概念', [el('p', {}, '将「', concept.label, '」（', code(concept.id), '）合并到另一个概念。'),
    field('保留的概念', into),
    muted('合并后，「' + concept.label + '」的名称和同义词成为保留概念的同义词'
      + (related.length ? '，' + related.length + ' 个关系改为连接保留概念' : '')
      + '。保留概念的表中有同名且类型兼容的列时，属性随之移动，否则移除。可以撤销。')], control,
  { label: '合并', hook: 'apply-merge', submit, extra: [button('取消', ctx.cancel, 'cancel-edit')] });
  return { node, dirty: () => Boolean(into.value) };
}

export function deleteForm(selection, ctx) {
  const { model } = ctx;
  const control = ctx.writer();
  if (selection.kind === 'relationship') {
    const relationship = model.relationships.find(item => item.id === selection.id);
    const submit = () => ctx.commit(control, [{ op: 'deleteRelationship', id: relationship.id }], null);
    return { dirty: () => false, node: shell('delete-item', '删除关系', [el('p', {}, '删除关系「', relationship.label, '」（', code(relationship.id), '）。可以撤销。')],
      control, { label: '删除', hook: 'apply-delete', submit, extra: [button('取消', ctx.cancel, 'cancel-edit')] }) };
  }
  const concept = model.concepts.find(item => item.id === selection.id);
  const related = (model.relationships ?? []).filter(item => item.from === concept.id || item.to === concept.id);
  const cascade = el('input', { type: 'checkbox', name: 'cascade' });
  function submit() {
    if (related.length && !cascade.checked) return control.warn('此概念仍有关系。请勾选同时删除这些关系，或先逐个删除。');
    return ctx.commit(control, [{ op: 'deleteConcept', id: concept.id, ...(related.length ? { cascade: true } : {}) }], null);
  }
  return { dirty: () => false, node: shell('delete-item', '删除概念', [el('p', {}, '删除概念「', concept.label, '」（', code(concept.id), '）及其属性映射。可以撤销。'),
    related.length > 0 && el('label', { class: 'semantic-options' }, cascade,
      '同时删除 ' + related.length + ' 个相关关系：' + joined(related.map(item => item.label + '（' + item.id + '）')))],
  control, { label: '删除', hook: 'apply-delete', submit, extra: [button('取消', ctx.cancel, 'cancel-edit')] }) };
}
