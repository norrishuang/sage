import assert from 'node:assert/strict';
import test from 'node:test';
import { exportJWK, generateKeyPair } from 'jose';
import { loadRegistry } from '../release/registry.mjs';
import { configureIdentity } from './identity.mjs';

const catalog = loadRegistry().catalog;
const base = { SAGE_OIDC_ISSUER: 'https://idp.example.com', SAGE_OIDC_AUDIENCE: 'sage' };

test('identity configuration never falls back to built-in subjects', async () => {
  const { publicKey } = await generateKeyPair('RS256');
  const jwks = JSON.stringify({ keys: [{ ...await exportJWK(publicKey), kid: 'k1', alg: 'RS256' }] });
  assert.throws(() => configureIdentity({ ...base, SAGE_OIDC_JWKS_JSON: jwks }, catalog), /bindings are required/);
  assert.throws(() => configureIdentity({ ...base, SAGE_OIDC_JWKS_URL: 'https://idp.example.com/jwks' }, catalog),
    /bindings are required/);
  const bindings = JSON.stringify({ alice: [{ role: 'planner', domainId: 'replenishment', plants: ['EAST'] }] });
  assert.equal(typeof configureIdentity({ ...base, SAGE_OIDC_JWKS_JSON: jwks, SAGE_OIDC_BINDINGS_JSON: bindings }, catalog),
    'function');
});
