import { managedPath, modules, ontologyPath, pagePath } from './routes.mjs';
import { el, facts, heading, icon, link, panel, plantName, timestamp } from './views.mjs';
import { validationPath } from './validation.mjs';

const operationRoles = { prepare: 'editor', review: 'reviewer', publish: 'publisher', rollback: 'publisher' };
const statusLabels = { approved: '已批准', rejected: '要求修改', publish: '发布', rollback: '回滚',
  passed: '通过', failed: '未通过', error: '执行出错' };
const success = { prepare: '候选已准备并送审。', review: '审核决定已登记。', publish: '发布操作已完成。', rollback: '回滚操作已完成。' };
const recovery = {
  RELEASE_CONFLICT: '生效指针已变化。请加载最新版本，核对变更后再操作。',
  REVISION_CONFLICT: '候选修订已变化。请加载最新详情并重新核对证据。',
  RELEASE_STALE: '候选输入已变化。请核对受影响的制品及校验批次，再由编辑者重新准备候选并送审。',
  RELEASE_PREPARATION_REQUIRED: '请由编辑者准备候选后再操作。',
  RELEASE_APPROVAL_REQUIRED: '请由独立审核者审核当前准备记录，再请求发布。',
  OPERATION_CONFLICT: '操作编号已有其他记录。请加载最新状态并检查发布历史。',
  VALIDATION_REQUIRED: '请由质量负责人运行校验，再准备候选。',
  VALIDATION_FAILED: '请检查未通过的校验批次，修复后重新校验。',
  VALIDATION_STALE: '请对当前制品及数据重新校验，再准备候选并送审。',
  INVALID_MAPPING_BINDING: '请核对本体映射中的来源修订与字段，重新封存映射并校验后再准备。',
  RECONCILIATION_FAILED: '同一快照的 Cube 汇总与 Ontop 明细未能对账。请检查指标模型和映射，修复后重新准备。',
  PREPARATION_FAILED: '请确认来源可读，并联系维护者检查 Cube、Ontop 和校验引擎。修复后重试同一操作。',
  TOOL_UNAVAILABLE: '请联系维护者检查 Cube、Ontop 或校验引擎。服务恢复后重试同一操作。',
  FORBIDDEN: '请检查工厂权限。审核须由独立于候选准备人和本体提交人的审核者完成。',
  NOT_FOUND: '候选记录或所选发布不可用。请加载最新状态。'
};
const busyCodes = new Set(['RELEASE_BUSY', 'OPERATION_BUSY', 'WORKFLOW_BUSY', 'VALIDATION_BUSY']);
const refreshCodes = new Set(['RELEASE_CONFLICT', 'REVISION_CONFLICT', 'RELEASE_STALE', 'RELEASE_PREPARATION_REQUIRED',
  'RELEASE_APPROVAL_REQUIRED', 'OPERATION_CONFLICT', 'VALIDATION_STALE', 'NOT_FOUND']);
const scopeLabel = scope => scope?.plants?.map(plantName).join('、');
const code = value => value == null ? null : el('code', {}, String(value));
const muted = value => el('p', { class: 'muted' }, value);
const artifactLabels = { ontology: 'OWL 本体', mapping: 'R2RML 映射', cubeModel: 'Cube 指标模型',
  shacl: 'SHACL 规则', toolContract: '工具契约' };

const subject = actor => typeof actor === 'string' ? actor : actor?.subject;
const sameAccount = (actor, identity) => subject(actor) === identity.subject &&
  (!actor?.issuer || actor.issuer === identity.issuer);
const canAccess = (domain, plants, roles) =>
  !!plants?.length && plants.every(plant => domain.grants.some(grant => roles.includes(grant.role) && grant.plants.includes(plant)));

export function canRelease(domain, plants, action) {
  return Object.hasOwn(operationRoles, action) && canAccess(domain, plants, [operationRoles[action], 'admin']);
}

export function releaseRetryable(error) {
  return busyCodes.has(error.code) || !error.status || (error.status >= 500 && error.status !== 501);
}

export function releasePayload(action, { pointerVersion, preparationId }, operationId, decision, reason) {
  if (action === 'review') return { operationId, preparationId, decision, ...(reason ? { reason } : {}) };
  if (action === 'publish') return { operationId, preparationId, expectedPointerVersion: pointerVersion };
  return { operationId, expectedPointerVersion: pointerVersion };
}

