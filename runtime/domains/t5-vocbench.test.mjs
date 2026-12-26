import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createVocbenchAdapter } from './t5-vocbench.mjs';
import { createSession, owl } from './t5-vocbench-client.mjs';

const issuer = 'https://t5.example.invalid';
const editor = { issuer, subject: 'editor' };
const reviewer = { issuer, subject: 'reviewer' };
const baseIri = 'https://example.invalid/ontology';
const project = 'sage-t5-test';
const projectScope = { domainId: 'replenishment', plant: 'EAST', candidateId: 'ontology', project };
const emails = Object.fromEntries(['editor', 'reviewer', 'sealer'].map(role => [role, role + '@example.invalid']));
const userIri = role => 'http://semanticturkey.uniroma2.it/users/' + emails[role];
const context = actor => ({ ...projectScope, actor });
const account = role => ({ email: emails[role], passwordEnv: 'SAGE_T5_ST_' + role.toUpperCase() + '_PASSWORD' });
const env = {
  SAGE_T5_ST_URL: 'http://vocbench.test.invalid',
  SAGE_T5_ST_PROJECTS_JSON: JSON.stringify([{ ...projectScope, baseIri }]),
  SAGE_T5_ST_IDENTITIES_JSON: JSON.stringify([
    { ...editor, role: 'editor', ...account('editor') }, { ...reviewer, role: 'reviewer', ...account('reviewer') },
  ]),
  SAGE_T5_ST_SEALER_JSON: JSON.stringify(account('sealer')),
  ...Object.fromEntries(['editor', 'reviewer', 'sealer'].map(role => [account(role).passwordEnv, 'test-double'])),
};
const rawOwl = Buffer.from('<?xml version="1.0"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>');
const classIri = baseIri + '#ServicePart';
const result = value => Response.json({ result: value });
const statement = (s, p, o) => ({ subject: { '@id': s }, predicate: { '@id': p }, object: { '@id': o } });

