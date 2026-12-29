// 访问控制 tab: the scope dimension and values of a Context, and the grants on them.
import { el, facts, panel, roleNames } from './views.mjs';
import { writer } from './writer.mjs';
import { button, code, conflictNote, contextApi, editable, field, joined, muted, plantLabel, readOnlyNote, table, terms,
  textInput } from './parts.mjs';

const scopePattern = /^[a-z][A-Za-z0-9]{0,63}$/;
const plantPattern = /^[A-Z][A-Z0-9-]{0,31}$/;
const scopeLabels = ['区域', '店铺', '工厂'];
export const grantRoles = ['planner', 'bi_reader', 'metric_owner', 'data_owner', 'editor', 'reviewer', 'quality_owner',
  'publisher', 'admin'];

// The scope dimension and values, used by the create form and by this tab. read(warn) validates and returns
// { scope, plants, created }, or null after a warning. created holds values the catalog does not have yet.
export function scopeFields(catalog, domain) {
  const label = textInput('scopeLabel', domain?.scope?.label, { list: 'admin-scope-labels', maxlength: 20, placeholder: '例如 区域' });
  const id = textInput('scopeId', domain?.scope?.id, { maxlength: 64, placeholder: '例如 region' });
  const existing = (catalog.plants ?? []).map(plant => {
    const box = el('input', { type: 'checkbox', name: 'plant', value: plant.id });
    box.checked = Boolean(domain?.plants?.includes(plant.id));
    return { id: plant.id, box, node: el('label', {}, box, plantLabel(catalog, plant.id)) };
  });
  const additions = [];
  const addList = el('div', { class: 'admin-rows' });

  function addPlant() {
    const row = { id: textInput('newPlantId', '', { maxlength: 32, placeholder: '例如 NORTH' }),
      name: textInput('newPlantName', '', { maxlength: 100, placeholder: '例如 华北区' }),
      aliases: textInput('newPlantAliases', '', { placeholder: '别名，逗号分隔' }) };
    row.node = el('div', { class: 'source-fields', 'data-new-plant': true }, field('标识', row.id), field('名称', row.name),
      field('别名（可选）', row.aliases), el('div', {}, button('移除', () => {
        additions.splice(additions.indexOf(row), 1);
        row.node.remove();
      }, 'remove-plant')));
    additions.push(row);
    addList.append(row.node);
    row.id.focus();
  }

  function read(warn) {
    const reject = message => { warn(message); return null; };
    const scope = { id: id.value.trim(), label: label.value.trim() };
    const known = new Set((catalog.plants ?? []).map(plant => plant.id));
    const created = additions.map(row => ({ id: row.id.value.trim(), name: row.name.value.trim(), aliases: terms(row.aliases.value) }));
    if (!scope.label) return reject('请输入授权维度名称，例如区域、店铺或工厂。');
    if (!scopePattern.test(scope.id)) return reject('授权维度标识须以小写字母开头，只含字母和数字，例如 region、storeId。');
    for (const plant of created) {
      if (!plantPattern.test(plant.id)) {
        return reject('范围值标识须以大写字母开头，只含大写字母、数字和连字符，最多 32 个字符：' + (plant.id || '（空）'));
      }
      if (known.has(plant.id) || created.filter(item => item.id === plant.id).length > 1) {
        return reject('范围值 ' + plant.id + ' 已存在。请直接勾选已有的范围值。');
      }
      if (!plant.name) return reject('请为范围值 ' + plant.id + ' 输入名称。');
    }
    const plants = [...existing.filter(item => item.box.checked).map(item => item.id), ...created.map(plant => plant.id)];
    if (!plants.length) return reject('请至少选择或新增一个范围值。');
    return { scope, plants, created };
  }

  return { read, nodes: [
    el('datalist', { id: 'admin-scope-labels' }, scopeLabels.map(value => el('option', { value }))),
    el('div', { class: 'source-fields' }, field('授权维度名称', label), field('授权维度标识', id)),
    el('fieldset', { class: 'semantic-options' }, el('legend', {}, '范围值'),
      existing.length ? existing.map(item => item.node) : muted('尚无范围值。请新增。')),
    addList, el('div', {}, button('新增范围值', addPlant, 'add-plant')),
    muted('范围值在所有 Context 间共享。授权按范围值限定可见的数据行。')] };
}

