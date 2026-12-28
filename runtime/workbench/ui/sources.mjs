import { managedPath, pagePath } from './routes.mjs';
import { el, facts, heading, icon, link, panel, plantName, timestamp as checkedAt } from './views.mjs';

const sopBytes = 64 * 1024;
const writeRoles = new Set(['data_owner', 'admin']);
const canWrite = (domain, plant) => domain.grants.some(grant =>
  writeRoles.has(grant.role) && (plant ? grant.plants.includes(plant) : grant.plants.length));
const muted = text => el('p', { class: 'muted' }, text);
const numbered = revision => '修订 ' + revision;
const statusLabel = scan => scan?.readable === true ? '可读' : scan ? '不可读' : '尚未扫描';

function writeControls(actions, label, pending) {
  const notice = el('div', { role: 'status', class: 'query-status' });
  const feedback = el('div');
  const button = el('button', { class: 'primary', type: 'submit' }, label);
  let lastInput;
  let body;

  return {
    button,
    nodes: [el('div', { class: 'form-actions' }, notice, button), feedback],
    async submit(path, input, onSuccess) {
      if (button.disabled) return;
      const serialized = JSON.stringify(input);
      if (serialized !== lastInput) {
        lastInput = serialized;
        body = { operationId: crypto.randomUUID(), ...input };
      }
      feedback.replaceChildren();
      if (input.sop && new TextEncoder().encode(JSON.stringify(body)).length > 2 * sopBytes) {
        feedback.append(actions.error({ code: 'BODY_TOO_LARGE' }));
        return;
      }
      button.disabled = true;
      notice.textContent = pending;
      try {
        const result = await actions.write(path, body);
        if (actions.signal.aborted) return;
        lastInput = undefined;
        onSuccess(result, notice);
      } catch (error) {
        if (actions.signal.aborted) return;
        const reload = ['REVISION_CONFLICT', 'OPERATION_CONFLICT'].includes(error.code);
        feedback.append(actions.error(error, reload ? undefined : () => button.form.requestSubmit()));
        if (reload) feedback.append(el('button', {
          class: 'secondary', type: 'button', onclick: actions.refresh
        }, '重新加载已保存的修订'));
      } finally {
        if (notice.textContent === pending) notice.textContent = '';
        button.disabled = false;
      }
    }
  };
}

function sourceRegistration(domain, records, actions) {
  const options = el('div');

  async function load() {
    options.replaceChildren(el('p', { role: 'status', class: 'muted' }, '正在检查可选的 Glue 表…'));
    try {
      const { databases } = await actions.read('source-options');
      if (actions.signal.aborted) return;
      const eligible = databases.map(({ name, tables }) => ({
        name, tables: tables.filter(table => !records.some(record => record.database === name && record.table === table))
      })).filter(({ tables }) => tables.length);
      options.replaceChildren(eligible.length
        ? registerForm(domain, eligible, actions)
        : muted('暂无可登记的 Glue 表。'));
    } catch (error) {
      if (!actions.signal.aborted) options.replaceChildren(actions.error(error, load));
    }
  }

  void load();
  return panel('登记 Glue 表', options);
}

function field(label, input) {
  return el('label', {}, el('span', {}, label), input);
}

function registerForm(domain, databases, actions) {
  const option = value => el('option', { value }, value);
  const table = el('select', { name: 'table', required: true });
  const database = el('select', { name: 'database', required: true, onchange: updateTables },
    databases.map(({ name }) => option(name)));
  const controls = writeControls(actions, '登记并扫描', '正在登记并扫描…');
  const ids = new Map();

  function updateTables() {
    table.replaceChildren(...databases.find(({ name }) => name === database.value).tables.map(option));
  }

  updateTables();
  return el('form', { class: 'source-form', onsubmit: event => {
    event.preventDefault();
    const pair = database.value + '.' + table.value;
    if (!ids.has(pair)) ids.set(pair, crypto.randomUUID());
    controls.submit('sources', { sourceBinding: { id: ids.get(pair), database: database.value, table: table.value } },
      ({ source }) => actions.open(managedPath('glue', source.id, domain.id)));
  } }, el('div', { class: 'source-fields' }, field('Glue 数据库', database), field('Glue 表', table)), controls.nodes);
}

