import { freshDatabase, freshStack } from './t10-fresh-target.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chinaAws, withTunnel } from './t4-tunnel.mjs';
import { signTestIdentity, signerKeyArn } from './t2-identity.mjs';

const domain = '/v1/domains/replenishment';
const workspace = domain + '/ontologies/workspaces/EAST';
const candidate = domain + '/candidates/ontology';
const validation = candidate + '/validation';
const database = freshDatabase('sage_t6_replenishment');
const table = 'supplier_qualification';
const sourceId = 'qualification-t6-east';
const columns = ['qualification_id', 'valid_from', 'valid_to'];
const term = 'https://example.org/ontology/replenishment#';
const qualification = 'https://example.org/data/qualification/QF-T6-001';
const shacl = 'http://www.w3.org/ns/shacl#';
const reviewer = 'reviewer-east';
const editor = 'editor-east';
const quality = 'quality-owner-east';
const owner = 'data-owner-east';
const publisher = 'publisher-east';
const digest = value => createHash('sha256').update(value).digest('hex');
const uuid = () => 't6-acceptance-' + randomUUID();
const log = (scenario, values) => console.log(JSON.stringify({ scenario, at: new Date().toISOString(), ...values }));

const mapping = `@prefix rr: <http://www.w3.org/ns/r2rml#> .
@prefix sc: <${term}> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
<urn:sage:t6:qualification-map> a rr:TriplesMap ;
  rr:logicalTable [ rr:tableName "${database}.${table}" ] ;
  rr:subjectMap [ rr:template "https://example.org/data/qualification/{qualification_id}" ; rr:class sc:SupplierQualification ] ;
  rr:predicateObjectMap [ rr:predicate sc:validFrom ; rr:objectMap [ rr:column "valid_from" ; rr:datatype xsd:date ] ] ;
  rr:predicateObjectMap [ rr:predicate sc:validTo ; rr:objectMap [ rr:column "valid_to" ; rr:datatype xsd:date ] ] .`;
const ontology = `@prefix owl: <http://www.w3.org/2002/07/owl#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix sc: <${term}> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
sc:SupplierQualification a owl:Class .
sc:validFrom a owl:DatatypeProperty ; rdfs:domain sc:SupplierQualification ; rdfs:range xsd:date .
sc:validTo a owl:DatatypeProperty ; rdfs:domain sc:SupplierQualification ; rdfs:range xsd:date .`;

const [action = 'verify', option] = process.argv.slice(2);
assert(['prepare', 'verify', 'missing', 'invalidate', 'stale', 'repaired', 'regression'].includes(action),
  'Usage: node scripts/t6-api.mjs {prepare|verify|missing|invalidate|stale|repaired|regression}');
assert(option === undefined || (action === 'prepare' && ['--resume-review', '--verify-reassertions'].includes(option)));
process.env.AWS_PROFILE = 'cn';
process.env.AWS_REGION = 'cn-northwest-1';
process.env.SAGE_T2_SIGNING_KEY_ARN ??= chinaAws('cloudformation', 'describe-stacks',
  '--stack-name', freshStack('Identity', 'SageDomainsTestIdentity'),
  '--query', "Stacks[0].Outputs[?OutputKey=='SigningKeyArn'].OutputValue | [0]", '--output', 'text');

