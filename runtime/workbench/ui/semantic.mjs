import { contextPath, semanticPath } from './routes.mjs';
import { el, facts, link, panel, state as emptyState, timestamp } from './views.mjs';
import { documentKinds } from './documents.mjs';

const root = 'semantic';
const draftBytes = 1024 * 1024;
const globPattern = /^[a-z0-9_*]{1,128}$/;
const origins = { scan: '扫描', llm: 'LLM · 待人工确认', human: '人工确认' };
const cardinalities = { 'one-to-one': '一对一', 'one-to-many': '一对多', 'many-to-one': '多对一', 'many-to-many': '多对多' };
const columnRoles = { identifier: '标识', dimension: '维度', measure: '度量', time: '时间', attribute: '属性' };
const sensitivities = { public: '公开', internal: '内部', confidential: '机密', restricted: '受限' };
const scanStatuses = { running: '扫描中', succeeded: '已完成', failed: '失败' };
const events = {
  'draft.scan': '扫描生成草稿', 'draft.edit': '编辑草稿', 'draft.adopt': '采用扫描结果', 'review.submitted': '提交审核',
  'review.withdrawn': '审核已撤回', 'review.approve': '批准', 'review.reject': '退回',
  'bootstrap.demo': '安装演示模型'
};
const skipReasons = {
  view: '视图', resource_link: '资源链接', federated: '联邦表', unsupported_type: '不支持的表类型',
  unsupported_shape: '列数量或列类型不受支持', unsupported_identifier: '列名不受支持', database_unavailable: '数据库不可用'
};
const scanErrors = {
  SCAN_EMPTY: '没有找到符合条件的表。请检查数据库和筛选条件。', SCAN_ABANDONED: '扫描超时未完成。请重新扫描。',
  CATALOG_UNAVAILABLE: 'Glue 目录暂时不可用。请稍后重新扫描。', CATALOG_TIMEOUT: '读取 Glue 目录超时。请缩小范围后重新扫描。',
  MODEL_UNAVAILABLE: '模型服务暂时不可用。可以关闭 LLM 归纳后重新扫描。'
};
const inductionKinds = { concepts: '概念', relationships: '关系', metrics: '指标', verifiedQueries: '已验证查询', columns: '列' };
const diffKinds = {
  domain: 'Context', scopes: '授权维度', sources: '数据表', concepts: '概念', relationships: '关系', metrics: '指标',
  verifiedQueries: '已验证查询', documents: '文档'
};
const conflicts = new Set(['REVISION_CONFLICT', 'OPERATION_CONFLICT', 'WORKFLOW_CONFLICT']);

const muted = value => el('p', { class: 'muted' }, value);
const code = value => value == null ? null : el('code', {}, String(value));
const hash = revision => revision ? el('code', { title: revision }, revision.slice(0, 12)) : null;
const actor = value => typeof value === 'string' ? value : value?.subject;
const sameActor = (author, identity) => actor(author) === identity.subject && (!author?.issuer || author.issuer === identity.issuer);
const joined = values => values?.length ? values.map(String).join('、') : null;
const field = (label, control) => el('label', {}, el('span', {}, label), control);
const button = (label, onclick, hook, klass = 'secondary') =>
  el('button', { type: 'button', class: klass, 'data-action': hook, onclick }, label);
const details = (title, ...nodes) => el('details', { class: 'expandable' }, el('summary', {}, title), ...nodes);
const invalid = code => Object.assign(new Error(code), { code });
const badge = origin => origins[origin] && el('span', { class: 'badge origin-' + origin }, origins[origin]);

export function semanticAccess(domain) {
  const has = role => domain.grants.some(grant => (grant.role === role || grant.role === 'admin') && grant.plants.length > 0);
  return { edit: has('editor'), review: has('reviewer') };
}

const sorted = value => Array.isArray(value) ? value.map(sorted)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

export function semanticDiff(next, base) {
  return Object.keys(diffKinds).map(kind => {
    const items = model => new Map((kind === 'domain' ? [model?.domain].filter(Boolean) : model?.[kind] ?? [])
      .map(item => [item.id, item]));
    const after = items(next);
    const before = items(base);
    const name = item => ({ id: item.id, label: item.label ?? item.name ?? item.question ?? item.title ?? item.table });
    return {
      kind,
      added: [...after.values()].filter(item => !before.has(item.id)).map(name),
      removed: [...before.values()].filter(item => !after.has(item.id)).map(name),
      changed: [...after.values()].filter(item => before.has(item.id) && !same(item, before.get(item.id))).map(item => {
        const old = before.get(item.id);
        return { ...name(item), fields: [...new Set([...Object.keys(old), ...Object.keys(item)])]
          .filter(key => !same(old[key], item[key])).sort() };
      })
    };
  });
}