function rig({ loseSealReply = false, reasserted = false, differentHistory = false } = {}) {
  const calls = [];
  const pending = [];
  const approved = [];
  const deltas = new Map();
  const versions = new Set();
  let sequence = 0;
  const adapter = createVocbenchAdapter({ env, fetchImpl: async (url, request) => {
    assert.equal(url.origin, env.SAGE_T5_ST_URL);
    assert.equal(request.redirect, 'error');
    const operation = url.pathname.split('/').slice(-2).join('/');
    const role = request.headers.cookie?.split('=')[1];
    const params = request.body ?? url.searchParams;
    assert.equal(request.headers.accept, operation === 'Export/export' ? '*/*' : 'application/json');
    calls.push({ operation, role, params, shard: url.searchParams.get('ctx_shard') });
    if (operation === 'Auth/login') {
      const actor = Object.keys(emails).find(key => emails[key] === params.get('email'));
      assert.ok(actor);
      assert.equal(url.searchParams.has('ctx_project'), false);
      assert.equal(params.get('password'), 'test-double');
      return Response.json({ stresponse: { type: 'reply', reply: { status: 'ok' } } }, {
        headers: { 'set-cookie': 'JSESSIONID=' + actor + '; Path=/; HttpOnly' },
      });
    }
    assert.ok(role && emails[role]);
    if (operation === 'Users/getUser') return result({ user: { email: emails[role], iri: userIri(role), admin: false } });
    if (operation === 'Auth/logout') return result(null);
    assert.equal(url.searchParams.get('ctx_project'), project);
    switch (operation) {
      case 'Projects/getProjectInfo':
        assert.equal(params.get('projectName'), project);
        return result({ name: project, baseURI: baseIri, model: owl, open: true, historyEnabled: true,
          validationEnabled: true, accessible: { affirmative: true } });
      case 'Validation/getCurrentUserCommits': assert.equal(role, 'editor'); return result(pending);
      case 'Validation/getCommits': assert.equal(role, 'reviewer'); return result(pending);
      case 'History/getCommitDelta':
        return result({ additions: deltas.get(params.get('commit').slice(1, -1)), removals: [] });
      case 'SPARQL/evaluateQuery': {
        assert.ok(params.get('query').includes('GRAPH <' + baseIri + '>'));
        assert.equal(params.get('includeInferred'), 'false');
        if (params.get('query').startsWith('SELECT ?i ')) {
          assert.equal(role, 'reviewer');
          return result({ resultType: 'tuple', sparql: { results: { bindings: reasserted
            ? [{ i: { type: 'literal', value: '0' } }] : [] } } });
        }
        const isResourceQuery = params.get('query').includes('SELECT DISTINCT ?iri');
        const cell = value => ({ type: 'uri', value });
        return result({ resultType: 'tuple', sparql: { results: { bindings: isResourceQuery
          ? [{ iri: cell(classIri) }] : [{ subject: cell(classIri), predicate: cell(owl + '#equivalentClass'),
            object: cell(owl + '#Thing') }] } } });
      }
      case 'Classes/createClass':
      case 'InputOutput/loadRDF': {
        assert.equal(role, 'editor');
        if (operation === 'InputOutput/loadRDF') {
          assert.equal(params.get('targetGraphsFromData'), 'false');
          assert.equal(params.get('validateImplicitly'), 'false');
          assert.equal(params.get('transitiveImportAllowance'), 'nowhere');
          if ((await params.get('inputFile').text()) === 'invalid') {
            return Response.json({ stresponse: { type: 'exception', exception: 'org.eclipse.rdf4j.rio.RDFParseException',
              msg: 'upstream text' } });
          }
        }
        const commit = baseIri + '/pending-' + ++sequence;
        pending.push({ commit, user: { '@id': userIri('editor') }, endTime: '2026-12-26T00:00:00Z' });
        const resource = params.get('newClass')?.slice(1, -1) ?? classIri;
        const type = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
        deltas.set(commit, [
          ...(reasserted ? [statement(baseIri + '#ExistingClass', type, owl + '#Class')] : []),
          statement(resource, type, owl + '#Class'),
        ]);
        return result(null);
      }
      case 'History/getCommitSummary':
        assert.equal(params.get('limit'), '1');
        return result({ pageCount: approved.length, tipRevisionNumber: approved.length - 1 });
      case 'History/getCommits':
        assert.equal(params.get('validatorFilter'), '<' + userIri('reviewer') + '>');
        assert.equal(params.get('performerFilter'), '<' + userIri('editor') + '>');
        return result(approved.slice(-Number(params.get('limit'))).reverse());
      case 'Validation/reject':
      case 'Validation/accept': {
        assert.equal(role, 'reviewer');
        const staged = params.get('validatableCommit').slice(1, -1);
        const index = pending.findIndex(change => change.commit === staged);
        assert.ok(index >= 0);
        const [stagedCommit] = pending.splice(index, 1);
        if (operation.endsWith('accept')) {
          const commit = baseIri + '/approved-' + sequence;
          approved.push({ ...stagedCommit, commit, endTime: '2026-12-26T00:01:00Z' });
          const effective = reasserted ? deltas.get(staged).slice(1) : deltas.get(staged);
          if (differentHistory) effective[0] = statement(baseIri + '#Unexpected', effective[0].predicate['@id'], owl + '#Class');
          deltas.set(commit, effective);
        }
        return result(null);
      }
      case 'Versions/createVersionDumpUsingRepository': {
        assert.equal(role, 'sealer');
        assert.equal(params.get('relativeReference'), 'proj:sage-t5-native');
        const shardName = 'version-' + params.get('versionId');
        assert.ok(!versions.has(shardName));
        versions.add(shardName);
        if (loseSealReply) throw new Error('simulated response loss');
        return result({ shardName, editable: false, repositories: { core: shardName } });
      }
      case 'Projects/getProjectShardBackingRepository': {
        assert.equal(role, 'sealer');
        assert.equal(params.get('repository'), 'core');
        const shardName = params.get('shardName');
        return result({ shardName, localRepositoryID: shardName });
      }
      case 'Export/export': {
        assert.equal(role, 'sealer');
        assert.equal(params.get('graphs'), '<' + baseIri + '>');
        const shard = url.searchParams.get('ctx_shard');
        assert.ok(shard ? versions.has(shard) : loseSealReply);
        return new Response(rawOwl, { headers: { 'content-type': 'application/rdf+xml' } });
      }
      default: assert.fail(operation);
    }
  } });
  return { adapter, calls, pending };
}

