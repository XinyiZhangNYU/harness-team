import { useEffect, useRef, useState, type DragEvent } from 'react';
import { WORKFLOW_LIMITS, type WorkflowBranchDef, type WorkflowDef, type WorkflowStepDef, type WorkflowStepKind, type WorkflowTemplate, type Room } from '../../../shared/protocol.ts';
import { api } from '../api.ts';
import { usePrefs, useT } from '../i18n.tsx';
import { Dialog, errorText } from './Dialog.tsx';
import { Icon, type IconName } from './Icon.tsx';
import { WorkflowPromptField, WorkflowReviewOptions, WorkflowStepOptions } from './WorkflowEditor.tsx';
import {
  canAddWorkflowStep, insertWorkflowStep, moveWorkflowStep, newWorkflowStep, patchWorkflowStep, rekeyWorkflowStep, removeWorkflowStep,
  workflowErrorStep, workflowForward, workflowHasParallelVerdict, workflowJoinedSources, workflowPlace, workflowProblems, workflowRoleKey, workflowRouteFields, workflowStepKey, workflowSteps,
  workflowVariablePattern, withWorkflowLine, type WorkflowPlace, type WorkflowProblem,
} from '../workflow-template.ts';

const KIND_ICON: Record<WorkflowStepKind, IconName> = { task: 'terminal', review: 'search', wait: 'clock', parallel: 'branch' };
const KINDS: WorkflowStepKind[] = ['task', 'review', 'wait', 'parallel'];
const KEEP_NEXT = ':next';
/** Roles are told apart by a colour next to their name (WORKFLOW_LIMITS.roles of them). */
const ROLE_COLORS = 8;
type RouteEdit = { place: WorkflowPlace; after: WorkflowStepDef[]; key: string; routes: string[]; removed: boolean };

/**
 * The template editor, over the whole window (DETAILED_DESIGN §17): the flow as an outline, one line per step, and the
 * one step picked in it to edit. A narrow
 * window shows one of the two at a time.
 */
