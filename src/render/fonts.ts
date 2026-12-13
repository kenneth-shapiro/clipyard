/**
 * Fonts for text: common Windows and macOS fonts and popular free fonts, each listed only when it is
 * installed on this computer (checked by measuring it against fallback fonts). The export draws
 * text with the same webview, so a font that shows here also exports.
 */
const CANDIDATES = [
  'Arial',
  'Arial Black',
  'Bahnschrift',
  'Calibri',
  'Cambria',
  'Candara',
  'Comic Sans MS',
  'Consolas',
  'Constantia',
  'Corbel',
  'Courier New',
  'Franklin Gothic Medium',
  'Gabriola',
  'Georgia',
  'Impact',
  'Ink Free',
  'Lucida Console',
  'Palatino Linotype',
  'Segoe Print',
  'Segoe Script',
  'Segoe UI Black',
  'Sitka Text',
  'Tahoma',
  'Times New Roman',
  'Trebuchet MS',
  'Verdana',
  // Common macOS fonts. (SF Pro isn't reachable by name; the default entry uses the system font.)
  'American Typewriter',
  'Arial Rounded MT Bold',
  'Avenir',
  'Avenir Next',
  'Avenir Next Condensed',
  'Baskerville',
  'Big Caslon',
  'Bradley Hand',
  'Brush Script MT',
  'Chalkboard SE',
  'Chalkduster',
  'Charter',
  'Cochin',
  'Copperplate',
  'Didot',
  'Futura',
  'Gill Sans',
  'Helvetica Neue',
  'Hoefler Text',
  'Marker Felt',
  'Menlo',
  'Noteworthy',
  'Optima',
  'Papyrus',
  'Rockwell',
  'Snell Roundhand',
  // Popular free fonts people install.
  'Anton',
  'Archivo Black',
  'Bangers',
  'Bebas Neue',
  'Inter',
  'Lato',
  'Lobster',
  'Luckiest Guy',
  'Montserrat',
  'Nunito',
  'Open Sans',
  'Oswald',
  'Pacifico',
  'Permanent Marker',
  'Poppins',
  'Raleway',
  'Roboto',
  'Rubik',
  'The Bold Font',
  'Komika Axis',
];

let cached: string[] | null = null;

function installed(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, font: string): boolean {
  const sample = 'mmmmmmmmmmlliWW@#0123456789';
  for (const fallback of ['monospace', 'serif', 'sans-serif']) {
    ctx.font = `72px ${fallback}`;
    const base = ctx.measureText(sample).width;
    ctx.font = `72px "${font}", ${fallback}`;
    if (Math.abs(ctx.measureText(sample).width - base) > 0.5) return true;
  }
  return false;
}

/** Fonts installed here, alphabetically (Clipyard's default font is offered separately). */
export function availableFonts(): string[] {
  if (cached) return cached;
  try {
    const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(8, 8) : document.createElement('canvas');
    const ctx = c.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    cached = ctx ? CANDIDATES.filter((f) => installed(ctx, f)).sort((a, b) => a.localeCompare(b)) : [];
  } catch {
    cached = [];
  }
  return cached;
}
