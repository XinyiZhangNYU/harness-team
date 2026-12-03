import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { L, type Localized, localizedError, NoticeError, type NoticeText, zhText } from '../../../../shared/notices.ts';
import type { AgentLanguage, ContextUsage, RuntimeBilling, RuntimeDescriptor, RuntimeModelCatalog, RuntimeModelOption } from '../../../../shared/protocol.ts';
import { pathKey } from '../../path-key.ts';
import { redactText } from '../../redact.ts';
import { cliFromPath, cliVersion, findCli, olderThan } from '../cli-path.ts';
import {
  type AgentSession,
  type EffectiveModel,
  type EffectivePermission,
  NO_TURN,
  type OpenSessionArgs,
  ResumeFailedError,
  type RuntimeAdapter,
  type SteerAnswer,
  type SteerInput,
  type TeamMcpConfig,
  type TurnAttachment,
  type TurnEvent,
  type TurnEventSink,
  type TurnInput,
  type TurnResult,
  type TurnUsage,
} from '../types.ts';
import { PiRpcProcess, sleep } from './rpc.ts';

/**
 * The pi coding agent (`@earendil-works/pi-coding-agent`) through its own RPC mode (`pi --mode rpc`, JSON lines over
 * stdio). One pi process per member and chat; pi keeps its sessions, logins and settings itself.
 *
 * pi asks before nothing (no approvals, no sandbox: its security docs), and Harness Team adds none. Harness Team's MCP
 * servers (Team tools, its browser) are registered for the session alone through `-e ht-mcp-extension.ts`, pi's own
 * per-session MCP registration. A read-only review runs pi with its read tools only (`--tools`).
 */

/** The version this integration was built and checked against (RPC commands, `registerMcpServer`, `--session-id`). */
export const MIN_PI_VERSION = '1.7.0';
const EXTENSION = fileURLToPath(new URL('./ht-mcp-extension.ts', import.meta.url));
const CATALOG_TTL_MS = 5 * 60_000;
/** pi's read-only tools, and Harness Team's own MCP servers (in case the allowlist covers MCP tools too). */
const READ_ONLY_TOOLS = 'read,grep,find,ls,mcp__harness_team__*,mcp__harness_browser__*';
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
/** Levels a reasoning model takes when pi reports no per-model map. */
const BASE_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high']);
const DETAIL_MAX = 4000;

export interface PiAdapterOptions {
  command: string;
  argsPrefix: string[];
  version: string | null;
  problem?: Localized | null;
  protocolLog?: string;
  interruptTimeoutMs?: number;
  catalogTimeoutMs?: number;
  /** Environment of pi processes (default: the Core's). */
  baseEnv?: NodeJS.ProcessEnv;
  killTree?: (pid: number) => void;
}

export interface PiDetection {
  command: string | null;
  argsPrefix: string[];
  version: string | null;
  error: Localized | null;
  /** Found but unusable (too old). */
  problem: Localized | null;
}

