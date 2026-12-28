import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const orca = process.env.ORCA_CLI_COMMAND || 'orca';
const [base, mode] = process.argv.slice(2);
assert(base, 'Usage: node scripts/t9-browser.mjs <same-origin-browser-base> [--scope|--forbidden|authorized-preview-path]');
const scopeCheck = mode === '--scope';
const forbiddenCheck = mode === '--forbidden';
const previewPath = scopeCheck || forbiddenCheck ? undefined : mode;
const url = new URL(previewPath ?? '/playground', base);
assert.equal(url.origin, new URL(base).origin);
const worktree = process.env.SAGE_T9_ORCA_WORKTREE;
let page;

async function browser(...args) {
  const { stdout } = await exec(orca, ['browser', ...args, '--json'], { timeout: 135_000 });
  const { ok, result, error } = JSON.parse(stdout);
  if (!ok) throw new Error('Orca browser failed: ' + error?.code);
  return result;
}

const run = (command, ...args) => browser(command, '--page', page, ...args);
const click = selector => run('click', '--expect-url', url.href, '--selector', selector);
const inspect = async expression => JSON.parse((await run('eval', '--expression', 'JSON.stringify((' + expression + '))')).result);
const wait = expression => run('wait', '--fn', expression, '--timeout', '120000');
const current = '.question-output';
const input = '#question';
const submit = '.composer button[type=submit]';
const text = selector => inspect('document.querySelector(' + JSON.stringify(selector) + ')?.innerText ?? ""');

async function instrument() {
  await inspect(`(() => {
    const fetcher = window.fetch.bind(window);
    window.t9Checks = [];
    window.fetch = async (path, init) => {
      const recorded = init?.method === 'POST' && (path === '/v1/ask' || path.endsWith('/preview'));
      const response = recorded && window.t9SimulateFailure
        ? new Response(JSON.stringify({ error: { code: 'TOOL_UNAVAILABLE' } }), { status: 503 })
        : await fetcher(path, init);
      if (recorded) {
        window.t9SimulateFailure = false;
        window.t9Checks.push({ path, sent: JSON.parse(init.body), http: response.status, data: await response.clone().json() });
      }
      return response;
    };
    return true;
  })()`);
}

async function action(selector) {
  const count = await inspect('window.t9Checks.length');
  await click(selector);
  await wait(`window.t9Checks.length === ${count + 1} && !document.querySelector('#question').readOnly`);
  return inspect('window.t9Checks.at(-1)');
}

async function ask(question) {
  await run('fill', '--expect-url', url.href, '--element', input, '--value', question);
  return action(submit);
}

const report = (scenario, { http, data }) => {
  const { requestId, status, view, domainId, plant, releaseId, snapshotId, dataAsOf, numbers } = data;
  console.log(JSON.stringify({ scenario, http, requestId, status, view, domainId, plant, releaseId, snapshotId, dataAsOf, numbers }));
};

