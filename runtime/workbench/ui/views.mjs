import { modules, pagePath } from './routes.mjs';
import { helpFor, helpLink } from './help-links.mjs';

export const roleNames = {
  planner: '计划员', bi_reader: 'BI 读者', data_owner: '数据负责人', editor: '编辑者',
  reviewer: '审核者', publisher: '发布者', quality_owner: '质量负责人', metric_owner: '指标负责人', admin: '管理员'
};
const plantNames = new Map([['EAST', '华东工厂'], ['SOUTH', '华南工厂']]);
export const plantName = id => plantNames.get(id) ?? id;
// Managed scope values carry their own names, for example 华北区 or a store.
export function rememberPlants(plants) {
  for (const plant of plants ?? []) if (plant?.id && plant.name) plantNames.set(plant.id, plant.name);
}
const plants = ids => ids?.map(plantName).join('、');
// The rows a grant covers. A Context without a row-level dimension has no values.
export const grantScope = grant => grant.plants?.length ? plants(grant.plants) : '整个 Context';
const outcome = value => ({ passed: '通过', failed: '未通过', approved: '已批准',
  changes_requested: '要求修改' })[value] ?? value;
const toolName = kind => ({ cube: 'Cube', ontop: 'Ontop' })[kind] ?? kind;
export const timestamp = value => value ? new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai'
}).format(new Date(value)) + '（北京时间）' : null;

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child != null && child !== false) node.append(child);
  }
  return node;
}

export function link(href, label, klass) {
  return el('a', { href, class: klass, 'data-route': true }, label);
}

const glyphs = {
  chat: 'M3 3h14v10H8l-5 4V3z M6 7h8 M6 10h5',
  database: 'M17 5c0 1.7-3.1 3-7 3s-7-1.3-7-3 3.1-3 7-3 7 1.3 7 3z M3 5v10c0 1.7 3.1 3 7 3s7-1.3 7-3V5 M3 10c0 1.7 3.1 3 7 3s7-1.3 7-3',
  network: 'M8 2h4v4H8z M2 14h4v4H2z M14 14h4v4h-4z M10 6v4 M4 14v-4h12v4',
  chart: 'M3 3v14h15 M7 13v-3 M11 13V7 M15 13V4',
  check: 'M10 2l7 3v5c0 3.5-3 6.4-7 8-4-1.6-7-4.5-7-8V5z M7 10l2 2 4-4',
  layers: 'M2 7l8-4 8 4-8 4z M2 10l8 4 8-4 M2 13l8 4 8-4',
  arrow: 'M4 10h11 M11 6l4 4-4 4',
  spark: 'M10 2l2.3 5.7L18 10l-5.7 2.3L10 18l-2.3-5.7L2 10l5.7-2.3z',
  settings: 'M3 5h14 M3 10h14 M3 15h14 M7 3v4 M13 8v4 M9 13v4'
};

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', glyphs[name]);
  svg.append(path);
  return svg;
}

export function heading(title, description, badge) {
  return el('div', { class: 'page-head' },
    badge && el('span', { class: 'badge' }, badge),
    el('h1', {}, title, typeof title === 'string' && helpFor(title) && helpLink(helpFor(title), title)),
    description && el('p', {}, description));
}

export function state(title, body, action) {
  return el('section', { class: 'panel state' }, el('h2', {}, title), el('p', {}, body), action);
}

