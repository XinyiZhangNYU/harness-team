import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { CITATION_HREF, citationPath, extractCitations, localLinkPath } from '../../shared/file-citations.ts';
import { type Store } from './store.ts';
import { isSecretName } from './adapters/chat/project-tools.ts';

/** Read links the Markdown renderer would actually display, including reference links and native file citations. */
function linkedPaths(body: string, cwd: string | null): string[] {
  const { text, citations } = extractCitations(body);
  if (!citations.length && !text.includes(']') && !text.toLowerCase().includes('<file:')) return [];
  const tree = fromMarkdown(text);
  const definitions = new Map<string, string>();
  const hrefs: string[] = [], references: string[] = [];
  const visit = (node: (typeof tree)['children'][number]) => {
    if (node.type === 'link') hrefs.push(node.url);
    else if (node.type === 'linkReference') references.push(node.identifier);
    else if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if ('children' in node) node.children.forEach(visit);
  };
  tree.children.forEach(visit);
  for (const id of references) if (definitions.has(id)) hrefs.push(definitions.get(id)!);
  return hrefs.flatMap(href => {
    const link = href.startsWith(CITATION_HREF) ? citations[Number(href.slice(CITATION_HREF.length))] : localLinkPath(href);
    const file = link && citationPath(link.path, cwd);
    return file && isAbsolute(file) ? [resolve(file)] : [];
  });
}

function inside(root: string, file: string): boolean {
  const rel = relative(root, file);
  return !!rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

/** Snapshot just the existing files cited before the folder was removed. Run in the project-change transaction. */
export function rememberProjectFiles(store: Store, roomId: string, folders: string[]): void {
  const roots = folders.flatMap(folder => {
    try { return [{ folder, real: realpathSync.native(folder) }]; } catch { return []; }
  });
  if (!roots.length) return;
  const messages = store.db.prepare(`SELECT id, body, sender_kind, json_extract(meta_json,'$.cwd') AS cwd FROM messages
    WHERE room_id=? AND sender_kind IN ('agent','user') AND kind='chat' AND status!='streaming'
    AND COALESCE(json_extract(meta_json,'$.type'),'chat')='chat'
    AND (instr(body,']') OR instr(body,char(96)) OR instr(body,'codex-file-citation') OR instr(body,'<file:'))`);
  const keep = store.db.prepare('INSERT OR IGNORE INTO historical_file_links(message_id,real_file,real_root) VALUES (?,?,?)');
  for (const m of messages.iterate(roomId)) {
    const cwd = m.sender_kind === 'user' ? null : typeof m.cwd === 'string' && isAbsolute(m.cwd) ? m.cwd : null;
    for (const file of new Set(linkedPaths(String(m.body), cwd))) {
      const candidates = roots.filter(root => inside(root.folder, file) || inside(root.real, file));
      if (!candidates.length) continue;
      let real: string;
      try {
        real = realpathSync.native(file);
        if (!statSync(real).isFile()) continue;
      } catch { continue; }
      const containing = candidates.filter(root => inside(root.real, real));
      if (!containing.length || containing.some(root =>
        relative(root.real, real).split(sep).some(part => part.toLowerCase() === '.git' || isSecretName(part)))) continue;
      keep.run(m.id!, real, containing[0]!.real);
    }
  }
}
