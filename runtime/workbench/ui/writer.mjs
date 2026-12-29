import { el, knownProblem } from './views.mjs';

const muted = value => el('p', { class: 'muted' }, value);
// A 409 with one of these codes, or one the page does not know, means the stored state moved on.
const conflicts = new Set(['REVISION_CONFLICT', 'OPERATION_CONFLICT', 'VERSION_CONFLICT', 'CATALOG_CONFLICT', 'WORKFLOW_CONFLICT']);
// Details of these codes are commands for a Lake Formation administrator.
export const commandDetails = new Set(['SOURCE_ACCESS_REQUIRED']);

export const invalid = code => Object.assign(new Error(code), { code });

// Server validation details are rendered as text, whatever their shape.
function detailText(detail) {
  if (typeof detail === 'string') return detail;
  if (detail && typeof detail === 'object') {
    const text = [detail.path ?? detail.field, detail.message ?? detail.code].filter(Boolean).map(String).join('：');
    return text || JSON.stringify(detail);
  }
  return String(detail);
}

export function commandBlock(lines) {
  return el('pre', { class: 'ontology-code', 'data-instructions': true }, el('code', {}, lines.map(String).join('\n')));
}

export function detailList(details) {
  const items = Array.isArray(details) ? details.map(detailText)
    : details && typeof details === 'object' ? Object.entries(details).map(([key, value]) => key + '：' + detailText(value)) : [];
  return items.length > 0 && el('ul', { class: 'source-list', 'data-details': true }, items.map(item => el('li', {}, item)));
}

// One writer per form. A user action gets a fresh operation ID; retrying the same input reuses it,
// so the server can replay the first result. Every write carries the expected version where one exists.
export function writer(actions) {
  const status = el('div', { role: 'status', class: 'query-status' });
  const feedback = el('div');
  const buttons = [];
  let busy = false;
  let lastInput;
  let body;

  function warn(message) {
    feedback.replaceChildren(el('div', { role: 'alert', class: 'problem' }, el('p', {}, message)));
  }

  async function send(path, input, options = {}) {
    const { method = 'POST', onSuccess, conflict, limit, pending = '正在处理…' } = options;
    if (busy || actions.signal.aborted) return;
    const serialized = JSON.stringify([method, path, input]);
    if (serialized !== lastInput) {
      lastInput = serialized;
      body = { operationId: crypto.randomUUID(), ...input };
    }
    if (limit && new TextEncoder().encode(JSON.stringify(body)).length > limit) {
      feedback.replaceChildren(actions.error(invalid('BODY_TOO_LARGE')));
      return;
    }
    busy = true;
    buttons.forEach(item => { item.disabled = true; });
    status.textContent = pending;
    feedback.replaceChildren();
    try {
      const result = await actions.write(path, body, method);
      lastInput = undefined;
      if (!actions.signal.aborted) onSuccess?.(result);
    } catch (error) {
      if (actions.signal.aborted) return;
      const reload = error.status === 409 && (conflicts.has(error.code) || !knownProblem(error.code));
      const rejected = error.status === 422;
      const commands = commandDetails.has(error.code) && Array.isArray(error.details) && error.details.length > 0;
      const code = knownProblem(error.code) ? error.code : reload ? 'CONFLICT' : rejected ? 'UNPROCESSABLE' : error.code;
      const retryable = !error.status || (error.status >= 500 && error.status !== 501);
      feedback.replaceChildren(...[
        actions.error({ ...error, code }, retryable ? () => send(path, input, options) : undefined),
        commands ? commandBlock(error.details) : (rejected || error.details) && detailList(error.details),
        reload && conflict && muted(conflict),
        reload && el('button', { type: 'button', class: 'secondary', 'data-action': 'reload', onclick: () => actions.refresh() },
          '重新加载最新内容')
      ].filter(Boolean));
    } finally {
      busy = false;
      buttons.forEach(item => { item.disabled = false; });
      if (status.textContent === pending) status.textContent = '';
    }
  }

  return {
    warn, send, status, feedback,
    clear: () => feedback.replaceChildren(),
    button(label, onclick, hook, klass = 'secondary') {
      const node = el('button', { type: 'button', class: klass, 'data-action': hook, onclick }, label);
      buttons.push(node);
      return node;
    }
  };
}
