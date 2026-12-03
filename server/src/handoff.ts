import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { Agent, AgentLanguage, DeliveryState, HandoffMode, Message, MessageStatus, PermissionMode, RuntimeKind } from '../../shared/protocol.ts';
import { L, type NoticeText } from '../../shared/notices.ts';
import { redactText } from './redact.ts';
import { pathKey } from './path-key.ts';

/** The same folder however it is spelled (case, links, trailing separators). */
export function sameFolder(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return pathKey(a) === pathKey(b);
  } catch {
    return false;
  }
}

/**
 * Handing a member's turn to another member (DETAILED_DESIGN §16): what the receiver gets after the user's text. Built
 * only from what the chat recorded (the turn's request, its reply, tool activities) and the working folder's Git state
 * at the time it is sent; never another runtime's hidden state.
 */

export const HANDOFF_PACKAGE_MAX = 8_000;
const REPLY_MAX = 3_000;
/** Each part has its own share, so a long request cannot push out the result or the folder. */
const TASK_MAX = 2_000;
const FILES_MAX = 30;
const FILES_CHARS = 1_200;
const OPEN_MAX = 20;
const GIT_LINES = 20;
const GIT_CHARS = 1_200;
const OPEN_CHARS = 800;
const ATTACH_CHARS = 600;
const GIT_TIMEOUT_MS = 5_000;

/**
 * The runtime mode a read-only review turn runs in; absent = not available. Only modes known to block writes: Claude
 * Code's `plan` is left out until a real run shows it stops file writes and side-effecting commands.
 */
export const READ_ONLY_MODES: Partial<Record<RuntimeKind, PermissionMode>> = {
  codex: 'read-only',
  chat: 'read-only',
};

/**
 * Runtimes without a read-only permission mode that run a read-only review turn on their own read tools only
 * (TurnConfig.readOnlyReview: pi `--tools read,grep,find,ls`).
 */
const READ_ONLY_TOOLS_RUNTIMES: ReadonlySet<RuntimeKind> = new Set<RuntimeKind>(['pi']);

export function readOnlyReason(agent: Agent): NoticeText | null {
  if (READ_ONLY_MODES[agent.runtimeKind] || READ_ONLY_TOOLS_RUNTIMES.has(agent.runtimeKind)) return null;
  return L('@{handle} 的运行时无法保证只读', 'The runtime of @{handle} cannot guarantee read-only', { handle: agent.handle });
}

/**
 * Runtimes that can run one turn in a native session of its own next to the member's (a blind review). Others are
 * not verified for it.
 */
const BLIND_RUNTIMES: ReadonlySet<RuntimeKind> = new Set<RuntimeKind>(['codex', 'claude', 'chat', 'mock']);

export function blindReason(agent: Agent): NoticeText | null {
  if (BLIND_RUNTIMES.has(agent.runtimeKind)) return null;
  return L('@{handle} 的运行时还不能为一次复核单独开会话，不能盲审', 'The runtime of @{handle} cannot open a session of its own for one review yet; it cannot do a blind review', { handle: agent.handle });
}

export interface GitSnapshot {
  head: string;
  status: string;
  diffStat: string;
}

function git(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', ...args],
      { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });
}

const firstLines = (s: string, n: number) => {
  const lines = s.trimEnd().split('\n').filter((l) => l.trim());
  return lines.length <= n ? lines.join('\n') : [...lines.slice(0, n - 1), `… (+${lines.length - n + 1})`, lines.at(-1)!].join('\n');
};

/** HEAD, `status --short` and `diff --stat HEAD` of a folder; null when it is not a Git work tree (or Git is slow). */
export async function gitSnapshot(dir: string | null): Promise<GitSnapshot | null> {
  if (!dir) return null;
  try {
    const head = (await git(['rev-parse', '--short', 'HEAD'], dir)).trim();
    const [status, diffStat] = await Promise.all([git(['status', '--short'], dir), git(['diff', '--stat', 'HEAD'], dir).catch(() => '')]);
    return { head, status: firstLines(status, GIT_LINES), diffStat: firstLines(diffStat, GIT_LINES) };
  } catch {
    return null;
  }
}

export type TurnOutcome = 'running' | 'completed' | 'interrupted' | 'failed' | 'unknown';

