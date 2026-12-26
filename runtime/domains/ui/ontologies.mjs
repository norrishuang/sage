import { ontologyPath, pagePath } from './routes.mjs';
import { el, facts, heading, link, panel, plantName, state, timestamp } from './views.mjs';

const root = 'ontologies/workspaces';
const movable = ['draft', 'changes_requested', 'exported'];
const statuses = {
  draft: '草稿', pending_review: '待审核', changes_requested: '已退回', approved: '已批准', exported: '已导出'
};
const formats = { turtle: 'Turtle (.ttl)', owl: 'OWL / RDF/XML (.owl, .rdf)' };
const uploadBytes = 256 * 1024;

const text = value => el('p', { class: 'muted' }, value);
const code = value => value && el('code', {}, value);
const pre = value => el('pre', { class: 'ontology-code' }, value);
const actor = value => typeof value === 'string' ? value : value?.subject;
const sameActor = (author, identity) => author?.issuer === identity.issuer && actor(author) === identity.subject;
const field = (label, control) => el('label', {}, label, control);
const input = props => el('input', { type: 'text', ...props });
const details = (title, ...nodes) =>
  el('details', { class: 'expandable' }, el('summary', {}, title), ...nodes);
const option = (value, label) => el('option', { value }, label);
const unordered = (values, render) => el('ul', { class: 'ontology-list' }, values.map(value => el('li', {}, render(value))));

export async function ontologySection(domain, actions) {
  try {
    const { workspaces } = await actions.read(root);
    return panel(domain.name + ' · 本体工作区', workspaces.length
      ? el('ul', { class: 'records' }, workspaces.map(({ plant, project, status, revision }) =>
        el('li', {}, link(ontologyPath(domain.id, plant), el('span', {},
          el('strong', {}, plantName(plant)), el('small', {}, project + ' · 修订 ' + revision))),
        el('span', { class: 'badge' }, statuses[status] ?? status),
        link(ontologyPath(domain.id, plant, 'history'), '修订历史', 'ontology-history'))))
      : text('当前授权范围内没有已关联的 VocBench 项目。'));
  } catch (error) {
    if (actions.signal.aborted || ['NOT_FOUND', 'NOT_IMPLEMENTED'].includes(error.code)) return null;
    if (error.code === 'UNAUTHENTICATED') throw error;
    return panel(domain.name + ' · 本体工作区', actions.error(error, actions.refresh));
  }
}

function scopeFacts(workspace) {
  return facts([
    ['VocBench 项目', code(workspace.project)], ['工厂', plantName(workspace.plant)],
    ['修订', String(workspace.revision)], ['状态', statuses[workspace.status]],
    ['提交者', actor(workspace.author)]
  ]);
}

async function digestOf(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    byte => byte.toString(16).padStart(2, '0')).join('');
}

function operationJournal(scopeDigest) {
  const prefix = action => 'sage.t5.' + scopeDigest + '.' + action + '.';
  const memory = new Map();
  function storage(use) {
    try { return use(sessionStorage); } catch { /* Keep same-page retries available. */ }
  }
  return {
    has(action) {
      return [...memory.keys(), ...(storage(Object.keys) ?? [])].some(key => key.startsWith(prefix(action)));
    },
    async prepare(action, data, resume) {
      const digest = await digestOf(data);
      const key = prefix(action) + digest;
      const existing = storage(store => store.getItem(key)) ?? memory.get(key);
      if (resume && !existing) throw malformed('SAME_INPUT_REQUIRED');
      const operationId = existing ?? crypto.randomUUID();
      memory.set(key, operationId);
      storage(store => store.setItem(key, operationId));
      return { operationId, key };
    },
    clear(key) {
      memory.delete(key);
      storage(store => store.removeItem(key));
    }
  };
}

