import assert from 'node:assert/strict';
import test from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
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

const planners = { id: 'planners', idpGroups: ['sage-planners', 'East Planners'], workgroup: 'sage-sql-planners',
  roleArn: 'arn:aws-cn:iam::123456789012:role/sage-data-planners',
  grants: [{ role: 'planner', domainId: 'replenishment', plants: ['EAST'] }] };
const auditors = { id: 'auditors', idpGroups: ['sage-auditors'], workgroup: 'sage-sql-auditors',
  roleArn: 'arn:aws-cn:iam::123456789012:role/sage-data-auditors',
  grants: [{ role: 'reviewer', domainId: 'quality', plants: ['SOUTH'] }] };

async function setup(extra) {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwks = JSON.stringify({ keys: [{ ...await exportJWK(publicKey), kid: 'k1', alg: 'RS256' }] });
  const authenticate = configureIdentity({ ...base, SAGE_OIDC_JWKS_JSON: jwks,
    SAGE_ACCESS_GROUPS_JSON: JSON.stringify([planners, auditors]), ...extra }, catalog);
  return async (claims, subject = 'alice') => {
    const token = await new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setSubject(subject)
      .setIssuer(base.SAGE_OIDC_ISSUER).setAudience(base.SAGE_OIDC_AUDIENCE).setExpirationTime('2m').sign(privateKey);
    return (await authenticate('Bearer ' + token)).identity;
  };
}

test('IdP groups add the grants of configured access groups in both claim shapes', async () => {
  const binding = { role: 'bi_reader', domainId: 'replenishment', plants: ['EAST'] };
  const identify = await setup({ SAGE_OIDC_BINDINGS_JSON: JSON.stringify({ alice: [binding] }) });
  for (const groups of [['sage-planners', 'sage-auditors', 'other', 7, null, {}], 'sage-planners  other sage-auditors']) {
    const identity = await identify({ groups });
    assert.deepEqual(identity.accessGroups, ['auditors', 'planners']);
    assert.deepEqual(identity.grants, [binding, ...planners.grants, ...auditors.grants]);
  }
  assert.deepEqual((await identify({ groups: ['East Planners', 'sage-planners'] }, 'bob')).grants, planners.grants);
});

test('unknown groups and other claims never grant access', async () => {
  const identify = await setup({ SAGE_OIDC_BINDINGS_JSON: '{}' });
  const injected = [{ role: 'admin', domainId: 'quality', plants: ['SOUTH'] }];
  for (const claims of [{}, { groups: ['unknown', 'planners', 'SAGE-PLANNERS'] }, { groups: injected, grants: injected, accessGroups: ['planners'] },
    { groups: { 0: 'sage-planners' } }, { groups: [['sage-planners']] }, { groups: 1 }, { roles: ['sage-planners'] },
    { groups: [...Array.from({ length: 200 }, (_, index) => 'g' + index), 'sage-planners'] }]) {
    const { grants, accessGroups } = await identify(claims);
    assert.deepEqual({ grants, accessGroups }, { grants: [], accessGroups: [] });
  }
});

test('the groups claim name is configurable and bindings are optional with access groups', async () => {
  const identify = await setup({ SAGE_OIDC_GROUPS_CLAIM: 'https://idp.example.com/groups' });
  assert.deepEqual((await identify({ 'https://idp.example.com/groups': ['sage-planners'] })).accessGroups, ['planners']);
  assert.deepEqual((await identify({ groups: ['sage-planners'] })).accessGroups, []);
  await assert.rejects(setup({ SAGE_ACCESS_GROUPS_JSON: '[]' }), /bindings are required/);
});

test('invalid access groups are rejected', async () => {
  const other = { ...auditors, id: 'other', idpGroups: ['x'] };
  for (const groups of [{}, [null], [{ ...planners, id: 'Planners' }], [{ ...planners, idpGroups: [] }], [{ ...planners, idpGroups: [''] }],
    [{ ...planners, grants: [] }], [{ ...planners, grants: [{ ...planners.grants[0], role: 'root' }] }],
    [{ ...planners, grants: [{ ...planners.grants[0], domainId: 'none' }] }],
    [{ ...planners, grants: [{ ...planners.grants[0], plants: ['NOWHERE'] }] }],
    [{ ...planners, roleArn: 'arn:aws-cn:iam::123:role/x' }], [{ ...planners, roleArn: 'arn:aws-cn:iam::123456789012:user/x' }],
    [{ ...planners, workgroup: 'a b' }], [planners, { ...other, id: 'planners' }],
    [planners, { ...other, idpGroups: ['sage-planners'] }], [{ ...planners, idpGroups: ['a', 'a'] }]]) {
    await assert.rejects(setup({ SAGE_ACCESS_GROUPS_JSON: JSON.stringify(groups) }), /access group|Access group|scope binding/, JSON.stringify(groups));
  }
});
