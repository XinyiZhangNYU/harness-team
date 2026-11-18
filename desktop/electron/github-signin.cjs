'use strict';
// The GitHub sign-in already on this computer, for the updates of a development build (its releases are in a private
// repository; updater.cjs). Read when needed, never stored, logged or shown; no window and no prompt is opened.
const { spawn } = require('node:child_process');

/** A command's standard output (stdin `input`), or null when it fails, times out or cannot start. */
function commandOutput(cmd, args, input, timeoutMs = 15_000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GH_PROMPT_DISABLED: '1' },
      });
    } catch {
      resolve(null);
      return;
    }
    let out = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (c) => {
      if (out.length < 64 * 1024) out += c;
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? out : null);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input || '');
  });
}

/** GitHub CLI's sign-in, else the one Git keeps for github.com (Git Credential Manager); null when there is none. */
async function githubToken(run = commandOutput) {
  const gh = String((await run('gh', ['auth', 'token', '--hostname', 'github.com'])) || '').trim();
  if (/^[\w-]+$/.test(gh)) return gh;
  const git = await run('git', ['credential', 'fill'], 'protocol=https\nhost=github.com\n\n');
  const m = /^password=([\w-]+)\r?$/m.exec(git || '');
  return m ? m[1] : null;
}

/**
 * The location a GET answers with a redirect, which is not followed: Electron's net.fetch would send the request's
 * headers, the sign-in included, on to the other host. Any other answer is an error.
 */
function redirectOf(net, url, headers) {
  return new Promise((resolve, reject) => {
    const req = net.request({ url, method: 'GET', redirect: 'manual', headers });
    req.on('redirect', (_status, _method, to) => {
      resolve(to);
      req.abort();
    });
    req.on('response', (res) => {
      reject(new Error(`HTTP ${res.statusCode}`));
      req.abort();
    });
    req.on('error', reject);
    req.end();
  });
}

module.exports = { commandOutput, githubToken, redirectOf };
