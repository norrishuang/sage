// Deterministic lexical and graph retrieval over an approved semantic model. Pure functions, no I/O.
// Lexical: BM25 over concepts, columns, metrics, verified queries and document sections, with weighted fields.
// Graph: hits vote for tables, and relationships supply the join paths between the selected tables.
import { filterText, metricExpression } from '../semantic/metric-definition.mjs';

// Field weights act as term frequency. A strong field is evidence on its own. In the other fields, one shared
// Chinese bigram is too accidental to count as a match.
const fields = {
  phrase: { weight: 4, strong: true },
  label: { weight: 3, strong: true },
  name: { weight: 2, strong: true },
  question: { weight: 2, strong: false },
  property: { weight: 1.5, strong: true },
  description: { weight: 1, strong: false },
  sample: { weight: 0.5, strong: true }
};
const kindOrder = ['concept', 'metric', 'verifiedQuery', 'column', 'section'];
const tableVote = { concept: 1, metric: 1, verifiedQuery: 0.6, column: 0.6 };
const keepRatio = 0.35; // Hits and tables below this share of the best one are noise.
const sectionRatio = 0.2; // Clauses are short, and missing one that governs the answer costs more than an extra one.
const characterWeight = 0.3; // Relative to a bigram. Links 缺 to 缺料, 缺口 and 短缺.
const maxHops = 3;
const queryBonus = 0.3;
const fillShare = 0.25; // Budget share that metrics, and verified queries, may each fill beyond the relevant hits.
const maxQuestionChars = 2000;
const clippedText = 160;

// --- Text ---

const han = /\p{Script=Han}/u;
const runs = /\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu;
const camelBoundary = /(\p{Ll}|\p{N})(?=\p{Lu})|(\p{Lu})(?=\p{Lu}\p{Ll})/gu;
const sectionNumber = /(?<![\p{L}\p{N}.])\d+(?:\.\d+)+(?![\p{L}\p{N}])/gu;
const hanFiller = /请问|帮我|告诉我|哪些|哪个|哪几|多少|什么|怎么样|怎么|怎样|如何|是否|有没有|以及|目前|现在|[的了吗呢吧]/gu;
const latinFiller = new Set(('a an and any are as at be been by can could did do does for from get give had has have how i in is it its '
  + 'list many me much my of on or our please show tell that the their them there these this those to us was we were what when '
  + 'where which who why will with would you your').split(' '));

const commonHan = new Set('的是有哪些多少什么和与及在了吗呢吧一不这那个为由对按从到要会能可以请我你他它们上下中大小每或并也就都把被给让');

function singular(word) {
  if (!/^[a-z]{4,}$/.test(word) || /(?:ss|us|is)$/.test(word)) return word;
  if (word.length > 4 && word.endsWith('ies')) return word.slice(0, -3) + 'y';
  return word.replace(/(?<=x|ch|sh|ss)es$|s$/, '');
}

const split = text => (String(text ?? '').normalize('NFKC').replace(camelBoundary, '$1$2 ').toLowerCase().match(runs) ?? [])
  .map(run => (han.test(run) ? run : singular(run)));

// Han runs become bigrams, or a unigram when only one character is left between filler words.
function terms(text, { numbers = false } = {}) {
  const found = [];
  for (const run of split(text)) {
    if (!han.test(run)) {
      if (!latinFiller.has(run) && (numbers || !/^\p{N}+$/u.test(run))) found.push(run);
      continue;
    }
    for (const part of run.replace(hanFiller, ' ').split(' ').filter(Boolean)) {
      const chars = [...part];
      if (chars.length === 1) found.push(part);
      for (let i = 1; i < chars.length; i++) found.push(chars[i - 1] + chars[i]);
    }
  }
  return numbers ? [...found, ...(String(text ?? '').match(sectionNumber) ?? [])] : found;
}

// Single characters use their own keys, so they stay distinct from the unigrams above.
const characters = text => split(text).filter(run => han.test(run))
  .flatMap(run => [...run.replace(hanFiller, '')]).filter(char => !commonHan.has(char)).map(char => '~' + char);

// Whole labels and synonyms match as substrings of the question. Latin edges keep their word boundary.
const flatten = text => ' ' + split(text).join(' ') + ' ';
function phraseOf(text) {
  const parts = split(text);
  if (!parts.length || (parts.length === 1 && (!han.test(parts[0]) || [...parts[0]].length < 2))) return null;
  return (han.test(parts[0]) ? '' : ' ') + parts.join(' ') + (han.test(parts.at(-1)) ? '' : ' ');
}

