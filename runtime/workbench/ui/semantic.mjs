import { contextPath, semanticPath } from './routes.mjs';
import { el, facts, link, panel, state as emptyState, timestamp } from './views.mjs';
import { details, modelTabs, unconfirmed } from './context-model.mjs';
import { readTrials, sqlTrial } from './context-trial.mjs';
import { gateTrackingText } from './context-gate.mjs';

const root = 'semantic';
const draftBytes = 1024 * 1024;
const globPattern = /^[a-z0-9_*]{1,128}$/;
const scanStatuses = { running: '扫描中', succeeded: '已完成', failed: '失败' };
const skipReasons = {
  view: '视图', resource_link: '资源链接', federated: '联邦表', unsupported_type: '不支持的表类型',
  unsupported_shape: '列数量或列类型不受支持', unsupported_identifier: '列名不受支持', database_unavailable: '数据库不可用'
};
const scanErrors = {
  SCAN_EMPTY: '没有找到符合条件的表。请检查数据库和筛选条件。', SCAN_ABANDONED: '扫描超时未完成。请重新扫描。',
  CATALOG_UNAVAILABLE: 'Glue 目录暂时不可用。请稍后重新扫描。', CATALOG_TIMEOUT: '读取 Glue 目录超时。请缩小范围后重新扫描。',
  MODEL_UNAVAILABLE: '模型服务暂时不可用。可以关闭 LLM 归纳后重新扫描。',
  MODEL_TIMEOUT: '模型响应超时。可以缩小扫描范围或关闭 LLM 归纳后重新扫描。'
};
const inductionKinds = { concepts: '概念', relationships: '关系', metrics: '指标', verifiedQueries: '已验证查询', columns: '列' };
const conflicts = new Set(['REVISION_CONFLICT', 'OPERATION_CONFLICT', 'WORKFLOW_CONFLICT']);

const muted = value => el('p', { class: 'muted' }, value);
const code = value => value == null ? null : el('code', {}, String(value));
const hash = revision => revision ? el('code', { title: revision }, revision.slice(0, 12)) : null;
const actor = value => typeof value === 'string' ? value : value?.subject;
const joined = values => values?.length ? values.map(String).join('、') : null;
const field = (label, control) => el('label', {}, el('span', {}, label), control);
const button = (label, onclick, hook, klass = 'secondary') =>
  el('button', { type: 'button', class: klass, 'data-action': hook, onclick }, label);
const invalid = code => Object.assign(new Error(code), { code });

export function semanticAccess(domain) {
  const has = role => domain.grants.some(grant => (grant.role === role || grant.role === 'admin'));
  return { edit: has('editor'), review: has('reviewer') };
}

// Each writer keeps one operation ID for as long as the same input is retried.
function writer(actions) {
  const status = el('div', { role: 'status', class: 'query-status' });
  const feedback = el('div');
  const buttons = [];
  let busy = false;
  let lastInput;
  let body;

  function warn(message) {
    feedback.replaceChildren(el('div', { role: 'alert', class: 'problem' }, el('p', {}, message)));
  }

  async function send(path, input, { method = 'POST', onSuccess, conflict, limit } = {}) {
    if (busy || actions.signal.aborted) return;
    const serialized = JSON.stringify([path, input]);
    if (serialized !== lastInput) {
      lastInput = serialized;
      body = { operationId: crypto.randomUUID(), ...input };
    }
    if (limit && new TextEncoder().encode(JSON.stringify(body)).length > limit) {
      feedback.replaceChildren(actions.error(invalid('BODY_TOO_LARGE')));
      return;
    }
    busy = true;
    buttons.forEach(item => { item.disabled = true; });
    status.textContent = '正在处理…';
    feedback.replaceChildren();
    try {
      const result = await actions.write(root + '/' + path, body, method);
      lastInput = undefined;
      if (!actions.signal.aborted) onSuccess(result);
    } catch (error) {
      if (actions.signal.aborted) return;
      const retryable = !error.status || error.code === 'SCAN_BUSY' || (error.status >= 500 && error.status !== 501);
      const reload = conflicts.has(error.code);
      feedback.replaceChildren(...[
        actions.error(error, retryable ? () => send(path, input, { method, onSuccess, conflict, limit }) : undefined),
        ['SEMANTIC_MODEL_INVALID', 'SOURCE_ACCESS_REQUIRED', 'ACCESS_SYNC_FAILED'].includes(error.code) && Array.isArray(error.details) && el('ul', { class: 'source-list' },
          error.details.map(detail => el('li', {}, String(detail)))),
        reload && conflict && muted(conflict),
        (reload || error.code === 'SCAN_BUSY') && button('加载最新状态', () => actions.refresh(), 'reload-semantic')
      ].filter(Boolean));
    } finally {
      busy = false;
      buttons.forEach(item => { item.disabled = false; });
      status.textContent = '';
    }
  }

  return {
    warn, send, status, feedback,
    button(...args) {
      const node = button(...args);
      buttons.push(node);
      return node;
    }
  };
}

