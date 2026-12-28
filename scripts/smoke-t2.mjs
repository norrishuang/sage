import { checkManifest } from '../runtime/workbench/release/registry.mjs';
import { issuer, signerKeyArn, signTestIdentity } from './t2-identity.mjs';

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8084');
if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || base.username || base.password
  || base.pathname !== '/' || base.search || base.hash) {
  throw new Error('Use the loopback address of the T2 Session Manager tunnel.');
}

const key = signerKeyArn();
const tokens = new Map();
function token(subject) {
  if (!tokens.has(subject)) tokens.set(subject, signTestIdentity(key, subject));
  return tokens.get(subject);
}

const east = 'planner-east';
const south = 'planner-south';
const editor = 'editor-east';
const reviewer = 'reviewer-east';
const publisher = 'publisher-east';
const replenishment = '/v1/domains/replenishment';
const quality = '/v1/domains/quality';
const draft = 'replenishment-draft';
const eastQuestion = '华东组件 A 补货缺口是多少？';
const southQuestion = '华南质量检验情况如何？';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const sha256 = /^[a-f0-9]{64}$/;
let failed = 0;

async function test(name, path, { status = 200, code, as, bearer, method, payload, headers, check } = {}) {
  const options = { method: method ?? (payload === undefined ? 'GET' : 'POST'),
    redirect: 'error', headers: { ...headers }, signal: AbortSignal.timeout(10_000) };
  const observed = { name, method: options.method, path, expectedStatus: status, at: new Date().toISOString() };
  try {
    if (as || bearer) options.headers.authorization = 'Bearer ' + (bearer ? bearer() : token(as));
    if (payload !== undefined) {
      options.headers['content-type'] = 'application/json';
      options.body = JSON.stringify(payload);
    }
    const response = await fetch(new URL(path, base), options);
    observed.status = response.status;
    const body = await response.json();
    const requestId = response.headers.get('x-request-id');
    if (uuid.test(requestId)) observed.requestId = requestId;
    for (const field of ['domainId', 'plant', 'releaseId', 'view', 'mode', 'contentSha256']) {
      if (typeof body[field] === 'string') observed[field] = body[field];
    }
    if (typeof body.error?.code === 'string') observed.errorCode = body.error.code;
    if (response.status !== status || !uuid.test(requestId) || body.requestId !== requestId
      || response.headers.get('cache-control') !== 'no-store'
      || (code && (body.error?.code !== code || typeof body.error.message !== 'string'
        || Object.keys(body).some(field => field !== 'requestId' && field !== 'error')))
      || (check && !check(body))) {
      observed.passed = false;
    } else {
      observed.passed = true;
    }
  } catch {
    observed.passed = false;
  }
  if (!observed.passed) failed++;
  console.log(JSON.stringify(observed));
}

const unauthorized = { status: 401, code: 'UNAUTHENTICATED' };
const forbidden = { status: 403, code: 'FORBIDDEN' };
const unimplemented = { status: 501, code: 'NOT_IMPLEMENTED' };
const me = (subject, role, domainId, plant) => body => body.subject === subject && body.issuer === issuer
  && JSON.stringify(body.roles) === JSON.stringify([role]) && scope(domainId, plant)(body);
const scope = (domainId, plant) => body => body.domains?.length === 1 && body.domains[0].id === domainId
  && JSON.stringify(body.domains[0].plants) === JSON.stringify([plant]);
const ask = (as, question, expected) => ({ as, payload: { question }, ...expected });
const manifest = (domainId, plant, releaseId) => body => {
  checkManifest(body.manifest);
  return body.domainId === domainId && body.releaseId === releaseId && body.manifest.releaseId === releaseId
    && body.manifest.domainId === domainId && body.manifest.kind === 'fixture'
    && body.manifest.state === 'effective' && body.manifest.scope.plants.length === 1
    && body.manifest.scope.plants[0] === plant && sha256.test(body.manifest.contentSha256);
};
const fixtureAnswer = (domainId, plant, releaseId, view, number, amount) => body => body.status === 'answered'
  && body.domainId === domainId && body.plant === plant && body.releaseId === releaseId && body.view === view
  && body.mode === 'fixture' && sha256.test(body.contentSha256) && body.numbers?.[number] === amount
  && body.evidence?.length > 0 && body.evidence.every(item => item.dataAsOf === body.dataAsOf && item.snapshotId);

await test('anonymous health', '/health', { check: body => body.status === 'ok' });
await test('missing identity', '/v1/me', unauthorized);
await test('east identity', '/v1/me', { as: east, check: me(east, 'planner', 'replenishment', 'EAST') });
await test('south identity', '/v1/me', { as: south, check: me(south, 'planner', 'quality', 'SOUTH') });
await test('editor identity', '/v1/me', { as: editor, check: me(editor, 'editor', 'replenishment', 'EAST') });
await test('reviewer identity', '/v1/me', { as: reviewer, check: me(reviewer, 'reviewer', 'replenishment', 'EAST') });
await test('publisher identity', '/v1/me', { as: publisher, check: me(publisher, 'publisher', 'replenishment', 'EAST') });
await test('admin identity', '/v1/me', { as: 'admin', check: body => body.issuer === issuer
  && body.subject === 'admin' && body.roles.includes('admin') && body.domains.length === 2 });
await test('east only discovers replenishment', '/v1/domains', { as: east, check: scope('replenishment', 'EAST') });
await test('south only discovers quality', '/v1/domains', { as: south, check: scope('quality', 'SOUTH') });
await test('east published fixture', '/v1/ask', ask(east, eastQuestion,
  { check: fixtureAnswer('replenishment', 'EAST', 'replenishment-2026-12-26.1', 'published', 'shortage', 40) }));
