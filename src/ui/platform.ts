/** Which computer we're on, so shortcut hints read the way people expect (⌘S on a Mac, Ctrl+S on Windows). */
export function detectMac(nav: { platform?: string; userAgent?: string } | undefined = typeof navigator === 'undefined' ? undefined : navigator): boolean {
  if (!nav) return false;
  return /Mac|iPhone|iPad/i.test(nav.platform || '') || /Macintosh|Mac OS X/i.test(nav.userAgent || '');
}

export const isMac = detectMac();

const MAC_KEYS: Record<string, string> = {
  ctrl: '⌘',
  cmd: '⌘',
  shift: '⇧',
  alt: '⌥',
  left: '←',
  right: '→',
  up: '↑',
  down: '↓',
  delete: '⌫',
  enter: '↩',
};
// Mac modifier order is ⌃⌥⇧⌘, with the key last.
const MAC_ORDER = ['⌥', '⇧', '⌘'];

/**
 * Writes a shortcut for the given platform. Windows text is the spec as written ("Ctrl+Shift+S");
 * on a Mac Ctrl means ⌘ and the result looks like "⇧⌘S".
 */
export function formatShortcut(spec: string, mac: boolean): string {
  if (!mac) return spec;
  const parts = spec.split('+');
  const key = parts.pop() ?? '';
  const mods = parts.map((p) => MAC_KEYS[p.toLowerCase()] ?? p).sort((a, b) => MAC_ORDER.indexOf(a) - MAC_ORDER.indexOf(b));
  return mods.join('') + (MAC_KEYS[key.toLowerCase()] ?? key);
}

/** A shortcut written Windows-style ("Ctrl+Shift+S"), shown for this computer. */
export const shortcut = (spec: string): string => formatShortcut(spec, isMac);

/** The command-key prefix for this computer: "⌘" on a Mac, "Ctrl+" elsewhere. */
export const modLabel = (mac: boolean = isMac): string => (mac ? '⌘' : 'Ctrl+');

/** The name of Clipyard's default text font on this computer. */
export const defaultFontLabel = (mac: boolean = isMac): string => (mac ? 'System (default)' : 'Segoe UI (default)');
