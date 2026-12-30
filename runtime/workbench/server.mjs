import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { createDataAccess } from './authz/data-access.mjs';
import { configureIdentity, permits, permitted, readAccessGroups } from './authz/identity.mjs';
import { createRateLimiter, readRateLimits } from './authz/rate-limit.mjs';
import { fixtureMetadata, loadRegistry, queryFixture } from './release/registry.mjs';
import { fail, SageError } from './errors.mjs';
import { publicNames } from './public-names.mjs';
import { configureSources } from './sources/service.mjs';
import { configureOntology } from './ontology/service.mjs';
import { configureValidation } from './validation/service.mjs';
import { configureMetrics } from './metrics/service.mjs';
import { configureRelease } from './release/service.mjs';
import { configureReleasePreparation } from './release/prepare.mjs';
import { configureAgentCore } from './ask/agentcore.mjs';
import { configureContext, contextFor } from './mcp/context.mjs';
import { configureSql } from './mcp/sql.mjs';
import { configureSqlModel } from './ask/sql-model.mjs';
import { createSemanticRelay } from './ask/semantic-model.mjs';
import { createDynamoConversationStore } from './ask/dynamo-conversations.mjs';
import { clarificationOptions, conversationStore, resolveAskScope, runAskTurn, scopeKey, semanticPrevious,
  semanticSummary } from './ask/turn.mjs';
import { configureSemantic, semanticFields } from './semantic/service.mjs';
import { createTrials } from './semantic/trial.mjs';
import { createRules } from './semantic/rules.mjs';
import { createEvaluations } from './semantic/evaluations.mjs';
import { createQualityGate } from './semantic/quality-gate.mjs';
import { createLease, createMetricPublisher, createQualitySchedule, readScheduleTime, scheduledContexts } from './semantic/quality-schedule.mjs';
import { semanticDefaults } from './semantic/defaults.mjs';
import { withDemoModel } from './semantic/demo.mjs';
import { createScopedSql } from './mcp/scoped-sql.mjs';
import { createSemanticTools } from './mcp/semantic-tools.mjs';
import { serveUi } from './ui/static.mjs';
import { createS3Document } from './admin/catalog-store.mjs';
import { adminAllowed, configureAdmin, documentBodyLimit, matchAdminRoute, matchDocumentRoute } from './admin/routes.mjs';

const MAX_BODY = 8192;
const messages = {
  UNAUTHENTICATED: [401, '请使用有效的企业会话。'],
  FORBIDDEN: [403, '当前身份无权访问请求的业务范围或执行该操作。'],
  NOT_FOUND: [404, '未找到请求的资源。'],
  BAD_REQUEST: [400, '请求格式或参数无效。'],
  NO_ACTIVE_RELEASE: [409, '该业务范围尚无已生效的发布。'],
  REVISION_CONFLICT: [409, '当前修订已变化，请刷新后重试。'],
  OPERATION_CONFLICT: [409, '该操作编号已用于其他请求。'],
  CONVERSATION_EXPIRED: [409, '当前对话已结束，请开始新对话。'],
  CONVERSATION_BUSY: [409, '当前对话正在处理另一条问题，请稍后重试。'],
  SCOPE_CONFLICT: [409, '当前请求无法确定唯一的工厂范围。'],
  WORKFLOW_CONFLICT: [409, '当前本体状态或待审核差异与操作不匹配。'],
  WORKFLOW_BUSY: [409, '本体操作仍在处理中，请使用相同的操作编号和请求重试。'],
  INVALID_MAPPING_BINDING: [409, '映射引用的来源修订、表或列当前不可用。'],
  VALIDATION_BUSY: [409, '该候选已有校验正在运行，请稍后查询或重试。'],
  VALIDATION_REQUIRED: [409, '发布前需完成候选资质校验。'],
  VALIDATION_FAILED: [409, '最新资质校验未通过，发布已阻止。'],
  VALIDATION_STALE: [409, '候选输入或资质样本已变化，请重新运行校验。'],
  RELEASE_CONFLICT: [409, '发布指针或审核状态已变化，请刷新后重试。'],
  RELEASE_PREPARATION_REQUIRED: [409, '请先准备候选及其验证证据。'],
  RELEASE_APPROVAL_REQUIRED: [409, '此候选及其证据尚未获独立批准。'],
  RELEASE_STALE: [409, '候选制品、数据或证据已变化，请重新准备并提交审核。'],
  RECONCILIATION_FAILED: [409, 'Cube 汇总与 Ontop 明细未能在同一快照对账。'],
  LIMIT_EXCEEDED: [409, '该业务范围已达到维护容量上限。'],
  SCAN_BUSY: [409, '该 Context 已有扫描正在运行，请稍后查询。'],
  RULE_INFERENCE_BUSY: [409, '该 Context 已有规则推断正在运行，请稍后查询。'],
  EVALUATION_BUSY: [409, '该 Context 已有标准问题评测正在运行，请稍后查询结果。'],
  QUALITY_GATE_FAILED: [422, '发布门禁未通过：有 error 级规则违规或必选标准问题未通过，修订未批准。请由编辑者按 details 修复后重新提交。'],
  QUALITY_GATE_PENDING: [409, '提交时启动的规则检查或标准问题仍在运行，请稍后再批准。'],
  EVALUATION_TOO_LARGE: [422, '查询结果超过 50 行、30 列或单元格过长，不能作为预期结果。请先聚合或缩小范围。'],
  SEMANTIC_MODEL_INVALID: [422, '语义模型未通过校验，请按 details 修改后重试。'],
  ONTOLOGY_INVALID: [422, '本体文件或映射无法解析，请按 details 修改后重试。'],
  ONTOLOGY_OPS_INVALID: [422, '本体编辑操作未通过校验，未做任何修改。请按 details 修改后重试。'],
  ONTOLOGY_HISTORY_EMPTY: [409, '当前草稿没有可撤销或重做的本体编辑。'],
  SUGGESTION_STALE: [409, '草稿在生成此修改建议后已变化，请重新校验或重新生成。'],
  SUGGESTION_CLOSED: [409, '此修改建议已应用或已丢弃。'],
  MODEL_TIMEOUT: [504, '模型响应超时，请稍后重试或缩小修改范围。'],
  MODEL_UNAVAILABLE: [503, '模型服务暂时不可用，请稍后重试。'],
  ONTOLOGY_FORMAT_UNSUPPORTED: [422, '目前只支持导入 Turtle（.ttl）格式的本体，请转换后重试。'],
  ACCESS_SYNC_FAILED: [409, 'Lake Formation 权限同步未完成，修订未批准。请按 details 处理后重新批准。'],
  NO_DRAFT: [409, '该 Context 尚无草稿修订。'],
  DRAFT_RESTRICTED: [409, '草稿中的表都无法确认行级权限或不在已挂载的数据源中，暂时不能试问。'],
  SQL_REJECTED: [422, '只接受一条只读 SELECT 语句，且不能包含注释。'],
  SQL_INVALID: [422, 'Athena 无法编译该语句，请按 details 修改。'],
  SQL_TABLE_FORBIDDEN: [422, '语句读取了此修订之外的表，或行级权限尚未确认的新表。'],
  SQL_SCOPE_REQUIRED: [422, '受控表须按当前身份允许的维度取值过滤。'],
  SQL_PLAN_INVALID: [422, '无法核对该语句读取的数据，请简化后重试。'],
  SQL_TIMEOUT: [422, '查询超过时间限制，请缩小范围或先聚合。'],
  SQL_SCAN_LIMIT: [422, '查询超过扫描上限，请过滤分区或先聚合。'],
  SQL_FAILED: [422, 'Athena 执行该语句失败，请按 details 检查。'],
  METRIC_NOT_FOUND: [422, '所选修订中没有该指标。'],
  METRIC_DEFINITION_INVALID: [422, '指标定义无法编译为查询，请按 details 修改指标。'],
  METRIC_MIXED_BASE: [422, '一次查询的多个指标须来自同一张基表，且各自的必带过滤条件可以合并。'],
  METRIC_DIMENSION_NOT_ALLOWED: [422, '该维度不在指标允许的维度中。'],
  METRIC_DIMENSION_UNREACHABLE: [422, '没有已声明的关系能从指标的基表到达该维度。'],
  METRIC_AMBIGUOUS_JOIN: [422, '从指标的基表到该维度有多条关系路径，无法确定按哪条关联。'],
  METRIC_FAN_OUT: [422, '该维度须沿一对多方向关联，会重复计数，已拒绝。'],
  METRIC_FAN_OUT_DETECTED: [422, '关联后基表记录出现重复，结果会重复计数，已拒绝。请检查关系的基数与关联列。'],
  METRIC_GRAIN_NOT_ALLOWED: [422, '该时间粒度不适用于此维度或指标。'],
  METRIC_FILTER_INVALID: [422, '过滤条件或时间范围与列的类型不符。'],
  ACCESS_AMBIGUOUS: [403, '当前身份属于多个对该 Context 有权限的访问组，请联系管理员。'],
  ACCESS_UNAVAILABLE: [503, '暂时无法取得当前身份的数据角色，请稍后重试。'],
  BODY_TOO_LARGE: [413, '请求内容超过大小限制。'],
  RATE_LIMITED: [429, '请求过于频繁，请稍后重试。'],
  NOT_IMPLEMENTED: [501, '该维护能力尚未接入。'],
  IDENTITY_UNAVAILABLE: [503, '当前无法验证登录身份，请稍后重试。'],
  METRICS_SOURCE_UNAVAILABLE: [503, '指标绑定的登记数据源当前不可读。'],
  TOOL_UNAVAILABLE: [503, '当前无法读取业务数据，请稍后重试。'],
  CONTEXT_EXISTS: [409, 'Context 编号已存在，请换一个编号。'],
  CONTEXT_STATIC: [409, '该 Context 由部署配置定义，只能查看，不能在工作台修改。'],
  CONTEXT_ARCHIVED: [409, '该 Context 已归档，不能再修改。'],
  PLANT_EXISTS: [409, '该维度取值已由部署配置定义，不能重新定义。'],
  SOURCE_EXISTS: [409, '该数据库已接入此 Context。'],
  SOURCE_ACCESS_REQUIRED: [409, 'Workbench 角色尚无该数据库的 Lake Formation 权限，请按 details 授权后重新检查。'],
  ADMIN_INPUT_INVALID: [422, '管理输入未通过校验，请按 details 修改后重试。'],
  DOCUMENT_TOO_LARGE: [413, '文档超过 256 KB 的大小限制。'],
  GLUE_UNAVAILABLE: [503, '当前无法读取 Glue 数据目录或 Lake Formation 权限，请稍后重试。'],
  INTERNAL_ERROR: [500, '请求未能完成。']
};
const detailCodes = ['SEMANTIC_MODEL_INVALID', 'ONTOLOGY_INVALID', 'ONTOLOGY_OPS_INVALID', 'ONTOLOGY_FORMAT_UNSUPPORTED', 'ACCESS_SYNC_FAILED', 'SOURCE_ACCESS_REQUIRED', 'ADMIN_INPUT_INVALID',
  'ACCESS_AMBIGUOUS', 'QUALITY_GATE_FAILED', 'QUALITY_GATE_PENDING', ...Object.keys(messages).filter(code => code.startsWith('SQL_') || code.startsWith('METRIC_'))];
