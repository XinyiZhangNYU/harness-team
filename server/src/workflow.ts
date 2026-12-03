import type { AgentLanguage, WorkflowBrief, WorkflowDef, WorkflowResponse, WorkflowStepDef, WorkflowTemplate, WorkflowVerdict } from '../../shared/protocol.ts';
import { firstReviewRoles, WORKFLOW_LIMITS } from '../../shared/protocol.ts';
import { redactText } from './redact.ts';

/**
 * Workflows (DETAILED_DESIGN §17): the built-in templates and the checks on an edited one. Segment A has one template,
 * the audit loop; its steps and how they lead to each other are fixed, the rest can be edited.
 */

export const AUDIT_LOOP_ID = 'builtin:audit-loop';
export const DEFAULT_MAX_ROUNDS = 3;
export const DEFAULT_MAX_TURNS = 12;
const MAX_ROUNDS = 10;
const MAX_TURNS = 50;
const NAME_MAX = 80;
const PROMPT_MAX = 4_000;
const TASK_MAX = 4_000;

export function auditLoop(lang: AgentLanguage): WorkflowDef {
  const zh = lang === 'zh';
  return {
    version: 1,
    name: zh ? '实现 → 审计 → 修复 → 复审' : 'Build → Audit → Fix → Recheck',
    roles: [
      { key: 'builder', name: zh ? '实现' : 'Builder' },
      { key: 'auditor', name: zh ? '审计' : 'Auditor' },
    ],
    steps: [
      {
        key: 'implement',
        name: zh ? '实现' : 'Build',
        kind: 'task',
        role: 'builder',
        prompt: zh ? '请完成下面的任务。完成后简要说明改了什么、怎么验证的。' : 'Do the task below. When you are done, say briefly what you changed and how you checked it.',
        confirmBefore: false,
        next: 'audit',
      },
      {
        key: 'audit',
        name: zh ? '审计' : 'Audit',
        kind: 'review',
        role: 'auditor',
        prompt: zh
          ? '请审计上一步的实现。问题：找出真实存在、能复现、用户能实际碰到的缺陷和边界问题，写明位置和复现方式；不提风格偏好。设计意见（可选，不影响结论）：如果你认为设计本身有问题，或者有明显更简单、更稳的路径，单独列出，写明理由和代价。'
          : 'Audit the work of the previous step. Problems: find real defects and edge cases that can be reproduced and that users can actually run into, with where they are and how to reproduce them; no style preferences. Design suggestions (optional, they do not change the verdict): if you think the design itself is wrong, or there is a clearly simpler or sturdier way, list them apart, with the reasons and the cost.',
        readOnly: 'preferred',
        blind: false,
        confirmBefore: false,
        onPass: null,
        onNeedsFix: 'fix',
      },
      {
        key: 'fix',
        name: zh ? '修复' : 'Fix',
        kind: 'task',
        role: 'builder',
        prompt: zh
          ? '请逐条处理审计提出的问题：确认是真实问题的就修复；复现不了、用户碰不到，或和设计文档、已有决定冲突的，不要照改，说明不同意和依据。不要为了通过而同意。修完后逐条说明每个问题是怎么处理的。'
          : 'Handle the problems the audit found one by one: fix the ones that are real; do not change what cannot be reproduced, what users cannot reach, or what goes against the design documents or a decision made, and say why you disagree. Do not agree just to pass. When you are done, say for each one how you handled it.',
        confirmBefore: false,
        next: 'recheck',
      },
      {
        key: 'recheck',
        name: zh ? '复审' : 'Recheck',
        kind: 'review',
        role: 'auditor',
        prompt: zh
          ? '请复审这次修复：逐条确认要处理的问题都已解决，且没有带来新问题。不再提新的设计意见。'
          : 'Recheck the fix: check one by one that the problems it was to handle are solved, and that it brought no new ones. No new design suggestions.',
        readOnly: 'preferred',
        blind: false,
        confirmBefore: false,
        onPass: null,
        onNeedsFix: 'fix',
      },
    ],
    maxRounds: DEFAULT_MAX_ROUNDS,
    maxTurns: DEFAULT_MAX_TURNS,
  };
}

export const MAINTENANCE_ID = 'builtin:maintenance';

/** Look into a problem, fix it (the user approves first; the switch is on the step), then the audit loop. */
export function maintenance(lang: AgentLanguage): WorkflowDef {
  const zh = lang === 'zh';
  const [, audit, fix, recheck] = auditLoop(lang).steps;
  return {
    version: 2,
    name: zh ? '排查 → 修复 → 审计' : 'Investigate → Fix → Audit',
    roles: [
      { key: 'maintainer', name: zh ? '维护' : 'Maintainer' },
      { key: 'auditor', name: zh ? '审计' : 'Auditor' },
    ],
    steps: [
      {
        key: 'investigate',
        name: zh ? '排查' : 'Investigate',
        kind: 'task',
        role: 'maintainer',
        prompt: zh
          ? '请排查下面的问题：找到原因，说明影响范围，提出修复方案。先不要改代码。'
          : 'Look into the problem below: find the cause, say what it affects and propose a fix. Do not change the code yet.',
        confirmBefore: false,
        next: 'repair',
      },
      {
        key: 'repair',
        name: zh ? '修复' : 'Fix',
        kind: 'task',
        role: 'maintainer',
        prompt: zh
          ? '请按排查时提出的方案修复。修完后简要说明改了什么、怎么验证的。'
          : 'Fix it as proposed when you looked into it. When you are done, say briefly what you changed and how you checked it.',
        confirmBefore: true,
        next: 'audit',
      },
      { ...audit!, role: 'auditor' },
      { ...fix!, role: 'maintainer' },
      { ...recheck!, role: 'auditor' },
    ],
    maxRounds: DEFAULT_MAX_ROUNDS,
    maxTurns: DEFAULT_MAX_TURNS,
  };
}

