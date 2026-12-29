import { pagePath } from './routes.mjs';
import { el, facts, heading, icon, link, panel, plantName, state, timestamp } from './views.mjs';

const metricFields = {
  'inventory.shortage_units': 'shortageUnits',
  'inventory.shortage_components': 'shortageComponents',
  'inventory.stock_units': 'stockUnits',
  'inventory.available_units': 'availableUnits',
  'inventory.demand_units': 'demandUnits'
};
const dimensionLabels = { plant: '工厂', component: '组件' };
const basisLabels = { stock: '可用量取现有库存', 'stock-and-scheduled-receipts': '可用量取现有库存与计划到货之和' };
const number = new Intl.NumberFormat('zh-CN');
const asText = value => value == null ? '—' : number.format(value);
const componentName = id => '组件 ' + id;

export function metricSection(domain, { metrics }) {
  return panel(domain.name, metrics.length ? el('ul', { class: 'records metric-catalog' }, metrics.map(metric =>
    el('li', {}, link(pagePath('metrics', metric.id, domain.id), [
      el('span', {}, el('strong', {}, metric.label), el('small', {}, metric.description)),
      el('span', { class: 'metric-unit' }, metric.unit), icon('arrow')
    ])))) : el('p', { class: 'muted' }, '该 Context 暂无可查询的指标。'));
}

function selectField(label, control, hint) {
  return el('label', {}, label, control, hint && el('small', { class: 'muted' }, hint));
}

function option(value, label) {
  return el('option', { value }, label);
}

function evidence(result, receivedAt) {
  const source = result.provenance.source;
  return el('details', { class: 'expandable' }, el('summary', {}, '查看查询依据'), facts([
    ['快照', result.snapshotId], ['模型修订', result.provenance.modelRevision],
    ['模型摘要', result.provenance.modelDigest],
    ['定义清单', result.provenance.definitionReleaseId], ['定义清单摘要', result.provenance.definitionContentSha256],
    ['数据来源', [source.database, source.table].join('.')], ['来源登记', source.id],
    ['来源修订', source.revision], ['来源摘要', source.sha256],
    ['接收时间', timestamp(receivedAt)], ['请求 ID', result.requestId]
  ]));
}

function componentTable(rows, columns, onComponent) {
  return el('div', { class: 'metric-table-scroll', tabindex: 0, role: 'region', 'aria-label': '组件明细表' },
    el('table', { class: 'metric-table' },
      el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, '组件'), columns.map(metric =>
        el('th', { scope: 'col' }, metric.label, el('small', {}, metric.unit))))),
      el('tbody', {}, rows.map(row => el('tr', {},
        el('th', { scope: 'row' }, onComponent
          ? el('button', { class: 'metric-component', type: 'button', onclick: () => onComponent(row.component) }, componentName(row.component))
          : componentName(row.component)),
        columns.map(metric => el('td', {}, asText(row[metricFields[metric.id]]))))))));
}

function sameDataScope(left, right) {
  return ['plant', 'snapshotId', 'dataAsOf'].every(key => left[key] === right[key]) &&
    ['id', 'revision', 'sha256', 'database', 'table'].every(key => left.provenance.source[key] === right.provenance.source[key]);
}

export function compareTotals(summary, detail, metrics) {
  if (!sameDataScope(summary, detail) || summary.provenance.modelRevision !== detail.provenance.modelRevision ||
      summary.provenance.modelDigest !== detail.provenance.modelDigest ||
      summary.provenance.definitionContentSha256 !== detail.provenance.definitionContentSha256) return { status: 'scope_changed' };
  if (summary.status !== 'answered' || detail.status !== 'answered') return { status: 'unavailable' };

  const totals = metrics.map(({ id, label, unit }) => {
    const field = metricFields[id];
    return { label, unit, summary: summary.rows[0][field], detail: detail.rows.reduce((total, row) => total + row[field], 0) };
  });
  return { status: totals.every(item => item.summary === item.detail) ? 'matched' : 'mismatch', totals };
}

