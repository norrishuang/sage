// The draft as the sections of one tab share it: edits made in place run one at a time, each on the version the previous
// one left, and every section redraws what depends on the draft when it moves on. Nothing here reloads the page.
import { withErrorCodes } from './parts.mjs';
import { writer } from './writer.mjs';

const conflict = '草稿已被其他人修改。重新加载后再试，未保存的输入会丢失。';

// Runs change and keeps what the person is looking at where it is, also when nodes were added or removed above it.
export function steady(change) {
  const seen = document.elementFromPoint?.(window.innerWidth / 2, window.innerHeight / 2)
    ?.closest('[data-rule], [data-evaluation], [data-run], form, section');
  const top = seen?.getBoundingClientRect().top;
  change();
  if (seen?.isConnected) {
    const moved = seen.getBoundingClientRect().top - top;
    if (moved) window.scrollBy({ top: moved, behavior: 'instant' });
  }
}

// data is the semantic state of the tab. It always holds the version, draft and review of the last edit.
// options.onDraft(data) is called after each move; options.ready resolves when every section watches.
export function sharedDraft(actions, data, { onDraft, ready = Promise.resolve() } = {}) {
  const watchers = onDraft ? [() => onDraft(data)] : [];
  let queue = ready;
  const enqueue = task => {
    const run = queue.then(task);
    queue = run.catch(() => {});
    return run;
  };
  function move(fields, model) {
    if (actions.signal.aborted) return;
    Object.assign(data, fields);
    steady(() => watchers.forEach(listener => listener(model)));
  }
  async function sync() {
    const state = await actions.read('semantic');
    const pointer = state.draft ?? state.approved;
    if (state.version !== data.version && pointer) {
      const { model } = await actions.read('semantic/revisions/' + pointer.revision);
      const withdrawn = data.withdrawn || Boolean(data.review && !state.review && state.approved?.revision === data.approved?.revision);
      move({ version: state.version, draft: state.draft, review: state.review, approved: state.approved, withdrawn }, model);
    }
    return state;
  }
  async function send(path, fields, options, retried = false) {
    const { method, input, next, follow } = options;
    const body = { ...fields, ...await input?.() };
    let result;
    try {
      result = await actions.write(path, { ...body, expectedVersion: data.version }, method);
    } catch (error) {
      if (retried || error.code !== 'REVISION_CONFLICT' || actions.signal.aborted) throw error;
      // A rule inference may have just written its rules, before the page has noticed. That is no one else's edit.
      const state = await actions.read('semantic').catch(() => null);
      if (state?.draft?.via !== 'rules' || state.version !== data.version + 1) throw error;
      await sync();
      return send(path, fields, options, true);
    }
    if (next) move({ version: result.version, draft: result.draft, review: null, withdrawn: data.withdrawn || Boolean(data.review) }, next(result, body));
    // Until the new draft is read the version stays, so a retry replays the write instead of repeating it.
    if (follow) await sync();
    return result;
  }
  return {
    // listener(model) runs with data already on the new version.
    watch: listener => { watchers.push(listener); },
    // input() returns further fields of the body when its turn comes. next(result, body) returns the model of the new
    // draft. follow reads the new draft from the server instead. A write without either leaves the draft alone.
    write: (path, fields, options = {}) => enqueue(() => send(path, fields, options)),
    // Reads the state again and follows a draft that the server changed, for example with inferred rules.
    sync: () => enqueue(sync)
  };
}

// A writer for edits of the shared draft, with the error code below each message. holding() takes the controls for as
// long as a request runs, retries included, and returns their release.
export function draftWriter(actions, draft, holding) {
  let turn;
  const control = writer({ ...withErrorCodes(actions), async write(path, body, method) {
    const { input, next, follow } = turn;
    const release = holding();
    try {
      return await draft.write(path, body, { method, input, next, follow });
    } finally {
      release();
    }
  } });
  return { ...control, edit(path, fields, { input, next, follow, method, onSuccess }) {
    turn = { input, next, follow };
    return control.send(path, fields, { method, conflict, onSuccess: result => steady(() => onSuccess(result)) });
  } };
}

// Redrawing can remove the pressed button. node takes the focus unless the person has moved on.
export function refocus(node) {
  const active = document.activeElement;
  if (node && (!active || active === document.body)) node.focus({ preventScroll: true });
}
