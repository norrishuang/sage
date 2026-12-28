// Evaluates the DynamoDB expressions the Workbench sends, so tests cover the real conditions. The name keeps this
// helper out of the container images.
import assert from 'node:assert/strict';

const plain = value => 'N' in value ? Number(value.N) : 'BOOL' in value ? value.BOOL : value.S;

export function fakeDynamo() {
  const items = new Map();
  const requests = [];
  const fake = { items, requests, failure: undefined, async send(command) {
    assert.equal(command.constructor.name, 'UpdateItemCommand');
    const { input } = command;
    requests.push(input);
    if (fake.failure) throw fake.failure;
    const { ExpressionAttributeNames: names, ExpressionAttributeValues: values, ConditionExpression: condition = '',
      UpdateExpression: update } = input;
    // DynamoDB rejects requests that declare a placeholder without using it, or use one without declaring it.
    const text = update + ' ' + condition;
    assert.deepEqual([...new Set(text.match(/#\w+/g))].sort(), Object.keys(names).sort());
    assert.deepEqual([...new Set(text.match(/:\w+/g))].sort(), Object.keys(values).sort());
    const id = input.Key.id.S;
    const current = items.get(id);
    if (condition) {
      const code = condition.replace(/attribute_not_exists\((#\w+)\)/g, '($1 === undefined)').replace(/ = /g, ' === ')
        .replaceAll(' AND ', ' && ').replaceAll(' OR ', ' || ')
        .replace(/#\w+/g, name => 'item(' + JSON.stringify(names[name]) + ')').replace(/:\w+/g, name => 'value("' + name + '")');
      const accepted = new Function('item', 'value', 'return ' + code)(
        name => current?.[name] && plain(current[name]), name => plain(values[name]));
      if (!accepted) {
        throw Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException', ...(current ? { Item: current } : {}) });
      }
    }
    const next = { ...current, id: { S: id } };
    for (const [, name, value] of update.matchAll(/(#\w+) = (:\w+)/g)) next[names[name]] = values[value];
    for (const [, name, value] of update.matchAll(/ADD (#\w+) (:\w+)/g)) {
      next[names[name]] = { N: String(Number(next[names[name]]?.N ?? 0) + Number(values[value].N)) };
    }
    items.set(id, next);
    if (fake.lostResponse) {
      fake.lostResponse = false;
      return fake.send(command);
    }
    return { Attributes: structuredClone(next) };
  } };
  return fake;
}
