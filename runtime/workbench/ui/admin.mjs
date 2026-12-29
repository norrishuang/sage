import { adminPath, adminTabs } from './routes.mjs';
import { el, facts, heading, link, panel, plantName, rememberPlants, roleNames, state, timestamp } from './views.mjs';
import { commandBlock, commandDetails, writer } from './writer.mjs';

const domainPattern = /^[a-z][a-z0-9-]{0,63}$/;
const scopePattern = /^[a-z][A-Za-z0-9]{0,63}$/;
const plantPattern = /^[A-Z][A-Z0-9-]{0,31}$/;
const globPattern = /^[a-z0-9_*]{1,128}$/;
export const grantRoles = ['planner', 'bi_reader', 'metric_owner', 'data_owner', 'editor', 'reviewer', 'quality_owner',
  'publisher', 'admin'];
const scopeLabels = ['区域', '店铺', '工厂'];
const access = {
  ready: ['可读取', 'ready'], describe_only: ['仅可描述', 'warning'], none: ['无权限', 'blocked'],
  needs_grant: ['需要授权', 'warning'], location_unregistered: ['存储位置未注册', 'warning']
};
const accessHelp = {
  needs_grant: '工作台角色还没有此数据库的 Lake Formation 权限。请 Lake Formation 管理员执行下列命令，然后重新检查。',
  location_unregistered: '部分表的存储位置尚未在 Lake Formation 注册。请 Lake Formation 管理员执行下列命令，然后重新检查。'
};
const events = {
  'domain.created': '创建业务域', 'domain.updated': '修改业务域', 'domain.archived': '归档业务域',
  'plants.created': '新增范围值', 'plant.created': '新增范围值', 'grants.updated': '更新授权',
  'source.attached': '挂载数据库', 'source.checked': '重新检查数据库', 'source.removed': '移除数据库', 'source.detached': '移除数据库'
};
const conflictNote = '重新加载会放弃此表单中未保存的修改。';
// Instructions come back from attach and check. Keep them for this page session so they survive a reload of the catalog.
const instructionCache = new Map();

const muted = value => el('p', { class: 'muted' }, value);
const code = value => value == null || value === '' ? null : el('code', {}, String(value));
const actor = value => typeof value === 'string' ? value : value?.subject;
const joined = values => values?.length ? values.map(String).join('、') : null;
const field = (label, control) => el('label', {}, el('span', {}, label), control);
const button = (label, onclick, hook, klass = 'secondary') =>
  el('button', { type: 'button', class: klass, 'data-action': hook, onclick }, label);
const badge = (label, klass) => el('span', { class: 'badge' + (klass ? ' ' + klass : '') }, label);
const accessBadge = value => {
  const [label, tone] = access[value] ?? [value ?? '未检查', 'warning'];
  return badge(label, 'access-' + tone);
};
const terms = value => [...new Set(value.split(/[\n,，、]+/).map(item => item.trim()).filter(Boolean))];
const enc = encodeURIComponent;
const domainApi = (domain, suffix = '') => 'domains/' + enc(domain.id) + suffix;
const cacheKey = (domain, database) => domain.id + '/' + database;
const table = (labels, rows) => el('div', { class: 'semantic-scroll' }, el('table', { class: 'semantic-table' },
  el('thead', {}, el('tr', {}, labels.map(label => el('th', { scope: 'col' }, label)))), el('tbody', {}, rows)));
const plantLabel = (catalog, id) => {
  const plant = catalog.plants?.find(item => item.id === id);
  return (plant?.name ?? plantName(id)) + (plant?.name && plant.name !== id ? '（' + id + '）' : '');
};

function globs(input) {
  const values = input.value.trim().toLowerCase().split(/[\s,，]+/).filter(Boolean);
  return values.length <= 50 && values.every(value => globPattern.test(value)) ? values : null;
}

export function globMatch(pattern, name) {
  const expression = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp('^' + expression + '$').test(name);
}

