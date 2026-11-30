import { useEffect, useState } from 'react';
import type { TerminalShellsResponse } from '../../../shared/protocol.ts';
import { api, ApiError } from '../api.ts';
import { usePrefs } from '../i18n.tsx';
import { subscribeTerminalEvents } from '../terminal-events.ts';
import { errorText } from './Dialog.tsx';

export function TerminalShellSetting() {
  const { t, lang } = usePrefs();
  const [data, setData] = useState<TerminalShellsResponse | null>(null);
  const [absent, setAbsent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const abort = new AbortController();
    let selected: string | undefined;
    setError(null);
    const unsubscribe = subscribeTerminalEvents((event) => {
      if (event.type !== 'terminal.settings') return;
      selected = event.selected;
      setData((prev) => prev && { ...prev, selected: event.selected });
    });
    void api.terminalShells(abort.signal).then((shells) => {
      if (!abort.signal.aborted) setData({ ...shells, selected: selected ?? shells.selected });
    }, (err) => {
      if (abort.signal.aborted) return;
      if (err instanceof ApiError && err.status === 404) setAbsent(true);
      else setError(errorText(err));
    });
    return () => { abort.abort(); unsubscribe(); };
  }, [reload]);

  async function save(shell: string) {
    setSaving(true);
    setError(null);
    try {
      const { selected } = await api.setTerminalShell(shell);
      setData((prev) => prev && { ...prev, selected });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  if (absent) return null;
  return <section className="settings-row">
    <label className="settings-label" htmlFor="terminal-shell">{t('terminal.shell')}</label>
    <div>
      {data?.supported ? <select id="terminal-shell" value={data.selected} disabled={saving || !data.shells.some((shell) => shell.available)}
        onChange={(e) => void save(e.target.value)}>
        {data.shells.map((shell) => <option key={shell.id} value={shell.id} disabled={!shell.available}>
          {shell.label}{shell.available ? '' : ` · ${shell.reason?.[lang] ?? t('terminal.shellUnavailable')}`}
        </option>)}
      </select> : !error && <span id="terminal-shell" className="hint">{data ? data.why?.[lang] ?? t('terminal.shellUnavailable') : t('common.loading')}</span>}
      {error && <div className="error-text" role="alert">{error} <button type="button" onClick={() => setReload((n) => n + 1)}>{t('common.retry')}</button></div>}
    </div>
  </section>;
}
