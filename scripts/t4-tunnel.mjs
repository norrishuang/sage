import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

import { domainsTunnel } from './t10-fresh-target.mjs';

const region = 'cn-northwest-1';

export function chinaAws(...args) {
  return execFileSync('aws', ['--region', region, '--profile', process.env.AWS_PROFILE ?? 'cn',
    '--no-cli-pager', ...args], { encoding: 'utf8', timeout: 25_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

export async function withTunnel(check, command = domainsTunnel) {
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));

  const child = spawn('bash', [...command, String(port)], {
    detached: true, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, AWS_REGION: region, AWS_PROFILE: process.env.AWS_PROFILE ?? 'cn' },
  });
  let session;
  let tail = '';
  let ready = false;
  let exited = false;
  child.stdout.on('data', chunk => {
    tail = (tail + chunk).slice(-2048);
    session ??= tail.match(/Starting session with SessionId: ([\w.@+=,-]+)/)?.[1];
    ready ||= tail.includes('Port ' + port + ' opened for sessionId ');
  });
  const closed = once(child, 'exit').catch(() => {}).finally(() => { exited = true; });
  let stopping;
  function signalTunnel(signal) {
    if (exited || !child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      if (error.code !== 'EPERM') throw error;
      child.kill(signal);
    }
  }

  function stop() {
    stopping ??= (async () => {
      if (session) {
        try { chinaAws('ssm', 'terminate-session', '--session-id', session, '--output', 'json'); }
        catch { console.error('显式结束 SSM 会话失败，正在关闭本机转发进程。'); }
      }
      await Promise.race([closed, delay(1000)]);
      signalTunnel('SIGTERM');
      if (!exited) {
        await Promise.race([closed, delay(1000)]);
        signalTunnel('SIGKILL');
      }
    })();
    return stopping;
  }
  const interrupt = () => { void stop(); };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    const deadline = Date.now() + 60_000;
    while (!ready && !exited && !stopping && Date.now() < deadline) await delay(150);
    if (!ready || exited || stopping) throw new Error('宁夏 SSM API 转发未就绪。');
    return await check('http://127.0.0.1:' + port);
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    await stop();
  }
}