function controls(actions, path, revision, journal) {
  let busy = false;
  const forms = [];
  return (label, suffix, content, payload, { method = 'POST', onSuccess = actions.refresh, resume = false } = {}) => {
    const submit = el('button', { type: 'submit', class: 'primary' }, label);
    const status = el('div', { role: 'status', class: 'query-status' });
    const problem = el('div');
    const form = el('form', { class: 'composer source-form ontology-form', onsubmit: event => {
      event.preventDefault();
      void run();
    } }, content, el('div', { class: 'form-actions' }, status, submit), problem);
    forms.push(submit);
    return form;

    async function run() {
      if (busy || actions.signal.aborted) return;
      busy = true;
      forms.forEach(button => { button.disabled = true; });
      status.textContent = '正在处理…';
      problem.replaceChildren();
      let operation;
      try {
        const data = await payload();
        if (actions.signal.aborted) return;
        operation = await journal.prepare(suffix, data, resume);
        if (actions.signal.aborted) return;
        const result = await actions.write(path + '/' + suffix,
          { operationId: operation.operationId, expectedRevision: revision, ...data }, method);
        journal.clear(operation.key);
        if (!actions.signal.aborted) onSuccess(result);
      } catch (error) {
        if (operation && ['BAD_REQUEST', 'INVALID_MAPPING_BINDING', 'BODY_TOO_LARGE', 'FORBIDDEN', 'REVISION_CONFLICT',
          'OPERATION_CONFLICT'].includes(error.code)) journal.clear(operation.key);
        if (!actions.signal.aborted) {
          const retry = ['FORBIDDEN', 'UNAUTHENTICATED', 'REVISION_CONFLICT', 'OPERATION_CONFLICT'].includes(error.code)
            ? undefined : () => form.requestSubmit();
          problem.replaceChildren(actions.error(error, retry),
            error.code === 'REVISION_CONFLICT' && el('button', {
              type: 'button', class: 'secondary', onclick: actions.refresh
            }, '加载最新修订'));
        }
      } finally {
        busy = false;
        forms.forEach(button => { button.disabled = false; });
        status.textContent = '';
      }
    }
  };
}

function malformed(code = 'BAD_REQUEST') {
  return Object.assign(new Error(code), { code });
}

function graphPanel(graph) {
  const search = el('input', { type: 'search', placeholder: '按名称或 IRI 筛选' });
  const kind = el('select', {}, option('classes', '类'), option('properties', '属性'), option('relations', '关系'));
  const content = el('div');
  const count = el('p', { class: 'muted', role: 'status' });
  let limit = 50;
  function render() {
    const query = search.value.trim().toLowerCase();
    const items = (graph[kind.value] ?? []).filter(item => JSON.stringify(item).toLowerCase().includes(query));
    count.textContent = '共 ' + items.length + ' 项';
    content.replaceChildren(items.length ? unordered(items.slice(0, limit), item => kind.value === 'relations'
      ? facts([['主语', term(item.subject)], ['谓词', term(item.predicate)], ['宾语', term(item.object)]])
      : [item.label && el('strong', {}, item.label), el('div', {}, code(item.iri))]) : text('没有匹配项。'));
    if (items.length > limit) content.append(el('button', { type: 'button', class: 'secondary', onclick: () => {
      limit += 50;
      render();
      content.querySelectorAll('li')[limit - 50]?.scrollIntoView({ block: 'nearest' });
    } }, '显示更多'));
  }
  function reset() {
    limit = 50;
    render();
  }
  search.addEventListener('input', reset);
  kind.addEventListener('change', reset);
  render();
  return panel('OWL 本体浏览', el('div', { class: 'source-fields' },
    field('资源类型', kind), field('搜索本体', search)), count, content);
}

