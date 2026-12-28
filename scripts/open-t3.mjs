#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { createServer, request } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { signTestIdentity, signerKeyArn } from './t2-identity.mjs';

import { domainsTunnel, freshIdentity, freshNamespace, freshStack } from './t10-fresh-target.mjs';

const exec = promisify(execFile);
const loopback = '127.0.0.1';
const remoteHost = freshNamespace ? `api.domains.${freshNamespace}.sage.internal` : 'api.domains.sage.internal';
const region = 'cn-northwest-1';
const subjects = ['planner-east', 'planner-south', 'editor-east', 'reviewer-east', 'publisher-east', 'data-owner-east', 'quality-owner-east', 'quality-owner-south', 'metric-owner-east', 'admin', 'anonymous'];
const limits = { upstreamTimeout: 15_000, t4Timeout: 45_000, t5Timeout: 90_000, t6Timeout: 120_000, queryTimeout: 120_000, t8Timeout: 240_000, startupTimeout: 60_000, bodyBytes: 8_192,
  sopBodyBytes: 128 * 1024, mappingBodyBytes: 128 * 1024, ontologyBodyBytes: 512 * 1024, semanticBodyBytes: 1024 * 1024 };
const t4WritePath = /^\/v1\/domains\/([a-z0-9-]+)\/(sources|sops|sources\/[a-z0-9][a-z0-9.-]{0,63}\/scan)$/;
const t4WriteDomains = new Map([['data-owner-east', ['replenishment']], ['admin', ['replenishment', 'quality']]]);
const t5Path = /^\/v1\/domains\/([a-z0-9-]+)\/ontologies\/workspaces(?:\/([A-Z][A-Z0-9_-]{0,31})(?:\/(import|edit|editor|mapping|submit|review|export|diff|history|artifacts\/[a-f0-9]{64}))?)?$/;

const semanticWritePath = /^\/v1\/domains\/([a-z0-9-]+)\/semantic\/(scans|draft|draft\/adopt|draft\/submit|reviews)$/;
const t6WritePath = /^\/v1\/domains\/([a-z0-9-]+)\/candidates\/([a-z0-9][a-z0-9.-]{0,127})\/validation$/;
const t7QueryPath = /^\/v1\/domains\/[a-z0-9-]+\/metrics\/query$/;
const t7DraftPath = /^\/v1\/domains\/([a-z0-9-]+)\/metrics\/draft\/query$/;
const t7DraftDomains = new Map([['metric-owner-east', ['replenishment']], ['editor-east', ['replenishment']],
  ['admin', ['replenishment', 'quality']]]);
const t6RunDomains = new Map([
  ['quality-owner-east', ['replenishment']], ['quality-owner-south', ['quality']],
  ['admin', ['replenishment', 'quality']]
]);
const t8CandidateWritePath = /^\/v1\/domains\/([a-z0-9-]+)\/candidates\/[a-z0-9][a-z0-9.-]{0,127}\/(prepare|review|publish)$/;
const t8RollbackPath = /^\/v1\/domains\/([a-z0-9-]+)\/releases\/[a-z0-9][a-z0-9.-]{0,127}\/rollback$/;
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

