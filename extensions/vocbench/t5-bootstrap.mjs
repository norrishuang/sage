import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const source = new URL('../../runtime/workbench/ontology/vocbench-client.mjs', import.meta.url);
const { accountPassword, checkProject, createSession, fail, hasProject, iri, owl, projectAccess, readVocbenchConfig,
  repositoryReference, validateAccount } = await import(existsSync(source) ? source :
  new URL('../../ontology/vocbench-client.mjs', import.meta.url));

const versionSettings = 'it.uniroma2.art.semanticturkey.settings.version.VersionDumpSettingsManager';
const nativeConfiguration = 'it.uniroma2.art.semanticturkey.extension.impl.repositoryimplconfigurer.predefined.RDF4JNativeSailConfiguration';
const rdfs = 'http://www.w3.org/2000/01/rdf-schema';
const importerRole = 'sage_t5_importer';
const sealerRole = 'sage_t5_sealer';
const importerCapabilities = ['capability(rdf(code),"C")'];
const sealerCapabilities = ['capability(rdf(dataset,version),"CR")', 'capability(rdf(code),"R")',
  'capability(pm(project),"R")'];
const post = { post: true };
const canonicalCapability = value => value.replace(/[\s'"]/g, '').replace(/\.$/, '');
const emit = stage => console.log(JSON.stringify({ event: 't5.bootstrap', stage }));

function userFields(env, account) {
  return { email: account.email, password: accountPassword(env, account), givenName: 'SAGE T5',
    familyName: account.role ?? 'Operations', customProperties: '{}' };
}

async function ensureRole(projectCall, projectName, roleName, allowed) {
  const roles = await projectCall('Administration/listRoles', { projectName });
  if (!Array.isArray(roles)) fail();
  if (!roles.some(role => role.name === roleName)) {
    await projectCall('Administration/createRole', { roleName }, post);
  }
  const current = await projectCall('Administration/listCapabilities', { projectName, role: roleName });
  if (!Array.isArray(current)) fail();
  const configured = current.map(canonicalCapability);
  const permitted = allowed.map(canonicalCapability);
  if (configured.some(capability => !permitted.includes(capability))) fail();
  for (const capability of allowed) {
    if (!configured.includes(canonicalCapability(capability))) {
      await projectCall('Administration/addCapabilityToRole', { role: roleName, capability }, post);
    }
  }
}

async function bindRole(projectCall, projectName, account, expected) {
  const binding = { projectName, email: account.email };
  const read = () => projectCall('Administration/getProjectUserBindingForAdministration', binding);
  const { roles } = await read() ?? {};
  if (!Array.isArray(roles) || roles.some(role => !expected.includes(role))) fail();
  const missing = expected.filter(role => !roles.includes(role));
  if (missing.length) {
    await projectCall('Administration/addRolesToUser', { ...binding, roles: missing.join(',') }, post);
  }
  const checked = await read();
  if (checked.roles.length !== expected.length || !expected.every(role => checked.roles.includes(role))) fail();
}

async function createProject(admin, { project: projectName, baseIri }) {
  const dataset = await admin.call('MetadataRegistry/createDatasetAbstraction', {
    shortName: projectName, uriSpace: baseIri + '#', title: '"SAGE T5 ontology"@en',
    description: '"SAGE project for ontology workbench review"@en',
  }, post);
  if (typeof dataset?.['@id'] !== 'string') fail();
  await admin.call('Projects/createProject', {
    projectName, consumer: 'SYSTEM', baseURI: baseIri, model: iri(owl), lexicalizationModel: iri(rdfs),
    historyEnabled: 'true', validationEnabled: 'true', blacklistingEnabled: 'false', undoEnabled: 'false',
    repositoryAccess: JSON.stringify({ '@type': 'CreateLocal' }), coreBackendType: 'openrdf:NativeStore',
    supportBackendType: 'openrdf:NativeStore', visibility: 'AUTHORIZED', openAtStartup: 'true',
    mdrRegistration: JSON.stringify({ datasetAbstraction: dataset['@id'], version: '1.0.0-SNAPSHOT' }),
  }, post);
}

async function setupProject(admin, entry, config, openOnly) {
  const { project } = entry;
  const exists = await admin.call('Projects/projectExists', { projectName: project });
  if (exists !== true && exists !== false) fail();
  if (!exists) {
    if (openOnly) fail();
    await createProject(admin, entry);
  }
  const access = projectAccess(project);
  const info = await admin.call('Projects/getProjectInfo', access);
  if (info?.name !== project || info.baseURI !== entry.baseIri || info.model !== owl
    || !info.historyEnabled || !info.validationEnabled || info.visibility !== 'AUTHORIZED') fail();
  if (!info.open) await admin.call('Projects/accessProject', access, post);
  await checkProject(admin, entry);
  if (openOnly) return;

  const projectCall = (operation, params, options) => admin.call(operation, params, { ...options, contextProject: project });
  await ensureRole(projectCall, project, importerRole, importerCapabilities);
  await ensureRole(projectCall, project, sealerRole, sealerCapabilities);
  for (const account of config.identities) {
    const role = account.role === 'editor' ? ['ontologist', importerRole] : ['validator'];
    await bindRole(projectCall, project, account, hasProject(account, project) ? role : []);
  }
  await bindRole(projectCall, project, config.sealer, [sealerRole]);

  await projectCall('Versions/storeRepositoryConfiguration', {
    relativeReference: repositoryReference, configuration: JSON.stringify({ '@type': nativeConfiguration }),
    localizedTitle: '"SAGE NativeStore"@en', localizedDescription: '"Read-only ontology versions"@en',
  }, post);
  await projectCall('Settings/storeSettings', {
    componentID: versionSettings, scope: 'PROJECT', settings: JSON.stringify({
      selectedRepositoryConfigurations: [repositoryReference], defaultRepositoryConfiguration: repositoryReference,
      selectedDeploymentConfigurations: [],
    }),
  }, post);
}

async function waitForVocBench(origin) {
  const user = new URL('/semanticturkey/it.uniroma2.art.semanticturkey/st-core-services/Users/getUser', origin);
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(user, { signal: AbortSignal.timeout(2500), redirect: 'error' });
      if (response.ok && (await response.json()).result) return;
    } catch (error) {
      if (!(error instanceof TypeError || error instanceof SyntaxError) && error.name !== 'TimeoutError') throw error;
    }
    await delay(2000);
  }
  fail();
}

