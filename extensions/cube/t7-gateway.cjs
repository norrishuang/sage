const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');

const revisions = new Map(JSON.parse(process.env.T7_ROUTES).map(model => [model.revision, model]));
const snapshots = new Map(JSON.parse(process.env.T7_SNAPSHOTS).map(snapshot => [snapshot.id, snapshot.dataAsOf]));
const source = JSON.parse(process.env.T7_SOURCE);
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2kb' }));

function assertBinding(response, model) {
  if (response.headers.get('X-Cube-Model-Revision') !== model.revision ||
      response.headers.get('X-Cube-Model-Digest') !== model.modelDigest) {
    throw new Error('MODEL_BINDING_MISMATCH');
  }
}

app.get('/ready', async (_req, res) => {
  try {
    await Promise.all([...revisions.values()].map(async model => {
      const response = await fetch(`http://127.0.0.1:${model.port}/ready`, { signal: AbortSignal.timeout(2000) });
      if (!response.ok) throw new Error('CUBE_UNAVAILABLE');
      assertBinding(response, model);
    }));
    res.sendStatus(204);
  } catch {
    res.sendStatus(503);
  }
});

const keys = new Set(['plant', 'snapshotId', 'snapshotAt', 'groupBy', 'component', 'requestId']);
app.post('/v1/revisions/:revision/load', async (req, res) => {
  const body = req.body;
  if (!body || typeof body.plant !== 'string' || typeof body.snapshotId !== 'string' ||
      typeof body.snapshotAt !== 'string' || !['plant', 'component'].includes(body.groupBy) ||
      (body.component !== undefined && (body.groupBy !== 'component' || typeof body.component !== 'string' ||
        !/^[A-Z0-9-]{1,40}$/.test(body.component))) ||
      (body.requestId !== undefined && (typeof body.requestId !== 'string' ||
        !/^[a-f0-9-]{36}$/.test(body.requestId))) ||
      Object.keys(body).some(key => !keys.has(key))) {
    return res.status(400).json({ error: 'INVALID_QUERY' });
  }
  const { plant, snapshotId, snapshotAt, groupBy, component, requestId } = body;
  if (plant !== 'EAST') return res.status(403).json({ error: 'PLANT_FORBIDDEN' });
  const revision = req.params.revision;
  const model = revisions.get(revision);
  if (!model) return res.status(404).json({ error: 'REVISION_UNAVAILABLE' });
  if (snapshots.get(snapshotId) !== snapshotAt) return res.status(404).json({ error: 'SNAPSHOT_UNAVAILABLE' });

  const url = new URL(`http://127.0.0.1:${model.port}/cubejs-api/v1/load`);
  const filters = [{ member: 'inventory.snapshot_id', operator: 'equals', values: [snapshotId] }];
  if (component) filters.push({ member: 'inventory.component', operator: 'equals', values: [component] });
  const instant = snapshotAt.slice(0, -1);
  url.searchParams.set('query', JSON.stringify({
    measures: ['stock_units', 'available_units', 'demand_units', 'shortage_units', 'shortage_components',
      'record_count'].map(name => 'inventory.' + name),
    dimensions: groupBy === 'plant' ? ['inventory.plant'] : ['inventory.plant', 'inventory.component'],
    filters, timeDimensions: [{ dimension: 'inventory.snapshot_at', dateRange: [instant, instant] }],
    timezone: 'UTC', limit: groupBy === 'component' ? 251 : 1,
  }));
  const scope = { plant, snapshotId, snapshotAt, groupBy, ...(component ? { component } : {}) };
  const signal = AbortSignal.timeout(50_000);
  try {
    while (!signal.aborted) {
      const response = await fetch(url, { signal });
      assertBinding(response, model);
      const payload = await response.json();
      if (payload.error === 'Continue wait') {
        await delay(250, undefined, { signal });
        continue;
      }
      if (!response.ok || !Array.isArray(payload.data)) throw new Error('CUBE_QUERY_FAILED');
      console.log(JSON.stringify({ event: 't7.cube.query', requestId, revision, modelDigest: model.modelDigest,
        plant, snapshotId, snapshotAt, groupBy, rows: payload.data.length }));
      return res.set('X-Cube-Model-Revision', revision)
        .json({ revision, modelDigest: model.modelDigest, source, scope, data: payload.data });
    }
  } catch (error) {
    if (!signal.aborted) {
      const code = error.message === 'MODEL_BINDING_MISMATCH' ? error.message : 'CUBE_QUERY_FAILED';
      console.error(JSON.stringify({ event: 't7.cube.failure', requestId, revision, plant, snapshotId, groupBy, code }));
      return res.status(502).json({ error: code });
    }
  }
  return res.status(503).json({ error: 'CONTINUE_WAIT' });
});

app.listen(14000, '0.0.0.0');
