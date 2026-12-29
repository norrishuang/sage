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

function certificate(value: unknown, field: string) {
  if (value === undefined) return undefined;
  const pem = string(typeof value === 'string' ? value.trim() : value, field, /^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$/);
  try {
    new X509Certificate(pem);
  } catch {
    throw new Error(field + ' must be an X.509 PEM certificate.');
  }
  return pem;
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

const slug = /^[a-z][a-z0-9-]{0,63}$/;
const scopeId = /^[A-Z][A-Z0-9-]{0,31}$/;
const glueName = /^[a-z_][a-z0-9_]{0,127}$/;

function labels(value: unknown, field: string) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64) throw new Error(field + ' must be a list of up to 64 names.');
  return value.map(item => string(item, field));
}

// Business domains beyond the bundled demo, and the row-scope values (for example plants or regions) they use.
function businessDomains(value: Record<string, unknown>) {
  const scopeValues = (value.scopeValues === undefined ? [] : value.scopeValues) as unknown[];
  const domains = (value.domains === undefined ? [] : value.domains) as unknown[];
  if (!Array.isArray(scopeValues) || !Array.isArray(domains)) throw new Error('domains and scopeValues must be lists.');
  const scopes = scopeValues.map(entry => {
    const item = record(entry, 'scopeValues');
    return { id: string(item.id, 'scopeValues.id', scopeId), name: string(item.name, 'scopeValues.name'),
      aliases: labels(item.aliases, 'scopeValues.aliases') };
  });
  const scopeIds = new Set(['EAST', ...scopes.map(({ id }) => id)]);
  if (scopeIds.size !== scopes.length + 1) throw new Error('scopeValues must be unique and not reuse EAST.');
  const list = domains.map(entry => {
    const item = record(entry, 'domains');
    const plants = item.scopes;
    if (!Array.isArray(plants) || !plants.length || !plants.every(plant => typeof plant === 'string' && scopeIds.has(plant))) {
      throw new Error('Each domain must list scopes from scopeValues.');
    }
    return { id: string(item.id, 'domains.id', slug), name: string(item.name, 'domains.name'),
      aliases: labels(item.aliases, 'domains.aliases'), plants: plants as string[],
      exampleQuestions: labels(item.exampleQuestions, 'domains.exampleQuestions') };
  });
  const catalog = new Map<string, string[]>([['replenishment', ['EAST']], ...list.map(({ id, plants }) => [id, plants] as [string, string[]])]);
  if (catalog.size !== list.length + 1) throw new Error('Domain IDs must be unique and not reuse replenishment.');
  return { domains: list, scopeValues: scopes, catalog };
}

