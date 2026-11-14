'use strict';
// Code editors installed on this computer, for "Open with" on a file a member cited (main.cjs, ht:local-file-menu).
// Each editor is started through its own command line (the same one its `code` / `cursor` command runs), so a cited
// line opens at that line (`-g file:line`). No shell is involved: the path is passed as one argument.
const fs = require('node:fs');
const path = require('node:path');

/**
 * @typedef {{ id: string, name: string, command: string, args: string[], env: Record<string, string> }} Editor
 *   `args` go before the file; `env` is added to the environment.
 */

const KNOWN = [
  { id: 'vscode', name: 'VS Code', win: ['Microsoft VS Code', 'Code.exe'], mac: ['Visual Studio Code.app', 'code'], linux: ['/usr/share/code/bin/code', '/snap/bin/code', '/usr/bin/code'] },
  { id: 'cursor', name: 'Cursor', win: ['cursor', 'Cursor.exe'], mac: ['Cursor.app', 'cursor'], linux: ['/usr/share/cursor/bin/cursor', '/opt/cursor/bin/cursor', '/usr/bin/cursor'] },
  { id: 'windsurf', name: 'Windsurf', win: ['Windsurf', 'Windsurf.exe'], mac: ['Windsurf.app', 'windsurf'], linux: ['/usr/share/windsurf/bin/windsurf', '/usr/bin/windsurf'] },
];

/** @param {string} p */
function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** @param {string} p */
function listDir(p) {
  try {
    return fs.readdirSync(p);
  } catch {
    return [];
  }
}

/**
 * Windows: `<root>\<exe>` run as Node on its `cli.js`, which is in `resources\app\out` or, in newer VS Code builds,
 * under a version folder (`<root>\<hash>\resources\app\out`).
 * @param {string} root @param {string} exe
 */
function windowsEditor(root, exe) {
  const command = path.join(root, exe);
  if (!isFile(command)) return null;
  const direct = path.join(root, 'resources', 'app', 'out', 'cli.js');
  let cli = isFile(direct) ? direct : null;
  if (!cli) {
    for (const d of listDir(root)) {
      const p = path.join(root, d, 'resources', 'app', 'out', 'cli.js');
      if (/^[0-9a-f]{6,40}$/i.test(d) && isFile(p)) {
        cli = p;
        break;
      }
    }
  }
  if (!cli) return null;
  return { command, args: [cli], env: { ELECTRON_RUN_AS_NODE: '1', VSCODE_DEV: '' } };
}

/**
 * @param {{ platform?: NodeJS.Platform, env?: Record<string, string | undefined>, home?: string }} [opts]
 * @returns {Editor[]}
 */
function findEditors(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? require('node:os').homedir();
  /** @type {Editor[]} */
  const out = [];
  for (const k of KNOWN) {
    /** @type {Omit<Editor, 'id' | 'name'> | null} */
    let found = null;
    if (platform === 'win32') {
      const roots = [env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs'), env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean);
      for (const r of roots) {
        found = windowsEditor(path.join(/** @type {string} */ (r), k.win[0]), k.win[1]);
        if (found) break;
      }
    } else if (platform === 'darwin') {
      for (const apps of ['/Applications', path.join(home, 'Applications')]) {
        const bin = path.join(apps, k.mac[0], 'Contents', 'Resources', 'app', 'bin', k.mac[1]);
        if (isFile(bin)) {
          found = { command: bin, args: [], env: {} };
          break;
        }
      }
    } else {
      const bin = k.linux.find(isFile);
      if (bin) found = { command: bin, args: [], env: {} };
    }
    if (found) out.push({ id: k.id, name: k.name, ...found });
  }
  return out;
}

/**
 * Command line that opens `file` (at `line`, when given) in `editor`.
 * @param {Editor} editor @param {string} file @param {number | null} line
 */
function editorArgs(editor, file, line) {
  return line ? [...editor.args, '-g', `${file}:${line}`] : [...editor.args, file];
}

/**
 * Whether a whole file is text that can go on the clipboard: valid UTF-8 with no NUL byte.
 * @param {Buffer} buf
 */
function looksLikeText(buf) {
  if (buf.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

module.exports = { findEditors, editorArgs, looksLikeText };
