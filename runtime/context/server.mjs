import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';
import { GlueClient, GetTableCommand } from '@aws-sdk/client-glue';
import { S3Client, GetObjectCommand, PutObjectCommand, ListObjectsV2Command, paginateListObjectsV2 } from '@aws-sdk/client-s3';
import { InputError, prepareQuery, validateArtifacts } from './validation.mjs';
import { RuntimeError, closeRuntime, runQuery } from './runtime.mjs';

const region = process.env.AWS_REGION;
const database = process.env.SAGE_DATABASE;
const workgroup = process.env.SAGE_WORKGROUP;
const bucket = process.env.SAGE_CONTEXT_BUCKET;
if (!['cn-northwest-1', 'cn-north-1'].includes(region) || !database || !workgroup || !bucket || !process.env.SAGE_OUTPUT) {
  throw new Error('Missing AWS China workbench configuration.');
}
const agent = new BedrockAgentCoreClient({ region, maxAttempts: 1 });
const glue = new GlueClient({ region });
const s3 = new S3Client({ region });
const base = 'workspace/';
const pointer = base + 'published.json';
const versionKey = id => base + 'versions/' + id + '.json';
const verificationKey = id => base + 'verified/' + id + '.json';
const validId = id => typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
const tableNames = ['inventory_snapshot', 'bill_of_materials', 'supplier_qualification', 'supplier_quote'];
const limit = 600_000;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function catalog() {
  const tables = await Promise.all(tableNames.map(async name => {
    try {
      const { Table } = await glue.send(new GetTableCommand({ DatabaseName: database, Name: name }));
      const columns = [...(Table.StorageDescriptor?.Columns ?? []), ...(Table.PartitionKeys ?? [])]
        .map(({ Name, Type }) => ({ name: Name, type: Type }));
      return columns.length ? { name, columns } : null;
    } catch (error) {
      if (['EntityNotFoundException', 'AccessDeniedException'].includes(error.name)) return null;
      throw error;
    }
  }));
  return { region, catalog: 'AwsDataCatalog', database, workgroup, tables: tables.filter(Boolean) };
}

async function read(key) {
  const { Body, ETag } = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return { etag: ETag, value: JSON.parse(await Body.transformToString()) };
}

async function optional(key) {
  const { Contents = [] } = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: key, MaxKeys: 1 }));
  return Contents[0]?.Key === key ? read(key) : null;
}

async function write(key, value, condition) {
  try {
    await s3.send(new PutObjectCommand({
      Bucket: bucket, Key: key, Body: JSON.stringify(value), ContentType: 'application/json', ...condition,
    }));
  } catch (error) {
    if ([409, 412].includes(error.$metadata?.httpStatusCode)) {
      throw new HttpError(409, '版本状态刚刚发生变化，请刷新后重试。');
    }
    throw error;
  }
}

function summary({ id, name, source, createdAt }) {
  return { id, name, source, createdAt };
}

async function version(id) {
  if (!validId(id)) throw new InputError('请选择一个 Context 版本。');
  const record = await optional(versionKey(id));
  if (!record) throw new HttpError(404, '找不到该 Context 版本。');
  return record.value;
}

async function listVersions() {
  const keys = [];
  for await (const page of paginateListObjectsV2({ client: s3 }, { Bucket: bucket, Prefix: base + 'versions/' })) {
    keys.push(...(page.Contents ?? []));
  }
  const recent = keys.sort((a, b) => b.LastModified - a.LastModified).slice(0, 25);
  const published = (await optional(pointer))?.value ?? null;
  if (published && !recent.some(({ Key }) => Key === versionKey(published.id))) {
    recent.push({ Key: versionKey(published.id) });
  }
  const versions = await Promise.all(recent.map(async ({ Key }) => {
    const { value } = await read(Key);
    const check = (await optional(verificationKey(value.id)))?.value ?? null;
    return { ...summary(value), verified: Boolean(check), validationQuestion: check?.question ?? null };
  }));
  return { versions, published };
}

async function parseBody(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new HttpError(415, '请求须为 JSON。');
  }
  if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) {
    throw new HttpError(403, '仅接受当前页面发出的请求。');
  }
  if (Number(req.headers['content-length']) > limit) throw new HttpError(413, '上传总大小上限为 600 KB。');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, '上传总大小上限为 600 KB。');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks));
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error();
    return value;
  } catch {
    throw new InputError('请求内容无效。');
  }
}

