// 概览 tab: where a Context stands, its data sources and documents, how agents connect to it, and what happened lately.
import { contextPath } from './routes.mjs';
import { el, facts, link, panel, plantName, roleNames, state, timestamp } from './views.mjs';
import { actor, code, copyBlock, hash, joined, muted, table } from './parts.mjs';
import { accessBadge } from './context-sources.mjs';
import { accessSyncText, gateText, semanticEvents, verificationText } from './context-releases.mjs';
import { gatePanel, scheduledText } from './context-gate.mjs';
import { coverageMap, flowStrip } from './context-sheet.mjs';
import { semanticAccess } from './semantic.mjs';
import { catalogEvents } from './settings.mjs';

const scanStatuses = { running: '正在扫描', succeeded: '已完成', failed: '失败' };
const activityLimit = 10;

const byline = (person, at) => [actor(person), timestamp(at)].filter(Boolean).join(' · ');
const pointer = (item, person, at) => item && [el('div', {}, hash(item.revision)), el('small', { class: 'muted' }, byline(person, at))];

function releasePanel(id, { draft, review, approved, version, scheduledCheck }) {
  const pending = draft && ![approved?.revision, review?.revision].includes(draft.revision);
  const next = review ? ['有修订等待审核。', 'releases', '前往审核'] : pending ? ['草稿有未提交审核的内容。', 'releases', '查看变更并提交']
    : !draft && !approved ? ['尚无语义模型。', 'model', '前往扫描'] : null;
  return panel('修订状态', facts([
    ['生效修订', pointer(approved, approved?.approvedBy, approved?.approvedAt) ?? '尚未发布'],
    ['待审核', pointer(review, review?.submittedBy, review?.submittedAt) ?? '无'],
    ['草稿', draft ? pending ? pointer(draft, draft.updatedBy, draft.updatedAt) : '与' + (review ? '待审核' : '生效') + '修订一致' : '无'],
    ['草稿版本', String(version)],
    ['生效修订的门禁', gateText(approved?.quality)],
    ['EXPLAIN 校验', verificationText(approved?.verification)], ['Lake Formation 同步', accessSyncText(approved?.access)],
    ['定时检查', scheduledCheck && [scheduledText(scheduledCheck, approved), ' · ', timestamp(scheduledCheck.at), ' ',
      link(contextPath(id, 'quality'), '查看')]]]),
  // A blocked gate owns the primary action of the page, so going to review is then secondary.
  next && muted(next[0]), next && link(contextPath(id, next[1]), next[2],
    ['failed', 'pending'].includes(review?.gate?.status) ? 'secondary' : 'button'));
}

function sourcesPanel(id, record, semantic) {
  // The catalog has the state of the last check. Editors without it see the same state from the semantic configuration.
  const sources = record?.sources ?? semantic?.sources ?? [];
  const [scan] = semantic?.scans ?? [];
  // A static source has no recorded check: the deployment grants its access.
  return panel('数据源', sources.length ? table(['数据库', 'Lake Formation 权限', '最近检查'], sources.map(source => el('tr', { 'data-source': source.database },
    el('th', { scope: 'row' }, code(source.database)), el('td', {}, source.access ? accessBadge(source.access) : '由部署配置管理'),
    el('td', {}, timestamp(source.checkedAt) ?? '—')))) : muted('尚未挂载数据库。'),
  semantic && facts([['最近一次扫描', scan ? [scanStatuses[scan.status] ?? scan.status, scan.errorCode && [' ', code(scan.errorCode)]] : '尚未扫描'],
    ['扫描时间', scan && byline(scan.startedBy, scan.finishedAt ?? scan.startedAt)],
    ['扫描结果', scan?.counts && '数据表 ' + scan.counts.sources + '，概念 ' + scan.counts.concepts + '，关系 ' + scan.counts.relationships
      + '，指标 ' + scan.counts.metrics], ['跳过的表', scan?.skipped?.length > 0 ? String(scan.skipped.length) : null]]),
  // Grants and archiving sync on their own, so this can be newer than the sync of the approval.
  record?.accessSync && facts([['授权同步', accessSyncText(record.accessSync)], ['同步时间', timestamp(record.accessSync.syncedAt)]]),
  record && link(contextPath(id, 'sources'), '管理数据源'));
}

function documentsPanel(id, { documents, error }, actions) {
  if (error && ['NOT_FOUND', 'NOT_IMPLEMENTED'].includes(error.code)) return null;
  return panel('文档', error ? actions.error(error, () => actions.refresh())
    : facts([['文档数量', documents.length + ' 份'], ['最近更新', timestamp(newest(documents.map(item => item.updatedAt)))]]),
  link(contextPath(id, 'documents'), '查看文档'));
}

const newest = values => values.filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);

export function mcpExamples(id, { question, revision, database }) {
  const call = (name, args) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, null, 2);
  return [
    ['list_contexts', '列出当前身份可以查询的 Context。', call('list_contexts', {})],
    ['search_context', '取得与问题相关的表、指标和条款，以及生效修订。', call('search_context', { contextId: id, question })],
    ['execute_sql', '执行一条只读 SQL。请按 search_context 的返回替换表名，并为其中列出的行级权限列加上过滤条件。', call('execute_sql', {
      contextId: id, sql: 'SELECT COUNT(*) AS row_count FROM "' + (database ?? '<database>') + '"."<table>"', ...(revision ? { revision } : {}) })]
  ];
}

