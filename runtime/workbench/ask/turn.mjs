import { randomUUID } from 'node:crypto';
import { permitted } from '../authz/identity.mjs';
import { fail } from '../errors.mjs';

import { runReleaseTurn } from './result.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// plant is null for a Context without a row-level dimension: the turn then covers the whole Context.
const scopeKey = ({ domain, plant }) => domain.id + '/' + (plant ?? '');
const ttl = 15 * 60 * 1000;
const capacity = 500;

export function checkTurnRequest({ conversationId, optionId }) {
  if ((conversationId !== undefined && (typeof conversationId !== 'string' || !uuid.test(conversationId)))
    || (optionId !== undefined && (conversationId === undefined || typeof optionId !== 'string' || !uuid.test(optionId)))) {
    fail('BAD_REQUEST');
  }
}

export function conversationStore(now = Date.now) {
  const entries = new Map();
  return {
    begin(request, { issuer, subject }) {
      checkTurnRequest(request);
      const { conversationId } = request;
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
        semantic: state.semantic,
        done(update = {}) {
          Object.assign(state, update, { busy: false, expires: now() + ttl });
        }
      };
    }
  };
}

export const runAskTurn = input => runReleaseTurn({ ...input, fail });

export function resolveAskScope({ catalog, grants, question, turn, optionId, matchScope, plantAccess }) {
  const authorized = catalog.domains.flatMap(domain =>
    domain.plants?.length === 0 ? permitted(grants, domain.id, 'ask') ? [{ domain, plant: null }] : []
      : plantAccess(grants, domain.id, 'ask').map(plant => ({ domain, plant })));
  const { domains, plants } = matchScope(question);
  const matchesScope = ({ domain, plant }, selectedDomains, selectedPlants) =>
    (!selectedDomains.length || selectedDomains.some(item => item.id === domain.id))
    && (plant === null || !selectedPlants.length || selectedPlants.some(item => item.id === plant));
  const explicit = authorized.filter(scope => matchesScope(scope, domains, plants));
  // Without a dimension the name of a plant is an ordinary word, in a question about that Context or a follow-up to it.
  const whole = explicit.some(scope => scope.plant === null && (domains.length || scopeKey(scope) === turn.selected));
  if (!explicit.length || domains.some(domain => !explicit.some(item => item.domain.id === domain.id))
    || (!whole && plants.some(({ id }) => !explicit.some(item => item.plant === id)))) fail('FORBIDDEN');

  const clauses = question.split(/以及|还有|和|；|;|\band\b/i).map(matchScope);
  const separateScopes = clauses.length > 1 && clauses.every(clause => clause.domains.length === 1 && clause.plants.length === 1);
  const paired = separateScopes
    ? clauses.map(clause => explicit.find(scope => matchesScope(scope, clause.domains, clause.plants))) : explicit;
  if (paired.some(scope => !scope)) fail('FORBIDDEN');
  const matched = [...new Map(paired.map(scope => [scopeKey(scope), scope])).values()];
  if (turn.pending) {
    const known = turn.pending.options;
    const candidates = known.filter(({ scope }) => matched.some(item => scopeKey(scope) === scopeKey(item))
      && (optionId || domains.length || !plants.length || scope.plant !== null));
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
      return { scope: matched.find(item => scopeKey(item) === scopeKey(chosen.scope)), question: turn.pending.question, reusedQuestion: true };
    }
  } else if (optionId) fail('BAD_REQUEST');
  // A follow-up that names only plants, such as "那华南呢？", stays in the domain of the last semantic answer.
  if (turn.semantic && !domains.length && plants.length) {
    const scopes = matched.filter(({ domain }) => domain.id === turn.semantic.domainId);
    if (scopes.length) return scopes.length === 1 ? { scope: scopes[0], question } : { scopes, question };
  }
  const prior = turn.selected && matched.find(item => scopeKey(item) === turn.selected);
  if (prior && (!domains.length || !plants.length)) return { scope: prior, question };
  if (turn.selected && !domains.length && !plants.length && !prior) fail('FORBIDDEN');
  if (!domains.length) return { scopes: [], question };
  return matched.length === 1 ? { scope: matched[0], question } : { scopes: matched, question };
}

export function clarificationOptions(scopes, plantName) {
  // Conversations are stored as JSON, so an option keeps only the keys of its scope.
  return scopes.map(scope => ({ scope: { domain: { id: scope.domain.id }, plant: scope.plant }, optionId: randomUUID(),
    contextId: scope.domain.id, contextName: scope.domain.name, plant: scope.plant,
    plantName: scope.plant === null ? null : plantName(scope.plant) }));
}

const recentQuestions = 3;
const questionChars = 500;
const summaryBytes = 8 * 1024;

// What the next question of a conversation may refer to. The size stays below the request limit of the agent.
export function semanticSummary({ domainId, revision, question, sql, rowCount, previous }) {
  const questions = [...previous?.questions ?? [], question.slice(0, questionChars)].slice(-recentQuestions);
  const summary = { domainId, revision, questions, sql, rowCount };
  return Buffer.byteLength(JSON.stringify(summary)) <= summaryBytes ? summary : { domainId, revision, questions };
}

// SQL of another revision may read tables that are no longer approved.
export function semanticPrevious(summary, domainId, revision) {
  if (summary?.domainId !== domainId) return undefined;
  const { questions, sql, rowCount } = summary;
  return { questions, ...(sql && summary.revision === revision ? { sql, rowCount } : {}) };
}

export { scopeKey };
