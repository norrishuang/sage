// Import of an OWL ontology in the 本体 tab: the file, its result, and the mappings that are still missing.
import { el, facts, panel } from './views.mjs';
import { button, code, field, muted, table, textArea } from './parts.mjs';
import { writer } from './writer.mjs';

export const importBytes = 1024 * 1024;
export const cardinalities = { 'one-to-one': '一对一', 'one-to-many': '一对多', 'many-to-one': '多对一', 'many-to-many': '多对多' };
const kindLabels = { concept: '概念', property: '属性', relationship: '关系' };
const reasons = {
  mapping_missing: '缺少表列映射', table_unknown: '找不到映射的表', column_unknown: '找不到映射的列', key_missing: '无法确定主键列',
  iri_invalid: 'IRI 无效或过长', domain_missing: '未声明定义域（rdfs:domain）', domain_unknown: '定义域不是文件中的类',
  domain_ambiguous: '定义域包含多个类', range_missing: '未声明值域（rdfs:range）', range_ambiguous: '值域包含多个类',
  concept_pending: '所属概念待映射', concept_unknown: '连接的类不在文件或模型中'
};
const plain = value => value.toLowerCase().replace(/[^a-z0-9]/g, '');
const alike = (a, b) => plain(a) === plain(b) || plain(a) + 's' === plain(b) || plain(a) === plain(b) + 's';

export function select(name, value, options, extra = {}) {
  const node = el('select', { name, ...extra });
  node.fill = (items, chosen) => {
    node.replaceChildren(...items.map(([id, label]) => el('option', { value: id, selected: id === chosen }, label)));
    node.value = items.some(([id]) => id === chosen) ? chosen : items[0]?.[0] ?? '';
  };
  node.fill(options, value ?? '');
  return node;
}
export const tableName = source => source.database + '.' + source.table;
export const columnOptions = (source, empty) => [['', empty], ...(source?.columns ?? []).map(column => [column.name, column.name + ' · ' + column.type])];
export const sourceOptions = (model, empty) => [...(empty ? [['', empty]] : []), ...model.sources.map(source => [source.id, tableName(source)])];

// Pairs of join columns. ends returns the current table of each side.
export function joinFields(pairs, ends) {
  const area = el('div', { class: 'admin-rows' });
  const rows = [];
  function add(pair = {}) {
    const [from, to] = ends();
    const row = { from: select('joinFrom', pair.from, columnOptions(from, '选择起点列'), { 'aria-label': '起点列' }),
      to: select('joinTo', pair.to, columnOptions(to, '选择终点列'), { 'aria-label': '终点列' }) };
    row.node = el('div', { class: 'semantic-actions' }, row.from, ' = ', row.to,
      button('删除', () => { rows.splice(rows.indexOf(row), 1); row.node.remove(); }, 'remove-join'));
    rows.push(row);
    area.append(row.node);
  }
  (pairs?.length ? pairs : [{}]).forEach(add);
  return {
    node: el('div', { class: 'semantic-field' }, el('span', {}, '连接列'), area, el('div', {}, button('添加连接列', () => add(), 'add-join'))),
    refresh() {
      const [from, to] = ends();
      for (const row of rows) {
        row.from.fill(columnOptions(from, '选择起点列'), row.from.value);
        row.to.fill(columnOptions(to, '选择终点列'), row.to.value);
      }
    },
    // Rows without any choice are ignored. null means that a row is half filled.
    read() {
      const filled = rows.map(row => ({ from: row.from.value, to: row.to.value })).filter(pair => pair.from || pair.to);
      return filled.every(pair => pair.from && pair.to) ? filled : null;
    }
  };
}

