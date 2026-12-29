// The revision list and revision comparison of one Context, derived from its semantic state. Nothing here reads storage.
const nested = { sources: ['columns', 'name'], concepts: ['properties', 'id'], documents: ['sections', 'id'] };
const kinds = ['context', 'scopes', 'sources', 'concepts', 'relationships', 'metrics', 'verifiedQueries', 'documents', 'rules', 'evaluations'];
const valueChars = 2000;

const time = value => value ? Date.parse(value) : 0;
const later = (a, b) => time(b) > time(a) ? b : a;

// One row per revision, most recent activity first. A revision can be reviewed more than once, for example after a
// rollback; the row then describes its latest submission. "source" and "author" say how the content first came about.
export function listRevisions({ history, scans, draft, review, approved }) {
  const rows = new Map();
  const row = revision => {
    if (!rows.has(revision)) rows.set(revision, { revision, source: null, author: null, createdAt: null });
    return rows.get(revision);
  };
  const created = (revision, source, author, at, scanId) => {
    const item = row(revision);
    if (!item.source || time(at) < time(item.createdAt)) {
      Object.assign(item, { source, author, createdAt: at });
      if (scanId) item.scanId = scanId;
      else delete item.scanId;
    }
  };
  const submitted = (revision, submittedBy, submittedAt) => {
    const item = Object.assign(row(revision), { submittedBy, submittedAt,
      reviewedBy: null, reviewedAt: null, decision: null, reason: null, verification: null, access: null });
    // The release gate result of an earlier submission says nothing about this one.
    delete item.quality;
    return item;
  };

  // A scan result that did not become the draft is still a stored revision that an editor can adopt.
  for (const scan of scans) {
    if (scan.revision && scan.status === 'succeeded') created(scan.revision, 'scan', scan.startedBy, scan.finishedAt, scan.id);
  }
  for (const { event, revision, actor, at, reason, scanId, verification, access, quality } of history) {
    if (!revision) continue;
    const [group, name] = event.split('.');
    const item = row(revision);
    item.updatedAt = later(item.updatedAt, at);
    if (event === 'draft.adopt') Object.assign(item, { adoptedBy: actor, adoptedAt: at });
    else if (group === 'draft') created(revision, name, actor, at, scanId);
    else if (group === 'bootstrap') {
      created(revision, 'bootstrap', actor, at);
      Object.assign(item, { reviewedBy: actor, reviewedAt: at, decision: 'approve', reason: null });
    } else if (name === 'submitted') submitted(revision, actor, at);
    else if (name === 'withdrawn') Object.assign(item, { decision: 'withdrawn', reviewedAt: at });
    else if (['approve', 'reject'].includes(name)) Object.assign(item, { decision: name, reviewedBy: actor, reviewedAt: at, reason: reason ?? null });
    if (verification) item.verification = verification;
    if (access) item.access = access;
    if (quality) item.quality = quality;
  }
  // The history keeps a limited number of events, so the current pointers fill in what it no longer has.
  if (draft) {
    const item = row(draft.revision);
    if (draft.via === 'adopt') Object.assign(item, { adoptedBy: item.adoptedBy ?? draft.updatedBy, adoptedAt: item.adoptedAt ?? draft.updatedAt });
    else if (!item.source) created(draft.revision, draft.via, draft.updatedBy, draft.updatedAt, draft.scanId);
  }
  if (review && row(review.revision).submittedAt !== review.submittedAt) submitted(review.revision, review.submittedBy, review.submittedAt);
  if (approved) {
    const item = row(approved.revision);
    item.approvedBy = approved.approvedBy;
    item.approvedAt = approved.approvedAt;
    // A new submission of the effective revision has its own checks.
    if (review?.revision !== approved.revision) {
      if (!item.decision) Object.assign(item, { decision: 'approve', reviewedBy: approved.approvedBy, reviewedAt: approved.approvedAt });
      item.verification ??= approved.verification ?? null;
      item.access ??= approved.access ?? null;
      if (approved.quality) item.quality ??= approved.quality;
    }
  }
  const pointers = Object.entries({ draft, review, approved });
  return [...rows.values()].map(item => ({
    submittedBy: null, submittedAt: null, reviewedBy: null, reviewedAt: null, decision: null, reason: null, verification: null,
    access: null, ...item, source: item.source ?? (item.adoptedAt ? 'adopt' : null),
    current: pointers.filter(([, value]) => value?.revision === item.revision).map(([name]) => name),
    updatedAt: [item.createdAt, item.adoptedAt, item.submittedAt, item.reviewedAt, item.approvedAt].reduce(later, item.updatedAt ?? null)
  })).sort((a, b) => time(b.updatedAt) - time(a.updatedAt));
}

const sorted = value => Array.isArray(value) ? value.map(sorted)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
const canonical = value => value === undefined ? undefined : JSON.stringify(sorted(value));
const shown = value => {
  if (value === undefined) return null;
  const text = typeof value === 'string' ? value : canonical(value);
  return text.length > valueChars ? text.slice(0, valueChars) + '…' : text;
};
const items = (model, kind) => kind === 'context' ? [model?.domain].filter(Boolean) : model?.[kind] ?? [];
const labelOf = item => item.label ?? item.name ?? item.question ?? item.title ?? (item.table && item.database + '.' + item.table);

function compare(before, after, key, child) {
  const old = new Map(before.map(item => [item[key], item]));
  const next = new Map(after.map(item => [item[key], item]));
  const describe = item => {
    const label = labelOf(item);
    return { id: item[key], ...(label && label !== item[key] ? { label } : {}) };
  };
  const changed = [];
  for (const [id, item] of next) {
    const previous = old.get(id);
    if (!previous || canonical(previous) === canonical(item)) continue;
    const fields = [...new Set([...Object.keys(previous), ...Object.keys(item)])]
      .filter(field => field !== child?.[0] && canonical(previous[field]) !== canonical(item[field])).sort()
      .map(field => ({ field, before: shown(previous[field]), after: shown(item[field]) }));
    const inner = child && compare(previous[child[0]] ?? [], item[child[0]] ?? [], child[1]);
    const different = inner && inner.added.length + inner.removed.length + inner.changed.length > 0;
    // Reordered columns, properties or sections change the revision without changing any of them.
    const reordered = child && !different && canonical(previous[child[0]]) !== canonical(item[child[0]]);
    changed.push({ ...describe(item), fields: reordered ? [...fields, { field: child[0], reordered: true }] : fields,
      ...(different ? { [child[0]]: inner } : {}) });
  }
  return { added: [...next.values()].filter(item => !old.has(item[key])).map(describe),
    removed: [...old.values()].filter(item => !next.has(item[key])).map(describe), changed };
}

// What changed from one model to another, per element kind. Without a base model every element counts as added.
export const diffModels = (from, to) => kinds.map(kind => ({ kind, ...compare(items(from, kind), items(to, kind), 'id', nested[kind]) }))
  .filter(({ added, removed, changed }) => added.length + removed.length + changed.length > 0);