export function statusPanel(data) {
  const { draft, review, approved } = data;
  const revision = (item, by, at) => item
    ? [el('div', {}, hash(item.revision)), el('small', { class: 'muted' }, [actor(by), timestamp(at)].filter(Boolean).join(' · '))] : '无';
  return panel('模型状态', facts([
    ['已配置的数据库', joined(data.databases) ?? '无'], ['版本', String(data.version)],
    ['草稿', revision(draft, draft?.updatedBy, draft?.updatedAt)],
    ['待审核', revision(review, review?.submittedBy, review?.submittedAt)],
    ['已批准', revision(approved, approved?.approvedBy, approved?.approvedAt)],
    ['语义图谱', code(approved?.graphIri)]
  ]));
}

function elapsed(startedAt) {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 1000));
  return Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒';
}

function scanSummary(scan) {
  const { counts, skipped = [], profiled = [], induction } = scan;
  const failures = profiled.filter(item => item.errorCode);
  return el('div', {},
    facts([['状态', scanStatuses[scan.status] ?? scan.status], ['发起人', actor(scan.startedBy)],
      ['开始时间', timestamp(scan.startedAt)], ['完成时间', timestamp(scan.finishedAt)], ['数据库', joined(scan.databases)],
      ['结果修订', hash(scan.revision)],
      ['结果数量', counts && ['数据表 ' + counts.sources, '概念 ' + counts.concepts, '关系 ' + counts.relationships,
        '指标 ' + counts.metrics].join('，')],
      ['列画像', profiled.length > 0 && '已处理 ' + profiled.length + ' 张表，失败 ' + failures.length + ' 张'],
      ['LLM 归纳', scan.status === 'succeeded' && (induction?.errorCode
        ? induction.model + '；未完成（' + induction.errorCode + '），已保存扫描结果，可稍后重新扫描' : induction ? [
        induction.model, '采纳 ' + (Object.entries(induction.accepted ?? {})
          .map(([kind, count]) => (inductionKinds[kind] ?? kind) + ' ' + count).join('、') || '0'),
        '丢弃 ' + induction.dropped, induction.repaired && '已修复一次'].filter(Boolean).join('；') : '未运行')],
      ['规则推断', Boolean(induction?.rules) && (induction.rules.errorCode ? '未完成（' + induction.rules.errorCode + '）'
        : '待定规则 ' + induction.rules.accepted + '，丢弃 ' + induction.rules.dropped + '。可在「质量」页查看和启用')]
    ].filter(([, value]) => value !== false)),
    scan.status === 'failed' && el('p', { role: 'alert' }, scanErrors[scan.errorCode] ?? '扫描未能完成。', ' ', code(scan.errorCode)),
    scan.truncated && el('p', { class: 'semantic-pending' }, '表数量超过单次扫描上限，部分表未检查。请缩小范围后分次扫描。'),
    skipped.length > 0 && details('跳过的表（' + skipped.length + '）', el('ul', { class: 'source-list' }, skipped.map(item =>
      el('li', {}, code([item.database, item.table].filter(Boolean).join('.')), ' · ' + (skipReasons[item.reason] ?? item.reason))))),
    failures.length > 0 && details('画像失败的表（' + failures.length + '）', el('ul', { class: 'source-list' }, failures.map(item =>
      el('li', {}, code(item.sourceId), ' · ' + item.errorCode)))));
}