function sopForm(domain, record, actions) {
  const title = el('input', { name: 'title', type: 'text', value: record?.title ?? '', required: true, maxlength: 160 });
  const input = el('input', { name: 'file', type: 'file', accept: '.txt,.md,text/plain,text/markdown', required: true,
    onchange: () => feedback.replaceChildren() });
  const feedback = el('div', { role: 'alert', class: 'query-status' });
  const controls = writeControls(actions, record ? '保存新版 SOP' : '上传 SOP', '正在保存…');
  const id = record?.id ?? crypto.randomUUID();
  let reading = false;

  async function upload(event) {
    event.preventDefault();
    if (reading || controls.button.disabled || !input.files[0]) return;
    const file = input.files[0];
    const documentTitle = title.value.trim();
    if (!documentTitle) {
      feedback.textContent = '请输入文档标题。';
      return;
    }
    if (file.size > sopBytes) {
      feedback.textContent = 'SOP 文件过大，请缩短后再上传。';
      return;
    }
    feedback.replaceChildren();
    reading = true;
    controls.button.disabled = true;
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
      if (!text.trim()) throw new Error();
    } catch {
      feedback.textContent = '请选择有效、非空的 UTF-8 文本文件。';
      return;
    } finally {
      reading = false;
      controls.button.disabled = false;
    }
    if (actions.signal.aborted) return;
    controls.submit('sops', { sop: { id, title: documentTitle, text, expectedRevision: record?.revision ?? null } },
      ({ sop }) => actions.open(managedPath('sop', sop.id, domain.id, sop.revision)));
  }

  return el('form', { class: 'source-form', onsubmit: upload },
    el('div', { class: 'source-fields' }, field('文档标题', title), field('UTF-8 文本文件', input)),
    muted('每条条款以带编号的标题开头，例如「4.2 华东补货」。'),
    feedback, controls.nodes);
}

function recordList(records) {
  return el('ul', { class: 'records' }, records.map(({ href, title, info, status }) => el('li', {},
    link(href, [el('span', {}, el('strong', {}, title), el('small', {}, info)), icon('arrow')]),
    status && el('span', { class: 'badge' }, status))));
}

export function managedSection(domain, data, actions) {
  if (!data.managedSources || !data.managedSops) return null;
  const { managedSources, managedSops } = data;
  const writable = canWrite(domain);
  return el('section', { class: 'source-group', 'aria-label': domain.name + '数据源与 SOP' },
    panel(domain.name + ' · 已登记的 Glue 表', managedSources.length ? recordList(managedSources.map(source => ({
      href: managedPath('glue', source.id, domain.id), title: source.database + '.' + source.table,
      info: [plantName(source.plant), checkedAt(source.scan?.checkedAt)].filter(Boolean).join(' · '),
      status: statusLabel(source.scan)
    }))) : muted('暂无已登记的 Glue 表。')),
    writable && sourceRegistration(domain, managedSources, actions),
    panel(domain.name + ' · SOP 文档', managedSops.length ? recordList(managedSops.map(sop => ({
      href: managedPath('sop', sop.id, domain.id), title: sop.title,
      info: plantName(sop.plant) + ' · ' + numbered(sop.revision)
    }))) : muted('暂无已上传的 SOP。')),
    writable && panel('上传新 SOP', sopForm(domain, null, actions)));
}

const probeReasons = {
  catalog_unavailable: 'Glue 目录不可用或当前无法访问该表。',
  query_failed: 'Athena 可读性探测失败。',
  query_timeout: 'Athena 可读性探测超时。',
  binding_revoked: '该表已从允许清单撤销。'
};

const columnSpec = column => column.type + (column.partitionKey ? ' · 分区列' : '');
const columnLabel = column => el('span', {}, el('strong', {}, column.name), ' · ' + columnSpec(column));

