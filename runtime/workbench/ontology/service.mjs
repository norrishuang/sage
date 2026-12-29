import { createHash, randomUUID } from 'node:crypto';
import { createS3Store } from '../sources/aws.mjs';
import { fail, SageError } from '../errors.mjs';
import { mappingRequest, validateMapping } from './mapping.mjs';

const digestPattern = /^[a-f0-9]{64}$/;
const operationPattern = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const iriPattern = /^https?:\/\/[^\s<>"{}|\\^`\p{Cc}]+$/u;
const editable = new Set(['draft', 'changes_requested', 'exported']);
const staging = new Set(['import', 'edit']);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const sealedObject = ({ project, versionId }) => sha256(JSON.stringify([project, versionId]));
const sameActor = (a, b) => a?.issuer === b?.issuer && a?.subject === b?.subject;
const sameIds = (a, b) => a.length === b.length && a.every(id => b.includes(id));
const exact = (object, fields) => object && typeof object === 'object' && !Array.isArray(object)
  && Object.keys(object).every(field => fields.includes(field));
const isIri = value => typeof value === 'string' && value.length <= 2048 && iriPattern.test(value);
const initialState = ({ project, candidateId }) => ({ project, candidateId, current: { revision: 0, status: 'draft', author: null, mapping: null,
  review: null, artifact: null, staged: [], stagedAuthorIri: null, submission: null }, history: [], operations: {}, intent: null });

function configScopes(env, catalog, injected) {
  const invalid = () => { throw new Error('Invalid T5 workspace configuration'); };
  let entries, upstream;
  try {
    entries = JSON.parse(env.SAGE_T5_WORKSPACES_JSON);
    if (!injected) upstream = JSON.parse(env.SAGE_T5_ST_PROJECTS_JSON);
  } catch {
    invalid();
  }
  if (!Array.isArray(entries) || !entries.length || (!injected && !Array.isArray(upstream))) invalid();
  const projects = new Set();
  const scopes = new Map();
  for (const entry of entries) {
    if (!exact(entry, ['domainId', 'plant', 'project', 'candidateId'])) invalid();
    const { domainId, plant, project, candidateId = 'ontology' } = entry;
    const domain = catalog.domains.find(({ id }) => id === domainId);
    const key = domainId + '/' + plant;
    if (!domain?.plants.includes(plant) || scopes.has(key) || projects.has(project)
      || typeof project !== 'string' || !operationPattern.test(project) || typeof candidateId !== 'string'
      || !operationPattern.test(candidateId) || (upstream && upstream.filter(binding =>
        binding?.domainId === domainId && binding.plant === plant && binding.candidateId === candidateId
        && binding.project === project).length !== 1)) invalid();
    projects.add(project);
    scopes.set(key, { domainId, plant, project, candidateId });
  }
  return scopes;
}

function normalize(action, request) {
  const { operationId, expectedRevision } = request;
  if (typeof operationId !== 'string' || !operationPattern.test(operationId)
    || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) fail('BAD_REQUEST');
  switch (action) {
    case 'import': {
      const { artifact } = request;
      if (!exact(artifact, ['format', 'text']) || !['owl', 'turtle'].includes(artifact.format)
        || typeof artifact.text !== 'string' || !artifact.text.trim() || !artifact.text.isWellFormed()) fail('BAD_REQUEST');
      if (Buffer.byteLength(artifact.text) > 256 * 1024) fail('BODY_TOO_LARGE');
      // RDF/XML must not declare external entities or document types.
      if (artifact.format === 'owl' && /<!\s*(DOCTYPE|ENTITY)\b/i.test(artifact.text)) fail('BAD_REQUEST');
      return { artifact: { format: artifact.format, text: artifact.text } };
    }
    case 'edit': {
      const { edit } = request;
      if (!exact(edit, ['kind', 'iri', 'parentIri']) || edit.kind !== 'createClass' || !isIri(edit.iri)
        || (edit.parentIri !== undefined && !isIri(edit.parentIri))) fail('BAD_REQUEST');
      return { edit: { iri: edit.iri, superClass: edit.parentIri } };
    }
    case 'mapping': return { mapping: mappingRequest(request.mapping) };
    case 'review': {
      const { decision, reason } = request;
      if (!['approved', 'changes_requested'].includes(decision)
        || (reason !== undefined && (typeof reason !== 'string' || !reason.isWellFormed()
          || reason.length > 1000 || /[\p{Cc}]/u.test(reason.replace(/[\r\n\t]/g, ''))))
        || (decision === 'changes_requested' && !reason?.trim())) fail('BAD_REQUEST');
      return { decision, reason: reason?.trim() || null };
    }
    default: return {};
  }
}

function checkTransition(action, current, actor) {
  if (['import', 'edit', 'editor', 'mapping', 'submit'].includes(action)) {
    if (!editable.has(current.status) || (action === 'submit' && current.status === 'exported')) fail('WORKFLOW_CONFLICT');
    if (current.status !== 'exported' && current.author && !sameActor(current.author, actor)) fail('FORBIDDEN');
    if (action === 'submit' && !current.staged.length) fail('WORKFLOW_CONFLICT');
  } else if (action === 'review') {
    if (current.author && sameActor(current.author, actor)) fail('FORBIDDEN');
    if (current.status !== 'pending_review') fail('WORKFLOW_CONFLICT');
  } else if (action === 'export' && !['approved', 'exported'].includes(current.status)) {
    fail('WORKFLOW_CONFLICT');
  }
}

function publicEntry(scope, record) {
  const { revision, status, author, mapping, review, artifact } = record;
  return { plant: scope.plant, project: scope.project, revision, status, author, mapping, review, artifact };
}

function commitsFrom(result) {
  const { changes } = result ?? {};
  if (!Array.isArray(changes) || changes.length > 100 || changes.some(change =>
    !isIri(change?.id) || !isIri(change.authorIri) || !digestPattern.test(change.patchSha256)
    || !Array.isArray(change.additions) || !Array.isArray(change.removals))
    || new Set(changes.map(change => change.id)).size !== changes.length) fail('TOOL_UNAVAILABLE');
  return changes;
}

export function configureOntology(env, catalog, t4, { adapter, store, now = Date.now, intentMs = 90_000 } = {}) {
  const { SAGE_T5_BUCKET: bucket, SAGE_T5_WORKSPACES_JSON: config } = env;
  if (!bucket && !config) return null;
  if (!bucket || !config) throw new Error('T5 requires bucket and workspace configuration');
  const scopes = configScopes(env, catalog, Boolean(adapter));
  store ??= createS3Store({ bucket, prefix: 't5', initialState });
  let adapterPromise;
  const inFlight = new Set();
  const adapterForCall = () => adapter ?? (adapterPromise ??= import('./vocbench.mjs')
    .then(({ createVocbenchAdapter }) => createVocbenchAdapter({ env })));

  async function load(scope) {
    const loaded = await store.load(scope);
    if (loaded.state.project !== scope.project || loaded.state.candidateId !== scope.candidateId) fail('WORKFLOW_CONFLICT');
    return loaded;
  }

  async function checkedArtifact(scope, kind, digest, id = digest) {
    if (!digestPattern.test(digest)) fail('TOOL_UNAVAILABLE');
    const bytes = await store.getArtifact(scope, kind, id);
    if (sha256(bytes) !== digest) fail('TOOL_UNAVAILABLE');
    return bytes;
  }

  async function mappingSources(scope, bindings, audit) {
    if (!t4) fail('INVALID_MAPPING_BINDING');
    return t4({ action: 't5.mappingSources', domainId: scope.domainId, plants: [scope.plant], payload: bindings, audit });
  }

  async function reviewableMapping(scope, ref, audit) {
    if (ref) validateMapping(await checkedArtifact(scope, 'mapping', ref.sha256),
      await mappingSources(scope, ref.bindings, audit));
  }

  async function toPublic(scope, entry, includeMapping = false) {
    const workspace = publicEntry(scope, entry);
    if (includeMapping && workspace.mapping) workspace.mapping = { ...workspace.mapping,
      turtle: await checkedArtifact(scope, 'mapping', workspace.mapping.sha256) };
    return workspace;
  }

  function adapterScope(scope, actor) {
    const { domainId, plant, candidateId, project } = scope;
    return { domainId, plant, candidateId, project, actor };
  }

  function validateStaged(pending, before) {
    if (!before.staged.every(id => pending.some(change => change.id === id))
      || (pending.length && (new Set(pending.map(change => change.authorIri)).size !== 1
        || (before.stagedAuthorIri && before.stagedAuthorIri !== pending[0].authorIri)))) fail('WORKFLOW_CONFLICT');
  }

  async function read(action, scope, state, actor, digest) {
    const workspace = await toPublic(scope, state.current, action === 'workspace');
    if (action === 'history') return { workspace, history: state.history.map(entry => publicEntry(scope, entry)) };
    if (action === 'artifact') {
      const revisions = state.history.filter(entry => entry.artifact?.sha256 === digest);
      if (!revisions.length) fail('NOT_FOUND');
      const artifact = revisions[0].artifact;
      const bytes = await checkedArtifact(scope, 'owl', digest, sealedObject(artifact));
      const mappingDigests = [...new Set(revisions.flatMap(({ mapping }) => mapping ? [mapping.sha256] : []))];
      const mappings = await Promise.all(mappingDigests.map(async sha256 =>
        ({ sha256, turtle: await checkedArtifact(scope, 'mapping', sha256) })));
      return { workspace, artifact, revisions: revisions.map(entry => publicEntry(scope, entry)),
        owlBase64: Buffer.from(bytes).toString('base64'), mappings };
    }
    const service = await adapterForCall();
    const context = adapterScope(scope, actor);
    if (action === 'workspace') {
      const { classes, properties, relationships } = await service.browse(context);
      return { workspace, graph: { classes, properties, relations: relationships } };
    }
    if (state.intent) fail('WORKFLOW_BUSY');
    const changes = commitsFrom(await service.pending(context));
    if (!sameIds(changes.map(change => change.id), state.current.staged)) fail('WORKFLOW_CONFLICT');
    if (state.current.status === 'pending_review') checkSubmittedChanges(state.current.submission, changes);
    return { workspace, diff: { commits: changes.map(({ id, ...change }) => ({ iri: id, ...change })) } };
  }

  function checkSubmittedChanges(submission, changes) {
    if (!Array.isArray(changes) || changes.length !== submission.changes.length
      || !submission.changes.every(({ id, patchSha256 }) =>
        changes.some(change => change.id === id && change.patchSha256 === patchSha256))) fail('WORKFLOW_CONFLICT');
  }

  async function apply(action, scope, actor, state, input, recoveryChanges, audit, saveJournal, startWrite) {
    const before = state.current;
    let next = { ...before, revision: before.revision + 1 };
    if (before.status === 'exported' && ['mapping', 'edit', 'import'].includes(action)) {
      next = { ...next, status: 'draft', author: null, review: null, artifact: null,
        submission: null, staged: [], stagedAuthorIri: null };
    }
    if (action === 'mapping') {
      const { turtle, bindings } = input.mapping;
      validateMapping(turtle, await mappingSources(scope, bindings, audit));
      const digest = sha256(turtle);
      await store.putArtifact(scope, 'mapping', digest, turtle);
      return { ...next, author: actor, mapping: { revision: next.revision, sha256: digest, bindings } };
    }

    const service = await adapterForCall();
    const context = adapterScope(scope, actor);
    if (staging.has(action)) {
      const result = recoveryChanges ?? (action === 'edit' ? await service.createClass(context, { ...input.edit, startWrite })
        : await service.importOntology(context,
          { format: input.artifact.format === 'owl' ? 'rdfxml' : 'turtle', bytes: Buffer.from(input.artifact.text), startWrite }));
      if (!state.intent.dispatched) fail('TOOL_UNAVAILABLE');
      const changes = Array.isArray(result) ? result : commitsFrom(result);
      validateStaged(changes, before);
      if (changes.length === before.staged.length) return null;
      return { ...next, author: actor, staged: changes.map(change => change.id), stagedAuthorIri: changes[0].authorIri };
    }
    if (action === 'submit') {
      const pending = commitsFrom(await service.pending(context));
      if (!sameIds(before.staged, pending.map(change => change.id))
        || new Set(pending.map(change => change.authorIri)).size !== 1) fail('WORKFLOW_CONFLICT');
      await reviewableMapping(scope, before.mapping, audit);
      return { ...next, status: 'pending_review', review: null,
        submission: { authorIri: pending[0].authorIri, pendingIris: before.staged, revision: next.revision,
          submittedAt: new Date(now()).toISOString(),
          changes: pending.map(({ id, patchSha256 }) => ({ id, patchSha256 })) } };
    }
    if (action === 'review') {
      const { decision, reason } = input;
      const result = await service.review(context, { editor: before.author, changeIds: before.staged,
        decision, reason, reviewId: state.intent.key.slice(0, 40), submittedAuthorIri: before.submission.authorIri,
        journal: state.intent.journal, saveJournal });
      if (!state.intent.journal) fail('TOOL_UNAVAILABLE');
      const version = result.version;
      const approvalIris = (result.approvals ?? []).map(approval => typeof approval === 'string' ? approval
        : approval.id ?? approval.iri);
      if (decision === 'approved' && (approvalIris.length !== before.staged.length
        || new Set(approvalIris).size !== approvalIris.length || !approvalIris.every(isIri)
        || version?.project !== scope.project || typeof version.versionId !== 'string'
        || version.shardName !== 'version-' + version.versionId || version.editable !== false
        || version.repositoryId !== version.shardName)) fail('TOOL_UNAVAILABLE');
      if (decision === 'changes_requested' && (version || approvalIris.length)) fail('TOOL_UNAVAILABLE');
      return { ...next, status: decision, staged: [], stagedAuthorIri: null,
        review: { decision, reason, reviewer: actor, pendingIris: before.submission.pendingIris,
          submitRevision: before.submission.revision, authorIri: before.submission.authorIri,
          reviewerIri: state.intent.journal.reviewerIri,
          approvalIris, version: version ?? null, reviewedAt: new Date(now()).toISOString() } };
    }

    const { version } = before.review;
    const key = sealedObject(version);
    const mediaType = 'application/rdf+xml';
    let bytes = await store.getArtifact(scope, 'owl', key, { missing: true });
    if (!bytes) {
      const remote = await service.exportOntology(context, { version });
      if (!Buffer.isBuffer(remote.bytes) || !remote.bytes.length || remote.bytes.length > 2 * 1024 * 1024
        || remote.mediaType !== mediaType || remote.sha256 !== sha256(remote.bytes)) fail('TOOL_UNAVAILABLE');
      bytes = await store.putArtifact(scope, 'owl', key, remote.bytes, { keepFirst: true });
    }
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 2 * 1024 * 1024) fail('TOOL_UNAVAILABLE');
    return { ...next, status: 'exported', artifact: { sha256: sha256(bytes), project: version.project,
      versionId: version.versionId, shardName: version.shardName, mediaType, byteLength: bytes.length,
      approvalIris: before.review.approvalIris, mappingRevision: before.mapping?.revision ?? null,
      repository: version.repositoryId } };
  }

  async function write(action, scope, actor, request, audit) {
    const input = normalize(action, request);
    const { operationId, expectedRevision } = request;
    const key = sha256(JSON.stringify([actor.issuer, actor.subject, operationId]));
    const fingerprint = sha256(JSON.stringify([action, expectedRevision, input]));
    const lock = scope.domainId + '/' + scope.plant;
    if (inFlight.has(lock)) fail('WORKFLOW_BUSY');
    inFlight.add(lock);
    try {
      const { state, etag } = await load(scope);
      const receipt = state.operations[key];
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) fail('OPERATION_CONFLICT');
        return { workspace: await toPublic(scope, state.current), replayed: true, operationRevision: receipt.revision };
      }
      if (expectedRevision !== state.current.revision) fail('REVISION_CONFLICT');
      const recovering = Boolean(state.intent);
      if (recovering && state.intent.key === key && state.intent.fingerprint !== fingerprint) fail('OPERATION_CONFLICT');
      if (recovering && (state.intent.key !== key || state.intent.retryAt > now())) fail('WORKFLOW_BUSY');
      checkTransition(action, state.current, actor);
      if (action === 'editor') {
        return { workspace: await toPublic(scope, state.current),
          editor: { mode: 'embedded', url: '/advanced/ontologies/workspaces/' + scope.plant + '/editor?context=' + scope.domainId } };
      }

      if (state.history.length >= 256) fail('LIMIT_EXCEEDED');
      if (action === 'export' && state.current.status === 'exported') {
        return { workspace: await toPublic(scope, state.current), replayed: true, operationRevision: state.current.revision };
      }

      const uncertain = staging.has(action) || action === 'review';
      let recoveryChanges;
      if (staging.has(action)) {
        const service = await adapterForCall();
        const pending = commitsFrom(await service.pending(adapterScope(scope, actor)));
        validateStaged(pending, state.current);
        if (state.intent?.dispatched) {
          if (pending.length === state.current.staged.length) fail('WORKFLOW_BUSY');
          recoveryChanges = pending;
        } else if (pending.length !== state.current.staged.length) fail('WORKFLOW_CONFLICT');
      }
      if (action === 'review' && !state.intent?.journal && input.decision === 'approved') {
        await reviewableMapping(scope, state.current.mapping, audit);
      }
      if (uncertain) {
        state.intent = { ...state.intent, key, fingerprint, token: randomUUID(), retryAt: now() + intentMs };
        if (!await store.save(scope, etag, state)) fail('WORKFLOW_BUSY');
      }
      const token = state.intent?.token;
      async function updateIntent(fields) {
        const loaded = await load(scope);
        if (loaded.state.intent?.token !== token) fail('WORKFLOW_BUSY');
        Object.assign(loaded.state.intent, fields, { retryAt: now() + intentMs });
        if (!await store.save(scope, loaded.etag, loaded.state)) fail('WORKFLOW_BUSY');
        state.intent = loaded.state.intent;
      }
      async function saveJournal(journal) {
        const { submission } = state.current;
        if (journal?.editorIri !== submission.authorIri || !isIri(journal.reviewerIri)
          || journal.editorIri === journal.reviewerIri) fail('FORBIDDEN');
        if (journal.reviewId !== key.slice(0, 40) || journal.decision !== input.decision) fail('WORKFLOW_CONFLICT');
        checkSubmittedChanges(submission, journal.changes);
        await updateIntent({ journal });
      }
      let next;
      try {
        next = await apply(action, scope, actor, state, input, recoveryChanges, audit, saveJournal,
          () => updateIntent({ dispatched: true }));
      } catch (error) {
        if (uncertain) {
          const loaded = await load(scope);
          if (loaded.state.intent?.token === token && !loaded.state.intent.journal
            && (!loaded.state.intent.dispatched || (!recoveryChanges && error?.retrySafe === true))) {
            loaded.state.intent = null;
            await store.save(scope, loaded.etag, loaded.state);
          }
        }
        throw error;
      }
      const latest = uncertain ? await load(scope) : { state, etag };
      if (uncertain && latest.state.intent?.token !== token) {
        fail('WORKFLOW_BUSY');
      }
      if (!next) {
        latest.state.intent = null;
        if (!await store.save(scope, latest.etag, latest.state)) fail('WORKFLOW_BUSY');
        fail('WORKFLOW_CONFLICT');
      }
      latest.state.current = next;
      latest.state.history.unshift(next);
      latest.state.operations[key] = { fingerprint, revision: next.revision };
      latest.state.intent = null;
      if (!await store.save(scope, latest.etag, latest.state)) {
        const winner = (await load(scope)).state;
        const committed = winner.operations[key];
        if (committed?.fingerprint === fingerprint || (action === 'export' && winner.current.status === 'exported'
          && winner.current.revision === next.revision)) {
          return { workspace: await toPublic(scope, winner.current), replayed: true, operationRevision: next.revision };
        }
        fail('REVISION_CONFLICT');
      }
      return { workspace: await toPublic(scope, next, action === 'mapping') };
    } finally {
      inFlight.delete(lock);
    }
  }

  return async function handleT5({ action, domainId, plant, plants, actor, payload, digest, candidateId, audit, auditResult }) {
    try {
      if (action === 'list') {
        const visible = [...scopes.values()].filter(scope => scope.domainId === domainId && plants.includes(scope.plant));
        return { workspaces: await Promise.all(visible.map(async scope => toPublic(scope, (await load(scope)).state.current))) };
      }
      if (!plants.includes(plant)) fail('FORBIDDEN');
      const scope = scopes.get(domainId + '/' + plant);
      if (!scope) fail('NOT_FOUND');
      if (action === 't6.sealed' || action === 't8.sealed') {
        if (candidateId !== scope.candidateId) fail('VALIDATION_INPUT_UNAVAILABLE');
        const { state } = await load(scope);
        const current = payload && action === 't8.sealed'
          ? state.history.find(entry => entry.revision === payload.revision && entry.artifact?.sha256 === payload.sha256)
          : state.current;
        if ((!payload && state.intent) || current?.status !== 'exported' || !current.artifact || !current.mapping) {
          fail('VALIDATION_INPUT_UNAVAILABLE');
        }
        const { revision, artifact, mapping, author, review, submission } = current;
        const [owlBytes, mappingTurtle] = await Promise.all([
          checkedArtifact(scope, 'owl', artifact.sha256, sealedObject(artifact)),
          checkedArtifact(scope, 'mapping', mapping.sha256)
        ]);
        return { revision, artifact, mapping, owlBytes, mappingTurtle, author, review, submission };
      }
      const result = payload ? await write(action, scope, actor, payload, audit)
        : await read(action, scope, (await load(scope)).state, actor, digest);
      auditResult?.({ plant, project: scope.project, revision: result.workspace.revision, status: result.workspace.status,
        ...(result.workspace.artifact && { sha256: result.workspace.artifact.sha256 }) });
      return result;
    } catch (error) {
      if (error instanceof SageError) throw error;
      if (['BAD_REQUEST', 'FORBIDDEN', 'NOT_FOUND', 'WORKFLOW_CONFLICT', 'LIMIT_EXCEEDED'].includes(error?.code)) fail(error.code);
      fail('TOOL_UNAVAILABLE');
    }
  };
}
