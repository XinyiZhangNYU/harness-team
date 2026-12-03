import { type ReactNode, useState } from 'react';
import type { AttachmentInfo } from '../../../shared/protocol.ts';
import { ATTACH_FILES_EVENT, attachmentUrl, formatBytes, localFile, type DraftAttachment } from '../attachments.ts';
import { citationLabel, citationPath, type FileCitation, looksLikeFolder } from '../file-citations.ts';
import { useT } from '../i18n.tsx';
import { ApiError, api } from '../api.ts';
import { CopyButton } from './CopyButton.tsx';
import { Dialog, errorText } from './Dialog.tsx';
import { HelpTip } from './HelpTip.tsx';
import { Icon } from './Icon.tsx';

/** Attachments of a sent message: image thumbnails (click opens a larger view inside the app) and file cards. */
export function AttachmentGrid({ roomId, attachments }: { roomId: string; attachments: AttachmentInfo[] }) {
  const t = useT();
  const [open, setOpen] = useState<AttachmentInfo | null>(null);
  const images = attachments.filter((a) => a.kind === 'image');
  const files = attachments.filter((a) => a.kind !== 'image');
  return (
    <>
      {images.length > 0 && (
        <div className={`att-grid${images.length === 1 ? ' single' : ''}`}>
          {images.map((a) => (
            <button key={a.id} type="button" className="att-thumb" title={a.name} aria-label={t('attach.open', { name: a.name })} onClick={() => setOpen(a)}>
              <img src={attachmentUrl(a.id)} alt={a.name} loading="lazy" draggable={false} />
              <span className="att-thumb-name">{a.name}</span>
            </button>
          ))}
        </div>
      )}
      {files.length > 0 && (
        <ul className="att-files" aria-label={t('attach.list')}>
          {files.map((a) => (
            <FileCard key={a.id} roomId={roomId} file={a} />
          ))}
        </ul>
      )}
      {open && (
        <Dialog title={open.name} className="lightbox" onClose={() => setOpen(null)}>
          <img src={attachmentUrl(open.id)} alt={open.name} />
          <div className="lightbox-meta muted">
            {open.mime} · {formatBytes(open.size)}
          </div>
        </Dialog>
      )}
    </>
  );
}

function fileLabel(a: { name: string; mime: string }): string {
  if (a.mime === 'application/pdf') return 'PDF';
  const ext = /\.([a-z0-9]{1,8})$/i.exec(a.name)?.[1];
  return ext ? ext.toUpperCase() : '';
}

/**
 * A sent file. In the desktop app: open it with its default program or show it in its folder (programs, scripts and
 * pages are only ever shown in the folder). In a browser: download it.
 */
function FileCard({ roomId, file }: { roomId: string; file: AttachmentInfo }) {
  const t = useT();
  const desktop = window.harnessDesktop?.attachment ? window.harnessDesktop : null;
  const [note, setNote] = useState<string | null>(null);
  const act = async (action: 'open' | 'reveal') => {
    setNote(null);
    try {
      const r = await desktop!.attachment!(action, { roomId, id: file.id, name: file.name });
      if (!r.ok) setNote(r.error === 'missing' ? t('attach.missing') : t('attach.failedOpen'));
      else if (action === 'open' && r.revealed) setNote(t('attach.revealedInstead'));
    } catch {
      setNote(t('attach.failedOpen'));
    }
  };
  const label = fileLabel(file);
  return (
    <li className="att-file" title={file.name}>
      <span className="att-file-icon" aria-hidden="true">
        <Icon name="file" size={20} />
        {label && <span className="att-file-ext">{label.slice(0, 4)}</span>}
      </span>
      <span className="att-file-text">
        <span className="att-file-name">{file.name}</span>
        <span className="att-file-meta muted">{note ?? formatBytes(file.size)}</span>
      </span>
      {desktop ? (
        <span className="att-file-actions">
          <button type="button" className="icon-btn" title={t('attach.openFile')} aria-label={`${t('attach.openFile')} ${file.name}`} onClick={() => void act('open')}>
            <Icon name="external" size={16} />
          </button>
          <button type="button" className="icon-btn" title={t('attach.reveal')} aria-label={`${t('attach.reveal')} ${file.name}`} onClick={() => void act('reveal')}>
            <Icon name="folder" size={16} />
          </button>
        </span>
      ) : (
        <span className="att-file-actions">
          <a className="icon-btn" href={attachmentUrl(file.id)} download={file.name} title={t('attach.download')} aria-label={`${t('attach.download')} ${file.name}`}>
            <Icon name="download" size={16} />
          </a>
        </span>
      )}
    </li>
  );
}

/**
 * A file a member cited in its reply. In the desktop app a click opens it with its default program (programs, scripts
 * and pages are shown in their folder instead); in a browser it is plain text with the full path on hover.
 */
