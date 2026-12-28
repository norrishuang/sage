import { randomUUID } from 'node:crypto';
import { fail } from '../errors.mjs';

import { runReleaseTurn } from './result.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const scopeKey = ({ domain, plant }) => domain.id + '/' + plant;
const ttl = 15 * 60 * 1000;
const capacity = 500;

export function conversationStore(now = Date.now) {
  const entries = new Map();
  return {
    begin({ conversationId, optionId }, { issuer, subject }) {
      if ((conversationId !== undefined && (typeof conversationId !== 'string' || !uuid.test(conversationId)))
        || (optionId !== undefined && (conversationId === undefined || typeof optionId !== 'string' || !uuid.test(optionId)))) {
        fail('BAD_REQUEST');
      }
      const id = conversationId ?? randomUUID();
      const time = now();
      for (const [key, state] of entries) {
        if (!state.busy && state.expires <= time) entries.delete(key);
      }
      let state = entries.get(id);
      if (conversationId !== undefined && (!state || state.issuer !== issuer || state.subject !== subject)) {
        fail('CONVERSATION_EXPIRED');
      }
      if (state?.busy) fail('CONVERSATION_BUSY');
      if (!state) {
        if (entries.size >= capacity) {
          const evict = [...entries].find(([, value]) => !value.busy);
          if (!evict) fail('CONVERSATION_BUSY');
          entries.delete(evict[0]);
        }
        state = { issuer, subject };
      }
      state.busy = true;
      entries.delete(id);
      entries.set(id, state);
      return {
        id,
        pending: state.pending,
        selected: state.selected,
        previous: state.previous,
        done(update = {}) {
          Object.assign(state, update, { busy: false, expires: now() + ttl });
        }
      };
    }
  };
}

export const runAskTurn = input => runReleaseTurn({ ...input, fail });

export function resolveAskScope({ catalog, grants, question, turn, optionId, matching, plantAccess }) {
  const authorized = catalog.domains.flatMap(domain =>
    plantAccess(grants, domain.id, 'ask').map(plant => ({ domain, plant })));
  const domains = matching(catalog.domains, question);
  const plants = matching(catalog.plants, question);
  const matchesScope = ({ domain, plant }, selectedDomains, selectedPlants) =>
    (!selectedDomains.length || selectedDomains.includes(domain))
    && (!selectedPlants.length || selectedPlants.some(item => item.id === plant));
  const explicit = authorized.filter(scope => matchesScope(scope, domains, plants));
  if (!explicit.length || domains.some(domain => !explicit.some(item => item.domain === domain))
    || plants.some(({ id }) => !explicit.some(item => item.plant === id))) fail('FORBIDDEN');

  const clauses = question.split(/以及|还有|和|；|;|\band\b/i).map(clause => ({
    domains: matching(catalog.domains, clause), plants: matching(catalog.plants, clause)
  }));
  const separateScopes = clauses.length > 1 && clauses.every(clause => clause.domains.length === 1 && clause.plants.length === 1);
  const paired = separateScopes
    ? clauses.map(clause => explicit.find(scope => matchesScope(scope, clause.domains, clause.plants))) : explicit;
  if (paired.some(scope => !scope)) fail('FORBIDDEN');
  const matched = [...new Map(paired.map(scope => [scopeKey(scope), scope])).values()];
  if (turn.pending) {
    const known = turn.pending.options;
    const candidates = known.filter(({ scope }) => matched.some(item => scopeKey(scope) === scopeKey(item)));
    let remaining = question.toLowerCase();
    for (const item of [...domains, ...plants]) {
      for (const name of [item.name, ...item.aliases]) remaining = remaining.replaceAll(name.toLowerCase(), '');
    }
    const scopeReply = /^[\s\p{P}]*$/u.test(remaining);
    const chosen = optionId ? known.find(item => item.optionId === optionId)
      : scopeReply && candidates.length === 1 && (domains.length || plants.length) ? candidates[0] : undefined;
    if (optionId && !chosen) fail('BAD_REQUEST');
    if (chosen) {
      if (!candidates.includes(chosen)) fail('FORBIDDEN');
      return { scope: chosen.scope, question: turn.pending.question, reusedQuestion: true };
    }
  } else if (optionId) fail('BAD_REQUEST');
  const prior = turn.selected && matched.find(item => scopeKey(item) === turn.selected);
  if (prior && (!domains.length || !plants.length)) return { scope: prior, question };
  if (turn.selected && !domains.length && !plants.length && !prior) fail('FORBIDDEN');
  if (!domains.length) return { scopes: [], question };
  return matched.length === 1 ? { scope: matched[0], question } : { scopes: matched, question };
}

export function clarificationOptions(scopes, plantName) {
  return scopes.map(scope => ({ scope, optionId: randomUUID(),
    domainId: scope.domain.id, domainName: scope.domain.name, plant: scope.plant, plantName: plantName(scope.plant) }));
}

export { scopeKey };
