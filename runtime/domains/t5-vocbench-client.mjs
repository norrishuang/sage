const serviceRoot = '/semanticturkey/it.uniroma2.art.semanticturkey/st-';
const emailPattern = /^[a-z0-9][a-z0-9_.+-]*@[a-z0-9.-]+\.[a-z]{2,}$/;
const envPattern = /^SAGE_T5_ST_[A-Z0-9_]+_PASSWORD$/;
const scopePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const mediaType = 'application/rdf+xml';
export const owl = 'http://www.w3.org/2002/07/owl';
export const repositoryReference = 'proj:sage-t5-native';

export function fail(code = 'TOOL_UNAVAILABLE', retrySafe = false) {
  throw Object.assign(new Error(code), { code, retrySafe });
}

export function iri(value, code = 'TOOL_UNAVAILABLE') {
  if (typeof value !== 'string' || value.length > 2048
    || !/^https?:\/\/[^\s<>"{}|\\^`\p{Cc}]+$/u.test(value)) fail(code);
  try {
    const parsed = new URL(value);
    if (!parsed.hostname || parsed.username || parsed.password) fail(code);
  } catch {
    fail(code);
  }
  return '<' + value + '>';
}

export const actorKey = ({ issuer, subject }) => JSON.stringify([issuer, subject]);
export const projectKey = ({ domainId, plant, candidateId }) => JSON.stringify([domainId, plant, candidateId]);
export const hasProject = (account, project) => !account.projects || account.projects.includes(project);

export function readVocbenchConfig(env) {
  try {
    const origin = new URL(env.SAGE_T5_ST_URL);
    if (!['http:', 'https:'].includes(origin.protocol) || origin.pathname !== '/' || origin.search
      || origin.hash || origin.username || origin.password) throw new Error();
    const projects = JSON.parse(env.SAGE_T5_ST_PROJECTS_JSON);
    const identities = JSON.parse(env.SAGE_T5_ST_IDENTITIES_JSON);
    const sealer = JSON.parse(env.SAGE_T5_ST_SEALER_JSON);
    if (!Array.isArray(projects) || !projects.length || !Array.isArray(identities)
      || !identities.some(entry => entry.role === 'editor') || !identities.some(entry => entry.role === 'reviewer')) {
      throw new Error();
    }
    const accounts = [...identities, sealer];
    if (new Set(accounts.map(({ email }) => email)).size !== accounts.length
      || new Set(accounts.map(({ passwordEnv }) => passwordEnv)).size !== accounts.length
      || new Set(identities.map(actorKey)).size !== identities.length
      || new Set(projects.map(({ project }) => project)).size !== projects.length
      || new Set(projects.map(projectKey)).size !== projects.length) throw new Error();
    for (const account of accounts) validateAccount(account);
    for (const entry of identities) {
      iri(entry.issuer);
      if (typeof entry.subject !== 'string' || !entry.subject || !['editor', 'reviewer'].includes(entry.role)) {
        throw new Error();
      }
      if ((projects.length > 1 || entry.projects !== undefined) &&
        (!Array.isArray(entry.projects) || !entry.projects.length
          || new Set(entry.projects).size !== entry.projects.length
          || entry.projects.some(name => !projects.some(project => project.project === name)))) throw new Error();
    }
    for (const entry of projects) {
      if (![entry.domainId, entry.plant, entry.candidateId, entry.project].every(value =>
        typeof value === 'string' && scopePattern.test(value))) throw new Error();
      iri(entry.baseIri);
      if (entry.baseIri.includes('#')) throw new Error();
      if (['editor', 'reviewer'].some(role => !identities.some(account =>
        account.role === role && hasProject(account, entry.project)))) throw new Error();
    }
    return { origin, projects, identities, sealer };
  } catch {
    throw new Error('Invalid Semantic Turkey configuration');
  }
}

export function validateAccount(account) {
  if (!emailPattern.test(account?.email ?? '') || !envPattern.test(account?.passwordEnv ?? '')) fail();
}

export function accountPassword(env, { passwordEnv }) {
  const value = env[passwordEnv];
  if (typeof value !== 'string' || !value || value.includes('{{resolve:')) fail();
  return value;
}

export const projectAccess = projectName => ({
  consumer: 'SYSTEM', projectName, requestedAccessLevel: 'RW', requestedLockLevel: 'NO',
});

async function boundedBody(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.length;
      if (length > limit) {
        await reader.cancel();
        fail();
      }
      chunks.push(value);
    }
  } catch {
    fail();
  }
}

