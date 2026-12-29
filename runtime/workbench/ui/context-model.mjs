// The physical layer of a semantic model: tables and columns, metrics and verified queries, with structured forms.
import { el, facts } from './views.mjs';
import { button, code, field, joined, muted, textArea, textInput } from './parts.mjs';
import { elementTrial } from './context-trial.mjs';

const origins = { scan: '扫描', llm: 'LLM · 待人工确认', human: '人工确认', import: '导入' };
const columnRoles = { identifier: '标识', dimension: '维度', measure: '度量', time: '时间', attribute: '属性' };
const sensitivities = { public: '公开', internal: '内部', confidential: '机密', restricted: '受限' };

export const details = (title, ...nodes) => el('details', { class: 'expandable' }, el('summary', {}, title), ...nodes);
export const originBadge = origin => origins[origin] && el('span', { class: 'badge origin-' + origin }, origins[origin]);

// A person or an imported file vouches for an element. Scan and LLM content waits for a person.
const confirmed = item => ['human', 'import'].includes(item.origin);

export function unconfirmed(model) {
  return [...(model.sources ?? []).flatMap(source => [source, ...(source.columns ?? [])]),
    ...['metrics', 'verifiedQueries'].flatMap(kind => model[kind] ?? [])].filter(item => item.origin === 'llm').length;
}

// Mirrors semantic/metric-definition.mjs, which the browser cannot load.
const metricExpression = item => item.expression ?? (!item.measure ? undefined : item.measure.agg === 'COUNT_DISTINCT'
  ? `COUNT(DISTINCT ${item.measure.column})` : `${item.measure.agg}(${item.measure.column ?? '*'})`);
const filterText = filter => typeof filter === 'string' ? filter
  : [filter.column, filter.op, ...'value' in filter ? [JSON.stringify(filter.value)] : [], ...filter.values ? [JSON.stringify(filter.values)] : []].join(' ');

const lines = value => [...new Set(value.split('\n').map(item => item.trim()).filter(Boolean))];

// Each control reads one key of the element. An undefined value removes the key.
const control = {
  text: (key, label, extra) => item => {
    const input = textInput(key, item[key], extra);
    return { key, label, node: field(label, input), read: () => input.value.trim() || undefined };
  },
  area: (key, label, extra) => item => {
    const input = textArea(key, item[key], { rows: 3, ...extra });
    return { key, label, node: field(label, input), read: () => input.value.trim() || undefined };
  },
  lines: (key, label, extra) => item => {
    const input = textArea(key, (item[key] ?? []).join('\n'), { rows: 3, ...extra });
    return { key, label, node: field(label + '（每行一个）', input), read: () => {
      const values = lines(input.value);
      return values.length ? values : undefined;
    } };
  },
  select: (key, label, options) => item => {
    const input = el('select', { name: key }, el('option', { value: '' }, '未标注'),
      Object.entries(options).map(([value, name]) => el('option', { value }, name)));
    input.value = item[key] ?? '';
    return { key, label, node: field(label, input), read: () => input.value || undefined };
  },
  // options(model, item) lists the values with their names. Chosen values keep their order; new ones follow.
  checks: (key, label, options) => (item, model) => {
    const before = item[key] ?? [];
    const boxes = options(model, item).map(([value, name]) => ({ value,
      input: el('input', { type: 'checkbox', name: key, value, checked: before.includes(value) }), name }));
    return { key, label, node: el('fieldset', { class: 'semantic-options' }, el('legend', {}, label),
      boxes.map(({ input, name }) => el('label', {}, input, name))), read: () => {
      const chosen = boxes.filter(({ input }) => input.checked).map(({ value }) => value);
      const values = [...before.filter(value => chosen.includes(value)), ...chosen.filter(value => !before.includes(value))];
      return values.length ? values : undefined;
    } };
  }
};
const required = build => (...args) => ({ ...build(...args), required: true });
// Structured metric parts are shown and kept as they are; their editor is a later step.
const keptWhen = (structured, label, show, build) => (item, model) => structured(item)
  ? { key: structured(item), label, node: field(label, el('div', {}, show(item).map(text => el('div', {}, code(text))))),
    read: () => item[structured(item)] }
  : build(item, model);
