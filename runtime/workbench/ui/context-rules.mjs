// Business rules on the 质量 tab: the rules of one revision with their latest result, the form that writes them as
// draft operations, enabling and disabling, dry runs, running every active rule, rule inference and the run history.
import { contextPath } from './routes.mjs';
import { el, facts, link, panel, state as emptyState, timestamp } from './views.mjs';
import { actor, badge, button, code, confirmation, field, hash, hold, muted, table, textArea, textInput, withErrorCodes } from './parts.mjs';
import { draftWriter, refocus, steady } from './context-draft.mjs';
import { semanticAccess } from './semantic.mjs';
import { originBadge } from './context-model.mjs';
import { bytesText } from './context-trial.mjs';
import { select, sourceOptions, tableName } from './context-ontology-import.mjs';

export const ruleKinds = { not_null: '非空', unique: '唯一', accepted_values: '允许取值', range: '数值区间', reference: '引用存在',
  custom_sql: '自定义 SQL' };
const severities = { error: ['错误', 'access-blocked'], warning: ['警告', 'access-warning'] };
const statuses = { active: ['启用', 'access-ready'], pending: ['待定', 'access-warning'], disabled: ['停用', 'access-static'] };
const outcomes = { passed: ['通过', 'access-ready'], violated: ['违规', 'access-blocked'], error: ['出错', 'access-warning'] };
const triggers = { manual: '手动运行', submit: '提交审核时', approval: '批准前', rerun: '门禁重新运行', schedule: '定时检查' };
const inferenceErrors = { MODEL_TIMEOUT: '模型响应超时', MODEL_UNAVAILABLE: '模型暂时不可用', RULE_INFERENCE_ABANDONED: '推断已中断' };
const skipReasons = { confirmed: '已由人工确认或修改，保留人工版本', deleted: '已被删除，不再加入', repeated: '与已有规则重复',
  limit: '规则数量已达上限', invalid: '与当前草稿的表、列或文档不符' };
const ruleId = /^[a-z][A-Za-z0-9]{0,63}$/;
const historyDepth = 5;
const labelled = (map, key) => map[key] ? badge(...map[key]) : badge(key);
const lines = value => [...new Set(value.split('\n').map(item => item.trim()).filter(Boolean))];
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const numeric = type => /^(tinyint|smallint|int|integer|bigint|decimal|numeric|double|float|real)\b/i.test(type ?? '');
const cellText = value => value === null || value === undefined ? '—' : String(value);

// The documents a rule comes from, by title and section.
function citations(rule, model) {
  return (rule.documents ?? []).map(({ document, section }) => {
    const found = model.documents?.find(item => item.id === document);
    const part = found?.sections?.find(item => item.id === section);
    return (found?.title ?? document) + (section ? ' §' + section + (part ? ' ' + part.title : '') : '');
  });
}

function checks(rule, model) {
  const source = model.sources.find(item => item.id === rule.source);
  const columns = (rule.columns ?? []).join('、');
  const params = rule.params ?? {};
  const reference = params.reference && model.sources.find(item => item.id === params.reference.source);
  return [source ? tableName(source) : rule.source, columns && '列 ' + columns,
    params.values && '取值 ' + params.values.map(String).join('、'),
    (params.min !== undefined || params.max !== undefined) && '区间 ' + (params.min ?? '−∞') + ' 至 ' + (params.max ?? '+∞'),
    params.reference && '引用 ' + (reference ? tableName(reference) : params.reference.source) + '（' + params.reference.columns.join('、') + '）']
    .filter(Boolean).join(' · ');
}

// One check result: from a run, a dry run or the history. Samples appear only when the server sent them.
export function resultView(result) {
  const rows = result.samples ?? [];
  const keys = result.keyColumns ?? [];
  return el('div', { class: 'trial-result', 'data-result': result.ruleId },
    el('p', {}, labelled(outcomes, result.outcome), ' ', result.outcome === 'error' ? code(result.errorCode)
      : '违规 ' + result.violations + ' 行', result.subset && muted('试运行只检查前 ' + result.subset.rows + (result.subset.of === 'table' ? ' 行数据。' : ' 条违规记录。'))),
    result.details?.length > 0 && el('ul', { class: 'source-list' }, result.details.map(item => el('li', {}, item.field + '：' + item.message))),
    facts([['扫描量', bytesText(result.bytesScanned)], ['Athena 执行 ID', code(result.queryExecutionId)]]),
    result.samplesHidden && muted('违规样例只对维度取值覆盖全部取值的编辑者、审核者和管理员显示，此处只显示数量。'),
    rows.length > 0 && keys.length > 0 && table(keys, rows.map(row => el('tr', {}, keys.map(key => el('td', {}, cellText(row[key])))))));
}

