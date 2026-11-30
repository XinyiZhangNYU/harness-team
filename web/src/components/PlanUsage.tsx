import { createContext, useContext } from 'react';
import { PLAN_RUNTIMES, type AgentWithStatus, type ContextUsage, type PlanUsage, type PlanUsageWindow, type RuntimeDescriptor } from '../../../shared/protocol.ts';
import { compactNumber, fullTime } from '../format.ts';
import { usePrefs, type TFunc } from '../i18n.tsx';
import { RUNTIME_NAME } from './RuntimeBadge.tsx';

/** The plan usage each harness last reported (App provides it). */
export const PlanUsageContext = createContext<Partial<Record<PlanUsage['runtime'], PlanUsage>>>({});

const PLAN_NAME: Record<string, string> = { prolite: 'Pro Lite', promax: 'Pro Max' };

export function planName(plan: string): string {
  return PLAN_NAME[plan] ?? plan.split(/[_\s]+/).map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w)).join(' ');
}

export function windowLabel(w: PlanUsageWindow, t: TFunc): string {
  if (w.kind === 'session') return t('plan.session');
  if (w.kind === 'weekly') return t('plan.weekly');
  if (w.kind === 'model') return t('plan.model', { model: w.label ?? '?' });
  if (w.kind === 'extra') return t('plan.extra');
  if (w.label === 'premium' || w.label === 'chat' || w.label === 'month' || w.label === 'monthCode') return t(`plan.label.${w.label}`);
  if (w.minutes && w.minutes % 1440 === 0) return t('plan.days', { n: w.minutes / 1440 });
  if (w.minutes) return t('plan.hours', { n: Math.round(w.minutes / 60) });
  return w.label ?? '?';
}

/** Today: the time; within a week: the weekday and time; later: the date and time. */
export function resetTime(iso: string, locale: string): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  if (d.toDateString() === new Date().toDateString()) return time;
  if (d.getTime() - Date.now() < 6 * 86_400_000) return `${d.toLocaleDateString(locale, { weekday: 'short' })} ${time}`;
  return `${d.toLocaleDateString(locale, { month: 'numeric', day: 'numeric' })} ${time}`;
}

/** The plan usage a member shows: only members on their harness's plan, and only once windows are known. */
export function usePlanOf(agent: Pick<AgentWithStatus, 'runtimeKind' | 'billing' | 'isMock' | 'providerId'>): PlanUsage | null {
  const all = useContext(PlanUsageContext);
  const kind = PLAN_RUNTIMES.find((k) => k === agent.runtimeKind);
  if (agent.isMock || agent.providerId || !kind) return null;
  if (agent.billing === 'metered_api') return null;
  const u = all[kind];
  return u && u.billing !== 'metered_api' && u.windows.some((w) => w.kind !== 'extra') ? u : null;
}

/**
 * What the ring shows: the fuller of the 5-hour and weekly windows (any other window when the plan has neither) and
 * how close that is to the limit: ok under 75%, warn up to 90%, high above (or when the plan reports a limit hit).
 */
export function planRingLevel(usage: PlanUsage): { percent: number; level: 'ok' | 'warn' | 'high' } {
  const main = usage.windows.filter((w) => w.kind === 'session' || w.kind === 'weekly');
  const pool = main.length ? main : usage.windows.filter((w) => w.kind !== 'extra');
  const percent = Math.max(0, ...pool.map((w) => w.usedPercent));
  return { percent, level: usage.limitReached || percent > 90 ? 'high' : percent >= 75 ? 'warn' : 'ok' };
}

/** A small ring next to the member's tag: how much of the plan is used (planRingLevel). */
export function PlanRing({ usage }: { usage: PlanUsage }) {
  const { t, locale } = usePrefs();
  const { percent: top, level } = planRingLevel(usage);
  const lines = usage.windows.map((w) => `${windowLabel(w, t)} ${t('plan.used', { pct: Math.round(w.usedPercent) })}${w.resetsAt ? ` · ${t('plan.resets', { time: resetTime(w.resetsAt, locale) })}` : ''}`);
  const r = 5.5;
  const c = 2 * Math.PI * r;
  return (
    <span className={`plan-ring plan-ring-${level}`} title={lines.join('\n')} aria-label={lines.join('; ')} role="img">
      <svg viewBox="0 0 14 14" width="12" height="12" aria-hidden="true">
        <circle cx="7" cy="7" r={r} className="plan-ring-track" />
        <circle cx="7" cy="7" r={r} className="plan-ring-value" strokeDasharray={`${(c * Math.min(100, top)) / 100} ${c}`} />
      </svg>
    </span>
  );
}

/** How close the context is to being compacted (or to its window when the harness compacts nothing): 75 / 90 %. */
export function contextLevel(usage: ContextUsage): 'ok' | 'warn' | 'high' {
  const share = usage.compactAt ? (usage.usedTokens / Math.min(usage.compactAt, usage.maxTokens)) * 100 : usage.percent;
  return share > 90 ? 'high' : share >= 75 ? 'warn' : 'ok';
}