function reconciliation(comparison) {
  const messages = {
    matched: '汇总与组件明细一致', mismatch: '汇总与组件明细存在差异',
    scope_changed: '数据范围或口径已更新，请重新查询后核对。',
    unavailable: '当前没有可用于对账的组件记录。'
  };
  return el('div', { class: 'metric-reconciliation' }, el('h3', {}, messages[comparison.status]),
    comparison.totals && facts(comparison.totals.map(item => [item.label,
      `汇总 ${asText(item.summary)} ${item.unit} · 明细合计 ${asText(item.detail)} ${item.unit}`])));
}

export function metricDetail(domain, metric, data, actions) {
  const { metrics, scopes, dimensions } = data.catalog;
  const detailMetrics = metrics.some(item => item.id === 'inventory.stock_units') ? metrics
    : [...metrics, { id: 'inventory.stock_units', label: '现有库存', unit: '件' }];
  const overview = panel('指标定义', el('p', {}, metric.description), facts([
    ['单位', metric.unit], ['粒度', metric.grain], ['负责人', metric.owner],
    ['可用维度', dimensions.map(id => dimensionLabels[id] ?? id).join('、')]
  ]));
  const header = [link(pagePath('metrics', null, domain.id), '← 返回指标', 'back'), heading(metric.label, domain.name), overview];
  if (!scopes.length) return [...header, state('暂无可查询范围', '请联系业务管理员确认工厂和快照配置。')];

  const plant = el('select', { name: 'plant', required: true }, scopes.map(scope => option(scope.plant, plantName(scope.plant))));
  const snapshot = el('select', { name: 'snapshotId', required: true });
  const component = el('input', { name: 'component', type: 'text', maxlength: 40, pattern: '[A-Za-z0-9\\-]{1,40}',
    autocomplete: 'off', placeholder: '例如 A 或 B' });
  const submit = el('button', { type: 'submit', class: 'primary' }, '查询指标');
  const progress = el('span', { role: 'status', class: 'query-status' });
  const output = el('div', { 'aria-live': 'polite', 'aria-busy': 'false' });
  const form = el('form', { class: 'source-form', onsubmit: event => { event.preventDefault(); run(selection()); } },
    el('div', { class: 'source-fields' }, selectField('工厂', plant), selectField('数据快照', snapshot),
      dimensions.includes('component') && selectField('组件（可选）', component, '留空查看工厂汇总')),
    el('div', { class: 'form-actions' }, progress, submit));

  function updateSnapshots() {
    const scope = scopes.find(item => item.plant === plant.value);
    snapshot.replaceChildren(...scope.snapshots.map(item => option(item.id, timestamp(item.dataAsOf))));
    snapshot.value = scope.defaultSnapshotId;
  }

  function selection() {
    const selectedComponent = component.value.toUpperCase();
    return { plant: plant.value, snapshotId: snapshot.value,
      ...(selectedComponent ? { groupBy: 'component', component: selectedComponent } : { groupBy: 'plant' }) };
  }

  function limitTo(id) {
    component.value = id;
    form.requestSubmit();
  }

  async function run(input) {
    if (submit.disabled || actions.signal.aborted) return;
    submit.disabled = true;
    output.replaceChildren();
    output.setAttribute('aria-busy', 'true');
    progress.textContent = '正在查询指标…';
    try {
      const result = await actions.write('metrics/query', input);
      if (!actions.signal.aborted) output.replaceChildren(...resultPanel(result, input, new Date()).filter(Boolean));
    } catch (error) {
      if (!actions.signal.aborted) output.replaceChildren(actions.error(error, () => run(input)));
    } finally {
      submit.disabled = false;
      output.setAttribute('aria-busy', 'false');
      progress.textContent = '';
    }
  }

  function resultPanel(result, input, receivedAt) {
    const row = result.rows[0];
    const scope = scopes.find(item => item.plant === result.plant && item.modelRevision === result.provenance.modelRevision);
    const subtitle = el('p', { class: 'muted metric-result-scope' }, [plantName(result.plant),
      input.component && componentName(input.component), '数据时点 ' + timestamp(result.dataAsOf)].filter(Boolean).join(' · '));
    return [panel('查询结果', subtitle, result.status === 'no_records'
      ? el('p', { class: 'metric-empty' }, '所选范围和快照没有匹配的记录。')
      : [el('p', { class: 'metric-value' }, asText(row[metricFields[metric.id]]), el('span', {}, metric.unit)),
        basisLabels[scope?.availableBasis] && el('p', { class: 'muted' }, basisLabels[scope.availableBasis]),
        result.groupBy === 'component' ? componentTable(result.rows, detailMetrics) : drilldown(result)],
    evidence(result, receivedAt)), data.canPreviewDraft && draftComparison(result, input, scope?.availableBasis)];
  }

  function drilldown(summary) {
    const detail = el('div', { 'aria-live': 'polite' });
    const button = el('button', { type: 'button', class: 'secondary', onclick: load }, '查看组件明细和对账');
    async function load() {
      button.disabled = true;
      detail.replaceChildren(el('p', { class: 'muted', role: 'status' }, '正在核对组件明细…'));
      try {
        const result = await actions.write('metrics/query', { plant: summary.plant, snapshotId: summary.snapshotId, groupBy: 'component' });
        if (actions.signal.aborted || !detail.isConnected) return;
        const comparison = compareTotals(summary, result, detailMetrics);
        detail.replaceChildren(reconciliation(comparison),
          ...(result.rows.length && comparison.status !== 'scope_changed' ? [componentTable(result.rows, detailMetrics, id => {
            plant.value = summary.plant;
            updateSnapshots();
            snapshot.value = summary.snapshotId;
            limitTo(id);
          })] : []), evidence(result, new Date()));
        button.textContent = '重新核对组件明细';
      } catch (error) {
        if (!actions.signal.aborted && detail.isConnected) detail.replaceChildren(actions.error(error, load));
      } finally {
        button.disabled = false;
      }
    }
    return el('div', { class: 'metric-drilldown' }, button, detail);
  }

  function draftComparison(published, input, availableBasis) {
    const output = el('div', { 'aria-live': 'polite' });
    const button = el('button', { type: 'button', class: 'secondary', onclick: load }, '对照草稿口径');

    function side(title, definition, basis, result) {
      const row = result.rows[0];
      return el('section', {}, el('h3', {}, title), el('p', { class: 'muted' }, definition.description),
        basisLabels[basis] && el('p', { class: 'muted' }, basisLabels[basis]),
        row ? facts(detailMetrics.map(item => [item.label, `${asText(row[metricFields[item.id]])} ${item.unit}`]))
          : el('p', {}, '所选范围和快照没有匹配的记录。'));
    }

    async function load() {
      button.disabled = true;
      output.replaceChildren(el('p', { class: 'muted', role: 'status' }, '正在读取草稿口径…'));
      try {
        const { catalog } = await actions.read('metrics/draft');
        if (!output.isConnected || actions.signal.aborted) return;
        const scope = catalog.scopes.find(scope => scope.plant === published.plant);
        const definition = catalog.metrics.find(item => item.id === metric.id);
        if (!definition || !scope?.snapshots.some(item => item.id === published.snapshotId)) {
          output.replaceChildren(el('p', {}, '所选工厂和快照暂无可用的草稿口径。'));
          return;
        }
        const draft = await actions.write('metrics/draft/query', input);
        if (!output.isConnected || actions.signal.aborted) return;
        if (!sameDataScope(published, draft) || scope.modelRevision !== draft.provenance.modelRevision) {
          output.replaceChildren(el('p', {}, '数据范围或草稿口径已更新，请重新查询后对照。'));
          return;
        }
        output.replaceChildren(el('div', { class: 'metric-draft-comparison' }, side('当前查询口径', metric, availableBasis, published),
          side('草稿预览', definition, scope.availableBasis, draft)), evidence(draft, new Date()));
      } catch (error) {
        if (output.isConnected && !actions.signal.aborted) output.replaceChildren(actions.error(error, load));
      } finally {
        button.disabled = false;
      }
    }

    return panel('指标负责人操作', button, output);
  }

  updateSnapshots();
  plant.addEventListener('change', updateSnapshots);
  void run(selection());
  return [...header, panel('业务筛选', form), output];
}
