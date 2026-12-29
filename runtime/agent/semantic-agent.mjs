// Answers one question from the approved semantic model of a Context:
// search_context -> a metric binding from the Workbench model relay -> query_metric, or when no metric answers the
// question, SQL from the relay -> execute_sql, with repair -> answer.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { clientFetch, endpoint, verify } from './context-agent.mjs';

const maxAttempts = 3;
const maxRows = 50;
const maxResultBytes = 192 * 1024;
const maxQuestionChars = 2000;
const maxCellChars = 1000;
const answerRows = 100;
const answerRowBytes = 24 * 1024;
// SQL repair cannot help with these errors, so they end the turn with an explanation.
const accessErrors = ['ACCESS_AMBIGUOUS', 'ACCESS_UNAVAILABLE', 'FORBIDDEN', 'RATE_LIMITED'];
const costErrors = ['SQL_TIMEOUT', 'SQL_SCAN_LIMIT'];
// The Workbench stops waiting for AgentCore after 105 seconds, so a turn ends before that with a result.
const turnMs = 90_000;
const retryReserveMs = 25_000;
const answerReserveMs = 5_000;

const failures = {
  SQL_TIMEOUT: '查询超过了时间限制。请缩小时间或业务范围后重试。',
  SQL_SCAN_LIMIT: '查询超过了数据扫描上限。请缩小时间或业务范围后重试。',
  SQL_SCOPE_REQUIRED: '未能生成只读取所选范围的查询。请换一种问法后重试。',
  ACCESS_AMBIGUOUS: '您同时属于多个访问组，无法确定数据权限，请联系管理员。',
  ACCESS_UNAVAILABLE: '暂时无法获取您的数据访问权限，请稍后重试。如果问题持续，请联系管理员。',
  FORBIDDEN: '您没有查询该业务范围数据的权限，请联系管理员。',
  RATE_LIMITED: '您的提问过于频繁，请稍后重试。',
  NO_QUERY: '没有与该问题匹配的已审核查询。请换一种问法，或启用模型后重试。'
};
const failureText = code => failures[code] ?? '未能生成可执行的查询。请补充业务对象、指标或时间范围后重试。';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const display = value => value === null || value === undefined ? '无' : typeof value === 'object' ? JSON.stringify(value) : String(value);
const clip = value => {
  const text = typeof value === 'object' && value !== null ? JSON.stringify(value) : value;
  return typeof text === 'string' && text.length > maxCellChars ? text.slice(0, maxCellChars) + '…' : text;
};

function capRows(rows, limit, bytes) {
  const kept = [];
  let size = 2;
  for (const row of rows.slice(0, limit)) {
    const clipped = Object.fromEntries(Object.entries(row).map(([name, value]) => [name, clip(value)]));
    size += Buffer.byteLength(JSON.stringify(clipped)) + 1;
    if (size > bytes) break;
    kept.push(clipped);
  }
  return kept;
}

// Business names for result columns, from the context the turn retrieved: metric labels and units, column
// descriptions and scope labels. Result aliases such as shortage_units match metric ids such as shortageUnits.
const compact = value => String(value).toLowerCase().replace(/[^a-z0-9]/g, '');
const shortLabel = text => {
  const head = typeof text === 'string' ? text.split(/[。；;，,（(]/)[0].trim() : '';
  return head && head.length <= 16 ? head : '';
};
export function columnLabels(context = {}) {
  const labels = new Map();
  for (const table of context.tables ?? []) {
    for (const column of table.columns ?? []) {
      if (labels.has(column.name)) continue;
      const label = shortLabel(column.description) || column.synonyms?.[0] || column.name;
      labels.set(column.name, { label, unit: column.unit, measure: column.role === 'measure', time: column.role === 'time' });
    }
  }
  for (const scope of context.scopes ?? []) {
    for (const column of Object.values(scope.columns ?? {})) labels.set(column, { label: scope.label, scope: scope.id });
  }
  for (const metric of context.metrics ?? []) {
    labels.set('metric:' + compact(metric.id), { label: metric.label, unit: metric.unit, measure: true });
  }
  return name => labels.get('metric:' + compact(name)) ?? labels.get(name) ?? { label: name };
}

const timestamp = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2}(\.\d+)?)?Z?$/;
function formatValue(value, info, scopeNames) {
  if (value === null || value === undefined || value === '') return '无';
  if (info.scope && typeof value === 'string' && scopeNames[value]) return scopeNames[value];
  if (typeof value === 'number') {
    const text = Number.isInteger(value) ? value.toLocaleString('zh-CN')
      : value.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
    return info.unit ? text + ' ' + info.unit : text;
  }
  const text = display(clip(value));
  const time = timestamp.exec(text);
  return (time ? time[1] + ' ' + time[2] : text).slice(0, 200);
}

