import { type NoticeLang, renderNotice } from '../../../shared/notices.ts';
import type { AgentWithStatus, DeliveryInfo, Message } from '../../../shared/protocol.ts';
import { usePrefs, type TFunc } from '../i18n.tsx';
import { Icon } from './Icon.tsx';

function stageTitle(d: DeliveryInfo, t: TFunc, locale: string, lang: NoticeLang): string {
  const at = (iso: string) => new Date(iso).toLocaleString(locale, { hourCycle: 'h23' });
  const rows = [
    `${t('delivery.t.stored')}: ${at(d.createdAt)}`,
    d.dispatchedAt && `${t('delivery.t.dispatched')}: ${at(d.dispatchedAt)}`,
    d.acceptedAt && `${t('delivery.t.accepted')}: ${at(d.acceptedAt)}`,
    d.repliedAt && `${t('delivery.t.replied')}: ${at(d.repliedAt)}`,
    d.finishedAt && `${t('delivery.t.finished')}: ${at(d.finishedAt)}`,
    d.hop > 0 && t('delivery.t.hop', { n: d.hop }),
    d.errorNotice ? renderNotice(d.errorNotice, lang) : d.error,
  ];
  return rows.filter(Boolean).join('\n');
}

const WAITING = new Set<DeliveryInfo['state']>(['queued', 'held']);

/** The same per-message actions are available in history and in the queue above the composer. */
export function MessageDeliveryChips({ message, deliveries, agents, onWithdraw, onSteer, compact }: {
  message: Message;
  deliveries?: DeliveryInfo[];
  agents: Record<string, AgentWithStatus>;
  onWithdraw?: (message: Message, edit: boolean) => void;
  onSteer?: (message: Message) => void;
  /** Icon-only actions (the queue above the composer). */
  compact?: boolean;
}) {
  if (!deliveries?.length) return null;
  const handoff = message.meta?.type === 'handoff';
  const relay = message.senderKind === 'agent' && message.kind === 'chat' && (!message.meta || message.meta.type === 'chat');
  return <DeliveryChips deliveries={deliveries} agents={agents} withdrawOnly={handoff} relay={relay} compact={compact}
    onWithdraw={(message.senderKind === 'user' || relay) && onWithdraw ? (edit) => onWithdraw(message, edit) : undefined}
    onSteer={(message.senderKind === 'user' || message.senderKind === 'agent') && !handoff && message.meta?.type !== 'command' && onSteer
      ? () => onSteer(message) : undefined} />;
}

/**
 * Per-recipient push delivery stages for one source message. With `onWithdraw` (the user's own message), copies still
 * queued can be taken back: all of it with its text back in the composer when nobody had it yet, else only the
 * queued copies.
 */
export function DeliveryChips(props: {
  deliveries: DeliveryInfo[];
  agents: Record<string, AgentWithStatus>;
  onWithdraw?: (edit: boolean) => void;
  withdrawOnly?: boolean;
  relay?: boolean;
  /** Adds the message to the running turn: offered while a member it waits for is working. */
  onSteer?: () => void;
  compact?: boolean;
}) {
  const { t, locale, lang } = usePrefs();
  const waiting = props.deliveries.some((d) => WAITING.has(d.state));
  const untouched = props.deliveries.every((d) => WAITING.has(d.state) || d.state === 'skipped');
  const withdraw = props.onWithdraw;
  const steer = props.onSteer;
  const steerable = props.deliveries.some((d) => {
    const a = props.agents[d.agentId];
    return d.state === 'queued' && !!a?.steerIn?.includes(d.roomId);
  });
  // Compact: the action's name becomes its tooltip and accessible name.
  const action = (icon: 'enter' | 'edit' | 'x', label: string, onClick: () => void) =>
    props.compact ? (
      <button type="button" className="chip chip-action chip-icon" onClick={onClick} title={label} aria-label={label}>
        <Icon name={icon} size={13} />
      </button>
    ) : (
      <button type="button" className="chip chip-action" onClick={onClick}>
        <Icon name={icon} size={12} />
        {label}
      </button>
    );
  return (
    <div className={`delivery-chips${props.compact ? ' is-compact' : ''}`}>
      {props.deliveries.map((d) => (
        <span key={d.id} className={`chip chip-${d.state}`} title={stageTitle(d, t, locale, lang)}>
          @{props.agents[d.agentId]?.handle ?? '?'} · {t(`delivery.${d.state}`)}
        </span>
      ))}
      {steer && steerable && action('enter', t('msg.steer'), steer)}
      {withdraw && waiting && (
        <>
          {(untouched || props.relay) && !props.withdrawOnly && action('edit', t(props.relay ? 'msg.editQueuedCopy' : 'msg.withdrawEdit'), () => withdraw(true))}
          {action('x', t(untouched && !props.relay ? 'msg.withdraw' : 'msg.cancelQueued'), () => withdraw(false))}
        </>
      )}
    </div>
  );
}