export function releasePath(id, domain, retained = false) {
  const url = pagePath('releases', id, domain);
  return retained ? url + (domain ? '&' : '?') + 'record=release' : url;
}

function releaseLink(domain, id) {
  return id && link(releasePath(id, domain.id, true), id);
}

export function releaseSection(domain, data) {
  const retained = data.releases ?? [];
  const candidates = data.candidates ?? [];
  return panel(domain.name,
    el('h3', {}, '生效和保留版本'),
    retained.length ? el('ul', { class: 'records' }, retained.map(item => el('li', {},
      link(releasePath(item.releaseId, domain.id, true), [el('span', {}, item.releaseId,
        el('small', {}, [scopeLabel(item.scope), timestamp(item.effectiveAt)].filter(Boolean).join(' · '))), icon('arrow')]),
      el('span', { class: 'badge' }, item.releaseId === data.activeReleaseId ? '生效中' : '历史版本'))))
      : muted('暂无可查看的发布。'),
    el('h3', {}, '发布候选'),
    candidates.length ? el('ul', { class: 'records' }, candidates.map(item => el('li', {},
      link(releasePath(item.candidateId, domain.id), [el('span', {}, item.candidateId, el('small', {}, plantName(item.plant))), icon('arrow')]))))
      : muted('暂无可查看的发布候选。'),
    historyView(domain, data.history));
}

function historyView(domain, events = []) {
  return el('details', { class: 'expandable' }, el('summary', {}, '发布与回滚历史'),
    events.length ? el('ol', { class: 'source-list' }, [...events].sort((a, b) => b.pointerVersion - a.pointerVersion).map(event =>
      el('li', {}, el('strong', {}, statusLabels[event.action] ?? event.action), facts([
        ['版本', releaseLink(domain, event.releaseId)], ['此前生效', releaseLink(domain, event.previousReleaseId)],
        ['执行人', subject(event.actor)], ['时间', timestamp(event.at)], ['事件编号', code(event.eventId)],
        ['指针修订', event.pointerVersion]
      ])))) : muted('暂无切换事件。'));
}

function manifestView(manifest) {
  const { scope } = manifest;
  return facts([
    ['清单编号', code(manifest.releaseId)], ['清单摘要', code(manifest.contentSha256)],
    ['工厂', scopeLabel(scope)], ['覆盖数据', scope?.recordSet], ['快照', code(scope?.snapshotId)],
    ['数据时点', timestamp(scope?.dataAsOf)], ['初次生效时间', timestamp(manifest.effectiveAt)]
  ]);
}

function manifestArtifacts(manifest) {
  return new Map([
    ...Object.entries(artifactLabels).map(([key, label]) => [key, { label, ref: manifest?.[key] }]),
    ...(manifest?.sources ?? []).map(item => ['source:' + item.id, {
      label: '数据源 ' + item.id, ref: item.binding, detail: item.database + '.' + item.table
    }]),
    ...(manifest?.sops ?? []).map(item => ['sop:' + item.id, {
      label: 'SOP ' + item.id, ref: item.artifact, detail: item.clauses.join('、')
    }]),
    ...(manifest?.tools ?? []).map(item => ['tool:' + item.id, { label: '执行配置 ' + item.id, ref: item.config }])
  ]);
}

function revisionView(entry) {
  return entry?.ref ? [entry.detail && el('div', {}, entry.detail), el('div', {}, '修订 ', code(entry.ref.revision)),
    code(entry.ref.sha256)] : '无';
}

export function releaseChanges(manifest, active) {
  const current = manifestArtifacts(manifest);
  const previous = manifestArtifacts(active);
  return [...new Set([...current.keys(), ...(active ? previous.keys() : [])])].flatMap(key => {
    const next = current.get(key);
    const prior = previous.get(key);
    if (!next?.ref && !prior?.ref) return [];
    const change = !active ? '' : !prior?.ref ? '新增' : !next?.ref ? '移除'
      : next.ref.sha256 === prior.ref.sha256 && next.ref.revision === prior.ref.revision && next.detail === prior.detail ? '相同' : '变更';
    return [{ label: next?.label ?? prior.label, next, prior, change }];
  });
}

