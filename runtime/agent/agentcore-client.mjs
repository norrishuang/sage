import { randomUUID } from 'node:crypto';
import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';

export function createRuntimeInvoker({
  arn = process.env.SAGE_AGENTCORE_ARN,
  qualifier = process.env.SAGE_AGENTCORE_QUALIFIER,
  region = process.env.AWS_REGION,
  client = new BedrockAgentCoreClient({ region, maxAttempts: 2 }),
} = {}) {
  if (!arn || !qualifier || !region) throw new Error('Missing AgentCore runtime configuration.');
  return async payload => {
    try {
      const output = await client.send(new InvokeAgentRuntimeCommand({
        agentRuntimeArn: arn,
        qualifier,
        runtimeSessionId: randomUUID(),
        contentType: 'application/json',
        accept: 'application/json',
        payload: Buffer.from(JSON.stringify(payload)),
      }), { abortSignal: AbortSignal.timeout(145_000) });
      const result = JSON.parse(await output.response.transformToString());
      if (![200, 400, 403, 413, 415, 502, 503].includes(result?.status) || !result.body ||
          typeof result.body !== 'object' || (result.status === 200 && result.body.backend !== 'agentcore')) {
        throw new Error('Unexpected AgentCore response');
      }
      return result;
    } catch (error) {
      console.warn('AgentCore invocation failed', {
        status: error?.$metadata?.httpStatusCode ?? null,
        requestId: error?.$metadata?.requestId ?? null,
      });
      throw error;
    }
  };
}