function scanPanel(data, access, actions, page, pollMs) {
  const control = writer(actions);
  const output = el('div', { class: 'semantic-scan' });
  const start = control.button('开始扫描', submit, 'start-scan', 'primary');
  const check = checked => el('input', { type: 'checkbox', checked });
  const databases = data.databases.map(name => ({ name, input: check(true) }));
  const include = el('input', { type: 'text', name: 'include', placeholder: '例如 fact_*, dim_*', spellcheck: 'false' });
  const exclude = el('input', { type: 'text', name: 'exclude', placeholder: '例如 *_tmp', spellcheck: 'false' });
  const profile = check(true);
  const induce = check(true);
  const share = check(true);

  function globs(input) {
    const values = input.value.trim().toLowerCase().split(/[\s,，]+/).filter(Boolean);
    return values.length <= 50 && values.every(value => globPattern.test(value)) ? values : null;
  }

  function submit() {
    const selected = databases.filter(item => item.input.checked).map(item => item.name);
    const included = globs(include);
    const excluded = globs(exclude);
    if (!selected.length) return control.warn('请至少选择一个数据库。');
    if (!included || !excluded) return control.warn('表名筛选只能包含小写字母、数字、下划线和 *，每项最多 50 个。');
    return control.send('scans', {
      databases: selected, ...(included.length ? { include: included } : {}), ...(excluded.length ? { exclude: excluded } : {}),
      profile: profile.checked, induce: induce.checked, shareSampleValues: share.checked
    }, { onSuccess: ({ scan }) => watch(scan) });
  }

  function adopt(scan) {
    if (!access.edit || scan.status !== 'succeeded' || !scan.revision || scan.adopted === true ||
        scan.revision === data.draft?.revision) return null;
    const adoption = writer(actions);
    return el('div', {}, muted('此结果未自动成为草稿。采用后将替换当前草稿，并撤回待审核的提交。'),
      adoption.button('采用此结果', () => {
        const blocked = page.unsaved();
        if (blocked) return adoption.warn(blocked);
        return adoption.send('draft/adopt', { expectedVersion: data.version, revision: scan.revision },
          { onSuccess: () => page.done('已采用扫描结果。') });
      }, 'adopt-scan'), adoption.status, adoption.feedback);
  }

  function finish(scan) {
    start.hidden = false;
    if (scan.adopted && !page.unsaved()) {
      page.done('扫描完成，结果已成为新草稿。');
      return;
    }
    output.replaceChildren(...[el('p', { role: 'status' }, scan.status === 'succeeded' ? '扫描完成。' : '扫描未完成。'),
      scanSummary(scan), adopt(scan),
      scan.adopted && muted('结果已成为新草稿。请先复制需要保留的未保存修改，再加载最新草稿。'),
      scan.adopted && button('放弃修改并加载最新草稿', () => page.done(), 'reload-semantic')].filter(Boolean));
  }

  function watch(scan) {
    if (scan.status !== 'running') return finish(scan);
    // The server rejects a second scan while one runs.
    start.hidden = true;
    const clock = el('span', {}, elapsed(scan.startedAt));
    const notice = el('div');
    output.replaceChildren(el('p', { role: 'status' }, '正在扫描。完成后将显示结果。'),
      el('p', { class: 'muted' }, '已用时 ', clock), scanSummary(scan), notice);
    const ticker = setInterval(() => { clock.textContent = elapsed(scan.startedAt); }, 1000);
    let timer;
    const stop = () => { clearInterval(ticker); clearTimeout(timer); };
    actions.signal.addEventListener('abort', stop, { once: true });
    if (actions.signal.aborted) return stop();

    async function poll() {
      notice.replaceChildren();
      try {
        const { scan: current } = await actions.read(root + '/scans/' + encodeURIComponent(scan.id));
        if (actions.signal.aborted) return;
        if (current.status === 'running') {
          next();
          return;
        }
        stop();
        actions.signal.removeEventListener('abort', stop);
        finish(current);
      } catch (error) {
        if (!actions.signal.aborted) notice.replaceChildren(actions.error(error, poll));
      }
    }
    function next() { timer = setTimeout(poll, pollMs); }
    next();
  }

  const [latest, ...earlier] = data.scans;
  if (latest?.status === 'running') watch(latest);
  else if (latest) output.append(...[scanSummary(latest), adopt(latest)].filter(Boolean));
  else output.append(muted('暂无扫描记录。'));

  return panel('目录扫描',
    !data.configured && muted('此 Context 尚未挂载可扫描的数据库。请联系 Context 管理员在「数据源」中挂载。'),
    access.edit && data.configured && el('form', { class: 'source-form', onsubmit: event => {
      event.preventDefault();
      if (!start.hidden && !start.disabled) submit();
    } },
    el('fieldset', { class: 'semantic-options' }, el('legend', {}, '数据库'),
      databases.map(({ name, input }) => el('label', {}, input, name))),
    el('div', { class: 'source-fields' }, field('仅包含的表（可选，支持 *）', include), field('排除的表（可选，支持 *）', exclude)),
    el('fieldset', { class: 'semantic-options' }, el('legend', {}, '扫描选项'),
      el('label', {}, profile, '列画像'), el('label', {}, induce, 'LLM 归纳'), el('label', {}, share, '向模型发送样例值')),
    muted('仅向模型发送元数据、统计信息和非敏感列的样例值。'),
    el('div', { class: 'form-actions' }, control.status, start), control.feedback),
    el('h3', {}, '最近一次扫描'), output,
    earlier.length > 0 && details('更早的扫描（' + earlier.length + '）', earlier.map(scan =>
      el('div', { class: 'semantic-item' }, scanSummary(scan), adopt(scan)))));
}