const errors = {
  UNAUTHENTICATED: ['需要有效会话', '请通过组织提供的工作台入口重新进入。'],
  FORBIDDEN: ['当前身份无权访问', '请检查所选 Context、工厂或操作权限。'],
  NOT_FOUND: ['找不到请求的内容', '请检查链接，或返回列表查看可用内容。'],
  NO_ACTIVE_RELEASE: ['暂无生效口径', '当前业务范围尚无可用的发布。'],
  IDENTITY_UNAVAILABLE: ['暂时无法验证身份', '请稍后重试。'],
  TOOL_UNAVAILABLE: ['暂时无法读取业务数据', '请稍后重试。'],
  CONVERSATION_BUSY: ['上一条问题仍在处理中', '请稍后重试当前问题。'],
  METRICS_SOURCE_UNAVAILABLE: ['指标数据源当前不可读取', '请联系数据负责人检查来源登记和读取权限。'],
  BAD_REQUEST: ['请求格式有误', '请检查输入后重试。'],
  BODY_TOO_LARGE: ['请求内容过长', '请缩短后重试。'],
  EDITOR_UNAVAILABLE: ['VocBench 编辑入口不可用', '请刷新项目工作区后重试。'],
  REVIEW_REASON_REQUIRED: ['请填写退回理由', '填写需要修改的内容后再提交。'],
  SOURCE_COLUMNS_REQUIRED: ['请至少选择一列', '从当前工厂已授权的来源表中选择映射依赖列。'],
  INVALID_MAPPING_BINDING: ['来源或字段绑定无效', '请核对 R2RML 对应的表和字段，并确认来源仍可读取。'],
  WORKFLOW_CONFLICT: ['当前状态与操作不匹配', '请刷新工作区并重新查看项目状态和变更。'],
  WORKFLOW_BUSY: ['本体操作正在进行', '请稍后重试同一操作。'],
  SAME_INPUT_REQUIRED: ['请使用上次的输入', '恢复操作时，所选决定和理由必须与上次提交完全一致。'],
  REVISION_CONFLICT: ['已保存的修订已更新', '请加载最新修订后再提交。'],
  OPERATION_CONFLICT: ['操作已登记', '请重新加载页面并检查操作结果。'],
  SCOPE_CONFLICT: ['无法确定工厂范围', '请联系业务管理员检查工厂授权。'],
  LIMIT_EXCEEDED: ['已达到存储上限', '请联系业务管理员。'],
  VALIDATION_BUSY: ['当前校验尚未完成', '请等待校验完成后再次尝试。'],
  VALIDATION_REQUIRED: ['缺少校验报告', '请先运行校验。'],
  VALIDATION_STALE: ['校验已失效', '候选或校验输入已变化，请重新运行校验。'],
  VALIDATION_FAILED: ['当前校验未通过', '请检查报告并在修复后重新校验。'],
  SCAN_BUSY: ['已有扫描正在运行', '请等待当前扫描完成后再次尝试。'],
  RULE_INFERENCE_BUSY: ['已有规则推断正在运行', '请等待当前推断完成后再次尝试。'],
  EVALUATION_BUSY: ['已有标准问题评测正在运行', '请等待当前评测完成后查看结果。'],
  QUALITY_GATE_FAILED: ['发布门禁未通过', '有 error 级规则违规或必选标准问题未通过，修订未批准。请由编辑者修复规则、数据或标准问题后重新提交。'],
  QUALITY_GATE_PENDING: ['门禁检查仍在运行', '提交时启动的规则检查或标准问题尚未完成，请稍后再批准。'],
  EVALUATION_TOO_LARGE: ['查询结果过大', '超过 50 行、30 列或单元格过长，不能作为预期结果。请先聚合或缩小范围。'],
  SEMANTIC_MODEL_INVALID: ['语义模型未通过校验', '请按下列提示修改后重新保存。'],
  NO_DRAFT: ['尚无草稿', '请先在语义模型页保存草稿，或改用已生效修订。'],
  DRAFT_RESTRICTED: ['草稿暂不能试问', '草稿中的表不在已挂载的数据源中，或无法确认其行级权限。'],
  SQL_REJECTED: ['语句未被接受', '只接受一条只读 SELECT 语句，且不能包含注释。'],
  SQL_INVALID: ['Athena 无法编译此语句', '请按下列说明修改后重试。'],
  SQL_TABLE_FORBIDDEN: ['读取了未开放的表', '只能读取所选修订中的表。尚未批准的新表，须先由数据源配置确认行级权限。'],
  SQL_SCOPE_REQUIRED: ['缺少行级权限过滤', '请按当前身份允许的取值过滤下列权限列。'],
  SQL_PLAN_INVALID: ['无法核对此语句', '无法确认语句读取的数据，请简化后重试。'],
  SQL_TIMEOUT: ['查询超时', '请缩小范围或先聚合。'],
  SQL_SCAN_LIMIT: ['查询超过扫描上限', '请过滤分区、减少列或先聚合。'],
  SQL_FAILED: ['查询执行失败', '请按下列说明检查语句。'],
  METRIC_NOT_FOUND: ['指标不存在', '所选修订中没有该指标，请刷新后重试。'],
  METRIC_DEFINITION_INVALID: ['指标无法编译', '请按下列提示修改指标定义。'],
  METRIC_MIXED_BASE: ['指标不能一起查询', '多个指标须来自同一张基表，且必带过滤条件可以合并。'],
  METRIC_DIMENSION_NOT_ALLOWED: ['维度不在允许范围内', '请从指标允许的维度中选择。'],
  METRIC_DIMENSION_UNREACHABLE: ['维度无法到达', '没有已声明的关系能从指标的基表到达该维度。'],
  METRIC_AMBIGUOUS_JOIN: ['关联路径不唯一', '从指标的基表到该维度有多条关系路径，请调整关系。'],
  METRIC_FAN_OUT: ['关联会重复计数', '该维度须沿一对多方向关联，已拒绝。'],
  METRIC_FAN_OUT_DETECTED: ['结果出现重复计数', '关联后基表记录重复，请检查关系的基数与关联列。'],
  METRIC_GRAIN_NOT_ALLOWED: ['时间粒度不适用', '请选择指标允许的时间粒度。'],
  METRIC_FILTER_INVALID: ['过滤条件无效', '过滤取值须与列的类型一致。'],
  ACCESS_AMBIGUOUS: ['无法确定数据权限', '当前身份属于多个访问组，请联系管理员。'],
  ACCESS_UNAVAILABLE: ['暂时无法取得数据权限', '请稍后重试。如果问题持续，请联系管理员。'],
  ONTOLOGY_INVALID: ['本体文件或映射无法解析', '请按下列提示修改后重新导入。'],
  ONTOLOGY_OPS_INVALID: ['本体编辑未通过校验', '没有做任何修改。请按下列提示调整后重试。'],
  ONTOLOGY_HISTORY_EMPTY: ['没有可撤销或重做的编辑', '草稿已被其他方式修改，或编辑历史已用完。'],
  SUGGESTION_STALE: ['草稿已变化', '此修改建议基于旧的草稿。请重新校验或重新生成后再应用。'],
  SUGGESTION_CLOSED: ['修改建议已处理', '此修改建议已应用或已丢弃。'],
  MODEL_TIMEOUT: ['模型响应超时', '请稍后重试，或把修改意图拆小。'],
  MODEL_UNAVAILABLE: ['模型服务暂时不可用', '请稍后重试。如果问题持续，请联系管理员。'],
  ONTOLOGY_FORMAT_UNSUPPORTED: ['不支持此文件格式', '目前只支持 Turtle（.ttl）。请先转换格式。'],
  RATE_LIMITED: ['请求过于频繁', '请稍等一分钟后重试。'],
  NOT_IMPLEMENTED: ['此功能尚未接入', '请联系业务管理员确认部署状态。'],
  VERSION_CONFLICT: ['内容已被其他人更新', '请重新加载最新内容，核对后再提交。'],
  CATALOG_CONFLICT: ['业务目录已被其他人更新', '请重新加载最新目录，核对后再提交。'],
  CONFLICT: ['内容已被其他人更新', '请重新加载最新内容，核对后再提交。'],
  INVALID_CATALOG: ['业务目录内容无效', '请按下列提示修改后重试。'],
  UNPROCESSABLE: ['提交的内容未通过校验', '请按下列提示修改后重试。'],
  CONTEXT_EXISTS: ['Context 标识已存在', '请换一个 Context 标识。'],
  CONTEXT_STATIC: ['此 Context 由部署配置定义', '只能查看，不能在工作台修改。'],
  CONTEXT_ARCHIVED: ['此 Context 已归档', '已归档的 Context 不能再修改。'],
  PLANT_EXISTS: ['维度取值已存在', '此维度取值已定义。请直接勾选已有的取值。'],
  SOURCE_EXISTS: ['数据库已挂载', '此数据库已挂载到该 Context。'],
  SOURCE_ACCESS_REQUIRED: ['工作台尚无 Lake Formation 权限', '请 Lake Formation 管理员执行下列命令，然后重试。'],
  ACCESS_SYNC_FAILED: ['Lake Formation 权限同步未完成', '请按下列提示处理后重试。'],
  GLUE_UNAVAILABLE: ['暂时无法读取 Glue 目录', '请稍后重试。'],
  DOCUMENT_TOO_LARGE: ['文档过大', '单个文档最多 256 KB，请拆分后再上传。']
};