export const PARALLEL_DEV_ID = 'builtin:parallel-dev';
export const RESEARCH_ID = 'builtin:research';
export const REVIEW_EXISTING_ID = 'builtin:review-existing';
export const CROSS_AUDIT_ID = 'builtin:cross-audit';

/** The audit prompt for work already there (no build step before it): the task says where the changes are. */
function auditExisting(zh: boolean): string {
  return zh
    ? '请审计下面任务说明的已有改动（当前工作区的改动、指定的提交或文件）。问题：找出真实存在、能复现、用户能实际碰到的缺陷和边界问题，写明位置和复现方式；不提风格偏好。设计意见（可选，不影响结论）：如果你认为设计本身有问题，或者有明显更简单、更稳的路径，单独列出，写明理由和代价。'
    : 'Audit the existing changes the task names (the working folder’s changes, given commits or files). Problems: find real defects and edge cases that can be reproduced and that users can actually run into, with where they are and how to reproduce them; no style preferences. Design suggestions (optional, they do not change the verdict): if you think the design itself is wrong, or there is a clearly simpler or sturdier way, list them apart, with the reasons and the cost.';
}

/** Agree on the interface, build server and web side at once, audit them together; both sides fix what it finds. */
export function parallelDev(lang: AgentLanguage): WorkflowDef {
  const zh = lang === 'zh';
  const [, audit, fix, recheck] = auditLoop(lang).steps;
  const side = (key: string, role: string, name: string, prompt: string) => ({
    key,
    name,
    steps: [{ key: `${key}-step`, name, kind: 'task' as const, role, prompt, confirmBefore: false, next: null }],
  });
  return {
    version: 2,
    name: zh ? '定接口 → 前后端并行 → 审计' : 'Interface → Server and web at once → Audit',
    roles: [
      { key: 'server', name: zh ? '后端' : 'Server' },
      { key: 'web', name: zh ? '前端' : 'Web' },
      { key: 'auditor', name: zh ? '审计' : 'Auditor' },
    ],
    steps: [
      {
        key: 'contract',
        name: zh ? '定接口' : 'Interface',
        kind: 'task',
        role: 'server',
        prompt: zh
          ? '请先定下前后端之间的接口（数据结构、API、事件、错误），写进设计文档，先不实现。'
          : 'First settle the interface between server and web (data, API, events, errors) and write it into the design document; do not build it yet.',
        confirmBefore: false,
        next: 'build',
      },
      {
        key: 'build',
        name: zh ? '前后端并行' : 'Server and web',
        kind: 'parallel',
        role: '',
        prompt: '',
        branches: [
          side('server', 'server', zh ? '后端' : 'Server', zh ? '请按约定的接口实现后端。' : 'Build the server side of the agreed interface.'),
          side('web', 'web', zh ? '前端' : 'Web', zh ? '请按约定的接口实现前端。' : 'Build the web side of the agreed interface.'),
        ],
        next: 'audit',
      },
      { ...audit!, role: 'auditor', onNeedsFix: 'fixes' },
      {
        key: 'fixes',
        name: zh ? '前后端修复' : 'Fix both sides',
        kind: 'parallel',
        role: '',
        prompt: '',
        branches: [
          side('server-fix', 'server', zh ? '后端' : 'Server', zh ? `${fix!.prompt}只处理后端的问题，前端的交给前端。` : `${fix!.prompt} Handle the server side only; the web side is the web member’s.`),
          side('web-fix', 'web', zh ? '前端' : 'Web', zh ? `${fix!.prompt}只处理前端的问题，后端的交给后端。` : `${fix!.prompt} Handle the web side only; the server side is the server member’s.`),
        ],
        next: 'recheck',
      },
      { ...recheck!, role: 'auditor', onNeedsFix: 'fixes' },
    ],
    maxRounds: DEFAULT_MAX_ROUNDS,
    maxTurns: 14,
  };
}

/** Members look into the same question on their own, at once; one of them brings it together. */
export function research(lang: AgentLanguage): WorkflowDef {
  const zh = lang === 'zh';
  const look = zh
    ? '请独立调研下面的问题：写明结论、依据和来源，以及不确定或没查到的地方。不要参考其他成员的结果。'
    : 'Look into the question below on your own: say what you conclude, why, where it comes from, and what is uncertain or not found. Do not rely on the other members’ results.';
  const branch = (key: string, role: string, name: string) => ({
    key,
    name,
    steps: [{ key: `${key}-look`, name: zh ? '调研' : 'Research', kind: 'task' as const, role, prompt: look, confirmBefore: false, next: null }],
  });
  return {
    version: 2,
    name: zh ? '分头调研 → 汇总' : 'Research apart → Bring together',
    roles: [
      { key: 'first', name: zh ? '调研一' : 'Researcher 1' },
      { key: 'second', name: zh ? '调研二' : 'Researcher 2' },
      { key: 'lead', name: zh ? '汇总' : 'Lead' },
    ],
    steps: [
      {
        key: 'research',
        name: zh ? '分头调研' : 'Research apart',
        kind: 'parallel',
        role: '',
        prompt: '',
        branches: [branch('a', 'first', zh ? '调研一' : 'Researcher 1'), branch('b', 'second', zh ? '调研二' : 'Researcher 2')],
        next: 'summary',
      },
      {
        key: 'summary',
        name: zh ? '汇总' : 'Bring together',
        kind: 'task',
        role: 'lead',
        // The two pieces of research come with the step (the results of the branches): not repeated here.
        prompt: zh
          ? '请汇总两份调研：对比结论，标出一致和矛盾的地方，给出你的判断和还需要确认的问题。'
          : 'Bring the two pieces of research together: compare the conclusions, mark where they agree and where they conflict, and give your judgement and what still needs checking.',
        confirmBefore: false,
        next: null,
      },
    ],
    maxRounds: DEFAULT_MAX_ROUNDS,
    maxTurns: DEFAULT_MAX_TURNS,
  };
}

