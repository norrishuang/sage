import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareAnswer, sameCell } from './evaluation-compare.mjs';

const answered = (columns, rows, extra = {}) => ({ status: 'answered', errorCode: null, truncated: false,
  columns: columns.map(column => Array.isArray(column) ? { name: column[0], type: column[1] } : { name: column, type: 'varchar' }), rows, ...extra });
const refused = errorCode => ({ status: 'failed', errorCode, columns: [], rows: [], truncated: false });
const value = (expected, extra) => ({ expected: { kind: 'value', ...expected }, ...extra });
const rows = (columns, data, extra) => ({ expected: { kind: 'rows', columns, rows: data }, ...extra });

test('cells compare numbers by value, decimal strings beyond double precision by digits, and other values exactly', () => {
  assert.equal(sameCell(12.5, '12.50'), true);
  assert.equal(sameCell('12.50', '12.5', { numeric: true }), true);
  assert.equal(sameCell('-0.0', '0', { numeric: true }), true);
  assert.equal(sameCell('12345678901234567890.1', '12345678901234567890.10', { numeric: true }), true);
  assert.equal(sameCell('12345678901234567891', '12345678901234567890', { numeric: true }), false);
  // Leading zeros of a code are not a number unless the column is numeric.
  assert.equal(sameCell('00123', '123'), false);
  assert.equal(sameCell('00123', '123', { numeric: true }), true);
  assert.equal(sameCell('EAST', 'east'), false);
  assert.equal(sameCell(true, 'true'), true);
  assert.equal(sameCell(null, null), true);
  assert.equal(sameCell(null, 0), false);
  assert.equal(sameCell(0, undefined), false);
  assert.equal(sameCell(100, 100.4, { tolerance: { abs: 0.5 } }), true);
  assert.equal(sameCell(100, 101, { tolerance: { abs: 0.5 } }), false);
  assert.equal(sameCell(100, 100.9, { tolerance: { rel: 0.01 } }), true);
  assert.equal(sameCell(100, 102, { tolerance: { rel: 0.01, abs: 1 } }), false);
  assert.equal(sameCell(1, 'x', { numeric: true }), false);
});

test('exact compares one value, finds its column by name in any case, and treats no records as null', () => {
  const columns = [['plant_id', 'varchar'], ['Shortage_Units', 'bigint']];
  assert.deepEqual(compareAnswer(value({ column: 'shortage_units', value: 120 }), answered(columns, [{ plant_id: 'EAST', Shortage_Units: 120 }])),
    { outcome: 'passed' });
  assert.deepEqual(compareAnswer(value({ column: 'shortage_units', value: 120 }), answered(columns, [{ plant_id: 'EAST', Shortage_Units: 121 }])),
    { outcome: 'failed', reason: 'VALUE_MISMATCH', mismatch: { row: 0, column: 'Shortage_Units', expected: 120, actual: 121 } });
  assert.deepEqual(compareAnswer(value({ value: 120 }), answered(columns, [{ plant_id: 'EAST', Shortage_Units: 120 }])),
    { outcome: 'failed', reason: 'SHAPE', actualColumns: 2 });
  assert.deepEqual(compareAnswer(value({ value: '120.0' }), answered([['units', 'decimal(10,1)']], [{ units: '120' }])), { outcome: 'passed' });
  assert.deepEqual(compareAnswer(value({ column: 'missing', value: 1 }), answered(columns, [{}])),
    { outcome: 'failed', reason: 'MISSING_COLUMN', column: 'missing' });
  assert.deepEqual(compareAnswer(value({ column: 'a', value: 1 }), answered(['a', 'A'], [{ a: 1, A: 1 }])),
    { outcome: 'failed', reason: 'AMBIGUOUS_COLUMN', column: 'a' });
  assert.deepEqual(compareAnswer(value({ value: null }), { ...answered([], []), status: 'no_records' }), { outcome: 'passed' });
  assert.deepEqual(compareAnswer(value({ value: 3 }), { ...answered([], []), status: 'no_records' }),
    { outcome: 'failed', reason: 'ROW_COUNT', expectedRows: 1, actualRows: 0 });
  assert.deepEqual(compareAnswer(value({ value: 3 }), answered(['n'], [{ n: 3 }, { n: 3 }])),
    { outcome: 'failed', reason: 'ROW_COUNT', expectedRows: 1, actualRows: 2 });
});

