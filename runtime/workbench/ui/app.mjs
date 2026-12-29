import { allowedDomains, contextPath, homeModule, managedPath, moduleEnabled, modules, navigation as navigationFor,
  pagePath, parseRoute } from './routes.mjs';
import { answerView, detailView, domainPicker, domainSection, el, facts, grantScope, heading, icon, link,
  plantName, problem, recordsFor, rememberPlants, roleNames, state, timestamp } from './views.mjs';
import { managedSection, managedDetail } from './sources.mjs';
import { ontologySection, ontologyWorkspace } from './ontologies.mjs';
import { releaseValidation, validationDetail, validationSection } from './validation.mjs';
import { metricDetail, metricSection } from './metrics.mjs';
import { releaseCandidateView, releasePath, releaseSection, retainedReleaseView } from './releases.mjs';
import { contextListPage, contextPage } from './contexts.mjs';
import { semanticAccess } from './semantic.mjs';
import { settingsPage } from './settings.mjs';

const main = document.querySelector('main');
const nav = document.querySelector('#navigation');
const account = document.querySelector('#account');
const session = document.querySelector('#session');
const locationLabel = document.querySelector('#location');
const rail = document.querySelector('#rail');
let identity;
let navigation;

class RequestError extends Error {
  constructor(code, requestId, status, details) {
    super(code);
    this.code = code;
    this.requestId = requestId;
    this.status = status;
    this.details = details;
  }
}

async function api(path, signal, body, method = 'POST') {
  const response = await fetch(path, {
    signal, cache: 'no-store', mode: 'same-origin', redirect: 'error',
    headers: body ? { accept: 'application/json', 'content-type': 'application/json' } : { accept: 'application/json' },
    ...(body ? { method, body: JSON.stringify(body) } : {})
  });
  const data = await response.json().catch(() => null);
  if (response.ok && data && typeof data === 'object') return data;
  const code = data?.error?.code ?? ({ 401: 'UNAUTHENTICATED', 403: 'FORBIDDEN', 404: 'NOT_FOUND' })[response.status];
  throw new RequestError(code, response.headers.get('x-request-id'), response.status, data?.error?.details);
}

const withModules = data => ({ ...data, contexts: data.contexts.map(context => ({ ...context, modules: data.modules })) });
const domainApi = (domain, path) => '/v1/contexts/' + encodeURIComponent(domain.id) + '/' + path;

function canPreviewScope(domain, scope) {
  const plants = new Set(domain.grants.filter(grant => modules.preview.roles.includes(grant.role)).flatMap(grant => grant.plants));
  return scope.plants.every(plant => plants.has(plant));
}

// The sheet index: every Context the identity holds, on the Context pages only. The current one is marked.
function renderRail(route, contexts) {
  if (!rail) return;
  const shown = Boolean(identity) && route?.module === 'contexts' && contexts.length > 0;
  rail.hidden = !shown;
  if (!shown) return rail.replaceChildren();
  rail.replaceChildren(el('p', { class: 'rail-title' }, 'Context（' + contexts.length + '）'),
    el('ul', { class: 'rail-list' }, contexts.map(context => {
      // /v1/me carries no revision state per Context, so the index shows what the reader may see there.
      const values = context.plants?.length ? context.plants.map(plantName).join('、') : '全部数据';
      const item = link(contextPath(context.id), [el('strong', {}, context.name), el('small', {}, values)]);
      if (route.id === context.id) item.setAttribute('aria-current', 'page');
      return el('li', {}, item);
    })));
}

