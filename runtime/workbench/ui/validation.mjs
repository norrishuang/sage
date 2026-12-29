import { allowedDomains, managedPath, modules, ontologyPath, pagePath, parseRoute } from './routes.mjs';
import { el, facts, heading, link, panel, plantName, state, timestamp } from './views.mjs';

const statusLabels = {
  missing: '缺少校验', running: '正在校验', passed: '通过', failed: '未通过',
  stale: '校验已失效', error: '校验出错'
};
const gateMessages = {
  missing: '当前候选缺少校验报告。请先运行校验。',
  running: '当前校验尚未完成。请等待结果。',
  failed: '当前报告存在违规。修复后请重新校验。',
  stale: '候选或校验输入已变化。请重新校验。',
  error: '当前批次未完成有效校验。请排查错误后重验。',
  passed: '保存的报告已通过。请求发布时，服务端将检查当前候选、来源和样本是否仍匹配。'
};
const issueLabels = {
  MinCountConstraintComponent: '补齐来源字段的必填值。',
  MaxCountConstraintComponent: '核对映射及来源字段，确保该属性只生成一个值。',
  LessThanOrEqualsConstraintComponent: '修正起止日期，确保开始日期不晚于结束日期。',
  DatatypeConstraintComponent: '修正来源日期格式及映射的数据类型。'
};
const idPattern = /^[a-z0-9][a-z0-9.-]{0,127}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const columnPattern = /^[a-z_][a-z0-9_]*$/;
const runRoles = ['quality_owner', 'admin'];
const publishRoles = ['publisher', 'admin'];
const code = value => value == null ? null : el('code', {}, value);
const count = value => value == null ? '未取得' : String(value);
const label = status => statusLabels[status] ?? '状态未知';
const permitted = (domain, plant, roles) =>
  domain.grants.some(grant => roles.includes(grant.role) && grant.plants.includes(plant));
const candidateApi = id => 'candidates/' + encodeURIComponent(id) + '/validation';
const text = value => el('p', { class: 'muted' }, value);

export function validationPath(domainId, candidateId, reportId) {
  const params = new URLSearchParams({ context: domainId, candidate: candidateId });
  return pagePath('validation', reportId) + '?' + params;
}

function gateFacts(candidate) {
  return facts([['候选', code(candidate.candidateId)], ['工厂', plantName(candidate.plant)],
    ['校验记录修订', candidate.revision], ['当前门槛记录', label(candidate.gateStatus)]]);
}

function reportRows(report) {
  return [['状态', label(report.status)], ['校验时间', timestamp(report.checkedAt)],
    ['样本数', count(report.sampleCount)], ['匹配规则目标数', count(report.targetCount)],
    ['违规数', report.status === 'error' ? null : count(report.violations?.length ?? report.violationCount)]];
}

function reportLinks(domain, candidate, batches) {
  if (!batches.length) return text('暂无校验批次。');
  return el('ul', { class: 'records' }, batches.map(report => el('li', {},
    link(validationPath(domain.id, candidate.candidateId, report.reportId),
      el('span', {}, el('strong', {}, '批次 ', code(report.reportId)),
        el('small', {}, timestamp(report.checkedAt), ' · ', report.sampleId, ' · 样本 ', count(report.sampleCount)))),
    el('span', { class: 'badge' }, label(report.status)))));
}

function runForm(domain, candidate, actions, previous) {
  if (!permitted(domain, candidate.plant, runRoles)) return null;
  const sampleIds = candidate.sampleIds ?? [];
  if (!sampleIds.length) return null;
  const sample = el('select', { name: 'sampleId', required: true },
    sampleIds.map(id => el('option', { value: id }, id)));
  sample.value = sampleIds.includes(previous?.sampleId) ? previous.sampleId : candidate.defaultSampleId ?? sampleIds[0];
  const button = el('button', { type: 'submit', class: 'primary', 'data-action': 'run-validation' },
    previous ? '重新校验' : '运行校验');
  const status = el('div', { role: 'status', class: 'query-status' });
  const feedback = el('div');
  let payload;

  async function submit(event) {
    event?.preventDefault();
    if (button.disabled || actions.signal.aborted) return;
    if (payload?.sampleId !== sample.value) {
      payload = { operationId: crypto.randomUUID(), expectedRevision: candidate.revision, sampleId: sample.value };
    }
    button.disabled = sample.disabled = true;
    status.textContent = '正在抽取样本并运行 RDF4J 校验…';
    feedback.replaceChildren();

    try {
      const { report } = await actions.write(candidateApi(candidate.candidateId), payload);
      if (!actions.signal.aborted) actions.open(validationPath(domain.id, candidate.candidateId, report.reportId));
    } catch (error) {
      if (actions.signal.aborted) return;
      const retry = error.code === 'REVISION_CONFLICT' ? actions.refresh :
        ['FORBIDDEN', 'UNAUTHENTICATED', 'BAD_REQUEST'].includes(error.code) ? null : submit;
      feedback.replaceChildren(actions.error(error, retry));
    } finally {
      button.disabled = sample.disabled = false;
      status.textContent = '';
    }
  }
  return el('form', { class: 'source-form', onsubmit: submit },
    el('div', { class: 'source-fields' }, el('label', {}, '样本快照', sample)),
    el('div', { class: 'form-actions' }, status, button), feedback);
}