// The T4-T8 replenishment pipeline. A lightweight deployment hides these modules and their routes.
const legacyModules = ['sources', 'ontologies', 'metrics', 'validation', 'releases', 'preview'];

class ApiError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const reject = code => { throw new ApiError(code); };
const scopeSelectors = ['candidateId', 'releaseId', 'revision', 'plant', 'factory', 'context', 'contextId', 'roles'];
const route = (method, tail, permission, action = permission) => ({ method, tail, permission, action });
const t5Fields = {
  list: null, workspace: null, diff: null, history: null, artifact: null,
  import: ['artifact'], edit: ['edit'], editor: [], mapping: ['mapping'], submit: [],
  review: ['decision', 'reason'], export: []
};
const workspacePath = 'ontologies/workspaces';
const t5Routes = [
  route('GET', workspacePath, 'ontologies.read', 'list'),
  route('GET', workspacePath + '/:plant', 'ontologies.read', 'workspace'),
  route('GET', workspacePath + '/:plant/diff', 'ontologies.read', 'diff'),
  route('GET', workspacePath + '/:plant/history', 'ontologies.read', 'history'),
  route('GET', workspacePath + '/:plant/artifacts/:digest', 'ontologies.read', 'artifact'),
  ...['import', 'edit', 'editor', 'submit', 'export'].map(action =>
    route('POST', workspacePath + '/:plant/' + action, 'ontologies.write', action)),
  route('PUT', workspacePath + '/:plant/mapping', 'ontologies.write', 'mapping'),
  route('POST', workspacePath + '/:plant/review', 'candidates.review', 'review')
].map(entry => ({ ...entry, path: new RegExp('^' + entry.tail.replace(':plant', '([A-Z][A-Z0-9_-]{0,31})')
  .replace(':digest', '([a-f0-9]{64})') + '$') }));
const semanticRoutes = [
  route('GET', 'semantic', 'ontologies.read', 'semantic.state'),
  route('GET', 'semantic/revisions', 'ontologies.read', 'semantic.revisions'),
  route('GET', 'semantic/diff', 'ontologies.read', 'semantic.diff'),
  route('GET', 'semantic/revisions/:revision', 'ontologies.read', 'semantic.revision'),
  route('GET', 'semantic/revisions/:revision/ontology[.]ttl', 'ontologies.read', 'semantic.ontology.export'),
  route('GET', 'semantic/revisions/:revision/coverage', 'ontologies.read', 'semantic.coverage'),
  route('POST', 'semantic/ontology/import', 'ontologies.write', 'semantic.ontology.import'),
  route('POST', 'semantic/ontology/ops', 'ontologies.write', 'semantic.ontology.ops'),
  route('POST', 'semantic/ontology/undo', 'ontologies.write', 'semantic.ontology.undo'),
  route('POST', 'semantic/ontology/redo', 'ontologies.write', 'semantic.ontology.redo'),
  route('GET', 'semantic/ontology/history', 'ontologies.read', 'semantic.ontology.history'),
  route('GET', 'semantic/ontology/history/:change', 'ontologies.read', 'semantic.ontology.change'),
  route('GET', 'semantic/ontology/suggestions', 'ontologies.read', 'semantic.ontology.suggestions'),
  route('POST', 'semantic/ontology/suggestions', 'ontologies.write', 'semantic.ontology.suggest'),
  route('GET', 'semantic/ontology/suggestions/:suggestion', 'ontologies.read', 'semantic.ontology.suggestion'),
  route('POST', 'semantic/ontology/suggestions/:suggestion/check', 'ontologies.write', 'semantic.ontology.suggestion.check'),
  route('POST', 'semantic/ontology/suggestions/:suggestion/apply', 'ontologies.write', 'semantic.ontology.suggestion.apply'),
  route('POST', 'semantic/ontology/suggestions/:suggestion/discard', 'ontologies.write', 'semantic.ontology.suggestion.discard'),
  route('GET', 'semantic/scans/:scan', 'ontologies.read', 'semantic.scan.detail'),
  route('POST', 'semantic/scans', 'ontologies.write', 'semantic.scan'),
  route('PUT', 'semantic/draft', 'ontologies.write', 'semantic.draft'),
  route('POST', 'semantic/draft/adopt', 'ontologies.write', 'semantic.adopt'),
  route('POST', 'semantic/draft/submit', 'candidates.submit', 'semantic.submit'),
  route('POST', 'semantic/reviews', 'candidates.review', 'semantic.review'),
  route('POST', 'semantic/trial', 'ontologies.write', 'semantic.trial'),
  route('GET', 'semantic/trials', 'ontologies.read', 'semantic.trials'),
  route('POST', 'semantic/rules/run', 'ontologies.write', 'semantic.rules.run'),
  route('POST', 'semantic/rules/:rule/dry-run', 'ontologies.write', 'semantic.rules.dryRun'),
  route('GET', 'semantic/rules/runs', 'ontologies.read', 'semantic.rules.runs'),
  route('GET', 'semantic/rules/runs/:run', 'ontologies.read', 'semantic.rules.runDetail'),
  route('POST', 'semantic/rules/infer', 'ontologies.write', 'semantic.inferRules'),
  route('POST', 'semantic/evaluations/run', 'ontologies.write', 'semantic.evaluations.run'),
  route('POST', 'semantic/evaluations/generate', 'ontologies.write', 'semantic.evaluations.generate'),
  route('POST', 'semantic/evaluations/:evaluation/run', 'ontologies.write', 'semantic.evaluations.runOne'),
  route('GET', 'semantic/evaluations/runs', 'ontologies.read', 'semantic.evaluations.runs'),
  route('GET', 'semantic/evaluations/runs/:run', 'ontologies.read', 'semantic.evaluations.runDetail'),
  route('GET', 'semantic/revisions/:revision/quality-gate', 'ontologies.read', 'semantic.qualityGate'),
  route('POST', 'semantic/quality-gate/run', 'ontologies.write', 'semantic.qualityGate.run')
].map(entry => ({ ...entry, path: new RegExp('^' + entry.tail.replace(':revision', '([a-f0-9]{64})')
  .replace(':rule', '([a-z][A-Za-z0-9]{0,63})').replace(':evaluation', '([a-z][A-Za-z0-9]{0,63})').replace(':run', '([a-f0-9-]{36})')
  .replace(':scan', '([a-f0-9-]{36})').replace(':change', '([a-f0-9]{64})')
  .replace(':suggestion', '([a-f0-9-]{36})') + '$') }));
