import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import type { AgentLanguage, TerminalTab } from '../../../shared/protocol.ts';
import type { Core, TeamIdentity } from '../core.ts';
import { redactText } from '../redact.ts';
import { checkCommand } from '../terminal/command-check.ts';
import { TerminalError } from '../terminal/terminals.ts';

/**
 * Members' terminal tools (docs/TERMINAL_DESIGN.md §4–5), offered with the Team tools to every member (API members in
 * their tool list, runtime members over Team MCP): the same tools, approvals and rules for all. Members type only into
 * tabs they opened and the user has not typed in; every command is checked first and, unless the member is in full
 * access, waits for the user's approval on a card naming the tab, folder and command. Reading needs no approval;
 * what is read is redacted and capped. A member that may not run commands (restricted, or an API member that does not
 * write) gets the reading tools only.
 */

export const TERMINAL_TOOL_NAMES = ['terminal_list', 'terminal_read', 'terminal_open', 'terminal_run', 'terminal_keys', 'terminal_close'] as const;
export type TerminalToolName = (typeof TERMINAL_TOOL_NAMES)[number];
const READING: TerminalToolName[] = ['terminal_list', 'terminal_read'];

export function isTerminalTool(name: string): name is TerminalToolName {
  return (TERMINAL_TOOL_NAMES as readonly string[]).includes(name);
}

export interface TerminalToolInfo {
  name: TerminalToolName;
  description: string;
  inputSchema: object;
  annotations: { title: string; readOnlyHint: boolean };
}

const OUTPUT_MAX = 20_000;