export function WorkflowEditorPage({ template, initial, rooms: initialRooms = null, onClose, onSaved }: {
  /** The saved or built-in template being edited (absent: a new one, a copy or an imported file). */
  template?: WorkflowTemplate;
  initial: WorkflowDef;
  /** The chats it is offered in (null: every chat). */
  rooms?: string[] | null;
  onClose: () => void;
  onSaved: (template: WorkflowTemplate) => void;
}) {
  const t = useT();
  const [def, setDef] = useState(initial);
  const [scope, setScope] = useState<string[] | null>(initialRooms);
  const [chats, setChats] = useState<Room[]>([]);
  useEffect(() => {
    let active = true;
    void api.rooms().then((list) => { if (active) setChats(list); }, () => {});
    return () => { active = false; };
  }, []);
  const [selected, setSelected] = useState<string | null>(initial.steps[0]?.key ?? null);
  const [pane, setPane] = useState<'outline' | 'detail'>('outline');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [valid, setValid] = useState(false);
  /** Problems are marked in the outline once the user asked for a check (not while a new step is still empty). */
  const [checked, setChecked] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [naming, setNaming] = useState<string | null>(null);
  const [drag, setDrag] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ key: string; after: boolean } | null>(null);
  const [routeEdit, setRouteEdit] = useState<RouteEdit | null>(null);
  const [outsideBranch, setOutsideBranch] = useState(false);
  const first = useRef(JSON.stringify([initial, initialRooms]));
  const firstDef = useRef(JSON.stringify(initial));
  const { lang } = usePrefs();
  // A step made here is keyed by its name once it has one: its fields stay mounted while that key changes.
  const fresh = useRef(new Map<string, string>());
  const view = (key: string) => fresh.current.get(key) ?? key;

  const steps = workflowSteps(def);
  const problems = checked ? workflowProblems(def) : [];
  const flagged = new Set(problems.flatMap((p) => ('step' in p ? [p.step] : [])));
  const flaggedRoles = new Set(problems.flatMap((p) => ('role' in p ? [p.role] : [])));
  const usedRoles = new Set(steps.map(({ role }) => role));
  const roleIndex = new Map(def.roles.map(({ key }, index) => [key, index]));
  const current = selected ? steps.find(({ key }) => key === selected) : undefined;
  const place = current ? workflowPlace(def, current.key) : null;
  const addPlace = place?.parallel && outsideBranch ? workflowPlace(def, place.parallel) : place;

  const change = (next: WorkflowDef) => {
    setDef(next);
    setError(null);
    setValid(false);
  };
  const open = (key: string) => {
    setSelected(key);
    setPane('detail');
    setOutsideBranch(false);
  };
  const takenKeys = (except?: string) => new Set([
    ...steps.map(({ key }) => key).filter((key) => key !== except),
    ...def.steps.flatMap((step) => (step.branches ?? []).map(({ key }) => key)),
  ]);

  const problemText = (p: WorkflowProblem): string => {
    const stepName = 'step' in p ? steps.find(({ key }) => key === p.step)?.name ?? '' : '';
    const roleName = 'role' in p ? def.roles.find(({ key }) => key === p.role)?.name ?? '' : '';
    const source = p.code === 'missingVariable' ? routeEdit?.place.line.flatMap((step) =>
      [step, ...(step.branches ?? []).flatMap((branch) => branch.steps)]).find(({ key }) => key === p.source)?.name : undefined;
    return t(`flow.problem.${p.code}`, { step: stepName, role: roleName, source: source ?? t('flow.missingSource') });
  };

  const applyProblemFix = (p: WorkflowProblem) => {
    if (p.code === 'unreachable' && p.connectFrom) {
      change(patchWorkflowStep(def, p.connectFrom, { next: p.step }));
    } else if (p.code === 'missingVariable' || p.code === 'invalidVariable') {
      const step = steps.find(({ key }) => key === p.step)!;
      change(patchWorkflowStep(def, step.key, { prompt: step.prompt.replace(workflowVariablePattern, (text, reference: string) => reference === p.reference ? '' : text) }));
    }
  };

  const save = async (store: boolean) => {
    if (busy) return;
    setChecked(true);
    setValid(false);
    const found = workflowProblems(def)[0];
    if (found) {
      setError(null);
      if ('step' in found) open(found.step);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const scopeChanged = JSON.stringify(scope) !== JSON.stringify(initialRooms);
      // Only the chats changed: only they are saved (a built-in one is not turned into an edit in this language).
      if (store && template && JSON.stringify(def) === firstDef.current) {
        if (scopeChanged) onSaved((await api.setWorkflowTemplateRooms(template.id, lang, scope, template.roomsRevision ?? 0)).template);
        else onClose();
        return;
      }
      const { def: clean } = await api.checkWorkflowTemplate(def);
      if (!store) {
        setValid(true);
        return;
      }
      // The chats go along only when changed here (or for a new template), so a newer choice made elsewhere stays.
      const saved = await api.saveGlobalWorkflowTemplate({
        def: clean,
        ...(!template || scopeChanged ? { rooms: scope } : {}),
        ...(template && { id: template.id, revision: template.revision, ...(scopeChanged ? { roomsRevision: template.roomsRevision ?? 0 } : {}) }),
      });
      onSaved(saved.template);
    } catch (err) {
      const text = errorText(err).replace(/^invalid workflow:\s*/, '');
      const at = workflowErrorStep(def, text);
      const name = at && steps.find(({ key }) => key === at.key)?.name;
      setError(at && name ? `${name}: ${at.rest}` : text);
      if (at) open(at.key);
    } finally {
      setBusy(false);
    }
  };
  const close = () => {
    if (busy) return;
    if (JSON.stringify([def, scope]) === first.current) onClose();
    else setLeaving(true);
  };

  /** A new step takes the role its neighbours suggest: a task the one of the task above, a review the reviewers' one. */
  const roleFor = (kind: WorkflowStepKind, line: WorkflowStepDef[], index: number): string => {
    const above = (wanted: WorkflowStepKind) => line.slice(0, index).findLast((step) => step.kind === wanted)?.role;
    const fallback = def.roles[0]?.key ?? '';
    if (kind === 'task') return above('task') ?? fallback;
    if (kind !== 'review') return '';
    return above('review') ?? steps.find((step) => step.kind === 'review')?.role ?? def.roles.find(({ key }) => key !== above('task'))?.key ?? fallback;
  };

  /** New steps (and the branches of a parallel one) with keys nothing else has; their names can still rename them. */
  const maker = () => {
    const used = takenKeys();
    const step = (kind: WorkflowStepKind, role: string) => {
      const made = newWorkflowStep(kind, t(`flow.kind.${kind}`), role, used);
      used.add(made.key);
      fresh.current.set(made.key, `new:${crypto.randomUUID()}`);
      return made;
    };
    const branch = (n: number, role: string): WorkflowBranchDef => {
      const key = workflowStepKey(`branch-${n}`, 'parallel', used);
      used.add(key);
      return { key, name: t('flow.branchDefault', { n }), steps: [step('task', role)] };
    };
    return { step, branch };
  };

  /** After the step picked in the outline, on its line (nothing picked: at the end). */
  const add = (kind: WorkflowStepKind) => {
    const at = addPlace ?? { parallel: null, branch: null, index: def.steps.length - 1, line: def.steps };
    const make = maker();
    const step = make.step(kind, roleFor(kind, at.line, at.index + 1));
    if (kind === 'parallel') step.branches = [1, 2].map((n) => make.branch(n, roleFor('task', at.line, at.index + 1)));
    changeLine(at, insertWorkflowStep(at.line, at.index + 1, step), step.key);
    setNaming(view(step.key));
    open(step.key);
  };

  const addBranch = (step: WorkflowStepDef) => {
    const branches = step.branches ?? [];
    setRouteEdit(null);
    change(patchWorkflowStep(def, step.key, { branches: [...branches, maker().branch(branches.length + 1, def.roles[0]?.key ?? '')] }));
  };

  function changeLine(at: WorkflowPlace, line: WorkflowStepDef[], key: string, removed = false) {
    const name = (target: string) => (line.find((item) => item.key === target) ?? at.line.find((item) => item.key === target))?.name ?? target;
    const targetName = (edge: (typeof workflowRouteFields)[number], target: string | null | undefined) => target ?
      name(target) : t(edge === 'onNeedsFix' ? 'flow.endNeedsFix' : at.branch ? 'flow.endBranch' : 'flow.endWorkflow');
    const routes = line.flatMap((step) => {
      const before = at.line.find((item) => item.key === step.key);
      return !before ? [] : workflowRouteFields.flatMap((edge) => (before[edge] ?? null) === (step[edge] ?? null) ? [] : [t('flow.routeChange', {
        step: step.name, edge: t(`flow.edge.${edge}`), before: targetName(edge, before[edge]), after: targetName(edge, step[edge]),
      })]);
    });
    if (at.line[0] && line[0] && at.line[0].key !== line[0].key) {
      routes.unshift(t('flow.entryChanged', { before: at.line[0].name, after: line[0].name }));
    }
    change(withWorkflowLine(def, at, line));
    setRouteEdit(removed || routes.length ? { place: at, after: line, key, routes, removed } : null);
  }

  const undoRouteEdit = () => {
    if (!routeEdit) return;
    const { place: at, after } = routeEdit;
    const current = at.branch === null ? def.steps : def.steps.find(({ key }) => key === at.parallel)?.branches?.find(({ key }) => key === at.branch)?.steps;
    if (!current) return setRouteEdit(null);
    const restored = at.line.map((before) => {
      const now = current.find(({ key }) => key === before.key);
      const was = after.find(({ key }) => key === before.key);
      if (!now || !was) return before;
      const step = { ...now };
      for (const edge of workflowRouteFields) if (now[edge] === was[edge]) step[edge] = before[edge];
      return step;
    });
    change(withWorkflowLine(def, at, restored));
    setRouteEdit(null);
    const focus = restored.find(({ key }) => key === routeEdit.key) ?? restored[Math.max(0, at.index)];
    if (focus) open(focus.key);
    else { setSelected(null); setPane('outline'); }
  };

  const remove = (key: string) => {
    const at = workflowPlace(def, key);
    if (!at) return;
    const line = removeWorkflowStep(at.line, key);
    changeLine(at, line, key, true);
    setSelected(line[Math.min(at.index, line.length - 1)]?.key ?? at.parallel);
    if (!line.length && !at.parallel) setPane('outline');
  };

  const move = (key: string, to: number) => {
    const at = workflowPlace(def, key);
    if (!at || to === at.index || to < 0 || to >= at.line.length) return;
    const moved = moveWorkflowStep(at.line, at.index, to);
    if (moved === at.line) setError(t('flow.startMoveBlocked'));
    else changeLine(at, moved, key);
  };

  /** A step made here gets a key from its name once the name is settled (the field is left). */
  const settleName = (step: WorkflowStepDef, name: string) => {
    const id = fresh.current.get(step.key);
    if (!id || !name.trim()) return;
    const key = workflowStepKey(name, step.kind, takenKeys(step.key));
    if (key === step.key) return;
    fresh.current.delete(step.key);
    fresh.current.set(key, id);
    setDef(rekeyWorkflowStep(def, step.key, key));
    setRouteEdit((edit) => edit && ({ ...edit, key: edit.key === step.key ? key : edit.key,
      place: { ...edit.place, line: rekeyWorkflowStep({ ...def, steps: edit.place.line }, step.key, key).steps },
      after: rekeyWorkflowStep({ ...def, steps: edit.after }, step.key, key).steps,
    }));
    if (selected === step.key) setSelected(key);
  };

  const sameLine = (a: string, b: string) => {
    const x = workflowPlace(def, a);
    const y = workflowPlace(def, b);
    return !!x && !!y && x.parallel === y.parallel && x.branch === y.branch;
  };
  const dragOver = (e: DragEvent, key: string) => {
    if (!drag || drag === key || !sameLine(drag, key)) return;
    e.preventDefault();
    e.stopPropagation();
    const box = e.currentTarget.getBoundingClientRect();
    const after = e.clientY > box.top + box.height / 2;
    if (drop?.key !== key || drop.after !== after) setDrop({ key, after });
  };
  const dropOn = (e: DragEvent, key: string) => {
    if (!drag || !drop || drop.key !== key) return;
    e.preventDefault();
    e.stopPropagation();
    const from = workflowPlace(def, drag);
    const target = workflowPlace(def, key);
    if (from && target) {
      const slot = target.index + (drop.after ? 1 : 0);
      move(drag, slot > from.index ? slot - 1 : slot);
    }
    setDrag(null);
    setDrop(null);
  };

  const row = (step: WorkflowStepDef, line: WorkflowStepDef[], index: number, numbered: boolean) => {
    const named = (key: string | null) => (key === null ? t('flow.outline.end') : line.find((item) => item.key === key)?.name || key);
    const role = def.roles.find(({ key }) => key === step.role);
    return (
      <li
        key={view(step.key)}
        className="wfe-item"
        draggable={line.length > 1}
        data-drop={drop?.key === step.key ? (drop.after ? 'after' : 'before') : undefined}
        onDragStart={(e) => {
          e.stopPropagation();
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', step.name);
          setDrag(step.key);
        }}
        onDragOver={(e) => dragOver(e, step.key)}
        onDrop={(e) => dropOn(e, step.key)}
        onDragEnd={() => {
          setDrag(null);
          setDrop(null);
        }}
      >
        <button type="button" className="wfe-row" aria-current={selected === step.key ? 'true' : undefined} data-problem={flagged.has(step.key) || undefined} onClick={() => open(step.key)}>
          <span className="wfe-num">{numbered ? index + 1 : ''}</span>
          <Icon name={KIND_ICON[step.kind]} size={14} />
          <span className="wfe-row-main">
            <span className="wfe-row-name">{step.name || t(`flow.kind.${step.kind}`)}</span>
            {workflowHasParallelVerdict(step) ? <>
              <span className="wfe-tag">{t('flow.outline.allPass', { to: named(step.onPass ?? null) })}</span>
              <span className="wfe-tag">{t('flow.outline.anyFix', { to: named(step.next ?? null) })}</span>
            </> : <span className="wfe-tag">{t(step.kind === 'review' ? 'flow.outline.pass' : 'flow.outline.next', { to: named(workflowForward(step)) })}</span>}
            {step.kind === 'review' && <span className="wfe-tag">{t('flow.outline.fix', { to: named(step.onNeedsFix ?? null) })}</span>}
          </span>
          {role && (
            <span className="wfe-row-role">
              <i className="wfe-dot" data-color={(roleIndex.get(role.key) ?? 0) % ROLE_COLORS} />
              {role.name}
            </span>
          )}
        </button>
        {step.branches?.map((branch) => (
          <div key={branch.key} className="wfe-branch">
            <div className="wfe-branch-name">{branch.name}</div>
            <ol>{branch.steps.map((inner, n) => row(inner, branch.steps, n, false))}</ol>
          </div>
        ))}
      </li>
    );
  };

  return (
    <Dialog
      title={t(template ? 'flow.editor.edit' : 'flow.editor.new')}
      className="workflow-editor-page"
      busy={busy}
      onClose={close}
      actions={(
        <>
          <span className={`wfe-status${error ? ' error-text' : ''}`} role={error ? 'alert' : 'status'}>{error ?? (valid ? t('flow.editor.valid') : '')}</span>
          <button type="button" disabled={busy} onClick={close}>{t('common.cancel')}</button>
          <button type="button" disabled={busy} onClick={() => void save(false)}>{t('flow.editor.check')}</button>
          <button type="button" className="primary" disabled={busy} onClick={() => void save(true)}>{t('common.save')}</button>
        </>
      )}
    >
      <div className="wfe" data-pane={pane}>
        <div className="wfe-top">
          <div className="wfe-meta">
            <label className="wfe-name">
              {t('flow.templateName')}
              <input value={def.name} maxLength={80} disabled={busy} aria-invalid={checked && !def.name.trim() || undefined} onChange={(e) => change({ ...def, name: e.target.value })} />
            </label>
            {steps.some(({ kind }) => kind === 'review') && <label>
              {t('flow.maxRounds')}
              <input type="number" min={1} max={10} value={def.maxRounds || ''} disabled={busy} onChange={(e) => change({ ...def, maxRounds: Number(e.target.value) })} />
            </label>}
            <label>
              {t('flow.maxTurns')}
              <input type="number" min={1} max={50} value={def.maxTurns || ''} disabled={busy} onChange={(e) => change({ ...def, maxTurns: Number(e.target.value) })} />
            </label>
            <label>
              {t('flow.scopeLabel')}
              <select value={scope === null ? 'all' : 'some'} disabled={busy} onChange={(e) => {
                setScope(e.target.value === 'all' ? null : []);
                setError(null);
              }}>
                <option value="all">{t('flow.scopeAll')}</option>
                <option value="some">{t('flow.scopeSome')}</option>
              </select>
            </label>
          </div>
          {scope !== null && (
            <div className="wfe-chats" role="group" aria-label={t('flow.scopeSome')}>
              {chats.filter((room) => !room.archived || scope.includes(room.id)).map((room) => (
                <label key={room.id} className="check">
                  <input type="checkbox" checked={scope.includes(room.id)} disabled={busy}
                    onChange={(e) => setScope(e.target.checked ? [...scope, room.id] : scope.filter((id) => id !== room.id))} />
                  {room.name}
                </label>
              ))}
            </div>
          )}
          <div className="wfe-roles" role="group" aria-label={t('flow.roles')}>
            <span className="wfe-roles-title">{t('flow.roles')}</span>
            {def.roles.map((role, index) => (
              <span key={role.key} className="wfe-role" data-problem={flaggedRoles.has(role.key) || undefined}>
                <i className="wfe-dot" data-color={index % ROLE_COLORS} />
                <input
                  aria-label={t('flow.roleName')}
                  value={role.name}
                  maxLength={40}
                  disabled={busy}
                  onChange={(e) => change({ ...def, roles: def.roles.map((item) => (item.key === role.key ? { ...item, name: e.target.value } : item)) })}
                />
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={t('flow.removeRole')}
                  title={usedRoles.has(role.key) ? t('flow.roleInUse') : t('flow.removeRole')}
                  disabled={busy || usedRoles.has(role.key) || def.roles.length <= 1}
                  onClick={() => change({ ...def, roles: def.roles.filter((item) => item.key !== role.key) })}
                >
                  <Icon name="x" size={12} />
                </button>
              </span>
            ))}
            <button
              type="button"
              className="icon-btn"
              aria-label={t('flow.addRole')}
              title={t('flow.addRole')}
              disabled={busy || def.roles.length >= WORKFLOW_LIMITS.roles}
              onClick={() => change({ ...def, roles: [...def.roles, { key: workflowRoleKey(new Set(def.roles.map(({ key }) => key))), name: t('flow.roleDefault', { n: def.roles.length + 1 }) }] })}
            >
              <Icon name="plus" size={14} />
            </button>
          </div>
        </div>
        {routeEdit && <div className="workflow-note wfe-route-change" role="status">
          <strong>{routeEdit.removed ? t(routeEdit.routes.length ? 'flow.redirected' : 'flow.removedStep', {
            step: routeEdit.place.line.find(({ key }) => key === routeEdit.key)?.name ?? '',
          }) : t('flow.routesUpdated')}</strong>
          {routeEdit.routes.length > 0 && <ul>{routeEdit.routes.map((route, index) => <li key={index}>{route}</li>)}</ul>}
          <button type="button" disabled={busy} onClick={undoRouteEdit}>{t(routeEdit.removed ? 'flow.undoRemoval' : 'flow.undoRoutes')}</button>
        </div>}
        {problems.length > 0 && <section className="wfe-route-change" aria-label={t('flow.problems')}>
          <strong>{t('flow.problemCount', { n: problems.length })}</strong>
          <ul>{problems.map((problem, index) => <li key={index}>
            {'step' in problem ? <button type="button" className="wfe-problem-link" onClick={() => open(problem.step)}>{problemText(problem)}</button> : problemText(problem)}
            {problem.code === 'unreachable' && problem.connectFrom && <button type="button" onClick={() => applyProblemFix(problem)}>
              {t('flow.connectAfter', { step: steps.find(({ key }) => key === problem.connectFrom)?.name ?? '' })}</button>}
            {(problem.code === 'missingVariable' || problem.code === 'invalidVariable') &&
              <button type="button" onClick={() => applyProblemFix(problem)}>{t('flow.removeReference')}</button>}
          </li>)}</ul>
        </section>}
        <div className="wfe-split">
          <nav className="wfe-outline" aria-label={t('flow.editor.outline')}>
            <ol>{def.steps.map((step, index) => row(step, def.steps, index, true))}</ol>
            <div className="wfe-add" role="group" aria-label={t('flow.addStep')}>
              {place?.branch ? <select aria-label={t('flow.addStepPosition')} value={outsideBranch ? 'main' : 'branch'}
                onChange={(e) => setOutsideBranch(e.target.value === 'main')}>
                <option value="branch">{t('flow.addToBranch', {
                  branch: def.steps.find(({ key }) => key === place.parallel)?.branches?.find(({ key }) => key === place.branch)?.name ?? '',
                })}</option>
                <option value="main">{t('flow.addAfterParallel')}</option>
              </select> : <span className="wfe-add-title">{t('flow.addStep')}</span>}
              {KINDS.map((kind) => (
                <button
                  key={kind}
                  type="button"
                  className="chip-btn"
                  disabled={busy || (kind === 'parallel' && !!addPlace?.branch) || !canAddWorkflowStep(def, addPlace?.branch ? addPlace.line : undefined, kind)}
                  onClick={() => add(kind)}
                >
                  <Icon name={KIND_ICON[kind]} size={13} />
                  {t(`flow.kind.${kind}`)}
                </button>
              ))}
            </div>
          </nav>
          <section className="wfe-detail" aria-label={current?.name}>
            {current && place && (
              <StepForm
                key={view(current.key)}
                def={def}
                step={current}
                line={place.line}
                index={place.index}
                inBranch={place.branch !== null}
                disabled={busy}
                naming={naming === view(current.key)}
                onBack={() => setPane('outline')}
                onChange={(changes) => change(patchWorkflowStep(def, current.key, changes))}
                onName={(name) => settleName(current, name)}
                onMove={(to) => move(current.key, to)}
                onRemove={() => remove(current.key)}
                onAddBranch={() => addBranch(current)}
              />
            )}
          </section>
        </div>
      </div>
      {leaving && (
        <Dialog
          alert
          title={t('flow.editor.discardTitle')}
          onClose={() => setLeaving(false)}
          actions={(
            <>
              <button type="button" autoFocus onClick={() => setLeaving(false)}>{t('flow.editor.keep')}</button>
              <button type="button" className="danger" onClick={onClose}>{t('flow.editor.discard')}</button>
            </>
          )}
        />
      )}
    </Dialog>
  );
}

