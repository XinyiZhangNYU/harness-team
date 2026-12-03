import { type ComponentProps, memo, useEffect, useMemo, useRef, useState } from 'react';
import Markdown, { type Components, defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { type NoticeCode, noticeCode } from '../../../shared/notices.ts';
import type { AgentWithStatus, DeliveryInfo, Message, MessageIntent } from '../../../shared/protocol.ts';
import { initial } from '../avatar.ts';
import { formatTime, fullTime, splitNotice } from '../format.ts';
import { usePrefs, type TFunc, useNoticeText } from '../i18n.tsx';
import { CITATION_HREF, citationsAsText, extractCitations, localLinkPath } from '../file-citations.ts';
import { AttachmentGrid, FileCitationChip } from './Attachments.tsx';
import { MessageDeliveryChips } from './DeliveryChips.tsx';
import { HandoffMenu, HandoffMessage, type HandoffSelection } from './Handoff.tsx';
import { CopyButton, copyText } from './CopyButton.tsx';
import { Icon } from './Icon.tsx';
import { AgentAvatar, RuntimeBadge } from './RuntimeBadge.tsx';
import { WorkflowProposalCard, WorkflowRunCard, WorkflowStepMessage, type WorkflowActivity } from './Workflow.tsx';
import { ActivityItem, ApprovalCard, MemberQuestionCard, QuotaCard, ResumeCard, SessionChoiceCard } from './RuntimeEvents.tsx';

function statusLabel(t: TFunc, s: Message['status']): string | null {
  return s === 'streaming' ? t('msg.streaming') : s === 'interrupted' ? t('msg.interrupted') : s === 'failed' ? t('msg.failed') : null;
}

const intentLabel = (t: TFunc, i: MessageIntent) => t(`intent.${i}`);

/** Markdown images show their alt text instead of being fetched. */
export const NO_IMAGES: Components = { img: ({ alt }) => (alt ? <span>{alt}</span> : null) };

export { CopyButton, copyText };

/** A code block with a copy button in its top-right corner. */
function CodeBlock({ node: _node, children, ...rest }: ComponentProps<'pre'> & { node?: unknown }) {
  const ref = useRef<HTMLPreElement>(null);
  return (
    <div className="code-block">
      <pre ref={ref} {...rest}>
        {children}
      </pre>
      <CopyButton className="code-copy" label="msg.copyCode" text={() => (ref.current?.textContent ?? '').replace(/\n$/, '')} />
    </div>
  );
}

/** What message bodies render with: no images, copyable code blocks. */
const BODY: Components = { ...NO_IMAGES, pre: CodeBlock };

/** Links to a local file keep their target (`C:/…` and `file:` would otherwise be dropped as unknown schemes). */
const keepLocalLinks = (url: string) => (localLinkPath(url) ? url : defaultUrlTransform(url));

/** A message body; Codex file citations, local paths in code spans and links to local files become file chips (file-citations.ts). */
export function MessageMarkdown({ body, workspace }: { body: string; workspace: string | null | undefined }) {
  const { text, citations } = useMemo(() => extractCitations(body), [body]);
  const components = useMemo<Components>(
    () => ({
      ...BODY,
      a: ({ href, children, node: _node, ...rest }) => {
        const c = href?.startsWith(CITATION_HREF) ? citations[Number(href.slice(CITATION_HREF.length))] : undefined;
        if (c) return <FileCitationChip citation={c} workspace={workspace} />;
        const local = localLinkPath(href);
        if (local) return <FileCitationChip citation={local} workspace={workspace} label={children} />;
        return (
          <a href={href} {...rest}>
            {children}
          </a>
        );
      },
    }),
    [citations, workspace],
  );
  return (
    <Markdown remarkPlugins={[remarkGfm]} components={components} urlTransform={keepLocalLinks}>
      {text}
    </Markdown>
  );
}

/** Notices shown folded to a shorter one. */
const FOLDED_NOTICE: Partial<Record<NoticeCode, NoticeCode>> = {
  'codex.autoReview.approved': 'codex.autoReview.approvedShort',
  'codex.autoReview.denied': 'codex.autoReview.deniedShort',
};

export const MessageItem = memo(function MessageItem(props: {
  message: Message;
  sender?: AgentWithStatus;
  deliveries?: DeliveryInfo[];
  agents?: Record<string, AgentWithStatus>;
  /** The chat's members (who a stopped member's work can be handed to). */
  members?: AgentWithStatus[];
  /** Runtime rows (tool activity, approvals): show the member's avatar in the gutter. */
  showAvatar?: boolean;
  /** Takes back the user's queued message (`edit`: its text goes back to the composer). */
  onWithdraw?: (message: Message, returnToComposer: boolean) => void;
  /** Adds a queued message (the user's, or one a member handed on) to the running turn (as Ctrl+Enter). */
  onSteer?: (message: Message) => void;
  /** The sender's working folder in this chat, when it is not its own (Room.memberWorkspaces). */
  senderWorkspace?: string;
  /** The reply of a running `/compact`. */
  compacting?: boolean;
  onHandoff?: HandoffSelection;
  onActionError?: (err: unknown) => void;
  offline?: boolean;
  /** Goes up when workflow templates change (a proposal card lists them again). */
  templatesRevision?: number;
  compactResume?: boolean;
  workflowActivity?: WorkflowActivity;
}) {
  const { t, locale, userAvatar, userLabel } = usePrefs();
  const noticeText = useNoticeText();
  const { message: m, sender } = props;
  const time = (
    <time dateTime={m.createdAt} title={fullTime(m.createdAt, locale)}>
      {formatTime(m.createdAt, locale)}
    </time>
  );
  const handoffMeta = m.meta?.type === 'handoff' ? m.meta : null;
  const chips = <MessageDeliveryChips message={m} deliveries={props.deliveries} agents={props.agents ?? {}}
    onWithdraw={props.onWithdraw} onSteer={props.onSteer} />;
  if (m.meta?.type === 'withdrawn') {
    return (
      <div className="msg-system" data-seq={m.seq}>
        {t('msg.withdrawn')} {time}
      </div>
    );
  }
  const meta = m.meta?.type === 'chat' ? m.meta : null;

  const noticeMeta = m.meta?.type === 'notice' ? m.meta.notice : null;
  const body = noticeText(noticeMeta, m.body);
  if (m.meta?.type === 'workflowStep') {
    return (
      <article className="msg workflow-step" data-seq={m.seq}>
        <div className="msg-main">
          <header className="msg-head">
            <span className="msg-sender">{t('flow.title')}</span>
            <span className="muted">{t('flow.startedBy', { name: userLabel })}</span>
            <span className="msg-time">{time}</span>
          </header>
          <WorkflowStepMessage meta={m.meta} body={body} to={props.agents?.[m.meta.toAgentId]} />
          {chips}
        </div>
      </article>
    );
  }
  if (m.kind === 'system' && m.meta?.type === 'notice' && m.meta.quota) {
    return <QuotaCard message={m} sender={props.agents?.[m.meta.quota.agentId]} members={props.members ?? []} />;
  }
  if (m.kind === 'system' && m.meta?.type === 'notice' && m.meta.resume) {
    return <ResumeCard message={m} agents={props.agents ?? {}} compact={props.compactResume} />;
  }
  if (m.kind === 'system' && m.meta?.type === 'notice' && m.meta.sessionChoice) {
    return <SessionChoiceCard message={m} sender={props.agents?.[m.meta.sessionChoice.agentId]} />;
  }
  if (m.kind === 'system') {
    // Multi-line notices (native session info: tools, MCP servers, skills…) show one line; the rest is folded.
    // Codex auto-review decisions show the decision and risk; the action and reason are folded.
    const code = noticeCode(noticeMeta);
    const short = code ? FOLDED_NOTICE[code] : undefined;
    const { summary, detail } =
      short && noticeMeta && typeof noticeMeta === 'object' && 'code' in noticeMeta
        ? { summary: noticeText({ ...noticeMeta, code: short }, body), detail: body }
        : splitNotice(body, code === 'session.info');
    return (
      <div className="msg-system" data-seq={m.seq}>
        {detail ? (
          <details className="system-detail">
            <summary>
              {summary} {time}
            </summary>
            <pre>{detail}</pre>
          </details>
        ) : (
          <>
            {summary} {time}
          </>
        )}
      </div>
    );
  }
  if (m.kind === 'activity') return <ActivityItem message={m} sender={sender} showAvatar={props.showAvatar} />;
  if (m.kind === 'approval') return <ApprovalCard message={m} sender={sender} showAvatar={props.showAvatar} />;

  const isUser = m.senderKind === 'user';
  const handoff = m.senderKind === 'agent' && m.kind === 'chat' && m.status !== 'streaming' && m.replyTo !== null && meta?.via !== 'team_mcp' && props.onHandoff && props.members
    ? <HandoffMenu source={m} members={props.members} onSelect={props.onHandoff} fromHandle={sender?.handle ?? '?'} />
    : null;
  const name = isUser ? userLabel : sender ? `${sender.displayName}${sender.deletedAt ? ` ${t('msg.deleted')}` : ''}` : t('msg.unknown');
  const status = props.compacting && m.status === 'streaming' ? t('msg.compacting') : statusLabel(t, m.status);
  return (
    <article className={`msg ${isUser ? 'msg-user' : 'msg-agent'} msg-${m.status}`} data-seq={m.seq}>
      {sender && !isUser ? (
        <AgentAvatar agent={sender} as="div" />
      ) : (
        <div className={`avatar${isUser ? ` avatar-user${userAvatar ? ' has-img' : ''}` : ''}`} aria-hidden="true">
          {isUser && userAvatar ? <img src={userAvatar} alt="" /> : isUser ? initial(name) : '?'}
        </div>
      )}
      <div className="msg-main">
      <header className="msg-head">
        <span className="msg-sender">{name}</span>
        {sender && <span className="msg-handle">@{sender.handle}</span>}
        {sender && <RuntimeBadge agent={sender} billing={m.meta?.type === 'chat' || m.meta?.type === 'notice' ? m.meta.billing : undefined} />}
        <span className="msg-time">{time}</span>
        {meta?.phase === 'commentary' && <span className="badge">{t('msg.update')}</span>}
        {meta?.via === 'team_mcp' && <span className="badge">Team MCP</span>}
        {meta?.intent && meta.intent !== 'chat' && <span className={`badge intent-${meta.intent}`}>{intentLabel(t, meta.intent)}</span>}
        {m.meta?.type === 'command' && <span className="badge badge-command">{t(m.meta.skill ? 'msg.skill' : 'msg.command')}</span>}
        {m.meta?.type === 'scheduled' && (
          <span className="msg-scheduled" title={t('sched.fromTask')} aria-label={t('sched.fromTask')}>
            <Icon name="clock" size={12} />
          </span>
        )}
        {status &&<span className={`msg-status st-${m.status}`}>{status}</span>}
      </header>
      {meta?.questionnaire && <MemberQuestionCard messageId={m.id} {...meta.questionnaire} offline={props.offline} />}
      {!meta?.questionnaire && (body || (!m.attachments?.length && !handoffMeta && m.meta?.type !== 'workflow')) && m.meta?.type !== 'workflowProposal' && (
        <div className={`msg-body markdown${noticeMeta ? ' msg-body-notice' : ''}`}>
          {body ? (
            // react-markdown does not render raw HTML by default. Images are not loaded at all: a same-origin URL would be
            // requested with the session cookie as soon as a member's reply shows (CSP only blocks remote ones).
            <MessageMarkdown body={body} workspace={meta?.cwd ?? props.senderWorkspace ?? sender?.workspace} />
          ) : (
            <span className="muted">…</span>
          )}
          {m.status === 'streaming' && <span className="cursor" aria-hidden="true" />}
        </div>
      )}
      {m.attachments?.length ? <AttachmentGrid roomId={m.roomId} attachments={m.attachments} /> : null}
      {m.meta?.type === 'workflowProposal' && (
        <WorkflowProposalCard roomId={m.roomId} messageId={m.id} originalBody={m.body} proposal={m.meta.proposal} agents={props.agents ?? {}} members={props.members}
          offline={props.offline} onError={props.onActionError} templatesRevision={props.templatesRevision} />
      )}
      {m.meta?.type === 'workflow' && (
        <WorkflowRunCard run={m.meta.run} agents={props.agents ?? {}} members={props.members} offline={props.offline} onError={props.onActionError}
          activity={props.workflowActivity} />
      )}
      {handoffMeta && (
        <HandoffMessage
          handoff={handoffMeta}
          from={props.agents?.[handoffMeta.fromAgentId]}
          to={props.agents?.[handoffMeta.toAgentId]}
          messageId={m.id}
          onError={props.onActionError}
        />
      )}
      {(handoff || (!isUser && body && m.status !== 'streaming')) && (
        <div className="msg-actions">
          {!isUser && body && m.status !== 'streaming' && <CopyButton className="msg-copy msg-action" label="msg.copyReply" text={() => citationsAsText(body)} />}
          {handoff}
        </div>
      )}
      {chips}
      </div>
    </article>
  );
});