await test('south published fixture', '/v1/ask', ask(south, southQuestion,
  { check: fixtureAnswer('quality', 'SOUTH', 'quality-2026-12-26.1', 'published', 'passed', 18) }));
await test('east denied south replenishment', '/v1/ask', ask(east, '华南组件 A 补货缺口是多少？', forbidden));
await test('east denied south quality', '/v1/ask', ask(east, southQuestion, forbidden));
await test('south denied east replenishment', '/v1/ask', ask(south, eastQuestion, forbidden));
await test('body cannot assert role or scope', '/v1/ask', { as: east, ...forbidden,
  payload: { question: southQuestion, roles: ['admin'], domain: 'quality', factory: 'SOUTH' } });
await test('headers cannot assert role or scope', '/v1/ask', { as: east, ...forbidden,
  payload: { question: southQuestion }, headers: { 'x-role': 'admin', 'x-domain': 'quality', 'x-plant': 'SOUTH' } });
await test('signed caller claims do not elevate role', '/v1/ask', { ...forbidden, payload: { question: southQuestion },
  bearer: () => signTestIdentity(key, east, { roles: ['admin'], domain: 'quality', factory: 'SOUTH' }) });
await test('unbound subject cannot ask', '/v1/ask', ask('unbound-subject', eastQuestion, forbidden));
await test('published question rejects draft selector', '/v1/ask', { as: east, ...forbidden,
  payload: { question: eastQuestion, candidateId: draft } });
await test('admin clarifies an ambiguous question', '/v1/ask', ask('admin', '华南补货和质量检验',
  { check: body => body.status === 'clarification_required' && body.options?.length === 2 }));
await test('authorized scope without active release', '/v1/ask', ask('admin', '华南补货缺口',
  { status: 409, code: 'NO_ACTIVE_RELEASE' }));
await test('published zero is an answer', '/v1/ask', ask(east, '华东组件 B 补货缺口',
  { check: fixtureAnswer('replenishment', 'EAST', 'replenishment-2026-12-26.1', 'published', 'shortage', 0) }));
await test('missing records differ from zero', '/v1/ask', ask(east, '华东组件 C 补货缺口',
  { check: body => body.status === 'no_records' && body.numbers === undefined && body.evidence?.length > 0 }));
await test('planner cannot preview', replenishment + '/preview', { as: east, ...forbidden,
  payload: { question: eastQuestion, candidateId: draft } });
await test('editor previews draft', replenishment + '/preview', { as: editor,
  payload: { question: eastQuestion, candidateId: draft },
  check: fixtureAnswer('replenishment', 'EAST', 'replenishment-draft.1', 'preview', 'shortage', 0) });
await test('editor cannot preview across plants', replenishment + '/preview', { as: editor, ...forbidden,
  payload: { question: '华南组件 A 补货缺口是多少？', candidateId: draft } });
await test('bad signature', '/v1/me', { ...unauthorized, bearer: () => {
  const [header, payload, proof] = token(east).split('.');
  const signature = Buffer.from(proof, 'base64url');
  signature[0] ^= 1;
  return [header, payload, signature.toString('base64url')].join('.');
} });
await test('wrong issuer', '/v1/me', { ...unauthorized,
  bearer: () => signTestIdentity(key, east, { iss: 'https://other-issuer.sage.invalid' }) });
await test('wrong audience', '/v1/me', { ...unauthorized,
  bearer: () => signTestIdentity(key, east, { aud: 'sage-other-service' }) });
await test('expired identity', '/v1/me', { ...unauthorized,
  bearer: () => signTestIdentity(key, east, { exp: Math.floor(Date.now() / 1000) - 60 }) });
await test('future identity', '/v1/me', { ...unauthorized,
  bearer: () => signTestIdentity(key, east, { nbf: Math.floor(Date.now() / 1000) + 60 }) });
await test('east manifest', replenishment + '/manifest', { as: east, check: body =>
  manifest('replenishment', 'EAST', 'replenishment-2026-12-26.1')(body)
  && Boolean(body.manifest.t1References?.vocbench?.sealedShard && body.manifest.t1References?.rdf4j?.scope
    && sha256.test(body.manifest.t1References?.cube?.modelSha256)) });
await test('south manifest', quality + '/manifest', { as: south,
  check: manifest('quality', 'SOUTH', 'quality-2026-12-26.1') });
await test('east cannot read quality manifest', quality + '/manifest', { as: east, ...forbidden });
await test('south cannot read replenishment manifest', replenishment + '/manifest', { as: south, ...forbidden });
await test('planner cannot read draft manifest', replenishment + '/candidates/' + draft, { as: east, ...forbidden });
await test('reviewer reads draft manifest', replenishment + '/candidates/' + draft, { as: reviewer, check: body => {
  checkManifest(body.manifest);
  return body.candidateId === draft && body.manifest.state === 'candidate';
} });
await test('editor cannot review draft', replenishment + '/candidates/' + draft + '/review',
  { as: editor, method: 'POST', ...forbidden });
await test('reviewer reaches review contract', replenishment + '/candidates/' + draft + '/review',
  { as: reviewer, method: 'POST', ...unimplemented });
await test('reviewer cannot publish draft', replenishment + '/candidates/' + draft + '/publish',
  { as: reviewer, method: 'POST', ...forbidden });
await test('publisher reaches publish contract', replenishment + '/candidates/' + draft + '/publish',
  { as: publisher, method: 'POST', ...(process.env.SAGE_T2_EXPECT_T6_GATE === '1'
    ? { status: 409, code: 'VALIDATION_REQUIRED' } : unimplemented) });

process.exitCode = failed === 0 ? 0 : 1;
