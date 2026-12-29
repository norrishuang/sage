// Competency question coverage: whether the model of one revision can answer the standard questions that have no
// expected result. Each question goes through the same deterministic retrieval as search_context; nothing runs SQL or
// asks a model. The report says what the question binds to and which kind of element is missing.
//
// Heuristics, in the order they are checked:
// - Bound: hits scoring at least keepRatio of the best concept, column, metric or verified query hit, as in retrieval.
//   Document sections count as bound when retrieval returns them.
// - 缺概念 (concept): runs of two or more Han characters, or Latin words, that no label, synonym, name, property or
//   sample value of the model contains. Interrogatives, time words and analysis verbs are removed first, because they
//   are never modelled. Nothing bound at all is also a missing concept.
// - 缺关系 (relationship): two bound tables (through concepts, properties or metrics) with no relationship path of at
//   most maxHops between them, which is as far as retrieval joins.
// - 缺维度 (dimension): the best bound metric and a bound column it cannot be grouped or filtered by, one per concept.
//   Candidates are bound columns with the role dimension or time, and attributes of other tables. Allowed are the
//   metric's dimensions ("Concept.column" on that concept's table) and its time dimension, and every column a
//   relationship joins to one of them, since joined columns hold the same values.
// - 缺指标 (metric): the question asks for an aggregate (多少, 平均, 占比, how many, …) and binds to no metric and no
//   verified query.
//
// Limits: lexical only, so a synonym the model lacks reads as a missing concept, and a term that matches by accident
// reads as covered. The aggregate words are a fixed list; whether a bound metric aggregates the way the question asks
// (平均 against a MIN metric) is not checked. Attributes of a metric's own table are not checked as dimensions, since
// they usually name a row the metric's key dimensions already select.
import { buildIndex, searchContext } from '../context/retrieval.mjs';

const keepRatio = 0.35;
const maxHops = 3; // retrieval's join depth
const bindingKinds = new Set(['concept', 'column', 'metric', 'verifiedQuery']);
const dimensionRoles = new Set(['dimension', 'time']);

const han = /\p{Script=Han}/u;
const runs = /\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu;
// Words that a question uses but a model never names: interrogatives, time, analysis verbs, generic nouns.
const unmodelled = new RegExp([
  '请问|帮我|告诉我|哪些|哪个|哪几|哪里|多少|什么|怎么样|怎么|怎样|如何|为什么|是否|有没有|以及|分别|一共|总共',
  '[今昨明前后]天|[本上下这那]个?(?:周|星期|月|季度|季|年度|年)|[今去明前]年|最近|最新|当前|目前|现在|未来|过去|近期|每天|每周|每月|每年',
  '统计|汇总|合计|总计|计算|列出|显示|查询|查看|情况|数据|明细|对比|比较|排名|排序|分布|趋势|变化|占比|比例|平均|总数|数量|最高|最低|最大|最小',
  '[的了吗呢吧]'
].join('|'), 'gu');
const edgeCharacters = new Set('是有在和与及或并按从到对为由把被将给让各每该其这那个会能要可');
const latinFiller = new Set(('a an and any are as at be by can could did do does for from get give has have how i in is it its list '
  + 'many me much my of on or our please show tell that the their them there these this those to us was we were what when where '
  + 'which who why will with would you your total sum count average avg number per by each top last next this').split(' '));
const aggregate = /多少|几[种个件家次天位条笔]|总[数量计和额]|合计|汇总|平均|均值|最高|最低|最大|最小|比例|占比|比率|[^效]率|排名|前\s*\d+|数量|统计|how many|how much|\btotal\b|\bsum\b|\bcount\b|\baverage\b|\bavg\b|\brate\b|\bratio\b|\btop\s*\d+/iu;

const strong = (index, term) => index.postings.get(term)?.some(posting => posting.strong) === true;
// The same singular forms as retrieval, so "shortages" finds "shortage".
function singular(word) {
  if (!/^[a-z]{4,}$/.test(word) || /(?:ss|us|is)$/.test(word)) return word;
  if (word.length > 4 && word.endsWith('ies')) return word.slice(0, -3) + 'y';
  return word.replace(/(?<=x|ch|sh|ss)es$|s$/, '');
}

