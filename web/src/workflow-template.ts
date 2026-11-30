import { WORKFLOW_LIMITS, firstReviewRoles, independentReviewRoles, type AgentWithStatus, type WorkflowDef, type WorkflowRun, type WorkflowStepDef, type WorkflowStepKind, type WorkflowTemplate, type WorkflowTemplateList } from '../../shared/protocol.ts';

/** Ordered for both the editor and the progress card. Branch steps have the same stable keys as main steps. */
export function workflowSteps(def: WorkflowDef): WorkflowStepDef[] {
  return def.steps.flatMap((step) => [step, ...(step.branches ?? []).flatMap((branch) => branch.steps)]);
}

export function workflowRoleReviews(steps: WorkflowStepDef[], role: string): WorkflowStepDef[] {
  return steps.filter((step) => step.kind === 'review' && step.role === role);
}

/** Members assigned to another independent review or retained by its current run. */
export function workflowReviewerExclusions(def: WorkflowDef, role: string, bindings: Record<string, string>, run?: Pick<WorkflowRun, 'stepKey' | 'attempts'>): Set<string> {
  const peers = new Set(independentReviewRoles(def).filter((group) => group.includes(role)).flatMap((group) => group.filter((key) => key !== role)));
  const excluded = new Set([...peers].flatMap((key) => bindings[key] ? [bindings[key]!] : []));
  if (peers.size && run && def.steps.some((step) => step.key === run.stepKey && step.kind === 'parallel')) {
    const fork = run.attempts.findLast(({ stepKey }) => stepKey === run.stepKey);
    if (fork) {
      const peerSteps = new Set(workflowSteps(def).filter((step) => step.kind === 'review' && peers.has(step.role)).map(({ key }) => key));
      for (const a of run.attempts) {
        if (peerSteps.has(a.stepKey) && a.createdAt >= fork.createdAt && a.agentId && a.messageId && a.state !== 'pending' && a.state !== 'skipped') {
          excluded.add(a.agentId);
        }
      }
    }
  }
  return excluded;
}

export function workflowInheritedBindings(template: WorkflowTemplate, last: WorkflowTemplateList['last'] | undefined,
  members: AgentWithStatus[], readOnly: ReadonlySet<string>, blind: ReadonlySet<string>): Record<string, string> {
  if (!last) return {};
  const steps = workflowSteps(template.def);
  const name = (role: { name: string }) => role.name.trim().normalize('NFKC').toLowerCase();
  const source = last.roles ?? (last.templateId === template.id ? template.def.roles : []);
  return Object.fromEntries(template.def.roles.flatMap((role) => {
    const matches = source.filter((prior) => name(prior) === name(role));
    if (matches.length !== 1 || template.def.roles.filter((other) => name(other) === name(role)).length !== 1) return [];
    const id = last.bindings[matches[0]!.key];
    if (!id || !members.some((member) => member.id === id && !member.deletedAt && member.status !== 'offline')) return [];
    const reviews = workflowRoleReviews(steps, role.key);
    if (reviews.some((step) => (step.readOnly === 'required' && !readOnly.has(id)) || (step.blind && !blind.has(id)))) return [];
    return [[role.key, id]];
  }));
}

/** Stable ASCII identifiers for readable variables and template files. */
export function workflowStepKey(name: string, kind: WorkflowStepKind, used: ReadonlySet<string>): string {
  const base = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || kind;
  const short = base.slice(0, 32).replace(/-+$/, '') || kind;
  if (!used.has(short)) return short;
  for (let suffix = 2; ; suffix++) {
    const key = `${short}-${suffix}`;
    if (!used.has(key)) return key;
  }
}

/** `role-1`, `role-2`…: the first one not taken. */
export function workflowRoleKey(used: ReadonlySet<string>): string {
  for (let n = 1; ; n++) if (!used.has(`role-${n}`)) return `role-${n}`;
}

export function newWorkflowStep(kind: WorkflowStepKind, name: string, role: string, used: ReadonlySet<string>): WorkflowStepDef {
  return { key: workflowStepKey(name, kind, used), name, kind, role: kind === 'task' || kind === 'review' ? role : '', prompt: '' };
}