const objectFilters = item => item.filters?.some(filter => typeof filter !== 'string') && 'filters';
const description = control.area('description', '描述', { maxlength: 4000 });
const synonyms = control.lines('synonyms', '同义词');
const unit = control.text('unit', '单位', { maxlength: 32 });
const tableName = source => source.database + '.' + source.table;
const forms = {
  source: [description, control.area('grain', '粒度（一行代表什么）', { maxlength: 4000, rows: 2 })],
  column: [description, synonyms, control.select('role', '角色', columnRoles), unit, control.select('sensitivity', '敏感级别', sensitivities)],
  metric: [required(control.text('label', '名称', { maxlength: 200 })), description, synonyms,
    keptWhen(item => item.measure && 'measure', '度量（结构化）', item => [metricExpression(item)],
      required(control.area('expression', '聚合表达式', { maxlength: 1000, spellcheck: 'false' }))),
    keptWhen(objectFilters, '过滤条件（结构化）', item => item.filters.map(filterText),
      control.lines('filters', '过滤条件', { spellcheck: 'false' })),
    control.checks('dimensions', '维度', (model, item) => [...(model.sources.find(({ id }) => id === item.source)?.columns ?? [])
      .map(({ name }) => name), ...(item.dimensions ?? []).filter(name => name.includes('.'))].map(name => [name, name])), unit],
  verifiedQuery: [required(control.area('question', '问题', { maxlength: 4000, rows: 2 })), description,
    required(control.area('sql', 'SQL', { maxlength: 8000, rows: 8, spellcheck: 'false' })),
    required(control.checks('sources', '来源表', model => model.sources.map(source => [source.id, tableName(source)]))),
    control.checks('metrics', '相关指标', model => (model.metrics ?? []).map(({ id, label }) => [id, label]))]
};

function editForm(item, kind, model, apply, cancel) {
  const controls = forms[kind].map(build => build(item, model));
  const feedback = el('p', { role: 'alert' });
  return el('form', { class: 'semantic-form', onsubmit: event => {
    event.preventDefault();
    const values = controls.map(({ key, label, required: needed, read }) => ({ key, label, needed, value: read() }));
    const missing = values.find(({ needed, value }) => needed && value === undefined);
    if (missing) {
      feedback.textContent = '请填写' + missing.label + '。';
      return;
    }
    apply(() => {
      for (const { key, value } of values) {
        if (value === undefined) delete item[key];
        else item[key] = value;
      }
      item.origin = 'human';
    }, message => { feedback.textContent = message; });
  } }, controls.map(({ node }) => node), muted('应用后，此项标记为人工确认，后续扫描会保留其内容。'), feedback,
  el('div', { class: 'semantic-actions' }, el('button', { type: 'submit', class: 'secondary', 'data-action': 'apply-edit' }, '应用'),
    button('取消', cancel, 'cancel-edit')));
}

// Renders one model element and replaces only that element after an edit, so other open forms stay intact.
function element(item, kind, model, editor, render) {
  const feedback = el('p', { role: 'alert' });
  let form;
  let node;
  function draw() {
    const next = render(editor && el('div', { class: 'semantic-actions' }, button('编辑', open, 'edit-item'),
      !confirmed(item) && button('标记为已确认', () => apply(() => { item.origin = 'human'; },
        message => { feedback.textContent = message; }), 'confirm-item'), feedback), form);
    if (node) node.replaceWith(next);
    node = next;
  }
  function apply(change, fail) {
    const blocked = editor.change(change);
    if (blocked) {
      fail(blocked);
      return;
    }
    close();
  }
  function close() {
    editor.forms.delete(item);
    form = undefined;
    feedback.textContent = '';
    draw();
    node.querySelector('button')?.focus();
  }
  function open() {
    if (form) return;
    editor.forms.add(item);
    form = editForm(item, kind, model, apply, close);
    draw();
    form.querySelector('input, textarea')?.focus();
  }
  draw();
  return node;
}

const table = (labels, bodies) => el('div', { class: 'semantic-scroll' }, el('table', { class: 'semantic-table' },
  el('thead', {}, el('tr', {}, labels.map(label => el('th', { scope: 'col' }, label)))), bodies));
const row = (cells, form) => el('tbody', {}, el('tr', {}, cells.map((cell, index) =>
  index ? el('td', {}, cell) : el('th', { scope: 'row' }, cell))),
form && el('tr', {}, el('td', { colspan: cells.length }, form)));

