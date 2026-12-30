import { pagePath } from './routes.mjs';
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
  BAD_REQUEST: ['请求格式有误', '请检查输入后重试。'],
  BODY_TOO_LARGE: ['请求内容过长', '请缩短后重试。'],
  WORKFLOW_CONFLICT: ['当前状态与操作不匹配', '请刷新工作区并重新查看项目状态和变更。'],
  REVISION_CONFLICT: ['已保存的修订已更新', '请加载最新修订后再提交。'],
  OPERATION_CONFLICT: ['操作已登记', '请重新加载页面并检查操作结果。'],
  SCOPE_CONFLICT: ['无法确定工厂范围', '请联系业务管理员检查工厂授权。'],
  LIMIT_EXCEEDED: ['已达到存储上限', '请联系业务管理员。'],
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

export const problemText = code => knownProblem(code) ? errors[code] : ['服务暂时不可用', '请稍后重试。'];

export function problem(error, retry) {
  const [title, message] = problemText(error.code);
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

export function domainPicker(module, domains, selected) {
  if (domains.length < 2) return null;
  return el('nav', { class: 'filters', 'aria-label': '按 Context 筛选' },
    [{ name: '全部 Context', id: undefined }, ...domains].map(({ name, id }) => {
      const tab = link(pagePath(module, id), name);
      if (selected === id) tab.setAttribute('aria-current', 'true');
      return tab;
    }));
}
