#!/usr/bin/env node
// Runs the Workbench scan pipeline locally against a real Glue catalog with the caller's AWS credentials:
// Glue scan -> Athena profiling -> draft model, and optionally LLM induction. Prints a summary and writes the model.
//
//   AWS_PROFILE=cn AWS_REGION=cn-northwest-1 node scripts/semantic-scan.mjs \
//     --domain replenishment --database sage_prodval_replenishment_poc --workgroup sage-tip-scan --out /tmp/model.json
//
// LLM induction runs only with --induce and SAGE_SEMANTIC_MODEL plus DEEPSEEK_API_KEY in the environment
// (resolve the key at runtime, for example with asm-exec; never paste it into a shell history).
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createCatalogScanner } from '../runtime/workbench/scan/catalog.mjs';
import { applyProfile, createProfiler } from '../runtime/workbench/scan/profile.mjs';
import { draftModel, induceModel } from '../runtime/workbench/semantic/induce.mjs';
import { createChatModel } from '../runtime/workbench/semantic/llm.mjs';
import { checkSemanticModel } from '../runtime/workbench/semantic/model.mjs';

const { values } = parseArgs({ options: {
  domain: { type: 'string', default: 'replenishment' },
  database: { type: 'string', multiple: true },
  workgroup: { type: 'string' },
  include: { type: 'string', multiple: true },
  scope: { type: 'string', multiple: true },
  'no-samples': { type: 'boolean', default: false },
  induce: { type: 'boolean', default: false },
  documents: { type: 'string' },
  out: { type: 'string' }
} });
if (!values.database?.length) throw new Error('Pass at least one --database.');

const started = Date.now();
const scanned = await createCatalogScanner().scanDatabases({ databases: values.database, include: values.include });
console.log(`scanned ${scanned.sources.length} tables, skipped ${scanned.skipped.length}, truncated ${scanned.truncated}`);
for (const item of scanned.skipped) console.log('  skipped', item.database + '.' + (item.table ?? '*'), item.reason);

let sources = scanned.sources;
if (values.workgroup) {
  const profiler = createProfiler({ workgroup: values.workgroup });
  sources = [];
  let bytes = 0;
  for (const source of scanned.sources) {
    try {
      const profile = await profiler.profileSource(source, { sampleValues: !values['no-samples'] });
      bytes += profile.bytesScanned ?? 0;
      sources.push(applyProfile(source, profile));
      console.log(`  profiled ${source.table}: ${profile.sampledRows} rows, ${profile.queryExecutionIds.join(', ')}`);
    } catch (error) {
      sources.push(source);
      console.log(`  profile failed ${source.table}: ${error.code ?? error.name}`);
    }
  }
  console.log(`Athena scanned ${bytes} bytes`);
}

// --scope plant:plant_id:工厂
const scopes = (values.scope ?? []).map(entry => {
  const [id, column, label = id] = entry.split(':');
  return { id, column, label };
});
let model = draftModel({ domain: { id: values.domain, name: values.domain }, sources, scopes });
// --documents <model.json> attaches the documents (SOPs) of an existing model, for example the bundled demo model.
if (values.documents) model = { ...model, documents: JSON.parse(readFileSync(values.documents, 'utf8')).documents
  .map(({ concepts, ...document }) => document) };
console.log(`draft: ${model.concepts.length} concepts, ${model.relationships?.length ?? 0} relationships`);

if (values.induce) {
  const { SAGE_SEMANTIC_MODEL: name, SAGE_SEMANTIC_MODEL_BASE_URL: baseUrl, DEEPSEEK_API_KEY: apiKey } = process.env;
  if (!name || !apiKey) throw new Error('Set SAGE_SEMANTIC_MODEL and DEEPSEEK_API_KEY for --induce.');
  const chat = createChatModel({ baseUrl, model: name, apiKey, timeoutMs: 240_000, maxTokens: 8192,
    ...(/^deepseek-/.test(name) && !baseUrl ? { extraBody: { thinking: { type: 'disabled' } } } : {}) });
  const result = await induceModel({ draft: model, chat, documents: model.documents ?? [], shareSampleValues: !values['no-samples'], maxSources: 30 });
  model = result.model;
  console.log('induction', JSON.stringify({ accepted: result.report.accepted, dropped: result.report.dropped,
    repaired: result.report.repaired, warnings: result.report.warnings, usage: result.report.usage }));
}

const errors = checkSemanticModel(model);
console.log(errors.length ? 'INVALID: ' + errors.join('; ') : 'model valid', `(${Math.round((Date.now() - started) / 1000)} s)`);
if (values.out) writeFileSync(values.out, JSON.stringify(model, null, 2) + '\n');