// --- Index ---

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const group = (map, key, value) => (map.get(key)?.push(value) ?? map.set(key, [value]));
const unconfirmed = item => (['llm', 'scan'].includes(item?.origin) ? 1 : 0);
const tableName = source => source.database + '.' + source.table;
const isSensitive = column => ['confidential', 'restricted'].includes(column.sensitivity);
const byId = items => new Map((items ?? []).map(item => [item.id, item]));

export function buildIndex(input) {
  const model = structuredClone(input);
  const sources = byId(model.sources);
  const concepts = byId(model.concepts);
  const conceptsOf = new Map();
  const propertiesOf = new Map();
  for (const concept of model.concepts) {
    group(conceptsOf, concept.source, concept);
    for (const property of concept.properties ?? []) group(propertiesOf, concept.source + '.' + property.column, property);
  }

  const entries = [];
  const postings = new Map();
  const phrases = new Set();
  const add = (entry, texts) => {
    const position = entries.push({ ...entry, length: 0 }) - 1;
    const weights = new Map();
    const count = (term, { weight, strong }) => {
      const seen = weights.get(term) ?? { weight: 0, strong: false };
      weights.set(term, { weight: seen.weight + weight, strong: seen.strong || strong });
    };
    for (const [field, values] of Object.entries(texts)) {
      for (const value of values.flat().filter(value => value !== undefined && value !== '')) {
        const found = terms(value, { numbers: ['name', 'sample'].includes(field) });
        // Repeated words in one text say little more than the first one.
        for (const term of new Set(found)) count(term, fields[field]);
        for (const term of new Set(characters(value))) count(term, fields[field]);
        entries[position].length += found.length;
        const phrase = ['label', 'property', 'sample'].includes(field) && phraseOf(value);
        if (phrase) {
          phrases.add(phrase);
          count('=' + phrase, field === 'label' ? fields.phrase : fields[field]);
        }
      }
    }
    for (const [term, posting] of weights) group(postings, term, { position, ...posting });
  };

  // A domain match never selects anything: a question that only names the domain gets the overview.
  const { domain } = model;
  add({ kind: 'domain', id: domain.id, sources: [] },
    { label: [domain.name, domain.aliases ?? []], name: [domain.id], description: [domain.description] });
  for (const concept of model.concepts) {
    const source = sources.get(concept.source);
    add({ kind: 'concept', id: concept.id, item: concept, sources: [concept.source] }, {
      label: [concept.label, concept.synonyms ?? []],
      name: [concept.id, source.table],
      // Scope columns are in every scoped table, so their labels do not tell concepts apart.
      property: (concept.properties ?? []).filter(({ column }) => !Object.values(source.rowScopes ?? {}).includes(column)).map(property => property.label),
      description: [concept.description, source.description, source.grain]
    });
  }
  for (const source of model.sources) {
    for (const column of source.columns) {
      const properties = propertiesOf.get(source.id + '.' + column.name) ?? [];
      add({ kind: 'column', id: source.id + '.' + column.name, item: column, sources: [source.id], column: column.name }, {
        label: [column.synonyms ?? [], ...properties.map(property => [property.label, property.synonyms ?? []])],
        name: [column.name],
        description: [column.description, ...properties.map(property => property.description)],
        sample: isSensitive(column) ? [] : column.sampleValues ?? []
      });
    }
  }
  for (const metric of model.metrics ?? []) {
    add({ kind: 'metric', id: metric.id, item: metric, sources: [metric.source] },
      { label: [metric.label, metric.synonyms ?? []], name: [metric.id], description: [metric.description] });
  }
  for (const query of model.verifiedQueries ?? []) {
    add({ kind: 'verifiedQuery', id: query.id, item: query, sources: query.sources },
      { question: [query.question], description: [query.description, query.id] });
  }
  for (const document of model.documents ?? []) {
    const linked = [...new Set((document.concepts ?? []).map(id => concepts.get(id)?.source).filter(Boolean))];
    for (const section of document.sections ?? []) {
      add({ kind: 'section', id: document.id + '#' + section.id, item: section, document, sources: linked },
        { label: [section.title], name: [section.id], description: [document.title, section.summary] });
    }
  }

  // Concepts on one source share its table, so the join graph has sources as nodes. Reviewed edges come first.
  const edges = (model.relationships ?? []).map(relationship => ({
    relationship, from: concepts.get(relationship.from).source, to: concepts.get(relationship.to).source
  })).sort((a, b) => unconfirmed(a.relationship) - unconfirmed(b.relationship));
  const neighbours = new Map();
  for (const edge of edges.filter(({ from, to }) => from !== to)) {
    group(neighbours, edge.from, edge.to);
    group(neighbours, edge.to, edge.from);
  }

  return Object.freeze({
    model, sources, conceptsOf, entries, postings, phrases: [...phrases], edges, neighbours,
    metrics: byId(model.metrics), averageLength: entries.reduce((sum, entry) => sum + entry.length, 0) / entries.length
  });
}

