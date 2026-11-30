import { useState } from 'react';
import type { WorkflowTemplate } from '../../../shared/protocol.ts';
import { api } from '../api.ts';
import { usePrefs, useT } from '../i18n.tsx';
import { Dialog, errorText } from './Dialog.tsx';

export function DeleteWorkflowTemplateDialog({ template, onClose, onDeleted }: {
  template: WorkflowTemplate;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const remove = async () => {
    if (busy || template.builtIn) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteWorkflowTemplate(template.id);
      onDeleted();
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog alert title={t('flow.deleteTitle', { name: template.def.name })} busy={busy} onClose={onClose} actions={(
      <>
        <button type="button" autoFocus disabled={busy} onClick={onClose}>{t('common.cancel')}</button>
        <button type="button" className="danger" disabled={busy || template.builtIn} onClick={() => void remove()}>{t('common.delete')}</button>
      </>
    )}>
      <p>{t('flow.deleteHint')}</p>
      {error && <p role="alert" className="error-text">{error}</p>}
    </Dialog>
  );
}

/** "Restore default" on an edited built-in template: the user's edits are dropped. */
export function RestoreWorkflowTemplateDialog({ template, onClose, onRestored }: {
  template: WorkflowTemplate;
  onClose: () => void;
  onRestored: (template: WorkflowTemplate) => void;
}) {
  const { t, lang } = usePrefs();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const restore = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      onRestored((await api.restoreWorkflowTemplate(template.id, lang, template.revision)).template);
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog alert title={t('flow.restoreTitle', { name: template.def.name })} busy={busy} onClose={onClose} actions={(
      <>
        <button type="button" autoFocus disabled={busy} onClick={onClose}>{t('common.cancel')}</button>
        <button type="button" className="danger" disabled={busy} onClick={() => void restore()}>{t('flow.restoreDefault')}</button>
      </>
    )}>
      {error && <p role="alert" className="error-text">{error}</p>}
    </Dialog>
  );
}
