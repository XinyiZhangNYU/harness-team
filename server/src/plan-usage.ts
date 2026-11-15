import { PLAN_RUNTIMES, type ContextUsage, type PlanUsage, type PlanUsageWindow, type RuntimeBilling } from '../../shared/protocol.ts';
import type { AdapterRegistry } from './adapters/registry.ts';
import type { RuntimeAdapter } from './adapters/types.ts';
import type { EventBus } from './events.ts';

type PlanRuntime = PlanUsage['runtime'];

/** Seconds or milliseconds since the epoch, or an ISO string, as ISO (null when it is none of these). */
function isoTime(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  if (typeof v === 'string' && v.trim()) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }
  return null;
}

function percent(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.max(0, Math.min(100, v));
}

function num(v: unknown): number | null {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

/** A window by its length: 5 hours = the session window, 7 days = weekly. */
function windowKind(minutes: number | null): PlanUsageWindow['kind'] {
  if (minutes === 300) return 'session';
  if (minutes === 10080) return 'weekly';
  return 'other';
}

/** A plan with no usage to show: the login bills per token. */
export function meteredPlanUsage(runtime: PlanRuntime): PlanUsage {
  return { runtime, billing: 'metered_api', plan: null, windows: [], credits: null, limitReached: false, checkedAt: new Date().toISOString(), error: null };
}

/**
 * Codex `account/rateLimits/read`. Windows are told apart by their length, not by primary/secondary: a plan without a
 * 5-hour window (Pro and above) reports only the weekly one. Other limit ids (model-scoped limits) become `model` rows.
 */
export function codexPlanUsage(res: any, billing: RuntimeBilling | null = 'subscription'): PlanUsage {
  const main = res?.rateLimits && typeof res.rateLimits === 'object' ? res.rateLimits : null;
  const byId: Record<string, any> = res?.rateLimitsByLimitId && typeof res.rateLimitsByLimitId === 'object' ? res.rateLimitsByLimitId : {};
  const windows: PlanUsageWindow[] = [];
  const add = (snap: any, scoped: boolean) => {
    for (const w of [snap?.primary, snap?.secondary]) {
      const used = percent(w?.usedPercent);
      if (!w || used === null) continue;
      const minutes = num(w.windowDurationMins);
      const kind = scoped ? 'model' : windowKind(minutes);
      const label = scoped ? String(snap.limitName ?? snap.limitId ?? '') || null : null;
      windows.push({ kind, label, minutes, usedPercent: used, resetsAt: isoTime(w.resetsAt) });
    }
  };
  add(main, false);
  const mainId = main?.limitId ?? null;
  for (const [id, snap] of Object.entries(byId)) if (snap && id !== mainId && snap !== main) add(snap, true);
  const c = main?.credits;
  const credits =
    c && typeof c === 'object' && (c.hasCredits || c.unlimited)
      ? { balance: num(c.balance), unlimited: c.unlimited === true }
      : null;
  return {
    runtime: 'codex',
    billing,
    plan: typeof main?.planType === 'string' && main.planType !== 'unknown' ? main.planType : null,
    windows: sortWindows(windows),
    credits,
    limitReached: !!main?.rateLimitReachedType || res?.ordinaryUsageAllowed === false,
    checkedAt: new Date().toISOString(),
    error: null,
  };
}

const CLAUDE_WINDOWS: Record<string, { kind: PlanUsageWindow['kind']; label: string | null; minutes: number | null }> = {
  five_hour: { kind: 'session', label: null, minutes: 300 },
  seven_day: { kind: 'weekly', label: null, minutes: 10080 },
  seven_day_opus: { kind: 'model', label: 'Opus', minutes: 10080 },
  seven_day_sonnet: { kind: 'model', label: 'Sonnet', minutes: 10080 },
};

/**
 * Claude Code's `get_usage` control response (experimental in the CLI, so every field is optional here). `limits` is
 * used when present; otherwise the `rate_limits` windows. Plans without a 5-hour window simply do not report one.
 */
export function claudePlanUsage(res: any, billing: RuntimeBilling | null = 'subscription'): PlanUsage {
  const rl = res?.rate_limits && typeof res.rate_limits === 'object' ? res.rate_limits : null;
  const windows: PlanUsageWindow[] = [];
  const limits: any[] = Array.isArray(rl?.limits) ? rl.limits : [];
  for (const l of limits) {
    const used = percent(l?.percent ?? l?.utilization);
    if (used === null) continue;
    const kind = l.kind === 'session' ? 'session' : l.kind === 'weekly_all' ? 'weekly' : l.kind === 'weekly_scoped' ? 'model' : 'other';
    const label = kind === 'model' ? (l.scope?.model?.display_name ?? l.group ?? null) : kind === 'other' ? (l.group ?? l.kind ?? null) : null;
    windows.push({ kind, label: label ? String(label) : null, minutes: kind === 'session' ? 300 : kind === 'other' ? null : 10080, usedPercent: used, resetsAt: isoTime(l.resets_at) });
  }
  if (!windows.length && rl) {
    for (const [key, shape] of Object.entries(CLAUDE_WINDOWS)) {
      const used = percent(rl[key]?.utilization);
      if (used !== null) windows.push({ ...shape, usedPercent: used, resetsAt: isoTime(rl[key].resets_at) });
    }
    for (const m of Array.isArray(rl.model_scoped) ? rl.model_scoped : []) {
      const used = percent(m?.utilization);
      if (used !== null && !windows.some((w) => w.kind === 'model' && w.label === m.display_name)) {
        windows.push({ kind: 'model', label: m.display_name ? String(m.display_name) : null, minutes: 10080, usedPercent: used, resetsAt: isoTime(m.resets_at) });
      }
    }
  }
  // Extra usage is shown as its share of the monthly limit (the amounts' unit is not documented).
  const x = rl?.extra_usage;
  const extra = x && typeof x === 'object' && x.is_enabled ? percent(x.utilization) : null;
  if (extra !== null) windows.push({ kind: 'extra', label: null, minutes: null, usedPercent: extra, resetsAt: null });
  return {
    runtime: 'claude',
    // No plan and no limits: the login bills per token (API key, cloud provider).
    billing: res?.subscription_type ? 'subscription' : res?.rate_limits_available === false && !windows.length ? 'metered_api' : billing,
    plan: typeof res?.subscription_type === 'string' && res.subscription_type ? res.subscription_type : null,
    windows: sortWindows(windows),
    credits: null,
    limitReached: windows.some((w) => w.kind !== 'extra' && w.usedPercent >= 100),
    checkedAt: new Date().toISOString(),
    error: null,
  };
}

/** Grok's amounts come as `{ val: n }`. */
function amount(v: unknown): number | null {
  return num(v && typeof v === 'object' ? (v as { val?: unknown }).val : v);
}

/** A reset time that has not passed yet (Copilot also reports past ones). */
function upcoming(v: unknown): string | null {
  const t = isoTime(v);
  return t && Date.parse(t) > Date.now() ? t : null;
}

/**
 * Grok's `_x.ai/billing` ACP extension (what the Grok CLI's own usage screen reads, no model request). The period is
 * weekly or monthly; its share used is `used` of `monthlyLimit`, else `creditUsagePercent`. The free tier reports
 * neither, so it has no window. On-demand spending is shown as its share of its cap.
 */
export function grokPlanUsage(res: any, billing: RuntimeBilling | null = 'subscription'): PlanUsage {
  const c = res?.config && typeof res.config === 'object' ? res.config : {};
  const period = c.currentPeriod && typeof c.currentPeriod === 'object' ? c.currentPeriod : {};
  const type = String(period.type ?? '');
  const limit = amount(c.monthlyLimit);
  const used = amount(c.used);
  const share = limit !== null && limit > 0 && used !== null ? (used / limit) * 100 : percent(num(c.creditUsagePercent));
  const windows: PlanUsageWindow[] = [];
  if (share !== null) {
    const weekly = /WEEK/i.test(type);
    windows.push({
      kind: weekly ? 'weekly' : 'other',
      label: weekly ? null : /MONTH/i.test(type) ? 'month' : null,
      minutes: weekly ? 10080 : null,
      usedPercent: Math.min(100, Math.max(0, share)),
      resetsAt: isoTime(period.end) ?? isoTime(c.billingPeriodEnd),
    });
  }
  const cap = amount(c.onDemandCap);
  const onDemand = amount(c.onDemandUsed);
  if (cap !== null && cap > 0 && onDemand !== null) windows.push({ kind: 'extra', label: null, minutes: null, usedPercent: Math.min(100, (onDemand / cap) * 100), resetsAt: null });
  const tier = typeof res?.subscription_tier === 'string' && res.subscription_tier.trim() ? res.subscription_tier.trim() : null;
  return {
    runtime: 'grok',
    billing,
    plan: tier,
    windows: sortWindows(windows),
    credits: null,
    limitReached: windows.some((w) => w.kind !== 'extra' && w.usedPercent >= 100),
    checkedAt: new Date().toISOString(),
    error: null,
  };
}

/**
 * Copilot `account.getQuota` (the Copilot SDK's server mode, no model request): premium requests and chat requests,
 * each against the plan's monthly entitlement. Unlimited quotas and quotas the plan does not include are left out.
 */
export function copilotPlanUsage(res: any, billing: RuntimeBilling | null = 'subscription'): PlanUsage {
  const snaps = res?.quotaSnapshots && typeof res.quotaSnapshots === 'object' ? res.quotaSnapshots : {};
  const windows: PlanUsageWindow[] = [];
  let reached = false;
  for (const [key, label] of [['premium_interactions', 'premium'], ['chat', 'chat']] as const) {
    const s = snaps[key];
    const total = num(s?.entitlementRequests);
    if (!s || s.isUnlimitedEntitlement || total === null || total <= 0 || s.hasQuota === false) continue;
    const usedReq = num(s.usedRequests);
    const left = percent(num(s.remainingPercentage));
    const used = usedReq !== null ? Math.min(100, (usedReq / total) * 100) : left !== null ? 100 - left : null;
    if (used === null) continue;
    windows.push({ kind: 'other', label, minutes: null, usedPercent: used, resetsAt: upcoming(s.resetDate) });
    if (used >= 100 && s.usageAllowedWithExhaustedQuota !== true) reached = true;
  }
  // Copilot Free: no premium requests, a limited number of chat requests.
  const premium = snaps.premium_interactions;
  const free = !!premium && !premium.isUnlimitedEntitlement && num(premium.entitlementRequests) === 0 && windows.some((w) => w.label === 'chat');
  return {
    runtime: 'copilot',
    billing,
    plan: free ? 'free' : null,
    windows,
    credits: null,
    limitReached: reached,
    checkedAt: new Date().toISOString(),
    error: null,
  };
}

const KIMI_WINDOWS: Record<string, { kind: PlanUsageWindow['kind']; label: string | null; minutes: number | null }> = {
  limit5h: { kind: 'session', label: null, minutes: 300 },
  limit7d: { kind: 'weekly', label: null, minutes: 10080 },
  monthTotal: { kind: 'other', label: 'month', minutes: null },
  monthCode: { kind: 'other', label: 'monthCode', minutes: null },
};

/**
 * Kimi Code's `GET /api/v1/oauth/usage` (its local `kimi web` server, no model request). `usedRatio` is 0–1. The extra
 * usage wallet is a separate balance and is not shown as part of the plan. `kind: "error"` comes with HTTP 200.
 */
export function kimiPlanUsage(body: any, billing: RuntimeBilling | null = 'subscription'): PlanUsage {
  const data = body?.data;
  if (data?.kind === 'error' || (body?.code !== undefined && body.code !== 0 && !data)) {
    throw new Error(String(data?.message ?? data?.error?.message ?? data?.error ?? body?.msg ?? 'error'));
  }
  const usages = data?.quota?.usages && typeof data.quota.usages === 'object' ? data.quota.usages : {};
  const windows: PlanUsageWindow[] = [];
  for (const [key, shape] of Object.entries(KIMI_WINDOWS)) {
    const ratio = num(usages[key]?.usedRatio);
    if (ratio !== null) windows.push({ ...shape, usedPercent: Math.min(100, Math.max(0, ratio * 100)), resetsAt: isoTime(usages[key].resetAt) });
  }
  return {
    runtime: 'kimi',
    billing,
    plan: null,
    windows: sortWindows(windows),
    credits: null,
    limitReached: windows.some((w) => w.usedPercent >= 100),
    checkedAt: new Date().toISOString(),
    error: null,
  };
}

function contextOf(used: number | null, max: number | null, percentReported: number | null, compactAt: number | null): ContextUsage | null {
  if (used === null || max === null || max <= 0 || used < 0) return null;
  return {
    usedTokens: used,
    maxTokens: max,
    percent: percentReported ?? Math.min(100, (used / max) * 100),
    compactAt: compactAt !== null && compactAt > 0 ? compactAt : null,
    checkedAt: new Date().toISOString(),
  };
}

/** Claude Code's `get_context_usage` control response (what `/context` shows). */
export function claudeContextUsage(res: any): ContextUsage | null {
  const compact = res?.isAutoCompactEnabled === false ? null : num(res?.autoCompactThreshold);
  return contextOf(num(res?.totalTokens), num(res?.maxTokens), percent(res?.percentage), compact);
}

/**
 * Codex `thread/tokenUsage/updated`: the last model call's tokens are what the thread's context holds now, against the
 * model's window. Null until Codex reports the window.
 */
export function codexContextUsage(tokenUsage: any): ContextUsage | null {
  const last = tokenUsage?.last;
  const used = num(last?.totalTokens) ?? (last ? (num(last.inputTokens) ?? 0) + (num(last.outputTokens) ?? 0) : null);
  return contextOf(used, num(tokenUsage?.modelContextWindow), null, null);
}

export function isPlanRuntime(kind: string): kind is PlanRuntime {
  return (PLAN_RUNTIMES as readonly string[]).includes(kind);
}

const ORDER: Record<PlanUsageWindow['kind'], number> = { session: 0, weekly: 1, model: 2, other: 3, extra: 4 };

function sortWindows(w: PlanUsageWindow[]): PlanUsageWindow[] {
  return w.sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
}

/**
 * The last plan usage each harness reported, pushed to the clients as it changes. Reads are spaced out: a harness is
 * asked at most once a minute (10 s when the user asks), and reads make no model request.
 */
export class PlanUsageService {
  private readonly cache = new Map<PlanRuntime, PlanUsage>();
  private readonly reading = new Map<PlanRuntime, Promise<void>>();
  private readonly lastRead = new Map<PlanRuntime, number>();
  private started = false;

  private readonly registry: AdapterRegistry;
  private readonly bus: EventBus;
  private readonly gapMs: number;

  constructor(registry: AdapterRegistry, bus: EventBus, gapMs = 60_000) {
    this.registry = registry;
    this.bus = bus;
    this.gapMs = gapMs;
    registry.onPlanUsage = (u) => this.set(u);
  }

  /** What is known. The first call also reads every harness once in the background. */
  list(): PlanUsage[] {
    if (!this.started) {
      this.started = true;
      void this.refresh(false);
    }
    return [...this.cache.values()];
  }

  async refresh(userAsked: boolean): Promise<PlanUsage[]> {
    this.started = true;
    await Promise.all(this.registry.all().map((a) => this.read(a, userAsked)));
    return [...this.cache.values()];
  }

  private read(a: RuntimeAdapter, userAsked: boolean): Promise<void> {
    if (!a.readPlanUsage || !isPlanRuntime(a.kind)) return Promise.resolve();
    const kind = a.kind;
    const running = this.reading.get(kind);
    if (running) return running;
    if (Date.now() - (this.lastRead.get(kind) ?? 0) < (userAsked ? 10_000 : this.gapMs)) return Promise.resolve();
    this.lastRead.set(kind, Date.now());
    const p = a
      .readPlanUsage()
      .then(
        (u) => {
          if (u) this.set(u);
        },
        (e) => {
          const prev = this.cache.get(kind);
          const error = (e as Error)?.message?.split('\n')[0] || 'error';
          this.set(prev ? { ...prev, error } : { runtime: kind, billing: null, plan: null, windows: [], credits: null, limitReached: false, checkedAt: new Date().toISOString(), error });
        },
      )
      .finally(() => this.reading.delete(kind));
    this.reading.set(kind, p);
    return p;
  }

  set(u: PlanUsage): void {
    this.cache.set(u.runtime, u);
    this.bus.publish({ type: 'plan-usage.updated', usage: u });
  }

  get(kind: PlanRuntime): PlanUsage | null {
    return this.cache.get(kind) ?? null;
  }
}