export async function detectPi(env: NodeJS.ProcessEnv = process.env): Promise<PiDetection> {
  const found = env.HT_PI_PATH ? cliFromPath(env.HT_PI_PATH, env) : findCli('pi', env);
  const none = { command: null, argsPrefix: [], version: null, problem: null };
  if (!found) {
    return { ...none, error: env.HT_PI_PATH ? L('HT_PI_PATH 指向的文件不可执行', 'HT_PI_PATH does not point to an executable') : L('未找到 pi CLI（pi）', 'The pi CLI (pi) was not found') };
  }
  const r = await cliVersion(found, env);
  if (r.failure !== null) return { ...none, error: L('无法运行 pi：{error}', 'Could not run pi: {error}', { error: r.failure }) };
  // `pi --version` prints the bare version ("1.7.0"); anything else is another program called pi.
  const bare = r.output.replace(/\x1b\[[0-9;]*m/g, '').trim().split(/\r?\n/)[0]?.trim() ?? '';
  if (!/^\d+\.\d+\.\d+/.test(bare)) return { ...none, error: L('找到的 pi 不是 pi 编码助手（版本输出：{out}）', 'The pi found is not the pi coding agent (version output: {out})', { out: bare.slice(0, 80) }) };
  const problem = olderThan(bare, MIN_PI_VERSION)
    ? L('pi {v} 版本过旧，需要 {min} 或更高版本', 'pi {v} is too old; {min} or later is needed', { v: bare, min: MIN_PI_VERSION })
    : null;
  return { command: found.command, argsPrefix: found.argsPrefix, version: `pi ${bare}`, error: null, problem };
}

/** "provider/id" — how a pi model is named in Harness Team (and in `--model`). */
const modelKey = (m: { provider?: unknown; id?: unknown } | null | undefined): string | null =>
  m && typeof m.provider === 'string' && typeof m.id === 'string' ? `${m.provider}/${m.id}` : null;

/** Thinking levels a model takes, as pi describes it (thinkingLevelMap: null = not offered). */
export function piEfforts(m: any): string[] {
  if (!m?.reasoning) return [];
  const map = m.thinkingLevelMap && typeof m.thinkingLevelMap === 'object' ? m.thinkingLevelMap : null;
  return THINKING_LEVELS.filter((l) => (map && l in map ? map[l] !== null : BASE_LEVELS.has(l)));
}

function noticeEvent(n: NoticeText): { type: 'notice'; text: string; notice: NoticeText } {
  return { type: 'notice', text: zhText(n), notice: n };
}

export class PiAdapter implements RuntimeAdapter {
  readonly kind = 'pi' as const;
  private opts: PiAdapterOptions;
  private readonly catalogs = new Map<string, { at: number; value: Promise<RuntimeModelCatalog> }>();
  /** How each provider is signed in (`pi auth check`): an account (subscription) or a key (per token). */
  private readonly providerBilling = new Map<string, RuntimeBilling>();
  private readonly sessions = new Set<PiSession>();
  private disposed = false;

  constructor(opts: PiAdapterOptions) {
    this.opts = opts;
  }

  get options(): PiAdapterOptions {
    return this.opts;
  }

  update(found: Partial<PiAdapterOptions>): void {
    this.opts = { ...this.opts, ...found };
    this.catalogs.clear();
  }

  describe(): RuntimeDescriptor {
    const problem = this.opts.problem ?? null;
    return {
      kind: 'pi',
      backend: 'pi-rpc',
      label: 'pi',
      isMock: false,
      available: !problem,
      installed: true,
      problem,
      note: problem
        ? L('不可用：{problem}', 'Not available: {problem}', { problem })
        : L(
            '{version} · 使用 pi 自己的登录、模型和计费。pi 执行命令和修改文件前不会请求批准。',
            '{version} · Uses pi’s own logins, models and billing. pi runs commands and edits files without asking.',
            { version: this.opts.version ?? 'pi' },
          ),
      requiresWorkspace: true,
      version: this.opts.version,
      billing: null,
      capabilities: {
        streaming: true,
        nativeTools: true,
        nativeApprovals: false,
        interrupt: true,
        resume: true,
        steer: true,
        teamMcp: true,
        // `--append-system-prompt` at every start of the member's pi process.
        standingInstructions: true,
      },
    };
  }

  /** How a model is billed: by the way its provider is signed in to pi (an account, or an API key). */
  modelBilling(model: string | null): RuntimeBilling | null {
    if (!model) return null;
    return this.providerBilling.get(model.split('/')[0]!) ?? null;
  }

  env(): NodeJS.ProcessEnv {
    return { ...(this.opts.baseEnv ?? process.env) };
  }

  async openSession(args: OpenSessionArgs): Promise<AgentSession> {
    if (this.opts.problem) throw localizedError(this.opts.problem);
    const cwd = args.agent.workspace;
    if (!cwd) throw new NoticeError(L('pi 成员需要工作目录（workspace）', 'pi members need a working folder (workspace)'));
    const s = new PiSession(this, cwd, args);
    try {
      await s.start(args.resumeNativeSessionId ?? null, args.agent.model ?? null, args.agent.effort ?? null);
    } catch (e) {
      await s.close();
      throw e;
    }
    this.sessions.add(s);
    return s;
  }

  forget(s: PiSession): void {
    this.sessions.delete(s);
  }

  /** Reads `pi auth check` for these providers (no model request), so their models show how they are billed. */
  async readProviderBilling(providers: string[]): Promise<void> {
    await Promise.all(providers.map((p) => this.providerBillingNow(p)));
  }

  /**
   * How pi says the provider is signed in right now (`pi auth check`): an account (subscription) or a key (per token).
   * null when this check could not tell (no answer, not ready, invalid): nothing earlier stands in for it.
   */
  async providerBillingNow(provider: string): Promise<RuntimeBilling | null> {
    const out = await this.run(['auth', 'check', '--provider', provider, '--json'], 15_000).catch(() => null);
    let billing: RuntimeBilling | null = null;
    try {
      const j = JSON.parse(out ?? '');
      if (j?.status === 'ready' && (j.authType === 'oauth' || j.authType === 'api_key')) billing = j.authType === 'oauth' ? 'subscription' : 'metered_api';
    } catch {
      // no answer
    }
    if (billing) this.providerBilling.set(provider, billing);
    else this.providerBilling.delete(provider);
    return billing;
  }

  /**
   * pi's own default model (none given) or a model's own thinking level, read now from a pi process without a session
   * (no model request, nothing cached): what "follow" means at this moment.
   */
  async piDefaults(cwd: string, model: string | null): Promise<{ model: string | null; effort: string | null } | null> {
    const args = [...this.opts.argsPrefix, '--mode', 'rpc', '--no-session', '--no-skills', '--no-context-files', '--no-mcp', '--no-extensions'];
    if (model) args.push('--model', model);
    const proc = new PiRpcProcess(this.opts.command, args, { cwd, env: this.env(), protocolLog: this.opts.protocolLog, killTree: this.opts.killTree }, { onEvent: () => {}, onExit: () => {} });
    try {
      proc.start();
      const state = await proc.request({ type: 'get_state' }, this.opts.catalogTimeoutMs ?? 60_000);
      if (!state.success) return null;
      return { model: modelKey(state.data?.model), effort: typeof state.data?.thinkingLevel === 'string' ? state.data.thinkingLevel : null };
    } catch {
      return null;
    } finally {
      await proc.close(1500);
    }
  }

  /** One short pi command (not RPC); stdout even when it exits non-zero (`auth check` does when not ready). */
  private run(args: string[], timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(this.opts.command, [...this.opts.argsPrefix, ...args], { env: this.env(), timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
        if (stdout) resolve(String(stdout));
        else reject(err ?? new Error('no output'));
      });
    });
  }

  /** Models of the providers signed in to pi, and their thinking levels, from pi itself (no model request). */
  listModels(opts: { refresh?: boolean; cwd?: string | null } = {}): Promise<RuntimeModelCatalog> {
    if (this.opts.problem) return Promise.resolve(this.unavailable(this.opts.problem));
    if (this.disposed) return Promise.resolve(this.unavailable(L('Harness Team 正在退出', 'Harness Team is shutting down')));
    const cwd = opts.cwd && isAbsolute(opts.cwd) && existsSync(opts.cwd) ? opts.cwd : tmpdir();
    const key = pathKey(cwd);
    const cached = this.catalogs.get(key);
    if (cached && !opts.refresh && Date.now() - cached.at < CATALOG_TTL_MS) return cached.value;
    const value = this.readCatalog(cwd);
    const entry = { at: Date.now(), value };
    this.catalogs.set(key, entry);
    void value.then((c) => {
      if (!c.available && this.catalogs.get(key) === entry) this.catalogs.delete(key);
    });
    return value;
  }

  private unavailable(error: Localized): RuntimeModelCatalog {
    return { runtimeKind: 'pi', available: false, source: L('pi RPC get_available_models', 'pi RPC get_available_models'), error, models: [], nativeDefault: null, fetchedAt: new Date().toISOString() };
  }

  private async readCatalog(cwd: string): Promise<RuntimeModelCatalog> {
    const proc = new PiRpcProcess(
      this.opts.command,
      [...this.opts.argsPrefix, '--mode', 'rpc', '--no-session', '--no-skills', '--no-context-files', '--no-mcp', '--no-extensions'],
      { cwd, env: this.env(), protocolLog: this.opts.protocolLog, killTree: this.opts.killTree },
      { onEvent: () => {}, onExit: () => {} },
    );
    const timeoutMs = this.opts.catalogTimeoutMs ?? 60_000;
    try {
      proc.start();
      const state = await proc.request({ type: 'get_state' }, timeoutMs);
      const list = await proc.request({ type: 'get_available_models' }, timeoutMs);
      if (!list.success) return this.unavailable(L('pi 没有给出模型列表：{error}', 'pi gave no model list: {error}', { error: redactText(String(list.error ?? '')) }));
      const models: any[] = Array.isArray(list.data?.models) ? list.data.models : [];
      if (!models.length) {
        return this.unavailable(L('pi 还没有可用的模型：请在你自己的终端运行 pi，用 /login 登录一个模型供应商', 'pi has no model yet: run pi in your own terminal and sign in to a provider with /login'));
      }
      await this.readProviderBilling([...new Set(models.map((m) => String(m.provider)))]);
      const def = state.success ? state.data?.model : null;
      const defKey = modelKey(def);
      const defEffort = state.success && typeof state.data?.thinkingLevel === 'string' ? state.data.thinkingLevel : null;
      const seen = new Set<string>();
      const options: RuntimeModelOption[] = [];
      for (const m of models) {
        const id = modelKey(m);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const efforts = piEfforts(m);
        const billing = this.modelBilling(id);
        options.push({
          id,
          displayName: `${typeof m.name === 'string' && m.name ? m.name : m.id} · ${m.provider}`,
          efforts,
          defaultEffort: defEffort && efforts.includes(defEffort) ? defEffort : null,
          isDefault: id === defKey,
          ...(billing ? { billing } : {}),
          ...(typeof m.cost?.input === 'number' && typeof m.cost?.output === 'number' ? { rates: { input: m.cost.input, output: m.cost.output } } : {}),
          ...(typeof m.contextWindow === 'number' ? { maxContext: m.contextWindow } : {}),
        });
      }
      return {
        runtimeKind: 'pi',
        available: true,
        source: L('pi RPC get_available_models', 'pi RPC get_available_models'),
        error: null,
        models: options,
        nativeDefault: { model: defKey, effort: defEffort, efforts: piEfforts(def) },
        fetchedAt: new Date().toISOString(),
      };
    } catch (e) {
      return this.unavailable(L('无法读取 pi 模型列表：{error}', 'Could not read the pi model list: {error}', { error: redactText((e as Error)?.message ?? String(e)) }));
    } finally {
      await proc.close(1500);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.catalogs.clear();
    await Promise.all([...this.sessions].map((s) => s.close()));
  }
}