// --- Ranking ---

function rank(index, weightedTerms) {
  const scores = new Map();
  for (const [term, queryWeight] of weightedTerms) {
    const found = index.postings.get(term);
    if (!found) continue;
    const idf = Math.log(1 + (index.entries.length - found.length + 0.5) / (found.length + 0.5));
    for (const { position, weight, strong } of found) {
      const saturation = 1.2 * (0.5 + 0.5 * index.entries[position].length / index.averageLength);
      const seen = scores.get(position) ?? { score: 0, characters: 0, count: 0, strong: false };
      const gain = queryWeight * idf * weight * 2.2 / (weight + saturation);
      if (term.startsWith('~')) seen.characters += gain;
      else {
        seen.score += gain;
        seen.count++;
        seen.strong ||= strong || !han.test(term);
      }
      scores.set(position, seen);
    }
  }
  // Single characters add to a question that some element shows to be about this domain. They never show that it is.
  // A lone bigram in a weak field counts only through its characters.
  const matches = ({ count, strong }) => strong || count > 1;
  if (![...scores].some(([position, seen]) => index.entries[position].kind !== 'domain' && matches(seen))) return [];
  return [...scores]
    .map(([position, seen]) => ({
      ...index.entries[position], score: Math.round(((matches(seen) ? seen.score : 0) + seen.characters) * 1000) / 1000
    }))
    .filter(({ score }) => score > 0)
    .filter(({ kind }) => kind !== 'domain')
    .sort((a, b) => b.score - a.score || unconfirmed(a.item) - unconfirmed(b.item)
      || kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind) || compare(a.id, b.id));
}

const relevant = (hits, ratio = keepRatio) => hits.filter(hit => hit.score >= ratio * hits[0].score);

function search(index, question) {
  const text = String(question ?? '').slice(0, maxQuestionChars);
  const flat = flatten(text);
  const query = new Map([...terms(text, { numbers: true }), ...index.phrases.filter(phrase => flat.includes(phrase)).map(phrase => '=' + phrase)]
    .map(term => [term, 1]));
  for (const term of characters(text)) query.set(term, characterWeight);
  const hits = rank(index, query);
  const of = kind => relevant(hits.filter(hit => hit.kind === kind));
  // Governing clauses often use the formal term where the question uses a synonym, so sections also see the labels
  // of the matched concepts.
  const expanded = new Map(query);
  for (const { item } of of('concept')) for (const term of terms(item.label)) if (!expanded.has(term)) expanded.set(term, 0.5);
  const sections = relevant(rank(index, expanded).filter(hit => hit.kind === 'section'), sectionRatio);
  return {
    all: hits, hits: hits.filter(hit => hit.kind !== 'section').concat(sections).sort((a, b) => b.score - a.score),
    metrics: of('metric'), queries: of('verifiedQuery'), sections
  };
}

// The best hit of each kind votes, so tables with many columns gain nothing from their size.
// Row scope columns are in every scoped table, so a question that names a plant votes for no table in particular.
function rankTables(index, { hits, queries, sections }) {
  const votes = new Map();
  const isScope = ({ kind, sources: [id], column }) => kind === 'column' && Object.values(index.sources.get(id).rowScopes ?? {}).includes(column);
  const voters = hits.filter(hit => tableVote[hit.kind]);
  const specific = voters.filter(hit => !isScope(hit));
  for (const { kind, sources, score } of specific.length ? specific : voters) {
    for (const source of sources) {
      const best = votes.get(source) ?? votes.set(source, {}).get(source);
      best[kind] ??= score * tableVote[kind];
    }
  }
  if (!votes.size) return sections[0]?.sources ?? [];
  const ranked = [...votes].map(([id, best]) => ({ id, score: Object.values(best).reduce((sum, vote) => sum + vote, 0) }))
    .sort((a, b) => b.score - a.score || compare(a.id, b.id));
  // A verified query that is itself a leading hit is only usable with all of its tables.
  const needed = queries[0]?.score >= 0.75 * hits[0].score ? queries[0].sources : [];
  return ranked.filter(({ id, score }) => score >= keepRatio * ranked[0].score || needed.includes(id)).map(({ id }) => id);
}

