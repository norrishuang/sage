import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const repo = fileURLToPath(new URL('../', import.meta.url));
const orca = process.env.ORCA_CLI_COMMAND || 'orca';
const [phase = 'baseline'] = process.argv.slice(2);
assert(['baseline', 'rename', 'revoke', 'restored', 't3'].includes(phase), 'Expected baseline, rename, revoke, restored, or t3.');
const path = '/sources?domain=replenishment';
const sourceLink = 'main a[href^="/sources/glue/"]';
const sopLink = 'main a[href^="/sources/sop/"]';
const title = '宁夏 T4 验收 SOP ' + new Date().toISOString();
const report = (scenario, proof = {}) => console.log(JSON.stringify({ scenario, phase, ...proof, at: new Date().toISOString() }));

async function browser(...args) {
  const { stdout } = await exec(orca, ['browser', ...args, '--json'], { cwd: repo, timeout: 60_000 });
  const output = JSON.parse(stdout);
  assert(output.ok, 'Orca browser operation failed: ' + args[0]);
  return output.result;
}

async function withBrowser(subject, check) {
  const launcher = spawn(process.execPath, ['scripts/open-t3.mjs', subject, '--no-open'], {
    cwd: repo, env: { ...process.env, AWS_PROFILE: process.env.AWS_PROFILE ?? 'cn' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: launcher.stdout });
  const closed = once(launcher, 'exit');
  let page;
  let timer;
  try {
    const base = await Promise.race([
      new Promise(resolve => lines.on('line', line => {
        const url = line.match(/https?:\/\/127\.0\.0\.1:\d+\//)?.[0];
        if (url) resolve(url);
      })),
      closed.then(([code]) => { throw new Error('The Ningxia workbench launcher exited (' + code + ').'); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The Ningxia launcher timed out.')), 100_000); }),
    ]);
    clearTimeout(timer);
    const workspace = process.env.SAGE_T4_ORCA_WORKTREE ?? process.env.SAGE_T3_ORCA_WORKTREE;
    ({ browserPageId: page } = await browser('tab', 'create', '--url', base, ...(workspace ? ['--worktree', workspace] : [])));
    const run = (action, ...args) => browser(action, ...args, '--page', page);
    const evaluate = async expression => JSON.parse((await run('eval', '--expression', 'JSON.stringify((' + expression + '))')).result);
    const go = target => run('goto', '--url', new URL(target, base).href);
    const wait = value => run('wait', '--text', value);
    const waitSelector = selector => run('wait', '--selector', selector);
    const click = selector => run('click', '--selector', selector);
    const text = () => evaluate('document.querySelector("main").innerText');
    const href = selector => evaluate('document.querySelector(' + JSON.stringify(selector) + ')?.getAttribute("href") ?? null');
    const status = suffix => evaluate(`performance.getEntriesByType('resource').filter(entry =>
      new URL(entry.name).pathname.endsWith(${JSON.stringify(suffix)})).at(-1)?.responseStatus ?? null`);
    await check({ run, evaluate, go, wait, waitSelector, click, text, href, status });
  } finally {
    clearTimeout(timer);
    if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill('SIGINT');
    try { if (page) await browser('tab', 'close', '--page', page); }
    finally { lines.close(); await closed; }
  }
}

async function owner(ui) {
  const { run, evaluate, go, wait, waitSelector, click, text, href, status } = ui;
  await go(path);
  await wait('已登记的 Glue 表');
  await waitSelector('main select[name="table"], ' + sourceLink + ', main input[type=file]');
  let registered = await href(sourceLink);
  if (phase === 'baseline' && !registered) {
    await waitSelector('main select[name="table"]');
    const choices = await evaluate(`[...document.querySelectorAll('select[name="database"], select[name="table"]')]
      .map(select => [...select.options].map(option => option.value))`);
    assert.deepEqual(choices, [['sage_t4_replenishment'], ['inventory']]);
    await click('form:has(select[name="table"]) button[type="submit"]');
    await run('wait', '--url', '/sources/glue/');
    await wait('net_demand_7d_units');
    assert.equal(await status('/replenishment/sources'), 200);
    registered = await evaluate('location.pathname + location.search');
    report('owner registered the Glue source in the Ningxia browser', { source: registered, choices });
  } else {
    assert(registered, 'The isolated Glue source must already be registered.');
    await click(sourceLink);
  }

  if (phase !== 'baseline') {
    const expected = {
      rename: ['planned_demand_7d_units', 'net_demand_7d_units', 'inventory-inventory_snapshot', 'inventory.shortage_units'],
      revoke: ['不可读'],
      restored: ['net_demand_7d_units', '可读'],
    }[phase];
    for (const item of expected) await wait(item);
    const body = await text();
    if (phase === 'revoke') assert(!body.includes('net_demand_7d_units'));
    report('owner viewed latest source report in the Ningxia browser', { source: registered, expected });
    return;
  }

  await click('form.scan-form button[type="submit"]');
  await wait('扫描完成。可读。');
  assert.equal(await status('/scan'), 200);
  report('owner rescanned the source in the Ningxia browser', { source: registered, status: 200 });

  async function upload(version, expected) {
    const input = 'main input[type="file"]';
    await waitSelector(input);
    await run('fill', '--element', 'main input[name="title"]', '--value', title);
    await run('upload', '--element', input, '--files',
      fileURLToPath(new URL('./t4-sop-v' + version + '.txt', import.meta.url)));
    await click('form:has(input[type="file"]) button[type="submit"]');
    await run('wait', '--url', '/revisions/' + version);
    await wait(expected);
    assert.equal(await status('/replenishment/sops'), 200);
    return evaluate('location.pathname + location.search');
  }

  await go(path);
  const v1 = await upload(1, '4.2 华东补货的初次检查');
  await click('main a.back[href^="/sources/sop/"]');
  const v2 = await upload(2, '4.3 华东补货的复核');
  await go(v1);
  await wait('4.2 华东补货的初次检查');
  assert(!(await text()).includes('4.3 华东补货的复核'));
  report('owner uploaded two SOP files and reopened revision 1 in the Ningxia browser', { v1, v2 });
  await go(path);
  await waitSelector(sopLink);
}

async function t3Regression() {
  for (const [subject, question, answer] of [
    ['planner-east', '华东组件 A 补货缺口是多少？', '缺口 40 件'],
    ['planner-south', '华南质量检验情况如何？', '检查 20 批，合格 18 批'],
  ]) {
    await withBrowser(subject, async ({ go, wait, run, click, evaluate, status }) => {
      await go('/playground');
      await wait('你想了解什么');
      await run('fill', '--element', '#question', '--value', question);
      await click('form button[type="submit"]');
      await wait(answer);
      assert.equal(await status('/v1/ask'), 200);
      await click('.answer summary');
      await wait('数据快照');
      const requestId = await evaluate('document.querySelector("main small")?.textContent.match(/[a-f0-9-]{36}/)?.[0]');
      assert(requestId);
      report('T3 published answer and expandable evidence', { subject, requestId, answer });
    });
  }
  await withBrowser('editor-east', async ({ go, wait, run, click, evaluate, status }) => {
    await go('/releases/replenishment-draft/preview?domain=replenishment');
    await wait('草稿');
    await run('fill', '--element', '#question', '--value', '华东组件 A 补货缺口是多少？');
    await click('form button[type="submit"]');
    await wait('缺口 0 件');
    assert.equal(await status('/preview'), 200);
    await click('.preview-result > button');
    await wait('缺口 40 件');
    assert.equal(await status('/v1/ask'), 200);
    assert.deepEqual(await evaluate('[...document.querySelectorAll(".comparison .conclusion")].map(item => item.innerText)'),
      ['组件 A 缺口 0 件。', '组件 A 缺口 40 件。']);
    const requestId = await evaluate('document.querySelector("main small")?.textContent.match(/[a-f0-9-]{36}/)?.[0]');
    assert(requestId);
    report('T3 editor compares draft 0 with active 40 in Ningxia browser', { requestId });
  });
}

if (phase === 't3') await t3Regression();
else await withBrowser('data-owner-east', owner);
if (phase === 'baseline') {
  await withBrowser('editor-east', async ({ go, wait, evaluate }) => {
    await go(path);
    await wait('已登记的 Glue 表');
    assert.equal(await evaluate('Boolean(document.querySelector("main input[type=file], main select[name=table]"))'), false);
    report('editor sees sources without upload or registration controls');
  });
  await withBrowser('planner-east', async ({ go, wait, evaluate }) => {
    await go(path);
    await wait('当前身份无权访问');
    assert.equal(await evaluate('Boolean(document.querySelector("main form"))'), false);
    report('planner is denied direct source maintenance in the Ningxia browser');
  });
}
