import { useEffect, useRef, useState } from 'react';
import type { WorkflowDef, WorkflowTemplate } from '../../../shared/protocol.ts';
import { api } from '../api.ts';
import { usePrefs } from '../i18n.tsx';
import { downloadWorkflowTemplate, readWorkflowTemplateFile, WORKFLOW_FILE_MAX_BYTES, type WorkflowFileFormat } from '../workflow-template-file.ts';
import { ContextMenu } from './ContextMenu.tsx';
import { errorText } from './Dialog.tsx';
import { DeleteWorkflowTemplateDialog, RestoreWorkflowTemplateDialog } from './DeleteWorkflowTemplateDialog.tsx';
import { Icon } from './Icon.tsx';
import { WorkflowEditorPage } from './WorkflowEditorPage.tsx';

export function WorkflowSettings({ revision }: { revision: number }) {
  const { t, lang, showWorkflowShortcut, setShowWorkflowShortcut } = usePrefs();
  const [templates, setTemplates] = useState<WorkflowTemplate[] | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [draft, setDraft] = useState<{ template?: WorkflowTemplate; def: WorkflowDef; rooms: string[] | null } | null>(null);
  const [deleting, setDeleting] = useState<WorkflowTemplate | null>(null);
  const [restoring, setRestoring] = useState<WorkflowTemplate | null>(null);
  const [exportMenu, setExportMenu] = useState<{ templateId: string; trigger: HTMLButtonElement; x: number; y: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [exported, setExported] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    setCatalogError(null);
    void api.globalWorkflowTemplates(lang).then(
      ({ templates }) => { if (active) setTemplates(templates); },
      (error: unknown) => { if (active) setCatalogError(errorText(error)); },
    );
    return () => { active = false; };
  }, [lang, revision, reload]);

  const edit = (def: WorkflowDef, template?: WorkflowTemplate, rooms: string[] | null = template?.rooms ?? null) => {
    setDraft({ template, def, rooms });
    setError(null);
    setSaved(false);
  };
  const create = () => edit({
    version: 2, name: t('flow.editor.nameNew'), maxRounds: 3, maxTurns: 12,
    roles: [{ key: 'role-1', name: t('flow.roleDefault', { n: 1 }) }], steps: [],
  });
  const importFile = async (file: File) => {
    setError(null);
    setSaved(false);
    if (file.size > WORKFLOW_FILE_MAX_BYTES) {
      setError(t('flow.editor.tooLarge'));
      return;
    }
    setBusy(true);
    try {
      let content: unknown;
      try { content = await readWorkflowTemplateFile(file); }
      catch { setError(t('flow.editor.badFile')); return; }
      const { def } = await api.checkWorkflowTemplate(content);
      edit(def);
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const exportFile = (def: WorkflowDef, format: WorkflowFileFormat) => {
    setError(null);
    setExported(null);
    void downloadWorkflowTemplate(def, format).then(setExported, (error: unknown) => setError(errorText(error)));
  };
  const exporting = templates?.find(({ id }) => id === exportMenu?.templateId);

  return (
    <div className="workflow-settings">
      <div className="workflow-settings-preferences">
        <label className="check">
          <input type="checkbox" checked={showWorkflowShortcut} onChange={(e) => setShowWorkflowShortcut(e.target.checked)} />
          {t('flow.shortcutSetting')}
        </label>
        <p className="muted">{t('flow.startHint')}</p>
      </div>
      <div className="workflow-actions">
        <button type="button" disabled={busy} onClick={create}>{t('flow.editor.new')}</button>
        <button type="button" disabled={busy} onClick={() => input.current?.click()}>{t('flow.editor.import')}</button>
        {exported && <span role="status" className="muted">{t('flow.exportStarted', { file: exported })}</span>}
        <input ref={input} type="file" accept=".json,.yaml,.yml,application/json,application/yaml,text/yaml" hidden onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void importFile(file);
        }} />
      </div>
      {catalogError ? (
        <p role="alert">{catalogError} <button type="button" className="link-btn" onClick={() => setReload((n) => n + 1)}>{t('common.retry')}</button></p>
      ) : templates === null ? <p role="status">{t('flow.editor.loading')}</p> : templates.length === 0 ? <p>{t('flow.editor.noTemplates')}</p> : (
        <ul className="workflow-settings-list">
          {templates.map((template) => (
            <li key={template.id}>
              <strong>{template.def.name}</strong>
              {template.rooms && <span className="muted">{template.rooms.length ? t('flow.scopeCount', { n: template.rooms.length }) : t('flow.scopeNone')}</span>}
              <div className="workflow-actions">
                <button type="button" disabled={busy} onClick={() => edit({ ...template.def, version: 2 }, template)}>{t('flow.editor.edit')}</button>
                {template.builtIn && template.modified && <button type="button" disabled={busy} onClick={() => setRestoring(template)}>{t('flow.restoreDefault')}</button>}
                <button type="button" disabled={busy} onClick={() => edit({ ...template.def, version: 2, name: t('flow.editor.copyName', { name: template.def.name }).slice(0, 80) }, undefined, template.rooms ?? null)}>{t('flow.editor.copy')}</button>
                <button type="button" aria-haspopup="menu" aria-expanded={exportMenu?.templateId === template.id} data-menu-toggle onClick={({ currentTarget }) => {
                  const rect = currentTarget.getBoundingClientRect();
                  setExportMenu(exportMenu?.templateId === template.id ? null : { templateId: template.id, trigger: currentTarget, x: rect.left, y: rect.bottom + 4 });
                }}>
                  {t('flow.editor.export')} <Icon name="chevronDown" size={14} />
                </button>
                {!template.builtIn && <button type="button" disabled={busy} onClick={() => setDeleting(template)}>{t('common.delete')}</button>}
              </div>
            </li>
          ))}
        </ul>
      )}
      {exportMenu && exporting && (
        <ContextMenu
          x={exportMenu.x}
          y={exportMenu.y}
          label={t('flow.editor.export')}
          portalTarget={exportMenu.trigger.closest<HTMLElement>('.dialog') ?? undefined}
          items={[
            { label: 'JSON', onSelect: () => exportFile(exporting.def, 'json') },
            { label: 'YAML', onSelect: () => exportFile(exporting.def, 'yaml') },
          ]}
          onClose={() => {
            setExportMenu(null);
            if (document.activeElement?.closest('[role="menu"]')) exportMenu.trigger.focus();
          }}
        />
      )}
      {error && <p role="alert" className="error-text">{error}</p>}
      {saved && <p role="status">{t('flow.saved')}</p>}
      {draft && (
        <WorkflowEditorPage
          template={draft.template}
          initial={draft.def}
          rooms={draft.rooms}
          onClose={() => setDraft(null)}
          onSaved={(template) => {
            // A built-in one keeps its place in the list; a saved one goes to the top.
            setTemplates((list) => template.builtIn ? (list ?? []).map((x) => x.id === template.id ? template : x)
              : [template, ...(list ?? []).filter(({ id }) => id !== template.id)]);
            setDraft(null);
            setSaved(true);
          }}
        />
      )}
      {restoring && (
        <RestoreWorkflowTemplateDialog template={restoring} onClose={() => setRestoring(null)} onRestored={(template) => {
          setTemplates((list) => list?.map((x) => x.id === template.id ? template : x) ?? null);
          setRestoring(null);
          setSaved(false);
        }} />
      )}
      {deleting && (
        <DeleteWorkflowTemplateDialog template={deleting} onClose={() => setDeleting(null)} onDeleted={() => {
          setTemplates((list) => list?.filter(({ id }) => id !== deleting.id) ?? null);
          setDeleting(null);
          setSaved(false);
        }} />
      )}
    </div>
  );
}