// Saving either form reloads the tab. Ask first when that would discard edits in the other one.
function guarded(control, other, run) {
  if (!other.changed) return run();
  control.feedback.replaceChildren(el('div', { role: 'alert', class: 'problem' },
    el('p', {}, '「' + other.name + '」中有未保存的修改，继续保存会放弃这些修改。'),
    button('仍然保存', run, 'save-anyway')));
}

function scopePanel(catalog, domain, actions, edits) {
  const control = writer(actions);
  const fields = scopeFields(catalog, domain);

  function submit() {
    const values = fields.read(control.warn);
    if (!values) return;
    // The update replaces the whole record, so the settings of the Context are sent back unchanged.
    return guarded(control, edits.grants, () => control.send(contextApi(domain), { expectedVersion: catalog.version, context: { name: domain.name,
      aliases: domain.aliases ?? [], description: domain.description ?? '', scope: values.scope, plants: values.plants },
    ...(values.created.length ? { plants: values.created } : {}) }, {
      method: 'PUT', conflict: conflictNote, onSuccess: () => actions.refresh('已保存「' + domain.name + '」的授权维度。')
    }));
  }

  const changed = () => { edits.scope.changed = true; };
  return panel('授权维度与范围值', el('form', { class: 'semantic-form admin-form', 'data-form': 'scope', oninput: changed, onchange: changed, onsubmit: event => {
    event.preventDefault();
    return submit();
  } }, fields.nodes, muted('移除范围值时，现有授权中的该范围值也会移除；不再含有范围值的授权会被删除。'),
  el('div', { class: 'form-actions' }, control.status, control.button('保存授权维度', submit, 'save-scope', 'primary')),
  control.feedback));
}

function grantsPanel(catalog, domain, actions, edits) {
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
  const changed = () => {
    edits.grants.changed = true;
    notice.textContent = '有未保存的修改。';
  };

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
    return guarded(control, edits.scope, () => control.send(contextApi(domain, '/grants'), { expectedVersion: catalog.version, grants: rows.map(grant => ({
      principal: { type: grant.principal.type, id: grant.principal.id }, role: grant.role,
      plants: plants.filter(id => grant.plants.includes(id)) })) }, {
      method: 'PUT', conflict: conflictNote, onSuccess: () => actions.refresh('已保存「' + domain.name + '」的授权。')
    }));
  }

  draw();
  return panel('授权',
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

const principalNames = { group: '访问组', subject: 'OIDC 主体' };

function readOnlyAccess(catalog, domain) {
  const labels = ids => joined(ids?.map(id => plantLabel(catalog, id)));
  return [panel('授权维度与范围值', muted(readOnlyNote(domain)),
    facts([['授权维度', domain.scope ? [domain.scope.label, ' ', code(domain.scope.id)] : '未配置'], ['范围值', labels(domain.plants) ?? '无']])),
  panel('授权', domain.grants?.length ? table(['授权对象', '角色', '范围值'], domain.grants.map(({ principal, role, plants }) =>
    el('tr', {}, el('td', {}, (principalNames[principal.type] ?? principal.type) + ' ', code(principal.id)),
      el('td', {}, roleNames[role] ?? role), el('td', {}, labels(plants) ?? '无'))))
    : muted('没有访问组授权。'), !domain.managed && muted('部署配置中按 OIDC 主体绑定的授权不在此列出。'))];
}

export function accessTab(catalog, domain, actions) {
  if (!editable(domain)) return readOnlyAccess(catalog, domain);
  const edits = { scope: { name: '授权维度与范围值', changed: false }, grants: { name: '授权', changed: false } };
  return [scopePanel(catalog, domain, actions, edits), grantsPanel(catalog, domain, actions, edits)];
}