type ToolsMode = 'normal' | 'readOnly';

/** One pi process for one member in one chat (restarted on the same pi session when its tools must change). */
class PiSession implements AgentSession {
  nativeSessionId = '';
  info: NoticeText[] = [];
  current: EffectiveModel | null = null;
  permission: EffectivePermission | null = null;
  private rpc: PiRpcProcess | null = null;
  private toolsMode: ToolsMode = 'normal';
  /** pi writes a session to disk with its first message; before that it is resumed with --session-id (created again). */
  private persisted = false;
  /** Harness Team set the model / thinking level on this pi session: back on "follow", pi's own default is set again. */
  private overridden = { model: false, effort: false };
  private turn: PiTurn | null = null;
  /** The running turn's sink while its settings are applied (before the prompt): notices from pi go there. */
  private configSink: TurnEventSink | null = null;
  private turnCount = 0;
  private instructionsFile: string | null = null;
  private readonly adapter: PiAdapter;
  private readonly cwd: string;
  private readonly args: OpenSessionArgs;

  constructor(adapter: PiAdapter, cwd: string, args: OpenSessionArgs) {
    this.adapter = adapter;
    this.cwd = cwd;
    this.args = args;
    if (args.resumeNativeSessionId) {
      this.persisted = true;
      try {
        const saved = args.adapterState ? JSON.parse(args.adapterState) : null;
        if (saved?.persisted === false) this.persisted = false;
        if (saved?.overridden) this.overridden = { model: saved.overridden.model === true, effort: saved.overridden.effort === true };
      } catch {
        // not ours: resumed as written to disk
      }
    }
    if (args.instructions) {
      const dir = join(tmpdir(), 'harness-team-pi');
      mkdirSync(dir, { recursive: true });
      this.instructionsFile = join(dir, `${randomUUID()}.md`);
      writeFileSync(this.instructionsFile, args.instructions, 'utf8');
    }
  }

