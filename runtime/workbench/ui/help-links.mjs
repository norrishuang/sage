// Links from the Workbench to the user guide (docs/guide), served at /help/<page>. One map ties each panel title,
// page heading and Context tab to its guide section, so a heading gets its "?" link without per-page wiring.
// Shared with the server renderer, which gives headings the same ids.

// GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens. Chinese stays as written.
export function slug(text) {
  return String(text).trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-');
}

export const helpPath = (page, section) => '/help/' + page + (section ? '#' + encodeURIComponent(slug(section)) : '');

const sections = {
  // Context list and overview
  'Context': ['contexts', 'Context 列表'], '修订状态': ['contexts', '发布门禁与修订状态'], '最近活动': ['contexts', '数据源、文档与最近活动'],
  'MCP 接入': ['agents'], '基本信息': ['settings', '基本信息'], '文档': ['documents'], '数据源': ['sources'],
  // 数据源
  '从 Glue 目录挂载数据库': ['sources', '从 Glue 目录挂载数据库'], '按名称挂载数据库': ['sources', '按名称挂载数据库'],
  '已挂载的数据库': ['sources', '已挂载的数据库'],
  // 文档
  '业务文档': ['documents'], '上传新文档': ['documents', '上传新文档'],
  // 语义模型
  '模型状态': ['model', '模型状态'], '目录扫描': ['model', '扫描'], '语义模型': ['model'], '试算结果': ['model', '试运行'],
  '提交审核': ['releases', '提交审核'], '待审核': ['releases', '审核与批准'],
  // 本体
  '概念与关系': ['ontology', '概念与关系'], 'AI 建议': ['ontology', 'AI 建议'], '能力问题覆盖': ['ontology', '能力问题覆盖'],
  '导入本体': ['ontology', '导入本体'], '导入结果': ['ontology', '导入本体'], '导出': ['ontology', '导出'],
  // 质量
  '业务规则': ['quality', '业务规则'], '规则推断': ['quality', '规则推断'], '运行记录': ['quality', '运行记录'],
  '标准问题': ['quality', '标准问题'], '定时检查': ['quality', '定时检查'],
  // 发布
  '发布门禁': ['releases', '发布门禁'], '修订列表': ['releases', '修订列表'], '修订对比': ['releases', '修订对比'],
  '审核待审修订': ['releases', '审核与批准'], '修订': ['releases'],
  // 访问控制
  '行级权限维度': ['access', '行级权限维度'], '授权': ['access', '授权'], 'Lake Formation 同步': ['access', 'Lake Formation 同步'],
  // 设置
  '归档': ['settings', '归档'], '系统设置': ['settings', '系统设置'], '当前身份': ['settings', '系统设置'], '访问组': ['settings', '系统设置'],
  '部署': ['settings', '系统设置'], '变更记录': ['settings', '系统设置'],
  // Playground
  'Playground': ['playground'], '你想了解什么？': ['playground', '提问']
};

export const tabSections = {
  overview: ['contexts', '概览'], sources: ['sources'], documents: ['documents'], model: ['model'], ontology: ['ontology'],
  releases: ['releases'], quality: ['quality'], access: ['access'], ask: ['playground', '试问'], settings: ['settings', 'Context 设置']
};

export const helpFor = title => sections[title] ?? null;

// A small "?" link opening the guide in a new tab, so unsaved work on the page stays. The "?" is drawn by the stylesheet
// and the link is named by aria-label, so heading text stays the heading's own.
export function helpLink([page, section], label) {
  const link = document.createElement('a');
  link.setAttribute('class', 'help-link');
  link.setAttribute('href', helpPath(page, section));
  link.setAttribute('target', '_blank');
  link.setAttribute('rel', 'noopener');
  link.setAttribute('aria-label', '使用说明：' + label);
  link.setAttribute('title', '使用说明：' + label);
  return link;
}
