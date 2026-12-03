import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { claudeLogin } from './adapters/claude/detect.ts';
import { startApp, type RunningApp } from './app.ts';
import { parentPortSecretBox } from './adapters/chat/secrets.ts';
import { EmbeddedBrowserBridge } from './adapters/chat/embedded-browser.ts';
import { detectRuntimes } from './harnesses.ts';
import { errorNotice, localized } from '../../shared/notices.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../..');

const { values } = parseArgs({
  options: {
    port: { type: 'string' },
    'data-dir': { type: 'string' },
    dev: { type: 'boolean', default: false },
    open: { type: 'boolean', default: false },
    'no-codex': { type: 'boolean', default: false },
    'no-claude': { type: 'boolean', default: false },
    'no-antigravity': { type: 'boolean', default: false },
    'no-dsh': { type: 'boolean', default: false },
    'no-opencode': { type: 'boolean', default: false },
    'no-cursor': { type: 'boolean', default: false },
    'no-grok': { type: 'boolean', default: false },
    'no-kimi': { type: 'boolean', default: false },
    'no-copilot': { type: 'boolean', default: false },
    'no-codebuddy': { type: 'boolean', default: false },
    'no-pi': { type: 'boolean', default: false },
  },
});

const port = Number(values.port ?? process.env.HT_PORT ?? 4317);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`invalid port: ${values.port ?? process.env.HT_PORT}`);
  process.exit(2);
}
const dataDir = resolve(values['data-dir'] ?? process.env.HT_DATA_DIR ?? resolve(REPO_ROOT, 'data'));

// The official CLIs, each optional. Codex: `codex --version` / `codex login status`. Claude Code: `claude --version` /
// `claude auth status --json` (non-secret fields only) in a sanitized environment. Credentials are never read.
// The add-member form can run the same detection again (no restart needed after installing or logging in).
const detectOpts = {
  codex: !values['no-codex'],
  claude: !values['no-claude'],
  antigravity: !values['no-antigravity'],
  dsh: !values['no-dsh'],
  opencode: !values['no-opencode'],
  cursor: !values['no-cursor'],
  grok: !values['no-grok'],
  kimi: !values['no-kimi'],
  copilot: !values['no-copilot'],
  codebuddy: !values['no-codebuddy'],
  pi: !values['no-pi'],
  codexProtocolLog: process.env.HT_CODEX_PROTOCOL_LOG || undefined,
  claudeProtocolLog: process.env.HT_CLAUDE_PROTOCOL_LOG || undefined,
  antigravityProtocolLog: process.env.HT_ANTIGRAVITY_PROTOCOL_LOG || undefined,
  dshProtocolLog: process.env.HT_DSH_PROTOCOL_LOG || undefined,
  opencodeProtocolLog: process.env.HT_OPENCODE_PROTOCOL_LOG || undefined,
  cursorProtocolLog: process.env.HT_CURSOR_PROTOCOL_LOG || undefined,
  grokProtocolLog: process.env.HT_GROK_PROTOCOL_LOG || undefined,
  kimiProtocolLog: process.env.HT_KIMI_PROTOCOL_LOG || undefined,
  copilotProtocolLog: process.env.HT_COPILOT_PROTOCOL_LOG || undefined,
  codebuddyProtocolLog: process.env.HT_CODEBUDDY_PROTOCOL_LOG || undefined,
  piProtocolLog: process.env.HT_PI_PROTOCOL_LOG || undefined,
};
const found = await detectRuntimes(detectOpts);
const codex = found.codex.detection;
const claude = found.claude.detection;

/**
 * Remote access: the relay (HT_REMOTE_RELAY, wss://…) and the phone page the QR code opens (HT_REMOTE_APP; by default
 * the relay's own host). Without a relay, remote access is unavailable.
 */
function remoteOptions(): { relayUrl: string; appUrl: string } | null {
  const relayUrl = process.env.HT_REMOTE_RELAY?.trim().replace(/\/+$/, '');
  if (!relayUrl || !/^wss?:\/\/[^/]+$/.test(relayUrl)) return null;
  const appUrl = process.env.HT_REMOTE_APP?.trim() || `${relayUrl.replace(/^ws/, 'http')}/`;
  return { relayUrl, appUrl };
}

