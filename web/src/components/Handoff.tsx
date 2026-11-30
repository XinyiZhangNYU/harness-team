import { useEffect, useRef, useState } from 'react';
import type { AgentWithStatus, HandoffMeta, HandoffPreview, HandoffPreviewRequest, HandoffWhenBusy, Message } from '../../../shared/protocol.ts';
import { api, ApiError } from '../api.ts';
import { useNoticeText, usePrefs, useT } from '../i18n.tsx';
import { ContextMenu } from './ContextMenu.tsx';
import { Icon } from './Icon.tsx';

export type HandoffSelection = (source: Message, target: AgentWithStatus, mode: HandoffPreviewRequest['mode'], fromHandle: string) => void;

/** Offers the two handoff actions only when there is another available member in the chat. */
export function HandoffMenu({
  source,
  members,
  onSelect,
  fromHandle,
}: {
  source: Message;
  members: AgentWithStatus[];
  onSelect: HandoffSelection;
  fromHandle: string;
}) {
  const t = useT();
  const toggle = useRef<HTMLButtonElement>(null);
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  if (members.length < 2) return null;
  const targets = members.filter((a) => a.id !== source.senderId && !a.deletedAt && a.status !== 'offline');
  if (!targets.length) return null;

  return (
    <>
      <button
        ref={toggle}
        type="button"
        className="msg-action"
        title={t('handoff.menu')}
        aria-label={t('handoff.menu')}
        aria-haspopup="menu"
        aria-expanded={!!point}
        data-menu-toggle
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          setPoint((p) => (p ? null : { x: rect.left, y: rect.bottom + 4 }));
        }}
      >
        <Icon name="send" size={14} />
      </button>
      {point && (
        <ContextMenu
          {...point}
          label={t('handoff.menu')}
          items={targets.flatMap((agent, i) => [
            { label: t('handoff.to', { handle: agent.handle }), separator: i > 0, onSelect: () => onSelect(source, agent, 'takeover', fromHandle) },
            { label: t('handoff.reviewBy', { handle: agent.handle }), onSelect: () => onSelect(source, agent, 'review', fromHandle) },
          ])}
          onClose={() => {
            const focused = document.activeElement?.closest('[role="menu"]');
            setPoint(null);
            if (focused) toggle.current?.focus();
          }}
        />
      )}
    </>
  );
}

export interface HandoffDraft {
  input: HandoffPreviewRequest;
  sourceSeq: number;
  fromHandle: string;
  toHandle: string;
  clientMessageId: string;
  whenBusy: HandoffWhenBusy;
}

/** The send button and the visible preview always use the result of the same preview request. */
export function useHandoffPreview(input: HandoffPreviewRequest | undefined, offline: boolean) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ input: HandoffPreviewRequest; revision: number; preview?: HandoffPreview; error?: unknown }>();
  useEffect(() => {
    if (!input || offline) return;
    let current = true;
    api.previewHandoff(input).then(
      (preview) => { if (current) setResult({ input, revision, preview }); },
      (error: unknown) => { if (current) setResult({ input, revision, error }); },
    );
    return () => { current = false; };
  }, [input, offline, revision]);
  const active = result?.input === input && result?.revision === revision ? result : undefined;
  return { preview: active?.preview, error: active?.error, refresh: () => setRevision((n) => n + 1) };
}

