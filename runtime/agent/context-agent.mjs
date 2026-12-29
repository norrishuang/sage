import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Agent, fetch } from 'undici';
import { runReleaseTurn } from '../workbench/ask/result.mjs';
import { planTurn, renderTurn } from './governed.mjs';

export const endpoint = process.env.SAGE_CONTEXT_MCP_URL && new URL(process.env.SAGE_CONTEXT_MCP_URL);
const ca = process.env.SAGE_CONTEXT_MCP_CA_BASE64;
const dispatcher = ca && new Agent({ connect: { ca: Buffer.from(ca, 'base64') } });
export const clientFetch = (url, options) => fetch(url, { ...options, redirect: 'error', ...(dispatcher ? { dispatcher } : {}) });
const rpcOptions = { timeout: 30_000 };
const measures = ['stockUnits', 'availableUnits', 'demandUnits', 'shortageUnits', 'shortageComponents'];

export function verify(condition, code = 'CONTEXT_UNAVAILABLE') {
  if (!condition) throw new Error(code);
}

function summarize(rows, plant) {
  if (!rows.length) return [];
  const totals = Object.fromEntries(measures.map(key => [key, rows.reduce((sum, row) => sum + row[key], 0)]));
  return [{ plant, ...totals }];
}

export async function runContextAgent(payload, authorization) {
  const { question, contextId, plant, plantName, releaseId, requestId, previous, useModel } = payload;
  verify(endpoint?.protocol === 'https:' && endpoint.pathname === '/mcp', 'MCP_CONFIGURATION');
  verify(typeof authorization === 'string' && /^Bearer [A-Za-z0-9_.-]{1,8192}$/i.test(authorization), 'MCP_AUTH');
  verify(typeof plantName === 'string' && plantName.length <= 120 && /^release-[a-f0-9]{64}$/.test(releaseId), 'MCP_REQUEST');
  const headers = { authorization };
  const transport = new StreamableHTTPClientTransport(endpoint, { requestInit: { headers }, fetch: clientFetch });
  const client = new Client({ name: 'sage-agentcore', version: '1.0.0' });
  const callTool = async (name, args) => {
    const response = await client.callTool({ name, arguments: args }, undefined, rpcOptions);
    verify(!response.isError && response.structuredContent, name === 'get_context' ? 'MCP_CONTEXT' : 'MCP_QUERY');
    return response.structuredContent;
  };

  try {
    await client.connect(transport, rpcOptions);
    const manifest = await callTool('get_context', { contextId, plant });
    verify(manifest.contextId === contextId && manifest.releaseId === releaseId && manifest.scope?.plants.includes(plant),
      'MCP_RELEASE');
    const plan = await planTurn({ question, contextId, previous });
    verify(plan, 'CONTEXT_PLAN');

    const query = new Map();
    const sqlEvidence = {};
    let generation;
    if (plan.status === 'ready' && (!plan.businessDate || plan.businessDate === manifest.scope.dataAsOf.slice(0, 10))) {
      const operations = [
        ...(plan.intents.some(intent => ['stock', 'demand', 'shortage', 'shortage_count'].includes(intent)) ? ['inventory'] : []),
        ...(plan.intents.some(intent => ['bom', 'supply'].includes(intent)) ? ['supply'] : [])
      ];
      if (useModel) {
        const modelUrl = new URL('/internal/model/sql', endpoint);
        modelUrl.port = '8443';
        const response = await clientFetch(modelUrl, {
          method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ question, contextId, plant, releaseId, plan, operations }),
          signal: AbortSignal.timeout(28_000)
        });
        verify(response.ok, 'DEEPSEEK_REQUEST');
        generation = await response.json();
        verify(generation.provider === 'deepseek' && generation.statements.length === operations.length, 'DEEPSEEK_RESPONSE');
        plan.modelStatus = 'used';
      } else {
        generation = { provider: 'fixed', statements: manifest.statements.filter(item => operations.includes(item.operation)) };
      }
      verify(generation.statements.length === operations.length, 'MCP_STATEMENTS');

      await Promise.all(generation.statements.map(async ({ operation, sql }) => {
        const response = await callTool('query_sql', { contextId, plant, releaseId, operation, sql });
        verify(response.contextId === contextId && response.plant === plant && response.releaseId === releaseId
          && response.snapshotId === manifest.scope.snapshotId && response.dataAsOf === manifest.scope.dataAsOf
          && response.operation === operation && Array.isArray(response.rows) && response.rows.length <= 250
          && /^[a-f0-9-]{36}$/.test(response.queryExecutionId), 'MCP_QUERY_SCOPE');
        query.set(operation, response);
        sqlEvidence[operation] = { engine: 'athena', queryExecutionId: response.queryExecutionId };
      }));
    }

    const trace = {};
    const turn = await runReleaseTurn({
      agent: async ({ action, ...input }) => action === 'plan' ? { plan } : { result: renderTurn(input) },
      t7: { runAgentTool: async () => {
        const inventory = query.get('inventory');
        const rows = summarize(inventory.rows, plant);
        return { ...inventory, domainId: contextId, rows, status: rows.length ? 'answered' : 'no_records',
          provenance: { source: inventory.source, definitionReleaseId: releaseId,
            definitionContentSha256: manifest.contentSha256 } };
      } },
      t8: { queryInventory: async () => query.get('inventory').rows, querySupply: async () => query.get('supply') },
      manifest: { kind: 'product', ...manifest, domainId: contextId }, plant, plantName, question, previous, requestId, trace, sqlEvidence
    });
    const evidence = Object.fromEntries([...query].map(([operation, value]) => [operation, value.queryExecutionId]));
    return { ...turn, context: { protocol: 'mcp', releaseId, ...(generation ? {
      sqlProvider: generation.provider, ...(generation.model ? { model: generation.model } : {}), queryExecutions: evidence
    } : {}) } };
  } finally {
    await client.close();
  }
}