/** Renaming a newly created step also updates its graph edges and references, including those in other branches. */
export function rekeyWorkflowStep(def: WorkflowDef, oldKey: string, newKey: string): WorkflowDef {
  const key = <T extends string | null | undefined>(value: T): T | string => value === oldKey ? newKey : value;
  const rewrite = (steps: WorkflowStepDef[]): WorkflowStepDef[] => steps.map((step) => ({
    ...step,
    key: key(step.key),
    prompt: step.prompt.replace(/(\{\{\s*steps\.)([A-Za-z0-9_-]+)\./g, (match, prefix: string, referenced: string) =>
      referenced === oldKey ? `${prefix}${newKey}.` : match),
    next: key(step.next),
    onPass: key(step.onPass),
    onNeedsFix: key(step.onNeedsFix),
    ...(step.branches && { branches: step.branches.map((branch) => ({ ...branch, steps: rewrite(branch.steps) })) }),
  }));
  return { ...def, steps: rewrite(def.steps) };
}

export const workflowRouteFields = ['next', 'onPass', 'onNeedsFix'] as const;
export const workflowForwardEdge = (step: WorkflowStepDef) => (step.kind === 'review' ? 'onPass' : 'next');
export const workflowHasParallelVerdict = (step: WorkflowStepDef) => step.kind === 'parallel' && step.onPass !== undefined;
export function workflowDuplicateReviewerRoles(def: WorkflowDef): WorkflowStepDef[] {
  return def.steps.filter((step) => {
    if (!workflowHasParallelVerdict(step)) return false;
    const roles = firstReviewRoles(step);
    return new Set(roles).size !== roles.length;
  });
}
const forwardRoutes = (step: WorkflowStepDef): readonly ('next' | 'onPass')[] =>
  workflowHasParallelVerdict(step) ? ['next', 'onPass'] : [workflowForwardEdge(step)];

/** The step a step goes on to (a review: when it passes); null ends its line. */
export function workflowForward(step: WorkflowStepDef): string | null {
  return step[workflowForwardEdge(step)] ?? null;
}

/** The order of a line is its flow: a step goes on to the one listed after it, unless it jumps somewhere else. */
export function workflowFollowsOrder(line: WorkflowStepDef[], index: number): boolean {
  const step = line[index];
  return !!step && workflowForward(step) === (line[index + 1]?.key ?? null);
}

/** The step a review before `index` would send work back to: the nearest member task (or parallel step) above it. */
function repairBefore(line: WorkflowStepDef[], index: number): string | null {
  return line.slice(0, index).findLast(({ kind }) => kind === 'task' || kind === 'parallel')?.key ?? null;
}

/** Splice into the direct route between neighbours. A jump, a repair edge, or an explicit end stays as configured. */
export function insertWorkflowStep(line: WorkflowStepDef[], index: number, step: WorkflowStepDef): WorkflowStepDef[] {
  const at = Math.max(0, Math.min(index, line.length));
  const previous = line[at - 1];
  const nextKey = line[at]?.key;
  const added = step.kind === 'review'
    ? { ...step, onPass: step.onPass === undefined ? nextKey : step.onPass,
        onNeedsFix: step.onNeedsFix === undefined ? repairBefore(line, at) : step.onNeedsFix }
    : { ...step, next: step.next === undefined ? nextKey : step.next };
  const head = line.slice(0, at);
  if (previous && ((nextKey && workflowForward(previous) === nextKey) || (previous.kind !== 'review' && previous.next === undefined))) {
    head[at - 1] = { ...previous, [workflowForwardEdge(previous)]: step.key };
  }
  return [...head, added, ...line.slice(at)];
}

export function appendWorkflowStep(steps: WorkflowStepDef[], step: WorkflowStepDef): WorkflowStepDef[] {
  return insertWorkflowStep(steps, steps.length, step);
}

export function removeWorkflowStep(steps: WorkflowStepDef[], key: string): WorkflowStepDef[] {
  const removed = steps.find((step) => step.key === key);
  if (!removed) return steps;
  const rest = steps.filter((step) => step.key !== key);
  return rest.map((step, index) => {
    const next = workflowForward(removed);
    const redirected = forwardRoutes(step).filter((edge) => step[edge] === key);
    const linked = redirected.length ? { ...step, ...Object.fromEntries(redirected.map((edge) => [edge, next === step.key ? null : next])) } : step;
    return step.onNeedsFix === key ? { ...linked, onNeedsFix: repairBefore(rest, index) } : linked;
  });
}

export function moveWorkflowStep(line: WorkflowStepDef[], from: number, to: number): WorkflowStepDef[] {
  if (from === to || !line[from] || to < 0 || to >= line.length) return line;
  const moved = [...line];
  moved.splice(to, 0, ...moved.splice(from, 1));
  // On a plain chain the outline defines the order. On a branched route, preserve the configured destinations.
  if (line.every((step, index) => step.kind !== 'review' && !workflowHasParallelVerdict(step) && workflowFollowsOrder(line, index))) {
    return moved.map((step, index) => ({ ...step, next: moved[index + 1]?.key ?? null }));
  }
  return moved[0] !== line[0] && routeProblems(moved).some(({ code }) => code === 'unreachable') ? line : moved;
}

/** Where a step is: on the main line (`branch` null) or in a branch of a parallel step. */
export interface WorkflowPlace {
  parallel: string | null;
  branch: string | null;
  index: number;
  line: WorkflowStepDef[];
}

export function workflowPlace(def: WorkflowDef, key: string): WorkflowPlace | null {
  const main = def.steps.findIndex((step) => step.key === key);
  if (main >= 0) return { parallel: null, branch: null, index: main, line: def.steps };
  for (const step of def.steps) {
    for (const branch of step.branches ?? []) {
      const index = branch.steps.findIndex((item) => item.key === key);
      if (index >= 0) return { parallel: step.key, branch: branch.key, index, line: branch.steps };
    }
  }
  return null;
}

/** Possible parallel groups feeding this step, past intervening waits and branch entry points. */
export function workflowJoinedSources(def: WorkflowDef, key: string): WorkflowStepDef[] {
  const visited = new Set<string>();
  const sources = new Set<WorkflowStepDef>();
  const visit = (target: string) => {
    if (visited.has(target)) return;
    visited.add(target);
    const place = workflowPlace(def, target);
    if (!place) return;
    for (const preceding of place.line) {
      if (!forwardRoutes(preceding).some((edge) => preceding[edge] === target) && preceding.onNeedsFix !== target) continue;
      if (preceding.kind === 'parallel' && preceding.key !== key) sources.add(preceding);
      if (preceding.kind === 'wait') visit(preceding.key);
    }
    if (place.parallel && place.index === 0) visit(place.parallel);
  };
  visit(key);
  return [...sources];
}

/** The template with one of its lines replaced. */
export function withWorkflowLine(def: WorkflowDef, place: Pick<WorkflowPlace, 'parallel' | 'branch'>, line: WorkflowStepDef[]): WorkflowDef {
  if (place.branch === null) return { ...def, steps: line };
  return {
    ...def,
    steps: def.steps.map((step) => step.key !== place.parallel ? step : {
      ...step,
      branches: step.branches?.map((branch) => (branch.key === place.branch ? { ...branch, steps: line } : branch)),
    }),
  };
}

export function patchWorkflowStep(def: WorkflowDef, key: string, changes: Partial<WorkflowStepDef>): WorkflowDef {
  const patch = (steps: WorkflowStepDef[]): WorkflowStepDef[] => steps.map((step) => {
    if (step.key === key) return { ...step, ...changes };
    return step.branches ? { ...step, branches: step.branches.map((branch) => ({ ...branch, steps: patch(branch.steps) })) } : step;
  });
  return { ...def, steps: patch(def.steps) };
}

/** The step a server check error is about (`steps[2].branches[0].steps[1].next: …`), by its place in the template. */
export function workflowErrorStep(def: WorkflowDef, message: string): { key: string; rest: string } | null {
  const path = /steps\[(\d+)\](?:\.branches\[(\d+)\](?:\.steps\[(\d+)\])?)?/.exec(message);
  const step = path ? def.steps[Number(path[1])] : undefined;
  if (!path || !step) return null;
  const inner = path[3] === undefined ? undefined : step.branches?.[Number(path[2])]?.steps[Number(path[3])];
  return { key: (inner ?? step).key, rest: message.slice(path.index + path[0].length).replace(/^[.:\s]+/, '') };
}

/** What stops a template from being saved, found before it is sent. */
export type WorkflowProblem =
  | { code: 'name' | 'limits' | 'noSteps' }
  | { code: 'roleName' | 'roleUnused'; role: string }
  | { code: 'stepName' | 'stepRole' | 'stepPrompt' | 'missingRoute' | 'forwardLoop' | 'duplicateAuditRoles'; step: string }
  | { code: 'unreachable'; step: string; connectFrom?: string }
  | { code: 'missingVariable'; step: string; reference: string; source: string }
  | { code: 'invalidVariable'; step: string; reference: string };

function routeProblems(line: WorkflowStepDef[]): WorkflowProblem[] {
  if (!line.length) return [];
  const found: WorkflowProblem[] = [];
  const byKey = new Map(line.map((step) => [step.key, step]));
  const walk = (key: string, seen: Set<string>, includeRepair: boolean) => {
    const step = byKey.get(key);
    if (!step || seen.has(key)) return;
    seen.add(key);
    const targets = forwardRoutes(step).map((edge) => step[edge]);
    if (includeRepair) targets.push(step.onNeedsFix);
    for (const target of targets) if (target) walk(target, seen, includeRepair);
  };
  const reachable = new Set<string>();
  walk(line[0]!.key, reachable, true);
  for (const [index, step] of line.entries()) {
    const forward = new Set<string>();
    for (const edge of forwardRoutes(step)) {
      const next = step[edge];
      if (next) walk(next, forward, false);
    }
    if (workflowRouteFields.some((edge) => step[edge] && !byKey.has(step[edge]!))) found.push({ code: 'missingRoute', step: step.key });
    if (forward.has(step.key)) found.push({ code: 'forwardLoop', step: step.key });
    if (reachable.has(step.key)) continue;
    const prior = line[index - 1];
    const connectFrom = prior && prior.kind !== 'review' && reachable.has(prior.key) && workflowForward(prior) === null && !forward.has(prior.key) ? prior.key : undefined;
    found.push({ code: 'unreachable', step: step.key, connectFrom });
  }
  return found;
}

export const workflowVariablePattern = /\{\{\s*([^{}]+?)\s*\}\}/g;

export function workflowProblems(def: WorkflowDef): WorkflowProblem[] {
  const out: WorkflowProblem[] = [];
  const whole = (value: number, max: number) => Number.isSafeInteger(value) && value >= 1 && value <= max;
  if (!def.name.trim()) out.push({ code: 'name' });
  if (!whole(def.maxRounds, 10) || !whole(def.maxTurns, 50)) out.push({ code: 'limits' });
  const steps = workflowSteps(def);
  if (!steps.length) out.push({ code: 'noSteps' });
  const roles = new Set(def.roles.map(({ key }) => key));
  for (const step of steps) {
    if (!step.name.trim()) out.push({ code: 'stepName', step: step.key });
    else if ((step.kind === 'task' || step.kind === 'review') && !roles.has(step.role)) out.push({ code: 'stepRole', step: step.key });
    else if (step.kind !== 'parallel' && !step.prompt.trim()) out.push({ code: 'stepPrompt', step: step.key });
  }
  const used = new Set(steps.map(({ role }) => role));
  for (const role of def.roles) {
    if (!role.name.trim()) out.push({ code: 'roleName', role: role.key });
    else if (steps.length && !used.has(role.key)) out.push({ code: 'roleUnused', role: role.key });
  }
  for (const step of workflowDuplicateReviewerRoles(def)) out.push({ code: 'duplicateAuditRoles', step: step.key });
  out.push(...routeProblems(def.steps));
  for (const step of def.steps) for (const branch of step.branches ?? []) out.push(...routeProblems(branch.steps));
  const stepKeys = new Set(steps.map(({ key }) => key));
  for (const step of steps) {
    const valid = new Set(workflowReferences(def, step, true).map(({ value }) => value));
    const refs = new Set([...step.prompt.matchAll(workflowVariablePattern)].map((match) => match[1]!));
    for (const reference of refs) {
      const source = /^steps\.([\w-]+)\./.exec(reference)?.[1];
      if (source && !stepKeys.has(source)) out.push({ code: 'missingVariable', step: step.key, reference, source });
      else if (!valid.has(reference)) out.push({ code: 'invalidVariable', step: step.key, reference });
    }
  }
  return out;
}

type WorkflowReference = { value: string; step?: string; field: 'task' | 'reply' | 'summary' | 'findings' | 'brief' };

/** The variables a step's instructions may use. A branch step is named with its branch (branches often repeat step names). */
export function workflowReferences(def: WorkflowDef, step: WorkflowStepDef, includeSelf = false): WorkflowReference[] {
  const options: WorkflowReference[] = [{ value: 'task', field: 'task' }];
  const named = def.steps.flatMap((main) => [
    { step: main, name: main.name },
    ...(main.branches ?? []).flatMap((branch) => branch.steps.map((inner) => ({ step: inner, name: `${branch.name} › ${inner.name}` }))),
  ]);
  for (const { step: previous, name } of named) {
    if ((!includeSelf && previous.key === step.key) || previous.kind === 'wait' || previous.kind === 'parallel') continue;
    const fields: WorkflowReference['field'][] = previous.kind === 'review' ? ['summary', 'findings'] : ['brief'];
    if (!step.blind) fields.unshift('reply');
    for (const field of fields) {
      if (step.blind && field === 'brief') continue;
      options.push({ value: `steps.${previous.key}.${field}`, step: name, field });
    }
  }
  return options;
}

export function canAddWorkflowStep(def: WorkflowDef, branch: WorkflowStepDef[] | undefined, kind: WorkflowStepKind): boolean {
  const slots = kind === 'parallel' ? 3 : 1;
  return workflowSteps(def).length + slots <= WORKFLOW_LIMITS.steps && (!branch || branch.length < WORKFLOW_LIMITS.stepsPerBranch);
}

export function workflowSharesBranchFolder(def: WorkflowDef, bindings: Record<string, string>, folderOf: (memberId: string) => string | null): boolean {
  return def.steps.some((step) => {
    const owners = new Map<string, string>();
    return step.branches?.some((branch) => branch.steps.some((memberStep) => {
      const folder = folderOf(bindings[memberStep.role] ?? '');
      if (!folder) return false;
      const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(folder);
      const key = windows ? folder.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : folder.replace(/\/+$/, '') || '/';
      const owner = owners.get(key);
      owners.set(key, branch.key);
      return owner !== undefined && owner !== branch.key;
    }));
  });
}