// Used when result rows may not leave the deployment or the model answer is unavailable.
export function renderRows({ columns, rows, truncated }, verifiedQuery, { context, scopeNames = {} } = {}) {
  const note = verifiedQuery ? '以下结果来自已审核的查询「' + verifiedQuery.question + '」，请确认其与你的问题一致。\n' : '';
  if (!rows.length) return note + '查询没有返回记录。';
  const label = columnLabels(context);
  const described = columns.map(({ name }) => ({ name, ...label(name) }));
  // Measures are numbers, either by their column role or by their values.
  const measures = described.filter(column => column.measure || rows.every(row => typeof row[column.name] === 'number'));
  const allKeys = described.filter(column => !measures.includes(column));
  const keys = allKeys.slice(0, 6);
  const hidden = allKeys.length - keys.length + Math.max(0, measures.length - 6);
  const part = (row, column) => column.label + ' ' + formatValue(row[column.name], column, scopeNames);
  const line = row => {
    const head = keys.map(column => column.scope ? formatValue(row[column.name], column, scopeNames) : part(row, column)).join('，');
    const body = measures.slice(0, 6).map(column => part(row, column)).join('，');
    return head && body ? head + '：' + body : head || body;
  };
  const shown = rows.slice(0, 5);
  const sections = (context?.sections ?? []).slice(0, 2)
    .map(({ title, sectionId, sectionTitle }) => '《' + title + '》' + sectionId + (sectionTitle ? ' ' + sectionTitle : ''));
  const basis = sections.length ? '\n依据：' + sections.join('；') + '。' : '';
  if (rows.length === 1 && !truncated) return note + line(rows[0]) + '。' + (hidden ? '其余 ' + hidden + ' 列见结果表。' : '') + basis;
  const count = truncated ? '结果超过返回上限，以下为前 ' + rows.length + ' 条中的 ' + shown.length + ' 条：'
    : '共 ' + rows.length + ' 条结果' + (rows.length > shown.length ? '，以下为前 ' + shown.length + ' 条' : '') + '：';
  const more = rows.length > shown.length || hidden ? '\n' + (hidden ? '其余 ' + hidden + ' 列' : '')
    + (rows.length > shown.length ? (hidden ? '和' : '') + '其余记录' : '') + '见结果表。' : '';
  return note + count + '\n' + shown.map(row => '· ' + line(row)).join('\n') + more + basis;
}

// The tools enforce the caller's grants. A turn is also bound to the scope the user selected, which can be narrower.
function outsideFocus(check, focus) {
  for (const [table, scopes] of Object.entries(check.scopes ?? {})) {
    for (const [scope, values] of Object.entries(scopes)) {
      if (!Object.hasOwn(focus, scope)) continue;
      if (!Array.isArray(values) || !values.every(value => focus[scope].includes(value))) {
        return { code: 'SQL_SCOPE_REQUIRED', message: 'Filter the listed table by the required scope values.', table, allowed: focus[scope] };
      }
    }
  }
  return null;
}

// A turn without a result. The revision is null when search_context refused the caller.
function failedTurn(turn, { errorCode, explanation, sql = null, model = null, evidence = { tables: [], sections: [], metrics: [] } }) {
  return { context: { ...turn, ...(errorCode ? { errorCode } : {}) }, result: { status: 'failed',
    answer: explanation || failureText(errorCode), revision: turn.revision, sql, queryExecutionId: null, columns: [], rows: [],
    truncated: false, evidence, model } };
}

