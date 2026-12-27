process.env.CUBEJS_DEV_MODE = 'false';
process.env.CUBEJS_DB_TYPE = 'athena';

const { createHash } = require('node:crypto');
const express = require('express');
const CubeCore = require('@cubejs-backend/server-core');

const { MODEL_CONTENT, MODEL_DIGEST, MODEL_REVISION, MODEL_PORT, AWS_REGION, T7_WORKGROUP } = process.env;
const modelDigest = createHash('sha256').update(MODEL_CONTENT).digest('hex');
if (modelDigest !== MODEL_DIGEST || modelDigest !== MODEL_REVISION) {
  throw new Error('Pinned T7 model digest mismatch');
}

const app = express();
app.use((_req, res, next) => {
  res.set('X-Cube-Model-Revision', MODEL_REVISION);
  res.set('X-Cube-Model-Digest', modelDigest);
  next();
});

const cube = new CubeCore({
  devServer: false,
  // Required by Cube Core. The custom auth handler restricts execution to task loopback.
  apiSecret: 'unused-non-secret-t7-placeholder',
  checkAuth: req => {
    if (req.socket.remoteAddress !== '127.0.0.1') throw new Error('Loopback required');
    req.securityContext = { plant: 'EAST' };
  },
  repositoryFactory: () => ({
    dataSchemaFiles: async () => [{ fileName: 'inventory.yml', content: MODEL_CONTENT }],
  }),
  driverFactory: () => ({
    type: 'athena', region: AWS_REGION, workGroup: T7_WORKGROUP,
    database: 'sage_t7_replenishment', schema: 'sage_t7_replenishment', catalog: 'AwsDataCatalog',
  }),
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
  app.get('/ready', (_req, res) => res.sendStatus(204));
  app.listen(Number(MODEL_PORT), '127.0.0.1');
}).catch(error => {
  console.error(error.message);
  process.exit(1);
});
