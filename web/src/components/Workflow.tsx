import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import type {
  AgentWithStatus, DeliveryInfo, WorkflowActionRequest, WorkflowAttempt, WorkflowCursor, WorkflowDef, WorkflowDispute, WorkflowProposal, WorkflowRoleDef, WorkflowRun, WorkflowStepDef, WorkflowStepMeta, WorkflowTemplate, WorkflowTemplateList,
} from '../../../shared/protocol.ts';
import { usesRoomWorkspace, WORKFLOW_RULING_TEXT_MAX } from '../../../shared/protocol.ts';
import { api, newClientMessageId } from '../api.ts';
import { proposalStarts, subscribeStarts } from '../proposal-starts.ts';
import type { WorkflowDraft } from '../composer-logic.ts';
import { formatUsd, fullTime } from '../format.ts';
import { usePrefs, useT } from '../i18n.tsx';
import { Dialog, errorText } from './Dialog.tsx';
import { Icon } from './Icon.tsx';
import { WorkflowTemplateFields } from './WorkflowEditor.tsx';
import { workflowDuplicateReviewerRoles, workflowHasParallelVerdict, workflowReviewerExclusions, workflowRoleReviews, workflowSharesBranchFolder, workflowSteps } from '../workflow-template.ts';
import { RUNTIME_NAME } from './RuntimeBadge.tsx';

export function WorkflowDraftBlock({
  draft, members, memberWorkspaces, task, readOnlyMembers, blindMembers, disabled, offline, onChange, onRemove, onSave,
}: {
  draft: WorkflowDraft;
  members: AgentWithStatus[];
  memberWorkspaces?: Record<string, string>;
  task?: string;
  readOnlyMembers: ReadonlySet<string>;
  blindMembers: ReadonlySet<string>;
  disabled: boolean;
  offline: boolean;
  onChange: (draft: WorkflowDraft) => void;
  onRemove: () => void;
  onSave: (draft: WorkflowDraft) => Promise<void>;
}) {
  const t = useT();
  // A proposal taken here to edit its template opens on the template.
  const [open, setOpen] = useState(!!draft.saveAsNew);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const locked = saving || disabled;
  const { def } = draft;
  // An edited proposal offers to save a new template once the template itself is changed (other members are not an edit).
  const edited = JSON.stringify(def) !== JSON.stringify(draft.template.def);
  const steps = workflowSteps(def);
  const duplicateReviewRoles = workflowDuplicateReviewerRoles(def).length > 0;
  const sharesFolder = workflowSharesBranchFolder(def, draft.bindings, (id) => {
    const member = members.find(m => m.id === id);
    // Two unassigned native members will share the chat folder even before its first use.
    return memberWorkspaces?.[id] ?? member?.workspace ?? (member && usesRoomWorkspace(member.runtimeKind) ? 'chat-managed' : null);
  });
  const change = (next: WorkflowDraft) => {
    setSaved(false);
    onChange(next);
  };
  const bindings = def.roles.map((role) => {
    const review = workflowRoleReviews(steps, role.key);
    const requiresReadOnly = review.some((step) => step.readOnly === 'required');
    const requiresBlind = review.some((step) => step.blind);
    const value = draft.bindings[role.key] ?? '';
    const otherReviewers = workflowReviewerExclusions(def, role.key, draft.bindings);
    const member = members.find((a) => a.id === value);
    const canReadOnly = readOnlyMembers.has(value);
    const readOnlySteps = canReadOnly ? review.filter((step) => step.readOnly !== 'off').length : 0;
    const reviewLabel = requiresReadOnly && !canReadOnly ? 'flow.readOnlyUnavailable' :
      readOnlySteps === 0 ? 'flow.reviewOrdinary' : readOnlySteps < review.length ? 'flow.reviewMixed' : 'flow.reviewReadOnly';
    return (
      <label key={role.key} className="workflow-role">
        {role.name}
        <select
          aria-label={role.name}
          value={value}
          disabled={locked}
          onChange={(e) => change({ ...draft, bindings: { ...draft.bindings, [role.key]: e.target.value },
            inheritedBindings: { ...draft.inheritedBindings, [role.key]: '' } })}
        >
          <option value="">{t('flow.selectMember')}</option>
          {value && !member && <option value={value} disabled>{t('flow.memberMissing')}</option>}
          {members.map((a) => {
            const blindUnavailable = requiresBlind && !blindMembers.has(a.id);
            const readOnlyUnavailable = requiresReadOnly && !readOnlyMembers.has(a.id);
            const isOtherReviewer = otherReviewers.has(a.id);
            return (
              <option key={a.id} value={a.id} disabled={!!a.deletedAt || a.status === 'offline' || blindUnavailable || readOnlyUnavailable || isOtherReviewer}>
                {`@${a.handle}${blindUnavailable ? ` · ${t('flow.blindUnavailable')}` : ''}${readOnlyUnavailable ? ` · ${t('flow.readOnlyUnavailable')}` : ''}${isOtherReviewer ? ` · ${t('flow.otherReviewer')}` : ''}`}
              </option>
            );
          })}
        </select>
        {member && <span className="muted">{member.model || RUNTIME_NAME[member.runtimeKind]}{draft.inheritedBindings?.[role.key] === value && ` · ${t('flow.inheritedBinding')}`}</span>}
        {member && review.length > 0 && <span className="muted">{t(reviewLabel)}</span>}
        {member && requiresBlind && <span className="muted">{t(blindMembers.has(value) ? 'flow.blind' : 'flow.blindUnavailable')}</span>}
        {otherReviewers.has(value) && <span className="warn-text">{t('flow.distinctReviewers')}</span>}
      </label>
    );
  });

  return (
    <div className="workflow-draft">
      <div className="quote-strip">
        <div className={`quote-chip${open ? ' open' : ''}`}>
          <button type="button" className="quote-chip-btn" aria-expanded={open} onClick={() => setOpen(!open)} title={t('flow.configure')}>
            <Icon name="list" size={13} />
            {def.name}
          </button>
          <button type="button" className="quote-remove" aria-label={t('flow.remove')} title={t('flow.remove')} disabled={locked} onClick={onRemove}>
            <Icon name="x" size={11} />
          </button>
        </div>
        {bindings}
        <span className="muted">{steps.some(({ kind }) => kind === 'review') ? t('flow.limits', { rounds: def.maxRounds, turns: def.maxTurns }) : t('flow.turnsOnly', { turns: def.maxTurns })}</span>
      </div>
      {sharesFolder && <p role="status" className="muted">{t('flow.parallelConflict')}</p>}
      {duplicateReviewRoles && <p role="alert" className="error-text">{t('flow.invalidAuditRoles')}</p>}
      {open && (
        <div className="workflow-template">
          <WorkflowTemplateFields def={def} disabled={locked} task={task} onChange={(def) => change({ ...draft, def })} />
          <div className="workflow-actions">
            {(!draft.saveAsNew || edited) && (
              <button
                type="button"
                disabled={locked || offline || !def.name.trim() || duplicateReviewRoles}
                onClick={() => {
                  setSaving(true);
                  void onSave(draft).then(() => setSaved(true), () => setSaved(false)).finally(() => setSaving(false));
                }}
              >
                {t(draft.template.builtIn || draft.saveAsNew ? 'flow.save' : 'common.save')}
              </button>
            )}
            {saved && <span role="status" className="muted">{t('flow.saved')}</span>}
          </div>
        </div>
      )}
    </div>
  );
}

