// The structured parts of a metric on the 语义模型 tab: measure, allowed dimensions, mandatory filters, time column and
// grains. The rules come from semantic/metric-definition.mjs, the same module the server validates drafts with.
import { el } from './views.mjs';
import { button, code, field, muted, textArea } from './parts.mjs';
import { contextPath } from './routes.mjs';
import {
  aggregates, filterOperators, joinPaths, listOperators, metricContext, metricProblems, nullOperators, resolveReference,
  timeGrains, typeFamily
} from '../semantic/metric-definition.mjs';

const aggregateNames = { SUM: '求和 SUM', COUNT: '计数 COUNT', COUNT_DISTINCT: '去重计数 COUNT_DISTINCT', AVG: '平均 AVG',
  MIN: '最小 MIN', MAX: '最大 MAX' };
export const grainNames = { day: '日', week: '周', month: '月', quarter: '季度', year: '年' };
export const cardinalityNames = { 'many-to-one': '多对一', 'one-to-many': '一对多', 'one-to-one': '一对一', 'many-to-many': '多对多' };
const operatorNames = { '=': '等于 =', '!=': '不等于 !=', '<': '小于 <', '<=': '小于等于 <=', '>': '大于 >', '>=': '大于等于 >=',
  in: '属于 IN', not_in: '不属于 NOT IN', between: '介于 BETWEEN', is_null: '为空 IS NULL', is_not_null: '不为空 IS NOT NULL' };
const fieldNames = { source: '来源表', measure: '度量', dimensions: '允许维度', filters: '必带过滤', timeDimension: '时间列',
  timeGrains: '时间粒度', defaultTimeGrain: '默认粒度' };
const temporal = new Set(['date', 'timestamp']);

const option = (value, name) => el('option', { value }, name);
function select(name, value, options) {
  const node = el('select', { name }, options.map(([key, label]) => option(key, label)));
  node.value = value ?? '';
  return node;
}
const problemList = () => el('ul', { class: 'field-problems', role: 'alert' });

const conceptName = (model, id) => model.concepts?.find(concept => concept.id === id)?.label ?? id;
// One hop as people read it, in its direction of travel from the metric's table.
export function hopText(model, hop) {
  const relationship = model.relationships?.find(item => item.id === hop.relationship);
  const travelled = hop.reversed ? { 'one-to-many': 'many-to-one' }[relationship?.cardinality] ?? relationship?.cardinality
    : relationship?.cardinality;
  return '经「' + (relationship?.label ?? hop.relationship) + '」' + conceptName(model, hop.from) + ' → ' + conceptName(model, hop.to)
    + '（' + (cardinalityNames[travelled] ?? travelled) + (hop.reversed ? '，沿关系反向' : '') + '）';
}

// Columns a metric may reference: its own table first, then the tables reached through exactly one many-to-one path.
export function referenceOptions(model, sourceId) {
  const context = metricContext(model);
  const own = [...(context.sources.get(sourceId)?.values() ?? [])].map(column => ({ value: column.name, column, path: [] }));
  const joined = (model.concepts ?? []).filter(concept => concept.source !== sourceId).flatMap(concept => {
    const { paths, exhausted } = joinPaths(context, sourceId, concept.id);
    if (exhausted || paths.length !== 1) return [];
    return [...(context.sources.get(concept.source)?.values() ?? [])]
      .map(column => ({ value: concept.id + '.' + column.name, column, path: paths[0] }));
  });
  return { context, own, joined, all: [...own, ...joined] };
}
const via = (model, path) => path.length ? path.map(hop => hopText(model, hop)).join('；') : '';

// Literals take the type of their column: numbers for numeric columns, true or false for booleans, text otherwise.
function literal(text, family) {
  const value = text.trim();
  if (family === 'numeric' && /^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return Number(value);
  if (family === 'boolean' && ['true', 'false'].includes(value.toLowerCase())) return value.toLowerCase() === 'true';
  return value;
}
// A list is comma separated, or a JSON array when its values hold commas.
function literals(text, family) {
  const value = text.trim();
  if (value.startsWith('[')) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch {}
    return null;
  }
  return value ? value.split(/[,，]/).map(item => literal(item, family)) : [];
}
const listText = values => values.some(value => typeof value === 'string' && /[,，]/.test(value))
  ? JSON.stringify(values) : values.map(String).join(', ');

