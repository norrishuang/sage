import { el, facts, timestamp } from './views.mjs';
import { invalid, writer } from './writer.mjs';

export const documentKinds = { sop: 'SOP', glossary: '术语表', policy: '制度' };
export const documentTextBytes = 256 * 1024;
// The login proxy accepts document uploads up to 300 KB, JSON escaping included.
const documentBodyBytes = 300 * 1024;

const muted = value => el('p', { class: 'muted' }, value);
const code = value => value == null ? null : el('code', {}, String(value));
const actor = value => typeof value === 'string' ? value : value?.subject;
const field = (label, control) => el('label', {}, el('span', {}, label), control);
const button = (label, onclick, hook, klass = 'secondary') =>
  el('button', { type: 'button', class: klass, 'data-action': hook, onclick }, label);
const bytes = text => new TextEncoder().encode(text).length;
const documentPath = (id, revision) => 'documents/' + encodeURIComponent(id) + '/revisions/' + revision;

export async function loadDocuments(actions) {
  try {
    return await actions.read('documents');
  } catch (error) {
    if (actions.signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
    return { error };
  }
}

function sectionList(sections) {
  return sections?.length > 0 && el('details', { class: 'expandable' }, el('summary', {}, '章节（' + sections.length + '）'),
    el('ul', { class: 'source-list' }, sections.map(section => el('li', {},
      el('strong', {}, [section.id, section.title].filter(Boolean).join(' ')),
      section.summary && el('p', { class: 'citation-text' }, section.summary)))));
}

// Older revisions stay readable. Each one is fetched when it is opened.
function revisionList(doc, actions) {
  const output = el('div');
  async function open(revision) {
    output.replaceChildren(el('p', { role: 'status', class: 'muted' }, '正在读取修订 ' + revision + '…'));
    try {
      const { document, text } = await actions.read(documentPath(doc.id, revision));
      if (actions.signal.aborted) return;
      output.replaceChildren(el('h4', {}, '修订 ' + revision + ' · ' + (document?.title ?? doc.title)),
        facts([['版本', document?.version], ['更新人', actor(document?.updatedBy)], ['更新时间', timestamp(document?.updatedAt)]]),
        el('pre', { class: 'sop-text', 'data-revision-text': revision }, text));
    } catch (error) {
      if (!actions.signal.aborted) output.replaceChildren(actions.error(error, () => open(revision)));
    }
  }
  const numbers = Array.from({ length: Math.max(0, Number(doc.revision) || 0) }, (_, index) => doc.revision - index);
  return numbers.length > 0 && el('details', { class: 'expandable' }, el('summary', {}, '修订历史（' + numbers.length + '）'),
    el('div', { class: 'suggestions' }, numbers.map(revision =>
      button('修订 ' + revision + (revision === doc.revision ? '（最新）' : ''), () => open(revision), 'open-revision'))), output);
}

function documentItem(doc, access, actions, form) {
  return el('article', { class: 'semantic-item', 'data-document': doc.id },
    el('div', { class: 'panel-title' }, el('strong', {}, doc.title), el('span', { class: 'badge' }, documentKinds[doc.kind] ?? doc.kind)),
    facts([['标识', code(doc.id)], ['版本', doc.version], ['当前修订', doc.revision != null && '修订 ' + doc.revision],
      ['更新人', actor(doc.updatedBy)], ['更新时间', timestamp(doc.updatedAt)]].filter(([, value]) => value !== false)),
    sectionList(doc.sections), revisionList(doc, actions),
    access.edit && el('div', { class: 'semantic-actions' }, button('上传新修订', () => form.revise(doc), 'revise-document')));
}

function uploadForm(actions, unsaved) {
  const control = writer(actions);
  const title = el('h3', {}, '上传新文档');
  const kind = el('select', { name: 'kind' }, Object.entries(documentKinds).map(([value, label]) => el('option', { value }, label)));
  const name = el('input', { type: 'text', name: 'title', maxlength: 200 });
  const version = el('input', { type: 'text', name: 'version', maxlength: 32, placeholder: '例如 2026-12 或 v3' });
  const file = el('input', { type: 'file', name: 'file', accept: '.txt,.md,.markdown,text/plain,text/markdown',
    onchange: () => control.clear() });
  const text = el('textarea', { name: 'text', rows: 8, placeholder: '粘贴 SOP、术语表或制度正文。使用编号标题（如「4.2 补货」）或 Markdown 标题分节。' });
  const cancel = button('改为上传新文档', () => reset(), 'cancel-revision');
  let target = null;
  kind.value = 'sop';
  cancel.hidden = true;

  function reset() {
    target = null;
    title.textContent = '上传新文档';
    name.value = version.value = text.value = '';
    kind.value = 'sop';
    cancel.hidden = true;
    control.clear();
  }

  async function content() {
    const chosen = file.files?.[0];
    if (!chosen) return text.value;
    if (chosen.size > documentTextBytes) throw invalid('DOCUMENT_TOO_LARGE');
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(await chosen.arrayBuffer());
    } catch {
      throw invalid('NOT_UTF8');
    }
  }

  async function submit() {
    const blocked = unsaved?.();
    if (blocked) return control.warn(blocked);
    const documentTitle = name.value.trim();
    if (!documentTitle) return control.warn('请输入文档标题。');
    let body;
    try {
      body = await content();
    } catch (error) {
      if (error.code === 'NOT_UTF8') return control.warn('请选择 UTF-8 编码的文本或 Markdown 文件。');
      return control.feedback.replaceChildren(actions.error(error));
    }
    if (actions.signal.aborted) return;
    if (!body.trim()) return control.warn('请选择文本或 Markdown 文件，或粘贴文档内容。');
    if (bytes(body) > documentTextBytes) return control.feedback.replaceChildren(actions.error(invalid('DOCUMENT_TOO_LARGE')));
    const label = version.value.trim();
    return control.send('documents', { document: { ...(target ? { id: target.id } : {}), kind: kind.value, title: documentTitle,
      ...(label ? { version: label } : {}), text: body } }, {
      limit: documentBodyBytes, pending: '正在保存文档…',
      onSuccess: result => {
        const saved = result.document ?? result;
        actions.refresh(result.unchanged ? '文档「' + documentTitle + '」与当前修订相同，未生成新修订。'
          : '文档「' + documentTitle + '」已保存' + (saved?.revision ? '为修订 ' + saved.revision : '') + '。');
      }
    });
  }

  const node = el('form', { class: 'semantic-form document-form', 'data-form': 'document', onsubmit: event => {
    event.preventDefault();
    return submit();
  } }, title,
  el('div', { class: 'source-fields' }, field('类型', kind), field('标题', name), field('版本（可选）', version)),
  field('文本或 Markdown 文件（最多 256 KB）', file), field('或粘贴文本', text),
  muted('选择文件后将使用文件内容。每次保存都会生成一个不可修改的新修订；下一次扫描会把最新修订纳入语义模型草稿。'),
  el('div', { class: 'form-actions' }, control.status, el('div', { class: 'suggestions' }, cancel,
    control.button('保存文档', submit, 'save-document', 'primary'))), control.feedback);

  return {
    node,
    revise(doc) {
      target = doc;
      title.textContent = '上传新修订 · ' + doc.title;
      kind.value = doc.kind;
      name.value = doc.title;
      version.value = '';
      text.value = '';
      cancel.hidden = false;
      control.clear();
      name.focus();
    }
  };
}

// unsaved() names edits elsewhere on the page that a reload after saving would discard.
export function documentsPanel(domain, access, actions, loaded, unsaved) {
  const { documents, error } = loaded ?? {};
  if (error && ['NOT_FOUND', 'NOT_IMPLEMENTED'].includes(error.code)) {
    return el('section', { class: 'panel', 'data-panel': 'documents' }, el('h2', {}, domain.name + ' · 业务文档'),
      muted('此环境尚未接入业务文档。'));
  }
  const form = access.edit && !error && uploadForm(actions, unsaved);
  return el('section', { class: 'panel', 'data-panel': 'documents' }, el('h2', {}, domain.name + ' · 业务文档'),
    muted('SOP、术语表和制度用于归纳语义模型，并在回答中作为条款依据。'),
    error ? actions.error(error, () => actions.refresh())
      : documents?.length ? documents.map(doc => documentItem(doc, access, actions, form)) : muted('暂无文档。'),
    form && form.node);
}