// The only API path that takes a query string: from (optional) and to, each one revision given once.
const diffPath = /^\/v1\/contexts\/[a-z0-9.-]+\/semantic\/diff$/;
function readDiffQuery(params) {
  const names = [...params.keys()];
  if (!names.includes('to') || new Set(names).size !== names.length
    || !names.every(name => ['from', 'to'].includes(name) && /^[a-f0-9]{64}$/.test(params.get(name)))) reject('BAD_REQUEST');
  return { from: params.get('from') ?? undefined, to: params.get('to') };
}
const maintenance = [
  route('POST', 'preview', 'preview'),
  route('GET', 'manifest', 'manifest'),
  route('GET', 'sources', 'sources.read'),
  route('GET', 'source-options', 'sources.read', 'sources.options'),
  route('POST', 'sources', 'sources.write', 'sources.register'),
  route('POST', 'sources/:id/scan', 'sources.write', 'sources.scan'),
  route('POST', 'sops', 'sources.write', 'sops.register'),
  route('GET', 'sops/:id/revisions/:revision', 'sources.read', 'sops.revision'),
  route('GET', 'ontologies', 'ontologies.read'),
  route('POST', 'ontologies', 'ontologies.write', 'ontologies.import'),
  route('GET', 'metrics', 'metrics.read'),
  route('POST', 'metrics/query', 'metrics.read', 'metrics.query'),
  route('GET', 'metrics/draft', 'metrics.write', 'metrics.draft'),
  route('POST', 'metrics/draft/query', 'metrics.write', 'metrics.draft.query'),
  route('PUT', 'candidates/:id/metrics', 'metrics.write'),
  route('GET', 'validation', 'validation.read'),
  route('POST', 'candidates/:id/validation', 'validation.run'),
  route('GET', 'candidates/:id/validation', 'validation.read', 'validation.candidate'),
  route('GET', 'candidates/:id/validation/:reportId', 'validation.read', 'validation.report'),
  route('GET', 'candidates', 'candidates.read', 'candidates.list'),
  route('GET', 'candidates/:id', 'candidates.read'),
  route('POST', 'candidates', 'candidates.write'),
  route('POST', 'candidates/:id/submit', 'candidates.submit'),
  route('POST', 'candidates/:id/review', 'candidates.review'),
  route('GET', 'releases', 'release.read', 'release.list'),
  route('GET', 'releases/:id', 'release.read', 'release.detail'),
  route('GET', 'candidates/:id/release', 'release.read', 'release.candidate'),
  route('POST', 'candidates/:id/prepare', 'release.prepare'),
  route('POST', 'candidates/:id/publish', 'release.write', 'release.publish'),
  route('POST', 'releases/:id/rollback', 'release.write', 'release.rollback')
].map(entry => ({ ...entry, path: new RegExp('^' + entry.tail.replace(':id', '([a-z0-9.-]+)')
  .replace(':revision', '([0-9]+)').replace(':reportId', '([a-f0-9]{64})') + '$') }));

const t4Fields = {
  'sources.options': null,
  'sources.register': ['operationId', 'sourceBinding'],
  'sources.scan': ['operationId', 'expectedSourceRevision'],
  'sops.register': ['operationId', 'sop'],
  'sops.revision': null
};

const releaseFields = {
  prepare: ['operationId', 'expectedPointerVersion'],
  review: ['operationId', 'preparationId', 'decision', 'reason'],
  publish: ['operationId', 'preparationId', 'expectedPointerVersion'],
  rollback: ['operationId', 'expectedPointerVersion']
};

