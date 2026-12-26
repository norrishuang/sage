import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chinaAws, withTunnel } from './t4-tunnel.mjs';
import { signTestIdentity, signerKeyArn } from './t2-identity.mjs';

const exec = promisify(execFile);
const orca = process.env.ORCA_CLI_COMMAND || 'orca';
const domain = '/v1/domains/replenishment';
const workspace = domain + '/ontologies/workspaces/EAST';
const workbench = '/ontologies/workspaces/EAST?domain=replenishment';
const rootIri = 'https://example.invalid/sage/t5/replenishment/east';
const tag = randomUUID().slice(0, 8);
const rejectedClass = rootIri + '#DraftQualification' + tag;
const approvedClass = rootIri + '#Qualification' + tag;
const editedClass = rootIri + '#Certificate' + tag;
const predicate = rootIri + '#qualifies' + tag;
const subject = rootIri + '#supplier' + tag;
const editor = 'editor-east';
const reviewer = 'reviewer-east';
const reason = '请明确资质类与供应商关系 ' + tag;
const report = (scenario, evidence = {}) => console.log(JSON.stringify({
  scenario, ...evidence, at: new Date().toISOString(),
}));

async function browser(...args) {
  try {
    const { stdout } = await exec(orca, ['browser', ...args, '--json'], { timeout: 90_000 });
    const result = JSON.parse(stdout);
    if (result.ok) return result.result;
  } catch {
    // Exclude browser output and local URLs from the evidence stream.
  }
  throw new Error('Orca browser command failed (' + args[0] + ').');
}

async function withBrowser(subjectId, check) {
  const launcher = spawn(process.execPath, ['scripts/open-t3.mjs', subjectId, '--no-open'], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: launcher.stdout });
  const exited = once(launcher, 'exit');
  let page;
  let timer;
  try {
    const origin = await Promise.race([
      new Promise(resolve => lines.on('line', line => {
        const url = line.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
        if (url) resolve(url);
      })),
      exited.then(() => { throw new Error('T5 workbench launcher exited.'); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('T5 launcher timed out.')), 95_000); }),
    ]);
    const placement = process.env.SAGE_T5_ORCA_WORKTREE;
    ({ browserPageId: page } = await browser('tab', 'create', '--url', new URL(workbench, origin).href,
      ...(placement ? ['--worktree', placement] : [])));
    const run = (action, ...args) => browser(action, ...args, '--page', page);
    const evaluate = async expression => JSON.parse((await run('eval', '--expression',
      'JSON.stringify((' + expression + '))')).result);
    const click = selector => run('click', '--selector', selector);
    await check({
      run, evaluate, click,
      go: path => run('goto', '--url', new URL(path, origin).href),
      wait: value => run('wait', '--text', value),
      button: label => click('xpath=//main//button[normalize-space(.)="' + label + '"]'),
      fill: (selector, value) => run('fill', '--element', selector, '--value', value),
    });
  } finally {
    clearTimeout(timer);
    if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill('SIGINT');
    try { if (page) await browser('tab', 'close', '--page', page); }
    finally { lines.close(); await exited; }
  }
}

function mapping(klass) {
  return `@prefix rr: <http://www.w3.org/ns/r2rml#> .
<urn:sage:t5:test-map> rr:logicalTable [ rr:tableName "sage_t4_replenishment.inventory" ] ;
  rr:subjectMap [ rr:template "${rootIri}/supplier/{component_id}" ; rr:class <${klass}> ] ;
  rr:predicateObjectMap [ rr:predicate <urn:sage:t5:demand> ;
    rr:objectMap [ rr:column "net_demand_7d_units" ] ] .`;
}

const turtle = `@prefix owl: <http://www.w3.org/2002/07/owl#> .
<${rejectedClass}> a owl:Class .`;
const rdfXml = `<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
  xmlns:owl="http://www.w3.org/2002/07/owl#" xmlns:t5="${rootIri}#">
  <owl:Class rdf:about="${approvedClass}"/>
  <owl:ObjectProperty rdf:about="${predicate}"/>
  <rdf:Description rdf:about="${subject}"><t5:qualifies${tag} rdf:resource="${approvedClass}"/></rdf:Description>
</rdf:RDF>`;