/** Audit work already done (outside the workflow, by another member or tool); a fix only when it finds problems. */
export function reviewExisting(lang: AgentLanguage): WorkflowDef {
  const zh = lang === 'zh';
  const [, audit, fix, recheck] = auditLoop(lang).steps;
  return {
    version: 2,
    name: zh ? '审计已有改动 → 按需修复 → 复审' : 'Audit existing changes → Fix if needed → Recheck',
    roles: [
      { key: 'auditor', name: zh ? '审计' : 'Auditor' },
      { key: 'fixer', name: zh ? '修复' : 'Fixer' },
    ],
    steps: [
      { ...audit!, prompt: auditExisting(zh), role: 'auditor' },
      { ...fix!, role: 'fixer' },
      { ...recheck!, role: 'auditor' },
    ],
    maxRounds: DEFAULT_MAX_ROUNDS,
    maxTurns: DEFAULT_MAX_TURNS,
  };
}

/**
 * Two members audit the same existing changes on their own, at once; when both pass the run ends, else one fix takes
 * the problems of both, and the first auditor rechecks it.
 */
export function crossAudit(lang: AgentLanguage): WorkflowDef {
  const zh = lang === 'zh';
  const [, audit, fix, recheck] = auditLoop(lang).steps;
  const branch = (key: string, role: string, name: string) => ({
    key,
    name,
    steps: [{ ...audit!, key: `${key}-audit`, name: zh ? '审计' : 'Audit', prompt: auditExisting(zh), role, onPass: null, onNeedsFix: null }],
  });
  return {
    version: 2,
    name: zh ? '两人交叉审计 → 修复 → 复审' : 'Two audits at once → Fix → Recheck',
    roles: [
      { key: 'first', name: zh ? '审计一' : 'Auditor 1' },
      { key: 'second', name: zh ? '审计二' : 'Auditor 2' },
      { key: 'fixer', name: zh ? '修复' : 'Fixer' },
    ],
    steps: [
      {
        key: 'audits',
        name: zh ? '交叉审计' : 'Two audits',
        kind: 'parallel',
        role: '',
        prompt: '',
        branches: [branch('a', 'first', zh ? '审计一' : 'Auditor 1'), branch('b', 'second', zh ? '审计二' : 'Auditor 2')],
        // Both pass: done. Either needs a fix: the fix gets the problems of both.
        onPass: null,
        next: 'fix',
      },
      { ...fix!, role: 'fixer' },
      { ...recheck!, role: 'first' },
    ],
    maxRounds: DEFAULT_MAX_ROUNDS,
    maxTurns: DEFAULT_MAX_TURNS,
  };
}

export function builtInTemplates(lang: AgentLanguage): WorkflowTemplate[] {
  const at = '1970-01-01T00:00:00.000Z';
  return [
    { id: AUDIT_LOOP_ID, builtIn: true, roomId: null, revision: 0, def: auditLoop(lang), updatedAt: at },
    { id: REVIEW_EXISTING_ID, builtIn: true, roomId: null, revision: 0, def: reviewExisting(lang), updatedAt: at },
    { id: CROSS_AUDIT_ID, builtIn: true, roomId: null, revision: 0, def: crossAudit(lang), updatedAt: at },
    { id: MAINTENANCE_ID, builtIn: true, roomId: null, revision: 0, def: maintenance(lang), updatedAt: at },
    { id: PARALLEL_DEV_ID, builtIn: true, roomId: null, revision: 0, def: parallelDev(lang), updatedAt: at },
    { id: RESEARCH_ID, builtIn: true, roomId: null, revision: 0, def: research(lang), updatedAt: at },
  ];
}

export class WorkflowDefError extends Error {}

const text = (v: unknown, max: number, what: string, allowEmpty = false): string => {
  if (typeof v !== 'string') throw new WorkflowDefError(`${what}: not a string`);
  const s = v.trim();
  if ((!s && !allowEmpty) || s.length > max) throw new WorkflowDefError(`${what}: 1-${max} characters`);
  return s;
};
/** true / false only (an imported "false" is an error, not true). Absent: false. */
const bool = (v: unknown, what: string): boolean => {
  if (v === undefined || v === null) return false;
  if (typeof v !== 'boolean') throw new WorkflowDefError(`${what}: true or false`);
  return v;
};
const int = (v: unknown, min: number, max: number, what: string): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) throw new WorkflowDefError(`${what}: a whole number from ${min} to ${max}`);
  return v;
};

/**
 * An edited template, checked against the one it was made from: the same roles and steps leading to each other the same
 * way (segment A edits no structure). Returns a clean copy (unknown fields dropped, text trimmed).
 */