export const knownProblem = code => Object.hasOwn(errors, code);

export function problem(error, retry) {
  const [title, message] = errors[error.code] ?? ['服务暂时不可用', '请稍后重试。'];
  const action = retry && el('button', { class: 'secondary', type: 'button', onclick: retry }, '重试');
  return el('div', { role: 'alert', class: 'problem' }, el('strong', {}, title), el('p', {}, message),
    action, error.requestId && el('small', {}, '请求 ID ' + error.requestId));
}

export function facts(rows) {
  return el('dl', { class: 'facts' }, rows.filter(([, value]) => value != null && value !== '').map(([label, value]) =>
    el('div', {}, el('dt', {}, label), el('dd', {}, value))));
}

export function panel(title, ...nodes) {
  const help = typeof title === 'string' && helpFor(title);
  return el('section', { class: 'panel' }, el('h2', {}, title, help && helpLink(help, title)), ...nodes);
}

const muted = value => el('p', { class: 'muted' }, value);
const sample = value => value === 'fixture' && el('span', { class: 'badge' }, '合成样例');
const code = value => value == null ? null : el('code', {}, value);
const expandable = (title, ...nodes) => el('details', { class: 'expandable' }, el('summary', {}, title), ...nodes);

function artifact(ref, { showRevision = true } = {}) {
  if (!ref) return muted('暂无制品信息');
  return facts([
    ['制品位置', code(ref.uri)], ['修订', showRevision ? code(ref.revision) : null],
    ['媒体类型', ref.mediaType], ['制品摘要', code(ref.sha256)]
  ]);
}

