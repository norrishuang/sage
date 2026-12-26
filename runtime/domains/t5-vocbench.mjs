import { createHash } from 'node:crypto';
import {
  actorKey, checkProject, createSession, fail, hasProject, iri, owl, projectKey, readVocbenchConfig, repositoryReference,
} from './t5-vocbench-client.mjs';

const rdfXml = 'application/rdf+xml';
const maxChanges = 20;
const maxStatements = 2000;
const maxReconciledAdditions = 128;
const reviewKey = /^[a-f0-9]{40}$/;
const versionPattern = /^sage-t5-[a-f0-9]{40}$/;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const sameSet = (left, right) => left.length === right.length && left.every(id => right.includes(id));
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

const prefixes = `PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX owl: <http://www.w3.org/2002/07/owl#>`;

function term(value) {
  if (!value || typeof value !== 'object') fail();
  const identity = Object.fromEntries(['@id', '@value', '@language', '@type']
    .filter(key => typeof value[key] === 'string').map(key => [key, value[key]]));
  if (identity['@id'] === undefined && identity['@value'] === undefined) fail();
  return identity;
}

function statements(values) {
  if (!Array.isArray(values) || values.length > maxStatements) fail();
  return values.map(({ subject, predicate, object, context }) => ({
    subject: term(subject), predicate: term(predicate), object: term(object),
    ...(context ? { context: term(context) } : {}),
  }));
}

function patchDigest(additions, removals) {
  // Graph names can differ between staging and main.
  const signature = list => list.map(({ subject, predicate, object }) =>
    JSON.stringify([subject, predicate, object])).sort();
  return digest(JSON.stringify([signature(additions), signature(removals)]));
}

async function changeFrom(session, commit) {
  const id = commit?.commit;
  const authorIri = commit?.user?.['@id'];
  iri(id);
  iri(authorIri);
  if (!timestamp(commit.endTime)) fail();
  const delta = await session.call('History/getCommitDelta', { commit: iri(id), limit: maxStatements });
  if (delta?.additionsTruncated || delta?.removalsTruncated) fail('LIMIT_EXCEEDED');
  const additions = statements(delta?.additions);
  const removals = statements(delta?.removals);
  if (!additions.length && !removals.length) fail();
  const patchSha256 = patchDigest(additions, removals);
  return { id, authorIri, submittedAt: commit.endTime, additions, removals, patchSha256 };
}

async function effectiveAdditionDigest(session, project, pending) {
  // Semantic Turkey records the effective graph inserted on acceptance. For a
  // single ground additions-only commit, record any proven no-ops before accepting.
  const [change] = pending;
  if (pending.length !== 1 || change.removals.length || change.additions.length > maxReconciledAdditions) return;
  const terms = change.additions.map(({ subject, predicate, object }) => [subject, predicate, object]);
  if (!terms.every(triple => triple.every(value => Object.keys(value).length === 1 && value['@id']))) return;
  let values;
  try {
    values = terms.map((triple, index) => '(' + index + ' ' + triple.map(value => iri(value['@id'])).join(' ') + ')').join(' ');
  } catch {
    return;
  }
  if (Buffer.byteLength(values) > 32 * 1024) return;
  const rows = readRows(await session.call('SPARQL/evaluateQuery', {
    includeInferred: 'false', maxExecTime: '6',
    query: 'SELECT ?i WHERE { VALUES (?i ?s ?p ?o) { ' + values + ' } '
      + 'GRAPH ' + iri(project.baseIri) + ' { ?s ?p ?o } }',
  }, { post: true }));
  const known = new Set(rows.map(({ i }) => {
    if (typeof i?.value !== 'string' || !/^\d+$/.test(i.value) || Number(i.value) >= terms.length) fail();
    return Number(i.value);
  }));
  if (!known.size) return;
  const remaining = change.additions.filter((_, index) => !known.has(index));
  if (!remaining.length) fail('WORKFLOW_CONFLICT');
  return patchDigest(remaining, []);
}