function semanticConfig(value: unknown, catalog: Map<string, string[]>) {
  if (value === undefined) return undefined;
  const semantic = record(value, 'semantic');
  const domains = semantic.domains;
  if (!Array.isArray(domains) || !domains.length) throw new Error('semantic.domains must list at least one domain.');
  const list = domains.map(entry => {
    const item = record(entry, 'semantic.domains');
    const id = string(item.id, 'semantic.domains.id', slug);
    if (!catalog.has(id)) throw new Error('semantic.domains.id must name a configured domain.');
    const databases = item.databases;
    if (!Array.isArray(databases) || !databases.length || databases.length > 20
      || !databases.every(name => typeof name === 'string' && glueName.test(name))) {
      throw new Error('semantic.domains.databases must list 1 to 20 Glue database names.');
    }
    const scopes = (item.scopes ?? []) as unknown[];
    if (!Array.isArray(scopes)) throw new Error('semantic.domains.scopes must be a list.');
    return { id, databases: [...new Set(databases as string[])], scopes: scopes.map(scope => {
      const binding = record(scope, 'semantic.domains.scopes');
      return { id: string(binding.id, 'semantic scope id', /^[a-z][A-Za-z0-9]{0,63}$/),
        label: string(binding.label, 'semantic scope label'), column: string(binding.column, 'semantic scope column', glueName) };
    }) };
  });
  if (new Set(list.map(({ id }) => id)).size !== list.length) throw new Error('semantic.domains must be unique.');
  // Lake Formation sync owns the grants of group roles per database, so a database belongs to one domain.
  const databases = list.flatMap(domain => domain.databases);
  if (new Set(databases).size !== databases.length) throw new Error('A Glue database can belong to only one semantic domain.');
  const dataLocations = (semantic.dataLocations ?? []) as unknown[];
  if (!Array.isArray(dataLocations) || !dataLocations.every(location => typeof location === 'string'
    && /^arn:aws-cn:s3:::[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](\/[A-Za-z0-9!_.*'()\/-]*)?$/.test(location) && !location.includes('*'))) {
    throw new Error('semantic.dataLocations must be S3 bucket or prefix ARNs without wildcards.');
  }
  const model = semantic.model === undefined ? undefined : record(semantic.model, 'semantic.model');
  if (semantic.answerWithModel !== undefined && typeof semantic.answerWithModel !== 'boolean') {
    throw new Error('semantic.answerWithModel must be a boolean.');
  }
  return {
    domains: list, dataLocations: dataLocations as string[], answerWithModel: semantic.answerWithModel === true,
    model: model && { model: string(model.model, 'semantic.model.model', /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,99}$/),
      baseUrl: model.baseUrl === undefined ? undefined : https(model.baseUrl, 'semantic.model.baseUrl') },
  };
}

// IdP groups mapped to SAGE roles per domain. Each access group gets its own data role (deploy/access.ts).
function accessGroupConfig(value: unknown, catalog: Map<string, string[]>) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 50) throw new Error('accessGroups must list up to 50 groups.');
  const groups = value.map(entry => {
    const group = record(entry, 'accessGroups');
    const id = string(group.id, 'accessGroups.id', /^[a-z][a-z0-9-]{0,31}$/);
    const idpGroups = group.idpGroups;
    if (!Array.isArray(idpGroups) || !idpGroups.length || idpGroups.length > 20
      || !idpGroups.every(name => typeof name === 'string' && name.length > 0 && name.length <= 256 && name === name.trim())) {
      throw new Error('accessGroups.idpGroups must list 1 to 20 IdP group names.');
    }
    const grants = group.grants;
    if (!Array.isArray(grants) || !grants.length) throw new Error('accessGroups.grants must not be empty.');
    return { id, idpGroups: idpGroups as string[], grants: grants.map(item => {
      const grant = record(item, 'accessGroups.grants');
      const role = string(grant.role, 'accessGroups.grants.role');
      const domainId = string(grant.domainId, 'accessGroups.grants.domainId');
      const scope = catalog.get(domainId);
      const plants = grant.scopes;
      if (!roles.has(role) || !scope || !Array.isArray(plants) || !plants.length
        || !plants.every(plant => typeof plant === 'string' && scope.includes(plant))) {
        throw new Error('accessGroups grants must name a valid role, a configured domain and its scope values.');
      }
      return { role, domainId, plants: [...new Set(plants as string[])] };
    }) };
  });
  if (new Set(groups.map(({ id }) => id)).size !== groups.length
    || new Set(groups.flatMap(({ idpGroups }) => idpGroups)).size !== groups.flatMap(({ idpGroups }) => idpGroups).length) {
    throw new Error('accessGroups ids and idpGroups must be unique.');
  }
  return groups;
}

function flag(value: unknown, field: string, fallback: boolean) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new Error(field + ' must be a boolean.');
  return value;
}

// Requests per user and minute, enforced by the Workbench.
function rateLimitConfig(value: unknown) {
  const limits = value === undefined ? {} : record(value, 'rateLimits');
  const limit = (name: string, fallback: number) => {
    const count = limits[name] === undefined ? fallback : limits[name];
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 1000) {
      throw new Error('rateLimits.' + name + ' must be an integer from 1 to 1000.');
    }
    return count;
  };
  return { askPerMinute: limit('askPerMinute', 20), sqlPerMinute: limit('sqlPerMinute', 60) };
}

