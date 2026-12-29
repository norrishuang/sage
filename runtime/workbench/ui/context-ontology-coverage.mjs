// 能力问题覆盖 in the 本体 tab: for each standard question without an expected result, what the revision's model binds
// it to and what is missing, checked by retrieval on the server without SQL. Editors can hand a gap to AI 建议.
import { contextPath } from './routes.mjs';
import { el, facts, link, panel } from './views.mjs';
import { badge, button, code, hash, muted } from './parts.mjs';

const statuses = { covered: ['已覆盖', 'access-ready'], partial: ['部分覆盖', 'access-warning'], uncovered: ['未覆盖', 'access-blocked'] };
const gapNames = { concept: '缺概念', relationship: '缺关系', dimension: '缺维度', metric: '缺指标' };
const questionLength = 300;
const quote = text => '“' + text + '”';
const listed = items => items.map(quote).join('、');
const clip = text => (text.length > questionLength ? text.slice(0, questionLength) + '…' : text);
const ends = gap => gap.concepts.map(item => item.label ?? item.id ?? item.source);

export function gapText(gap) {
  if (gap.kind === 'concept') {
    return gap.terms.length ? '问题中的 ' + listed(gap.terms) + ' 没有对应的概念、属性或同义词。' : '问题没有匹配到任何概念、属性、指标或文档章节。';
  }
  if (gap.kind === 'relationship') return listed(ends(gap)) + ' 之间没有关系路径，无法关联。';
  if (gap.kind === 'dimension') {
    return '指标 ' + quote(gap.metric.label) + ' 不能按 ' + quote(gap.label) + (gap.scope ? '（行级权限维度）' : '') + ' 分组或筛选。';
  }
  if (gap.kind === 'metric') return '问题要求汇总（' + quote(gap.signal) + '），但没有匹配的指标或已验证查询。';
  return gap.kind;
}

// The intent handed to AI 建议: the question, the gap and the kind of change that would close it.
export function gapIntent(question, gap) {
  const asked = '能力问题' + quote(clip(question)) + '：';
  if (gap.kind === 'concept') {
    return asked + (gap.terms.length ? listed(gap.terms) + ' 在本体中没有对应的概念或属性。请补充相应的概念、属性映射或同义词。'
      : '本体中没有任何元素与它相关。请判断需要补充哪些概念、属性或同义词。');
  }
  if (gap.kind === 'relationship') return asked + '需要关联 ' + listed(ends(gap)) + '，但它们之间没有关系。请补充它们之间的关系。';
  if (gap.kind === 'dimension') {
    return asked + '需要按 ' + quote(gap.label) + ' 查看指标 ' + quote(gap.metric.label) + '，但该指标不允许这个维度。'
      + '请补充让这个维度能关联到指标来源表的关系或属性映射。';
  }
  return asked + '需要汇总结果（' + quote(gap.signal) + '），但没有对应的指标或已验证查询。请补充定义该指标所需的概念、属性或同义词。';
}

function bindingFacts({ concepts, properties, metrics, verifiedQueries, sections }) {
  const names = items => (items.length ? items.join('、') : null);
  return facts([['概念', names(concepts.map(item => item.label))], ['属性', names(properties.map(item => item.label))],
    ['指标', names(metrics.map(item => item.label))], ['已验证查询', names(verifiedQueries.map(item => item.question))],
    ['文档章节', names(sections.map(item => [item.sectionId, item.sectionTitle].filter(Boolean).join(' ')))]]);
}

function questionItem(item, { domain, propose }) {
  const [label, tone] = statuses[item.status] ?? [item.status];
  return el('div', { class: 'semantic-item', 'data-coverage': item.evaluationId, 'data-status': item.status },
    el('div', {}, el('strong', {}, item.question), ' ', badge(label, tone), ' ',
      link(contextPath(domain.id, 'quality') + '#evaluation-' + encodeURIComponent(item.evaluationId), '在质量页查看')),
    el('p', { class: 'muted' }, '标识 ', code(item.evaluationId)),
    bindingFacts(item.bindings),
    item.gaps.length > 0 && el('ul', { class: 'source-list' }, item.gaps.map(gap => el('li', { 'data-gap': gap.kind },
      badge(gapNames[gap.kind] ?? gap.kind, 'access-warning'), ' ', gapText(gap), ' ',
      propose && button('交给 AI 建议', () => propose(gapIntent(item.question, gap)), 'suggest-gap')))));
}

const percent = rate => Math.round(rate * 1000) / 10 + '%';

// revision: the revision the tab shows, with its label. propose(intent) asks AI 建议; absent for people who cannot edit.
export async function coveragePanel({ domain, revision, label, actions, propose }) {
  const title = '能力问题覆盖';
  let report;
  try {
    report = await actions.read('semantic/revisions/' + revision + '/coverage');
  } catch (error) {
    // The rest of the tab stays usable.
    if (actions.signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
    return panel(title, actions.error(error));
  }
  const intro = muted('未填写预期结果的标准问题作为能力问题。按 search_context 的检索判断每题能否绑定到概念、指标、已验证查询或文档章节，不执行 SQL，也不调用模型。');
  const { counts } = report;
  if (!counts.questions) {
    return panel(title, intro, muted('暂无能力问题。在质量页的标准问题中添加不含预期结果的问题后，此处会显示覆盖情况。'),
      link(contextPath(domain.id, 'quality'), '前往质量页', 'button'));
  }
  return panel(title, intro,
    facts([['修订', [label, ' ', hash(revision)]],
      ['覆盖率', el('span', { 'data-rate': true }, percent(report.rate) + '（' + counts.covered + ' / ' + counts.questions + ' 题完全覆盖）')],
      ['部分覆盖', String(counts.partial)], ['未覆盖', String(counts.uncovered)]]),
    report.questions.map(item => questionItem(item, { domain, propose })),
    !propose && counts.covered < counts.questions && muted('编辑者可以把缺口交给 AI 建议生成本体修改。'));
}
