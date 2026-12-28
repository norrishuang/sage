import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createQualificationSampler } from './sample.mjs';

const date = '2026-06-01';
const domainId = 'replenishment';
const plant = 'EAST';
const database = 'sage_t6_replenishment';
const table = 'supplier_qualification';
const source = { id: 'qualification-east', plant, database, table, sourceRevision: 2, scan: { readable: true } };
const snapshotAt = '2026-06-15T01:00:00.000Z';
const sampleId = 'snapshot-1';
const env = {
  SAGE_T6_WORKGROUP: 'test-qualification',
  SAGE_T6_SAMPLE_BINDINGS_JSON: JSON.stringify([
    { domainId, plant, database, table, snapshotId: sampleId, snapshotAt },
    { domainId, plant, database, table, snapshotId: 'snapshot-2', snapshotAt }
  ])
};
const columns = { qualification_id: 'string', plant_id: 'string', snapshot_id: 'string',
  valid_from: 'date', valid_to: 'date' };
const resultColumns = { qualification_id: 'varchar', valid_from: 'date', valid_to: 'date' };
const athenaRow = values => ({ Data: values.map(value => value === null ? {} : { VarCharValue: value }) });

function mockAws() {
  const aws = { starts: [], rows: [['QF-001', date, null]], columns, reuse: false };
  const glue = {
    async send(command) {
      assert.deepEqual(command.input, { DatabaseName: database, Name: table });
      return { Table: { TableType: 'EXTERNAL_TABLE',
        StorageDescriptor: { Columns: Object.entries(aws.columns).map(([Name, Type]) => ({ Name, Type })) } } };
    }
  };
  const athena = {
    async send(command) {
      switch (command.constructor.name) {
        case 'StartQueryExecutionCommand':
          aws.starts.push(command.input);
          return { QueryExecutionId: 'query-' + aws.starts.length };
        case 'GetQueryExecutionCommand':
          return { QueryExecution: { Status: { State: 'SUCCEEDED' },
            Statistics: { DataScannedInBytes: 100, ResultReuseInformation: { ReusedPreviousResult: aws.reuse } } } };
        case 'GetQueryResultsCommand':
          assert.equal(command.input.MaxResults, 102);
          return { ResultSet: {
            ResultSetMetadata: { ColumnInfo: Object.entries(resultColumns).map(([Name, Type]) => ({ Name, Type })) },
            Rows: [athenaRow(Object.keys(resultColumns)), ...aws.rows.map(athenaRow)]
          } };
        default:
          throw new Error('Unexpected Athena command');
      }
    }
  };
  return { aws, sampler: createQualificationSampler({ env, glue, athena }) };
}

test('reads only bound dates and rows with fresh Athena results and hashes values and nulls', async () => {
  const { sampler, aws } = mockAws();
  const input = { domainId, plant, source, sampleId };
  const audit = [];
  const first = await sampler(input, event => audit.push(event));
  assert.deepEqual(first.rows, [{ id: 'QF-001', validFrom: date, validTo: null }]);
  assert.equal(first.evidence.snapshotAt, snapshotAt);
  assert.equal(first.evidence.sourceRevision, source.sourceRevision);
  assert.equal(first.evidence.sampleCount, 1);
  assert.deepEqual(audit, [{ queryExecutionId: 'query-1', state: 'SUCCEEDED',
    reusedPreviousResult: false, dataScannedInBytes: 100 }]);
  assert.equal(first.evidence.sampleSha256, (await sampler(input)).evidence.sampleSha256);
  aws.rows = [['QF-001', date, date]];
  assert.notEqual(first.evidence.sampleSha256, (await sampler(input)).evidence.sampleSha256);
  await sampler({ ...input, sampleId: 'snapshot-2' });

  const firstSql = 'SELECT "qualification_id", "valid_from", "valid_to" FROM "sage_t6_replenishment".'
    + '"supplier_qualification" WHERE "plant_id" = \'EAST\' AND "snapshot_id" = \'snapshot-1\' '
    + 'ORDER BY "qualification_id" LIMIT 101';
  assert.equal(aws.starts[0].QueryString, firstSql);
  assert.equal(aws.starts.at(-1).QueryString, firstSql.replace('snapshot-1', 'snapshot-2'));
  for (const start of aws.starts) {
    assert.equal(start.WorkGroup, 'test-qualification');
    assert.deepEqual(start.ResultReuseConfiguration, { ResultReuseByAgeConfiguration: { Enabled: false } });
  }
  assert.equal(new Set(aws.starts.map(start => start.ClientRequestToken)).size, 4);
});

test('fails closed for unauthorized configuration, bad catalog, reuse, null keys, duplicate keys, and empty or oversized snapshots', async () => {
  const { sampler, aws } = mockAws();
  const input = { domainId, plant, source, sampleId };
  await assert.rejects(sampler({ ...input, sampleId: 'another' }), { code: 'T6_UNAVAILABLE' });
  await assert.rejects(sampler({ ...input, source: { ...source, scan: { readable: false } } }),
    { code: 'T6_SOURCE_UNREADABLE' });
  aws.columns = { ...columns, valid_to: 'string' };
  await assert.rejects(sampler(input), { code: 'T6_SAMPLE_STRUCTURE' });
  assert.equal(aws.starts.length, 0);
  aws.columns = columns;

  aws.reuse = true;
  await assert.rejects(sampler(input), { code: 'T6_SAMPLE_FAILED' });
  aws.reuse = false;
  for (const [rows, code] of [
    [[], 'T6_SAMPLE_EMPTY'],
    [Array.from({ length: 101 }, (_, i) => ['record-' + i, date, date]), 'T6_SAMPLE_LIMIT'],
    [[[null, date, date]], 'T6_SAMPLE_STRUCTURE'],
    [[['QF-001', date, date], ['QF-001', null, date]], 'T6_SAMPLE_STRUCTURE'],
    [[['QF-001', date, '2026-02-30']], 'T6_SAMPLE_STRUCTURE']
  ]) {
    aws.rows = rows;
    await assert.rejects(sampler(input), { code });
  }
});
