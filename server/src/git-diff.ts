import { execFile } from 'node:child_process';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { FileChange } from '../../shared/protocol.ts';

/** Git's empty tree: what a repository without a commit is compared with. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MAX_OUTPUT = 8 * 1024 * 1024;
/** Untracked files shown in full up to this size; larger ones are listed without content. */
const MAX_UNTRACKED_BYTES = 64 * 1024;
const MAX_UNTRACKED = 200;

export type WorkspaceDiff = { ok: true; files: FileChange[] } | { ok: false; reason: 'notRepo' | 'failed'; error?: string };

function git(cwd: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      // Read-only, and nothing configured in the repository runs: no fsmonitor, external diff or text conversion.
      ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', '-c', 'core.hooksPath=/dev/null', ...args],
      { cwd, timeout: 15_000, windowsHide: true, maxBuffer: MAX_OUTPUT, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const code = error ? (typeof (error as any).code === 'number' ? (error as any).code : -1) : 0;
        resolve({ code, out: stdout ?? '', err: (stderr || (error && code === -1 ? error.message : '') || '').trim() });
      },
    );
  });
}

/** `a/P b/P` (no renames, so both sides are the same path) → P. */
function headerPath(rest: string): string {
  const unq = (p: string) => (p.endsWith('\t') ? p.slice(0, -1) : p);
  if (rest.startsWith('a/') && (rest.length - 5) % 2 === 0) return unq(rest.slice(2, 2 + (rest.length - 5) / 2));
  return unq(rest);
}

/** One FileChange per `diff --git` section of a unified diff. */
export function splitGitDiff(text: string): FileChange[] {
  const files: FileChange[] = [];
  const parts = text.split(/^(?=diff --git )/m).filter((p) => p.startsWith('diff --git '));
  for (const part of parts) {
    const lines = part.replace(/\n$/, '').split('\n');
    let path = headerPath(lines[0]!.slice('diff --git '.length));
    let change: FileChange['change'] = 'update';
    for (const l of lines.slice(1, 6)) {
      if (l.startsWith('new file mode')) change = 'add';
      else if (l.startsWith('deleted file mode')) change = 'delete';
      else if (l.startsWith('+++ b/')) path = l.slice(6).replace(/\t$/, '');
      else if (l.startsWith('--- a/') && change === 'delete') path = l.slice(6).replace(/\t$/, '');
    }
    const at = lines.findIndex((l) => l.startsWith('@@') || l.startsWith('Binary files') || l.startsWith('GIT binary patch'));
    files.push({ path, change, diff: at < 0 ? '' : lines.slice(at).join('\n') });
  }
  return files;
}

async function untrackedDiff(dir: string, path: string): Promise<FileChange> {
  let fh;
  try {
    fh = await open(join(dir, path), 'r');
    const size = (await fh.stat()).size;
    const buf = Buffer.alloc(Math.min(size, MAX_UNTRACKED_BYTES));
    await fh.read(buf, 0, buf.length, 0);
    if (buf.includes(0)) return { path, change: 'add', diff: 'Binary file' };
    const text = buf.toString('utf8');
    const lines = text.replace(/\n$/, '').split('\n');
    const diff = text ? `@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l.replace(/\r$/, '')}`).join('\n')}` : '';
    return { path, change: 'add', diff, ...(size > MAX_UNTRACKED_BYTES ? { truncated: true } : {}) };
  } catch {
    return { path, change: 'add', diff: '' };
  } finally {
    await fh?.close().catch(() => {});
  }
}

/**
 * The uncommitted changes under `dir` (a folder in a Git repository): tracked files against HEAD (staged and not) and
 * untracked files that are not ignored. Paths are relative to `dir`; changes outside it are left out.
 */
export async function workspaceDiff(dir: string): Promise<WorkspaceDiff> {
  const inside = await git(dir, ['rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0 || inside.out.trim() !== 'true') return { ok: false, reason: 'notRepo' };
  const head = await git(dir, ['rev-parse', '--verify', '-q', 'HEAD']);
  const base = head.code === 0 ? 'HEAD' : EMPTY_TREE;
  const tracked = await git(dir, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--relative', base, '--', '.']);
  if (tracked.code !== 0) return { ok: false, reason: 'failed', error: tracked.err || `git diff exited with ${tracked.code}` };
  const others = await git(dir, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.']);
  if (others.code !== 0) return { ok: false, reason: 'failed', error: others.err || `git ls-files exited with ${others.code}` };
  const files = splitGitDiff(tracked.out);
  const untracked = others.out.split('\0').filter(Boolean).sort();
  for (const p of untracked.slice(0, MAX_UNTRACKED)) files.push(await untrackedDiff(dir, p));
  return { ok: true, files };
}
