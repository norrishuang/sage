// Cross references of standard questions that JSON Schema cannot express. Works on a shape-valid model.
export function evaluationErrors(model) {
  const errors = [];
  for (const evaluation of model.evaluations ?? []) {
    const { id, expected, compare, tolerance } = evaluation;
    if (evaluation.scopeValues && !model.scopes?.length) errors.push(`evaluation ${id} names scope values but the model has no scopes`);
    if (evaluation.required && !expected) errors.push(`evaluation ${id} is required but has no expected result`);
    if (!expected) {
      if (compare || tolerance) errors.push(`evaluation ${id} compares without an expected result`);
      continue;
    }
    if (expected.kind === 'refusal') {
      if (compare || tolerance) errors.push(`evaluation ${id} compares a refusal`);
      continue;
    }
    if (compare === 'tolerance' && !tolerance) errors.push(`evaluation ${id} requires tolerance`);
    if (compare === 'exact' && tolerance) errors.push(`evaluation ${id} has a tolerance but compares exactly`);
    if (expected.kind === 'value' && compare === 'unordered') errors.push(`evaluation ${id} compares one value as unordered rows`);
    if (expected.kind === 'rows') {
      const names = expected.columns.map(name => name.toLowerCase());
      if (new Set(names).size !== names.length) errors.push(`evaluation ${id} repeats a column`);
      if (expected.rows.some(row => row.length !== names.length)) errors.push(`evaluation ${id} has rows that do not match its columns`);
    }
  }
  return errors;
}