async function changesFor(session, actingUser, role) {
  const own = role === 'editor';
  const commits = await session.call('Validation/' + (own ? 'getCurrentUserCommits' : 'getCommits'), {
    page: '0', limit: String(maxChanges + 1), timeSorting: 'Ascending',
    timeUpperBound: new Date(Date.now() + 120_000).toISOString(),
  });
  if (!Array.isArray(commits)) fail();
  if (commits.length > maxChanges) fail('LIMIT_EXCEEDED');
  const changes = await Promise.all(commits.map(commit => changeFrom(session, commit)));
  if (new Set(changes.map(({ id }) => id)).size !== changes.length
    || (own && changes.some(change => change.authorIri !== actingUser.iri))) fail();
  return changes;
}

async function historySummary(session, filters = {}) {
  // ST returns a page count rather than a commit count. At one commit per page they are equal.
  const summary = await session.call('History/getCommitSummary', { ...filters, limit: 1 });
  if (!Number.isSafeInteger(summary?.pageCount) || summary.pageCount < 0) fail();
  if (summary.pageCount && !Number.isSafeInteger(summary.tipRevisionNumber)) fail();
  return { commitCount: summary.pageCount, tipRevisionNumber: summary.tipRevisionNumber };
}

async function approvedChanges(session, journal, expected) {
  const { commitCount } = await historySummary(session);
  if (commitCount - journal.historyCount !== expected.length) fail();
  if (!expected.length) return [];
  const filters = { performerFilter: iri(journal.editorIri), validatorFilter: iri(journal.reviewerIri) };
  const filtered = await historySummary(session, filters);
  const { tipRevisionNumber } = filtered;
  if (!Number.isSafeInteger(tipRevisionNumber) || filtered.commitCount - journal.filteredHistoryCount !== expected.length) fail();
  const commits = await session.call('History/getCommits', {
    ...filters, tipRevisionNumber, page: '0', limit: expected.length, timeSorting: 'Descending',
  });
  if (!Array.isArray(commits) || commits.length !== expected.length) fail();
  const approvals = await Promise.all(commits.map(commit => changeFrom(session, commit)));
  const remaining = [...approvals];
  return expected.map(change => {
    const expectedDigest = change.effectivePatchSha256 ?? change.patchSha256;
    const index = remaining.findIndex(approval => approval.authorIri === journal.editorIri
      && approval.patchSha256 === expectedDigest && Date.parse(approval.submittedAt) >= Date.parse(change.submittedAt));
    if (index === -1) fail();
    return remaining.splice(index, 1)[0].id;
  });
}

async function shardBacking(session, project, shardName, allowMissingShard = false) {
  const info = await session.call('Projects/getProjectShardBackingRepository', {
    projectName: project, shardName, repository: 'core',
  }, { allowMissingShard });
  if (allowMissingShard && info === null) return false;
  if (info?.shardName !== shardName || info.localRepositoryID !== shardName || info.serverLocation) fail();
  return true;
}

function exportBytes(session, project, shard) {
  return session.call('Export/export', {
    graphs: iri(project.baseIri), outputFormat: 'RDF/XML', includeInferred: 'false',
  }, { post: true, shard, binary: true });
}

function readRows(result) {
  if (result?.resultType !== 'tuple' || !Array.isArray(result.sparql?.results?.bindings)) fail();
  return result.sparql.results.bindings;
}

