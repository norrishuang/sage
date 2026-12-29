// AI 建议 in the 本体 tab: an editor describes a change, the model proposes typed edits, and the editor picks the ones
// to apply to the draft. Nothing changes until they apply; each item was checked on the draft by the server.
import { el, panel, timestamp } from './views.mjs';
import { actor, badge, button, code, field, hash, muted, textArea } from './parts.mjs';
import { writer } from './writer.mjs';

const base = 'semantic/ontology/suggestions';
const statuses = { pending: ['待确认', 'access-warning'], applied: ['已应用', 'access-ready'], discarded: ['已丢弃', 'access-static'] };
const examples = '例如：把客户和会员合并；补充订单与商品的关系；为库存补充同义词“存货”。';

function itemRow(item, selectable) {
  const box = el('input', { type: 'checkbox', name: 'suggestion-item', value: String(item.index), checked: item.valid && selectable,
    disabled: !item.valid || !selectable, 'aria-label': '选择第 ' + (item.index + 1) + ' 项' });
  return { box, node: el('li', { 'data-item': String(item.index), class: item.valid ? undefined : 'muted' },
    el('label', {}, box, ' ', el('strong', {}, item.summary ?? item.op?.op ?? '无法识别的操作'), ' ',
      item.valid ? null : badge('未通过校验', 'access-blocked')),
    item.reason && el('p', { class: 'sop-text' }, item.reason),
    (item.warnings ?? []).map(text => el('p', { class: 'muted' }, text)),
    item.errors?.length > 0 && el('ul', { class: 'source-list', 'data-errors': true }, item.errors.map(text => el('li', {}, text))),
    el('details', { class: 'expandable' }, el('summary', {}, '操作内容'),
      el('pre', { class: 'ontology-code' }, el('code', {}, JSON.stringify(item.op, null, 2))))) };
}

// One suggestion with its items. done(notice) reloads the tab after a change to the draft; show(suggestion) redraws.
function suggestionView(suggestion, { data, actions, unsaved, done, show }) {
  const control = writer(actions);
  const open = suggestion.status === 'pending';
  const selectable = open && !suggestion.stale;
  const rows = suggestion.items.map(item => itemRow(item, selectable));
  const path = base + '/' + suggestion.id;
  const picked = () => rows.filter(row => row.box.checked && !row.box.disabled).map(row => Number(row.box.value));

  function apply() {
    const blocked = unsaved?.();
    if (blocked) return control.warn(blocked);
    const items = picked();
    if (!items.length) return control.warn('请至少勾选一项通过校验的修改。');
    return control.send(path + '/apply', { expectedVersion: data.version, items }, { pending: '正在应用…',
      conflict: '草稿已变化。重新加载后可重新校验此建议。',
      onSuccess: () => done('已将 ' + items.length + ' 项 AI 修改应用到草稿，可在编辑历史中撤销。') });
  }
  const check = () => control.send(path + '/check', { expectedVersion: data.version }, { pending: '正在校验…',
    onSuccess: result => show(result.suggestion) });
  const discard = () => control.send(path + '/discard', {}, { pending: '正在丢弃…', onSuccess: result => show({ ...suggestion, ...result.suggestion }) });

  const [label, tone] = statuses[suggestion.status] ?? [suggestion.status];
  const valid = suggestion.items.filter(item => item.valid).length;
  return el('div', { 'data-suggestion': suggestion.id, 'data-status': suggestion.status },
    el('p', {}, badge(label, tone), ' ', el('strong', {}, suggestion.intent)),
    el('p', { class: 'muted' }, '基于修订 ', hash(suggestion.revision), ' · ' + (actor(suggestion.createdBy) ?? '') + ' · '
      + (timestamp(suggestion.createdAt) ?? ''), suggestion.model ? ' · 模型 ' : null, code(suggestion.model)),
    suggestion.rationale && el('p', { class: 'sop-text' }, suggestion.rationale),
    (suggestion.warnings ?? []).map(text => muted(text)),
    suggestion.stale && el('div', { role: 'alert', class: 'problem', 'data-stale': true },
      el('p', {}, '草稿在生成此建议后已变化。请重新校验，或丢弃后重新生成。')),
    suggestion.items.length ? el('ol', { class: 'source-list' }, rows.map(row => row.node))
      : muted('模型没有提出修改。'),
    open && suggestion.items.length > 0 && muted('共 ' + suggestion.items.length + ' 项，' + valid + ' 项通过校验。应用后，修改的元素标记为人工确认。'),
    suggestion.status === 'applied' && muted('已应用第 ' + (suggestion.appliedItems ?? []).map(index => index + 1).join('、') + ' 项。'),
    open && el('div', { class: 'semantic-actions' },
      suggestion.stale ? control.button('重新校验', check, 'check-suggestion', 'primary')
        : valid > 0 && control.button('应用所选', apply, 'apply-suggestion', 'primary'),
      control.button('丢弃', discard, 'discard-suggestion')),
    control.status, control.feedback);
}

// hooks.propose(intent), when hooks is given: fills in an intent from elsewhere in the tab and asks for it.
export async function suggestionPanel({ data, actions, unsaved, done, hooks }) {
  const control = writer(actions);
  const intent = textArea('intent', '', { rows: 3, maxlength: 1000, placeholder: examples });
  const current = el('div', { 'aria-live': 'polite' });
  const earlier = el('div');
  const context = { data, actions, unsaved, done, show };

  function show(suggestion) {
    current.replaceChildren(suggestionView(suggestion, context));
  }
  async function open(id) {
    try {
      show((await actions.read(base + '/' + id)).suggestion);
    } catch (error) {
      if (!actions.signal.aborted) current.replaceChildren(actions.error(error, () => open(id)));
    }
  }
  function generate() {
    const text = intent.value.trim();
    if (!text) return control.warn('请描述想要的修改。');
    return control.send(base, { expectedVersion: data.version, intent: text }, { pending: '模型正在生成修改建议，可能需要一两分钟…',
      onSuccess: result => {
        intent.value = '';
        show(result.suggestion);
      } });
  }

  // The tab stays usable when the list cannot be read.
  const { suggestions } = await actions.read(base).catch(error => {
    current.replaceChildren(actions.error(error));
    return { suggestions: [] };
  });
  const latest = suggestions.find(item => item.status === 'pending');
  if (latest) await open(latest.id);
  const others = suggestions.filter(item => item !== latest).slice(0, 10);
  if (others.length) {
    earlier.append(el('details', { class: 'expandable' }, el('summary', {}, '最近的修改建议（' + others.length + '）'),
      el('ul', { class: 'source-list' }, others.map(item => el('li', {}, badge(...(statuses[item.status] ?? [item.status])), ' ',
        item.intent, ' ', button('查看', () => open(item.id), 'open-suggestion'))))));
  }
  const node = panel('AI 建议',
    muted('描述想要的本体修改，模型会根据当前草稿的概念、关系与相关文档章节提出修改项。模型不会读取样例值或数据行。逐项确认后才会写入草稿。'),
    el('form', { class: 'semantic-form', 'data-form': 'ontology-suggest', onsubmit: event => { event.preventDefault(); generate(); } },
      field('修改意图', intent),
      el('div', { class: 'semantic-actions' }, control.button('生成建议', generate, 'suggest-ontology', 'primary')),
      control.status, control.feedback),
    current, earlier);
  if (hooks) {
    hooks.propose = text => {
      intent.value = text;
      node.scrollIntoView?.({ block: 'start' });
      return generate();
    };
  }
  return node;
}