// --- Join graph ---

// Breadth-first search from one source to the nearest target. Returns the path including both ends.
function shortestPath(index, start, isTarget) {
  const previous = new Map([[start, null]]);
  let frontier = [start];
  for (let hop = 0; hop < maxHops && frontier.length; hop++) {
    const next = [];
    for (const node of frontier) {
      for (const neighbour of index.neighbours.get(node) ?? []) {
        if (previous.has(neighbour)) continue;
        previous.set(neighbour, node);
        if (isTarget(neighbour)) {
          const path = [];
          for (let step = neighbour; step !== null; step = previous.get(step)) path.push(step);
          return path.reverse();
        }
        next.push(neighbour);
      }
    }
    frontier = next;
  }
  return null;
}

function components(tables, links) {
  const root = new Map(tables.map(id => [id, id]));
  for (const { from, to } of links) {
    const [keep, drop] = [root.get(from), root.get(to)];
    for (const [id, value] of root) if (value === drop) root.set(id, keep);
  }
  return root;
}

function connect(index, seeds, maxTables) {
  const tables = [];
  const links = [];
  const join = path => {
    for (const id of path) if (!tables.includes(id)) tables.push(id);
    for (let i = 1; i < path.length; i++) links.push({ from: path[i - 1], to: path[i] });
  };
  const fits = path => new Set([...tables, ...path]).size <= maxTables;
  for (const seed of seeds) {
    if (tables.includes(seed)) continue;
    const path = shortestPath(index, seed, id => tables.includes(id)) ?? [seed];
    if (fits(path)) join(path);
  }
  // A late seed can bring groups within reach of each other.
  for (const start of [...tables]) {
    const root = components(tables, links);
    const path = shortestPath(index, start, id => root.has(id) && root.get(id) !== root.get(start));
    if (path && fits(path)) join(path);
  }
  const linked = ({ from, to }) => (from === to ? tables.includes(from)
    : links.some(link => (link.from === from && link.to === to) || (link.from === to && link.to === from)));
  // Parallel relationships between two joined tables mean different things, so the agent sees each of them.
  return { tables, edges: index.edges.filter(linked) };
}

// --- Rendering ---

const compact = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

const renderColumn = column => compact({
  name: column.name, type: column.type, role: column.role, description: column.description, synonyms: column.synonyms,
  sampleValues: isSensitive(column) ? undefined : column.sampleValues, unit: column.unit
});
const renderTable = source => compact({
  sourceId: source.id, database: source.database, table: source.table, description: source.description, grain: source.grain,
  rowScopes: source.rowScopes ?? {}, columns: source.columns.map(renderColumn)
});
const renderJoin = (index, { relationship, from, to }) => ({
  from: tableName(index.sources.get(from)), to: tableName(index.sources.get(to)),
  on: relationship.join.map(pair => [pair.from, pair.to]),
  cardinality: relationship.cardinality, relationship: relationship.id, label: relationship.label
});
const renderMetric = (index, metric) => compact({
  id: metric.id, label: metric.label, description: metric.description, expression: metricExpression(metric),
  measure: metric.measure, source: tableName(index.sources.get(metric.source)), dimensions: metric.dimensions ?? [],
  timeDimension: metric.timeDimension, timeGrains: metric.timeGrains, defaultTimeGrain: metric.defaultTimeGrain, unit: metric.unit,
  filters: (metric.filters ?? []).map(filterText), origin: metric.origin
});
const renderQuery = ({ id, question, sql, sources, origin }) => compact({ id, question, sql, sources, origin });
const renderSection = ({ document, item }) => compact({
  documentId: document.id, title: document.title, sectionId: item.id, sectionTitle: item.title, summary: item.summary
});
const renderScopes = (model, tables) => (model.scopes ?? []).map(({ id, label }) => ({
  id, label, columns: Object.fromEntries(tables.filter(table => table.rowScopes[id]).map(table => [tableName(table), table.rowScopes[id]]))
}));