/** The form for the selected step, with the step's options below its instructions. */
function StepForm({ def, step, line, index, inBranch, disabled, naming, onBack, onChange, onName, onMove, onRemove, onAddBranch }: {
  def: WorkflowDef;
  step: WorkflowStepDef;
  line: WorkflowStepDef[];
  index: number;
  inBranch: boolean;
  disabled: boolean;
  /** Just added: its name is ready to be typed over. */
  naming: boolean;
  onBack: () => void;
  onChange: (changes: Partial<WorkflowStepDef>) => void;
  onName: (name: string) => void;
  onMove: (to: number) => void;
  onRemove: () => void;
  onAddBranch: () => void;
}) {
  const t = useT();
  const name = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!naming) return;
    name.current?.focus();
    name.current?.select();
  }, [naming]);

  const others = line.filter((item) => item.key !== step.key);
  const verdictJoin = workflowHasParallelVerdict(step);
  const target = (edge: 'next' | 'onPass' | 'onNeedsFix') => {
    const parallelPass = step.kind === 'parallel' && edge === 'onPass';
    return (
      <label>
        {t(parallelPass ? 'flow.edge.allPass' : verdictJoin ? 'flow.edge.anyFix' : `flow.edge.${edge}`)}
        <select
          value={parallelPass && step.onPass === undefined ? KEEP_NEXT : step[edge] ?? ''}
          onChange={(e) => {
            if (parallelPass && e.target.value === KEEP_NEXT) return onChange({ onPass: undefined });
            const to = e.target.value || null;
            // The repair step picked is the one a pass would lead into: a pass ends the line instead.
            onChange(edge === 'onNeedsFix' && to !== null && (step.onPass ?? null) === to ? { onNeedsFix: to, onPass: null } : { [edge]: to });
          }}
        >
          {parallelPass && <option value={KEEP_NEXT}>{t('flow.edge.keepNext')}</option>}
          <option value="">{t(edge === 'onNeedsFix' ? 'flow.endNeedsFix' : inBranch ? 'flow.endBranch' : 'flow.endWorkflow')}</option>
          {others.map((item) => <option key={item.key} value={item.key}>{item.name || item.key}</option>)}
        </select>
      </label>
    );
  };
  const branches = step.branches ?? [];
  const member = step.kind === 'task' || step.kind === 'review';
  const incoming = member ? workflowJoinedSources(def, step.key) : [];

  return (
    <fieldset className="wfe-form" disabled={disabled}>
      <div className="wfe-form-head">
        <button type="button" className="icon-btn wfe-back" aria-label={t('common.back')} title={t('common.back')} onClick={onBack}>
          <Icon name="chevronLeft" />
        </button>
        <span className="wfe-kind"><Icon name={KIND_ICON[step.kind]} size={14} />{t(`flow.kind.${step.kind}`)}</span>
        <input
          ref={name}
          className="wfe-step-name"
          aria-label={t('flow.stepName')}
          value={step.name}
          maxLength={40}
          onChange={(e) => onChange({ name: e.target.value })}
          onBlur={(e) => onName(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur();
          }}
        />
        <button type="button" className="icon-btn" aria-label={t('flow.moveUp')} title={t('flow.moveUp')} disabled={index === 0} onClick={() => onMove(index - 1)}>
          <Icon name="arrowUp" />
        </button>
        <button type="button" className="icon-btn" aria-label={t('flow.moveDown')} title={t('flow.moveDown')} disabled={index >= line.length - 1} onClick={() => onMove(index + 1)}>
          <Icon name="arrowDown" />
        </button>
        <button type="button" className="icon-btn" aria-label={t('flow.removeStep')} title={t('flow.removeStep')} disabled={inBranch && line.length <= 1} onClick={onRemove}>
          <Icon name="trash" />
        </button>
      </div>
      {member && (
        <div className="wfe-fields">
          <label>
            {t('flow.roleName')}
            <select value={step.role} onChange={(e) => onChange({ role: e.target.value })}>
              {!def.roles.some(({ key }) => key === step.role) && <option value={step.role}>{t('flow.selectRole')}</option>}
              {def.roles.map((role) => <option key={role.key} value={role.key}>{role.name}</option>)}
            </select>
          </label>
          {step.kind === 'review' && target('onPass')}
          {step.kind === 'review' && target('onNeedsFix')}
        </div>
      )}
      {step.kind !== 'parallel' && <WorkflowPromptField def={def} step={step} onChange={(prompt) => onChange({ prompt })} />}
      {incoming.length > 0 && <div className="workflow-note">
        <strong>{t('flow.autoMaterials')}</strong>
        <ul>{incoming.flatMap(({ branches }) => branches ?? []).map((branch) => <li key={branch.key}>{t('flow.branchMaterial', { branch: branch.name })}</li>)}</ul>
      </div>}
      {step.kind === 'parallel' && (
        <div className="wfe-branches">
          {branches.map((branch) => (
            <div key={branch.key} className="wfe-branch-row">
              <input
                aria-label={t('flow.branchName')}
                value={branch.name}
                maxLength={40}
                onChange={(e) => onChange({ branches: branches.map((item) => (item.key === branch.key ? { ...item, name: e.target.value } : item)) })}
              />
              <button type="button" className="icon-btn" aria-label={t('flow.removeBranch')} title={t('flow.removeBranch')} disabled={branches.length <= 2}
                onClick={() => onChange({ branches: branches.filter((item) => item.key !== branch.key) })}>
                <Icon name="trash" />
              </button>
            </div>
          ))}
          <button type="button" disabled={branches.length >= WORKFLOW_LIMITS.branches || workflowSteps(def).length >= WORKFLOW_LIMITS.steps} onClick={onAddBranch}>
            <Icon name="plus" size={14} />
            {t('flow.addBranch')}
          </button>
        </div>
      )}
      <div className="wfe-fields">
        <WorkflowStepOptions step={step} onChange={onChange} />
        {step.kind === 'parallel' && target('onPass')}
        {step.kind !== 'review' && target('next')}
      </div>
      <details className="form-more">
        <summary>{t('common.advanced')}</summary>
        <div className="wfe-fields">
          <label>{t('flow.stepKey')}<input value={step.key} readOnly /></label>
          {step.kind === 'review' && <WorkflowReviewOptions step={step} onChange={onChange} />}
        </div>
      </details>
    </fieldset>
  );
}