export interface PackageInput {
  lang: AgentLanguage;
  mode: HandoffMode;
  readOnly: boolean;
  from: Agent;
  to: Agent;
  /** Seq of the source reply the user picked. */
  seq: number;
  outcome: TurnOutcome;
  /** The request(s) of the turn, oldest first (another member's relay comes after the user's message it answered). */
  triggers: Message[];
  /** The source member's messages of that turn. */
  turn: Message[];
  fromWorkspace: string | null;
  /** Nothing recorded the folder the source turn ran in (older messages). */
  fromWorkspaceUnknown?: boolean;
  toWorkspace: string | null;
  git: GitSnapshot | null;
  /** Text of a message as an agent sees it (notices in its language). */
  text: (m: Message) => string;
  /** Where the receiver can open a message's attachments (name and path). */
  attachments: (m: Message) => string[];
  label: (m: Message) => string;
  /** false: no "take over / review" line (a workflow step says what to do itself). */
  instruction?: boolean;
  /**
   * A blind review: the source member is not named, and its reply and unfinished items are left out (what changed, the
   * folder and the Git state stay).
   */
  blind?: boolean;
}

/** `@` written full-width so quoted text wakes nobody. */
const quiet = (s: string) => s.replace(/@/g, '＠');
const quote = (s: string) => s.split('\n').map((l) => `> ${l}`).join('\n');
const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`);
/** Lines up to `max` characters in all; the rest (of `total`) counted. */
const fitLines = (lines: string[], max: number, total = lines.length): string[] => {
  const out: string[] = [];
  let n = 0;
  for (const [i, l] of lines.entries()) {
    if (n + l.length + 1 > max) return [...out, `… (+${total - i})`];
    out.push(l);
    n += l.length + 1;
  }
  return total > lines.length ? [...out, `… (+${total - lines.length})`] : out;
};

export function buildHandoffPackage(p: PackageInput): string {
  const zh = p.lang === 'zh';
  const from = p.blind ? (zh ? '上一步的成员' : 'the previous member') : `＠${p.from.handle}`;
  const outcome = {
    running: zh ? '仍在进行' : 'still running',
    completed: zh ? '已完成' : 'completed',
    interrupted: zh ? '已中断' : 'interrupted',
    failed: zh ? '失败' : 'failed',
    unknown: zh ? '结果未知（应用在回合中停止）' : 'outcome unknown (the app stopped during it)',
  }[p.outcome];
  const out: string[] = [];
  const seq = p.blind ? '' : `#${p.seq}${zh ? '，' : ', '}`;
  out.push(zh ? `—— 交接内容：${from} 在本群的回合（${seq}${outcome}）——` : `—— Handoff: the turn of ${from} in this chat (${seq}${outcome}) ——`);
  if (p.instruction === false) {
    // The workflow step's own prompt says what to do.
  } else if (p.mode === 'takeover') {
    out.push(zh ? `请接手 ${from} 的这项工作：先检查工作目录的当前状态，再继续完成。` : `Take over this work from ${from}: check the current state of the working folder first, then finish it.`);
  } else if (p.readOnly) {
    out.push(
      zh
        ? `请复核 ${from} 的这项工作并给出意见。本回合是只读的，不要修改文件。`
        : `Review this work of ${from} and give your findings. This turn is read-only; do not change files.`,
    );
  } else {
    out.push(zh ? `请复核 ${from} 的这项工作并给出意见。` : `Review this work of ${from} and give your findings.`);
  }

  if (p.triggers.length) {
    out.push('', zh ? '原始任务：' : 'Original task:');
    const each = Math.max(300, Math.floor(TASK_MAX / p.triggers.length));
    for (const m of p.triggers) {
      out.push(`${p.label(m)} (#${m.seq})`, quote(quiet(clip(p.text(m).trim() || '…', each))));
      const files = p.attachments(m);
      if (files.length) out.push(zh ? '  附件：' : '  Attachments:', ...fitLines(files.map((f) => `  - ${clip(f, 300)}`), ATTACH_CHARS));
    }
  }

  const files = [
    ...new Set(p.turn.flatMap((m) => (m.meta?.type === 'activity' && m.meta.activity === 'fileChange' ? (m.meta.files ?? []).map((f) => f.path) : []))),
  ];
  if (files.length) {
    const shown = fitLines(files.slice(0, FILES_MAX).map((f) => `- \`${clip(f, 200)}\``), FILES_CHARS, files.length);
    out.push('', zh ? `${from} 在这个回合改动的文件：` : `Files ${from} changed in this turn:`, ...shown);
  }

  const plan = [...p.turn].reverse().find((m) => m.meta?.type === 'activity' && m.meta.activity === 'plan');
  const open = !p.blind && plan?.meta?.type === 'activity' ? (plan.meta.detail ?? '').split('\n').filter((l) => l.trim() && !/^\s*(-\s*)?\[x\]/i.test(l)) : [];
  if (open.length) {
    const shown = fitLines(open.slice(0, OPEN_MAX).map((l) => `- ${quiet(clip(l.trim().replace(/^-\s*/, ''), 200))}`), OPEN_CHARS, open.length);
    out.push('', zh ? '未完成事项：' : 'Unfinished items:', ...shown);
  }

  // The folder and the Git state have their own room: a long task or file list does not push them out.
  const place: string[] = [];
  if (p.fromWorkspaceUnknown) {
    place.push(
      '',
      zh ? `${from} 当时的工作目录未知（没有记录），改动文件前请先向用户确认。` : `The folder ${from} worked in is unknown (not recorded); ask the user before changing files.`,
    );
  } else if (p.fromWorkspace) {
    const same = p.toWorkspace !== null && sameFolder(p.toWorkspace, p.fromWorkspace);
    const dir = clip(p.fromWorkspace, 300);
    // A blind review is not given a path that may carry the member's name when its own folder is the same one.
    if (p.blind && same) place.push('', zh ? `${from} 的工作目录与你的相同。` : `${from} worked in your folder.`);
    else place.push('', zh ? `${from} 的工作目录：${dir}${same ? '（与你的相同）' : '（与你的不同）'}` : `Working folder of ${from}: ${dir}${same ? ' (same as yours)' : ' (not yours)'}`);
  }
  if (p.git) {
    place.push(zh ? `Git：HEAD ${p.git.head}，交接时的状态：` : `Git: HEAD ${p.git.head}; state at the handoff:`);
    const status = clip(p.git.status, GIT_CHARS) || (zh ? '（没有未提交的改动）' : '(no uncommitted changes)');
    place.push('```', status, ...(p.git.diffStat ? ['', clip(p.git.diffStat, Math.max(200, GIT_CHARS - status.length))] : []), '```');
  }
  const where = place.length ? `\n${place.join('\n')}` : '';

  const reply = p.blind ? undefined : [...p.turn].reverse().find((m) => m.kind === 'chat' && m.meta?.type !== 'activity' && m.meta?.type !== 'approval' && p.text(m).trim());
  // The last reply and the folder have their room first; what comes before them is shortened to fit.
  const head = out.join('\n');
  const tail = reply
    ? (zh ? `\n\n${from} 最后的回复（#${reply.seq}）：\n` : `\n\nLast reply of ${from} (#${reply.seq}):\n`) + quote(quiet(clip(p.text(reply).trim(), REPLY_MAX)))
    : '';
  return clip(redactText(clip(head, HANDOFF_PACKAGE_MAX - where.length - tail.length) + where + tail), HANDOFF_PACKAGE_MAX);
}

/** Identifies a package (the preview's `snapshot`). */
export const packageSnapshot = (pkg: string) => createHash('sha256').update(pkg).digest('hex').slice(0, 16);

export interface HandoffSource {
  /** The member reply the user picked (a plan-limit notice for the quota handoff). */
  msg: Message;
  from: Agent;
  triggers: Message[];
  turn: Message[];
  outcome: TurnOutcome;
}

/** How a turn ended, from the deliveries it answered (or, without any, the picked message's own status). */
export function turnOutcome(states: DeliveryState[], status: MessageStatus): TurnOutcome {
  const open = (s: DeliveryState) => s === 'queued' || s === 'held' || s === 'dispatched' || s === 'accepted';
  if (states.some(open)) return 'running';
  if (states.includes('unknown')) return 'unknown';
  if (states.includes('failed')) return 'failed';
  if (states.includes('interrupted')) return 'interrupted';
  if (states.length) return 'completed';
  if (status === 'streaming') return 'running';
  if (status === 'failed') return 'failed';
  if (status === 'interrupted') return 'interrupted';
  return 'completed';
}