function renderChrome(route, home) {
  const contexts = identity?.contexts ?? [];
  const active = route?.module === 'preview' ? 'releases' : route?.module;
  const anchor = module => {
    const item = link(pagePath(module), [icon(modules[module].icon), modules[module].label]);
    if (module === active) item.setAttribute('aria-current', route.id || route.plant ? 'location' : 'page');
    return item;
  };
  const { core, legacy } = identity ? navigationFor(contexts, identity.capabilities) : { core: [], legacy: [] };
  nav.replaceChildren(...core.map(anchor), ...(legacy.length ? [el('div', { class: 'nav-group', role: 'group',
    'aria-labelledby': 'nav-legacy' }, el('p', { id: 'nav-legacy', class: 'nav-group-title' }, '高级治理（补货示例）'),
  el('small', {}, '以下模块属于补货示例的发布流水线。'), legacy.map(anchor))] : []));
  nav.hidden = !nav.childElementCount;
  account.replaceChildren();
  account.hidden = !identity;
  session.textContent = identity ? identity.roles.map(role => roleNames[role] ?? role).join(' / ') : '';
  locationLabel.textContent = modules[active]?.label ?? '工作台';
  document.title = (modules[route?.module]?.label ?? '工作台') + ' · SAGE';
  document.querySelector('.brand').href = home ? pagePath(home) : '/';
  renderRail(route, contexts);
  if (!identity) return;

  const panel = el('div', { class: 'account-panel' }, el('p', { class: 'subject' }, identity.subject), ...contexts.map(context =>
    el('section', { class: 'grant' }, el('strong', {}, context.name), el('ul', {}, context.grants.map(grant =>
      el('li', {}, (roleNames[grant.role] ?? grant.role) + ' · ' + grantScope(grant)))))));
  if (!contexts.length) panel.append(el('p', {}, '暂无 Context 授权。'));
  account.append(el('details', {}, el('summary', {}, '我的业务权限'), panel));
}

function clearSession(error, route) {
  if (error.code === 'UNAUTHENTICATED') {
    identity = undefined;
    renderChrome(route);
  }
}

function recover(error, route, retry) {
  clearSession(error, route);
  return problem(error, retry);
}

const noticeOf = notice => typeof notice === 'string' ? notice : undefined;

function adminActions(route, signal) {
  // Catalog writes change the Contexts and grants in /v1/me, so the session is read again.
  const reload = notice => {
    identity = undefined;
    show({ focus: true, notice: noticeOf(notice) });
  };
  return {
    signal, read: path => api('/v1/admin/' + path, signal),
    write: (path, body, method) => api('/v1/admin/' + path, signal, body, method),
    error: (error, retry) => recover(error, route, retry),
    refresh: reload,
    open: (href, notice) => {
      history.pushState(null, '', href);
      reload(notice);
    }
  };
}

async function releaseData(domain, signal) {
  try {
    return { coordinator: await api(domainApi(domain, 'releases'), signal) };
  } catch (error) {
    if (!['NOT_FOUND', 'NOT_IMPLEMENTED'].includes(error.code)) throw error;
  }
  const [active, candidates] = await Promise.all([
    api(domainApi(domain, 'manifest'), signal).catch(error => {
      if (['FORBIDDEN', 'NO_ACTIVE_RELEASE'].includes(error.code)) return error;
      throw error;
    }),
    api(domainApi(domain, 'candidates'), signal)
  ]);
  if (active instanceof RequestError) return { ...candidates, activeError: active };
  return { ...candidates, active };
}

async function readDomain(module, domain, signal) {
  const data = module === 'releases' ? await releaseData(domain, signal) : await api(domainApi(domain, module), signal);
  return { domain, data };
}

