// Standard questions of a Context and their regression runs: the questions of the draft (or the effective revision),
// runs of all or one, the latest results, and questions generated from verified queries that wait for confirmation.
// evaluationsSection(context, actions) renders one panel, so it can sit in any Context tab.
import { el, facts, panel, timestamp } from './views.mjs';
import { actor, badge, button, code, field, hash, hold, joined, muted, table } from './parts.mjs';
import { draftWriter, refocus, sharedDraft } from './context-draft.mjs';

const statuses = { pending: ['待确认', 'access-warning'], active: ['启用', 'access-ready'], disabled: ['停用', 'access-static'] };
const outcomes = { passed: ['通过', 'access-ready'], failed: ['未通过', 'access-blocked'], error: ['无法检查', 'access-warning'],
  unchecked: ['未比较', 'access-static'] };
const compares = { exact: '精确', tolerance: '数值容差', unordered: '集合无序' };
export const reasons = {
  NOT_REFUSED: '预期应拒绝，但返回了结果', WRONG_REFUSAL: '被拒绝，但错误码与预期不同', REFUSED: '回答被拒绝', TRUNCATED: '结果被截断，无法完整比较',
  MISSING_COLUMN: '结果缺少列', AMBIGUOUS_COLUMN: '结果中有多个同名列', SHAPE: '结果不是单个值', ROW_COUNT: '行数与预期不同',
  VALUE_MISMATCH: '取值与预期不同', ROWS_UNMATCHED: '有预期行在结果中找不到'
};
const errorNames = { EVALUATION_TIMEOUT: '回答超时', FORBIDDEN: '运行人无权查询该维度取值', RATE_LIMITED: '请求过于频繁',
  ACCESS_UNAVAILABLE: '暂时无法取得数据权限', ACCESS_AMBIGUOUS: '无法确定数据权限', TOOL_UNAVAILABLE: 'Agent 暂时不可用',
  EVALUATION_ABANDONED: '运行中断' };
