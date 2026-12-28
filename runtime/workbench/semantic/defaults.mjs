// Production adapters for the semantic model lifecycle, configured from the task environment.
import { createCatalogScanner } from '../scan/catalog.mjs';
import { applyProfile, createProfiler } from '../scan/profile.mjs';
import { graphIri, createGraphStore } from './graph-store.mjs';
import { draftModel, induceModel } from './induce.mjs';
import { createChatModel } from './llm.mjs';
import { modelToTurtle } from './rdf.mjs';

export function semanticDefaults(env) {
  const {
    SAGE_SEMANTIC_CATALOG_ID: catalogId, SAGE_SEMANTIC_WORKGROUP: workgroup, SAGE_SEMANTIC_GRAPH_URL: graphUrl,
    SAGE_SEMANTIC_MODEL: semanticModel, SAGE_CONTEXT_DEEPSEEK_MODEL: contextModel,
    SAGE_SEMANTIC_MODEL_BASE_URL: baseUrl, DEEPSEEK_API_KEY: apiKey
  } = env;
  const model = semanticModel ?? contextModel;
  const profiler = workgroup && createProfiler({ workgroup });
  return {
    scanner: createCatalogScanner({ catalogId }),
    profiler: profiler && { profileSource: profiler.profileSource, applyProfile },
    draftModel,
    induceModel: input => induceModel({ maxSources: 30, ...input }),
    // Only table metadata, column statistics and permitted sample values reach the model endpoint.
    chat: model && apiKey ? createChatModel({ baseUrl, model, apiKey, timeoutMs: 120_000, maxTokens: 8192,
      ...(/^deepseek-/.test(model) && !baseUrl ? { extraBody: { thinking: { type: 'disabled' } } } : {}) }) : undefined,
    graphStore: graphUrl ? createGraphStore({ url: graphUrl }) : undefined,
    toTurtle: modelToTurtle,
    graphIri
  };
}
