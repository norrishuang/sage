#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const orca = process.env.ORCA_CLI_COMMAND || 'orca';
const repo = fileURLToPath(new URL('../', import.meta.url));
const eastQuestion = '华东组件 A 补货缺口是多少？';
const southQuestion = '华南质量检验情况如何？';
const candidate = '/releases/replenishment-draft?domain=replenishment';
const preview = '/releases/replenishment-draft/preview?domain=replenishment';

const report = (scenario, evidence = {}) => console.log(JSON.stringify({ scenario, ...evidence }));

async function browser(...args) {
  const { stdout } = await exec(orca, ['browser', ...args, '--json'], { cwd: repo, timeout: 40_000 });
  const output = JSON.parse(stdout);
  assert(output.ok, `Orca browser ${args[0]} failed: ${output.error?.message ?? 'unknown error'}`);
  return output.result;
}

function raw(base, path, options) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: new URL(base).port, path, agent: false, ...options }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.setTimeout(10_000, () => req.destroy());
    req.end();
  });
}

async function proxyGuards(base) {
  const results = Object.fromEntries(await Promise.all([
    ['unexpected host', '/v1/me', { headers: { host: 'unrelated.invalid' } }, 421],
    ['cross origin', '/v1/me', { headers: { origin: 'http://127.0.0.1:8022', 'sec-fetch-site': 'same-site' } }, 403],
    ['direct API navigation', '/v1/me', {}, 403],
    ['non-SAGE target', 'http://unrelated.invalid/v1/me', { headers: { 'sec-fetch-site': 'same-origin' } }, 400],
    ['maintenance write', '/v1/domains/replenishment/candidates/replenishment-draft/publish', {
      method: 'POST', headers: { 'sec-fetch-site': 'same-origin', origin: new URL(base).origin },
    }, 405],
  ].map(async ([label, path, options, expected]) => {
    const status = await raw(base, path, options);
    assert.equal(status, expected, label);
    return [label, status];
  })));
  report('loopback proxy boundaries', { results });
}

async function withBrowser(subject, check) {
  const launcher = spawn(process.execPath, ['scripts/open-t3.mjs', subject, '--no-open'], {
    cwd: repo, env: { ...process.env, AWS_PROFILE: process.env.AWS_PROFILE || 'cn' }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: launcher.stdout });
  const closed = once(launcher, 'exit');
  let page;
  let timer;
  try {
    const base = await Promise.race([
      new Promise(resolve => lines.on('line', line => {
        const match = line.match(/(?:^|\s)(http:\/\/127\.0\.0\.1:\d+\/)(?=\s|$)/);
        if (match) resolve(match[1]);
      })),
      closed.then(([code]) => { throw new Error(`T3 launcher exited (${subject}, ${code}).`); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`T3 launcher timed out (${subject}).`)), 100_000); }),
    ]);
    clearTimeout(timer);
    const workspace = process.env.SAGE_T3_ORCA_WORKTREE;
    ({ browserPageId: page } = await browser('tab', 'create', '--url', base, ...(workspace ? ['--worktree', workspace] : [])));
    const run = (action, ...args) => browser(action, ...args, '--page', page);
    const evaluate = async expression => JSON.parse((await run('eval', '--expression', `JSON.stringify((${expression}))`)).result);
    const wait = value => run('wait', '--text', value);
    const click = selector => run('click', '--selector', selector);
    const go = path => run('goto', '--url', new URL(path, base).href);
    const path = () => evaluate('location.pathname');
    const requestFor = prefix => evaluate(`performance.getEntriesByType('resource').filter(e => new URL(e.name).pathname.startsWith(${JSON.stringify(prefix)})).at(-1)?.responseStatus ?? null`);
    async function question(text, answer, selector = '.conclusion') {
      await run('fill', '--element', '#question', '--value', text);
      await click('form button[type="submit"]');
      await wait(answer);
      const result = await evaluate(`({text: document.querySelector(${JSON.stringify(selector)})?.innerText, requestId: document.querySelector('main small')?.textContent.match(/[0-9a-f-]{36}/)?.[0] })`);
      assert(result.text?.includes(answer), `${subject}: ${result.text ?? 'no answer'} did not contain ${answer}`);
      return result;
    }
    const evidence = async expected => {
      await click('.answer summary');
      const value = await evaluate(`document.querySelector('.answer details[open]')?.innerText ?? ''`);
      assert(value.includes(expected), `${subject}: evidence missing ${expected}`);
      return value;
    };
    await check({ base, run, evaluate, wait, click, go, path, requestFor, question, evidence });
  } finally {
    clearTimeout(timer);
    if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill('SIGINT');
    try { if (page) await browser('tab', 'close', '--page', page); }
    finally {
      lines.close();
      await closed;
    }
  }
}