const cellText = value => value === null || value === undefined ? '—' : typeof value === 'object' ? JSON.stringify(value) : String(value);
const tone = ([label, klass]) => badge(label, klass);
const sleep = (ms, signal) => new Promise(resolve => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

export function expectedText(evaluation) {
  const { expected, compare, tolerance } = evaluation;
  if (!expected) return '无预期结果（不作为回归检查）';
  if (expected.kind === 'refusal') return '应拒绝' + (expected.errorCode ? '，错误码 ' + expected.errorCode : '');
  const mode = compares[compare ?? (expected.kind === 'value' ? 'exact' : 'unordered')];
  const bound = tolerance ? '（' + [tolerance.abs !== undefined && '绝对 ' + tolerance.abs, tolerance.rel !== undefined && '相对 ' + tolerance.rel]
    .filter(Boolean).join('，') + '）' : '';
  return expected.kind === 'value' ? (expected.column ? expected.column + ' = ' : '') + cellText(expected.value) + ' · ' + mode + bound
    : expected.rows.length + ' 行 × ' + expected.columns.length + ' 列 · ' + mode + bound;
}

function reasonText(result) {
  if (result.outcome === 'error') return errorNames[result.errorCode] ?? result.errorCode;
  if (!result.reason) return null;
  const extra = result.reason === 'ROW_COUNT' ? '：预期 ' + result.expectedRows + ' 行，实际 ' + result.actualRows + ' 行'
    : ['MISSING_COLUMN', 'AMBIGUOUS_COLUMN'].includes(result.reason) ? '：' + result.column
      : result.errorCode ? '：' + result.errorCode : result.reason === 'ROWS_UNMATCHED' ? '：' + result.unmatched + ' 行' : '';
  return (reasons[result.reason] ?? result.reason) + extra;
}

export function resultView(result) {
  const { observed, mismatch } = result;
  return el('div', { class: 'trial-result', 'data-result': result.evaluationId },
    el('div', {}, tone(outcomes[result.outcome] ?? [result.outcome]), ' ', reasonText(result)),
    facts([['耗时', typeof result.durationMs === 'number' ? (result.durationMs / 1000).toFixed(1) + ' 秒' : null],
      ['预期', mismatch && '第 ' + (mismatch.row + 1) + ' 行 ' + mismatch.column + ' = ' + cellText(mismatch.expected)],
      ['实际', mismatch && 'actual' in mismatch ? cellText(mismatch.actual) : null],
      ['Athena 执行 ID', code(observed?.queryExecutionId)]]),
    result.rowsHidden && muted('结果包含当前身份无权查看的维度取值，因此不显示数据行和回答。'),
    observed?.answer && el('p', {}, observed.answer),
    observed?.rows?.length > 0 && table(observed.columns.map(({ name }) => name), observed.rows.map(row =>
      el('tr', {}, observed.columns.map(({ name }) => el('td', {}, cellText(row[name])))))),
    observed?.sql && el('details', { class: 'expandable' }, el('summary', {}, '查看 SQL'),
      el('pre', { class: 'ontology-code' }, el('code', {}, observed.sql))));
}

function countsText(counts) {
  return counts.evaluations + ' 题：通过 ' + counts.passed + '，未通过 ' + counts.failed + '，无法检查 ' + counts.error
    + (counts.unchecked ? '，未比较 ' + counts.unchecked : '') + (counts.blocking ? ' · 阻断发布 ' + counts.blocking : '');
}

const runStatus = run => run.status === 'running' ? badge('运行中', 'access-warning')
  : run.status === 'failed' ? badge('失败 ' + (errorNames[run.errorCode] ?? run.errorCode ?? ''), 'access-blocked')
    : badge(run.counts.blocking ? '有阻断' : '完成', run.counts.blocking ? 'access-blocked' : 'access-ready');

function runSummary(run) {
  return [runStatus(run), ' ', timestamp(run.at), ' · ', hash(run.revision), ' · ', actor(run.by),
    run.status === 'completed' ? ' · ' + countsText(run.counts) : ''];
}

const silent = (actions, promise, fallback) => promise.catch(error => {
  if (actions.signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
  return fallback;
});

// options.pollMs: how often a running run is read again. options.data: the semantic state when the tab has read it, and
// options.draft: the draft it shares with the other sections (see context-draft.mjs).
export async function evaluationsSection(context, actions, { pollMs = 3000, data, draft } = {}) {
  const edit = context.member?.grants?.some(grant => ['editor', 'admin'].includes(grant.role)) === true;
  let state;
  try {
    state = data ?? await actions.read('semantic');
  } catch (error) {
    if (actions.signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
    return error.code === 'NOT_IMPLEMENTED' ? null : panel('标准问题', actions.error(error));
  }
  draft ??= sharedDraft(actions, state);
  const pointer = () => state.draft ? ['草稿', state.draft.revision] : state.approved ? ['生效修订', state.approved.revision] : null;
  if (!pointer()) return panel('标准问题', muted('尚无草稿或生效修订。'));
  let [label, revision] = pointer();
  let model;
  try {
    ({ model } = await actions.read('semantic/revisions/' + revision));
  } catch (error) {
    // A failure here leaves the rest of the tab in place.
    if (actions.signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
    return panel('标准问题', actions.error(error));
  }
  const { runs = [] } = await silent(actions, actions.read('semantic/evaluations/runs'), {});
  const latestRun = runs.find(run => run.status === 'completed');
  const latest = latestRun ? (await silent(actions, actions.read('semantic/evaluations/runs/' + latestRun.id), { run: null })).run : null;
  const latestOf = id => latest?.results?.find(result => result.evaluationId === id);
  const output = el('div', { 'aria-live': 'polite', 'data-run-output': true });
  // Runs and saves use the revision and the model shown here, so they follow every edit of the draft.
  const pointerText = el('span');
  const counts = el('span');
  const rows = new Map();
  const list = el('div');
  const empty = muted('暂无标准问题。可以在模型 JSON 的 evaluations 中编写，或从已验证查询生成。');
  let acted;
  draft.watch(next => {
    model = next;
    [label, revision] = pointer();
    drawList();
  });
  const status = el('span', { role: 'status', class: 'query-status' });

  async function follow(run) {
    let current = run;
    while (current.status === 'running' && !actions.signal.aborted) {
      output.replaceChildren(el('p', {}, runSummary(current)));
      await sleep(pollMs, actions.signal);
      if (actions.signal.aborted) return;
      current = (await actions.read('semantic/evaluations/runs/' + run.id)).run;
    }
    if (!actions.signal.aborted) output.replaceChildren(runDetail(current));
  }

  async function start(path, body, button) {
    button.disabled = true;
    status.textContent = '正在通过 Agent 提问…';
    try {
      const { run } = await actions.write(path, body);
      await follow(run);
    } catch (error) {
      if (!actions.signal.aborted) output.replaceChildren(actions.error(error));
    } finally {
      button.disabled = false;
      status.textContent = '';
    }
  }

  function questionRow(question) {
    const view = el('div');
    const tools = el('div', { class: 'semantic-actions' });
    const note = el('div', { role: 'status', class: 'query-status release-notice' });
    const origin = el('span');
    const result = latestOf(question.id);
    let runOne;
    let confirm;
    let drafted;
    const control = draftWriter(actions, draft, () => hold([runOne, confirm], confirm));
    const node = el('div', { class: 'semantic-item', id: 'evaluation-' + question.id, 'data-evaluation': question.id }, view, tools, note, control.feedback);
    const row = { node, update, say: text => { note.textContent = text; } };

    // Confirmation is an edit of the draft: the question becomes active and a person stands behind its expected result.
    function confirmExpected() {
      acted = row;
      row.say('');
      return control.edit('semantic/draft', {}, { method: 'PUT',
        input: () => ({ model: { ...model, evaluations: model.evaluations.map(item => item.id === question.id
          ? { ...item, status: 'active', origin: 'human' } : item) } }),
        next: (_, body) => body.model,
        onSuccess: () => {
          node.removeAttribute('data-new');
          row.say('已确认，将在后续运行中检查。');
          if (acted === row) refocus(runOne);
        } });
    }

    function drawOrigin() {
      origin.textContent = result && latest.revision === revision ? '' : '（其他修订）';
    }

    function draw() {
      const open = view.querySelector('details')?.open;
      drafted = Boolean(state.draft);
      view.replaceChildren(...[
        el('div', {}, el('strong', {}, question.question), ' ', tone(statuses[question.status] ?? [question.status]),
          question.required && [' ', badge('阻断发布', 'access-blocked')]),
        facts([['标识', code(question.id)], ['预期结果', expectedText(question)], ['维度取值', joined(question.scopeValues)],
          ['来自已验证查询', code(question.verifiedQuery)]]),
        question.status === 'pending' && muted('预期结果取自生成时的查询结果，请核对后确认。'),
        result && el('details', { class: 'expandable', open }, el('summary', {}, '最近一次结果', origin), resultView(result))].filter(Boolean));
      if (!edit) return;
      runOne = button('运行此题', () => start('semantic/evaluations/' + question.id + '/run', { revision }, runOne), 'run-evaluation');
      confirm = question.status === 'pending' && drafted && button('确认预期结果', confirmExpected, 'confirm-evaluation');
      tools.replaceChildren(...[runOne, confirm].filter(Boolean));
    }

    function update(next) {
      drawOrigin();
      if (JSON.stringify(question) === JSON.stringify(next) && drafted === Boolean(state.draft)) return;
      question = next;
      draw();
    }

    drawOrigin();
    draw();
    rows.set(question.id, row);
    return row;
  }

  // Rows stay the same nodes while their question exists, so what a person opened stays open.
  function drawList() {
    const questions = model.evaluations ?? [];
    const count = value => questions.filter(item => item.status === value).length;
    pointerText.replaceChildren(label, ' ', hash(revision));
    counts.textContent = questions.length + (questions.length ? '（启用 ' + count('active') + '，待确认 ' + count('pending') + '）' : '');
    const ids = new Set(questions.map(({ id }) => id));
    for (const [id, row] of rows) {
      if (ids.has(id)) continue;
      rows.delete(id);
      row.node.remove();
    }
    for (const question of questions) {
      if (rows.has(question.id)) rows.get(question.id).update(question);
      else list.append(questionRow(question).node);
    }
    empty.hidden = questions.length > 0;
    running.hidden = !edit || !questions.length;
  }

  const runAll = edit && button('运行全部', () => start('semantic/evaluations/run', { revision }, runAll), 'run-evaluations', 'primary');
  const running = el('div', { class: 'form-actions' }, status, runAll);
  const generate = button('生成标准问题', () => {
    acted = generate;
    return generating.edit('semantic/evaluations/generate', { verifiedQuery: picker.value }, {
      next: ({ evaluation }) => ({ ...model, evaluations: [...model.evaluations ?? [], evaluation] }),
      onSuccess: ({ evaluation }) => {
        const row = rows.get(evaluation.id);
        rows.forEach(item => item.node.removeAttribute('data-new'));
        row.node.setAttribute('data-new', '');
        row.say('已生成，保存在草稿中。请核对预期结果后确认。');
        // After the page has settled around the new question.
        queueMicrotask(() => row.node.scrollIntoView({ block: 'nearest' }));
        if (acted === generate) refocus(generate);
      } });
  }, 'generate-evaluation');
  const generating = draftWriter(actions, draft, () => hold([generate], generate, '生成中…'));
  const queries = model.verifiedQueries ?? [];
  const picker = el('select', { name: 'verified-query' }, queries.map(query => el('option', { value: query.id }, query.question)));
  picker.value = queries[0]?.id ?? '';
  const generator = edit && queries.length > 0 && el('details', { class: 'expandable' }, el('summary', {}, '从已验证查询生成'),
    muted('按当前身份执行所选查询，以返回结果作为预期结果，新问题保存到草稿并标记为待确认。预期结果随语义模型保存，可读取模型的人都能看到。'),
    field('已验证查询', picker),
    el('div', { class: 'form-actions' }, generate),
    generating.feedback);

  const history = runs.slice(0, 10).map(run => {
    const body = el('div');
    const node = el('details', { class: 'expandable', 'data-run': run.id, ontoggle: async () => {
      if (!node.open || body.childNodes?.length) return;
      try {
        body.replaceChildren(runDetail((await actions.read('semantic/evaluations/runs/' + run.id)).run));
      } catch (error) {
        if (!actions.signal.aborted) body.replaceChildren(actions.error(error));
      }
    } }, el('summary', {}, runSummary(run)), body);
    return node;
  });

  drawList();
  return panel('标准问题', muted('按与 Playground 相同的链路以运行人的身份提问，只比较返回的行与数值。启用且有预期结果的问题参与“运行全部”。'),
    facts([['修订', pointerText], ['问题数', counts]]), list, empty, generator, running, output,
    history.length > 0 && el('details', { class: 'expandable' }, el('summary', {}, '运行记录'), history));
}

function runDetail(run) {
  return el('div', { 'data-run-detail': run.id }, el('p', {}, runSummary(run)),
    (run.results ?? []).map(result => el('details', { class: 'expandable' }, el('summary', {}, result.question, ' ',
      tone(outcomes[result.outcome] ?? [result.outcome])), resultView(result))));
}
