// The HTTPS connection to the Context MCP endpoint of the Workbench and its model relay.
import { Agent, fetch } from 'undici';

export const endpoint = process.env.SAGE_CONTEXT_MCP_URL && new URL(process.env.SAGE_CONTEXT_MCP_URL);
const ca = process.env.SAGE_CONTEXT_MCP_CA_BASE64;
const dispatcher = ca && new Agent({ connect: { ca: Buffer.from(ca, 'base64') } });
export const clientFetch = (url, options) => fetch(url, { ...options, redirect: 'error', ...(dispatcher ? { dispatcher } : {}) });

export function verify(condition, code = 'CONTEXT_UNAVAILABLE') {
  if (!condition) throw new Error(code);
}