// The latest result of each rule from the newest runs. Older runs fill in rules the newest ones did not check.
async function latestResults(actions, runs) {
  const latest = new Map();
  for (const run of runs.slice(0, historyDepth)) {
    const { run: detail } = await actions.read('semantic/rules/runs/' + run.id);
    for (const result of detail.results) if (!latest.has(result.ruleId)) latest.set(result.ruleId, { ...result, run: detail });
  }
  return latest;
}

// --- Form ---

function checkboxes(name, options, chosen) {
  const items = options.map(([value, label]) => ({ value, input: el('input', { type: 'checkbox', name, value, checked: chosen.includes(value) }), label }));
  return { node: el('fieldset', { class: 'semantic-options' }, items.map(({ input, label }) => el('label', {}, input, label))),
    read: () => items.filter(({ input }) => input.checked).map(({ value }) => value) };
}

// submit(next, control) returns a message, or saves through control. The input stays until the save has succeeded.
function ruleForm(rule, model, { holdingWriter, submit, cancel }) {
  const creating = !rule;
  const current = rule ?? { kind: 'not_null', severity: 'error', status: 'active', source: model.sources[0]?.id };
  const sources = new Map(model.sources.map(source => [source.id, source]));
  const id = creating && textInput('id', '', { maxlength: 64, placeholder: '例如 quoteKeyUnique' });
  const label = textInput('label', current.label, { maxlength: 200 });
  const description = textArea('description', current.description, { rows: 2, maxlength: 4000 });
  const kind = select('kind', current.kind, Object.entries(ruleKinds), { onchange: () => draw() });
  const source = select('source', current.source ?? '', sourceOptions(model, '不指定'), { onchange: () => draw() });
  const severity = select('severity', current.severity, Object.entries(severities).map(([key, [text]]) => [key, text]));
  const status = select('status', current.status, Object.entries(statuses).map(([key, [text]]) => [key, text]));
  const sections = (model.documents ?? []).flatMap(document => document.sections?.length
    ? document.sections.map(section => [JSON.stringify({ document: document.id, section: section.id }), document.title + ' §' + section.id + ' ' + section.title])
    : [[JSON.stringify({ document: document.id }), document.title]]);
  const documents = checkboxes('documents', sections, (current.documents ?? []).map(item => JSON.stringify(item)));
  const area = el('div');
  let reader;

  // The inputs of the chosen kind. They start from the rule while its kind and table stay as they were.
  function draw() {
    const table = sources.get(source.value);
    const keep = kind.value === current.kind && source.value === (current.source ?? '');
    const columns = keep ? current.columns ?? [] : [];
    const params = keep ? current.params ?? {} : {};
    const options = (table?.columns ?? []).map(column => [column.name, column.name + ' · ' + column.type]);
    const typeOf = name => table?.columns.find(column => column.name === name)?.type;
    if (kind.value === 'not_null' || kind.value === 'unique') {
      const picked = checkboxes('columns', options, columns);
      area.replaceChildren(el('div', { class: 'semantic-field' }, el('span', {}, '检查的列'), picked.node));
      reader = () => ({ columns: picked.read() });
    } else if (kind.value === 'accepted_values' || kind.value === 'range') {
      const column = select('column', columns[0], [['', '选择列'], ...options]);
      const values = textArea('values', (params.values ?? []).map(String).join('\n'), { rows: 4 });
      const min = textInput('min', params.min === undefined ? '' : String(params.min), { inputmode: 'decimal' });
      const max = textInput('max', params.max === undefined ? '' : String(params.max), { inputmode: 'decimal' });
      area.replaceChildren(field('检查的列', column), kind.value === 'range'
        ? el('div', { class: 'source-fields' }, field('最小值（含，可留空）', min), field('最大值（含，可留空）', max))
        : field('允许的取值（每行一个）', values));
      reader = () => {
        if (!column.value) return '请选择检查的列。';
        if (kind.value === 'range') {
          const bound = input => input.value.trim() === '' ? undefined : Number(input.value.trim());
          const [low, high] = [bound(min), bound(max)];
          if ([low, high].some(value => value !== undefined && !Number.isFinite(value))) return '最小值和最大值须为数字。';
          if (low === undefined && high === undefined) return '请至少填写最小值或最大值。';
          return { columns: [column.value], params: { ...(low !== undefined ? { min: low } : {}), ...(high !== undefined ? { max: high } : {}) } };
        }
        const type = typeOf(column.value);
        const list = lines(values.value).map(value => numeric(type) ? Number(value) : /^boolean$/i.test(type ?? '') ? value === 'true' : value);
        if (!list.length) return '请填写允许的取值。';
        if (list.some(value => typeof value === 'number' && !Number.isFinite(value))) return '数值列的取值须为数字。';
        return { columns: [column.value], params: { values: list } };
      };
    } else if (kind.value === 'reference') {
      const target = select('referenceSource', params.reference?.source ?? '', sourceOptions(model, '选择被引用的表'), { onchange: () => refill() });
      const rows = el('div', { class: 'admin-rows' });
      const pairs = [];
      const targetOptions = () => [['', '被引用的列'], ...(sources.get(target.value)?.columns ?? []).map(column => [column.name, column.name + ' · ' + column.type])];
      const add = (from = '', to = '') => {
        const pair = { from: select('referenceFrom', from, [['', '本表的列'], ...options], { 'aria-label': '本表的列' }),
          to: select('referenceTo', to, targetOptions(), { 'aria-label': '被引用的列' }) };
        pair.node = el('div', { class: 'semantic-actions' }, pair.from, ' → ', pair.to,
          button('删除', () => { pairs.splice(pairs.indexOf(pair), 1); pair.node.remove(); }, 'remove-reference'));
        pairs.push(pair);
        rows.append(pair.node);
      };
      const refill = () => pairs.forEach(pair => pair.to.fill(targetOptions(), pair.to.value));
      (columns.length ? columns : ['']).forEach((name, index) => add(name, params.reference?.columns[index]));
      area.replaceChildren(field('被引用的表', target), el('div', { class: 'semantic-field' }, el('span', {}, '列对应'), rows,
        el('div', {}, button('添加列', () => add(), 'add-reference'))));
      reader = () => {
        const chosen = pairs.map(pair => [pair.from.value, pair.to.value]).filter(([from, to]) => from || to);
        if (!target.value) return '请选择被引用的表。';
        if (!chosen.length || chosen.some(([from, to]) => !from || !to)) return '请为每一行选择本表的列和被引用的列。';
        return { columns: chosen.map(([from]) => from), params: { reference: { source: target.value, columns: chosen.map(([, to]) => to) } } };
      };
    } else {
      const sql = textArea('sql', params.sql, { rows: 6, maxlength: 8000, spellcheck: 'false' });
      const keys = textInput('resultColumns', columns.join(', '), { placeholder: '例如 supplier_quote_id' });
      area.replaceChildren(muted('只写一条返回违规行的 SELECT，只能读取此 Context 的表，写作 "database"."table"。运行前会经过词法检查和 EXPLAIN 校验。'),
        field('SQL', sql), field('标识违规行的结果列（用逗号分隔，可留空）', keys));
      reader = () => {
        if (!sql.value.trim()) return '请填写 SQL。';
        const names = [...new Set(keys.value.split(/[\s,，、]+/).filter(Boolean))];
        return { columns: names, params: { sql: sql.value.trim() } };
      };
    }
  }
  draw();

  const feedback = el('p', { role: 'alert' });
  function read() {
    if (creating && !ruleId.test(id.value.trim())) return '规则标识须以小写字母开头，只含字母和数字，最多 64 个字符。';
    if (!label.value.trim()) return '请输入规则名称。';
    if (kind.value !== 'custom_sql' && !source.value) return '请选择数据表。';
    const checked = reader();
    if (typeof checked === 'string') return checked;
    if (!checked.columns.length && kind.value !== 'custom_sql') return '请选择检查的列。';
    return { ...(creating ? { id: id.value.trim() } : { id: rule.id }), label: label.value.trim(), description: description.value.trim() || undefined,
      kind: kind.value, source: source.value || undefined, columns: checked.columns.length ? checked.columns : undefined, params: checked.params,
      severity: severity.value, status: status.value,
      documents: documents.read().length ? documents.read().map(item => JSON.parse(item)) : undefined };
  }
  const saving = el('button', { type: 'submit', class: 'primary', 'data-action': 'save-rule' }, '保存到草稿');
  const cancelling = button('取消', cancel, 'cancel-rule');
  const control = holdingWriter(() => hold([saving, cancelling], saving));
  return el('form', { class: 'semantic-form', 'data-form': creating ? 'create-rule' : 'edit-rule', onsubmit: event => {
    event.preventDefault();
    const next = read();
    feedback.textContent = typeof next === 'string' ? next : submit(next, control) ?? '';
  } }, el('h3', {}, creating ? '新建规则' : '编辑规则 ' + rule.id),
  creating && field('规则标识', id), field('名称', label), field('说明', description),
  el('div', { class: 'source-fields' }, field('类型', kind), field('数据表', source)), area,
  el('div', { class: 'source-fields' }, field('严重程度', severity), field('状态', status)),
  sections.length > 0 && el('div', { class: 'semantic-field' }, el('span', {}, '来源章节'), documents.node),
  muted('保存后，规则标记为人工确认，写入草稿，随语义模型一起提交审核。后续扫描和规则推断都不会覆盖它。'), feedback, control.feedback,
  el('div', { class: 'semantic-actions' }, saving, cancelling));
}

