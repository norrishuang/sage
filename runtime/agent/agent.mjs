import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { planTurn, renderTurn } from './governed.mjs';

const queryNames = ['inventory', 'bom', 'qualification', 'quotes'];
const templates = Object.fromEntries(queryNames.map(name =>
  [name, readFileSync(new URL('./queries/' + name + '.rq', import.meta.url), 'utf8')]));
const ids = { EAST: { A: 'I-001', B: 'I-002' }, SOUTH: { A: 'I-003' } };
const cutoff = '2026-06-15';
const sop = new Map(readFileSync(new URL('./expedited-replenishment-sop.txt', import.meta.url), 'utf8')
  .split(/\r?\n/).flatMap(line => {
    const match = /^(\d+\.\d+)\s+(.+)$/.exec(line);
    return match ? [[match[1], match[2]]] : [];
  }));
const html = readFileSync(new URL('./index.html', import.meta.url));
const requestIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const modelDisabled = () => process.env.SAGE_EXTERNAL_MODEL === 'disabled';

// Loaded on demand because only the Context image contains the MCP client.
const contextTurns = {
  'context-turn': async () => (await import('./context-agent.mjs')).runContextAgent,
  'semantic-turn': async () => (await import('./semantic-agent.mjs')).runSemanticAgent
};

export class InputError extends Error {}
export class AccessError extends Error {}
export class ModelUnavailableError extends Error {}

export function parseQuestion(question, plant) {
  const foreignPlant = plant === 'EAST' ? /华南|\bSOUTH\b/i : /华东|\bEAST\b/i;
  if (foreignPlant.test(question)) throw new AccessError('当前入口无权查询该工厂。');
  const explicit = question.toUpperCase().match(/(?:组件\s*|物料\s*)([AB])(?![A-Z0-9])/);
  const date = question.match(/(20\d\d)\s*[-年]\s*(\d{1,2})\s*[-月]\s*(\d{1,2})/);
  const businessDate = date ? [date[1], date[2].padStart(2, '0'), date[3].padStart(2, '0')].join('-') : cutoff;
  const normalized = new Date(businessDate + 'T00:00:00Z');
  if (Number.isNaN(normalized.valueOf()) || normalized.toISOString().slice(0, 10) !== businessDate) {
    throw new InputError('请输入有效的业务日期。');
  }
  return { component: explicit?.[1], businessDate };
}

export function buildQueries(plant, component) {
  if (!Object.hasOwn(ids, plant) || !Object.hasOwn(ids[plant], component)) {
    throw new InputError('没有该工厂组件的示例快照。');
  }
  return Object.fromEntries(Object.entries(templates).map(([name, source]) =>
    [name, source.replaceAll('/plant/EAST>', '/plant/' + plant + '>')
      .replaceAll('/component/A>', '/component/' + component + '>')
      .replaceAll('"I-001"', '"' + ids[plant][component] + '"')]));
}

function asRows(data) {
  if (!Array.isArray(data?.results?.bindings)) throw new Error('Invalid SPARQL result');
  return data.results.bindings.map(row =>
    Object.fromEntries(Object.entries(row).map(([k, term]) => [k, term.value])));
}

export async function runSparql(endpoint, query) {
  const result = await fetch(endpoint, { method: 'POST', body: new URLSearchParams({ query }),
    headers: { accept: 'application/sparql-results+json' }, signal: AbortSignal.timeout(60_000) });
  if (!result.ok) throw new Error('Semantic query failed');
  return asRows(await result.json());
}

