// The user guide (docs/guide/*.md) as HTML pages at /help/<page>, rendered on the server so they need no script and
// work under the Workbench CSP. The renderer covers the Markdown the guide uses: headings, paragraphs, lists, tables,
// fenced code, inline code, bold and links. Everything else is escaped text.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { slug } from './help-links.mjs';

// The image copies docs/guide to ./help; a checkout reads it in place.
const directories = [new URL('../help/', import.meta.url), new URL('../../../docs/guide/', import.meta.url)];
const directory = directories.find(url => existsSync(url));
const order = ['README', 'roles', 'contexts', 'sources', 'documents', 'model', 'ontology', 'quality', 'releases', 'access',
  'playground', 'settings', 'agents', 'glossary'];

const escape = text => String(text).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

// Guide links stay inside /help; links to other repository files are shown as text, since the Workbench does not serve them.
function href(target) {
  if (/^https?:\/\//.test(target)) return { url: target, external: true };
  if (target.startsWith('#')) return { url: target };
  const match = /^([a-z][a-z0-9-]*)\.md(#.*)?$/i.exec(target);
  if (!match) return null;
  const page = match[1] === 'README' ? '' : match[1];
  return { url: '/help' + (page ? '/' + page : '') + (match[2] ? '#' + encodeURIComponent(decodeURIComponent(match[2].slice(1))) : '') };
}

export function inline(text) {
  const parts = [];
  const pattern = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    parts.push(escape(text.slice(last, match.index)));
    if (match[1] !== undefined) parts.push('<code>' + escape(match[1]) + '</code>');
    else if (match[2] !== undefined) parts.push('<strong>' + inline(match[2]) + '</strong>');
    else {
      const target = href(match[4]);
      parts.push(target ? '<a href="' + escape(target.url) + '"' + (target.external ? ' target="_blank" rel="noopener"' : '') + '>'
        + inline(match[3]) + '</a>' : inline(match[3]));
    }
    last = match.index + match[0].length;
  }
  parts.push(escape(text.slice(last)));
  return parts.join('');
}

const cellsOf = line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());

export function renderMarkdown(markdown) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const html = [];
  const ids = new Map();
  const headings = [];
  let index = 0;
  const idFor = text => {
    const base = slug(text.replace(/[`*]/g, '')) || 'section';
    const count = ids.get(base) ?? 0;
    ids.set(base, count + 1);
    return count ? base + '-' + count : base;
  };
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index++; continue; }
    // Screenshots are for readers of the repository; the Workbench does not serve them and its users see the real pages.
    if (/^!\[[^\]]*\]\([^)\s]+\)\s*$/.test(line)) { index++; continue; }
    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const id = idFor(heading[2]);
      if (level === 2) headings.push({ id, text: heading[2].replace(/[`*]/g, '') });
      html.push('<h' + level + ' id="' + escape(id) + '">' + inline(heading[2]) + '</h' + level + '>');
      index++;
      continue;
    }
    if (line.startsWith('```')) {
      const body = [];
      index++;
      while (index < lines.length && !lines[index].startsWith('```')) body.push(lines[index++]);
      index++;
      html.push('<pre><code>' + escape(body.join('\n')) + '</code></pre>');
      continue;
    }
    if (line.trim().startsWith('|') && /^\s*\|?\s*:?-{3,}/.test(lines[index + 1] ?? '')) {
      const head = cellsOf(line);
      index += 2;
      const rows = [];
      while (index < lines.length && lines[index].trim().startsWith('|')) rows.push(cellsOf(lines[index++]));
      html.push('<div class="help-table"><table><thead><tr>' + head.map(cell => '<th>' + inline(cell) + '</th>').join('')
        + '</tr></thead><tbody>' + rows.map(row => '<tr>' + row.map(cell => '<td>' + inline(cell) + '</td>').join('') + '</tr>').join('')
        + '</tbody></table></div>');
      continue;
    }
    const bullet = /^(\s*)([-*]|\d+\.)\s+/;
    if (bullet.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items = [];
      while (index < lines.length && (bullet.test(lines[index]) || (/^\s{2,}\S/.test(lines[index]) && items.length))) {
        const current = lines[index];
        if (bullet.test(current) && current.search(/\S/) === 0) items.push([current.replace(bullet, '')]);
        else items.at(-1).push(current.trim().replace(bullet, '· '));
        index++;
      }
      const tag = ordered ? 'ol' : 'ul';
      html.push('<' + tag + '>' + items.map(([first, ...rest]) => '<li>' + inline(first)
        + rest.map(text => '<br>' + inline(text)).join('') + '</li>').join('') + '</' + tag + '>');
      continue;
    }
    const paragraph = [];
    while (index < lines.length && lines[index].trim() && !/^(#{1,4}\s|```|\s*\||\s*([-*]|\d+\.)\s)/.test(lines[index])) paragraph.push(lines[index++].trim());
    html.push('<p>' + inline(paragraph.join('')) + '</p>');
  }
  return { html: html.join('\n'), headings, title: /^#\s+(.+)$/m.exec(markdown)?.[1] ?? 'SAGE 使用指南' };
}

const pages = new Map((directory ? readdirSync(directory) : []).filter(name => name.endsWith('.md'))
  .map(name => [name.replace(/\.md$/, ''), readFileSync(new URL(name, directory), 'utf8')]));
const titles = new Map([...pages].map(([name, text]) => [name, /^#\s+(.+)$/m.exec(text)?.[1] ?? name]));
const listed = [...order.filter(name => pages.has(name)), ...[...pages.keys()].filter(name => !order.includes(name)).sort()];

export const helpPages = () => listed;

// Returns the HTML of one guide page, or null when there is no such page.
export function helpPage(name) {
  const key = name || 'README';
  if (!(key === 'README' || /^[a-z][a-z0-9-]{0,40}$/.test(key)) || !pages.has(key)) return null;
  const { html, headings, title } = renderMarkdown(pages.get(key));
  const nav = listed.map(page => '<li><a href="/help' + (page === 'README' ? '' : '/' + page) + '"'
    + (page === key ? ' aria-current="page"' : '') + '>' + escape(page === 'README' ? '指南首页' : titles.get(page)) + '</a></li>').join('');
  const toc = headings.length > 1 ? '<nav class="help-toc" aria-label="本页目录"><p>本页目录</p><ul>'
    + headings.map(item => '<li><a href="#' + escape(encodeURIComponent(item.id)) + '">' + escape(item.text) + '</a></li>').join('') + '</ul></nav>' : '';
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>' + escape(key === 'README' ? 'SAGE 使用指南' : title + ' · SAGE 使用指南') + '</title><link rel="stylesheet" href="/sage-ui/style.css"></head><body class="help-body">'
    + '<a class="skip" href="#guide">跳到正文</a><header class="topbar"><a class="brand" href="/"><strong>SAGE</strong></a>'
    + '<span class="help-title">使用指南</span><div class="topbar-end"><a class="help-back" href="/">返回工作台</a></div></header>'
    + '<div class="help-layout"><nav class="help-nav" aria-label="使用指南"><ul>' + nav + '</ul></nav>'
    + '<main id="guide" class="help-main"><article class="help-article">' + html + '</article>' + toc + '</main></div></body></html>';
}