// The operation that turns rule into next: the whole rule when it is new, else the fields that changed.
function ruleOperation(rule, next) {
  if (!rule) return { op: 'addRule', rule: Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)) };
  const fields = ['label', 'description', 'kind', 'source', 'columns', 'params', 'severity', 'status', 'documents'];
  const changes = Object.fromEntries(fields.filter(name => !same(rule[name], next[name])).map(name => [name, next[name] ?? null]));
  return Object.keys(changes).length ? { op: 'updateRule', id: rule.id, ...changes } : null;
}

// The rules after op, as the server writes them (semantic/rule-ops.mjs): a rule a person touched is theirs, and null
// clears a field. Every write carries the version it starts from, so both sides change the same rules.
function applyRule(rules, { op, id, rule, ...changes }) {
  if (op === 'addRule') return [...rules, { ...rule, origin: 'human' }];
  if (op === 'deleteRule') return rules.filter(item => item.id !== id);
  return rules.map(item => item.id !== id ? item
    : Object.fromEntries(Object.entries({ ...item, ...changes, origin: 'human' }).filter(([, value]) => value !== null)));
}

// --- Inference ---

// The latest inference: its progress, its result, and adopting a result that did not become the draft by itself.
function inferencePanel(data, access, actions, draft, pollMs) {
  let [job] = data.ruleInferences ?? [];
  const coded = withErrorCodes(actions);
  const note = el('div', { role: 'status', class: 'query-status release-notice' });
  const output = el('div', { 'aria-live': 'polite' });
  const share = el('input', { type: 'checkbox', name: 'shareSampleValues', checked: true });
  const start = button('推断规则', () => {
    note.textContent = '';
    return starting.edit('semantic/rules/infer', { shareSampleValues: share.checked }, { onSuccess({ inference }) {
      job = inference;
      watch();
    } });
  }, 'infer-rules');
  const starting = draftWriter(actions, draft, () => hold([start], start));
  const starter = el('div', { class: 'semantic-actions' }, el('label', {}, share, '向模型发送样例取值（机密和受限列除外）'), start);
  const adopt = button('采用此结果', () => {
    note.textContent = '';
    return adopting.edit('semantic/draft/adopt', { inference: job.id }, { follow: true, onSuccess({ inference }) {
      job = inference;
      draw();
      note.textContent = job.merged ? '已采用，' + job.merged + ' 条待定规则已合入规则列表，保存在草稿中。' : '已采用，没有需要合入的规则，草稿未变。';
    } });
  }, 'adopt-inference');
  const adopting = draftWriter(actions, draft, () => hold([adopt], adopt));

  function draw() {
    const running = job?.status === 'running';
    starter.hidden = running || !access.edit;
    if (!job) return output.replaceChildren();
    const adopted = job.adopted || (job.revision && job.revision === data.draft?.revision);
    return output.replaceChildren(...[
      running && el('p', { role: 'status' }, '正在根据表结构、样例统计和文档章节推断规则。完成后结果显示在此处，可以继续其他操作。'),
      facts([['状态', running ? '正在推断' : job.status === 'succeeded' ? adopted ? '已完成 · 已采用' : '已完成' : '未完成'],
        ['发起人', actor(job.startedBy)], ['开始时间', timestamp(job.startedAt)], ['完成时间', timestamp(job.finishedAt)],
        ['基于修订', hash(job.baseRevision)], ['结果修订', hash(job.revision)],
        ['结果', job.status === 'succeeded' && '新增或更新待定规则 ' + job.accepted + ' 条，丢弃 ' + job.dropped + ' 条' + (job.repaired ? '（已请模型修正一次）' : '') || null]]),
      job.status === 'failed' && el('p', { role: 'alert' }, (inferenceErrors[job.errorCode] ?? '推断未能完成') + ' ', code(job.errorCode)),
      job.droppedRules?.length > 0 && el('details', { class: 'expandable' }, el('summary', {}, '未通过校验而丢弃的规则（' + job.dropped + '）'),
        el('ul', { class: 'source-list' }, job.droppedRules.map(item => el('li', {}, code(item.id), ' ', item.reason)))),
      job.skipped?.length > 0 && el('details', { class: 'expandable' }, el('summary', {}, '采用时未合入的规则（' + job.skipped.length + '）'),
        el('ul', { class: 'source-list' }, job.skipped.map(item => el('li', {}, code(item.id), ' ', skipReasons[item.reason] ?? item.reason)))),
      job.status === 'succeeded' && job.revision && !adopted && access.edit && el('div', {},
        muted('推断期间草稿已有其他修改，结果未自动写入。采用后，新的待定规则会合入当前草稿，已有修改都会保留；你确认、修改或删除过的规则以你的为准。'), adopt, adopting.feedback)].filter(Boolean));
  }

  function watch() {
    draw();
    const { id } = job;
    let timer;
    actions.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    async function poll() {
      try {
        let state = await actions.read('semantic');
        if (actions.signal.aborted) return;
        if (state.ruleInferences?.find(item => item.id === id)?.status === 'running') {
          timer = setTimeout(poll, pollMs);
          return;
        }
        // The result may be the new draft. Following it waits for the edits made here.
        state = await draft.sync();
        if (actions.signal.aborted) return;
        job = state.ruleInferences?.find(item => item.id === id);
        steady(() => {
          draw();
          note.textContent = !job ? '规则推断已结束。' : job.status !== 'succeeded' ? '' : job.adopted ? '规则推断完成，结果已写入草稿，规则列表已更新。'
            : job.revision ? '规则推断完成，结果尚未采用。' : '规则推断完成，没有新的候选规则。';
        });
      } catch (error) {
        if (!actions.signal.aborted) output.replaceChildren(coded.error(error, poll));
      }
    }
    timer = setTimeout(poll, pollMs);
  }

  if (job?.status === 'running') watch();
  else draw();
  return panel('规则推断', muted('让模型根据表结构、样例统计和已登记文档的章节提出候选规则。每条候选都按规则定义校验，无效的会丢弃并列在结果中；'
    + '通过的以「待定」状态写入草稿，需人工启用后才会运行。'), starter, starting.feedback, note, output);
}

