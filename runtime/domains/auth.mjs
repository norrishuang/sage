import { createLocalJWKSet, createRemoteJWKSet, customFetch, errors, jwtVerify } from 'jose';
import { get } from 'node:https';

const rolePermissions = {
  planner: ['ask', 'manifest', 'metrics.read'],
  bi_reader: ['metrics.read'],
  metric_owner: ['metrics.read', 'metrics.write'],
  data_owner: ['manifest', 'sources.read', 'sources.write'],
  editor: ['ask', 'manifest', 'metrics.read', 'metrics.write', 'sources.read', 'ontologies.read',
    'ontologies.write', 'candidates.read', 'candidates.write', 'candidates.submit', 'preview', 'validation.read',
    'release.read', 'release.prepare'],
  reviewer: ['manifest', 'ontologies.read', 'candidates.read', 'candidates.review', 'validation.read', 'release.read'],
  quality_owner: ['manifest', 'sources.read', 'ontologies.read', 'candidates.read', 'validation.read', 'validation.run',
    'release.read'],
  publisher: ['manifest', 'candidates.read', 'validation.read', 'release.read', 'release.write'],
  admin: ['ask', 'manifest', 'metrics.read', 'metrics.write', 'sources.read', 'sources.write',
    'ontologies.read', 'ontologies.write', 'candidates.read', 'candidates.write', 'candidates.submit',
    'candidates.review', 'preview', 'validation.read', 'validation.run', 'release.read', 'release.prepare', 'release.write']
};

const testBindings = {
  'planner-east': [{ role: 'planner', domainId: 'replenishment', plants: ['EAST'] }],
  'bi-east': [{ role: 'bi_reader', domainId: 'replenishment', plants: ['EAST'] }],
  'metric-owner-east': [{ role: 'metric_owner', domainId: 'replenishment', plants: ['EAST'] }],
  'planner-south': [{ role: 'planner', domainId: 'quality', plants: ['SOUTH'] }],
  'editor-east': [{ role: 'editor', domainId: 'replenishment', plants: ['EAST'] }],
  'data-owner-east': [{ role: 'data_owner', domainId: 'replenishment', plants: ['EAST'] }],
  'reviewer-east': [{ role: 'reviewer', domainId: 'replenishment', plants: ['EAST'] }],
  'quality-owner-east': [{ role: 'quality_owner', domainId: 'replenishment', plants: ['EAST'] }],
  'quality-owner-south': [{ role: 'quality_owner', domainId: 'quality', plants: ['SOUTH'] }],
  'publisher-east': [{ role: 'publisher', domainId: 'replenishment', plants: ['EAST'] }],
  admin: [
    { role: 'admin', domainId: 'replenishment', plants: ['EAST', 'SOUTH'] },
    { role: 'admin', domainId: 'quality', plants: ['SOUTH'] }
  ]
};

export function permits(grant, permission) {
  return rolePermissions[grant.role].includes(permission);
}

function httpsUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('OIDC configuration requires fixed HTTPS URLs');
  }
  return url;
}

function readConfigJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error('OIDC JSON configuration is invalid');
  }
}

function readBindings(source, catalog) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('OIDC subject bindings must be an object');
  }
  const bindings = new Map(Object.entries(source));
  for (const [subject, grants] of bindings) {
    if (!subject || !Array.isArray(grants) || grants.length === 0) {
      throw new Error('Invalid OIDC subject binding');
    }
    for (const grant of grants) {
      const domain = catalog.domains.find(({ id }) => id === grant?.domainId);
      if (!grant || !Object.hasOwn(rolePermissions, grant.role) || !domain
        || !Array.isArray(grant.plants) || grant.plants.length === 0
        || !grant.plants.every(plant => domain.plants.includes(plant))) {
        throw new Error('Invalid OIDC scope binding');
      }
    }
  }
  return bindings;
}

function trustedJwksFetch(ca) {
  return (url, { headers, signal }) => new Promise((resolve, reject) => {
    const fail = cause => reject(new TypeError('OIDC JWKS HTTPS request failed', { cause }));
    const request = get(url, { ca, headers: Object.fromEntries(headers), signal }, response => {
      response.on('error', fail);
      if (response.statusCode !== 200) {
        response.resume();
        resolve(new Response(null, { status: response.statusCode }));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size <= 64 * 1024) chunks.push(chunk);
        else request.destroy(new Error('OIDC JWKS response exceeds 64 KiB'));
      });
      response.on('end', () => resolve(new Response(Buffer.concat(chunks))));
    });
    request.on('error', fail);
  });
}

export function configureIdentity(env, catalog) {
  const {
    SAGE_OIDC_ISSUER: issuer, SAGE_OIDC_AUDIENCE: audience,
    SAGE_OIDC_JWKS_JSON: local, SAGE_OIDC_JWKS_URL: remote, SAGE_OIDC_JWKS_CA_PEM: ca,
    SAGE_OIDC_BINDINGS_JSON: bindingsJson
  } = env;
  if (!issuer || !audience || Boolean(local) === Boolean(remote) || (local && (bindingsJson || ca))) {
    throw new Error('Configure one OIDC issuer, audience and key source');
  }
  httpsUrl(issuer);
  let keySet;
  if (local) {
    const jwks = readConfigJson(local);
    const publicMembers = ['kty', 'kid', 'use', 'alg', 'key_ops', 'n', 'e', 'ext'];
    if (!Array.isArray(jwks?.keys) || jwks.keys.length === 0
      || !jwks.keys.every(key => key?.kty === 'RSA' && typeof key.kid === 'string' && key.kid
        && typeof key.n === 'string' && typeof key.e === 'string'
        && Object.keys(key).every(member => publicMembers.includes(member)))
      || new Set(jwks.keys.map(key => key.kid)).size !== jwks.keys.length) {
      throw new Error('Synthetic JWKS must contain uniquely identified public RSA keys only');
    }
    keySet = createLocalJWKSet(jwks);
  } else {
    keySet = createRemoteJWKSet(httpsUrl(remote), {
      timeoutDuration: 3000, ...(ca ? { [customFetch]: trustedJwksFetch(ca) } : {})
    });
  }
  const bindings = readBindings(local ? testBindings : readConfigJson(bindingsJson ?? '{}'), catalog);

  return async function authenticate(authorization) {
    const bearer = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(authorization ?? '');
    if (!bearer) return { status: 'unauthenticated' };
    try {
      const { payload } = await jwtVerify(bearer[1], keySet, {
        algorithms: ['RS256'], issuer, audience, requiredClaims: ['iss', 'aud', 'sub', 'exp']
      });
      if (typeof payload.sub !== 'string' || !payload.sub) return { status: 'unauthenticated' };
      return {
        status: 'authenticated', identity: {
          issuer, subject: payload.sub, grants: bindings.get(payload.sub) ?? []
        }
      };
    } catch (error) {
      if (remote && (error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid
        || error instanceof TypeError
        || (error instanceof errors.JOSEError && error.code === 'ERR_JOSE_GENERIC'))) {
        return { status: 'unavailable' };
      }
      return { status: 'unauthenticated' };
    }
  };
}
