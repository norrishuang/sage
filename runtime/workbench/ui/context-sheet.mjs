// The survey sheet of a Context on its 概览 tab: where its governance flow stands, and a map of what the model covers.
// The map draws each table of the shown revision as a surveyed region on a coordinate grid, relationships as ink
// lines between them, tables no concept describes as hatched, and lists the open competency-question gaps beside it.
import { contextPath } from './routes.mjs';
import { el, link } from './views.mjs';
import { hash, muted } from './parts.mjs';
import { helpLink } from './help-links.mjs';

const svgNs = 'http://www.w3.org/2000/svg';
const svg = (tag, attributes = {}, ...children) => {
  const node = document.createElementNS(svgNs, tag);
  for (const [name, value] of Object.entries(attributes)) if (value !== undefined && value !== null) node.setAttribute(name, String(value));
  for (const child of children.flat()) if (child !== null && child !== undefined && child !== false) {
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
};

// Month, day and time in Beijing time, short enough for a flow step.
const short = value => value ? new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  hour12: false, timeZone: 'Asia/Shanghai' }).format(new Date(value)) : '';
const rev = revision => revision.slice(0, 8);

// Steps of the governance flow, each with a state: done, current (the one needing action, in lemon) or ahead.
export function flowSteps(semantic) {
  const { scans = [], draft, review, approved } = semantic;
  const [scan] = scans;
  const pending = draft && ![approved?.revision, review?.revision].includes(draft.revision);
  const gate = review?.gate;
  const gateBlocked = review && ['failed', 'pending'].includes(gate?.status);
  const steps = [
    { key: 'scan', label: '扫描', detail: scan ? (scan.status === 'running' ? '进行中' : scan.status === 'failed' ? '失败' : '已完成')
      + (scan.finishedAt ?? scan.startedAt ? ' · ' + short(scan.finishedAt ?? scan.startedAt) : '') : '尚未扫描',
    done: scan?.status === 'succeeded', current: !scan || scan.status !== 'succeeded' && !draft && !approved },
    { key: 'draft', label: '草稿', detail: pending ? rev(draft.revision) + ' · 未提交' : draft ? '已提交' : '无草稿',
      done: Boolean(review || approved && !pending), current: Boolean(pending && !review) },
    { key: 'gate', label: '质量门禁', detail: review ? { passed: '已通过', failed: '未通过', pending: '检查中' }[gate?.status] ?? '待检查'
      : approved?.quality ? '生效修订已通过' : '提交后运行', done: Boolean(review ? gate?.status === 'passed' : approved?.quality), current: Boolean(gateBlocked) },
    { key: 'review', label: '审核', detail: review ? '等待审核' : '—', done: Boolean(approved && !review), current: Boolean(review && !gateBlocked) },
    { key: 'live', label: '生效', detail: approved ? rev(approved.revision) : '尚未发布', done: Boolean(approved), current: false }
  ];
  // Only one step is current: the first that needs work.
  let seen = false;
  for (const step of steps) {
    if (step.current && !seen) seen = true;
    else step.current = false;
  }
  return steps;
}

export function flowStrip(id, semantic) {
  const targets = { scan: 'model', draft: 'releases', gate: 'quality', review: 'releases', live: 'releases' };
  return el('ol', { class: 'flow-strip', 'aria-label': '治理流程' }, flowSteps(semantic).map(step => {
    const anchor = link(contextPath(id, targets[step.key]), [el('strong', {}, step.label), el('small', {}, step.detail)]);
    if (step.current) anchor.setAttribute('aria-current', 'step');
    return el('li', { 'data-step': step.key, 'data-state': step.current ? 'current' : step.done ? 'done' : 'ahead' }, anchor);
  }));
}

// Places tables on a grid of cells, in model order, three to a row.
export function sheetLayout(model) {
  const sources = model.sources ?? [];
  const columns = Math.min(3, Math.max(1, sources.length));
  const cell = { width: 204, height: 124, gapX: 84, gapY: 56, margin: 24 };
  const regions = sources.map((source, index) => {
    const x = cell.margin + (index % columns) * (cell.width + cell.gapX);
    const y = cell.margin + Math.floor(index / columns) * (cell.height + cell.gapY);
    const concepts = (model.concepts ?? []).filter(concept => concept.source === source.id);
    const metrics = (model.metrics ?? []).filter(metric => metric.source === source.id);
    return { source, concepts, metrics, x, y, width: cell.width, height: cell.height, modelled: concepts.length > 0,
      label: String.fromCharCode(65 + Math.floor(index / columns)) + ((index % columns) + 1) };
  });
  const bySource = new Map(regions.map(region => [region.source.id, region]));
  const conceptSource = new Map((model.concepts ?? []).map(concept => [concept.id, concept.source]));
  const links = (model.relationships ?? []).map(relationship => ({ relationship,
    from: bySource.get(conceptSource.get(relationship.from)), to: bySource.get(conceptSource.get(relationship.to)) }))
    .filter(item => item.from && item.to && item.from !== item.to);
  const rows = Math.ceil(sources.length / columns);
  return { regions, links, width: cell.margin * 2 + columns * cell.width + (columns - 1) * cell.gapX,
    height: cell.margin * 2 + Math.max(1, rows) * cell.height + Math.max(0, rows - 1) * cell.gapY };
}

const cardinalities = { 'many-to-one': '多对一', 'one-to-many': '一对多', 'one-to-one': '一对一', 'many-to-many': '多对多' };
const clipText = (text, size) => text.length > size ? text.slice(0, size - 1) + '…' : text;

