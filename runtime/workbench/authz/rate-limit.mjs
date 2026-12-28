// Requests per user in fixed one-minute windows. Tasks share the counters in DynamoDB when a table is configured.
import { createHash } from 'node:crypto';
import { UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { SageError } from '../errors.mjs';

const windowSeconds = 60;
const timeoutMs = 1500;
const defaults = { askPerMinute: 20, sqlPerMinute: 60 };

export function readRateLimits(json) {
  if (!json) return defaults;
  let value;
  try { value = JSON.parse(json); } catch { throw new Error('Rate limit configuration is invalid'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Rate limit configuration is invalid');
  const limits = Object.fromEntries(Object.entries(defaults).map(([name, fallback]) => [name, value[name] ?? fallback]));
  if (Object.values(limits).some(limit => !Number.isInteger(limit) || limit < 1)) {
    throw new Error('Rate limit configuration is invalid');
  }
  return limits;
}

export function createRateLimiter({ limits, table, client, now = Date.now }) {
  let memory = { window: undefined, counts: new Map() };

  async function increment(id, window) {
    if (!table) {
      if (memory.window !== window) memory = { window, counts: new Map() };
      const count = (memory.counts.get(id) ?? 0) + 1;
      memory.counts.set(id, count);
      return count;
    }
    const { Attributes } = await client.send(new UpdateItemCommand({
      TableName: table, Key: { id: { S: id } }, UpdateExpression: 'ADD #count :one SET #expires = :expires',
      ExpressionAttributeNames: { '#count': 'count', '#expires': 'expiresAt' },
      ExpressionAttributeValues: { ':one': { N: '1' }, ':expires': { N: String(window + 2 * windowSeconds) } },
      ReturnValues: 'UPDATED_NEW'
    }), { abortSignal: AbortSignal.timeout(timeoutMs) });
    const count = Number(Attributes?.count?.N);
    if (!Number.isInteger(count)) throw new Error('Rate counter returned no value');
    return count;
  }

  // Counts one request and records the decision on the audit record. Throws RATE_LIMITED above the limit.
  return async function limit(kind, { issuer, subject }, record) {
    const max = limits[kind];
    const seconds = Math.floor(now() / 1000);
    const window = seconds - seconds % windowSeconds;
    const user = createHash('sha256').update(JSON.stringify([kind, issuer, subject])).digest('hex');
    let count;
    try {
      count = await increment('rate#' + user + '#' + window, window);
    } catch {
      // An outage of the counter must not stop answers.
      record.rateLimit = { kind, limit: max, decision: 'allowed', reason: 'COUNTER_UNAVAILABLE' };
      return;
    }
    record.rateLimit = { kind, limit: max, count, decision: count > max ? 'denied' : 'allowed' };
    if (count > max) throw Object.assign(new SageError('RATE_LIMITED'), { retryAfter: window + windowSeconds - seconds });
  };
}