  get effective(): EffectiveModel | null {
    return this.current;
  }

  /** False once the pi process is gone: the Core opens the session again (and asks the user if pi lost it). */
  alive(): boolean {
    return !!this.rpc?.running;
  }

  private mcpServers(): { name: string; url: string }[] {
    return [this.args.teamMcp, this.args.browserMcp, this.args.desktopMcp].filter((m): m is TeamMcpConfig => !!m).map((m) => ({ name: m.serverName, url: m.url }));
  }

  private saveState() {
    try {
      this.args.onAdapterState?.(this.nativeSessionId, this.adapterState());
    } catch {
      // saved again after the turn
    }
  }

  /** Starts pi on a new session (null) or on this exact one; never on another. */
  async start(resumeId: string | null, model: string | null, effort: string | null): Promise<void> {
    const o = this.adapter.options;
    const args = [...o.argsPrefix, '--mode', 'rpc'];
    if (resumeId) args.push(this.persisted ? '--session' : '--session-id', resumeId);
    if (model) args.push('--model', model);
    if (effort) args.push('--thinking', effort);
    if (this.toolsMode === 'readOnly') args.push('--tools', READ_ONLY_TOOLS);
    const servers = this.mcpServers();
    if (servers.length) args.push('-e', EXTENSION);
    if (this.instructionsFile) args.push('--append-system-prompt', this.instructionsFile);
    const env = this.adapter.env();
    if (servers.length) env.HT_PI_MCP_SERVERS = JSON.stringify(servers);
    const rpc = new PiRpcProcess(o.command, args, { cwd: this.cwd, env, protocolLog: o.protocolLog, killTree: o.killTree }, {
      onEvent: (msg) => this.onEvent(rpc, msg),
      onExit: (reason, code) => this.turn?.processGone(reason, code),
    });
    this.rpc = rpc;
    rpc.start();
    let state: { success: boolean; data?: any; error?: string };
    try {
      state = await rpc.request({ type: 'get_state' }, 60_000);
    } catch (e) {
      const tail = rpc.stderrTail.trim();
      if (resumeId && /No session found/i.test(tail)) {
        throw new ResumeFailedError(`pi session ${resumeId} not found`, 'missing', redactText(tail.split(/\r?\n/).pop() ?? tail));
      }
      if (resumeId) throw new ResumeFailedError(`pi could not open session ${resumeId}`, 'other', redactText(tail || (e as Error).message));
      throw e;
    }
    if (!state.success) throw new NoticeError(L('pi 没有报告会话状态：{error}', 'pi reported no session state: {error}', { error: redactText(String(state.error ?? '')) }));
    const id = typeof state.data?.sessionId === 'string' ? state.data.sessionId : '';
    if (!id) throw new NoticeError(L('pi 没有报告会话 ID', 'pi reported no session id'));
    if (resumeId && id !== resumeId) {
      await rpc.close(1500);
      throw new ResumeFailedError(`pi opened ${id} instead of ${resumeId}`, 'other', null);
    }
    this.nativeSessionId = id;
    if (model) this.overridden.model = true;
    if (effort) this.overridden.effort = true;
    this.noteState(state.data, L('pi get_state', 'pi get_state'));
    const key = this.current?.model ?? null;
    this.info = [
      L('pi 会话：{id}', 'pi session: {id}', { id }),
      L('模型：{model}（{effort}）', 'Model: {model} ({effort})', { model: key ?? '—', effort: this.current?.effort ?? '—' }),
      L('工作目录：{cwd}', 'Working folder: {cwd}', { cwd: this.cwd }),
    ];
  }

  /** pi's records: the running turn's, else a dialog of the user's own extension (while settings are applied) is cancelled. */
  private onEvent(rpc: PiRpcProcess, msg: any) {
    if (this.turn) {
      this.turn.onEvent(msg);
      return;
    }
    if (msg?.type !== 'extension_ui_request') return;
    const n = cancelExtensionDialog(rpc, msg);
    if (n) this.configSink?.(noticeEvent(n));
  }

