import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export class RuntimeError extends Error {}

export function createQueryRuntime({ port = 18081, heapMiB = 2048, utc = false, athenaCatalogMetadata = false } = {}) {
  const endpoint = 'http://127.0.0.1:' + port;
  let current;
  let busy = false;
  async function stopWorker() {
    const old = current;
    current = undefined;
    if (!old) return;
    if (old.child.exitCode === null && old.child.signalCode === null && old.child.pid) {
      const exited = once(old.child, 'exit');
      try { process.kill(-old.child.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      await Promise.race([exited, delay(3500, undefined, { ref: false })]);
      if (old.child.exitCode === null && old.child.signalCode === null) {
        try { process.kill(-old.child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
        await exited;
      }
    }
    await rm(old.directory, { recursive: true, force: true });
  }

  async function selectVersion(version) {
    if (current?.id === version.id && !current.failed &&
        current.child.exitCode === null && current.child.signalCode === null) return;
    await stopWorker();
    const directory = await mkdtemp(join(tmpdir(), 'sage-ontop-'));
    const ontologyPath = join(directory, version.ontologyExt === 'owl' ? 'ontology.owl' : 'ontology.ttl');
    try {
      await Promise.all([
        writeFile(ontologyPath, version.ontology),
        writeFile(join(directory, 'mapping.ttl'), version.mapping),
      ]);
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    const child = spawn('/opt/ontop/entrypoint.sh', [
      '--port', String(port), '--ontology', ontologyPath,
      '--mapping', join(directory, 'mapping.ttl'), '--disable-portal-page', '--lazy',
    ], {
      detached: true, stdio: version.quiet ? 'ignore' : ['ignore', 'inherit', 'inherit'],
      env: {
        ...process.env,
        JAVA_TOOL_OPTIONS: '-Xms128m -Xmx' + heapMiB + 'm -Dserver.address=127.0.0.1'
          + (utc ? ' -Duser.timezone=UTC' : ''),
        ONTOP_DB_DRIVER: 'com.simba.athena.jdbc.Driver',
        ONTOP_DB_URL: 'jdbc:awsathena://AwsRegion=' + process.env.AWS_REGION +
          ';Schema=' + version.source.database + ';Workgroup=' + version.source.workgroup +
          ';S3OutputLocation=' + process.env.SAGE_OUTPUT +
          ';AwsCredentialsProviderClass=com.simba.athena.amazonaws.auth.DefaultAWSCredentialsProviderChain'
          + (athenaCatalogMetadata ? ';MetadataRetrievalMethod=ProxyAPI' : ''),
      },
    });
    const worker = current = { id: version.id, directory, child, failed: false };
    child.on('error', () => { worker.failed = true; });
    for (let attempt = 0; attempt < 60; attempt++) {
      if (worker.failed || child.exitCode !== null || child.signalCode !== null) break;
      try {
        const ready = await fetch(endpoint + '/', { signal: AbortSignal.timeout(800) });
        await ready.body?.cancel();
        return;
      } catch {
        await delay(800);
      }
    }
    await stopWorker();
    throw new RuntimeError('Ontop 未能启动。请检查本体和映射是否符合 Ontop 支持的范围。');
  }

  async function runQuery(version, query) {
    if (busy) throw new RuntimeError('Playground 正在处理一条查询，请稍后重试。');
    busy = true;
    try {
      await selectVersion(version);
      const response = await fetch(endpoint + '/sparql', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/sparql-results+json' },
        body: new URLSearchParams({ query }), signal: AbortSignal.timeout(85_000),
      });
      if (!response.ok) {
        if (athenaCatalogMetadata) {
          const reader = response.body?.getReader();
          const first = await reader?.read();
          await reader?.cancel();
          const failure = new TextDecoder().decode(first?.value?.subarray(0, 8192));
          const causes = [...new Set(failure.match(/\b[A-Za-z][A-Za-z0-9]*(?:Exception|Error)\b/g) ?? [])].slice(0, 12);
          const action = failure.match(/\b(?:athena|glue|lakeformation|s3):[A-Za-z][A-Za-z0-9]{1,48}\b/)?.[0];
          console.warn(JSON.stringify({ event: 'sage.t8.ontop.jdbc_error', httpStatus: response.status, causes, action,
            permissionDenied: /access.denied|not authorized/i.test(failure),
            metadataMissing: /does not exist|not found|unknown table/i.test(failure) }));
        } else {
          console.warn('Ontop returned HTTP', response.status);
          await response.body?.cancel();
        }
        throw new RuntimeError('Ontop 查询失败。请核对映射、本体、工作组和 Lake Formation 表读取权限。');
      }
      let size = 0;
      const chunks = [];
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 1_000_000) throw new RuntimeError('查询结果超过 1 MB，请缩小返回范围。');
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
      if (error.name === 'TimeoutError') {
        await stopWorker();
        throw new RuntimeError('查询超时。请缩小查询范围后重试。');
      }
      throw error;
    } finally {
      busy = false;
    }
  }

  return { runQuery, closeRuntime: stopWorker };
}

export const { runQuery, closeRuntime } = createQueryRuntime();
