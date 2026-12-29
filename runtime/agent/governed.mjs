const intents = {
  stock: /库存|可用|现货|在库|存货|\bstock\b|\binventory\b|\bavailable\b/i,
  demand: /需求|用量|需要多少|\bdemand\b/i,
  shortage: /缺口|缺料|缺[多几]|还缺|短缺|补货|补多少|\bshortages?\b|\breplenishment\b/i,
  shortage_count: /缺[^，。？！]{0,12}(?:几种|多少种|几个(?:组件)?|多少个组件|组件数)|(?:几种|多少种|几个组件|多少个组件|组件数)[^，。？！]{0,12}缺|\bhow many (?:components|items)\b|\bshortage count\b/i,
  bom: /成品|影响|物料清单|用在哪|涉及产品|\bbom\b|\bfinished products?\b/i,
  supply: /供应商|谁.{0,5}(?:供货|补货|供应)|哪.{0,5}(?:供货|供应|资质)|供货|报价|资质|规程|采购|\bsuppliers?\b|\bquotes?\b|\bqualification\b|\bsop\b/i,
};

const replenishment = Object.keys(intents);
const quantityIntents = ['stock', 'demand', 'shortage', 'shortage_count'];
const allowedIntents = [...replenishment, 'quality'];
const componentPattern = /^[A-Z0-9][A-Z0-9-]{0,39}$/;
const isComponent = value => typeof value === 'string' && componentPattern.test(value);
const units = value => Number.isSafeInteger(value) && value >= 0 ? value + ' 件' : null;