function list(rows) {
  return el('ul', { class: 'records' }, rows.map(({ title, subtitle, href, label }) =>
    el('li', {}, link(href, [el('span', {}, el('strong', {}, title), subtitle && el('small', {}, subtitle)), icon('arrow')]),
      label && el('span', { class: 'badge' }, label))));
}

export function domainPicker(module, domains, selected) {
  if (domains.length < 2) return null;
  return el('nav', { class: 'filters', 'aria-label': '按 Context 筛选' },
    [{ name: '全部 Context', id: undefined }, ...domains].map(({ name, id }) => {
      const tab = link(pagePath(module, null, id), name);
      if (selected === id) tab.setAttribute('aria-current', 'true');
      return tab;
    }));
}

const ontologyItems = data => [
  { id: 'ontology', title: 'OWL 本体', ref: data.ontology, info: data.metadata?.ontology },
  { id: 'mapping', title: 'R2RML 映射', ref: data.mapping, info: data.metadata?.mapping }
].filter(item => item.ref);
const sourceItems = data => [
  ...data.sources.map(item => ({ ...item, title: item.database + '.' + item.table, source: true })),
  ...data.sops.map(item => ({ ...item, title: item.id }))
];

function report(value) {
  if (!value) return muted('暂无校验记录');
  return [
    facts([['结果', outcome(value.outcome)], ['校验引擎', value.engine], ['执行时间', timestamp(value.ranAt)],
      ['覆盖工厂', plants(value.scope?.plants)], ['覆盖记录', value.scope?.recordSet],
      ['数据时点', timestamp(value.scope?.dataAsOf)], ['数据快照', code(value.scope?.snapshotId)]]),
    expandable('报告制品', artifact(value.report), facts([['受检内容摘要', code(value.contentSha256)]]))
  ];
}

export function recordsFor(module, data) {
  switch (module) {
    case 'sources': return sourceItems(data);
    case 'ontologies': return ontologyItems(data);
    case 'metrics': return data.tools.map(tool => ({ ...tool, title: measureNames[data.metadata?.measure] ?? data.metadata?.measure ?? tool.operationId }));
    case 'releases': return [
      ...(data.active ? [{ id: data.active.releaseId, title: data.active.releaseId, state: '已生效' }] : []),
      ...data.candidates.map(item => ({ id: item.candidateId, title: item.candidateId, subtitle: plants(item.scope.plants),
      state: '草稿', validationManaged: item.validationManaged }))
    ];
    default: return [];
  }
}

export function domainSection(module, domain, data) {
  const rows = recordsFor(module, data);
  const name = el('span', { class: 'panel-title' }, domain.name, sample(data.kind ?? data.active?.manifest.kind));
  return panel(name,
    module === 'validation' ? report(data.validation) : rows.length ? list(rows.map(item => ({
      ...item, href: pagePath(module, item.id, domain.id), label: item.state,
      subtitle: item.subtitle ?? item.binding?.revision ?? item.ref?.revision ?? item.operationId
    }))) : muted('该 Context 暂无可查看的记录。'),
    data.activeError && problem(data.activeError));
}

