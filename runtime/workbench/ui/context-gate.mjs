// The release gate of the revision under review: rules and required standard questions of exactly that revision, with
// each item that blocks or warns and a link to the 质量 tab. Editors run the checks again; reviewers only read them.
import { contextPath } from './routes.mjs';
import { el, facts, link, panel, timestamp } from './views.mjs';
import { actor, badge, button, code, muted } from './parts.mjs';

export const gateStatuses = { passed: ['门禁通过', 'access-ready'], failed: ['门禁未通过', 'access-blocked'],
  pending: ['门禁检查中', 'access-warning'] };
const partStatuses = { none: ['无需检查', 'access-static'], passed: ['通过', 'access-ready'], failed: ['有阻断', 'access-blocked'],
  running: ['运行中', 'access-warning'], missing: ['尚未运行', 'access-blocked'], stale: ['运行中断', 'access-blocked'],
  unavailable: ['无法运行', 'access-blocked'] };
const trackingStatuses = { running: '运行中', completed: '已完成', failed: '无法运行', skipped: '无需检查' };
const outcomes = { violated: '违规', error: '无法检查', failed: '未通过', unchecked: '未比较' };
const triggers = { submit: '提交时', approval: '批准时', rerun: '重新运行', manual: '手动运行', schedule: '定时检查' };
const sleep = (ms, signal) => new Promise(resolve => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

// The latest daily rule check of the approved revision, in one line.
export function scheduledText(run, approved) {
  if (!run) return null;
  const counts = run.counts.blocking ? '阻断 ' + run.counts.blocking + ' 条' : '无阻断';
  return counts + ' · 违规 ' + run.counts.violated + '，出错 ' + run.counts.error
    + (approved && run.revision !== approved.revision ? '（检查的是之前的生效修订）' : '');
}

// 质量 tab: the latest scheduled check, when the deployment runs them.
export function scheduleSection({ data }) {
  const run = data.scheduledCheck;
  if (!run) return null;
  return panel('定时检查', muted('每天以服务身份对生效修订运行全部启用规则，结果也在运行记录中。标准问题需要提问人的身份，不做定时运行。'),
    facts([['最近一次', [badge(...(run.counts.blocking ? ['有阻断', 'access-blocked'] : ['通过', 'access-ready'])), ' ', timestamp(run.at)]],
      ['结果', scheduledText(run, data.approved)], ['修订', code(run.revision.slice(0, 12))]]),
    run.counts.blocking > 0 && muted('请编辑者在下方的业务规则中查看违规详情，并修复数据或规则。'));
}

// What the semantic state records of the checks a submission started, in one line.
export function gateTrackingText(gate) {
  if (!gate) return null;
  return '规则 ' + (trackingStatuses[gate.rules?.status] ?? '—') + '，标准问题 ' + (trackingStatuses[gate.evaluations?.status] ?? '—');
}

function itemLine(item, domainId) {
  const what = item.kind === 'rule' ? ['规则 ', item.label ?? item.id, ' ', code(item.id)] : ['标准问题 ', item.question || item.id, ' ', code(item.id)];
  const why = [outcomes[item.outcome] ?? item.outcome, item.violations !== undefined && item.violations + ' 行',
    item.reason, item.errorCode].filter(Boolean).join(' · ');
  return el('li', { 'data-gate-item': item.kind + ':' + item.id }, what, ' · ', why, ' ', link(contextPath(domainId, 'quality'), '在质量页查看'));
}

function partFacts(label, part) {
  if (!part) return [];
  const counts = part.counts ? part.counts.rules !== undefined
    ? '通过 ' + part.counts.passed + '，违规 ' + part.counts.violated + '，出错 ' + part.counts.error
    : '通过 ' + part.counts.passed + '，未通过 ' + part.counts.failed + '，无法检查 ' + part.counts.error : null;
  return [[label, [badge(...(partStatuses[part.status] ?? [part.status])), ' ',
    part.status === 'none' ? '' : (part.blocks ? '阻断项 ' + part.required : '仅警告') + ' / 共 ' + part.checks,
    part.errorCode ? [' ', code(part.errorCode)] : '', counts ? ' · ' + counts : '',
    part.at ? [' · ', triggers[part.trigger] ?? part.trigger ?? '', ' ', timestamp(part.at)] : '']]];
}

// gate: the report of GET semantic/revisions/:revision/quality-gate.
export function gateView(domainId, gate) {
  return el('div', { 'data-gate': gate.status },
    el('p', {}, badge(...(gateStatuses[gate.status] ?? [gate.status])), ' ',
      gate.status === 'passed' ? '规则与必选标准问题均已在此修订上通过。' : gate.status === 'pending' ? '提交时启动的检查仍在运行。'
        : '批准前须解决下列阻断项。'),
    facts([...partFacts('业务规则', gate.rules), ...partFacts('标准问题', gate.evaluations),
      ['检查发起', gate.startedBy ? [actor(gate.startedBy), ' · ', timestamp(gate.startedAt)] : null]]),
    gate.blocking.length > 0 && el('div', {}, el('strong', {}, '阻断项（' + gate.blocking.length + '）'),
      el('ul', { class: 'source-list', 'data-gate-blocking': true }, gate.blocking.map(item => itemLine(item, domainId)))),
    gate.warnings.length > 0 && el('details', { class: 'expandable' }, el('summary', {}, '警告（' + gate.warnings.length + '，不阻断发布）'),
      el('ul', { class: 'source-list', 'data-gate-warnings': true }, gate.warnings.map(item => itemLine(item, domainId)))));
}

// options.pollMs: how often a pending gate is read again.
export async function gatePanel(domain, data, access, actions, { pollMs = 3000 } = {}) {
  const { review } = data;
  if (!review) return null;
  const path = 'semantic/revisions/' + review.revision + '/quality-gate';
  let gate;
  try {
    ({ gate } = await actions.read(path));
  } catch (error) {
    if (actions.signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
    return error.code === 'NOT_IMPLEMENTED' ? null : panel('发布门禁', actions.error(error, () => actions.refresh()));
  }
  const output = el('div', { 'aria-live': 'polite' }, gateView(domain.id, gate));

  async function follow(current) {
    while (current.status === 'pending' && !actions.signal.aborted) {
      await sleep(pollMs, actions.signal);
      if (actions.signal.aborted) return;
      try {
        current = (await actions.read(path)).gate;
      } catch (error) {
        if (!actions.signal.aborted) output.replaceChildren(actions.error(error));
        return;
      }
      output.replaceChildren(gateView(domain.id, current));
    }
  }
  if (gate.status === 'pending') follow(gate);

  // Runs nothing that changes the draft, so it needs no operation ID.
  const status = el('span', { role: 'status', class: 'query-status' });
  const feedback = el('div');
  const rerun = access.edit && button('重新运行门禁检查', async () => {
    rerun.disabled = true;
    status.textContent = '正在启动规则检查和标准问题…';
    feedback.replaceChildren();
    try {
      const result = await actions.write('semantic/quality-gate/run', { revision: review.revision });
      if (actions.signal.aborted) return;
      output.replaceChildren(gateView(domain.id, result.gate));
      await follow(result.gate);
    } catch (error) {
      if (!actions.signal.aborted) feedback.replaceChildren(actions.error(error));
    } finally {
      rerun.disabled = false;
      status.textContent = '';
    }
  }, 'rerun-gate');
  return panel('发布门禁', muted('批准前，此修订的启用规则须在全量数据上通过，必选标准问题须按提交人的身份回答正确。warning 级规则和非必选问题只记录，不阻断。'
    + (access.edit ? '修复规则、标准问题或数据后，可重新运行；修改草稿会撤回本次提交。' : '审核者不能跳过门禁，也不能重新运行；请联系编辑者修复。')),
  output, rerun && el('div', { class: 'form-actions' }, status, rerun), feedback);
}
