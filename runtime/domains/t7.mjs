import { permits } from './auth.mjs';
import { fixtureMetadata } from './registry.mjs';
import { fail, T4Error, tableName } from './t4-aws.mjs';

const digest = /^[a-f0-9]{64}$/;
const id = /^[a-z0-9][a-z0-9.-]{0,127}$/;
const componentId = /^[A-Z0-9-]{1,40}$/;
const maxRows = 250;
const dimensions = Object.freeze(['plant', 'component']);
const inventoryColumns = ['inventory_snapshot_id', 'snapshot_id', 'plant_id', 'component_id', 'snapshot_at_utc',
  'stock_units', 'demand_units'];
const metrics = Object.freeze([
  { id: 'inventory.shortage_units', label: '缺口件数', description: '未来七天净需求减去可用量，不足部分按组件求和。',
    unit: '件', grain: '工厂、组件、单一库存快照', owner: '补货指标负责人' },
  { id: 'inventory.shortage_components', label: '缺料组件数', description: '缺口大于零的不同组件数。',
    unit: '种', grain: '工厂、组件、单一库存快照', owner: '补货指标负责人' },
  { id: 'inventory.available_units', label: '可用件数', description: '按所用模型的口径计算可覆盖净需求的件数。',
    unit: '件', grain: '工厂、组件、单一库存快照', owner: '补货指标负责人' },
  { id: 'inventory.demand_units', label: '七天净需求', description: '库存快照中记录的未来七天净需求。',
    unit: '件', grain: '工厂、组件、单一库存快照', owner: '补货指标负责人' }
].map(Object.freeze));

const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasFields = (value, fields) => object(value) && Object.keys(value).every(key => fields.includes(key));
const canonicalTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;
const configError = () => { throw new Error('Invalid T7 metrics configuration'); };

function readBindings(json, catalog) {
  let entries;
  try {
    entries = JSON.parse(json);
  } catch {
    configError();
  }
  if (!Array.isArray(entries) || !entries.length) configError();
  const bindings = new Map();
  for (const binding of entries) {
    if (!hasFields(binding, ['domainId', 'plant', 'database', 'table', 'sourceId', 'modelRevision', 'definitionDigest',
      'draftModelRevision', 'draftDefinitionDigest', 'defaultSnapshotId', 'snapshots'])) configError();
    const { domainId, plant, database, table, sourceId, modelRevision, definitionDigest,
      draftModelRevision, draftDefinitionDigest,
      defaultSnapshotId, snapshots } = binding;
    const domain = catalog.domains.find(({ id }) => id === domainId);
    const peers = bindings.get(domainId) ?? [];
    if (!domain?.plants.includes(plant) || peers.some(peer => peer.plant === plant)
      || !matches(database, tableName) || !matches(table, tableName)
      || (sourceId !== undefined && !matches(sourceId, id))
      || !matches(modelRevision, digest) || !matches(definitionDigest, digest)
      || ((draftModelRevision !== undefined || draftDefinitionDigest !== undefined)
        && (!matches(draftModelRevision, digest) || !matches(draftDefinitionDigest, digest)
          || draftModelRevision === modelRevision))
      || !Array.isArray(snapshots) || !snapshots.length || snapshots.length > 32
      || snapshots.some(snapshot => !hasFields(snapshot, ['id', 'dataAsOf'])
        || !matches(snapshot.id, id) || !canonicalTime(snapshot.dataAsOf))
      || new Set(snapshots.map(({ id }) => id)).size !== snapshots.length
      || new Set(snapshots.map(({ dataAsOf }) => dataAsOf)).size !== snapshots.length
      || !snapshots.some(({ id }) => id === defaultSnapshotId)) configError();
    bindings.set(domainId, [...peers, Object.freeze({
      ...binding, snapshots: Object.freeze(snapshots.map(Object.freeze))
    })]);
  }
  return bindings;
}

function privateOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    configError();
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/'
    || url.search || url.hash) configError();
  return url.origin;
}

