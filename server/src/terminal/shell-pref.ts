/**
 * The shell the user chose for members (docs/TERMINAL_DESIGN.md §2), for the runtimes that can be told which shell
 * their own command tool uses. Set by Terminals when the user has chosen one; null until then, so a runtime keeps its
 * own default until the user picks a shell.
 *
 * - Claude Code: PowerShell (its PowerShell tool, CLAUDE_CODE_USE_POWERSHELL_TOOL=1; it takes PowerShell 7 when
 *   installed, else Windows PowerShell) or Git Bash (CLAUDE_CODE_USE_POWERSHELL_TOOL=0, CLAUDE_CODE_GIT_BASH_PATH).
 * - OpenCode: its `shell` setting, given only for bash (its docs do not say it takes PowerShell).
 * - The others (Codex, Kimi Code, Cursor, Copilot, Grok, CodeBuddy, Antigravity, DeepSeek Harness) document no way
 *   to choose: they use their own shell.
 */

export interface AgentShellPref {
  id: string;
  file: string;
  kind: 'powershell' | 'bash';
}

let current: AgentShellPref | null = null;

export function setAgentShellPref(pref: AgentShellPref | null): void {
  current = pref;
}

/** Environment for a Claude Code session (Windows only; nothing until the user has chosen a shell). */
export function claudeShellEnv(): Record<string, string> {
  if (!current || process.platform !== 'win32') return {};
  return current.kind === 'bash' ? { CLAUDE_CODE_USE_POWERSHELL_TOOL: '0', CLAUDE_CODE_GIT_BASH_PATH: current.file } : { CLAUDE_CODE_USE_POWERSHELL_TOOL: '1' };
}

/** OpenCode's `shell` setting, when the chosen shell is bash. */
export function openCodeShell(): string | null {
  return current?.kind === 'bash' ? current.file : null;
}