async function bootstrap(env) {
  const config = readVocbenchConfig(env);
  const administrator = JSON.parse(env.SAGE_T5_ST_BOOTSTRAP_JSON);
  validateAccount(administrator);
  if (config.origin.hostname !== 'vocbench.t5.sage.internal'
    || config.projects.some(entry => !entry.project.startsWith('sage-t5-'))) fail();
  if (env.SAGE_VOCBENCH_WAIT_FOR_READY === 'true') await waitForVocBench(config.origin);
  const accounts = [...config.identities, config.sealer];
  if (accounts.some(account => account.email === administrator.email || account.passwordEnv === administrator.passwordEnv)) fail();
  const admin = createSession(config.origin);
  const openOnly = env.SAGE_T5_ST_BOOTSTRAP_OPEN_ONLY === '1';
  try {
    emit('initialize');
    if (env.SAGE_T5_ST_BOOTSTRAP_NEW_INSTANCE === '1' && !openOnly) {
      const anonymous = await admin.call('Users/getUser');
      if (!anonymous || Object.keys(anonymous).length) fail();
      await admin.call('Users/registerUser', { ...userFields(env, administrator),
        clientHostAddress: config.origin.origin }, post);
    }
    await admin.login(administrator, env, true);
    if (!openOnly) {
      emit('accounts');
      const current = await admin.call('Users/listUsers');
      const allowed = new Set([administrator.email, ...accounts.map(account => account.email)]);
      if (!Array.isArray(current) || current.some(user => !allowed.has(user.email))) fail();
      for (const account of accounts) {
        if (!current.some(user => user.email === account.email)) {
          await admin.call('Users/createUser', userFields(env, account), post);
        }
      }
    }
    emit('projects');
    for (const project of config.projects) await setupProject(admin, project, config, openOnly);
    if (!openOnly) {
      emit('identity-check');
      const seen = new Set();
      for (const account of accounts) {
        const client = createSession(config.origin);
        try {
          const user = await client.login(account, env);
          if (seen.has(user.iri)) fail();
          seen.add(user.iri);
          for (const project of config.projects.filter(entry => hasProject(account, entry.project))) {
            await checkProject(client, project);
          }
        } finally {
          await client.close();
        }
      }
    }
    emit('ready');
  } finally {
    await admin.close();
  }
}

try {
  await bootstrap(process.env);
} catch {
  console.error(JSON.stringify({ event: 't5.bootstrap', stage: 'failed' }));
  process.exitCode = 1;
}