// Electron utilityProcess.fork: the desktop shell's channel (shutdown, readiness, and the system key store for chat member keys).
const parentPort = (process as unknown as { parentPort?: { on(e: 'message', f: (ev: { data: unknown }) => void): void; postMessage(m: unknown): void } }).parentPort;
const startupSystemTheme = process.env.HT_HOST_SYSTEM_THEME;

let app: RunningApp;
try {
  app = await startApp({
  port,
  dataDir,
  // The standalone server defaults to <checkout>/data. Keep generated files outside its source tree.
  ...(dataDir === resolve(REPO_ROOT, 'data') && { managedWorkspacesDir: resolve(homedir(), 'Harness Team Workspaces') }),
  dev: values.dev,
  webDistDir: resolve(REPO_ROOT, 'web/dist'),
  remote: remoteOptions(),
  browserProtocolLog: process.env.HT_BROWSER_PROTOCOL_LOG || undefined,
  codex: found.codex.options ?? null,
  claude: found.claude.options ?? null,
  antigravity: found.antigravity.options ?? null,
  dsh: found.dsh.options ?? null,
  opencode: found.opencode.options ?? null,
  cursor: found.cursor.options ?? null,
  grok: found.grok.options ?? null,
  kimi: found.kimi.options ?? null,
  copilot: found.copilot.options ?? null,
  codebuddy: found.codebuddy.options ?? null,
  pi: found.pi.options ?? null,
  missingRuntimes: { codex: found.codex.missing, claude: found.claude.missing, antigravity: found.antigravity.missing, dsh: found.dsh.missing, opencode: found.opencode.missing, cursor: found.cursor.missing, grok: found.grok.missing, kimi: found.kimi.missing, copilot: found.copilot.missing, codebuddy: found.codebuddy.missing, pi: found.pi.missing },
  detectRuntimes: () => detectRuntimes(detectOpts),
  secrets: parentPort ? parentPortSecretBox(parentPort) : null,
  embeddedBrowser: process.platform === 'win32' && parentPort ? new EmbeddedBrowserBridge(parentPort) : undefined,
  // The desktop shell takes Esc and shows its overlay only while members operate this computer (their turns).
  ...(parentPort ? { onDesktopBusy: (busy: boolean) => parentPort.postMessage({ type: 'desktop-busy', busy }) } : {}),
  systemTheme: parentPort && (startupSystemTheme === 'light' || startupSystemTheme === 'dark') ? startupSystemTheme : undefined,
  // The Windows installer's voice input checkbox, left for the first start (the desktop shell passes where).
  voice: { choiceFile: process.env.HT_VOICE_CHOICE_FILE?.trim() || null },
  });
} catch (e) {
  // The desktop shell shows this text in its dialog, in the language it passes as HT_LANG (English otherwise).
  console.error(`Harness Team could not start: ${localized(errorNotice(e), process.env.HT_LANG === 'zh' ? 'zh' : 'en')}`);
  process.exit(1);
}