export function HandoffDraftBlock({
  draft, preview, error, busy, disabled, offline, onRemove, onWhenBusy, onRefresh,
}: {
  draft: HandoffDraft;
  preview?: HandoffPreview;
  error?: unknown;
  busy: boolean;
  disabled: boolean;
  offline: boolean;
  onRemove: () => void;
  onWhenBusy: (choice: HandoffWhenBusy) => void;
  onRefresh: () => void;
}) {
  const { t } = usePrefs();
  const noticeText = useNoticeText();
  const [open, setOpen] = useState(false);
  const review = draft.input.mode === 'review';
  const label = review ? (preview?.readOnlyAvailable ? 'handoff.readOnly' : preview ? 'handoff.review' : 'handoff.reviewPending') : 'handoff.menu';
  const previewError = error instanceof ApiError ? noticeText(error.notice, error.message) : error instanceof Error ? error.message : String(error);
  const status = offline ? t('conn.sendLater') : error != null ? previewError : !preview ? t('common.loading') : null;

  return (
    <div className="handoff-draft">
      <div className="quote-strip">
        <div className={`quote-chip${open ? ' open' : ''}`}>
          <button type="button" className="quote-chip-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
            <Icon name="send" size={13} />
            {t(label)} · @{draft.fromHandle} #{draft.sourceSeq} → @{draft.toHandle}
          </button>
          <button type="button" className="quote-remove" aria-label={t('handoff.remove')} title={t('handoff.remove')} disabled={disabled} onClick={onRemove}>
            <Icon name="x" size={11} />
          </button>
        </div>
        {busy && !review && (
          <select className="handoff-busy" aria-label={t('handoff.sourceAction')} disabled={disabled} value={draft.whenBusy} onChange={(e) => onWhenBusy(e.target.value === 'stop' ? 'stop' : 'wait')}>
            <option value="wait">{t('handoff.waitOption', { handle: draft.fromHandle })}</option>
            <option value="stop">{t('handoff.stopOption', { handle: draft.fromHandle })}</option>
          </select>
        )}
        {status && <span className="handoff-status" role="status">{status}</span>}
        {error != null && !offline && (
          <button type="button" className="link-btn" onClick={onRefresh} disabled={disabled}>{t('handoff.refresh')}</button>
        )}
      </div>
      {preview && open && (
        <div className="handoff-preview">
          {busy && <p>{t('handoff.previewBusy')}</p>}
          {review && !preview.readOnlyAvailable && preview.readOnlyReason && <p>{noticeText(preview.readOnlyReason, '')}</p>}
          {preview.fromWorkspace !== preview.toWorkspace && (
            <dl className="handoff-workspaces">
              <dt>{t('handoff.fromWorkspace')}</dt><dd>{preview.fromWorkspace ?? '—'}</dd>
              <dt>{t('handoff.toWorkspace')}</dt><dd>{preview.toWorkspace ?? '—'}</dd>
            </dl>
          )}
          <pre>{preview.package}</pre>
          {error == null && <button type="button" className="link-btn" onClick={onRefresh} disabled={disabled || offline}>{t('handoff.refresh')}</button>}
        </div>
      )}
    </div>
  );
}

export function HandoffMessage({
  handoff, from, to, messageId, onError,
}: {
  handoff: HandoffMeta;
  from?: AgentWithStatus;
  to?: AgentWithStatus;
  messageId: string;
  onError?: (err: unknown) => void;
}) {
  const t = useT();
  const [releasing, setReleasing] = useState(false);
  const label = handoff.mode === 'review' ? (handoff.readOnly ? 'handoff.readOnly' : 'handoff.review') : 'handoff.menu';
  const summary = <>{t(label)} · @{from?.handle ?? '?'} → @{to?.handle ?? '?'}</>;

  if (handoff.package !== null) {
    return <details className="handoff-record"><summary>{summary}</summary><pre>{handoff.package}</pre></details>;
  }
  return (
    <div className="handoff-record">
      <div>{summary}</div>
      {handoff.state === 'waiting' && <div className="muted">{t(handoff.whenBusy === 'stop' ? 'handoff.waitingStop' : 'handoff.waiting')}</div>}
      {handoff.state === 'confirm' && (
        <div className="handoff-confirm">
          <span>{t('handoff.confirm')}</span>
          <button
            type="button"
            disabled={releasing}
            onClick={() => {
              setReleasing(true);
              void api.releaseHandoff(messageId).catch((err: unknown) => onError?.(err)).finally(() => setReleasing(false));
            }}
          >
            {t('handoff.release')}
          </button>
        </div>
      )}
    </div>
  );
}