export function checkDef(raw: unknown, base: WorkflowDef): WorkflowDef {
  if (!raw || typeof raw !== 'object') throw new WorkflowDefError('not an object');
  const d = raw as Partial<WorkflowDef>;
  if (d.version !== 1) throw new WorkflowDefError('version: 1');
  if (!Array.isArray(d.roles) || d.roles.length !== base.roles.length) throw new WorkflowDefError('roles: the template’s roles');
  if (!Array.isArray(d.steps) || d.steps.length !== base.steps.length) throw new WorkflowDefError('steps: the template’s steps');
  const roles = base.roles.map((b, i) => {
    const r = d.roles![i] as Partial<WorkflowDef['roles'][number]> | undefined;
    if (!r || r.key !== b.key) throw new WorkflowDefError(`roles[${i}]: ${b.key}`);
    return { key: b.key, name: text(r.name, 40, `roles[${i}].name`) };
  });
  const steps = base.steps.map((b, i): WorkflowStepDef => {
    const s = d.steps![i] as Partial<WorkflowStepDef> | undefined;
    if (!s || s.key !== b.key || s.kind !== b.kind || s.role !== b.role) throw new WorkflowDefError(`steps[${i}]: ${b.key}`);
    if ((s.next ?? null) !== (b.next ?? null) || (s.onPass ?? null) !== (b.onPass ?? null) || (s.onNeedsFix ?? null) !== (b.onNeedsFix ?? null)) {
      throw new WorkflowDefError(`steps[${i}]: the template’s next steps`);
    }
    const out: WorkflowStepDef = {
      key: b.key,
      name: text(s.name, 40, `steps[${i}].name`),
      kind: b.kind,
      role: b.role,
      prompt: text(s.prompt, PROMPT_MAX, `steps[${i}].prompt`),
      confirmBefore: bool(s.confirmBefore, `steps[${i}].confirmBefore`),
    };
    if (b.kind === 'review') {
      const ro = s.readOnly ?? 'preferred';
      if (ro !== 'required' && ro !== 'preferred' && ro !== 'off') throw new WorkflowDefError(`steps[${i}].readOnly`);
      out.readOnly = ro;
      out.blind = bool(s.blind, `steps[${i}].blind`);
      out.onPass = b.onPass ?? null;
      out.onNeedsFix = b.onNeedsFix ?? null;
    } else {
      out.next = b.next ?? null;
    }
    return out;
  });
  return {
    version: 1,
    name: text(d.name, NAME_MAX, 'name'),
    roles,
    steps,
    maxRounds: int(d.maxRounds, 1, MAX_ROUNDS, 'maxRounds'),
    maxTurns: int(d.maxTurns, 1, MAX_TURNS, 'maxTurns'),
  };
}

/** Every step of a template, branch steps included, with the branch it is in (null: the main line). */
export function allSteps(def: Pick<WorkflowDef, 'steps'>): { step: WorkflowStepDef; branch: string | null }[] {
  return def.steps.flatMap((s) => [{ step: s, branch: null }, ...(s.branches ?? []).flatMap((b) => b.steps.map((step) => ({ step, branch: b.key })))]);
}

export const stepOf = (def: WorkflowDef, key: string): WorkflowStepDef => {
  const s = allSteps(def).find((x) => x.step.key === key)?.step;
  if (!s) throw new Error(`workflow step ${key} not found`);
  return s;
};

const KEY = /^[A-Za-z0-9_-]{1,40}$/;
/** `{{ name }}` in a prompt or a wait note. */
const VARIABLE = /\{\{\s*([^{}]*?)\s*\}\}/g;
const STEP_VARIABLE = /^steps\.([A-Za-z0-9_-]{1,40})\.(reply|summary|findings|brief)$/;
const VARIABLE_KINDS: Record<string, WorkflowStepDef['kind'][]> = { reply: ['task', 'review'], summary: ['review'], findings: ['review'], brief: ['task'] };

/**
 * A version-2 template (segment B): any steps, checked on their own. A version-1 one (the audit loop) is checked by the
 * same rules and comes back as version 2. Returns a clean copy (unknown fields dropped, text trimmed).
 */
