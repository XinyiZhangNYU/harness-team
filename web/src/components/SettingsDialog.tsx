import { useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode, type Ref } from 'react';
import { AVATAR_DEFAULT_KINDS, chatAvatarKey, type AvatarDefaultKey, type BrowserSettings, type BrowserSettingsChange, type BrowserSettingsResponse, type BrowserSettingsUpdate, type DesktopSettingsResponse, type RelayDelivery } from '../../../shared/protocol.ts';
import { api, ApiError } from '../api.ts';
import { remoteHost } from '../remote-host.ts';
import { VoiceContext } from '../voice-input.ts';
import { HelpTip } from './HelpTip.tsx';
import type { NotifyState } from '../attention.ts';
import { AvatarError, avatarFromFile, initial } from '../avatar.ts';
import { USER_NAME_MAX, useLocalized, useNoticeText, usePrefs, useT, type Lang, type Theme } from '../i18n.tsx';
import { PALETTE_IDS, paletteName, paletteSwatch } from '../themes.ts';
import { ProviderSettings, useChatProviders, useProviderPage, type ProviderView } from './ChatProviders.tsx';
import { Dialog } from './Dialog.tsx';
import { AgentAvatar, RUNTIME_NAME, useAvatarDefault } from './RuntimeBadge.tsx';
import { WorkflowSettings } from './WorkflowSettings.tsx';
import { TerminalShellSetting } from './TerminalShellSetting.tsx';

type Section = 'avatars' | 'providers' | 'browser' | 'desktop' | 'workflows';

const LANGS: { value: Lang; label: string }[] = [
  { value: 'en', label: 'English' },
  { value: 'zh', label: '简体中文' },
];

