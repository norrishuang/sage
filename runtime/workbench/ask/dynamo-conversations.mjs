// Conversation state shared by all Workbench tasks. Each item is claimed for one request at a time with a lease, so a
// task that stops in the middle of a turn blocks its conversation only until the lease ends.
import { randomUUID } from 'node:crypto';
import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { fail } from '../errors.mjs';
import { checkTurnRequest } from './turn.mjs';

// Longer than any turn: the AgentCore call of a turn stops after 105 seconds.
const leaseMs = 3 * 60 * 1000;
const maxStateBytes = 64 * 1024;
const timeoutMs = 5000;
// Context a conversation can lose without failing, in the order it is dropped from an oversized state.
const optional = ['semantic', 'previous', 'pending'];
const names = { '#id': 'id', '#issuer': 'issuer', '#subject': 'subject', '#busy': 'busy', '#until': 'busyUntil',
  '#lease': 'lease', '#state': 'state', '#expires': 'expiresAt' };
const used = (...expressions) => Object.fromEntries(Object.entries(names)
  .filter(([name]) => expressions.some(text => new RegExp(name + '\\b').test(text))));

function serialize(state) {
  const kept = { ...state };
  let text = JSON.stringify(kept);
  for (const key of optional) {
    if (Buffer.byteLength(text) <= maxStateBytes) break;
    delete kept[key];
    text = JSON.stringify(kept);
  }
  return text;
}

export function createDynamoConversationStore({ table, client = new DynamoDBClient({ maxAttempts: 3 }), now = Date.now,
  ttlSeconds = 15 * 60 }) {
  const seconds = () => Math.floor(now() / 1000);
  const send = (id, update, condition, values) => client.send(new UpdateItemCommand({
    TableName: table, Key: { id: { S: id } }, UpdateExpression: update, ConditionExpression: condition,
    ExpressionAttributeNames: used(update, condition), ExpressionAttributeValues: values,
    ReturnValues: 'ALL_NEW', ReturnValuesOnConditionCheckFailure: 'ALL_OLD'
  }), { abortSignal: AbortSignal.timeout(timeoutMs) });

  return {
    async begin(request, { issuer, subject }) {
      checkTurnRequest(request);
      const existing = request.conversationId !== undefined;
      const id = request.conversationId ?? randomUUID();
      const lease = randomUUID();
      const values = { ':issuer': { S: issuer }, ':subject': { S: subject }, ':busy': { BOOL: true }, ':lease': { S: lease },
        ':until': { N: String(now() + leaseMs) }, ':expires': { N: String(seconds() + ttlSeconds) } };
      const owned = '#issuer = :issuer AND #subject = :subject';
      let item;
      try {
        ({ Attributes: item } = await send(id,
          'SET #issuer = :issuer, #subject = :subject, #busy = :busy, #until = :until, #lease = :lease, #expires = :expires',
          existing ? owned + ' AND #expires > :seconds AND (#busy = :idle OR #until < :now)' : 'attribute_not_exists(#id)',
          { ...values, ...(existing ? { ':seconds': { N: String(seconds()) }, ':idle': { BOOL: false },
            ':now': { N: String(now()) } } : {}) }));
      } catch (error) {
        if (error?.name !== 'ConditionalCheckFailedException') fail('TOOL_UNAVAILABLE');
        const current = error.Item;
        // The SDK repeats a claim whose response was lost. That claim is already ours.
        if (current?.lease?.S === lease) item = current;
        else if (!current || current.issuer?.S !== issuer || current.subject?.S !== subject
          || Number(current.expiresAt?.N) <= seconds()) fail('CONVERSATION_EXPIRED');
        else fail('CONVERSATION_BUSY');
      }
      const state = JSON.parse(item?.state?.S ?? '{}');
      const { pending, selected, previous, semantic } = state;
      return { id, pending, selected, previous, semantic,
        // Returns false when the lease ended and another request claimed the conversation.
        async done(update = {}) {
          try {
            await send(id, 'SET #state = :state, #busy = :idle, #expires = :expires', '#lease = :lease AND #busy = :busy', {
              ':state': { S: serialize({ ...state, ...update }) }, ':idle': { BOOL: false }, ':busy': { BOOL: true },
              ':lease': { S: lease }, ':expires': { N: String(seconds() + ttlSeconds) } });
            return true;
          } catch (error) {
            if (error?.name === 'ConditionalCheckFailedException') return false;
            throw error;
          }
        } };
    }
  };
}