export function checkDefV2(raw: unknown): WorkflowDef {
  const obj = (v: unknown, what: string): Record<string, unknown> => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new WorkflowDefError(`${what}: not an object`);
    return v as Record<string, unknown>;
  };
  const key = (v: unknown, what: string): string => {
    if (typeof v !== 'string' || !KEY.test(v)) throw new WorkflowDefError(`${what}: 1-40 letters, digits, - or _`);
    return v;
  };
  const d = obj(raw, 'template');
  if (d.version !== 1 && d.version !== 2) throw new WorkflowDefError('version: 2');
  const name = text(d.name, NAME_MAX, 'name');
  if (!Array.isArray(d.roles) || !d.roles.length || d.roles.length > WORKFLOW_LIMITS.roles) throw new WorkflowDefError(`roles: 1-${WORKFLOW_LIMITS.roles} roles`);
  const roleKeys = new Set<string>();
  const roles = d.roles.map((r, i) => {
    const o = obj(r, `roles[${i}]`);
    const k = key(o.key, `roles[${i}].key`);
    if (roleKeys.has(k)) throw new WorkflowDefError(`roles[${i}].key: "${k}" is used twice`);
    roleKeys.add(k);
    return { key: k, name: text(o.name, 40, `roles[${i}].name`) };
  });
  if (!Array.isArray(d.steps) || !d.steps.length) throw new WorkflowDefError('steps: at least one step');

  const keys = new Set<string>();
  const used = new Set<string>();
  const placed: { step: WorkflowStepDef; path: string }[] = [];
  const ref = (v: unknown, what: string): string | null => (v === undefined || v === null ? null : key(v, what));
  const step = (raw: unknown, path: string, inBranch: boolean): WorkflowStepDef => {
    const s = obj(raw, path);
    const k = key(s.key, `${path}.key`);
    if (keys.has(k)) throw new WorkflowDefError(`${path}.key: "${k}" is used twice`);
    keys.add(k);
    if (placed.length >= WORKFLOW_LIMITS.steps) throw new WorkflowDefError(`steps: at most ${WORKFLOW_LIMITS.steps} steps in all`);
    const base = { key: k, name: text(s.name, 40, `${path}.name`) };
    const role = (): string => {
      const r = key(s.role, `${path}.role`);
      if (!roleKeys.has(r)) throw new WorkflowDefError(`${path}.role: no role "${r}"`);
      used.add(r);
      return r;
    };
    let out: WorkflowStepDef;
    if (s.kind === 'task') {
      out = { ...base, kind: 'task', role: role(), prompt: text(s.prompt, PROMPT_MAX, `${path}.prompt`), confirmBefore: bool(s.confirmBefore, `${path}.confirmBefore`), next: ref(s.next, `${path}.next`) };
    } else if (s.kind === 'review') {
      const ro = s.readOnly ?? 'preferred';
      if (ro !== 'required' && ro !== 'preferred' && ro !== 'off') throw new WorkflowDefError(`${path}.readOnly: required, preferred or off`);
      out = {
        ...base,
        kind: 'review',
        role: role(),
        prompt: text(s.prompt, PROMPT_MAX, `${path}.prompt`),
        readOnly: ro,
        blind: bool(s.blind, `${path}.blind`),
        confirmBefore: bool(s.confirmBefore, `${path}.confirmBefore`),
        onPass: ref(s.onPass, `${path}.onPass`),
        onNeedsFix: ref(s.onNeedsFix, `${path}.onNeedsFix`),
      };
    } else if (s.kind === 'wait') {
      out = { ...base, kind: 'wait', role: '', prompt: text(s.prompt, PROMPT_MAX, `${path}.prompt`), next: ref(s.next, `${path}.next`) };
      if (s.minutes !== undefined && s.minutes !== null) out.minutes = int(s.minutes, 1, 10_080, `${path}.minutes`);
    } else if (s.kind === 'parallel') {
      if (inBranch) throw new WorkflowDefError(`${path}.kind: a branch cannot hold a parallel step`);
      const bs = s.branches;
      if (!Array.isArray(bs) || bs.length < 2 || bs.length > WORKFLOW_LIMITS.branches) throw new WorkflowDefError(`${path}.branches: 2-${WORKFLOW_LIMITS.branches} branches`);
      out = { ...base, kind: 'parallel', role: '', prompt: '', branches: [], next: ref(s.next, `${path}.next`) };
      // Where the run goes when every branch ended in a review that passed (absent: always `next`).
      if ('onPass' in s) out.onPass = ref(s.onPass, `${path}.onPass`);
      placed.push({ step: out, path });
      out.branches = bs.map((b, j) => {
        const bp = `${path}.branches[${j}]`;
        const o = obj(b, bp);
        const bk = key(o.key, `${bp}.key`);
        if (keys.has(bk)) throw new WorkflowDefError(`${bp}.key: "${bk}" is used twice`);
        keys.add(bk);
        if (!Array.isArray(o.steps) || !o.steps.length || o.steps.length > WORKFLOW_LIMITS.stepsPerBranch) {
          throw new WorkflowDefError(`${bp}.steps: 1-${WORKFLOW_LIMITS.stepsPerBranch} steps`);
        }
        return { key: bk, name: text(o.name, 40, `${bp}.name`), steps: o.steps.map((x, n) => step(x, `${bp}.steps[${n}]`, true)) };
      });
      if (out.onPass !== undefined) {
        const reviewRoles = firstReviewRoles(out);
        if (new Set(reviewRoles).size !== reviewRoles.length) throw new WorkflowDefError(`${path}.branches: use a different role for each audit branch`);
      }
      return out;
    } else {
      throw new WorkflowDefError(`${path}.kind: task, review, wait or parallel`);
    }
    placed.push({ step: out, path });
    return out;
  };
  const steps = d.steps.map((s, i) => step(s, `steps[${i}]`, false));
  for (const [i, r] of roles.entries()) if (!used.has(r.key)) throw new WorkflowDefError(`roles[${i}]: no step uses this role`);

  // Each line (the main one, each branch) on its own: where steps go, that every step is reached, and that only a
  // needs_fix leads back (a loop has a round limit).
  const line = (list: WorkflowStepDef[], path: (i: number) => string, where: string) => {
    const at = new Map(list.map((s, i) => [s.key, i]));
    const edges = (s: WorkflowStepDef, loops: boolean) => [s.next, s.onPass, ...(loops ? [s.onNeedsFix] : [])].filter((x): x is string => !!x);
    for (const [i, s] of list.entries()) {
      for (const f of ['next', 'onPass', 'onNeedsFix'] as const) {
        const to = s[f];
        if (to && !at.has(to)) throw new WorkflowDefError(`${path(i)}.${f}: no step "${to}" ${where}`);
      }
    }
    const seen = new Set<number>([0]);
    for (const todo = [0]; todo.length; ) {
      for (const to of edges(list[todo.pop()!]!, true)) {
        const j = at.get(to)!;
        if (!seen.has(j)) seen.add(j), todo.push(j);
      }
    }
    for (let i = 0; i < list.length; i++) if (!seen.has(i)) throw new WorkflowDefError(`${path(i)}: no step leads here`);
    const state = new Map<number, 1 | 2>();
    const visit = (i: number) => {
      state.set(i, 1);
      for (const to of edges(list[i]!, false)) {
        const j = at.get(to)!;
        if (state.get(j) === 1) throw new WorkflowDefError(`${path(j)}: steps lead back here without a needs_fix`);
        if (!state.has(j)) visit(j);
      }
      state.set(i, 2);
    };
    for (let i = 0; i < list.length; i++) if (!state.has(i)) visit(i);
  };
  line(steps, (i) => `steps[${i}]`, 'on the main line');
  for (const [i, s] of steps.entries()) {
    for (const [j, b] of (s.branches ?? []).entries()) line(b.steps, (n) => `steps[${i}].branches[${j}].steps[${n}]`, `in branch "${b.key}"`);
  }

  // Variables: known names, steps that exist and have that kind of result.
  const kinds = new Map(placed.map((p) => [p.step.key, p.step]));
  for (const { step: s, path } of placed) {
    for (const m of s.prompt.matchAll(VARIABLE)) {
      const v = m[1]!;
      if (v === 'task') continue;
      const parts = STEP_VARIABLE.exec(v);
      if (!parts) throw new WorkflowDefError(`${path}.prompt: unknown variable {{${v}}}`);
      const target = kinds.get(parts[1]!);
      if (!target) throw new WorkflowDefError(`${path}.prompt: unknown step "${parts[1]}" in {{${v}}}`);
      if (!VARIABLE_KINDS[parts[2]!]!.includes(target.kind)) throw new WorkflowDefError(`${path}.prompt: {{${v}}}: "${parts[1]}" has no ${parts[2]}`);
      if (s.kind === 'review' && s.blind && (parts[2] === 'reply' || parts[2] === 'brief')) throw new WorkflowDefError(`${path}.prompt: a blind review cannot use {{${v}}}`);
    }
  }
  return {
    version: 2,
    name,
    roles,
    steps,
    maxRounds: int(d.maxRounds, 1, MAX_ROUNDS, 'maxRounds'),
    maxTurns: int(d.maxTurns, 1, MAX_TURNS, 'maxTurns'),
  };
}

