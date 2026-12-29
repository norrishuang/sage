// Cross references of business rules that JSON Schema cannot express. Works on a shape-valid model.
const sqlStart = /^\s*(?:select|with)\b/i;
const tableReference = /\b(?:from|join)\s+("?)([a-z_][a-z0-9_]*)\1\s*\.\s*("?)([a-z_][a-z0-9_]*)\3/gi;

// The parameters each kind takes and requires, and how many columns it checks.
const kinds = {
  not_null: { params: [], columns: [1, 8] },
  unique: { params: [], columns: [1, 8] },
  accepted_values: { params: ['values'], required: ['values'], columns: [1, 1] },
  range: { params: ['min', 'max'], columns: [1, 1] },
  reference: { params: ['reference'], required: ['reference'], columns: [1, 8] },
  custom_sql: { params: ['sql'], required: ['sql'], columns: [0, 8] }
};

export function ruleErrors(model) {
  const errors = [];
  const sources = new Map(model.sources.map(source => [source.id, source]));
  const columnsOf = id => new Set(sources.get(id)?.columns.map(column => column.name) ?? []);
  const tables = new Set(model.sources.map(source => (source.database + '.' + source.table).toLowerCase()));
  const documents = new Map((model.documents ?? []).map(document => [document.id, document]));
  const requireColumns = (rule, sourceId, columns) => {
    if (!sources.has(sourceId)) return errors.push(`rule ${rule.id} references unknown source ${sourceId}`);
    const available = columnsOf(sourceId);
    for (const column of columns) if (!available.has(column)) errors.push(`rule ${rule.id} references missing column ${sourceId}.${column}`);
  };

  for (const rule of model.rules ?? []) {
    const kind = kinds[rule.kind];
    const params = rule.params ?? {};
    const columns = rule.columns ?? [];
    for (const name of Object.keys(params)) if (!kind.params.includes(name)) errors.push(`rule ${rule.id} of kind ${rule.kind} does not take ${name}`);
    for (const name of kind.required ?? []) if (params[name] === undefined) errors.push(`rule ${rule.id} requires ${name}`);
    if (columns.length < kind.columns[0] || columns.length > kind.columns[1]) {
      const [min, max] = kind.columns;
      errors.push(`rule ${rule.id} of kind ${rule.kind} must check ${min === max ? min : min + ' to ' + max} columns`);
    }
    if (rule.source === undefined) {
      if (rule.kind !== 'custom_sql') errors.push(`rule ${rule.id} requires source`);
    } else if (rule.kind !== 'custom_sql') requireColumns(rule, rule.source, columns);
    else if (!sources.has(rule.source)) errors.push(`rule ${rule.id} references unknown source ${rule.source}`);

    if (rule.kind === 'accepted_values' && params.values && new Set(params.values.map(value => typeof value)).size > 1) {
      errors.push(`rule ${rule.id} mixes value types`);
    }
    if (rule.kind === 'range') {
      if (params.min === undefined && params.max === undefined) errors.push(`rule ${rule.id} requires min or max`);
      if (params.min > params.max) errors.push(`rule ${rule.id} has min above max`);
    }
    if (rule.kind === 'reference' && params.reference) {
      if (params.reference.columns.length !== columns.length) errors.push(`rule ${rule.id} matches ${columns.length} columns to ${params.reference.columns.length}`);
      requireColumns(rule, params.reference.source, params.reference.columns);
    }
    if (rule.kind === 'custom_sql' && params.sql) {
      if (!sqlStart.test(params.sql) || /;\s*\S/.test(params.sql)) errors.push(`rule ${rule.id} must be one SELECT statement`);
      for (const match of params.sql.matchAll(tableReference)) {
        const table = (match[2] + '.' + match[4]).toLowerCase();
        if (!tables.has(table)) errors.push(`rule ${rule.id} reads table ${table} outside the model`);
      }
    }
    for (const { document, section } of rule.documents ?? []) {
      const found = documents.get(document);
      if (!found) errors.push(`rule ${rule.id} references unknown document ${document}`);
      else if (section !== undefined && !found.sections?.some(item => item.id === section)) {
        errors.push(`rule ${rule.id} references unknown section ${document}#${section}`);
      }
    }
  }
  return errors;
}

// Whether a rule still fits the tables and columns of the model, for dropDangling.
export function ruleFits(rule, has) {
  const reference = rule.params?.reference;
  return (rule.source === undefined ? rule.kind === 'custom_sql'
    : has(rule.source, rule.kind === 'custom_sql' ? [] : rule.columns ?? []))
    && (!reference || has(reference.source, reference.columns));
}