async function readCubeBody(response) {
  if (!response.body || !/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
    fail('TOOL_UNAVAILABLE');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 256 * 1024) fail('TOOL_UNAVAILABLE');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function createCubeAdapter(origin, fetcher) {
  return async function load({ revision, source, scope, requestId }) {
    const res = await fetcher(origin + '/v1/revisions/' + revision + '/load', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ ...scope, requestId }), redirect: 'error', signal: AbortSignal.timeout(55_000)
    });
    if (!res.ok || res.headers.get('X-Cube-Model-Revision') !== revision) {
      await res.body?.cancel();
      fail('TOOL_UNAVAILABLE');
    }
    const payload = await readCubeBody(res);
    if (payload?.revision !== revision || payload.modelDigest !== revision || payload.source?.database !== source.database
      || payload.source?.table !== source.table || !hasFields(payload.scope, Object.keys(scope))
      || Object.entries(scope).some(([key, value]) => payload.scope[key] !== value)) fail('TOOL_UNAVAILABLE');
    return payload.data;
  };
}

function whole(value) {
  if (typeof value === 'string' && /^\d{1,16}$/.test(value)) value = Number(value);
  if (!Number.isSafeInteger(value) || value < 0) fail('TOOL_UNAVAILABLE');
  return value;
}

function rowsFor(data, { plant, groupBy, component }) {
  if (!Array.isArray(data) || data.length > (groupBy === 'plant' || component ? 1 : maxRows)) fail('TOOL_UNAVAILABLE');
  const rows = [];
  const seen = new Set();
  for (const entry of data) {
    if (!object(entry) || entry['inventory.plant'] !== plant) fail('TOOL_UNAVAILABLE');
    const current = entry['inventory.component'];
    if (groupBy === 'component' ? (!matches(current, componentId) || seen.has(current)
      || (component && component !== current)) : current !== undefined) fail('TOOL_UNAVAILABLE');
    const count = whole(entry['inventory.record_count']);
    if (count === 0) {
      const empty = ['stock_units', 'available_units', 'demand_units', 'shortage_units', 'shortage_components']
        .every(key => entry['inventory.' + key] === null || whole(entry['inventory.' + key]) === 0);
      if (groupBy !== 'plant' || !empty) fail('TOOL_UNAVAILABLE');
      continue;
    }
    const row = { plant, ...(current === undefined ? {} : { component: current }),
      stockUnits: whole(entry['inventory.stock_units']),
      availableUnits: whole(entry['inventory.available_units']),
      demandUnits: whole(entry['inventory.demand_units']),
      shortageUnits: whole(entry['inventory.shortage_units']),
      shortageComponents: whole(entry['inventory.shortage_components']) };
    if (row.shortageComponents > count || (row.shortageUnits === 0) !== (row.shortageComponents === 0)
      || (groupBy === 'component' && (count !== 1 || row.shortageComponents > 1))) fail('TOOL_UNAVAILABLE');
    seen.add(current);
    rows.push(row);
  }
  return rows;
}