function regionNode(region) {
  const { x, y, width, height, source, concepts, metrics } = region;
  const dimensions = [...new Set(metrics.flatMap(metric => metric.dimensions ?? []))];
  return svg('g', { 'data-region': source.id, 'data-modelled': region.modelled },
    svg('rect', { class: 'sheet-region', x, y, width, height, rx: 4 }),
    region.modelled && svg('rect', { class: 'sheet-contour', x: x + 6, y: y + 6, width: width - 12, height: height - 12, rx: 2 }),
    svg('text', { class: 'sheet-cell', x: x + 12, y: y - 8 }, region.label),
    svg('text', { class: 'sheet-name', x: x + 18, y: y + 34 }, clipText(source.table, 20)),
    svg('text', { class: 'sheet-note', x: x + 18, y: y + 56 }, clipText(region.modelled
      ? '概念 ' + concepts.map(concept => concept.label).join('、') : '尚无概念描述此表', 13)),
    svg('text', { class: 'sheet-note', x: x + 18, y: y + 76 }, metrics.length ? '指标 ' + metrics.length + ' 个' : '尚无指标'),
    dimensions.length > 0 && svg('text', { class: 'sheet-note', x: x + 18, y: y + 96 }, clipText(dimensions.length + ' 个可用维度', 16)));
}

function linkNode({ relationship, from, to }) {
  const [a, b] = [from, to].map(region => ({ x: region.x + region.width / 2, y: region.y + region.height / 2 }));
  // Ends sit on the region edges, so the line reads between the two tables.
  const edge = (region, toward) => {
    const center = { x: region.x + region.width / 2, y: region.y + region.height / 2 };
    const dx = toward.x - center.x;
    const dy = toward.y - center.y;
    const scale = Math.min(Math.abs(region.width / 2 / (dx || 1e-6)), Math.abs(region.height / 2 / (dy || 1e-6)));
    return { x: center.x + dx * scale, y: center.y + dy * scale };
  };
  const start = edge(from, b);
  const end = edge(to, a);
  return svg('g', { 'data-link': relationship.id },
    svg('line', { class: 'sheet-link', x1: start.x, y1: start.y, x2: end.x, y2: end.y }),
    svg('circle', { class: 'sheet-node', cx: start.x, cy: start.y, r: 4 }), svg('circle', { class: 'sheet-node', cx: end.x, cy: end.y, r: 4 }),
    svg('text', { class: 'sheet-link-label', x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 - 8 }, clipText(relationship.label, 6)),
    svg('text', { class: 'sheet-link-label', x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 + 16 },
      cardinalities[relationship.cardinality] ?? relationship.cardinality));
}

const gapKinds = { concept: '缺概念', relationship: '缺关系', dimension: '缺维度', metric: '缺指标' };

// model: the revision shown; coverage: the report of GET .../coverage, or null; revision and label name the revision.
export function coverageMap(id, { model, coverage, revision, label }) {
  const plan = sheetLayout(model);
  const modelled = plan.regions.filter(region => region.modelled).length;
  const gaps = (coverage?.questions ?? []).filter(question => question.status !== 'covered');
  const summary = '共 ' + plan.regions.length + ' 张表，已建模 ' + modelled + ' 张，关系 ' + plan.links.length + ' 条'
    + (coverage ? '，能力问题缺口 ' + gaps.length + ' 个' : '');
  const map = plan.regions.length ? svg('svg', { viewBox: '0 0 ' + plan.width + ' ' + plan.height, width: plan.width, height: plan.height,
    role: 'img', 'aria-label': '覆盖图：' + summary },
  svg('defs', {}, svg('pattern', { id: 'sheet-grid', width: 32, height: 32, patternUnits: 'userSpaceOnUse' },
    svg('path', { class: 'sheet-grid-line', d: 'M32 0H0V32' })),
  svg('pattern', { id: 'sheet-hatch', width: 7, height: 7, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' },
    svg('line', { class: 'sheet-hatch-line', x1: 0, y1: 0, x2: 0, y2: 7 }))),
  svg('rect', { class: 'sheet-paper', width: plan.width, height: plan.height }),
  plan.links.map(linkNode), plan.regions.map(regionNode)) : null;
  return el('section', { class: 'sheet', 'data-sheet': revision },
    el('div', { class: 'sheet-head' }, el('h2', {}, '覆盖图', helpLink(['contexts', '覆盖图'], '覆盖图')), el('span', { class: 'muted' }, label + ' ', hash(revision), ' · ', summary),
      el('span', { class: 'sheet-legend', 'aria-hidden': 'true' }, el('i', { class: 'legend-modelled' }), '已建模',
        el('i', { class: 'legend-open' }), '尚无概念', el('i', { class: 'legend-gap' }), '需要处理')),
    map ? el('div', { class: 'sheet-map' }, map) : muted('此修订还没有数据表。扫描数据源后，这里会画出每张表和它们之间的关系。'),
    gaps.length > 0 && el('ul', { class: 'sheet-gaps', 'aria-label': '能力问题缺口' }, gaps.slice(0, 6).map(question =>
      el('li', { 'data-gap': question.evaluationId }, el('strong', {}, question.question),
        el('span', {}, question.gaps.map(gap => gapKinds[gap.kind] ?? gap.kind).join('、') || '未覆盖'),
        link(contextPath(id, 'ontology'), '在本体页处理')))));
}
