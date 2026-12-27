import { randomUUID } from 'node:crypto';
import { fail } from './t4-aws.mjs';

const intents = ['stock', 'demand', 'shortage', 'shortage_count', 'bom', 'supply'];
const quantities = intents.slice(0, 4);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const componentId = /^[A-Z0-9][A-Z0-9-]{0,39}$/;
const acceptedModelStatus = ['fixed', 'used', 'fallback'];
const scopeKey = ({ domain, plant }) => domain.id + '/' + plant;
const ttl = 15 * 60 * 1000;
const capacity = 500;
const reference = ({ toolId, toolKind, revision, ...details }, manifest) => ({
  toolId, toolKind, revision, snapshotId: manifest.scope.snapshotId, dataAsOf: manifest.scope.dataAsOf, ...details
});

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

function businessDate(value) {
  return typeof value === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
}

function verifyPlan(plan, domainId) {
  const allowed = domainId === 'quality' ? ['quality'] : intents;
  if (!['ready', 'clarification_required'].includes(plan?.status) || !Array.isArray(plan.intents)
    || new Set(plan.intents).size !== plan.intents.length || plan.intents.some(intent => !allowed.includes(intent))
    || (plan.component !== undefined && (typeof plan.component !== 'string' || !componentId.test(plan.component)))
    || (plan.businessDate !== undefined && !businessDate(plan.businessDate))
    || !acceptedModelStatus.includes(plan.modelStatus)
    || (plan.status === 'ready' && !plan.intents.length)
    || (plan.status === 'ready' && plan.intents.some(intent => intent === 'bom' || intent === 'supply') && !plan.component)
    || (plan.status === 'clarification_required' && (typeof plan.clarification !== 'string'
      || !plan.clarification.trim() || plan.clarification.length > 300))) fail('TOOL_UNAVAILABLE');
  const { status, intents: requested, component, businessDate: date, clarification, modelStatus } = plan;
  return { status, intents: requested, component, businessDate: date, clarification, modelStatus };
}

const applicable = (row, date) => row.valid_from <= date && row.valid_to >= date;
function supplyFacts(rows, date, sop) {
  const qualifications = rows.filter(row => row.record_kind === 'qualification');
  const quotes = rows.filter(row => row.record_kind === 'quote');
  const eligible = [];
  const missing = new Set();
  const details = qualifications.map(row => {
    const current = applicable(row, date);
    const currentQuotes = quotes.filter(quote => quote.supplier_id === row.supplier_id && applicable(quote, date));
    if (current && currentQuotes.length) {
      for (const quote of currentQuotes) {
        eligible.push({ supplierId: row.supplier_id, name: row.supplier_name, qualificationId: row.record_id,
          quoteId: quote.record_id, version: quote.quote_version, price: quote.unit_price_cny, currency: 'CNY' });
      }
    }
    if (current && !currentQuotes.length) missing.add('quote');
    return { recordId: row.record_id, supplierId: row.supplier_id, supplierName: row.supplier_name,
      validFrom: row.valid_from, validTo: row.valid_to, applicable: current };
  });
  if (!qualifications.some(row => applicable(row, date))
    || quotes.some(quote => applicable(quote, date) && !qualifications.some(row =>
      row.supplier_id === quote.supplier_id && applicable(row, date)))) missing.add('qualification');
  if (!quotes.some(row => applicable(row, date))) missing.add('quote');
  return {
    facts: { eligible, missing: [...missing], sopClause: sop.clause },
    details: { qualifications: details, quotes: quotes.map(row => ({
      recordId: row.record_id, supplierId: row.supplier_id, validFrom: row.valid_from, validTo: row.valid_to,
      version: row.quote_version, price: row.unit_price_cny, currency: 'CNY', applicable: applicable(row, date)
    })), sop }
  };
}

function numericFacts(row) {
  if (!row) return null;
  const { stockUnits: stock, availableUnits: available, demandUnits: demand,
    shortageUnits: shortage, shortageComponents } = row;
  if ([stock, available, demand, shortage, shortageComponents].some(value => !Number.isSafeInteger(value) || value < 0)) {
    fail('TOOL_UNAVAILABLE');
  }
  return { stock, available, demand, shortage, shortageComponents };
}

function manifestEvidence(manifest, operationId, details) {
  const tool = manifest.tools.find(tool => tool.operationId === operationId);
  if (!tool) fail('TOOL_UNAVAILABLE');
  return reference({ toolId: tool.id, toolKind: tool.kind, revision: tool.revision, ...details }, manifest);
}

