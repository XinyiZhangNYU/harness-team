import { L, type Localized } from '../../../../shared/notices.ts';
import { PERMISSION_MODES, type PermissionMode } from '../../../../shared/protocol.ts';
import { join } from 'node:path';
import { AcpAdapter, type AcpAdapterOptions } from '../acp/adapter.ts';
import { cliFromPath, cliVersion, findCli } from '../cli-path.ts';

export interface CodeBuddyDetection {
  command: string | null;
  argsPrefix: string[];
  version: string | null;
  error: Localized | null;
}

export async function detectCodeBuddy(env: NodeJS.ProcessEnv = process.env): Promise<CodeBuddyDetection> {
  const installDirs = env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'codebuddy', 'bin')] : [];
  const found = env.HT_CODEBUDDY_PATH ? cliFromPath(env.HT_CODEBUDDY_PATH, env) : findCli('codebuddy', env, installDirs);
  if (!found) {
    return { command: null, argsPrefix: [], version: null, error: env.HT_CODEBUDDY_PATH
      ? L('HT_CODEBUDDY_PATH 指向的文件不可执行', 'HT_CODEBUDDY_PATH does not point to an executable')
      : L('未找到 CodeBuddy Code CLI（codebuddy）', 'CodeBuddy Code CLI (codebuddy) was not found') };
  }
  const result = await cliVersion(found, { ...env, DISABLE_AUTOUPDATER: '1' });
  return {
    command: found.command,
    argsPrefix: found.argsPrefix,
    version: result.output?.replace(/\x1b\[[0-9;]*m/g, '').trim().split(/\r?\n/)[0] || null,
    error: result.failure ? L('无法运行 CodeBuddy Code：{error}', 'Could not run CodeBuddy Code: {error}', { error: result.failure }) : null,
  };
}

/** Official ACP over stdio. CodeBuddy owns login, tool rules, and session storage. */
export class CodeBuddyAdapter extends AcpAdapter<AcpAdapterOptions> {
  readonly kind = 'codebuddy' as const;
  readonly label = 'CodeBuddy Code';
  readonly backend = 'codebuddy-acp';
  readonly processName = 'codebuddy --acp';
  override readonly ruleFiles = ['CODEBUDDY.md'];
  readonly notLoggedIn = L(
    'CodeBuddy Code 未登录，请在你自己的终端启动 codebuddy 登录后重试。',
    'CodeBuddy Code is not logged in. Sign in with codebuddy in your own terminal, then retry.',
  );

  get permissionModes(): readonly PermissionMode[] {
    return PERMISSION_MODES.codebuddy;
  }

  protected billing(): null {
    return null;
  }

  override shortLivedEnv(): Record<string, string> {
    return { DISABLE_AUTOUPDATER: '1' };
  }

  protected availableNote(version: string | null): Localized {
    return L(
      '{version} · 使用 CodeBuddy Code 自身的登录和计费。需要确认的工具操作会显示在群聊中。',
      '{version} · Uses CodeBuddy Code’s own login and billing. Tool requests that require confirmation appear in the chat.',
      { version: version ?? 'CodeBuddy ACP' },
    );
  }

  protected defaultArgs(): string[] {
    return ['--acp', '--permission-mode', 'default'];
  }
}