export async function inferComponent(question, requestId, { fetchModel = fetch, env = process.env } = {}) {
  if (env.SAGE_EXTERNAL_MODEL === 'disabled') throw new ModelUnavailableError('外部模型已禁用。');
  const key = env.DEEPSEEK_API_KEY?.trim();
  if (!key) throw new ModelUnavailableError('缺少模型凭据。');
  if (typeof question !== 'string' || !question.trim() || question.length > 400) {
    throw new InputError('请输入 1 至 400 字的补货问题。');
  }
  const body = {
      model: env.DEEPSEEK_MODEL,
      thinking: { type: 'disabled' },
      response_format: { type: 'json_object' },
      temperature: 0,
      messages: [
        { role: 'system', content: '从合成补货示例问题识别组件。只返回 JSON 对象，例如 {"component":"A"}。组件值仅限 A、B、UNKNOWN。第一种或首个组件对应 A，第二种组件对应 B。示例：“华东工厂第一种组件的补货缺口是多少？” -> {"component":"A"}；“华东第二种组件是否缺料？” -> {"component":"B"}。遇到上述组件指代时按规则返回对应值，其他信息不改变对应关系。' },
        { role: 'user', content: question },
      ], max_tokens: 128,
  };
  let response;
  try {
    response = await fetchModel('https://api.deepseek.com/chat/completions', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify(body),
    });
  } finally {
    console.log(JSON.stringify({ event: 'sage.model.egress',
      requestId: requestIdPattern.test(requestId) ? requestId : randomUUID(),
      provider: 'deepseek', status: response?.status ?? null,
      bodyFields: Object.keys(body).sort(), messageRoles: body.messages.map(message => message.role) }));
  }
  if (!response.ok) {
    console.warn('DeepSeek request returned HTTP', response.status);
    throw new Error('Model request failed');
  }
  const choice = (await response.json()).choices?.[0];
  const content = choice?.message?.content;
  if (typeof content === 'string') {
    try {
      const component = JSON.parse(content)?.component;
      if (component === 'A' || component === 'B') return component;
      if (component === 'UNKNOWN') return undefined;
    } catch {
      // A successful HTTP status can still contain incomplete model output.
    }
  }
  const finish = ['stop', 'length', 'content_filter'].includes(choice?.finish_reason)
    ? choice.finish_reason : 'unknown';
  console.warn('DeepSeek output did not match the intent schema', { finish,
    characters: typeof content === 'string' ? content.length : 0 });
  return undefined;
}

function clause(id) {
  const text = sop.get(id);
  if (!text) throw new Error('Required SOP clause missing');
  return { document: '《加急补货 SOP》', version: '1.0', id, text };
}

function compareDecimal(left, right) {
  const parts = v => {
    const [whole, fraction = ''] = v.split('.');
    return [BigInt(whole), fraction];
  };
  const [a, x] = parts(left);
  const [b, y] = parts(right);
  if (a !== b) return a < b ? -1 : 1;
  const length = Math.max(x.length, y.length);
  return x.padEnd(length, '0').localeCompare(y.padEnd(length, '0'));
}

export async function answerQuestion({ question, useModel, plant, query, model }) {
  if (typeof question !== 'string' || !question.trim() || question.length > 400) {
    throw new InputError('请输入 1 至 400 字的补货问题。');
  }
  const parsed = parseQuestion(question, plant);
  let component = parsed.component;
  let modelStatus = 'fixed';
  let modelUnavailable = useModel === true && !model;
  // Only users of the synthetic fixture explicitly opt in to sending the question to DeepSeek.
  if (useModel === true && model) {
    try {
      const inferred = await model(question);
      component ??= inferred;
      modelStatus = inferred ? 'used' : 'fallback';
    } catch {
      modelUnavailable = true;
      modelStatus = 'fallback';
    }
  }
  if (!component && modelUnavailable) {
    throw new ModelUnavailableError('模型暂不可用。也可以明确写出组件 A 或组件 B，使用固定查询。');
  }
  if (!component) throw new InputError('请在问题中明确写出组件 A 或组件 B。');
  const queries = buildQueries(plant, component);
  const inventory = await query(queries.inventory);
  if (inventory.length !== 1) throw new InputError('缺少唯一的库存快照，无法给出补货建议。');
  const snapshot = inventory[0];
  const available = Number(snapshot.available);
  const demand = Number(snapshot.demand);
  if (!Number.isSafeInteger(available) || !Number.isSafeInteger(demand) ||
      available < 0 || demand < 0 || snapshot.available == null || snapshot.demand == null) {
    throw new Error('Invalid inventory quantities');
  }
  const shortage = Math.max(0, demand - available);
  const [bom, qualifications, quotes] = shortage > 0
    ? [await query(queries.bom), await query(queries.qualification), await query(queries.quotes)]
    : [[], [], []];
  const day = parsed.businessDate;
  const suppliers = quotes.map(quote => {
    const matching = qualifications.filter(q => q.supplier === quote.supplier);
    const valid = matching.filter(q => q.validFrom && q.validTo && q.validFrom <= day && day <= q.validTo);
    const known = matching.some(q => q.validFrom && q.validTo);
    const priced = quote.version && typeof quote.price === 'string' && /^\d+(?:\.\d+)?$/.test(quote.price);
    return { ...quote, name: matching.find(q => q.supplierName)?.supplierName,
      qualificationIds: matching.map(q => q.qualificationId),
      status: valid.length ? (priced ? 'eligible' : 'quote_missing') : (known ? 'ineligible' : 'unverified') };
  });
  const recommended = suppliers.filter(s => s.status === 'eligible')
    .sort((left, right) => compareDecimal(left.price, right.price))[0] ?? null;
  return { plant, component, businessDate: day, modelStatus, snapshot, shortage, bom, suppliers, recommended,
    clauses: ['3.1', '4.2', '5.1'].map(clause) };
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' });
  res.end(JSON.stringify(payload));
}

