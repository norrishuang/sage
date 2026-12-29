// 数据源 tab: the Glue databases attached to a Context, and the forms that attach more.
import { el, facts, panel, timestamp } from './views.mjs';
import { commandBlock, commandDetails, writer } from './writer.mjs';
import { actor, badge, button, code, confirmation, conflictNote, contextApi, editable, field, joined, muted, readOnlyNote,
  table } from './parts.mjs';

const enc = encodeURIComponent;
const globPattern = /^[a-z0-9_*]{1,128}$/;
const access = {
  ready: ['可读取', 'ready'], describe_only: ['仅可描述', 'warning'], none: ['无权限', 'blocked'],
  needs_grant: ['需要授权', 'warning'], location_unregistered: ['存储位置未注册', 'warning']
};
const accessHelp = {
  needs_grant: '工作台角色还没有此数据库的 Lake Formation 权限。请 Lake Formation 管理员执行下列命令，然后重新检查。',
  location_unregistered: '部分表的存储位置尚未在 Lake Formation 注册。请 Lake Formation 管理员执行下列命令，然后重新检查。'
};
// Instructions come back from attach and check. Keep them for this page session so they survive a reload of the catalog.
const instructionCache = new Map();

export const accessBadge = value => {
  const [label, tone] = access[value] ?? [value ?? '未检查', 'warning'];
  return badge(label, 'access-' + tone);
};
const cacheKey = (domain, database) => domain.id + '/' + database;

function globs(input) {
  const values = input.value.trim().toLowerCase().split(/[\s,，]+/).filter(Boolean);
  return values.length <= 50 && values.every(value => globPattern.test(value)) ? values : null;
}

export function globMatch(pattern, name) {
  const expression = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp('^' + expression + '$').test(name);
}

function instructionBlock(lines) {
  const text = lines.join('\n');
  const copied = el('span', { role: 'status', class: 'query-status' });
  return el('div', { class: 'admin-instructions' },
    commandBlock(lines),
    el('div', { class: 'semantic-actions' }, button('复制命令', async () => {
      try {
        await navigator.clipboard.writeText(text);
        copied.textContent = '已复制。';
      } catch {
        copied.textContent = '无法访问剪贴板，请手动选择命令复制。';
      }
    }, 'copy-instructions'), copied));
}

const scopeFact = (domain, source) => domain.scope ? [['权限列（' + domain.scope.label + '）', code(source.scopeColumn) ?? '未指定']] : [];
const unscopedText = (domain, column, names) => (column ? '以下表没有权限列 ' + column : '尚未指定权限列，以下表不按' + domain.scope.label + '限定') +
  '，获得授权的人可以读取它们的全部行：' + names.slice(0, 20).join('、') + (names.length > 20 ? ' 等 ' + names.length + ' 张表' : '') + '。';

function sourceItem(catalog, domain, source, actions) {
  const control = writer(actions);
  const key = cacheKey(domain, source.database);
  const instructions = source.instructions ?? instructionCache.get(key);
  const path = contextApi(domain, '/sources/' + enc(source.database));
  const detach = confirmation('移除后，「' + domain.name + '」的语义模型扫描不再读取 ' + source.database +
    '。已批准的模型不受影响，直到下一次审核。确认移除？', '确认移除', 'confirm-detach', () =>
    control.send(path, { expectedVersion: catalog.version }, { method: 'DELETE', conflict: conflictNote, onSuccess: () => {
      instructionCache.delete(key);
      actions.refresh('已从「' + domain.name + '」移除 ' + source.database + '。');
    } }));
  return el('article', { class: 'semantic-item', 'data-source': source.database },
    el('div', { class: 'panel-title' }, el('strong', {}, source.database), accessBadge(source.access)),
    facts([['包含的表', joined(source.include) ?? '全部'], ['排除的表', joined(source.exclude) ?? '无'],
      ...scopeFact(domain, source), ['挂载人', actor(source.addedBy)], ['挂载时间', timestamp(source.addedAt)]]),
    source.unscopedTables?.length > 0 && el('p', { class: 'semantic-pending', 'data-notice': 'unscoped-tables' },
      unscopedText(domain, source.scopeColumn, source.unscopedTables)),
    source.access !== 'ready' && muted(accessHelp[source.access] ?? '尚未确认工作台能否读取此数据库。请重新检查。'),
    source.access !== 'ready' && instructions?.length > 0 && instructionBlock(instructions),
    // A check records the current Lake Formation state whatever the catalog version, so it carries no expected version.
    el('div', { class: 'semantic-actions' }, control.button('重新检查', () => control.send(path + '/check', {}, { pending: '正在检查 Lake Formation 权限…', conflict: conflictNote, onSuccess: result => {
        const checked = result.source ?? result;
        remember(domain, checked.database ?? source.database, checked.access, result.instructions ?? checked.instructions);
        actions.refresh(source.database + ' 检查完成：' + (access[checked.access]?.[0] ?? checked.access) + '。');
      } }), 'check-source'), button('移除', detach.open, 'detach-source')),
    detach.area, control.status, control.feedback);
}