test('authenticates SAGE bindings and exposes actual project graph and staged differences', async () => {
  const { adapter, calls } = rig();
  await assert.rejects(adapter.browse(context({ issuer, subject: 'planner' })), { code: 'FORBIDDEN' });
  await assert.rejects(adapter.browse({ ...context(editor), plant: 'SOUTH' }), { code: 'FORBIDDEN' });
  await assert.rejects(adapter.createClass(context(reviewer), { iri: classIri }), { code: 'FORBIDDEN' });
  assert.equal(calls.length, 0);
  const graph = await adapter.browse(context(editor));
  assert.deepEqual(graph.classes, [{ iri: classIri }]);
  assert.equal(graph.relationships[0].object, owl + '#Thing');
  let dispatched = false;
  const { changes } = await adapter.createClass(context(editor), { iri: classIri, startWrite: async () => {
    assert.ok(!calls.some(({ operation }) => operation === 'Classes/createClass'));
    dispatched = true;
  } });
  assert.ok(dispatched);
  assert.equal(changes[0].additions[0].subject['@id'], classIri);
  assert.deepEqual((await adapter.pending(context(reviewer))).changes, changes);
});

test('stages import under the editor and redacts 200-wrapped RDF parse failures', async () => {
  const { adapter, calls } = rig();
  await assert.rejects(adapter.importOntology(context(editor), { format: 'turtle', bytes: Buffer.from('invalid') }),
    { code: 'BAD_REQUEST', retrySafe: true, message: 'BAD_REQUEST' });
  const { changes } = await adapter.importOntology(context(editor), { format: 'rdfxml', bytes: rawOwl });
  assert.equal(changes.length, 1);
  const importCall = calls.filter(({ operation }) => operation === 'InputOutput/loadRDF').at(-1);
  assert.equal(importCall.params.get('format'), 'RDF/XML');
});

test('rejects an editor decision, returns a reviewer decision, and seals a resubmission', async () => {
  const { adapter, calls } = rig();
  const first = await adapter.createClass(context(editor), { iri: classIri + 'Draft' });
  let journal;
  const saveJournal = async value => { journal = structuredClone(value); };
  const rejected = { editor, changeIds: first.changes.map(change => change.id), reason: 'Revise class name',
    decision: 'changes_requested', reviewId: 'a'.repeat(40), saveJournal, submittedAuthorIri: userIri('editor') };
  await assert.rejects(adapter.review(context(editor), rejected), { code: 'FORBIDDEN' });
  assert.deepEqual(await adapter.review(context(reviewer), rejected), { approvals: [], version: null });
  assert.equal(journal.decision, 'changes_requested');
  const second = await adapter.createClass(context(editor), { iri: classIri });
  const accepted = { ...rejected, changeIds: second.changes.map(change => change.id), decision: 'approved',
    reviewId: 'b'.repeat(40) };
  const { approvals, version } = await adapter.review(context(reviewer), accepted);
  assert.deepEqual(approvals, [baseIri + '/approved-2']);
  assert.deepEqual(journal.version, version);
  assert.equal(version.editable, false);
  const artifact = await adapter.exportOntology(context(editor), { version });
  assert.deepEqual(artifact.bytes, rawOwl);
  assert.equal(artifact.sha256, createHash('sha256').update(rawOwl).digest('hex'));
  assert.equal(calls.find(({ operation }) => operation === 'Export/export').shard, version.shardName);
  await assert.rejects(adapter.exportOntology(context(editor), { version: { ...version, shardName: 'main' } }),
    { code: 'TOOL_UNAVAILABLE' });
});