function artifactsView(manifest, active) {
  const changes = releaseChanges(manifest, active);
  return panel(active ? '制品变更与影响' : '绑定制品',
    active && muted('比较基准 ' + active.releaseId + '。每项摘要对应准备时封存的制品。'),
    active && facts([['当前覆盖工厂', scopeLabel(active.scope)], ['本清单覆盖工厂', scopeLabel(manifest.scope)],
      ['当前数据快照', code(active.scope.snapshotId)], ['本清单数据快照', code(manifest.scope.snapshotId)]]),
    el('div', { class: 'release-table' }, el('table', { class: 'metric-table' },
      el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, '制品'),
        active && el('th', { scope: 'col' }, '当前生效'), el('th', { scope: 'col' }, '本清单'))),
      el('tbody', {}, changes.map(({ label, next, prior, change }) => el('tr', {},
        el('th', { scope: 'row' }, label, change && el('small', { class: 'muted' }, change)),
        active && el('td', {}, revisionView(prior)), el('td', {}, revisionView(next))))))));
}

function evidenceView(domain, candidateId, prepared) {
  const { manifest, evidence } = prepared;
  const scope = manifest.scope;
  const validation = manifest.governance?.validation;
  const regression = manifest.governance?.regression;
  const validationProof = evidence?.validation;
  const sample = validationProof?.sample;
  const reportId = validationProof?.reportId;
  const regressionProof = evidence?.regression;
  const approved = evidence?.materials?.approved;
  const sop = evidence?.materials?.sop;
  const owl = manifest.ontology?.sha256;
  const mapping = manifest.mapping?.sha256;
  const plant = scope.plants[0];
  return panel('校验、审批与回归证据',
    facts([['准备记录', code(prepared.preparationId)], ['准备人', subject(prepared.preparedBy)],
      ['准备时间', timestamp(prepared.preparedAt)], ['材料摘要', code(evidence?.materialSha256)]]),
    el('h3', {}, 'SHACL 校验'),
    facts([['结果', statusLabels[validation?.outcome]], ['样本工厂', plantName(sample?.range?.plant)],
      ['实际抽取', validationProof?.sampleCount], ['命中目标', validationProof?.targetCount],
      ['校验快照', code(sample?.snapshotId)], ['校验数据时点', timestamp(sample?.snapshotAt)],
      ['执行时间', timestamp(validationProof?.checkedAt ?? validation?.ranAt)],
      ['报告摘要', code(reportId ?? validation?.report?.sha256)]]),
    candidateId && /^[a-f0-9]{64}$/.test(reportId ?? '') &&
      link(validationPath(domain.id, candidateId, reportId), '查看绑定校验批次'),
    el('h3', {}, '草稿回归'),
    regressionProof && muted('Cube 工厂汇总、Cube 组件明细与 Ontop 明细使用同一库存快照进行对账。'),
    facts([['结果', statusLabels[regression?.outcome]], ['库存快照', code(regression?.scope?.snapshotId)],
      ['明细组件数', regressionProof?.inventoryRows], ['缺口件数', regressionProof?.totals?.shortageUnits],
      ['缺料组件数', regressionProof?.totals?.shortageComponents], ['执行时间', timestamp(regression?.ranAt)],
      ['报告摘要', code(regression?.report?.sha256)], ['执行请求', code(regressionProof?.requestId)]]),
    el('h3', {}, '本体审批'),
    facts([['提交人', subject(approved?.applicant ?? manifest.governance?.submittedBy)], ['审核人', subject(approved?.reviewer)],
      ['时间', timestamp(approved?.review?.reviewedAt)], ['项目', approved?.owl?.project],
      ['封存分片', approved?.owl?.shardName], ['审批记录', approved?.review?.approvalIris?.map(code)]]),
    /^[a-f0-9]{64}$/.test(owl ?? '') && canAccess(domain, scope.plants, modules.ontologies.roles) &&
      link(ontologyPath(domain.id, plant, 'artifacts/' + owl) +
        (/^[a-f0-9]{64}$/.test(mapping ?? '') ? '&mapping=' + mapping : ''), '查看封存本体与映射'),
    sop && canAccess(domain, scope.plants, modules.sources.roles) &&
      el('p', {}, link(managedPath('sop', sop.id, domain.id, sop.revision), '查看绑定 SOP 条款')),
    evidence && el('details', { class: 'expandable' }, el('summary', {}, '查看绑定证据明细'),
      el('pre', { class: 'release-evidence' }, JSON.stringify(evidence, null, 2))));
}

const memoryOperations = new Map();

function rememberOperation(key, value) {
  if (value) memoryOperations.set(key, value);
  else memoryOperations.delete(key);
  try {
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
  } catch { /* Keep the current tab's in-memory operation when storage is unavailable. */ }
}

