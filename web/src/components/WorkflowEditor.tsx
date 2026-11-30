import { useId, useRef } from 'react';
import type { WorkflowDef, WorkflowStepDef } from '../../../shared/protocol.ts';
import { useT } from '../i18n.tsx';
import { patchWorkflowStep, workflowReferences, workflowSteps, workflowVariablePattern } from '../workflow-template.ts';

/**
 * The quick-start draft in the composer: the template's name, its limits and what each step says. The steps and how
 * they lead to each other are edited in the template editor (WorkflowEditorPage).
 */
export function WorkflowTemplateFields({ def, disabled, task, onChange }: {
  def: WorkflowDef;
  disabled: boolean;
  task?: string;
  onChange: (def: WorkflowDef) => void;
}) {
  const t = useT();
  const setDef = (next: Partial<WorkflowDef>) => onChange({ ...def, ...next });
  const patch = (key: string, changes: Partial<WorkflowStepDef>) => onChange(patchWorkflowStep(def, key, changes));
  const reviews = workflowSteps(def).filter(({ kind }) => kind === 'review');
  const fields = (step: WorkflowStepDef) => (
    <fieldset key={step.key} className="workflow-template-step" disabled={disabled}>
      <legend>{step.name || t(`flow.kind.${step.kind}`)}</legend>
      {step.kind !== 'parallel' && <WorkflowPromptField def={def} step={step} task={task} onChange={(prompt) => patch(step.key, { prompt })} />}
      <WorkflowStepOptions step={step} onChange={(changes) => patch(step.key, changes)} />
      {step.branches?.map((branch) => (
        <fieldset key={branch.key} className="workflow-template-step workflow-editor-branch">
          <legend>{branch.name}</legend>
          {branch.steps.map(fields)}
        </fieldset>
      ))}
    </fieldset>
  );

  return (
    <>
      <label>
        {t('flow.templateName')}
        <input value={def.name} disabled={disabled} onChange={(e) => setDef({ name: e.target.value })} />
      </label>
      <div className="workflow-limits">
        {reviews.length > 0 && <label>
          {t('flow.maxRounds')}
          <input type="number" min={1} value={def.maxRounds || ''} disabled={disabled} onChange={(e) => setDef({ maxRounds: Number(e.target.value) })} />
        </label>}
        <label>
          {t('flow.maxTurns')}
          <input type="number" min={1} value={def.maxTurns || ''} disabled={disabled} onChange={(e) => setDef({ maxTurns: Number(e.target.value) })} />
        </label>
      </div>
      {def.steps.map(fields)}
      {reviews.length > 0 && <details className="form-more">
        <summary>{t('common.advanced')}</summary>
        {reviews.map((step) => <fieldset key={step.key} className="workflow-template-step" disabled={disabled}>
          <legend>{step.name}</legend>
          <WorkflowReviewOptions step={step} onChange={(changes) => patch(step.key, changes)} />
        </fieldset>)}
      </details>}
    </>
  );
}

/** What a step can be set to besides its instructions: a wait's time, a review's permissions, asking first. */
export function WorkflowStepOptions({ step, onChange }: { step: WorkflowStepDef; onChange: (changes: Partial<WorkflowStepDef>) => void }) {
  const t = useT();
  return (
    <>
      {step.kind === 'wait' && (
        <label>
          {t('flow.waitMinutes')}
          <input type="number" min={1} max={10_080} step={1} value={step.minutes ?? ''}
            onChange={(e) => onChange({ minutes: e.target.value === '' ? undefined : Number(e.target.value) })} />
        </label>
      )}
      {(step.kind === 'task' || step.kind === 'review') && (
        <label className="workflow-check">
          <input type="checkbox" checked={!!step.confirmBefore} onChange={(e) => onChange({ confirmBefore: e.target.checked })} />
          {t('flow.confirmBefore')}
        </label>
      )}
    </>
  );
}

export function WorkflowReviewOptions({ step, onChange }: { step: WorkflowStepDef; onChange: (changes: Partial<WorkflowStepDef>) => void }) {
  const t = useT();
  return <>
    <label>
      {t('flow.reviewPermission')}
      <select value={step.readOnly ?? 'preferred'} onChange={(e) => onChange({ readOnly: e.target.value as NonNullable<typeof step.readOnly> })}>
        <option value="preferred">{t('flow.readOnlyPreferred')}</option>
        <option value="required">{t('flow.readOnlyRequired')}</option>
        <option value="off">{t('flow.reviewOrdinary')}</option>
      </select>
    </label>
    <label className="workflow-check">
      <input type="checkbox" checked={!!step.blind} onChange={(e) => onChange({ blind: e.target.checked || undefined })} />
      {t('flow.blind')}
    </label>
  </>;
}

/** A step's instructions (a wait's note), with the variables it may use and how they will read. */
export function WorkflowPromptField({ def, step, task, onChange }: { def: WorkflowDef; step: WorkflowStepDef; task?: string; onChange: (value: string) => void }) {
  const t = useT();
  const id = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const references = def.version === 2 ? workflowReferences(def, step) : [];
  const names = new Map<string, string>();
  const values = new Map<string, string>();
  for (const { value, step: name, field } of references) {
    const label = `${name ? `${name} · ` : ''}${t(`flow.variable.${field}`)}`.replace(/[{}\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
    let unique = label;
    for (let n = 2; values.has(unique); n++) unique = `${label} (${n})`;
    names.set(value, unique);
    values.set(unique, value);
  }
  const remap = (text: string, map: ReadonlyMap<string, string>) => text.replace(workflowVariablePattern,
    (literal, key: string) => map.has(key) ? `{{${map.get(key)}}}` : literal);
  // Only the editor displays descriptive names. Saved prompts still use the engine's stable identifiers.
  const shown = remap(step.prompt, names);
  const insert = (value: string) => {
    if (!value) return;
    const begin = input.current?.selectionStart ?? shown.length;
    const end = input.current?.selectionEnd ?? begin;
    const token = `{{${names.get(value) ?? value}}}`;
    onChange(remap(shown.slice(0, begin) + token + shown.slice(end), values));
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(begin + token.length, begin + token.length);
    });
  };

  return (
    <div className="workflow-prompt">
      <div className="workflow-prompt-head">
        <label htmlFor={id}>{t(step.kind === 'wait' ? 'flow.waitNote' : 'flow.prompt')}</label>
        {def.version === 2 && (
          <select aria-label={t('flow.variableInsert')} value="" onChange={(e) => insert(e.target.value)}>
            <option value="">{t('flow.variableInsert')}</option>
            {[...names].map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        )}
      </div>
      <textarea id={id} ref={input} rows={2} value={shown} onChange={(e) => onChange(remap(e.target.value, values))} />
      {def.version === 2 && step.prompt.includes('{{') && (
        <details className="workflow-prompt-preview">
          <summary>{t('flow.variablePreview')}</summary>
          <pre>{step.prompt.replace(workflowVariablePattern, (literal, ref: string) => {
            if (ref === 'task') return task?.trim() || t('flow.variableNoTask');
            return references.some(({ value }) => value === ref) ? t('flow.variableNoResult') : literal;
          })}</pre>
        </details>
      )}
    </div>
  );
}
