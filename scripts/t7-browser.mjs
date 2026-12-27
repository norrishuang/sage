import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import models from '../extensions/cube/t7-models.cjs';

const exec = promisify(execFile);
const orca = process.env.ORCA_CLI_COMMAND || 'orca';
const list = '/metrics?domain=replenishment';
const detail = id => '/metrics/' + id + '?domain=replenishment';
const [current, older] = models.snapshots;
const [effective, draft] = models.loadModels();

async function browser(...args) {
  try {
    const { stdout } = await exec(orca, ['browser', ...args, '--json'], { timeout: 80_000 });
    const reply = JSON.parse(stdout);
    if (reply.ok) return reply.result;
  } catch {}
  throw new Error('Orca browser command failed: ' + args.slice(0, args[0] === 'tab' ? 2 : 1).join(' '));
}

async function withWorkbench(actor, path, test) {
  const launcher = spawn(process.execPath, ['scripts/open-t3.mjs', actor, '--no-open'],
    { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, AWS_PROFILE: 'cn', AWS_REGION: 'cn-northwest-1' } });
  const lines = createInterface({ input: launcher.stdout });
  const exited = once(launcher, 'exit');
  let timer;
  let page;
  try {
    const base = await Promise.race([
      new Promise(resolve => lines.on('line', line => {
        const url = line.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
        if (url) resolve(url);
      })),
      exited.then(() => { throw new Error(actor + ' launcher ended'); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(actor + ' launcher timed out')), 70_000); }),
    ]);
    const placement = process.env.SAGE_T7_ORCA_WORKTREE;
    ({ browserPageId: page } = await browser('tab', 'create', '--url', new URL(path, base).href,
      ...(placement ? ['--worktree', placement] : [])));
    const run = (command, ...args) => browser(command, '--page', page, ...args);
    const evaluate = async expression => JSON.parse((await run('eval', '--expression',
      'JSON.stringify((' + expression + '))')).result);
    const click = async selector => run('click', '--selector', selector, '--expect-url', await evaluate('location.href'));
    const wait = value => run('wait', '--text', value);
    const grepText = async selector => evaluate('document.querySelector(' + JSON.stringify(selector) + ')?.innerText ?? ""');
    const setComponent = component => run('fill', '--element', 'input[name="component"]', '--value', component);
    const setSnapshot = id => run('select', '--element', 'select[name="snapshotId"]', '--value', id);
    const metric = async value => {
      await run('wait', '--selector', '.metric-value');
      assert.match(await grepText('.metric-value'), new RegExp('^' + value + '\\s*件$'));
    };
    const query = () => click('form.source-form button[type="submit"]');
    const rows = () => evaluate('Array.from(document.querySelectorAll(".metric-table tbody tr"), row => Array.from(row.cells, cell => cell.textContent.trim()))');
    const capture = () => evaluate(`(() => {
      window.sageT7Acceptance = [];
      const originalFetch = window.fetch;
      window.fetch = async function(...args) {
        const response = await originalFetch.apply(this, args);
        if (args[1]?.method === 'POST' && /\\/metrics\\/(draft\\/)?query$/.test(new URL(response.url).pathname)) {
          const { requestId, snapshotId, provenance, rows, status, groupBy } = await response.clone().json();
          const input = JSON.parse(args[1].body);
          window.sageT7Acceptance.push({ requestId, snapshotId, provenance, rows, outcome: status, groupBy, component: input.component });
        }
        return response;
      };
      return true;
    })()`);
    const evidence = async (scenario, expectation) => {
      const record = await evaluate('window.sageT7Acceptance.at(-1)');
      assert.match(record.requestId, /^[a-f0-9-]{36}$/);
      assert.equal(record.snapshotId, expectation.snapshotId);
      assert.equal(record.provenance.modelRevision, expectation.revision);
      assert.equal(record.provenance.source.id, models.sourceId);
      assert.equal(record.outcome, expectation.outcome ?? 'answered');
      console.log(JSON.stringify({ scenario, actor, at: new Date().toISOString(), ...record }));
      return record;
    };
    await test({ run, evaluate, click, wait, grepText, setComponent, setSnapshot, metric, query, rows, capture, evidence });
  } finally {
    clearTimeout(timer);
    if (page) await browser('tab', 'close', '--page', page).catch(() => {});
    lines.close();
    if (launcher.exitCode === null) {
      launcher.kill('SIGTERM');
      await exited;
    }
  }
}

const published = { snapshotId: current.id, revision: effective.revision };
await withWorkbench('planner-east', list, async methods => {
  const { run, evaluate, click, wait, grepText, setComponent, setSnapshot, metric, query, rows, capture, evidence } = methods;
  await wait('缺料组件数');
  assert(await evaluate('!!document.querySelector(\'a[href*="/metrics/inventory.shortage_components"]\')'));
  await click('a[href*="/metrics/inventory.shortage_units"]');
  await metric(40);
  await capture();
  await query();
  await metric(40);
  const summary = await evidence('Workbench current summary', published);
  assert.equal(summary.rows[0].shortageComponents, 1);
  assert.deepEqual(await evaluate('Array.from(document.querySelector(\'select[name="plant"]\').options, option => option.value)'), ['EAST']);
  assert(!(await grepText('main')).includes('对照草稿口径'));

  await click('.metric-drilldown button');
  await wait('汇总与组件明细一致');
  const table = await rows();
  assert.deepEqual(table.sort(), [['组件 A', '40', '1', '80', '120', '80'], ['组件 B', '0', '0', '35', '35', '35']].sort());
  await evidence('Workbench reconciliation', published);
  await click('.metric-table tbody tr:first-child button');
  await metric(40);
  const a = await evidence('Workbench component A', published);
  assert.deepEqual(a.rows.map(row => [row.component, row.stockUnits, row.demandUnits, row.shortageUnits]), [['A', 80, 120, 40]]);
  await setComponent('B');
  await query();
  await metric(0);
  const b = await evidence('Workbench component B zero', published);
  assert.equal(b.rows[0].shortageUnits, 0);
  await setComponent('Z');
  await query();
  await wait('所选范围和快照没有匹配的记录。');
  await evidence('Workbench no data', { ...published, outcome: 'no_records' });
  await setComponent('');
  await setSnapshot(older.id);
  await query();
  await metric(500);
  await evidence('Workbench older snapshot', { ...published, snapshotId: older.id });

  await run('reload');
  await metric(40);
  assert.equal(await evaluate('new URL(location.href).pathname'), '/metrics/inventory.shortage_units');
  await run('back');
  await wait('缺料组件数');
  await run('forward');
  await metric(40);
});

await withWorkbench('metric-owner-east', detail('inventory.shortage_units'), async methods => {
  const { click, wait, grepText, metric, capture, evidence } = methods;
  await metric(40);
  await capture();
  await click('button.secondary:not(.metric-drilldown button)');
  await wait('可用量取现有库存与计划到货之和');
  const result = await evidence('Workbench independent draft revision', { snapshotId: current.id, revision: draft.revision });
  assert.equal(result.rows[0].shortageUnits, 0);
  assert.match(await grepText('.metric-draft-comparison'), /当前查询口径[\s\S]*40\s*件[\s\S]*草稿预览[\s\S]*0\s*件/);
});