console.log(`Harness Team ${values.dev ? '(dev) ' : ''}listening on ${app.url} (loopback only)`);
console.log(`Data directory: ${dataDir}`);
if (app.startup.backupFile) {
  console.log(`Database backup (taken before use${app.startup.migrated.length ? ', migrated afterwards' : ''}): ${app.startup.backupFile}`);
}
console.log(`Open this link to sign in to the local UI (keep it private):`);
console.log(`  ${app.launchUrl}`);
if (found.codex.options) {
  console.log(`Codex runtime: ${codex!.version} (${[codex!.command, ...(codex!.argsPrefix ?? [])].join(' ')}) - ${localized(codex!.loginStatus ?? 'login status unknown', 'en')}`);
  if (codex!.problem) console.log(`  Codex members cannot run: ${localized(codex!.problem, 'en')}`);
  else if (codex!.billing === 'metered_api') console.log('  Codex is logged in with an API key: members are billed per token, as in your terminal');
  if (process.env.HT_CODEX_PROTOCOL_LOG) console.log(`  Raw Codex protocol log: ${process.env.HT_CODEX_PROTOCOL_LOG}`);
} else {
  console.log(`Codex runtime: not available (${localized(found.codex.missing!, 'en')})`);
}
if (found.claude.options) {
  const a = claude!.auth;
  console.log(`Claude Code runtime: ${claude!.version} (${[claude!.command, ...claude!.argsPrefix].join(' ')}) - auth ${a?.authMethod ?? 'unknown'} / ${a?.apiProvider ?? '?'} / ${a?.subscriptionType ?? '?'}`);
  const login = claudeLogin(a);
  const problem = claude!.problem ?? login.problem;
  if (problem) console.log(`  Claude Code agents on its own login are disabled: ${localized(problem, 'en')}`);
  else if (login.billing === 'metered_api') console.log(`  Billed per token, as in your terminal (${login.source ?? '?'}; values not shown)`);
  if (process.env.HT_CLAUDE_PROTOCOL_LOG) console.log(`  Raw Claude Code protocol log: ${process.env.HT_CLAUDE_PROTOCOL_LOG}`);
} else {
  console.log(`Claude Code runtime: not available (${localized(found.claude.missing!, 'en')})`);
}
if (found.antigravity.options) {
  const ag = found.antigravity.detection!;
  console.log(`Antigravity runtime: ${ag.version ?? 'version reported at initialize'} (${[ag.command, ...ag.argsPrefix].join(' ')}, ${ag.flavor === 'agy' ? 'agy acp' : 'ACP binary'})`);
  if (process.env.HT_ANTIGRAVITY_PROTOCOL_LOG) console.log(`  Raw Antigravity ACP protocol log: ${process.env.HT_ANTIGRAVITY_PROTOCOL_LOG}`);
} else {
  console.log(`Antigravity runtime: not available (${localized(found.antigravity.missing!, 'en')})`);
}
if (found.dsh.options) {
  const d = found.dsh.detection!;
  console.log(`DeepSeek Harness runtime: ${d.version ?? 'version reported at initialize'} (${[d.command, ...d.argsPrefix].join(' ')}, --profile acp) - billed per token to your DeepSeek account`);
  if (process.env.HT_DSH_PROTOCOL_LOG) console.log(`  Raw DeepSeek Harness ACP protocol log: ${process.env.HT_DSH_PROTOCOL_LOG}`);
} else {
  console.log(`DeepSeek Harness runtime: not available (${localized(found.dsh.missing!, 'en')})`);
}
if (found.opencode.options) {
  const d = found.opencode.detection!;
  console.log(`OpenCode runtime: ${d.version ?? 'version reported at initialize'} (${[d.command, ...d.argsPrefix].join(' ')}, acp) - billed by the chosen model's provider; OpenCode's hosted free models cost nothing`);
  if (process.env.HT_OPENCODE_PROTOCOL_LOG) console.log(`  Raw OpenCode ACP protocol log: ${process.env.HT_OPENCODE_PROTOCOL_LOG}`);
} else {
  console.log(`OpenCode runtime: not available (${localized(found.opencode.missing!, 'en')})`);
}
if (found.cursor.options) {
  const d = found.cursor.detection!;
  console.log(`Cursor runtime: ${d.version ?? 'version reported at initialize'} (${[d.command, ...d.argsPrefix].join(' ')}, acp) - counts against your Cursor plan`);
  if (process.env.HT_CURSOR_PROTOCOL_LOG) console.log(`  Raw Cursor ACP protocol log: ${process.env.HT_CURSOR_PROTOCOL_LOG}`);
} else {
  console.log(`Cursor runtime: not available (${localized(found.cursor.missing!, 'en')})`);
}
if (found.grok.options) {
  const d = found.grok.detection!;
  console.log(`Grok runtime: ${d.version ?? 'version reported at initialize'} (${[d.command, ...d.argsPrefix].join(' ')}, agent stdio) - counts against your Grok plan`);
  if (process.env.HT_GROK_PROTOCOL_LOG) console.log(`  Raw Grok ACP protocol log: ${process.env.HT_GROK_PROTOCOL_LOG}`);
} else {
  console.log(`Grok runtime: not available (${localized(found.grok.missing!, 'en')})`);
}
if (found.kimi.options) {
  const d = found.kimi.detection!;
  console.log(`Kimi runtime: ${d.version ?? 'version reported at initialize'} (${[d.command, ...d.argsPrefix].join(' ')} acp) - counts against your Kimi membership`);
  if (process.env.HT_KIMI_PROTOCOL_LOG) console.log(`  Raw Kimi ACP protocol log: ${process.env.HT_KIMI_PROTOCOL_LOG}`);
} else {
  console.log(`Kimi runtime: not available (${localized(found.kimi.missing!, 'en')})`);
}
if (found.codebuddy.options) {
  console.log(`CodeBuddy Code runtime: ${found.codebuddy.options.version ?? 'ACP'} (codebuddy --acp)`);
} else {
  console.log(`CodeBuddy Code runtime: not available (${localized(found.codebuddy.missing!, 'en')})`);
}
if (found.pi.options) {
  console.log(`pi runtime: ${found.pi.options.version ?? 'pi'} (pi --mode rpc)`);
} else {
  console.log(`pi runtime: not available (${localized(found.pi.missing!, 'en')})`);
}
if (found.copilot.options) {
  const d = found.copilot.detection!;
  console.log(`GitHub Copilot runtime: ${d.version ?? 'version reported at initialize'} (${[d.command, ...d.argsPrefix].join(' ')} --acp --stdio) - counts against your Copilot plan's AI Credits (BYOK: your provider)`);
  if (process.env.HT_COPILOT_PROTOCOL_LOG) console.log(`  Raw Copilot ACP protocol log: ${process.env.HT_COPILOT_PROTOCOL_LOG}`);
} else {
  console.log(`GitHub Copilot runtime: not available (${localized(found.copilot.missing!, 'en')})`);
}
console.log('Mock agents are simulated.');
{
  const v = app.voice;
  console.log(`Voice input: ${!v.supported ? 'not available on this system' : v.status === 'ready' ? `${v.model.name}, on this computer` : v.wanted ? `${v.model.name} (${v.status})` : 'not installed'}`);
}