function lastOperation(key) {
  try { return memoryOperations.get(key) ?? JSON.parse(sessionStorage.getItem(key)); }
  catch { return memoryOperations.get(key); }
}

function releaseControls({ domain, identity, actions, data, resource, plants, available }) {
  const key = JSON.stringify(['sage-release', identity.issuer, identity.subject, domain.id, resource]);
  const saved = lastOperation(key);
  let pending = saved && canRelease(domain, plants, saved.action) ? saved : null;
  let busy = false;
  let needsRefresh = false;
  const form = el('form', { class: 'source-form release-form', onsubmit: event => event.preventDefault() });
  const feedback = el('div', { 'aria-live': 'polite' });
  const fieldset = el('fieldset', {}, el('legend', { class: 'muted' }, '候选与发布操作'));
  const reason = available.some(item => item.decision === 'rejected') ?
    el('textarea', { name: 'reason', rows: 2, maxlength: 1000 }) : null;
  const buttons = available.map(item => el('button', { type: 'button', class: item.primary ? 'primary' : 'secondary',
    'data-action': item.hook, onclick: () => start(item) }, item.label));
  const retry = el('button', { type: 'button', class: 'secondary', 'data-action': 'retry-release', onclick: () => send() },
    '重试同一操作');
  fieldset.append(...[reason && el('label', { class: 'release-reason' }, '退回理由', reason),
    el('div', { class: 'suggestions' }, buttons), retry].filter(Boolean));

  function sync() {
    fieldset.disabled = busy;
    retry.hidden = !pending;
    if (reason) reason.disabled = !!pending || needsRefresh;
    for (const button of buttons) button.disabled = !!pending || needsRefresh;
  }

  function start({ action, decision }) {
    if (pending || busy || needsRefresh) return;
    const message = decision === 'rejected' ? reason.value.trim() : undefined;
    if (decision === 'rejected' && !message) {
      feedback.replaceChildren(el('p', { role: 'alert' }, '请填写退回理由。'));
      reason.focus();
      return;
    }
    const body = releasePayload(action, data, crypto.randomUUID(), decision, message);
    pending = { action, body };
    rememberOperation(key, pending);
    void send();
  }

  async function send() {
    if (busy || !pending) return;
    busy = true;
    sync();
    const { action, body } = pending;
    feedback.replaceChildren(el('p', { role: 'status' }, '正在处理操作…'));
    try {
      await actions.write(resource + '/' + action, body);
      rememberOperation(key, null);
      pending = null;
      if (!actions.signal.aborted) actions.refresh(success[action]);
    } catch (error) {
      if (actions.signal.aborted) return;
      const same = releaseRetryable(error);
      needsRefresh = refreshCodes.has(error.code) && !same;
      if (!same) {
        rememberOperation(key, null);
        pending = null;
      }
      const message = recovery[error.code] ?? (busyCodes.has(error.code) ? '操作仍在处理中。请稍候重试同一操作。'
        : same ? '暂时无法确认操作结果。请重试同一操作。' : null);
      feedback.replaceChildren(message ? el('div', { role: 'alert', class: 'problem' }, el('p', {}, message),
        error.requestId && el('small', {}, '请求 ID ' + error.requestId),
        needsRefresh && el('button', { type: 'button', class: 'secondary', onclick: () => actions.refresh() }, '加载最新状态'))
        : actions.error(error));
    } finally {
      busy = false;
      sync();
    }
  }

  sync();
  if (!available.length && !pending) return null;
  if (pending) feedback.append(muted('上次操作的结果尚未确认。可以重试同一操作。'));
  form.append(fieldset, feedback);
  return form;
}