export function createSession(origin, fetchImpl = fetch, project) {
  let cookie;
  async function call(operation, params = {}, {
    post = false, shard, binary = false, form, acceptInvalidRdf = false, allowMissingShard = false, contextProject = project,
  } = {}) {
    const module = operation.startsWith('MetadataRegistry/') ? 'metadata-registry-services' : 'core-services';
    const url = new URL(serviceRoot + module + '/' + operation, origin);
    if (contextProject && !/^(?:Auth|Users)\//.test(operation)) url.searchParams.set('ctx_project', contextProject);
    if (shard) url.searchParams.set('ctx_shard', shard);
    const encoded = new URLSearchParams(params);
    if (!post) for (const [key, value] of encoded) url.searchParams.set(key, value);
    const headers = { accept: binary ? '*/*' : 'application/json' };
    if (cookie) headers.cookie = cookie;
    let response;
    try {
      response = await fetchImpl(url, {
        method: post ? 'POST' : 'GET', body: post ? form ?? encoded : undefined,
        headers, redirect: 'error', signal: AbortSignal.timeout(20_000),
      });
    } catch {
      fail();
    }
    if (typeof response.headers.getSetCookie === 'function') {
      for (const item of response.headers.getSetCookie()) {
        const session = item.match(/^JSESSIONID=[A-Za-z0-9._-]{1,512}(?=;|$)/);
        if (session) cookie = session[0];
      }
    }
    const bytes = await boundedBody(response, binary ? 2 * 1024 * 1024 : 8 * 1024 * 1024);
    const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim();
    if (binary && response.ok && [mediaType, 'application/xml', 'text/xml', 'application/octet-stream'].includes(contentType)
      && /^(?:\uFEFF)?\s*(?:<\?xml\s[^?]*\?>\s*)?<(?:[\w.-]+:)?RDF(?:\s|>)/.test(bytes.subarray(0, 1024).toString('utf8'))
      && !/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(bytes.toString('utf8'))) return bytes;
    let body;
    try { body = JSON.parse(bytes); } catch { fail(); }
    const result = body?.stresponse;
    const exception = result?.exception ?? body?.exception;
    const message = result?.msg ?? result?.exceptionMessage ?? result?.message;
    if (allowMissingShard && /(?:^|\.)IllegalArgumentException$/.test(exception ?? '')
      && message === `Shard "${params.shardName}" not found in project "${params.projectName}"`) return null;
    const hasResult = body && typeof body === 'object' && Object.hasOwn(body, 'result');
    const reply = result?.type === 'reply' && ['ok', 'success'].includes(result.reply?.status);
    if (!response.ok || exception || (result !== undefined && !reply) || (!hasResult && !reply) || binary) {
      if (acceptInvalidRdf && typeof exception === 'string'
        && /(?:^|\.)RDFParseException$/.test(exception)) fail('BAD_REQUEST', true);
      fail();
    }
    return hasResult ? body.result : result.data;
  }
  return {
    call,
    async login(account, env, admin = false) {
      await call('Auth/login', { email: account.email, password: accountPassword(env, account) }, { post: true });
      if (!cookie) fail();
      const { user } = await call('Users/getUser') ?? {};
      if (user?.email !== account.email || user.admin !== admin) fail();
      iri(user.iri);
      return user;
    },
    async close() {
      if (!cookie) return;
      try { await call('Auth/logout'); } catch { /* Expiry also invalidates the session. */ }
      cookie = undefined;
    },
  };
}

export async function checkProject(session, { project, baseIri }) {
  const result = await session.call('Projects/getProjectInfo', projectAccess(project));
  if (result?.name !== project || result.baseURI !== baseIri || result.model !== owl || !result.open
    || !result.historyEnabled || !result.validationEnabled || result.accessible?.affirmative !== true) fail();
}