async function readJson(req, runtime = false) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new HttpError(415, '请使用 JSON。');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > (runtime ? 65_536 : 4096)) throw new HttpError(413, '输入过长。');
    chunks.push(chunk);
  }
  let payload;
  try { payload = JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw new InputError('请求不是有效的 JSON。'); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new InputError('需要提交一个问题。');
  if (size > 4096 && !(payload.protocol === 'sage-t9' && payload.action === 'render')) {
    if (!(payload.protocol === 'sage-t9' && ((payload.action === 'plan' && size <= 8192)
      || (payload.action === 'semantic-turn' && size <= 16_384)))) {
      throw new HttpError(413, '输入过长。');
    }
  }
  return payload;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function errorResponse(error) {
  if (error instanceof HttpError) return { status: error.status, body: { error: error.message } };
  if (error instanceof AccessError) return { status: 403, body: { error: error.message } };
  if (error instanceof InputError) return { status: 400, body: { error: error.message } };
  if (error instanceof ModelUnavailableError) return { status: 503, body: { error: error.message } };
  return { status: 502, body: { error: '语义查询暂不可用，请稍后重试。' } };
}

async function governedInvocation(payload, model) {
  const traceFields = ['protocol', 'action', 'requestId', 'plant'];
  const fields = payload.action === 'plan'
    ? [...traceFields, 'question', 'contextId', 'previous', 'useModel']
    : [...traceFields, 'plan', 'facts'];
  if (Object.keys(payload).some(key => !fields.includes(key)) ||
      typeof payload.requestId !== 'string' || !requestIdPattern.test(payload.requestId) ||
      typeof payload.plant !== 'string' || !/^[A-Z][A-Z0-9-]{0,31}$/.test(payload.plant)) {
    throw new InputError('问答步骤包含无效字段。');
  }
  const plan = payload.action === 'plan'
    ? await planTurn(payload, model ? question => model(question, payload.requestId) : undefined) : null;
  const result = payload.action === 'render' ? renderTurn(payload) : null;
  if (!plan && !result) throw new InputError('无法处理该问答步骤。');
  console.log(JSON.stringify({ event: 'sage.agentcore', requestId: payload.requestId, phase: payload.action }));
  return { status: 200, body: { backend: 'agentcore', ...(plan ? { plan } : { result }) } };
}

export function makeServer({ plant = process.env.SAGE_PLANT ?? 'EAST',
  endpoint = process.env.SAGE_SPARQL_URL ?? 'http://localhost:8081/sparql',
  model = (process.env.DEEPSEEK_API_KEY && process.env.DEEPSEEK_MODEL) ? inferComponent : undefined,
  contextUrl = process.env.SAGE_CONTEXT_URL,
  query = sparql => runSparql(endpoint, sparql), runtime = false, invoke, preview = false,
  externalModelDisabled = modelDisabled(),
} = {}) {
  if (!Object.hasOwn(ids, plant)) throw new Error('Unknown SAGE_PLANT');
  const enabledModel = externalModelDisabled ? undefined : model;
  return createServer(async (req, res) => {
    if (runtime && req.method === 'GET' && req.url === '/ping') return sendJson(res, 200, { status: 'Healthy' });
    if (!runtime && req.method === 'GET' && req.url === '/health') return sendJson(res, 200, { status: 'ok' });
    if (!runtime && req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'" });
      return res.end(html);
    }
    const path = runtime ? '/invocations' : '/api/ask';
    const previewRequest = preview && invoke && req.url === '/api/runtime-check';
    if (req.method !== 'POST' || (req.url !== path && !previewRequest)) return sendJson(res, 404, { error: '入口不存在。' });
    let requestId = randomUUID();
    let modelRequested = false;
    let result;
    try {
      const payload = await readJson(req, runtime);
      const { question, useModel, previewId } = payload;
      modelRequested = useModel === true && !Object.hasOwn(contextTurns, payload.action ?? '');
      if (runtime && typeof payload.requestId === 'string' && requestIdPattern.test(payload.requestId)) {
        requestId = payload.requestId;
      }
      if (runtime && payload.protocol === 'sage-t9' && Object.hasOwn(contextTurns, payload.action) && process.env.SAGE_CONTEXT_MCP_URL) {
        const runTurn = await contextTurns[payload.action]();
        try {
          const turn = await runTurn(payload, req.headers['x-amzn-bedrock-agentcore-runtime-custom-sageauthorization']);
          console.log(JSON.stringify({ event: 'sage.context.turn', requestId, ...turn.context }));
          result = { status: 200, body: { backend: 'agentcore', ...turn } };
        } catch (error) {
          const reason = /^(?:CONTEXT|MCP|DEEPSEEK|SEMANTIC)_[A-Z_]+$/.test(error.message) ? error.message : 'DEPENDENCY_ERROR';
          console.log(JSON.stringify({ event: 'sage.context.turn.failed', requestId, reason }));
          throw error;
        }
      } else if (runtime && payload.protocol === 'sage-t9') {
        result = await governedInvocation(payload, enabledModel);
      } else if (invoke && (!preview || previewRequest)) {
        result = await invoke({ question, useModel: modelRequested, requestId });
      } else {
        let context;
        let semanticQuery = query;
        if (runtime && contextUrl) {
          const callTool = async (path, payload) => {
            const response = await fetch(contextUrl + path, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload), signal: AbortSignal.timeout(100_000),
            });
            const value = await response.json();
            if (!response.ok) throw new HttpError(response.status === 400 ? 400 : 503,
              value.error ?? '此 Context 暂时无法回答问题。');
            return value;
          };
          context = await callTool('/resolve', { previewId });
          semanticQuery = async sparql => asRows(await callTool('/query', { id: context.id, query: sparql }));
        }
        const body = await answerQuestion({ question, useModel, plant, query: semanticQuery,
          model: enabledModel ? text => enabledModel(text, requestId) : undefined });
        if (context) body.context = context;
        result = { status: 200, body: runtime ? { ...body, backend: 'agentcore' } : body };
      }
    } catch (error) {
      result = errorResponse(error);
    }
    if (modelRequested) console.log(JSON.stringify({ event: 'sage.model.request', requestId,
      path: runtime ? 'runtime' : 'web', disabled: externalModelDisabled, status: result.status }));
    res.setHeader('x-request-id', requestId);
    // The runtime transport stays successful so business failures reach the web client intact.
    return runtime ? sendJson(res, 200, result) : sendJson(res, result.status, result.body);
  });
}