/** The proposal card asks the composer of its chat to edit the proposal's template there (#15150). */
export const EDIT_WORKFLOW_PROPOSAL_EVENT = 'ht:edit-workflow-proposal';
export interface EditWorkflowProposal {
  roomId: string;
  messageId: string;
  proposal: WorkflowProposal;
  /** The members as chosen on the card. */
  bindings: Record<string, string>;
  /** Only selections made on this card since the last submission. */
  bindingChanges: Record<string, string>;
}

/**
 * A member's workflow proposal: who does each step, and the task. The user starts it (another template or other members
 * may be picked right here: not an edit of the template), edits the template in the composer, or dismisses it.
 */
export function WorkflowProposalCard({ roomId, messageId, originalBody, proposal, agents, members = [], offline, onError, templatesRevision }: {
  roomId: string;
  messageId: string;
  proposal: WorkflowProposal;
  /** Goes up when templates change (saved, restored, offered in other chats): the card lists them again. */
  templatesRevision?: number;
  originalBody: string;
  agents: Record<string, AgentWithStatus>;
  members?: AgentWithStatus[];
  offline?: boolean;
  onError?: (err: unknown) => void;
}) {
  const t = useT();
  const submission = useSyncExternalStore(subscribeStarts,
    () => proposalStarts(roomId).find((entry) => entry.proposalId === messageId), () => undefined);
  const starting = !!submission && submission.state !== 'rejected';
  const requestId = submission?.requestId;
  // Another template picked here: its members as carried over at the switch (later picks are in `changes`).
  const [choices, setChoices] = useState<{ requestId?: string; changes: Record<string, string>; template?: { id: string; def: WorkflowDef; bindings: Record<string, string> } }>({ changes: {} });
  const current = choices.requestId === requestId ? choices : { changes: {} };
  const bindingChanges = current.changes;
  const switched = current.template;
  const [working, setWorking] = useState(false);
  const pending = proposal.state === 'pending';
  const confirmed = proposal.confirmed;
  const savedBindings = submission?.draft.workflow?.bindings;
  // A start sent from the composer with another template: the card shows that one until the user picks again.
  const sent = submission?.draft.workflow;
  const sentOther = sent && sent.template.id !== proposal.templateId ? sent : undefined;
  const chosenId = switched?.id ?? sentOther?.template.id ?? proposal.templateId;
  const chosenDef = switched?.def ?? sentOther?.def ?? proposal.def;
  const bindings = pending ? Object.fromEntries(chosenDef.roles.map(({ key }) =>
    [key, bindingChanges[key] ?? (switched ? switched.bindings[key] : savedBindings?.[key] ?? proposal.bindings[key]) ?? ''])) : (confirmed ?? proposal).bindings;
  const disabled = !!offline || working || !pending;
  const { def, task } = confirmed ?? { def: chosenDef, task: proposal.task };
  // The templates offered in this chat, for picking another one.
  const [catalog, setCatalog] = useState<WorkflowTemplate[] | null>(null);
  /** Goes up to read the templates again: after a failed read (with a growing pause) or a refused start. */
  const [catalogTry, setCatalogTry] = useState(0);
  // Each read asked for (templates changed, a retry, a refused start) makes the list read before stale: it still shows
  // the choices, but nothing starts until this read arrived (#17054).
  const catalogKey = `${roomId}:${templatesRevision ?? 0}:${catalogTry}`;
  const [catalogReadFor, setCatalogReadFor] = useState<string | null>(null);
  const catalogCurrent = !!catalog && catalogReadFor === catalogKey;
  useEffect(() => {
    if (!pending) return;
    let active = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const key = catalogKey;
    void api.workflowTemplates(roomId).then(({ templates }) => {
      if (!active) return;
      setCatalog(templates);
      setCatalogReadFor(key);
      // A template picked here and since taken out of this chat: back to the proposed one (the computer would refuse it).
      setChoices((c) => (c.template && c.template.id !== proposal.templateId && !templates.some((x) => x.id === c.template!.id) ? { ...c, changes: {}, template: undefined } : c));
    }, () => {
      if (active) retry = setTimeout(() => setCatalogTry((n) => n + 1), Math.min(15_000, 1000 * 2 ** Math.min(catalogTry, 4)));
    });
    return () => {
      active = false;
      clearTimeout(retry);
    };
  }, [roomId, pending, templatesRevision, proposal.templateId, catalogTry]);
  const switchTo = (id: string) => {
    const next = id === proposal.templateId ? { def: proposal.def } : catalog?.find((x) => x.id === id);
    if (!next || id === chosenId) return;
    // Members stay on the roles the other template has too (same key, else same name); the rest are picked again.
    const carried = Object.fromEntries(next.def.roles.map((role) => {
      const same = chosenDef.roles.find((r) => r.key === role.key) ?? chosenDef.roles.find((r) => r.name === role.name);
      return [role.key, same ? bindings[same.key] ?? '' : ''];
    }));
    setChoices({ requestId, changes: {}, template: { id, def: next.def, bindings: carried } });
  };
  const unbound = def.roles.some(({ key }) => !bindings[key]);
  // A template not offered in this chat (taken out since it was proposed or picked): shown as it is, not started (#16957).
  const notHere = (id: string) => !!catalog && !catalog.some((x) => x.id === id);
  const optionName = (id: string, name: string) => (notHere(id) ? t('flow.templateNotHere', { name }) : name);
  const steps = workflowSteps(def).filter((step) => step.kind !== 'parallel');
  const proposer = agents[proposal.proposedBy];
  const act = (fn: () => Promise<unknown>) => {
    setWorking(true);
    void fn().catch((error: unknown) => onError?.(error)).finally(() => setWorking(false));
  };
  const label = pending ? 'flow.proposalPending' : proposal.state === 'started' ? 'flow.proposalStarted' : 'flow.proposalDismissed';
  return (
    <section className="workflow-card workflow-proposal" aria-label={t('flow.proposal')}>
      <header>
        <Icon name="list" size={14} />
        <strong>{def.name}</strong>
        <span className="muted">{t('flow.proposedBy', { who: proposer ? `@${proposer.handle}` : '?' })}</span>
        <span className="badge">{t(label)}</span>
      </header>
      {confirmed && <>
        <details><summary>{t('flow.originalProposal')}</summary><p className="workflow-proposal-task">{originalBody}</p></details>
        <strong>{t('flow.userConfirmed')}</strong>
      </>}
      {pending && (
        <div className="workflow-proposal-roles" role="group" aria-label={t('flow.roles')}>
          <label>
            <span>{t('flow.switchTemplate')}</span>
            <select value={chosenId} disabled={disabled || starting} onChange={(e) => switchTo(e.target.value)}>
              <option value={proposal.templateId} disabled={notHere(proposal.templateId) && chosenId !== proposal.templateId}>{optionName(proposal.templateId, proposal.def.name)}</option>
              {chosenId !== proposal.templateId && !(catalog ?? []).some((x) => x.id === chosenId) && (
                <option value={chosenId} disabled={!!catalog}>{optionName(chosenId, chosenDef.name)}</option>
              )}
              {(catalog ?? []).filter((x) => x.id !== proposal.templateId).map((x) => <option key={x.id} value={x.id}>{x.def.name}</option>)}
            </select>
          </label>
          {def.roles.map((role) => (
            <label key={role.key}>
              <span>{role.name}</span>
              <select value={bindings[role.key] ?? ''} disabled={disabled || starting}
                onChange={(e) => setChoices({ ...current, requestId, changes: { ...bindingChanges, [role.key]: e.target.value } })}>
                {!members.some((a) => a.id === bindings[role.key]) && <option value={bindings[role.key] ?? ''} disabled>{t(bindings[role.key] ? 'flow.memberMissing' : 'flow.selectMember')}</option>}
                {members.map((a) => <option key={a.id} value={a.id} disabled={!!a.deletedAt}>@{a.handle}</option>)}
              </select>
            </label>
          ))}
        </div>
      )}
      {/* Keyed by template: another template's steps are numbered from 1 again. */}
      <ol key={confirmed?.templateId ?? chosenId}>
        {steps.map((step) => {
          if (step.kind === 'wait') return (
            <li key={step.key}>{step.name}<span className="muted">{step.minutes
              ? t('flow.timedWaitOwner', { minutes: step.minutes }) : t('flow.waitOwner')}</span></li>
          );
          const agent = agents[bindings[step.role] ?? ''];
          // As the template asks: read-only for sure, or only where the member can (the composer block shows which).
          const readOnly = step.kind !== 'review' ? null : step.readOnly === 'required' ? 'flow.reviewReadOnly' : step.readOnly === 'preferred' ? 'flow.readOnlyPreferred' : null;
          return (
            <li key={step.key}>
              {step.name}
              <span className="muted">{agent ? `@${agent.handle}` : '?'}{readOnly ? ` · ${t(readOnly)}` : ''}</span>
              {step.confirmBefore && <span className="muted">{t('flow.confirmBefore')}</span>}
            </li>
          );
        })}
      </ol>
      <p className="workflow-proposal-task">{task}</p>
      <p className="muted">{steps.some(({ kind }) => kind === 'review') ? t('flow.limits', { rounds: def.maxRounds, turns: def.maxTurns }) : t('flow.turnsOnly', { turns: def.maxTurns })}</p>
      {pending && (
        <div className="workflow-actions">
          {/* Not before the chat's templates are known: one taken out of this chat would only be refused. */}
          <button type="button" className="primary" disabled={disabled || starting || unbound || !catalogCurrent || notHere(chosenId)}
            onClick={() => act(() => api.postMessage(roomId, proposal.task, newClientMessageId(), [], false, [], undefined,
              { templateId: chosenId, def, bindings, proposalMessageId: messageId }).catch((error: unknown) => {
              setCatalogTry((n) => n + 1);
              throw error;
            }))}>
            {t('flow.start')}
          </button>
          <button type="button" disabled={disabled}
            onClick={() => window.dispatchEvent(new CustomEvent<EditWorkflowProposal>(EDIT_WORKFLOW_PROPOSAL_EVENT, { detail: {
              // The template shown on the card: picked here, or the one of an edit sent from the composer.
              roomId, messageId, proposal: chosenId !== proposal.templateId ? { ...proposal, templateId: chosenId, def: chosenDef } : proposal, bindings, bindingChanges,
            } }))}>
            {t('flow.editTemplate')}
          </button>
          <button type="button" disabled={disabled || starting} onClick={() => act(() => api.dismissWorkflowProposal(roomId, messageId))}>{t('flow.dismissProposal')}</button>
        </div>
      )}
    </section>
  );
}

