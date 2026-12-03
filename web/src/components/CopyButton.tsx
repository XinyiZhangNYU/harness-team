import { useEffect, useState } from 'react';
import { usePrefs } from '../i18n.tsx';
import { Icon } from './Icon.tsx';

/** Copies text from a click; falls back to a selection copy where the Clipboard API is refused (embedded views). */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const back = document.activeElement as HTMLElement | null;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
    document.body.appendChild(ta);
    ta.select();
    try {
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      ta.remove();
      back?.focus();
    }
  }
}

/**
 * An icon button that copies `text()`; shows a tick for a moment after it worked. `showLabel`: the label is written next to
 * the icon (a text button).
 */
export function CopyButton({ text, className, label, showLabel }: { text: () => string; className: string; label: 'msg.copyCode' | 'msg.copyReply' | 'share.copy' | 'update.copy' | 'project.copyFolder'; showLabel?: boolean }) {
  const { t } = usePrefs();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(id);
  }, [copied]);
  const title = t(copied ? 'msg.copied' : label);
  return (
    <button
      type="button"
      className={`${className}${copied ? ' copied' : ''}`}
      onClick={() => void copyText(text()).then((ok) => ok && setCopied(true))}
      title={title}
      aria-label={title}
    >
      <Icon name={copied ? 'check' : 'copy'} size={showLabel ? 16 : 14} />
      {showLabel && title}
    </button>
  );
}
