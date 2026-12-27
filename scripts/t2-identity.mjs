import { execFileSync } from 'node:child_process';
import { createPublicKey } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { freshIdentity } from './t10-fresh-target.mjs';

export const issuer = freshIdentity?.iss ?? process.env.SAGE_OIDC_ISSUER ?? 'https://t2-fixture.sage.invalid';
export const audience = freshIdentity?.aud ?? process.env.SAGE_OIDC_AUDIENCE ?? 'sage-t2-ningxia';

function aws(...args) {
  const profile = process.env.SAGE_T2_SIGNING_PROFILE ?? process.env.AWS_PROFILE ?? 'cn';
  const region = process.env.AWS_REGION ?? 'cn-northwest-1';
  return execFileSync('aws', [...args, '--profile', profile, '--region', region, '--no-cli-pager', '--output', 'json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

export function signerKeyArn() {
  const key = process.env.SAGE_T2_SIGNING_KEY_ARN;
  if (!/^arn:aws-cn:kms:cn-(?:northwest|north)-1:\d{12}:key\/[0-9a-f-]{36}$/.test(key ?? '')) {
    throw new Error('Set SAGE_T2_SIGNING_KEY_ARN to the dedicated China-region KMS key ARN.');
  }
  return key;
}

export function publicJwks(key) {
  const { PublicKey, SigningAlgorithms, KeyUsage } = JSON.parse(aws('kms', 'get-public-key', '--key-id', key));
  if (KeyUsage !== 'SIGN_VERIFY' || !SigningAlgorithms.includes('RSASSA_PKCS1_V1_5_SHA_256')) {
    throw new Error('The test key must support RS256 signing.');
  }
  const jwk = createPublicKey({ key: Buffer.from(PublicKey, 'base64'), format: 'der', type: 'spki' }).export({ format: 'jwk' });
  return { keys: [{ ...jwk, kid: key.split('/').at(-1), alg: 'RS256', use: 'sig' }] };
}

const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

export function signTestIdentity(key, subject, claims = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: key.split('/').at(-1) };
  const payload = { iss: issuer, aud: audience, sub: subject, iat: now, nbf: now - 5, exp: now + 300, ...claims };
  const input = `${encode(header)}.${encode(payload)}`;
  const result = JSON.parse(aws('kms', 'sign', '--key-id', key, '--message-type', 'RAW',
    '--signing-algorithm', 'RSASSA_PKCS1_V1_5_SHA_256', '--cli-binary-format', 'base64',
    '--message', Buffer.from(input).toString('base64')));
  return `${input}.${Buffer.from(result.Signature, 'base64').toString('base64url')}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv[2] !== 'public-jwks') {
    console.error('Usage: node scripts/t2-identity.mjs public-jwks');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(publicJwks(signerKeyArn())));
    } catch (error) {
      console.error(error.code === undefined ? error.message : 'KMS public key lookup failed. Verify the signing profile and key policy.');
      process.exitCode = 1;
    }
  }
}