export async function validationSection(domain, data, actions) {
  const candidates = data.validationCandidates ?? [];
  if (!candidates.length) return state(domain.name, '暂无配置的候选校验。');
  const sections = await Promise.all(candidates.map(async item => {
    try {
      const { candidate, batches } = await actions.read(candidateApi(item.candidateId));
      return panel(item.candidateId, gateFacts(candidate), runForm(domain, candidate, actions),
        allowedDomains([domain], 'releases').length > 0 &&
          link(pagePath('releases', candidate.candidateId, domain.id), '查看发布门槛'),
        el('h3', {}, '校验批次'), reportLinks(domain, candidate, batches));
    } catch (error) {
      if (actions.signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
      return panel(item.candidateId, actions.error(error, actions.refresh));
    }
  }));
  return el('section', { 'aria-label': domain.name }, el('h2', {}, domain.name), sections);
}

function evidenceLinks(domain, plant, input, issue) {
  // Build only known same-origin workbench routes. Reports cannot supply browser destinations.
  const sourceId = input?.source?.id;
  const owl = input?.ontology?.sha256;
  const field = issue?.sourceField;
  const sourcePath = idPattern.test(sourceId ?? '') && permitted(domain, plant, modules.sources.roles) &&
    managedPath('glue', sourceId, domain.id) + (columnPattern.test(field ?? '') ? '&field=' + encodeURIComponent(field) : '');
  const artifactPath = digestPattern.test(owl ?? '') && permitted(domain, plant, modules.ontologies.roles) &&
    ontologyPath(domain.id, plant, 'artifacts/' + owl);
  const mapping = input?.mapping?.sha256;
  return [
    sourcePath && link(sourcePath, field ? '查看来源字段 ' + field : '查看已登记来源'),
    artifactPath && link(artifactPath + (digestPattern.test(mapping ?? '') ? '&mapping=' + mapping : ''),
      '查看封存本体与映射')
  ];
}

function violationsView(domain, report) {
  const violations = report.violations ?? [];
  if (!violations.length) return panel('问题与修复', text(report.status === 'passed'
    ? '本批次覆盖的目标没有发现违规。' : '本批次没有可展示的违规明细。'));
  return panel('问题与修复', el('ol', { class: 'validation-issues' }, violations.map(issue =>
    el('li', {}, facts([['对象', code(issue.object)], ['字段', code(issue.field)], ['规则', code(issue.rule)],
      ['校验说明', issue.message], ['修复建议', issueLabels[issue.rule?.split('#').at(-1)] ??
        '按所列规则核对来源字段和已封存映射，修复后重新校验。']]),
    el('div', { class: 'validation-links' }, evidenceLinks(domain, report.plant, report.input, issue))))));
}

function coverage(domain, report) {
  const { input } = report;
  const sample = input?.sample;
  const source = input?.source;
  const ontology = input?.ontology;
  const mapping = input?.mapping;
  const range = sample?.range;
  const records = typeof range === 'string' ? range : range &&
    [range.plant && plantName(range.plant), Number.isInteger(range.limit) && '最多 ' + range.limit + ' 条记录'].filter(Boolean).join(' · ');
  return [panel('结果与覆盖范围', facts([
    ...reportRows(report), ['工厂', plantName(report.plant)], ['样本选择', report.sampleId ?? sample?.id],
    ['记录范围', records],
    ['快照', code(sample?.snapshotId)], ['数据时点', timestamp(sample?.snapshotAt ?? sample?.dataAsOf)],
    ['抽取时间', timestamp(sample?.sampledAt)], ['Athena 执行 ID', code(sample?.queryExecutionId)]
  ]), report.error && el('div', { class: 'problem' }, el('strong', {}, report.error.code), el('p', {}, report.error.message))),
  panel('绑定的候选与制品', facts([
    ['候选', code(report.candidateId)], ['校验记录修订', report.revision],
    ['来源', source && code(source.database + '.' + source.table)], ['来源修订', source?.revision],
    ['本体修订', ontology?.revision], ['OWL 摘要', code(ontology?.sha256)],
    ['映射修订', mapping?.revision], ['R2RML 摘要', code(mapping?.sha256)],
    ['样本摘要', code(sample?.dataSha256)], ['规则摘要', code(input?.rules?.sha256)]
  ]), el('div', { class: 'validation-links' }, evidenceLinks(domain, report.plant, input)))];
}

function comparePanel(domain, report, batches, actions) {
  const others = batches.filter(item => item.reportId !== report.reportId);
  if (!others.length) return panel('比较历史批次', text('同一候选保存多次校验后可在这里比较。'));
  const comparison = el('div', { 'aria-live': 'polite' });
  const select = el('select', { name: 'compareReportId' }, el('option', { value: '' }, '选择一次校验'),
    others.map(item => el('option', { value: item.reportId },
      (timestamp(item.checkedAt) ?? item.reportId) + ' · ' + label(item.status))));
  async function compare() {
    const selected = select.value;
    comparison.replaceChildren();
    if (!selected) return;
    comparison.textContent = '正在读取历史报告…';
    try {
      const { report: other } = await actions.read(candidateApi(report.candidateId) + '/' + encodeURIComponent(selected));
      if (actions.signal.aborted || select.value !== selected) return;
      const compareRows = item => facts([...reportRows(item), ['快照', item.input?.sample?.snapshotId],
        ['来源修订', item.input?.source?.revision], ['本体修订', item.input?.ontology?.revision],
        ['映射修订', item.input?.mapping?.revision], ['问题字段', item.violations?.map(issue => issue.sourceField ?? issue.field).join('、')]]);
      comparison.replaceChildren(el('div', { class: 'validation-compare' },
        el('section', {}, el('h3', {}, '当前批次'), compareRows(report)),
        el('section', {}, el('h3', {}, '所选批次'), compareRows(other),
          link(validationPath(domain.id, report.candidateId, other.reportId), '打开所选批次'))));
    } catch (error) {
      if (!actions.signal.aborted && select.value === selected) comparison.replaceChildren(actions.error(error, compare));
    }
  }
  select.addEventListener('change', compare);
  return panel('比较历史批次',
    el('div', { class: 'source-fields' }, el('label', {}, '比较历史批次', select)), comparison);
}

export async function validationDetail(domain, route, actions, candidateId) {
  const path = candidateApi(candidateId);
  const [{ candidate, batches }, { report }] = await Promise.all([
    actions.read(path), actions.read(path + '/' + encodeURIComponent(route.id))
  ]);
  return [link(validationPath(domain.id, candidateId), '← 返回校验', 'back'),
    heading('校验批次', domain.name + ' · ' + label(report.status)), el('p', { class: 'validation-id' }, code(report.reportId)),
    coverage(domain, report), violationsView(domain, report),
    panel('修复后复核', gateFacts(candidate),
      runForm(domain, candidate, actions, report) ?? text('校验由获授权的质量负责人发起。')),
    comparePanel(domain, report, batches, actions)];
}

export function releaseValidation(domain, candidate, actions) {
  const feedback = el('div', { role: 'status' });
  const button = el('button', { class: 'primary', type: 'button', 'data-action': 'check-release-gate',
    onclick: check }, '请求发布');
  const messages = {
    VALIDATION_REQUIRED: gateMessages.missing,
    VALIDATION_FAILED: '当前校验未通过或出错。请查看报告，修复后重验。',
    VALIDATION_STALE: gateMessages.stale,
    VALIDATION_BUSY: gateMessages.running
  };
  async function check() {
    if (button.disabled) return;
    button.disabled = true;
    feedback.textContent = '正在检查真实发布门槛…';
    try {
      await actions.write('candidates/' + encodeURIComponent(candidate.candidateId) + '/publish', {});
      if (!actions.signal.aborted) feedback.textContent = '发布请求已返回，请刷新查看最新发布状态。';
    } catch (error) {
      if (actions.signal.aborted) return;
      const message = error.status === 501 && error.code === 'NOT_IMPLEMENTED'
        ? '发布校验门槛已通过，等待发布流程接入。' : messages[error.code];
      feedback.replaceChildren(message
        ? el('p', {}, message, error.requestId && el('small', {}, ' 请求 ID ' + error.requestId))
        : actions.error(error, check));
    } finally {
      button.disabled = false;
    }
  }
  const reportId = candidate.latestReport?.reportId;
  return panel('真实发布校验门槛', gateFacts(candidate), text(gateMessages[candidate.gateStatus] ?? '请刷新查看当前门槛。'),
    el('div', { class: 'validation-links' },
      reportId && link(validationPath(domain.id, candidate.candidateId, reportId), '查看最近校验批次'),
      link(validationPath(domain.id, candidate.candidateId), '前往校验'),
      permitted(domain, candidate.plant, publishRoles) && button), feedback);
}
