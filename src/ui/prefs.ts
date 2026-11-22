/** Per-user UI conveniences kept in localStorage (never project data). */
export const SINGLE_KEY_PREF = 'clipyard.singleKeyShortcuts';

export function singleKeyShortcutsEnabled(): boolean {
  try {
    return localStorage.getItem(SINGLE_KEY_PREF) !== 'off';
  } catch {
    return true;
  }
}

export function setSingleKeyShortcuts(on: boolean): void {
  try {
    localStorage.setItem(SINGLE_KEY_PREF, on ? 'on' : 'off');
  } catch {
    /* storage unavailable: setting lasts for this session only */
  }
}
