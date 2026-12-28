import { createHash } from 'node:crypto';
import { createS3Store } from '../sources/aws.mjs';
import { fail, SageError } from '../errors.mjs';
import { checkManifest } from './registry.mjs';

const identifier = /^[a-z0-9][a-z0-9.-]{0,127}$/;
const operationPattern = /^[a-zA-Z0-9._-]{1,128}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const sameActor = (left, right) => left.issuer === right.issuer && left.subject === right.subject;
const covers = (plants, scope) => scope.every(plant => plants.includes(plant));
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const initial = baseline => ({
  bootstrapManifest: baseline ?? null,
  activeReleaseId: baseline?.releaseId ?? null,
  pointerVersion: 0,
  preparations: {},
  releases: {},
  history: [],
  receipts: {}
});

const payloadFields = {
  prepare: ['operationId', 'expectedPointerVersion'],
  review: ['operationId', 'preparationId', 'decision', 'reason'],
  publish: ['operationId', 'preparationId', 'expectedPointerVersion'],
  rollback: ['operationId', 'expectedPointerVersion']
};

function normalize(action, payload) {
  if (!payload || !Object.keys(payload).every(key => payloadFields[action].includes(key))
    || typeof payload.operationId !== 'string' || !operationPattern.test(payload.operationId)) fail('BAD_REQUEST');
  const { expectedPointerVersion, preparationId, decision, reason } = payload;
  if (action !== 'review' && (!Number.isSafeInteger(expectedPointerVersion) || expectedPointerVersion < 0)) fail('BAD_REQUEST');
  if (['review', 'publish'].includes(action)
    && (typeof preparationId !== 'string' || !digestPattern.test(preparationId))) fail('BAD_REQUEST');
  if (action === 'review' && (!['approved', 'rejected'].includes(decision)
    || (reason !== undefined && (typeof reason !== 'string' || reason.length > 1000))
    || (decision === 'rejected' && !reason?.trim()))) fail('BAD_REQUEST');
  return { expectedPointerVersion, preparationId, decision, reason: reason?.trim() || null };
}

function validatePreparation(preparation, scope) {
  const { manifest, evidence } = preparation;
  checkManifest(manifest);
  if (manifest.kind !== 'product' || manifest.state !== 'candidate' || manifest.domainId !== scope.domainId
    || manifest.scope.plants.length !== 1 || manifest.scope.plants[0] !== scope.plant
    || manifest.governance.validation?.outcome !== 'passed' || manifest.governance.regression?.outcome !== 'passed'
    || !evidence || typeof evidence !== 'object' || Array.isArray(evidence)) fail('RELEASE_STALE');
}