function unconfirmed(model) {
  return [...(model.sources ?? []).flatMap(source => [source, ...(source.columns ?? [])]),
    ...['concepts', 'relationships', 'metrics', 'verifiedQueries'].flatMap(kind => model[kind] ?? [])]
    .filter(item => item.origin === 'llm').length;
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

function statusPanel(data) {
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
      ['LLM 归纳', scan.status === 'succeeded' && (induction ? [
        induction.model, '采纳 ' + (Object.entries(induction.accepted ?? {})
          .map(([kind, count]) => (inductionKinds[kind] ?? kind) + ' ' + count).join('、') || '0'),
        '丢弃 ' + induction.dropped, induction.repaired && '已修复一次'].filter(Boolean).join('；') : '未运行')]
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

function editForm(item, { labelled }, apply, cancel) {
  const label = labelled && el('input', { type: 'text', name: 'label', required: true, maxlength: 200 });
  const description = el('textarea', { name: 'description', rows: 3, maxlength: 4000 });
  const synonyms = el('textarea', { name: 'synonyms', rows: 3 });
  const feedback = el('p', { role: 'alert' });
  if (label) label.value = item.label;
  description.value = item.description ?? '';
  synonyms.value = (item.synonyms ?? []).join('\n');
  return el('form', { class: 'semantic-form', onsubmit: event => {
    event.preventDefault();
    const name = label?.value.trim();
    if (label && !name) {
      feedback.textContent = '请输入名称。';
      return;
    }
    const terms = [...new Set(synonyms.value.split('\n').map(value => value.trim()).filter(Boolean))];
    const values = { ...(label ? { label: name } : {}), description: description.value.trim() || undefined,
      synonyms: terms.length ? terms : undefined };
    apply(() => {
      for (const [key, value] of Object.entries(values)) {
        if (value === undefined) delete item[key];
        else item[key] = value;
      }
      item.origin = 'human';
    }, message => { feedback.textContent = message; });
  } }, label && field('名称', label), field('描述', description), field('同义词（每行一个）', synonyms),
  muted('应用后，此项标记为人工确认，后续扫描会保留其内容。'), feedback,
  el('div', { class: 'semantic-actions' }, el('button', { type: 'submit', class: 'secondary', 'data-action': 'apply-edit' }, '应用'),
    button('取消', cancel, 'cancel-edit')));
}

// Renders one model element and replaces only that element after an edit, so other open forms stay intact.
function element(item, editor, render, { fields, onChange } = {}) {
  const feedback = el('p', { role: 'alert' });
  let form;
  function draw() {
    const next = render(editor && el('div', { class: 'semantic-actions' },
      fields && button('编辑', open, 'edit-item'),
      item.origin !== 'human' && button('标记为已确认', () => apply(() => { item.origin = 'human'; },
        message => { feedback.textContent = message; }), 'confirm-item'), feedback), form);
    if (node) node.replaceWith(next);
    node = next;
  }
  function apply(change, fail) {
    const blocked = editor.change(change);
    if (blocked) {
      fail(blocked);
      return;
    }
    close();
    onChange?.();
  }
  function close() {
    editor.forms.delete(item);
    form = undefined;
    feedback.textContent = '';
    draw();
    node.querySelector('button')?.focus();
  }
  function open() {
    if (form) return;
    editor.forms.add(item);
    form = editForm(item, fields, apply, close);
    draw();
    form.querySelector('input, textarea').focus();
  }
  let node;
  draw();
  return node;
}

const table = (labels, bodies) => el('div', { class: 'semantic-scroll' }, el('table', { class: 'semantic-table' },
  el('thead', {}, el('tr', {}, labels.map(label => el('th', { scope: 'col' }, label)))), bodies));
const row = (cells, form) => el('tbody', {}, el('tr', {}, cells.map((cell, index) =>
  index ? el('td', {}, cell) : el('th', { scope: 'row' }, cell))),
form && el('tr', {}, el('td', { colspan: cells.length }, form)));
const mark = (item, tools) => [badge(item.origin), tools];

const tabs = {
  concepts: ['概念与关系', (model, editor) => {
    const sources = new Map(model.sources.map(source => [source.id, source]));
    const tableName = id => sources.has(id) ? sources.get(id).database + '.' + sources.get(id).table : id;
    const relationships = el('div');
    function drawRelationships() {
      const labels = new Map(model.concepts.map(concept => [concept.id, concept.label]));
      const end = id => el('strong', {}, labels.get(id) ?? id);
      relationships.replaceChildren(...(model.relationships?.length ? model.relationships.map(item => element(item, editor, tools =>
        el('div', { class: 'semantic-item' },
          el('div', {}, end(item.from), ' —' + item.label + '→ ', end(item.to),
            ' （' + (cardinalities[item.cardinality] ?? item.cardinality) + '，',
            code(item.join.map(pair => pair.from + ' = ' + pair.to).join('，')), '） ', badge(item.origin)),
          item.description && el('p', {}, item.description), tools))) : [muted('暂无关系。')]));
    }
    drawRelationships();
    return [el('h3', {}, '概念（' + model.concepts.length + '）'),
      table(['概念', '来源表', '主键', '同义词', '来源标记'], model.concepts.map(item => element(item, editor, (tools, form) => row([
        [el('strong', {}, item.label), ' ', code(item.id), item.description && el('p', {}, item.description),
          item.properties?.length > 0 && details('属性（' + item.properties.length + '）', el('ul', { class: 'source-list' },
            item.properties.map(property => el('li', {}, property.label, ' · ', code(property.column),
              property.description && el('p', {}, property.description)))))],
        code(tableName(item.source)), code(item.key.join('，')), joined(item.synonyms) ?? '无', mark(item, tools)
      ], form), { fields: { labelled: true }, onChange: drawRelationships }))),
      el('h3', {}, '关系（' + (model.relationships?.length ?? 0) + '）'), relationships];
  }],
  sources: ['数据表', (model, editor) => model.sources.map((source, index) => {
    const columns = el('div');
    let drawn = false;
    // Wide catalogs hold thousands of columns. Build each table when it is opened.
    function draw() {
      if (drawn) return;
      drawn = true;
      columns.append(table(['列', '类型', '角色', '样例值', '来源标记'], source.columns.map(item =>
        element(item, editor, (tools, form) => row([
          [code(item.name), item.description && el('p', {}, item.description),
            item.synonyms?.length > 0 && el('small', {}, '同义词 ' + joined(item.synonyms))],
          [code(item.type), item.partitionKey && el('small', {}, ' 分区列'), item.unit && el('small', {}, ' 单位 ' + item.unit)],
          [columnRoles[item.role] ?? '未标注', item.sensitivity &&
            el('div', {}, el('small', {}, '敏感级别 ' + (sensitivities[item.sensitivity] ?? item.sensitivity)))],
          joined(item.sampleValues) ?? '无', mark(item, tools)
        ], form), { fields: {} }))));
    }
    const node = el('details', { class: 'expandable', open: index === 0, ontoggle: () => { if (node.open) draw(); } },
      el('summary', {}, source.database + '.' + source.table + '（' + source.columns.length + ' 列）'),
      element(source, editor, tools => el('div', {}, badge(source.origin), source.description && el('p', {}, source.description),
        facts([['标识', code(source.id)], ['粒度', source.grain], ['授权维度', source.rowScopes &&
          Object.entries(source.rowScopes).map(([scope, column]) => scope + ' = ' + column).join('，')]]), tools)), columns);
    if (index === 0) draw();
    return node;
  })],
  metrics: ['指标', (model, editor) => model.metrics?.length ? model.metrics.map(item => element(item, editor, tools =>
    el('div', { class: 'semantic-item' }, el('div', {}, el('strong', {}, item.label), ' ', code(item.id), ' ', badge(item.origin)),
      item.description && el('p', {}, item.description),
      el('pre', { class: 'ontology-code' }, item.expression),
      facts([['来源表', code(item.source)], ['单位', item.unit], ['维度', joined(item.dimensions)],
        ['过滤条件', item.filters?.length ? item.filters.map(filter => el('div', {}, code(filter))) : null],
        ['同义词', joined(item.synonyms)]]), tools))) : muted('暂无指标。')],
  verifiedQueries: ['已验证查询', (model, editor) => model.verifiedQueries?.length ? model.verifiedQueries.map(item =>
    element(item, editor, tools => el('div', { class: 'semantic-item' },
      el('div', {}, el('strong', {}, item.question), ' ', badge(item.origin)), item.description && el('p', {}, item.description),
      el('pre', { class: 'ontology-code' }, el('code', {}, item.sql)),
      facts([['标识', code(item.id)], ['来源表', joined(item.sources)], ['指标', joined(item.metrics)]]), tools)))
    : muted('暂无已验证查询。')],
  documents: ['文档', model => model.documents?.length ? model.documents.map(item => el('div', { class: 'semantic-item' },
    el('strong', {}, item.title),
    facts([['标识', code(item.id)], ['类型', documentKinds[item.kind] ?? item.kind], ['版本', item.version], ['位置', code(item.uri)],
      ['关联概念', joined(item.concepts)]]),
    item.sections?.length > 0 && details('章节（' + item.sections.length + '）', el('ul', { class: 'source-list' },
      item.sections.map(section => el('li', {}, el('strong', {}, section.id + ' ' + section.title),
        section.summary && el('p', {}, section.summary))))))) : muted('暂无文档。')]
};

function modelTabs(model, editor) {
  const entries = Object.entries(tabs).map(([key, [label, render]]) => {
    const body = el('div', { role: 'tabpanel', id: 'semantic-panel-' + key, 'aria-labelledby': 'semantic-tab-' + key });
    const tab = el('button', { type: 'button', role: 'tab', id: 'semantic-tab-' + key, 'data-tab': key,
      'aria-controls': 'semantic-panel-' + key, onclick: () => select(key) }, label);
    return { key, tab, body, render, drawn: false };
  });
  function select(key) {
    for (const entry of entries) {
      const active = entry.key === key;
      entry.tab.setAttribute('aria-selected', String(active));
      entry.tab.setAttribute('tabindex', active ? '0' : '-1');
      entry.body.hidden = !active;
      if (active && !entry.drawn) {
        entry.drawn = true;
        // Edited JSON is previewed before the server validates it.
        try { entry.body.replaceChildren(...[entry.render(model, editor)].flat(Infinity).filter(Boolean)); }
        catch { entry.body.replaceChildren(el('p', { role: 'alert' }, '此部分的结构不完整，无法预览。保存时将显示校验结果。')); }
      }
    }
  }
  const bar = el('div', { role: 'tablist', class: 'semantic-tabs', 'aria-label': '语义模型内容', onkeydown: event => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const index = entries.findIndex(entry => entry.tab.getAttribute('aria-selected') === 'true');
    const next = entries[(index + step + entries.length) % entries.length];
    select(next.key);
    next.tab.focus();
  } }, entries.map(entry => entry.tab));
  select('concepts');
  return [bar, entries.map(entry => entry.body)];
}

function pendingNotice(model) {
  let count;
  try { count = unconfirmed(model); } catch { return null; }
  return count > 0 && el('p', { class: 'semantic-pending' }, 'LLM 生成的 ' + count + ' 项内容待人工确认。');
}

function draftEditor(domain, data, source, actions, page) {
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
    view.replaceChildren(...(model ? modelTabs(model, editor).flat() : [muted('尚无草稿。可以运行扫描，或粘贴完整的语义模型 JSON。')]));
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

function modelPanel(domain, data, access, actions, page, selected, loaded) {
  const editable = access.edit && !selected;
  const { model, error } = loaded ?? {};
  return panel('语义模型', revisionPicker(domain, data, selected),
    error ? actions.error(error, () => actions.refresh())
      : editable ? draftEditor(domain, data, model ?? null, actions, page)
        : model ? [model.domain.description && muted(model.domain.description), pendingNotice(model), modelTabs(model)]
          : muted('尚无草稿。请由编辑者运行扫描并保存草稿。'));
}

function submitPanel(data, access, actions, page) {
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

function diffView(diff) {
  const rows = diff.filter(({ added, removed, changed }) => added.length + removed.length + changed.length);
  const list = (label, items) => items.length > 0 && el('div', {}, el('strong', {}, label + '（' + items.length + '）'),
    el('ul', { class: 'source-list' }, items.map(item => el('li', {}, item.label && item.label + ' ', code(item.id),
      item.fields && el('small', { class: 'muted' }, ' 变更字段 ' + item.fields.join('、'))))));
  return rows.length ? rows.map(({ kind, added, removed, changed }) => el('section', { class: 'semantic-item', 'data-diff': kind },
    el('h3', {}, diffKinds[kind]), list('新增', added), list('移除', removed), list('变更', changed))) : muted('与已批准的修订内容一致。');
}

function reviewPanel(domain, identity, data, access, actions, page, pending, approved) {
  const { review } = data;
  if (!review) return null;
  const own = sameActor(review.submittedBy, identity);
  const error = pending.error ?? approved?.error;
  const reason = el('textarea', { name: 'reason', rows: 2, maxlength: 1000 });
  const control = writer(actions);
  const decide = (decision, notice) => () => {
    const blocked = page.unsaved();
    if (blocked) return control.warn(blocked);
    const text = reason.value.trim();
    return control.send('reviews', { revision: review.revision, decision, ...(text ? { reason: text } : {}) },
      { onSuccess: () => page.done(notice) });
  };
  return panel('审核待审修订',
    facts([['待审修订', hash(review.revision)], ['提交人', actor(review.submittedBy)], ['提交时间', timestamp(review.submittedAt)],
      ['比较基准', data.approved ? hash(data.approved.revision) : '尚无已批准的修订，全部内容计为新增']]),
    error ? actions.error(error, () => actions.refresh())
      : [pendingNotice(pending.model), diffView(semanticDiff(pending.model, approved?.model))],
    link(semanticPath(domain.id, review.revision), '查看待审核的完整模型'),
    access.review && own && muted('提交人不能审核自己的提交。请由另一名审核者评审。'),
    access.review && !own && !error && el('div', {}, el('div', { class: 'semantic-field' }, field('审核意见（可选）', reason)),
      el('div', { class: 'form-actions' }, control.status, el('div', { class: 'suggestions' },
        control.button('退回修改', decide('reject', '已退回修改。'), 'reject-model'),
        control.button('批准此修订', decide('approve', '语义模型已批准。'), 'approve-model', 'primary'))), control.feedback));
}

function historyPanel(domain, history) {
  return panel('操作历史', history.length ? el('ol', { class: 'source-list' }, history.map(item => el('li', {},
    el('strong', {}, events[item.event] ?? item.event), ' · ', link(semanticPath(domain.id, item.revision), hash(item.revision)),
    ' · ' + [actor(item.actor), timestamp(item.at)].filter(Boolean).join(' · '),
    item.reason && el('p', { class: 'sop-text' }, '意见：' + item.reason)))) : muted('暂无操作记录。'));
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

const notConnected = () => [emptyState('语义模型尚未接入', '请联系业务管理员确认此环境的语义模型配置。')];

// 语义模型 tab: scans, the draft and its editor, submission and review.
export async function modelTab(domain, identity, actions, requested, { pollMs = 3000 } = {}) {
  if (requested && !/^[a-f0-9]{64}$/.test(requested)) throw invalid('NOT_FOUND');
  const data = await semanticState(actions);
  if (!data) return notConnected();
  const access = semanticAccess(domain);
  const selected = requested || null;
  const models = new Map();
  // One revision often serves as the draft, the submission and a scan result.
  function load(revision) {
    if (!revision) return null;
    if (!models.has(revision)) models.set(revision, readModel(actions, revision));
    return models.get(revision);
  }
  const [shown, pending, approved] = await Promise.all([load(selected ?? data.draft?.revision),
    load(data.review?.revision), data.review ? load(data.approved?.revision) : null]);
  const page = {
    unsaved: () => null,
    done: notice => selected ? actions.open(semanticPath(domain.id), notice) : actions.refresh(notice)
  };
  const model = modelPanel(domain, data, access, actions, page, selected, shown);
  return [statusPanel(data), scanPanel(data, access, actions, page, pollMs), model,
    submitPanel(data, access, actions, page),
    reviewPanel(domain, identity, data, access, actions, page, pending, approved)].filter(Boolean);
}

// 本体 tab: concepts and relationships of the effective revision, or of the newest one while none is approved.
export async function ontologyTab(domain, actions) {
  const data = await semanticState(actions);
  if (!data) return notConnected();
  const [label, current] = [['已生效修订', data.approved], ['待审核修订', data.review], ['草稿', data.draft]]
    .find(([, item]) => item) ?? [];
  if (!current) {
    return [emptyState('尚无本体内容', '扫描数据源并保存草稿后，此处会列出概念与关系。',
      link(contextPath(domain.id, 'model'), '前往语义模型', 'button'))];
  }
  const { model, error } = await readModel(actions, current.revision);
  return [panel('概念与关系', el('p', { class: 'muted' }, label + ' ', hash(current.revision), '。此处只读，请在',
    link(contextPath(domain.id, 'model'), '语义模型'), '中修改。'),
  error ? actions.error(error, () => actions.refresh()) : tabs.concepts[1](model))];
}

// 发布 tab: where the draft, the submission and the effective revision stand, and what happened before.
export async function releasesTab(domain, actions) {
  const data = await semanticState(actions);
  if (!data) return notConnected();
  const current = [['草稿', data.draft], ['待审核修订', data.review], ['已生效修订', data.approved]].filter(([, item]) => item);
  return [statusPanel(data),
    current.length > 0 && panel('查看修订', el('div', { class: 'suggestions' }, current.map(([label, { revision }]) =>
      link(semanticPath(domain.id, revision), '查看' + label, 'secondary')),
    data.review && link(semanticPath(domain.id), '前往审核', 'secondary'))),
    historyPanel(domain, data.history)].filter(Boolean);
}