function remember(domain, database, status, instructions) {
  const key = cacheKey(domain, database);
  if (status !== 'ready' && instructions?.length) instructionCache.set(key, instructions);
  else instructionCache.delete(key);
}

function tablesView(catalog, domain, database, data, actions) {
  const control = writer(actions);
  const tables = data.tables ?? [];
  const include = el('input', { type: 'text', name: 'include', placeholder: '例如 orders*, dim_*', spellcheck: 'false', oninput: update });
  const exclude = el('input', { type: 'text', name: 'exclude', placeholder: '例如 *_tmp', spellcheck: 'false', oninput: update });
  const scope = el('select', { name: 'scopeColumn', onchange: warnUnscoped });
  const unscoped = el('div', { role: 'status' });
  const list = el('div');
  const summary = el('p', { class: 'muted', role: 'status' });

  function matched() {
    const included = globs(include);
    const excluded = globs(exclude);
    if (!included || !excluded) return null;
    return tables.filter(item => (!included.length || included.some(pattern => globMatch(pattern, item.name))) &&
      !excluded.some(pattern => globMatch(pattern, item.name)));
  }

  function update() {
    const selected = matched();
    const names = new Set(selected?.map(item => item.name));
    list.replaceChildren(tables.length ? table(['表', '列', '存储位置', '纳入'], tables.map(item => el('tr', { 'data-table': item.name },
      el('th', { scope: 'row' }, code(item.name), el('small', {}, ' ' + [item.type, item.format].filter(Boolean).join(' · '))),
      el('td', {}, el('details', {}, el('summary', {}, item.columns?.length + ' 列'),
        el('ul', { class: 'source-list' }, (item.columns ?? []).map(column => el('li', {}, code(column.name), ' · ' + column.type))))),
      el('td', {}, code(item.location), ' ', item.locationRegistered === true ? badge('已注册', 'access-ready')
        : item.locationRegistered === false ? badge('未注册', 'access-warning') : badge('未知', 'access-static')),
      el('td', {}, names.has(item.name) ? badge('纳入', 'access-ready') : badge('不纳入', 'access-static')))))
      : muted('此数据库中没有表。'));
    summary.textContent = selected ? '筛选后纳入 ' + selected.length + ' / ' + tables.length + ' 张表。'
      : '表名筛选只能包含小写字母、数字、下划线和 *，每项最多 50 个。';
    if (!domain.scope) return;
    // Columns that most of the tables have come first.
    const previous = scope.value;
    const columns = new Map();
    for (const { columns: own = [] } of selected ?? []) {
      for (const { name, type } of own) columns.set(name, { name, type, count: (columns.get(name)?.count ?? 0) + 1 });
    }
    scope.replaceChildren(el('option', { value: '' }, '请选择'), ...[...columns.values()].sort((a, b) => b.count - a.count)
      .map(({ name, type, count }) => el('option', { value: name }, name + ' · ' + type + ' · ' + count + '/' + selected.length + ' 张表')));
    scope.value = columns.has(previous) ? previous : '';
    warnUnscoped();
  }

  function warnUnscoped() {
    const names = (matched() ?? []).filter(item => !item.columns?.some(column => column.name === scope.value)).map(item => item.name);
    unscoped.replaceChildren(...(names.length ? [el('p', { class: 'semantic-pending', 'data-notice': 'unscoped-tables' },
      unscopedText(domain, scope.value, names))] : []));
  }

  function submit() {
    const selected = matched();
    if (!selected) return control.warn('表名筛选只能包含小写字母、数字、下划线和 *，每项最多 50 个。');
    if (!selected.length) return control.warn('筛选条件没有匹配任何表。');
    const included = globs(include);
    const excluded = globs(exclude);
    return control.send(contextApi(domain, '/sources'), { expectedVersion: catalog.version, source: { database,
      ...(included.length ? { include: included } : {}), ...(excluded.length ? { exclude: excluded } : {}),
      ...(domain.scope && scope.value ? { scopeColumn: scope.value } : {}) } }, {
      pending: '正在挂载并检查 Lake Formation 权限…', conflict: conflictNote,
      onSuccess: result => {
        const source = result.source ?? result;
        const status = source.access;
        remember(domain, database, status, result.instructions ?? source.instructions);
        actions.refresh('已把 ' + database + ' 挂载到「' + domain.name + '」。' + (status === 'ready' ? '工作台可以读取。'
          : status === 'needs_grant' ? '需要 Lake Formation 管理员授权，命令见下方。'
            : status === 'location_unregistered' ? '部分存储位置尚未注册，命令见下方。' : ''));
      }
    });
  }

  update();
  return el('form', { class: 'source-form', 'data-form': 'attach', onsubmit: event => {
    event.preventDefault();
    return submit();
  } }, el('h3', {}, database), list, summary,
  el('div', { class: 'source-fields' }, field('仅包含的表（可选，支持 *）', include), field('排除的表（可选，支持 *）', exclude),
    domain.scope && field('权限列（' + domain.scope.label + '）', scope)),
  domain.scope ? [muted('权限列保存每行数据所属的' + domain.scope.label + '，列中的值须为此 Context 的维度取值标识。授权、SQL 检查和 Lake Formation 行过滤器都按它限定数据行。'), unscoped]
    : muted('此 Context 没有行级权限维度，获得授权的人可以读取纳入的全部行。'),
  el('div', { class: 'form-actions' }, control.status, control.button('挂载到「' + domain.name + '」', submit, 'attach-source', 'primary')),
  control.feedback);
}

