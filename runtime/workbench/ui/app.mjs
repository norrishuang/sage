import { allowedDomains, contextPath, homeModule, modules, navigation as navigationFor, pagePath, parseRoute } from './routes.mjs';
import { domainPicker, el, facts, grantScope, heading, icon, link, plantName, problem, problemText,
  rememberPlants, roleNames, state, timestamp } from './views.mjs';
import { copyBlock } from './parts.mjs';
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
// Signs in. Conversations another user left in this tab are removed.
function adopt(sessionData) {
  identity = withModules(sessionData);
  forgetConversations(chatOwner());
}

const domainApi = (domain, path) => '/v1/contexts/' + encodeURIComponent(domain.id) + '/' + path;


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
  const active = route?.module;
  const anchor = module => {
    const item = link(pagePath(module), [icon(modules[module].icon), modules[module].label]);
    if (module === active) item.setAttribute('aria-current', route.id ? 'location' : 'page');
    return item;
  };
  nav.replaceChildren(...(identity ? navigationFor(contexts, identity.capabilities) : []).map(anchor));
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
    forgetConversations();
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

const semanticStatus = { answered: '回答', no_records: '无记录', failed: '未能完成查询' };
const statusTone = { no_records: ' access-warning', failed: ' access-blocked' };
const cellText = value => value === null || value === undefined ? '—' : typeof value === 'object' ? JSON.stringify(value) : String(value);
const providerName = ({ context, model }) => context.sqlProvider === 'metric' ? '确定性指标'
  : context.sqlProvider === 'deepseek' ? '模型生成 SQL · DeepSeek' + (model ? ' · ' + model : '') : '已审核查询';
const metricIds = ({ context, evidence }) => context.sqlProvider === 'metric' ? evidence.metricQuery?.metrics.join('、') : undefined;

// A turn that ended in an error, with its code. INTERRUPTED: the page was left before the answer arrived.
function turnProblem({ code, requestId }) {
  const [title, message] = code === 'INTERRUPTED' ? ['未收到回答', '回答返回前页面已离开或刷新。请重试此问题。']
    : code === 'CONVERSATION_EXPIRED' ? ['对话已过期', '服务端不再保留此会话的上下文。请在新会话中重新提问，之前的问答届时会清空。']
      : problemText(code);
  return el('div', { class: 'problem' }, el('strong', {}, title), el('p', {}, message),
    el('small', {}, '错误码 ' + (code ?? 'UNKNOWN') + (requestId ? ' · 请求 ID ' + requestId : '')));
}

// What the conversation shows of a turn. The table, SQL and basis are in the detail panel.
// Every value becomes a text node.
function answerSummary({ result, error }, domains) {
  if (error) return turnProblem(error);
  if (result.status === 'clarification_required') {
    return [el('div', { class: 'answer-label' }, el('span', { class: 'badge access-warning' }, '请补充问题范围')),
      el('p', { class: 'conclusion' }, result.clarification)];
  }
  const draft = result.view === 'draft';
  const name = domains.find(domain => domain.id === result.contextId)?.name ?? result.contextId;
  const code = result.context.errorCode;
  const [lead] = result.answer.split('\n', 1);
  return [el('div', { class: 'answer-label' }, el('span', { class: 'badge' + (statusTone[result.status] ?? '') }, semanticStatus[result.status]),
    el('span', { class: 'badge' }, providerName(result)),
    result.revision && el('span', { class: 'badge' + (draft ? ' access-warning' : '') },
      (draft ? '草稿修订 ' : '已生效修订 ') + result.revision.slice(0, 12))),
  el('p', { class: 'answer-text' }, el('strong', { class: 'conclusion' }, lead), result.answer.slice(lead.length)),
  el('p', { class: 'answer-meta' }, [name, plantName(result.plant)].filter(Boolean).join(' · ')),
  result.status === 'failed' && (code || result.requestId) && el('p', { class: 'answer-code' },
    [code && '错误码 ' + code, result.requestId && '请求 ID ' + result.requestId].filter(Boolean).join(' · '))];
}

const detailSection = (title, ...nodes) => el('section', { class: 'detail-section' }, el('h3', {}, title), ...nodes);