function fixtureIdentity(key, subject) {
  let bearer;
  let refreshAt = 0;
  return () => {
    if (Date.now() >= refreshAt) {
      const issuedAt = Date.now();
      bearer = signTestIdentity(key, subject, freshIdentity ?? {
        iss: 'https://t2-fixture.sage.invalid', aud: 'sage-t2-ningxia',
      });
      refreshAt = issuedAt + 240_000;
    }
    return bearer;
  };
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
    const write = post || req.method === 'PUT';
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
    const question = post && /^\/v1\/(ask|domains\/[a-z0-9-]+\/preview)$/.test(path);
    if (api && (site !== 'same-origin' || (write && req.headers.origin !== origin))) {
      return errorResponse(res, 403, 'FORBIDDEN', '请在同一工作台页面发起操作。');
    }
    if (!(req.method === 'GET' || (!api && req.method === 'HEAD') ||
        t4Write || t5Write || semanticWrite || t6Write || t7Query || t8Write || question)) {
      return errorResponse(res, 405, 'METHOD_NOT_ALLOWED', '此工作台入口禁止执行该写入操作。');
    }
    const size = Number(req.headers['content-length'] ?? 0);
    if (req.headers['transfer-encoding'] || (write ? size < 1 : size !== 0)) {
      return errorResponse(res, 400, 'BAD_REQUEST', '请求正文格式无效。');
    }
    const largeBodyLimit = t5Write ? { import: limits.ontologyBodyBytes, mapping: limits.mappingBodyBytes }[t5[3]] :
      semanticWrite && semantic[2] === 'draft' ? limits.semanticBodyBytes :
      t4Write && path.endsWith('/sops') ? limits.sopBodyBytes : null;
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
    const timeout = t8Write ? limits.t8Timeout : t7Query || question ? limits.queryTimeout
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

async function availablePort() {
  const reservation = createServer().listen(0, loopback);
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await promisify(reservation.close.bind(reservation))();
  return port;
}

function checkWorkbench(port) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('宁夏 SageDomains 工作台未就绪，请确认 T3 镜像已部署。'));
    const probe = request({ hostname: loopback, port, method: 'HEAD', path: '/playground', agent: false }, res => {
      res.resume();
      if (res.statusCode === 200 && /^text\/html\b/i.test(res.headers['content-type'] ?? '')) resolve();
      else fail();
    });
    probe.setTimeout(limits.upstreamTimeout, () => probe.destroy());
    probe.on('error', fail);
    probe.end();
  });
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    port: { type: 'string', default: '0' }, 'no-open': { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log(`Usage: node scripts/open-t3.mjs [${subjects.join('|')}] [--port PORT] [--no-open]`);
    return;
  }
  const subject = positionals[0] ?? 'planner-east';
  const localPort = Number(values.port);
  if (positionals.length > 1 || !subjects.includes(subject) || !/^\d{1,5}$/.test(values.port) ||
      (localPort !== 0 && (localPort < 1024 || localPort > 65535))) {
    throw new Error('请选择一个文档列出的合成身份，以及 1024–65535 范围内的本地端口（0 为自动选择）。');
  }
  if (process.env.NODE_DEBUG || process.env.NODE_DEBUG_NATIVE) {
    throw new Error('请关闭 Node.js 调试日志后再启动，以免记录 HTTP 会话信息。');
  }
  process.env.AWS_REGION = process.env.AWS_DEFAULT_REGION = region;
  process.env.AWS_PAGER = '';
  process.env.AWS_PROFILE ??= 'cn';
  const aws = async (...args) => (await exec('aws', [...args, '--region', region, '--no-cli-pager'], { timeout: 25_000 })).stdout.trim();
  let identity;
  if (subject !== 'anonymous') {
    try {
      process.env.SAGE_T2_SIGNING_KEY_ARN = await aws('cloudformation', 'describe-stacks', '--stack-name', freshStack('Identity', 'SageDomainsTestIdentity'),
        '--query', "Stacks[0].Outputs[?OutputKey=='SigningKeyArn'].OutputValue | [0]", '--output', 'text');
    } catch {
      throw new Error('无法读取 SageDomainsTestIdentity 栈的签名公钥标识，请检查宁夏 profile 与 CloudFormation 读取权限。');
    }
    identity = fixtureIdentity(signerKeyArn(), subject);
    try { identity(); } catch { throw new Error('宁夏 KMS 合成会话签名失败，请检查获准的签名 profile 和密钥策略。'); }
  }
  const upstreamPort = await availablePort();
  const tunnel = spawn('bash', [fileURLToPath(new URL('../' + domainsTunnel[0], import.meta.url)), ...domainsTunnel.slice(1), String(upstreamPort)],
    { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const server = proxy(upstreamPort, identity, subject);
  let sessionId;
  let logTail = '';
  let stopping = false;
  let tunnelExited = false;
  const closed = once(tunnel, 'exit').catch(() => []);
  async function stop() {
    if (stopping) return;
    stopping = true;
    server.close();
    server.closeAllConnections();
    if (sessionId) {
      try { await aws('ssm', 'terminate-session', '--session-id', sessionId, '--output', 'json'); }
      catch { console.error('显式结束 SSM 会话失败，正在关闭本机 SSM 进程。'); }
    }
    if (!tunnelExited && tunnel.pid) {
      try { process.kill(-tunnel.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      await Promise.race([closed, delay(1_000, undefined, { ref: false })]);
      if (!tunnelExited) {
        try { process.kill(-tunnel.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
    }
  }
  const end = signal => {
    process.exitCode = signal === 'SIGINT' ? 130 : 143;
    void stop();
  };
  process.once('SIGINT', end);
  process.once('SIGTERM', end);
  tunnel.once('error', () => { tunnelExited = true; });
  tunnel.once('exit', () => {
    tunnelExited = true;
    if (!stopping && server.listening) {
      console.error('SSM 隧道已断开，请重新运行启动器。');
      process.exitCode = 1;
      void stop();
    }
  });
  let ready = false;
  tunnel.stdout.on('data', chunk => {
    logTail = (logTail + chunk).slice(-2048);
    sessionId ??= logTail.match(/Starting session with SessionId: ([\w.@+=,-]+)/)?.[1];
    ready ||= logTail.includes(`Port ${upstreamPort} opened for sessionId `);
  });
  tunnel.stderr.resume();
  try {
    const deadline = Date.now() + limits.startupTimeout;
    while (!stopping && !tunnelExited && !ready && Date.now() < deadline) await delay(150);
    if (stopping) return;
    if (!ready || tunnelExited) throw new Error('SSM 隧道未就绪，请检查宁夏 profile、连接器和 Session Manager 插件。');
    await checkWorkbench(upstreamPort);
    if (stopping || tunnelExited) throw new Error('SSM 隧道在启动中断开。');
    server.listen(localPort, loopback);
    await once(server, 'listening');
    const url = `http://${loopback}:${server.address().port}/`;
    console.log(`SAGE 工作台 (${subject}) ${url}  按 Ctrl-C 关闭入口与 SSM 会话。`);
    if (!values['no-open']) {
      const opener = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore' });
      opener.on('error', () => console.error('请在浏览器手动打开上方地址。'));
    }
  } catch (error) {
    await stop();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    // Child-process errors can include argv or captured output. Report only local diagnostics.
    console.error(error.constructor === Error && !error.code && !error.cause
      ? error.message : '无法启动宁夏工作台。请检查本机端口、AWS 配置和宁夏 SageDomains 状态。');
    process.exitCode = 1;
  });
}