async function planner(subject, ui) {
  const { base, run, evaluate, wait, click, go, path, question, evidence, requestFor } = ui;
  const east = subject === 'planner-east';
  const [scope, absent] = east ? ['华东', '华南'] : ['华南', '华东'];
  const [own, other] = east ? [eastQuestion, southQuestion] : [southQuestion, eastQuestion];
  await wait('你想了解什么');
  assert.equal(await path(), '/playground');
  const nav = await evaluate(`[...document.querySelectorAll('#navigation a')].map(a => a.pathname)`);
  assert.deepEqual(nav, ['/playground', '/metrics']);
  await click('#account summary');
  const grants = await evaluate(`document.querySelector('#account details[open]').innerText`);
  assert(grants.includes(scope) && !grants.includes(absent) && grants.includes(subject));

  const ownAnswer = await question(own, east ? '缺口 40 件' : '检查 20 批，合格 18 批');
  assert(ownAnswer.requestId);
  const tool = east ? 'ontop-component-detail' : 'cube-inspection-summary';
  const proof = await evidence(tool);
  assert(proof.includes('数据快照') && proof.includes('工具修订'));
  assert.equal(await evaluate(`document.querySelector('.answer-label').innerText.includes('合成样例')`), true);
  assert.equal(await requestFor('/v1/ask'), 200);
  const denial = await question(other, '当前身份无权访问', '[role="alert"]');
  assert.equal(await requestFor('/v1/ask'), 403);
  report('Ningxia planner navigation, evidence and cross-scope denial', { subject, nav, ownAnswer, tool, denial });

  for (const route of ['/sources', '/ontologies', '/validation', '/releases', candidate, preview]) {
    await go(route);
    await wait('当前身份无权访问');
    assert.equal(await evaluate(`Boolean(document.querySelector('#question, main a[href*="/preview"]'))`), false);
  }
  await go(east ? '/metrics?domain=quality' : '/metrics?domain=replenishment');
  await wait('当前身份无权访问');
  report('planner direct maintenance, preview and opposite-domain routes denied', { subject, rejected: 7 });

  await go('/#metrics');
  await wait(east ? '补货' : '质量');
  assert.equal(await path(), '/metrics');
  const metricLink = 'main a[href^="/metrics/"]';
  await click(metricLink);
  await wait('指标定义');
  const detail = await path();
  assert.match(detail, /^\/metrics\/[^/]+$/);
  await run('reload');
  await wait('指标定义');
  assert.equal(await path(), detail);
  assert.equal(await requestFor('/v1/me'), 200);
  await run('back');
  await run('wait', '--selector', metricLink);
  assert.equal(await path(), '/metrics');
  report('legacy hash, detail hard reload and back', { subject, detail });

  if (!east) return;
  await go('/playground');
  await wait('你想了解什么');
  const zero = await question('华东组件 B 补货缺口', '缺口 0 件');
  const absentRecord = await question('华东组件 C 补货缺口', '没有找到该组件记录');
  await evidence('数据快照');
  assert.equal(await evaluate(`document.querySelector('.answer-label').innerText.includes('无记录')`), true);
  report('Ningxia zero and no-record responses', { zero, absentRecord });

  await evaluate(`(() => {
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (input === '/v1/ask') {
        window.fetch = realFetch;
        return Promise.resolve(new Response(JSON.stringify({ error: { code: 'TOOL_UNAVAILABLE' } }), { status: 503 }));
      }
      return realFetch(input, init);
    };
    return true;
  })()`);
  await question(own, '暂时无法读取业务数据', '[role="alert"]');
  assert.equal(await evaluate('document.querySelector("#question").value'), own);
  await click('[role="alert"] button');
  await wait('缺口 40 件');
  assert.equal(await requestFor('/v1/ask'), 200);
  const retryId = await evaluate(`document.querySelector('.answer small').textContent.match(/[0-9a-f-]{36}/)[0]`);
  report('simulated browser-only 503; real Ningxia retry', { retryId });

  await run('viewport', '--width', '390', '--height', '844', '--scale', '1', '--mobile');
  await go('/playground');
  await wait('你想了解什么');
  const mobileAnswer = await question(own, '缺口 40 件');
  await evidence(tool);
  const viewport = await evaluate(`({width: innerWidth, content: document.documentElement.scrollWidth})`);
  assert.equal(viewport.width, 390);
  assert(viewport.content <= viewport.width);
  report('390px narrow-screen question and evidence', { viewport, mobileAnswer });
  await proxyGuards(base);
}