function confirmation(message, label, hook, run) {
  const area = el('div', { class: 'admin-confirm', role: 'group', hidden: true },
    el('p', {}, message),
    el('div', { class: 'semantic-actions' }, button(label, run, hook, 'primary'), button('取消', () => { area.hidden = true; }, 'cancel-confirm')));
  return { area, open: () => { area.hidden = false; area.querySelector('button')?.focus(); } };
}

// 业务域

function domainForm(catalog, domain, actions, close) {
  const control = writer(actions);
  const editing = Boolean(domain);
  const input = (name, value, extra = {}) => {
    const node = el('input', { type: 'text', name, spellcheck: 'false', ...extra });
    node.value = value ?? '';
    return node;
  };
  const id = input('id', domain?.id, { maxlength: 64, placeholder: '例如 ecommerce', readonly: editing });
  const name = input('name', domain?.name, { maxlength: 100 });
  const aliases = el('textarea', { name: 'aliases', rows: 2, placeholder: '每行一个，或用逗号分隔' });
  aliases.value = (domain?.aliases ?? []).join('\n');
  const description = el('textarea', { name: 'description', rows: 3, maxlength: 2000 });
  description.value = domain?.description ?? '';
  const scopeLabel = input('scopeLabel', domain?.scope?.label, { list: 'admin-scope-labels', maxlength: 20, placeholder: '例如 区域' });
  const scopeId = input('scopeId', domain?.scope?.id, { maxlength: 64, placeholder: '例如 region' });
  const existing = (catalog.plants ?? []).map(plant => {
    const box = el('input', { type: 'checkbox', name: 'plant', value: plant.id });
    box.checked = Boolean(domain?.plants?.includes(plant.id));
    return { id: plant.id, box, node: el('label', {}, box, plantLabel(catalog, plant.id)) };
  });
  const additions = [];
  const addList = el('div', { class: 'admin-rows' });

  function addPlant() {
    const row = { id: input('newPlantId', '', { maxlength: 32, placeholder: '例如 NORTH' }),
      name: input('newPlantName', '', { maxlength: 100, placeholder: '例如 华北区' }),
      aliases: input('newPlantAliases', '', { placeholder: '别名，逗号分隔' }) };
    row.node = el('div', { class: 'source-fields', 'data-new-plant': true }, field('标识', row.id), field('名称', row.name),
      field('别名（可选）', row.aliases), el('div', {}, button('移除', () => {
        additions.splice(additions.indexOf(row), 1);
        row.node.remove();
      }, 'remove-plant')));
    additions.push(row);
    addList.append(row.node);
    row.id.focus();
  }

  function submit() {
    const values = { id: id.value.trim(), name: name.value.trim(), scope: { id: scopeId.value.trim(), label: scopeLabel.value.trim() } };
    const known = new Set((catalog.plants ?? []).map(plant => plant.id));
    const created = additions.map(row => ({ id: row.id.value.trim(), name: row.name.value.trim(), aliases: terms(row.aliases.value) }));
    if (!editing && !domainPattern.test(values.id)) {
      return control.warn('业务域标识须以小写字母开头，只含小写字母、数字和连字符，最多 64 个字符。');
    }
    if (!editing && catalog.domains.some(item => item.id === values.id)) return control.warn('业务域标识 ' + values.id + ' 已存在。');
    if (!values.name) return control.warn('请输入业务域名称。');
    if (!values.scope.label) return control.warn('请输入授权维度名称，例如区域、店铺或工厂。');
    if (!scopePattern.test(values.scope.id)) {
      return control.warn('授权维度标识须以小写字母开头，只含字母和数字，例如 region、storeId。');
    }
    for (const plant of created) {
      if (!plantPattern.test(plant.id)) {
        return control.warn('范围值标识须以大写字母开头，只含大写字母、数字和连字符，最多 32 个字符：' + (plant.id || '（空）'));
      }
      if (known.has(plant.id) || created.filter(item => item.id === plant.id).length > 1) {
        return control.warn('范围值 ' + plant.id + ' 已存在。请直接勾选已有的范围值。');
      }
      if (!plant.name) return control.warn('请为范围值 ' + plant.id + ' 输入名称。');
    }
    const plants = [...existing.filter(item => item.box.checked).map(item => item.id), ...created.map(plant => plant.id)];
    if (!plants.length) return control.warn('请至少选择或新增一个范围值。');
    const body = { name: values.name, aliases: terms(aliases.value), description: description.value.trim(), scope: values.scope, plants };
    return control.send(editing ? domainApi(domain) : 'domains', {
      expectedVersion: catalog.version, domain: editing ? body : { id: values.id, ...body },
      ...(created.length ? { plants: created } : {})
    }, {
      method: editing ? 'PUT' : 'POST', conflict: conflictNote,
      onSuccess: () => actions.refresh((editing ? '已保存业务域「' : '已创建业务域「') + values.name + '」。')
    });
  }

  return el('form', { class: 'semantic-form admin-form', 'data-form': editing ? 'edit-domain' : 'create-domain', onsubmit: event => {
    event.preventDefault();
    return submit();
  } },
  el('h3', {}, editing ? '编辑业务域 · ' + domain.name : '新建业务域'),
  el('div', { class: 'source-fields' }, field('业务域标识', id), field('名称', name)),
  field('别名', aliases), field('说明', description),
  el('datalist', { id: 'admin-scope-labels' }, scopeLabels.map(label => el('option', { value: label }))),
  el('div', { class: 'source-fields' }, field('授权维度名称', scopeLabel), field('授权维度标识', scopeId)),
  el('fieldset', { class: 'semantic-options' }, el('legend', {}, '范围值'),
    existing.length ? existing.map(item => item.node) : muted('尚无范围值。请新增。')),
  addList, el('div', {}, button('新增范围值', addPlant, 'add-plant')),
  muted('范围值在所有业务域间共享。授权按范围值限定可见的数据行。'),
  el('div', { class: 'form-actions' }, control.status, el('div', { class: 'suggestions' }, button('取消', close, 'cancel-domain'),
    control.button(editing ? '保存业务域' : '创建业务域', submit, editing ? 'save-domain' : 'create-domain', 'primary'))),
  control.feedback);
}