  private noteState(data: any, source: Localized) {
    this.current = { model: modelKey(data?.model), effort: typeof data?.thinkingLevel === 'string' ? data.thinkingLevel : null, source };
    const readOnly = this.toolsMode === 'readOnly';
    this.permission = {
      native: readOnly ? `--tools ${READ_ONLY_TOOLS}` : 'pi (no approvals)',
      mode: null,
      ...(readOnly ? { nativeReadOnly: true } : {}),
      source: L('pi 启动参数', 'pi start options'),
      risky: readOnly ? null : L('pi 执行命令和修改文件前不会请求批准（pi 本身没有审批）', 'pi runs commands and edits files without asking (pi has no approvals)'),
    };
  }

  private async readState(rpc: PiRpcProcess) {
    const state = await rpc.request({ type: 'get_state' });
    if (state.success) this.noteState(state.data, L('pi get_state', 'pi get_state'));
  }

  /** Same pi session, other tools (a read-only review, and back), or after the process ended. */
  private async restart(mode: ToolsMode, model: string | null, effort: string | null): Promise<void> {
    const old = this.rpc;
    this.rpc = null;
    if (old) await old.close(3000);
    this.toolsMode = mode;
    await this.start(this.nativeSessionId, model, effort);
  }

  /**
   * The member's model and thinking level on the pi session, set before the prompt (never during a turn). A chosen value
   * pi refuses or reports differently fails the turn; back on "follow", pi's own default is set again where Harness
   * Team had changed it (pi keeps a session's last model). Returns why the turn cannot run, or null.
   */
  private async applySettings(rpc: PiRpcProcess, model: string | null, effort: string | null, sink: TurnEventSink): Promise<Localized | null> {
    const unknown = () => sink(noticeEvent(L('读不到 pi 自己的默认设置，这个会话保持当前的模型和推理档', 'Could not read pi’s own defaults; this session keeps its current model and thinking level')));
    // Back on "follow" for the model: pi's default now (read again, never from a list read earlier).
    let wantModel = model;
    if (!model && this.overridden.model) {
      const d = await this.adapter.piDefaults(this.cwd, null);
      if (d?.model) wantModel = d.model;
      else unknown();
    }
    if (wantModel && wantModel !== this.current?.model) {
      const slash = wantModel.indexOf('/');
      const r = slash > 0 ? await rpc.request({ type: 'set_model', provider: wantModel.slice(0, slash), modelId: wantModel.slice(slash + 1) }) : { success: false, error: 'not provider/id' };
      if (!r.success) {
        return L('pi 无法切换到模型 {model}：{error}；本消息未发送', 'pi could not switch to the model {model}: {error}; this message was not sent', { model: wantModel, error: redactText(String(r.error ?? '')) });
      }
      // pi sets the thinking level the new model prefers: read again before deciding on it.
      await this.readState(rpc);
    }
    if (model) this.overridden.model = true;
    else if (wantModel) this.overridden.model = false;
    // Back on "follow" for the thinking level: the final model's own level, as a new pi session on it starts. A model
    // switch alone does not give it: without a preference for the model, pi keeps the session's level (#23562).
    let wantEffort = effort;
    let effortRestored = false;
    if (!effort && this.overridden.effort) {
      const d = await this.adapter.piDefaults(this.cwd, this.current?.model ?? null);
      if (d?.effort) {
        wantEffort = d.effort;
        effortRestored = true;
      } else unknown();
    }
    if (wantEffort && wantEffort !== this.current?.effort) {
      const r = await rpc.request({ type: 'set_thinking_level', level: wantEffort });
      if (!r.success) {
        return L('pi 无法使用推理档 {effort}：{error}；本消息未发送', 'pi could not use the thinking level {effort}: {error}; this message was not sent', { effort: wantEffort, error: redactText(String(r.error ?? '')) });
      }
    }
    if (effort) this.overridden.effort = true;
    else if (effortRestored) this.overridden.effort = false;
    await this.readState(rpc);
    this.saveState();
    const got = this.current!;
    if ((wantModel && wantModel !== got.model) || (wantEffort && wantEffort !== got.effort)) {
      return L('请求 {want}，pi 报告 {got}', 'Requested {want}, pi reports {got}', { want: [wantModel, wantEffort].filter(Boolean).join(' · '), got: [got.model, got.effort].filter(Boolean).join(' · ') });
    }
    return null;
  }

