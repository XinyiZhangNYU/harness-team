'use strict';
// Settings → open at login is kept by the system (Windows: the user's Run key; macOS: Login Items). The shell also
// remembers what it last saw there (prefs.openAtLogin): a real uninstall removes the system's entry and leaves a note
// that it did (installer.nsh), and the first start after installing again puts the entry back. An entry turned off in
// the system (Task Manager, Settings → Startup, an administrator) is never turned on again by a start.

/** Where the uninstaller notes that it removed an entry that opened Harness Team (beside prefs.json). */
const REMOVED_NOTE = 'open-at-login-removed';

/**
 * Whether the system's entry opens Harness Team: on Windows also not turned off in Startup apps.
 * @param {{ openAtLogin?: boolean, executableWillLaunchAtLogin?: boolean }} settings app.getLoginItemSettings()
 * @param {string} platform
 */
function loginEnabled(settings, platform) {
  return platform === 'win32' ? settings.executableWillLaunchAtLogin === true : settings.openAtLogin === true;
}

/**
 * At the start: whether to put the entry back, and what to remember.
 * @param {{ present: boolean, enabled: boolean, saved: boolean | null, removedByUninstall: boolean }} s
 *   present: the system has an entry; enabled: it opens Harness Team; saved: what the shell saw last;
 *   removedByUninstall: the uninstaller removed an entry since.
 * @returns {{ restore: boolean, record: boolean }}
 */
function loginItemAtStart(s) {
  if (s.present) return { restore: false, record: s.enabled };
  // Gone without an uninstall (removed in the system), or off when last seen: stays as it is.
  if (s.removedByUninstall && s.saved === true) return { restore: true, record: true };
  return { restore: false, record: false };
}

const message = (e) => (e && e.message) || String(e);

/**
 * The start's whole step: reads the system's entry and puts it back when loginItemAtStart says so. A put-back that
 * failed keeps the uninstaller's note and what was remembered, so the next start tries again (#17751).
 * @param {{ read: () => { openAtLogin?: boolean, executableWillLaunchAtLogin?: boolean }, set: (on: boolean) => void,
 *   platform: string, saved: boolean | null, removedByUninstall: boolean }} io
 * @returns {{ record: boolean | null, clearNote: boolean, restored: boolean, error: string | null }}
 *   record: what to remember now (null: leave it); clearNote: the note can go.
 */
function openAtLoginAtStart(io) {
  let s;
  try {
    s = io.read();
  } catch (e) {
    return { record: null, clearNote: false, restored: false, error: message(e) };
  }
  const d = loginItemAtStart({ present: s.openAtLogin === true, enabled: loginEnabled(s, io.platform), saved: io.saved, removedByUninstall: io.removedByUninstall });
  if (!d.restore) return { record: d.record, clearNote: true, restored: false, error: null };
  let error = null;
  try {
    io.set(true);
  } catch (e) {
    error = message(e);
  }
  let on = false;
  try {
    on = loginEnabled(io.read(), io.platform);
  } catch (e) {
    error = error ?? message(e);
  }
  return on
    ? { record: true, clearNote: true, restored: true, error: null }
    : { record: null, clearNote: false, restored: false, error: error ?? 'still off after setting it' };
}

module.exports = { REMOVED_NOTE, loginEnabled, loginItemAtStart, openAtLoginAtStart };
