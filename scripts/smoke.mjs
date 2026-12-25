import assert from 'node:assert/strict';

const args = process.argv.slice(2);
const base = args.find(arg => !arg.startsWith('--')) ?? 'http://127.0.0.1:8080';
const useModel = args.includes('--model');
const onAgentCore = args.includes('--agentcore');
const path = args.includes('--preview') ? '/api/runtime-check' : '/api/ask';
const ask = question => fetch(new URL(path, base), {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ question, useModel }),
  signal: AbortSignal.timeout(150_000),
});
const response = await ask(useModel
  ? '按 2026 年 6 月 15 日的记录，华东工厂第一种组件需要补货多少？哪些成品受影响？请引用 SOP。'
  : '按 2026 年 6 月 15 日的记录，华东组件 A 需要补货多少？');
const result = await response.json();
assert.equal(response.status, 200, JSON.stringify(result));
assert.equal(result.component, 'A');
assert.equal(result.shortage, 40);
assert.deepEqual(result.bom.map(x => x.productId).sort(), ['P-01', 'P-02']);
assert.equal(result.recommended.quoteId, 'QT-001');
assert.equal(result.recommended.version, 'V1');
assert.equal(Number(result.recommended.price), 350);
assert.equal(result.suppliers.find(x => x.quoteId === 'QT-002').status, 'ineligible');
assert.deepEqual(result.clauses.map(x => x.id), ['3.1', '4.2', '5.1']);
assert.equal(result.modelStatus, useModel ? 'used' : 'fixed');
if (onAgentCore) assert.equal(result.backend, 'agentcore');
const control = await ask('华东组件 B 需要补货吗？');
const noShortage = await control.json();
assert.equal(control.status, 200, JSON.stringify(noShortage));
assert.equal(noShortage.shortage, 0);
assert.equal(noShortage.recommended, null);
assert.equal((await ask('华南组件 A 缺多少？')).status, 403);
console.log(JSON.stringify(result, null, 2));