  async runTurn(input: TurnInput, sink: TurnEventSink, signal: AbortSignal): Promise<TurnResult> {
    if (this.turn) return { status: 'failed', error: L('这个 pi 会话已有回合在运行', 'This pi session already has a turn running') };
    if (signal.aborted) return { status: 'interrupted' };
    const cfg = input.config;
    const want: ToolsMode = cfg?.readOnlyReview ? 'readOnly' : 'normal';
    // How the member was shown as billed until now (before this turn reads pi's logins again).
    const shown = this.args.billing ? this.args.billing() : null;
    this.configSink = sink;
    try {
      if (!this.rpc?.running || want !== this.toolsMode) await this.restart(want, cfg?.model ?? null, cfg?.effort ?? null);
      const rpc = this.rpc!;
      const refused = await this.applySettings(rpc, cfg?.model ?? null, cfg?.effort ?? null, sink);
      const effective = this.current!;
      sink({ type: 'config.effective', effective: { ...effective, mismatch: refused } });
      sink({ type: 'permission.effective', permission: this.permission! });
      if (refused) return { status: 'failed', error: refused };
      // A member shown on a subscription never runs on a per-token login without the user choosing it. pi's login for
      // the provider is read again for every turn (the user may have signed in another way since), and only this
      // check counts. `shown` is what this member was told: the last turn's billing, or the model list's when the model
      // was chosen (Core noteChosenBilling), never another member's or a later list read.
      const provider = effective.model?.split('/')[0] ?? null;
      const actual = provider ? await this.adapter.providerBillingNow(provider) : null;
      if (shown === 'subscription' && !actual) {
        return {
          status: 'failed',
          error: L(
            '无法确认 pi 这一回合的模型 {model} 是怎么计费的（pi auth check 没有给出供应商的登录方式），该成员显示的是会员额度，本消息未发送。',
            'Could not tell how pi bills the model {model} for this turn (pi auth check gave no login for its provider); this member shows the membership quota, so the message was not sent.',
            { model: effective.model ?? '?' },
          ),
        };
      }
      if (actual) {
        this.args.onBilling?.(actual, effective.model);
        if (shown === 'subscription' && actual === 'metered_api') {
          return {
            status: 'failed',
            error: L(
              'pi 这一回合会用模型 {model}，它的供应商是用 API Key 登录的（按 token 计费），但该成员显示的是会员额度，本消息未发送。该成员现在标为按量计费：再发一次消息就按 token 计费运行。Harness Team 不会自行切换计费方式。',
              'pi would run this turn on the model {model}, whose provider is signed in with an API key (billed per token), but this member shows the membership quota, so the message was not sent. The member is now marked as billed per token: send the message again to run it per token. Harness Team never switches billing on its own.',
              { model: effective.model ?? '?' },
            ),
          };
        }
      }
      if (signal.aborted) return { status: 'interrupted' };
      const images = imagesOf(input.attachments ?? []);
      const turn = new PiTurn(this, rpc, sink, signal, `${this.nativeSessionId}:${++this.turnCount}`, this.adapter.options.interruptTimeoutMs ?? 20_000);
      this.turn = turn;
      this.configSink = null;
      input.onDispatch?.();
      const accepted = await rpc.request({ type: 'prompt', message: input.text, ...(images.length ? { images } : {}) }).catch((e) => ({ success: false, error: (e as Error).message, data: undefined }));
      if (!accepted.success) {
        this.turn = null;
        return { status: 'failed', error: L('pi 没有接受这条消息：{error}', 'pi did not accept this message: {error}', { error: redactText(String(accepted.error ?? '')) }) };
      }
      if (accepted.data?.disposition === 'handled') {
        // One of the user's own pi extensions took the input: no run starts and nothing is written to the session.
        this.turn = null;
        return { status: 'completed' };
      }
      if (!this.persisted) {
        this.persisted = true;
        this.saveState();
      }
      turn.started();
      const result = await turn.done;
      this.turn = null;
      void this.readContext();
      return result;
    } catch (e) {
      this.turn = null;
      // Restarted for other tools (a read-only review) and pi no longer has the session: this message is not sent, and
      // the next one opens the session through the Core, which asks the user (alive() is false now).
      if (e instanceof ResumeFailedError) {
        return {
          status: 'failed',
          error: L('pi 无法重新打开会话 {id}：{error}；本消息未发送，下一条消息会先请你选择怎么处理这个会话', 'pi could not open the session {id} again: {error}; this message was not sent, and the next one first asks you what to do with the session', { id: this.nativeSessionId, error: e.detail ?? e.message }),
        };
      }
      const notice = e instanceof NoticeError ? e.notice : null;
      return { status: 'failed', error: notice ?? redactText((e as Error)?.message ?? String(e)) };
    } finally {
      this.configSink = null;
    }
  }

  async steer(input: SteerInput): Promise<SteerAnswer> {
    if (!this.turn || !this.rpc?.running) return { ok: false, error: NO_TURN };
    const images = imagesOf(input.attachments ?? []);
    try {
      const r = await this.rpc.request({ type: 'steer', message: input.text, ...(images.length ? { images } : {}) }, 15_000);
      if (r.success) return { ok: true };
      return { ok: false, error: L('pi 没有接收插话：{error}', 'pi did not take the added message: {error}', { error: redactText(String(r.error ?? '')) }) };
    } catch (e) {
      return { ok: false, error: redactText((e as Error).message), unknown: true };
    }
  }

  async contextUsage(): Promise<ContextUsage | null> {
    if (!this.rpc?.running) return null;
    const r = await this.rpc.request({ type: 'get_session_stats' }, 10_000).catch(() => null);
    const c = r?.success ? r.data?.contextUsage : null;
    if (!c || typeof c.tokens !== 'number' || typeof c.contextWindow !== 'number' || c.contextWindow <= 0) return null;
    return { usedTokens: c.tokens, maxTokens: c.contextWindow, percent: Math.min(100, Math.max(0, Number(c.percent) || (c.tokens / c.contextWindow) * 100)), compactAt: null, checkedAt: new Date().toISOString() };
  }