const measureNames = { shortageUnits: '补货缺口', inspectionCount: '检验批数' };
const availableBasis = { stock: '可用量取现有库存', 'stock-and-scheduled-receipts': '可用量取库存与在途量之和' };
function metric(model, info, tool, consume = true) {
  return [
    facts([['指标', info?.measure ? measureNames[info.measure] ?? info.measure : null],
      ['口径', availableBasis[info?.availableBasis]], ['单位', info?.unit], ['负责人', info?.owner],
      ['粒度', info?.grain], ['维度', Array.isArray(info?.dimensions) ? info.dimensions.join('、') : null],
      ['查询', tool?.operationId], ['模型类型', tool && toolName(tool.kind)]]),
    artifact(model, { showRevision: !consume })
  ];
}

function vocbench(info) {
  if (!info) return null;
  return panel('VocBench 历史证据', facts([
    ['项目', info.project], ['封存分片', info.sealedShard], ['修订', info.revision],
    ['审批记录标识', code(info.approvalHistoryId)], ['导出摘要', code(info.exportSha256)]
  ]));
}

function releaseDetail(domain, record, data, canPreview) {
  const manifest = record.state === '草稿' ? data.candidate.manifest : data.active.manifest;
  const { governance, scope } = manifest;
  const changes = data.active && record.state === '草稿' && [['本体', 'ontology'], ['映射', 'mapping'],
    ['指标模型', 'cubeModel'], ['SHACL 规则', 'shacl'], ['工具契约', 'toolContract']]
    .filter(([, key]) => manifest[key]?.sha256 !== data.active.manifest[key]?.sha256).map(([label]) => label);
  return [
    heading(record.title, domain.name, record.state),
    panel(el('span', { class: 'panel-title' }, '发布清单', sample(manifest.kind)),
      facts([['清单修订', code(manifest.releaseId)], ['覆盖工厂', plants(scope.plants)], ['记录范围', scope.recordSet],
        ['数据时点', timestamp(scope.dataAsOf)], ['生效时间', timestamp(manifest.effectiveAt)],
        ['内容摘要', code(manifest.contentSha256)]]),
      canPreview && record.state === '草稿' && link(pagePath('preview', record.id, domain.id), '草稿试问', 'button')),
    changes && panel('与已生效清单比较',
      facts([['比较基准', data.active.releaseId], ['修订变化', changes.join('、') || '所列核心制品摘要相同']])),
    panel('审批记录',
      facts([['提交人', governance.submittedBy?.subject], ['提交时间', timestamp(governance.submittedAt)]]),
      governance.approvals.length ? governance.approvals.map(approval => facts([
        ['审核人', approval.reviewer.subject], ['决定', outcome(approval.decision)],
        ['时间', timestamp(approval.decidedAt)], ['审批记录标识', code(approval.historyId)]
      ])) : muted('暂无审批记录。')),
    panel('校验与回归', expandable('SHACL 校验', report(governance.validation)),
      expandable('回归验证', report(governance.regression)))
  ];
}

export function detailView(module, domain, record, data, canPreview) {
  const back = link(pagePath(module, null, domain.id), '← 返回' + modules[module].label, 'back');
  const title = heading(record.title, domain.name);
  const sampleTitle = name => el('span', { class: 'panel-title' }, name, sample(data.kind));
  switch (module) {
    case 'sources':
      return [back, title, panel(sampleTitle(record.source ? 'Glue 表' : 'SOP 文档'), record.source
        ? facts([['数据库', record.database], ['表', record.table], ['字段', record.columns.join('、')], ['工厂字段', record.plantColumn]])
        : facts([['条款', record.clauses.join('、')]]), artifact(record.binding ?? record.artifact))];
    case 'ontologies':
      return [back, title, panel(sampleTitle('制品信息'),
        facts([['格式', record.info?.format], ['根类', record.info?.rootClass], ['工厂字段', record.info?.plantColumn]]),
        artifact(record.ref)), vocbench(data.vocbench)];
    case 'metrics':
      return [back, title, panel(sampleTitle('指标定义'), metric(data.cubeModel, data.metadata, record))];
    case 'releases':
      return [back, releaseDetail(domain, record, data, canPreview)];
  }
}

const answerNumbers = {
  shortage: ['缺口', '件'], demand: ['需求', '件'], stock: ['现有库存', '件'], available: ['可用量', '件'],
  affected: ['缺料组件种数', '种'], inspected: ['检验批数', '批'], passed: ['合格批数', '批']
};