// Fields for everything in pending. read returns the mappings, keyed by id, on top of those sent before.
function mappingForm(model, pending, known) {
  const concepts = new Map(model.concepts.map(concept => [concept.id, concept]));
  const sources = new Map(model.sources.map(source => [source.id, source]));
  const waiting = new Map();
  const refreshers = [];
  const readers = [];
  const refresh = () => refreshers.forEach(run => run());
  const reason = item => el('p', { class: 'muted' }, (reasons[item.reason] ?? item.reason) + (item.detail ? '：' + item.detail : ''));
  const title = item => el('div', {}, el('strong', {}, item.label), ' ', code(item.id), ' ', el('small', { class: 'muted' }, item.iri));

  function propertyRow(item, sourceOf, target) {
    const previous = concepts.get(item.concept)?.properties?.find(property => property.id === item.id)?.column;
    const column = select('column', '', columnOptions(null, '暂不映射'), { 'aria-label': item.label + ' 的列' });
    let shown;
    const update = () => {
      const source = sourceOf();
      // The suggestion appears once per table, so a cleared choice stays cleared.
      if (source === shown) return;
      shown = source;
      const names = source?.columns.map(({ name }) => name) ?? [];
      const guess = [column.value, previous].find(name => names.includes(name)) ?? names.find(name => plain(name) === plain(item.id));
      column.fill(columnOptions(source, '暂不映射'), guess ?? '');
    };
    update();
    refreshers.push(update);
    readers.push(() => { if (column.value) (target().properties ??= {})[item.id] = column.value; });
    return el('tr', { 'data-pending': item.iri }, el('th', { scope: 'row' }, title(item)), el('td', {}, reason(item)), el('td', {}, column));
  }
  const propertyTable = rows => rows.length > 0 && table(['属性', '原因', '列'], rows);

  const next = structuredClone(known);
  const conceptMapping = id => (next.concepts ??= {})[id] ??= {};
  const conceptNodes = pending.filter(item => item.kind === 'concept').map(item => {
    const guess = concepts.get(item.id)?.source ?? item.source ?? model.sources.find(source => alike(source.table, item.id))?.id;
    const table_ = select('source', guess, sourceOptions(model, '暂不映射'), { onchange: () => refresh() });
    const key = select('key', '', columnOptions(null, '自动选择'));
    const source = () => sources.get(table_.value);
    const update = () => key.fill(columnOptions(source(), '自动选择'), key.value);
    update();
    refreshers.push(update);
    waiting.set(item.id, source);
    readers.push(() => {
      if (!table_.value) return;
      const mapping = conceptMapping(item.id);
      mapping.source = table_.value;
      if (key.value) mapping.key = [key.value];
      else delete mapping.key;
      delete mapping.labelColumn;
    });
    return el('div', { class: 'semantic-item', 'data-pending': item.iri }, title(item), reason(item),
      el('div', { class: 'source-fields' }, field('来源表', table_), field('主键列', key)),
      propertyTable(pending.filter(other => other.kind === 'property' && other.concept === item.id)
        .map(other => propertyRow(other, source, () => table_.value ? conceptMapping(item.id) : {}))));
  });

  const loose = pending.filter(item => item.kind === 'property' && item.concept && !waiting.has(item.concept));
  const looseTable = propertyTable(loose.map(item =>
    propertyRow(item, () => sources.get(concepts.get(item.concept)?.source ?? item.source), () => conceptMapping(item.concept))));

  const conceptOptions = [['', '选择概念'], ...[...concepts.values()].map(concept => [concept.id, concept.label + '（' + concept.id + '）']),
    ...pending.filter(item => item.kind === 'concept' && !concepts.has(item.id)).map(item => [item.id, item.label + '（' + item.id + '）'])];
  const relationshipNodes = pending.filter(item => item.kind === 'relationship').map(item => {
    const side = name => {
      const choice = !item[name] && select(name, '', conceptOptions, { onchange: () => refresh() });
      const id = () => choice ? choice.value : item[name];
      return { choice, id, source: () => waiting.get(id())?.() ?? sources.get(concepts.get(id())?.source) };
    };
    const [from, to] = [side('from'), side('to')];
    const cardinality = select('cardinality', '', [['', '按文件声明'], ...Object.entries(cardinalities)]);
    const joins = joinFields([], () => [from.source(), to.source()]);
    refreshers.push(joins.refresh);
    readers.push(() => {
      const join = joins.read();
      if (!join) return '请补全关系「' + item.label + '」的连接列。';
      if (!join.length) return undefined;
      if (!from.id() || !to.id()) return '请选择关系「' + item.label + '」连接的概念。';
      (next.relationships ??= {})[item.id] = { ...(from.choice ? { from: from.id() } : {}), ...(to.choice ? { to: to.id() } : {}),
        ...(cardinality.value ? { cardinality: cardinality.value } : {}), join };
      return undefined;
    });
    return el('div', { class: 'semantic-item', 'data-pending': item.iri }, title(item), reason(item),
      muted((concepts.get(item.from)?.label ?? item.from ?? '？') + ' → ' + (concepts.get(item.to)?.label ?? item.to ?? '？')),
      el('div', { class: 'source-fields' }, from.choice && field('起点概念', from.choice), to.choice && field('终点概念', to.choice),
        field('基数', cardinality)), joins.node);
  });
  const unusable = pending.filter(item => item.kind === 'property' && !item.concept);
  return {
    nodes: [conceptNodes, looseTable && [el('h3', {}, '已导入概念的属性'), looseTable], relationshipNodes,
      unusable.length > 0 && [el('h3', {}, '需要修改文件的属性'), el('ul', { class: 'source-list' }, unusable.map(item =>
        el('li', { 'data-pending': item.iri }, title(item), reason(item))))]],
    mappable: pending.length > unusable.length,
    read() {
      const problem = readers.map(run => run()).find(Boolean);
      return problem ? { problem } : { mappings: next };
    }
  };
}