function glueBrowser(catalog, domain, actions) {
  const body = el('div');
  const detail = el('div');
  const attached = new Set((domain.sources ?? []).map(source => source.database));

  async function openDatabase(name) {
    detail.replaceChildren(el('p', { role: 'status', class: 'muted' }, '正在读取 ' + name + ' 的表…'));
    try {
      const data = await actions.read('glue/databases/' + enc(name) + '/tables');
      if (!actions.signal.aborted) detail.replaceChildren(tablesView(catalog, domain, name, data, actions));
    } catch (error) {
      if (actions.signal.aborted) return;
      const commands = commandDetails.has(error.code) && Array.isArray(error.details) && error.details.length > 0;
      detail.replaceChildren(...[actions.error(error, () => openDatabase(name)), commands && instructionBlock(error.details)].filter(Boolean));
    }
  }

  async function load() {
    body.replaceChildren(el('p', { role: 'status', class: 'muted' }, '正在读取 Glue 数据库…'));
    try {
      const data = await actions.read('glue/databases');
      if (actions.signal.aborted) return;
      body.replaceChildren(...[
        data.lakeFormation?.workbenchIsAdmin !== true && el('p', { class: 'semantic-pending', 'data-notice': 'lake-formation' },
          '工作台角色不是 Lake Formation 管理员。目录只列出它能看到的数据库，挂载时也无法自动授权；请按挂载后显示的命令请 Lake Formation 管理员授权。'),
        data.databases?.length ? table(['数据库', '说明', '存储位置', '工作台权限', ''], data.databases.map(item =>
          el('tr', { 'data-database': item.name }, el('th', { scope: 'row' }, code(item.name)), el('td', {}, item.description ?? ''),
            el('td', {}, code(item.locationUri)), el('td', {}, accessBadge(item.access)),
            el('td', {}, attached.has(item.name) ? badge('已挂载')
              : button('查看表', () => openDatabase(item.name), 'open-database')))))
          : muted('没有工作台可见的 Glue 数据库。'),
        detail
      ].filter(Boolean));
    } catch (error) {
      if (!actions.signal.aborted) body.replaceChildren(actions.error(error, load));
    }
  }

  void load();
  return panel('从 Glue 目录挂载数据库', body);
}

