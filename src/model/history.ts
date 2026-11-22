/** Immutable undo/redo history over document snapshots. */
export interface History<T> {
  past: Array<{ state: T; label: string }>;
  present: T;
  presentLabel: string;
  future: Array<{ state: T; label: string }>;
  /** Consecutive commits with the same key inside the window merge into one undo step. */
  lastKey: string | null;
  lastAt: number;
}

export const HISTORY_LIMIT = 200;
export const COALESCE_MS = 1200;

export function createHistory<T>(initial: T): History<T> {
  return { past: [], present: initial, presentLabel: 'Open', future: [], lastKey: null, lastAt: 0 };
}

export function commit<T>(h: History<T>, next: T, label: string, coalesceKey: string | null = null, now = Date.now()): History<T> {
  if (Object.is(next, h.present)) return h;
  const merge = coalesceKey !== null && coalesceKey === h.lastKey && now - h.lastAt < COALESCE_MS && h.past.length > 0;
  if (merge) {
    return { ...h, present: next, presentLabel: label, future: [], lastAt: now };
  }
  const past = [...h.past, { state: h.present, label: h.presentLabel }];
  if (past.length > HISTORY_LIMIT) past.splice(0, past.length - HISTORY_LIMIT);
  return { past, present: next, presentLabel: label, future: [], lastKey: coalesceKey, lastAt: now };
}

export function undo<T>(h: History<T>): History<T> {
  if (!h.past.length) return h;
  const prev = h.past[h.past.length - 1];
  return {
    past: h.past.slice(0, -1),
    present: prev.state,
    presentLabel: prev.label,
    future: [{ state: h.present, label: h.presentLabel }, ...h.future],
    lastKey: null,
    lastAt: 0,
  };
}

export function redo<T>(h: History<T>): History<T> {
  if (!h.future.length) return h;
  const [next, ...rest] = h.future;
  return {
    past: [...h.past, { state: h.present, label: h.presentLabel }],
    present: next.state,
    presentLabel: next.label,
    future: rest,
    lastKey: null,
    lastAt: 0,
  };
}

/** Label of the step that `undo` would revert. */
export const undoLabel = <T>(h: History<T>): string | null => (h.past.length ? h.presentLabel : null);
export const redoLabel = <T>(h: History<T>): string | null => (h.future.length ? h.future[0].label : null);

/** Apply a non-edit change (e.g. a finished proxy path) to every snapshot so undo never reverts it. */
export function mapAll<T>(h: History<T>, fn: (s: T) => T): History<T> {
  return {
    ...h,
    past: h.past.map((p) => ({ ...p, state: fn(p.state) })),
    present: fn(h.present),
    future: h.future.map((p) => ({ ...p, state: fn(p.state) })),
  };
}