export async function runT9Turn({ agent, t7, t8, manifest, plant, plantName, grants, question, previous,
  requestId, trace, preview, useModel }) {
  const { domainId, scope: { snapshotId, dataAsOf } } = manifest;
  trace.agent = { backend: 'agentcore', phases: [], invocations: [] };
  const planned = await agent({ action: 'plan', question, domainId, plant, requestId, previous, useModel });
  const plan = verifyPlan(planned.plan, domainId);
  trace.agent.phases.push('plan');
  if (planned.invocationRequestId) trace.agent.invocations.push({ phase: 'plan', requestId: planned.invocationRequestId });
  trace.agent.modelStatus = plan.modelStatus;
  const { intents: requested, component } = plan;
  const planHistory = { intents: requested, component, businessDate: plan.businessDate };
  if (plan.status === 'clarification_required') {
    return { result: { status: plan.status, clarification: plan.clarification, options: [] }, planHistory };
  }
  if (plan.businessDate && plan.businessDate !== dataAsOf.slice(0, 10)) {
    return { result: { status: 'clarification_required', clarification: '当前已发布的数据时点为 '
      + dataAsOf + '。请用该日期重新提问。', options: [] }, planHistory: { ...planHistory, businessDate: undefined } };
  }

  const metrics = requested.some(intent => intent === 'shortage_count' || (!component && quantities.includes(intent)));
  const inventory = Boolean(component && requested.some(intent => quantities.includes(intent) && intent !== 'shortage_count'));
  const supply = requested.includes('supply');
  const bom = requested.includes('bom');
  if (domainId !== 'replenishment' || (!metrics && !inventory && !supply && !bom)) fail('NO_ACTIVE_RELEASE');
  if (manifest.kind !== 'product' && (inventory || supply || bom || preview || !t7?.enabled(domainId))) fail('NO_ACTIVE_RELEASE');
  if ((supply || bom) && !manifest.tools.some(tool => tool.operationId === 'supply-detail')) fail('NO_ACTIVE_RELEASE');

  const context = { manifest, plant, requestId };
  const evidence = [];
  const facts = { plantName, dataAsOf };
  const metricsOperation = 'replenishment-summary';
  if (metrics) {
    const query = preview ? t8.queryMetrics({ ...context, payload: {} })
      : t7.runAgentTool({ ...context, grants, domainId, snapshotId }, {});
    const result = await query;
    const { rows, provenance } = result;
    if (result.plant !== plant || result.domainId !== domainId || result.snapshotId !== snapshotId
      || result.dataAsOf !== dataAsOf || !Array.isArray(rows) || rows.length > 1
      || (rows.length ? result.status !== 'answered' || rows[0].plant !== plant : result.status !== 'no_records')
      || !provenance?.source || provenance.definitionReleaseId !== manifest.releaseId
      || provenance.definitionContentSha256 !== manifest.contentSha256) fail('TOOL_UNAVAILABLE');
    facts.metrics = numericFacts(rows[0]);
    const details = { label: 'Cube 补货指标', source: provenance.source,
      ...(facts.metrics ? { metrics: facts.metrics } : {}), records: rows.length };
    evidence.push(manifest.kind === 'product'
      ? manifestEvidence(manifest, metricsOperation, details)
      : reference({ toolId: 'cube-replenishment-summary', toolKind: 'cube', revision: provenance.modelRevision, ...details }, manifest));
  }
  if (inventory) {
    const rows = await t8.queryInventory(context);
    const row = rows.find(item => item.component === component);
    facts.inventory = numericFacts(row);
    evidence.push(manifestEvidence(manifest, 'component-detail', { label: 'Ontop 库存与七天净需求',
      source: manifest.sources[0].binding, component, ...(row ? { recordId: row.rowId, inventory: facts.inventory } : {}) }));
    if (metrics && (Boolean(rows.length) !== Boolean(facts.metrics) || (rows.length &&
      Object.keys(facts.metrics).some(key => rows.reduce((sum, item) => sum + numericFacts(item)[key], 0) !== facts.metrics[key])))) {
      fail('TOOL_UNAVAILABLE');
    }
  }
  if (supply || bom) {
    const result = await t8.querySupply(context);
    const selected = result.rows.filter(row => row.component_id === component);
    const details = { label: 'Ontop 供应与物料清单', source: result.source, sourceDataSha256: result.dataSha256 };
    if (bom) {
      const links = selected.filter(row => row.record_kind === 'bom');
      const distinct = new Map(links.map(row => [row.product_id, { productId: row.product_id, name: row.product_name }]));
      facts.bom = [...distinct.values()];
      details.bom = links.map(row => ({ recordId: row.record_id, productId: row.product_id, productName: row.product_name }));
    }
    if (supply) {
      const date = plan.businessDate ?? dataAsOf.slice(0, 10);
      const applicable = supplyFacts(selected, date, result.sop);
      facts.supply = applicable.facts;
      Object.assign(details, applicable.details, { businessDate: date });
    }
    evidence.push(manifestEvidence(manifest, 'supply-detail', details));
  }

  const expected = facts.metrics || facts.inventory || facts.bom?.length || facts.supply?.eligible.length
    ? 'answered' : 'no_records';
  const rendered = await agent({ action: 'render', plan, facts, requestId, plant });
  if (rendered.result?.status !== expected || typeof rendered.result.answer !== 'string'
    || !rendered.result.answer.trim() || rendered.result.answer.length > 32000) fail('TOOL_UNAVAILABLE');
  trace.agent.phases.push('render');
  if (rendered.invocationRequestId) trace.agent.invocations.push({ phase: 'render', requestId: rendered.invocationRequestId });
  const numeric = facts.inventory ?? facts.metrics;
  const numbers = numeric ? { stock: numeric.stock, available: numeric.available, demand: numeric.demand,
    shortage: numeric.shortage, ...(metrics ? { affected: facts.metrics?.shortageComponents } : {}), unit: '件' } : undefined;
  return { result: { status: expected, answer: rendered.result.answer, dataAsOf, snapshotId, mode: 'agentcore',
    evidence, ...(numbers ? { numbers } : {}) }, planHistory };
}

export function resolveT9Scope({ catalog, grants, question, turn, optionId, matching, plantAccess }) {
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