function attemptLabel(attempt: WorkflowAttempt | undefined, kind: WorkflowStepDef['kind'], done: boolean) {
  if (!attempt) return done ? 'flow.skipped' : 'flow.pending';
  if (attempt.state === 'completed' && kind === 'task') return 'flow.executed';
  return `flow.${attempt.state}` as const;
}

const briefFields = ['scope', 'design', 'verify', 'intent', 'gaps'] as const;

function WorkflowSuggestions({ attempt, mayAdopt, disabled, adopt }: {
  attempt: WorkflowAttempt;
  mayAdopt: boolean;
  disabled: boolean;
  adopt: (indexes: number[], onSuccess: () => void) => void;
}) {
  const t = useT();
  const [selected, setSelected] = useState<number[]>([]);
  const suggestions = attempt.reported?.suggestions ?? [];
  const adopted = new Set(attempt.adopted);
  const pending = selected.filter((index) => index < suggestions.length && !adopted.has(index));

  return (
    <div className="workflow-suggestions">
      <p>{t('flow.suggestions')}</p>
      <ul>
        {suggestions.map((suggestion, index) => (
          <li key={index}>
            {mayAdopt && !adopted.has(index) ? (
              <label className="workflow-check">
                <input
                  type="checkbox"
                  checked={pending.includes(index)}
                  disabled={disabled}
                  onChange={(e) => setSelected(e.target.checked ? [...pending, index] : pending.filter((item) => item !== index))}
                />
                <span>{suggestion}</span>
              </label>
            ) : <span>{suggestion}</span>}
            {adopted.has(index) && <span className="muted">{t('flow.adopted')}</span>}
          </li>
        ))}
      </ul>
      {mayAdopt && suggestions.some((_, index) => !adopted.has(index)) && (
        <button type="button" disabled={disabled || pending.length === 0} onClick={() => adopt(pending, () => setSelected([]))}>
          {t('flow.adopt')}
        </button>
      )}
    </div>
  );
}

