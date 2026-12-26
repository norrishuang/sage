process.env.CUBEJS_DEV_MODE = 'true';
process.env.CUBEJS_DB_TYPE = 'athena';

const express = require('express');
const CubeCore = require('@cubejs-backend/server-core');
const app = express();
app.use(express.json());
const cube = new CubeCore(require('./cube.js'));
cube.initApp(app).then(() => {
  const host = process.env.SAGE_CUBE_BIND_HOST || '127.0.0.1';
  app.listen(14000, host, () => console.log('Cube Playground listening on port 14000'));
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
