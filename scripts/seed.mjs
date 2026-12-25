import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';

const profile = process.env.AWS_PROFILE ?? 'cn';
const region = process.env.AWS_REGION ?? 'cn-northwest-1';
if (!['cn-northwest-1', 'cn-north-1'].includes(region)) throw new Error('Select an AWS China region.');
function aws(...args) {
  const output = execFileSync('aws', [...args, '--profile', profile, '--region', region, '--output', 'json'],
    { encoding: 'utf8', timeout: 45_000 }).trim();
  return output ? JSON.parse(output) : undefined;
}
const outputs = aws('cloudformation', 'describe-stacks', '--stack-name', 'SageData').Stacks[0].Outputs;
const values = Object.fromEntries(outputs.map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]));
const input = name => readFileSync(new URL('../fixtures/athena/' + name, import.meta.url), 'utf8');

async function query(sql) {
  const { QueryExecutionId } = aws('athena', 'start-query-execution',
    '--work-group', values.SeedWorkgroupName, '--query-execution-context',
    'Catalog=AwsDataCatalog,Database=' + values.DatabaseName, '--query-string', sql);
  console.log('Athena query', QueryExecutionId);
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const { Status } = aws('athena', 'get-query-execution', '--query-execution-id', QueryExecutionId).QueryExecution;
    if (Status.State === 'SUCCEEDED') return QueryExecutionId;
    if (Status.State === 'FAILED' || Status.State === 'CANCELLED') throw new Error(Status.StateChangeReason ?? Status.State);
    await setTimeout(1600);
  }
  aws('athena', 'stop-query-execution', '--query-execution-id', QueryExecutionId);
  throw new Error('Athena query exceeded 180 seconds.');
}
const names = new Set(aws('glue', 'get-tables', '--database-name', values.DatabaseName).TableList.map(x => x.Name));
for (const sql of input('create-tables.sql').split(/;\s*/).filter(x => x.trim())) {
  const table = /^CREATE TABLE (\w+)/.exec(sql.trim())?.[1];
  if (!table) throw new Error('Could not identify fixture table.');
  if (names.has(table)) continue;
  await query(sql.replace("format = 'PARQUET'", `format = 'PARQUET', external_location = 's3://${values.DataBucket}/data/${table}/${randomUUID()}/'`));
}
const run = await query(input('baseline.sql'));
const rows = aws('athena', 'get-query-results', '--query-execution-id', run)
  .ResultSet.Rows.slice(1).map(row => row.Data.map(cell => cell.VarCharValue));
const expected = ['成品甲', '成品乙'];
if (rows.length !== expected.length || rows.some((row, index) =>
  row[1] !== '80' || row[2] !== '120' || row[3] !== '40' || row[4] !== expected[index] ||
  row[5] !== '供应商甲' || row[6] !== 'V1' || Number(row[7]) !== 350)) {
  throw new Error('Athena baseline differs from the published fixture.');
}
console.log(JSON.stringify(rows, null, 2));