type DisputeRuling = Pick<WorkflowActionRequest, 'fix' | 'instructions'>;
type DisputeChoice = 'fix' | 'skip' | 'custom';

function WorkflowDisputes({ items, ruling, rulingInstructions, disabled, onSubmit }: {
  items: WorkflowDispute[];
  ruling?: number[];
  rulingInstructions?: WorkflowAttempt['rulingInstructions'];
  disabled?: boolean;
  onSubmit?: (ruling: DisputeRuling) => void;
}) {
  const t = useT();
  const group = useId();
  const [choices, setChoices] = useState<Partial<Record<number, DisputeChoice>>>({});
  const [texts, setTexts] = useState<Partial<Record<number, string>>>({});
  const ready = items.length > 0 && items.every(({ item }) => choices[item] && (choices[item] !== 'custom' || texts[item]?.trim()));
  const submit = () => {
    const fix = items.filter(({ item }) => choices[item] === 'fix').map(({ item }) => item);
    const instructions = items.filter(({ item }) => choices[item] === 'custom').map(({ item }) => ({ item, text: texts[item]!.trim() }));
    onSubmit?.({ fix, ...(instructions.length && { instructions }) });
  };

  return (
    <div className="workflow-disputes">
      {items.map(({ item, text, stance, fixer, reviewer, instruction }) => (
        <fieldset key={item} disabled={disabled}>
          <legend>{item}. {text}</legend>
          <dl className="workflow-dispute-reasons">
            <div>
              <dt>{t('flow.dispute.fixer')} · {t(`flow.stance.${stance}`)}</dt>
              <dd>{fixer}</dd>
            </div>
            <div>
              <dt>{t('flow.dispute.reviewer')}</dt>
              <dd>{reviewer}</dd>
            </div>
            {instruction && <div>
              <dt>{t('flow.dispute.previousInstruction')}</dt>
              <dd>{instruction}</dd>
            </div>}
          </dl>
          {onSubmit && (
            <>
              <div className="workflow-dispute-options">
                {(['fix', 'skip', 'custom'] as const).map((choice) => (
                  <label key={choice}>
                    <input type="radio" name={`${group}-${item}`} checked={choices[item] === choice} onChange={() => setChoices((prev) => ({ ...prev, [item]: choice }))} />
                    {t(`flow.dispute.${choice}`)}
                  </label>
                ))}
              </div>
              {choices[item] === 'custom' && <label className="workflow-dispute-instruction">
                {t('flow.dispute.instruction')}
                <textarea rows={3} required maxLength={WORKFLOW_RULING_TEXT_MAX} value={texts[item] ?? ''}
                  onChange={(e) => { const value = e.target.value; setTexts((prev) => ({ ...prev, [item]: value })); }} />
              </label>}
            </>
          )}
          {ruling !== undefined && <p className="workflow-note">
            {t('flow.decidedByUser')} · {t(rulingInstructions?.[item] ? 'flow.dispute.custom' : ruling.includes(item) ? 'flow.dispute.fix' : 'flow.dispute.skip')}
            {rulingInstructions?.[item] && `\n${rulingInstructions[item]}`}
          </p>}
        </fieldset>
      ))}
      {onSubmit && (
        <button type="button" disabled={disabled || !ready} onClick={submit}>
          {t('flow.dispute.submit')}
        </button>
      )}
    </div>
  );
}