export function FileCitationChip({
  citation,
  workspace,
  label: text,
}: {
  citation: FileCitation;
  workspace: string | null | undefined;
  /** The link text, when the member wrote a Markdown link; otherwise the file name. */
  label?: ReactNode;
}) {
  const t = useT();
  const [note, setNote] = useState<string | null>(null);
  const label = text ?? citationLabel(citation);
  const icon = looksLikeFolder(citation.path) ? 'folder' : 'file';
  const target = citationPath(citation.path, workspace);
  const open = window.harnessDesktop?.localFile;
  const title = note ? `${note}: ${citation.path}` : citation.path;
  if (!open && target && icon === 'file') return <FetchedFileChip path={target} title={citation.path} icon={icon} label={label} />;
  if (!open || !target) {
    return (
      <span className="file-cite" title={title}>
        <Icon name={icon} size={13} />
        {label}
      </span>
    );
  }
  const act = async () => {
    setNote(null);
    try {
      const r = await open('open', target);
      if (!r.ok) setNote(r.error === 'missing' ? t('attach.missing') : t('attach.failedOpen'));
    } catch {
      setNote(t('attach.failedOpen'));
    }
  };
  const menu = window.harnessDesktop?.localFileMenu;
  const onMenu = async () => {
    setNote(null);
    try {
      const r = await menu!(target, citation.start);
      if (!r.ok) setNote(r.error === 'missing' ? t('attach.missing') : t('attach.failedOpen'));
      else if (r.attach) window.dispatchEvent(new CustomEvent<File[]>(ATTACH_FILES_EVENT, { detail: [localFile(r.attach.name, r.attach.data)] }));
    } catch {
      setNote(t('attach.failedOpen'));
    }
  };
  return (
    <button
      type="button"
      className={`file-cite${note ? ' file-cite-failed' : ''}`}
      title={title}
      onClick={() => void act()}
      onContextMenu={
        menu
          ? (e) => {
              e.preventDefault();
              void onMenu();
            }
          : undefined
      }
    >
      <Icon name={icon} size={13} />
      {label}
    </button>
  );
}

/** Text shown in the preview at most; the rest of a longer file is left out. */
const PREVIEW_TEXT_MAX = 400_000;

/**
 * A cited file where this UI cannot open it on the computer itself (a phone, another computer, a browser): a click reads it
 * from the computer and shows it here: an image or text in a dialog, anything else to download.
 */
function FetchedFileChip({ path, title, icon, label }: { path: string; title: string; icon: 'file'; label: ReactNode }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [shown, setShown] = useState<{ name: string; url: string; kind: 'image' | 'text' | 'other'; text?: string; truncated?: boolean; full?: string } | null>(null);
  const name = path.split(/[\\/]/).pop() || path;
  const act = async () => {
    setBusy(true);
    setNote(null);
    try {
      const blob = await api.workspaceFile(path);
      const url = URL.createObjectURL(blob);
      if (blob.type.startsWith('image/')) setShown({ name, url, kind: 'image' });
      else if (blob.type.startsWith('text/')) {
        const text = await blob.text();
        setShown({ name, url, kind: 'text', text: text.slice(0, PREVIEW_TEXT_MAX), truncated: text.length > PREVIEW_TEXT_MAX, full: text });
      } else setShown({ name, url, kind: 'other' });
    } catch (e) {
      setNote(e instanceof ApiError && e.status === 404 ? t('attach.missing') : errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const close = () => {
    if (shown) URL.revokeObjectURL(shown.url);
    setShown(null);
  };
  return (
    <>
      <button type="button" className={`file-cite${note ? ' file-cite-error' : ''}`} title={note ? `${note}: ${title}` : title} disabled={busy} onClick={() => void act()}>
        {busy ? <span className="spinner" /> : <Icon name={icon} size={13} />}
        {label}
        {note && <span className="file-cite-note">{note}</span>}
      </button>
      {shown && (
        <Dialog title={shown.name} className={shown.kind === 'image' ? 'lightbox' : 'file-preview'} onClose={close}>
          {shown.kind === 'image' ? (
            <img src={shown.url} alt={shown.name} />
          ) : shown.kind === 'text' ? (
            <pre className="file-preview-text">
              {shown.text}
              {shown.truncated ? '\n…' : ''}
            </pre>
          ) : null}
          <div className="file-preview-actions">
            {/* The whole file, also the part a long one leaves out of the preview (#18766). */}
            {shown.kind === 'text' && <CopyButton text={() => shown.full ?? shown.text ?? ''} className="file-preview-download" label="msg.copyCode" showLabel />}
            <a className="file-preview-download" href={shown.url} download={shown.name}>
              <Icon name="download" size={16} />
              {t('attach.download')}
            </a>
          </div>
        </Dialog>
      )}
    </>
  );
}

/** Attachments waiting in the composer. */
export function DraftStrip({ drafts, onRemove }: { drafts: DraftAttachment[]; onRemove: (key: string) => void }) {
  const t = useT();
  if (!drafts.length) return null;
  const hasFiles = drafts.some((d) => !d.image);
  return (
    <ul className="draft-strip" aria-label={t('attach.list')}>
      {drafts.map((d) => {
        const thumbnail = d.image && d.state !== 'failed';
        return (
          <li
            key={d.key}
            className={`draft draft-${d.state}${thumbnail ? '' : ' draft-file'}`}
            title={d.error ? `${d.name}: ${d.error}` : `${d.name} · ${formatBytes(d.size)}`}
          >
            {thumbnail ? (
              d.preview ? <img src={d.preview} alt="" /> : <Icon name="image" size={20} />
            ) : (
              <>
                <Icon name="file" size={18} />
                <span className="draft-file-text">
                  <span className="draft-file-name">{d.name}</span>
                  <span className="muted" role={d.state === 'failed' ? 'status' : undefined}>
                    {d.state === 'failed' ? (d.error ?? t('attach.failed')) : formatBytes(d.size)}
                  </span>
                </span>
              </>
            )}
            {d.state === 'uploading' && <span className="draft-veil">{t('attach.uploading')}</span>}
            {d.state === 'checking' && <span className="draft-veil">{t('attach.checking')}</span>}
            <button type="button" className="draft-remove" disabled={d.state === 'removing'} aria-label={t('attach.remove', { name: d.name })} onClick={() => onRemove(d.key)}>
              <Icon name="x" size={12} />
            </button>
          </li>
        );
      })}
      {hasFiles && (
        <li className="draft-help">
          <HelpTip text={t('attach.filesHelp')} />
        </li>
      )}
    </ul>
  );
}