function importPanel(submit) {
  const file = el('input', { type: 'file', accept: '.ttl,.owl,.rdf,.xml,text/turtle,application/rdf+xml', required: true });
  const format = el('select', {}, Object.entries(formats).map(([key, label]) => option(key, label)));
  file.addEventListener('change', () => { format.value = /\.ttl$/i.test(file.files[0]?.name ?? '') ? 'turtle' : 'owl'; });
  return panel('导入 OWL 本体', text('选择 UTF-8 Turtle 或 RDF/XML 文件。导入的变更进入当前项目的待审区。'),
    submit('导入本体', 'import', el('div', { class: 'source-fields' }, field('本体文件', file), field('文件格式', format)),
      async () => {
        const selected = file.files[0];
        const selectedFormat = format.value;
        if (!selected?.size) throw malformed();
        if (selected.size > uploadBytes) throw malformed('BODY_TOO_LARGE');
        let document;
        try { document = new TextDecoder('utf-8', { fatal: true }).decode(await selected.arrayBuffer()); }
        catch { throw malformed(); }
        return { artifact: { format: selectedFormat, text: document } };
      }));
}

function editPanel(submit, graph) {
  const iri = input({ required: true, maxlength: 2048, placeholder: 'https://…' });
  const parent = input({ list: 't5-class-options', maxlength: 2048 });
  const classOptions = el('datalist', { id: 't5-class-options' },
    (graph.classes ?? []).map(item => option(item.iri, item.label ?? item.iri)));
  return panel('新增 OWL 类', submit('保存编辑', 'edit', [
    el('div', { class: 'source-fields' }, field('类 IRI', iri), field('父类 IRI（可选）', parent)), classOptions
  ], () => {
    const value = iri.value.trim();
    if (!value) throw malformed();
    const edit = { kind: 'createClass', iri: value };
    if (parent.value.trim()) edit.parentIri = parent.value.trim();
    return { edit };
  }));
}

function mappingInfo(mapping) {
  if (!mapping) return text('此修订未关联 R2RML 映射。');
  return el('div', {}, facts([['映射修订', String(mapping.revision)], ['映射 SHA-256', code(mapping.sha256)]]),
    mapping.bindings?.length ? unordered(mapping.bindings, binding => facts([
      ['来源', code(binding.sourceId)], ['来源修订', String(binding.sourceRevision)],
      ['已关联列', binding.columns.join('、')]
    ])) : text('暂无来源字段关联。'),
    mapping.turtle && details('查看 R2RML 原文', pre(mapping.turtle)));
}

function mappingPanel(mapping, sources, submit) {
  const available = sources.filter(source => source.scan?.readable && source.scan.columns?.length);
  const body = el('textarea', { rows: 7, required: true, spellcheck: 'false' });
  body.value = mapping?.turtle ?? '';
  const options = available.map(source => {
    const existing = mapping?.bindings?.find(binding => binding.sourceId === source.id);
    const columns = source.scan.columns.map(({ name, type }) => {
      const checked = existing?.columns.includes(name);
      return { name, label: name + ' · ' + type, control: el('input', { type: 'checkbox', checked }) };
    });
    return { source, columns, existing };
  });
  const stale = mapping?.bindings?.some(binding => !options.some(({ source, columns }) =>
    source.id === binding.sourceId && source.sourceRevision === binding.sourceRevision &&
    binding.columns.every(name => columns.some(column => column.name === name))));
  return panel('R2RML 映射与来源字段', mappingInfo(mapping),
    available.length ? submit('保存 R2RML 与字段绑定', 'mapping', [
      field('R2RML Turtle', body),
      el('p', { class: 'muted' }, '选择当前授权来源表中的映射依赖列。保存时记录来源扫描修订。'),
      stale && el('p', { class: 'muted' }, '部分原绑定的来源或列已变化。保存前请重新核对已选字段。'),
      options.map(({ source, columns, existing }) => el('details', {
        class: 'expandable', open: Boolean(existing) || options.length === 1
      }, el('summary', {}, source.database + '.' + source.table + ' · 来源修订 ' + source.sourceRevision),
      el('div', { class: 'ontology-columns' }, columns.map(({ label, control }) => field(label, control)))))
    ], () => {
      const bindings = options.map(({ source, columns }) => ({
        sourceId: source.id, sourceRevision: source.sourceRevision,
        columns: columns.filter(column => column.control.checked).map(column => column.name)
      })).filter(binding => binding.columns.length);
      if (!bindings.length) throw malformed('SOURCE_COLUMNS_REQUIRED');
      if (new TextEncoder().encode(body.value).length > 64 * 1024) throw malformed('BODY_TOO_LARGE');
      return { mapping: { turtle: body.value, bindings } };
    }, { method: 'PUT' }) : text('暂无可读取的来源列。请先在数据源页面登记并扫描当前工厂的来源表。'));
}