// Each control: { node, fields, problems, entries() → [{ key, label, needed, value }], invalid?() → message }.
function measureControl(item, model) {
  const columns = [...(metricContext(model).sources.get(item.source)?.values() ?? [])];
  const agg = select('measure-agg', item.measure?.agg ?? (item.expression !== undefined ? '' : 'SUM'),
    [...aggregates.map(name => [name, aggregateNames[name]]), ['', '聚合表达式（旧格式）']]);
  const column = select('measure-column', item.measure?.column ?? '',
    [['', '（不指定列，仅计数行）'], ...columns.map(({ name, type }) => [name, name + '（' + type + '）'])]);
  const expression = textArea('expression', item.expression, { rows: 3, maxlength: 1000, spellcheck: 'false' });
  const columnField = field('度量列', column);
  const expressionField = el('div', {}, field('聚合表达式', expression),
    muted('旧格式只能读取来源表的列。结构化度量由编译器生成 SQL，可经关系使用其他表的维度。'));
  const show = () => {
    columnField.hidden = agg.value === '';
    expressionField.hidden = agg.value !== '';
  };
  agg.addEventListener('change', show);
  show();
  const problems = problemList();
  return { fields: ['measure'], problems, node: el('div', {}, field('度量方式', agg), columnField, expressionField, problems), entries: () => {
    if (agg.value === '') {
      return [{ key: 'expression', label: '聚合表达式', needed: true, value: expression.value.trim() || undefined },
        { key: 'measure', value: undefined }];
    }
    const measure = { agg: agg.value, ...(column.value ? { column: column.value } : {}) };
    return [{ key: 'measure', label: '度量列', needed: agg.value !== 'COUNT', value: agg.value === 'COUNT' || column.value ? measure : undefined },
      { key: 'expression', value: undefined }];
  } };
}

function dimensionsControl(item, model) {
  const { own, joined } = referenceOptions(model, item.source);
  const before = item.dimensions ?? [];
  const known = new Set([...own, ...joined].map(({ value }) => value));
  const box = (group, value, ...label) => {
    const input = el('input', { type: 'checkbox', name: 'dimensions', value, checked: before.includes(value) });
    return { group, value, input, node: el('label', {}, input, ...label) };
  };
  const boxes = [
    ...own.map(({ value, column }) => box('own', value, value, ' ', el('small', {}, column.type))),
    ...joined.map(({ value, column, path }) => box('joined', value, value, ' ', el('small', {}, column.type), ' ',
      el('span', { class: 'badge' }, '经关系到达'), ' ', el('small', {}, via(model, path)))),
    // Kept so that a person sees and removes them; validation names the problem.
    ...before.filter(value => !known.has(value)).map(value => box('lost', value, value, ' ', el('span', { class: 'badge access-warning' }, '无法到达')))
  ];
  const problems = problemList();
  const group = (legend, name) => {
    const items = boxes.filter(entry => entry.group === name);
    return items.length > 0 && el('fieldset', { class: 'semantic-options' }, el('legend', {}, legend), items.map(({ node }) => node));
  };
  return { fields: ['dimensions'], problems, node: el('div', {},
    group('允许维度：来源表的列', 'own'), group('允许维度：经多对一关系到达的列', 'joined'), group('允许维度：已无法到达', 'lost'),
    joined.length === 0 && muted('没有经多对一关系可到达的表。关系在「本体」页编辑。'), problems),
  entries: () => {
    const chosen = boxes.filter(({ input }) => input.checked).map(({ value }) => value);
    const values = [...before.filter(value => chosen.includes(value)), ...chosen.filter(value => !before.includes(value))];
    return [{ key: 'dimensions', value: values.length ? values : undefined }];
  } };
}