async function editor(ui) {
  const { evaluate, wait, click, go, path, question, evidence, requestFor } = ui;
  await wait('你想了解什么');
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('#navigation a')].map(a => a.pathname)`),
    ['/playground', '/sources', '/ontologies', '/metrics', '/validation', '/releases']);
  const views = {};
  for (const [module, list, detail] of [['sources', '数据源', 'Glue 表'], ['ontologies', '本体', '制品信息'], ['metrics', '指标', '指标定义']]) {
    await click(`#navigation a[href="/${module}"]`);
    await wait(list);
    const selector = module === 'sources'
      ? 'main a[href^="/sources/stock?"]'
      : module === 'ontologies' ? 'main a[href^="/ontologies/ontology?"]' : `main a[href^="/${module}/"]`;
    await ui.run('wait', '--selector', selector);
    await click(selector);
    await wait(detail);
    views[module] = await path();
  }
  await click('#navigation a[href="/validation"]');
  await ui.run('wait', '--selector', 'main[aria-busy="false"]');
  if (await evaluate('!!document.querySelector(".validation-legacy:not([open]) > summary")')) {
    await click('.validation-legacy > summary');
  }
  await wait('校验引擎');
  views.validation = await path();
  await click('#navigation a[href="/releases"]');
  await wait('replenishment-2026-12-26.1');
  await click('main a[href^="/releases/replenishment-2026-12-26.1?"]');
  await wait('审批记录');
  views.release = await path();
  await go(candidate);
  await wait('与已生效清单比较');
  await click('main a[href*="/preview?"]');
  await wait('草稿预览');
  assert.equal(await path(), new URL(preview, ui.base).pathname);
  const draftAnswer = await question(eastQuestion, '缺口 0 件');
  await evidence('replenishment-draft.1');
  assert.equal(await requestFor('/v1/domains/replenishment/preview'), 200);
  await click('.preview-result > button');
  await wait('缺口 40 件');
  const comparison = await evaluate(`[...document.querySelectorAll('.comparison .conclusion')].map(item => item.innerText)`);
  assert.deepEqual(comparison, ['组件 A 缺口 0 件。', '组件 A 缺口 40 件。']);
  assert.equal(await requestFor('/v1/ask'), 200);
  await click('#navigation a[href="/playground"]');
  await wait('你想了解什么');
  const published = await question(eastQuestion, '缺口 40 件');
  await evidence('ontop-component-detail');
  assert.equal(await requestFor('/v1/ask'), 200);
  report('editor modules, details, draft 0 and published 40', { views, draftAnswer, comparison, published });
}

const checks = {
  'planner-east': ui => planner('planner-east', ui),
  'planner-south': ui => planner('planner-south', ui),
  'editor-east': editor,
  admin: async ({ wait, question, evaluate, click, requestFor }) => {
    await wait('你想了解什么');
    await question('华南补货和质量检验', '请补充问题范围', '.clarification');
    assert.equal(await evaluate(`document.querySelectorAll('.clarification button').length`), 2);
    await click('.clarification button:nth-child(2)');
    assert((await evaluate('document.querySelector("#question").value')).startsWith('华南'));
    assert.equal(await requestFor('/v1/ask'), 200);
    const clarified = await question(southQuestion, '检查 20 批，合格 18 批');
    report('Ningxia clarification and follow-up in the same Playground', { options: 2, clarified });
  },
  anonymous: async ({ wait, evaluate, requestFor }) => {
    await wait('需要有效会话');
    assert.deepEqual(await evaluate(`[...document.querySelectorAll('#navigation a, #question')].map(e => e.textContent)`), []);
    assert.equal(await requestFor('/v1/me'), 401);
    const requestId = await evaluate(`document.querySelector('[role="alert"] small').textContent.match(/[0-9a-f-]{36}/)[0]`);
    report('Ningxia anonymous identity rejection', { status: 401, requestId });
  },
};

const subjects = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(checks);
for (const subject of subjects) {
  assert(Object.hasOwn(checks, subject), `Unknown replay subject: ${subject}`);
  await withBrowser(subject, checks[subject]);
}