async function main(base) {
  const key = signerKeyArn();
  const sessions = new Map();
  async function api(path, { actor = editor, method = 'GET', data, expected = 200 } = {}) {
    let session = sessions.get(actor);
    if (!session || Date.now() >= session.refreshAt) {
      session = { token: signTestIdentity(key, actor), refreshAt: Date.now() + 200_000 };
      sessions.set(actor, session);
    }
    const response = await fetch(base + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(90_000),
      headers: { authorization: 'Bearer ' + session.token, ...(data && { 'content-type': 'application/json' }) },
      body: data && JSON.stringify(data),
    });
    const body = await response.json();
    const requestId = response.headers.get('x-request-id');
    assert(requestId === body.requestId && /^[a-f0-9-]{36}$/.test(requestId ?? ''), 'Missing request ID.');
    if (response.status !== expected) {
      report('Unexpected HTTP response', { method, actor, status: response.status, expected, code: body.error?.code, requestId });
      throw new Error('T5 input or prerequisite failed.');
    }
    return { ...body, requestId };
  }
  async function waitRevision(prior, status) {
    const end = Date.now() + 105_000;
    while (Date.now() < end) {
      const result = await api(workspace + '/history');
      if (result.workspace.revision > prior && (!status || result.workspace.status === status)) {
        report('Observed committed workspace', {
          requestId: result.requestId, status: result.workspace.status, revision: result.workspace.revision,
        });
        return result.workspace;
      }
      await delay(1_000);
    }
    throw new Error('The expected T5 workspace revision was not observed.');
  }

  async function verifyExport(editorUi, sealed, exportRevision, fixtureTag, fixtureReason) {
    const repeat = await api(workspace + '/export', { method: 'POST',
      data: { operationId: randomUUID(), expectedRevision: sealed.revision } });
    assert(repeat.workspace.revision === sealed.revision && repeat.workspace.artifact.sha256 === sealed.artifact.sha256,
      'A repeated export must retain the same artifact and revision.');
    const history = await api(workspace + '/history');
    assert(history.history.filter(item => item.revision > exportRevision &&
      item.artifact?.sha256 === sealed.artifact.sha256).length === 1, 'Export wrote more than one history record.');
    const snapshot = await api(workspace + '/artifacts/' + sealed.artifact.sha256);
    const bytes = Buffer.from(snapshot.owlBase64, 'base64');
    assert(createHash('sha256').update(bytes).digest('hex') === sealed.artifact.sha256
      && bytes.length === sealed.artifact.byteLength && sealed.artifact.shardName.startsWith('version-'),
    'The readonly shard and original OWL bytes must verify.');
    const xml = bytes.toString('utf8');
    assert(xml.includes('Qualification' + fixtureTag) && xml.includes('Certificate' + fixtureTag)
      && !xml.includes('DraftQualification' + fixtureTag), 'The OWL must contain only the accepted fixture classes.');
    assert(snapshot.revisions.some(entry => entry.mapping.sha256 === sealed.mapping.sha256 &&
      entry.review.approvalIris.length > 0), 'Digest lookup must reach the mapping and approval.');
    report('Fixed shard export, repeat and digest lookup', { requestIds: [repeat.requestId, history.requestId, snapshot.requestId],
      sha256: sealed.artifact.sha256, shard: sealed.artifact.shardName, bytes: bytes.length,
      approvalCount: sealed.review.approvalIris.length, mappingRevision: sealed.mapping.revision,
      mappingSha256: sealed.mapping.sha256 });

    const graph = await api(workspace);
    assert(graph.graph.classes.some(item => item.iri === rootIri + '#Qualification' + fixtureTag)
      && graph.graph.properties.some(item => item.iri === rootIri + '#qualifies' + fixtureTag)
      && graph.graph.relations.some(item => {
        const triple = JSON.stringify(item);
        return triple.includes(rootIri + '#supplier' + fixtureTag)
          && triple.includes(rootIri + '#qualifies' + fixtureTag)
          && triple.includes(rootIri + '#Qualification' + fixtureTag);
      }), 'The approved graph must expose the real class, property and relationship.');
    report('Approved class, property and relationship are browsable', { requestId: graph.requestId });

    await editorUi.wait('再次导出固定版');
    await editorUi.button('按摘要查询');
    await editorUi.wait('下载原始 OWL');
    await editorUi.wait(sealed.artifact.sha256);
    await editorUi.go('/ontologies/workspaces/EAST/history?domain=replenishment');
    await editorUi.wait(fixtureReason);
    await editorUi.wait('已导出');
    report('OWL lookup and rejection history displayed in browser');
  }

  const before = await api(domain + '/manifest', { actor: 'planner-east' });
  async function verifyPublished() {
    const after = await api(domain + '/manifest', { actor: 'planner-east' });
    assert(before.releaseId === after.releaseId && JSON.stringify(before.manifest) === JSON.stringify(after.manifest),
      'T5 changed the published Context release.');
    report('Published domains manifest unchanged', { releaseId: after.releaseId, requestIds: [before.requestId, after.requestId] });
  }
  if (process.argv[2] === '--resume-export') {
    const revision = Number(process.argv[3]);
    assert(Number.isSafeInteger(revision) && revision > 0, 'Use --resume-export with the approved revision number.');
    const { workspace: current, history } = await api(workspace + '/history');
    assert((current.status === 'approved' && current.revision === revision)
      || (current.status === 'exported' && current.revision === revision + 1), 'Expected exact approved or exported revision.');
    const rejected = history.find(item => item.revision < revision && item.status === 'changes_requested' &&
      item.review?.reason?.startsWith('请明确资质类与供应商关系 '));
    const fixtureTag = rejected?.review.reason.split(' ').at(-1);
    assert(/^[a-f0-9]{8}$/.test(fixtureTag ?? ''), 'The approved fixture has no recoverable rejection case.');
    const data = { operationId: 't5-acceptance-resume-rev' + revision, expectedRevision: revision };
    const initial = await api(workspace + '/export', { method: 'POST', data });
    const replay = await api(workspace + '/export', { method: 'POST', data });
    assert(initial.workspace.status === 'exported' && replay.replayed === true &&
      replay.workspace.revision === initial.workspace.revision &&
      replay.workspace.artifact.sha256 === initial.workspace.artifact.sha256, 'Exact request replay must preserve the export.');
    report('Recovered approved export and replayed exact operation', {
      requestIds: [initial.requestId, replay.requestId], revision, operationId: data.operationId,
    });
    await withBrowser(editor, async ui => {
      await ui.wait('再次导出固定版');
      await ui.button('再次导出固定版');
      const deadline = Date.now() + 25_000;
      let status;
      do {
        status = await ui.evaluate(`performance.getEntriesByType('resource')
          .findLast(entry => new URL(entry.name).pathname.endsWith('/export'))?.responseStatus ?? null`);
        if (!status) await delay(500);
      } while (!status && Date.now() < deadline);
      assert(status === 200, 'Same-revision export from the real browser must return HTTP 200.');
      await verifyExport(ui, initial.workspace, revision, fixtureTag, rejected.review.reason);
    });
    await verifyPublished();
    return;
  }
  const sources = await api(domain + '/sources');
  const source = sources.managedSources.find(item =>
    item.database === 'sage_t4_replenishment' && item.table === 'inventory' && item.scan?.readable);
  assert(source?.scan.columns.some(({ name }) => name === 'net_demand_7d_units'), 'The T4 fixture source must be readable.');
  const existingSop = sources.managedSops.find(item => item.revisions?.length >= 2);
  assert(existingSop, 'T4 retained SOP fixture revisions are required.');
  const oldSop = await api(domain + '/sops/' + encodeURIComponent(existingSop.id) + '/revisions/1', { actor: 'data-owner-east' });
  assert(oldSop.sop.revision === 1 && oldSop.sop.clauses.length > 0 &&
    createHash('sha256').update(oldSop.sop.text).digest('hex') === oldSop.sop.contentSha256,
  'A previous SOP revision and its text digest must still be readable.');
  report('T4 Glue columns and immutable SOP revision remain readable', { requestIds: [sources.requestId, oldSop.requestId] });
  let { workspace: current } = await api(workspace);
  assert(['draft', 'exported'].includes(current.status), 'Finish or reconcile the prior T5 workflow before replay.');
  const write = action => (data = {}) => api(workspace + '/' + action, {
    method: 'POST', actor: editor, expected: 403,
    data: { operationId: randomUUID(), expectedRevision: current.revision, ...data },
  });

  const checks = await Promise.all([
    api(workspace, { actor: 'planner-east', expected: 403 }),
    api(workspace, { actor: 'planner-south', expected: 403 }),
    api(workspace + '/edit', { actor: reviewer, method: 'POST', expected: 403,
      data: { operationId: randomUUID(), expectedRevision: current.revision, edit: { kind: 'createClass', iri: editedClass } } }),
  ]);
  report('Planner, cross-domain and reviewer-write refusals', { requestIds: checks.map(result => result.requestId) });

  const dir = await mkdtemp(join(tmpdir(), 'sage-t5-'));
  try {
    const draftFile = join(dir, 'draft.ttl');
    const approvedFile = join(dir, 'corrected.owl');
    await Promise.all([writeFile(draftFile, turtle), writeFile(approvedFile, rdfXml)]);
    await withBrowser(editor, async editorUi => {
      await withBrowser(reviewer, async reviewerUi => {
        async function action(ui, name, state) {
          const beforeRevision = current.revision;
          await ui.button(name);
          current = await waitRevision(beforeRevision, state);
          if (ui === editorUi) await ui.wait('修订');
        }
        async function upload(file) {
          await editorUi.run('upload', '--element', 'main input[type=file]', '--files', file);
          await action(editorUi, '导入本体', current.status === 'changes_requested' ? current.status : 'draft');
        }
        async function saveMapping(klass) {
          await editorUi.fill('main textarea', mapping(klass));
          for (const name of ['component_id', 'net_demand_7d_units']) {
            await editorUi.run('check', '--element', 'xpath=//label[contains(text(),"' + name + '")]/input');
          }
          await action(editorUi, '保存 R2RML 与字段绑定', current.status);
        }
        await editorUi.wait('导入 OWL 本体');
        await upload(draftFile);
        await saveMapping(rejectedClass);
        const draftMapping = current.mapping;
        await action(editorUi, '提交当前变更', 'pending_review');
        const denied = await write('review')({ decision: 'approved' });
        report('Submitting editor cannot review', { requestId: denied.requestId });

        await reviewerUi.go(workbench);
        await reviewerUi.wait(rejectedClass);
        const firstDiff = await api(workspace + '/diff', { actor: reviewer });
        assert(firstDiff.diff.commits.some(commit => commit.authorIri && JSON.stringify(commit.additions).includes(rejectedClass)),
          'The first reviewer diff must contain the actual staged class and author.');
        report('Reviewer observed actual Turtle pending diff', { requestId: firstDiff.requestId, commits: firstDiff.diff.commits.length });
        const select = 'xpath=//label[contains(text(),"审核决定")]/select';
        await reviewerUi.run('select', '--element', select, '--value', 'changes_requested');
        await reviewerUi.fill('xpath=//label[contains(text(),"退回理由")]/input', reason);
        await action(reviewerUi, '确认审核决定', 'changes_requested');
        assert(current.review.reason === reason, 'The return reason must be persisted.');

        await editorUi.go(workbench);
        await editorUi.wait(reason);
        await upload(approvedFile);
        await editorUi.button('进入 VocBench 项目编辑');
        await editorUi.wait('VocBench 项目编辑');
        await editorUi.fill('input[placeholder="https://…"]', editedClass);
        await action(editorUi, '保存编辑', 'changes_requested');
        await editorUi.click('main a.back');
        await editorUi.wait('R2RML 映射与来源字段');
        await saveMapping(approvedClass);
        assert(current.mapping.revision > draftMapping.revision && current.mapping.sha256 !== draftMapping.sha256,
          'Correction must produce a new mapping revision.');
        await action(editorUi, '提交当前变更', 'pending_review');
        await reviewerUi.go(workbench);
        await reviewerUi.wait(editedClass);
        const secondDiff = await api(workspace + '/diff', { actor: reviewer });
        const stage = JSON.stringify(secondDiff.diff.commits);
        assert(stage.includes(editedClass) && stage.includes(approvedClass) && stage.includes(predicate)
          && !stage.includes(rejectedClass), 'The correction diff must contain real OWL and controlled editor changes.');
        report('Reviewer observed corrected OWL and editor diff', { requestId: secondDiff.requestId, commits: secondDiff.diff.commits.length });
        await reviewerUi.run('select', '--element', select, '--value', 'approved');
        await action(reviewerUi, '确认审核决定', 'approved');
        assert(current.review.approvalIris.length > 0 && current.review.reviewer.subject === reviewer,
          'The approval must have upstream History IRIs and the distinct reviewer.');

        await editorUi.go(workbench);
        await editorUi.wait('已批准');
        const exportRevision = current.revision;
        await action(editorUi, '导出固定版 OWL', 'exported');
        await verifyExport(editorUi, current, exportRevision, tag, reason);
      });
    });
  } finally {
    await rm(dir, { force: true, recursive: true });
  }

  await verifyPublished();
}