  private async readContext() {
    const usage = await this.contextUsage().catch(() => null);
    if (usage) this.args.onContext?.(this.nativeSessionId, usage);
  }

  adapterState(): string | null {
    return JSON.stringify({ persisted: this.persisted, overridden: this.overridden });
  }

  async close(): Promise<void> {
    this.adapter.forget(this);
    const rpc = this.rpc;
    this.rpc = null;
    if (rpc) await rpc.close(3000);
    if (this.instructionsFile) rmSync(this.instructionsFile, { force: true });
  }
}

/** Images as pi takes them (base64 ImageContent); files are named in the text only. */
function imagesOf(attachments: TurnAttachment[]): { type: 'image'; data: string; mimeType: string }[] {
  const out: { type: 'image'; data: string; mimeType: string }[] = [];
  for (const a of attachments) {
    if (a.kind !== 'image') continue;
    try {
      out.push({ type: 'image', data: readFileSync(a.path).toString('base64'), mimeType: a.mime });
    } catch {
      // gone: the text still names it
    }
  }
  return out;
}

const textOf = (content: unknown): string =>
  Array.isArray(content) ? content.filter((c: any) => c?.type === 'text' && typeof c.text === 'string').map((c: any) => c.text).join('') : typeof content === 'string' ? content : '';

function resultText(result: any): string {
  const t = textOf(result?.content);
  return t.length > DETAIL_MAX ? `${t.slice(0, DETAIL_MAX)}…` : t;
}

/** One prompt and everything pi does for it, until `agent_settled`. */
class PiTurn {
  readonly done: Promise<TurnResult>;
  private finish!: (r: TurnResult) => void;
  private ended = false;
  private assistantIndex = 0;
  private item: string | null = null;
  private readonly usage = new Map<string, TurnUsage>();
  /** Titles of running tools: pi's tool_execution_end carries no arguments. */
  private readonly toolTitles = new Map<string, { title: string; activity: 'command' | 'fileChange' | 'mcpToolCall' | 'other' }>();
  private error: string | null = null;
  private abortRequested = false;
  private readonly session: PiSession;
  private readonly rpc: PiRpcProcess;
  private readonly sink: TurnEventSink;
  private readonly signal: AbortSignal;
  private readonly turnId: string;
  private readonly interruptTimeoutMs: number;

  constructor(session: PiSession, rpc: PiRpcProcess, sink: TurnEventSink, signal: AbortSignal, turnId: string, interruptTimeoutMs: number) {
    this.session = session;
    this.rpc = rpc;
    this.sink = sink;
    this.signal = signal;
    this.turnId = turnId;
    this.interruptTimeoutMs = interruptTimeoutMs;
    this.done = new Promise((r) => (this.finish = r));
    signal.addEventListener('abort', () => void this.abort(), { once: true });
  }

  started() {
    this.emit({ type: 'turn.started', nativeTurnId: this.turnId });
    if (this.signal.aborted) void this.abort();
  }

  private emit(ev: TurnEvent) {
    if (!this.ended) this.sink(ev);
  }

  private async abort() {
    if (this.ended || this.abortRequested) return;
    this.abortRequested = true;
    // pi answers abort once the session is idle (agent_settled normally comes first).
    const r = await this.rpc.request({ type: 'abort' }, this.interruptTimeoutMs).catch(() => null);
    if (this.ended) return;
    if (!r?.success) {
      // Not confirmed: the process goes, so nothing of this turn keeps running.
      this.rpc.kill();
      await Promise.race([this.rpc.closed, sleep(3000)]);
    }
    this.end({ status: 'interrupted', ...this.usageResult() });
  }

  processGone(reason: Localized, code: number | null) {
    this.end({ status: this.abortRequested ? 'interrupted' : 'failed', error: reason, runtimeExited: { code }, ...this.usageResult() });
  }

  private usageResult(): { usage?: TurnUsage[] } {
    return this.usage.size ? { usage: [...this.usage.values()] } : {};
  }

  private end(r: TurnResult) {
    if (this.ended) return;
    this.ended = true;
    this.finish(r);
  }

  private addUsage(message: any) {
    const u = message?.usage;
    if (!u || typeof u !== 'object') return;
    const model = typeof message.provider === 'string' && typeof message.model === 'string' ? `${message.provider}/${message.model}` : null;
    const key = model ?? '';
    const prev = this.usage.get(key) ?? { model, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, costUsd: null };
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    const cost = typeof u.cost?.total === 'number' ? u.cost.total : null;
    this.usage.set(key, {
      model,
      input: prev.input + n(u.input),
      cacheRead: prev.cacheRead + n(u.cacheRead),
      cacheWrite: prev.cacheWrite + n(u.cacheWrite),
      output: prev.output + n(u.output),
      reasoning: prev.reasoning + n(u.reasoning),
      costUsd: cost === null ? prev.costUsd : (prev.costUsd ?? 0) + cost,
    });
  }