export function createVocbenchAdapter({ env = process.env, fetchImpl = fetch } = {}) {
  const config = readVocbenchConfig(env);
  const identities = new Map(config.identities.map(account => [actorKey(account), account]));
  const projects = new Map(config.projects.map(entry => [projectKey(entry), entry]));

  async function withSession(context, expectedRole, work) {
    const project = projects.get(projectKey(context));
    const account = identities.get(actorKey(context.actor ?? {}));
    if (!project || (context.project && project.project !== context.project)
      || !account || !hasProject(account, project.project) || (expectedRole && account.role !== expectedRole)) fail('FORBIDDEN');
    const session = createSession(config.origin, fetchImpl, project.project);
    try {
      const user = await session.login(account, env);
      await checkProject(session, project);
      return await work(session, project, user, account);
    } finally {
      await session.close();
    }
  }

  async function withSealer(project, work) {
    const session = createSession(config.origin, fetchImpl, project.project);
    try {
      await session.login(config.sealer, env);
      await checkProject(session, project);
      return await work(session);
    } finally {
      await session.close();
    }
  }

  return {
    browse(context) {
      return withSession(context, null, async (session, project) => {
        const query = pattern => session.call('SPARQL/evaluateQuery', {
          includeInferred: 'false', maxExecTime: '6',
          query: prefixes + '\n' + pattern.replace('WORKING_GRAPH', iri(project.baseIri)) + ' LIMIT 500',
        }, { post: true }).then(readRows);
        const resources = (types) => query(`SELECT DISTINCT ?iri WHERE { GRAPH WORKING_GRAPH {
          VALUES ?type { ${types} } ?iri rdf:type ?type . FILTER(isIRI(?iri))
        } } ORDER BY ?iri`).then(rows => rows.map(row => ({ iri: row.iri.value })));
        const [classes, properties, relationships] = await Promise.all([
          resources('owl:Class rdfs:Class'),
          resources('rdf:Property owl:ObjectProperty owl:DatatypeProperty owl:AnnotationProperty'),
          query(`SELECT DISTINCT ?subject ?predicate ?object WHERE { GRAPH WORKING_GRAPH {
            ?subject ?predicate ?object .
            FILTER(isIRI(?subject) && isIRI(?object) && ?predicate != rdf:type)
          } } ORDER BY ?subject ?predicate ?object`).then(rows => rows.map(row => ({
            subject: row.subject.value, predicate: row.predicate.value, object: row.object.value,
          }))),
        ]);
        return { classes, properties, relationships };
      });
    },

    importOntology(context, { format, bytes, startWrite }) {
      return withSession(context, 'editor', async (session, project, user) => {
        if (!['turtle', 'rdfxml'].includes(format) || !Buffer.isBuffer(bytes) || !bytes.length
          || bytes.length > 256 * 1024 || (format === 'rdfxml' && (
            bytes.includes(0) || /<!\s*(?:DOCTYPE|ENTITY)\b/i.test(bytes.toString('utf8'))))) fail('BAD_REQUEST', true);
        if ((await changesFor(session, user, 'editor')).length >= maxChanges) fail('LIMIT_EXCEEDED', true);
        const turtle = format === 'turtle';
        const form = new FormData();
        form.set('inputFile', new Blob([bytes], { type: turtle ? 'text/turtle' : rdfXml }), turtle ? 'import.ttl' : 'import.owl');
        form.set('baseURI', project.baseIri);
        form.set('format', turtle ? 'Turtle' : 'RDF/XML');
        form.set('transitiveImportAllowance', 'nowhere');
        form.set('validateImplicitly', 'false');
        form.set('targetGraphsFromData', 'false');
        await startWrite?.();
        await session.call('InputOutput/loadRDF', {}, { post: true, form, acceptInvalidRdf: true });
        return { changes: await changesFor(session, user, 'editor') };
      });
    },

    createClass(context, { iri: classIri, superClass = owl + '#Thing', startWrite }) {
      return withSession(context, 'editor', async (session, project, user) => {
        if ((await changesFor(session, user, 'editor')).length >= maxChanges) fail('LIMIT_EXCEEDED', true);
        const newClass = iri(classIri, 'BAD_REQUEST');
        const parent = iri(superClass, 'BAD_REQUEST');
        await startWrite?.();
        await session.call('Classes/createClass', {
          newClass, superClass: parent,
        }, { post: true });
        return { changes: await changesFor(session, user, 'editor') };
      });
    },

    pending(context) {
      return withSession(context, null, async (session, project, user, { role }) =>
        ({ changes: await changesFor(session, user, role) }));
    },

    review(context, { editor, changeIds, decision, reason, reviewId, journal, saveJournal, submittedAuthorIri }) {
      return withSession(context, 'reviewer', async (session, project, reviewer, account) => {
        const writer = identities.get(actorKey(editor ?? {}));
        if (!writer || writer.role !== 'editor' || writer.email === account.email
          || actorKey(editor) === actorKey(context.actor)) fail('FORBIDDEN');
        if (!reviewKey.test(reviewId) || !Array.isArray(changeIds) || !changeIds.length || changeIds.length > maxChanges
          || new Set(changeIds).size !== changeIds.length || !['approved', 'changes_requested'].includes(decision)
          || (decision === 'changes_requested' && (typeof reason !== 'string' || !reason.trim()))
          || typeof saveJournal !== 'function') fail('BAD_REQUEST');
        const editorIri = await withSession({ ...context, actor: editor }, 'editor',
          async (editorSession, editorProject, editorUser) => editorUser.iri);
        if (editorIri === reviewer.iri) fail('FORBIDDEN');
        if (submittedAuthorIri !== undefined && submittedAuthorIri !== editorIri) fail('WORKFLOW_CONFLICT');
        const pending = await changesFor(session, reviewer, 'reviewer');
        if (!journal) {
          if (!sameSet(pending.map(({ id }) => id), changeIds)
            || pending.some(change => change.authorIri !== editorIri)) fail('WORKFLOW_CONFLICT');
          const [summary, filtered] = await Promise.all([historySummary(session),
            historySummary(session, { performerFilter: iri(editorIri), validatorFilter: iri(reviewer.iri) })]);
          const effectivePatchSha256 = decision === 'approved' ? await effectiveAdditionDigest(session, project, pending) : undefined;
          journal = { reviewId, decision, editorIri, reviewerIri: reviewer.iri, historyCount: summary.commitCount,
            filteredHistoryCount: filtered.commitCount,
            changes: pending.map(({ id, submittedAt, patchSha256 }) => ({ id, submittedAt, patchSha256,
              ...(effectivePatchSha256 && { effectivePatchSha256 }) })) };
          await saveJournal(journal);
        }
        if (journal.reviewId !== reviewId || journal.decision !== decision || journal.editorIri !== editorIri
          || journal.reviewerIri !== reviewer.iri || !sameSet(journal.changes.map(({ id }) => id), changeIds)
          || pending.some(change => change.authorIri !== editorIri || !journal.changes.some(item =>
            item.id === change.id && item.patchSha256 === change.patchSha256))) fail();
        const approved = decision === 'approved';
        const alreadyDecided = journal.changes.filter(item => !pending.some(change => change.id === item.id));
        await approvedChanges(session, journal, approved ? alreadyDecided : []);

        for (const item of pending) {
          await saveJournal(journal);
          await session.call('Validation/' + (approved ? 'accept' : 'reject'), {
            validatableCommit: iri(item.id),
          }, { post: true });
        }
        if ((await changesFor(session, reviewer, 'reviewer')).length) fail();
        const approvals = await approvedChanges(session, journal, approved ? journal.changes : []);
        if (!approved) return { approvals, version: null };

        const versionId = 'sage-t5-' + reviewId;
        const shardName = 'version-' + versionId;
        const version = { project: project.project, versionId, shardName, repositoryId: shardName, editable: false };
        await withSealer(project, async sealer => {
          if (!journal.version) {
            await saveJournal(journal);
            const existing = journal.sealStarted && await shardBacking(sealer, project.project, shardName, true);
            if (existing) {
              // The only writer of this reserved version name is the read-only version service.
              // Check that its graph copy completed against the approval-locked main graph.
              const [main, shard] = await Promise.all([exportBytes(sealer, project), exportBytes(sealer, project, shardName)]);
              if (!main.equals(shard)) fail();
            } else {
              journal = { ...journal, sealStarted: true };
              await saveJournal(journal);
              const sealed = await sealer.call('Versions/createVersionDumpUsingRepository', {
                relativeReference: repositoryReference, arguments: '{}', versionId,
              }, { post: true });
              if (sealed?.shardName !== shardName || sealed.editable !== false
                || sealed.repositories?.core !== shardName) fail();
            }
            await saveJournal({ ...journal, version });
          } else if (Object.keys(version).some(key => journal.version[key] !== version[key])) {
            fail();
          }
          await shardBacking(sealer, project.project, shardName);
        });
        return { approvals, version };
      });
    },

    exportOntology(context, { version }) {
      return withSession(context, 'editor', async (session, project) => {
        const { versionId, shardName, repositoryId, editable } = version ?? {};
        if (version?.project !== project.project || !versionPattern.test(versionId)
          || shardName !== 'version-' + versionId || repositoryId !== shardName || editable !== false) fail();
        return withSealer(project, async sealer => {
          await shardBacking(sealer, project.project, shardName);
          const bytes = await exportBytes(sealer, project, shardName);
          return { bytes, sha256: digest(bytes), mediaType: rdfXml };
        });
      });
    },
  };
}