async function previewRegression() {
  await withBrowser(editor, async ui => {
    const preview = '/releases/replenishment-draft/preview?domain=replenishment';
    await ui.go(preview);
    await ui.run('wait', '--selector', 'main[aria-busy="false"] form.composer #question');
    const question = '华东组件 A 补货缺口是多少？';
    await ui.fill('main form.composer #question', question);
    assert(await ui.evaluate('document.querySelector("main form.composer #question").value') === question,
      'T3 draft preview question was not entered.');
    await ui.click('main form.composer button[type="submit"]');
    await ui.wait('缺口 0 件');
    await ui.click('main .preview-result > button');
    await ui.wait('缺口 40 件');
    const evidence = await ui.evaluate(`[...document.querySelectorAll('main .comparison .answer')].map(answer => ({
      text: answer.querySelector('.conclusion')?.innerText,
      requestId: answer.querySelector('small')?.textContent.match(/[a-f0-9-]{36}/)?.[0],
    }))`);
    assert(evidence.length === 2 && evidence[0].text === '组件 A 缺口 0 件。'
      && evidence[1].text === '组件 A 缺口 40 件。', 'T3 draft and published answers must differ.');
    report('T3 editor browser draft 0 and published 40', { evidence, requestIds: evidence.map(item => item.requestId).filter(Boolean) });
    await ui.go('/ontologies?domain=replenishment');
    const publishedArtifact = 'main a[href^="/ontologies/"]:not([href^="/ontologies/workspaces/"])';
    await ui.run('wait', '--selector', publishedArtifact);
    await ui.click(publishedArtifact);
    await ui.wait('制品信息');
    report('T3 published ontology artifact view remains reachable');
  });
}

try {
  assert(!process.env.NODE_DEBUG && !process.env.NODE_DEBUG_NATIVE, 'Disable Node debug output.');
  process.env.AWS_PROFILE = 'cn';
  process.env.AWS_REGION = 'cn-northwest-1';
  process.env.SAGE_T2_SIGNING_KEY_ARN ??= chinaAws('cloudformation', 'describe-stacks',
    '--stack-name', 'SageDomainsTestIdentity', '--query',
    "Stacks[0].Outputs[?OutputKey=='SigningKeyArn'].OutputValue | [0]", '--output', 'text');
  if (process.argv[2] === '--preview-regression') await previewRegression();
  else await withTunnel(main);
} catch (error) {
  console.error(error instanceof assert.AssertionError || /^T5 |^Orca |^The expected|^Missing request/.test(error.message)
    ? error.message : 'T5 acceptance did not complete.');
  process.exitCode = 1;
}