function mcpPanel(id, endpoint, values) {
  if (!endpoint) return panel('MCP 接入', muted('此部署尚未启用 MCP。'));
  return panel('MCP 接入', facts([['MCP 端点', code(endpoint)], ['contextId', code(id)]]), copyBlock(endpoint, 'copy-endpoint'),
    muted('使用企业身份的 Bearer 令牌连接。以下为 tools/call 请求示例。'),
    mcpExamples(id, values).map(([name, note, text]) => el('details', { class: 'expandable', 'data-example': name },
      el('summary', {}, name), muted(note), copyBlock(text, 'copy-example'))));
}

// Scans, edits and reviews, document updates, and for catalog administrators the changes of sources and grants.
function activityPanel(id, semantic, documents, history) {
  const items = [
    ...(semantic?.history ?? []).map(item => ({ ...item, label: semanticEvents[item.event] ?? item.event, detail: hash(item.revision) })),
    ...(semantic?.scans ?? []).map(scan => ({ label: '扫描' + (scan.status === 'running' ? '中' : scan.status === 'failed' ? '失败' : '完成'),
      detail: scan.errorCode && code(scan.errorCode), actor: scan.startedBy, at: scan.finishedAt ?? scan.startedAt })),
    ...(documents ?? []).map(item => ({ label: '更新文档', detail: item.title + ' · 修订 ' + item.revision, actor: item.updatedBy, at: item.updatedAt })),
    ...(history ?? []).filter(item => item.contextId === id)
      .map(item => ({ ...item, label: catalogEvents[item.event] ?? item.event, detail: item.database }))
  ].filter(item => item.at).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, activityLimit);
  return panel('最近活动', items.length ? el('ol', { class: 'source-list', 'data-activity': true }, items.map(item => el('li', {},
    el('strong', {}, item.label), item.detail && [' · ', item.detail], ' · ' + byline(item.actor, item.at)))) : muted('暂无活动记录。'));
}

async function readDocuments(actions) {
  try {
    return { documents: (await actions.read('documents')).documents ?? [] };
  } catch (error) {
    if (actions.signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
    return { error };
  }
}

// readable: the identity may read the model and documents. semantic resolves to the state, { error } or undefined.
// stats, when given, receives the counts of the shown revision for the title block.
export async function overviewTab({ id, member, record }, { catalog, capabilities, readable, semantic: loading, actions, stats }) {
  const [state_, documents] = await Promise.all([loading, readable ? readDocuments(actions) : null]);
  const semantic = state_?.error ? undefined : state_;
  const managed = Boolean(record);
  const grants = member?.grants.map(grant => (roleNames[grant.role] ?? grant.role)
    + (grant.plants.length ? '（' + grant.plants.map(plantName).join('、') + '）' : ''));
  const sheet = semantic && await readSheet(member, semantic, actions);
  const gate = semantic?.review && member && await gatePanel(member, semantic, semanticAccess(member), actions);
  const info = panel('基本信息', facts([['标识', code(id)], ['说明', record?.description || member?.description || '暂无说明'],
    ['别名', joined(record?.aliases)], ['我的角色', joined(grants)], ['创建人', actor(record?.createdBy)],
    ['创建时间', timestamp(record?.createdAt)]]));
  const main = [
    managed && !member && !record.archived && state('当前身份在此 Context 中没有角色',
      '可以挂载数据源和配置访问控制。要维护文档和语义模型，请先为自己授权。', link(contextPath(id, 'access'), '前往访问控制', 'button')),
    state_?.error && actions.error(state_.error, () => actions.refresh()),
    sheet && coverageMap(id, sheet),
    readable && !state_ && muted('此部署尚未接入语义模型。'),
    (managed || semantic) && sourcesPanel(id, record, semantic),
    documents && documentsPanel(id, documents, actions),
    (managed || semantic) && activityPanel(id, semantic, documents?.documents, catalog?.history),
    info,
    mcpPanel(id, capabilities?.mcpEndpoint, { question: member?.exampleQuestions?.[0] ?? '本月的关键指标是多少？',
      revision: semantic?.approved?.revision, database: (record?.sources ?? semantic?.sources)?.[0]?.database })
  ].filter(Boolean);
  if (stats && sheet) Object.assign(stats, { metrics: sheet.model.metrics?.length ?? 0, tables: sheet.model.sources.length,
    modelled: sheet.model.sources.filter(source => sheet.model.concepts?.some(concept => concept.source === source.id)).length });
  const side = [gate, semantic && releasePanel(id, semantic)].filter(Boolean);
  return [semantic && flowStrip(id, semantic),
    el('div', { class: 'sheet-layout' }, el('div', { class: 'sheet-main' }, main), side.length > 0 && el('aside', { class: 'sheet-side' }, side))].filter(Boolean);
}

// The revision the sheet shows: editors see their draft, everyone else what is under review or effective.
async function readSheet(member, semantic, actions) {
  const edit = member && semanticAccess(member).edit;
  const [label, current] = [...(edit ? [['草稿', semantic.draft]] : []), ['待审核修订', semantic.review], ['生效修订', semantic.approved]]
    .find(([, item]) => item) ?? [];
  if (!current) return null;
  const read = path => actions.read(path).catch(error => {
    if (actions.signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
    return null;
  });
  const [revision, coverage] = await Promise.all([read('semantic/revisions/' + current.revision),
    read('semantic/revisions/' + current.revision + '/coverage')]);
  return revision?.model ? { model: revision.model, coverage, revision: current.revision, label } : null;
}