function WorkflowWaitTime({ until, paused }: { until: string; paused: boolean }) {
  const { t, locale } = usePrefs();
  const deadline = Date.parse(until);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const current = Date.now();
    setNow(current);
    if (!Number.isFinite(deadline) || deadline <= current) return;
    const timer = setInterval(() => {
      const time = Date.now();
      setNow(time);
      if (time >= deadline) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [deadline]);
  if (!Number.isFinite(deadline)) return null;
  const seconds = Math.max(0, Math.ceil((deadline - now) / 1000));
  const pad = (n: number) => String(n).padStart(2, '0');
  const minutes = Math.floor(seconds / 60);
  const remaining = `${minutes >= 60 ? `${Math.floor(minutes / 60)}:` : ''}${pad(minutes % 60)}:${pad(seconds % 60)}`;
  return (
    <span className="muted">
      <time dateTime={until} title={fullTime(until, locale)}>
        {seconds ? t(paused ? 'flow.waitPausedScheduled' : 'flow.waitScheduled', { remaining }) : t(paused ? 'flow.waitPausedElapsed' : 'flow.waitElapsed')}
      </time>
    </span>
  );
}

function WorkflowHoldControls({ hold, attempt, step, showStep, paused, disabled, perform, onMoreTurns, blocker, onRebind, reviewReply }: {
  hold: NonNullable<WorkflowCursor['hold']>;
  attempt: WorkflowAttempt | undefined;
  step: WorkflowStepDef | undefined;
  showStep: boolean;
  paused: boolean;
  disabled: boolean;
  perform: (request: WorkflowActionRequest) => void;
  onMoreTurns: (attemptId: string) => void;
  blocker?: string;
  onRebind?: () => void;
  reviewReply?: string;
}) {
  const t = useT();
  const target = { attemptId: hold.attemptId, reason: hold.reason };
  const timed = hold.reason === 'wait' && attempt?.waitUntil;
  const approve = hold.reason === 'approval' || hold.reason === 'roundLimit' || hold.reason === 'turnLimit' || hold.reason === 'member' || hold.reason === 'wait';
  const resolve = hold.reason === 'noVerdict' || hold.reason === 'blocked' || hold.reason === 'outcome' || hold.reason === 'needsFix';
  const remainingFindings = hold.reason === 'needsFix' ? (attempt?.reported ?? attempt?.verdict)?.findings : undefined;
  const nextAction = hold.reason === 'wait' ? (attempt?.waitUntil ? 'flow.waitContinueEarly' : 'flow.waitContinue') : hold.reason === 'approval' ? 'flow.approve' : hold.reason === 'member' ? 'flow.retry' : 'flow.allowNext';
  const reason = hold.reason === 'blocked' ? (attempt?.reported ?? attempt?.verdict)?.summary : null;

  return (
    <div className="workflow-step-hold">
      {showStep && step && <strong>{step.name}</strong>}
      {!timed && <p role="status" className="workflow-note">
        {hold.reason === 'blocked' && blocker ? t('flow.blockedBy', { who: blocker }) :
          hold.reason === 'noVerdict' && reviewReply ? t('flow.reviewReplyMissing') : t(`flow.hold.${hold.reason}`)}
        {reason && ` · ${reason}`}
      </p>}
      {hold.reason === 'noVerdict' && reviewReply && <blockquote className="workflow-review-reply" aria-label={t('flow.reviewReply')}>
        {reviewReply.length > 1100 ? `…${reviewReply.slice(-1100)}` : reviewReply}
      </blockquote>}
      {!!remainingFindings?.length && <ul>{remainingFindings.map((finding, i) => <li key={i}>{finding}</li>)}</ul>}
      {hold.reason === 'wait' && (attempt?.note ?? step?.prompt) && <p className="workflow-note">{attempt?.note ?? step?.prompt}</p>}
      {hold.reason === 'dispute' && !!attempt?.disputes?.length && (
        <WorkflowDisputes items={attempt.disputes} disabled={disabled} onSubmit={(ruling) => perform({ action: 'accept', ...target, ...ruling })} />
      )}
      {approve && (
        <div className="workflow-actions">
          {hold.reason === 'turnLimit' ? (
            <button type="button" disabled={disabled} onClick={() => onMoreTurns(hold.attemptId)}>{t('flow.allowMoreTurns')}</button>
          ) : <button type="button" disabled={disabled || (paused && hold.reason === 'wait')} onClick={() => perform({ action: 'approve', ...target })}>{t(nextAction)}</button>}
          {(hold.reason === 'roundLimit' || hold.reason === 'turnLimit') && (
            <button type="button" disabled={disabled} onClick={() => perform({ action: 'approve', ...target, unlimited: true })}>{t('flow.noLimitThisRun')}</button>
          )}
        </div>
      )}
      {resolve && attempt && (
        <div className="workflow-actions">
          <button type="button" disabled={disabled} onClick={() => perform({ action: 'retry', ...target })}>{t('flow.retry')}</button>
          {onRebind && <button type="button" disabled={disabled} onClick={onRebind}>{t('flow.changeReviewer')}</button>}
          {step?.kind === 'review' ? (
            <>
              <button type="button" disabled={disabled} onClick={() => perform({ action: 'accept', ...target, verdict: 'pass' })}>{t('flow.pass')}</button>
              <button type="button" disabled={disabled} onClick={() => perform({ action: 'accept', ...target, verdict: 'needs_fix' })}>
                {t(hold.reason === 'needsFix' ? 'flow.endNeedsFix' : 'flow.needsFix')}
              </button>
            </>
          ) : <button type="button" disabled={disabled} onClick={() => perform({ action: 'accept', ...target })}>{t('flow.accept')}</button>}
        </div>
      )}
    </div>
  );
}

function WorkflowRebindDialog({ roomId, role, reviews, current, otherReviewers, members, busy, offline, onClose, onSave }: {
  roomId: string;
  role: WorkflowRoleDef;
  reviews: WorkflowStepDef[];
  current: string;
  otherReviewers: ReadonlySet<string>;
  members: AgentWithStatus[];
  busy: boolean;
  offline?: boolean;
  onClose: () => void;
  onSave: (memberId: string, onError: (error: unknown) => void) => void;
}) {
  const t = useT();
  const [choice, setChoice] = useState('');
  const [catalog, setCatalog] = useState<WorkflowTemplateList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const requiresBlind = reviews.some((step) => step.blind);
  const requiresReadOnly = reviews.some((step) => step.readOnly === 'required');
  const needsCatalog = requiresBlind || requiresReadOnly;
  useEffect(() => {
    if (!needsCatalog || offline) return;
    let active = true;
    setLoadError(null);
    void api.workflowTemplates(roomId).then(
      (data) => { if (active) setCatalog(data); },
      (error: unknown) => { if (active) setLoadError(errorText(error)); },
    );
    return () => { active = false; };
  }, [roomId, needsCatalog, offline, reload]);

  const options = members.filter((member) => member.id !== current && !member.deletedAt).map((member) => {
    const reasons = [];
    if (member.status === 'offline') reasons.push(t('flow.memberMissing'));
    if (otherReviewers.has(member.id)) reasons.push(t('flow.otherReviewer'));
    if (catalog && requiresReadOnly && !catalog.readOnlyAgentIds.includes(member.id)) reasons.push(t('flow.readOnlyUnavailable'));
    if (catalog && requiresBlind && !catalog.blindAgentIds.includes(member.id)) reasons.push(t('flow.blindUnavailable'));
    return { member, reasons };
  });
  const picking = !busy && !offline && (!needsCatalog || !!catalog) && !loadError;
  const selected = options.find(({ member }) => member.id === choice);
  const canSave = picking && !!selected && selected.reasons.length === 0;

  return (
    <Dialog title={t('flow.rebindTitle', { role: role.name })} onClose={onClose} busy={busy} actions={(
      <>
        <button type="button" disabled={busy} onClick={onClose}>{t('common.cancel')}</button>
        <button type="button" className="primary" disabled={!canSave} onClick={() => {
          setSaveError(null);
          onSave(choice, (error) => setSaveError(errorText(error)));
        }}>{t('flow.rebindSave')}</button>
      </>
    )}>
      <p>{t('flow.rebindHint')}</p>
      <label className="workflow-dialog-field">
        {t('flow.rebindMember')}
        <select value={choice} disabled={!picking || options.length === 0} onChange={(e) => { setChoice(e.target.value); setSaveError(null); }}>
          <option value="">{t('flow.selectMember')}</option>
          {options.map(({ member, reasons }) => (
            <option key={member.id} value={member.id} disabled={reasons.length > 0}>
              @{member.handle}{reasons.length ? ` · ${reasons.join(' · ')}` : ''}
            </option>
          ))}
        </select>
      </label>
      {options.length === 0 && <p role="status">{t('flow.rebindNone')}</p>}
      {needsCatalog && !catalog && !loadError && !offline && <p role="status">{t('common.loading')}</p>}
      {loadError && <p role="alert">{loadError} <button type="button" className="link-btn" onClick={() => setReload((n) => n + 1)}>{t('common.retry')}</button></p>}
      {saveError && <p role="alert">{saveError}</p>}
    </Dialog>
  );
}

function WorkflowMoreTurnsDialog({ busy, offline, onClose, onSave }: {
  busy: boolean;
  offline?: boolean;
  onClose: () => void;
  onSave: (turns: number, onError: (error: unknown) => void) => void;
}) {
  const t = useT();
  const inputId = useId();
  const [text, setText] = useState('1');
  const [error, setError] = useState<string | null>(null);
  const turns = Number(text);
  const canSave = Number.isSafeInteger(turns) && turns >= 1 && turns <= 50 && !busy && !offline;
  const save = () => {
    if (!canSave) return;
    setError(null);
    onSave(turns, (err) => setError(errorText(err)));
  };
  return (
    <Dialog title={t('flow.allowMoreTurns')} busy={busy} onClose={onClose} actions={(
      <>
        <button type="button" onClick={onClose} disabled={busy}>{t('common.cancel')}</button>
        <button type="button" className="primary" disabled={!canSave} onClick={save}>{t('flow.moreTurnsSave')}</button>
      </>
    )}>
      <label className="workflow-dialog-field" htmlFor={inputId}>
        {t('flow.moreTurnsCount')}
        <input id={inputId} type="number" inputMode="numeric" min={1} max={50} step={1} value={text} disabled={busy || offline}
          onChange={(e) => { setText(e.target.value); setError(null); }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) save(); }} />
      </label>
      <p>{t('flow.moreTurnsHint')}</p>
      {error && <p role="alert">{error}</p>}
    </Dialog>
  );
}