function filtersControl(item, model) {
  const { context, all } = referenceOptions(model, item.source);
  const legacy = (item.filters ?? []).filter(filter => typeof filter === 'string');
  const showLegacy = legacy.length > 0 || item.measure === undefined;
  const legacyInput = textArea('filters', legacy.join('\n'), { rows: 3, spellcheck: 'false' });
  const rows = [];
  const list = el('div', { class: 'metric-filters' });
  const familyOf = reference => {
    const target = resolveReference(context, item.source, reference);
    return target.error ? 'other' : typeFamily(target.column.type);
  };
  function addRow(filter = { column: all[0]?.value ?? '', op: '=' }) {
    const known = all.some(({ value }) => value === filter.column);
    const column = select('filter-column', filter.column, [...all.map(({ value, column: { type }, path }) =>
      [value, value + '（' + type + '）' + (path.length ? ' · 经关系' : '')]), ...known ? [] : [[filter.column, filter.column + '（无法到达）']]]);
    const op = select('filter-op', filter.op, filterOperators.map(name => [name, operatorNames[name]]));
    const text = 'values' in filter ? listText(filter.values) : 'value' in filter ? String(filter.value) : '';
    const value = el('input', { type: 'text', name: 'filter-value', spellcheck: 'false', maxlength: 4000 });
    value.value = text;
    const hint = el('small', { class: 'muted' });
    const show = () => {
      value.hidden = nullOperators.includes(op.value);
      hint.textContent = op.value === 'between' ? '两个取值，用逗号分隔：下限, 上限（均包含）'
        : listOperators.includes(op.value) ? '多个取值用逗号分隔；取值中有逗号时写 JSON 数组' : '';
    };
    op.addEventListener('change', show);
    show();
    const row = { column, op, value };
    const node = el('div', { class: 'metric-filter', role: 'group', 'aria-label': '过滤条件' },
      field('列', column), field('运算符', op), field('取值', value), hint,
      button('删除', () => {
        rows.splice(rows.indexOf(row), 1);
        list.replaceChildren(...rows.map(({ node: item }) => item));
      }, 'remove-filter'));
    row.node = node;
    rows.push(row);
    list.append(node);
  }
  (item.filters ?? []).filter(filter => typeof filter !== 'string').forEach(addRow);
  const read = ({ column, op, value }) => {
    const family = familyOf(column.value);
    if (nullOperators.includes(op.value)) return { column: column.value, op: op.value };
    if (op.value === 'between' || listOperators.includes(op.value)) {
      const values = literals(value.value, family);
      return values && { column: column.value, op: op.value, values };
    }
    return { column: column.value, op: op.value, value: literal(value.value, family) };
  };
  const problems = problemList();
  return { fields: ['filters'], problems, node: el('fieldset', { class: 'metric-filter-set' }, el('legend', {}, '必带过滤条件'),
    muted('编译时总是追加，多个条件以 AND 连接。'), list,
    button('添加过滤条件', () => addRow(), 'add-filter'),
    showLegacy && field('SQL 过滤条件（旧格式，仅用于聚合表达式，每行一个）', legacyInput), problems),
  invalid: () => rows.some(row => !read(row)) ? '过滤取值的 JSON 数组格式有误。' : null,
  entries: () => {
    const values = [...showLegacy ? [...new Set(legacyInput.value.split('\n').map(line => line.trim()).filter(Boolean))] : [],
      ...rows.map(read)];
    return [{ key: 'filters', value: values.length ? values : undefined }];
  } };
}

function timeControl(item, model) {
  const columns = [...(metricContext(model).sources.get(item.source)?.values() ?? [])];
  const dated = columns.filter(({ type }) => temporal.has(typeFamily(type))).map(({ name, type }) => [name, name + '（' + type + '）']);
  const known = !item.timeDimension || dated.some(([name]) => name === item.timeDimension);
  const column = select('timeDimension', item.timeDimension, [['', '无'], ...dated, ...known ? [] : [[item.timeDimension, item.timeDimension]]]);
  const grains = timeGrains.map(grain => ({ grain, input: el('input', { type: 'checkbox', name: 'timeGrains', value: grain,
    checked: item.timeGrains?.includes(grain) }) }));
  const fallback = select('defaultTimeGrain', item.defaultTimeGrain, [['', '未指定'], ...timeGrains.map(grain => [grain, grainNames[grain]])]);
  const problems = problemList();
  return { fields: ['timeDimension', 'timeGrains', 'defaultTimeGrain'], problems, node: el('div', {},
    field('时间列', column), dated.length === 0 && muted('来源表没有日期或时间戳列。'),
    el('fieldset', { class: 'semantic-options' }, el('legend', {}, '允许的时间粒度（都不选表示全部）'),
      grains.map(({ grain, input }) => el('label', {}, input, grainNames[grain]))),
    field('默认粒度', fallback), problems),
  entries: () => {
    const chosen = grains.filter(({ input }) => input.checked).map(({ grain }) => grain);
    return [{ key: 'timeDimension', value: column.value || undefined }, { key: 'timeGrains', value: chosen.length ? chosen : undefined },
      { key: 'defaultTimeGrain', value: fallback.value || undefined }];
  } };
}

export const metricControls = [measureControl, dimensionsControl, filtersControl, timeControl];

// Where to change relationships: their cardinality, direction and join columns are edited on the 本体 tab.
export const relationshipLink = model => model.domain?.id && el('a', { href: contextPath(model.domain.id, 'ontology'), 'data-route': true },
  '在「本体」页编辑关系');

// Problems of the edited metric, shown next to the control of their field. Returns whether there were any.
export function showMetricProblems(controls, model, candidate) {
  const problems = metricProblems(metricContext(model), candidate);
  for (const control of controls) {
    control.problems?.replaceChildren(...problems.filter(({ field: name }) => control.fields?.includes(name)).map(({ field: name, index, message }) =>
      el('li', {}, fieldNames[name] + (index === undefined ? '' : '第 ' + (index + 1) + ' 项') + '：', code(message))));
  }
  const loose = problems.filter(({ field: name }) => !controls.some(control => control.fields?.includes(name)));
  return { count: problems.length, loose: loose.map(({ field: name, message }) => (fieldNames[name] ?? name) + '：' + message) };
}