export function SettingsDialog(props: {
  notify: NotifyState;
  onToggleNotify: () => void;
  onClose: () => void;
  workflowTemplatesRevision: number;
}) {
  const { t, lang, theme, palette, dark, setLang, setTheme, setPalette } = usePrefs();
  const themes: { value: Theme; label: string }[] = [
    { value: 'system', label: t('settings.themeSystem') },
    { value: 'light', label: t('settings.themeLight') },
    { value: 'dark', label: t('settings.themeDark') },
  ];
  // A sub-page replaces the settings in the same dialog: member avatars, the providers, or one provider page (whose
  // Back returns to the providers). Back from a section returns to the settings, at the button that opened it.
  const [section, setSection] = useState<Section | null>(null);
  const [providerView, setProviderView] = useState<ProviderView | null>(null);
  const page = useProviderPage(providerView, setProviderView);
  const anchor = useRef<HTMLDivElement>(null);
  const openers = useRef<Partial<Record<Section, HTMLButtonElement | null>>>({});
  const at = page ? 'provider' : (section ?? 'main');
  const was = useRef(at);
  useLayoutEffect(() => {
    const body = anchor.current?.closest<HTMLElement>('.dialog-body');
    const from = was.current;
    if (!body || at === from) return;
    was.current = at;
    if (at === 'main') {
      const b = openers.current[from as Section];
      b?.scrollIntoView({ block: 'nearest' });
      b?.focus();
      return;
    }
    body.scrollTop = 0;
    (body.querySelector<HTMLElement>('input:not([type="hidden"]):not([hidden]), select, textarea') ?? body.querySelector<HTMLElement>('button'))?.focus();
  }, [at]);
  if (page)
    return (
      <Dialog title={page.title} className="settings-dialog settings-page" busy={page.busy} onClose={props.onClose} actions={page.actions}>
        <div ref={anchor} className="contents" />
        {page.body}
      </Dialog>
    );
  if (section) {
    const back = (
      <button type="button" className="push-left" onClick={() => setSection(null)}>
        {t('common.back')}
      </button>
    );
    return (
      <Dialog
        title={section === 'avatars' ? t('settings.memberAvatars') : section === 'browser' ? t('settings.browser') : section === 'desktop' ? t('settings.desktop') : section === 'workflows' ? t('flow.manage') : t('cp.providers')}
        className="settings-dialog settings-page"
        onClose={props.onClose}
        actions={back}
      >
        <div ref={anchor} className="contents" />
        {section === 'avatars' ? (
          <AvatarDefaults />
        ) : section === 'browser' ? (
          <BrowserSettingsPage />
        ) : section === 'desktop' ? (
          <DesktopSettingsPage />
        ) : section === 'workflows' ? (
          <WorkflowSettings revision={props.workflowTemplatesRevision} />
        ) : (
          <ProviderSettings onOpen={setProviderView} />
        )}
      </Dialog>
    );
  }
  return (
    <Dialog title={t('settings.title')} className="settings-dialog" onClose={props.onClose}>
      <div ref={anchor} className="contents" />
      <ProfileSetting
        avatarsButton={
          <button type="button" ref={(b) => void (openers.current.avatars = b)} onClick={() => setSection('avatars')}>
            {t('settings.memberAvatars')}
          </button>
        }
      />
      <section className="settings-row">
        <div className="settings-label">{t('cp.providers')}</div>
        <ProvidersEntry buttonRef={(b) => void (openers.current.providers = b)} onOpen={() => setSection('providers')} />
      </section>
      <section className="settings-row">
        <div className="settings-label">{t('settings.browser')}</div>
        <BrowserEntry buttonRef={(b) => void (openers.current.browser = b)} onOpen={() => setSection('browser')} />
      </section>
      {!remoteHost() && (
        <section className="settings-row">
          <div className="settings-label">{t('settings.desktop')}</div>
          <DesktopEntry buttonRef={(b) => void (openers.current.desktop = b)} onOpen={() => setSection('desktop')} />
        </section>
      )}
      {!remoteHost() && <TerminalShellSetting />}
      <section className="settings-row">
        <div className="settings-label">{t('flow.manage')}</div>
        <button type="button" ref={(b) => void (openers.current.workflows = b)} onClick={() => setSection('workflows')}>{t('flow.templates')}</button>
      </section>
      <RelaySetting />
      <VoiceSetting />
      <section className="settings-row">
        <div className="settings-label">{t('settings.language')}</div>
        <Segmented value={lang} options={LANGS} onChange={setLang} label={t('settings.language')} />
      </section>
      <section className="settings-row">
        <div className="settings-label">{t('settings.theme')}</div>
        <Segmented value={theme} options={themes} onChange={setTheme} label={t('settings.theme')} />
      </section>
      <section className="settings-row">
        <div className="settings-label">{t('settings.palette')}</div>
        <div>
          <div className="palette-grid" role="radiogroup" aria-label={t('settings.palette')}>
            {PALETTE_IDS.map((id) => {
              const [accent, bg] = paletteSwatch(id, dark);
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={palette === id}
                  className={palette === id ? 'on' : undefined}
                  onClick={() => setPalette(id)}
                >
                  <span className="palette-swatch" aria-hidden="true">
                    <span style={{ background: bg }} />
                    <span style={{ background: accent }} />
                  </span>
                  {id === 'default' ? t('settings.paletteDefault') : paletteName(id, lang)}
                </button>
              );
            })}
          </div>
        </div>
      </section>
      <section className="settings-row">
        <div className="settings-label">{t('settings.notifications')}</div>
        <div>
          <label className="check">
            <input
              type="checkbox"
              checked={props.notify === 'on'}
              disabled={props.notify === 'unsupported' || props.notify === 'blocked'}
              onChange={props.onToggleNotify}
            />
            {t('settings.notifyApprovals')}
          </label>
          {props.notify === 'blocked' && <div className="hint">{t('settings.notifyBlocked')}</div>}
          {props.notify === 'unsupported' && <div className="hint">{t('settings.notifyUnsupported')}</div>}
        </div>
      </section>
      <DesktopCheck label={t('settings.power')} text={t('settings.keepAwake')} get={(d) => d.getKeepAwake} set={(d) => d.setKeepAwake} />
      <DesktopCheck label={t('settings.remote')} text={t('settings.remoteKeepAwake')} get={(d) => d.getRemoteKeepAwake} set={(d) => d.setRemoteKeepAwake} />
      <DesktopCheck label={t('settings.updates')} text={t('settings.autoUpdate')} get={(d) => d.getAutoUpdate} set={(d) => d.setAutoUpdate} />
      <DesktopCheck label={t('settings.startup')} text={t('settings.openAtLogin')} get={(d) => d.getOpenAtLogin} set={(d) => d.setOpenAtLogin} />
      <DesktopCheck label={t('settings.window')} text={t('settings.closeToTray')} get={(d) => d.getCloseToTray} set={(d) => d.setCloseToTray} />
    </Dialog>
  );
}

