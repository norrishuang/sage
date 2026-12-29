// Test stand-ins for the retired T3 SSM launcher and T7 BI example. The UI tests use the launcher's
// same-origin and per-subject write policy in front of a local upstream, and the BI client's request checks.
import { createServer, request } from 'node:http';
import { randomUUID } from 'node:crypto';

const loopback = '127.0.0.1';
const remoteHost = 'api.domains.sage.internal';
const limits = { upstreamTimeout: 15_000, t4Timeout: 45_000, t5Timeout: 90_000, t6Timeout: 120_000, queryTimeout: 120_000, t8Timeout: 240_000, bodyBytes: 8_192,
  sopBodyBytes: 128 * 1024, mappingBodyBytes: 128 * 1024, ontologyBodyBytes: 512 * 1024, semanticBodyBytes: 1024 * 1024, trialBodyBytes: 64 * 1024,
  adminBodyBytes: 64 * 1024, documentBodyBytes: 300 * 1024, adminTimeout: 60_000 };
const t4WritePath = /^\/v1\/contexts\/([a-z0-9-]+)\/(sources|sops|sources\/[a-z0-9][a-z0-9.-]{0,63}\/scan)$/;
const t4WriteDomains = new Map([['data-owner-east', ['replenishment']], ['admin', ['replenishment', 'quality']]]);
const t5Path = /^\/v1\/contexts\/([a-z0-9-]+)\/ontologies\/workspaces(?:\/([A-Z][A-Z0-9_-]{0,31})(?:\/(import|edit|editor|mapping|submit|review|export|diff|history|artifacts\/[a-f0-9]{64}))?)?$/;

// P5 catalog administration. Only the admin fixture identity writes, on any Context id, since Contexts are created at runtime.
const adminContext = '[a-z][a-z0-9-]{0,63}';
const adminDatabase = '[a-z_][a-z0-9_]{0,127}';
const adminWrites = [
  ['POST', new RegExp('^/v1/admin/contexts$')],
  ['PUT', new RegExp(`^/v1/admin/contexts/${adminContext}$`)],
  ['POST', new RegExp(`^/v1/admin/contexts/${adminContext}/archive$`)],
  ['PUT', new RegExp(`^/v1/admin/contexts/${adminContext}/grants$`)],
  ['POST', new RegExp(`^/v1/admin/contexts/${adminContext}/access/sync$`)],
  ['POST', new RegExp(`^/v1/admin/contexts/${adminContext}/sources$`)],
  ['POST', new RegExp(`^/v1/admin/contexts/${adminContext}/sources/${adminDatabase}/check$`)],
  ['DELETE', new RegExp(`^/v1/admin/contexts/${adminContext}/sources/${adminDatabase}$`)]
];
const documentWritePath = /^\/v1\/contexts\/([a-z][a-z0-9-]{0,63})\/documents$/;
const documentWriteDomains = new Map([['editor-east', ['replenishment']]]);

function allowAdminWrite(url, method, subject) {
  return subject === 'admin' && adminWrites.some(([allowed, path]) => allowed === method && path.test(url));
}

function allowDocumentWrite(url, method, subject) {
  const domain = method === 'POST' && documentWritePath.exec(url)?.[1];
  return Boolean(domain) && (subject === 'admin' || documentWriteDomains.get(subject)?.includes(domain) === true);
}

const semanticWritePath = /^\/v1\/contexts\/([a-z0-9-]+)\/semantic\/(scans|ontology\/import|ontology\/ops|ontology\/undo|ontology\/redo|draft|draft\/adopt|draft\/submit|reviews|trial|rules\/run|rules\/infer|rules\/[a-z][A-Za-z0-9]{0,63}\/dry-run|evaluations\/run|evaluations\/generate|quality-gate\/run|evaluations\/[a-z][A-Za-z0-9]{0,63}\/run|ontology\/suggestions(?:\/[a-f0-9-]{36}\/(?:check|apply|discard))?)$/;
const t6WritePath = /^\/v1\/contexts\/([a-z0-9-]+)\/candidates\/([a-z0-9][a-z0-9.-]{0,127})\/validation$/;
const t7QueryPath = /^\/v1\/contexts\/[a-z0-9-]+\/metrics\/query$/;
const t7DraftPath = /^\/v1\/contexts\/([a-z0-9-]+)\/metrics\/draft\/query$/;
const t7DraftDomains = new Map([['metric-owner-east', ['replenishment']], ['editor-east', ['replenishment']],
  ['admin', ['replenishment', 'quality']]]);
const t6RunDomains = new Map([
  ['quality-owner-east', ['replenishment']], ['quality-owner-south', ['quality']],
  ['admin', ['replenishment', 'quality']]
]);
const t8CandidateWritePath = /^\/v1\/contexts\/([a-z0-9-]+)\/candidates\/[a-z0-9][a-z0-9.-]{0,127}\/(prepare|review|publish)$/;
const t8RollbackPath = /^\/v1\/contexts\/([a-z0-9-]+)\/releases\/[a-z0-9][a-z0-9.-]{0,127}\/rollback$/;
const t8Roles = { prepare: 'editor-east', review: 'reviewer-east', publish: 'publisher-east', rollback: 'publisher-east' };

