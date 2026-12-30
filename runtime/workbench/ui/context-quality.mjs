// 质量 tab: checks of the data and the model of a Context. Each section is its own module and gets the semantic state
// once; a section that fails shows its error and leaves the others in place.
import { notConnected, semanticState } from './semantic.mjs';
import { rulesSection } from './context-rules.mjs';
import { evaluationsSection } from './context-evaluations.mjs';
import { scheduleSection } from './context-gate.mjs';

// section({ domain, actions, data, draft, pollMs }) returns the nodes of one section. An edit that updates the tab in
// place calls draft.moved(result, model) with the reply of the write and the model of the new draft: data then holds
// the new version for every section, and the sections that called draft.watch(listener) redraw what depends on it.
export const qualitySections = [scheduleSection, rulesSection,
  ({ domain, actions, data, draft, pollMs }) => evaluationsSection({ member: domain }, actions,
    { data, draft, ...(pollMs === undefined ? {} : { pollMs }) })];

// options.onDraft(data) is called after each edit made in place, for what the page shows outside the tab.
export async function qualityTab(domain, actions, { sections = qualitySections, pollMs, onDraft } = {}) {
  const data = await semanticState(actions);
  if (!data) return notConnected();
  const watchers = onDraft ? [() => onDraft(data)] : [];
  const draft = {
    watch: listener => { watchers.push(listener); },
    moved(result, model) {
      Object.assign(data, { version: result.version, draft: result.draft, review: null });
      watchers.forEach(listener => listener(model));
    }
  };
  const parts = await Promise.all(sections.map(async section => {
    try {
      return await section({ domain, actions, data, draft, pollMs });
    } catch (error) {
      if (actions.signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
      return [actions.error(error, () => actions.refresh())];
    }
  }));
  return parts.flat().filter(Boolean);
}