function term(value) {
  if (value == null) return null;
  return code(typeof value === 'string' ? value : JSON.stringify(value));
}

function diffPanel(commits) {
  const group = (label, triples) => el('section', {}, el('h3', {}, label + '（' + triples.length + '）'),
    triples.length ? unordered(triples, triple => triple && typeof triple === 'object' && 'subject' in triple
      ? facts([['主语', term(triple.subject)], ['谓词', term(triple.predicate)], ['宾语', term(triple.object)]])
      : term(triple)) : text('无'));
  return panel('VocBench 变更差异', commits.length ? commits.map(commit =>
    el('article', { class: 'ontology-commit' },
      facts([['待审记录', code(commit.iri)], ['VocBench 作者', code(commit.authorIri)]]),
      el('div', { class: 'comparison' }, group('新增', commit.additions ?? []), group('删除', commit.removals ?? []))))
    : text('暂无待审变更。'));
}

function reviewInfo(review) {
  if (!review) return null;
  return facts([
    ['审核决定', review.decision === 'approved' ? '已批准' : '已退回'], ['审核者', actor(review.reviewer)],
    ['审核时间', timestamp(review.reviewedAt)], ['退回理由', review.reason],
    ['送审修订', review.submitRevision == null ? null : String(review.submitRevision)],
    ['待审记录', review.pendingIris?.length && unordered(review.pendingIris, code)],
    ['批准历史记录', review.approvalIris?.length && unordered(review.approvalIris, code)]
  ].filter(([, value]) => value !== 0));
}

function reviewPanel(submit, resume) {
  const decision = el('select', {}, option('', '选择决定'), option('changes_requested', '退回修改'), option('approved', '批准'));
  decision.required = true;
  const reason = input({ maxlength: 1000, disabled: true });
  const reasonField = field('退回理由（必填）', reason);
  reasonField.hidden = true;
  decision.addEventListener('change', () => {
    reason.required = decision.value === 'changes_requested';
    reason.disabled = !reason.required;
    reasonField.hidden = !reason.required;
  });
  return panel(resume ? '重试审核决定' : '提交审核决定', submit('确认审核决定', 'review', [
    resume && text('待审差异正在锁定。请重新选择上次的决定，并输入原退回理由。'),
    el('div', { class: 'source-fields' }, field('审核决定', decision)), reasonField
  ], () => {
    if (decision.value === 'approved') return { decision: decision.value };
    const value = reason.value.trim();
    if (!value) throw malformed('REVIEW_REASON_REQUIRED');
    return { decision: decision.value, reason: value };
  }, { resume }));
}

function artifactFacts(artifact) {
  return facts([
    ['OWL SHA-256', code(artifact.sha256)], ['VocBench 项目', code(artifact.project)],
    ['封存版本', code(artifact.versionId)], ['只读分片', code(artifact.shardName)],
    ['仓库', code(artifact.repository)],
    ['媒体类型', artifact.mediaType], ['原始字节', artifact.byteLength == null ? null : String(artifact.byteLength)]
  ]);
}