function allowReleaseWrite(path, subject) {
  const candidate = t8CandidateWritePath.exec(path);
  const rollback = t8RollbackPath.exec(path);
  const domain = (candidate ?? rollback)?.[1];
  if (!domain) return false;
  if (subject === 'admin') return ['replenishment', 'quality'].includes(domain);
  return domain === 'replenishment' && subject === t8Roles[candidate?.[2] ?? 'rollback'];
}

function allowOntologyWrite(match, method, subject) {
  const [, domain, plant, action] = match ?? [];
  const east = domain === 'replenishment' && plant === 'EAST';
  const south = ['replenishment', 'quality'].includes(domain) && plant === 'SOUTH';
  const allowedRole = (subject === 'admin' && (east || south)) ||
    (east && subject === (action === 'review' ? 'reviewer-east' : 'editor-east'));
  return allowedRole && (method === 'PUT' ? action === 'mapping' :
    method === 'POST' && ['import', 'edit', 'editor', 'submit', 'review', 'export'].includes(action));
}

function allowSemanticWrite(match, method, subject) {
  const [, domain, action] = match ?? [];
  if (!action || method !== (action === 'draft' ? 'PUT' : 'POST')) return false;
  if (subject === 'admin') return ['replenishment', 'quality'].includes(domain);
  return domain === 'replenishment' && subject === (action === 'reviews' ? 'reviewer-east' : 'editor-east');
}

const responseHeaders = new Set([
  'allow', 'content-type', 'content-encoding', 'content-length', 'content-security-policy',
  'referrer-policy', 'x-content-type-options', 'x-request-id',
]);

function errorResponse(res, status, code, message) {
  const requestId = randomUUID();
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'x-request-id': requestId,
    'cache-control': 'no-store',
  }).end(JSON.stringify({ requestId, error: { code, message } }));
}

