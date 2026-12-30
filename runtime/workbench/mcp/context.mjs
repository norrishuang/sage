// The Context MCP endpoint. Each request gets a server with the semantic-model tools of the caller
// (list_contexts, search_context, describe_table, execute_sql, query_metric; see semantic-tools.mjs).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

export function configureContext({ extend = () => {} } = {}) {
  return {
    async handle(req, res, body) {
      const server = new McpServer({ name: 'sage-context', version: '1.0.0' });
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