// Parts of the question that no element names.
export function unrecognizedTerms(index, question) {
  const found = [];
  const text = String(question ?? '').normalize('NFKC').toLowerCase();
  for (const run of text.match(runs) ?? []) {
    if (!han.test(run)) {
      if (!/^\p{N}+$/u.test(run) && !latinFiller.has(run) && !strong(index, run) && !strong(index, singular(run))) found.push(run);
      continue;
    }
    for (const part of run.replace(unmodelled, ' ').split(' ').filter(Boolean)) {
      const chars = [...part];
      const covered = chars.map((char, i) => strong(index, char) || (i > 0 && strong(index, chars[i - 1] + char))
        || (i < chars.length - 1 && strong(index, char + chars[i + 1])));
      let start = -1;
      for (let i = 0; i <= chars.length; i++) {
        if (i < chars.length && !covered[i]) {
          if (start < 0) start = i;
          continue;
        }
        if (start >= 0) {
          let piece = chars.slice(start, i);
          while (piece.length && edgeCharacters.has(piece[0])) piece = piece.slice(1);
          while (piece.length && edgeCharacters.has(piece.at(-1))) piece = piece.slice(0, -1);
          if (piece.length >= 2) found.push(piece.join(''));
          start = -1;
        }
      }
    }
  }
  return [...new Set(found)];
}

// Sources reachable from start within maxHops relationships, either direction.
function reachable(index, start) {
  const seen = new Set([start]);
  let frontier = [start];
  for (let hop = 0; hop < maxHops && frontier.length; hop++) {
    frontier = frontier.flatMap(node => index.neighbours.get(node) ?? []).filter(node => !seen.has(node) && seen.add(node));
  }
  return seen;
}

// Columns that a relationship joins hold the same values, so grouping by one is grouping by the other.
function joinedColumns(model) {
  const concepts = new Map(model.concepts.map(concept => [concept.id, concept]));
  const same = new Map();
  const link = (a, b) => {
    for (const [key, other] of [[a, b], [b, a]]) (same.get(key) ?? same.set(key, new Set()).get(key)).add(other);
  };
  for (const relationship of model.relationships ?? []) {
    const [from, to] = [concepts.get(relationship.from)?.source, concepts.get(relationship.to)?.source];
    if (from && to) for (const pair of relationship.join ?? []) link(from + '.' + pair.from, to + '.' + pair.to);
  }
  return same;
}

// Columns a metric can be grouped or filtered by, as source.column, with the columns joined to them.
function allowedColumns(model, metric, joined) {
  const concepts = new Map(model.concepts.map(concept => [concept.id, concept]));
  const allowed = new Set();
  for (const text of [...(metric.dimensions ?? []), metric.timeDimension].filter(Boolean)) {
    const [owner, column] = text.includes('.') ? text.split('.') : [null, text];
    const source = owner ? concepts.get(owner)?.source : metric.source;
    if (!source) continue;
    const queue = [source + '.' + column];
    while (queue.length) {
      const next = queue.pop();
      if (allowed.has(next)) continue;
      allowed.add(next);
      queue.push(...(joined.get(next) ?? []));
    }
  }
  return allowed;
}