function pendingNotice(model) {
  let count;
  try { count = unconfirmed(model); } catch { return null; }
  return count > 0 && el('p', { class: 'semantic-pending' }, 'LLM 生成的 ' + count + ' 项内容待人工确认。');
}

function draftEditor(domain, data, source, actions, page, trials) {
  let model = structuredClone(source);
  let changed = false;
  let jsonChanged = false;
  const control = writer(actions);
  const notice = el('p', { role: 'status', class: 'muted' });
  const summary = el('div');
  const view = el('div');
  const json = el('textarea', { name: 'model', class: 'semantic-json', rows: 20, spellcheck: 'false', oninput: () => {
    jsonChanged = true;
    sync();
  } });
  const serialize = () => model ? JSON.stringify(model, null, 2) : '';
  json.value = serialize();
  const discard = button('放弃修改', () => page.done(), 'discard-draft');
  const editor = {
    forms: new Set(),
    change(update) {
      if (jsonChanged) return 'JSON 中有尚未预览的修改。请先选择「更新预览」。';
      update();
      changed = true;
      json.value = serialize();
      sync();
      return null;
    }
  };
  page.unsaved = () => changed || jsonChanged || editor.forms.size ? '当前草稿有未保存的修改。请先保存或放弃修改。' : null;

  function sync() {
    notice.textContent = changed || jsonChanged ? '有未保存的修改。' : '';
    discard.hidden = !changed && !jsonChanged;
    summary.replaceChildren(...[model && pendingNotice(model)].filter(Boolean));
  }

  // Returns false when the JSON cannot be used or an open form would be lost.
  function accept() {
    if (editor.forms.size) {
      control.warn('请先应用或取消正在编辑的内容。');
      return false;
    }
    if (!jsonChanged) return true;
    let next;
    try { next = JSON.parse(json.value); } catch (error) {
      control.warn('JSON 格式有误。' + error.message);
      return false;
    }
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      control.warn('语义模型必须是 JSON 对象。');
      return false;
    }
    model = next;
    changed = true;
    jsonChanged = false;
    control.feedback.replaceChildren();
    draw();
    return true;
  }

  function draw() {
    view.replaceChildren(...(model ? modelTabs(model, { editor, trials, actions }).flat() : [muted('尚无草稿。可以运行扫描，或粘贴完整的语义模型 JSON。')]));
    sync();
  }

  function save() {
    if (!accept()) return;
    if (!model) return control.warn('请输入语义模型 JSON。');
    if (model.domain?.id !== domain.id) return control.warn('domain.id 必须为 ' + domain.id + '。');
    return control.send('draft', { expectedVersion: data.version, model }, {
      method: 'PUT', limit: draftBytes, conflict: '加载最新状态会放弃未保存的修改。请先复制需要保留的 JSON。',
      onSuccess: () => {
        changed = false;
        page.done('草稿已保存。');
      }
    });
  }

  draw();
  return [summary, view,
    details('编辑模型 JSON', el('div', { class: 'semantic-field' }, field('完整语义模型', json)),
      button('更新预览', accept, 'preview-json')),
    notice, el('div', { class: 'form-actions' }, control.status, discard, control.button('保存草稿', save, 'save-draft', 'primary')),
    control.feedback];
}

