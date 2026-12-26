const element = id => document.getElementById(id);
const build = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
let view = { versions: [], published: null };
let busy = false;
const chosenVersion = () => view.versions.find(item => item.id === element('version').value);

function message(id, text, error = false) {
  const target = element(id);
  target.textContent = text;
  target.dataset.error = String(error);
}

async function api(path, payload) {
  const response = await fetch(path, payload === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  return data;
}

function updateActions() {
  const chosen = chosenVersion();
  element('run').disabled = busy || !chosen;
  element('publish').disabled = busy || !chosen?.verified || chosen.id === view.published?.id;
  element('saved-query').hidden = !chosen?.validationQuestion;
  element('publish').textContent = view.published && chosen &&
    view.versions.find(item => item.id === view.published.id)?.createdAt > chosen.createdAt ?
    '回滚到所选版本' : '发布所选版本';
}

async function loadVersions(preferred) {
  view = await api('/api/versions');
  const select = element('version');
  select.replaceChildren(...view.versions.map(item => {
    const status = item.id === view.published?.id ? '已发布' : item.verified ? '已验证' : '草稿';
    return new Option(`${item.name} · ${item.createdAt.slice(0, 19).replace('T', ' ')} UTC · ${status}`, item.id);
  }));
  if (!view.versions.length) select.add(new Option('尚无版本', ''));
  select.disabled = !view.versions.length;
  select.value = preferred ?? view.published?.id ?? view.versions[0]?.id ?? '';
  element('current').textContent = view.published?.name ?? '尚未发布';
  updateActions();
}

async function loadCatalog() {
  const snapshot = await api('/api/catalog');
  element('region').textContent = 'AWS 中国区 · ' + snapshot.region;
  element('source-info').textContent = snapshot.catalog + ' · Athena 工作组 ' + snapshot.workgroup;
  const select = element('database');
  select.replaceChildren(new Option(snapshot.database, snapshot.database));
  select.disabled = false;
  const tables = element('source-tables');
  tables.replaceChildren(...snapshot.tables.map(table => {
    const row = build('details', '');
    const title = build('summary', '');
    const choice = build('input', '');
    choice.type = 'checkbox';
    choice.name = 'table';
    choice.value = table.name;
    choice.checked = true;
    choice.addEventListener('click', event => event.stopPropagation());
    choice.setAttribute('aria-label', '选择 ' + table.name);
    title.append(choice, build('code', table.name), build('span', table.columns.length + ' 个字段'));
    const columns = build('ul', '');
    columns.append(...table.columns.map(column => build('li', column.name + ' · ' + column.type)));
    row.append(title, columns);
    return row;
  }));
  element('upload-button').disabled = !snapshot.tables.length;
  message('source-message', snapshot.tables.length ? `已读取 ${snapshot.tables.length} 张表。展开表名查看字段。` :
    '当前角色看不到样例表，请检查 Lake Formation 授权。');
}

element('refresh').addEventListener('click', () => {
  loadCatalog().catch(error => message('source-message', error.message, true));
});
element('version').addEventListener('change', () => {
  element('query-result').replaceChildren();
  message('query-message', '');
  updateActions();
});
element('upload').addEventListener('submit', async event => {
  event.preventDefault();
  const button = element('upload-button');
  button.disabled = true;
  message('upload-message', '正在验证本体及映射。');
  try {
    const files = [element('ontology').files[0], element('mapping').files[0]];
    if (files.some(file => !file)) throw new Error('请选择两个 Turtle 文件。');
    if (files[0].size + files[1].size > 530_000) throw new Error('两份文件合计须小于 530 KB。');
    const [ontology, mapping] = await Promise.all(files.map(file => file.text()));
    const draft = await api('/api/versions', {
      name: element('context-name').value, database: element('database').value, ontology, mapping,
      tables: [...document.querySelectorAll('input[name=table]:checked')].map(table => table.value),
    });
    await loadVersions(draft.id);
    message('upload-message', '草稿已保存。可以到 Playground 验证。');
    element('playground').scrollIntoView({ block: 'start' });
  } catch (error) {
    message('upload-message', error.message, true);
  } finally {
    button.disabled = false;
  }
});

const example = '华东工厂组件 A 未来七天缺多少件？哪家供应商符合补货要求？';
element('sample').addEventListener('click', () => { element('query').value = example; });
element('saved-query').addEventListener('click', () => { element('query').value = chosenVersion()?.validationQuestion ?? ''; });

function renderResult(data) {
  const out = element('query-result');
  const { snapshot, shortage, recommended } = data;
  const stock = '组件 ' + data.component + ' 可用库存 ' + snapshot.available + ' 件，未来七天净需求 ' + snapshot.demand + ' 件。';
  out.replaceChildren(build('h3', shortage ? '需要补货 ' + shortage + ' 件' : '库存可覆盖未来七天需求'), build('p', stock));
  if (data.bom.length) out.append(build('p', '涉及成品：' + data.bom.map(row => row.name ?? row.productId).join('、') + '。'));
  if (recommended) out.append(build('p', '按 ' + data.businessDate + ' 的有效资质，建议选择' +
    (recommended.name ?? recommended.supplier) + '，单价 ' + recommended.price + ' 元，报价 ' + recommended.quoteId + '。'));
  else if (shortage) out.append(build('p', '当前数据中没有可推荐的合格报价。'));
  const evidence = build('details', '');
  evidence.append(build('summary', '查看数据依据和 SOP 条款'), build('p', '库存快照 ' + snapshot.snapshotId + ' · ' + snapshot.snapshotAt),
    ...data.clauses.map(item => build('p', item.document + ' ' + item.id + '　' + item.text)));
  out.append(evidence, build('p', '回答使用的 Context：' + data.context.name + ' · ' + data.context.id.slice(0, 8)));
}

element('run').addEventListener('click', async () => {
  busy = true;
  updateActions();
  const id = element('version').value;
  const question = element('query').value.trim();
  element('query-result').replaceChildren();
  message('query-message', '正在核对库存和供应商资料。首次打开一个版本可能需要约一分钟。');
  try {
    const result = await api('/api/playground', { question, useModel: element('model').checked,
      previewId: id === view.published?.id ? undefined : id });
    if (id === element('version').value) {
      renderResult(result);
      message('query-message', '已查到业务数据，用时 ' + (result.elapsedMs / 1000).toFixed(1) + ' 秒。');

    }
    await loadVersions(id === element('version').value ? result.context.id : element('version').value);
  } catch (error) {
    if (id === element('version').value) message('query-message', error.message, true);
  } finally {
    busy = false;
    updateActions();
  }
});

element('publish').addEventListener('click', async () => {
  busy = true;
  updateActions();
  const id = element('version').value;
  try {
    await api('/api/publish', { id, expectedCurrent: view.published?.id ?? null });
    await loadVersions(id);
    message('query-message', '发布成功。Agent 将使用这个版本回答新问题。');
  } catch (error) {
    message('query-message', error.message, true);
  } finally {
    busy = false;
    updateActions();
  }
});

loadCatalog().catch(error => message('source-message', error.message, true));
loadVersions().catch(error => message('query-message', error.message, true));