  onEvent(msg: any) {
    if (this.ended || !msg || typeof msg.type !== 'string') return;
    switch (msg.type) {
      case 'message_start':
        if (msg.message?.role === 'assistant') this.item = `${this.turnId}:a${++this.assistantIndex}`;
        return;
      case 'message_update': {
        const e = msg.assistantMessageEvent;
        if (e?.type === 'text_delta' && typeof e.delta === 'string' && e.delta) this.emit({ type: 'text.delta', itemId: this.item ?? `${this.turnId}:a0`, text: e.delta });
        return;
      }
      case 'message_end': {
        const m = msg.message;
        if (m?.role !== 'assistant') return;
        const itemId = this.item ?? `${this.turnId}:a0`;
        const text = textOf(m.content);
        if (text) this.emit({ type: 'text.done', itemId, text });
        this.addUsage(m);
        if (m.stopReason === 'error') this.error = typeof m.errorMessage === 'string' && m.errorMessage ? m.errorMessage : 'error';
        // A later answer (pi retried on its own) means the earlier error is over.
        else if (m.stopReason !== 'aborted') this.error = null;
        if (m.stopReason === 'length') this.emit(noticeEvent(L('pi：回复达到了模型的长度上限', 'pi: the reply reached the model’s length limit')));
        this.item = null;
        return;
      }
      case 'tool_execution_start':
      case 'tool_execution_end': {
        const name = String(msg.toolName ?? 'tool');
        const callId = String(msg.toolCallId ?? name);
        const a = msg.args && typeof msg.args === 'object' ? msg.args : {};
        const subject = typeof a.command === 'string' ? a.command : typeof a.path === 'string' ? a.path : typeof a.pattern === 'string' ? a.pattern : '';
        const known = this.toolTitles.get(callId);
        const activity = known?.activity ?? (name === 'bash' || name === 'powershell' ? 'command' : name === 'edit' || name === 'write' ? 'fileChange' : name.startsWith('mcp__') ? 'mcpToolCall' : 'other');
        const title = known?.title ?? (subject ? `${name} ${subject}`.slice(0, 300) : name);
        const done = msg.type === 'tool_execution_end';
        if (done) this.toolTitles.delete(callId);
        else this.toolTitles.set(callId, { title, activity });
        this.emit({
          type: 'activity',
          itemId: `${this.turnId}:t:${callId}`,
          activity,
          title,
          detail: done ? resultText(msg.result) || null : null,
          done,
          ...(done && msg.isError ? { failed: true } : {}),
        });
        return;
      }
      case 'auto_retry_end':
        if (msg.success === true) this.error = null;
        else if (typeof msg.finalError === 'string' && msg.finalError) this.error = msg.finalError;
        return;
      case 'auto_retry_start':
        this.emit(noticeEvent(L('pi 正在重试：{error}', 'pi is retrying: {error}', { error: redactText(String(msg.errorMessage ?? msg.error ?? '')).slice(0, 300) })));
        return;
      case 'compaction_start':
        this.emit(noticeEvent(L('pi 正在压缩上下文', 'pi is compacting the context')));
        return;
      case 'extension_error':
        this.emit(noticeEvent(L('pi 扩展出错：{error}', 'A pi extension failed: {error}', { error: redactText(String(msg.error ?? '')).slice(0, 300) })));
        return;
      case 'extension_ui_request':
        this.extensionUi(msg);
        return;
      case 'agent_settled':
        if (msg.aborted || this.abortRequested) this.end({ status: 'interrupted', ...this.usageResult() });
        else if (this.error) this.end({ status: 'failed', error: L('pi 报告错误：{error}', 'pi reported an error: {error}', { error: redactText(this.error).slice(0, 1000) }), ...this.usageResult() });
        else this.end({ status: 'completed', ...this.usageResult() });
        return;
    }
  }

  /**
   * A dialog from one of the user's own pi extensions (pi itself asks nothing). Harness Team offers no such dialog: it
   * is answered "cancelled" at once and named in the chat. Fire-and-forget warnings and errors are shown as notices.
   */
  private extensionUi(msg: any) {
    const n = cancelExtensionDialog(this.rpc, msg);
    if (n) this.emit(noticeEvent(n));
  }
}

/**
 * A dialog from one of the user's own pi extensions (pi itself asks nothing): Harness Team offers none, so it is answered
 * "cancelled" at once (in a turn or while settings are applied) and named in the chat. Warnings and errors it shows are
 * passed on; other fire-and-forget UI is ignored. Returns the notice to show, if any.
 */
function cancelExtensionDialog(rpc: PiRpcProcess, msg: any): NoticeText | null {
  const method = String(msg?.method ?? '');
  if (['select', 'confirm', 'input', 'editor'].includes(method)) {
    rpc.write({ type: 'extension_ui_response', id: msg.id, cancelled: true });
    const title = redactText(String(msg.title ?? msg.message ?? method)).slice(0, 200);
    return L('pi 的扩展请求了确认（{title}）；Harness Team 不提供这类交互，已取消', 'A pi extension asked for confirmation ({title}); Harness Team offers no such dialog, so it was cancelled', { title });
  }
  if (method === 'notify' && (msg.notifyType === 'error' || msg.notifyType === 'warning')) {
    return L('pi：{text}', 'pi: {text}', { text: redactText(String(msg.message ?? '')).slice(0, 300) });
  }
  return null;
}