/** How a mention from one member reaches another that is working here (TeamSettings.relayDelivery). */
function RelaySetting() {
  const t = useT();
  const [value, setValue] = useState<RelayDelivery | null>(null);
  useEffect(() => {
    let live = true;
    api.teamSettings().then((s) => live && setValue(s.relayDelivery), () => undefined);
    return () => {
      live = false;
    };
  }, []);
  if (!value) return null;
  const options: { value: RelayDelivery; label: string }[] = [
    { value: 'queue', label: t('settings.relayQueue') },
    { value: 'steer', label: t('settings.relaySteer') },
  ];
  return (
    <section className="settings-row">
      <div className="settings-label">{t('settings.relay')}</div>
      <Segmented
        value={value}
        options={options}
        label={t('settings.relay')}
        onChange={(v) => {
          const was = value;
          setValue(v);
          api.setTeamSettings({ relayDelivery: v }).then((s) => setValue(s.relayDelivery), () => setValue(was));
        }}
      />
    </section>
  );
}

const megabytes = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;

/**
 * Voice input (docs/VOICE_INPUT_DESIGN.md): install, follow the download, retry or remove the computer's speech model.
 * Only in a window on the computer itself: a paired device uses the computer's component but does not manage it.
 */
function VoiceSetting() {
  const t = useT();
  const noticeText = useNoticeText();
  const voice = useContext(VoiceContext);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!voice || remoteHost()) return null;
  const size = megabytes(voice.model.bytes);
  const run = (f: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    f()
      .catch((e) => setError(e instanceof ApiError ? noticeText(e.notice, e.message) : e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  const pct = voice.progress && voice.progress.total ? Math.floor((voice.progress.received / voice.progress.total) * 100) : 0;
  return (
    <section className="settings-row">
      <div className="settings-label">
        {t('settings.voice')} <HelpTip text={t('settings.voiceHelp', { model: voice.model.name, license: voice.model.license, size })} />
      </div>
      <div className="voice-setting">
        {!voice.supported ? (
          <div className="hint">{t('settings.voiceUnsupported')}</div>
        ) : voice.status === 'ready' ? (
          <div className="voice-setting-row">
            <span>{t('settings.voiceReady', { model: voice.model.name })}</span>
            <button type="button" disabled={busy} onClick={() => run(api.removeVoice)}>
              {t('settings.voiceRemove')}
            </button>
          </div>
        ) : voice.status === 'downloading' ? (
          <div className="voice-setting-row">
            <progress max={100} value={pct} aria-label={t('settings.voice')} />
            <span className="hint">{t('settings.voiceDownloading', { pct })}</span>
            <button type="button" disabled={busy} onClick={() => run(api.removeVoice)}>
              {t('common.cancel')}
            </button>
          </div>
        ) : (
          <div className="voice-setting-row">
            {voice.status === 'absent' && <span className="hint">{t('settings.voiceAbsent')}</span>}
            <button type="button" disabled={busy} onClick={() => run(api.downloadVoice)}>
              {voice.status === 'error' && voice.wanted ? t('common.retry') : t('settings.voiceDownload', { size })}
            </button>
            {/* After a failure: remove what is there (a partial download, or files a removal could not delete). */}
            {voice.status === 'error' && (
              <button type="button" disabled={busy} onClick={() => run(api.removeVoice)}>
                {t('settings.voiceRemove')}
              </button>
            )}
          </div>
        )}
        {voice.status === 'error' && voice.error && <div className="hint error-text">{noticeText(voice.error, '')}</div>}
        {error && <div className="hint error-text">{error}</div>}
      </div>
    </section>
  );
}

type DesktopShell = NonNullable<typeof window.harnessDesktop>;

/**
 * A setting the desktop shell keeps (keep awake, automatic updates, open at login). Shown only where the shell offers
 * it: an older shell lacks the call, and one that does not offer the setting answers null.
 */
function DesktopCheck(props: {
  label: string;
  text: string;
  get: (d: DesktopShell) => (() => Promise<boolean | null>) | undefined;
  set: (d: DesktopShell) => ((on: boolean) => Promise<boolean | null>) | undefined;
}) {
  const desktop = window.harnessDesktop;
  const get = desktop ? props.get(desktop) : undefined;
  const set = desktop ? props.set(desktop) : undefined;
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    get?.().then((v) => live && setOn(v), () => undefined);
    return () => {
      live = false;
    };
  }, [desktop]);
  if (!get || !set || on === null) return null;
  return (
    <section className="settings-row">
      <div className="settings-label">{props.label}</div>
      <div>
        <label className="check">
          <input
            type="checkbox"
            checked={on}
            disabled={busy}
            onChange={(e) => {
              const want = e.target.checked;
              setBusy(true);
              set(want)
                .then((v) => setOn(v ?? on), () => undefined)
                .finally(() => setBusy(false));
            }}
          />
          {props.text}
        </label>
      </div>
    </section>
  );
}

