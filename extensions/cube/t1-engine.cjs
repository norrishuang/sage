process.env.CUBEJS_DEV_MODE = 'false';
process.env.CUBEJS_DB_TYPE = 'athena';

const { createHash } = require('node:crypto');
const express = require('express');
const CubeCore = require('@cubejs-backend/server-core');

const { MODEL_CONTENT, MODEL_REVISION, MODEL_PORT, AWS_REGION, T1_WORKGROUP } = process.env;
const revision = createHash('sha256').update(MODEL_CONTENT).digest('hex');
if (revision !== MODEL_REVISION) throw new Error('Model digest mismatch');

const app = express();
app.use(express.json());
app.use((_req, res, next) => {
  res.set('X-Cube-Model-Revision', revision);
  next();
});

const cube = new CubeCore({
  devServer: false,
  // Cube requires a string here. The loopback Load API uses checkAuth, below.
  apiSecret: 'unused-non-secret-t1-placeholder',
  checkAuth: (req) => {
    if (req.socket.remoteAddress !== '127.0.0.1') throw new Error('Loopback required');
    req.securityContext = { plant: 'EAST' };
  },
  repositoryFactory: () => ({
    dataSchemaFiles: async () => [{ fileName: 'inventory.yml', content: MODEL_CONTENT }],
  }),
  driverFactory: () => ({ type: 'athena', region: AWS_REGION, workGroup: T1_WORKGROUP }),
  telemetry: false,
  scheduledRefreshTimer: false,
  queryRewrite: (query, { securityContext }) => {
    if (securityContext?.plant !== 'EAST') throw new Error('Query scope required');
    query.filters ??= [];
    query.filters.push({ member: 'inventory.plant', operator: 'equals', values: [securityContext.plant] });
    return query;
  },
});

cube.initApp(app).then(() => {
  app.get('/ready', (_req, res) => res.json({ revision }));
  app.listen(Number(MODEL_PORT), '127.0.0.1');
}).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