export function releaseCandidateView(domain, identity, candidate, active, actions, activeError) {
  const { candidateId, plant, prepared, activeReleaseId, pointerVersion } = candidate;
  const approval = prepared?.approval;
  const decision = prepared?.review ?? approval;
  const approved = approval && (approval.decision ?? 'approved') === 'approved';
  const rejected = decision?.decision === 'rejected';
  const affectedPlants = [...new Set([plant, ...(active?.scope.plants ?? [])])];
  const pointerVisible = Number.isInteger(pointerVersion) && !activeError;
  const stale = prepared && prepared.pointerVersion !== pointerVersion;
  const options = [];
  if (pointerVisible && canRelease(domain, affectedPlants, 'prepare')) options.push({
    action: 'prepare', hook: 'prepare-release', label: prepared ? '重新准备并送审' : '准备并送审', primary: !prepared
  });
  if (prepared && !stale && !activeError && !decision && canRelease(domain, [plant], 'review') &&
    ![prepared.preparedBy, prepared.manifest.governance?.submittedBy].some(actor => sameAccount(actor, identity))) {
    options.push({ action: 'review', hook: 'approve-release', decision: 'approved', label: '批准此准备记录', primary: true },
      { action: 'review', hook: 'request-release-changes', decision: 'rejected', label: '要求修改' });
  }
  if (prepared && !stale && pointerVisible && approved && canRelease(domain, affectedPlants, 'publish')) options.push({
    action: 'publish', hook: 'publish-release', label: '发布此准备记录', primary: true
  });
  const resource = 'candidates/' + encodeURIComponent(candidateId);
  const validationLink = link(validationPath(domain.id, candidateId), '查看候选校验');
  return [link(pagePath('releases', null, domain.id), '← 返回发布', 'back'),
    heading(candidateId, domain.name + ' · ' + plantName(plant), !prepared ? '待准备' : stale ? '需重新准备' :
      approved ? '已批准' : rejected ? '要求修改' : '待审核'),
    panel('候选与当前生效版本',
      facts([['当前生效', releaseLink(domain, activeReleaseId)], ['指针修订', pointerVersion]]),
      activeError && actions.error(activeError, actions.refresh),
      prepared ? manifestView(prepared.manifest) : muted('准备时将读取当前来源、已封存本体和映射，以及已通过的校验批次。'),
      el('div', { class: 'validation-links' }, validationLink,
        prepared && canAccess(domain, [plant], modules.preview.roles) &&
          link(pagePath('preview', candidateId, domain.id) + '&preparation=' + encodeURIComponent(prepared.preparationId), '草稿试问'))),
    prepared && artifactsView(prepared.manifest, active),
    prepared && evidenceView(domain, candidateId, prepared),
    panel('发布审核',
      stale && muted('生效指针已更新。继续发布前，请重新准备候选并独立审核。'),
      decision ? facts([['决定', rejected ? '要求修改' : '已批准'], ['审核人', subject(decision.actor)],
        ['审核时间', timestamp(decision.reviewedAt ?? decision.approvedAt)], ['退回理由', decision.reason]])
        : muted(prepared ? '等待独立审核者审核该准备记录。' : '候选准备完成后可审核。'),
      releaseControls({ domain, identity, actions, plants: [plant], resource, available: options,
        data: { pointerVersion, preparationId: prepared?.preparationId } }))];
}

export function retainedReleaseView(domain, identity, manifest, prepared, data, actions) {
  const { releaseId, scope } = manifest;
  const active = releaseId === data.activeReleaseId;
  const current = data.releases.find(item => item.releaseId === data.activeReleaseId);
  const affectedPlants = [...new Set([...scope.plants, ...(current?.scope.plants ?? [])])];
  const canRollback = Number.isInteger(data.pointerVersion) && !active && canRelease(domain, affectedPlants, 'rollback');
  const options = canRollback ? [{ action: 'rollback', hook: 'rollback-release', label: '回滚到此版本', primary: true }] : [];
  const event = data.history?.find(item => item.pointerVersion === data.pointerVersion);
  return [link(pagePath('releases', null, domain.id), '← 返回发布', 'back'),
    heading(releaseId, domain.name, active ? '生效中' : '历史版本'),
    panel('发布清单', manifestView(manifest), facts([
      ['当前生效', releaseLink(domain, data.activeReleaseId)], ['指针修订', data.pointerVersion],
      ['最近一次切换', timestamp(event?.at)]
    ])),
    artifactsView(manifest),
    panel('审批记录', manifest.governance?.approvals?.map(entry => facts([
      ['审核人', subject(entry.reviewer)], ['决定', statusLabels[entry.decision]], ['时间', timestamp(entry.decidedAt)],
      ['记录', code(entry.historyId)], ['审核的清单摘要', code(entry.submittedRevisionDigest)]
    ]))),
    prepared && evidenceView(domain, prepared.manifest.releaseId, prepared),
    panel('版本切换',
      canRollback && muted('回滚会恢复此版本的整份清单，并新增切换事件。历史数据重放取决于来源数据保留情况。'),
      releaseControls({ domain, identity, actions, plants: scope.plants, resource: 'releases/' + encodeURIComponent(releaseId),
        available: options, data }),
      historyView(domain, data.history))];
}
