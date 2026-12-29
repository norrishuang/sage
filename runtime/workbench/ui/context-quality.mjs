// 质量 tab: checks of the data and the model of a Context. Each section is its own module and gets the semantic state
// once; a section that fails shows its error and leaves the others in place.
import { notConnected, semanticState } from './semantic.mjs';
import { rulesSection } from './context-rules.mjs';
import { evaluationsSection } from './context-evaluations.mjs';
import { scheduleSection } from './context-gate.mjs';

// section({ domain, actions, data, pollMs }) returns the nodes of one section.
export const qualitySections = [scheduleSection, rulesSection,
  ({ domain, actions, pollMs }) => evaluationsSection({ member: domain }, actions, pollMs === undefined ? {} : { pollMs })];

export async function qualityTab(domain, actions, { sections = qualitySections, pollMs } = {}) {
  const data = await semanticState(actions);
  if (!data) return notConnected();
  const parts = await Promise.all(sections.map(async section => {
    try {
      return await section({ domain, actions, data, pollMs });
    } catch (error) {
      if (actions.signal.aborted || error.code === 'UNAUTHENTICATED') throw error;
      return [actions.error(error, () => actions.refresh())];
    }
  }));
  return parts.flat().filter(Boolean);
}
