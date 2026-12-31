import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { helpPage, helpPages, inline, renderMarkdown } from './help.mjs';
import { helpFor, slug, tabSections } from './help-links.mjs';
import { contextTabs } from './routes.mjs';

const guide = new URL('../../../docs/guide/', import.meta.url);
const files = readdirSync(guide).filter(name => name.endsWith('.md'));
const anchorsOf = name => new Set([...renderMarkdown(readFileSync(new URL(name + '.md', guide), 'utf8')).html.matchAll(/ id="([^"]+)"/g)]
  .map(match => match[1].replace(/&amp;/g, '&')));

test('headings get GitHub-style ids and text is escaped', () => {
  assert.equal(slug('Context 管理员'), 'context-管理员');
  assert.equal(slug('数据源、文档与最近活动'), '数据源文档与最近活动');
  assert.equal(slug('AI 建议'), 'ai-建议');
  const { html, headings } = renderMarkdown('# 标题\n\n## 第一节\n\n正文 <script>alert(1)</script> **粗体** `code<b>`\n\n## 第一节\n');
  assert.match(html, /<h2 id="第一节">第一节<\/h2>[\s\S]*<h2 id="第一节-1">/);
  assert.ok(!html.includes('<script>'));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; <strong>粗体<\/strong> <code>code&lt;b&gt;<\/code>/);
  assert.equal(headings.length, 2);
});

test('links stay in the guide, external links open apart and other repository files become text', () => {
  assert.equal(inline('[访问控制](access.md#行级权限维度)'), '<a href="/help/access#%E8%A1%8C%E7%BA%A7%E6%9D%83%E9%99%90%E7%BB%B4%E5%BA%A6">访问控制</a>');
  assert.equal(inline('[首页](README.md)'), '<a href="/help">首页</a>');
  assert.equal(inline('[AWS](https://docs.amazonaws.cn/)'), '<a href="https://docs.amazonaws.cn/" target="_blank" rel="noopener">AWS</a>');
  assert.equal(inline('[部署](../production.md)'), '部署');
  assert.ok(!inline('[x](javascript:alert(1))').includes('<a'));
});

test('tables, lists and code blocks render', () => {
  const { html } = renderMarkdown('| 列 | 说明 |\n| --- | --- |\n| a | <b> |\n\n1. 一\n2. 二\n   - 子项\n\n```\n<x>\n```\n');
  assert.match(html, /<table><thead><tr><th>列<\/th><th>说明<\/th><\/tr><\/thead><tbody><tr><td>a<\/td><td>&lt;b&gt;<\/td><\/tr>/);
  assert.match(html, /<ol><li>一<\/li><li>二<br>· 子项<\/li><\/ol>/);
  assert.match(html, /<pre><code>&lt;x&gt;<\/code><\/pre>/);
});

test('screenshot lines are left out of the rendered page', () => {
  const { html } = renderMarkdown('前文\n\n![概览页](images/context-overview.png)\n\n后文 ![x](y.png) 保留\n');
  assert.equal(html, '<p>前文</p>\n<p>后文 !x 保留</p>');
});

test('every link in the guide points to an existing page and section', () => {
  const broken = [];
  for (const file of files) {
    const text = readFileSync(new URL(file, guide), 'utf8');
    for (const [link, target] of text.matchAll(/!?\[[^\]]*\]\(([^)\s]+)\)/g)) {
      if (/^https?:/.test(target)) continue;
      if (link.startsWith('!')) { if (!existsSync(new URL(target, guide))) broken.push(file + ' -> ' + target); continue; }
      const [path, anchor] = target.split('#');
      const page = path ? path.replace(/\.md$/, '') : file.replace(/\.md$/, '');
      if (path && !files.includes(path)) { broken.push(file + ' -> ' + target); continue; }
      if (anchor && !anchorsOf(page).has(decodeURIComponent(anchor))) broken.push(file + ' -> ' + target);
    }
  }
  assert.deepEqual(broken, []);
});

test('every help link of the Workbench lands on a guide section, and every Context tab has one', () => {
  const titles = ['数据源', '文档', '修订状态', '最近活动', 'MCP 接入', '基本信息', '从 Glue 目录挂载数据库', '按名称挂载数据库', '已挂载的数据库',
    '业务文档', '上传新文档', '模型状态', '目录扫描', '语义模型', '试算结果', '提交审核', '待审核', '概念与关系', 'AI 建议', '能力问题覆盖',
    '导入本体', '导入结果', '导出', '业务规则', '规则推断', '运行记录', '标准问题', '定时检查', '发布门禁', '修订列表', '修订对比', '审核待审修订',
    '修订', '行级权限维度', '授权', 'Lake Formation 同步', '归档', '系统设置', '当前身份', '访问组', '部署', '变更记录', 'Context', '你想了解什么？'];
  const targets = [...titles.map(title => [title, helpFor(title)]), ...Object.keys(contextTabs).map(tab => [tab, tabSections[tab]])];
  for (const [label, target] of targets) {
    assert.ok(target, 'no help for ' + label);
    const [page, section] = target;
    assert.ok(files.includes(page + '.md'), label + ': no page ' + page);
    if (section) assert.ok(anchorsOf(page).has(slug(section)), label + ': no section ' + section + ' in ' + page);
  }
});

test('every guide page is served with its index and table of contents, and unknown pages are not', () => {
  assert.deepEqual(helpPages().slice(0, 3), ['README', 'roles', 'contexts']);
  const page = helpPage('quality');
  assert.match(page, /<title>质量 · SAGE 使用指南<\/title>/);
  assert.match(page, /<a href="\/help\/quality" aria-current="page">质量<\/a>/);
  assert.match(page, /本页目录[\s\S]*<a href="#%E4%B8%9A%E5%8A%A1%E8%A7%84%E5%88%99">业务规则<\/a>/);
  assert.ok(!/<script/.test(page));
  assert.match(helpPage(''), /<title>SAGE 使用指南<\/title>/);
  for (const name of ['nope', '../production', 'README.md', 'x'.repeat(60)]) assert.equal(helpPage(name), null);
});