function send(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

const staticPages = new Map(await Promise.all([
  ['/', 'index.html', 'text/html'], ['/workbench.js', 'workbench.js', 'text/javascript'],
  ['/style.css', 'style.css', 'text/css'],
].map(async ([path, file, type]) => [path, {
  body: await readFile(new URL(file, import.meta.url)), type,
}])));

const server = createServer(async (req, res) => {
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  try {
    if (!/^((localhost|127\.0\.0\.1)(:\d+)?|workbench\.context\.sage\.internal(:8080)?)$/.test(req.headers.host ?? '')) {
      throw new HttpError(403, '请通过本地 SSM 转发地址打开工作台。');
    }
    const route = req.method + ' ' + req.url;
    if (route === 'GET /health') return send(res, 200, { status: 'ok' });
    if (req.method === 'GET' && staticPages.has(req.url)) {
      const { body, type } = staticPages.get(req.url);
      res.setHeader('content-type', type + '; charset=utf-8');
      return res.end(body);
    }
    if (route === 'GET /api/catalog') return send(res, 200, await catalog());
    if (route === 'GET /api/versions') return send(res, 200, await listVersions());
    if (route === 'POST /api/versions') {
      const payload = await parseBody(req);
      const name = typeof payload.name === 'string' ? payload.name.trim() : '';
      if (!name || name.length > 80) throw new InputError('请输入 1 至 80 字符的 Context 名称。');
      const config = await catalog();
      if (payload.database !== config.database || !Array.isArray(payload.tables) ||
          !payload.tables.length || payload.tables.length > tableNames.length ||
          new Set(payload.tables).size !== payload.tables.length) {
        throw new InputError('请选择一个允许的数据库及至少一张表。');
      }
      const selected = config.tables.filter(table => payload.tables.includes(table.name));
      if (selected.length !== payload.tables.length) throw new InputError('所选表不可用，请刷新数据源。');
      const tables = validateArtifacts(payload.ontology, payload.mapping, config.database, selected);
      const record = { id: randomUUID(), name, createdAt: new Date().toISOString(),
        source: { database, workgroup, catalog: config.catalog, region, tables },
        ontology: payload.ontology, mapping: payload.mapping };
      await write(versionKey(record.id), record, { IfNoneMatch: '*' });
      return send(res, 201, summary(record));
    }
    if (route === 'POST /api/playground') {
      const { question, previewId, useModel } = await parseBody(req);
      if (typeof question !== 'string' || !question.trim() || question.length > 400) {
        throw new InputError('请输入 1 至 400 字的补货问题。');
      }
      if (previewId !== undefined && !validId(previewId)) throw new InputError('请选择要试问的版本。');
      const start = performance.now();
      const output = await agent.send(new InvokeAgentRuntimeCommand({
        agentRuntimeArn: process.env.SAGE_AGENTCORE_ARN, qualifier: 'WEB', runtimeSessionId: randomUUID(),
        contentType: 'application/json', accept: 'application/json',
        payload: Buffer.from(JSON.stringify({ question, previewId, useModel: useModel === true })),
      }), { abortSignal: AbortSignal.timeout(160_000) });
      const { status, body } = JSON.parse(await output.response.transformToString());
      if (status !== 200) throw new HttpError([400, 403, 503].includes(status) ? status : 502,
        body?.error ?? '问答暂不可用，请重试。');
      if (body?.backend !== 'agentcore' || !validId(body.context?.id) ||
          (previewId !== undefined && previewId !== body.context.id) || !body.snapshot?.snapshotId) {
        throw new HttpError(502, '未能确认回答使用的 Context 版本。');
      }
      const elapsedMs = Math.round(performance.now() - start);
      await write(verificationKey(body.context.id), { at: new Date().toISOString(), elapsedMs, question });
      return send(res, 200, { ...body, elapsedMs });
    }
    if (route === 'POST /api/publish') {
      const { id, expectedCurrent } = await parseBody(req);
      const target = await version(id);
      if (!await optional(verificationKey(id))) {
        throw new HttpError(409, '请先到 Playground 试问，确认能从这个版本查到业务数据。');
      }
      const previous = await optional(pointer);
      if ((previous?.value.id ?? null) !== expectedCurrent) {
        throw new HttpError(409, '当前发布版本已变化，请刷新后重试。');
      }
      const published = { id, name: target.name, at: new Date().toISOString(), priorId: previous?.value.id ?? null };
      await write(pointer, published, previous ? { IfMatch: previous.etag } : { IfNoneMatch: '*' });
      return send(res, 200, published);
    }
    throw new HttpError(404, '入口不存在。');
  } catch (error) {
    if (error instanceof HttpError) return send(res, error.status, { error: error.message });
    if (error instanceof InputError) return send(res, 400, { error: error.message });
    if (error instanceof RuntimeError) return send(res, 422, { error: error.message });
    console.error('Workbench operation failed', { type: error.name, requestId: error.$metadata?.requestId });
    send(res, 502, { error: '工作台操作失败，请检查 AWS 服务权限及任务日志。' });
  }
});
// The AgentCore security group alone can reach the read-only tool listener.
const tool = createServer(async (req, res) => {
  try {
    if (req.method !== 'POST') return send(res, 404, { error: '入口不存在。' });
    const data = await parseBody(req);
    if (req.url === '/resolve') {
      const id = data.previewId ?? (await optional(pointer))?.value.id;
      if (!id) throw new InputError('还没有已发布的 Context，请先试问并发布一个版本。');
      return send(res, 200, summary(await version(id)));
    }
    if (req.url === '/query') {
      const target = await version(data.id);
      return send(res, 200, await runQuery(target, prepareQuery(data.query)));
    }
    return send(res, 404, { error: '入口不存在。' });
  } catch (error) {
    if (error instanceof InputError || error instanceof HttpError) return send(res, 400, { error: error.message });
    console.warn('Context tool failed', { type: error.name });
    send(res, 503, { error: '业务数据暂时无法读取，请稍后重试。' });
  }
});
tool.listen(8083, '0.0.0.0');
server.listen(8080, '0.0.0.0');
process.once('SIGTERM', () => {
  tool.close();
  server.close();
  void closeRuntime();
});
