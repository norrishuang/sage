const intents = ['stock', 'demand', 'shortage', 'shortage_count', 'bom', 'supply'];
const quantities = intents.slice(0, 4);
const componentId = /^[A-Z0-9][A-Z0-9-]{0,39}$/;
const acceptedModelStatus = ['fixed', 'used', 'fallback'];
const reference = ({ toolId, toolKind, revision, ...details }, manifest) => ({
  toolId, toolKind, revision, snapshotId: manifest.scope.snapshotId, dataAsOf: manifest.scope.dataAsOf, ...details
});


function unavailable(code) {
  throw new Error(code);
}

function businessDate(value) {
  return typeof value === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
}

function verifyPlan(plan, domainId, fail) {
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

function numericFacts(row, fail) {
  if (!row) return null;
  const { stockUnits: stock, availableUnits: available, demandUnits: demand,
    shortageUnits: shortage, shortageComponents } = row;
  if ([stock, available, demand, shortage, shortageComponents].some(value => !Number.isSafeInteger(value) || value < 0)) {
    fail('TOOL_UNAVAILABLE');
  }
  return { stock, available, demand, shortage, shortageComponents };
}

function manifestEvidence(manifest, operationId, details, fail) {
  const tool = manifest.tools.find(tool => tool.operationId === operationId);
  if (!tool) fail('TOOL_UNAVAILABLE');
  return reference({ toolId: tool.id, toolKind: tool.kind, revision: tool.revision, ...details }, manifest);
}

export async function runReleaseTurn({ agent, t7, t8, manifest, plant, plantName, grants, question, previous,
  requestId, trace, preview, useModel, sqlEvidence = {}, fail = unavailable }) {
  const { domainId, scope: { snapshotId, dataAsOf } } = manifest;
  trace.agent = { backend: 'agentcore', phases: [], invocations: [] };
  const planned = await agent({ action: 'plan', question, contextId: domainId, plant, requestId, previous, useModel });
  const plan = verifyPlan(planned.plan, domainId, fail);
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
    facts.metrics = numericFacts(rows[0], fail);
    const details = { label: sqlEvidence.inventory ? 'Athena 补货指标' : 'Cube 补货指标', ...sqlEvidence.inventory, source: provenance.source,
      ...(facts.metrics ? { metrics: facts.metrics } : {}), records: rows.length };
    evidence.push(manifest.kind === 'product'
      ? manifestEvidence(manifest, sqlEvidence.inventory ? 'component-detail' : metricsOperation, details, fail)
      : reference({ toolId: 'cube-replenishment-summary', toolKind: 'cube', revision: provenance.modelRevision, ...details }, manifest));
  }
  if (inventory) {
    const rows = await t8.queryInventory(context);
    const row = rows.find(item => item.component === component);
    facts.inventory = numericFacts(row, fail);
    evidence.push(manifestEvidence(manifest, 'component-detail', { label: sqlEvidence.inventory ? 'Athena 库存与七天净需求' : 'Ontop 库存与七天净需求', ...sqlEvidence.inventory,
      source: manifest.sources[0].binding, component, ...(row ? { recordId: row.rowId, inventory: facts.inventory } : {}) }, fail));
    if (metrics && (Boolean(rows.length) !== Boolean(facts.metrics) || (rows.length &&
      Object.keys(facts.metrics).some(key => rows.reduce((sum, item) => sum + numericFacts(item, fail)[key], 0) !== facts.metrics[key])))) {
      fail('TOOL_UNAVAILABLE');
    }
  }
  if (supply || bom) {
    const result = await t8.querySupply(context);
    const selected = result.rows.filter(row => row.component_id === component);
    const details = { label: sqlEvidence.supply ? 'Athena 供应与物料清单' : 'Ontop 供应与物料清单', ...sqlEvidence.supply, source: result.source, sourceDataSha256: result.dataSha256 };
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
    evidence.push(manifestEvidence(manifest, 'supply-detail', details, fail));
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