function jsonResponse(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readBody(req, fields, limit = MAX_BODY) {
  const contentType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') reject('BAD_REQUEST');
  if (Number(req.headers['content-length']) > limit) reject('BODY_TOO_LARGE');
  const chunks = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) reject('BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  let payload;
  try {
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    reject('BAD_REQUEST');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) reject('BAD_REQUEST');
  for (const key of Object.keys(payload)) {
    if (fields.includes(key)) continue;
    reject(scopeSelectors.includes(key) ? 'FORBIDDEN' : 'BAD_REQUEST');
  }
  return payload;
}

async function readQuestion(req, fields, limit) {
  const payload = await readBody(req, fields, limit);
  if (typeof payload.question !== 'string' || !payload.question.trim() || payload.question.length > 2000) {
    reject('BAD_REQUEST');
  }
  payload.question = payload.question.trim();
  return payload;
}

function plantAccess(grants, domainId, permission) {
  return [...new Set(grants.filter(grant => grant.domainId === domainId && permits(grant, permission))
    .flatMap(grant => grant.plants))];
}

function displayScopes(grants, catalog) {
  return catalog.domains.flatMap(domain => {
    const scoped = grants.filter(grant => grant.domainId === domain.id);
    if (scoped.length === 0) return [];
    const plants = [...new Set(scoped.flatMap(grant => grant.plants))];
    const askPlants = plantAccess(scoped, domain.id, 'ask');
    return [{ id: domain.id, name: domain.name, description: domain.description ?? null, plants, roles: [...new Set(scoped.map(grant => grant.role))],
      grants: scoped.map(({ role, plants: allowed }) => ({ role, plants: allowed })),
      exampleQuestions: askPlants.length ? domain.exampleQuestions.filter(question =>
        matching(catalog.plants, question).every(({ id }) => askPlants.includes(id))) : [] }];
  });
}

function matching(items, question) {
  return items.filter(item => item.aliases.some(alias => /^[a-z]+$/.test(alias)
    ? new RegExp('\\b' + alias + '\\b', 'i').test(question)
    : question.includes(alias)));
}

function resolveScope(catalog, grants, permission, { domains, plants }, previewDomain) {
  const candidates = catalog.domains.flatMap(domain =>
    plantAccess(grants, domain.id, permission).map(plant => ({ domain, plant })));
  if (candidates.length === 0
    || plants.some(plant => !candidates.some(candidate => candidate.plant === plant.id))
    || domains.some(domain => !candidates.some(candidate => candidate.domain.id === domain.id))) {
    reject('FORBIDDEN');
  }
  if (!previewDomain && domains.length === 0) return [];
  if (previewDomain && domains.some(domain => domain.id !== previewDomain)) reject('FORBIDDEN');
  const selected = candidates.filter(candidate =>
    (previewDomain ? candidate.domain.id === previewDomain : domains.some(domain => domain.id === candidate.domain.id))
    && (plants.length === 0 || plants.some(plant => plant.id === candidate.plant)));
  if (selected.length === 0 || plants.some(plant => !selected.some(candidate => candidate.plant === plant.id))) {
    reject('FORBIDDEN');
  }
  return selected;
}

function resultMatchesManifest(result, manifest) {
  return ['answered', 'no_records'].includes(result?.status) && typeof result.answer === 'string'
    && result.dataAsOf === manifest.scope.dataAsOf && Array.isArray(result.evidence) && result.evidence.length > 0
    && result.evidence.every(item => item.snapshotId === manifest.scope.snapshotId && item.dataAsOf === result.dataAsOf
      && manifest.tools.some(tool => tool.id === item.toolId && tool.kind === item.toolKind && tool.revision === item.revision));
}

// Tool errors about the caller's access. They end a semantic turn with an explanation instead of a 503.
const accessErrors = ['ACCESS_AMBIGUOUS', 'ACCESS_UNAVAILABLE', 'FORBIDDEN', 'RATE_LIMITED'];

// The query_metric request of a turn answered by a metric, with only the documented fields, or null.
function metricQueryEvidence(query) {
  const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const { metrics, groupBy, filters, timeRange } = isObject(query) ? query : {};
  if (!Array.isArray(metrics) || !metrics.length || metrics.length > 16 || !metrics.every(id => typeof id === 'string' && id.length <= 64)
    || (groupBy !== undefined && (!Array.isArray(groupBy) || groupBy.length > 16))
    || (filters !== undefined && (!Array.isArray(filters) || filters.length > 32))
    || (timeRange !== undefined && !isObject(timeRange)) || JSON.stringify(query).length > 8000) return null;
  return { metrics, ...(groupBy ? { groupBy } : {}), ...(filters ? { filters } : {}), ...(timeRange ? { timeRange } : {}) };
}

// Checks an AgentCore semantic turn against the approved revision and returns only the documented fields.
function semanticResult({ context, result }, revision, useModel) {
  const failed = result?.status === 'failed';
  const text = (value, limit) => typeof value === 'string' && value.length <= limit;
  // search_context can refuse the caller before it returns a revision.
  const refused = failed && context?.attempts === 0 && accessErrors.includes(context.errorCode)
    && context.revision === null && result.revision === null;
  if (context?.protocol !== 'mcp' || (!refused && (context.revision !== revision || result?.revision !== revision))
    || !['answered', 'no_records', 'failed'].includes(result.status)
    || !text(result.answer, 32_000) || !result.answer.trim()
    || !(context.sqlProvider === 'verified-query' || (useModel && ['deepseek', 'metric'].includes(context.sqlProvider)))
    || !Number.isInteger(context.attempts) || context.attempts < (failed ? 0 : 1) || context.attempts > 3
    || (failed ? result.sql !== null && !text(result.sql, 20_000) : !text(result.sql, 20_000))
    || !(failed && result.queryExecutionId === null) && !/^[a-f0-9-]{36}$/.test(result.queryExecutionId)
    || !Array.isArray(result.columns) || !Array.isArray(result.rows) || result.rows.length > 50
    || typeof result.truncated !== 'boolean' || (result.model !== null && !text(result.model, 200))
    || !['tables', 'sections', 'metrics'].every(key => Array.isArray(result.evidence?.[key]))
    || !(result.evidence.metricQuery === undefined || metricQueryEvidence(result.evidence.metricQuery))) reject('TOOL_UNAVAILABLE');
  const { status, answer, sql, queryExecutionId, columns, rows, truncated, evidence, model } = result;
  return { status, answer, revision, sql, queryExecutionId, columns, rows, truncated, model,
    evidence: { tables: evidence.tables, sections: evidence.sections, metrics: evidence.metrics,
      ...(evidence.verifiedQuery ? { verifiedQuery: evidence.verifiedQuery } : {}),
      ...(evidence.metricQuery ? { metricQuery: metricQueryEvidence(evidence.metricQuery) } : {}) } };
}

function guardManifest(manifest, domainId, plants, missingCode) {
  if (!manifest || manifest.domainId !== domainId) reject(missingCode);
  if (!manifest.scope.plants.every(plant => plants.includes(plant))) reject('FORBIDDEN');
  return manifest;
}

export function createApp({ env = process.env, audit: writeAudit = record => console.log(JSON.stringify(record)),
  registry = loadRegistry({ production: env.SAGE_PRODUCTION === 'true', domains: env.SAGE_DOMAINS_JSON }), execute = queryFixture, t4Dependencies, t5Dependencies, t6Dependencies, t7Dependencies,
  t8Dependencies, t9Dependencies, semanticDependencies, accessDependencies, stateDependencies, adminDependencies } = {}) {
  const audit = record => writeAudit(publicNames(record));
  const t9Mode = env.SAGE_T9_MODE;
  if (t9Mode !== undefined && !['candidate', 'active'].includes(t9Mode)) throw new Error('Invalid T9 mode');
  const agent = t9Mode && (t9Dependencies?.agent ?? configureAgentCore(env));
  const mcpOrigin = env.SAGE_CONTEXT_MCP_ORIGIN;
  const contextSql = mcpOrigin && configureSql(env, audit);
  const model = mcpOrigin && configureSqlModel(env, audit);
  // Conversations and rate counters are shared by all tasks when the deployment provides a table.
  const table = env.SAGE_CONVERSATION_TABLE;
  const state = { table, client: table && (stateDependencies?.client ?? new DynamoDBClient({ maxAttempts: 3 })),
    now: stateDependencies?.now ?? t9Dependencies?.now };
  const conversations = t9Mode && (table ? createDynamoConversationStore(state) : conversationStore(state.now));
  const limit = createRateLimiter({ ...state, limits: readRateLimits(env.SAGE_RATE_LIMIT_JSON) });
  const { catalog, getManifest } = registry;
  const mode = env.SAGE_DEPLOYMENT_MODE ?? 'advanced';
  if (!['lightweight', 'advanced'].includes(mode)) throw new Error('Invalid deployment mode');
  const authenticate = configureIdentity(env, catalog);
  const groups = readAccessGroups(env, catalog);
  // Managed domains, scope values and grants extend the static catalog for each request.
  let semanticService;
  const admin = configureAdmin({ env, registry, accessGroups: groups, dependencies: adminDependencies,
    staticSemantic: domainId => semanticService?.config(domainId),
    syncAccess: async domainId => await semanticService?.syncAccess(domainId) ?? null,
    onError: () => audit({ event: 'sage.admin.catalog', outcome: 'unavailable' }) });
  const t4 = configureSources(env, catalog, t4Dependencies);
  const t5 = configureOntology(env, catalog, t4, t5Dependencies);
  const t6 = configureValidation(env, catalog, t4, t5, t6Dependencies);
  let t8;
  const t7 = configureMetrics(env, registry, t4, {
    ...t7Dependencies, pinRelease: domainId => t8?.enabled(domainId) ? t8.pin(domainId) : undefined,
    queryPinned: input => t8.queryMetrics(input)
  });
  const preparation = t8Dependencies?.adapter
    ?? (env.SAGE_T8_BUCKET ? configureReleasePreparation(env, { registry, t4, t5, t6, t7 }, t8Dependencies?.preparation) : null);
  t8 = configureRelease(env, registry, preparation, t8Dependencies);
  const semanticAdapters = semanticDependencies ?? semanticDefaults(env);
  semanticService = configureSemantic(env, catalog, {
    lookup: async domainId => {
      const view = await admin.effective.get();
      return view.managed.has(domainId)
        ? { domain: view.catalog.domains.find(({ id }) => id === domainId), config: view.semanticConfig(domainId) } : null;
    },
    ...(admin.documents ? { documents: domainId => admin.documents.modelDocuments(domainId) } : {}),
    // Lake Formation sync must not revoke access because of a stale managed catalog, so it reads the catalog now.
    ...(admin.effective.managed ? { accessGroups: async () => (await admin.effective.get({ fresh: true })).groups,
      contexts: async () => (await admin.effective.get({ fresh: true })).catalog.domains.map(({ id }) => id),
      recordAccess: async (domainId, access) => {
        if (!catalog.domains.some(({ id }) => id === domainId)) await admin.store.recordAccessSync({ domainId, access });
      } } : {}),
    ...semanticAdapters });
  const semantic = env.SAGE_DEMO_SEMANTIC_JSON
    ? withDemoModel(semanticService, { json: env.SAGE_DEMO_SEMANTIC_JSON, catalog, audit, now: state.now }) : semanticService;
  const dataAccess = groups.length ? createDataAccess({ groups, region: env.AWS_REGION, ...accessDependencies }) : undefined;
  const semanticTools = semantic && semanticAdapters.retrieval && createSemanticTools({ semantic, catalog, dataAccess,
    retrieval: semanticAdapters.retrieval,
    executor: semanticAdapters.executor, limitSql: (identity, record) => limit('sqlPerMinute', identity, record), audit: event => audit({ event: 'sage.context.tool', ...event }) });
  const trials = semantic && createTrials({ semantic, scopedSql: createScopedSql({ executor: semanticAdapters.executor, dataAccess }),
    limitSql: (identity, record) => limit('sqlPerMinute', identity, record) });
  // Rule checks read with the service identity, so they never take the caller's data role.
  const ruleChecks = semantic && createRules({ semantic, executor: semanticAdapters.executor,
    limitSql: (identity, record) => limit('sqlPerMinute', identity, record) });
  // Semantic turns reach the tools through Context MCP, so the legacy flow stays in place without it.
  const semanticAsk = Boolean(mcpOrigin && semanticTools);
  const semanticRelay = semanticAsk && createSemanticRelay({ semantic, retrieval: semanticAdapters.retrieval,
    chat: semanticAdapters.chat, answerWithModel: env.SAGE_SEMANTIC_ANSWER_WITH_MODEL === 'true' });
  // Standard questions take the Playground path: the agent's semantic turn, with the bearer of the person who runs them.
  const evaluations = semantic && createEvaluations({ semantic,
    scopedSql: createScopedSql({ executor: semanticAdapters.executor, dataAccess }),
    ask: agent && semanticAsk ? async ({ domainId, revision, target, question, focus }, { bearer, scopeNames }) => {
      const useModel = Boolean(semanticRelay);
      const response = await agent({ action: 'semantic-turn', contextId: domainId, focus, question, scopeNames,
        ...(target === 'draft' ? { target } : {}), useModel, requestId: randomUUID() }, bearer);
      return { ...semanticResult(response, revision, useModel), errorCode: response.context.errorCode ?? null,
        sqlProvider: response.context.sqlProvider };
    } : undefined,
    limitAsk: (identity, record) => limit('askPerMinute', identity, record),
    limitSql: (identity, record) => limit('sqlPerMinute', identity, record),
    audit: event => audit({ event: 'sage.semantic.evaluations', ...event }), ...semanticAdapters.evaluations });
  // Approval requires the rules and required standard questions of the revision to have passed.
  const qualityGate = semantic && createQualityGate({ semantic, rules: ruleChecks, evaluations,
    limitAsk: (identity, record) => limit('askPerMinute', identity, record),
    audit: event => audit({ event: 'sage.semantic.quality', ...event }), ...semanticAdapters.qualityGate });
  semanticService?.setQualityGate(qualityGate);
  // Daily rule checks of approved revisions. Every task runs the scheduler; an S3 lease lets one of them check a day.
  const scheduleTime = readScheduleTime(env.SAGE_QUALITY_SCHEDULE_UTC);
  const qualitySchedule = semantic && scheduleTime && (env.SAGE_SEMANTIC_BUCKET || semanticAdapters.qualitySchedule)
    && createQualitySchedule({ time: scheduleTime, semantic, rules: ruleChecks,
      contexts: async () => {
        const current = await admin.effective.get({ fresh: true });
        return scheduledContexts(semanticService.domains(), current.managed);
      },
      lease: createLease({ document: day => createS3Document({ bucket: env.SAGE_SEMANTIC_BUCKET,
        key: 'semantic/_schedule/quality/' + day + '.json' }) }),
      publish: createMetricPublisher(), log: audit, ...semanticAdapters.qualitySchedule });
  // Modules whose backend this deployment has. Published releases, including fixtures, have pages of their own.
  const released = Boolean(t8) || catalog.domains.some(domain => domain.activeReleaseId || domain.candidates.length);
  const modules = Object.entries({ playground: true, semantic, sources: released || t4, ontologies: released || t5,
    metrics: released || t7, validation: released || t6, releases: released || t6, preview: released })
    .filter(([module, available]) => available && (mode !== 'lightweight' || !legacyModules.includes(module)))
    .map(([module]) => module);
  const pin = domain => t8?.enabled(domain.id) ? t8.pin(domain.id) : getManifest(domain.activeReleaseId);

  const server = createServer(async (req, res) => {
    const requestId = randomUUID();
    res.setHeader('x-request-id', requestId);
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    const trace = { event: 'sage.audit', requestId, at: new Date().toISOString(), action: 'unknown' };
    const started = performance.now();
    // The effective catalog of this request: static configuration plus managed domains and scope values.
    let view;
    let catalog = registry.catalog;
    // Recognise every known domain and plant before authorization so a question about an unauthorized plant is refused.
    const matchScope = question => ({
      domains: matching(view.scopeCatalog.domains, question), plants: matching(view.scopeCatalog.plants, question)
    });
    // A fixed Context answers every question, whichever Contexts the question names. Plants are still recognised.
    const matcherFor = domain => domain ? question => ({ domains: [domain], plants: matchScope(question).plants }) : matchScope;
    const plantName = id => catalog.plants.find(plant => plant.id === id).name;
    let status = 200;
    let body;
    try {
      const url = new URL(req.url, 'http://localhost');
      if (serveUi(req, res, url.pathname)) return;
      body = await handle(url);
    } catch (error) {
      const code = (error instanceof ApiError || error instanceof SageError) && Object.hasOwn(messages, error.code)
        ? error.code : 'INTERNAL_ERROR';
      const [errorStatus, message] = messages[code];
      status = errorStatus;
      trace.errorCode = code;
      if (status === 403) trace.policyDecision = 'denied';
      body = { error: { code, message, ...(detailCodes.includes(code) && Array.isArray(error.details)
        ? { details: error.details } : {}) } };
      if (status === 401) res.setHeader('www-authenticate', 'Bearer');
      if (status === 429) res.setHeader('retry-after', String(error.retryAfter));
      if (status === 413) res.setHeader('connection', 'close');
    }
    trace.status = status;
    trace.durationMs = Math.round(performance.now() - started);
    if (trace.action !== 'health') audit(trace);
    if (!res.headersSent) jsonResponse(res, status, { requestId, ...body });

    async function handle(url) {
      const { pathname } = url;
      if (req.method === 'GET' && pathname === '/health' && !url.search) {
        trace.action = 'health';
        return { status: 'ok' };
      }
      const authorization = req.headersDistinct.authorization;
      const auth = await authenticate(authorization?.length === 1 ? authorization[0] : undefined);
      trace.identityDecision = auth.status;
      if (auth.status === 'unavailable') reject('IDENTITY_UNAVAILABLE');
      if (auth.status !== 'authenticated') reject('UNAUTHENTICATED');
      view = await admin.effective.get();
      // Another Workbench task may have just created this Context or changed its grants. When the request names a
      // Context that the cached view does not know or does not grant to this identity, read the catalog once more
      // before deciding, so a recent change is not refused. This can only add what the store already holds.
      const named = /^\/v1\/(?:admin\/)?contexts\/([a-z][a-z0-9-]{0,63})(?:\/|$)/.exec(url.pathname)?.[1];
      if (named && admin.effective.managed && (!view.catalog.domains.some(({ id }) => id === named)
        || ![...auth.identity.grants, ...view.grantsFor(auth.identity)].some(grant => grant.domainId === named))) {
        view = await admin.effective.get({ fresh: true }).catch(() => view);
      }
      catalog = view.catalog;
      if (view.status !== 'static') trace.catalog = { version: view.version, status: view.status };
      const staticGrants = auth.identity.grants;
      auth.identity = { ...auth.identity, grants: [...staticGrants, ...view.grantsFor(auth.identity)] };
      const { issuer, subject, grants, accessGroups } = auth.identity;
      trace.actor = { issuer, subject };
      if (url.search && !(req.method === 'GET' && diffPath.test(pathname))) reject('BAD_REQUEST');
      const semanticRelayAction = /^\/internal\/model\/semantic-(sql|answer|bind)$/.exec(pathname)?.[1];
      if (mcpOrigin && semanticRelayAction) {
        trace.action = 'model.semantic-' + semanticRelayAction;
        if (!grants.some(grant => permits(grant, 'ask'))) reject('FORBIDDEN');
        if (req.method !== 'POST' || !semanticRelay) reject('NOT_FOUND');
        // Relay calls come only from AgentCore within a /v1/ask turn, which is already counted.
        const input = await readQuestion(req, ['contextId', 'question', 'revision', 'target', ...({
          sql: ['focus', 'previous', 'previousAttempts'], bind: ['focus', 'previous'] }[semanticRelayAction] ?? ['columns', 'rows', 'sql', 'truncated'])], 160 * 1024);
        const { contextId: domainId, revision } = input;
        if (typeof domainId !== 'string' || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) reject('BAD_REQUEST');
        if (![undefined, 'approved', 'draft'].includes(input.target)) reject('BAD_REQUEST');
        const allowed = plantAccess(grants, domainId, 'ask');
        if (!catalog.domains.some(({ id }) => id === domainId) || !permitted(grants, domainId, 'ask')
          || (input.target === 'draft' && !permitted(grants, domainId, 'ontologies.write'))) reject('FORBIDDEN');
        Object.assign(trace, { contextId: domainId, policyDecision: 'allowed',
          model: { revision, ...(input.target === 'draft' ? { target: input.target } : {}) } });
        return semanticRelay[semanticRelayAction]({ ...input, domainId, allowed }, trace.model);
      }
      if (mcpOrigin && (pathname === '/mcp' || pathname === '/internal/model/sql')) {
        const authorize = (domainId, plant) => {
          const domain = catalog.domains.find(item => item.id === domainId);
          if (!domain || !plantAccess(grants, domainId, 'ask').includes(plant)) fail('FORBIDDEN');
          return domain;
        };
        if (!grants.some(grant => permits(grant, 'ask'))) reject('FORBIDDEN');
        const context = configureContext({ pin, authorize, t8, querySql: contextSql,
          audit: event => audit({ ...trace, ...event }),
          extend: server => semanticTools?.register(server, { grants, identity: auth.identity, requestId, catalog,
            groups: view.groups }) });
        trace.action = pathname === '/mcp' ? 'mcp' : 'model.sql';
        if (pathname === '/mcp') {
          const origin = req.headersDistinct.origin;
          if (origin && (origin.length !== 1 || origin[0] !== mcpOrigin)) reject('FORBIDDEN');
          const message = req.method === 'POST'
            ? await readBody(req, ['jsonrpc', 'id', 'method', 'params'], 16_384) : undefined;
          await context.handle(req, res, message, requestId);
          status = res.statusCode;
          return;
        }
        if (req.method !== 'POST' || !model) reject('NOT_FOUND');
        const input = await readQuestion(req, ['question', 'contextId', 'plant', 'releaseId', 'plan', 'operations']);
        const operations = input.operations;
        if (typeof input.contextId !== 'string' || typeof input.plant !== 'string' || typeof input.releaseId !== 'string'
          || !Array.isArray(operations) || !operations.length || new Set(operations).size !== operations.length
          || operations.some(operation => !['inventory', 'supply'].includes(operation))) reject('BAD_REQUEST');
        const manifest = await context.getRelease(input);
        trace.releaseId = manifest.releaseId;
        return model({ ...input, context: contextFor(manifest), requestId });
      }
      if (pathname === '/v1/me' && req.method === 'GET') {
        trace.action = 'me';
        return { issuer, subject, roles: [...new Set(grants.map(grant => grant.role))], accessGroups,
          contexts: displayScopes(grants, catalog), modules,
          // Names of the scope values this identity holds grants on, static and managed.
          plants: catalog.plants.filter(({ id }) => grants.some(grant => grant.plants.includes(id)))
            .map(({ id, name }) => ({ id, name })),
          capabilities: { mode, legacyModules: mode !== 'lightweight',
            catalogAdmin: grants.some(grant => permits(grant, 'catalog.admin')),
            // Static (deployment) administrators may browse Glue and attach data sources.
            platformAdmin: staticGrants.some(grant => permits(grant, 'catalog.admin')),
            // A model that scans use for induction, and /v1/ask for writing SQL.
            modelConfigured: Boolean(semanticAdapters.chat || model),
            mcpEndpoint: mcpOrigin ? new URL('/mcp', mcpOrigin).href : null } };
      }
      const adminRoute = pathname.startsWith('/v1/admin/') && matchAdminRoute(req.method, pathname);
      if (pathname.startsWith('/v1/admin/')) {
        if (!adminRoute) reject('NOT_FOUND');
        trace.action = adminRoute.action;
        if (adminRoute.scope === 'context') trace.contextId = adminRoute.params[0];
        if (!adminAllowed(adminRoute, { grants, staticGrants })) reject('FORBIDDEN');
        trace.policyDecision = 'allowed';
        const bodyPresent = req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0'
          || req.headers['transfer-encoding'] !== undefined;
        const payload = adminRoute.fields && (!adminRoute.optionalBody || bodyPresent)
          ? await readBody(req, adminRoute.fields, 64 * 1024) : {};
        trace.operationId = typeof payload.operationId === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(payload.operationId)
          ? payload.operationId : undefined;
        const result = await admin.handle({ action: adminRoute.action, actor: { issuer, subject }, payload,
          params: adminRoute.params });
        if (adminRoute.fields) {
          trace.admin = { version: result.version, ...(result.replayed ? { replayed: true } : {}),
            ...(result.source ? { database: result.source.database, access: result.source.access } : {}),
            ...(result.access ? { sync: { ...result.access, errors: result.access.errors.length } } : {}) };
        }
        return result;
      }
      if (pathname === '/v1/contexts' && req.method === 'GET') {
        trace.action = 'contexts.list';
        return { contexts: displayScopes(grants, catalog) };
      }
      if (req.method === 'POST' && (pathname === '/v1/ask' ||
        (t9Mode === 'candidate' && pathname === '/v1/ask/t9'))) {
        trace.action = 'ask';
        if (!grants.some(grant => permits(grant, 'ask'))) reject('FORBIDDEN');
        await limit('askPerMinute', auth.identity, trace);
        if (t9Mode === 'active' || pathname === '/v1/ask/t9') {
          const payload = await readQuestion(req, ['question', 'conversationId', 'optionId', 'useModel', 'contextId', 'target']);
          const fixed = fixedContext(payload.contextId, grants);
          if (![undefined, 'approved', 'draft'].includes(payload.target) || (payload.target === 'draft' && !fixed)) reject('BAD_REQUEST');
          if (payload.target === 'draft') {
            // The draft is not reviewed, so only the people who can edit it may ask it.
            if (!permitted(grants, fixed.id, 'ontologies.write')) reject('FORBIDDEN');
            if (!semanticAsk) reject('NOT_IMPLEMENTED');
          }
          if (payload.useModel !== undefined && typeof payload.useModel !== 'boolean') reject('BAD_REQUEST');
          if (payload.useModel && (mcpOrigin ? !model && !semanticRelay : (env.SAGE_T9_USE_MODEL !== 'true' || !env.SAGE_OIDC_JWKS_JSON))) {
            reject('FORBIDDEN');
          }
          return runConversation(payload, auth.identity, authorization[0], fixed);
        }
        const { question, contextId } = await readQuestion(req, ['question', 'contextId']);
        return answer(question, 'ask', grants, { fixed: fixedContext(contextId, grants) });
      }

      const path = /^\/v1\/contexts\/([a-z0-9.-]+)\/(.+)$/.exec(pathname);
      const documentEndpoint = path && matchDocumentRoute(req.method, path[2]);
      if (documentEndpoint) {
        const [, domainId] = path;
        trace.action = documentEndpoint.action;
        trace.contextId = domainId;
        if (!permitted(grants, domainId, documentEndpoint.permission)) reject('FORBIDDEN');
        trace.policyDecision = 'allowed';
        const payload = documentEndpoint.fields ? await readBody(req, documentEndpoint.fields, documentBodyLimit) : undefined;
        trace.operationId = typeof payload?.operationId === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(payload.operationId)
          ? payload.operationId : undefined;
        const result = await admin.handle({ action: documentEndpoint.action, domainId, actor: { issuer, subject }, payload,
          params: documentEndpoint.params });
        const document = result.document;
        if (document) {
          trace.document = { id: document.id, revision: document.revision, sha256: document.sha256,
            sections: document.sections.length, ...(result.replayed ? { replayed: true } : {}),
            ...(result.unchanged ? { unchanged: true } : {}) };
        }
        return { contextId: domainId, ...result };
      }
      const semanticEndpoint = path && semanticRoutes.find(entry => entry.method === req.method && entry.path.test(path[2]));
      if (semanticEndpoint) {
        const [, domainId, tail] = path;
        const [, resourceId] = semanticEndpoint.path.exec(tail);
        const { action, permission } = semanticEndpoint;
        trace.action = action;
        trace.contextId = domainId;
        if (!permitted(grants, domainId, permission)) reject('FORBIDDEN');
        if (!semantic) reject('NOT_IMPLEMENTED');
        trace.policyDecision = 'allowed';
        const query = action === 'semantic.diff' ? readDiffQuery(url.searchParams) : undefined;
        const fields = semanticFields[action];
        const payload = fields ? await readBody(req, fields, ['semantic.draft', 'semantic.ontology.import'].includes(action) ? 1024 * 1024
          : action === 'semantic.trial' ? 64 * 1024 : action === 'semantic.ontology.ops' ? 256 * 1024 : MAX_BODY) : undefined;
        trace.operationId = typeof payload?.operationId === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(payload.operationId)
          ? payload.operationId : undefined;
        // Each suggestion is one call to the chat model.
        if (action === 'semantic.ontology.suggest') await limit('askPerMinute', auth.identity, trace);
        if (action === 'semantic.trials') return { contextId: domainId, ...await trials.list({ domainId, grants }) };
        if (action === 'semantic.trial') {
          trace.semantic = {};
          return { contextId: domainId, ...await trials.run({ domainId, payload, identity: auth.identity, grants, groups: view.groups,
            record: trace.semantic }) };
        }
        if (action.startsWith('semantic.rules.')) {
          trace.semantic = {};
          const input = { domainId, payload, identity: auth.identity, grants, record: trace.semantic };
          return { contextId: domainId, ...await (action === 'semantic.rules.run' ? ruleChecks.run(input)
            : action === 'semantic.rules.dryRun' ? ruleChecks.dryRun({ ...input, ruleId: resourceId })
              : action === 'semantic.rules.runs' ? ruleChecks.list(input) : ruleChecks.detail({ ...input, runId: resourceId })) };
        }
        if (action.startsWith('semantic.qualityGate')) {
          trace.semantic = {};
          const actor = { issuer, subject, grants, bearer: authorization[0],
            scopeNames: Object.fromEntries(catalog.plants.map(({ id, name }) => [id, name]).slice(0, 50)) };
          return { contextId: domainId, ...await (action === 'semantic.qualityGate'
            ? qualityGate.detail({ domainId, revision: resourceId })
            : qualityGate.rerun({ domainId, payload, actor, record: trace.semantic })) };
        }
        if (action.startsWith('semantic.evaluations.')) {
          trace.semantic = {};
          // The bearer reaches only the agent, which asks the tools as this person. It is never recorded.
          const actor = { issuer, subject, grants, bearer: authorization[0],
            scopeNames: Object.fromEntries(catalog.plants.map(({ id, name }) => [id, name]).slice(0, 50)) };
          const input = { domainId, payload, actor, identity: auth.identity, grants, groups: view.groups, record: trace.semantic };
          return { contextId: domainId, ...await (action === 'semantic.evaluations.run' ? evaluations.run(input)
            : action === 'semantic.evaluations.runOne' ? evaluations.runOne({ ...input, evaluationId: resourceId })
              : action === 'semantic.evaluations.generate' ? evaluations.generate(input)
                : action === 'semantic.evaluations.runs' ? evaluations.list(input) : evaluations.detail({ ...input, runId: resourceId })) };
        }
        const result = await semantic.handle({ action, domainId, resourceId, query, actor: { issuer, subject }, payload });
        // The submitter starts the release gate: questions run as them, since reviewers cannot ask. A replayed
        // submission finds the gate already started and leaves it.
        if (action === 'semantic.submit' && result.review) {
          const gate = await qualityGate.start({ domainId, revision: result.review.revision, actor: { issuer, subject, grants,
            bearer: authorization[0], scopeNames: Object.fromEntries(catalog.plants.map(({ id, name }) => [id, name]).slice(0, 50)) } })
            .catch(() => null);
          if (gate) result.review = { ...result.review, gate };
        }
        trace.semantic = { revision: result.revision ?? result.draft?.revision ?? result.review?.revision ?? result.to,
          scanId: result.scan?.id, version: result.version, ...(result.counts ? { import: result.counts } : {}),
          ...(result.inference ? { inferenceId: result.inference.id } : {}) };
        if (action === 'semantic.ontology.export') {
          res.writeHead(200, { 'content-type': 'text/turtle; charset=utf-8',
            'content-disposition': `attachment; filename="${domainId}-${result.revision.slice(0, 12)}.ttl"` });
          res.end(result.turtle);
          return;
        }
        return { contextId: domainId, ...result };
      }
      // A lightweight deployment has no T4-T8 pipeline routes.
      if (!path || mode === 'lightweight') reject('NOT_FOUND');
      return publicNames(await pipeline(path, auth.identity));
    }

    // The T4-T8 routes return stored records and manifests, whose keys publicNames translates.
    async function pipeline(path, { issuer, subject, grants }) {
      const ontologyEndpoint = t5Routes.find(entry => entry.method === req.method && entry.path.test(path[2]));
      if (ontologyEndpoint) {
        const [, domainId, tail] = path;
        const [, plant, digest] = ontologyEndpoint.path.exec(tail);
        const { action, permission } = ontologyEndpoint;
        trace.action = 't5.' + action;
        trace.contextId = domainId;
        const plants = plantAccess(grants, domainId, permission);
        if (!plants.length || (plant && !plants.includes(plant))) reject('FORBIDDEN');
        if (!t5) reject('NOT_IMPLEMENTED');
        trace.policyDecision = 'allowed';
        if (plant) trace.plant = plant;
        const fields = t5Fields[action];
        const limit = action === 'import' ? 512 * 1024 : action === 'mapping' ? 128 * 1024 : MAX_BODY;
        const payload = fields ? await readBody(req, ['operationId', 'expectedRevision', ...fields], limit) : undefined;
        const result = await t5({ action, domainId, plant, plants, digest, actor: { issuer, subject }, payload,
          audit: probe => (trace.t4Probes ??= []).push(probe), auditResult: details => { trace.t5 = details; } });
        return { contextId: domainId, ...result };
      }
      const endpoint = maintenance.find(entry => entry.method === req.method && entry.path.test(path[2]));
      if (!endpoint) reject('NOT_FOUND');

      const [, domainId, tail] = path;
      const [, resourceId, pathRevision] = endpoint.path.exec(tail);
      trace.action = endpoint.action;
      const plants = plantAccess(grants, domainId, endpoint.permission);
      if (plants.length === 0) reject('FORBIDDEN');
      const domain = catalog.domains.find(({ id }) => id === domainId);
      trace.contextId = domainId;
      const metricsContext = { domainId, grants, requestId };
      const releaseAction = endpoint.action === 'candidates.review' ? 'review'
        : endpoint.action.startsWith('release.') ? endpoint.action.slice('release.'.length) : null;
      if (releaseAction && t8?.enabled(domainId)
        && (!['publish', 'review'].includes(releaseAction) || t8.scope(domainId, resourceId))) {
        trace.policyDecision = 'allowed';
        trace.action = 'release.' + releaseAction;
        const fields = releaseFields[releaseAction];
        const payload = fields ? await readBody(req, fields) : undefined;
        trace.operationId = typeof payload?.operationId === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(payload.operationId)
          ? payload.operationId : undefined;
        const scope = t8.scope(domainId, resourceId);
        if (scope) Object.assign(trace, { plant: scope.plant, candidateId: resourceId });
        const result = await t8.handle({ action: releaseAction, domainId, resourceId, plants, actor: { issuer, subject },
          payload, requestId, probes: probe => (trace.t8Probes ??= []).push(probe) });
        const { event, manifest, prepared, replayed } = result;
        trace.releaseId = manifest?.releaseId ?? prepared?.manifest.releaseId;
        trace.contentSha256 = manifest?.contentSha256 ?? prepared?.manifest.contentSha256;
        trace.t8 = { pointerVersion: event?.pointerVersion ?? result.pointerVersion, eventId: event?.eventId,
          preparationId: prepared?.preparationId ?? payload?.preparationId, replayed };
        return { contextId: domainId, ...result };
      }
      if (['metrics.query', 'metrics.draft', 'metrics.draft.query'].includes(endpoint.action)) {
        if (!t7?.enabled(domainId)) reject('NOT_IMPLEMENTED');
        trace.policyDecision = 'allowed';
        if (endpoint.action === 'metrics.draft') return { contextId: domainId, view: 'draft', catalog: t7.list(metricsContext, 'draft') };
        const payload = await readBody(req, ['plant', 'snapshotId', 'groupBy', 'component']);
        const result = await t7.query(metricsContext, payload, endpoint.action === 'metrics.query' ? 'published' : 'draft');
        const { plant, snapshotId, dataAsOf, view, provenance, status } = result;
        Object.assign(trace, { plant, snapshotId, dataAsOf, resolution: status, metrics: {
          view, modelRevision: provenance.modelRevision, modelDigest: provenance.modelDigest,
          definitionReleaseId: provenance.definitionReleaseId, definitionContentSha256: provenance.definitionContentSha256,
          sourceId: provenance.source.id, sourceRevision: provenance.source.revision, sourceSha256: provenance.source.sha256
        } });
        return result;
      }
      const t4Context = { action: endpoint.action, domainId, plants, actor: { issuer, subject },
        resourceId, revision: Number(pathRevision),
        audit: probe => (trace.t4Probes ??= []).push(probe) };
      if (Object.hasOwn(t4Fields, endpoint.action)) {
        if (!t4) reject('NOT_IMPLEMENTED');
        const fields = t4Fields[endpoint.action];
        const limit = endpoint.action === 'sops.register' ? 128 * 1024 : MAX_BODY;
        const payload = fields ? await readBody(req, fields, limit) : undefined;
        const result = await t4({ ...t4Context, payload });
        const plant = result.source?.plant ?? result.sop?.plant;
        if (plant) trace.plant = plant;
        return { contextId: domainId, ...result };
      }
      const qualityScope = t6?.scope(domainId, resourceId);
      if (qualityScope && ['validation.run', 'validation.candidate', 'validation.report', 'release.publish', 'candidates.read']
        .includes(endpoint.action)) {
        if (!plants.includes(qualityScope.plant)) reject('FORBIDDEN');
        trace.policyDecision = 'allowed';
        trace.plant = qualityScope.plant;
        trace.candidateId = resourceId;
        const payload = endpoint.action === 'validation.run'
          ? await readBody(req, ['operationId', 'expectedRevision', 'sampleId']) : undefined;
        if (endpoint.action === 'release.publish' && (req.headers['content-length'] || req.headers['transfer-encoding'])) {
          if (req.headers['content-length'] !== '0') await readBody(req, []);
        }
        const result = await t6.handle({ scope: qualityScope, action: endpoint.action, actor: { issuer, subject },
          payload, reportId: pathRevision, probes: probe => (trace.t6Probes ??= []).push(probe),
          auditResult: details => { trace.t6 = details; } });
        if (endpoint.action === 'release.publish') reject('NOT_IMPLEMENTED');
        return { contextId: domainId, ...result };
      }
      if (t6?.managesDomain(domainId) && endpoint.action === 'release.publish') {
        const ref = domain.candidates.find(({ id }) => id === resourceId);
        guardManifest(getManifest(ref?.revisionId), domainId, plants, 'NOT_FOUND');
        reject('VALIDATION_REQUIRED');
      }
      if (t6 && ['validation.candidate', 'validation.report'].includes(endpoint.action)) reject('NOT_FOUND');
      const releasedMetadata = {
        manifest: manifest => ({ manifest }),
        'sources.read': ({ sources, sops }) => ({ sources, sops }),
        'ontologies.read': manifest => ({
          ontology: manifest.ontology, mapping: manifest.mapping, vocbench: manifest.t1References.vocbench ?? null,
          metadata: fixtureMetadata(manifest, 'ontologies')
        }),
        'metrics.read': manifest => ({
          cubeModel: manifest.cubeModel, tools: manifest.tools.filter(tool => tool.kind === 'cube'),
          metadata: fixtureMetadata(manifest, 'metrics')
        }),
        'validation.read': ({ governance }) => ({ validation: governance.validation })
      };
      if (Object.hasOwn(releasedMetadata, endpoint.action)) {
        const active = await pin(domain);
        if (!active && endpoint.action === 'sources.read' && t4) {
          return { contextId: domainId, sources: [], sops: [], ...await t4(t4Context) };
        }
        if (!active && endpoint.action === 'validation.read' && t6?.managesDomain(domainId)) {
          return { contextId: domainId, validation: null, validationCandidates: await t6.list(domainId, plants) };
        }
        const controlledMetrics = endpoint.action === 'metrics.read' && t7?.enabled(domainId)
          ? { catalog: t7.list({ ...metricsContext, manifest: active }), canPreviewDraft: t7.canPreviewDraft(metricsContext) } : {};
        if (controlledMetrics.catalog && (!active || !active.scope.plants.every(plant => plants.includes(plant)))) {
          return { contextId: domainId, ...controlledMetrics };
        }
        const manifest = guardManifest(active, domainId, plants, 'NO_ACTIVE_RELEASE');
        if (manifest.state !== 'effective') reject('NO_ACTIVE_RELEASE');
        trace.releaseId = manifest.releaseId;
        const managed = endpoint.action === 'sources.read'
          ? (t4 ? await t4(t4Context) : { managedSources: [], managedSops: [] }) : {};
        const quality = endpoint.action === 'validation.read' && t6
          ? { validationCandidates: await t6.list(domainId, plants) } : {};
        return { contextId: domainId, releaseId: manifest.releaseId, kind: manifest.kind,
          ...releasedMetadata[endpoint.action](manifest), ...managed, ...quality, ...controlledMetrics };
      }
      if (endpoint.action === 'preview') {
        const { question, candidateId, preparationId } = await readQuestion(req, ['question', 'candidateId', 'preparationId']);
        if (typeof candidateId !== 'string' || !/^[a-z0-9.-]{1,128}$/.test(candidateId)) reject('BAD_REQUEST');
        if (preparationId !== undefined && (typeof preparationId !== 'string' || !/^[a-f0-9]{64}$/.test(preparationId))) reject('BAD_REQUEST');
        return answer(question, 'preview', grants, { previewDomain: domain, candidateId, preparationId });
      }
      if (endpoint.action === 'candidates.list') {
        const candidates = domain.candidates.map(({ id, revisionId }) => ({ id, manifest: getManifest(revisionId) }))
          .filter(({ manifest }) => manifest.scope.plants.every(plant => plants.includes(plant)))
          .map(({ id, manifest }) => ({ candidateId: id, releaseId: manifest.releaseId,
            contentSha256: manifest.contentSha256, scope: manifest.scope }));
        const managed = t6 ? await t6.list(domainId, plants) : [];
        return { contextId: domainId, candidates: [...candidates, ...managed.map(({ candidateId, plant }) => (
          { candidateId, scope: { contextId: domainId, plants: [plant] }, validationManaged: true }
        ))] };
      }
      if (endpoint.action === 'candidates.read') {
        const candidate = guardManifest(getManifest(domain.candidates.find(({ id }) => id === resourceId)?.revisionId), domainId, plants, 'NOT_FOUND');
        trace.releaseId = candidate.releaseId;
        return { contextId: domainId, candidateId: resourceId, manifest: candidate };
      }
      reject('NOT_IMPLEMENTED');
    }

    // The Context a question is bound to by contextId. An unknown Context is refused like an unauthorized one.
    function fixedContext(contextId, grants) {
      if (contextId === undefined) return undefined;
      if (typeof contextId !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(contextId)) reject('BAD_REQUEST');
      const domain = catalog.domains.find(({ id }) => id === contextId);
      if (!domain || !permitted(grants, contextId, 'ask')) reject('FORBIDDEN');
      trace.contextId = contextId;
      return domain;
    }

    async function runConversation(payload, identity, bearer, fixed) {
      const turn = await conversations.begin(payload, identity);
      let update;
      try {
        const resolved = resolveAskScope({ catalog, grants: identity.grants, question: payload.question.normalize('NFKC'),
          turn, optionId: payload.optionId, matchScope: matcherFor(fixed), plantAccess });
        if (!resolved.scope) {
          const options = clarificationOptions(resolved.scopes, plantName);
          update = { pending: options.length ? { question: resolved.question, options, useModel: payload.useModel } : undefined };
          trace.resolution = options.length ? 'ambiguous' : 'unmatched';
          return { status: 'clarification_required', conversationId: turn.id,
            clarification: options.length ? fixed ? '请确认要查询的范围。'
              : options.some(({ plant }) => plant) ? '请确认要查询哪项业务和哪个工厂。' : '请确认要查询哪个 Context。' : '请补充要查询的业务事项或使用可见 Context 的示例。',
            options: options.map(({ scope, ...publicOption }) => publicOption) };
        }

        const { domain, plant } = resolved.scope;
        const selected = scopeKey(resolved.scope);
        const previous = selected === turn.selected ? turn.previous : undefined;
        const draft = payload.target === 'draft' && await semantic.draft(domain.id, plantAccess(identity.grants, domain.id, 'ask'))
          .catch(() => reject('TOOL_UNAVAILABLE'));
        if (payload.target === 'draft' && !draft) reject('NO_DRAFT');
        if (draft && !draft.model.sources.length) reject('DRAFT_RESTRICTED');
        // The model that answers: the effective revision, unless an editor asked for the draft.
        const approved = draft || (semanticAsk && await semantic.approved(domain.id).catch(() => reject('TOOL_UNAVAILABLE')));
        const configured = Boolean(approved ? semanticRelay : model);
        const useModel = mcpOrigin
          ? (resolved.reusedQuestion ? turn.pending?.useModel : payload.useModel) ?? configured
          : payload.useModel === true && (!resolved.reusedQuestion || turn.pending?.useModel === true);
        if (mcpOrigin && useModel && !configured) reject('FORBIDDEN');
        const result = approved
          ? await answerSemantic({ domain, plant, question: resolved.question, approved, draft, useModel, bearer,
            previous: useModel ? semanticPrevious(turn.semantic, domain.id, approved.revision) : undefined })
          : await answerT9({ domain, plant, question: resolved.question, grants: identity.grants, previous, useModel, bearer });
        update = { selected, pending: undefined, previous: result.planHistory, semantic: undefined };
        if (approved) {
          // A failed turn leaves the last answer in place, so the user can rephrase the follow-up.
          update.semantic = result.body.status === 'failed' ? turn.semantic : semanticSummary({ domainId: domain.id,
            revision: approved.revision, question: resolved.question, sql: result.body.sql, rowCount: result.body.rows.length,
            previous: turn.semantic?.domainId === domain.id ? turn.semantic : undefined });
        }
        return { ...result.body, conversationId: turn.id };
      } finally {
        // The answer is ready, so a failed write only affects the next question of the conversation.
        try {
          if (await turn.done(update) === false) trace.conversation = 'LEASE_LOST';
        } catch {
          trace.conversation = 'NOT_SAVED';
        }
      }
    }

    async function answerSemantic({ domain, plant, question, approved: { revision, model: semanticModel, approvedAt }, draft, useModel, previous,
      bearer }) {
      Object.assign(trace, { contextId: domain.id, plant, policyDecision: 'allowed',
        semantic: { revision, ...(draft ? { target: 'draft' } : {}) } });
      const focus = plant === null ? {} : Object.fromEntries((semanticModel.scopes ?? []).map(({ id }) => [id, [plant]]));
      let response;
      let result;
      try {
        // Plant names let the agent phrase answers without sending result rows to a model.
        const scopeNames = Object.fromEntries(catalog.plants.map(({ id, name }) => [id, name]).slice(0, 50));
        response = await agent({ action: 'semantic-turn', contextId: domain.id, focus, question, scopeNames,
          ...(previous ? { previous } : {}), ...(draft ? { target: 'draft' } : {}), useModel, requestId }, bearer);
        result = semanticResult(response, revision, useModel);
      } catch {
        reject('TOOL_UNAVAILABLE');
      }
      const { sqlProvider, attempts, errorCode, metricFallback } = response.context;
      trace.agent = { backend: 'agentcore', invocationRequestId: response.invocationRequestId, protocol: 'mcp', revision,
        sqlProvider, attempts, queryExecutionId: result.queryExecutionId,
        ...(/^(?:SQL|METRIC)_[A-Z_]{1,40}$/.test(errorCode) || accessErrors.includes(errorCode) ? { errorCode } : {}),
        // Why a turn that tried a metric query went on to model SQL.
        ...(typeof metricFallback === 'string' && /^[A-Z_]{1,40}$/.test(metricFallback) ? { metricFallback } : {}) };
      trace.resolution = result.status;
      return { body: { ...result, mode: 'semantic', contextId: domain.id, plant,
        ...(draft ? { draftUpdatedAt: draft.updatedAt, restrictedTables: draft.blocked } : { approvedAt }),
        context: { protocol: 'mcp', revision, sqlProvider, attempts }, view: draft ? 'draft' : 'published' } };
    }

    async function answerT9({ domain, plant, question, grants, previous, candidate, candidateId, useModel = false, bearer }) {
      Object.assign(trace, { contextId: domain.id, plant, policyDecision: 'allowed' });
      const manifest = candidate ?? await pin(domain);
      trace.releasePinnedAt = new Date().toISOString();
      if (!manifest || manifest.domainId !== domain.id || !manifest.scope.plants.includes(plant)
        || manifest.state !== (candidate ? 'candidate' : 'effective')) reject('NO_ACTIVE_RELEASE');
      const { releaseId, contentSha256, effectiveAt } = manifest;
      Object.assign(trace, { releaseId, contentSha256, dataAsOf: manifest.scope.dataAsOf, snapshotId: manifest.scope.snapshotId });
      let response;
      const preview = Boolean(candidate);
      try {
        if (!preview && domain.id === 'quality' && manifest.kind === 'fixture') {
          const result = await execute(Object.freeze({ manifest, plant, question, requestId }));
          if (!resultMatchesManifest(result, manifest)) reject('TOOL_UNAVAILABLE');
          trace.backend = 'fixture';
          response = { result: { ...result, mode: 'fixture', snapshotId: manifest.scope.snapshotId } };
        } else if (!preview && mcpOrigin && manifest.kind === 'product') {
          response = await agent({ action: 'context-turn', question, previous, useModel, requestId,
            releaseId, contextId: domain.id, plant, plantName: plantName(plant) }, bearer);
          const { context, result } = response;
          if (context?.releaseId !== releaseId || context.protocol !== 'mcp' || !result
            || (result.status !== 'clarification_required' && (!resultMatchesManifest(result, manifest)
              || context.sqlProvider !== (useModel ? 'deepseek' : 'fixed')))) reject('TOOL_UNAVAILABLE');
          trace.agent = { backend: 'agentcore', invocationRequestId: response.invocationRequestId, ...context };
        } else {
          response = await runAskTurn({ agent, t7, t8, manifest, plant, plantName: plantName(plant), grants, question, previous,
            requestId, trace, preview, useModel });
        }
      } catch (error) {
        if (error instanceof SageError && ['FORBIDDEN', 'NO_ACTIVE_RELEASE'].includes(error.code)) throw error;
        reject('TOOL_UNAVAILABLE');
      }
      const { result, planHistory, context } = response;
      trace.tools = result.evidence?.map(({ toolId, revision }) => ({ toolId, revision }));
      trace.resolution = result.status;
      return { planHistory, body: { ...result, contextId: domain.id, plant, releaseId, contentSha256, effectiveAt,
        ...(candidate ? { candidateId } : {}), ...(context ? { context } : {}), view: preview ? 'preview' : 'published' } };
    }

    async function answer(question, permission, grants, { previewDomain, candidateId, preparationId, fixed }) {
      const normalized = question.normalize('NFKC');
      const matched = matcherFor(fixed)(normalized);
      const possible = resolveScope(catalog, grants, permission, matched, previewDomain?.id);
      let candidate;
      if (previewDomain) {
        const previewPlants = plantAccess(grants, previewDomain.id, permission);
        if (t8?.scope(previewDomain.id, candidateId)) {
          candidate = await t8.preview(previewDomain.id, candidateId, previewPlants, preparationId);
        } else {
          if (preparationId !== undefined) reject('NOT_FOUND');
          candidate = guardManifest(getManifest(previewDomain.candidates.find(({ id }) => id === candidateId)?.revisionId),
            previewDomain.id, previewPlants, 'NOT_FOUND');
        }
      }
      const scope = candidate ? possible.filter(({ plant }) => candidate.scope.plants.includes(plant)) : possible;
      if (previewDomain && (scope.length === 0 || matched.plants
        .some(({ id }) => !candidate.scope.plants.includes(id)))) reject('FORBIDDEN');
      if (scope.length !== 1) {
        const ambiguous = scope.length > 1;
        const clarification = ambiguous
          ? '请确认这次问题的业务范围。'
          : '请补充要查询的业务事项或使用可见 Context 的示例。';
        trace.resolution = ambiguous ? 'ambiguous' : 'unmatched';
        return { status: 'clarification_required', clarification, options: scope.map(({ domain, plant }) =>
          ({ contextId: domain.id, contextName: domain.name, plant, plantName: catalog.plants.find(item => item.id === plant).name })) };
      }
      const [{ domain, plant }] = scope;
      if (agent && candidate?.kind === 'product') {
        return (await answerT9({ domain, plant, question: normalized, grants, candidate, candidateId })).body;
      }
      Object.assign(trace, { contextId: domain.id, plant, policyDecision: 'allowed' });
      const manifest = candidate ?? await pin(domain);
      trace.releasePinnedAt = new Date().toISOString();
      if (!manifest || manifest.domainId !== domain.id || !manifest.scope.plants.includes(plant)
        || manifest.state !== (candidate ? 'candidate' : 'effective')) reject('NO_ACTIVE_RELEASE');
      const { releaseId, contentSha256, effectiveAt } = manifest;
      Object.assign(trace, { releaseId, contentSha256, dataAsOf: manifest.scope.dataAsOf, snapshotId: manifest.scope.snapshotId });
      let result;
      try {
        const engine = manifest.kind === 'product' && t8?.enabled(domain.id) ? t8.execute : execute;
        result = await engine(Object.freeze({ manifest, plant, question: normalized, requestId }));
        if (!resultMatchesManifest(result, manifest)) reject('TOOL_UNAVAILABLE');
      } catch {
        reject('TOOL_UNAVAILABLE');
      }
      trace.tools = result.evidence.map(({ toolId, revision }) => ({ toolId, revision }));
      trace.resolution = result.status;
      return { ...result, contextId: domain.id, plant, releaseId, contentSha256, effectiveAt,
        ...(candidate ? { candidateId } : {}), view: candidate ? 'preview' : 'published' };
    }
  });
  if (qualitySchedule) {
    server.on('listening', () => qualitySchedule.start());
    server.on('close', () => { qualitySchedule.stop(); });
  }
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createApp().listen(8080, '0.0.0.0');
}