function domainCard(catalog, domain, actions, edit) {
  const control = writer(actions);
  const managed = domain.managed === true;
  const archive = confirmation('归档后，「' + domain.name + '」及其授权不再生效，也不会出现在业务域选择中。确认归档？',
    '确认归档', 'confirm-archive', () => control.send(domainApi(domain, '/archive'), { expectedVersion: catalog.version }, {
      conflict: conflictNote, onSuccess: () => actions.refresh('已归档业务域「' + domain.name + '」。')
    }));
  return el('article', { class: 'panel', 'data-domain': domain.id },
    el('h2', { class: 'panel-title' }, domain.name, code(domain.id), managed ? badge('自管理') : badge('静态 · 只读', 'access-static'),
      domain.archived && badge('已归档', 'access-blocked')),
    facts([['别名', joined(domain.aliases)], ['说明', domain.description],
      ['授权维度', domain.scope && [domain.scope.label, code(domain.scope.id)]],
      ['范围值', joined(domain.plants?.map(id => plantLabel(catalog, id)))],
      ['数据库', joined(domain.sources?.map(source => source.database))],
      ['授权条目', managed ? String(domain.grants?.length ?? 0) : null],
      ['创建人', actor(domain.createdBy)], ['创建时间', timestamp(domain.createdAt)]]),
    !managed && muted('此业务域来自部署配置，只能通过部署配置修改。'),
    managed && !domain.archived && [
      el('div', { class: 'semantic-actions' }, button('编辑', () => edit(domain), 'edit-domain'),
        link(adminPath('sources', domain.id), '数据源'), link(adminPath('grants', domain.id), '授权'),
        button('归档', archive.open, 'archive-domain')),
      archive.area, control.status, control.feedback]);
}

