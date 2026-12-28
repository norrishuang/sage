// Decides whether agent-written SQL may run. The lexical check is a cheap pre-filter; the engine-resolved
// input tables and column constraints from EXPLAIN (TYPE IO) are the authority. Anything unproven is rejected.
import { SageError, fail } from '../errors.mjs';

const maxLength = 20_000;
const catalogName = 'awsdatacatalog';
const forbiddenKeyword = new RegExp('(?<![\\w$])(?:' + ['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'CREATE', 'DROP', 'ALTER', 'UNLOAD',
  'CALL', 'GRANT', 'REVOKE', 'MSCK', 'VACUUM', 'OPTIMIZE', 'PREPARE', 'EXECUTE', 'DEALLOCATE', 'SET', 'RESET', 'USE', 'SHOW',
  'DESCRIBE', 'EXPLAIN'].join('|') + ')(?![\\w$])', 'i');

const failWith = (code, fields) => { throw Object.assign(new SageError(code), fields); };
const reject = (reason, fields) => failWith('SQL_REJECTED', { reason, ...fields });

export function lexicalCheck(sql) {
  if (typeof sql !== 'string') reject('not_select');
  if (sql.length > maxLength) reject('too_long');
  const text = sql.trim();
  // One left-to-right pass, so quotes inside comments and comment markers inside quotes are read as the engine reads them.
  const code = text.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|--|\/\*|['"`]/g, token => {
    if (token === '--' || token === '/*') reject('comment');
    if (token === '`') reject('backquoted_identifier');
    if (token.length === 1) reject('unterminated_quote');
    return token[0] === "'" ? " '' " : ' "" ';
  });
  const statement = code.trimEnd().replace(/;$/, '');
  if (statement.includes(';')) reject('multiple_statements');
  if (!/^(?:with|[(\s]*select)(?![\w$])/i.test(statement)) reject('not_select');
  const keyword = forbiddenKeyword.exec(statement)?.[0].toUpperCase();
  if (keyword) reject('forbidden_keyword', { keyword });
  // Table functions can reach data, such as connector pass-through queries, that the IO plan does not list as a table.
  if (/(?<![\w$])table\s*\(/i.test(statement)) reject('table_function');
  return text.endsWith(';') ? text.slice(0, -1).trimEnd() : text;
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalidPlan = () => fail('SQL_PLAN_INVALID');
const object = value => isObject(value) ? value : invalidPlan();
const array = value => Array.isArray(value) ? value : invalidPlan();
const bool = value => typeof value === 'boolean' ? value : invalidPlan();
const name = value => typeof value === 'string' && value ? value.toLowerCase() : invalidPlan();

function estimateNumber(value) {
  if (value === undefined || value === null || ['NaN', 'Infinity', '-Infinity'].includes(value)) return null;
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  return Number.isFinite(number) ? number : invalidPlan();
}

// Returns the value of a single-value range, or null for any other range.
function exactValue(range) {
  const { low, high } = object(range);
  return isObject(low) && isObject(high) && low.bound === 'EXACTLY' && high.bound === 'EXACTLY'
    && ['string', 'number', 'boolean'].includes(typeof low.value) && low.value === high.value ? String(low.value) : null;
}

function parseTable(info) {
  const { table, constraint } = object(info);
  const { catalog, schemaTable } = object(table);
  const { schema, table: tableName } = object(schemaTable);
  const none = bool(object(constraint).none);
  const columns = none ? constraint.columnConstraints ?? [] : constraint.columnConstraints;
  const constraints = array(columns).map(column => {
    const { nullsAllowed, ranges } = object(object(column).domain);
    const values = array(ranges).map(exactValue);
    return [name(column.columnName), {
      values: values.includes(null) ? null : [...new Set(values)],
      nullsAllowed: bool(nullsAllowed),
      none: none || (!values.length && !nullsAllowed)
    }];
  });
  if (new Set(constraints.map(([column]) => column)).size !== constraints.length) invalidPlan();
  // An always-false scan can omit its column constraints, so the table keeps the flag too.
  return { catalog: name(catalog), schema: name(schema), table: name(tableName), none, constraints: Object.fromEntries(constraints) };
}

export function parseIoPlan(text) {
  let plan;
  try { plan = JSON.parse(text); } catch { invalidPlan(); }
  // A plan that writes a table is never read-only.
  if (object(plan).outputTable != null) invalidPlan();
  const { outputRowCount, outputSizeInBytes } = object(plan.estimate ?? {});
  return {
    tables: array(plan.inputTableColumnInfos).map(parseTable),
    estimate: { outputRowCount: estimateNumber(outputRowCount), outputSizeInBytes: estimateNumber(outputSizeInBytes) }
  };
}

export function checkPlan(plan, { allowedTables, grants = {} }) {
  const inputs = plan.tables.map(input => ({ ...input, key: input.schema + '.' + input.table }));
  const forbidden = inputs.filter(({ catalog, key }) => catalog !== catalogName || !allowedTables.has(key));
  if (forbidden.length) {
    failWith('SQL_TABLE_FORBIDDEN', { tables: [...new Set(forbidden.map(({ catalog, key }) =>
      catalog === catalogName ? key : catalog + '.' + key))] });
  }
  const scopes = {};
  // The plan lists each distinct scan, so a table joined to itself must be restricted on every side.
  for (const { key, none, constraints } of inputs) {
    for (const [scopeId, scopeColumn] of Object.entries(allowedTables.get(key).rowScopes ?? {})) {
      const column = scopeColumn.toLowerCase();
      const grant = Object.hasOwn(grants, scopeId) ? grants[scopeId] : [];
      const constraint = Object.hasOwn(constraints, column) ? constraints[column] : undefined;
      // Rows without a scope value belong to no grant, so a domain that admits NULL is not restricted.
      const values = none || constraint?.none ? []
        : constraint?.values?.length && !constraint.nullsAllowed ? constraint.values : null;
      const allowed = Array.isArray(grant) ? grant : [];
      if (grant !== '*' && !values?.every(value => allowed.includes(value))) {
        failWith('SQL_SCOPE_REQUIRED', { table: key, column, allowed: [...allowed] });
      }
      const seen = scopes[key]?.[scopeId] ?? [];
      (scopes[key] ??= {})[scopeId] = values === null || seen === '*' ? '*' : [...new Set([...seen, ...values])];
    }
  }
  return { tables: [...new Set(inputs.map(({ key }) => key))], scopes };
}
