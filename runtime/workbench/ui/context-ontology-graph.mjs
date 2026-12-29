// The concept graph of the 本体 tab. The layout depends only on the model, so the same model always looks the same.
import { el } from './views.mjs';

const size = { width: 168, height: 46, columnGap: 132, rowGap: 26, margin: 20, rows: 6, perRow: 4 };
const byId = (a, b) => a < b ? -1 : a > b ? 1 : 0;

// Chinese characters take the width of two Latin ones.
function shorten(text, units) {
  let used = 0;
  let result = '';
  for (const char of text) {
    used += /[\u1100-\u{10FFFF}]/u.test(char) ? 2 : 1;
    if (used > units) return result + '…';
    result += char;
  }
  return result;
}

// Each connected group starts at its best connected concept, with one column per step away from it. Groups stack from
// top to bottom, and concepts without a relationship follow in rows.
export function layout(concepts, relationships) {
  const neighbours = new Map(concepts.map(({ id }) => [id, new Set()]));
  const edges = relationships.filter(({ from, to }) => neighbours.has(from) && neighbours.has(to));
  for (const { from, to } of edges) {
    if (from === to) continue;
    neighbours.get(from).add(to);
    neighbours.get(to).add(from);
  }
  const ids = [...neighbours.keys()].sort((a, b) => neighbours.get(b).size - neighbours.get(a).size || byId(a, b));
  const nodes = new Map();
  const place = (id, column, y) => nodes.set(id, { id, x: size.margin + column * (size.width + size.columnGap), y,
    width: size.width, height: size.height });
  const step = size.height + size.rowGap;
  const seen = new Set();
  let top = size.margin;
  for (const root of ids) {
    if (seen.has(root) || !neighbours.get(root).size) continue;
    seen.add(root);
    const columns = [];
    for (let layer = [root]; layer.length;) {
      for (let at = 0; at < layer.length; at += size.rows) columns.push(layer.slice(at, at + size.rows));
      const next = [];
      // Following the order of the previous layer keeps related concepts at a similar height.
      for (const id of layer) {
        for (const other of [...neighbours.get(id)].sort(byId)) {
          if (seen.has(other)) continue;
          seen.add(other);
          next.push(other);
        }
      }
      layer = next;
    }
    const height = Math.max(...columns.map(column => column.length)) * step;
    columns.forEach((column, index) => column.forEach((id, row) =>
      place(id, index, top + (height - column.length * step) / 2 + row * step)));
    top += height + size.rowGap;
  }
  ids.filter(id => !nodes.has(id)).sort(byId).forEach((id, index, single) => {
    place(id, index % size.perRow, top + Math.floor(index / size.perRow) * step);
    if (index === single.length - 1) top += Math.ceil(single.length / size.perRow) * step;
  });

  const pairs = new Map();
  for (const edge of edges) {
    const pair = [edge.from, edge.to].sort(byId).join(' ');
    pairs.set(pair, [...pairs.get(pair) ?? [], edge]);
  }
  const lines = [...pairs.values()].flatMap(group => group.map((edge, index) => {
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    const offset = (index - (group.length - 1) / 2) * 15;
    const self = from === to;
    const y1 = from.y + size.height / 2 + (self ? offset - 8 : offset);
    const y2 = to.y + size.height / 2 + (self ? offset + 8 : offset);
    if (from.x === to.x) {
      // Concepts in one column connect around their right side.
      const x = from.x + size.width;
      return { id: edge.id, label: edge.label, path: `M${x} ${y1}C${x + 64} ${y1} ${x + 64} ${y2} ${x} ${y2}`, x: x + 50, y: (y1 + y2) / 2 };
    }
    const right = from.x < to.x;
    const x1 = right ? from.x + size.width : from.x;
    const x2 = right ? to.x : to.x + size.width;
    const middle = (x1 + x2) / 2;
    return { id: edge.id, label: edge.label, path: `M${x1} ${y1}C${middle} ${y1} ${middle} ${y2} ${x2} ${y2}`, x: middle, y: (y1 + y2) / 2 };
  }));
  const right = Math.max(0, ...[...nodes.values()].map(node => node.x + node.width));
  return { width: right + size.margin + 100, height: Math.max(top, size.height) + size.margin, nodes: [...nodes.values()], edges: lines };
}

function svg(tag, props = {}, ...children) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value != null) node.setAttribute(key, String(value));
  }
  node.append(...children.flat());
  return node;
}

const pressable = (label, pressed, choose) => ({ role: 'button', tabindex: 0, 'aria-pressed': String(pressed), 'aria-label': label,
  onclick: choose, onkeydown: event => {
    if (![' ', 'Enter'].includes(event.key)) return;
    event.preventDefault();
    choose();
  } });

// note returns the second line of a concept. select is called with the id of the chosen concept. With selectEdge,
// relationships can be chosen too: by their label, or by a wide invisible line along their path.
export function graph(concepts, relationships, { selected, select, note, selectedEdge, selectEdge }) {
  const plan = layout(concepts, relationships);
  const items = new Map(concepts.map(concept => [concept.id, concept]));
  const edgeLabel = edge => selectEdge ? svg('g', { class: 'ontology-edge-choice', 'data-edge-choice': edge.id,
    ...pressable(edge.label, edge.id === selectedEdge, () => selectEdge(edge.id)) },
  svg('title', {}, edge.label), svg('path', { class: 'ontology-hit', d: edge.path }),
  svg('text', { class: 'ontology-edge', x: edge.x, y: edge.y - 4 }, shorten(edge.label, 18)))
    : svg('text', { class: 'ontology-edge', x: edge.x, y: edge.y - 4 }, svg('title', {}, edge.label), shorten(edge.label, 18));
  return el('div', { class: 'ontology-graph' }, svg('svg', { viewBox: `0 0 ${plan.width} ${plan.height}`, width: plan.width, height: plan.height,
    role: 'group', 'aria-label': '概念关系图' },
  svg('defs', {}, svg('marker', { id: 'ontology-arrow', viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 8, markerHeight: 8, orient: 'auto' },
    svg('path', { d: 'M0 0L8 4L0 8z' }))),
  plan.edges.map(edge => svg('path', { d: edge.path, 'marker-end': 'url(#ontology-arrow)', 'data-edge': edge.id,
    'data-selected': edge.id === selectedEdge ? 'true' : null })),
  plan.edges.map(edgeLabel),
  plan.nodes.map(node => {
    const concept = items.get(node.id);
    const choose = () => select(node.id);
    return svg('g', { 'data-node': node.id, 'data-origin': concept.origin, ...pressable(concept.label, node.id === selected, choose) },
      svg('title', {}, concept.label), svg('rect', { x: node.x, y: node.y, width: node.width, height: node.height, rx: 8 }),
    svg('text', { x: node.x + node.width / 2, y: node.y + 20 }, shorten(concept.label, 22)),
    svg('text', { class: 'ontology-note', x: node.x + node.width / 2, y: node.y + 36 }, shorten(note(concept), 26)));
  })));
}