function resultSection({ status, columns, rows, truncated, restrictedTables }) {
  return detailSection('查询结果',
    rows.length > 0 ? el('div', { class: 'metric-table-scroll', role: 'region', 'aria-label': '查询结果', tabindex: 0 },
      el('table', { class: 'semantic-table' },
        el('thead', {}, el('tr', {}, columns.map(column => el('th', { scope: 'col' }, column.name)))),
        el('tbody', {}, rows.map(row => el('tr', {}, columns.map(column => el('td', {}, cellText(row[column.name]))))))))
      : el('p', { class: 'muted' }, status === 'failed' ? '查询未完成，没有结果。' : '查询没有返回记录。'),
    truncated && el('p', { class: 'muted' }, '结果较多，仅显示前 ' + rows.length + ' 行。'),
    restrictedTables?.length > 0 && el('p', { class: 'muted' },
      '以下草稿表因尚未确认行级权限或不在已挂载的数据源中，未参与回答：' + restrictedTables.join('、')));
}

function answerDetail({ question, result, error }) {
  if (error) {
    return [detailSection('依据', el('p', { class: 'muted' }, '此问题没有得到回答，因此没有查询结果、SQL 或引用条款。'),
      facts([['问题', question], ['错误码', el('code', {}, error.code ?? 'UNKNOWN')],
        ['请求 ID', error.requestId && el('code', {}, error.requestId)]]))];
  }
  if (result.status === 'clarification_required') {
    return [detailSection('依据', el('p', { class: 'muted' }, '范围确认前没有查询数据。补充范围后，新的回答会显示查询结果和依据。'),
      facts([['请求 ID', result.requestId && el('code', {}, result.requestId)]]))];
  }
  const { evidence, context } = result;
  const provider = providerName(result);
  const metrics = metricIds(result);
  return [resultSection(result),
    result.sql && detailSection(metrics ? '编译 SQL' : 'SQL', metrics && el('p', { class: 'muted' }, '指标 ID ', el('code', {}, metrics)),
      copyBlock(result.sql, 'copy-sql', 'SQL 语句')),
    evidence.sections.length > 0 && detailSection('相关 SOP 条款', el('ul', { class: 'answer-evidence' }, evidence.sections.map(section =>
      el('li', {}, el('h4', {}, [section.title, section.sectionId, section.sectionTitle].filter(Boolean).join(' · ')),
        section.summary && el('p', { class: 'citation-text' }, section.summary))))),
    detailSection('依据', facts([
      ['模型修订', result.revision && el('code', { title: result.revision }, result.revision.slice(0, 12))],
      ['批准时间', timestamp(result.approvedAt)], ['草稿更新时间', timestamp(result.draftUpdatedAt)],
      ['Athena 执行 ID', result.queryExecutionId && el('code', {}, result.queryExecutionId)],
      ['查询方式', provider], ['执行链路', ['AgentCore', 'MCP', provider, 'Athena'].join(' · ')], ['指标 ID', metrics],
      ['查询次数', context.attempts], ['数据表', evidence.tables.join('、')],
      ['相关指标', evidence.metrics.map(metric => metric.label + (metric.unit ? '（' + metric.unit + '）' : '')).join('、')],
      ['已审核查询', evidence.verifiedQuery?.question], ['错误码', context.errorCode && el('code', {}, context.errorCode)]]),
    result.requestId && el('small', { class: 'muted' }, '请求 ID ' + result.requestId))];
}

// Conversations of this browser tab, one entry per user and Context. An approved and a draft conversation are kept
// apart, since a conversation stays with one revision. Losing the session, or another user signing in, removes them.
const chatPrefix = 'sage.chat.v1:';
const chatOwner = () => identity && JSON.stringify([identity.issuer ?? null, identity.subject]);
const chatKey = context => chatPrefix + chatOwner() + ':' + (context?.id ?? '');

function browserStore() {
  try { return globalThis.sessionStorage ?? null; } catch { return null; }
}

function forgetConversations(keep) {
  const store = browserStore();
  if (!store) return;
  const keys = Array.from({ length: store.length }, (_, index) => store.key(index));
  for (const key of keys) {
    if (key?.startsWith(chatPrefix) && !(keep && key.startsWith(chatPrefix + keep + ':'))) store.removeItem(key);
  }
}