export interface WorkflowActivity {
  deliveries: ReadonlyMap<string, DeliveryInfo[]>;
  pendingApprovals: ReadonlySet<string>;
  reviewReplies?: ReadonlyMap<string, string>;
}

export function WorkflowRunCard({
  run, agents, members = [], offline, onError, activity,
}: {
  run: WorkflowRun;
  agents: Record<string, AgentWithStatus>;
  members?: AgentWithStatus[];
  offline?: boolean;
  onError?: (err: unknown) => void;
  activity?: WorkflowActivity;
}) {
  const { t, locale } = usePrefs();
  const [working, setWorking] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [rebind, setRebind] = useState<{ role: string; bindingsRevision: number } | null>(null);
  const [moreTurns, setMoreTurns] = useState<{ attemptId: string; expectedTurnsAllowed: number } | null>(null);
  const applied = new Map(run.attempts.map((attempt) => [attempt.stepKey, attempt]));
  const done = run.state === 'finished' || run.state === 'cancelled';
  const allSteps = workflowSteps(run.def);
  const steps = new Map(allSteps.map((step) => [step.key, step]));
  const mainSteps = new Set(run.def.steps.map((step) => step.key));
  // Cards already in the database may have been written by a server that did not send cursors yet.
  const cursors = run.cursors?.length ? run.cursors : !done && run.stepKey ? [{
    branch: null, stepKey: run.stepKey, attemptId: run.hold?.attemptId ?? '', round: run.round,
    hold: run.hold?.attemptId ? { reason: run.hold.reason, attemptId: run.hold.attemptId } : null,
  }] : [];
  const holds = cursors.flatMap((cursor) => cursor.hold ? [{ cursor, hold: cursor.hold }] : []);
  const holdByStep = new Map(holds.map(({ cursor, hold }) => [cursor.stepKey, hold]));
  const active = new Set(cursors.map((cursor) => cursor.stepKey));
  const approvals = run.attempts.some(({ state, messageId }) => state === 'running' && messageId && activity?.pendingApprovals.has(messageId));
  const perform = (request: WorkflowActionRequest, onSuccess?: () => void, onFailure = onError) => {
    setWorking(true);
    void api.workflowAction(run.id, request).then(() => onSuccess?.(), (error: unknown) => onFailure?.(error)).finally(() => setWorking(false));
  };
  const disabled = !!offline || working;
  const briefAttempts = run.attempts.filter(({ state, brief }) => state === 'completed' && brief &&
    (briefFields.some((field) => brief[field]) || brief.responses?.length));
  const hasTimer = holds.some(({ hold }) => hold.reason === 'wait' && run.attempts.some((attempt) => attempt.id === hold.attemptId && attempt.waitUntil));
  const stalled = holds.length > 0 && holds.length === cursors.length && !hasTimer;
  const routedByJoin = new Set(run.def.steps.filter((step) => workflowHasParallelVerdict(step) && step.next)
    .flatMap((step) => (step.branches ?? []).flatMap((branch) => branch.steps.map((memberStep) => memberStep.key))));
  const needsFix = run.state === 'finished' && [...applied.values()].some((attempt) => {
    const step = steps.get(attempt.stepKey);
    if (step?.kind !== 'review' || step.onNeedsFix || routedByJoin.has(step.key)) return false;
    if (attempt.disputes?.length) {
      const findings = attempt.reported?.findings ?? attempt.verdict?.findings;
      return !!attempt.ruling?.length || (attempt.verdict?.verdict === 'needs_fix' && !!findings?.length);
    }
    return attempt.verdict?.verdict === 'needs_fix';
  });
  const label = run.state === 'finished' ? (needsFix ? 'flow.verdict.needs_fix' : 'flow.completed') :
    run.state !== 'running' ? `flow.${run.state}` as const : approvals || holds.some(({ hold }) => hold.reason === 'approval') ? 'flow.awaitingApproval' :
      holds.some(({ hold }) => hold.reason === 'blocked') ? 'flow.verdict.blocked' :
        holds.some(({ hold }) => hold.reason === 'noVerdict') ? 'flow.verdictNeeded' :
        holds.some(({ hold }) => hold.reason === 'wait') ? 'flow.awaitingConfirmation' : stalled ? 'flow.paused' : 'flow.running';
  const role = run.def.roles.find(({ key }) => key === rebind?.role);
  const allowance = run.turnsAllowed ?? run.def.maxTurns;
  const hasMoreTurnsTarget = moreTurns?.expectedTurnsAllowed === allowance &&
    holds.some(({ hold }) => hold.reason === 'turnLimit' && hold.attemptId === moreTurns.attemptId);
  const stepRow = (step: WorkflowStepDef) => {
    const attempt = applied.get(step.key);
    const agent = agents[attempt?.agentId || run.bindings[step.role] || ''];
    const hold = holdByStep.get(step.key);
    const pendingApproval = !!(attempt?.messageId && activity?.pendingApprovals.has(attempt.messageId));
    const deliveries = attempt?.messageId && activity?.deliveries.get(attempt.messageId);
    const awaitingDispatch = deliveries && deliveries.some(({ agentId, state }) => agentId === attempt?.agentId && (state === 'queued' || state === 'held'));
    const stepLabel = hold?.reason === 'blocked' ? 'flow.verdict.blocked' : hold?.reason === 'approval' || pendingApproval ? 'flow.awaitingApproval' :
      hold?.reason === 'noVerdict' ? 'flow.verdictNeeded' :
      hold?.reason === 'wait' ? 'flow.awaitingConfirmation' : attempt?.state === 'running' && awaitingDispatch ? 'flow.pending' :
        attempt?.state === 'running' && run.state === 'paused' ? 'flow.finishingAfterPause' : attemptLabel(attempt, step.kind, done);
    const branchActive = step.branches?.some((branch) => branch.steps.some((child) => active.has(child.key)));
    return (
      <li key={step.key} data-active={!done && (active.has(step.key) || branchActive)}>
        {step.name} {agent && `@${agent.handle}`}
        {step.kind !== 'parallel' && (hold?.reason === 'wait' && attempt?.waitUntil ?
          <WorkflowWaitTime until={attempt.waitUntil} paused={run.state === 'paused'} /> : <span className="muted">{t(stepLabel)}</span>)}
        {step.branches?.map((branch) => (
          <div className="workflow-branch-progress" key={branch.key}>
            <strong>{branch.name}</strong>
            <ol>{branch.steps.map(stepRow)}</ol>
          </div>
        ))}
      </li>
    );
  };

  return (
    <section className="workflow-card" tabIndex={-1} aria-label={t('flow.title')}>
      <header>
        <Icon name="list" size={14} />
        <strong>{run.def.name}</strong>
        <span className="badge">{t(label)}</span>
      </header>
      {!done && holds.map(({ cursor, hold }) => {
        const attempt = run.attempts.find(({ id }) => id === hold.attemptId);
        const step = steps.get(cursor.stepKey);
        const blocker = agents[attempt?.agentId ?? ''];
        return <WorkflowHoldControls key={`${hold.attemptId}:${hold.reason}`} hold={hold} attempt={attempt} step={step}
          blocker={blocker?.displayName} showStep={cursor.branch !== null} paused={run.state === 'paused'} disabled={disabled} perform={perform}
          reviewReply={attempt?.messageId ? activity?.reviewReplies?.get(`${attempt.messageId}:${attempt.agentId}`) : undefined}
          onRebind={hold.reason === 'blocked' && step?.role ? () => setRebind({ role: step.role, bindingsRevision: run.bindingsRevision ?? 0 }) : undefined}
          onMoreTurns={(attemptId) => setMoreTurns({ attemptId, expectedTurnsAllowed: allowance })} />;
      })}
      <p className="muted">
        {allSteps.some(({ kind }) => kind === 'review') ? t('flow.progress', { used: run.turnsUsed, limit: run.noTurnLimit ? '∞' : allowance, round: run.round, roundLimit: run.noRoundLimit ? '∞' : run.def.maxRounds }) :
          t('flow.turnProgress', { used: run.turnsUsed, limit: run.noTurnLimit ? '∞' : allowance })}
        {' · '}{t('flow.cost', { value: run.costUsd === null ? '—' : formatUsd(run.costUsd, locale) })}
      </p>
      {!done && run.def.roles.length > 0 && (
        <div className="workflow-role-bindings" role="group" aria-label={t('flow.roles')}>
          {run.def.roles.map((item) => {
            const agent = agents[run.bindings[item.key] ?? ''];
            return (
              <button key={item.key} type="button" disabled={disabled} aria-label={t('flow.rebindTitle', { role: item.name })}
                className="chip-btn" onClick={() => setRebind({ role: item.key, bindingsRevision: run.bindingsRevision ?? 0 })}>
                {item.name} · {agent ? `@${agent.handle}` : t('flow.memberMissing')}
              </button>
            );
          })}
        </div>
      )}
      <ol>{run.def.steps.map(stepRow)}</ol>
      {run.attempts.map((attempt) => !!attempt.disputes?.length && !holds.some(({ hold }) => hold.reason === 'dispute' && hold.attemptId === attempt.id) && (
        <details key={attempt.id}>
          <summary>{t('flow.dispute.title')} · {t(attempt.round ? 'flow.attempt' : 'flow.initialAttempt', { round: attempt.round, attempt: attempt.n })}</summary>
          <WorkflowDisputes items={attempt.disputes} ruling={attempt.ruling} rulingInstructions={attempt.rulingInstructions} />
        </details>
      ))}
      {briefAttempts.length > 0 && (
        <details>
          <summary>{t('flow.brief')}</summary>
          <ul>
            {briefAttempts.map((attempt) => {
              const brief = attempt.brief;
              if (!brief) return null;
              const fields = briefFields.filter((field) => brief[field]);
              const stepName = steps.get(attempt.stepKey)?.name ?? attempt.stepKey;
              return (
                <li key={attempt.id}>
                  <strong>{stepName}</strong>
                  <span className="muted">{t(attempt.round ? 'flow.attempt' : 'flow.initialAttempt', { round: attempt.round, attempt: attempt.n })}</span>
                  <dl className="workflow-brief">
                    {fields.map((field) => (
                      <div key={field}>
                        <dt>{t(`flow.brief.${field}`)}</dt>
                        <dd>{brief[field]}</dd>
                      </div>
                    ))}
                  </dl>
                  {!!brief.responses?.length && (
                    <>
                      <p>{t('flow.brief.responses')}</p>
                      <ol className="workflow-brief-responses">
                        {brief.responses.map(({ item, stance, note }) => (
                          <li key={item} value={item}>
                            <strong>{t(`flow.stance.${stance}`)}</strong>{note && ` · ${note}`}
                          </li>
                        ))}
                      </ol>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        </details>
      )}
      {run.attempts.some((attempt) => attempt.verdict || attempt.reported) && (
        <details>
          <summary>{t('flow.result')}</summary>
          <ul>
            {run.attempts.map((attempt) => {
              const userDecision = attempt.verdictBy === 'user' ? attempt.verdict : null;
              const reviewerConclusion = attempt.reported ?? (userDecision ? null : attempt.verdict);
              if (!reviewerConclusion && !userDecision) return null;
              const stepName = steps.get(attempt.stepKey)?.name ?? attempt.stepKey;
              const details = reviewerConclusion ?? userDecision;
              const unresolved = attempt.state === 'interrupted' || attempt.state === 'failed' || attempt.state === 'unknown';
              const recordedObjections = unresolved && !attempt.disputes?.length ? reviewerConclusion?.upheld : undefined;
              return (
                <li key={attempt.id}>
                  <strong>{stepName}</strong>
                  <span className="muted">{t(attempt.round ? 'flow.attempt' : 'flow.initialAttempt', { round: attempt.round, attempt: attempt.n })}</span>
                  {reviewerConclusion && <p>{t('flow.decidedByAgent')} · {t(`flow.verdict.${reviewerConclusion.verdict}`)}</p>}
                  {details?.summary && <p>{details.summary}</p>}
                  {details && details.findings.length > 0 && <ul>{details.findings.map((finding, i) => <li key={i}>{finding}</li>)}</ul>}
                  {!!recordedObjections?.length && (
                    <>
                      <p>{t('flow.dispute.unfinished')}</p>
                      <ol className="workflow-brief-responses">
                        {recordedObjections.map(({ item, reason }) => <li key={item} value={item}>{reason}</li>)}
                      </ol>
                    </>
                  )}
                  {userDecision && <p>{t('flow.decidedByUser')} · {t(`flow.verdict.${userDecision.verdict}`)}</p>}
                  {!!attempt.reported?.suggestions?.length && (
                    <WorkflowSuggestions
                      key={`${attempt.id}:${run.state}`}
                      attempt={attempt}
                      mayAdopt={run.state === 'finished' && mainSteps.has(attempt.stepKey) && !!steps.get(attempt.stepKey)?.onNeedsFix}
                      disabled={disabled}
                      adopt={(suggestions, onSuccess) => perform({ action: 'adopt', attemptId: attempt.id, suggestions }, onSuccess)}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        </details>
      )}
      {!done && (
        <div className="workflow-actions">
          {run.state === 'running' && !stalled && <button type="button" disabled={disabled} onClick={() => perform({ action: 'pause' })}>{t('sched.pause')}</button>}
          {run.state === 'paused' && <button type="button" disabled={disabled} onClick={() => perform({ action: 'resume' })}>{t('sched.resume')}</button>}
          <button type="button" disabled={disabled} onClick={() => setConfirmCancel(true)}>{t('flow.cancel')}</button>
        </div>
      )}
      {!done && confirmCancel && (
        <Dialog
          alert
          title={t('flow.cancelConfirm')}
          onClose={() => setConfirmCancel(false)}
          actions={(
            <>
              <button type="button" onClick={() => setConfirmCancel(false)} autoFocus>{t('common.cancel')}</button>
              <button type="button" className="danger" disabled={disabled} onClick={() => { setConfirmCancel(false); perform({ action: 'cancel' }); }}>
                {t('flow.cancel')}
              </button>
            </>
          )}
        >
          <p>{t('flow.cancelHint')}</p>
        </Dialog>
      )}
      {!done && role && rebind && (
        <WorkflowRebindDialog key={role.key} roomId={run.roomId} role={role} reviews={workflowRoleReviews(allSteps, role.key)}
          otherReviewers={workflowReviewerExclusions(run.def, role.key, run.bindings, run)}
          current={run.bindings[role.key] ?? ''} members={members} offline={offline} busy={working} onClose={() => setRebind(null)}
          onSave={(agentId, onFailure) => perform({ action: 'rebind', ...rebind, agentId }, () => setRebind(null), onFailure)} />
      )}
      {!done && moreTurns && hasMoreTurnsTarget && (
        <WorkflowMoreTurnsDialog key={moreTurns.attemptId} offline={offline} busy={working} onClose={() => setMoreTurns(null)}
          onSave={(turns, onFailure) => perform({ action: 'approve', reason: 'turnLimit', attemptId: moreTurns.attemptId,
            ...(turns > 1 ? { turns, expectedTurnsAllowed: moreTurns.expectedTurnsAllowed } : {}),
          }, () => setMoreTurns(null), onFailure)} />
      )}
    </section>
  );
}

export function WorkflowStepMessage({ meta, body, to }: { meta: WorkflowStepMeta; body: string; to?: AgentWithStatus }) {
  const t = useT();
  return (
    <details className="handoff-record">
      <summary>{t('flow.step')} · {meta.stepName}{to && ` → @${to.handle}`}{meta.readOnly && ` · ${t('flow.reviewReadOnly')}`}</summary>
      <pre>{[body, meta.package].filter(Boolean).join('\n\n')}</pre>
    </details>
  );
}
