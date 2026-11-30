import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import type { TerminalShell, TerminalShellId } from '../../../shared/protocol.ts';

/**
 * The shells a chat terminal can run (docs/TERMINAL_DESIGN.md §2), found on this computer. On Windows: PowerShell 7,
 * Windows PowerShell, Git Bash, Command Prompt and each WSL distribution; elsewhere the POSIX shells installed. A shell
 * not found is listed unavailable with the reason. `agent`: members can run commands in it, because it reports where
 * each command ends and how it exited (shell integration, TERMINAL_DESIGN §5); Command Prompt cannot, WSL not yet.
 */

/** How to start a shell: the program and its arguments (integration added by the terminal). */
export interface ShellLaunch extends TerminalShell {
  file?: string;
  /** Which integration script it takes (none: members cannot use it). */
  kind: 'powershell' | 'bash' | 'none';
}

const L = (zh: string, en: string) => ({ zh, en });

/** A program on PATH (Windows: with its extension), or null. */
export function onPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  for (const d of dirs) {
    const p = join(d, name);
    if (existsSync(p)) return p;
  }
  return null;
}

function firstExisting(paths: (string | undefined)[]): string | null {
  for (const p of paths) if (p && existsSync(p)) return p;
  return null;
}

/** Git for Windows' bash.exe: next to git.exe on PATH (…\Git\cmd\git.exe → …\Git\bin\bash.exe), or the usual folders. */
export function gitBashPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const git = onPath('git.exe', env);
  const fromGit = git ? join(dirname(dirname(git)), 'bin', 'bash.exe') : undefined;
  return firstExisting([
    fromGit,
    env.ProgramFiles && join(env.ProgramFiles, 'Git', 'bin', 'bash.exe'),
    env['ProgramFiles(x86)'] && join(env['ProgramFiles(x86)']!, 'Git', 'bin', 'bash.exe'),
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe'),
  ]);
}

/** WSL distributions (`wsl.exe -l -q` answers in UTF-16LE), [] when none or no WSL; null when wsl.exe is missing. */
export function wslDistros(env: NodeJS.ProcessEnv = process.env): Promise<string[] | null> {
  const wsl = env.SystemRoot ? join(env.SystemRoot, 'System32', 'wsl.exe') : null;
  if (!wsl || !existsSync(wsl)) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(wsl, ['-l', '-q'], { encoding: 'buffer', timeout: 8000, windowsHide: true }, (err, stdout) => {
      if (err && !stdout?.length) return resolve([]);
      const text = stdout.toString('utf16le').replace(/\0/g, '');
      resolve(text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
    });
  });
}

export async function detectShells(env: NodeJS.ProcessEnv = process.env, platform = process.platform): Promise<ShellLaunch[]> {
  if (platform !== 'win32') {
    const posix: ShellLaunch[] = [];
    for (const name of ['bash', 'zsh', 'fish']) {
      const file = firstExisting([onPath(name, env) ?? undefined, `/bin/${name}`, `/usr/bin/${name}`, `/opt/homebrew/bin/${name}`]);
      posix.push({
        id: name,
        label: name,
        available: !!file,
        ...(file ? { file } : { reason: L(`没有安装 ${name}`, `${name} is not installed`) }),
        agent: name === 'bash' && !!file,
        kind: name === 'bash' ? 'bash' : 'none',
      });
    }
    return posix;
  }
  const root = env.SystemRoot ?? 'C:\\Windows';
  const pwsh = firstExisting([
    onPath('pwsh.exe', env) ?? undefined,
    env.ProgramFiles && join(env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe'),
  ]);
  const powershell = firstExisting([join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')]);
  const cmd = firstExisting([env.ComSpec, join(root, 'System32', 'cmd.exe')]);
  const bash = gitBashPath(env);
  const shells: ShellLaunch[] = [
    pwsh
      ? { id: 'pwsh', label: 'PowerShell 7', available: true, agent: true, file: pwsh, kind: 'powershell' }
      : { id: 'pwsh', label: 'PowerShell 7', available: false, reason: L('没有安装 PowerShell 7', 'PowerShell 7 is not installed'), agent: true, kind: 'powershell' },
    powershell
      ? { id: 'powershell', label: 'Windows PowerShell', available: true, agent: true, file: powershell, kind: 'powershell' }
      : { id: 'powershell', label: 'Windows PowerShell', available: false, reason: L('找不到 Windows PowerShell', 'Windows PowerShell was not found'), agent: true, kind: 'powershell' },
    bash
      ? { id: 'gitbash', label: 'Git Bash', available: true, agent: true, file: bash, kind: 'bash' }
      : { id: 'gitbash', label: 'Git Bash', available: false, reason: L('没有安装 Git for Windows', 'Git for Windows is not installed'), agent: true, kind: 'bash' },
    cmd
      ? { id: 'cmd', label: 'Command Prompt', available: true, agent: false, file: cmd, kind: 'none' }
      : { id: 'cmd', label: 'Command Prompt', available: false, reason: L('找不到 cmd.exe', 'cmd.exe was not found'), agent: false, kind: 'none' },
  ];
  const distros = await wslDistros(env);
  if (distros === null) shells.push({ id: 'wsl', label: 'WSL', available: false, reason: L('没有安装 WSL', 'WSL is not installed'), agent: false, kind: 'none' });
  else if (!distros.length) shells.push({ id: 'wsl', label: 'WSL', available: false, reason: L('WSL 里没有发行版', 'WSL has no distribution'), agent: false, kind: 'none' });
  else for (const d of distros) shells.push({ id: `wsl:${d}`, label: `WSL · ${d}`, available: true, agent: false, file: join(root, 'System32', 'wsl.exe'), kind: 'none' });
  return shells;
}

/** The default when the user has not chosen: PowerShell 7, else Windows PowerShell; elsewhere bash. */
export function defaultShell(shells: ShellLaunch[]): TerminalShellId {
  const order = ['pwsh', 'powershell', 'bash', 'zsh'];
  return order.find((id) => shells.some((s) => s.id === id && s.available)) ?? shells.find((s) => s.available)?.id ?? '';
}

/**
 * The shell members run commands in: the chosen one if members can use it; otherwise (Command Prompt, WSL for now)
 * Windows PowerShell, or the default.
 */
export function agentShell(shells: ShellLaunch[], chosen: TerminalShellId): ShellLaunch | null {
  const pick = shells.find((s) => s.id === chosen && s.available);
  if (pick?.agent) return pick;
  return shells.find((s) => s.id === 'powershell' && s.available) ?? shells.find((s) => s.id === defaultShell(shells) && s.agent) ?? null;
}