const applies = value => value === true ? '适用于该日期' : value === false ? '该日期不适用' : null;

function evidenceItem(item) {
  const qualifications = item.qualifications ?? [];
  const names = new Map(qualifications.map(qualification => [qualification.supplierId, qualification.supplierName]));
  const { sop } = item;
  return el('li', {},
    item.label && el('h3', {}, item.label),
    facts([['依据来源', [item.engine === 'athena' ? 'Athena SQL' : toolName(item.toolKind), item.toolId].filter(Boolean).join(' · ')],
      ['工具修订', code(item.revision)], ['数据快照', code(item.snapshotId)], ['数据时点', timestamp(item.dataAsOf)],
      ['数据源修订', item.source?.revision], ['记录', code(item.recordId)], ['记录数', item.records],
      ['适用日期', item.businessDate], ['SQL 执行 ID', code(item.queryExecutionId)]]),
    item.bom?.length > 0 && el('section', {}, el('h4', {}, '成品物料清单'), item.bom.map(record =>
      facts([['成品', record.productName ?? record.productId], ['物料清单记录', record.recordId]]))),
    qualifications.length > 0 && el('section', {}, el('h4', {}, '供应商资质'), qualifications.map(record =>
      facts([['供应商', record.supplierName ?? record.supplierId], ['资质记录', record.recordId],
        ['有效期', record.validFrom + ' 至 ' + record.validTo], ['适用情况', applies(record.applicable)]]))),
    item.quotes?.length > 0 && el('section', {}, el('h4', {}, '供应商报价'), item.quotes.map(record =>
      facts([['供应商', names.get(record.supplierId) ?? record.supplierId], ['报价记录', record.recordId],
        ['报价版本', record.version], ['单价（每件）', [record.price, record.currency].filter(Boolean).join(' ')],
        ['有效期', record.validFrom + ' 至 ' + record.validTo], ['适用情况', applies(record.applicable)]]))),
    sop && el('section', {}, el('h4', {}, 'SOP ' + sop.clause + (sop.heading ? ' · ' + sop.heading : '')),
      facts([['文档', sop.title ?? sop.id], ['文档修订', sop.revision]]),
      sop.text && el('p', { class: 'citation-text' }, sop.text)));
}

export function answerView(result, domains) {
  const name = domains.find(domain => domain.id === result.contextId)?.name ?? result.contextId;
  const noRecords = result.status === 'no_records';
  const view = result.view === 'preview' ? '草稿口径' : '已生效口径';
  const businessDate = result.businessDate ?? result.evidence?.find(item => item.businessDate)?.businessDate;
  const rows = Object.entries(answerNumbers).flatMap(([key, [label, unit]]) => {
    const value = result.numbers?.[key];
    return typeof value === 'number' ? [[label, value + ' ' + (unit === '件' ? result.numbers.unit ?? unit : unit)]] : [];
  });
  return el('article', { class: 'answer' },
    el('div', { class: 'answer-label' }, icon('spark'), noRecords ? '无记录' : '回答',
      el('span', { class: 'badge' }, view), sample(result.mode)),
    el('p', { class: 'conclusion' }, result.answer),
    el('p', { class: 'answer-meta' }, [name, plantName(result.plant), timestamp(result.dataAsOf)].filter(Boolean).join(' · ')),
    result.context?.protocol === 'mcp' && muted(['AgentCore', 'MCP', result.context.sqlProvider === 'deepseek'
      ? 'DeepSeek · ' + result.context.model : '固定 SQL', 'Athena'].join(' · ')),
    businessDate && muted('适用日期 ' + businessDate),
    result.effectiveAt && muted('口径生效于 ' + timestamp(result.effectiveAt)),
    expandable('查看依据', rows.length > 0 && facts(rows),
      facts([['Context', name], ['工厂', plantName(result.plant)], ['适用日期', businessDate],
        ['数据时点', timestamp(result.dataAsOf)], ['数据快照', code(result.snapshotId)],
        [result.view === 'preview' ? '候选修订' : '生效清单', code(result.releaseId)]]),
      result.definition && facts([['指标', measureNames[result.definition.measure] ?? result.definition.measure],
        ['口径', availableBasis[result.definition.availableBasis]]]),
      result.evidence?.length > 0 && el('ul', { class: 'answer-evidence' }, result.evidence.map(evidenceItem)),
      result.requestId && el('small', { class: 'muted' }, '请求 ID ' + result.requestId)));
}