/**
 * Your name and avatar as this app shows them (kept in localStorage). Display only: agents keep seeing "用户".
 * The avatar is an uploaded image (cropped and scaled in the page) or the first letter of the name.
 */
function ProfileSetting(props: { avatarsButton: ReactNode }) {
  const { t, userAvatar, setUserAvatar, userName, setUserName, userLabel } = usePrefs();
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const pick = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setBusy(true);
    try {
      const url = await avatarFromFile(file);
      if (!setUserAvatar(url)) setError(t('settings.avatarSaveFailed'));
    } catch (e) {
      setError(e instanceof AvatarError && e.reason === 'tooBig' ? t('settings.avatarTooBig') : t('settings.avatarError'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-row">
      <div className="settings-label">{t('settings.profile')}</div>
      <div>
        <div className="avatar-setting" role="group" aria-label={t('settings.avatar')}>
          <span className={`avatar avatar-user avatar-lg${userAvatar ? ' has-img' : ''}`} aria-hidden="true">
            {userAvatar ? <img src={userAvatar} alt="" /> : initial(userLabel)}
          </span>
          <button type="button" disabled={busy} onClick={() => input.current?.click()}>
            {userAvatar ? t('settings.avatarChange') : t('settings.avatarUpload')}
          </button>
          {userAvatar && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setError(null);
                if (!setUserAvatar(null)) setError(t('settings.avatarSaveFailed'));
              }}
            >
              {t('settings.avatarRemove')}
            </button>
          )}
          <input
            ref={input}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            hidden
            onChange={(e) => {
              void pick(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
        </div>
        {error && (
          <div className="error-text" role="alert">
            {error}
          </div>
        )}
        <label className="profile-name">
          <span>{t('settings.name')}</span>
          <input
            value={userName}
            maxLength={USER_NAME_MAX}
            placeholder={t('common.you')}
            autoComplete="off"
            onChange={(e) => setUserName(e.target.value)}
          />
        </label>
        <div className="profile-more">{props.avatarsButton}</div>
      </div>
    </section>
  );
}

/** The providers on the settings page: one entry with the count and names; the list is a page of its own. */
function ProvidersEntry(props: { buttonRef: Ref<HTMLButtonElement>; onOpen: () => void }) {
  const t = useT();
  const { data } = useChatProviders();
  const providers = data?.providers ?? [];
  return (
    <button type="button" ref={props.buttonRef} className="choice provider-row providers-entry" onClick={props.onOpen}>
      <span className="choice-main">
        <span className="choice-title">{t('cp.providerCount', { n: providers.length })}</span>
        {providers.length > 0 && <span className="choice-sub">{providers.map((p) => p.label).join(' · ')}</span>}
      </span>
    </button>
  );
}

const BROWSER_NAME = { chrome: 'Google Chrome', msedge: 'Microsoft Edge' } as const;

function useBrowserSettings() {
  const [data, setData] = useState<BrowserSettingsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      api.browserSettings().then(
        (r) => live && setData(r),
        (e) => live && setError(e instanceof Error ? e.message : String(e)),
      );
    load();
    // Back from the browser after adding the extension: its state is read again.
    window.addEventListener('focus', load);
    return () => {
      live = false;
      window.removeEventListener('focus', load);
    };
  }, []);
  return { data, setData, error, setError };
}

function BrowserEntry(props: { buttonRef: Ref<HTMLButtonElement>; onOpen: () => void }) {
  const t = useT();
  return (
    <button type="button" ref={props.buttonRef} className="choice provider-row providers-entry" onClick={props.onOpen}>
      <span className="choice-main">
        <span className="choice-title">{t('settings.browserWhich')}</span>
      </span>
    </button>
  );
}