// --- Section ---

// Edits, runs and dry runs update this section in place: the rule they concern, the counts, and what depends on the
// draft. Only a version conflict offers to reload the page.
export async function rulesSection({ domain, actions, data, draft, pollMs = 3000 }) {
  const access = semanticAccess(domain);
  const pointer = () => {
    const revisions = [['已生效修订', data.approved], ['待审核修订', data.review], ['草稿', data.draft]];
    return (access.edit && data.draft ? revisions.toReversed() : revisions).find(([, item]) => item) ?? [];
  };
  let [label, current] = pointer();
  if (!current) {
    return [emptyState('尚无语义模型', '扫描数据源并保存草稿后，可以在此编写和运行业务规则。', link(contextPath(domain.id, 'model'), '前往语义模型', 'button'))];
  }
  let [{ model }, { runs }] = await Promise.all([actions.read('semantic/revisions/' + current.revision), actions.read('semantic/rules/runs')]);
  const latest = await latestResults(actions, runs);
  const coded = withErrorCodes(actions);
  const rows = new Map();
  const slot = el('div');
  const created = el('div');
  const intro = el('p', { class: 'muted' });
  const withdrawal = access.edit && data.review && el('p', { class: 'semantic-pending' }, '草稿正在审核。保存修改会撤回待审核的提交。');
  const list = el('div');
  const empty = muted('暂无业务规则。可以新建规则，或让模型根据文档推断候选规则。');
  const history = historyPanel(runs, id => model.rules?.find(rule => rule.id === id)?.label ?? id, actions);
  let acted;

  // Follows the draft after every edit, from here or another section. Rules that did not change keep their nodes.
  draft.watch(next => {
    model = next;
    [label, current] = pointer();
    if (withdrawal && data.withdrawn) withdrawal.textContent = '已撤回待审核的提交。修改完成后请重新提交审核。';
    const rules = model.rules ?? [];
    const ids = new Set(rules.map(({ id }) => id));
    for (const [id, row] of rows) {
      if (ids.has(id)) continue;
      rows.delete(id);
      row.node.remove();
    }
    for (const rule of rules) {
      if (rows.has(rule.id)) {
        rows.get(rule.id).update(rule);
        continue;
      }
      const row = ruleRow(rule);
      if (rule.origin === 'llm') row.say('由规则推断新增，启用后才会运行。');
      list.append(row.node);
    }
    drawIntro();
  });

  const holdingWriter = holding => draftWriter(actions, draft, holding);
  const apply = (control, op, onSuccess) => control.edit('semantic/ontology/ops', { ops: [op] }, { onSuccess, next() {
    // A rule deleted here leaves its row behind with the notice.
    if (op.op === 'deleteRule') rows.delete(op.id);
    const { rules = [], ...rest } = model;
    const changed = applyRule(rules, op);
    return changed.length ? { ...rest, rules: changed } : rest;
  } });

  // Runs and dry runs read the shown revision with the service identity. Nothing here changes the draft.
  async function check(path, output, start, done) {
    const release = hold([start], start, '运行中…');
    output.replaceChildren(el('p', { role: 'status' }, '正在 Athena 上检查…'));
    try {
      const result = await actions.write(path, { revision: current.revision });
      if (!actions.signal.aborted) output.replaceChildren(done(result));
    } catch (error) {
      if (!actions.signal.aborted) output.replaceChildren(coded.error(error));
    } finally {
      release();
    }
  }

  function ruleRow(rule) {
    const view = el('div');
    const revision = el('small', { class: 'muted' });
    const tools = el('div');
    const form = el('div');
    const outputs = el('div');
    const note = el('div', { role: 'status', class: 'query-status release-notice', tabindex: '-1' });
    let buttons = [];
    let toggle;
    let pressed;
    let sql;
    let last;
    const control = holdingWriter(() => hold(buttons, pressed));
    const node = el('div', { class: 'semantic-item', 'data-rule': rule.id }, view, tools, note, control.feedback, form, outputs);
    const row = { node, drawView, update, say };

    function say(text) {
      note.textContent = text;
    }

    function drawRevision() {
      const run = latest.get(rule.id)?.run;
      revision.replaceChildren(...(run && run.revision !== current.revision ? [' · 修订 ', hash(run.revision)] : []));
    }

    function drawView() {
      const result = latest.get(rule.id);
      sql = rule.kind === 'custom_sql' && el('details', { class: 'expandable', open: sql?.open }, el('summary', {}, '查看 SQL'),
        el('pre', { class: 'ontology-code' }, el('code', {}, rule.params?.sql ?? '')));
      last = result && el('details', { class: 'expandable', open: last?.open }, el('summary', {}, '最近一次结果'), resultView(result));
      drawRevision();
      view.replaceChildren(...[
        el('div', {}, el('strong', {}, rule.label), ' ', code(rule.id), ' ', badge(ruleKinds[rule.kind] ?? rule.kind), ' ',
          labelled(severities, rule.severity), ' ', labelled(statuses, rule.status), ' ', originBadge(rule.origin)),
        rule.description && el('p', {}, rule.description),
        facts([['检查', checks(rule, model)], ['来源', citations(rule, model).join('；') || (rule.origin === 'llm' ? '表结构与样例统计' : null)],
          ['最近结果', result ? el('span', {}, labelled(outcomes, result.outcome), ' ', result.outcome === 'violated' ? '违规 ' + result.violations + ' 行 · ' : '',
            timestamp(result.run.at), revision) : '尚未运行']]),
        sql, last].filter(Boolean));
    }

    // Takes the rule of the new draft. A dry run of another definition no longer describes it.
    function update(next) {
      const defined = item => ['kind', 'source', 'columns', 'params'].map(name => item[name] ?? null);
      const previous = rule;
      rule = next;
      if (same(previous, next)) return drawRevision();
      if (!same(defined(previous), defined(next))) drawOutput();
      drawView();
      return access.edit && drawTools();
    }

    function edit(op, message) {
      return event => {
        pressed = event.target;
        acted = row;
        say('');
        return apply(control, op, () => {
          say(message);
          if (acted === row) refocus(toggle);
        });
      };
    }

    function remove() {
      pressed = removal.area.querySelector('button');
      acted = row;
      say('');
      return apply(control, { op: 'deleteRule', id: rule.id }, () => {
        node.removeAttribute('data-rule');
        node.replaceChildren(note);
        say('已删除规则「' + rule.label + '」，保存在草稿中。');
        if (acted === row) refocus(note);
      });
    }

    function openForm() {
      const close = () => {
        form.replaceChildren();
        tools.hidden = false;
      };
      const base = rule;
      say('');
      control.clear();
      tools.hidden = true;
      form.replaceChildren(ruleForm(rule, model, { holdingWriter, cancel: () => {
        close();
        buttons[0].focus({ preventScroll: true });
      }, submit(next, saving) {
        const op = ruleOperation(base, next);
        if (!op) return '没有需要保存的修改。';
        acted = row;
        apply(saving, op, () => {
          close();
          say('修改已保存到草稿。');
          if (acted === row) refocus(buttons[0]);
        });
        return undefined;
      } }));
      form.querySelector('input')?.focus();
    }

    let output;
    function drawOutput() {
      output = el('div', { 'aria-live': 'polite' });
      outputs.replaceChildren(output);
    }

    let removal;
    function drawTools() {
      const [name, status, hook] = rule.status === 'active' ? ['停用', 'disabled', 'disable-rule'] : ['启用', 'active', 'enable-rule'];
      const set = value => ({ op: 'setRuleStatus', id: rule.id, status: value });
      toggle = button(name, edit(set(status), '已' + name + '，保存在草稿中。'), hook);
      const dry = button('试运行', () => check('semantic/rules/' + rule.id + '/dry-run', output, dry, resultView), 'dry-run-rule');
      removal = confirmation('删除规则「' + rule.label + '」？删除写入草稿，审核通过后生效。', '确认删除', 'confirm-delete-rule', remove);
      buttons = [button('编辑', openForm, 'edit-rule'), toggle,
        rule.status === 'pending' && button('确认为停用', edit(set('disabled'), '已确认为停用，保存在草稿中。'), 'confirm-rule-disabled'),
        dry, button('删除', () => removal.open(), 'delete-rule')].filter(Boolean);
      tools.replaceChildren(el('div', { class: 'semantic-actions' }, buttons), removal.area);
      buttons.push(removal.area.querySelector('button'));
    }

    drawOutput();
    drawView();
    if (access.edit) drawTools();
    rows.set(rule.id, row);
    return row;
  }

  function openCreate() {
    created.replaceChildren();
    slot.replaceChildren(ruleForm(null, model, { holdingWriter, cancel: () => slot.replaceChildren(), submit(next, saving) {
      const op = ruleOperation(null, next);
      apply(saving, op, () => {
        slot.replaceChildren();
        rows.get(next.id).say('已新建，保存在草稿中。');
        created.replaceChildren(el('p', { role: 'status', class: 'release-notice' }, '已新建规则「' + next.label + '」并保存到草稿，列在末尾。'));
        refocus(start);
      });
      return undefined;
    } }));
    slot.querySelector('input')?.focus();
  }

  function showRun(run) {
    for (const result of run.results) {
      latest.set(result.ruleId, { ...result, run });
      rows.get(result.ruleId)?.drawView();
    }
    history.add(run);
    return el('p', { class: 'release-notice' }, '已运行 ' + run.counts.rules + ' 条规则：通过 ' + run.counts.passed + '，违规 '
      + run.counts.violated + '，出错 ' + run.counts.error + '。');
  }

  const runOutput = el('div', { 'aria-live': 'polite' });
  let running = false;
  const start = access.edit && button('新建规则', openCreate, 'new-rule', 'primary');
  const runAll = access.edit && button('运行全部启用规则', async () => {
    running = true;
    await check('semantic/rules/run', runOutput, runAll, showRun);
    running = false;
    drawIntro();
  }, 'run-rules');

  function drawIntro() {
    const rules = model.rules ?? [];
    const count = status => rules.filter(rule => rule.status === status).length;
    const [active, pending] = [count('active'), count('pending')];
    intro.replaceChildren(label + ' ', hash(current.revision), '。共 ' + rules.length + ' 条规则，启用 ' + active + ' 条' + (pending ? '，待定 ' + pending + ' 条' : '')
      + (access.edit ? '。修改保存为草稿，与语义模型一起提交审核；运行和试运行以服务身份检查全量数据，受扫描上限约束。' : '。当前身份只能查看。'));
    empty.hidden = rules.length > 0;
    if (runAll) runAll.disabled = running || !active;
  }

  list.append(...(model.rules ?? []).map(rule => ruleRow(rule).node));
  drawIntro();
  return [panel('业务规则', intro, withdrawal, access.edit && el('div', { class: 'form-actions' }, start, runAll),
    slot, created, runOutput, list, empty),
  access.edit && inferencePanel(data, access, actions, draft, pollMs),
  history.node];
}