function artifactPanel(domain, workspace, submit, open, mayEdit) {
  const sha = input({ required: true, pattern: '[a-fA-F0-9]{64}', maxlength: 64, spellcheck: 'false' });
  sha.value = workspace.artifact?.sha256 ?? '';
  const lookup = el('form', { class: 'composer source-form ontology-form', onsubmit: event => {
    event.preventDefault();
    open(ontologyPath(domain.id, workspace.plant, 'artifacts/' + sha.value.toLowerCase()));
  } }, el('div', { class: 'source-fields' }, field('OWL SHA-256', sha)),
  el('div', { class: 'form-actions' }, el('button', { type: 'submit', class: 'secondary' }, '按摘要查询')));
  return panel('固定版 OWL 导出',
    workspace.artifact ? artifactFacts(workspace.artifact) : text('已批准的变更可从封存分片导出。导出记录保留审核和映射修订，可按摘要查询。'),
    mayEdit && ['approved', 'exported'].includes(workspace.status) && submit(
      workspace.status === 'exported' ? '再次导出固定版' : '导出固定版 OWL', 'export', null, () => ({})),
    lookup);
}

function changesPanel(domain, workspace, actions) {
  return panel('审核记录', reviewInfo(workspace.review) ?? text('当前修订暂无审核决定。'),
    el('div', { class: 'suggestions' },
      link(ontologyPath(domain.id, workspace.plant, 'history'), '查看修订历史', 'secondary'),
      el('button', { type: 'button', class: 'secondary', onclick: actions.refresh }, '刷新工作区')));
}

function historyPage(data, domain) {
  return [scopeFacts(data.workspace), data.history.length ? [...data.history].sort((a, b) => b.revision - a.revision).map(item =>
    panel('修订 ' + item.revision + ' · ' + statuses[item.status],
      facts([['提交者', actor(item.author)]]), reviewInfo(item.review),
      details('查看映射修订', mappingInfo(item.mapping)),
      item.artifact && link(ontologyPath(domain.id, data.workspace.plant, 'artifacts/' + item.artifact.sha256),
        '查看关联 OWL 制品', 'secondary'))) : state('暂无历史修订', '工作区提交变更后可在这里查看记录。')];
}

function artifactPage(data, digest, signal) {
  if (signal.aborted) return [];
  const bytes = Uint8Array.from(atob(data.owlBase64), character => character.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true });
  const download = el('a', { href: url, download: digest + '.owl', class: 'button' }, '下载原始 OWL');
  const mappingDigest = new URLSearchParams(location.search).get('mapping');
  return [panel('OWL 制品', artifactFacts(data.artifact), download),
    data.revisions.map(item => panel('关联修订 ' + item.revision, reviewInfo(item.review),
      item.artifact && facts([['封存版本', code(item.artifact.versionId)],
        ['只读分片', code(item.artifact.shardName)]]), mappingInfo(item.mapping))),
    data.mappings?.length && panel('归档 R2RML 原文', data.mappings.map(mapping =>
      el('details', { class: 'expandable', open: mapping.sha256 === mappingDigest },
        el('summary', {}, 'R2RML · ' + mapping.sha256), pre(mapping.turtle))))];
}

