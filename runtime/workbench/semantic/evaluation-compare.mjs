// Compares the structured result of one answer with the expected result of a standard question. Deterministic only:
// rows and values decide, never a model and never the answer text.
//
// Columns are matched by name, case-insensitively; result columns the expectation does not name are ignored. Cells
// compare as numbers when the result column has a numeric Athena type or either side is a JSON number, so the decimal
// string "12.50" that Athena returns beyond double precision equals 12.5. Other cells compare exactly as strings,
// booleans or null.
const numericType = /^(?:tinyint|smallint|int|integer|bigint|real|float|double|decimal)\b/;
const numericText = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
// Refusals about the person who runs the check, not about the model. They leave the question unchecked.
export const accessCodes = ['ACCESS_AMBIGUOUS', 'ACCESS_UNAVAILABLE', 'FORBIDDEN', 'RATE_LIMITED'];

function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  return typeof value === 'string' && numericText.test(value.trim()) ? Number(value.trim()) : null;
}

// The digits of a plain decimal without sign of zero, leading or trailing zeros. Exact beyond double precision.
function decimalKey(text) {
  const [, sign, whole, fraction = ''] = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text.trim()) ?? [];
  if (whole === undefined) return null;
  const digits = (whole.replace(/^0+/, '') || '0') + (fraction.replace(/0+$/, '') ? '.' + fraction.replace(/0+$/, '') : '');
  return (sign === '-' && digits !== '0' ? '-' : '') + digits;
}

export function sameCell(expected, actual, { numeric = false, tolerance } = {}) {
  if (expected === null || expected === undefined || actual === null || actual === undefined) {
    return (expected ?? null) === (actual ?? null);
  }
  if (numeric || typeof expected === 'number' || typeof actual === 'number') {
    const [want, got] = [toNumber(expected), toNumber(actual)];
    if (want !== null && got !== null) {
      if (tolerance) {
        const difference = Math.abs(got - want);
        return difference <= (tolerance.abs ?? 0) || difference <= (tolerance.rel ?? 0) * Math.abs(want);
      }
      if (typeof expected === 'string' && typeof actual === 'string' && !/e/i.test(expected + actual)) {
        return decimalKey(expected) === decimalKey(actual);
      }
      return want === got;
    }
  }
  if (typeof expected === 'boolean' || typeof actual === 'boolean') return String(expected) === String(actual);
  return expected === actual;
}

const columnsOf = observed => (Array.isArray(observed.columns) ? observed.columns : [])
  .map(column => typeof column === 'string' ? { name: column, type: 'varchar' } : column)
  .filter(column => typeof column?.name === 'string');

function locate(columns, name) {
  const found = columns.filter(column => column.name.toLowerCase() === name.toLowerCase());
  return found.length > 1 ? { reason: 'AMBIGUOUS_COLUMN', column: name } : found[0] ?? { reason: 'MISSING_COLUMN', column: name };
}

// The expected rows that no result row matches, each result row used once (bipartite matching, at most 50 x 50).
function unmatchedRows(expected, actual, same) {
  const owner = new Array(actual.length).fill(-1);
  const edges = expected.map(row => actual.flatMap((other, index) => row.every((cell, column) => same(cell, other[column], column)) ? [index] : []));
  const assign = (row, seen) => edges[row].some(index => {
    if (seen.has(index)) return false;
    seen.add(index);
    if (owner[index] >= 0 && !assign(owner[index], seen)) return false;
    owner[index] = row;
    return true;
  });
  return expected.flatMap((_, row) => assign(row, new Set()) ? [] : [row]);
}

const failed = (reason, fields = {}) => ({ outcome: 'failed', reason, ...fields });

// observed: { status: answered | no_records | failed, errorCode, columns, rows, truncated }.
// Returns { outcome: passed | failed | error, reason?, ...details }. details.mismatch.actual holds result data.
export function compareAnswer({ expected, compare, tolerance }, observed) {
  const refused = observed.status === 'failed';
  const errorCode = observed.errorCode ?? null;
  if (expected.kind === 'refusal') {
    if (!refused) return failed('NOT_REFUSED');
    return !expected.errorCode || expected.errorCode === errorCode ? { outcome: 'passed' } : failed('WRONG_REFUSAL', { errorCode });
  }
  if (refused) return accessCodes.includes(errorCode) ? { outcome: 'error', errorCode } : failed('REFUSED', { errorCode });
  if (observed.truncated) return failed('TRUNCATED');
  const columns = columnsOf(observed);
  const rows = Array.isArray(observed.rows) ? observed.rows : [];
  const mode = compare ?? (expected.kind === 'value' ? 'exact' : 'unordered');
  const options = column => ({ numeric: numericType.test(String(column.type ?? '').toLowerCase()),
    tolerance: mode === 'exact' ? undefined : tolerance });

  if (expected.kind === 'value') {
    // An aggregate over no rows comes back as no records.
    if (!rows.length) return expected.value === null ? { outcome: 'passed' } : failed('ROW_COUNT', { expectedRows: 1, actualRows: 0 });
    if (rows.length > 1) return failed('ROW_COUNT', { expectedRows: 1, actualRows: rows.length });
    const column = expected.column ? locate(columns, expected.column)
      : columns.length === 1 ? columns[0] : { reason: 'SHAPE', columns: columns.length };
    if (column.reason) return failed(column.reason, column.column ? { column: column.column } : { actualColumns: column.columns });
    const actual = rows[0][column.name] ?? null;
    return sameCell(expected.value, actual, options(column)) ? { outcome: 'passed' }
      : failed('VALUE_MISMATCH', { mismatch: { row: 0, column: column.name, expected: expected.value, actual } });
  }

  if (!expected.rows.length && !rows.length) return { outcome: 'passed' };
  const located = expected.columns.map(name => locate(columns, name));
  const missing = located.find(column => column.reason);
  if (missing) return failed(missing.reason, { column: missing.column });
  if (rows.length !== expected.rows.length) return failed('ROW_COUNT', { expectedRows: expected.rows.length, actualRows: rows.length });
  const actualRows = rows.map(row => located.map(column => row[column.name] ?? null));
  const same = (want, got, index) => sameCell(want, got, options(located[index]));
  if (mode === 'unordered') {
    const unmatched = unmatchedRows(expected.rows, actualRows, same);
    return unmatched.length ? failed('ROWS_UNMATCHED', { unmatched: unmatched.length, row: unmatched[0] }) : { outcome: 'passed' };
  }
  for (const [index, row] of expected.rows.entries()) {
    const column = row.findIndex((cell, position) => !same(cell, actualRows[index][position], position));
    if (column >= 0) {
      return failed('VALUE_MISMATCH', { mismatch: { row: index, column: located[column].name, expected: row[column],
        actual: actualRows[index][column] } });
    }
  }
  return { outcome: 'passed' };
}
