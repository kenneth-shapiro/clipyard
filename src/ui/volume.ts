/**
 * Volume in decibels, shared by the inspector's Volume slider and the timeline's volume line.
 * Gains are linear (1 = unchanged); −60 dB means silent; the top is +12 dB (ops.MAX_GAIN).
 */
export const MIN_DB = -60;
export const MAX_DB = 12;

export const toDb = (gain: number): number => (gain <= 0.001 ? MIN_DB : Math.max(MIN_DB, Math.min(MAX_DB, Math.round(20 * Math.log10(gain) * 10) / 10)));
export const fromDb = (db: number): number => (db <= MIN_DB ? 0 : 10 ** (Math.min(MAX_DB, db) / 20));

export const formatDb = (db: number): string => (db <= MIN_DB ? 'Silent' : `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`);

/**
 * Height of the volume line, 0 (bottom, silent) to 1 (top, +12 dB). A curve rather than a straight
 * dB scale, so 0 dB sits three quarters of the way up and the useful range gets most of the height.
 */
const CURVE = Math.log((0 - MIN_DB) / (MAX_DB - MIN_DB)) / Math.log(0.75);
export const dbToLine = (db: number): number => (db <= MIN_DB ? 0 : Math.min(1, ((Math.min(MAX_DB, db) - MIN_DB) / (MAX_DB - MIN_DB)) ** (1 / CURVE)));
export function lineToDb(t: number): number {
  if (t <= 0.02) return MIN_DB;
  return Math.round((MIN_DB + (MAX_DB - MIN_DB) * Math.min(1, t) ** CURVE) * 10) / 10;
}
