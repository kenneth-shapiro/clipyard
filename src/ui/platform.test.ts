import { describe, expect, it } from 'vitest';
import { defaultFontLabel, detectMac, formatShortcut, modLabel } from './platform';

describe('shortcut labels', () => {
  it('leaves Windows text exactly as written', () => {
    for (const s of ['Ctrl+S', 'Ctrl+Shift+S', 'Ctrl+Left', 'Alt+Up', 'Shift+Delete', 'Ctrl+Enter']) expect(formatShortcut(s, false)).toBe(s);
    expect(modLabel(false)).toBe('Ctrl+');
    expect(defaultFontLabel(false)).toBe('Segoe UI (default)');
  });
  it('uses Mac symbols in Mac order', () => {
    expect(formatShortcut('Ctrl+S', true)).toBe('⌘S');
    expect(formatShortcut('Ctrl+Shift+S', true)).toBe('⇧⌘S');
    expect(formatShortcut('Ctrl+Shift+D', true)).toBe('⇧⌘D');
    expect(formatShortcut('Ctrl+Left', true)).toBe('⌘←');
    expect(formatShortcut('Alt+Down', true)).toBe('⌥↓');
    expect(formatShortcut('Shift+Delete', true)).toBe('⇧⌫');
    expect(formatShortcut('Ctrl+Enter', true)).toBe('⌘↩');
    expect(modLabel(true)).toBe('⌘');
    expect(defaultFontLabel(true)).toBe('System (default)');
  });
  it('detects a Mac', () => {
    expect(detectMac({ platform: 'MacIntel', userAgent: '' })).toBe(true);
    expect(detectMac({ platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0)' })).toBe(false);
    expect(detectMac(undefined)).toBe(false);
  });
});

describe('shortcut table on a Mac', async () => {
  const { macKeys } = await import('./Dialogs');
  it('writes modifiers the Mac way', () => {
    expect(macKeys('Ctrl + Shift + D')).toBe('⇧⌘D');
    expect(macKeys('Ctrl + Z / Ctrl + Shift + Z')).toBe('⌘Z / ⇧⌘Z');
    expect(macKeys('Alt + ↑ / ↓')).toBe('⌥↑ / ↓');
    expect(macKeys('Shift + Delete')).toBe('⇧Delete');
    expect(macKeys('Space')).toBe('Space');
  });
});