test('tolerance accepts numbers within the absolute or relative bound and keeps the row order', () => {
  const evaluation = rows(['plant', 'rate'], [['EAST', 0.25], ['SOUTH', 0.5]], { compare: 'tolerance', tolerance: { abs: 0.001 } });
  const result = data => answered([['plant', 'varchar'], ['rate', 'double']], data.map(([plant, rate]) => ({ plant, rate })));
  assert.deepEqual(compareAnswer(evaluation, result([['EAST', 0.2504], ['SOUTH', 0.4999]])), { outcome: 'passed' });
  assert.equal(compareAnswer(evaluation, result([['EAST', 0.252], ['SOUTH', 0.5]])).reason, 'VALUE_MISMATCH');
  assert.deepEqual(compareAnswer(evaluation, result([['SOUTH', 0.5], ['EAST', 0.25]])).mismatch,
    { row: 0, column: 'plant', expected: 'EAST', actual: 'SOUTH' });
  assert.deepEqual(compareAnswer(value({ value: 1000 }, { compare: 'tolerance', tolerance: { rel: 0.01 } }), answered([['v', 'double']], [{ v: 1009 }])),
    { outcome: 'passed' });
  // Exact ignores no digit.
  assert.equal(compareAnswer(rows(['rate'], [[0.25]], { compare: 'exact' }), answered([['rate', 'double']], [{ rate: 0.2500001 }])).outcome, 'failed');
});

test('unordered matches rows in any order, uses every result row once and ignores extra columns', () => {
  const evaluation = rows(['COMPONENT_ID', 'units'], [['C-1', 5], ['C-2', 5], ['C-1', 5]]);
  const result = data => answered([['plant_id', 'varchar'], ['component_id', 'varchar'], ['units', 'bigint']],
    data.map(([component_id, units]) => ({ plant_id: 'EAST', component_id, units })));
  assert.deepEqual(compareAnswer(evaluation, result([['C-2', 5], ['C-1', 5], ['C-1', '5']])), { outcome: 'passed' });
  assert.deepEqual(compareAnswer(evaluation, result([['C-2', 5], ['C-2', 5], ['C-1', 5]])),
    { outcome: 'failed', reason: 'ROWS_UNMATCHED', unmatched: 1, row: 2 });
  assert.deepEqual(compareAnswer(evaluation, result([['C-2', 5]])), { outcome: 'failed', reason: 'ROW_COUNT', expectedRows: 3, actualRows: 1 });
  assert.deepEqual(compareAnswer(rows(['units'], [[10], [20]], { compare: 'unordered', tolerance: { abs: 1 } }),
    answered([['units', 'double']], [{ units: 20.5 }, { units: 9.5 }])), { outcome: 'passed' });
  // A greedy match would pair 1.5 with the first row and leave 1.9 without one.
  assert.deepEqual(compareAnswer(rows(['v'], [[1], [2]], { compare: 'unordered', tolerance: { abs: 0.6 } }),
    answered([['v', 'double']], [{ v: 1.5 }, { v: 1.9 }])), { outcome: 'passed' });
  assert.deepEqual(compareAnswer(rows(['v'], []), { ...answered([], []), status: 'no_records' }), { outcome: 'passed' });
  assert.equal(compareAnswer(rows(['units'], [[1]]), answered(['units'], [{ units: 1 }], { truncated: true })).reason, 'TRUNCATED');
});

test('an expected refusal passes on a refusal with its error code; an unexpected one fails or, for access, is unchecked', () => {
  const refusal = errorCode => ({ expected: { kind: 'refusal', ...(errorCode ? { errorCode } : {}) } });
  assert.deepEqual(compareAnswer(refusal('SQL_REJECTED'), refused('SQL_REJECTED')), { outcome: 'passed' });
  assert.deepEqual(compareAnswer(refusal(), refused('NO_QUERY')), { outcome: 'passed' });
  assert.deepEqual(compareAnswer(refusal('SQL_REJECTED'), refused('NO_QUERY')), { outcome: 'failed', reason: 'WRONG_REFUSAL', errorCode: 'NO_QUERY' });
  assert.deepEqual(compareAnswer(refusal('FORBIDDEN'), answered(['a'], [{ a: 1 }])), { outcome: 'failed', reason: 'NOT_REFUSED' });
  assert.deepEqual(compareAnswer(refusal('FORBIDDEN'), refused('FORBIDDEN')), { outcome: 'passed' });
  assert.deepEqual(compareAnswer(value({ value: 1 }), refused('NO_QUERY')), { outcome: 'failed', reason: 'REFUSED', errorCode: 'NO_QUERY' });
  assert.deepEqual(compareAnswer(value({ value: 1 }), refused('FORBIDDEN')), { outcome: 'error', errorCode: 'FORBIDDEN' });
  assert.deepEqual(compareAnswer(value({ value: 1 }), refused('RATE_LIMITED')), { outcome: 'error', errorCode: 'RATE_LIMITED' });
});