function scanReport(source, field) {
  const { scan } = source;
  return [
    panel('读取状态', facts([['结果', statusLabel(scan)], ['工厂', plantName(source.plant)],
      ['数据库', source.database], ['表', source.table], ['源修订', String(source.sourceRevision)],
      ['扫描时间', checkedAt(scan?.checkedAt)]]),
    scan?.reason && muted(probeReasons[scan.reason] ?? '探测暂时不可用。')),
    scan?.readable && panel('表列', el('ul', { class: 'source-list' },
      scan.columns.map(column => el('li', {}, column.name === field
        ? el('mark', {}, columnLabel(column)) : columnLabel(column))))),
    scan?.changes && schemaChanges(scan.changes),
    scan?.readable && panel('受影响的映射与指标', scan.impact.length
      ? el('ul', { class: 'source-list' }, scan.impact.map(({ kind, id, columns }) =>
        el('li', {}, el('strong', {}, (kind === 'mapping' ? '映射 ' : '指标 ') + id), ' · 列 ' + columns.join('、'))))
      : muted('本次扫描未发现受影响的映射或指标。'))
  ];
}

function schemaChanges({ added, removed, changed, possibleRenames }) {
  const items = [
    ...added.map(column => ['新增', columnLabel(column)]),
    ...removed.map(column => ['移除', columnLabel(column)]),
    ...changed.map(({ name, before, after }) => ['变更', name + ' · ' + columnSpec(before) + ' → ' + columnSpec(after)]),
    ...possibleRenames.map(({ from, to }) => ['可能改名（类型和分区角色相同）', from + ' → ' + to])
  ];
  return panel('结构变化', items.length ? el('ul', { class: 'source-list' },
    items.map(([type, detail]) => el('li', {}, el('span', { class: 'muted' }, type + ' · '), detail)))
    : muted('本次扫描未发现列结构变化。'));
}

function glueDetail(domain, record, actions) {
  let current = record;
  const field = new URLSearchParams(location.search).get('field');
  const report = el('div', {}, scanReport(current, field));
  const controls = canWrite(domain, current.plant) && writeControls(actions, '重新扫描', '正在扫描…');
  return [heading(record.database + '.' + record.table, domain.name),
    controls && el('form', { class: 'source-form scan-form', onsubmit: event => {
      event.preventDefault();
      controls.submit('sources/' + encodeURIComponent(current.id) + '/scan',
        { expectedSourceRevision: current.sourceRevision }, ({ source }, notice) => {
          current = source;
          report.replaceChildren(...scanReport(current, field).filter(Boolean));
          notice.textContent = '扫描完成。' + statusLabel(current.scan) + '。';
        });
    } }, controls.nodes), report];
}

function sopDetail(domain, record, actions) {
  return [heading(record.title, domain.name),
    panel('已保存的 SOP 修订', recordList(record.revisions.map(({ revision, title, uploadedAt }) => ({
      href: managedPath('sop', record.id, domain.id, revision),
      title: numbered(revision) + ' · ' + title,
      info: checkedAt(uploadedAt), status: revision === record.revision ? '最新版' : null
    })))),
    canWrite(domain, record.plant) && panel('上传 SOP 新版本', sopForm(domain, record, actions))];
}

function sopRevision(domain, sop) {
  return [heading(sop.title, domain.name + ' · ' + numbered(sop.revision)),
    panel('修订信息', facts([['工厂', plantName(sop.plant)], ['上传时间', checkedAt(sop.uploadedAt)],
      ['制品清单', sop.manifestId], ['内容摘要', sop.contentSha256]])),
    panel('已保存的条款', el('ol', { class: 'sop-clauses' },
      sop.clauses.map(({ number, heading: title, text, line }) => el('li', { id: 'clause-' + number },
        el('h3', {}, number, ' ', title), muted('第 ' + line + ' 行'),
        text && el('p', { class: 'sop-text' }, text))))),
    el('details', { class: 'panel expandable' }, el('summary', {}, '查看该版本原文'),
      el('pre', { class: 'sop-text' }, sop.text))];
}

export async function managedDetail({ kind, revision }, domain, record, actions) {
  const back = link(pagePath('sources', null, domain.id), '← 返回数据源', 'back');
  if (kind === 'glue') return [back, glueDetail(domain, record, actions)];
  if (!revision) return [back, sopDetail(domain, record, actions)];
  const history = link(managedPath('sop', record.id, domain.id), '← 返回 SOP 修订历史', 'back');
  const { sop } = await actions.read('sops/' + encodeURIComponent(record.id) + '/revisions/' + revision);
  return [history, sopRevision(domain, sop)];
}