if (values.open) openBrowser(app.launchUrl);

let closing = false;
async function shutdown(resume = false) {
  if (closing) return;
  closing = true;
  console.log('Shutting down...');
  await app.close({ resume });
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
// Windows: closing the console window.
process.on('SIGHUP', () => void shutdown());
// Started by a desktop shell over IPC (Electron): it asks for a clean shutdown, and if the shell itself goes away
// the Core shuts down too instead of leaving runtimes running in the background.
const ready = { type: 'ready', url: app.url, launchUrl: app.launchUrl, dataDir };
const isShutdown = (m: unknown) => !!m && typeof m === 'object' && (m as { type?: string }).type === 'shutdown';
// `resume`: the user chose to continue the running turns at the next start.
const resumeOf = (m: unknown) => (m as { resume?: unknown }).resume === true;
if (process.send) {
  // child_process.fork
  process.on('message', (m) => isShutdown(m) && void shutdown(resumeOf(m)));
  process.on('disconnect', () => void shutdown());
  process.send(ready);
}
// Electron utilityProcess.fork exposes process.parentPort instead.
if (parentPort) {
  parentPort.on('message', ({ data }) => {
    if (isShutdown(data)) return void shutdown(resumeOf(data));
    const m = data as { type?: unknown; theme?: unknown } | null;
    if (m?.type === 'host-system-theme' && (m.theme === 'dark' || m.theme === 'light')) app.setSystemTheme(m.theme);
    if (m?.type === 'desktop-stop') app.stopDesktop();
  });
  parentPort.postMessage(ready);
}

function openBrowser(url: string) {
  // URL is generated locally (loopback + hex token), so it carries no shell metacharacters.
  if (!/^http:\/\/127\.0\.0\.1:\d+\/auth\?token=[0-9a-f]+$/.test(url)) return;
  const [cmd, args] =
    process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  const child = spawn(cmd as string, args as string[], { stdio: 'ignore', detached: true });
  child.on('error', () => console.log('Could not open a browser automatically; open the link above manually.'));
  child.unref();
}