function questionCoverage(index, evaluation) {
  const { model } = index;
  const result = searchContext(index, evaluation.question, { limit: 32, budgetChars: 1_000_000 });
  const hits = result.matched.filter(hit => bindingKinds.has(hit.kind));
  const best = hits[0]?.score ?? 0;
  const bound = hits.filter(hit => hit.score >= keepRatio * best);
  const ids = kind => bound.filter(hit => hit.kind === kind).map(hit => hit.id);
  const concepts = new Map(model.concepts.map(concept => [concept.id, concept]));
  const sources = new Map(model.sources.map(source => [source.id, source]));
  const metrics = new Map((model.metrics ?? []).map(metric => [metric.id, metric]));
  const queries = new Map((model.verifiedQueries ?? []).map(query => [query.id, query]));
  // A concept owns the columns of its properties and its name column.
  const ownerOf = (sourceId, column) => model.concepts.find(concept => concept.source === sourceId
    && (concept.labelColumn === column || (concept.properties ?? []).some(property => property.column === column)));

  const properties = ids('column').map(id => {
    const [sourceId, column] = [id.slice(0, id.lastIndexOf('.')), id.slice(id.lastIndexOf('.') + 1)];
    const source = sources.get(sourceId);
    const owner = ownerOf(sourceId, column);
    const property = owner?.properties?.find(item => item.column === column);
    const scope = Object.entries(source.rowScopes ?? {}).find(([, name]) => name === column)?.[0];
    return { id, source: sourceId, column, role: source.columns.find(item => item.name === column)?.role,
      label: property?.label ?? (owner ? owner.label : column), ...(owner ? { concept: owner.id } : {}),
      ...(property ? { property: property.id } : {}), ...(scope ? { scope } : {}) };
  });
  const boundConcepts = [...new Set([...ids('concept'), ...properties.map(item => item.concept).filter(Boolean)])]
    .map(id => ({ id, label: concepts.get(id).label, source: concepts.get(id).source }));
  const boundMetrics = ids('metric').map(id => metrics.get(id));
  const bindings = {
    concepts: boundConcepts.map(({ id, label }) => ({ id, label })),
    properties: properties.map(({ id, label, concept, property, scope }) => ({ id, label, ...(concept ? { concept } : {}),
      ...(property ? { property } : {}), ...(scope ? { scope } : {}) })),
    metrics: boundMetrics.map(({ id, label }) => ({ id, label })),
    verifiedQueries: ids('verifiedQuery').map(id => ({ id, question: queries.get(id).question })),
    sections: result.sections.map(({ documentId, sectionId, title, sectionTitle }) => ({ documentId, sectionId, title, sectionTitle }))
  };

  const gaps = [];
  const terms = unrecognizedTerms(index, evaluation.question);
  const nothing = !bound.length && !bindings.sections.length;
  if (terms.length || nothing) gaps.push({ kind: 'concept', terms });

  // One concept per table stands for it; scope columns are in every table, so they say nothing about joins.
  const anchors = new Map();
  for (const concept of boundConcepts) if (!anchors.has(concept.source)) anchors.set(concept.source, concept.id);
  for (const item of properties) if (!item.scope && item.concept && !anchors.has(item.source)) anchors.set(item.source, item.concept);
  for (const metric of boundMetrics) {
    if (!anchors.has(metric.source)) anchors.set(metric.source, model.concepts.find(concept => concept.source === metric.source)?.id);
  }
  const tables = [...anchors.keys()];
  for (let i = 0; i < tables.length; i++) {
    const near = reachable(index, tables[i]);
    for (const other of tables.slice(i + 1)) {
      if (near.has(other)) continue;
      gaps.push({ kind: 'relationship', concepts: [tables[i], other].map(source => ({ id: anchors.get(source) ?? null,
        label: concepts.get(anchors.get(source))?.label ?? null, source })) });
    }
  }

  // Only the best metric: the others are bound because they share words with it.
  const [metric] = boundMetrics;
  const allowed = metric && allowedColumns(model, metric, joinedColumns(model));
  const reported = new Set();
  for (const item of metric ? properties : []) {
    const candidate = dimensionRoles.has(item.role) || (item.role === 'attribute' && item.source !== metric.source);
    const key = item.concept ? item.source + '#' + item.concept : item.id;
    if (!candidate || allowed.has(item.id) || reported.has(key)) continue;
    reported.add(key);
    gaps.push({ kind: 'dimension', metric: { id: metric.id, label: metric.label }, column: item.id, label: item.label,
      ...(item.concept ? { concept: item.concept } : {}), ...(item.scope ? { scope: item.scope } : {}) });
  }

  const signal = aggregate.exec(evaluation.question.normalize('NFKC'))?.[0];
  if (signal && !boundMetrics.length && !bindings.verifiedQueries.length) gaps.push({ kind: 'metric', signal: signal.trim() });

  return { evaluationId: evaluation.id, question: evaluation.question, status: nothing ? 'uncovered' : gaps.length ? 'partial' : 'covered',
    bindings, gaps };
}

// Competency questions are the standard questions without an expected result that are not disabled.
export const competency = evaluation => !evaluation.expected && evaluation.status !== 'disabled';

export function coverageReport(model) {
  const questions = (model.evaluations ?? []).filter(competency);
  const index = questions.length ? buildIndex(model) : null;
  const results = questions.map(evaluation => questionCoverage(index, evaluation));
  const count = status => results.filter(item => item.status === status).length;
  const counts = { questions: results.length, covered: count('covered'), partial: count('partial'), uncovered: count('uncovered') };
  return { counts, rate: results.length ? counts.covered / results.length : null, questions: results };
}