test('reconciles a lost seal response against the locked graph without accepting twice', async () => {
  const { adapter, calls } = rig({ loseSealReply: true });
  const { changes } = await adapter.createClass(context(editor), { iri: classIri });
  let journal;
  const saveJournal = async value => { journal = structuredClone(value); };
  const options = { editor, changeIds: changes.map(change => change.id), decision: 'approved',
    reviewId: 'c'.repeat(40), saveJournal };
  await assert.rejects(adapter.review(context(reviewer), options), { code: 'TOOL_UNAVAILABLE' });
  assert.equal(journal.sealStarted, true);
  const { version } = await adapter.review(context(reviewer), { ...options, journal });
  assert.equal(version.shardName, 'version-sage-t5-' + 'c'.repeat(40));
  assert.equal(calls.filter(({ operation }) => operation === 'Validation/accept').length, 1);
  assert.equal(calls.filter(({ operation }) => operation === 'Versions/createVersionDumpUsingRepository').length, 1);
});

test('reconciles only reassertions proven in the main graph and preserves the staged digest on replay', async () => {
  const { adapter, calls } = rig({ reasserted: true, loseSealReply: true });
  const { changes } = await adapter.importOntology(context(editor), { format: 'rdfxml', bytes: rawOwl });
  let journal;
  const saveJournal = async value => { journal = structuredClone(value); };
  const options = { editor, changeIds: changes.map(change => change.id), decision: 'approved',
    reviewId: 'd'.repeat(40), saveJournal };
  await assert.rejects(adapter.review(context(reviewer), options), { code: 'TOOL_UNAVAILABLE' });
  assert.equal(journal.sealStarted, true);
  assert.equal(journal.changes[0].patchSha256, changes[0].patchSha256);
  assert.notEqual(journal.changes[0].effectivePatchSha256, changes[0].patchSha256);
  const recovered = await adapter.review(context(reviewer), { ...options, journal });
  assert.equal(recovered.approvals.length, 1);
  assert.equal(calls.filter(({ operation }) => operation === 'Validation/accept').length, 1);
});

test('refuses to seal a History delta with an unexpected addition after discarding a proven reassertion', async () => {
  const { adapter, calls } = rig({ reasserted: true, differentHistory: true });
  const { changes } = await adapter.importOntology(context(editor), { format: 'rdfxml', bytes: rawOwl });
  await assert.rejects(adapter.review(context(reviewer), {
    editor, changeIds: changes.map(change => change.id), decision: 'approved',
    reviewId: 'e'.repeat(40), saveJournal: async () => {},
  }), { code: 'TOOL_UNAVAILABLE' });
  assert(!calls.some(({ operation }) => operation === 'Versions/createVersionDumpUsingRepository'));
});

test('rejects HTTP 200 service errors and unexpected current users', async () => {
  const denied = createSession('http://vocbench.test.invalid', async () =>
    Response.json({ result: {}, stresponse: { type: 'error', msg: 'sensitive service diagnostic' } }));
  await assert.rejects(denied.call('Users/getUser'), { message: 'TOOL_UNAVAILABLE' });
  const suspect = createSession('http://vocbench.test.invalid', async url => url.pathname.endsWith('/login')
    ? Response.json({ result: {} }, { headers: { 'set-cookie': 'JSESSIONID=example; HttpOnly' } })
    : result({ user: { email: emails.editor, admin: true, iri: userIri('editor') } }));
  await assert.rejects(suspect.login(account('editor'), env), { code: 'TOOL_UNAVAILABLE' });
});