export function makeModelRelay({ infer = inferComponent, externalModelDisabled = modelDisabled() } = {}) {
  return createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/intent') return sendJson(res, 404, { error: '入口不存在。' });
    try {
      if (externalModelDisabled) throw new ModelUnavailableError('外部模型已禁用。');
      const { question, requestId } = await readJson(req);
      if (typeof question !== 'string' || !question.trim() || question.length > 400 ||
          (requestId !== undefined && (typeof requestId !== 'string' || !requestIdPattern.test(requestId)))) {
        throw new InputError('请输入 1 至 400 字的补货问题。');
      }
      return sendJson(res, 200, { component: await infer(question, requestId) ?? 'UNKNOWN' });
    } catch (error) {
      const { status, body } = errorResponse(error);
      return sendJson(res, status, body);
    }
  });
}

async function inferThroughRelay(url, question, requestId) {
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question, requestId }), signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new ModelUnavailableError('模型转接服务暂不可用。');
  const { component } = await response.json();
  return component === 'A' || component === 'B' ? component : undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runtime = process.env.SAGE_HOST_MODE === 'agentcore';
  const relayUrl = process.env.SAGE_MODEL_RELAY_URL;
  const invoke = process.env.SAGE_AGENTCORE_ARN
    ? (await import('./agentcore-client.mjs')).createRuntimeInvoker()
    : undefined;
  const options = runtime
    ? { runtime: true, model: relayUrl ? (question, requestId) => inferThroughRelay(relayUrl, question, requestId) : null }
    : { invoke, preview: process.env.SAGE_AGENTCORE_PREVIEW === 'true' };
  const listeners = [makeServer(options).listen(8080, '0.0.0.0')];
  if (!modelDisabled() && process.env.SAGE_ENABLE_MODEL_RELAY === 'true') {
    listeners.push(makeModelRelay().listen(8081, '0.0.0.0'));
  }
  process.once('SIGTERM', () => {
    for (const listener of listeners) listener.close();
  });
}