const stock = '华东组件 A 的库存、需求和补货缺口是多少？';
try {
  ({ browserPageId: page } = await browser('tab', 'create', '--url', url.href, ...(worktree ? ['--worktree', worktree] : [])));
  await run('snapshot', '--interactive');
  await wait('Boolean(document.querySelector("#question"))');
  await instrument();
  if (forbiddenCheck) {
    const summaryQuestion = '华东工厂未来七天有多少种组件缺料，共缺多少件？';
    const summary = await ask(summaryQuestion);
    assert.equal(summary.http, 200);
    assert.equal(summary.data.numbers.shortage, 40);
    report('published shortage summary', summary);

    const forbiddenQuestion = '华南工厂未来七天有多少种组件缺料，共缺多少件？';
    const denied = await ask(forbiddenQuestion);
    assert.equal(denied.sent.conversationId, summary.data.conversationId);
    assert.equal(denied.http, 403);
    assert.equal(denied.data.error.code, 'FORBIDDEN');
    assert.equal(await text(current + ' .asked'), forbiddenQuestion);
    assert.match(await text(current + ' [role=alert]'), /无权访问/);
    assert.equal(await inspect('document.querySelector(".question-output .answer") === null'), true);
    await click('.playground > details > summary');
    assert.equal(await text('.conversation-history .asked'), summaryQuestion);
    report('out-of-scope question leaves the previous answer in history', denied);

    const zero = await ask('华东工厂组件 B 未来七天缺多少件？');
    assert.equal(zero.sent.conversationId, summary.data.conversationId);
    assert.equal(zero.http, 200);
    assert.equal(zero.data.numbers.shortage, 0);
    assert.match(await text(current + ' .conclusion'), /0 件/);
    report('authorized follow-up after a denied question', zero);
  } else if (scopeCheck) {
    const clarification = await ask('两座工厂的补货缺口有多少？');
    assert.equal(clarification.data.status, 'clarification_required');
    const options = clarification.data.options;
    const index = options.findIndex(option => option.plant === 'EAST' && option.domainId === 'replenishment');
    assert(index >= 0 && options.length > 1);
    await click(current + ' .clarification .suggestions button:nth-child(' + (index + 1) + ')');
    assert.match(await inspect('document.querySelector("#question").value'), /^华东工厂补货$/);
    const selected = await action(submit);
    assert.deepEqual(selected.sent, {
      question: '华东工厂补货', optionId: options[index].optionId, conversationId: clarification.data.conversationId
    });
    assert.equal(selected.data.plant, 'EAST');
    assert.equal(selected.data.numbers.shortage, 40);
    await click('.playground > details > summary');
    assert.match(await text('.conversation-history'), /两座工厂的补货缺口/);
    report('selected business scope in the same conversation', selected);
  } else if (previewPath) {
    const draft = await ask(stock);
    assert.equal(draft.data.view, 'preview');
    assert.match(await text(current + ' .answer-label'), /草稿口径/);
    await click('.preview-result > button');
    await wait('Boolean(document.querySelector(".comparison > div .answer"))');
    const active = await inspect('window.t9Checks.at(-1)');
    assert.equal(active.path, '/v1/ask');
    assert.equal(active.data.view, 'published');
    assert.equal(active.data.snapshotId, draft.data.snapshotId);
    assert.notEqual(active.data.releaseId, draft.data.releaseId);
    report('authorized draft preview', draft);
    report('published answer beside draft', active);
  } else {
    assert.deepEqual(await inspect('[...document.querySelectorAll("#navigation a")].map(a => a.pathname)'), ['/playground', '/metrics']);
    const summary = await ask('华东未来七天有多少种组件缺料，共缺多少件？');
    assert.equal(summary.data.numbers.shortage, 40);
    assert.equal(summary.data.numbers.affected, 1);
    report('published shortage summary', summary);

    await click('.composer button[type=button]');
    const detail = await ask(stock);
    assert.equal(detail.path, '/v1/ask');
    assert.deepEqual(detail.sent, { question: stock });
    assert.equal(detail.data.view, 'published');
    assert.equal(detail.data.numbers.stock, 80);
    assert.equal(detail.data.numbers.demand, 120);
    assert.equal(detail.data.numbers.shortage, 40);
    assert.equal(detail.data.snapshotId, summary.data.snapshotId);
    await run('focus', '--expect-url', url.href, '--element', current + ' .answer summary');
    await run('keypress', '--expect-url', url.href, '--key', 'Enter');
    assert.match(await text(current + ' .answer details[open]'), /生效清单/);
    assert((await text(current + ' .answer details[open]')).includes(detail.data.releaseId));
    report('published stock detail and keyboard evidence', detail);

    const direct = await inspect(`(window.t9Compare = null, void fetch('/v1/ask', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(${JSON.stringify(detail.sent)}) })
      .then(async response => { window.t9Compare = { http: response.status, data: await response.json() }; }), true)`);
    assert.equal(direct, true);
    await wait('Boolean(window.t9Compare)');
    const formal = await inspect('window.t9Compare');
    const comparable = ({ requestId, conversationId, ...result }) => result;
    assert.equal(formal.http, detail.http);
    assert.deepEqual(comparable(formal.data), comparable(detail.data));
    report('formal endpoint and Playground equivalent scope', formal);

    await click('.composer button[type=button]');
    const clarify = await ask('华东哪个供应商能供货？');
    assert.equal(clarify.data.status, 'clarification_required');
    assert.match(await text(current + ' .clarification'), /组件/);
    const supply = await ask('A');
    assert.equal(supply.sent.conversationId, clarify.data.conversationId);
    assert.equal(supply.data.status, 'answered');
    await click(current + ' .answer summary');
    assert.match(await text(current + ' .answer details[open]'), /QF-?001/);
    assert.match(await text(current + ' .answer details[open]'), /QT-?001/);
    assert.match(await text(current + ' .answer details[open]'), /SOP[\s\S]*4\.2/);
    assert.match(await text(current + ' .answer'), /2026-06-15/);
    assert.doesNotMatch(await text(current + ' .conclusion'), /QF-?002|供应商乙/);
    assert.match(await text(current + ' .answer details[open]'), /该日期不适用/);
    report('short clarification reply and qualified supplier citations', supply);

    const bom = await ask('那影响哪些成品？');
    assert.equal(bom.sent.conversationId, supply.data.conversationId);
    assert.equal(bom.http, 200, bom.data.error?.code);
    assert.match(await text(current + ' .conclusion'), /成品甲/);
    assert.match(await text(current + ' .conclusion'), /成品乙/);
    await click(current + ' .answer summary');
    assert.match(await text(current + ' .answer details[open]'), /成品物料清单/);
    report('same-conversation BOM follow-up', bom);

    const zero = await ask('华东组件 B 补货缺口');
    assert.equal(zero.data.numbers.shortage, 0);
    assert.match(await text(current + ' .conclusion'), /0 件/);
    report('recorded zero', zero);
    const empty = await ask('华东组件 Z 补货缺口');
    assert.equal(empty.data.status, 'no_records');
    assert.equal(empty.data.numbers, undefined);
    assert.match(await text(current + ' .answer-label'), /无记录/);
    report('no matching record', empty);
    const forbidden = await ask('华南组件 A 补货缺口');
    assert.equal(forbidden.http, 403);
    assert.match(await text(current + ' [role=alert]'), /无权访问/);
    report('out-of-scope query', forbidden);

    await inspect('window.t9SimulateFailure = true');
    const failure = await ask(stock);
    assert.equal(failure.http, 503);
    assert.equal(await inspect('document.querySelector("#question").value'), stock);
    assert.match(await text(current + ' [role=alert]'), /暂时无法读取业务数据/);
    const retry = await action(current + ' [role=alert] button');
    assert.deepEqual(retry.sent, failure.sent);
    assert.equal(retry.data.numbers.stock, 80);
    report('browser-injected 503 and real endpoint retry', retry);
    await run('reload');
    await wait('Boolean(document.querySelector("#question"))');
    assert.equal(await inspect('location.pathname'), '/playground');
    assert.equal(await text(current), '');
    await instrument();
    const afterReload = await ask(stock);
    assert.deepEqual(afterReload.sent, { question: stock });
    report('reload and fresh authorized question', afterReload);
  }
} finally {
  if (page) await browser('tab', 'close', '--page', page).catch(() => {});
}
