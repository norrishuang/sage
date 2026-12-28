// Installs the bundled demo model as the first approved revision of a domain, so a new deployment can answer questions.
import { existsSync } from 'node:fs';
import { SageError } from '../errors.mjs';
import { loadSemanticModel, withDatabase } from './model.mjs';

const actor = { issuer: 'urn:sage', subject: 'demo-bootstrap' };
// The image places the model beside the application. A source checkout has it in the repository fixtures.
const locations = ['../demo/semantic-model.json', '../../../fixtures/demo/replenishment/semantic-model.json']
  .map(path => new URL(path, import.meta.url));
const waitMs = 15_000;
const retryMs = 30_000;

function readDemo(json, catalog) {
  let value;
  try { value = JSON.parse(json); } catch { throw new Error('Demo semantic model configuration is invalid'); }
  if (!catalog.domains.some(({ id }) => id === value?.domainId) || typeof value.database !== 'string'
    || !/^[a-z_][a-z0-9_]{0,127}$/.test(value.database)) throw new Error('Demo semantic model configuration is invalid');
  return value;
}

// Returns the semantic service with an installation that runs at start-up and again on use after a failure.
export function withDemoModel(semantic, { json, catalog, audit = () => {}, now = Date.now }) {
  if (!semantic) throw new Error('The demo semantic model requires semantic model storage');
  const { domainId, database } = readDemo(json, catalog);
  let done = false;
  let running;
  let failures = 0;
  let failedAt;

  async function install() {
    const record = { event: 'sage.semantic.bootstrap', domainId };
    try {
      await null; // Keeps createApp synchronous work short and lets start() store this promise first.
      const model = withDatabase(loadSemanticModel(locations.find(existsSync) ?? locations[0]), database);
      const { installed, approved } = await semantic.bootstrap({ domainId, model, actor, event: 'bootstrap.demo' });
      done = true;
      audit({ ...record, outcome: installed ? 'installed' : 'already_approved', revision: approved.revision });
    } catch (error) {
      failures += 1;
      failedAt = now();
      audit({ ...record, outcome: 'failed', errorCode: error instanceof SageError ? error.code : 'BOOTSTRAP_FAILED',
        ...(Array.isArray(error.details) ? { details: error.details.slice(0, 10) } : {}) });
    } finally {
      running = undefined;
    }
  }

  // The first use after a failed start retries at once. Later retries are spaced out.
  function start() {
    if (done || (failures > 1 && now() - failedAt < retryMs)) return undefined;
    return running ??= install();
  }

  // Requests wait for a running installation for a limited time, then continue without it.
  async function ready() {
    const installation = start();
    if (!installation) return;
    let timer;
    await Promise.race([installation, new Promise(resolve => { timer = setTimeout(resolve, waitMs); })]);
    clearTimeout(timer);
  }

  start();
  return {
    ...semantic,
    async approved(id) {
      const approved = await semantic.approved(id);
      if (approved || id !== domainId || done) return approved;
      await ready();
      return semantic.approved(id);
    },
    async handle(input) {
      if (input.action === 'semantic.state' && input.domainId === domainId) await ready();
      return semantic.handle(input);
    }
  };
}
