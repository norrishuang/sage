// 发布 tab: the revisions of a Context, what differs between two of them, the review of the pending one and the way back.
import { semanticPath } from './routes.mjs';
import { el, facts, link, panel, timestamp } from './views.mjs';
import { actor, badge, button, confirmation, field, hash, muted, table, textArea } from './parts.mjs';
import { writer } from './writer.mjs';
import { readTrials, trialsPanel } from './context-trial.mjs';
import { notConnected, semanticAccess, semanticState, statusPanel, submitPanel } from './semantic.mjs';
import { gatePanel, gateStatuses } from './context-gate.mjs';

export const semanticEvents = {
  'draft.scan': '扫描生成草稿', 'draft.edit': '编辑草稿', 'draft.import': '导入草稿', 'draft.adopt': '采用修订为草稿',
  'review.submitted': '提交审核', 'review.withdrawn': '审核已撤回', 'review.approve': '批准', 'review.reject': '退回',
  'review.failed': '批准未通过检查', 'bootstrap.demo': '安装演示模型', 'draft.rules': '规则推断生成草稿',
  'suggestion.created': '生成 AI 修改建议', 'suggestion.applied': '应用 AI 修改建议', 'suggestion.discarded': '丢弃 AI 修改建议'
};
const origins = { scan: '扫描', edit: '编辑', import: '导入', adopt: '采用', bootstrap: '演示模型', ops: '本体编辑', undo: '撤销',
  redo: '重做', rules: '规则推断' };
const currentStates = { approved: ['已生效', 'access-ready'], review: ['待审核', 'access-warning'], draft: ['草稿', 'access-static'] };
const decisions = { approve: ['已批准', 'access-ready'], reject: ['已退回', 'access-blocked'], withdrawn: ['已撤回', 'access-static'] };
const kinds = {
  context: 'Context', scopes: '行级权限维度', sources: '数据表', concepts: '概念', relationships: '关系', metrics: '指标',
  verifiedQueries: '已验证查询', documents: '文档', rules: '业务规则', evaluations: '标准问题'
};
const parts = { columns: '列', properties: '属性', sections: '章节' };
const conflict = '重新加载会放弃此处填写的内容。';

const byline = (person, at) => [actor(person), timestamp(at)].filter(Boolean).join(' · ');
const sameActor = (author, identity) => actor(author) === identity.subject && (!author?.issuer || author.issuer === identity.issuer);

export function verificationText(result) {
  if (!result) return null;
  if (result.status === 'skipped') return '未执行（未配置 Athena 校验）';
  return result.status === 'passed' ? '通过 · ' + result.queries + ' 条查询'
    : '未通过 · ' + result.queries + ' 条中 ' + result.errors.length + ' 条有误';
}

export function gateText(result) {
  if (!result) return null;
  return (gateStatuses[result.status]?.[0] ?? result.status) + (result.blocking?.length ? ' · 阻断 ' + result.blocking.length + ' 项' : '')
    + (result.warnings?.length ? ' · 警告 ' + result.warnings.length + ' 项' : '');
}

export function accessSyncText(result) {
  if (!result) return null;
  if (result.errorCode) return '未完成 · ' + result.errorCode;
  if (result.errors?.length) return '未完成 · ' + result.errors.length + ' 项失败';
  const counts = [['新建', result.created], ['更新', result.updated], ['删除', result.deleted], ['授予', result.granted],
    ['撤销', result.revoked]].filter(([, count]) => count).map(([label, count]) => label + ' ' + count);
  return '已同步 · ' + (counts.join('，') || '无变化');
}

const checkCell = (text, errors) => [text ?? '—', errors?.length > 0 && el('details', {}, el('summary', {}, '错误'),
  el('ul', { class: 'source-list' }, errors.map(error => el('li', {}, String(error)))))];

function changeList(label, items, detail) {
  return items.length > 0 && el('div', {}, el('strong', {}, label + '（' + items.length + '）'),
    el('ul', { class: 'source-list' }, items.map(item => el('li', {}, item.label && item.label + ' ', el('code', {}, item.id), detail?.(item)))));
}

