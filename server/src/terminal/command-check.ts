import { spawn } from 'node:child_process';
import type { ShellLaunch } from './shells.ts';

/**
 * Whether a member's command may be typed into a terminal tab (docs/TERMINAL_DESIGN.md §5.3): one line the shell
 * parses as complete commands. In PowerShell only literal command lines, as Claude's desktop app requires: commands,
 * parameters, quoted or bare words, numbers, redirections, `;` and `$env:NAME = 'value'`; nothing computed (variables,
 * pipes, parentheses, script blocks, `&` / `.` invocation), no comments, and not the commands that would change how
 * the shell reads the next line (history, Invoke-Expression, Add-Type, aliases, drives, the prompt, PSReadLine). So
 * the approval card shows exactly what runs. Checked in a separate process of the same shell, never in the tab.
 */

export type CommandCheck = { ok: true } | { ok: false; reason: { zh: string; en: string } };

const MAX = 4000;

const PS_CHECK = String.raw`
$src = $env:HT_CHECK_CMD
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$tokens, [ref]$errors)
if ($errors.Count -gt 0) { "PARSE" + [char]9 + $errors[0].Message; exit 0 }
foreach ($t in $tokens) { if ($t.Kind -eq 'Comment') { "BAD" + [char]9 + "comment"; exit 0 } }
$banned = @('invoke-expression','iex','add-type','set-alias','new-alias','sal','nal','import-alias','new-psdrive','ndr','mount','invoke-history','ihy','r','get-history','ghy','h','history','clear-history','clhy','add-history','prompt','set-psreadlineoption','set-psreadlinekeyhandler','remove-psreadlinekeyhandler','tabexpansion2')
$allowed = @('ScriptBlockAst','NamedBlockAst','PipelineAst','CommandAst','StringConstantExpressionAst','ExpandableStringExpressionAst','ConstantExpressionAst','CommandParameterAst','FileRedirectionAst','MergingRedirectionAst','CommandExpressionAst','ArrayLiteralAst','AssignmentStatementAst','VariableExpressionAst')
foreach ($n in $ast.FindAll({ $true }, $true)) {
  $type = $n.GetType().Name
  if ($allowed -notcontains $type) { "BAD" + [char]9 + $type; exit 0 }
  if ($type -eq 'PipelineAst' -and $n.PipelineElements.Count -gt 1) { "BAD" + [char]9 + "pipe"; exit 0 }
  if ($type -eq 'ExpandableStringExpressionAst' -and $n.NestedExpressions.Count -gt 0) { "BAD" + [char]9 + "expansion"; exit 0 }
  if ($type -eq 'CommandAst') {
    if ($n.InvocationOperator -ne 'Unknown') { "BAD" + [char]9 + "invocation"; exit 0 }
    $name = $n.GetCommandName()
    if (-not $name) { "BAD" + [char]9 + "name"; exit 0 }
    if ($banned -contains $name.ToLowerInvariant() -or $name -match '^(function|alias|env|variable):') { "BAD" + [char]9 + "command " + $name; exit 0 }
  }
  if ($type -eq 'VariableExpressionAst') {
    $p = $n.Parent
    $isEnvTarget = $p -is [System.Management.Automation.Language.AssignmentStatementAst] -and $p.Left -eq $n -and $n.VariablePath.DriveName -eq 'env' -and $n.VariablePath.UserPath -notmatch '(?i)^env:PSModulePath$'
    if (-not $isEnvTarget) { "BAD" + [char]9 + "variable"; exit 0 }
  }
  if ($type -eq 'AssignmentStatementAst') {
    if ($n.Operator -ne 'Equals') { "BAD" + [char]9 + "assignment"; exit 0 }
    $r = $n.Right
    if (-not ($r -is [System.Management.Automation.Language.CommandExpressionAst] -and ($r.Expression -is [System.Management.Automation.Language.StringConstantExpressionAst] -or $r.Expression -is [System.Management.Automation.Language.ConstantExpressionAst]))) { "BAD" + [char]9 + "assignment"; exit 0 }
  }
}
"OK"
`;

function run(file: string, args: string[], env: NodeJS.ProcessEnv, input?: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(file, args, { env, windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => p.kill(), 15_000);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: null, out, err: String(e) });
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
    if (input !== undefined) p.stdin.end(input);
    else p.stdin.end();
  });
}

const L = (zh: string, en: string) => ({ zh, en });

export async function checkCommand(shell: ShellLaunch, command: string): Promise<CommandCheck> {
  if (!command.trim()) return { ok: false, reason: L('命令是空的', 'The command is empty') };
  if (command.length > MAX) return { ok: false, reason: L(`命令太长（最多 ${MAX} 个字符），请写成脚本文件再运行`, `The command is too long (at most ${MAX} characters): put it in a script file and run that`) };
  // eslint-disable-next-line no-control-regex
  if (/[\r\n]/.test(command) || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(command)) {
    return { ok: false, reason: L('只能是一行命令，不能含换行或控制字符；多行内容请写成脚本文件再运行', 'Only one line, with no line breaks or control characters: put several lines in a script file and run that') };
  }
  if (!shell.file) return { ok: false, reason: L('终端不可用', 'The terminal is not available') };
  if (shell.kind === 'powershell') {
    const r = await run(shell.file, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', PS_CHECK], { ...process.env, HT_CHECK_CMD: command });
    const line = r.out.trim().split(/\r?\n/).pop() ?? '';
    if (line === 'OK') return { ok: true };
    if (line.startsWith('PARSE\t')) return { ok: false, reason: L(`PowerShell 无法解析这条命令：${line.slice(6)}`, `PowerShell cannot parse the command: ${line.slice(6)}`) };
    if (line.startsWith('BAD\t')) {
      return {
        ok: false,
        reason: L(
          'PowerShell 终端只接受字面写出的命令：命令、参数、带引号或不带引号的词、数字、重定向、分号和 $env:名称 = \'值\'；不能有变量、管道、括号、脚本块、注释，也不能用 Invoke-Expression、别名、历史记录等命令。请把值直接写出来，或把脚本写成 .ps1 文件再在这里运行，一次性的命令请用你自己的命令工具。',
          "The PowerShell terminal takes literal command lines only: commands, parameters, quoted or bare words, numbers, redirections, ';' and $env:NAME = 'value'; no variables, pipes, parentheses, script blocks or comments, and not Invoke-Expression, aliases, history and the like. Spell values out, put scripting in a .ps1 file and run that here, or use your own command tool for one-off commands.",
        ),
      };
    }
    return { ok: false, reason: L('无法检查这条命令（PowerShell 没有回应），请改用你自己的命令工具', 'The command could not be checked (PowerShell did not answer): use your own command tool') };
  }
  if (shell.kind === 'bash') {
    const r = await run(shell.file, ['-n'], { ...process.env }, `${command}\n`);
    if (r.code === 0) return { ok: true };
    const why = r.err.trim().split(/\r?\n/).pop() ?? '';
    return { ok: false, reason: L(`bash 无法解析这条命令${why ? `：${why}` : ''}`, `bash cannot parse the command${why ? `: ${why}` : ''}`) };
  }
  return { ok: false, reason: L('这个终端不支持成员运行命令', 'Members cannot run commands in this terminal') };
}