// Lake Formation lists only databases the Workbench role can already describe, so a new database is attached by
// name; the reply then shows the grant commands for a Lake Formation administrator.
function attachByName(catalog, domain, actions) {
  const control = writer(actions);
  const name = el('input', { type: 'text', name: 'databaseName', placeholder: 'Glue 数据库名，例如 sales_mart', spellcheck: 'false' });
  const scope = el('input', { type: 'text', name: 'scopeColumn', placeholder: '权限列，例如 region_code', spellcheck: 'false' });
  const submit = () => {
    const database = name.value.trim();
    const column = domain.scope ? scope.value.trim() : '';
    if (!/^[a-z_][a-z0-9_]{0,127}$/.test(database)) return control.warn('数据库名只能包含小写字母、数字和下划线。');
    if (column && !/^[a-z_][a-z0-9_]{0,127}$/.test(column)) return control.warn('权限列名只能包含小写字母、数字和下划线。');
    return control.send(contextApi(domain, '/sources'), { expectedVersion: catalog.version,
      source: { database, ...(column ? { scopeColumn: column } : {}) } }, {
      pending: '正在挂载并检查 Lake Formation 权限…', conflict: conflictNote,
      onSuccess: result => {
        const source = result.source ?? result;
        remember(domain, database, source.access, result.instructions ?? source.instructions);
        actions.refresh('已把 ' + database + ' 挂载到「' + domain.name + '」。' + (source.access === 'ready' ? '工作台可以读取。'
          : '需要 Lake Formation 管理员授权或注册存储位置，命令见上方。'));
      }
    });
  };
  return panel('按名称挂载数据库', el('div', {},
    muted('目录中看不到的数据库（工作台尚无 Lake Formation 权限）可以按名称挂载，挂载后会给出授权命令。'),
    domain.scope && muted('权限列保存每行数据所属的' + domain.scope.label + '。没有该列的表对获得授权的人全部可见。'),
    el('div', { class: 'semantic-options' }, name, domain.scope && scope, button('挂载', submit, 'attach-by-name')),
    control.status));
}

// Static and archived Contexts list their databases without any action.
function sourceFacts(domain, source) {
  return el('article', { class: 'semantic-item', 'data-source': source.database },
    el('div', { class: 'panel-title' }, el('strong', {}, source.database), source.access && accessBadge(source.access)),
    facts([['包含的表', joined(source.include) ?? '全部'], ['排除的表', joined(source.exclude) ?? '无'],
      ...scopeFact(domain, source)]));
}

export function sourcesTab(catalog, domain, actions, { platformAdmin = false } = {}) {
  const sources = domain.sources ?? [];
  if (!editable(domain)) {
    return [panel('已挂载的数据库', muted(readOnlyNote(domain)), sources.length ? sources.map(source => sourceFacts(domain, source)) : muted('没有已挂载的数据库。'))];
  }
  // Attaching data can grant group roles new tables, so only platform administrators manage sources.
  if (!platformAdmin) {
    return [panel('已挂载的数据库', muted('挂载、检查和移除数据源需要平台管理员（部署配置中的 admin）。'),
      sources.length ? sources.map(source => sourceFacts(domain, source)) : muted('没有已挂载的数据库。'))];
  }
  return [
    panel('已挂载的数据库', sources.length ? sources.map(source => sourceItem(catalog, domain, source, actions))
      : muted('尚未挂载数据库。从下方的 Glue 目录选择数据库，或按名称挂载。')),
    glueBrowser(catalog, domain, actions),
    attachByName(catalog, domain, actions)
  ];
}
