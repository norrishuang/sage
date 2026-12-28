import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fakeDynamo } from '../fake-dynamo.test.mjs';
import { createRateLimiter, readRateLimits } from './rate-limit.mjs';

const alice = { issuer: 'https://idp', subject: 'alice' };
const minute = 1_800_000_000;

test('limits have defaults and reject invalid values', () => {
  assert.deepEqual(readRateLimits(), { askPerMinute: 20, sqlPerMinute: 60 });
  assert.deepEqual(readRateLimits('{"askPerMinute":5}'), { askPerMinute: 5, sqlPerMinute: 60 });
  for (const json of ['{', '[]', 'null', '{"askPerMinute":0}', '{"sqlPerMinute":"9"}']) {
    assert.throws(() => readRateLimits(json), /Rate limit configuration is invalid/);
  }
});

for (const shared of [false, true]) {
  test((shared ? 'DynamoDB' : 'memory') + ' counters limit each user and kind per window', async () => {
    let time = (minute + 15) * 1000;
    const client = fakeDynamo();
    const open = () => createRateLimiter({ limits: { askPerMinute: 2, sqlPerMinute: 1 }, now: () => time,
      ...(shared ? { table: 'conversations', client } : {}) });
    const first = open();
    const second = shared ? open() : first;
    const record = {};
    await first('askPerMinute', alice, record);
    await second('askPerMinute', alice, record);
    assert.deepEqual(record.rateLimit, { kind: 'askPerMinute', limit: 2, count: 2, decision: 'allowed' });
    await assert.rejects(first('askPerMinute', alice, record), { code: 'RATE_LIMITED', retryAfter: 45 });
    assert.deepEqual(record.rateLimit, { kind: 'askPerMinute', limit: 2, count: 3, decision: 'denied' });
    await first('sqlPerMinute', alice, record);
    await first('askPerMinute', { ...alice, subject: 'bob' }, record);
    await first('askPerMinute', { ...alice, issuer: 'https://other' }, record);
    time += 45_000;
    await first('askPerMinute', alice, record);
    assert.equal(record.rateLimit.count, 1);
    if (shared) {
      const [id, item] = [...client.items][0];
      assert.match(id, new RegExp('^rate#[a-f0-9]{64}#' + minute + '$'));
      assert.equal(Number(item.expiresAt.N), minute + 120);
    }
  });
}

test('an unavailable counter allows the request and records it', async () => {
  const client = fakeDynamo();
  client.failure = new Error('outage');
  const record = {};
  await createRateLimiter({ limits: readRateLimits(), table: 't', client })('askPerMinute', alice, record);
  assert.deepEqual(record.rateLimit, { kind: 'askPerMinute', limit: 20, decision: 'allowed', reason: 'COUNTER_UNAVAILABLE' });
});