/** The variables of a prompt or a wait note, filled in (`value` gives null for a step that has no result yet). */
export function fillVariables(text: string, value: (name: string) => string | null, lang: AgentLanguage): string {
  return text.replace(VARIABLE, (_m, v: string) => value(v.trim()) ?? (lang === 'zh' ? '（这一步还没有结果）' : '(this step has no result yet)'));
}

const quiet = (s: string) => s.replace(/@/g, '＠');
const quote = (s: string) => s.split('\n').map((l) => `> ${l}`).join('\n');
const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`);

const cleanList = (xs: string[] | undefined, max: number) => (xs ?? []).map((f) => redactText(clip(f.trim(), 1_000))).filter(Boolean).slice(0, max);

export function cleanVerdict(v: {
  verdict: WorkflowVerdict['verdict'];
  summary?: string;
  findings?: string[];
  suggestions?: string[];
  upheld?: { item: number; reason: string }[];
}): WorkflowVerdict {
  const suggestions = cleanList(v.suggestions, 20);
  const seen = new Set<number>();
  const upheld = (v.upheld ?? [])
    .filter((u) => Number.isSafeInteger(u.item) && u.item > 0 && !seen.has(u.item) && seen.add(u.item))
    .slice(0, RESPONSES_MAX)
    .map((u) => ({ item: u.item, reason: redactText(clip((u.reason ?? '').trim(), 1_000)) }));
  return {
    verdict: v.verdict,
    summary: redactText(clip((v.summary ?? '').trim(), 2_000)),
    findings: cleanList(v.findings, 50),
    ...(suggestions.length ? { suggestions } : {}),
    ...(upheld.length ? { upheld } : {}),
  };
}

export const BRIEF_PART_MAX = 2_000;
/** Answers in one brief: every item a fix can get (50 findings from each review of a parallel step, and more). */
export const RESPONSES_MAX = 400;

export function cleanBrief(b: Partial<WorkflowBrief>): WorkflowBrief {
  const part = (v: string | undefined) => redactText(clip((v ?? '').trim(), BRIEF_PART_MAX));
  const seen = new Set<number>();
  const responses = (b.responses ?? [])
    .filter((r) => Number.isSafeInteger(r.item) && r.item > 0 && ['fixed', 'disputed', 'partial'].includes(r.stance) && !seen.has(r.item) && seen.add(r.item))
    .slice(0, RESPONSES_MAX)
    .map((r) => ({ item: r.item, stance: r.stance, note: redactText(clip((r.note ?? '').trim(), 1_000)) }));
  return {
    scope: part(b.scope),
    verify: part(b.verify),
    intent: part(b.intent),
    gaps: part(b.gaps),
    design: part(b.design),
    ...(responses.length ? { responses } : {}),
  };
}

export interface StepPackageInput {
  lang: AgentLanguage;
  def: WorkflowDef;
  step: WorkflowStepDef;
  round: number;
  /** The run's task (the user's message) and its seq. */
  task: string;
  taskSeq: number;
  /** Where the member can open the task's attachments. */
  attachments: string[];
  /**
   * Fix steps: the review it goes on from. `decidedBy` the reviewer (its verdict) or the user (on the card); `reported`
   * is what the reviewer itself reported (null: nothing). `items` is what to handle, numbered from 1: the suggestions
   * the user adopted (`adopted`), or the reviewer's findings followed by the last `ruled` items, disputed points the
   * user had fixed.
   */
  fix: {
    reviewer: string;
    decidedBy: 'agent' | 'user';
    /** The verdict the review counts as (a user's pass with disputed points ruled to fix still sends work back). */
    decided: WorkflowVerdict['verdict'] | null;
    reported: WorkflowVerdict | null;
    /** It goes on from a review (its verdict and findings are shown); false: only adopted suggestions. */
    review: boolean;
    /** Who gave the adopted suggestions. */
    adoptedBy: string;
    /** The last `adopted` items are suggestions the user adopted (after the findings and the ruled points). */
    adopted: number;
    items: string[];
    ruled: number;
    /** The places (from 0) of the points the user ruled to fix; absent: the last `ruled` before the adopted ones. */
    ruledAt?: number[];
    instructionsAt?: ReadonlyMap<number, string>;
  } | null;
  /** Review steps after a fix: what that fix was to handle, with how the fixer answered each item. */
  checklist: { reviewer: string; adopted: boolean; items: { text: string; instruction?: string; response: WorkflowResponse | null }[] } | null;
  /** The previous step's turn as a handoff package (without its own instruction and task). */
  previous: string | null;
  /** Review steps: the brief the previous task step left (a blind review gets the scope, the checks and the design). */
  brief: WorkflowBrief | null;
  blind: boolean;
  /** Task steps followed by a review: ask for `workflow_brief`. */
  briefWanted: boolean;
  readOnly: boolean;
  /** The member can call `workflow_result` (it has Team tools). */
  teamTools: boolean;
}

/** What a step's member gets after the step prompt: the task, the previous turn and, for a fix, the findings. */
export function buildStepPackage(p: StepPackageInput): string {
  const zh = p.lang === 'zh';
  const out: string[] = [];
  // A branch step is counted in its branch.
  const branch = p.def.steps.flatMap((s) => s.branches ?? []).find((b) => b.steps.some((s) => s.key === p.step.key));
  const line = branch ? branch.steps : p.def.steps;
  const total = line.length;
  const index = line.findIndex((s) => s.key === p.step.key) + 1;
  const where = branch ? (zh ? `分支「${quiet(branch.name)}」` : `branch "${quiet(branch.name)}", `) : '';
  out.push(
    zh
      ? `—— 工作流「${quiet(p.def.name)}」：${quiet(p.step.name)}（${where}第 ${index}/${total} 步${p.round ? `，第 ${p.round} 轮修复` : ''}）——`
      : `—— Workflow "${quiet(p.def.name)}": ${quiet(p.step.name)} (${where}step ${index} of ${total}${p.round ? `, fix round ${p.round}` : ''}) ——`,
  );
  const task = p.task.trim() || (zh ? '（没有填写任务说明，请按本步骤说明进行。）' : '(No task description was provided. Follow the instructions for this step.)');
  out.push('', zh ? `任务（#${p.taskSeq}，用户）：` : `Task (#${p.taskSeq}, from the user):`, quote(quiet(clip(task, TASK_MAX))));
  if (p.attachments.length) out.push(zh ? '  附件：' : '  Attachments:', ...p.attachments.slice(0, 10).map((f) => `  - ${clip(f, 300)}`));
  const one = (s: string) => quiet(s.replace(/\s*\n\s*/g, ' '));
  const instructionLines = (text: string) => [
    zh ? '   用户裁决（按以下意见处理）：' : '   User ruling (follow these instructions):',
    ...text.split('\n').map((line) => `   > ${line}`),
  ];
  /**
   * Numbered lines, every item in full (`extra`: lines under an item): they are what the step is to handle or check,
   * and their number is what responses, upheld points and rulings refer to. Their count and length are capped when stored.
   */
  const list = (title: string, items: string[], extra: (i: number) => string[] = () => [], start = 0) => {
    out.push(title);
    for (const [i, f] of items.entries()) out.push(`${start + i + 1}. ${one(f)}`, ...extra(i));
  };
  const said = (v: WorkflowVerdict['verdict']) =>
    zh ? { pass: '通过', needs_fix: '需要修复', blocked: '无法完成复核' }[v] : { pass: 'passed', needs_fix: 'needs fixing', blocked: 'the review could not be done' }[v];
  if (p.fix) {
    const who = quiet(p.fix.reviewer);
    const r = p.fix.reported;
    const plain = p.fix.items.length - p.fix.adopted;
    if (p.fix.review) {
      if (p.fix.decidedBy === 'agent' && r) out.push('', zh ? `${who} 的结论：${said(r.verdict)}` : `Verdict of ${who}: ${said(r.verdict)}`);
      else {
        out.push(
          '',
          p.fix.decided === 'pass'
            ? zh
              ? p.fix.instructionsAt?.size
                ? '用户在工作流卡片上决定：算通过；下面的分歧按逐条裁决处理'
                : '用户在工作流卡片上决定：算通过；有分歧的条目中，下面这些按审计修'
              : 'The user decided on the workflow card: passed; of the disputed points, the ones below are to be fixed'
            : zh
              ? '用户在工作流卡片上决定：需要修复'
              : 'The user decided on the workflow card: needs fixing',
        );
        out.push(r ? (zh ? `${who} 自己报的结论：${said(r.verdict)}` : `What ${who} reported: ${said(r.verdict)}`) : zh ? `${who} 没有报结论` : `${who} reported no verdict`);
      }
      if (r?.summary) out.push(quote(quiet(r.summary)));
      const ruledAt = new Set(p.fix.ruledAt ?? Array.from({ length: p.fix.ruled }, (_, k) => plain - p.fix!.ruled + k));
      if (plain) {
        list(zh ? `要处理的问题（${who}）：` : `To handle (${who}):`, p.fix.items.slice(0, plain), (i) => {
          const instruction = p.fix!.instructionsAt?.get(i);
          if (instruction) return instructionLines(instruction);
          return ruledAt.has(i) ? [zh ? '   （有分歧，用户在卡片上裁决按审计修）' : '   (disputed; the user ruled on the card to fix it)'] : [];
        });
      }
    }
    if (p.fix.adopted) {
      const by = quiet(p.fix.adoptedBy || p.fix.reviewer);
      out.push('');
      list(
        zh ? `用户在工作流卡片上采纳了 ${by} 的设计意见，请按它们修改：` : `The user adopted these design suggestions of ${by} on the workflow card; make them:`,
        p.fix.items.slice(plain),
        () => [],
        plain,
      );
    }
  }
  if (p.previous) out.push('', p.previous);
  if (p.brief) {
    const b = p.brief;
    const parts: [string, string][] = [
      [zh ? '范围' : 'Scope', b.scope],
      [zh ? '怎么验证' : 'How to check it', b.verify],
      [zh ? '设计依据' : 'Where the design is', b.design ?? ''],
      ...(p.blind
        ? []
        : ([
            [zh ? '说明' : 'Notes', b.intent],
            [zh ? '没验证或没做的' : 'Not checked or not done', b.gaps],
          ] as [string, string][])),
    ];
    const shown = parts.filter(([, v]) => v);
    if (shown.length) {
      out.push('', zh ? '审计说明（实现者提供，仅供参考，不是结论）：' : 'Brief for the review (from the builder; for reference, not a conclusion):');
      for (const [k, v] of shown) out.push(zh ? `${k}：` : `${k}:`, quote(quiet(v)));
    }
  }
  const stance = (s: WorkflowResponse['stance']) =>
    zh ? { fixed: '已修复', disputed: '不同意', partial: '部分处理' }[s] : { fixed: 'fixed', disputed: 'disputed', partial: 'done in part' }[s];
  let contested = false;
  if (p.checklist?.items.length) {
    const who = quiet(p.checklist.reviewer);
    out.push('');
    list(
      p.checklist.adopted
        ? zh
          ? '这次修复要做的、用户采纳的设计意见：'
          : 'What this fix was to make (design suggestions the user adopted):'
        : zh
          ? `这次修复要处理的问题（${who}）：`
          : `What this fix was to handle (${who}):`,
      p.checklist.items.map((x) => x.text),
      (i) => {
        const { instruction, response: r } = p.checklist!.items[i]!;
        const lines = instruction ? instructionLines(instruction) : [];
        if (!r) return [...lines, zh ? '   修复者：没有回应' : '   Fixer: no answer'];
        if (r.stance !== 'fixed') contested = true;
        return [...lines, `   ${zh ? '修复者：' : 'Fixer: '}${stance(r.stance)}${r.note ? ` — ${one(r.note)}` : ''}`];
      },
    );
  }
  if (p.blind) out.push('', zh ? '这是盲审：只按任务、改动和代码本身判断。' : 'This is a blind review: judge by the task, the changes and the code itself.');
  if (p.readOnly) out.push('', zh ? '本回合是只读的，不要修改文件。' : 'This turn is read-only; do not change files.');
  if (p.step.kind === 'review') {
    out.push(
      '',
      p.teamTools
        ? zh
          ? '复核完成后，请调用 workflow_result 提交结论：pass（没有需要修复的问题）、needs_fix（列出问题）或 blocked（无法完成复核，说明原因）。工作流按这个结论推进。设计意见放在 suggestions 里，不影响结论。'
          : 'When the review is done, call workflow_result with your verdict: pass (nothing to fix), needs_fix (list the problems) or blocked (the review cannot be done; say why). The workflow goes on by this verdict. Design suggestions go in suggestions; they do not change the verdict.'
        : zh
          ? '复核完成后，请在回复里写明结论：通过、需要修复（列出问题）或无法完成；由用户在工作流卡片上确认。'
          : 'When the review is done, state your verdict in your reply: pass, needs fixing (list the problems) or cannot be done; the user confirms it on the workflow card.',
    );
    if (contested && p.teamTools) {
      out.push(
        zh
          ? '修复者不同意或只部分处理的条目：看完它的理由，接受的就不再提；仍然坚持的，在 upheld 里填序号和理由，由用户裁决。这些条目不要再写进 findings。'
          : 'Items the fixer disputed or did in part: once you have read why, drop the ones you accept; for the ones you still hold, put the number and your reason in upheld, and the user rules on them. Do not list these again in findings.',
      );
    }
  }
  // The workflow hands the result on: an @ would start a turn of its own outside it. A step with nothing after it is told so.
  const goesOn = p.step.kind === 'review' ? !!(p.step.onPass || p.step.onNeedsFix) : !!p.step.next || p.def.steps.some((s) => s.branches?.some((b) => b.steps.includes(p.step)) && s.next);
  out.push(
    '',
    goesOn
      ? zh
        ? '这一步完成后，工作流会把结果交给下一步，不需要 @ 其他成员。'
        : 'When this step is done, the workflow hands the result to the next step; there is no need to @ other members.'
      : zh
        ? '这是工作流的最后一步，不需要 @ 其他成员。'
        : 'This is the last step of the workflow; there is no need to @ other members.',
  );
  if (p.step.kind === 'task' && p.briefWanted) {
    out.push(
      '',
      zh
        ? `完成后，请调用 workflow_brief 给后面的复核留一份审计说明：范围（文件、提交区间、不在范围内的）、怎么构建和验证、设计依据（相关的设计文档和章节、已有的决定）、${p.fix ? '整体怎么处理的' : '原本要做成什么样'}、没验证或已知没做的。`
        : `When you are done, call workflow_brief to leave a brief for the review: the scope (files, commit range, what is not part of it), how to build and check it, where the design is (design documents and sections, decisions made), ${p.fix ? 'how you handled it overall' : 'what it was meant to do'}, and what was not checked or is known not done.`,
    );
    if (p.fix?.items.length) {
      out.push(
        zh
          ? '在 responses 里逐条回应上面要处理的每一条（按序号）：fixed（已修复，写明改在哪、怎么验证）、disputed（不同意，给出依据：复现不了、用户碰不到，或和设计文档、已有决定冲突，引用出处）、partial（部分处理，写明做了什么、剩下的为什么没做）。不同意的不要照改；也不要为了通过而同意。'
          : 'In responses, answer each item to handle above (by its number): fixed (say where and how you checked it), disputed (give grounds: it cannot be reproduced, users cannot reach it, or it goes against the design documents or a decision made; cite where), partial (say what you did and why not the rest). Do not make what you dispute; do not agree just to pass either.',
      );
    }
  }
  return redactText(out.join('\n'));
}
