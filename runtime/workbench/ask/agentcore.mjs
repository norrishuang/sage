import { randomUUID } from 'node:crypto';
import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';

export function configureAgentCore(env, client) {
  const { SAGE_AGENTCORE_ARN: arn, SAGE_AGENTCORE_QUALIFIER: qualifier, AWS_REGION: region } = env;
  if (!/^cn-(?:north|northwest)-1$/.test(region ?? '') || !/^WEB$/.test(qualifier ?? '')
    || !new RegExp('^arn:aws-cn:bedrock-agentcore:' + region + ':[0-9]{12}:runtime/[A-Za-z0-9_-]+$').test(arn ?? '')) {
    throw new Error('Invalid Ningxia AgentCore runtime configuration');
  }
  client ??= new BedrockAgentCoreClient({ region, maxAttempts: 2, requestHandler: { connectionTimeout: 5000 } });
  return async function invoke(payload, authorization) {
    const command = new InvokeAgentRuntimeCommand({
      agentRuntimeArn: arn, qualifier, runtimeSessionId: randomUUID(), contentType: 'application/json',
      accept: 'application/json', payload: Buffer.from(JSON.stringify({ protocol: 'sage-t9', ...payload }))
    });
    if (payload.action === 'context-turn' && authorization) {
      command.middlewareStack.add(next => args => {
        args.request.headers['X-Amzn-Bedrock-AgentCore-Runtime-Custom-SageAuthorization'] = authorization;
        return next(args);
      }, { name: 'forwardSageAuthorization', step: 'build' });
    }
    const output = await client.send(command, { abortSignal: AbortSignal.timeout(authorization ? 105_000 : 30_000) });
    // Context turns carry citations as well as the rendered answer.
    const responseLimit = payload.action === 'context-turn' ? 512 * 1024 : 64 * 1024;
    const chunks = [];
    let bytes = 0;
    for await (const chunk of output.response) {
      bytes += chunk.length;
      if (bytes > responseLimit) throw new Error('AgentCore response exceeded limit');
      chunks.push(chunk);
    }
    const result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (result?.status !== 200 || result.body?.backend !== 'agentcore') throw new Error('AgentCore response rejected');
    const invocationRequestId = output.$metadata?.requestId;
    return { ...result.body, ...(typeof invocationRequestId === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(invocationRequestId)
      ? { invocationRequestId } : {}) };
  };
}
