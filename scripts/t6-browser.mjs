import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const orca = process.env.ORCA_CLI_COMMAND || 'orca';
const validation = '/validation?domain=replenishment&candidate=ontology';
const release = '/releases/ontology?domain=replenishment';
const log = (scenario, evidence) => console.log(JSON.stringify({
  scenario, at: new Date().toISOString(), ...evidence,
}));

async function browser(...args) {
  try {
    const { stdout } = await exec(orca, ['browser', ...args, '--json'], { timeout: 90_000 });
    const response = JSON.parse(stdout);
    if (response.ok) return response.result;
  } catch {
    // Avoid passing local browser URLs and response bodies to the evidence stream.
  }
  throw new Error('Orca browser action failed (' + args[0] + ' ' + args[1] + ').');
}

async function withBrowser(actor, path, check) {
  const launcher = spawn(process.execPath, ['scripts/open-t3.mjs', actor, '--no-open'],
    { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, AWS_PROFILE: 'cn', AWS_REGION: 'cn-northwest-1' } });
  const lines = createInterface({ input: launcher.stdout });
  const exited = once(launcher, 'exit');
  let tab;
  let timer;
  try {
    const origin = await Promise.race([
      new Promise(resolve => lines.on('line', line => {
        const local = line.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
        if (local) resolve(local);
      })),
      exited.then(() => { throw new Error(actor + ' workbench launcher exited.'); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Workbench launcher timed out.')), 95_000); }),
    ]);
    const placement = process.env.SAGE_T6_ORCA_WORKTREE;
    ({ browserPageId: tab } = await browser('tab', 'create', '--url', new URL(path, origin).href,
      ...(placement ? ['--worktree', placement] : [])));
    const run = (command, ...args) => browser(command, '--page', tab, ...args);
    const evaluate = async expression => JSON.parse((await run('eval', '--expression',
      'JSON.stringify((' + expression + '))')).result);
    const wait = value => run('wait', '--text', value);
    const select = (name, value) => run('select', '--element', 'select[name="' + name + '"]', '--value', value);
    const click = async action => run('click', '--selector', '[data-action="' + action + '"]',
      '--expect-url', await evaluate('location.href'));
    const go = target => run('goto', '--url', new URL(target, origin).href);
    // Capture only response metadata from actual feature writes.
    const capture = () => evaluate(`(() => {
      window.t6Evidence = [];
      const realFetch = window.fetch;
      window.fetch = async function(...args) {
        const response = await realFetch.apply(this, args);
        const path = new URL(response.url).pathname;
        if (args[1]?.method === 'POST' && /\\/(validation|publish)$/.test(path)) {
          window.t6Evidence.push({ path, status: response.status, requestId: response.headers.get('x-request-id') });
        }
        return response;
      };
      return true;
    })()`);
    const request = async status => {
      const evidence = await evaluate('window.t6Evidence.at(-1)');
      assert.equal(evidence?.status, status);
      assert.match(evidence.requestId, /^[a-f0-9-]{36}$/);
      return evidence;
    };
    await check({ evaluate, wait, select, click, go, capture, request });
  } finally {
    clearTimeout(timer);
    if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill('SIGINT');
    try { if (tab) await browser('tab', 'close', '--page', tab); }
    finally { lines.close(); await exited; }
  }
}

async function publish(ui, status, message) {
  await ui.go(release);
  await ui.wait('真实发布校验门槛');
  await ui.capture();
  await ui.click('check-release-gate');
  await ui.wait(message);
  log('Browser requests release', await ui.request(status));
}

let missingReportId;
await withBrowser('publisher-east', release, async publisher => {
  await withBrowser('quality-owner-east', validation, async quality => {
    await quality.wait('样本快照');
    await quality.capture();
    const reports = new Map();
    for (const [sampleId, outcome, issue] of [
      ['t6-valid-1', '通过'],
      ['t6-missing-end-2', '未通过', 'MinCountConstraintComponent'],
      ['t6-reversed-3', '未通过', 'LessThanOrEqualsConstraintComponent'],
      ['t6-repaired-4', '通过'],
    ]) {
      await quality.select('sampleId', sampleId);
      const previousPath = await quality.evaluate('location.pathname');
      await quality.click('run-validation');
      const deadline = Date.now() + 120_000;
      while (await quality.evaluate('location.pathname') === previousPath) {
        assert(Date.now() < deadline, 'Validation did not open a new report.');
        await delay(500);
      }
      await quality.wait('结果与覆盖范围');
      await quality.wait('补货 · ' + outcome);
      if (issue) {
        await quality.wait('QF-T6-001');
        await quality.wait(issue);
        await quality.wait(issue.startsWith('Min') ? '#validTo' : '#validFrom');
      }
      const path = await quality.evaluate('location.pathname');
      const reportId = path.split('/').at(-1);
      assert.match(reportId, /^[a-f0-9]{64}$/);
      assert(![...reports.values()].includes(reportId), 'Expected a new batch after submitting the next snapshot.');
      reports.set(sampleId, reportId);
      log('Browser runs SHACL', { ...(await quality.request(200)), sampleId, reportId, outcome, issue });
      await publish(publisher, issue ? 409 : 501, issue
        ? '当前校验未通过或出错' : '发布校验门槛已通过，等待发布流程接入');
    }
    await quality.select('compareReportId', reports.get('t6-missing-end-2'));
    await quality.wait('所选批次');
    await quality.wait('valid_to');
    const repaired = reports.get('t6-repaired-4');
    missingReportId = reports.get('t6-missing-end-2');
    await quality.go('/validation/' + repaired + '?domain=replenishment&candidate=ontology');
    await quality.wait('本批次覆盖的目标没有发现违规');
    await quality.wait(repaired);
    log('Browser compares failures and reopens repaired report',
      { repairedReportId: repaired, comparedReportId: reports.get('t6-missing-end-2') });
  });
});

const missingPath = '/validation/' + missingReportId + '?domain=replenishment&candidate=ontology';
await withBrowser('editor-east', missingPath, async editor => {
  await editor.wait('QF-T6-001');
  const details = await editor.evaluate(`({
    readOnly: !document.querySelector('[data-action="run-validation"]'),
    source: document.querySelector('main a[href*="&field=valid_to"]')?.getAttribute('href'),
    artifact: document.querySelector('main a[href*="/artifacts/"][href*="&mapping="]')?.getAttribute('href')
  })`);
  assert(details.readOnly && details.source && details.artifact, 'Expected read-only issue and artifact links.');
  await editor.go(details.source);
  await editor.wait('valid_to');
  await editor.go(details.artifact);
  await editor.wait('下载原始 OWL');
  log('Browser follows source field and sealed artifact links', {
    reportId: missingReportId, field: 'valid_to', source: details.source, artifact: details.artifact,
  });
});
