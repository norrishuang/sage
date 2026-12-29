// 系统设置: what this deployment runs and who the current identity is. Access groups and the catalog history come from
// the admin catalog, so only catalog administrators see them.
import { el, facts, grantScope, heading, panel, rememberPlants, roleNames, timestamp } from './views.mjs';
import { actor, code, copyBlock, joined, muted, table } from './parts.mjs';

const modes = { lightweight: '轻量', advanced: '高级' };
export const catalogEvents = {
  'domain.created': '创建 Context', 'domain.updated': '修改 Context', 'domain.archived': '归档 Context',
  'grants.updated': '更新授权', 'access.synced': '同步 Lake Formation', 'source.attached': '挂载数据库', 'source.checked': '重新检查数据库', 'source.removed': '移除数据库'
};

function identityPanel({ subject, issuer, roles, accessGroups, contexts }) {
  return panel('当前身份', facts([['主体', code(subject)], ['签发方', code(issuer)],
    ['角色', joined(roles?.map(role => roleNames[role] ?? role)) ?? '无'], ['访问组', joined(accessGroups) ?? '无']]),
  contexts.length > 0 && table(['Context', '角色', '维度取值'], contexts.flatMap(context => context.grants.map(grant => el('tr', {},
    el('td', {}, context.name), el('td', {}, roleNames[grant.role] ?? grant.role), el('td', {}, grantScope(grant)))))));
}

function deploymentPanel(capabilities = {}) {
  const { mode, modelConfigured, mcpEndpoint } = capabilities;
  return panel('部署', facts([['部署模式', mode ? [modes[mode] ?? mode, ' ', code(mode)] : '未知'],
    ['模型', modelConfigured ? '已配置' : '未配置'], ['MCP 端点', code(mcpEndpoint) ?? '未启用']]),
  !modelConfigured && muted('未配置模型时，扫描不做 LLM 归纳，问答只使用已验证查询。'),
  mcpEndpoint && copyBlock(mcpEndpoint, 'copy-endpoint'));
}

function groupsPanel(groups = []) {
  return panel('访问组', muted('访问组来自部署配置，此处只读。请在各 Context 的「访问控制」中授权。'),
    groups.length ? table(['访问组', '身份提供方的组'], groups.map(group => el('tr', { 'data-group': group.id },
      el('th', { scope: 'row' }, code(group.id)), el('td', {}, joined(group.idpGroups) ?? '无')))) : muted('部署配置中没有访问组。'));
}

function historyPanel(catalog) {
  const names = new Map(catalog.contexts.map(context => [context.id, context.name]));
  const items = [...(catalog.history ?? [])].sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return panel('变更记录', items.length ? el('ol', { class: 'source-list', 'data-history': true }, items.map(item => el('li', {},
    el('strong', {}, catalogEvents[item.event] ?? item.event),
    ' · ' + [item.contextId && (names.get(item.contextId) ?? item.contextId), item.database,
      item.failed && item.failed + ' 项未生效', actor(item.actor), timestamp(item.at)]
      .filter(Boolean).join(' · '))))
    : muted('暂无变更记录。'), muted('仅显示最近 50 条。语义模型的历史见各 Context 的「发布」。'));
}

export async function settingsPage(identity, admin) {
  const page = [heading('系统设置', '查看当前身份、部署信息和 Context 目录的变更记录。'), identityPanel(identity),
    deploymentPanel(identity.capabilities)];
  if (identity.capabilities?.catalogAdmin !== true) return page;
  try {
    const catalog = await admin.read('catalog');
    rememberPlants(catalog.plants);
    return [...page, groupsPanel(catalog.accessGroups), historyPanel(catalog)];
  } catch (error) {
    if (admin.signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
    return [...page, admin.error(error, () => admin.refresh())];
  }
}