/**
 * How full the member's context window is in this chat: a tag with a small meter of the share used and a tick where the
 * harness compacts on its own; the tokens on hover.
 */
export function ContextLabel({ usage }: { usage: ContextUsage }) {
  const { t, locale } = usePrefs();
  const n = (v: number) => v.toLocaleString(locale);
  const pct = Math.round(usage.percent);
  const tip = [t(usage.estimated ? 'context.estimatedTokens' : 'context.tokens', { used: n(usage.usedTokens), max: n(usage.maxTokens) })];
  const threshold = usage.compactAtSource === 'estimate' ? 'context.estimatedCompactAt' : usage.compactAtSource === 'setting' ? 'context.configuredCompactAt' : 'context.compactAt';
  if (usage.compactAt) tip.push(t(threshold, { n: n(usage.compactAt) }));
  const mark = usage.compactAt && usage.maxTokens > 0 ? Math.min(100, (usage.compactAt / usage.maxTokens) * 100) : null;
  const fill = `${Math.min(100, Math.max(0, usage.percent))}%`;
  return (
    <span className={`ctx-tag ctx-${contextLevel(usage)}`} title={tip.join('\n')} aria-label={`${t('context.label')} ${pct}% · ${tip.join('; ')}`} role="img">
      <span className="ctx-tag-name" aria-hidden="true">{t('context.label')}</span>
      <span className="ctx-meter" aria-hidden="true">
        <span className="ctx-meter-fill" style={{ width: fill }} />
        {mark !== null && <span className="ctx-meter-mark" style={{ left: `${mark}%` }} />}
      </span>
      <span className="ctx-tag-pct" aria-hidden="true">{pct}%</span>
    </span>
  );
}

/** The member's plan ring, when it runs on its harness's plan and the plan's windows are known. */
export function MemberPlanRing({ agent }: { agent: AgentWithStatus }) {
  const usage = usePlanOf(agent);
  return usage ? <PlanRing usage={usage} /> : null;
}

/** The plan page of the usage dialog: one card per installed harness that has a plan to read. */
export function PlanUsagePanel(props: { runtimes: RuntimeDescriptor[]; usage: Partial<Record<PlanUsage['runtime'], PlanUsage>>; loading: boolean }) {
  const { t, locale } = usePrefs();
  const kinds = PLAN_RUNTIMES.filter((k) => props.usage[k] || props.runtimes.some((r) => r.kind === k && r.available && !r.problem));
  if (!kinds.length) return <div className="usage-empty">{t('plan.empty')}</div>;
  return (
    <div className="plan-cards">
      {kinds.map((k) => {
        const u = props.usage[k];
        const metered = u?.billing === 'metered_api';
        return (
          <section key={k} className={`plan-card plan-${k}`}>
            <header className="plan-card-head">
              <span className={`badge badge-${k}`}>{RUNTIME_NAME[k]}</span>
              {u?.plan && <span className="plan-name">{planName(u.plan)}</span>}
              {metered && <span className="badge badge-metered">{t('plan.metered')}</span>}
              {u?.limitReached && <span className="plan-reached">{t('plan.reached')}</span>}
              {u && (
                <span className="plan-checked" title={fullTime(u.checkedAt, locale)}>
                  {t('plan.checked', { time: resetTime(u.checkedAt, locale) })}
                </span>
              )}
            </header>
            {u?.error && <div className="error-text" title={u.error}>
              {k === 'copilot' && /not authenticated|not logged in|login required/i.test(u.error) ? t('plan.copilotSignIn') : u.error}
            </div>}
            {!u && <div className="hint">{props.loading ? t('usage.loading') : '—'}</div>}
            {u && !metered && !u.windows.length && !u.error && <div className="hint">—</div>}
            {!metered &&
              u?.windows.map((w, i) => (
                <div key={i} className="plan-row">
                  <div className="plan-row-label">
                    <span>{windowLabel(w, t)}</span>
                    {w.resetsAt && <span className="plan-row-reset" title={fullTime(w.resetsAt, locale)}>{t('plan.resets', { time: resetTime(w.resetsAt, locale) })}</span>}
                  </div>
                  <div className="plan-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(w.usedPercent)} aria-label={windowLabel(w, t)}>
                    <span style={{ width: `${Math.min(100, w.usedPercent)}%` }} />
                  </div>
                  <span className="plan-row-pct">{t('plan.used', { pct: Math.round(w.usedPercent) })}</span>
                </div>
              ))}
            {u?.credits && !metered && (
              <div className="plan-credits">
                <span>{t('plan.credits')}</span>
                <span>{u.credits.unlimited ? t('plan.unlimited') : u.credits.balance === null ? '—' : u.credits.balance >= 1_000_000 ? compactNumber(u.credits.balance, locale) : u.credits.balance.toLocaleString(locale, { maximumFractionDigits: 0 })}</span>
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
