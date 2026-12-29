// Trial runs of metrics, verified queries and ad-hoc SQL: the controls on the 语义模型 tab and the results on both
// that tab and the 发布 tab.
import { el, facts, panel, timestamp } from './views.mjs';
import { actor, badge, button, code, field, hash, muted, table, textArea } from './parts.mjs';

const kinds = { metric: '指标', verifiedQuery: '已验证查询', sql: 'SQL' };
const errorFields = { reason: '原因', keyword: '关键字', detail: '说明', tables: '数据表', table: '数据表', column: '权限列',
  allowed: '允许的取值', groups: '访问组', queryExecutionId: 'Athena 执行 ID' };
const cellText = value => value === null || value === undefined ? '—' : typeof value === 'object' ? JSON.stringify(value) : String(value);

export function bytesText(bytes) {
  if (typeof bytes !== 'number') return null;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return (unit ? value.toFixed(1) : value) + ' ' + units[unit];
}

const errorDetails = details => Array.isArray(details) && details.length > 0 && el('ul', { class: 'source-list' }, details.map(item =>
  el('li', {}, typeof item === 'string' ? item : (errorFields[item.field] ?? item.field) + '：' + item.message)));

// One result, from a trial that just ran or from the stored latest one.
export function trialView(trial) {
  const { columns = [], rows, rowCount = rows?.length } = trial;
  const failed = trial.status === 'failed';
  return el('div', { class: 'trial-result', 'data-trial': trial.id ?? trial.kind },
    failed && el('div', { class: 'problem' }, el('strong', {}, '试算失败 ', code(trial.errorCode)), errorDetails(trial.details)),
    facts([['试算修订', hash(trial.revision)], ['试算人', actor(trial.by)], ['试算时间', timestamp(trial.at)],
      ['维度', trial.dimensions && (trial.dimensions.join('、') || '无（汇总）')],
      ['返回行数', failed ? null : rowCount + (trial.truncated ? '（已达上限，可能还有更多）' : '')],
      ['扫描量', bytesText(trial.bytesScanned)], ['Athena 执行 ID', code(trial.queryExecutionId)]]),
    trial.rowsHidden && muted('结果包含当前身份无权查看的维度取值，因此不显示数据行。'),
    rows?.length > 0 && table(columns.map(({ name }) => name), rows.map(row =>
      el('tr', {}, columns.map(({ name }) => el('td', {}, cellText(row[name])))))),
    rows?.length === 0 && muted('查询没有返回记录。'),
    rows?.length < rowCount && muted('仅保留前 ' + rows.length + ' 行供审核查看。'),
    trial.sql && el('details', { class: 'expandable' }, el('summary', {}, '查看试算 SQL'),
      el('pre', { class: 'ontology-code' }, el('code', {}, trial.sql))));
}

// Trials are extra information, so a page without them still works.
export async function readTrials(actions) {
  try {
    return (await actions.read('semantic/trials')).trials ?? [];
  } catch (error) {
    if (actions.signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
    return [];
  }
}

// request returns the body of the trial, or a message that explains why it cannot run.
function runner(actions, request, label, hook, output) {
  const status = el('span', { role: 'status', class: 'query-status' });
  const start = button(label, run, hook);
  const alert = (...nodes) => output.replaceChildren(el('div', { role: 'alert' }, nodes));

  async function run() {
    const body = request();
    if (typeof body === 'string') return alert(el('p', {}, body));
    start.disabled = true;
    status.textContent = '正在校验并查询 Athena…';
    try {
      const result = await actions.write('semantic/trial', body);
      if (!actions.signal.aborted) output.replaceChildren(trialView(result));
    } catch (error) {
      if (!actions.signal.aborted) alert(actions.error(error), errorDetails(error.details));
    } finally {
      start.disabled = false;
      status.textContent = '';
    }
  }
  return el('div', { class: 'semantic-actions' }, start, status);
}

// trials: { revision, pointers, latest, run, unsaved } of the shown revision; see modelTrials.
export function elementTrial(kind, item, trials, actions) {
  const latest = trials.latest.find(trial => trial.kind === kind && trial.id === item.id);
  const matches = latest && (latest.revision === trials.revision || latest.current?.some(name => trials.pointers.includes(name)));
  const output = el('div', { 'aria-live': 'polite' }, ...[latest && !matches && el('p', { class: 'semantic-pending' }, '此项在最近一次试算后已修改。'),
    latest && trialView(latest)].filter(Boolean));
  if (!trials.run) return latest ? el('details', { class: 'expandable' }, el('summary', {}, '最近一次试算'), output) : null;
  // Trials read the metric's own table, so dimensions on joined tables are not offered.
  const dimensions = (kind === 'metric' ? (item.dimensions ?? []).filter(name => !name.includes('.')) : []).map(name => ({ name,
    input: el('input', { type: 'checkbox', name: 'trial-dimension', value: name, checked: true }) }));
  return el('details', { class: 'expandable' }, el('summary', {}, '试算' + (latest ? '（最近一次' + (latest.status === 'failed' ? '失败' : '成功') + '）' : '')),
    dimensions.length > 0 && el('fieldset', { class: 'semantic-options' }, el('legend', {}, '分组维度'),
      dimensions.map(({ name, input }) => el('label', {}, input, name))),
    runner(actions, () => trials.unsaved() ? '试算使用已保存的修订。请先保存草稿或放弃修改。' : { revision: trials.revision, kind, id: item.id,
      ...(kind === 'metric' ? { dimensions: dimensions.filter(({ input }) => input.checked).map(({ name }) => name) } : {}) },
    '运行试算', 'run-trial', output), output);
}

export function sqlTrial(trials, actions) {
  const sql = textArea('trial-sql', '', { rows: 5, maxlength: 20000, spellcheck: 'false' });
  const output = el('div', { 'aria-live': 'polite' });
  return el('details', { class: 'expandable' }, el('summary', {}, '试算 SQL'),
    muted('按当前身份的数据权限执行，只能读取所选修订中的表，最多返回 50 行。结果不会保存。'),
    el('div', { class: 'semantic-field' }, field('只读 SELECT 语句', sql)),
    runner(actions, () => sql.value.trim() ? { revision: trials.revision, kind: 'sql', sql: sql.value.trim() } : '请输入 SQL。',
      '运行 SQL', 'run-sql-trial', output), output);
}

// What reviewers check before they decide: the latest trial of every element, those of the pending revision first.
export function trialsPanel(trials, data) {
  if (!trials.length) return null;
  const [pointer, label] = data.review ? ['review', '待审修订'] : data.draft ? ['draft', '草稿'] : ['approved', '生效修订'];
  const matches = trial => trial.current?.includes(pointer);
  return panel('试算结果', muted('每个指标和已验证查询只保留最近一次试算。'),
    [...trials].sort((a, b) => Number(matches(b)) - Number(matches(a))).map(trial => el('details', { class: 'expandable' },
      el('summary', {}, kinds[trial.kind] + ' ', code(trial.id), ' ', badge(trial.status === 'failed' ? '失败' : '成功',
        trial.status === 'failed' ? 'access-blocked' : 'access-ready'), ' ',
      matches(trial) ? badge('与' + label + '一致') : badge(label + '中已修改或删除', 'access-warning')), trialView(trial))));
}