function isBusinessDate(value) {
  if (typeof value !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function namedComponents(question) {
  const matches = question.matchAll(/(?:组件|物料(?!清单)|\bcomponent\b)\s*([a-z0-9][a-z0-9-]{0,39})(?![a-z0-9-])/gi);
  return [...new Set(Array.from(matches, match => match[1]).filter(token =>
    token === token.toUpperCase() || token.length === 1 || /[0-9-]/.test(token)).map(token => token.toUpperCase()))];
}

function referredComponent(question, previous) {
  if (!previous) return undefined;
  const bare = question.toUpperCase().match(/^([A-Z][A-Z0-9-]{0,39})\s*[?？！。.]?$/)?.[1];
  return bare && /^[A-Z](?:[-0-9][A-Z0-9-]*)?$/.test(bare) ? bare : undefined;
}

export async function planTurn({ question, contextId, previous, useModel }, model) {
  if (typeof question !== 'string' || !question.trim() || question.length > 2000 ||
      !['replenishment', 'quality'].includes(contextId) || (useModel !== undefined && typeof useModel !== 'boolean') ||
      (previous !== undefined && (!previous || typeof previous !== 'object' || Array.isArray(previous) ||
        Object.keys(previous).some(key => !['component', 'intents', 'businessDate'].includes(key)) ||
        (previous.component !== undefined && !isComponent(previous.component)) ||
        (previous.businessDate !== undefined && !isBusinessDate(previous.businessDate)) ||
        (previous.intents !== undefined && (!Array.isArray(previous.intents) ||
          previous.intents.some(intent => !allowedIntents.includes(intent))))))) return null;

  if (contextId === 'quality') return { status: 'ready', intents: ['quality'], modelStatus: 'fixed' };

  const text = question.normalize('NFKC').trim();
  const explicit = namedComponents(text);
  const replyComponent = referredComponent(text, previous);
  const ordinal = /(?:第一种|首个)(?:组件|物料)|\bfirst component\b/i.test(text) ? 'A'
    : /第二种(?:组件|物料)|\bsecond component\b/i.test(text) ? 'B' : undefined;
  const date = text.match(/(20\d{2})\s*[-年/]\s*(\d{1,2})\s*[-月/]\s*(\d{1,2})/);
  const dateReply = date && /^[日号\s?？！。.!]*$/.test(text.replace(date[0], ''));
  const followUp = Boolean(previous && (replyComponent || dateReply || /呢\s*[?？！。]?$/.test(text) ||
    /^(?:那|还有|再看|再问|它|这个|该组件|同一|也|另外|and\b|what about\b)/i.test(text)));
  const requested = replenishment.filter(intent => intents[intent].test(text));
  const inherited = followUp || explicit.length ? previous?.intents?.filter(intent => replenishment.includes(intent)) : [];
  const selected = requested.length ? requested : inherited ?? [];
  const goals = selected.length ? selected : (explicit.length || ordinal ? ['shortage'] : []);
  const businessDate = date ? [date[1], date[2].padStart(2, '0'), date[3].padStart(2, '0')].join('-')
    : followUp ? previous?.businessDate : undefined;
  let modelStatus = 'fixed';
  let component = explicit[0] ?? replyComponent ?? ordinal;
  const clarify = (message, includeComponent = false) => ({
    status: 'clarification_required', intents: goals, modelStatus, clarification: message,
    ...(includeComponent && component ? { component } : {}),
    ...(isBusinessDate(businessDate) ? { businessDate } : {}),
  });

  if (explicit.length > 1) return clarify('请先确认要查询哪个组件。');
  if (businessDate && !isBusinessDate(businessDate)) return clarify('请输入有效的业务日期。', true);
  if (!goals.length) return clarify('可以查询库存、需求、补货缺口、成品影响或供应商。你想先看哪一项？', true);

  if (useModel === true && !explicit.length && !replyComponent) {
    modelStatus = 'fallback';
    if (model && question.length <= 400) {
      try {
        const inferred = await model(question);
        if (inferred === 'A' || inferred === 'B') {
          component ??= inferred;
          modelStatus = 'used';
        }
      } catch {
        // Fixed intent detection can still resolve the business question.
      }
    }
  }
  if (!component && followUp) component = previous?.component;
  if (!component && (goals.some(intent => intent === 'bom' || intent === 'supply') ||
      /(?:哪个|哪种|什么)组件|\bwhich component\b/i.test(text))) return clarify('请告诉我要查询的组件，例如组件 A。');
  return { status: 'ready', intents: goals, modelStatus, ...(component ? { component } : {}),
    ...(businessDate ? { businessDate } : {}) };
}

function inventoryLines(goal, row, scoped) {
  if (!row || typeof row !== 'object') return [];
  const lines = [];
  if (goal === 'stock') {
    const stock = units(row.stock);
    const available = units(row.available);
    if (stock !== null) lines.push('库存 ' + stock);
    if (available !== null && (stock !== available || !stock)) lines.push('可用量 ' + available);
  }
  if (goal === 'demand' && units(row.demand) !== null) lines.push('需求 ' + units(row.demand));
  if (goal === 'shortage' && units(row.shortage) !== null) lines.push((scoped ? '缺口 ' : '共缺 ') + units(row.shortage));
  if (goal === 'shortage_count' && Number.isSafeInteger(row.shortageComponents) && row.shortageComponents >= 0) {
    lines.push(row.shortageComponents + ' 种组件缺料');
  }
  return lines;
}

function formatSupplier(supplier) {
  return supplier.name ?? supplier.supplierId;
}

function validSupply(supply) {
  if (supply == null) return true;
  return Array.isArray(supply.eligible) && supply.eligible.every(item => item &&
    typeof formatSupplier(item) === 'string' && ['qualificationId', 'quoteId', 'version', 'price', 'currency']
      .every(key => typeof item[key] === 'string' && item[key].trim())) &&
    (supply.missing === undefined || Array.isArray(supply.missing)) &&
    (supply.sopClause === undefined || typeof supply.sopClause === 'string');
}

function supplyLines(supply, businessDate) {
  if (!supply || typeof supply !== 'object') return { lines: [], found: false };
  const lines = [];
  const date = businessDate ? businessDate + ' ' : '';
  for (const item of supply.eligible ?? []) {
    const currency = item.currency === 'CNY' ? '元' : item.currency;
    lines.push(date + formatSupplier(item) + '具备供货资质（' + item.qualificationId +
      '），报价 ' + item.price + ' ' + currency + '（' + item.quoteId + '，版本 ' + item.version + '）');
  }
  const missingLabels = { qualification: '适用日期的供应商资质', quote: '有版本的报价', sop: '适用的 SOP 条款' };
  const missing = (supply.missing ?? []).flatMap(key => Object.hasOwn(missingLabels, key) ? [missingLabels[key]] : []);
  if (missing.length) lines.push('待确认资料：' + missing.join('、'));
  if (supply.sopClause) lines.push('依据 SOP ' + supply.sopClause);
  if (!lines.length) lines.push(date + '没有找到符合要求的供应记录');
  return { lines, found: Boolean(supply.eligible?.length) };
}

export function renderTurn({ plan, facts }) {
  if (!plan || plan.status !== 'ready' || !Array.isArray(plan.intents) || !plan.intents.length ||
      new Set(plan.intents).size !== plan.intents.length || plan.intents.some(intent => !allowedIntents.includes(intent)) ||
      (plan.component !== undefined && !isComponent(plan.component)) ||
      (plan.businessDate !== undefined && !isBusinessDate(plan.businessDate)) ||
      !facts || typeof facts.plantName !== 'string' || !facts.plantName.trim() ||
      typeof facts.dataAsOf !== 'string' || !Number.isFinite(Date.parse(facts.dataAsOf)) ||
      (facts.bom != null && (!Array.isArray(facts.bom) ||
        facts.bom.some(item => !item || typeof (item.name ?? item.productId) !== 'string'))) ||
      !validSupply(facts.supply)) return null;

  let found = false;
  const lines = [];
  const label = plan.component ? '组件 ' + plan.component : '';
  for (const goal of plan.intents) {
    if (quantityIntents.includes(goal)) {
      const isDetail = Boolean(plan.component && goal !== 'shortage_count');
      const row = isDetail ? facts.inventory : facts.metrics;
      const figures = inventoryLines(goal, row, isDetail);
      found ||= figures.length > 0;
      if (figures.length) lines.push(...figures.map(line => isDetail ? label + ' ' + line : line));
      else {
        const names = { stock: '库存', demand: '需求', shortage: '缺口', shortage_count: '缺料组件数' };
        lines.push((isDetail ? label + ' ' : '') + '没有找到' + names[goal] + '记录');
      }
    }
    if (goal === 'bom') {
      const products = facts.bom?.map(product => product.name ?? product.productId);
      found ||= Boolean(products?.length);
      lines.push(products?.length ? label + '影响成品：' + products.join('、') : label + '没有找到成品 BOM 记录');
    }
    if (goal === 'supply') {
      const supply = supplyLines(facts.supply, plan.businessDate ?? facts.dataAsOf.slice(0, 10));
      found ||= supply.found;
      lines.push(...(supply.lines.length ? supply.lines : ['没有找到供应商资质与报价记录']));
    }
    if (goal === 'quality') {
      const row = facts.quality;
      if (Number.isSafeInteger(row?.inspected) && Number.isSafeInteger(row?.passed) &&
          row.passed >= 0 && row.inspected >= row.passed) {
        found = true;
        lines.push('检查 ' + row.inspected + ' 批，合格 ' + row.passed + ' 批');
      } else lines.push('没有找到质检记录');
    }
  }
  return { status: found ? 'answered' : 'no_records',
    answer: facts.plantName + '（数据时点 ' + facts.dataAsOf + '）。' + lines.join('。') + '。' };
}