// The last answered turn of the conversation: its questions, oldest first, and its SQL when it is still valid.
function checkPrevious(previous) {
  if (previous === undefined) return undefined;
  const { questions, sql, rowCount } = isObject(previous) ? previous : {};
  verify(Array.isArray(questions) && questions.length && questions.length <= 3
    && questions.every(item => typeof item === 'string' && item.trim() && item.length <= 500)
    && (sql === undefined || (typeof sql === 'string' && sql.trim() && sql.length <= 20_000))
    && (rowCount === undefined || (Number.isInteger(rowCount) && rowCount >= 0)), 'SEMANTIC_REQUEST');
  return { questions, ...(sql ? { sql, rowCount } : {}) };
}

function checkRequest({ contextId, question, focus = {}, previous, useModel, scopeNames = {}, target }) {
  verify(typeof contextId === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(contextId)
    && typeof question === 'string' && question.trim() && question.length <= maxQuestionChars
    && typeof useModel === 'boolean' && isObject(focus)
    && Object.values(focus).every(values => Array.isArray(values) && values.length && values.every(value => typeof value === 'string')),
  'SEMANTIC_REQUEST');
  verify(isObject(scopeNames) && Object.keys(scopeNames).length <= 50 && Object.entries(scopeNames)
    .every(([id, name]) => /^[A-Z][A-Z0-9-]{0,31}$/.test(id) && typeof name === 'string' && name.length <= 100), 'SEMANTIC_REQUEST');
  // Editors can ask about the draft revision. The Workbench checks that right on every tool and relay call.
  verify(target === undefined || target === 'draft', 'SEMANTIC_REQUEST');
  // Only the model can interpret a follow-up. Without it, each question stands alone.
  return { contextId, question, focus, useModel, scopeNames, revisionOf: target ? { target } : {}, previous: useModel ? checkPrevious(previous) : undefined };
}