export function configureRelease(env, registry, adapter, { store, now = () => new Date().toISOString() } = {}) {
  const { SAGE_T8_BUCKET: bucket } = env;
  if (!bucket && !store) return null;
  if (!adapter?.scopes?.length || typeof adapter.prepare !== 'function' || typeof adapter.verify !== 'function'
    || typeof adapter.execute !== 'function') throw new Error('T8 requires at least one trusted preparation scope');
  const { catalog, getManifest } = registry;
  const scopes = new Map();
  for (const scope of adapter.scopes) {
    const domain = catalog.domains.find(({ id }) => id === scope?.domainId);
    const key = scope?.domainId + '/' + scope?.candidateId;
    if (!domain?.plants.includes(scope.plant) || typeof scope.candidateId !== 'string' || !identifier.test(scope.candidateId)
      || scopes.has(key) || domain.candidates.some(({ id }) => id === scope.candidateId)) {
      throw new Error('Invalid T8 candidate scope');
    }
    scopes.set(key, scope);
  }
  const enabledDomains = new Set(adapter.scopes.map(({ domainId }) => domainId));
  const baselineByDomain = new Map(catalog.domains.map(domain => [domain.id, getManifest(domain.activeReleaseId)]));
  const enabled = domainId => enabledDomains.has(domainId);
  const scopeFor = (domainId, candidateId) => scopes.get(domainId + '/' + candidateId);
  const storage = domainId => ({ domainId, plant: 'domain' });
  store ??= createS3Store({ bucket, prefix: 't8', initialState: ({ domainId }) => initial(baselineByDomain.get(domainId)) });

  async function load(domainId) {
    const loaded = await store.load(storage(domainId));
    return { ...loaded, state: loaded.state ?? initial(baselineByDomain.get(domainId)) };
  }

  async function readRecord(domainId, id) {
    const raw = await store.getArtifact(storage(domainId), 'records', id);
    const record = typeof raw === 'string' ? JSON.parse(raw) : null;
    if (!record || hash(record) !== id) throw new Error('Invalid T8 record');
    return record;
  }

  async function writeRecord(domainId, record) {
    const serialized = JSON.stringify(record);
    const id = hash(record);
    await store.putArtifact(storage(domainId), 'records', id, serialized);
    return id;
  }

  async function release(domainId, state, releaseId) {
    if (!releaseId) return null;
    const key = Object.hasOwn(state.releases, releaseId) && state.releases[releaseId];
    if (key) {
      const { response } = await readRecord(domainId, key);
      return response.manifest;
    }
    const baseline = state.bootstrapManifest;
    return baseline?.releaseId === releaseId ? baseline : null;
  }

  async function active(domainId, state) {
    const manifest = await release(domainId, state, state.activeReleaseId);
    if (!manifest && state.activeReleaseId) throw new Error('Active release record missing');
    return manifest;
  }

  async function preparation(domainId, state, candidateId) {
    const key = Object.hasOwn(state.preparations, candidateId) && state.preparations[candidateId];
    return key ? (await readRecord(domainId, key)).response.prepared : null;
  }

  const view = (scope, state, prepared, activeManifest, plants) => ({
    candidateId: scope.candidateId, plant: scope.plant, prepared,
    activeReleaseId: covers(plants, activeManifest?.scope.plants ?? []) ? state.activeReleaseId : null,
    pointerVersion: covers(plants, activeManifest?.scope.plants ?? []) ? state.pointerVersion : null
  });

  async function list(domainId, state, current, plants) {
    const candidates = adapter.scopes.filter(scope => scope.domainId === domainId && plants.includes(scope.plant))
      .map(({ candidateId, plant }) => ({ candidateId, plant }));
    const baseline = state.bootstrapManifest;
    const allEvents = await Promise.all(state.history.map(key => readRecord(domainId, key)));
    const visible = allEvents.filter(record => covers(plants, record.plants)).map(({ response }) => response.event);
    const manifests = allEvents.filter(({ response }) => response.event.action === 'publish')
      .map(({ response }) => response.manifest);
    if (baseline && !manifests.some(manifest => manifest.releaseId === baseline.releaseId)) manifests.push(baseline);
    return { activeReleaseId: covers(plants, current?.scope.plants ?? []) ? state.activeReleaseId : null,
      pointerVersion: covers(plants, current?.scope.plants ?? []) ? state.pointerVersion : null, candidates,
      releases: manifests.filter(manifest => covers(plants, manifest.scope.plants))
        .map(({ releaseId, scope, contentSha256, effectiveAt }) => ({ releaseId, scope, contentSha256, effectiveAt })),
      history: visible };
  }

  async function replay(domainId, state, operationKey, fingerprint, plants) {
    if (!Object.hasOwn(state.receipts, operationKey)) return null;
    const record = await readRecord(domainId, state.receipts[operationKey]);
    if (!covers(plants, record.plants)) fail('FORBIDDEN');
    if (record.fingerprint !== fingerprint) fail('OPERATION_CONFLICT');
    return { ...record.response, replayed: true };
  }

  async function write(context, first, scope) {
    const { action, domainId, resourceId, actor, plants, payload, requestId, probes } = context;
    const values = normalize(action, payload);
    const { expectedPointerVersion, preparationId, decision, reason } = values;
    const operationKey = hash([actor.issuer, actor.subject, payload.operationId]);
    const fingerprint = hash([action, resourceId, values]);
    let loaded = first;
    let staged;
    const firstPreparation = Object.hasOwn(first.state.preparations, resourceId) ? first.state.preparations[resourceId] : null;

    for (let attempt = 0; attempt < 5; attempt++) {
      const { state, etag } = loaded;
      const existing = await replay(domainId, state, operationKey, fingerprint, plants);
      if (existing) return existing;
      const current = await active(domainId, state);
      const target = action === 'rollback' ? await release(domainId, state, resourceId) : null;
      if (action === 'rollback' && !target) fail('NOT_FOUND');
      const affectedPlants = [...new Set([
        ...(scope ? [scope.plant] : target.scope.plants), ...(action === 'review' ? [] : current?.scope.plants ?? [])
      ])];
      if (!covers(plants, affectedPlants)) fail('FORBIDDEN');
      const reserved = await store.putArtifact(storage(domainId), 'operations', operationKey, fingerprint, { keepFirst: true });
      if (reserved !== fingerprint) fail('OPERATION_CONFLICT');
      if (expectedPointerVersion !== undefined && state.pointerVersion !== expectedPointerVersion) fail('RELEASE_CONFLICT');
      if (action === 'rollback' && state.activeReleaseId === resourceId) fail('RELEASE_CONFLICT');

      let response;
      let next = { ...state };
      let publication;
      if (action === 'prepare') {
        const currentPreparation = Object.hasOwn(state.preparations, resourceId) ? state.preparations[resourceId] : null;
        if (currentPreparation !== firstPreparation) fail('RELEASE_CONFLICT');
        if (!staged) {
          const input = await adapter.prepare({ scope, baseline: current, operationId: payload.operationId, requestId, probes });
          validatePreparation(input, scope);
          const preparedAt = now();
          const prepared = { manifest: input.manifest, evidence: input.evidence, preparedBy: actor, preparedAt,
            pointerVersion: state.pointerVersion, operationKey };
          staged = { ...prepared, preparationId: hash(prepared), approval: null, review: null };
        }
        response = view(scope, state, staged, current, plants);
      } else if (action === 'review' || action === 'publish') {
        const prepared = await preparation(domainId, state, resourceId);
        if (!prepared) fail('RELEASE_PREPARATION_REQUIRED');
        if (prepared.preparationId !== preparationId || prepared.pointerVersion !== state.pointerVersion) fail('RELEASE_STALE');
        if (action === 'review') {
          if (sameActor(actor, prepared.preparedBy) || sameActor(actor, prepared.manifest.governance.submittedBy)) fail('FORBIDDEN');
          if (prepared.review) fail('RELEASE_CONFLICT');
          const reviewedAt = now();
          const review = { actor, decision, reviewedAt, reason };
          const approval = decision === 'approved' ? { actor, approvedAt: reviewedAt } : null;
          response = view(scope, state, { ...prepared, review, approval }, current, plants);
        } else {
          if (!prepared.approval) fail('RELEASE_APPROVAL_REQUIRED');
          await adapter.verify({ scope, baseline: current, prepared, operationId: payload.operationId, requestId, probes });
          const releaseId = 'release-' + hash([domainId, operationKey, preparationId]);
          const approval = { reviewer: prepared.approval.actor, decidedAt: prepared.approval.approvedAt,
            decision: 'approved', historyId: 'urn:sage:t8:preparation:' + preparationId,
            submittedRevisionDigest: prepared.manifest.contentSha256 };
          const manifest = { ...prepared.manifest, releaseId, state: 'effective', effectiveAt: now(),
            governance: { ...prepared.manifest.governance, approvals: [approval] } };
          checkManifest(manifest);
          publication = { manifest, prepared };
        }
      } else {
        publication = { manifest: target };
      }

      if (publication) {
        const { manifest } = publication;
        const pointerVersion = state.pointerVersion + 1;
        const event = { eventId: 'event-' + hash([domainId, operationKey]), action, releaseId: manifest.releaseId,
          previousReleaseId: state.activeReleaseId, actor, at: action === 'publish' ? manifest.effectiveAt : now(), pointerVersion };
        response = { event, manifest, replayed: false };
        next = { ...next, activeReleaseId: manifest.releaseId, pointerVersion };
      }
      const record = { fingerprint, plants: affectedPlants, response, ...(publication?.prepared && { prepared: publication.prepared }) };
      const recordId = await writeRecord(domainId, record);
      if (publication) {
        next.history = [recordId, ...state.history];
        if (action === 'publish') next.releases = { ...state.releases, [publication.manifest.releaseId]: recordId };
      } else {
        next.preparations = { ...state.preparations, [resourceId]: recordId };
      }
      next.receipts = { ...state.receipts, [operationKey]: recordId };
      try {
        if (await store.save(storage(domainId), etag, next)) return response;
      } catch (error) {
        // A transport failure can arrive after S3 applied the conditional write.
        const latest = await load(domainId);
        const applied = await replay(domainId, latest.state, operationKey, fingerprint, plants);
        if (applied) return applied;
        throw error;
      }
      loaded = await load(domainId);
    }
    fail('RELEASE_CONFLICT');
  }

  async function safe(action) {
    try {
      return await action();
    } catch (error) {
      if (error instanceof SageError) throw error;
      fail('TOOL_UNAVAILABLE');
    }
  }

  return {
    enabled,
    scope: scopeFor,
    pin: domainId => safe(async () => enabled(domainId)
      ? active(domainId, (await load(domainId)).state) : baselineByDomain.get(domainId)),
    preview: (domainId, candidateId, plants, preparationId) => safe(async () => {
      const scope = scopeFor(domainId, candidateId);
      if (!scope) fail('NOT_FOUND');
      if (!plants.includes(scope.plant)) fail('FORBIDDEN');
      const prepared = await preparation(domainId, (await load(domainId)).state, candidateId);
      if (!prepared) fail('RELEASE_PREPARATION_REQUIRED');
      if (preparationId !== undefined && prepared.preparationId !== preparationId) fail('RELEASE_STALE');
      return prepared.manifest;
    }),
    execute: input => adapter.execute(input),
    queryInventory: input => adapter.queryInventory(input),
    querySupply: input => adapter.querySupply(input),
    queryMetrics: input => {
      if (typeof adapter.queryMetrics !== 'function') fail('TOOL_UNAVAILABLE');
      return safe(() => adapter.queryMetrics(input));
    },
    handle: context => safe(async () => {
      const { domainId, resourceId, plants, action } = context;
      const scoped = ['candidate', 'prepare', 'review', 'publish'].includes(action);
      const scope = scoped ? scopeFor(domainId, resourceId) : null;
      if (scoped && !scope) fail('NOT_FOUND');
      if (scope && !plants.includes(scope.plant)) fail('FORBIDDEN');
      const first = await load(domainId);
      if (Object.hasOwn(payloadFields, action)) return write(context, first, scope);
      if (action === 'detail') {
        const manifest = await release(domainId, first.state, resourceId);
        if (!manifest) fail('NOT_FOUND');
        if (!covers(plants, manifest.scope.plants)) fail('FORBIDDEN');
        const recordId = Object.hasOwn(first.state.releases, resourceId) && first.state.releases[resourceId];
        const { prepared } = recordId ? await readRecord(domainId, recordId) : {};
        return { manifest, ...(prepared && { prepared }) };
      }
      const current = await active(domainId, first.state);
      if (action === 'list') return list(domainId, first.state, current, plants);
      return view(scope, first.state, await preparation(domainId, first.state, resourceId), current, plants);
    })
  };
}