function revisionPicker(domain, data, selected) {
  const options = [
    ['草稿', null, data.draft?.revision], ['待审核', data.review?.revision, data.review?.revision],
    ['已批准', data.approved?.revision, data.approved?.revision],
    ...data.scans.filter(scan => scan.status === 'succeeded' && scan.revision)
      .map(scan => ['扫描 ' + (timestamp(scan.startedAt) ?? ''), scan.revision, scan.revision])
  ];
  return el('nav', { class: 'filters', 'aria-label': '选择模型修订' }, options.filter(([label, , revision]) => revision || label === '草稿')
    .map(([label, target, revision]) => {
      const item = link(semanticPath(domain.id, target), [label, revision && ' · ' + revision.slice(0, 12)]);
      if (target === selected) item.setAttribute('aria-current', 'true');
      return item;
    }));
}

// Trials of the shown revision. Only editors run them; everyone who reads the model sees the latest results.
function modelTrials(data, access, page, revision, latest) {
  return { revision, latest, run: access.edit, unsaved: () => page.unsaved(),
    pointers: ['draft', 'review', 'approved'].filter(name => data[name]?.revision === revision) };
}

function modelPanel(domain, data, access, actions, page, selected, loaded, trials) {
  const editable = access.edit && !selected;
  const { model, error } = loaded ?? {};
  return panel('语义模型', muted('此处为物理层：数据表、指标与已验证查询。概念与关系在「本体」页。'), revisionPicker(domain, data, selected),
    error ? actions.error(error, () => actions.refresh())
      : editable ? draftEditor(domain, data, model ?? null, actions, page, trials)
        : model ? [model.domain.description && muted(model.domain.description), pendingNotice(model), modelTabs(model, { trials, actions })]
          : muted('尚无草稿。请由编辑者运行扫描并保存草稿。'),
    trials?.run && sqlTrial(trials, actions));
}

export function submitPanel(data, access, actions, page) {
  const { draft, review, approved, version } = data;
  if (!access.edit || !draft || review?.revision === draft.revision) return null;
  if (approved?.revision === draft.revision) return panel('提交审核', muted('当前草稿与已批准的修订一致。'));
  const control = writer(actions);
  return panel('提交审核', muted('提交后由另一名审核者评审。再次编辑草稿会撤回本次提交。'),
    el('div', { class: 'form-actions' }, control.status, control.button('提交草稿审核', () => {
      const blocked = page.unsaved();
      if (blocked) return control.warn(blocked);
      return control.send('draft/submit', { expectedVersion: version }, { onSuccess: () => page.done('草稿已提交审核。') });
    }, 'submit-draft', 'primary')), control.feedback);
}

const failed = (actions, error) => {
  if (actions.signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
  return { error };
};
const readModel = (actions, revision) =>
  actions.read(root + '/revisions/' + revision).catch(error => failed(actions, error));

// null when this deployment has no semantic backend for the Context.
export async function semanticState(actions) {
  try {
    return await actions.read(root);
  } catch (error) {
    if (error.code !== 'NOT_IMPLEMENTED') throw error;
    return null;
  }
}

export const notConnected = () => [emptyState('语义模型尚未接入', '请联系业务管理员确认此环境的语义模型配置。')];

// 语义模型 tab, the physical layer: scans, the draft and its editor, and submission. The review is on the 发布 tab.
export async function modelTab(domain, actions, requested, { pollMs = 3000 } = {}) {
  if (requested && !/^[a-f0-9]{64}$/.test(requested)) throw invalid('NOT_FOUND');
  const data = await semanticState(actions);
  if (!data) return notConnected();
  const access = semanticAccess(domain);
  const selected = requested || null;
  const revision = selected ?? data.draft?.revision;
  const [shown, latest] = revision ? await Promise.all([readModel(actions, revision), readTrials(actions)]) : [null, []];
  const page = {
    unsaved: () => null,
    done: notice => selected ? actions.open(semanticPath(domain.id), notice) : actions.refresh(notice)
  };
  const model = modelPanel(domain, data, access, actions, page, selected, shown,
    shown?.model && modelTrials(data, access, page, revision, latest));
  return [statusPanel(data), scanPanel(data, access, actions, page, pollMs), model,
    submitPanel(data, access, actions, page),
    data.review && panel('待审核', muted('草稿已提交，等待另一名审核者评审。'),
      data.review.gate && muted('发布门禁：' + gateTrackingText(data.review.gate) + '。结果和重新运行在发布页。'),
      link(contextPath(domain.id, 'releases'), '前往发布页审核', 'button'))].filter(Boolean);
}