function changedDetail({ fields, ...item }) {
  const inner = Object.keys(parts).filter(name => item[name]);
  return [fields.length > 0 && el('table', { class: 'semantic-table' }, el('thead', {}, el('tr', {},
    ['字段', '变更前', '变更后'].map(label => el('th', { scope: 'col' }, label)))), el('tbody', {}, fields.map(({ field: name, before, after, reordered }) =>
    el('tr', { 'data-field': name }, el('th', { scope: 'row' }, name), reordered ? el('td', { colspan: 2 }, '仅顺序变化')
      : [before, after].map(value => el('td', {}, value ?? '（无）')))))),
  ...inner.map(name => el('div', { 'data-part': name }, changes(item[name], parts[name])))];
}

const changes = ({ added, removed, changed }, prefix = '') => [changeList(prefix + '新增', added), changeList(prefix + '移除', removed),
  changeList(prefix + '变更', changed, changedDetail)];

function diffView(diff) {
  return diff.length ? diff.map(({ kind, ...item }) => el('section', { class: 'semantic-item', 'data-diff': kind },
    el('h3', {}, kinds[kind] ?? kind), changes(item))) : muted('两个修订的内容一致。');
}

// Compares any two revisions. It starts with the draft against the effective revision.
function comparePanel(revisions, data, actions) {
  const base = data.approved?.revision;
  const target = [data.draft?.revision, data.review?.revision].find(revision => revision && revision !== base);
  const first = target ?? base ?? revisions[0].revision;
  const previous = target ? base : revisions.find(item => item.revision !== first)?.revision;
  const label = item => [item.revision.slice(0, 12), item.current.map(name => currentStates[name][0]).join('、'), origins[item.source],
    timestamp(item.updatedAt)].filter(Boolean).join(' · ');
  const select = (name, value, extra) => {
    const node = el('select', { name, onchange: load }, extra, revisions.map(item => el('option', { value: item.revision }, label(item))));
    node.value = value ?? '';
    return node;
  };
  const from = select('from', previous, el('option', { value: '' }, '空（全部计为新增）'));
  const to = select('to', first);
  const output = el('div', { 'aria-live': 'polite' });
  let latest = 0;

  async function load() {
    const request = ++latest;
    output.replaceChildren(el('p', { role: 'status', class: 'muted' }, '正在比较修订…'));
    let content;
    try {
      const query = new URLSearchParams({ ...(from.value ? { from: from.value } : {}), to: to.value });
      content = [diffView((await actions.read('semantic/diff?' + query)).changes)];
    } catch (error) {
      content = [actions.error(error, load)];
    }
    if (request === latest && !actions.signal.aborted) output.replaceChildren(...content.flat());
  }

  const node = panel('修订对比', el('div', { class: 'source-fields' }, field('变更前', from), field('变更后', to)), output);
  return { node, ready: load(), show(before, after) {
    from.value = before ?? '';
    to.value = after;
    node.scrollIntoView?.({ block: 'start' });
    return load();
  } };
}

function reviewPanel(domain, identity, data, access, actions) {
  const { review, approved } = data;
  if (!review) return null;
  const own = sameActor(review.submittedBy, identity);
  const reason = textArea('reason', '', { rows: 2, maxlength: 1000 });
  const control = writer(actions);
  const decide = (decision, notice) => () => {
    const text = reason.value.trim();
    if (decision === 'reject' && !text) return control.warn('请填写退回理由，说明需要修改的内容。');
    return control.send('semantic/reviews', { revision: review.revision, decision, ...(text ? { reason: text } : {}) }, {
      conflict, pending: decision === 'approve' ? '正在检查发布门禁、校验查询并同步 Lake Formation 权限…' : undefined,
      onSuccess: () => actions.refresh(notice)
    });
  };
  return panel('审核待审修订', facts([['待审修订', hash(review.revision)], ['提交人', actor(review.submittedBy)],
    ['提交时间', timestamp(review.submittedAt)],
    ['比较基准', approved ? hash(approved.revision) : '尚无生效修订，全部内容计为新增']]),
  muted('批准前会先检查发布门禁（启用规则与必选标准问题须在此修订上通过），再用 Athena EXPLAIN 校验全部已验证查询，并同步 Lake Formation 权限。任何一项未完成时，修订不会生效。'),
  link(semanticPath(domain.id, review.revision), '查看待审核的完整模型'),
  access.review && own && muted('提交人不能审核自己的提交。请由另一名审核者评审。'),
  access.review && !own && el('div', {}, el('div', { class: 'semantic-field' }, field('审核意见（退回时必填）', reason)),
    el('div', { class: 'form-actions' }, control.status, el('div', { class: 'suggestions' },
      control.button('退回修改', decide('reject', '已退回修改。'), 'reject-model'),
      control.button('批准此修订', decide('approve', '修订已批准并生效。'), 'approve-model', 'primary'))), control.feedback));
}