export function configureT7(env, { catalog, getManifest }, t4, { fetcher = fetch } = {}) {
  const { SAGE_T7_CUBE_URL: origin, SAGE_T7_BINDINGS_JSON: json } = env;
  if (!origin && !json) return null;
  if (!origin || !json || !t4) configError();
  const bindings = readBindings(json, catalog);
  const loadCube = createCubeAdapter(privateOrigin(origin), fetcher);
  const enabled = domainId => bindings.has(domainId);

  function definition(binding, view) {
    const domain = catalog.domains.find(({ id }) => id === binding.domainId);
    const published = view === 'published';
    const definitionDigest = published ? binding.definitionDigest : binding.draftDefinitionDigest;
    const refs = published ? [domain.activeReleaseId] : domain.candidates.map(({ revisionId }) => revisionId);
    const baseline = binding.snapshots.find(snapshot => snapshot.id === binding.defaultSnapshotId);
    const paired = refs.map(id => getManifest(id)).filter(manifest => manifest?.domainId === domain.id
      && manifest.state === (published ? 'effective' : 'candidate') && manifest.scope.plants.includes(binding.plant)
      && manifest.cubeModel.sha256 === definitionDigest && manifest.scope.snapshotId === baseline.id
      && manifest.scope.dataAsOf === baseline.dataAsOf);
    if (paired.length !== 1) fail('NO_ACTIVE_RELEASE');
    return paired[0];
  }

  function visible({ domainId, grants }, view) {
    const permission = view === 'draft' ? 'metrics.write' : 'metrics.read';
    const plants = new Set(grants.filter(grant => grant.domainId === domainId && permits(grant, permission))
      .flatMap(grant => grant.plants));
    const scopes = (bindings.get(domainId) ?? []).filter(scope => plants.has(scope.plant)
      && (view !== 'draft' || scope.draftModelRevision));
    return { plants, scopes };
  }

  function list(context, view = 'published') {
    const { plants, scopes } = visible(context, view);
    if (!plants.size) fail('FORBIDDEN');
    if (!scopes.length) fail('NO_ACTIVE_RELEASE');
    return { metrics, dimensions, scopes: scopes.map(binding => {
      const { plant, defaultSnapshotId, snapshots, modelRevision, draftModelRevision } = binding;
      const manifest = definition(binding, view);
      return { plant, defaultSnapshotId, snapshots, modelRevision: view === 'draft' ? draftModelRevision : modelRevision,
        availableBasis: fixtureMetadata(manifest, 'metrics')?.availableBasis };
    }) };
  }

  async function query(context, payload, view = 'published') {
    if (!['published', 'draft'].includes(view)) fail('BAD_REQUEST');
    const { domainId, requestId } = context;
    const { plants, scopes } = visible(context, view);
    if (!plants.size) fail('FORBIDDEN');
    if (!hasFields(payload, ['plant', 'snapshotId', 'groupBy', 'component'])) fail('BAD_REQUEST');
    const { plant, snapshotId, groupBy = 'plant', component } = payload;
    if ((plant !== undefined && typeof plant !== 'string') || !dimensions.includes(groupBy)
      || (snapshotId !== undefined && !matches(snapshotId, id))
      || (component !== undefined && (groupBy !== 'component' || !matches(component, componentId)))) fail('BAD_REQUEST');
    if (plant !== undefined && !plants.has(plant)) fail('FORBIDDEN');
    const selected = plant === undefined ? scopes : scopes.filter(scope => scope.plant === plant);
    if (selected.length === 0) fail('NO_ACTIVE_RELEASE');
    if (selected.length > 1) fail('SCOPE_CONFLICT');
    const [binding] = selected;
    const snapshot = binding.snapshots.find(item => item.id === (snapshotId ?? binding.defaultSnapshotId));
    if (!snapshot) fail('NOT_FOUND');
    const manifest = definition(binding, view);
    const revision = view === 'draft' ? binding.draftModelRevision : binding.modelRevision;
    const scope = { plant: binding.plant, snapshotId: snapshot.id, snapshotAt: snapshot.dataAsOf, groupBy,
      ...(component === undefined ? {} : { component }) };
    try {
      const { source, sha256 } = await t4({ action: 't7.source', domainId, plants: [scope.plant],
        resourceId: binding.sourceId, payload: { database: binding.database, table: binding.table } });
      if (source.plant !== scope.plant || source.database !== binding.database || source.table !== binding.table
        || !matches(source.id, id) || !Number.isSafeInteger(source.sourceRevision) || source.sourceRevision < 1
        || !matches(sha256, digest)) fail('TOOL_UNAVAILABLE');
      const columns = new Set(source.scan.columns.map(({ name }) => name));
      if (inventoryColumns.some(name => !columns.has(name)) || (view === 'draft' && !columns.has('scheduled_receipt_units'))) {
        fail('METRICS_SOURCE_UNAVAILABLE');
      }
      const data = await loadCube({ revision, source, scope, requestId });
      const rows = rowsFor(data, scope);
      return { domainId, plant: scope.plant, snapshotId: snapshot.id, dataAsOf: snapshot.dataAsOf, groupBy, view,
        status: rows.length ? 'answered' : 'no_records', rows,
        provenance: { modelRevision: revision, modelDigest: revision, definitionReleaseId: manifest.releaseId,
          definitionContentSha256: manifest.contentSha256, source: { id: source.id, revision: source.sourceRevision, sha256,
          database: source.database, table: source.table }, snapshotId: snapshot.id, dataAsOf: snapshot.dataAsOf } };
    } catch (error) {
      if (error instanceof T4Error && ['INVALID_MAPPING_BINDING', 'METRICS_SOURCE_UNAVAILABLE'].includes(error.code)) {
        fail('METRICS_SOURCE_UNAVAILABLE');
      }
      fail('TOOL_UNAVAILABLE');
    }
  }

  async function runAgentTool(context, input) {
    const { domainId, plant, snapshotId, grants } = context;
    if (!grants.some(grant => grant.domainId === domainId && grant.plants.includes(plant) && permits(grant, 'ask'))) {
      fail('FORBIDDEN');
    }
    if (!hasFields(input, ['groupBy', 'component'])) fail('BAD_REQUEST');
    return query(context, { ...input, plant, snapshotId });
  }

  return { enabled, list, query, runAgentTool,
    canPreviewDraft: context => visible(context, 'draft').scopes.length > 0 };
}
