import type { WorkflowDef } from '../../shared/protocol.ts';

export type WorkflowFileFormat = 'json' | 'yaml';
export const WORKFLOW_FILE_MAX_BYTES = 1_000_000;

export async function readWorkflowTemplateFile(file: File): Promise<unknown> {
  const source = await file.text();
  let value: unknown;
  if (file.name.toLowerCase().endsWith('.json')) value = JSON.parse(source);
  else {
    const { load, JSON_SCHEMA } = await import('js-yaml');
    value = load(source, { schema: JSON_SCHEMA });
  }
  if (!value || typeof value !== 'object' || !('harnessTeamWorkflow' in value) || value.harnessTeamWorkflow !== 2 || !('def' in value)) {
    throw new Error('not a Harness Team workflow file');
  }
  // An alias can point to itself or repeat a large subtree. Workflow files describe a tree, not shared objects.
  const seen = new WeakSet<object>();
  const pending = [value.def];
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== 'object') continue;
    if (seen.has(item)) throw new Error('YAML aliases cannot share workflow nodes');
    seen.add(item);
    for (const child of Object.values(item)) pending.push(child);
  }
  return value.def;
}

export async function downloadWorkflowTemplate(def: WorkflowDef, format: WorkflowFileFormat): Promise<string> {
  const file = { harnessTeamWorkflow: 2, def };
  const text = format === 'json' ? `${JSON.stringify(file, null, 2)}\n` : (await import('js-yaml')).dump(file, { noRefs: true });
  const url = URL.createObjectURL(new Blob([text], { type: format === 'json' ? 'application/json' : 'application/yaml' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${def.name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')}.${format}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 500);
  return link.download;
}
