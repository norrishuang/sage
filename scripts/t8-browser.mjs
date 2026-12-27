import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const orca = process.env.ORCA_CLI_COMMAND || 'orca';
const domain = '?domain=replenishment';
const candidate = '/releases/ontology' + domain;
const baseline = '/releases/replenishment-2026-12-26.1' + domain;
const api = '/v1/domains/replenishment';
const [action = 'auth'] = process.argv.slice(2);
assert(['auth', 'prepare', 'approve', 'publish', 'rollback'].includes(action));

async function browser(...args) {
  try {
    const { stdout } = await exec(orca, ['browser', ...args, '--json'], { timeout: 80_000 });
    const result = JSON.parse(stdout);
    if (result.ok) return result.result;
    throw new Error(result.error?.code ?? 'failed');
  } catch (error) {
    let code = error.code ?? error.message.split('\n')[0];
    if (error.stdout) {
      try { code = JSON.parse(error.stdout).error?.code ?? code; } catch {}
    }
    throw new Error('Orca browser ' + args[0] + ' failed (' + code + ')');
  }
}

async function withPage(actor, path, check) {
  const launcher = spawn(process.execPath, ['scripts/open-t3.mjs', actor, '--no-open'],
    { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, AWS_PROFILE: 'cn', AWS_REGION: 'cn-northwest-1' } });
  const lines = createInterface({ input: launcher.stdout });
  const exited = once(launcher, 'exit');
  let timeout;
  let page;
  try {
    const base = await Promise.race([
      new Promise(resolve => lines.on('line', line => {
        const url = line.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
        if (url) resolve(url);
      })),
      exited.then(() => { throw new Error(actor + ' launcher exited before serving'); }),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(actor + ' launcher timed out')), 70_000); }),
    ]);
    const placement = process.env.SAGE_T8_ORCA_WORKTREE;
    const url = new URL(path, base).href;
    ({ browserPageId: page } = await browser('tab', 'create', '--url', url,
      ...(placement ? ['--worktree', placement] : [])));
    const run = (name, ...args) => browser(name, '--page', page, ...args);
    const inspect = async expression => JSON.parse((await run('eval', '--expression',
      'JSON.stringify((' + expression + '))')).result);
    const wait = (flag, value) => run('wait', flag, value, '--timeout', '65000');
    const click = selector => run('click', '--selector', selector, '--expect-url', url);
    const report = (scenario, data) => console.log(JSON.stringify({ scenario, actor, at: new Date().toISOString(), ...data }));
    await check({ run, inspect, wait, click, report });
  } finally {
    clearTimeout(timeout);
    if (page) await browser('tab', 'close', '--page', page).catch(() => {});
    lines.close();
    if (launcher.exitCode === null) {
      launcher.kill('SIGTERM');
      await exited;
    }
  }
}

if (action === 'auth') {
  await withPage('planner-east', '/playground', async ({ inspect, wait, report }) => {
    await wait('--selector', 'main');
    assert.equal(await inspect('document.querySelectorAll("#navigation a[href*=releases]").length'), 0);
    await inspect(`(() => {
      void Promise.all([
      fetch("${api}/candidates/ontology/release"),
      fetch("${api}/candidates/ontology/publish", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ operationId: "planner-denied", preparationId: "a".repeat(64), expectedPointerVersion: 0 })
      })
    ].map(async pending => {
      const result = await pending;
      const { requestId, error } = await result.json();
      return { status: result.status, requestId, code: error?.code };
    })).then(results => {
      window.t8BrowserAuth = results;
      document.documentElement.setAttribute("data-t8-auth", "ready");
    });
      return true;
    })()`);
    await wait('--selector', 'html[data-t8-auth="ready"]');
    const forbidden = await inspect('window.t8BrowserAuth');
    assert.deepEqual(forbidden.map(({ status, code }) => [status, code]), [[403, 'FORBIDDEN'], [405, 'METHOD_NOT_ALLOWED']]);
    for (const result of forbidden) {
      assert.match(result.requestId, /^[a-f0-9-]{36}$/);
      report('Planner denied candidate governance through same-origin browser', result);
    }
  });
} else {
  const [actor, path, success] = {
    prepare: ['editor-east', candidate, '候选已准备并送审。'],
    approve: ['reviewer-east', candidate, '审核决定已登记。'],
    publish: ['publisher-east', candidate, '发布操作已完成。'],
    rollback: ['publisher-east', baseline, '回滚操作已完成。'],
  }[action];
  await withPage(actor, path, async ({ inspect, wait, click, report }) => {
    const selector = '[data-action="' + action + '-release"]';
    await wait('--selector', selector);
    if (action === 'approve') await wait('--text', '校验、审批与回归证据');
    if (action === 'rollback') await wait('--text', '回滚到此版本');
    await inspect(`(() => {
      const fetcher = window.fetch;
      window.t8Acceptance = [];
      window.fetch = async (...args) => {
        const result = await fetcher(...args);
        if (args[1]?.method === 'POST' && result.url.includes('/v1/domains/replenishment/')) {
          const { requestId, prepared, event, manifest, error } = await result.clone().json();
          window.t8Acceptance.push({ status: result.status, requestId, preparationId: prepared?.preparationId,
            approval: prepared?.approval?.actor?.subject, event, releaseId: manifest?.releaseId, code: error?.code });
        }
        return result;
      };
      return true;
    })()`);
    await click(selector);
    await wait('--fn', 'window.t8Acceptance?.length > 0');
    const result = await inspect('window.t8Acceptance.at(-1)');
    assert.equal(result.status, 200, result.code);
    await wait('--text', success);
    assert.match(result.requestId, /^[a-f0-9-]{36}$/);
    if (action === 'approve') assert.equal(result.approval, actor);
    if (action === 'publish' || action === 'rollback') assert.equal(result.event.action, action);
    report('Workbench ' + action, result);
  });
}