function guidanceFor(model, result, overview) {
  const unscoped = model.scopes?.length ? result.tables.filter(table => !Object.keys(table.rowScopes).length).map(tableName) : [];
  return [
    overview && 'Nothing in the model matched the question. This is the Context overview; ask for clarification if it does not cover the question.',
    model.scopes?.length && "Filter every table that has a row scope column by the caller's allowed values.",
    unscoped.length && `No row scope column on ${unscoped.join(', ')}. Join to a scoped table before returning its rows.`,
    result.joins.length && 'Join only on the listed column pairs, using every pair.',
    result.joins.some(join => /many/.test(join.cardinality)) && 'Aggregate measures before a join that repeats their rows.',
    result.metrics.length && 'Use metric expressions and filters as written.',
    result.verifiedQueries.length && 'Adapt a verified query when it fits the question; replace its literal values.'
  ].filter(Boolean);
}

// --- Budget ---

const sizeOf = value => JSON.stringify(value).length;
const wordsIn = sql => new Set(sql.toLowerCase().match(/[a-z_][a-z0-9_]*/g));

// Columns the SQL cannot do without, or that the question asked for.
function requiredColumns(index, tables, edges, metrics, queries, hits) {
  const required = new Map(tables.map(id => [id, new Set([
    ...Object.values(index.sources.get(id).rowScopes ?? {}), ...(index.conceptsOf.get(id) ?? []).flatMap(concept => concept.key)
  ])]));
  for (const { relationship, from, to } of edges) {
    for (const pair of relationship.join) {
      required.get(from).add(pair.from);
      required.get(to).add(pair.to);
    }
  }
  for (const metric of metrics) {
    const { source, filters = [], dimensions = [], timeDimension } = metric;
    const own = [...dimensions, ...filters.map(filter => filter?.column), timeDimension].filter(name => name && !name.includes('.'));
    const text = [metricExpression(metric), ...filters.filter(filter => typeof filter === 'string')].join(' ');
    for (const word of [...wordsIn(text), ...own]) required.get(source)?.add(word);
  }
  for (const { sql, sources } of queries) for (const id of sources) for (const word of wordsIn(sql)) required.get(id)?.add(word);
  for (const { kind, sources: [id], column } of hits) if (kind === 'column') required.get(id)?.add(column);
  return required;
}

function trim(index, result, { budgetChars, overview, required, matchedColumns }) {
  const finish = () => {
    result.scopes = renderScopes(index.model, result.tables);
    result.guidance = guidanceFor(index.model, result, overview);
    return sizeOf(result);
  };
  let size = finish();
  const over = () => size > budgetChars;
  // Removes items from the end while over budget and keeps the first `keep`.
  const shorten = (list, keep, removable = () => true) => {
    for (let i = list.length - 1; i >= keep && over(); i--) {
      if (removable(list[i])) size -= sizeOf(list.splice(i, 1)[0]) + 1;
    }
    size = finish();
  };
  const lowestFirst = () => result.tables.toReversed();
  const dropSamples = removable => {
    for (const table of lowestFirst()) {
      for (const column of table.columns) {
        if (!over()) return;
        if (!column.sampleValues || !removable(table, column)) continue;
        size -= sizeOf({ sampleValues: column.sampleValues }) - 1; // Same length as the property plus its comma.
        delete column.sampleValues;
      }
    }
  };
  const dropColumns = removable => {
    for (const table of lowestFirst()) shorten(table.columns, 1, column => !required.get(table.sourceId).has(column.name) && removable(column));
  };

  dropSamples((table, column) => !matchedColumns.has(table.sourceId + '.' + column.name));
  dropSamples(() => true);
  dropColumns(column => !column.role || column.role === 'attribute');
  shorten(result.verifiedQueries, 1);
  shorten(result.sections, 0);
  // Wide tables and long prose go before whole tables do.
  dropColumns(() => true);
  if (over()) {
    const clip = item => { if (item.description?.length > clippedText) item.description = item.description.slice(0, clippedText) + '…'; };
    for (const item of [result.domain, ...result.metrics, ...result.tables, ...result.tables.flatMap(table => table.columns)]) clip(item);
    size = finish();
  }
  while (over() && result.tables.length > 1) {
    // Removing a table in the middle of a join path would strand the others, so remove the lowest-ranked end.
    const groups = names => new Set(components(names, result.joins.filter(join => names.includes(join.from) && names.includes(join.to))).values()).size;
    const names = result.tables.map(tableName);
    const position = names.findLastIndex(name => groups(names.filter(other => other !== name)) <= groups(names));
    const [removed] = result.tables.splice(position, 1);
    const name = tableName(removed);
    result.joins = result.joins.filter(join => join.from !== name && join.to !== name);
    if (!overview) result.metrics = result.metrics.filter(metric => metric.source !== name);
    result.verifiedQueries = result.verifiedQueries.filter(query => !query.sources.includes(removed.sourceId));
    size = finish();
  }
  shorten(result.verifiedQueries, 0);
  shorten(result.metrics, 0);
  shorten(result.matched, 0);
  return result;
}