// add(run) puts a run that just ended on top and leaves the opened ones as they are.
function historyPanel(runs, name, actions) {
  const note = muted(runs.length ? '保留最近 50 次运行。' : '尚无运行记录。');
  const list = el('div', {}, runs.map(item));

  function item(run) {
    const body = el('div');
    let loaded = false;
    async function load() {
      if (loaded) return;
      loaded = true;
      body.replaceChildren(el('p', { role: 'status' }, '正在读取…'));
      try {
        const { run: detail } = await actions.read('semantic/rules/runs/' + run.id);
        if (actions.signal.aborted) return;
        body.replaceChildren(facts([['扫描量', bytesText(detail.bytesScanned)], ['完成时间', timestamp(detail.finishedAt)]]),
          ...detail.results.map(result => el('div', { class: 'semantic-item' }, el('div', {}, el('strong', {}, name(result.ruleId)), ' ',
            code(result.ruleId), ' ', labelled(severities, result.severity)), resultView(result))));
      } catch (error) {
        loaded = false;
        if (!actions.signal.aborted) body.replaceChildren(actions.error(error, load));
      }
    }
    return el('details', { class: 'expandable', 'data-run': run.id, ontoggle: load },
      el('summary', {}, timestamp(run.at), ' · ', triggers[run.trigger] ?? run.trigger, ' · ', actor(run.by) ?? '系统', ' · 修订 ', hash(run.revision),
        ' · 通过 ' + run.counts.passed + ' / 违规 ' + run.counts.violated + ' / 出错 ' + run.counts.error, ' ',
        run.counts.blocking ? badge('阻断 ' + run.counts.blocking, 'access-blocked') : badge('无阻断', 'access-ready')), body);
  }

  return { node: panel('运行记录', note, list), add(run) {
    note.textContent = '保留最近 50 次运行。';
    list.prepend(item(run));
  } };
}