/** Browser of API members: which browser, and the two tools the user may turn on or off. */
/** The saved token of Playwright's extension in one profile: entered once, never shown again. */
function ExtensionToken(props: {
  profile: BrowserSettingsResponse['profiles'][number];
  onSaved: (r: BrowserSettingsResponse) => void;
  onError: (e: string | null) => void;
}) {
  const t = useT();
  const p = props.profile;
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const put = (token: string | null) => {
    setBusy(true);
    props.onError(null);
    api
      .setBrowserExtensionToken(p.browser, p.dir, token)
      .then(
        (r) => {
          setValue('');
          props.onSaved(r);
        },
        (e) => props.onError(e instanceof Error ? e.message : String(e)),
      )
      .finally(() => setBusy(false));
  };
  if (p.token)
    return (
      <>
        <span className="settings-list-state">{t('settings.browserTokenSaved')}</span>
        <button type="button" disabled={busy} onClick={() => put(null)}>
          {t('settings.browserTokenRemove')}
        </button>
      </>
    );
  return (
    <>
      <span className="settings-list-state">{t('settings.browserExtensionReady')}</span>
      <form
        className="token-field"
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) put(value);
        }}
      >
        <input
          type="password"
          className="mono"
          autoComplete="off"
          spellCheck={false}
          aria-label={`${BROWSER_NAME[p.browser]} · ${p.name} · Token`}
          placeholder="PLAYWRIGHT_MCP_EXTENSION_TOKEN"
          value={value}
          disabled={busy}
          onChange={(e) => setValue(e.target.value)}
        />
        <button type="submit" disabled={busy || !value.trim()}>
          {t('settings.browserTokenSave')}
        </button>
      </form>
    </>
  );
}