export function terminalToolDefs(lang: AgentLanguage, runs: boolean): TerminalToolInfo[] {
  const t = (zh: string, en: string) => (lang === 'en' ? en : zh);
  const tab = { type: 'string', description: t('标签 ID（terminal_list 或 terminal_run 返回的）', 'Tab id (as terminal_list or terminal_run returned it)') };
  const all: TerminalToolInfo[] = [
    {
      name: 'terminal_list',
      description: t(
        '列出本群终端面板里的标签：标题、Shell、目录、谁开的、是否在运行命令、你能否在里面继续运行命令。',
        'List the tabs of the chat’s terminal panel: title, shell, folder, who opened it, whether a command is running, and whether you can run your next command in it.',
      ),
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { title: t('列出终端标签', 'List terminal tabs'), readOnlyHint: true },
    },
    {
      name: 'terminal_read',
      description: t(
        '读取一个终端标签显示的文字（用户开的也可以读）：最近若干行，或包含某段文字的行。用来看开发服务器日志、长命令的进度。',
        'Read what a terminal tab shows (the user’s tabs too): its last lines, or the lines holding some text. Use it for dev server logs or the progress of a long command.',
      ),
      inputSchema: {
        type: 'object',
        properties: {
          tab_id: tab,
          lines: { type: 'integer', minimum: 1, maximum: 1000, description: t('最多多少行，默认 100', 'At most this many lines (default 100)') },
          query: { type: 'string', maxLength: 200, description: t('只返回包含这段文字的行（不分大小写）', 'Only the lines holding this text (any case)') },
        },
        required: ['tab_id'],
        additionalProperties: false,
      },
      annotations: { title: t('读取终端', 'Read a terminal'), readOnlyHint: true },
    },
    {
      name: 'terminal_open',
      description: t(
        '在本群终端面板里开一个新标签（用户设置的终端 Shell，从群的项目目录或你的工作目录启动）。一般直接用 terminal_run 即可，它会自动开标签。',
        'Open a new tab in the chat’s terminal panel (the user’s terminal shell, starting in the chat’s project folder or your own). Usually just call terminal_run, which opens one.',
      ),
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', maxLength: 60, description: t('标签标题，用户在审批卡上看到它', 'The tab’s title, shown to the user on approval cards') },
          cwd: { type: 'string', maxLength: 1000, description: t('起始目录：群的项目目录或你的工作目录（或其中的子目录）', 'Where it starts: the chat’s project folder or your own (or a folder in them)') },
        },
        additionalProperties: false,
      },
      annotations: { title: t('打开终端标签', 'Open a terminal tab'), readOnlyHint: false },
    },
    {
      name: 'terminal_run',
      description: t(
        '在用户能看见的终端面板里运行一行命令，等它结束（返回退出码和输出）、出现指定文字，或超时（之后继续运行，用 terminal_read 看）。适合开发服务器、日志、watch、需要用户看着的长命令；一次性的命令用你自己的命令工具。' +
          '不给 tab_id 时开新标签。只能在你自己开、用户没输入过的标签里运行。除完全访问外，每条命令都要用户在群里批准。' +
          'PowerShell 终端只接受字面写出的命令（命令、参数、词、数字、重定向、分号、$env:名称 = \'值\'），不能用变量、管道、括号、注释；复杂的写成脚本文件再运行。',
        'Run one command line in the terminal panel the user sees, and wait for it to finish (exit code and output), for some text to appear, or for the timeout (it then keeps running: see it with terminal_read). For dev servers, logs, watch and long commands the user should see; use your own command tool for one-off commands. ' +
          'Without tab_id it opens a new tab. It runs only in tabs you opened that the user has not typed in. Unless you have full access, every command waits for the user’s approval in the chat. ' +
          "The PowerShell terminal takes literal command lines only (commands, parameters, words, numbers, redirections, ';', $env:NAME = 'value'): no variables, pipes, parentheses or comments; put scripting in a script file and run that.",
      ),
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', maxLength: 4000, description: t('一行命令', 'One command line') },
          tab_id: { ...tab, description: t('在这个标签里运行（你开的）；不给则开新标签', 'Run in this tab (one you opened); omit it for a new tab') },
          title: { type: 'string', maxLength: 60, description: t('新标签的标题', 'Title of a new tab') },
          cwd: { type: 'string', maxLength: 1000, description: t('新标签的起始目录（不能和 tab_id 一起用）', 'Where a new tab starts (not with tab_id)') },
          timeout_seconds: { type: 'integer', minimum: 1, maximum: 600, description: t('最多等多少秒，默认 60', 'How long to wait at most, in seconds (default 60)') },
          wait_for: { type: 'string', maxLength: 200, description: t('输出里出现这段文字就返回（如 "ready"），命令继续运行', 'Return once the output holds this text (such as "ready"); the command keeps running') },
        },
        required: ['command'],
        additionalProperties: false,
      },
      annotations: { title: t('在终端运行命令', 'Run a command in the terminal'), readOnlyHint: false },
    },
    {
      name: 'terminal_keys',
      description: t(
        '向你开的标签发送按键：ctrl+c（停止正在运行的命令）、enter、esc、tab、up、down、left、right、backspace；也可以发单个字母或数字（回答 y/n 之类的提问，需要用户批准，完全访问除外）。',
        'Send keys to a tab you opened: ctrl+c (stop the running command), enter, esc, tab, up, down, left, right, backspace; or single letters or digits (to answer a y/n question; these wait for the user’s approval unless you have full access).',
      ),
      inputSchema: {
        type: 'object',
        properties: {
          tab_id: tab,
          keys: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', maxLength: 12 } },
        },
        required: ['tab_id', 'keys'],
        additionalProperties: false,
      },
      annotations: { title: t('发送按键', 'Send keys'), readOnlyHint: false },
    },
    {
      name: 'terminal_close',
      description: t('停止并关闭你开的一个标签（连同里面运行的程序）。', 'Stop and close a tab you opened (with what runs in it).'),
      inputSchema: { type: 'object', properties: { tab_id: tab }, required: ['tab_id'], additionalProperties: false },
      annotations: { title: t('关闭终端标签', 'Close a terminal tab'), readOnlyHint: false },
    },
  ];
  return runs ? all : all.filter((x) => READING.includes(x.name));
}

const ARGS = {
  terminal_list: z.object({}).strict(),
  terminal_read: z.object({ tab_id: z.string().min(1).max(100), lines: z.number().int().min(1).max(1000).optional(), query: z.string().max(200).optional() }).strict(),
  terminal_open: z.object({ title: z.string().max(60).optional(), cwd: z.string().max(1000).optional() }).strict(),
  terminal_run: z
    .object({
      command: z.string().max(4000),
      tab_id: z.string().min(1).max(100).optional(),
      title: z.string().max(60).optional(),
      cwd: z.string().max(1000).optional(),
      timeout_seconds: z.number().int().min(1).max(600).optional(),
      wait_for: z.string().min(1).max(200).optional(),
    })
    .strict(),
  terminal_keys: z.object({ tab_id: z.string().min(1).max(100), keys: z.array(z.string().min(1).max(12)).min(1).max(20) }).strict(),
  terminal_close: z.object({ tab_id: z.string().min(1).max(100) }).strict(),
};

const KEYS: Record<string, string> = {
  'ctrl+c': '\x03',
  enter: '\r',
  esc: '\x1b',
  tab: '\t',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  backspace: '\x7f',
};

type Result = { text: string; isError: boolean; result?: unknown };

class ToolRefusal extends Error {}

