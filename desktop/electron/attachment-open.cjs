'use strict';
// Where an attachment lives on disk, and whether the desktop shell may hand it straight to its default program.
// Used by main.cjs for the "Open" / "Show in folder" buttons on file cards. The page only names the attachment
// (room id, attachment id, file name, as the server reported them); the path is rebuilt here under the data
// directory and must point at an existing file inside `<dataDir>/attachments`.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ID = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Programs, scripts, shortcuts and pages: never opened directly (one click would run them). They are shown in their
 * folder instead, where the user decides.
 */
const NO_DIRECT_OPEN = new Set(
  (
    'exe com scr pif bat cmd ps1 psm1 psd1 vbs vbe js jse mjs cjs wsf wsh wsc hta msi msp mst msix msixbundle appx ' +
    'appxbundle appinstaller application appref-ms lnk url website reg inf scf cpl dll sys ocx drv jar py pyw pyz pyzw pyc pyo rb pl sh ' +
    'html htm xhtml xht xhtm mht mhtml svg svgz shtml xml chm hlp msc gadget settingcontent-ms library-ms search-ms searchconnector-ms ' +
    'iso img vhd vhdx xll xla xlam ppam docm dotm xlsm xltm pptm potm sldm xlsb slk ' +
    // macOS: Terminal runs these, Finder follows location files, installers, profiles, bundles and scripts.
    'command terminal tool fileloc webloc inetloc afploc ftploc pkg mpkg dmg sparseimage sparsebundle mobileconfig ' +
    'mobileprovision shortcut scpt scptd applescript workflow wflow action app prefpane kext plugin bundle osax saver ' +
    'qlgenerator mdimporter xpc webarchive jnlp zsh bash csh tcsh ksh fish ' +
    // macOS, found by asking LaunchServices: services and libraries it runs, interpreters (Wish, Java), Terminal and
    // Screen Sharing locations, profiles, disk images, network settings, certificates and keychains.
    'service dylib so framework appex dext systemextension tcl term class vncloc configprofile cdr toast udif dmgpart ' +
    'internetconnect networkconnect ipa cer crt der pem p7b p7c p12 pfx keychain keychain-db webbookmark mailloc provisionprofile ' +
    // Linux desktops: launchers and self-running packages.
    'desktop appimage run deb rpm flatpakref snap'
  ).split(' '),
);

/** @param {string} name */
function canOpenDirectly(name) {
  // Windows drops trailing dots and spaces when it opens a name; the extension is folded the way file systems that
  // ignore case fold it.
  const m = /\.([^.\\/]+)$/.exec(name.replace(/[. ]+$/, ''));
  // No extension: Windows would ask which program to use, harmless but useless; show it in the folder.
  return !!m && !NO_DIRECT_OPEN.has(m[1].normalize('NFKC').toLowerCase());
}

/**
 * A folder opens in the file manager, except one whose name has an extension of the list: on macOS a `.app`,
 * `.prefPane`, `.workflow` or `.bundle` is a folder that opening runs; it is shown in its folder instead. On macOS
 * that holds for any extension: whether a folder is a package that runs (`.service`, …) is up to what is installed.
 * @param {string} name
 * @param {NodeJS.Platform} [platform]
 */
function canOpenFolderDirectly(name, platform = process.platform) {
  const n = name.replace(/[\\/]+$/, '');
  const ext = /\.([^.\\/]+)$/.test(n.replace(/[. ]+$/, ''));
  if (platform === 'darwin') return !ext;
  return !ext || canOpenDirectly(n);
}

/**
 * Whether an existing file or folder may be handed straight to its default program. Beyond the name: on macOS a folder
 * laid out as a bundle (`Contents/`) is shown in Finder, and outside Windows a file anyone may execute is too (macOS
 * runs a `.dylib` or a script in Terminal however it is named).
 * @param {string} p
 * @param {boolean} folder
 * @param {NodeJS.Platform} [platform]
 */
function mayOpenDirectly(p, folder, platform = process.platform) {
  try {
    if (folder) {
      if (!canOpenFolderDirectly(p, platform)) return false;
      return !(platform === 'darwin' && fs.existsSync(path.join(p, 'Contents')));
    }
    if (!canOpenDirectly(p)) return false;
    if (platform === 'darwin' && process.platform === 'darwin' && isFinderAlias(p)) return false;
    return platform === 'win32' || (fs.statSync(p).mode & 0o111) === 0;
  } catch {
    return false;
  }
}

/**
 * macOS: whether a file is a Finder alias (the alias flag in its Finder info). To lstat it is an ordinary file, but
 * opening it opens what it points to, whatever its own name. When the Finder info cannot be read, it counts as one.
 * @param {string} p
 */
function isFinderAlias(p) {
  try {
    const hex = execFileSync('/usr/bin/xattr', ['-px', 'com.apple.FinderInfo', p], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).replace(/\s+/g, '');
    // Finder flags: bytes 8–9, big-endian; kIsAlias is 0x8000.
    return (parseInt(hex.slice(16, 20), 16) & 0x8000) !== 0;
  } catch (e) {
    // Exit status 1: the file has no Finder info.
    return !(e && /** @type {{ status?: number }} */ (e).status === 1);
  }
}

/**
 * Absolute path of an attachment file, or null if the reference is malformed or the file is not there.
 * @param {string} dataDir
 * @param {{ roomId?: unknown, id?: unknown, name?: unknown }} ref
 */
function attachmentPath(dataDir, ref) {
  if (!ref || typeof ref !== 'object') return null;
  const { roomId, id, name } = ref;
  if (typeof roomId !== 'string' || typeof id !== 'string' || typeof name !== 'string') return null;
  if (!ID.test(roomId) || !ID.test(id)) return null;
  if (!name || name.length > 255 || /[\\/:\u0000]/.test(name) || name === '.' || name === '..') return null;
  const root = path.resolve(dataDir, 'attachments');
  const p = path.resolve(root, roomId, id, name);
  const rel = path.relative(root, p);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.split(/[\\/]/).length !== 3) return null;
  try {
    // A real file, not a link that leads elsewhere.
    const st = fs.lstatSync(p);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }
  return p;
}

/**
 * A file a member cited in its reply (an absolute local path), or null. Only plain local paths: on Windows a drive
 * letter path with no further ':' (no network shares, device paths or alternate streams; touching a share would
 * already send the user's credentials to that host), elsewhere a single leading '/'. Checked before the file system is
 * asked anything; it must exist and be a regular file or a folder, not a link.
 * @param {unknown} raw
 * @param {NodeJS.Platform} [platform]
 */
function localFilePath(raw, platform = process.platform) {
  if (typeof raw !== 'string' || !raw || raw.length > 4096 || raw.includes('\u0000')) return null;
  if (platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]/.test(raw) || raw.indexOf(':', 2) !== -1) return null;
  } else if (!raw.startsWith('/') || raw.startsWith('//')) {
    return null;
  }
  const p = (platform === 'win32' ? path.win32 : path.posix).resolve(raw);
  if (platform === 'win32' ? !/^[A-Za-z]:\\/.test(p) || p.startsWith('\\\\') : p.startsWith('//')) return null;
  try {
    const st = fs.lstatSync(p);
    if (!st.isFile() && !st.isDirectory()) return null;
  } catch {
    return null;
  }
  return p;
}

module.exports = { attachmentPath, canOpenDirectly, canOpenFolderDirectly, localFilePath, mayOpenDirectly };