function BrowserSettingsPage() {
  const t = useT();
  const { data, setData, error, setError } = useBrowserSettings();
  const [busy, setBusy] = useState(false);
  if (!data) return error ? <div className="error-text" role="alert">{error}</div> : null;
  const save = (next: BrowserSettingsUpdate) => {
    setBusy(true);
    setError(null);
    api
      .setBrowserSettings(next)
      .then(setData, (e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  const s = data.settings;
  // Computer Use approvals target desktop apps and share this store with browser approvals.
  const visibleApprovals = s.alwaysApps.filter(({ key }) => {
    const [owner] = key.split('\u0000', 1);
    return owner !== 'computer-use' && owner !== 'server:computer-use';
  });
  const shown = s.browser === 'auto' ? data.using : s.browser;
  // The external choice must remain reachable while it falls back to the embedded browser: this is where the
  // user can install the required extension.
  const preferredMode = s.mode ?? data.mode ?? 'embedded';
  // Only the switch changed goes out, so a stale page does not turn back what another window changed (#17309).
  const saveProfile = (change: BrowserSettingsChange) => save({ change, scope: data.embedded ? preferredMode : 'external' });
  const showExtensions = !data.embedded || preferredMode === 'external';
  const waitingForExtension = data.embedded && data.mode === 'embedded' && preferredMode === 'external';
  return (
    <>
      {data.unavailable && (
        <div className="error-text" role="alert">
          {data.unavailable === 'package' ? t('cp.browserNoPackage') : t('cp.browserNoBrowser')}
        </div>
      )}
      <section className="settings-row">
        <div className="settings-label">{t('settings.browserWhich')}</div>
        <div className="segmented" role="radiogroup" aria-label={t('settings.browserWhich')}>
          {data.embedded ? (['embedded', 'external'] as const).map((mode) => (
            <button key={mode} type="button" role="radio" aria-checked={preferredMode === mode} className={preferredMode === mode ? 'on' : undefined}
              disabled={busy}
              onClick={() => save({ mode })}>
              {t(mode === 'embedded' ? 'settings.browserEmbedded' : 'settings.browserExternal')}
            </button>
          )) : (['chrome', 'msedge'] as const).map((b) => (
            <button
              key={b}
              type="button"
              role="radio"
              aria-checked={shown === b}
              className={shown === b ? 'on' : undefined}
              disabled={busy || !data.installed[b]}
              title={data.installed[b] ? undefined : t('settings.browserNotInstalled', { name: BROWSER_NAME[b] })}
              onClick={() => saveProfile({ browser: b })}
            >
              {BROWSER_NAME[b]}
            </button>
          ))}
        </div>
      </section>
      <section className="settings-row">
        <div className="settings-label">{t('settings.browserTools')}</div>
        <div>
          <label className="check">
            <input type="checkbox" checked={s.fileUpload} disabled={busy} onChange={(e) => saveProfile({ fileUpload: e.target.checked })} />
            {t('settings.browserUpload')}
          </label>
          <label className="check">
            <input type="checkbox" checked={s.evaluate} disabled={busy} onChange={(e) => saveProfile({ evaluate: e.target.checked })} />
            {t('settings.browserEvaluate')}
          </label>
        </div>
      </section>
      <section className="settings-row">
        <div className="settings-label">{t('settings.browserApprovals')}</div>
        <div>
          <label className="check" title={t('settings.browserAutoModesTip')}>
            <input type="checkbox" checked={s.autoModes} disabled={busy} onChange={(e) => saveProfile({ autoModes: e.target.checked })} />
            {t('settings.browserAutoModes')}
          </label>
          <label className="check">
            <input type="checkbox" checked={s.blockPrivate} disabled={busy} onChange={(e) => saveProfile({ blockPrivate: e.target.checked })} />
            {t('settings.browserBlockPrivate')}
          </label>
        </div>
      </section>
      {showExtensions && (data.profiles.length > 0 || waitingForExtension) && (
        <section className="settings-row">
          <div className="settings-label">{t('settings.browserExtension')}</div>
          <div>
            {waitingForExtension && <div className="hint">{t('settings.browserNeedsExtension')}</div>}
            {data.profiles.length > 0 && (
              <ul className="settings-list">
                {data.profiles.map((p) => (
                  <li key={`${p.browser}:${p.dir}`}>
                    <span>{BROWSER_NAME[p.browser]} · {p.name}</span>
                    {p.extension ? (
                      data.tokenStore ? (
                        <ExtensionToken profile={p} onSaved={setData} onError={setError} />
                      ) : (
                        <span className="settings-list-state">{t('settings.browserExtensionReady')}</span>
                      )
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setError(null);
                          api.installBrowserExtension(p.browser, p.dir).catch((e) => setError(e instanceof Error ? e.message : String(e)));
                        }}
                      >
                        {t('settings.browserExtensionInstall')}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      )}
      {visibleApprovals.length > 0 && (
        <section className="settings-row">
          <div className="settings-label">{t('settings.alwaysApps')}</div>
          <ul className="settings-list">
            {visibleApprovals.map((a) => (
              <li key={a.key}>
                <span>{a.label}</span>
                <button type="button" disabled={busy} onClick={() => saveProfile({ removeAlwaysApp: a.key })}>
                  {t('settings.avatarRemove')}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {error && (
        <div className="error-text" role="alert">
          {error}
        </div>
      )}
    </>
  );
}

function useDesktopSettings() {
  const [data, setData] = useState<DesktopSettingsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.desktopSettings().then(
      (r) => live && setData(r),
      (e) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, []);
  return { data, setData, error, setError };
}

/** Harness Team's desktop control: which Cua Driver members use (or why none). */
function DesktopEntry(props: { buttonRef: Ref<HTMLButtonElement>; onOpen: () => void }) {
  const t = useT();
  const { data } = useDesktopSettings();
  return (
    <button type="button" ref={props.buttonRef} className="choice provider-row providers-entry" onClick={props.onOpen}>
      <span className="choice-main">
        <span className="choice-title">{data?.driver ? `Cua Driver ${data.driver.version}` : data ? t('settings.desktopNoDriver') : t('settings.desktop')}</span>
      </span>
    </button>
  );
}

/** The driver, whether foreground steps ask, and the apps allowed for good. */
function DesktopSettingsPage() {
  const t = useT();
  const loc = useLocalized();
  const { data, setData, error, setError } = useDesktopSettings();
  const [busy, setBusy] = useState(false);
  if (!data) return error ? <div className="error-text" role="alert">{error}</div> : null;
  const run = (p: Promise<DesktopSettingsResponse>) => {
    setBusy(true);
    setError(null);
    p.then(setData, (e) => setError(e instanceof Error ? e.message : String(e))).finally(() => setBusy(false));
  };
  const s = data.settings;
  return (
    <>
      <section className="settings-row">
        <div className="settings-label">Cua Driver</div>
        <div>
          {data.driver ? (
            <div>
              {data.driver.version} <span className="mono muted">{data.driver.path}</span>
            </div>
          ) : (
            <div className="error-text" role="alert">
              {loc(data.unavailable)}
            </div>
          )}
          <button type="button" disabled={busy} onClick={() => run(api.desktopSettings(true))}>
            {t('settings.desktopDetect')}
          </button>
        </div>
      </section>
      <section className="settings-row">
        <div className="settings-label">{t('settings.desktopApprovals')}</div>
        <div>
          <label className="check">
            <input type="checkbox" checked={s.allowForeground} disabled={busy} onChange={(e) => run(api.setDesktopSettings({ allowForeground: e.target.checked }))} />
            {t('settings.desktopForeground')}
          </label>
          <label className="check">
            <input type="checkbox" checked={s.guardFullscreen} disabled={busy} onChange={(e) => run(api.setDesktopSettings({ guardFullscreen: e.target.checked }))} />
            {t('settings.desktopGuardFullscreen')}
          </label>
        </div>
      </section>
      {s.alwaysApps.length > 0 && (
        <section className="settings-row">
          <div className="settings-label">{t('settings.alwaysApps')}</div>
          <ul className="settings-list">
            {s.alwaysApps.map((a) => (
              <li key={a.key}>
                <span>{a.label}</span>
                <button type="button" disabled={busy} onClick={() => run(api.setDesktopSettings({ removeAlwaysApp: a.key }))}>
                  {t('settings.avatarRemove')}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {error && (
        <div className="error-text" role="alert">
          {error}
        </div>
      )}
    </>
  );
}

/** Every runtime's default member avatar, then one per saved model provider (its chat members share it). */
function AvatarDefaults() {
  const { t } = usePrefs();
  const providers = (useChatProviders().data?.providers ?? []).filter((p) => !p.legacy);
  return (
    <div className="avatar-defaults">
      <div className="avatar-group-label">{t('settings.harnesses')}</div>
      {AVATAR_DEFAULT_KINDS.map((kind) => (
        <AvatarDefaultSetting key={kind} avatarKey={kind} name={RUNTIME_NAME[kind]} agent={{ runtimeKind: kind, displayName: RUNTIME_NAME[kind], avatar: null }} />
      ))}
      {providers.length > 0 && <div className="avatar-group-label">{t('cp.providers')}</div>}
      {providers.map((p) => (
        <AvatarDefaultSetting key={p.id} avatarKey={chatAvatarKey(p.id)} name={p.label} agent={{ runtimeKind: 'chat', displayName: p.label, avatar: null, providerId: p.id }} />
      ))}
    </div>
  );
}

/** One default member avatar (stored by the Core, shown for members of that runtime / provider without their own). */
function AvatarDefaultSetting({ avatarKey: kind, name, agent }: { avatarKey: AvatarDefaultKey; name: string; agent: ComponentProps<typeof AgentAvatar>['agent'] }) {
  const { t } = usePrefs();
  const current = useAvatarDefault(kind);
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async (avatar: string | null) => {
    try {
      await api.setAvatarDefault(kind, avatar);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const pick = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setBusy(true);
    try {
      await save(await avatarFromFile(file));
    } catch (e) {
      setError(e instanceof AvatarError && e.reason === 'tooBig' ? t('settings.avatarTooBig') : t('settings.avatarError'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="avatar-default" role="group" aria-label={name}>
      <div className="avatar-setting">
        <AgentAvatar agent={agent} />
        <span className="avatar-default-name">{name}</span>
        <button type="button" disabled={busy} onClick={() => input.current?.click()}>
          {current ? t('settings.avatarChange') : t('settings.avatarUpload')}
        </button>
        {current && (
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setError(null);
              setBusy(true);
              await save(null);
              setBusy(false);
            }}
          >
            {t('settings.avatarRemove')}
          </button>
        )}
        <input
          ref={input}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          hidden
          onChange={(e) => {
            void pick(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      </div>
      {error && (
        <div className="error-text" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

export function Segmented<T extends string>(props: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div className="segmented" role="radiogroup" aria-label={props.label}>
      {props.options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={props.value === o.value}
          className={props.value === o.value ? 'on' : undefined}
          onClick={() => props.onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