function resultPanel({ result }, form, submit, control) {
  const { counts, pending, skipped, removed } = result;
  return panel('导入结果', facts([['已写入草稿', '概念 ' + counts.concepts + '，属性 ' + counts.properties + '，关系 ' + counts.relationships],
    ['待补全映射', String(pending.length)], ['保留人工内容', skipped.length > 0 && String(skipped.length)]].filter(([, value]) => value)),
  skipped.length > 0 && el('details', { class: 'expandable' }, el('summary', {}, '未覆盖的人工确认内容（' + skipped.length + '）'),
    el('ul', { class: 'source-list' }, skipped.map(item => el('li', {}, kindLabels[item.kind] + ' ' + item.label + ' ', code(item.id))))),
  removed.length > 0 && el('p', { class: 'semantic-pending' }, '以下关系的连接列随概念换表而失效，已移除：' + removed.map(item => item.id).join('、')),
  pending.length > 0 && el('form', { class: 'semantic-form', 'data-form': 'ontology-mappings', onsubmit: event => {
    event.preventDefault();
    return submit();
  } }, muted('待补全的内容尚未写入草稿。选择对应的表和列后重新导入；留空的项目会继续保留在此列表。'), form.nodes,
  form.mappable && el('div', { class: 'form-actions' }, control.status, control.button('按以上映射重新导入', submit, 'apply-mappings', 'primary')), control.feedback));
}

// session keeps the text and mappings between two imports. done receives it with the result of this import.
export function importPanel({ data, model, session, actions, unsaved, done }) {
  const control = writer(actions);
  const text = textArea('ontology', session?.text, { rows: 8, spellcheck: 'false', class: 'semantic-json', placeholder: '@prefix owl: <http://www.w3.org/2002/07/owl#> .' });
  const file = el('input', { type: 'file', name: 'ontologyFile', accept: '.ttl,.owl,.rdf,text/turtle', onchange: async () => {
    const [chosen] = file.files ?? [];
    if (!chosen) return;
    if (chosen.size > importBytes) {
      control.warn('文件超过 1 MB，请拆分后再导入。');
      return;
    }
    control.clear();
    text.value = await chosen.text();
  } });

  function send(target, value, mappings) {
    const blocked = unsaved();
    if (blocked) return target.warn(blocked);
    return target.send('semantic/ontology/import', { expectedVersion: data.version, format: 'turtle', text: value,
      ...(Object.keys(mappings).length ? { mappings } : {}) }, { limit: importBytes, conflict: '重新加载后需要再次选择文件和映射。',
      onSuccess: result => done({ text: value, mappings, result }) });
  }
  function submit() {
    if (!text.value.trim()) return control.warn('请选择文件或粘贴 Turtle 内容。');
    return send(control, text.value, text.value === session?.text ? session.mappings : {});
  }

  const mapping = writer(actions);
  const form = session && mappingForm(model, session.result.pending, session.mappings);
  function submitMappings() {
    const { problem, mappings } = form.read();
    return problem ? mapping.warn(problem) : send(mapping, session.text, mappings);
  }
  return [session && resultPanel(session, form, submitMappings, mapping),
    panel('导入本体', el('form', { class: 'semantic-form', 'data-form': 'ontology-import', onsubmit: event => {
      event.preventDefault();
      return submit();
    } }, muted('支持 Turtle（.ttl），请求最大 1 MB。类、数据属性和对象属性分别成为概念、属性和关系，合并到当前草稿。导入内容视为人工确认，后续扫描不覆盖；已由人工编辑或确认的同名内容不会被替换。'),
    field('选择文件', file), field('或粘贴内容', text),
    el('details', { class: 'expandable' }, el('summary', {}, '在文件中声明表列映射'), muted('也可以导入后在此页面补全。'),
      el('pre', { class: 'ontology-code' }, el('code', {}, '@prefix sage: <urn:sage:vocab#> .\n'
        + ':Order sage:mappedTo "sales_mart.orders" ; sage:keyColumn "order_id" .\n:orderDate sage:column "order_date" .\n'
        + ':placedBy sage:join [ sage:fromColumn "customer_id" ; sage:toColumn "customer_id" ] .'))),
    el('div', { class: 'form-actions' }, control.status, control.button('导入到草稿', submit, 'import-ontology', 'primary')), control.feedback))].filter(Boolean);
}
