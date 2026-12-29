import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { SageError, fail } from '../errors.mjs';
import { statement, validateSql } from './sql.mjs';

const scope = {
  contextId: z.string().regex(/^[a-z][a-z0-9.-]{0,63}$/),
  plant: z.string().regex(/^[A-Z][A-Z0-9-]{0,31}$/)
};
const releaseId = z.string().regex(/^release-[a-f0-9]{64}$/);
const operation = z.enum(['inventory', 'supply']);
const toolErrors = {
  BAD_REQUEST: 'Use a SELECT statement from get_context.',
  FORBIDDEN: 'The requested Context or plant is forbidden.',
  NO_ACTIVE_RELEASE: 'No compatible release is published for this scope.',
  RELEASE_STALE: 'The published release changed. Call get_context again.',
  TOOL_UNAVAILABLE: 'The governed query failed.'
};

export function contextFor(manifest) {
  const inventory = manifest.sources[0];
  const supply = manifest.tools.find(tool => tool.operationId === 'supply-detail');
  const supplyId = supply && new URL(supply.config.uri).pathname.split('/').at(-2);
  const statements = [statement('inventory', inventory)];
  if (supply) {
    const source = manifest.sources.find(item => item.id === supplyId);
    if (!source) fail('TOOL_UNAVAILABLE');
    statements.push(statement('supply', source));
  }
  const { domainId, releaseId, contentSha256, scope, tools, sources } = manifest;
  return {
    contextId: domainId, releaseId, contentSha256, scope,
    tools: tools.map(({ id, kind, operationId, revision }) => ({ id, kind, operationId, revision })),
    sources: sources.filter(source => source === inventory || source.id === supplyId)
      .map(({ id, binding }) => ({ id, binding })),
    sqlDialect: 'Athena',
    bindings: ['plant', 'snapshotId', 'dataAsOf'],
    statements,
    semantics: {
      inventory: 'Requests for inventory, seven-day demand, shortage units, and shortage component count.',
      supply: 'Requests for BOM relationships, supplier qualifications, quote versions, and applicable SOP citations.',
      shortage: 'Sum the non-negative shortage of each component. Zero shortage and missing component records are different.',
      scope: 'The server binds the published plant, snapshot ID, and UTC timestamp. The caller supplies no parameter values.'
    }
  };
}

export function configureContext({ pin, authorize, t8, querySql, audit, extend = () => {} }) {
  async function getRelease(input) {
    const { contextId: domainId, plant } = scopeSchema.parse({ contextId: input.contextId, plant: input.plant });
    const domain = authorize(domainId, plant);
    const manifest = await pin(domain);
    if (manifest?.kind !== 'product' || manifest.state !== 'effective' || manifest.domainId !== domainId
      || !manifest.scope.plants.includes(plant)) fail('NO_ACTIVE_RELEASE');
    if (input.releaseId !== undefined && input.releaseId !== manifest.releaseId) fail('RELEASE_STALE');
    return manifest;
  }

  function wrap(action, callback) {
    return async input => {
      try {
        const structuredContent = await callback(input);
        audit({ action, contextId: input.contextId, plant: input.plant, releaseId: structuredContent.releaseId });
        return { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] };
      } catch (error) {
        const code = error instanceof SageError && Object.hasOwn(toolErrors, error.code) ? error.code : 'TOOL_UNAVAILABLE';
        audit({ action, contextId: input.contextId, plant: input.plant, errorCode: code });
        return { isError: true, content: [{ type: 'text', text: toolErrors[code] }] };
      }
    };
  }

  return {
    getRelease,
    async handle(req, res, body, requestId) {
      const server = new McpServer({ name: 'sage-context', version: '1.0.0' });
      server.registerTool('get_context', {
        description: 'Return the authorized, published SAGE Context with Athena schemas, governed SELECT statements, release ID and business semantics.',
        inputSchema: scopeSchema, annotations: { readOnlyHint: true, openWorldHint: false }
      }, wrap('mcp.get_context', async input => contextFor(await getRelease(input))));

      server.registerTool('query_sql', {
        description: 'Run one SELECT from get_context against its published release. Use the statement without filling in the placeholders.',
        inputSchema: scopeSchema.extend({ releaseId, operation, sql: z.string().min(1).max(2048) }).strict(),
        annotations: { readOnlyHint: true, openWorldHint: false }
      }, wrap('mcp.query_sql', async input => {
        const { plant, operation, sql } = input;
        const manifest = await getRelease(input);
        const definition = contextFor(manifest).statements.find(item => item.operation === operation);
        if (!definition) fail('BAD_REQUEST');
        validateSql(sql, definition);
        let queryExecutionId;
        const readSql = async source => {
          const pinned = statement(operation, source);
          if (pinned.sql !== definition.sql) fail('RELEASE_STALE');
          const result = await querySql(pinned, { ...manifest.scope, plant }, requestId);
          queryExecutionId = result.queryExecutionId;
          return result.rows;
        };
        const context = { manifest, plant, requestId, readSql };
        const data = operation === 'inventory'
          ? { rows: await t8.queryInventory(context), source: manifest.sources[0].binding }
          : await t8.querySupply(context);
        if (!queryExecutionId) fail('TOOL_UNAVAILABLE');
        return { ...data, operation, queryExecutionId, contextId: manifest.domainId, plant, releaseId: manifest.releaseId,
          snapshotId: manifest.scope.snapshotId, dataAsOf: manifest.scope.dataAsOf };
      }));

      // Semantic-model tools (list_contexts, search_context, describe_table, execute_sql, query_metric).
      extend(server);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
      } finally {
        await server.close();
      }
    }
  };
}

const scopeSchema = z.object(scope).strict();