export function readProductionConfig(filename: string | undefined) {
  if (!filename) throw new Error('Set SAGE_DEPLOY_CONFIG to your deployment JSON file.');
  const value = record(JSON.parse(readFileSync(filename, 'utf8')), 'Deployment config');
  // Configurations written before the lightweight topology existed have no mode.
  const mode = value.mode === undefined ? 'advanced' : value.mode;
  if (mode !== 'lightweight' && mode !== 'advanced') throw new Error('mode must be lightweight or advanced.');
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
  const jwksCaPem = certificate(identity.jwksCaPem, 'oidc.jwksCaPem');
  const audience = string(identity.audience, 'oidc.audience');
  const { domains: extraDomains, scopeValues, catalog } = businessDomains(value);
  const assignments = record(identity.roles, 'oidc.roles');
  // A role name applies to the bundled replenishment demo (plant EAST). Objects bind a role to any configured domain.
  const entries = Object.entries(assignments).map(([subject, assigned]) => {
    string(subject, 'OIDC subject');
    if (!Array.isArray(assigned) || !assigned.length) throw new Error('Each OIDC subject must have a list of roles.');
    const grants = assigned.map(entry => {
      if (typeof entry === 'string') return { role: entry, domainId: 'replenishment', plants: ['EAST'] };
      const grant = record(entry, 'oidc.roles grant');
      const domainId = string(grant.domainId, 'oidc.roles domainId');
      const scope = catalog.get(domainId);
      const plants = grant.scopes;
      if (!scope || !Array.isArray(plants) || !plants.length
        || !plants.every(plant => typeof plant === 'string' && scope.includes(plant))) {
        throw new Error('OIDC grants must name a configured domain and its scope values.');
      }
      return { role: string(grant.role, 'oidc.roles role'), domainId, plants: [...new Set(plants as string[])] };
    });
    if (!grants.every(grant => roles.has(grant.role))
      || new Set(grants.map(grant => grant.role + ':' + grant.domainId)).size !== grants.length) {
      throw new Error('Each OIDC subject must have valid, unique roles per domain.');
    }
    return [subject, grants] as const;
  });
  const subjectFor = (role: string) => {
    const subjects = entries.filter(([, grants]) => grants.some(grant => grant.role === role
      && grant.domainId === 'replenishment')).map(([subject]) => subject);
    if (subjects.length !== 1) throw new Error('Assign exactly one VocBench ' + role + ' subject.');
    return subjects[0];
  };
  // Settings of the governance stacks: VocBench, quality validation and Cube metrics.
  const governance = () => {
    const editor = subjectFor('editor');
    const reviewer = subjectFor('reviewer');
    if (editor === reviewer) throw new Error('Assign VocBench editor and reviewer to separate subjects.');
    return {
      vocbenchBaseIri: https(value.vocbenchBaseIri, 'vocbenchBaseIri'),
      subjects: { editor, reviewer },
      qualification: snapshots(value.qualificationSnapshots, 'qualificationSnapshots', 16)
        .map(({ id, timestamp }) => ({ snapshotId: id, snapshotAt: timestamp })),
      metrics: snapshots(value.inventorySnapshots, 'inventorySnapshots', 32)
        .map(({ id, timestamp }) => ({ id, dataAsOf: timestamp })),
    };
  };
  const advanced = mode === 'advanced' ? governance() : undefined;
  const bindings = JSON.stringify(Object.fromEntries(entries));

  const mcp = record(value.contextMcp, 'contextMcp');
  const mcpUrl = new URL(https(mcp.url, 'contextMcp.url'));
  if (mcpUrl.pathname !== '/mcp' || mcpUrl.search || mcpUrl.port) {
    throw new Error('contextMcp.url must use the HTTPS Workbench host and /mcp path.');
  }
  const deepSeek = value.deepSeek === undefined ? undefined : record(value.deepSeek, 'deepSeek');
  const model = deepSeek && {
    model: string(deepSeek.model, 'deepSeek.model', /^deepseek-[a-z0-9-]{1,40}$/),
    secretArn: string(deepSeek.secretArn, 'deepSeek.secretArn', new RegExp(
      '^arn:aws-cn:secretsmanager:' + productionRegion + ':' + account + ':secret:[A-Za-z0-9/_+=.@-]+-[A-Za-z0-9]{6}$')),
    secretJsonKey: deepSeek.secretJsonKey === undefined ? undefined
      : string(deepSeek.secretJsonKey, 'deepSeek.secretJsonKey', /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/),
  };

  const semantic = semanticConfig(value.semantic, catalog);
  const groupsClaim = identity.groupsClaim === undefined ? 'groups'
    : string(identity.groupsClaim, 'oidc.groupsClaim', /^[A-Za-z_][A-Za-z0-9_:./-]{0,63}$/);
  const accessGroups = accessGroupConfig(value.accessGroups, catalog);

  const demo = value.demo === undefined ? {} : record(value.demo, 'demo');
  // Daily rule checks of approved revisions, on by default at 18:00 UTC (02:00 Beijing time).
  const checks = value.qualityChecks === undefined ? {} : record(value.qualityChecks, 'qualityChecks');
  const qualityChecks = flag(checks.enabled, 'qualityChecks.enabled', true) ? { timeUtc: checks.timeUtc === undefined ? '18:00'
    : string(checks.timeUtc, 'qualityChecks.timeUtc', /^(?:[01]\d|2[0-3]):[0-5]\d$/) } : undefined;

  return {
    mode, advanced, account, namespace, vpcCidr, scanLimit,
    demo: flag(demo.enabled, 'demo.enabled', true),
    rateLimits: rateLimitConfig(value.rateLimits),
    qualityChecks,
    alarmTopicArn: value.alarmTopicArn === undefined ? undefined : string(value.alarmTopicArn, 'alarmTopicArn',
      new RegExp('^arn:aws-cn:sns:' + productionRegion + ':' + account + ':[A-Za-z0-9_-]{1,256}$')),
    semanticBaseIri: advanced?.vocbenchBaseIri ?? https(value.ontologyBaseIri, 'ontologyBaseIri'),
    accessGroups, groupsClaim,
    domains: extraDomains.length || scopeValues.length
      ? JSON.stringify({ plants: scopeValues, domains: extraDomains }) : undefined,
    semantic,
    ingress: { ingressCidr, certificateArn },
    contextMcp: { url: mcpUrl.href, origin: mcpUrl.origin, caPem: certificate(mcp.caPem, 'contextMcp.caPem') },
    deepSeek: model,
    oidc: { issuer, audience, jwksUrl, bindings, jwksCaPem },
  };
}