export async function ontologyWorkspace(route, domain, identity, actions) {
  const path = root + '/' + encodeURIComponent(route.plant);
  const workspaceUrl = ontologyPath(domain.id, route.plant);
  const editorUrl = ontologyPath(domain.id, route.plant, 'editor');
  const roles = domain.grants.filter(grant => grant.plants.includes(route.plant)).map(grant => grant.role);
  const mayEdit = roles.includes('editor') || roles.includes('admin');
  const mayReview = roles.includes('reviewer') || roles.includes('admin');
  const title = route.digest ? '按摘要追溯 OWL' : route.view === 'history' ? '本体修订历史' :
    route.view === 'editor' ? 'VocBench 项目编辑' : '本体工作区';
  const header = [
    link(route.view || route.digest ? workspaceUrl : pagePath('ontologies', null, domain.id),
      route.view || route.digest ? '← 返回工作区' : '← 返回本体', 'back'),
    heading(title, domain.name + ' · ' + plantName(route.plant))
  ];
  if (route.digest) return [header, artifactPage(await actions.read(path + '/artifacts/' + route.digest), route.digest, actions.signal)];
  if (route.view === 'history') return [header, historyPage(await actions.read(path + '/history'), domain)];
  if (route.view === 'editor' && !mayEdit) throw malformed('FORBIDDEN');

  const { workspace, graph } = await actions.read(path);
  const self = sameActor(workspace.author, identity);
  const editable = mayEdit && movable.includes(workspace.status) &&
    (workspace.status === 'exported' || !workspace.author || self);
  const journal = operationJournal(await digestOf([identity.issuer, identity.subject, domain.id, route.plant, workspace.revision]));
  const submit = controls(actions, path, workspace.revision, journal);
  if (route.view === 'editor') {
    return [header, panel('项目上下文', scopeFacts(workspace)),
      editable ? editPanel(submit, graph) : state('当前修订暂不可编辑', '请返回工作区查看审核状态。'), graphPanel(graph)];
  }
  const clientRead = async suffix => {
    try { return { value: await actions.read(suffix) }; }
    catch (error) {
      if (actions.signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
      return { error };
    }
  };
  const [changes, sources] = await Promise.all([
    workspace.status !== 'approved' && workspace.status !== 'exported' && clientRead(path + '/diff'),
    editable && clientRead('sources')
  ]);
  const diff = changes?.value?.diff;
  const consistent = changes?.value?.workspace?.revision === workspace.revision;
  const commits = consistent ? diff?.commits ?? [] : [];
  const mayDecide = mayReview && !self && workspace.status === 'pending_review' && commits.length > 0;
  const maySubmit = editable && commits.length > 0;
  const diffBusy = changes?.error?.code === 'WORKFLOW_BUSY';
  const resumeSubmit = diffBusy && editable && journal.has('submit');
  const resumeReview = diffBusy && mayReview && !self && workspace.status === 'pending_review' && journal.has('review');
  return [header, panel('项目上下文', scopeFacts(workspace),
    mayEdit && movable.includes(workspace.status) && !editable && text('当前草稿由其他编辑者维护。'),
    mayReview && self && workspace.status === 'pending_review' && text('请由另一名审核者查看并评审此提交。'),
    editable && submit('进入 VocBench 项目编辑', 'editor', null, () => ({}), {
      onSuccess: ({ editor }) => {
        if (editor?.mode !== 'embedded' || editor.url !== editorUrl) throw malformed('EDITOR_UNAVAILABLE');
        actions.open(editorUrl);
      }
    })),
  workspace.review && changesPanel(domain, workspace, actions),
  graphPanel(graph), editable && importPanel(submit),
  sources?.value ? mappingPanel(workspace.mapping, (sources.value.managedSources ?? [])
    .filter(source => source.plant === route.plant), submit)
    : panel('R2RML 映射与来源字段', mappingInfo(workspace.mapping),
      sources?.error && actions.error(sources.error, actions.refresh)),
  changes?.error ? panel('VocBench 变更差异', actions.error(changes.error, actions.refresh))
    : changes && (consistent ? diffPanel(commits)
      : panel('VocBench 变更差异', actions.error(malformed('REVISION_CONFLICT'), actions.refresh))),
  (maySubmit || resumeSubmit) && panel('提交审核', submit(resumeSubmit ? '重试提交' : '提交当前变更', 'submit',
    null, () => ({}), { resume: resumeSubmit })),
  (mayDecide || resumeReview) && reviewPanel(submit, resumeReview),
  !workspace.review && changesPanel(domain, workspace, actions),
  artifactPanel(domain, workspace, submit, actions.open, mayEdit)];
}
