/** Per-user UI conveniences kept in localStorage (never project data). */
import type { ClipFilter, ClipLut, ColorAdjust, TextStyle } from '../model/types';

export const SINGLE_KEY_PREF = 'clipyard.singleKeyShortcuts';
const LOOKS_PREF = 'clipyard.lookPresets';
const LUTS_PREF = 'clipyard.lutLibrary';
const EXPORT_DIR_PREF = 'clipyard.exportFolder';

/** The folder the last export went to (the export dialog's default). */
export function loadExportFolder(): string | null {
  try {
    return localStorage.getItem(EXPORT_DIR_PREF);
  } catch {
    return null;
  }
}

export function saveExportFolder(dir: string): void {
  try {
    localStorage.setItem(EXPORT_DIR_PREF, dir);
  } catch {
    /* storage unavailable */
  }
}

const PROJECTS_DIR_PREF = 'clipyard.projectsFolder';

/** The folder new projects are created in, when the user picked one ("Save in → Change…"). */
export function loadProjectsFolder(): string | null {
  try {
    return localStorage.getItem(PROJECTS_DIR_PREF);
  } catch {
    return null;
  }
}

export function saveProjectsFolder(dir: string): void {
  try {
    localStorage.setItem(PROJECTS_DIR_PREF, dir);
  } catch {
    /* storage unavailable */
  }
}

/** LUT files the user imported into the Adjustment panel's library (paths and names only). */
export function loadLutLibrary(): Array<{ path: string; name: string }> {
  try {
    const v = JSON.parse(localStorage.getItem(LUTS_PREF) ?? '[]');
    return Array.isArray(v) ? v.filter((l) => l && typeof l.path === 'string' && typeof l.name === 'string').slice(0, 200) : [];
  } catch {
    return [];
  }
}

export function saveLutLibrary(list: Array<{ path: string; name: string }>): void {
  try {
    localStorage.setItem(LUTS_PREF, JSON.stringify(list.slice(0, 200)));
  } catch {
    /* storage unavailable: the library lasts for this session only */
  }
}

/** An adjustment preset the user saved ("Save as preset"); shown under "My presets". */
export interface LookPreset {
  id: string;
  name: string;
  color: ColorAdjust;
  lut: ClipLut | null;
  filter: ClipFilter | null;
}

export function loadLookPresets(): LookPreset[] {
  try {
    const v = JSON.parse(localStorage.getItem(LOOKS_PREF) ?? '[]');
    return Array.isArray(v) ? v.filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string' && p.color).slice(0, 100) : [];
  } catch {
    return [];
  }
}

export function saveLookPresets(list: LookPreset[]): void {
  try {
    localStorage.setItem(LOOKS_PREF, JSON.stringify(list.slice(0, 100)));
  } catch {
    /* storage unavailable: presets last for this session only */
  }
}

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

const TEXT_PRESETS_PREF = 'clipyard.textPresets';

/** Text looks the user saved ("Save as preset" in the Text tab): colours and effects, not the font or size. */
export interface SavedTextLook {
  id: string;
  name: string;
  look: Pick<TextStyle, 'color' | 'stroke' | 'shadow' | 'background'>;
}

export function loadTextPresets(): SavedTextLook[] {
  try {
    const v = JSON.parse(localStorage.getItem(TEXT_PRESETS_PREF) ?? '[]');
    return Array.isArray(v) ? v.filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string' && p.look && typeof p.look.color === 'string').slice(0, 60) : [];
  } catch {
    return [];
  }
}

export function saveTextPresets(list: SavedTextLook[]): void {
  try {
    localStorage.setItem(TEXT_PRESETS_PREF, JSON.stringify(list.slice(0, 60)));
  } catch {
    /* storage unavailable: presets last for this session only */
  }
}