function domainsTab(catalog, actions) {
  const slot = el('div');
  const close = () => slot.replaceChildren();
  function open(domain) {
    const form = domainForm(catalog, domain, actions, close);
    slot.replaceChildren(form);
    form.querySelector('input')?.focus();
  }
  const active = catalog.domains.filter(domain => !domain.archived);
  const archived = catalog.domains.filter(domain => domain.archived);
  return [
    el('div', { class: 'form-actions admin-toolbar' }, muted('共 ' + active.length + ' 个业务域，其中自管理 ' +
      active.filter(domain => domain.managed).length + ' 个。'), button('新建业务域', () => open(null), 'new-domain', 'primary')),
    slot,
    active.map(domain => domainCard(catalog, domain, actions, open)),
    archived.length > 0 && el('details', { class: 'expandable' }, el('summary', {}, '已归档的业务域（' + archived.length + '）'),
      archived.map(domain => domainCard(catalog, domain, actions, open)))
  ];
}

// 数据源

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

function sourceItem(catalog, domain, source, actions) {
  const control = writer(actions);
  const key = cacheKey(domain, source.database);
  const instructions = source.instructions ?? instructionCache.get(key);
  const path = domainApi(domain, '/sources/' + enc(source.database));
  const detach = confirmation('移除后，「' + domain.name + '」的语义模型扫描不再读取 ' + source.database +
    '。已批准的模型不受影响，直到下一次审核。确认移除？', '确认移除', 'confirm-detach', () =>
    control.send(path, { expectedVersion: catalog.version }, { method: 'DELETE', conflict: conflictNote, onSuccess: () => {
      instructionCache.delete(key);
      actions.refresh('已从「' + domain.name + '」移除 ' + source.database + '。');
    } }));
  return el('article', { class: 'semantic-item', 'data-source': source.database },
    el('div', { class: 'panel-title' }, el('strong', {}, source.database), accessBadge(source.access)),
    facts([['包含的表', joined(source.include) ?? '全部'], ['排除的表', joined(source.exclude) ?? '无'],
      ['范围列', code(source.scopeColumn) ?? '不按范围过滤'], ['挂载人', actor(source.addedBy)], ['挂载时间', timestamp(source.addedAt)]]),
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
  const scope = el('select', { name: 'scopeColumn' });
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
    // Scope filters apply to every attached table, so offer only the columns all of them have.
    const previous = scope.value;
    const common = selected?.length ? selected.slice(1).reduce((columns, item) =>
      columns.filter(column => item.columns?.some(other => other.name === column.name)), selected[0].columns ?? []) : [];
    scope.replaceChildren(el('option', { value: '' }, '不按范围过滤'),
      ...common.map(column => el('option', { value: column.name }, column.name + ' · ' + column.type)));
    scope.value = common.some(column => column.name === previous) ? previous : '';
  }

  function submit() {
    const selected = matched();
    if (!selected) return control.warn('表名筛选只能包含小写字母、数字、下划线和 *，每项最多 50 个。');
    if (!selected.length) return control.warn('筛选条件没有匹配任何表。');
    const included = globs(include);
    const excluded = globs(exclude);
    return control.send(domainApi(domain, '/sources'), { expectedVersion: catalog.version, source: { database,
      ...(included.length ? { include: included } : {}), ...(excluded.length ? { exclude: excluded } : {}),
      ...(scope.value ? { scopeColumn: scope.value } : {}) } }, {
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
    field('范围列' + (domain.scope?.label ? '（' + domain.scope.label + '）' : '') + '（可选）', scope)),
  muted('范围列的值须为此业务域的范围值标识，授权按它过滤数据行。'),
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
  const scope = el('input', { type: 'text', name: 'scopeColumn', placeholder: '范围列（可选），例如 region_code', spellcheck: 'false' });
  const submit = () => {
    const database = name.value.trim();
    const column = scope.value.trim();
    if (!/^[a-z_][a-z0-9_]{0,127}$/.test(database)) return control.warn('数据库名只能包含小写字母、数字和下划线。');
    if (column && !/^[a-z_][a-z0-9_]{0,127}$/.test(column)) return control.warn('范围列名只能包含小写字母、数字和下划线。');
    return control.send(domainApi(domain, '/sources'), { expectedVersion: catalog.version,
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
    el('div', { class: 'semantic-options' }, name, scope, button('挂载', submit, 'attach-by-name')),
    control.status));
}

function sourcesTab(catalog, domain, actions) {
  const sources = domain.sources ?? [];
  return [
    panel(domain.name + ' · 已挂载的数据库', sources.length ? sources.map(source => sourceItem(catalog, domain, source, actions))
      : muted('尚未挂载数据库。从下方的 Glue 目录选择数据库，或按名称挂载。')),
    glueBrowser(catalog, domain, actions),
    attachByName(catalog, domain, actions)
  ];
}

// 授权

function grantsTab(catalog, domain, actions) {
  const control = writer(actions);
  const groups = catalog.accessGroups ?? [];
  const plants = domain.plants ?? [];
  const rows = structuredClone(domain.grants ?? []);
  const list = el('div');
  const notice = el('p', { role: 'status', class: 'muted' });
  const select = (name, options, value, onchange) => {
    const node = el('select', { name, onchange: () => onchange(node.value) },
      options.map(([option, label]) => el('option', { value: option }, label)));
    node.value = value;
    return node;
  };
  const changed = () => { notice.textContent = '有未保存的修改。'; };

  function principal(grant) {
    if (grant.principal.type === 'group') {
      const node = select('principalId', [['', '请选择访问组'], ...groups.map(group => [group.id,
        group.id + (group.idpGroups?.length ? '（' + group.idpGroups.join('、') + '）' : '')])],
      grant.principal.id, value => { grant.principal.id = value; changed(); });
      return node;
    }
    const node = el('input', { type: 'text', name: 'principalId', placeholder: 'OIDC sub', spellcheck: 'false',
      oninput: () => { grant.principal.id = node.value.trim(); changed(); } });
    node.value = grant.principal.id;
    return node;
  }

  function draw() {
    list.replaceChildren(rows.length ? table(['授权对象', '角色', '范围值', ''], rows.map((grant, index) => el('tr', { 'data-grant': index },
      el('td', {}, select('principalType', [['group', '访问组'], ['subject', 'OIDC 主体']], grant.principal.type, value => {
        grant.principal = { type: value, id: '' };
        changed();
        draw();
      }), principal(grant)),
      el('td', {}, select('role', grantRoles.map(role => [role, (roleNames[role] ?? role) + '（' + role + '）']), grant.role, value => {
        grant.role = value;
        changed();
      })),
      el('td', {}, el('div', { class: 'semantic-options' }, plants.map(id => {
        const box = el('input', { type: 'checkbox', name: 'grantPlant', value: id, onchange: () => {
          grant.plants = box.checked ? [...new Set([...grant.plants, id])] : grant.plants.filter(item => item !== id);
          changed();
        } });
        box.checked = grant.plants.includes(id);
        return el('label', {}, box, plantLabel(catalog, id));
      }))),
      el('td', {}, button('删除', () => {
        rows.splice(index, 1);
        changed();
        draw();
      }, 'remove-grant')))))
      : muted('尚无授权。'));
  }

  function save() {
    const seen = new Set();
    for (const grant of rows) {
      const name = grant.principal.type === 'group' ? '访问组' : 'OIDC 主体';
      if (!grant.principal.id) return control.warn('请为每条授权选择访问组或填写 OIDC 主体。');
      if (grant.principal.type === 'group' && !groups.some(group => group.id === grant.principal.id)) {
        return control.warn('访问组 ' + grant.principal.id + ' 不在部署配置中。');
      }
      if (!grant.plants.length) return control.warn('请为' + name + ' ' + grant.principal.id + ' 至少选择一个范围值。');
      const key = JSON.stringify([grant.principal.type, grant.principal.id, grant.role]);
      if (seen.has(key)) return control.warn(name + ' ' + grant.principal.id + ' 的角色 ' + (roleNames[grant.role] ?? grant.role) + ' 重复。');
      seen.add(key);
    }
    return control.send(domainApi(domain, '/grants'), { expectedVersion: catalog.version, grants: rows.map(grant => ({
      principal: { type: grant.principal.type, id: grant.principal.id }, role: grant.role,
      plants: plants.filter(id => grant.plants.includes(id)) })) }, {
      method: 'PUT', conflict: conflictNote, onSuccess: () => actions.refresh('已保存「' + domain.name + '」的授权。')
    });
  }

  draw();
  return panel(domain.name + ' · 授权',
    muted('访问组来自部署配置，按身份提供方的组映射；也可以直接授权某个 OIDC 主体。授权在保存后约 15 秒内生效。'),
    !groups.length && muted('部署配置中没有访问组，只能授权 OIDC 主体。'),
    list, el('div', {}, button('添加授权', () => {
      rows.push({ principal: { type: groups.length ? 'group' : 'subject', id: '' }, role: 'planner', plants: [...plants] });
      changed();
      draw();
    }, 'add-grant')),
    el('div', { class: 'form-actions' }, control.status, notice, control.button('保存授权', save, 'save-grants', 'primary')),
    control.feedback);
}

// 变更记录

function historyTab(catalog) {
  const names = new Map(catalog.domains.map(domain => [domain.id, domain.name]));
  const items = [...(catalog.history ?? [])].sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return panel('变更记录', items.length ? el('ol', { class: 'source-list', 'data-history': true }, items.map(item => el('li', {},
    el('strong', {}, events[item.event] ?? item.event),
    ' · ' + [item.domainId && (names.get(item.domainId) ?? item.domainId), item.database, actor(item.actor), timestamp(item.at)]
      .filter(Boolean).join(' · '))))
    : muted('暂无变更记录。'), muted('仅显示最近 50 条。'));
}

function scopedTab(tab, catalog, selected, actions) {
  const managed = catalog.domains.filter(domain => domain.managed && !domain.archived);
  if (!managed.length) {
    return state('尚无自管理的业务域', '请先新建业务域，再挂载数据源和授权。', link(adminPath('domains'), '前往业务域', 'button'));
  }
  const current = selected ? catalog.domains.find(domain => domain.id === selected) : managed[0];
  const picker = el('nav', { class: 'filters', 'aria-label': '选择业务域' }, managed.map(domain => {
    const item = link(adminPath(tab, domain.id), domain.name);
    if (domain === current) item.setAttribute('aria-current', 'true');
    return item;
  }));
  if (!current) return [picker, state('找不到业务域', '此业务域不存在或已被移除。')];
  if (!current.managed || current.archived) {
    return [picker, state(current.archived ? '此业务域已归档' : '此业务域由部署配置管理',
      current.archived ? '已归档的业务域不能修改数据源或授权。' : '静态业务域的数据源和授权在部署配置中维护，此处只读。')];
  }
  return [picker, tab === 'sources' ? sourcesTab(catalog, current, actions) : grantsTab(catalog, current, actions)];
}

export async function adminPage(route, actions, selected) {
  const catalog = await actions.read('catalog');
  rememberPlants(catalog.plants);
  const tab = route.tab ?? 'domains';
  const tabs = el('nav', { class: 'filters admin-tabs', 'aria-label': '管理内容' }, Object.entries(adminTabs).map(([key, label]) => {
    const item = link(adminPath(key, ['sources', 'grants'].includes(key) ? selected ?? undefined : undefined), label);
    if (key === tab) item.setAttribute('aria-current', 'page');
    return item;
  }));
  const body = tab === 'domains' ? domainsTab(catalog, actions) : tab === 'history' ? historyTab(catalog)
    : scopedTab(tab, catalog, selected, actions);
  return [heading('管理', '维护业务域、数据源和授权。来自部署配置的业务域只读。'), tabs, body];
}
