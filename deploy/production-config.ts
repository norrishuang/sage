import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';

export const productionRegion = 'cn-northwest-1';

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(field + ' must be an object.');
  return value as Record<string, unknown>;
}

function string(value: unknown, field: string, pattern = /\S/): string {
  if (typeof value !== 'string' || value !== value.trim() || !pattern.test(value)) {
    throw new Error('Invalid ' + field + '.');
  }
  return value;
}

function https(value: unknown, field: string): string {
  const address = string(value, field);
  const url = URL.parse(address);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error(field + ' must be an HTTPS URL.');
  }
  return address;
}

const roles = new Set(['planner', 'bi_reader', 'metric_owner', 'data_owner', 'editor',
  'reviewer', 'quality_owner', 'publisher', 'admin']);

function snapshots(entries: unknown, field: string, limit: number) {
  if (!Array.isArray(entries) || !entries.length || entries.length > limit) {
    throw new Error(field + ' must contain 1 to ' + limit + ' snapshots.');
  }
  const list = entries.map(entry => {
    const snapshot = record(entry, field);
    const id = string(snapshot.id, field + '.id', /^[a-z0-9][a-z0-9.-]{0,127}$/);
    const timestamp = string(snapshot.at, field + '.at', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const date = new Date(timestamp);
    if (!Number.isFinite(+date) || date.toISOString() !== timestamp) throw new Error('Invalid ' + field + '.at.');
    return { id, timestamp };
  });
  if (new Set(list.map(({ id }) => id)).size !== list.length
    || new Set(list.map(({ timestamp }) => timestamp)).size !== list.length) {
    throw new Error('Duplicate ' + field + ' snapshot ID or timestamp.');
  }
  return list;
}

export function readProductionConfig(filename: string | undefined) {
  if (!filename) throw new Error('Set SAGE_DEPLOY_CONFIG to your deployment JSON file.');
  const value = record(JSON.parse(readFileSync(filename, 'utf8')), 'Deployment config');
  const account = string(value.account, 'account', /^\d{12}$/);
  const namespace = string(value.namespace, 'namespace', /^sage-[a-z][a-z0-9]{2,9}$/);
  const scanLimit = value.athenaScanLimitBytes;
  if (typeof scanLimit !== 'number' || !Number.isSafeInteger(scanLimit) || scanLimit < 10_000_000) {
    throw new Error('athenaScanLimitBytes must be an integer of at least 10,000,000.');
  }
  const vpcCidr = string(value.vpcCidr, 'vpcCidr');
  const [vpcAddress, vpcPrefix, ...vpcRest] = vpcCidr.split('/');
  if (!isIPv4(vpcAddress) || !/^(?:1[6-9]|2[0-4])$/.test(vpcPrefix) || vpcRest.length !== 0) {
    throw new Error('vpcCidr must be an IPv4 CIDR between /16 and /24.');
  }
  const ingress = record(value.ingress, 'ingress');
  const ingressCidr = string(ingress.cidr, 'ingress.cidr');
  const [address, prefix, ...rest] = ingressCidr.split('/');
  if (!isIPv4(address) || !/^(?:[1-9]|[12]\d|3[0-2])$/.test(prefix) || rest.length !== 0) {
    throw new Error('ingress.cidr must be a restricted IPv4 CIDR.');
  }
  const certificateArn = string(ingress.certificateArn, 'ingress.certificateArn',
    new RegExp('^arn:aws-cn:acm:' + productionRegion + ':' + account + ':certificate/[a-f0-9-]{36}$'));

  const identity = record(value.oidc, 'oidc');
  const issuer = https(identity.issuer, 'oidc.issuer');
  const jwksUrl = https(identity.jwksUrl, 'oidc.jwksUrl');
  let jwksCaPem: string | undefined;
  if (identity.jwksCaPem !== undefined) {
    jwksCaPem = string(identity.jwksCaPem, 'oidc.jwksCaPem',
      /^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$/);
    try {
      new X509Certificate(jwksCaPem);
    } catch {
      throw new Error('oidc.jwksCaPem must be an X.509 PEM certificate.');
    }
  }
  const audience = string(identity.audience, 'oidc.audience');
  const assignments = record(identity.roles, 'oidc.roles');
  const entries = Object.entries(assignments).map(([subject, assigned]) => {
    string(subject, 'OIDC subject');
    if (!Array.isArray(assigned) || !assigned.length || new Set(assigned).size !== assigned.length
      || !assigned.every(role => typeof role === 'string' && roles.has(role))) {
      throw new Error('Each OIDC subject must have a list of valid, unique roles.');
    }
    return [subject, assigned] as const;
  });
  const subjectFor = (role: string) => {
    const subjects = entries.filter(([, assigned]) => assigned.includes(role)).map(([subject]) => subject);
    if (subjects.length !== 1) throw new Error('Assign exactly one VocBench ' + role + ' subject.');
    return subjects[0];
  };
  const editor = subjectFor('editor');
  const reviewer = subjectFor('reviewer');
  if (editor === reviewer) throw new Error('Assign VocBench editor and reviewer to separate subjects.');
  const bindings = JSON.stringify(Object.fromEntries(entries.map(([subject, assigned]) => [
    subject, assigned.map(role => ({ role, domainId: 'replenishment', plants: ['EAST'] })),
  ])));

  return {
    account, namespace, vpcCidr, scanLimit,
    vocbenchBaseIri: https(value.vocbenchBaseIri, 'vocbenchBaseIri'),
    ingress: { ingressCidr, certificateArn },
    oidc: { mode: 'enterprise' as const, issuer, audience, jwksUrl, bindings, jwksCaPem },
    subjects: { editor, reviewer },
    qualification: snapshots(value.qualificationSnapshots, 'qualificationSnapshots', 16)
      .map(({ id, timestamp }) => ({ snapshotId: id, snapshotAt: timestamp })),
    metrics: snapshots(value.inventorySnapshots, 'inventorySnapshots', 32)
      .map(({ id, timestamp }) => ({ id, dataAsOf: timestamp })),
  };
}