/** `dir` is inside one of `roots` (Windows: any case). */
function within(dir: string, roots: string[]): boolean {
  const real = (p: string) => {
    try {
      return realpathSync.native(p);
    } catch {
      return resolve(p);
    }
  };
  const d = real(dir);
  return roots.some((r) => {
    const rel = relative(process.platform === 'win32' ? real(r).toLowerCase() : real(r), process.platform === 'win32' ? d.toLowerCase() : d);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  });
}

export async function runTerminalTool(core: Core, id: TeamIdentity, name: string, raw: unknown, signal?: AbortSignal): Promise<Result> {
  const lang = core.teamLanguage(id);
  const t = (zh: string, en: string) => (lang === 'en' ? en : zh);
  const fail = (text: string): Result => ({ text, isError: true });
  const terminals = core.terminals;
  if (!terminals) return fail(t('这台电脑上的 Harness Team 没有终端功能', 'Terminals are not available in this Harness Team'));
  if (!isTerminalTool(name)) return fail(`unknown tool: ${name}`);
  const target = core.terminalTarget(id);
  if ('refused' in target) {
    return fail(target.refused === 'gone' ? t('你已不在这个群聊中', 'You are no longer in this chat') : t('终端工具只能在群聊的回合中使用', 'The terminal tools work only during a turn in the chat'));
  }
  if (!target.runs && !READING.includes(name)) return fail(t('你不能在终端里运行命令，只能读取', 'You may not run commands in the terminal, only read it'));
  const parsed = ARGS[name].safeParse(raw ?? {});
  if (!parsed.success) return fail('invalid arguments: ' + parsed.error.issues.map((i) => `${i.path.join('.') || '(args)'} ${i.message}`).join('; '));
  const args = parsed.data as Record<string, unknown>;
  const turn = target.signal;
  const both = signal ? AbortSignal.any([signal, turn]) : turn;
  const ok = (result: unknown): Result => ({ text: JSON.stringify(result, null, 2), isError: false, result });
  const handleOf = (tab: TerminalTab) => (tab.owner.kind === 'user' ? 'user' : tab.owner.agentId === id.agentId ? 'you' : `@${core.handleOfAgent(tab.owner.agentId)}`);
  const why = (r: ReturnType<typeof terminals.reusable>) =>
    ({
      notYours: t('这个标签不是你开的，不能在里面输入；不给 tab_id 就会开新标签', 'You did not open this tab, so you cannot type into it; omit tab_id to open a new one'),
      userTyped: t('用户在这个标签里输入过，分不清你的命令会不会和用户写的内容拼在一起；请另开一个标签', 'The user has typed in this tab, so your command could merge with what they wrote; open a new tab'),
      running: t('这个标签里的命令还在运行：用 terminal_read 看进度，或另开一个标签', 'A command is still running in this tab: watch it with terminal_read, or open a new tab'),
      exited: t('这个标签的 Shell 已经退出，请另开一个标签', 'This tab’s shell has exited: open a new tab'),
      noMarks: t('这个标签的 Shell 报告不了命令何时结束，不能在里面运行命令', 'This tab’s shell cannot report when a command ends, so you cannot run commands in it'),
      ok: '',
    })[r];
  const ask = async (title: string, detail: string): Promise<string | null> => {
    if (!target.asks) return null;
    const d = await core.askInTurn(id, { name, title, detail, reason: '', options: ['allow', 'deny'] }, signal);
    if (d === 'allow' || d === 'allow_session' || d === 'allow_always') return null;
    if (d === 'noTurn') return t('终端工具只能在群聊的回合中使用', 'The terminal tools work only during a turn in the chat');
    if (d === 'cancelled') return t('回合已结束，没有运行', 'The turn ended; nothing was run');
    return t('用户拒绝了，没有运行', 'The user declined; nothing was run');
  };
  const startDir = (cwd: unknown): string => {
    if (!target.roots.length) throw new ToolRefusal(t('这个群没有项目目录，你也没有工作目录，请用户先设置', 'This chat has no project folder and you have no folder of your own: ask the user to set one'));
    if (typeof cwd !== 'string' || !cwd) return target.roots[0]!;
    const dir = isAbsolute(cwd) ? cwd : resolve(target.roots[0]!, cwd);
    if (!within(dir, target.roots)) throw new ToolRefusal(t('起始目录只能是群的项目目录或你的工作目录（或其中的子目录）', 'A tab can only start in the chat’s project folder or your own (or a folder in them)'));
    return dir;
  };
  try {
    switch (name) {
      case 'terminal_list':
        return ok({
          tabs: terminals.list(id.roomId).map((tab) => ({
            tab_id: tab.id,
            title: tab.title,
            shell: tab.shell,
            cwd: tab.cwd,
            opened_by: handleOf(tab),
            running: tab.running,
            ...(tab.exitCode !== undefined ? { exited: tab.exitCode } : {}),
            you_can_run_here: terminals.reusable(id.roomId, tab.id, id.agentId) === 'ok',
          })),
        });
      case 'terminal_read': {
        const text = await terminals.readText(id.roomId, args.tab_id as string, { lines: (args.lines as number) ?? 100, ...(args.query ? { query: args.query as string } : {}) });
        return ok({ tab_id: args.tab_id, text: cap(redactText(text)) });
      }
      case 'terminal_open': {
        const cwd = startDir(args.cwd);
        const tab = await terminals.open(id.roomId, { cwd, ...(args.title ? { title: args.title as string } : {}), owner: { kind: 'agent', agentId: id.agentId } });
        await terminals.waitForPrompt(id.roomId, tab.id, 20_000, both);
        return ok({ tab_id: tab.id, title: tab.title, shell: tab.shell, cwd: tab.cwd });
      }
      case 'terminal_run': {
        const command = (args.command as string).trim();
        const tabId = args.tab_id as string | undefined;
        if (tabId && args.cwd) return fail(t('cwd 只用于新标签，不能和 tab_id 一起用（要换目录就在命令里先 cd）', 'cwd is for a new tab and cannot go with tab_id (start the command with cd to run elsewhere)'));
        let tab = tabId ? terminals.list(id.roomId).find((x) => x.id === tabId) : undefined;
        if (tabId && !tab) return fail(t('没有这个终端标签', 'No such terminal tab'));
        if (tab) {
          const r = terminals.reusable(id.roomId, tab.id, id.agentId);
          if (r !== 'ok') return fail(why(r));
        }
        const shell = tab ? (await terminals.shells()).find((s) => s.id === tab!.shell) : await terminals.forAgents();
        if (!shell) return fail(t('没有可用的终端', 'No terminal shell is available'));
        // Where it runs: the folder the tab's shell is in now (its last prompt), or where a new tab starts.
        const cwd = tab ? terminals.cwdOf(id.roomId, tab.id) : startDir(args.cwd);
        const checked = await checkCommand(shell, command);
        if (!checked.ok) return fail(lang === 'en' ? checked.reason.en : checked.reason.zh);
        const title = tab?.title ?? ((args.title as string | undefined)?.trim() || shell.label);
        // The shell members get when the chosen one cannot run their commands (Command Prompt, WSL).
        const selected = await terminals.selected();
        const chosen = (await terminals.shells()).find((s) => s.id === selected);
        const instead = !tab && chosen && chosen.id !== shell.id ? t(`（所选的 ${chosen.label} 不支持成员运行命令，改用 ${shell.label}）`, ` (the chosen ${chosen.label} cannot run members’ commands; ${shell.label} instead)`) : '';
        const refused = await ask(
          t('在终端运行命令', 'Run a command in the terminal'),
          t(
            `标签：${title}${tab ? '' : '（新开）'}\nShell：${shell.label}${instead}\n目录：${cwd}\n${command}`,
            `Tab: ${title}${tab ? '' : ' (new)'}\nShell: ${shell.label}${instead}\nFolder: ${cwd}\n${command}`,
          ),
        );
        if (refused) return fail(refused);
        if (!tab) {
          tab = await terminals.open(id.roomId, { cwd, title, owner: { kind: 'agent', agentId: id.agentId }, shellId: shell.id });
          if (!(await terminals.waitForPrompt(id.roomId, tab.id, 20_000, both))) return fail(t('终端没有就绪，命令没有运行', 'The terminal did not get ready; the command was not run'));
        } else if (terminals.reusable(id.roomId, tab.id, id.agentId) !== 'ok') {
          // Typed into or busy while the user decided.
          return fail(why(terminals.reusable(id.roomId, tab.id, id.agentId)));
        }
        const r = await terminals.runCommand(id.roomId, tab.id, command, {
          timeoutMs: ((args.timeout_seconds as number) ?? 60) * 1000,
          ...(args.wait_for ? { waitFor: args.wait_for as string } : {}),
          signal: both,
          member: true,
          expectCwd: cwd,
        });
        if (r.userTyped !== undefined && !r.finished && !r.closed && !r.stopped && r.output === '') {
          return fail(why(r.userTyped ? 'userTyped' : 'running'));
        }
        if (r.movedTo !== undefined) {
          return fail(
            t(
              `没有运行：标签现在的目录${r.movedTo ? `是 ${r.movedTo}` : '无法确认'}，和用户批准的 ${cwd} 不同。请重新调用 terminal_run，让用户按现在的目录批准`,
              `Not run: the tab's folder is now ${r.movedTo || 'unknown'}, not ${cwd} as the user approved. Call terminal_run again so the user approves it for the folder it is in now`,
            ),
          );
        }
        if (r.closed) return fail(t('标签被关闭了，命令随之结束', 'The tab was closed; the command ended with it'));
        if (r.stopped) return fail(t('回合已停止，命令已中断', 'The turn was stopped; the command was interrupted'));
        return ok({
          tab_id: tab.id,
          title: tab.title,
          finished: r.finished,
          ...(r.exitCode !== undefined ? { exit_code: r.exitCode } : {}),
          ...(r.seen !== undefined ? { saw_wait_for: r.seen } : {}),
          ...(r.finished ? {} : { note: t('命令还在运行，用 terminal_read 看后续输出，用 terminal_keys 发 ctrl+c 停止', 'The command is still running: read on with terminal_read, stop it with ctrl+c through terminal_keys') }),
          output: cap(redactText(r.output)),
        });
      }
      case 'terminal_keys': {
        const tabId = args.tab_id as string;
        const tab = terminals.list(id.roomId).find((x) => x.id === tabId);
        if (!tab) return fail(t('没有这个终端标签', 'No such terminal tab'));
        const r = terminals.reusable(id.roomId, tabId, id.agentId);
        if (r === 'notYours' || r === 'userTyped' || r === 'exited') return fail(why(r));
        // Keys are for a program your command started (stopping it, answering it), not for the shell's prompt.
        const idle = t('这个标签里没有你的命令在运行；按键只能发给你的命令启动的程序（要运行新命令请用 terminal_run）', 'No command of yours is running in this tab: keys only go to a program your command started (run a new command with terminal_run)');
        if (!terminals.busy(id.roomId, tabId)) return fail(idle);
        const keys = (args.keys as string[]).map((k) => k.toLowerCase());
        let data = '';
        let printable = false;
        for (const k of keys) {
          if (KEYS[k] !== undefined) data += KEYS[k];
          else if (/^[a-z0-9]$/.test(k)) {
            data += k;
            printable = true;
          } else return fail(t(`不认识的按键：${k}`, `Unknown key: ${k}`));
        }
        // Ctrl+C (and Esc) stop or back out at once; any other key can answer or submit, so it waits for approval like a command.
        if (keys.some((k) => k !== 'ctrl+c' && k !== 'esc') || printable) {
          const refused = await ask(t('向终端发送按键', 'Send keys to the terminal'), t(`标签：${tab.title}\n按键：${keys.join(' ')}`, `Tab: ${tab.title}\nKeys: ${keys.join(' ')}`));
          if (refused) return fail(refused);
        }
        // The user may have taken the tab over, or the command ended, while they decided.
        if (!terminals.list(id.roomId).some((x) => x.id === tabId)) return fail(t('标签被关闭了', 'The tab was closed'));
        const now = terminals.reusable(id.roomId, tabId, id.agentId);
        if (now === 'userTyped' || now === 'exited') return fail(why(now));
        if (!terminals.busy(id.roomId, tabId)) return fail(idle);
        terminals.keys(id.roomId, tabId, data);
        return ok({ tab_id: tabId, sent: keys });
      }
      case 'terminal_close': {
        const tabId = args.tab_id as string;
        const tab = terminals.list(id.roomId).find((x) => x.id === tabId);
        if (!tab) return fail(t('没有这个终端标签', 'No such terminal tab'));
        if (tab.owner.kind !== 'agent' || tab.owner.agentId !== id.agentId) return fail(t('只能关闭你自己开的标签', 'You can only close tabs you opened'));
        terminals.close(id.roomId, tabId);
        return ok({ closed: tabId });
      }
    }
  } catch (err) {
    if (err instanceof ToolRefusal) return fail(err.message);
    if (err instanceof TerminalError) return fail(lang === 'en' ? err.message : err.zh);
    return fail(t('终端出错了：', 'The terminal failed: ') + (err instanceof Error ? err.message : String(err)));
  }
  return fail(`unknown tool: ${name}`);
}

function cap(text: string): string {
  return text.length > OUTPUT_MAX ? `… [${text.length - OUTPUT_MAX} earlier characters left out]\n${text.slice(-OUTPUT_MAX)}` : text;
}