function revisionRow(domain, data, access, actions, compare, item) {
  const { revision, current } = item;
  const short = revision.slice(0, 12);
  const base = data.approved?.revision;
  const control = writer(actions);
  const rollback = confirmation('修订 ' + short + ' 将替换当前草稿' + (data.review ? '，并撤回待审核的提交' : '')
    + '。生效修订保持不变，直到此修订再次通过审核。确认回退？', '确认回退', 'confirm-rollback', () =>
    control.send('semantic/draft/adopt', { expectedVersion: data.version, revision }, { conflict,
      onSuccess: () => actions.refresh('已把修订 ' + short + ' 采用为草稿。请提交审核，批准后生效。') }));
  return el('tr', { 'data-revision': revision },
    el('th', { scope: 'row' }, link(semanticPath(domain.id, revision), hash(revision)), ' ',
      current.map(name => badge(...currentStates[name]))),
    el('td', {}, origins[item.source] ?? '未知', el('div', {}, el('small', {}, byline(item.author, item.createdAt))),
      item.adoptedAt && el('div', {}, el('small', {}, '采用为草稿 ' + byline(item.adoptedBy, item.adoptedAt)))),
    el('td', {}, item.submittedAt ? byline(item.submittedBy, item.submittedAt) : '—'),
    el('td', {}, item.decision ? [badge(...decisions[item.decision]), el('div', {}, el('small', {}, byline(item.reviewedBy, item.reviewedAt)))]
      : current.includes('review') ? '等待审核' : '—', item.reason && el('p', {}, '意见：' + item.reason)),
    el('td', {}, checkCell(gateText(item.quality), item.quality?.blocking?.map(entry => entry.kind + ' ' + entry.id + '：' + entry.outcome))),
    el('td', {}, checkCell(verificationText(item.verification), item.verification?.errors)),
    el('td', {}, checkCell(accessSyncText(item.access), item.access?.errors)),
    el('td', {}, el('div', { class: 'semantic-actions' },
      base && base !== revision && button('与生效修订对比', () => compare.show(base, revision), 'compare-revision'),
      access.edit && !current.includes('draft') && control.button('回退到此修订', rollback.open, 'rollback-revision')),
    rollback.area, control.status, control.feedback));
}

function historyPanel(domain, history) {
  return el('details', { class: 'expandable' }, el('summary', {}, '操作历史（最近 ' + history.length + ' 条）'),
    el('ol', { class: 'source-list' }, history.map(item => el('li', {}, el('strong', {}, semanticEvents[item.event] ?? item.event), ' · ',
      item.revision && link(semanticPath(domain.id, item.revision), hash(item.revision)), ' · ' + byline(item.actor, item.at),
      item.reason && el('p', { class: 'sop-text' }, '意见：' + item.reason)))));
}

// options.pollMs: how often a pending release gate is read again.
export async function releasesTab(domain, identity, actions, { pollMs } = {}) {
  const data = await semanticState(actions);
  if (!data) return notConnected();
  const [{ revisions }, trials] = await Promise.all([actions.read('semantic/revisions'), readTrials(actions)]);
  if (!revisions.length) return [statusPanel(data), panel('修订', muted('尚无修订。扫描数据源或保存草稿后，此处会列出每个修订。'))];
  const access = semanticAccess(domain);
  const compare = comparePanel(revisions, data, actions);
  await compare.ready;
  const page = { unsaved: () => null, done: notice => actions.refresh(notice) };
  const gate = await gatePanel(domain, data, access, actions, pollMs === undefined ? {} : { pollMs });
  return [statusPanel(data), submitPanel(data, access, actions, page), gate, reviewPanel(domain, identity, data, access, actions),
    trialsPanel(trials, data), compare.node,
    panel('修订列表', table(['修订', '来源', '提交', '审核', '发布门禁', 'EXPLAIN 校验', 'Lake Formation 同步', '操作'],
      revisions.map(item => revisionRow(domain, data, access, actions, compare, item))),
    data.history.length > 0 && historyPanel(domain, data.history))].filter(Boolean);
}