export function proxy(upstreamPort, identity, subject) {
  const server = createServer((req, res) => {
    const host = `${loopback}:${server.address().port}`;
    const origin = `http://${host}`;
    const site = req.headers['sec-fetch-site'];
    if (req.headers.host !== host || req.headersDistinct.host?.length !== 1) {
      return errorResponse(res, 421, 'INVALID_HOST', '请使用启动器显示的本机地址。');
    }
    if ((req.headers.origin && req.headers.origin !== origin) ||
        (site && site !== 'same-origin' && site !== 'none') || req.headers.authorization) {
      return errorResponse(res, 403, 'FORBIDDEN', '此入口只接受工作台同源请求。');
    }

    // Use origin-form paths with unambiguous segments. The connection destination is fixed below.
    if (!/^\/(?:[a-zA-Z0-9_.~/-]*)(?:\?[^#]*)?$/.test(req.url) ||
        /^\/\//.test(req.url) || /(?:^|\/)\.{1,2}(?=\/|\?|$)/.test(req.url.split('?')[0])) {
      return errorResponse(res, 400, 'BAD_REQUEST', '请求路径无效。');
    }
    const path = req.url.split('?')[0];
    const api = path.startsWith('/v1/');
    const post = req.method === 'POST';
    const write = post || req.method === 'PUT' || req.method === 'DELETE';
    const t4Domain = post && path === req.url && t4WritePath.exec(path)?.[1];
    const t4Write = t4Domain && t4WriteDomains.get(subject)?.includes(t4Domain);
    const t5 = t5Path.exec(path);
    const t5Write = path === req.url && allowOntologyWrite(t5, req.method, subject);
    const semantic = semanticWritePath.exec(req.url);
    const semanticWrite = allowSemanticWrite(semantic, req.method, subject);
    const t6 = post && path === req.url && t6WritePath.exec(path);
    const t6Write = t6 && t6RunDomains.get(subject)?.includes(t6[1]);
    const t8Write = post && allowReleaseWrite(req.url, subject);
    const t7DraftDomain = post && t7DraftPath.exec(req.url)?.[1];
    const t7Query = post && (t7QueryPath.test(req.url) || t7DraftDomains.get(subject)?.includes(t7DraftDomain));
    const question = post && /^\/v1\/(ask|contexts\/[a-z0-9-]+\/preview)$/.test(path);
    const adminWrite = allowAdminWrite(req.url, req.method, subject);
    const documentWrite = allowDocumentWrite(req.url, req.method, subject);
    if (api && (site !== 'same-origin' || (write && req.headers.origin !== origin))) {
      return errorResponse(res, 403, 'FORBIDDEN', '请在同一工作台页面发起操作。');
    }
    if (!(req.method === 'GET' || (!api && req.method === 'HEAD') ||
        t4Write || t5Write || semanticWrite || t6Write || t7Query || t8Write || question || adminWrite || documentWrite)) {
      return errorResponse(res, 405, 'METHOD_NOT_ALLOWED', '此工作台入口禁止执行该写入操作。');
    }
    const size = Number(req.headers['content-length'] ?? 0);
    if (req.headers['transfer-encoding'] || (write ? size < 1 : size !== 0)) {
      return errorResponse(res, 400, 'BAD_REQUEST', '请求正文格式无效。');
    }
    const largeBodyLimit = t5Write ? { import: limits.ontologyBodyBytes, mapping: limits.mappingBodyBytes }[t5[3]] :
      semanticWrite && ['draft', 'ontology/import'].includes(semantic[2]) ? limits.semanticBodyBytes :
      semanticWrite && semantic[2] === 'trial' ? limits.trialBodyBytes :
      t4Write && path.endsWith('/sops') ? limits.sopBodyBytes :
      documentWrite ? limits.documentBodyBytes : adminWrite ? limits.adminBodyBytes : null;
    const bodyLimit = largeBodyLimit || limits.bodyBytes;
    if (size > bodyLimit) {
      return errorResponse(res, 413, 'BODY_TOO_LARGE', '请求内容超过长度限制。');
    }
    if (write && !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
      return errorResponse(res, 415, 'UNSUPPORTED_MEDIA_TYPE', '请使用 JSON 请求正文。');
    }

    const headers = { host: `${remoteHost}:8080` };
    if (write) {
      headers['content-type'] = req.headers['content-type'];
      headers['content-length'] = String(size);
    }
    try {
      if (api && identity) headers.authorization = `Bearer ${identity()}`;
    } catch {
      return errorResponse(res, 503, 'IDENTITY_UNAVAILABLE', '测试会话暂时无法签发，请重试。');
    }

    const upstream = request({ hostname: loopback, port: upstreamPort, method: req.method, path: req.url, headers, agent: false }, reply => {
      if (reply.statusCode >= 300 && reply.statusCode < 400) {
        // Only allow relative SAGE UI redirects. API callers never follow upstream redirects.
        if (api || !/^\/[a-zA-Z0-9_.~/-]*$/.test(reply.headers.location ?? '') || reply.headers.location.startsWith('//')) {
          reply.resume();
          return errorResponse(res, 502, 'UPSTREAM_UNAVAILABLE', '工作台返回了无效的跳转。');
        }
        res.setHeader('location', reply.headers.location);
      }
      for (const [name, value] of Object.entries(reply.headers)) {
        if (responseHeaders.has(name)) res.setHeader(name, value);
      }
      res.setHeader('cache-control', 'no-store');
      res.setHeader('x-frame-options', 'DENY');
      res.writeHead(reply.statusCode);
      reply.on('error', () => res.destroy());
      reply.pipe(res);
    });
    const timeout = adminWrite ? limits.adminTimeout : t8Write ? limits.t8Timeout : t7Query || question ? limits.queryTimeout
      : t6Write ? limits.t6Timeout : t5 || semanticWrite ? limits.t5Timeout : t4Write ? limits.t4Timeout : limits.upstreamTimeout;
    upstream.setTimeout(timeout, () => upstream.destroy());
    upstream.on('error', () => {
      if (res.headersSent) res.destroy();
      else errorResponse(res, 503, 'UPSTREAM_UNAVAILABLE', '宁夏工作台暂时无法连接，请重试。');
    });
    req.on('error', () => upstream.destroy());
    res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
    req.pipe(upstream);
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 20_000;
  return server;
}

export async function queryBi(base, input, identity) {
  const target = new URL(base);
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || !target.port ||
    target.username || target.password || target.pathname !== '/' || target.search || target.hash) {
    throw new Error('BI requires the local SAGE Domains tunnel.');
  }
  const body = JSON.stringify(input);
  const response = await new Promise((resolve, reject) => {
    const req = request(new URL('/v1/contexts/replenishment/metrics/query', target), {
      method: 'POST', agent: false, signal: AbortSignal.timeout(120_000), headers: {
        authorization: `Bearer ${identity()}`, 'content-type': 'application/json', accept: 'application/json',
        'content-length': Buffer.byteLength(body)
      }
    }, resolve);
    req.once('error', reject);
    req.end(body);
  });
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  let result;
  try { result = JSON.parse(Buffer.concat(chunks)); } catch {}
  const requestId = response.headers['x-request-id'];
  if (response.statusCode !== 200) {
    const code = /^[A-Z_]{1,64}$/.test(result?.error?.code ?? '') ? ` ${result.error.code}` : '';
    const trace = /^[a-f0-9-]{36}$/.test(requestId ?? '') ? ` (${requestId})` : '';
    throw new Error(`Metrics API returned ${response.statusCode}${code}${trace}.`);
  }
  if (!['answered', 'no_records'].includes(result?.status) || !Array.isArray(result.rows) ||
    result.view !== 'published' || !/^[a-f0-9-]{36}$/.test(requestId ?? '') || result.requestId !== requestId) {
    throw new Error('Metrics API returned an unexpected payload.');
  }
  return result;
}