export async function runSemanticAgent(payload, authorization, { url = endpoint, fetchImpl = clientFetch, now = Date.now } = {}) {
  const { contextId, question, focus, useModel, previous, scopeNames, revisionOf } = checkRequest(payload);
  verify(url?.protocol === 'https:' && url.pathname === '/mcp', 'MCP_CONFIGURATION');
  verify(typeof authorization === 'string' && /^Bearer [A-Za-z0-9_.-]{1,8192}$/i.test(authorization), 'MCP_AUTH');
  const deadline = now() + turnMs;
  const within = limit => Math.max(1, Math.min(limit, deadline - now()));
  const headers = { authorization };
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers }, fetch: fetchImpl });
  const client = new Client({ name: 'sage-agentcore', version: '1.0.0' });

  async function relay(action, body, timeoutMs) {
    const target = new URL('/internal/model/semantic-' + action, url);
    target.port = '8443';
    const response = await fetchImpl(target, { method: 'POST', redirect: 'error',
      headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ ...body, ...revisionOf }), signal: AbortSignal.timeout(within(timeoutMs)) });
    if ([404, 429].includes(response.status)) {
      await response.body?.cancel();
      return response.status === 429 ? { rateLimited: true } : null;
    }
    verify(response.ok, 'SEMANTIC_MODEL');
    const value = await response.json();
    verify(value.revision === body.revision && value.provider === 'deepseek' && typeof value.model === 'string', 'SEMANTIC_MODEL');
    return value;
  }

  try {
    await client.connect(transport, { timeout: within(15_000) });
    // A follow-up rarely repeats the business terms, so the earlier questions help to find its tables.
    const search = [question, ...(previous?.questions ?? []).toReversed()].join('\n').slice(0, maxQuestionChars);
    const found = await client.callTool({ name: 'search_context', arguments: { contextId, question: search, ...revisionOf } }, undefined, { timeout: within(20_000) });
    const context = found.structuredContent;
    const refuse = (errorCode, revision) => failedTurn({ protocol: 'mcp', revision,
      sqlProvider: useModel ? 'deepseek' : 'verified-query', attempts: 0 }, { errorCode });
    if (found.isError && accessErrors.includes(context?.error?.code)) return refuse(context.error.code, null);
    verify(!found.isError && context?.contextId === contextId && /^[a-f0-9]{64}$/.test(context.revision), 'MCP_CONTEXT');
    const { revision } = context;
    // The selected scope can come from a grant that the caller's data role does not cover.
    if (Object.entries(focus).some(([scope, values]) => Object.hasOwn(context.allowedScopeValues ?? {}, scope)
      && !values.every(value => context.allowedScopeValues[scope].includes(value)))) return refuse('FORBIDDEN', revision);

    // Returns { result } or { error } for errors the model can repair or the user must see. Everything else throws.
    async function execute(sql) {
      const response = await client.callTool({ name: 'execute_sql', arguments: { contextId, sql, revision, ...revisionOf } }, undefined,
        { timeout: within(45_000) });
      const value = response.structuredContent;
      if (response.isError) {
        const error = value?.error;
        verify(/^SQL_[A-Z_]{1,40}$/.test(error?.code) || accessErrors.includes(error?.code), error?.code === 'RELEASE_STALE' ? 'MCP_RELEASE' : 'MCP_QUERY');
        return { error };
      }
      verify(value?.contextId === contextId && value.revision === revision && Array.isArray(value.columns) && Array.isArray(value.rows)
        && isObject(value.check) && Array.isArray(value.check.tables)
        && /^[a-f0-9-]{36}$/.test(value.queryExecutionId), 'MCP_QUERY');
      const error = outsideFocus(value.check, focus);
      return error ? { error } : { result: value };
    }

    // Returns { result, binding, model, answerWithModel } when a defined metric answers the question, { error } for errors
    // that end the turn, or { fallback } with the reason to write SQL instead. Only the Workbench checks a binding.
    async function queryMetric() {
      const bound = await relay('bind', { contextId, question, focus, revision, ...(previous ? { previous } : {}) }, 20_000)
        .catch(() => ({ failed: true }));
      // A Workbench without the bind action answers 404, like one without a model.
      if (!bound) return {};
      if (bound.rateLimited || bound.failed) return { fallback: bound.rateLimited ? 'RATE_LIMITED' : 'BIND_UNAVAILABLE' };
      const { binding } = bound;
      // The relay audit record keeps the exact reason a binding was refused.
      if (!isObject(binding) || !Array.isArray(binding.metrics) || !binding.metrics.length) {
        return { fallback: ['none', 'no_metric'].includes(bound.reason) ? 'NO_BINDING' : 'BINDING_REJECTED' };
      }
      attempts++;
      const response = await client.callTool({ name: 'query_metric', arguments: { contextId, revision, ...binding,
        ...(Object.keys(focus).length ? { scopeValues: focus } : {}), ...revisionOf } }, undefined, { timeout: within(45_000) });
      const value = response.structuredContent;
      if (response.isError) {
        const code = value?.error?.code;
        verify(code !== 'RELEASE_STALE', 'MCP_RELEASE');
        return accessErrors.includes(code) ? { error: value.error }
          : { fallback: /^(?:METRIC|SQL)_[A-Z_]{1,40}$/.test(code) ? code : 'MCP_QUERY' };
      }
      verify(value?.contextId === contextId && value.revision === revision && Array.isArray(value.columns) && Array.isArray(value.rows)
        && isObject(value.check) && Array.isArray(value.check.tables) && typeof value.sql === 'string' && Array.isArray(value.metrics)
        && /^[a-f0-9-]{36}$/.test(value.queryExecutionId), 'MCP_QUERY');
      if (outsideFocus(value.check, focus)) return { fallback: 'SQL_SCOPE_REQUIRED' };
      return { result: value, binding, model: bound.model, answerWithModel: bound.answerWithModel === true };
    }

    const previousAttempts = [];
    let sqlProvider = useModel ? 'deepseek' : 'verified-query';
    let attempts = 0;
    let sql = null;
    let model = null;
    let answerWithModel = false;
    let verifiedQuery;
    let result;
    let errorCode;
    let explanation;
    let metricQuery;
    let metricFallback;
    let ended = false;

    if (useModel && context.metrics?.length) {
      const outcome = await queryMetric();
      if (outcome.result) {
        sqlProvider = 'metric';
        ({ result, model, answerWithModel } = outcome);
        ({ sql } = result);
        const { metrics, groupBy, filters, timeRange } = outcome.binding;
        metricQuery = { metrics, ...(groupBy ? { groupBy } : {}), ...(filters ? { filters } : {}), ...(timeRange ? { timeRange } : {}) };
      } else if (outcome.error) {
        sqlProvider = 'metric';
        errorCode = outcome.error.code;
        ended = true;
      } else {
        metricFallback = outcome.fallback;
        // SQL generation needs the time a repair would.
        if (attempts && deadline - now() < retryReserveMs) {
          errorCode = metricFallback;
          ended = true;
        }
      }
    }

    while (!result && !ended && attempts < maxAttempts) {
      if (sqlProvider === 'deepseek') {
        const generated = await relay('sql', { contextId, question, focus, revision, previousAttempts,
          ...(previous ? { previous } : {}) }, 32_000);
        if (generated?.rateLimited) {
          errorCode = 'RATE_LIMITED';
          break;
        }
        if (generated) {
          ({ model } = generated);
          answerWithModel = generated.answerWithModel === true;
          if (generated.sql === null) {
            explanation = generated.explanation;
            break;
          }
          if (previousAttempts.some(attempt => attempt.sql === generated.sql)) break;
          ({ sql } = generated);
        } else {
          // The relay answers 404 when this deployment has no model.
          verify(!attempts, 'SEMANTIC_MODEL');
          sqlProvider = 'verified-query';
        }
      }
      if (sqlProvider === 'verified-query') {
        const best = context.matched?.find(({ kind }) => kind === 'verifiedQuery');
        // The earlier questions took part in this match, so it may not answer a follow-up.
        verifiedQuery = previous ? undefined : context.verifiedQueries?.find(({ id }) => id === best?.id);
        if (!verifiedQuery) {
          errorCode = 'NO_QUERY';
          break;
        }
        ({ sql } = verifiedQuery);
      }
      attempts++;
      const outcome = await execute(sql);
      ({ result } = outcome);
      errorCode = outcome.error?.code;
      if (result || sqlProvider === 'verified-query' || accessErrors.includes(errorCode)) break;
      previousAttempts.push({ sql, error: outcome.error });
      if (previousAttempts.filter(({ error }) => costErrors.includes(error.code)).length > 1
        || (attempts < maxAttempts && deadline - now() < retryReserveMs)) break;
    }

    const tables = result?.check.tables ?? [];
    const evidence = {
      tables,
      sections: context.sections ?? [],
      metrics: metricQuery ? result.metrics.map(({ id, label, unit }) => ({ id, label, ...(unit ? { unit } : {}) }))
        : (context.metrics ?? []).filter(({ source }) => tables.includes(source))
          .map(({ id, label, unit }) => ({ id, label, ...(unit ? { unit } : {}) })),
      ...(metricQuery ? { metricQuery } : {}),
      ...(verifiedQuery ? { verifiedQuery: { id: verifiedQuery.id, question: verifiedQuery.question } } : {})
    };
    const turn = { protocol: 'mcp', revision, sqlProvider, attempts, ...(metricFallback ? { metricFallback } : {}) };
    if (!result) return failedTurn(turn, { errorCode, explanation, sql, model, evidence });

    const { columns, queryExecutionId } = result;
    // An aggregate over no rows returns one row of nulls.
    const empty = result.rows.every(row => Object.values(row).every(value => value === null));
    let answer;
    if (answerWithModel && !empty && deadline - now() > answerReserveMs) {
      const sent = capRows(result.rows, answerRows, answerRowBytes);
      const written = sent.length ? await relay('answer', { contextId, question, revision, columns, rows: sent, sql,
        truncated: result.truncated || sent.length < result.rows.length }, 22_000).catch(() => null) : null;
      if (typeof written?.answer === 'string' && written.answer.trim()) ({ answer } = written);
    }
    const rows = capRows(result.rows, maxRows, maxResultBytes);
    return { context: turn, result: { status: empty ? 'no_records' : 'answered',
      answer: answer ?? renderRows(empty ? { ...result, rows: [] } : result, verifiedQuery, { context, scopeNames }), revision, sql, queryExecutionId,
      columns, rows, truncated: result.truncated || rows.length < result.rows.length, evidence, model } };
  } finally {
    await client.close();
  }
}
