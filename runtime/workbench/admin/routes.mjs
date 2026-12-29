// Self-service administration: managed Contexts (business domains), their Glue sources and grants, and the governed documents of
// every domain. server.mjs authenticates, checks the permission of each route and reads the body; this module does the
// rest and reports what the audit record should say.
import { S3Client } from '@aws-sdk/client-s3';
import { fail } from '../errors.mjs';
import { publicNames } from '../public-names.mjs';
import { permits } from '../authz/identity.mjs';
import { createCatalogStore, createS3Document, readSourceInput } from './catalog-store.mjs';
import { createEffectiveCatalog } from './effective.mjs';
import { createGlueBrowser } from './glue-browser.mjs';
import { createDocumentStore, createS3Objects } from '../documents/store.mjs';

const database = '([a-z_][a-z0-9_]{0,127})';
const domain = '([a-z][a-z0-9-]{0,63})';
const write = ['operationId', 'expectedVersion'];
// scope: "any" needs catalog.admin on some Context, "static" a static (deployment) admin grant, "context" catalog.admin
// on the Context of the path or a static admin grant.
const adminRoutes = [
  ['GET', '/v1/admin/catalog', 'admin.catalog.read', 'any'],
  ['POST', '/v1/admin/contexts', 'admin.context.create', 'static', [...write, 'context', 'plants']],
  ['PUT', `/v1/admin/contexts/${domain}`, 'admin.context.update', 'context', [...write, 'context', 'plants']],
  ['POST', `/v1/admin/contexts/${domain}/archive`, 'admin.context.archive', 'context', write],
  ['PUT', `/v1/admin/contexts/${domain}/grants`, 'admin.context.grants', 'context', [...write, 'grants']],
  ['GET', '/v1/admin/glue/databases', 'admin.glue.databases', 'any'],
  ['GET', `/v1/admin/glue/databases/${database}/tables`, 'admin.glue.tables', 'any'],
  ['POST', `/v1/admin/contexts/${domain}/sources`, 'admin.source.attach', 'context', [...write, 'source']],
  ['POST', `/v1/admin/contexts/${domain}/sources/${database}/check`, 'admin.source.check', 'context', ['operationId', 'expectedVersion'], true],
  ['DELETE', `/v1/admin/contexts/${domain}/sources/${database}`, 'admin.source.remove', 'context', write]
].map(([method, path, action, scope, fields = null, optionalBody = false]) =>
  ({ method, path: new RegExp('^' + path + '$'), action, scope, fields, optionalBody }));

const documentRoutes = [
  ['GET', 'documents', 'documents.list', 'ontologies.read'],
  ['POST', 'documents', 'documents.upload', 'ontologies.write', ['operationId', 'document']],
  ['GET', 'documents/([a-z][a-z0-9-]{0,63})/revisions/([1-9][0-9]{0,5})', 'documents.revision', 'ontologies.read']
].map(([method, tail, action, permission, fields = null]) => ({ method, path: new RegExp('^' + tail + '$'), action, permission, fields }));

export const documentBodyLimit = 1024 * 1024;

export function matchAdminRoute(method, pathname) {
  for (const route of adminRoutes) {
    const match = route.path.exec(pathname);
    if (match && route.method === method) return { ...route, params: match.slice(1) };
  }
  // A known path with another method is not found, like every other unknown route.
  return null;
}

export function matchDocumentRoute(method, tail) {
  for (const route of documentRoutes) {
    const match = route.path.exec(tail);
    if (match && route.method === method) return { ...route, params: match.slice(1) };
  }
  return null;
}

// Whether the caller may use an admin route. staticGrants come from the deployment configuration only.
export function adminAllowed(route, { grants, staticGrants }) {
  const admin = list => list.some(grant => permits(grant, 'catalog.admin'));
  if (route.scope === 'any') return admin(grants);
  if (route.scope === 'static') return admin(staticGrants);
  const [domainId] = route.params;
  return admin(staticGrants) || grants.some(grant => grant.domainId === domainId && permits(grant, 'catalog.admin'));
}

