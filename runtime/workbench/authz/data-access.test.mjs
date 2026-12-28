import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createDataAccess } from './data-access.mjs';

const issuer = 'https://idp.example.com';
const arn = id => 'arn:aws-cn:iam::123456789012:role/sage-data-' + id;
const group = (id, ...grants) => ({ id, idpGroups: [id], grants, roleArn: arn(id), workgroup: 'sage-sql-' + id });
const grant = (role, domainId, ...plants) => ({ role, domainId, plants });
const groups = [group('planners', grant('planner', 'replenishment', 'EAST'), grant('bi_reader', 'replenishment', 'SOUTH')),
  group('admins', grant('admin', 'replenishment', 'EAST', 'SOUTH'), grant('admin', 'quality', 'SOUTH')),
  group('readers', grant('bi_reader', 'replenishment', 'EAST'))];
const person = (accessGroups, bindings = [], subject = 'alice') => ({ issuer, subject, accessGroups,
  grants: [...bindings, ...groups.filter(({ id }) => accessGroups.includes(id)).flatMap(({ grants }) => grants)] });
const digest = subject => createHash('sha256').update(issuer + subject).digest('hex');

function setup(options = {}) {
  const state = { time: Date.parse('2026-12-28T00:00:00Z'), inputs: [], reply: null };
  const sts = { async send({ constructor, input }, { abortSignal }) {
    assert.equal(constructor.name, 'AssumeRoleCommand');
    assert.ok(abortSignal);
    state.inputs.push(input);
    const id = String(state.inputs.length);
    return state.reply ? state.reply() : { Credentials: { AccessKeyId: id, SecretAccessKey: 's', SessionToken: 't',
      Expiration: new Date(state.time + input.DurationSeconds * 1000) } };
  } };
  return { state, ...createDataAccess({ groups, sts, region: 'cn-north-1', now: () => state.time,
    clientFor: credentials => ({ credentials }), ...options }) };
}

test('one group with ask decides the role, and only its own ask plants', () => {
  const { resolve } = setup();
  assert.deepEqual(resolve(person(['planners', 'readers'], [grant('planner', 'replenishment', 'SOUTH')]), 'replenishment'),
    { mode: 'group', groupId: 'planners', roleArn: arn('planners'), workgroup: 'sage-sql-planners', plants: ['EAST'] });
});

test('subject bindings keep the service identity and identities without ask are refused', () => {
  const { resolve } = setup();
  assert.deepEqual(resolve(person(['readers'], [grant('planner', 'replenishment', 'EAST')]), 'replenishment'), { mode: 'service' });
  assert.throws(() => resolve(person(['readers']), 'replenishment'), { code: 'FORBIDDEN' });
  assert.throws(() => resolve(person(['planners']), 'quality'), { code: 'FORBIDDEN' });
});

test('several groups with ask on the domain are ambiguous only there', () => {
  const { resolve } = setup();
  assert.throws(() => resolve(person(['planners', 'admins']), 'replenishment'), { code: 'ACCESS_AMBIGUOUS', groups: ['admins', 'planners'] });
  assert.equal(resolve(person(['planners', 'admins']), 'quality').groupId, 'admins');
});

test('AssumeRole names the user and the group', async () => {
  const { state, resolve, athenaFor } = setup();
  const identity = person(['planners']);
  const client = await athenaFor(identity, resolve(identity, 'replenishment'));
  assert.deepEqual(client.credentials, { accessKeyId: '1', secretAccessKey: 's', sessionToken: 't', expiration: new Date(state.time + 900_000) });
  assert.deepEqual(state.inputs, [{ RoleArn: arn('planners'), RoleSessionName: 'sage-' + digest('alice').slice(0, 16),
    SourceIdentity: 'alice', DurationSeconds: 900, Tags: [{ Key: 'sage:group', Value: 'planners' }] }]);
});

test('subjects that STS cannot carry become a stable hash', async () => {
  const { state, resolve, athenaFor } = setup();
  const subjects = ['a.b+c=d,e@f-g_h', 'x', 'auth0|42', '\u5f20\u4e09', 'line\nbreak', 'alice\n', 'a'.repeat(64), 'a'.repeat(65)];
  for (const subject of subjects) {
    const identity = person(['planners'], [], subject);
    await athenaFor(identity, resolve(identity, 'replenishment'));
  }
  assert.deepEqual(state.inputs.map(({ SourceIdentity }) => SourceIdentity),
    subjects.map((subject, index) => [0, 6].includes(index) ? subject : 'sub-' + digest(subject).slice(0, 40)));
});

test('clients are shared per user and role until two minutes before expiry', async () => {
  const { state, resolve, athenaFor } = setup();
  const alice = person(['planners']);
  const get = identity => athenaFor(identity, resolve(identity, 'replenishment'));
  const [first, second] = await Promise.all([get(alice), get(alice)]);
  assert.equal(first, second);
  assert.notEqual(await get(person(['planners'], [], 'bob')), first);
  assert.notEqual(await get(person(['admins'])), first);
  assert.equal(state.inputs.length, 3);
  state.time += 780_000 - 1;
  assert.equal(await get(alice), first);
  state.time += 1;
  assert.notEqual(await get(alice), first);
  assert.equal(state.inputs.length, 4);
});

test('the cache drops its oldest entry', async () => {
  const { state, resolve, athenaFor } = setup();
  const get = subject => {
    const identity = person(['planners'], [], subject);
    return athenaFor(identity, resolve(identity, 'replenishment'));
  };
  for (let index = 0; index <= 500; index++) await get('user-' + index);
  await get('user-1');
  assert.equal(state.inputs.length, 501);
  await get('user-0');
  assert.equal(state.inputs.length, 502);
});

test('STS failures are opaque and not cached', async () => {
  const { state, resolve, athenaFor } = setup();
  const identity = person(['planners']);
  const resolved = resolve(identity, 'replenishment');
  for (const reply of [() => { throw new Error('denied ' + arn('planners')); }, () => ({}),
    () => ({ Credentials: { AccessKeyId: 'a', SecretAccessKey: 's', SessionToken: 't' } }),
    () => ({ Credentials: { AccessKeyId: 'a', SecretAccessKey: 's', SessionToken: 't', Expiration: new Date(state.time - 1) } })]) {
    state.reply = reply;
    await assert.rejects(athenaFor(identity, resolved), error => {
      assert.equal(error.code, 'ACCESS_UNAVAILABLE');
      assert.equal(error.message, 'ACCESS_UNAVAILABLE');
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  state.reply = null;
  assert.ok(await athenaFor(identity, resolved));
  await assert.rejects(athenaFor(identity, { mode: 'service' }), { code: 'ACCESS_UNAVAILABLE' });
});
