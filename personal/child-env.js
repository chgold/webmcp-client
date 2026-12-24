// Minimal environments for child processes (PDF reader, browser launcher).
// A child never inherits the full environment: secrets such as
// GOLDNAT_MAIL_PASSWORD, GOLDNAT_SECRET_PASSPHRASE or API tokens stay out.
const BASE = ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'TZ'];
// What a desktop needs to open the default browser (xdg-open, open, rundll32).
const DESKTOP = [
  'HOME', 'USERPROFILE', 'USER', 'USERNAME', 'LOGNAME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PUBLIC',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'XDG_CURRENT_DESKTOP', 'XDG_SESSION_TYPE', 'XDG_SESSION_DESKTOP', 'XDG_DATA_DIRS', 'XDG_CONFIG_DIRS', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME',
  'DBUS_SESSION_BUS_ADDRESS', 'DESKTOP_SESSION', 'BROWSER', '__CF_USER_TEXT_ENCODING', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
];
// A name that looks like a secret is dropped even when allow-listed.
const SECRETISH = /PASS|SECRET|TOKEN|KEY|CRED|AUTH|COOKIE|SESSION_ID/i;

export function allowEnv(names, env = process.env, extra = {}) {
  const want = new Set(names.map((n) => n.toUpperCase()));
  const out = {};
  for (const [k, v] of Object.entries(env)) if (want.has(k.toUpperCase()) && !SECRETISH.test(k) && typeof v === 'string') out[k] = v;
  return { ...out, ...extra };
}

export const pdfChildEnv = (extra = {}) => allowEnv(BASE, process.env, { NODE_OPTIONS: '', ...extra });
export const browserEnv = () => allowEnv([...BASE, ...DESKTOP]);