// registry: the static catalog. accessGroups: the configured access groups. staticSemantic(domainId): the static
// semantic configuration of a domain. dependencies: { document, objects, glue, lakeformation, s3, now } for tests.
export function configureAdmin({ env, registry, accessGroups, staticSemantic = () => undefined, dependencies = {}, onError }) {
  const { catalog: staticCatalog, scopeCatalog = staticCatalog } = registry;
  const bucket = env.SAGE_SEMANTIC_BUCKET;
  const s3 = dependencies.s3 ?? (bucket && (!dependencies.document || !dependencies.objects) ? new S3Client({ maxAttempts: 2 }) : undefined);
  const document = dependencies.document ?? (bucket ? createS3Document({ bucket, key: 'admin/catalog.json', client: s3 }) : undefined);
  const objects = dependencies.objects ?? (bucket ? createS3Objects({ bucket, client: s3 }) : undefined);
  const now = dependencies.now ?? (() => new Date());
  const accessGroupIds = accessGroups.map(({ id }) => id);
  const store = document && createCatalogStore({ document, staticCatalog, accessGroupIds, now });
  const effective = createEffectiveCatalog({ staticCatalog, scopeCatalog, accessGroups, store, onError,
    ...(dependencies.ttlMs !== undefined ? { ttlMs: dependencies.ttlMs } : {}) });
  const documents = objects && createDocumentStore({ objects, now });
  const roleArn = env.SAGE_WORKBENCH_ROLE_ARN;
  const browser = dependencies.browser ?? ((roleArn || dependencies.glue) ? createGlueBrowser({ roleArn,
    catalogId: env.SAGE_AWS_ACCOUNT_ID, grantOption: accessGroups.length > 0,
    ...(dependencies.glue ? { glue: dependencies.glue } : {}), ...(dependencies.lakeformation ? { lakeformation: dependencies.lakeformation } : {}) })
    : undefined);

  const required = value => value ?? fail('NOT_IMPLEMENTED');

  function staticDomains() {
    const groupGrants = domainId => accessGroups.flatMap(group => group.grants.filter(grant => grant.domainId === domainId)
      .map(({ role, plants }) => ({ principal: { type: 'group', id: group.id }, role, plants })));
    return staticCatalog.domains.map(({ id, name, aliases, plants }) => {
      const config = staticSemantic(id);
      return { id, name, aliases, plants, managed: false, archived: false, scope: config?.scopes?.[0]
        ? { id: config.scopes[0].id, label: config.scopes[0].label } : null,
      sources: (config?.sources ?? []).map(({ access, ...source }) => source), grants: groupGrants(id) };
    });
  }

  async function catalogView() {
    const state = store ? await store.read() : { version: 0, plants: [], domains: [], history: [] };
    return { version: state.version,
      contexts: [...staticDomains(), ...state.domains.map(item => ({ ...item, managed: true }))],
      plants: [...staticCatalog.plants.map(plant => ({ ...plant, managed: false })),
        ...state.plants.map(plant => ({ ...plant, managed: true }))],
      accessGroups: accessGroups.map(({ id, idpGroups }) => ({ id, idpGroups })),
      history: publicNames(state.history.slice(-50).toReversed()) };
  }

  const assessment = ({ access, checkedAt, instructions }) => ({ access, checkedAt, ...(instructions ? { instructions } : {}) });

  const actions = {
    'admin.catalog.read': () => catalogView(),
    'admin.glue.databases': () => required(browser).listDatabases(),
    'admin.glue.tables': ({ params: [name] }) => required(browser).listTables(name),
    'admin.context.create': ({ actor, payload: { context, ...payload } }) =>
      required(store).createDomain({ actor, domain: context, ...payload }),
    'admin.context.update': ({ actor, payload: { context, ...payload }, params: [domainId] }) =>
      required(store).updateDomain({ actor, domainId, domain: context, ...payload }),
    'admin.context.archive': ({ actor, payload, params: [domainId] }) => required(store).archiveDomain({ actor, domainId, ...payload }),
    'admin.context.grants': ({ actor, payload, params: [domainId] }) => required(store).setGrants({ actor, domainId, ...payload }),
    async 'admin.source.attach'({ actor, payload, params: [domainId] }) {
      required(store);
      const source = readSourceInput(payload.source);
      const { operationId, expectedVersion } = payload;
      // Replays and stale versions end here, before any Lake Formation grant.
      const checked = await store.precheck({ operationId, expectedVersion, domainId,
        request: { action: 'source.attach', domainId, source: payload.source } });
      if (checked.replay) return checked.replay;
      if (checked.domain.sources.some(item => item.database === source.database)) fail('SOURCE_EXISTS');
      const result = await required(browser).assess(source.database, { grant: true });
      return store.attachSource({ actor, operationId, expectedVersion, domainId, source: payload.source,
        assessment: assessment(result) });
    },
    async 'admin.source.check'({ actor, params: [domainId, name] }) {
      const record = await required(store).domain(domainId);
      if (!record.sources.some(item => item.database === name)) fail('NOT_FOUND');
      const result = await required(browser).assess(name, { grant: true });
      return store.recordSourceCheck({ actor, domainId, database: name, assessment: assessment(result) });
    },
    'admin.source.remove': ({ actor, payload, params: [domainId, name] }) =>
      required(store).removeSource({ actor, domainId, database: name, ...payload }),
    'documents.list': async ({ domainId }) => ({ documents: await required(documents).list(domainId) }),
    'documents.upload': ({ domainId, actor, payload }) => required(documents).put({ domainId, actor, ...payload }),
    'documents.revision': ({ domainId, params: [documentId, number] }) => required(documents).revision(domainId, documentId, Number(number))
  };

  return {
    effective,
    documents,
    store,
    browser,
    async handle({ action, ...input }) {
      // Stored results and replays keep the internal key, so the rename happens here for both.
      const { domain: context, ...result } = await actions[action](input);
      if (action.startsWith('admin.') && !['admin.catalog.read', 'admin.glue.databases', 'admin.glue.tables'].includes(action)) {
        effective.invalidate();
      }
      return { ...result, ...(context ? { context } : {}) };
    }
  };
}