function readChat(context) {
  try {
    const saved = JSON.parse(browserStore()?.getItem(chatKey(context)) ?? 'null');
    return saved && typeof saved === 'object' ? saved : {};
  } catch { return {}; }
}

function writeChat(context, target, { conversationId, turns, dropped }) {
  const store = browserStore();
  if (!store || !identity) return;
  const entry = { ...readChat(context), target };
  const kept = turns.map(({ question, optionId, result, error }) => ({ question, optionId, result, error }));
  // The storage is a few MB. When it is full, the oldest turns are left out and the page says so after a reload.
  for (;;) {
    entry[target] = { conversationId, turns: kept, dropped: dropped + turns.length - kept.length };
    try {
      return store.setItem(chatKey(context), JSON.stringify(entry));
    } catch {
      if (!kept.length) return store.removeItem(chatKey(context));
      kept.shift();
    }
  }
}

// selected: the Context every question goes to. Without it, /v1/ask finds the Context in the question.
// embedded: the page is the 试问 tab of that Context, which has its own heading.
function questionPage(route, domains, signal, { picker, selected, embedded = false } = {}) {
  const title = '你想了解什么？';
  const description = selected ? '问题只在「' + selected.name + '」中查询。' : '用业务语言提问，查看已生效口径和回答依据。';
  const questions = [...new Set((selected ? [selected] : domains).flatMap(item => item.exampleQuestions))];
  const input = el('textarea', { id: 'question', name: 'question', maxlength: 2000, rows: 2,
    placeholder: '输入你的业务问题', required: true, oninput: () => { selection = null; } });
  // Editors can check a draft before its review. A conversation stays with one revision.
  const target = embedded && semanticAccess(selected).edit ? el('select', { name: 'target', onchange: () => {
    load();
    save();
  } }, el('option', { value: 'approved' }, '已生效修订'), el('option', { value: 'draft' }, '当前草稿')) : null;
  if (target) target.value = readChat(selected).target === 'draft' ? 'draft' : 'approved';
  const send = el('button', { type: 'submit', class: 'primary' }, '发送问题', icon('arrow'));
  const restart = el('button', { type: 'button', class: 'secondary', 'data-action': 'new-conversation', onclick: startOver }, '新会话');
  const form = el('form', { class: 'composer', onsubmit: event => { event.preventDefault(); query(); } },
    (picker || target) && el('div', { class: 'composer-options' }, picker,
      target && el('label', { class: 'revision-choice' }, '回答依据', target)),
    el('label', { for: 'question', class: 'visually-hidden' }, '业务问题'),
    el('div', { class: 'composer-entry' }, input, el('div', { class: 'composer-actions' }, restart, send)));

  const examples = questions.length > 0 ? el('section', { class: 'examples', 'aria-labelledby': 'examples-title' },
    el('h2', { id: 'examples-title' }, '示例问题'),
    el('div', { class: 'suggestions' }, questions.map(question => el('button', {
      type: 'button', onclick: () => { if (!busy) fill(question); }
    }, question, icon('arrow'))))) : el('p', { class: 'muted' }, '在下方输入业务问题，开始对话。');
  const missing = el('p', { class: 'muted', hidden: true });
  const list = el('ol', { class: 'turns' });
  const log = el('section', { class: 'conversation', role: 'log', 'aria-label': '对话', 'aria-live': 'polite', 'aria-relevant': 'additions text' },
    examples, missing, list);

  const detailTitle = el('p', { class: 'detail-question' });
  const detailBody = el('div', { class: 'detail-body', id: 'answer-detail-body' });
  const detailStatus = el('p', { class: 'visually-hidden', role: 'status' });
  // Shown on narrow windows only, where the panel is a collapsible area between the conversation and the composer.
  const toggle = el('button', { type: 'button', class: 'secondary detail-toggle', 'aria-controls': 'answer-detail-body',
    onclick: () => expand(toggle.getAttribute('aria-expanded') !== 'true') });
  const detail = el('aside', { class: 'answer-detail', 'aria-label': '回答详情' },
    el('div', { class: 'detail-head' }, el('h2', {}, '回答详情'), toggle, detailTitle), detailBody, detailStatus);

  let busy = false;
  let conversationId;
  let selection;
  let turns = [];
  let dropped = 0;
  let shown;

  function expand(open) {
    detail.setAttribute('data-open', open);
    toggle.setAttribute('aria-expanded', open);
    toggle.textContent = open ? '收起详情' : '展开详情';
  }

  function fill(question, optionId) {
    selection = optionId ? { question, optionId } : null;
    input.value = question;
    input.focus();
  }

  const save = () => writeChat(selected, target?.value ?? 'approved', { conversationId, turns, dropped });

  // Failed and unanswered turns can be selected too: the panel then shows what is known about them.
  function select(turn, { announce = true } = {}) {
    shown = turn;
    for (const { card } of turns) card?.removeAttribute('aria-current');
    turn?.card.setAttribute('aria-current', 'true');
    const number = turns.indexOf(turn) + 1;
    detailTitle.textContent = turn ? '第 ' + number + ' 轮 · ' + turn.question : '';
    detailBody.replaceChildren(...(turn ? answerDetail(turn).filter(Boolean)
      : [el('p', { class: 'muted' }, '选择一条回答，在这里查看查询结果、SQL、SOP 条款和依据。')]));
    detailBody.scrollTop = 0;
    detailStatus.textContent = turn && announce ? '回答详情已更新为第 ' + number + ' 轮。' : '';
  }

  // The turn starts at the top of the view when it is long, otherwise the list ends at the composer.
  const reveal = turn => { if (turn) log.scrollTop = turn.node.offsetTop - 8; };

  const pick = turn => {
    select(turn);
    expand(true);
  };

  function draw(turn) {
    turn.card = turn.result || turn.error ? el('article', { class: 'answer', tabindex: 0, 'aria-label': '回答：' + turn.question,
      'aria-describedby': 'turn-hint', onclick: () => pick(turn), onkeydown: event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        pick(turn);
      } }, answerSummary(turn, domains)) : undefined;
    turn.node.replaceChildren(el('p', { class: 'asked' }, el('span', { class: 'visually-hidden' }, '问题：'), turn.question),
      turn.card ?? el('p', { class: 'loading' }, '正在读取业务数据…'));
    turn.node.append(...[turnActions(turn)].filter(Boolean));
  }

  function turnActions(turn) {
    const { result, error, question, optionId } = turn;
    if (error?.code === 'CONVERSATION_EXPIRED') {
      return el('div', { class: 'suggestions' }, el('button', { type: 'button', class: 'secondary', 'data-action': 'ask-again', onclick: () => {
        if (busy) return;
        startOver();
        fill(question);
      } }, '在新会话中提问'));
    }
    // A refused question stays refused, so it has no retry.
    if (error && error.code !== 'FORBIDDEN') {
      return el('div', { class: 'suggestions' }, el('button', { type: 'button', class: 'secondary', 'data-action': 'retry', onclick: () => {
        if (busy) return;
        turns = turns.filter(item => item !== turn);
        turn.node.remove();
        input.focus();
        query(question, optionId);
      } }, '重试'));
    }
    if (!result?.options?.length || turn !== turns.at(-1)) return null;
    return el('div', { class: 'suggestions' }, result.options.map(option => {
      const reply = option.reply ?? [option.plantName, option.contextName].filter(Boolean).join('');
      return el('button', { type: 'button', class: 'secondary', onclick: () => {
        if (!busy) fill(conversationId ? reply : reply + '：' + question, option.optionId);
      } }, option.label ?? [option.contextName, option.plantName].filter(Boolean).join(' · '));
    }));
  }

  function add(turn) {
    const last = turns.at(-1);
    turns.push(turn);
    turn.node = el('li', { class: 'question-turn' });
    // Only the latest clarification can still be answered.
    if (last?.result?.options) draw(last);
    if (last && last === shown) last.card?.setAttribute('aria-current', 'true');
    draw(turn);
    list.append(turn.node);
  }

  function refresh() {
    examples.hidden = turns.length > 0;
    restart.hidden = !turns.length;
    missing.hidden = !dropped;
    missing.textContent = dropped ? '浏览器存储空间不足，较早的 ' + dropped + ' 轮问答未保留。' : '';
    input.placeholder = turns.at(-1)?.result?.status === 'clarification_required' ? '输入简短回复' : conversationId ? '继续追问' : '输入你的业务问题';
  }

  // Shows the conversation this tab kept for the current user, Context and revision.
  function load() {
    const saved = readChat(selected)[target?.value ?? 'approved'];
    conversationId = saved?.conversationId;
    dropped = saved?.dropped ?? 0;
    turns = [];
    list.replaceChildren();
    // A Context the user has lost since then is not shown again.
    for (const { question, optionId, result, error } of saved?.turns ?? []) {
      if (result?.contextId && !domains.some(domain => domain.id === result.contextId)) continue;
      add({ question, optionId, result, error: result ? undefined : error ?? { code: 'INTERRUPTED' } });
    }
    selection = null;
    refresh();
    select(turns.at(-1), { announce: false });
    reveal(turns.at(-1));
  }

  function startOver() {
    conversationId = undefined;
    dropped = 0;
    turns = [];
    list.replaceChildren();
    refresh();
    select(undefined);
    expand(false);
    save();
    fill('');
  }

  async function query(question = input.value.trim(), optionId = selection?.question === question ? selection.optionId : undefined) {
    if (!question || busy) return;
    busy = true;
    const turn = { question, optionId };
    add(turn);
    refresh();
    reveal(turn);
    save();
    input.value = '';
    input.readOnly = restart.disabled = true;
    if (target) target.disabled = true;
    send.setAttribute('aria-disabled', 'true');
    try {
      if (!identity) {
        adopt(await api('/v1/me', signal));
        if (signal.aborted) return;
        renderChrome(route, homeModule(identity.contexts, identity.capabilities));
        const authorized = allowedDomains(identity.contexts, 'playground');
        if (!authorized.length || (embedded && !authorized.some(item => item.id === selected.id))) {
          throw new RequestError('FORBIDDEN');
        }
      }
      const result = await api('/v1/ask', signal, { question, ...(selected && { contextId: selected.id }),
        ...(target?.value === 'draft' && { target: 'draft' }), ...(conversationId && { conversationId }),
        ...(conversationId && optionId && { optionId }) });
      if (signal.aborted) return;
      conversationId = result.conversationId;
      turn.result = result;
      selection = null;
    } catch (error) {
      if (signal.aborted) return;
      if (error.code === 'UNAUTHENTICATED') {
        conversationId = undefined;
        dropped = 0;
        turns = [turn];
        list.replaceChildren(turn.node);
        clearSession(error, route);
      }
      turn.error = { code: error.code, requestId: error.requestId };
      // The question goes back to the composer, to be corrected there.
      input.value = question;
      if (optionId) selection = { question, optionId };
    } finally {
      if (!signal.aborted) {
        busy = false;
        input.readOnly = restart.disabled = false;
        if (target) target.disabled = false;
        send.removeAttribute('aria-disabled');
        draw(turn);
        refresh();
        select(turn);
        reveal(turn);
        save();
      }
    }
  }

  expand(false);
  load();
  // The page is attached after this function returns, so the list scrolls to its end at its first layout.
  if (globalThis.ResizeObserver) {
    const observer = new ResizeObserver(() => {
      if (!log.clientHeight) return;
      reveal(turns.at(-1));
      observer.disconnect();
    });
    observer.observe(log);
  }

  return el('div', { class: 'playground' },
    embedded ? el('p', { class: 'muted playground-note' }, target ? '问题只在此 Context 中查询。用草稿试问不影响生效修订，数据权限与正式问答相同。'
      : '问题只在此 Context 中查询，回答使用当前生效修订。')
      : heading(title, description),
    el('p', { class: 'visually-hidden', id: 'turn-hint' }, '按回车在回答详情中查看查询结果、SQL 和依据。'),
    el('div', { class: 'chat' }, log, detail, form));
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
      adopt(sessionData);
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
    if (!route) {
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

      content = questionPage(route, domains, signal, { selected: selected === null ? undefined : filtered[0],
        picker: domainPicker('playground', domains, selected ?? undefined) });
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