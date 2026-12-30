// The AgentCore Context agent. The Workbench sends each Playground turn over an approved semantic model here;
// the agent answers it through the Context MCP tools of the Workbench (see semantic-agent.mjs).
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const requestIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
// Loaded on demand so the server starts without the MCP client.
const runSemanticTurn = async (...args) => (await import('./semantic-agent.mjs')).runSemanticAgent(...args);

export class InputError extends Error {}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' });
  res.end(JSON.stringify(payload));
}

async function readJson(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new HttpError(415, '请使用 JSON。');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65_536) throw new HttpError(413, '输入过长。');
    chunks.push(chunk);
  }
  let payload;
  try { payload = JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw new InputError('请求不是有效的 JSON。'); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new InputError('需要提交一个问题。');
  if (size > 16_384) throw new HttpError(413, '输入过长。');
  return payload;
}

function errorResponse(error) {
  if (error instanceof HttpError) return { status: error.status, body: { error: error.message } };
  if (error instanceof InputError) return { status: 400, body: { error: error.message } };
  return { status: 502, body: { error: '语义查询暂不可用，请稍后重试。' } };
}

// Serves GET /ping and POST /invocations, the AgentCore HTTP contract.
export function makeServer({ runTurn = runSemanticTurn, mcpUrl = () => process.env.SAGE_CONTEXT_MCP_URL } = {}) {
  return createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/ping') return sendJson(res, 200, { status: 'Healthy' });
    if (req.method !== 'POST' || req.url !== '/invocations') return sendJson(res, 404, { error: '入口不存在。' });
    let requestId = randomUUID();
    let result;
    try {
      const payload = await readJson(req);
      if (typeof payload.requestId === 'string' && requestIdPattern.test(payload.requestId)) requestId = payload.requestId;
      if (payload.protocol !== 'sage-t9' || payload.action !== 'semantic-turn' || !mcpUrl()) {
        throw new InputError('无法处理该问答步骤。');
      }
      try {
        const turn = await runTurn(payload, req.headers['x-amzn-bedrock-agentcore-runtime-custom-sageauthorization']);
        console.log(JSON.stringify({ event: 'sage.context.turn', requestId, ...turn.context }));
        result = { status: 200, body: { backend: 'agentcore', ...turn } };
      } catch (error) {
        const reason = /^(?:CONTEXT|MCP|DEEPSEEK|SEMANTIC)_[A-Z_]+$/.test(error.message) ? error.message : 'DEPENDENCY_ERROR';
        console.log(JSON.stringify({ event: 'sage.context.turn.failed', requestId, reason }));
        throw error;
      }
    } catch (error) {
      result = errorResponse(error);
    }
    res.setHeader('x-request-id', requestId);
    // The runtime transport stays successful so business failures reach the Workbench intact.
    return sendJson(res, 200, result);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const listener = makeServer().listen(8080, '0.0.0.0');
  process.once('SIGTERM', () => listener.close());
}