await withTunnel(async base => {
  const key = signerKeyArn();
  const sessions = new Map();
  function call(scenario, path, { actor = quality, method = 'GET', body, status = 200, code, project = () => ({}) } = {}) {
    if (!sessions.has(actor) || sessions.get(actor).expiresAt <= Date.now()) {
      sessions.set(actor, { signed: signTestIdentity(key, actor), expiresAt: Date.now() + 170_000 });
    }
    const authorization = 'Authorization: Bearer ' + sessions.get(actor).signed;
    let result;
    try {
      result = execFileSync('curl', ['--disable', '--noproxy', '*', '--silent', '--show-error',
        '--max-time', '100', '--config', '-', '--request', method,
        '--write-out', '\n%{response_code}\n%header{x-request-id}', base + path],
      { input: 'header = ' + JSON.stringify(authorization) + '\n' + (body === undefined ? '' :
        'header = "Content-Type: application/json"\ndata-binary = ' + JSON.stringify(JSON.stringify(body)) + '\n'),
      encoding: 'utf8', timeout: 102_000, maxBuffer: 4 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch {
      throw new Error(scenario + ': curl transport failed.');
    }
    const match = /^([\s\S]*)\n(\d{3})\n([a-f0-9-]{36})$/.exec(result);
    assert(match, scenario + ': response lacks HTTP status or request ID.');
    const data = JSON.parse(match[1]);
    assert.equal(data.requestId, match[3], scenario + ': inconsistent request ID.');
    log(scenario, { actor, method, path, status: Number(match[2]), requestId: data.requestId, code: data.error?.code,
      operationId: body?.operationId, ...project(data) });
    assert.equal(Number(match[2]), status, scenario + ': unexpected HTTP status.');
    if (code) assert.equal(data.error?.code, code, scenario + ': unexpected error code.');
    return data;
  }

  const published = () => call('Read formal release', domain + '/manifest', { actor: 'planner-east',
    project: data => ({ releaseId: data.releaseId, sha256: digest(JSON.stringify(data.manifest)) }) });
  const before = published();
  const publish = (status, code, actor = publisher) => call('Check release gate', candidate + '/publish', {
    actor, method: 'POST', body: {}, status, code,
  });
  const readSource = () => call('Read T4 sources', domain + '/sources', { actor: owner })
    .managedSources.find(source => source.id === sourceId);
  const readCandidate = () => call('Read candidate state', validation).candidate;
  const reportView = report => ({
    reportId: report?.reportId, result: report?.status, checkedAt: report?.checkedAt, sampleCount: report?.sampleCount,
    targetCount: report?.targetCount, input: report?.input, violations: report?.violations, reportError: report?.error?.code,
  });
  function batch(sampleId, status, { replayTest = false } = {}) {
    const expectedRevision = readCandidate().revision;
    const body = { operationId: uuid(), expectedRevision, sampleId };
    const post = (scenario, options) => call(scenario, validation, {
      method: 'POST', body, project: data => ({ ...reportView(data.report), replayed: data.replayed }), ...options,
    });
    const report = post('Validate ' + sampleId).report;
    assert.equal(report.status, status);
    if (status !== 'error') {
      assert.equal(report.sampleCount, 1);
      assert.equal(report.targetCount, 1);
      assert.equal(report.input.source.id, sourceId);
      assert.equal(report.input.sample.snapshotId, sampleId);
      for (const sha of [report.input.ontology.sha256, report.input.mapping.sha256, report.input.rules.sha256]) {
        assert.match(sha, /^[a-f0-9]{64}$/);
      }
    }
    const retrieved = call('Read persisted report', validation + '/' + report.reportId, {
      actor: publisher, project: data => ({ reportId: data.report.reportId }),
    });
    assert.deepEqual(retrieved.report, report);
    if (replayTest) {
      const replay = post('Replay validation operation');
      assert.equal(replay.replayed, true);
      assert.deepEqual(replay.report, report);
      post('Reject replay with another sample', { body: { ...body, sampleId: 't6-missing-end-2' },
        status: 409, code: 'OPERATION_CONFLICT' });
    }
    return report;
  }

  if (action === 'missing') {
    publish(409, 'VALIDATION_REQUIRED');
    publish(403, 'FORBIDDEN', quality);
    const body = { operationId: uuid(), expectedRevision: readCandidate().revision, sampleId: 't6-valid-1' };
    for (const actor of [editor, publisher, 'planner-east', 'quality-owner-south']) {
      call('Read-only or out-of-scope validation write denied', validation,
        { actor, method: 'POST', body, status: 403, code: 'FORBIDDEN' });
    }
    call('Undeclared snapshot denied', validation, { method: 'POST', body: { ...body, sampleId: 'unconfigured' },
      status: 400 });
  } else if (action === 'prepare') {
    let source = readSource();
    if (!source) {
      source = call('Register qualification fixture', domain + '/sources', { actor: owner, method: 'POST',
        body: { operationId: 't6-register-qualification-v1', sourceBinding: { id: sourceId, database, table } },
        project: data => ({ sourceId: data.source?.id, revision: data.source?.sourceRevision }),
      }).source;
    }
    assert.equal(source.database, database);
    assert.equal(source.table, table);
    assert.equal(source.scan.readable, true);
    assert(columns.every(name => source.scan.columns.some(column => column.name === name)));
    let current = call('Read T5 history', workspace + '/history', { actor: editor }).workspace;
    const mappingMatches = () => current.mapping?.sha256 === digest(mapping)
      && current.mapping.bindings?.some(binding => binding.sourceId === sourceId && binding.sourceRevision === source.sourceRevision);
    const write = (step, data, actor = editor, method = 'POST') => call('T5 ' + step, workspace + '/' + step, {
      method, actor, body: { operationId: 't6-' + step + '-r' + current.revision, expectedRevision: current.revision, ...data },
      project: response => ({ revision: response.workspace?.revision, result: response.workspace?.status,
        sha256: response.workspace?.artifact?.sha256, mappingSha256: response.workspace?.mapping?.sha256 }),
    }).workspace;
    if (option === '--verify-reassertions' && current.status === 'exported') {
      assert(mappingMatches(), 'Seal the current qualification mapping before checking reassertions.');
      const pinned = call('Read current OWL for reassertion control', workspace + '/artifacts/' + current.artifact.sha256,
        { actor: editor });
      if (!Buffer.from(pinned.owlBase64, 'base64').toString('utf8').includes('T6HistoryReconciliation')) {
        current = write('import', { artifact: { format: 'turtle',
          text: ontology + '\nsc:T6HistoryReconciliation a owl:Class .\n' } });
      }
    }
    if (!mappingMatches()) {
      assert(['draft', 'exported', 'changes_requested'].includes(current.status), 'Resolve the existing T5 approval first.');
      const text = current.mapping?.sha256 === digest(mapping)
        ? '<' + term + 'T6SourceRevision' + source.sourceRevision + '> a <http://www.w3.org/2002/07/owl#Class> .' : ontology;
      current = write('import', { artifact: { format: 'turtle', text } });
      current = write('mapping', { mapping: { turtle: mapping, bindings: [
        { sourceId, sourceRevision: source.sourceRevision, columns },
      ] } }, editor, 'PUT');
    }
    if (current.status === 'draft' || current.status === 'changes_requested') current = write('submit', {});
    if (current.status === 'pending_review') {
      if (option !== '--resume-review') {
        const diff = call('Read actual T5 review diff', workspace + '/diff', { actor: reviewer });
        assert(diff.diff.commits.length > 0);
      }
      current = write('review', { decision: 'approved' }, reviewer);
    }
    if (current.status === 'approved') current = write('export', {});
    assert.equal(current.status, 'exported');
    const artifact = call('Read pinned OWL and mapping', workspace + '/artifacts/' + current.artifact.sha256, { actor: editor });
    const bytes = Buffer.from(artifact.owlBase64, 'base64');
    assert.equal(digest(bytes), current.artifact.sha256);
    for (const name of ['SupplierQualification', 'validFrom', 'validTo']) assert(bytes.toString().includes(name));
    if (option === '--verify-reassertions') assert(bytes.toString().includes('T6HistoryReconciliation'));
    assert.equal(artifact.mappings.find(item => item.sha256 === current.mapping.sha256)?.turtle, mapping);
    log('Verified approved T5 input bytes', { requestId: artifact.requestId, owlSha256: current.artifact.sha256,
      mappingSha256: current.mapping.sha256, revision: current.revision, sourceRevision: source.sourceRevision,
      shard: current.artifact.shardName });
  } else if (action === 'verify') {
    batch('t6-valid-1', 'passed', { replayTest: true });
    publish(501, 'NOT_IMPLEMENTED');
    for (const [id, field, rule] of [
      ['t6-missing-end-2', 'validTo', 'MinCountConstraintComponent'],
      ['t6-reversed-3', 'validFrom', 'LessThanOrEqualsConstraintComponent'],
    ]) {
      const report = batch(id, 'failed');
      assert(report.violations.some(issue => issue.object === qualification && issue.field === term + field
        && issue.rule === shacl + rule && issue.sourceHref && issue.termHref), 'Expected specific RDF4J issue.');
      publish(409, 'VALIDATION_FAILED');
    }
    const empty = batch('t6-empty-5', 'error');
    assert.equal(empty.sampleCount, 0);
    publish(409, 'VALIDATION_FAILED');
    batch('t6-repaired-4', 'passed');
    publish(501, 'NOT_IMPLEMENTED');
  } else if (action === 'invalidate') {
    const source = readSource();
    assert(source?.scan.readable && readCandidate().gateStatus === 'passed');
    const updated = call('Refresh only qualification source revision', domain + '/sources/' + sourceId + '/scan', {
      actor: owner, method: 'POST', body: { operationId: uuid(), expectedSourceRevision: source.sourceRevision },
      project: data => ({ revision: data.source?.sourceRevision, readable: data.source?.scan.readable }),
    }).source;
    assert.equal(updated.sourceRevision, source.sourceRevision + 1);
    assert.equal(updated.scan.readable, true);
    publish(409, 'VALIDATION_STALE');
  } else if (action === 'repaired') {
    batch('t6-repaired-4', 'passed');
    publish(501, 'NOT_IMPLEMENTED');
  } else if (action === 'stale') {
    publish(409, 'VALIDATION_STALE');
  } else if (action === 'regression') {
    call('Legacy preview candidate cannot bypass validation', domain + '/candidates/replenishment-draft/publish', {
      actor: publisher, method: 'POST', body: {}, status: 409, code: 'VALIDATION_REQUIRED',
    });
    const sources = call('Read T4 previous sources and SOPs', domain + '/sources', { actor: owner });
    assert(sources.managedSources.some(source => source.database === 'sage_t4_replenishment' && source.scan.readable));
    const prior = sources.managedSops.find(sop => sop.revisions?.length > 1);
    assert(prior, 'Expected T4 historical SOP.');
    const sop = call('Read historical T4 SOP', domain + '/sops/' + prior.id + '/revisions/1', { actor: owner }).sop;
    assert.equal(digest(sop.text), sop.contentSha256);
    const history = call('Read T5 retained workflow', workspace + '/history', { actor: editor }).history;
    const previous = history.find(entry => entry.artifact && entry.mapping?.bindings?.every(binding => binding.sourceId !== sourceId));
    assert(previous, 'Expected a prior T5 export with unrelated T4 binding.');
    const pinned = call('Read legacy T5 export by digest', workspace + '/artifacts/' + previous.artifact.sha256,
      { actor: editor }).owlBase64;
    assert.equal(digest(Buffer.from(pinned, 'base64')), previous.artifact.sha256);
  }
  const after = published();
  assert.equal(after.releaseId, before.releaseId);
  assert.deepEqual(after.manifest, before.manifest);
});
