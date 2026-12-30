// Small building blocks shared by the Context and settings pages.
import { el, plantName } from './views.mjs';

export const muted = value => el('p', { class: 'muted' }, value);
export const code = value => value == null || value === '' ? null : el('code', {}, String(value));
export const hash = revision => revision ? el('code', { title: revision }, revision.slice(0, 12)) : null;
export const actor = value => typeof value === 'string' ? value : value?.subject;
export const joined = values => values?.length ? values.map(String).join('、') : null;
export const field = (label, control) => el('label', {}, el('span', {}, label), control);
export const button = (label, onclick, hook, klass = 'secondary') =>
  el('button', { type: 'button', class: klass, 'data-action': hook, onclick }, label);
export const badge = (label, tone) => el('span', { class: 'badge' + (tone ? ' ' + tone : '') }, label);
export const table = (labels, rows) => el('div', { class: 'semantic-scroll' }, el('table', { class: 'semantic-table' },
  el('thead', {}, el('tr', {}, labels.map(label => el('th', { scope: 'col' }, label)))), el('tbody', {}, rows)));

export function textInput(name, value, extra = {}) {
  const node = el('input', { type: 'text', name, spellcheck: 'false', ...extra });
  node.value = value ?? '';
  return node;
}

export function textArea(name, value, extra = {}) {
  const node = el('textarea', { name, ...extra });
  node.value = value ?? '';
  return node;
}

export const terms = value => [...new Set(value.split(/[\n,，、]+/).map(item => item.trim()).filter(Boolean))];

export const plantLabel = (catalog, id) => {
  const plant = catalog.plants?.find(item => item.id === id);
  return (plant?.name ?? plantName(id)) + (plant?.name && plant.name !== id ? '（' + id + '）' : '');
};

export function confirmation(message, label, hook, run) {
  const area = el('div', { class: 'admin-confirm', role: 'group', hidden: true },
    el('p', {}, message),
    el('div', { class: 'semantic-actions' }, button(label, run, hook, 'primary'), button('取消', () => { area.hidden = true; }, 'cancel-confirm')));
  return { area, open: () => { area.hidden = false; area.querySelector('button')?.focus(); } };
}

// The same actions, with the error code shown below each message.
export const withErrorCodes = actions => ({ ...actions, error(error, retry) {
  const node = actions.error(error, retry);
  if (error.code) node.append(el('small', { class: 'muted', 'data-code': error.code }, ' 错误码 ', code(error.code)));
  return node;
} });

// Holds the enabled buttons while a request runs; the pressed one says so. Returns the function that releases them.
export function hold(buttons, pressed, text = '处理中…') {
  const held = buttons.filter(item => !item.disabled);
  const label = pressed.textContent;
  held.forEach(item => { item.disabled = true; });
  pressed.setAttribute('aria-busy', 'true');
  pressed.textContent = text;
  return () => {
    held.forEach(item => { item.disabled = false; });
    pressed.removeAttribute('aria-busy');
    pressed.textContent = label;
  };
}

// A code block with a copy button. hook names the button for tests and styles.
// label: the block scrolls sideways instead of wrapping, so it is a named region the keyboard can reach.
export function copyBlock(text, hook, label) {
  const copied = el('span', { role: 'status', class: 'query-status' });
  return el('div', { class: 'admin-instructions' }, el('pre', { class: 'ontology-code',
    ...(label && { role: 'region', 'aria-label': label, tabindex: 0 }) }, el('code', {}, text)),
    el('div', { class: 'semantic-actions' }, button('复制', async () => {
      try {
        await navigator.clipboard.writeText(text);
        copied.textContent = '已复制。';
      } catch {
        copied.textContent = '无法访问剪贴板，请手动选择内容复制。';
      }
    }, hook), copied));
}

// Paths below /v1/admin/.
export const contextApi = (context, suffix = '') => 'contexts/' + encodeURIComponent(context.id) + suffix;
export const conflictNote = '重新加载会放弃此表单中未保存的修改。';
// Static Contexts come from the deployment configuration. Archived ones accept no further changes.
export const editable = context => context.managed === true && !context.archived;
export const readOnlyNote = context => context.archived ? '此 Context 已归档，只能查看。'
  : '此 Context 来自部署配置，此处只读。请在部署配置中修改。';