function sourceView(source, index, model, editor) {
  const columns = el('div');
  let drawn = false;
  // Wide catalogs hold thousands of columns. Build each table when it is opened.
  function draw() {
    if (drawn) return;
    drawn = true;
    columns.append(table(['列', '类型', '角色', '样例值', '来源标记'], source.columns.map(item =>
      element(item, 'column', model, editor, (tools, form) => row([
        [code(item.name), item.description && el('p', {}, item.description),
          item.synonyms?.length > 0 && el('small', {}, '同义词 ' + joined(item.synonyms))],
        [code(item.type), item.partitionKey && el('small', {}, ' 分区列'), item.unit && el('small', {}, ' 单位 ' + item.unit)],
        [columnRoles[item.role] ?? '未标注', item.sensitivity &&
          el('div', {}, el('small', {}, '敏感级别 ' + (sensitivities[item.sensitivity] ?? item.sensitivity)))],
        joined(item.sampleValues) ?? '无', [originBadge(item.origin), tools]
      ], form)))));
  }
  const node = el('details', { class: 'expandable', open: index === 0, ontoggle: () => { if (node.open) draw(); } },
    el('summary', {}, tableName(source) + '（' + source.columns.length + ' 列）'),
    element(source, 'source', model, editor, (tools, form) => el('div', {}, originBadge(source.origin),
      source.description && el('p', {}, source.description),
      facts([['标识', code(source.id)], ['粒度', source.grain], ['行级权限列', source.rowScopes &&
        Object.entries(source.rowScopes).map(([scope, column]) => scope + ' = ' + column).join('，')]]), tools, form)), columns);
  if (index === 0) draw();
  return node;
}

// Trials use the saved revision, so their controls outlive the redraw after an edit.
function trialled(kind, item, model, editor, trials, actions, body) {
  const trial = trials && elementTrial(kind, item, trials, actions);
  return element(item, kind, model, editor, (tools, form) => el('div', { class: 'semantic-item', 'data-element': item.id }, body(), tools, form, trial));
}

const tabs = {
  sources: ['数据表', (model, editor) => model.sources.map((source, index) => sourceView(source, index, model, editor))],
  metrics: ['指标', (model, editor, trials, actions) => model.metrics?.length ? model.metrics.map(item =>
    trialled('metric', item, model, editor, trials, actions, () => [
      el('div', {}, el('strong', {}, item.label), ' ', code(item.id), ' ', originBadge(item.origin)),
      item.description && el('p', {}, item.description), el('pre', { class: 'ontology-code' }, metricExpression(item)),
      facts([['来源表', code(item.source)], ['单位', item.unit], ['维度', joined(item.dimensions)],
        ['时间维度', item.timeDimension && code(item.timeDimension)], ['时间粒度', joined(item.timeGrains)],
        ['默认粒度', item.defaultTimeGrain],
        ['过滤条件', item.filters?.length ? item.filters.map(filter => el('div', {}, code(filterText(filter)))) : null],
        ['同义词', joined(item.synonyms)]])])) : muted('暂无指标。')],
  verifiedQueries: ['已验证查询', (model, editor, trials, actions) => model.verifiedQueries?.length ? model.verifiedQueries.map(item =>
    trialled('verifiedQuery', item, model, editor, trials, actions, () => [
      el('div', {}, el('strong', {}, item.question), ' ', originBadge(item.origin)), item.description && el('p', {}, item.description),
      el('pre', { class: 'ontology-code' }, el('code', {}, item.sql)),
      facts([['标识', code(item.id)], ['来源表', joined(item.sources)], ['指标', joined(item.metrics)]])])) : muted('暂无已验证查询。')]
};

// editor: { forms, change } of the draft, or nothing for a read-only revision. trials: see elementTrial.
export function modelTabs(model, { editor, trials, actions } = {}) {
  const entries = Object.entries(tabs).map(([key, [label, render]]) => {
    const body = el('div', { role: 'tabpanel', id: 'semantic-panel-' + key, 'aria-labelledby': 'semantic-tab-' + key });
    const tab = el('button', { type: 'button', role: 'tab', id: 'semantic-tab-' + key, 'data-tab': key,
      'aria-controls': 'semantic-panel-' + key, onclick: () => select(key) }, label);
    return { key, tab, body, render, drawn: false };
  });
  function select(key) {
    for (const entry of entries) {
      const active = entry.key === key;
      entry.tab.setAttribute('aria-selected', String(active));
      entry.tab.setAttribute('tabindex', active ? '0' : '-1');
      entry.body.hidden = !active;
      if (active && !entry.drawn) {
        entry.drawn = true;
        // Edited JSON is previewed before the server validates it.
        try { entry.body.replaceChildren(...[entry.render(model, editor, trials, actions)].flat(Infinity).filter(Boolean)); }
        catch { entry.body.replaceChildren(el('p', { role: 'alert' }, '此部分的结构不完整，无法预览。保存时将显示校验结果。')); }
      }
    }
  }
  const bar = el('div', { role: 'tablist', class: 'semantic-tabs', 'aria-label': '语义模型内容', onkeydown: event => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const index = entries.findIndex(entry => entry.tab.getAttribute('aria-selected') === 'true');
    const next = entries[(index + step + entries.length) % entries.length];
    select(next.key);
    next.tab.focus();
  } }, entries.map(entry => entry.tab));
  select('sources');
  return [bar, entries.map(entry => entry.body)];
}
