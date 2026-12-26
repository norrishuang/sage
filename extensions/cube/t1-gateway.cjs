const express = require('express');

const revisions = new Map(JSON.parse(process.env.T1_ROUTES));
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2kb' }));

app.get('/ready', async (_req, res) => {
  try {
    await Promise.all([...revisions].map(async ([revision, port]) => {
      const result = await fetch(`http://127.0.0.1:${port}/ready`, { signal: AbortSignal.timeout(2000) });
      if (!result.ok || (await result.json()).revision !== revision) throw new Error('Wrong revision');
    }));
    res.sendStatus(204);
  } catch {
    res.sendStatus(503);
  }
});

app.post('/v1/revisions/:revision/load', async (req, res) => {
  const query = req.body;
  if (!query || typeof query.plant !== 'string' ||
      !['plant', 'component'].includes(query.groupBy) ||
      Object.keys(query).some(key => !['plant', 'groupBy'].includes(key))) {
    return res.status(400).json({ error: 'INVALID_QUERY' });
  }
  // Access to this listener is limited to the SSM connector. Every caller in
  // this test has the same synthetic EAST assignment, determined on the server.
  if (query.plant !== 'EAST') return res.status(403).json({ error: 'PLANT_FORBIDDEN' });
  const revision = req.params.revision;
  const port = revisions.get(revision);
  if (port === undefined) return res.status(404).json({ error: 'REVISION_UNAVAILABLE' });

  const snapshot = '2026-06-15T01:00:00.000';
  const url = new URL(`http://127.0.0.1:${port}/cubejs-api/v1/load`);
  url.searchParams.set('query', JSON.stringify({
    measures: ['inventory.shortage_units', 'inventory.shortage_components'],
    dimensions: [`inventory.${query.groupBy}`],
    timeDimensions: [{ dimension: 'inventory.snapshot_at', dateRange: [snapshot, snapshot] }],
    timezone: 'UTC',
  }));
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(55_000) });
    if (response.headers.get('X-Cube-Model-Revision') !== revision) {
      return res.status(502).json({ error: 'MODEL_BINDING_MISMATCH' });
    }
    const payload = await response.json();
    if (payload.error === 'Continue wait') return res.status(503).json({ error: 'CONTINUE_WAIT' });
    if (!response.ok || !Array.isArray(payload.data)) {
      console.error(JSON.stringify({ revision, cubeStatus: response.status, error: payload.error }));
      return res.status(502).json({ error: 'CUBE_QUERY_FAILED' });
    }
    return res.set('X-Cube-Model-Revision', revision).json({ revision, data: payload.data });
  } catch {
    return res.status(502).json({ error: 'CUBE_UNREACHABLE' });
  }
});

app.listen(14000, '0.0.0.0');