async function readScope(module, domains, signal) {
  return Promise.all(domains.map(domain => readDomain(module, domain, signal).catch(error => {
    if (signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
    return { domain, error };
  })));
}

const metadataDescription = {
  sources: '查看 Glue 表的扫描结果和 SOP 的历史条款。',
  ontologies: '维护工作中的 OWL 本体与 R2RML 映射，查阅生效制品。',
  metrics: '查看业务指标口径，按获准的范围查询快照及组件明细。',
  validation: '查看候选的 RDF4J 校验批次、覆盖范围及发布门槛。',
  releases: '查看生效清单、候选修订与审批证据。'
};

function domainActions(route, domain, signal) {
  return {
    signal, read: path => api(domainApi(domain, path), signal),
    write: (path, body, method) => api(domainApi(domain, path), signal, body, method),
    error: (error, retry) => recover(error, route, retry),
    refresh: notice => show({ focus: true, notice: noticeOf(notice) }),
    open: (href, notice) => {
      history.pushState(null, '', href);
      show({ focus: true, notice: noticeOf(notice) });
    }
  };
}

function readSection(route, domains, results, signal) {
  const { module } = route;
  const sections = results.map(({ domain, data, error }) => {
    if (error) return el('section', { class: 'panel' }, el('h2', {}, domain.name), problem(error, () => show()));
    if (module === 'metrics' && data.catalog) return metricSection(domain, data.catalog);
    if (module === 'releases' && data.coordinator) return releaseSection(domain, data.coordinator);
    const section = domainSection(module, domain, data);
    return module === 'sources' ? [managedSection(domain, data, domainActions(route, domain, signal)), section] : section;
  });
  return [heading(modules[module].label, metadataDescription[module]),
    domainPicker(module, domains, new URLSearchParams(location.search).get('context') ?? undefined),
    el('div', { class: 'stack' }, sections)];
}

function matchesFor({ module, id, kind }, results) {
  const retained = module === 'releases' && new URLSearchParams(location.search).get('record') === 'release';
  return results.flatMap(({ domain, data }) => {
    if (!data) return [];
    if (data.coordinator) {
      const candidate = !retained && data.coordinator.candidates.some(item => item.candidateId === id);
      return candidate || data.coordinator.releases.some(item => item.releaseId === id)
        ? [{ domain, data, record: { id, candidate } }] : [];
    }
    const records = kind ? data[kind === 'glue' ? 'managedSources' : 'managedSops'] ?? []
      : (module === 'metrics' ? data.catalog?.metrics : undefined) ?? recordsFor(module, data);
    return records.filter(record => record.id === id || (module === 'metrics' && id === 'cube-replenishment-summary' &&
      record.id === 'inventory.shortage_units')).map(record => ({ domain, data, record }));
  });
}

async function detailPage(route, results, signal) {
  const { module, id, kind, revision } = route;
  let matches = matchesFor(route, results);
  if (!matches.length && module === 'releases' && new URLSearchParams(location.search).get('record') !== 'release') {
    const historical = await Promise.all(results.filter(({ data }) => data?.coordinator).map(async ({ domain, data }) => {
      const actions = domainActions(route, domain, signal);
      try {
        const candidate = await actions.read('candidates/' + encodeURIComponent(id));
        if (!candidate.manifest) return null;
        const activeId = data.coordinator.activeReleaseId;
        const active = activeId && await actions.read('releases/' + encodeURIComponent(activeId));
        return { domain, data: { active: active && { ...active, releaseId: activeId }, candidate },
          record: { id, title: id, state: '草稿' } };
      } catch (error) {
        if (error.code === 'NOT_FOUND') return null;
        throw error;
      }
    }));
    matches = historical.filter(Boolean);
  }
  if (matches.length > 1) return [heading(modules[module].label), state('请选择 Context', '此标识存在于多个 Context。',
    el('ul', {}, matches.map(({ domain, data, record }) => el('li', {}, link(kind ? managedPath(kind, id, domain.id, revision)
      : data.coordinator ? releasePath(id, domain.id, !record.candidate) : pagePath(module, id, domain.id), domain.name)))))];
  if (!matches.length) {
    const error = results.find(result => result.error)?.error
      ?? (results.length === 1 ? results[0].data?.activeError : null) ?? new RequestError('NOT_FOUND');
    throw error;
  }

  const { domain, data, record } = matches[0];
  if (kind) return managedDetail(route, domain, record, domainActions(route, domain, signal));
  if (data.coordinator) {
    const actions = domainActions(route, domain, signal);
    const releaseApi = id => 'releases/' + encodeURIComponent(id);
    if (!record.candidate) {
      const { manifest, prepared } = await actions.read(releaseApi(id));
      return retainedReleaseView(domain, identity, manifest, prepared, data.coordinator, actions);
    }
    const candidate = await actions.read('candidates/' + encodeURIComponent(id) + '/release');
    let active;
    let activeError;
    if (candidate.activeReleaseId) {
      try { ({ manifest: active } = await actions.read(releaseApi(candidate.activeReleaseId))); }
      catch (error) {
        if (signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
        activeError = error;
      }
    }
    return releaseCandidateView(domain, identity, candidate, active, actions, activeError);
  }
  if (module === 'metrics' && data.catalog) {
    return metricDetail(domain, record, data, domainActions(route, domain, signal));
  }
  if (module === 'releases' && record.state === '草稿' && !data.candidate) {
    data.candidate = await api(domainApi(domain, 'candidates/' + encodeURIComponent(id)), signal);
    if (record.validationManaged) {
      const candidate = data.candidate.candidate;
      return [link(pagePath('releases', null, domain.id), '← 返回发布', 'back'),
        heading(record.title, domain.name, record.state),
        releaseValidation(domain, candidate, domainActions(route, domain, signal))];
    }
  }
  const canPreview = data.candidate && canPreviewScope(domain, data.candidate.manifest.scope);
  return detailView(module, domain, record, data, canPreview);
}

async function validationPage(route, domains, filtered, signal, selected) {
  const requested = new URLSearchParams(location.search).get('candidate');
  if (route.id && !/^[a-f0-9]{64}$/.test(route.id)) throw new RequestError('NOT_FOUND');
  const actions = domain => domainActions(route, domain, signal);
  if (route.id && requested && /^[a-z0-9][a-z0-9.-]{0,127}$/.test(requested) && selected) {
    return validationDetail(filtered[0], route, actions(filtered[0]), requested);
  }
  if (route.id) throw new RequestError('NOT_FOUND');
  const results = await readScope('validation', filtered, signal);
  const sections = await Promise.all(results.map(async ({ domain, data, error }) => {
    if (error) return el('section', { class: 'panel' }, el('h2', {}, domain.name), recover(error, route, () => show()));
    const candidateData = requested
      ? { ...data, validationCandidates: data.validationCandidates?.filter(item => item.candidateId === requested) }
      : data;
    return [
      await validationSection(domain, candidateData, actions(domain)),
      data.validation && el('details', { class: 'validation-legacy' },
        el('summary', {}, '查看生效清单的历史校验记录'), domainSection('validation', domain, data))
    ];
  }));
  return [heading('校验', metadataDescription.validation), domainPicker('validation', domains, selected ?? undefined),
    el('div', { class: 'stack' }, sections)];
}

async function previewPage(route, domains, signal) {
  const preparationId = new URLSearchParams(location.search).get('preparation');
  const matches = await Promise.all(domains.map(async domain => {
    try {
      const path = 'candidates/' + encodeURIComponent(route.id);
      try {
        const { prepared } = await api(domainApi(domain, path + '/release'), signal);
        if (!prepared || (preparationId && prepared.preparationId !== preparationId)) return { domain, stale: true };
        return { domain, manifest: prepared.manifest, preparationId: prepared.preparationId };
      } catch (error) {
        if (!['NOT_FOUND', 'NOT_IMPLEMENTED'].includes(error.code)) throw error;
      }
      if (preparationId) return { domain, stale: true };
      const { manifest } = await api(domainApi(domain, path), signal);
      return manifest ? { domain, manifest } : null;
    } catch (error) {
      if (error.code === 'NOT_FOUND') return null;
      throw error;
    }
  }));
  const available = matches.filter(match => match?.manifest && canPreviewScope(match.domain, match.manifest.scope));
  if (!available.length && matches.some(match => match?.stale)) {
    return [heading('草稿预览'), state('准备记录已变化', '请返回候选详情，核对最新准备记录和证据后再试问。',
      link(pagePath('releases', route.id, domains.length === 1 ? domains[0].id : undefined), '返回候选详情'))];
  }
  if (!available.length && matches.some(Boolean)) throw new RequestError('FORBIDDEN');
  if (!available.length) throw new RequestError('NOT_FOUND');
  if (available.length > 1) return [heading('草稿预览'), state('请选择 Context', '此候选标识存在于多个 Context。',
    el('ul', {}, available.map(({ domain }) => el('li', {}, link(pagePath('preview', route.id, domain.id)
      + (preparationId ? '&preparation=' + encodeURIComponent(preparationId) : ''), domain.name)))))];
  const [{ domain, manifest, preparationId: boundPreparation }] = available;
  return questionPage(route, [domain], signal, { manifest, preparationId: boundPreparation });
}

const semanticStatus = { answered: '回答', no_records: '无记录', failed: '未能完成查询' };
const cellText = value => value === null || value === undefined ? '—' : typeof value === 'object' ? JSON.stringify(value) : String(value);

// Renders a turn over an approved semantic model. Every value becomes a text node.
// open: show the SQL, SOP sections and basis without a click.
function semanticAnswerView(result, domains, open = false) {
  const draft = result.view === 'draft';
  const { columns, rows, evidence, context } = result;
  const name = domains.find(domain => domain.id === result.contextId)?.name ?? result.contextId;
  const metricQuery = context.sqlProvider === 'metric' ? evidence.metricQuery : undefined;
  const provider = context.sqlProvider === 'metric' ? '确定性指标'
    : context.sqlProvider === 'deepseek' ? '模型生成 SQL · DeepSeek' + (result.model ? ' · ' + result.model : '') : '已审核查询';
  const expandable = (title, ...nodes) => el('details', { class: 'expandable', open }, el('summary', {}, title), ...nodes);
  return el('article', { class: 'answer semantic-answer' },
    el('div', { class: 'answer-label' }, icon('spark'), semanticStatus[result.status], el('span', { class: 'badge' }, '语义模型'),
      el('span', { class: 'badge' + (draft ? ' access-warning' : '') }, (draft ? '草稿修订 ' : '已生效修订 ') + result.revision.slice(0, 12))),
    el('p', { class: 'conclusion' }, result.answer),
    el('p', { class: 'answer-meta' }, [name, plantName(result.plant)].filter(Boolean).join(' · ')),
    el('p', { class: 'muted' }, ['AgentCore', 'MCP', provider, 'Athena'].join(' · ')),
    rows.length > 0 && el('div', { class: 'metric-table-scroll', role: 'region', 'aria-label': '查询结果', tabindex: 0 },
      el('table', { class: 'semantic-table' },
        el('thead', {}, el('tr', {}, columns.map(column => el('th', { scope: 'col' }, column.name)))),
        el('tbody', {}, rows.map(row => el('tr', {}, columns.map(column => el('td', {}, cellText(row[column.name])))))))),
    result.restrictedTables?.length > 0 && el('p', { class: 'muted' }, '以下草稿表因尚未确认行级权限或不在已挂载的数据源中，未参与回答：' + result.restrictedTables.join('、')),
    result.truncated && el('p', { class: 'muted' }, '结果较多，仅显示前 ' + rows.length + ' 行。'),
    result.sql && expandable(metricQuery ? '查看编译 SQL' : '查看 SQL', el('pre', { class: 'ontology-code' }, el('code', {}, result.sql))),
    evidence.sections.length > 0 && expandable('相关 SOP 条款', el('ul', { class: 'answer-evidence' }, evidence.sections.map(section =>
      el('li', {}, el('h3', {}, [section.title, section.sectionId, section.sectionTitle].filter(Boolean).join(' · ')),
        section.summary && el('p', { class: 'citation-text' }, section.summary))))),
    expandable('查看依据', facts([
      ['模型修订', el('code', { title: result.revision }, result.revision.slice(0, 12))],
      ['批准时间', timestamp(result.approvedAt)], ['草稿更新时间', timestamp(result.draftUpdatedAt)],
      ['Athena 执行 ID', result.queryExecutionId && el('code', {}, result.queryExecutionId)],
      ['查询方式', provider], ['指标 ID', metricQuery?.metrics.join('、')],
      ['查询次数', context.attempts], ['数据表', evidence.tables.join('、')],
      ['相关指标', evidence.metrics.map(metric => metric.label + (metric.unit ? '（' + metric.unit + '）' : '')).join('、')],
      ['已审核查询', evidence.verifiedQuery?.question]]),
      result.requestId && el('small', { class: 'muted' }, '请求 ID ' + result.requestId)));
}

const resultView = (result, domains, open) => result.mode === 'semantic' ? semanticAnswerView(result, domains, open) : answerView(result, domains);

// selected: the Context every question goes to. Without it, /v1/ask finds the Context in the question.
// embedded: the page is the 试问 tab of that Context, which has its own heading.
function questionPage(route, domains, signal, { manifest, preparationId, picker, selected, embedded = false } = {}) {
  const preview = route.module === 'preview';
  const domain = domains[0];
  const title = preview ? '草稿预览' : '你想了解什么？';
  const description = preview ? domain.name + ' · ' + manifest.releaseId
    : selected ? '问题只在「' + selected.name + '」中查询。' : '用业务语言提问，查看已生效口径和回答依据。';
  const questions = [...new Set((selected ? [selected] : domains).flatMap(item => item.exampleQuestions))];
  const input = el('textarea', { id: 'question', name: 'question', maxlength: 2000, rows: 3,
    placeholder: '输入你的业务问题', required: true, oninput: () => { selection = null; } });
  // Editors can check a draft before its review. A conversation stays with one revision.
  const target = embedded && semanticAccess(selected).edit ? el('select', { name: 'target', onchange: () => startOver() },
    el('option', { value: 'approved' }, '已生效修订'), el('option', { value: 'draft' }, '当前草稿')) : null;
  if (target) target.value = 'approved';
  const send = el('button', { type: 'submit', class: 'primary' }, '发送问题', icon('arrow'));
  const restart = el('button', { type: 'button', class: 'secondary', hidden: true, onclick: startOver }, '开始新对话');
  const status = el('div', { role: 'status', class: 'query-status' });
  const output = el('div', { class: 'question-output', 'aria-live': 'polite', 'aria-relevant': 'additions text' });
  const earlier = el('div', { class: 'conversation-history' });
  const historyPanel = el('details', { class: 'expandable', hidden: true },
    el('summary', {}, '此前问答'), earlier);
  const form = el('form', { class: 'composer', onsubmit: event => { event.preventDefault(); query(); } },
    target && el('label', { class: 'revision-choice' }, '回答依据', target),
    el('label', { for: 'question' }, '业务问题'), input, el('div', { class: 'form-actions' }, restart, status, send));
  let busy = false;
  let conversationId;
  let selection;
  let current;

  function fill(question, optionId) {
    selection = optionId ? { question, optionId } : null;
    input.value = question;
    input.focus();
  }

  function startOver() {
    conversationId = selection = current = undefined;
    restart.hidden = historyPanel.hidden = true;
    historyPanel.open = false;
    output.replaceChildren();
    earlier.replaceChildren();
    input.placeholder = '输入你的业务问题';
    fill('');
  }

  async function query(question = input.value.trim(), optionId = selection?.question === question ? selection.optionId : undefined) {
    if (!question || busy) return;
    busy = true;
    if (current && !preview) {
      current.querySelector('.clarification .suggestions')?.remove();
      earlier.append(current);
      historyPanel.hidden = false;
    }
    current = undefined;
    output.replaceChildren();
    input.readOnly = restart.disabled = true;
    if (target) target.disabled = true;
    send.setAttribute('aria-disabled', 'true');
    status.textContent = '正在读取业务数据…';
    try {
      if (!identity) {
        identity = withModules(await api('/v1/me', signal));
        if (signal.aborted) return;
        renderChrome(route, homeModule(identity.contexts, identity.capabilities));
        const authorized = allowedDomains(identity.contexts, preview ? 'preview' : 'playground');
        if (!authorized.length || ((preview || embedded) && !authorized.some(item => item.id === domain.id))) {
          throw new RequestError('FORBIDDEN');
        }
      }
      const result = preview
        ? await api(domainApi(domain, 'preview'), signal, { question, candidateId: route.id,
          ...(preparationId && { preparationId }) })
        : await api('/v1/ask', signal, { question, ...(selected && { contextId: selected.id }),
          ...(target?.value === 'draft' && { target: 'draft' }), ...(conversationId && { conversationId }),
          ...(conversationId && optionId && { optionId }) });
      if (signal.aborted) return;
      const clarification = result.status === 'clarification_required';
      if (preview && !clarification && result.contentSha256 !== manifest.contentSha256) {
        output.replaceChildren(state('准备记录已变化', '请返回候选详情，核对最新准备记录后再试问。',
          link(pagePath('releases', route.id, domain.id), '返回候选详情')));
        return;
      }
      if (!preview) conversationId = result.conversationId;
      current = el('div', { class: 'question-turn' }, el('p', { class: 'asked' }, question), clarification
        ? panelClarification(result, question) : preview ? compareWithActive(result, question) : resultView(result, domains, embedded));
      output.replaceChildren(current);
      selection = null;
      if (conversationId) {
        restart.hidden = false;
        input.value = '';
        input.placeholder = clarification ? '输入简短回复' : '继续追问';
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error.code === 'UNAUTHENTICATED') startOver();
      const failure = preview && ['RELEASE_STALE', 'RELEASE_PREPARATION_REQUIRED'].includes(error.code)
        ? state('准备记录已变化', '请返回候选详情，核对最新准备记录后再试问。',
          link(pagePath('releases', route.id, domain.id), '返回候选详情'))
        : error.code === 'CONVERSATION_EXPIRED'
          ? state('对话已过期', '请使用输入框下方的「开始新对话」，然后重新提交业务问题。')
          : recover(error, route, () => {
            fill(question, optionId);
            query(question, optionId);
          });
      output.replaceChildren(el('div', { class: 'question-turn' }, el('p', { class: 'asked' }, question), failure));
    } finally {
      if (!signal.aborted) {
        busy = false;
        input.readOnly = restart.disabled = false;
        if (target) target.disabled = false;
        send.removeAttribute('aria-disabled');
        status.textContent = '';
      }
    }
  }

  function panelClarification(result, question) {
    return el('section', { class: 'panel clarification' }, el('h2', {}, '请补充问题范围'),
      el('p', {}, result.clarification),
      result.options?.length > 0 && el('div', { class: 'suggestions' }, result.options.map(option => {
        const reply = option.reply ?? [option.plantName, option.contextName].filter(Boolean).join('');
        return el('button', { type: 'button', class: 'secondary', onclick: () => {
          if (!busy) fill(conversationId ? reply : reply + '：' + question, option.optionId);
        } }, option.label ?? [option.contextName, option.plantName].filter(Boolean).join(' · '));
      })));
  }

  function compareWithActive(draft, question) {
    const activeOutput = el('div', { 'aria-live': 'polite' });
    const compareButton = el('button', { type: 'button', class: 'secondary', onclick: compare }, '对照生效口径');
    const draftOutput = el('section', {}, el('h2', {}, '草稿口径'), answerView(draft, domains));
    const comparison = el('div', { class: 'comparison' }, draftOutput, activeOutput);

    async function compare() {
      compareButton.disabled = true;
      activeOutput.replaceChildren(el('p', { role: 'status' }, '正在读取生效口径…'));
      try {
        const result = await api('/v1/ask', signal, { question });
        if (signal.aborted || !comparison.isConnected) return;
        const snapshot = draft.snapshotId ?? draft.evidence?.[0]?.snapshotId;
        const aligned = result.view === 'published' && result.contextId === draft.contextId && result.plant === draft.plant
          && result.dataAsOf === draft.dataAsOf && snapshot && (result.snapshotId ?? result.evidence?.[0]?.snapshotId) === snapshot;
        activeOutput.replaceChildren(el('h2', {}, '生效口径'), aligned ? answerView(result, domains)
          : state('无法直接对照', result.status === 'clarification_required' ? result.clarification
            : '请使用包含明确 Context 和工厂的同一问题查询同一数据快照。'));
      } catch (error) {
        if (!signal.aborted && comparison.isConnected) activeOutput.replaceChildren(recover(error, route, compare));
      } finally {
        compareButton.disabled = false;
      }
    }

    return el('div', { class: 'preview-result' }, compareButton, comparison);
  }

  return el('div', { class: 'playground' },
    preview && link(pagePath('releases', route.id, domain.id), '← 返回候选详情', 'back'),
    embedded ? el('p', { class: 'muted' }, target ? '问题只在此 Context 中查询。用草稿试问不影响生效修订，数据权限与正式问答相同。'
      : '问题只在此 Context 中查询，回答使用当前生效修订。')
      : heading(title, description, preview && manifest.kind === 'fixture' ? '合成样例' : null),
    picker, form,
    questions.length > 0 && el('section', { class: 'examples', 'aria-labelledby': 'examples-title' },
      el('h2', { id: 'examples-title' }, '示例问题'),
      el('div', { class: 'suggestions' }, questions.map(question => el('button', {
        type: 'button', onclick: () => { if (!busy) fill(question); }
      }, question, icon('arrow'))))),
    output, historyPanel);
}

async function show({ focus = false, notice } = {}) {
  navigation?.abort();
  navigation = new AbortController();
  const { signal } = navigation;
  let route = parseRoute(location.pathname);
  const waiting = el('p', { role: 'status', class: 'loading' }, '正在加载…');
  main.setAttribute('aria-busy', 'true');
  main.replaceChildren(waiting);
  if (focus) {
    main.focus();
    window.scrollTo(0, 0);
  }

  try {
    if (!identity) {
      const sessionData = await api('/v1/me', signal);
      if (signal.aborted) return;
      identity = withModules(sessionData);
      rememberPlants(sessionData.plants);
    }
    const home = homeModule(identity.contexts, identity.capabilities);
    if (route?.module === 'home' && home) {
      history.replaceState(null, '', pagePath(home));
      route = parseRoute(location.pathname);
    }
    renderChrome(route, home);

    let content;
    const params = new URLSearchParams(location.search);
    if (!route || !moduleEnabled(identity.capabilities, route.module)) {
      // The replenishment pipeline exists in advanced deployments only.
      throw new RequestError('NOT_FOUND');
    } else if (route.module === 'settings') {
      content = await settingsPage(identity, adminActions(route, signal));
    } else if (!home) {
      content = [heading('业务工作台'), state('暂无业务访问权限', '请联系业务管理员获取授权。')];
    } else if (route.module === 'contexts') {
      const admin = adminActions(route, signal);
      const actionsFor = context => domainActions(route, context, signal);
      content = route.id ? await contextPage(route, identity, admin, actionsFor, { revision: params.get('revision'),
        ask: context => questionPage(route, [context], signal, { selected: context, embedded: true }) })
        : await contextListPage(identity, admin, actionsFor);
    } else {
      if (identity.modules && !identity.modules.includes(route.module)) throw new RequestError('NOT_IMPLEMENTED');
      const domains = allowedDomains(identity.contexts, route.module);
      if (!domains.length) throw new RequestError('FORBIDDEN');
      const selected = params.get('context');
      const filtered = selected === null ? domains : domains.filter(item => item.id === selected);
      if (!filtered.length) throw new RequestError('FORBIDDEN');

      if (route.module === 'playground') {
        content = questionPage(route, domains, signal, { selected: selected === null ? undefined : filtered[0],
          picker: domainPicker('playground', domains, selected ?? undefined) });
      } else if (route.module === 'validation') {
        content = await validationPage(route, domains, filtered, signal, selected);
      } else if (route.module === 'preview') {
        content = await previewPage(route, filtered, signal);
      } else if (route.plant) {
        if (!selected || !filtered[0].grants.some(grant => modules.ontologies.roles.includes(grant.role) &&
            grant.plants.includes(route.plant))) throw new RequestError('FORBIDDEN');
        content = await ontologyWorkspace(route, filtered[0], identity, domainActions(route, filtered[0], signal));
      } else {
        const [results, workspaces] = await Promise.all([
          readScope(route.module, filtered, signal),
          route.module === 'ontologies' && !route.id && Promise.all(filtered.map(domain =>
            ontologySection(domain, domainActions(route, domain, signal))))
        ]);
        if (signal.aborted) return;
        content = route.id ? await detailPage(route, results, signal) : readSection(route, domains, results, signal);
        if (workspaces) content.splice(2, 0, ...workspaces);
      }
    }
    if (!signal.aborted) main.replaceChildren(...[notice && el('p', { class: 'release-notice', role: 'status' }, notice),
      content].flat(Infinity).filter(Boolean));
  } catch (error) {
    if (!signal.aborted) {
      const retry = !['FORBIDDEN', 'NOT_FOUND', 'NOT_IMPLEMENTED'].includes(error.code) && (() => show({ focus }));
      const home = identity && homeModule(identity.contexts, identity.capabilities);
      main.replaceChildren(heading(modules[route?.module]?.label ?? '工作台'), recover(error, route, retry),
        home && !retry
          ? link(pagePath(home), '返回首页', 'back') : document.createTextNode(''));
    }
  } finally {
    if (!signal.aborted) main.setAttribute('aria-busy', 'false');
  }
}

document.addEventListener('click', event => {
  const anchor = event.target.closest('a[data-route]');
  if (!anchor || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  if (anchor.href !== location.href) history.pushState(null, '', anchor.href);
  show({ focus: true });
});
window.addEventListener('popstate', () => show({ focus: true }));
show();