// --- Public API ---

export function searchContext(index, question, { limit = 8, maxTables = 6, budgetChars = 12000 } = {}) {
  const { model } = index;
  const found = search(index, question);
  const ranked = rankTables(index, found);
  const overview = !ranked.length && !found.sections.length;
  const conceptCount = id => index.conceptsOf.get(id)?.length ?? 0;
  const seeds = overview ? model.sources.map(source => source.id).sort((a, b) => conceptCount(b) - conceptCount(a)) : ranked;
  const { tables, edges } = connect(index, seeds, maxTables);
  const covered = ids => ids.every(id => tables.includes(id));

  // Everything that runs on the returned tables is offered, best match first. Relevant hits always enter; the rest only
  // fill a share of the budget, so a long list cannot push out columns or tables.
  const offer = (kind, items, relevantHits, render, usable) => {
    const scores = new Map(found.all.filter(hit => hit.kind === kind).map(hit => [hit.id, hit.score]));
    const relevantIds = new Set(relevantHits.map(hit => hit.id));
    // The metric behind the best verified query is a better guess than one sharing a stray character with the question.
    const [best] = kind === 'metric' ? found.queries : [];
    const score = item => (scores.get(item.id) ?? 0) + (best?.item.metrics?.includes(item.id) ? queryBonus * best.score : 0);
    let size = 0;
    return items.filter(usable).sort((a, b) => score(b) - score(a) || unconfirmed(a) - unconfirmed(b)).filter((item, i) => {
      size += sizeOf(render(item)) + 1;
      return (i < limit && relevantIds.has(item.id)) || size <= budgetChars * fillShare;
    });
  };
  const queries = overview ? []
    : offer('verifiedQuery', model.verifiedQueries ?? [], found.queries, renderQuery, query => covered(query.sources));
  const metrics = overview ? [...index.metrics.values()]
    : offer('metric', model.metrics ?? [], found.metrics, metric => renderMetric(index, metric), metric => covered([metric.source]));
  const matched = found.hits.slice(0, limit);
  const { id, name, description } = model.domain;
  const result = {
    domain: compact({ id, name, description }),
    matched: matched.map(({ kind, id, score }) => ({ kind, id, score })),
    tables: tables.map(id => renderTable(index.sources.get(id))),
    joins: edges.map(edge => renderJoin(index, edge)),
    metrics: metrics.map(metric => renderMetric(index, metric)),
    verifiedQueries: queries.map(renderQuery),
    sections: found.sections.slice(0, limit).map(renderSection)
  };
  // A long metric list must leave room for tables in the overview.
  if (overview) while (result.metrics.length && sizeOf(result.metrics) > budgetChars / 2) result.metrics.pop();
  const required = requiredColumns(index, tables, edges, metrics, queries, found.hits);
  const matchedColumns = new Set(found.hits.filter(hit => hit.kind === 'column').map(hit => hit.id));
  return structuredClone(trim(index, result, { budgetChars, overview, required, matchedColumns }));
}

// Accepts a source id, db.table, or a table name that only one database uses.
export function describeTable(index, sourceIdOrTable) {
  const wanted = String(sourceIdOrTable ?? '').replaceAll('"', '').toLowerCase();
  const all = index.model.sources;
  const named = all.filter(source => source.table === wanted);
  const source = index.sources.get(wanted) ?? all.find(item => tableName(item) === wanted) ?? (named.length === 1 ? named[0] : null);
  if (!source) return null;
  return structuredClone({
    ...renderTable(source),
    relationships: index.edges.filter(({ from, to }) => from === source.id || to === source.id).map(edge => renderJoin(index, edge))
  });
}

export const listMetrics = index => structuredClone([...index.metrics.values()].map(metric => renderMetric(index, metric)));

export function getMetric(index, id) {
  const metric = index.metrics.get(id);
  return metric ? structuredClone(renderMetric(index, metric)) : null;
}
