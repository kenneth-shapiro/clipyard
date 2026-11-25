/**
 * Pure edit operations on a ProjectDoc. Every operation returns a NEW document (or the same
 * object when nothing changed) and throws `EditError` with a user-facing message when the edit
 * is not allowed. The UI never mutates documents directly.
 */
import { makeTrack, newId } from './doc';
import {
  emptyKeyframes,
  keyframeValue,
  MAX_KEYFRAME_ROTATION,
  MAX_KEYFRAMES,
  scaleKeyframes,
  shiftKeyframes,
  upsertKeyframe,
} from './keyframes';
import { animPreset, DEFAULT_ANIM_SEC, NO_ANIMATIONS } from './animations';
import { adjustRange, DEFAULT_KEY_COLOR, filterById, NEUTRAL_ADJUST } from './look';
import { retimeWords } from './autoCaptions';
import { NO_TEXT_ANIMATIONS, textAnimPreset } from './textAnimations';
import { clampTextStyle, defaultTextStyle, textStyleProblem } from './textStyle';
import { isTick } from './ticks';
import {
  EditError,
  type AdjustmentItem,
  type AnimSlot,
  type Asset,
  type AssetKind,
  type CaptionCue,
  type CaptionStyle,
  type ChromaKey,
  type Clip,
  type ClipAnimations,
  type ClipCanvas,
  type ClipFilter,
  type ClipLut,
  type ColorAdjust,
  type Crop,
  type DenoiseLevel,
  type KeyframeEase,
  type KeyframeProp,
  type Mask,
  type MaskShape,
  type ProjectDoc,
  type TextAnimSlot,
  type TextAnimations,
  type TextOverlay,
  type TextStyle,
  type Ticks,
  type Track,
  type TrackKind,
  type Transform,
  type TransitionDirection,
  type TransitionKind,
} from './types';

export const DEFAULT_IMAGE_SEC = 3;
export const DEFAULT_TEXT_SEC = 3;
export const MAX_TRANSITION_SEC = 2;
export const MAX_TEXT_LENGTH = 500;
export const MAX_IMAGE_SEC = 3600;
export const MIN_SPEED = 0.1;
export const MAX_SPEED = 10;
/** +12 dB. */
export const MAX_GAIN = 10 ** (12 / 20);
export const DEFAULT_FREEZE_SEC = 3;
export const MAX_FREEZE_SEC = 600;

export const TRANSITION_KINDS: readonly TransitionKind[] = ['crossfade', 'dipBlack', 'dipWhite', 'slide', 'push', 'wipe'];
export const TRANSITION_DIRECTIONS: readonly TransitionDirection[] = ['left', 'right', 'up', 'down'];
/** Transitions whose motion has a direction. */
export const transitionHasDirection = (k: TransitionKind): boolean => k === 'slide' || k === 'push' || k === 'wipe';

/**
 * How a transition of `d` frames sits on its cut, like CapCut's: centred on the join, `before` frames
 * over the end of the outgoing clip and `after` frames over the start of the incoming one. Nothing
 * moves on the timeline; each clip plays on past the cut (into its handle) for the other half.
 */
export function transitionHalves(d: Ticks): { before: Ticks; after: Ticks } {
  const before = Math.floor(d / 2);
  return { before, after: d - before };
}

/**
 * Footage a clip has past its edges, in timeline frames at its speed: `pre` before its start, `post`
 * after its end. Stills (images, freeze frames) never run out.
 */
export function clipHandles(clip: Clip, asset: Pick<Asset, 'kind' | 'durationTicks'>): { pre: number; post: number } {
  if (asset.kind === 'image' || clip.freezeTicks !== null) return { pre: Infinity, post: Infinity };
  const limit = asset.durationTicks;
  const before = clip.reversed ? limit - clip.outTicks : clip.inTicks;
  const after = clip.reversed ? clip.inTicks : limit - clip.outTicks;
  return { pre: Math.max(0, Math.floor(before / clip.speed + 1e-6)), post: Math.max(0, Math.floor(after / clip.speed + 1e-6)) };
}

export const DEFAULT_TRANSFORM: Transform = { x: 0.5, y: 0.5, scale: 1, rotation: 0, flipH: false, flipV: false, stretch: 1 };
export const DEFAULT_CANVAS: ClipCanvas = { kind: 'none', color: '#000000', blur: 2 };

/** Every clip field except identity, placement and source range, at its default. */
export function clipDefaults(): Omit<Clip, 'id' | 'trackId' | 'assetId' | 'startTicks' | 'inTicks' | 'outTicks'> {
  return {
    speed: 1,
    keepPitch: true,
    freezeTicks: null,
    reversed: false,
    transform: { ...DEFAULT_TRANSFORM },
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
    opacity: 1,
    videoFadeInTicks: 0,
    videoFadeOutTicks: 0,
    volume: 1,
    muted: false,
    fadeInTicks: 0,
    fadeOutTicks: 0,
    denoise: 0,
    audioDetached: false,
    audioOnly: false,
    detachedFrom: null,
    transitionIn: null,
    keyframes: emptyKeyframes(),
    filter: null,
    color: { ...NEUTRAL_ADJUST },
    lut: null,
    chromaKey: null,
    mask: null,
    canvas: { ...DEFAULT_CANVAS },
    anim: NO_ANIMATIONS(),
  };
}

/** Mask shapes in the order CapCut's gallery shows them. */
export const MASK_SHAPES: readonly MaskShape[] = ['linear', 'mirror', 'ellipse', 'rectangle', 'star', 'heart', 'text'];
export const MAX_MASK_TEXT = 40;

export function defaultMask(shape: MaskShape): Mask {
  const band = shape === 'linear' || shape === 'mirror';
  const wide = shape === 'text';
  return { shape, text: 'TEXT', x: 0.5, y: 0.5, width: band ? 1 : wide ? 0.8 : 0.6, height: band ? 0.3 : wide ? 0.35 : 0.6, rotation: 0, feather: band ? 0.1 : 0.05, roundness: 0, invert: false };
}

export function defaultChromaKey(color = DEFAULT_KEY_COLOR): ChromaKey {
  return { color, strength: 0.3, softness: 0.2, despill: true };
}

type ClipIdentity = Pick<Clip, 'id' | 'trackId' | 'assetId' | 'startTicks' | 'inTicks' | 'outTicks'>;

/**
 * A complete clip: identity and placement, then every other field (defaults, then `overrides`).
 * Keys come out in the same order the project file schema uses, so saved and reloaded clips
 * serialise identically.
 */
export function makeClip(identity: ClipIdentity, overrides: Partial<Clip> = {}): Clip {
  const { id, trackId, assetId, startTicks, inTicks, outTicks } = identity;
  return { id, trackId, assetId, startTicks, inTicks, outTicks, ...clipDefaults(), ...overrides };
}

/** Source positions are kept to a micro-tick so repeated edits never drift. */
const r6 = (v: number): number => Math.round(v * 1e6) / 1e6;

// ───────────────────────────── basic queries ─────────────────────────────

export const clipDuration = (c: Clip): Ticks => c.freezeTicks ?? Math.max(1, Math.round((c.outTicks - c.inTicks) / c.speed));
export const clipEnd = (c: Clip): Ticks => c.startTicks + clipDuration(c);

/**
 * Source position (source ticks) shown at timeline offset `k` (0..duration) of a clip.
 * Reversed clips run from `outTicks` down to `inTicks`; freeze frames always show `inTicks`.
 */
export function sourceAt(c: Clip, k: number): number {
  if (c.freezeTicks !== null) return c.inTicks;
  return c.reversed ? r6(c.outTicks - k * c.speed) : r6(c.inTicks + k * c.speed);
}

/**
 * Re-derive the free source point so the clip lasts exactly `len` timeline ticks, keeping the
 * `keep` end fixed. Deriving from one end each time means rounding can never accumulate.
 */
function withLength(c: Clip, len: Ticks, keep: 'in' | 'out'): Clip {
  if (c.freezeTicks !== null) return { ...c, freezeTicks: len };
  if (keep === 'in') return { ...c, outTicks: r6(c.inTicks + len * c.speed) };
  return { ...c, inTicks: Math.max(0, r6(c.outTicks - len * c.speed)) };
}

export function getClip(doc: ProjectDoc, id: string): Clip {
  const c = doc.clips.find((x) => x.id === id);
  if (!c) throw new EditError('That clip no longer exists.');
  return c;
}

export function getAsset(doc: ProjectDoc, id: string): Asset {
  const a = doc.assets.find((x) => x.id === id);
  if (!a) throw new EditError('That media item no longer exists.');
  return a;
}

export function getTrack(doc: ProjectDoc, id: string): Track {
  const t = doc.tracks.find((x) => x.id === id);
  if (!t) throw new EditError('That track no longer exists.');
  return t;
}

export function trackKindFor(kind: AssetKind): TrackKind {
  return kind === 'audio' ? 'audio' : 'video';
}

/** The kind of track a clip belongs on (detached audio of a video goes on an audio track). */
export function clipTrackKind(doc: ProjectDoc, clip: Clip): TrackKind {
  return clip.audioOnly ? 'audio' : trackKindFor(getAsset(doc, clip.assetId).kind);
}

/** True when nothing on the track (except `excludeIds`) overlaps [start, end). */
export function isFree(doc: ProjectDoc, trackId: string, start: Ticks, end: Ticks, excludeIds?: ReadonlySet<string>): boolean {
  return trackClips(doc, trackId).every((c) => excludeIds?.has(c.id) || clipEnd(c) <= start || c.startTicks >= end);
}

export function sortedTracks(doc: ProjectDoc): Track[] {
  // Display order: video tracks top-down (highest order first), then audio tracks.
  const v = doc.tracks.filter((t) => t.kind === 'video').sort((a, b) => b.order - a.order);
  const a = doc.tracks.filter((t) => t.kind === 'audio').sort((x, y) => x.order - y.order);
  return [...v, ...a];
}

export function trackClips(doc: ProjectDoc, trackId: string): Clip[] {
  return doc.clips
    .filter((c) => c.trackId === trackId)
    .sort((a, b) => a.startTicks - b.startTicks || (a.id < b.id ? -1 : 1));
}

export function computeDuration(doc: ProjectDoc): Ticks {
  let end = 0;
  for (const c of doc.clips) end = Math.max(end, clipEnd(c));
  for (const t of doc.textOverlays) end = Math.max(end, t.endTicks);
  if (doc.captionStyle.enabled) for (const q of doc.captions) end = Math.max(end, q.endTicks);
  return end;
}

/** Sorted, de-duplicated list of every edit point (used for snapping and prev/next navigation). */
export function editPoints(doc: ProjectDoc, excludeIds: ReadonlySet<string> = new Set()): Ticks[] {
  const pts = new Set<Ticks>([0]);
  for (const c of doc.clips) {
    if (excludeIds.has(c.id)) continue;
    pts.add(c.startTicks);
    pts.add(clipEnd(c));
  }
  for (const t of doc.textOverlays) {
    if (excludeIds.has(t.id)) continue;
    pts.add(t.startTicks);
    pts.add(t.endTicks);
  }
  for (const q of doc.captions) {
    if (excludeIds.has(q.id)) continue;
    pts.add(q.startTicks);
    pts.add(q.endTicks);
  }
  return [...pts].sort((a, b) => a - b);
}

/** Nearest candidate within `threshold` ticks, or null. */
export function snapTo(t: Ticks, candidates: readonly Ticks[], threshold: number): Ticks | null {
  let best: Ticks | null = null;
  let bestDist = Infinity;
  for (const c of candidates) {
    const d = Math.abs(c - t);
    if (d <= threshold && d < bestDist) {
      best = c;
      bestDist = d;
    }
  }
  return best;
}

// ───────────────────────────── layout validation ─────────────────────────────

/** Returns null when the clips (sorted by start) form a legal track, else a reason. */
export function layoutProblem(clips: Clip[]): string | null {
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    if (!isTick(c.startTicks)) return 'Timing must be whole frames.';
    if (!Number.isFinite(c.inTicks) || !Number.isFinite(c.outTicks) || c.inTicks < 0) return 'Source points must be numbers.';
    if (c.outTicks <= c.inTicks) return 'A clip must be at least one frame long.';
    if (c.freezeTicks !== null) {
      if (!isTick(c.freezeTicks) || c.freezeTicks < 1) return 'A freeze frame must be at least one frame long.';
    } else {
      if (!(c.speed >= MIN_SPEED - 1e-9 && c.speed <= MAX_SPEED + 1e-9)) return `Speed must be between ${MIN_SPEED}× and ${MAX_SPEED}×.`;
      const len = (c.outTicks - c.inTicks) / c.speed;
      if (Math.round(len) < 1 || Math.abs(len - Math.round(len)) > 1e-3) return 'Timing must be whole frames.';
    }
    if (i === 0) {
      if (c.transitionIn) return 'The first clip on a track cannot have a transition.';
      continue;
    }
    const prev = clips[i - 1];
    const overlap = clipEnd(prev) - c.startTicks;
    if (overlap > 0) return 'Clips on the same track cannot overlap.';
    const d = c.transitionIn?.durationTicks ?? 0;
    if (d > 0) {
      if (overlap !== 0) return 'A transition needs the two clips to touch.';
      // Each half covers part of one clip; the previous clip's own incoming half covers its start.
      const { before, after } = transitionHalves(d);
      const prevAfter = prev.transitionIn ? transitionHalves(prev.transitionIn.durationTicks).after : 0;
      if (before + prevAfter > clipDuration(prev)) return 'Transitions on the same clip cannot overlap each other.';
      if (after > clipDuration(c)) return 'A transition must fit inside the clips it joins.';
    }
  }
  return null;
}

/** Recompute derived fields and validate every touched track. */
function finalize(doc: ProjectDoc, touchedTracks: Iterable<string> = []): ProjectDoc {
  for (const tid of new Set(touchedTracks)) {
    const p = layoutProblem(trackClips(doc, tid));
    if (p) throw new EditError(p);
  }
  const durationTicks = computeDuration(doc);
  if (durationTicks === doc.project.durationTicks) return doc;
  return { ...doc, project: { ...doc.project, durationTicks } };
}

function replaceClips(doc: ProjectDoc, updated: Clip[]): ProjectDoc {
  const map = new Map(updated.map((c) => [c.id, c]));
  return { ...doc, clips: doc.clips.map((c) => map.get(c.id) ?? c) };
}

/**
 * Nearest legal start for a clip of `dur` ticks on a track, at or near `desired`, ignoring
 * `excludeId`. Returns null when the clip fits nowhere (never happens: the track end is open).
 */
export function resolveStart(doc: ProjectDoc, trackId: string, dur: Ticks, desired: Ticks, excludeId?: string): Ticks {
  const others = trackClips(doc, trackId).filter((c) => c.id !== excludeId);
  const gaps: Array<[Ticks, Ticks]> = [];
  let cursor = 0;
  for (const c of others) {
    if (c.startTicks > cursor) gaps.push([cursor, c.startTicks]);
    cursor = Math.max(cursor, clipEnd(c));
  }
  gaps.push([cursor, Number.MAX_SAFE_INTEGER]);
  const want = Math.max(0, Math.round(desired));
  let best = cursor;
  let bestDist = Infinity;
  for (const [g0, g1] of gaps) {
    if (g1 - g0 < dur) continue;
    const cand = Math.min(Math.max(want, g0), g1 - dur);
    const dist = Math.abs(cand - want);
    if (dist < bestDist) {
      best = cand;
      bestDist = dist;
    }
  }
  return best;
}

/** The clip that crossfades out of `clip` (overlaps its tail), if any. */
function follower(doc: ProjectDoc, clip: Clip): Clip | null {
  const list = trackClips(doc, clip.trackId);
  const i = list.findIndex((c) => c.id === clip.id);
  const next = list[i + 1];
  return next && next.transitionIn ? next : null;
}

function neighbors(doc: ProjectDoc, clip: Clip): { prev: Clip | null; next: Clip | null } {
  const list = trackClips(doc, clip.trackId);
  const i = list.findIndex((c) => c.id === clip.id);
  return { prev: list[i - 1] ?? null, next: list[i + 1] ?? null };
}

/** Remove a clip's attachment to its neighbours: its own crossfade and the follower's crossfade. */
function detach(doc: ProjectDoc, clipId: string): ProjectDoc {
  const clip = getClip(doc, clipId);
  const f = follower(doc, clip);
  const updates: Clip[] = [];
  if (f) updates.push({ ...f, transitionIn: null });
  if (clip.transitionIn) updates.push({ ...clip, transitionIn: null });
  return updates.length ? replaceClips(doc, updates) : doc;
}

function clampPair(a: Ticks, b: Ticks, dur: Ticks): [Ticks, Ticks] {
  const x = Math.min(a, dur);
  let y = Math.min(b, dur);
  if (x + y > dur) y = Math.max(0, dur - x);
  return [x, y];
}

function clampFades(c: Clip): Clip {
  const dur = clipDuration(c);
  const [fadeIn, fadeOut] = clampPair(c.fadeInTicks, c.fadeOutTicks, dur);
  const [vIn, vOut] = clampPair(c.videoFadeInTicks, c.videoFadeOutTicks, dur);
  if (fadeIn === c.fadeInTicks && fadeOut === c.fadeOutTicks && vIn === c.videoFadeInTicks && vOut === c.videoFadeOutTicks) return c;
  return { ...c, fadeInTicks: fadeIn, fadeOutTicks: fadeOut, videoFadeInTicks: vIn, videoFadeOutTicks: vOut };
}

function sourceLimit(doc: ProjectDoc, clip: Clip): Ticks {
  const asset = getAsset(doc, clip.assetId);
  return asset.kind === 'image' ? MAX_IMAGE_SEC * doc.project.fps : asset.durationTicks;
}

// ───────────────────────────── clips ─────────────────────────────

export interface AddClipOptions {
  trackId?: string;
  atTicks?: Ticks;
  /**
   * Line the clip up with the clip before `atTicks` (no gap) and move the clips after it along to
   * make room, as CapCut's main track does.
   */
  lineUp?: boolean;
}

/** The main track: the bottom video track (CapCut's main track). */
export function mainTrackId(doc: ProjectDoc): string | null {
  return doc.tracks.filter((t) => t.kind === 'video').sort((a, b) => a.order - b.order)[0]?.id ?? null;
}

/**
 * Where a clip of `dur` ticks dropped at `at` on a lined-up track goes: right after the last clip
 * whose middle is before the drop point (or at 0 when there is none). When the clips after it don't
 * leave room, they move right by `shift` from index `fromIndex` on.
 */
export function lineUpPlacement(doc: ProjectDoc, trackId: string, dur: Ticks, at: Ticks): { start: Ticks; fromIndex: number; shift: Ticks } {
  const list = trackClips(doc, trackId);
  let i = 0;
  while (i < list.length && list[i].startTicks + clipDuration(list[i]) / 2 <= at) i++;
  const start = i === 0 ? 0 : clipEnd(list[i - 1]);
  const next = list[i];
  return { start, fromIndex: i, shift: next ? Math.max(0, start + dur - next.startTicks) : 0 };
}

export function addClip(doc: ProjectDoc, assetId: string, opts: AddClipOptions = {}): { doc: ProjectDoc; clipId: string } {
  const asset = getAsset(doc, assetId);
  const kind = trackKindFor(asset.kind);
  let working = doc;
  let trackId = opts.trackId;
  if (trackId) {
    const t = getTrack(doc, trackId);
    if (t.kind !== kind) {
      throw new EditError(kind === 'audio' ? 'Audio goes on an audio track.' : 'Video and images go on a video track.');
    }
  } else {
    const candidates = doc.tracks.filter((t) => t.kind === kind).sort((a, b) => a.order - b.order);
    if (candidates.length) trackId = candidates[0].id;
    else {
      const t = makeTrack(doc.project.id, kind, 0, kind === 'audio' ? 'Music' : 'Main');
      working = { ...doc, tracks: [...doc.tracks, t] };
      trackId = t.id;
    }
  }
  const dur = asset.kind === 'image' ? DEFAULT_IMAGE_SEC * doc.project.fps : asset.durationTicks;
  if (dur < 1) throw new EditError('This media is shorter than one frame at the project frame rate.');
  const desired = opts.atTicks ?? trackClips(working, trackId).reduce((m, c) => Math.max(m, clipEnd(c)), 0);
  if (opts.lineUp) {
    const p = lineUpPlacement(working, trackId, dur, desired);
    // The clip goes between two clips, so a transition joining them no longer has both sides.
    const after = trackClips(working, trackId).slice(p.fromIndex);
    const moved = after.map((c, k) => (k === 0 || p.shift ? { ...c, startTicks: c.startTicks + p.shift, transitionIn: k === 0 ? null : c.transitionIn } : c));
    working = moved.length ? replaceClips(working, moved) : working;
    const clip: Clip = makeClip({ id: newId('clip'), trackId, assetId, startTicks: p.start, inTicks: 0, outTicks: dur });
    return { doc: finalize({ ...working, clips: [...working.clips, clip] }, [trackId]), clipId: clip.id };
  }
  const start = resolveStart(working, trackId, dur, desired);
  const clip: Clip = makeClip({ id: newId('clip'), trackId, assetId, startTicks: start, inTicks: 0, outTicks: dur });
  const next = finalize({ ...working, clips: [...working.clips, clip] }, [trackId]);
  return { doc: next, clipId: clip.id };
}

/** Where something is dropped on the timeline: the lane's track (if it is one) and the time. */
export interface DropPoint {
  trackId: string | null;
  atTicks: Ticks;
}

/**
 * Add assets dropped on the timeline, one after another from the drop point. Each goes on the
 * dropped-on track when its kind fits, else on the first track of its kind. On the main track it
 * lines up with the clip before it; anywhere else it starts at the drop point (or the nearest free
 * spot).
 */
export function dropAssets(doc: ProjectDoc, assetIds: readonly string[], at: DropPoint): { doc: ProjectDoc; clipIds: string[] } {
  const main = mainTrackId(doc);
  const cursor = new Map<string, Ticks>();
  const clipIds: string[] = [];
  let working = doc;
  for (const id of assetIds) {
    const kind = trackKindFor(getAsset(working, id).kind);
    const dropped = at.trackId ? working.tracks.find((t) => t.id === at.trackId) : undefined;
    const trackId = dropped && dropped.kind === kind ? dropped.id : working.tracks.filter((t) => t.kind === kind).sort((a, b) => a.order - b.order)[0]?.id;
    const r = addClip(working, id, { trackId, atTicks: (trackId ? cursor.get(trackId) : undefined) ?? Math.max(0, Math.round(at.atTicks)), lineUp: !!trackId && trackId === main });
    working = r.doc;
    const clip = getClip(working, r.clipId);
    cursor.set(clip.trackId, clipEnd(clip));
    clipIds.push(r.clipId);
  }
  return { doc: working, clipIds };
}

/** Move a clip to a new start (and optionally another track of the same kind). Transitions attached to it are removed. */
export function moveClip(doc: ProjectDoc, clipId: string, desiredStart: Ticks, targetTrackId?: string): ProjectDoc {
  const clip = getClip(doc, clipId);
  const target = targetTrackId ?? clip.trackId;
  const track = getTrack(doc, target);
  if (track.kind !== clipTrackKind(doc, clip)) {
    throw new EditError(track.kind === 'audio' ? 'Video clips cannot go on an audio track.' : 'Audio clips cannot go on a video track.');
  }
  if (target === clip.trackId && Math.max(0, Math.round(desiredStart)) === clip.startTicks) return doc;
  const base = detach(doc, clipId);
  const start = resolveStart(base, target, clipDuration(clip), desiredStart, clipId);
  const moved: Clip = { ...getClip(base, clipId), trackId: target, startTicks: start, transitionIn: null };
  return finalize(replaceClips(base, [moved]), [clip.trackId, target]);
}

/** Nudge a clip by whole frames without jumping over neighbours. */
export function nudgeClip(doc: ProjectDoc, clipId: string, delta: Ticks): ProjectDoc {
  const clip = getClip(doc, clipId);
  if (clip.transitionIn || follower(doc, clip)) {
    throw new EditError('This clip is joined by a transition. Remove the transition before nudging it.');
  }
  const { prev, next } = neighbors(doc, clip);
  const min = prev ? clipEnd(prev) : 0;
  const max = next ? next.startTicks - clipDuration(clip) : Number.MAX_SAFE_INTEGER;
  const start = Math.min(Math.max(clip.startTicks + delta, min), max);
  if (start === clip.startTicks) return doc;
  return finalize(replaceClips(doc, [{ ...clip, startTicks: start }]), [clip.trackId]);
}

/**
 * Move the clip's left edge on the timeline. The source point under that edge moves with it:
 * the in-point normally, the out-point for a reversed clip; a freeze frame just gets longer/shorter.
 */
export function trimClipStart(doc: ProjectDoc, clipId: string, newStart: Ticks): ProjectDoc {
  const clip = getClip(doc, clipId);
  if (clip.transitionIn) throw new EditError('This edge is joined by a transition. Remove the transition to trim it.');
  const { prev } = neighbors(doc, clip);
  const end = clipEnd(clip);
  let extend: number;
  if (clip.freezeTicks !== null) extend = Math.max(0, MAX_FREEZE_SEC * doc.project.fps - clip.freezeTicks);
  else if (clip.reversed) extend = Math.floor((sourceLimit(doc, clip) - clip.outTicks) / clip.speed + 1e-6);
  else extend = Math.floor(clip.inTicks / clip.speed + 1e-6);
  const minStart = Math.max(prev ? clipEnd(prev) : 0, clip.startTicks - extend);
  const maxStart = end - 1;
  const start = Math.min(Math.max(Math.round(newStart), minStart), maxStart);
  if (start === clip.startTicks) return doc;
  // Keyframes stay on the same content: their offsets move by the amount the start moved.
  const moved = { ...clip, startTicks: start, keyframes: shiftKeyframes(clip.keyframes, clip.startTicks - start) };
  const updated = clampFades(withLength(moved, end - start, clip.reversed ? 'in' : 'out'));
  return finalize(replaceClips(doc, [updated]), [clip.trackId]);
}

/** Move the clip's right edge on the timeline (adjusting the source point under that edge). */
export function trimClipEnd(doc: ProjectDoc, clipId: string, newEnd: Ticks): ProjectDoc {
  const clip = getClip(doc, clipId);
  if (follower(doc, clip)) throw new EditError('This edge is joined by a transition. Remove the transition to trim it.');
  const { next } = neighbors(doc, clip);
  let maxLen: number;
  if (clip.freezeTicks !== null) maxLen = MAX_FREEZE_SEC * doc.project.fps;
  else if (clip.reversed) maxLen = Math.floor(clip.outTicks / clip.speed + 1e-6);
  else maxLen = Math.floor((sourceLimit(doc, clip) - clip.inTicks) / clip.speed + 1e-6);
  const maxEnd = Math.min(next ? next.startTicks : Number.MAX_SAFE_INTEGER, clip.startTicks + maxLen);
  const minEnd = clip.startTicks + 1;
  const end = Math.min(Math.max(Math.round(newEnd), minEnd), maxEnd);
  if (end === clipEnd(clip)) return doc;
  const updated = clampFades(withLength(clip, end - clip.startTicks, clip.reversed ? 'out' : 'in'));
  return finalize(replaceClips(doc, [updated]), [clip.trackId]);
}

/** End of the last video/image clip or text overlay (what the viewer sees). */
export function visualEnd(doc: ProjectDoc): Ticks {
  const videoTracks = new Set(doc.tracks.filter((t) => t.kind === 'video').map((t) => t.id));
  let end = 0;
  for (const c of doc.clips) if (videoTracks.has(c.trackId)) end = Math.max(end, clipEnd(c));
  for (const t of doc.textOverlays) end = Math.max(end, t.endTicks);
  return end;
}

/** Trim an (audio) clip so it ends where the picture ends — e.g. a long music bed. */
export function endWithVideo(doc: ProjectDoc, clipId: string): ProjectDoc {
  const end = visualEnd(doc);
  const clip = getClip(doc, clipId);
  if (end <= clip.startTicks) throw new EditError('This clip starts after the video ends.');
  if (end >= clipEnd(clip)) throw new EditError('This clip already ends before the video does.');
  return trimClipEnd(doc, clipId, end);
}

/**
 * Set exact source in/out points (whole source ticks) keeping the timeline start. At a speed other
 * than 1× the out point is nudged so the clip lasts a whole number of frames. For a freeze frame the
 * in point picks the frame shown.
 */
export function setClipSource(doc: ProjectDoc, clipId: string, inTicks: Ticks, outTicks: Ticks): ProjectDoc {
  const clip = getClip(doc, clipId);
  if (!isTick(inTicks) || !isTick(outTicks)) throw new EditError('In and out points must be whole frames.');
  const limit = sourceLimit(doc, clip);
  let updated: Clip;
  if (clip.freezeTicks !== null) {
    if (inTicks >= limit) throw new EditError('That frame is past the end of the source media.');
    if (inTicks === clip.inTicks) return doc;
    updated = { ...clip, inTicks, outTicks: inTicks + 1 };
  } else {
    if (outTicks <= inTicks) throw new EditError('The out point must come after the in point.');
    if (outTicks > limit) throw new EditError('The out point is past the end of the source media.');
    let len = Math.max(1, Math.round((outTicks - inTicks) / clip.speed));
    while (len > 1 && inTicks + len * clip.speed > limit + 1e-6) len--;
    updated = clampFades({ ...clip, inTicks, outTicks: r6(inTicks + len * clip.speed) });
    if (updated.inTicks === clip.inTicks && updated.outTicks === clip.outTicks) return doc;
  }
  if (clipDuration(updated) !== clipDuration(clip) && follower(doc, clip)) {
    throw new EditError('The clip end is joined by a transition. Remove the transition to change its length.');
  }
  try {
    return finalize(replaceClips(doc, [updated]), [clip.trackId]);
  } catch (e) {
    if (e instanceof EditError) throw new EditError('That length would overlap the next clip. Move or trim the next clip first.');
    throw e;
  }
}

export function splitClip(doc: ProjectDoc, clipId: string, at: Ticks): { doc: ProjectDoc; rightId: string } {
  const clip = getClip(doc, clipId);
  if (!(at > clip.startTicks && at < clipEnd(clip))) throw new EditError('Move the playhead inside the clip to split it.');
  if (clip.transitionIn && at < clip.startTicks + transitionHalves(clip.transitionIn.durationTicks).after) {
    throw new EditError('Cannot split inside a transition.');
  }
  const f = follower(doc, clip);
  if (f && f.transitionIn && at > clipEnd(clip) - transitionHalves(f.transitionIn.durationTicks).before) {
    throw new EditError('Cannot split inside a transition.');
  }
  const offset = at - clip.startTicks;
  const total = clipDuration(clip);
  // The left part keeps the source end it starts from; the right part keeps the end it finishes on.
  const leftKeep = clip.reversed ? 'out' : 'in';
  const rightKeep = clip.reversed ? 'in' : 'out';
  // The In animation (and a combo) stays with the left part, the Out animation goes to the right.
  const left = clampFades({ ...withLength(clip, offset, leftKeep), fadeOutTicks: 0, videoFadeOutTicks: 0, anim: { ...clip.anim, out: null } });
  const right = clampFades({
    ...withLength({ ...clip, id: newId('clip'), startTicks: at, transitionIn: null, keyframes: shiftKeyframes(clip.keyframes, -offset) }, total - offset, rightKeep),
    fadeInTicks: 0,
    videoFadeInTicks: 0,
    anim: { in: null, out: clip.anim.out, combo: null },
  });
  const next = { ...doc, clips: [...doc.clips.map((c) => (c.id === clip.id ? left : c)), right] };
  return { doc: finalize(next, [clip.trackId]), rightId: right.id };
}

/**
 * Split at `at`. With `clipIds`, splits exactly those clips (errors propagate);
 * otherwise splits every clip under the playhead that can be split.
 */
export function splitAt(doc: ProjectDoc, at: Ticks, clipIds?: readonly string[]): { doc: ProjectDoc; created: string[] } {
  const created: string[] = [];
  let working = doc;
  if (clipIds && clipIds.length) {
    for (const id of clipIds) {
      const r = splitClip(working, id, at);
      working = r.doc;
      created.push(r.rightId);
    }
    return { doc: working, created };
  }
  const targets = doc.clips.filter((c) => at > c.startTicks && at < clipEnd(c));
  if (!targets.length) throw new EditError('There is no clip under the playhead to split.');
  for (const c of targets) {
    try {
      const r = splitClip(working, c.id, at);
      working = r.doc;
      created.push(r.rightId);
    } catch (e) {
      if (!(e instanceof EditError)) throw e;
    }
  }
  if (!created.length) throw new EditError('The clips under the playhead cannot be split here (inside a transition).');
  return { doc: working, created };
}

/** Detached audio whose video clip is gone becomes ordinary, independent audio. */
function forgetDetachedFrom(doc: ProjectDoc, removed: ReadonlySet<string>): ProjectDoc {
  if (!doc.clips.some((c) => c.detachedFrom && removed.has(c.detachedFrom))) return doc;
  return { ...doc, clips: doc.clips.map((c) => (c.detachedFrom && removed.has(c.detachedFrom) ? { ...c, detachedFrom: null } : c)) };
}

export function deleteClips(doc: ProjectDoc, ids: readonly string[]): ProjectDoc {
  let working = doc;
  const tracks = new Set<string>();
  for (const id of ids) {
    const clip = working.clips.find((c) => c.id === id);
    if (!clip) continue;
    tracks.add(clip.trackId);
    working = detach(working, id);
    working = { ...working, clips: working.clips.filter((c) => c.id !== id) };
  }
  return working === doc ? doc : finalize(forgetDetachedFrom(working, new Set(ids)), tracks);
}

/** Delete a clip and pull everything after it on the same track left to close the hole it leaves. */
export function rippleDelete(doc: ProjectDoc, clipId: string): ProjectDoc {
  const clip = getClip(doc, clipId);
  const list = trackClips(doc, clip.trackId);
  const i = list.findIndex((c) => c.id === clipId);
  const prev = list[i - 1];
  const after = list.slice(i + 1);
  const anchor = Math.max(prev ? clipEnd(prev) : 0, clip.startTicks);
  const shift = Math.max(0, clipEnd(clip) - anchor);
  const shifted = after.map((c, k) => ({
    ...c,
    startTicks: c.startTicks - shift,
    transitionIn: k === 0 ? null : c.transitionIn,
  }));
  const remaining = doc.clips.filter((c) => c.id !== clipId);
  const map = new Map(shifted.map((c) => [c.id, c]));
  return finalize(forgetDetachedFrom({ ...doc, clips: remaining.map((c) => map.get(c.id) ?? c) }, new Set([clipId])), [clip.trackId]);
}

/** Close every gap on the given tracks (all video/audio tracks when omitted), keeping transitions. */
export function removeGaps(doc: ProjectDoc, trackIds?: readonly string[]): ProjectDoc {
  const ids = trackIds ?? doc.tracks.map((t) => t.id);
  const updates: Clip[] = [];
  for (const tid of ids) {
    let cursor = 0;
    trackClips(doc, tid).forEach((c, i) => {
      const start = cursor;
      if (start !== c.startTicks || (i === 0 && c.transitionIn)) {
        updates.push({ ...c, startTicks: start, transitionIn: i === 0 ? null : c.transitionIn });
      }
      cursor = start + clipDuration(c);
    });
  }
  if (!updates.length) return doc;
  return finalize(replaceClips(doc, updates), ids);
}

/** Shift `fromClip` and every later clip on its track by `delta` ticks. */
function shiftFrom(doc: ProjectDoc, fromClip: Clip, delta: Ticks): ProjectDoc {
  if (delta === 0) return doc;
  const list = trackClips(doc, fromClip.trackId);
  const i = list.findIndex((c) => c.id === fromClip.id);
  const moved = list.slice(i).map((c) => ({ ...c, startTicks: c.startTicks + delta }));
  if (moved.some((c) => c.startTicks < 0)) throw new EditError('That would move clips before the start of the timeline.');
  return replaceClips(doc, moved);
}

export interface TransitionStyle {
  kind: TransitionKind;
  direction: TransitionDirection;
}

/**
 * Longest transition (frames) the cut into `clipId` can take: up to MAX_TRANSITION_SEC, with each half
 * fitting in its clip beside any transition already on that clip's other end. 0 when there is no cut
 * (no previous clip, or a gap).
 */
export function maxTransitionTicks(doc: ProjectDoc, clipId: string): Ticks {
  const clip = getClip(doc, clipId);
  const { prev, next } = neighbors(doc, clip);
  if (!prev || clipEnd(prev) !== clip.startTicks) return 0;
  const prevAfter = prev.transitionIn ? transitionHalves(prev.transitionIn.durationTicks).after : 0;
  const nextBefore = next?.transitionIn ? transitionHalves(next.transitionIn.durationTicks).before : 0;
  // floor(d/2) ≤ X  ⇔  d ≤ 2X + 1;   ceil(d/2) ≤ Y  ⇔  d ≤ 2Y.
  const x = clipDuration(prev) - prevAfter;
  const y = clipDuration(clip) - nextBefore;
  if (x < 0 || y < 1) return 0;
  return Math.max(0, Math.min(MAX_TRANSITION_SEC * doc.project.fps, 2 * x + 1, 2 * y));
}

/**
 * Frames of a transition that have no footage behind them and repeat a clip's edge frame instead
 * (CapCut's "duplicate frames"): `outgoing` at the end of the previous clip, `incoming` at the start
 * of `clipId`. Both 0 when the clips have enough footage past the cut.
 */
export function transitionDuplicateFrames(doc: ProjectDoc, clipId: string, durationTicks?: Ticks): { outgoing: number; incoming: number } {
  const clip = getClip(doc, clipId);
  const d = durationTicks ?? clip.transitionIn?.durationTicks ?? 0;
  const { prev } = neighbors(doc, clip);
  if (!prev || d <= 0) return { outgoing: 0, incoming: 0 };
  const { before, after } = transitionHalves(d);
  const outgoing = Math.max(0, after - clipHandles(prev, getAsset(doc, prev.assetId)).post);
  const incoming = Math.max(0, before - clipHandles(clip, getAsset(doc, clip.assetId)).pre);
  return { outgoing, incoming };
}

/**
 * Add, change or remove (durationTicks = 0) the transition into `clipId` from the previous clip on
 * its track. Nothing moves: the transition plays across the cut (see `transitionHalves`).
 * `style` picks the kind and direction (defaults: the current ones, else a crossfade).
 */
export function setTransition(doc: ProjectDoc, clipId: string, durationTicks: Ticks, style: Partial<TransitionStyle> = {}): ProjectDoc {
  const clip = getClip(doc, clipId);
  if (!isTick(durationTicks)) throw new EditError('Transition length must be a whole number of frames.');
  const current = clip.transitionIn?.durationTicks ?? 0;
  const kind = style.kind ?? clip.transitionIn?.kind ?? 'crossfade';
  const direction = style.direction ?? clip.transitionIn?.direction ?? 'left';
  if (!TRANSITION_KINDS.includes(kind)) throw new EditError('Unknown transition.');
  if (!TRANSITION_DIRECTIONS.includes(direction)) throw new EditError('Unknown transition direction.');
  if (durationTicks === current && (durationTicks === 0 || (clip.transitionIn!.kind === kind && clip.transitionIn!.direction === direction))) return doc;
  const { prev } = neighbors(doc, clip);
  if (durationTicks > 0) {
    if (!prev) throw new EditError('A transition needs a clip right before this one on the same track.');
    if (clipEnd(prev) !== clip.startTicks) {
      throw new EditError('The clips must touch for a transition. Use “Remove gaps” or move the clip next to the previous one.');
    }
    if (kind !== 'crossfade' && getTrack(doc, clip.trackId).kind === 'audio') throw new EditError('Audio clips can only crossfade.');
    const maxD = MAX_TRANSITION_SEC * doc.project.fps;
    if (durationTicks > maxD) throw new EditError(`A transition can be at most ${MAX_TRANSITION_SEC} seconds.`);
    if ((kind === 'dipBlack' || kind === 'dipWhite') && durationTicks < 2) throw new EditError('A dip transition needs at least 2 frames.');
    if (durationTicks > maxTransitionTicks(doc, clipId)) {
      throw new EditError('These clips are too short for a transition that long (or it would run into another transition).');
    }
  }
  const updated: Clip = { ...clip, transitionIn: durationTicks > 0 ? { kind, durationTicks, direction } : null };
  return finalize(replaceClips(doc, [updated]), [clip.trackId]);
}

/**
 * Put the same transition on every cut of a track where the clips touch. Cuts that can't take it
 * (gaps, clips too short) are skipped and counted.
 */
export function applyTransitionToTrack(
  doc: ProjectDoc,
  trackId: string,
  durationTicks: Ticks,
  style: TransitionStyle,
): { doc: ProjectDoc; applied: number; skipped: number } {
  getTrack(doc, trackId);
  let working = doc;
  let applied = 0;
  let skipped = 0;
  const ids = trackClips(doc, trackId).map((c) => c.id);
  for (let i = 1; i < ids.length; i++) {
    const list = trackClips(working, trackId);
    const idx = list.findIndex((c) => c.id === ids[i]);
    const c = list[idx];
    const prev = list[idx - 1];
    if (!c || !prev) continue;
    if (!c.transitionIn && clipEnd(prev) !== c.startTicks) {
      skipped++;
      continue;
    }
    try {
      working = setTransition(working, c.id, durationTicks, style);
      applied++;
    } catch (e) {
      if (!(e instanceof EditError)) throw e;
      skipped++;
    }
  }
  return { doc: working, applied, skipped };
}

/** Swap a clip with its neighbour on the same track (keyboard alternative to dragging). */
export function reorderClip(doc: ProjectDoc, clipId: string, direction: -1 | 1): ProjectDoc {
  let working = doc;
  const clip = getClip(working, clipId);
  const list0 = trackClips(working, clip.trackId);
  const idx0 = list0.findIndex((c) => c.id === clipId);
  const other0 = list0[idx0 + direction];
  if (!other0) throw new EditError(direction < 0 ? 'This is already the first clip on the track.' : 'This is already the last clip on the track.');
  // Remove the transitions touching the pair first (they belong to the old order).
  for (const id of [clipId, other0.id]) {
    const c = getClip(working, id);
    if (c.transitionIn) working = setTransition(working, id, 0);
  }
  const list = trackClips(working, clip.trackId);
  const idx = list.findIndex((c) => c.id === clipId);
  const firstIdx = Math.min(idx, idx + direction);
  const a = list[firstIdx];
  const b = list[firstIdx + 1];
  const next = list[firstIdx + 2];
  if (next?.transitionIn) working = setTransition(working, next.id, 0);
  const a2 = getClip(working, a.id);
  const b2 = getClip(working, b.id);
  const gap = b2.startTicks - clipEnd(a2);
  const newB = { ...b2, startTicks: a2.startTicks };
  const newA = { ...a2, startTicks: a2.startTicks + clipDuration(b2) + gap };
  return finalize(replaceClips(working, [newA, newB]), [clip.trackId]);
}

const HEX = /^#[0-9a-fA-F]{6}$/;
const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export interface ClipPatch {
  transform?: Partial<Transform>;
  crop?: Partial<Crop>;
  opacity?: number;
  videoFadeInTicks?: Ticks;
  videoFadeOutTicks?: Ticks;
  volume?: number;
  muted?: boolean;
  fadeInTicks?: Ticks;
  fadeOutTicks?: Ticks;
  keepPitch?: boolean;
  denoise?: DenoiseLevel;
  color?: Partial<ColorAdjust>;
  lut?: ClipLut | null;
  lutIntensity?: number;
  filter?: ClipFilter | null;
  filterIntensity?: number;
  chromaKey?: Partial<ChromaKey> | null;
  mask?: Partial<Mask> | null;
  canvas?: Partial<ClipCanvas>;
}

/** Validated colour adjustments (each value clamped to its range, rounded to 1/1000). */
export function cleanAdjust(base: ColorAdjust, patch: Partial<ColorAdjust>): ColorAdjust {
  const c = { ...base, ...patch };
  for (const k of Object.keys(NEUTRAL_ADJUST) as (keyof ColorAdjust)[]) {
    if (!finite(c[k])) throw new EditError('Colour adjustments must be numbers.');
    const [lo, hi] = adjustRange(k);
    c[k] = Math.round(clamp(c[k], lo, hi) * 1000) / 1000;
  }
  return c;
}

function cleanLut(lut: ClipLut | null): ClipLut | null {
  if (!lut) return null;
  if (typeof lut.path !== 'string' || !lut.path.trim()) throw new EditError('Choose a .cube LUT file.');
  return { path: lut.path, name: String(lut.name ?? '').slice(0, 120) || 'LUT', intensity: clamp(finite(lut.intensity) ? lut.intensity : 1, 0, 1) };
}

function cleanFilter(f: ClipFilter | null): ClipFilter | null {
  if (!f) return null;
  if (!filterById(f.id)) throw new EditError('Unknown filter.');
  return { id: f.id, intensity: Math.round(clamp(finite(f.intensity) ? f.intensity : 1, 0, 1) * 1000) / 1000 };
}

/** Normalise degrees to [-180, 180). */
export const normalizeDegrees = (d: number): number => ((((d + 180) % 360) + 360) % 360) - 180;

/** Allowed range of each animatable property. */
export const KEYFRAME_RANGE: Record<KeyframeProp, [number, number]> = {
  x: [-1, 2],
  y: [-1, 2],
  scale: [0.05, 10],
  rotation: [-MAX_KEYFRAME_ROTATION, MAX_KEYFRAME_ROTATION],
  opacity: [0, 1],
  volume: [0, MAX_GAIN],
};

/** The clip's own (un-animated) value of a property. */
export function staticValue(clip: Clip, prop: KeyframeProp): number {
  switch (prop) {
    case 'x':
    case 'y':
    case 'scale':
    case 'rotation':
      return clip.transform[prop];
    case 'opacity':
      return clip.opacity;
    case 'volume':
      return clip.volume;
  }
}

/** Value of a property at clip frame `k`: the keyframe curve when animated, else the static value. */
export function propValueAt(clip: Clip, prop: KeyframeProp, k: number): number {
  const track = clip.keyframes[prop];
  return track.length ? keyframeValue(track, k) : staticValue(clip, prop);
}

const roundProp = (prop: KeyframeProp, v: number): number => {
  const [lo, hi] = KEYFRAME_RANGE[prop];
  const c = clamp(v, lo, hi);
  return prop === 'rotation' ? Math.round(c * 100) / 100 : Math.round(c * 1e6) / 1e6;
};

const ANIMATED_FIELDS: ReadonlyArray<[KeyframeProp, (p: ClipPatch) => number | undefined]> = [
  ['x', (p) => p.transform?.x],
  ['y', (p) => p.transform?.y],
  ['scale', (p) => p.transform?.scale],
  ['rotation', (p) => p.transform?.rotation],
  ['opacity', (p) => p.opacity],
  ['volume', (p) => p.volume],
];

/**
 * Change clip settings. With `at` (clip frame under the playhead), a change to an animated property
 * sets a keyframe there instead of the static value — the way the inspector and canvas edit animation.
 */
export function updateClip(doc: ProjectDoc, clipId: string, patch: ClipPatch, at?: number): ProjectDoc {
  const clip = getClip(doc, clipId);
  const next: Clip = { ...clip };
  let staticPatch = patch;
  if (at !== undefined) {
    let kf = clip.keyframes;
    const transform = patch.transform ? { ...patch.transform } : undefined;
    staticPatch = { ...patch, transform };
    for (const [prop, read] of ANIMATED_FIELDS) {
      const v = read(patch);
      if (v === undefined || !clip.keyframes[prop].length) continue;
      if (!finite(v)) throw new EditError('Values must be numbers.');
      const existing = clip.keyframes[prop].find((k) => k.t === Math.round(at));
      kf = { ...kf, [prop]: upsertKeyframe(kf[prop], { t: Math.round(at), v: roundProp(prop, v), ease: existing?.ease ?? 'linear' }) };
      if (prop === 'opacity') delete staticPatch.opacity;
      else if (prop === 'volume') delete staticPatch.volume;
      else delete transform![prop];
    }
    next.keyframes = kf;
  }
  patch = staticPatch;
  if (patch.transform) {
    const t = { ...clip.transform, ...patch.transform };
    if (![t.x, t.y, t.scale, t.rotation, t.stretch].every(finite)) throw new EditError('Position, scale and rotation must be numbers.');
    next.transform = {
      x: clamp(t.x, -1, 2),
      y: clamp(t.y, -1, 2),
      scale: clamp(t.scale, 0.05, 10),
      rotation: Math.round(normalizeDegrees(t.rotation) * 100) / 100,
      flipH: !!t.flipH,
      flipV: !!t.flipV,
      stretch: Math.round(clamp(t.stretch, 0.1, 10) * 1e4) / 1e4,
    };
  }
  if (patch.opacity !== undefined) {
    if (!finite(patch.opacity)) throw new EditError('Opacity must be a number.');
    next.opacity = clamp(patch.opacity, 0, 1);
  }
  if (patch.color) next.color = cleanAdjust(clip.color, patch.color);
  if (patch.lut !== undefined) next.lut = cleanLut(patch.lut);
  if (patch.lutIntensity !== undefined && next.lut) {
    if (!finite(patch.lutIntensity)) throw new EditError('Intensity must be a number.');
    next.lut = { ...next.lut, intensity: Math.round(clamp(patch.lutIntensity, 0, 1) * 1000) / 1000 };
  }
  if (patch.filter !== undefined) next.filter = cleanFilter(patch.filter);
  if (patch.filterIntensity !== undefined && next.filter) next.filter = cleanFilter({ ...next.filter, intensity: patch.filterIntensity });
  if (patch.canvas) {
    const cv = { ...clip.canvas, ...patch.canvas };
    if (!['none', 'color', 'blur'].includes(cv.kind)) throw new EditError('Unknown canvas fill.');
    if (!HEX.test(cv.color)) throw new EditError('Canvas colour must look like #RRGGBB.');
    if (![1, 2, 3].includes(cv.blur)) throw new EditError('Unknown blur level.');
    next.canvas = { kind: cv.kind, color: cv.color.toLowerCase(), blur: cv.blur };
  }
  if (patch.chromaKey !== undefined) {
    if (patch.chromaKey === null) next.chromaKey = null;
    else {
      const k = { ...(clip.chromaKey ?? defaultChromaKey()), ...patch.chromaKey };
      if (!HEX.test(k.color)) throw new EditError('Key colour must look like #RRGGBB.');
      if (!finite(k.strength) || !finite(k.softness)) throw new EditError('Key strength and softness must be numbers.');
      next.chromaKey = { color: k.color.toLowerCase(), strength: clamp(k.strength, 0, 1), softness: clamp(k.softness, 0, 1), despill: !!k.despill };
    }
  }
  if (patch.mask !== undefined) {
    if (patch.mask === null) next.mask = null;
    else {
      const shape = patch.mask.shape ?? clip.mask?.shape ?? 'rectangle';
      if (!MASK_SHAPES.includes(shape)) throw new EditError('Unknown mask shape.');
      const base = clip.mask && clip.mask.shape === shape ? clip.mask : clip.mask ? { ...clip.mask, shape } : defaultMask(shape);
      const m = { ...base, ...patch.mask, shape };
      if (![m.x, m.y, m.width, m.height, m.rotation, m.feather, m.roundness].every(finite)) throw new EditError('Mask values must be numbers.');
      const text = typeof m.text === 'string' ? m.text.replace(/\s+/g, ' ').slice(0, MAX_MASK_TEXT) : 'TEXT';
      if (shape === 'text' && !text.trim()) throw new EditError('A text mask needs some text.');
      next.mask = {
        shape,
        text: text || 'TEXT',
        x: clamp(m.x, -0.5, 1.5),
        y: clamp(m.y, -0.5, 1.5),
        width: clamp(m.width, 0.01, 3),
        height: clamp(m.height, 0.01, 3),
        rotation: Math.round(normalizeDegrees(m.rotation) * 100) / 100,
        feather: clamp(m.feather, 0, 1),
        roundness: clamp(m.roundness, 0, 1),
        invert: !!m.invert,
      };
    }
  }
  if (patch.keepPitch !== undefined) next.keepPitch = !!patch.keepPitch;
  if (patch.denoise !== undefined) {
    if (![0, 1, 2, 3].includes(patch.denoise)) throw new EditError('Unknown noise reduction level.');
    next.denoise = patch.denoise;
  }
  if (patch.crop) {
    const c = { ...clip.crop, ...patch.crop };
    if (![c.left, c.top, c.right, c.bottom].every(finite)) throw new EditError('Crop values must be numbers.');
    const cr: Crop = {
      left: clamp(c.left, 0, 0.9),
      top: clamp(c.top, 0, 0.9),
      right: clamp(c.right, 0, 0.9),
      bottom: clamp(c.bottom, 0, 0.9),
    };
    if (cr.left + cr.right > 0.9 || cr.top + cr.bottom > 0.9) throw new EditError('Crop leaves too little of the picture (keep at least 10%).');
    next.crop = cr;
  }
  if (patch.volume !== undefined) {
    if (!finite(patch.volume)) throw new EditError('Volume must be a number.');
    next.volume = clamp(patch.volume, 0, MAX_GAIN);
  }
  if (patch.muted !== undefined) next.muted = !!patch.muted;
  const dur = clipDuration(clip);
  if (patch.fadeInTicks !== undefined || patch.fadeOutTicks !== undefined) {
    const fi = patch.fadeInTicks ?? clip.fadeInTicks;
    const fo = patch.fadeOutTicks ?? clip.fadeOutTicks;
    if (!isTick(fi) || !isTick(fo)) throw new EditError('Fades must be whole frames.');
    if (fi + fo > dur) throw new EditError('Fade in and fade out together cannot be longer than the clip.');
    next.fadeInTicks = fi;
    next.fadeOutTicks = fo;
  }
  if (patch.videoFadeInTicks !== undefined || patch.videoFadeOutTicks !== undefined) {
    const fi = patch.videoFadeInTicks ?? clip.videoFadeInTicks;
    const fo = patch.videoFadeOutTicks ?? clip.videoFadeOutTicks;
    if (!isTick(fi) || !isTick(fo)) throw new EditError('Fades must be whole frames.');
    if (fi + fo > dur) throw new EditError('Fade in and fade out together cannot be longer than the clip.');
    next.videoFadeInTicks = fi;
    next.videoFadeOutTicks = fo;
  }
  return finalize(replaceClips(doc, [next]));
}

// ───────────────────────────── keyframes ─────────────────────────────

function checkKeyframeTime(clip: Clip, t: number): number {
  if (!Number.isInteger(t)) throw new EditError('Keyframes sit on whole frames.');
  if (t < 0 || t >= clipDuration(clip)) throw new EditError('Move the playhead over the clip to set a keyframe.');
  return t;
}

/** Add or replace a keyframe at clip frame `t` (value defaults to what the property shows there). */
export function setKeyframe(doc: ProjectDoc, clipId: string, prop: KeyframeProp, t: number, value?: number, ease?: KeyframeEase): ProjectDoc {
  const clip = getClip(doc, clipId);
  checkKeyframeTime(clip, t);
  const track = clip.keyframes[prop];
  const existing = track.find((k) => k.t === t);
  if (!existing && track.length >= MAX_KEYFRAMES) throw new EditError(`A property can have at most ${MAX_KEYFRAMES} keyframes.`);
  const v = value ?? propValueAt(clip, prop, t);
  if (!finite(v)) throw new EditError('Keyframe values must be numbers.');
  const key = { t, v: roundProp(prop, v), ease: ease ?? existing?.ease ?? 'linear' };
  return finalize(replaceClips(doc, [{ ...clip, keyframes: { ...clip.keyframes, [prop]: upsertKeyframe(track, key) } }]));
}

/** Remove the keyframe at `t`. Removing the last one leaves the property at that keyframe's value. */
export function removeKeyframe(doc: ProjectDoc, clipId: string, prop: KeyframeProp, t: number): ProjectDoc {
  const clip = getClip(doc, clipId);
  const track = clip.keyframes[prop];
  const gone = track.find((k) => k.t === t);
  if (!gone) return doc;
  const rest = track.filter((k) => k.t !== t);
  let next: Clip = { ...clip, keyframes: { ...clip.keyframes, [prop]: rest } };
  if (!rest.length) next = withStaticValue(next, prop, gone.v);
  return finalize(replaceClips(doc, [next]));
}

/** Keyframe button: add a keyframe at `t` with the current value, or remove the one already there. */
export function toggleKeyframe(doc: ProjectDoc, clipId: string, prop: KeyframeProp, t: number): ProjectDoc {
  const clip = getClip(doc, clipId);
  return clip.keyframes[prop].some((k) => k.t === t) ? removeKeyframe(doc, clipId, prop, t) : setKeyframe(doc, clipId, prop, t);
}

export function setKeyframeEase(doc: ProjectDoc, clipId: string, prop: KeyframeProp, t: number, ease: KeyframeEase): ProjectDoc {
  const clip = getClip(doc, clipId);
  if (ease !== 'linear' && ease !== 'smooth') throw new EditError('Unknown keyframe curve.');
  const track = clip.keyframes[prop];
  if (!track.some((k) => k.t === t)) throw new EditError('There is no keyframe here.');
  return finalize(replaceClips(doc, [{ ...clip, keyframes: { ...clip.keyframes, [prop]: track.map((k) => (k.t === t ? { ...k, ease } : k)) } }]));
}

/** Stop animating a property; it keeps the value it shows at clip frame `at` (default: the first keyframe). */
export function clearKeyframes(doc: ProjectDoc, clipId: string, prop: KeyframeProp, at?: number): ProjectDoc {
  const clip = getClip(doc, clipId);
  const track = clip.keyframes[prop];
  if (!track.length) return doc;
  const v = at !== undefined ? keyframeValue(track, at) : track[0].v;
  return finalize(replaceClips(doc, [withStaticValue({ ...clip, keyframes: { ...clip.keyframes, [prop]: [] } }, prop, v)]));
}

function withStaticValue(clip: Clip, prop: KeyframeProp, v: number): Clip {
  switch (prop) {
    case 'opacity':
      return { ...clip, opacity: clamp(v, 0, 1) };
    case 'volume':
      return { ...clip, volume: clamp(v, 0, MAX_GAIN) };
    case 'rotation':
      return { ...clip, transform: { ...clip.transform, rotation: Math.round(normalizeDegrees(v) * 100) / 100 } };
    case 'scale':
      return { ...clip, transform: { ...clip.transform, scale: clamp(v, 0.05, 10) } };
    default:
      return { ...clip, transform: { ...clip.transform, [prop]: clamp(v, -1, 2) } };
  }
}

/** Keyframe times of a clip (any property), sorted and unique — for markers and prev/next navigation. */
export function keyframeTimes(clip: Clip, props: readonly KeyframeProp[] = ['x', 'y', 'scale', 'rotation', 'opacity', 'volume']): number[] {
  const set = new Set<number>();
  for (const p of props) for (const k of clip.keyframes[p]) if (k.t >= 0 && k.t < clipDuration(clip)) set.add(k.t);
  return [...set].sort((a, b) => a - b);
}

// ───────────────────────────── looks ─────────────────────────────

const isVisualClip = (doc: ProjectDoc, c: Clip) => !c.audioOnly && getAsset(doc, c.assetId).kind !== 'audio';

/** Copy a clip's colour adjustments and LUT to every other picture clip on its track. */
export function applyLookToTrack(doc: ProjectDoc, clipId: string): { doc: ProjectDoc; count: number } {
  const clip = getClip(doc, clipId);
  const others = trackClips(doc, clip.trackId).filter((c) => c.id !== clipId && isVisualClip(doc, c));
  if (!others.length) throw new EditError('There are no other picture clips on this track.');
  const updated = others.map((c) => ({ ...c, color: { ...clip.color }, lut: clip.lut ? { ...clip.lut } : null, filter: clip.filter ? { ...clip.filter } : null }));
  return { doc: finalize(replaceClips(doc, updated)), count: updated.length };
}

/** Give every picture clip on the track the same canvas fill (CapCut's "Apply to all"). */
export function applyBackgroundToTrack(doc: ProjectDoc, clipId: string): { doc: ProjectDoc; count: number } {
  const clip = getClip(doc, clipId);
  const others = trackClips(doc, clip.trackId).filter((c) => c.id !== clipId && isVisualClip(doc, c));
  if (!others.length) throw new EditError('There are no other picture clips on this track.');
  return { doc: finalize(replaceClips(doc, others.map((c) => ({ ...c, canvas: { ...clip.canvas } })))), count: others.length };
}

// ───────────────────────────── adjustment layers ─────────────────────────────

export const MAX_ADJUSTMENTS = 200;

/** Add an adjustment layer at `startTicks` (3 s long), optionally carrying a filter. */
export function addAdjustment(
  doc: ProjectDoc,
  startTicks: Ticks,
  opts: { filter?: ClipFilter | null; color?: Partial<ColorAdjust>; lut?: ClipLut | null; name?: string; lengthTicks?: Ticks } = {},
): { doc: ProjectDoc; id: string } {
  if (doc.adjustments.length >= MAX_ADJUSTMENTS) throw new EditError(`A project can have at most ${MAX_ADJUSTMENTS} adjustment layers.`);
  const start = Math.max(0, Math.round(startTicks));
  const filter = cleanFilter(opts.filter ?? null);
  const lut = cleanLut(opts.lut ?? null);
  const item: AdjustmentItem = {
    id: newId('adj'),
    name: (String(opts.name ?? '').trim() || (filter ? filterById(filter.id)!.name : lut ? lut.name : 'Adjustment')).slice(0, 60),
    startTicks: start,
    endTicks: start + Math.max(1, Math.round(opts.lengthTicks ?? DEFAULT_TEXT_SEC * doc.project.fps)),
    filter,
    color: opts.color ? cleanAdjust(NEUTRAL_ADJUST, opts.color) : { ...NEUTRAL_ADJUST },
    lut,
  };
  return { doc: finalize({ ...doc, adjustments: [...doc.adjustments, item] }), id: item.id };
}

export interface AdjustmentPatch {
  name?: string;
  startTicks?: Ticks;
  endTicks?: Ticks;
  filter?: ClipFilter | null;
  filterIntensity?: number;
  color?: Partial<ColorAdjust>;
  lut?: ClipLut | null;
  lutIntensity?: number;
}

export function updateAdjustment(doc: ProjectDoc, id: string, patch: AdjustmentPatch): ProjectDoc {
  const a = doc.adjustments.find((x) => x.id === id);
  if (!a) throw new EditError('That adjustment layer no longer exists.');
  const n: AdjustmentItem = { ...a };
  if (patch.name !== undefined) n.name = String(patch.name).trim().slice(0, 60) || 'Adjustment';
  if (patch.startTicks !== undefined) n.startTicks = patch.startTicks;
  if (patch.endTicks !== undefined) n.endTicks = patch.endTicks;
  validateTiming(n.startTicks, n.endTicks);
  if (patch.filter !== undefined) n.filter = cleanFilter(patch.filter);
  if (patch.filterIntensity !== undefined && n.filter) n.filter = cleanFilter({ ...n.filter, intensity: patch.filterIntensity });
  if (patch.color) n.color = cleanAdjust(a.color, patch.color);
  if (patch.lut !== undefined) n.lut = cleanLut(patch.lut);
  if (patch.lutIntensity !== undefined && n.lut) n.lut = cleanLut({ ...n.lut, intensity: patch.lutIntensity });
  return finalize({ ...doc, adjustments: doc.adjustments.map((x) => (x.id === id ? n : x)) });
}

export function deleteAdjustments(doc: ProjectDoc, ids: readonly string[]): ProjectDoc {
  const set = new Set(ids);
  if (!doc.adjustments.some((a) => set.has(a.id))) return doc;
  return finalize({ ...doc, adjustments: doc.adjustments.filter((a) => !set.has(a.id)) });
}

// ───────────────────────────── animations ─────────────────────────────

/**
 * Set or clear (null) a clip's In, Out or Combo animation. A combo replaces In and Out, and an In or
 * Out replaces a combo (CapCut's rule). Lengths stay within the clip, and In + Out never overlap:
 * the other one shortens (or goes when no room is left). Without a length, a changed preset keeps
 * the current length; a new one gets half a second (combos: their own default).
 */
export function setClipAnimation(doc: ProjectDoc, clipId: string, slot: AnimSlot, anim: { kind: string; durationTicks?: Ticks } | null): ProjectDoc {
  const clip = getClip(doc, clipId);
  if (clipTrackKind(doc, clip) !== 'video' || clip.audioOnly) throw new EditError('Animations work on video and image clips.');
  const dur = clipDuration(clip);
  const next: ClipAnimations = { ...clip.anim };
  if (!anim) {
    if (!clip.anim[slot]) return doc;
    next[slot] = null;
  } else {
    const preset = animPreset(anim.kind);
    if (!preset || preset.slot !== slot) throw new EditError('Unknown animation.');
    const fps = doc.project.fps;
    const fallback = slot === 'combo' ? (preset.defaultSec === 'clip' ? dur : Math.round((preset.defaultSec ?? 2) * fps)) : Math.round(DEFAULT_ANIM_SEC * fps);
    const d = anim.durationTicks ?? clip.anim[slot]?.durationTicks ?? fallback;
    if (!isTick(d) || d < 1) throw new EditError('An animation must be at least one frame long.');
    next[slot] = { kind: anim.kind, durationTicks: Math.min(d, dur) };
    if (slot === 'combo') {
      next.in = null;
      next.out = null;
    } else {
      next.combo = null;
      const other = slot === 'in' ? 'out' : 'in';
      const o = next[other];
      const room = dur - next[slot]!.durationTicks;
      if (o && o.durationTicks > room) next[other] = room >= 1 ? { ...o, durationTicks: room } : null;
    }
  }
  return finalize(replaceClips(doc, [{ ...clip, anim: next }]), [clip.trackId]);
}

// ───────────────────────────── speed, reverse, freeze ─────────────────────────────

/**
 * Change playback speed. The source range stays put, so the clip gets shorter or longer on the
 * timeline; everything after it on the same track moves by the difference (nothing overlaps, no gap opens).
 */
export function setSpeed(doc: ProjectDoc, clipId: string, speed: number): ProjectDoc {
  const clip = getClip(doc, clipId);
  if (clip.freezeTicks !== null) throw new EditError('A freeze frame has no speed. Change its length instead.');
  if (getAsset(doc, clip.assetId).kind === 'image') throw new EditError('Still images have no speed. Change their length instead.');
  if (!finite(speed)) throw new EditError('Speed must be a number.');
  const s = Math.round(clamp(speed, MIN_SPEED, MAX_SPEED) * 100) / 100;
  if (s === clip.speed) return doc;
  // Never reach past the original source range: round the new length down.
  const len = Math.max(1, Math.floor((clip.outTicks - clip.inTicks) / s + 1e-6));
  // Keyframes follow the content: at twice the speed they come twice as soon.
  const updated = clampFades(withLength({ ...clip, speed: s, keyframes: scaleKeyframes(clip.keyframes, clip.speed / s) }, len, clip.reversed ? 'out' : 'in'));
  const delta = clipDuration(updated) - clipDuration(clip);
  let working = replaceClips(doc, [updated]);
  const list = trackClips(working, clip.trackId);
  const next = list[list.findIndex((c) => c.id === clipId) + 1];
  if (next && delta !== 0) working = shiftFrom(working, next, delta);
  try {
    return finalize(working, [clip.trackId]);
  } catch (e) {
    if (e instanceof EditError) throw new EditError(`That speed would make the clip too short for its transitions. ${e.message}`);
    throw e;
  }
}

/** Play the clip's source range backwards (or forwards again). Length and position are unchanged. */
export function setReversed(doc: ProjectDoc, clipId: string, reversed: boolean): ProjectDoc {
  const clip = getClip(doc, clipId);
  if (clip.freezeTicks !== null) throw new EditError('A freeze frame has nothing to reverse.');
  if (getAsset(doc, clip.assetId).kind === 'image') throw new EditError('Still images cannot be reversed.');
  if (clip.reversed === reversed) return doc;
  return finalize(replaceClips(doc, [{ ...clip, reversed }]));
}

/**
 * Hold the frame under the playhead for `holdTicks`: the clip is split there, a freeze frame is
 * inserted, and the rest of the clip (and everything after it on the track) moves later.
 */
export function freezeFrame(doc: ProjectDoc, clipId: string, at: Ticks, holdTicks: Ticks): { doc: ProjectDoc; freezeId: string } {
  const clip = getClip(doc, clipId);
  const asset = getAsset(doc, clip.assetId);
  if (asset.kind !== 'video' || clip.audioOnly) throw new EditError('Freeze frames work on video clips.');
  if (clip.freezeTicks !== null) throw new EditError('This is already a freeze frame.');
  if (!(at >= clip.startTicks && at < clipEnd(clip))) throw new EditError('Move the playhead over the clip to freeze that frame.');
  if (!isTick(holdTicks) || holdTicks < 1) throw new EditError('A freeze frame must be at least one frame long.');
  if (holdTicks > MAX_FREEZE_SEC * doc.project.fps) throw new EditError(`A freeze frame can be at most ${MAX_FREEZE_SEC} seconds.`);
  const offset = at - clip.startTicks;
  if (offset === 0 && clip.transitionIn) throw new EditError('Cannot freeze inside a transition.');
  const frame = clamp(Math.floor(sourceAt(clip, offset) + 1e-6), 0, Math.max(0, asset.durationTicks - 1));
  let working = doc;
  let afterId = clipId;
  if (offset > 0) {
    const r = splitClip(working, clipId, at);
    working = r.doc;
    afterId = r.rightId;
  }
  working = shiftFrom(working, getClip(working, afterId), holdTicks);
  // The freeze holds the picture as it looks at that frame: animated values are frozen too.
  const v = (p: KeyframeProp) => propValueAt(clip, p, offset);
  const freeze: Clip = makeClip(
    { id: newId('clip'), trackId: clip.trackId, assetId: clip.assetId, startTicks: at, inTicks: frame, outTicks: frame + 1 },
    {
      freezeTicks: holdTicks,
      transform: { ...clip.transform, x: v('x'), y: v('y'), scale: v('scale'), rotation: Math.round(normalizeDegrees(v('rotation')) * 100) / 100 },
      crop: { ...clip.crop },
      opacity: v('opacity'),
      filter: clip.filter ? { ...clip.filter } : null,
      color: { ...clip.color },
      lut: clip.lut ? { ...clip.lut } : null,
      chromaKey: clip.chromaKey ? { ...clip.chromaKey } : null,
      mask: clip.mask ? { ...clip.mask } : null,
      canvas: { ...clip.canvas },
    },
  );
  return { doc: finalize({ ...working, clips: [...working.clips, freeze] }, [clip.trackId]), freezeId: freeze.id };
}

// ───────────────────────────── detached audio ─────────────────────────────

/**
 * Move a video clip's sound onto its own clip on an audio track (the first one with room at that
 * time, or a new one). The video clip then plays silent until the sound is re-attached.
 */
export function detachAudio(doc: ProjectDoc, clipId: string): { doc: ProjectDoc; audioClipId: string } {
  const clip = getClip(doc, clipId);
  const asset = getAsset(doc, clip.assetId);
  if (clipTrackKind(doc, clip) === 'audio') throw new EditError('This is already an audio clip.');
  if (asset.kind !== 'video' || !asset.hasAudio) throw new EditError('This clip has no sound to detach.');
  if (clip.freezeTicks !== null) throw new EditError('A freeze frame has no sound.');
  if (clip.audioDetached) throw new EditError('The sound is already detached.');
  const start = clip.startTicks;
  const end = clipEnd(clip);
  let working = doc;
  let track = doc.tracks
    .filter((t) => t.kind === 'audio')
    .sort((a, b) => a.order - b.order)
    .find((t) => isFree(doc, t.id, start, end));
  if (!track) {
    const r = addTrack(working, 'audio');
    working = r.doc;
    track = getTrack(working, r.trackId);
  }
  // Keep the sound of any transition the video clip had: carry it over as audio fades.
  const list = trackClips(doc, clip.trackId);
  const next = list[list.findIndex((c) => c.id === clipId) + 1];
  const dur = clipDuration(clip);
  const [fadeIn, fadeOut] = clampPair(
    Math.max(clip.fadeInTicks, clip.transitionIn?.durationTicks ?? 0),
    Math.max(clip.fadeOutTicks, next?.transitionIn?.durationTicks ?? 0),
    dur,
  );
  const audio: Clip = makeClip(
    { id: newId('clip'), trackId: track.id, assetId: asset.id, startTicks: start, inTicks: clip.inTicks, outTicks: clip.outTicks },
    {
      speed: clip.speed,
      keepPitch: clip.keepPitch,
      reversed: clip.reversed,
      volume: clip.volume,
      muted: clip.muted,
      fadeInTicks: fadeIn,
      fadeOutTicks: fadeOut,
      denoise: clip.denoise,
      audioOnly: true,
      detachedFrom: clip.id,
      keyframes: { ...emptyKeyframes(), volume: clip.keyframes.volume.map((k) => ({ ...k })) },
    },
  );
  const video: Clip = { ...getClip(working, clipId), audioDetached: true };
  working = replaceClips({ ...working, clips: [...working.clips, audio] }, [video]);
  return { doc: finalize(working, [track.id]), audioClipId: audio.id };
}

/**
 * Give a video clip its own sound back and remove the audio detached from it. Works from either the
 * video clip or the detached audio clip; the detached clip's volume, fades and noise reduction carry over.
 */
export function reattachAudio(doc: ProjectDoc, clipId: string): ProjectDoc {
  const clip = getClip(doc, clipId);
  const videoId = clip.audioOnly ? clip.detachedFrom : clip.id;
  const video = videoId ? doc.clips.find((c) => c.id === videoId) : undefined;
  if (!video) throw new EditError('The video clip this sound came from has been deleted.');
  if (!video.audioDetached) throw new EditError('This clip’s sound is not detached.');
  const detached = doc.clips.filter((c) => c.audioOnly && c.detachedFrom === video.id);
  const src = detached.length === 1 ? detached[0] : null;
  const restored = clampFades({
    ...video,
    audioDetached: false,
    ...(src
      ? {
          volume: src.volume,
          muted: src.muted,
          denoise: src.denoise,
          fadeInTicks: src.fadeInTicks,
          fadeOutTicks: src.fadeOutTicks,
          keyframes: { ...video.keyframes, volume: shiftKeyframes({ ...emptyKeyframes(), volume: src.keyframes.volume }, src.startTicks - video.startTicks).volume },
        }
      : {}),
  });
  const removed = new Set(detached.map((c) => c.id));
  const clips = doc.clips.filter((c) => !removed.has(c.id)).map((c) => (c.id === video.id ? restored : c));
  return finalize({ ...doc, clips }, detached.map((c) => c.trackId));
}

// ───────────────────────────── copy & paste ─────────────────────────────

/** What a copy puts on the clipboard: clips and text with the media they need. */
export interface ClipboardPayload {
  fps: number;
  clips: Clip[];
  assets: Asset[];
  texts: TextOverlay[];
}

export function copyItems(doc: ProjectDoc, clipIds: readonly string[], textIds: readonly string[] = []): ClipboardPayload {
  const clips = doc.clips.filter((c) => clipIds.includes(c.id)).map((c) => ({ ...c }));
  const texts = doc.textOverlays.filter((t) => textIds.includes(t.id)).map((t) => ({ ...t }));
  const used = new Set(clips.map((c) => c.assetId));
  return { fps: doc.project.fps, clips, assets: doc.assets.filter((a) => used.has(a.id)), texts };
}

/**
 * Paste clipboard items so the earliest one starts at `at`, keeping their relative timing. Each clip
 * goes on its original track when that has room, else the first track of the right kind with room,
 * else a new track. Pasted clips don't bring transitions; media missing from the project is added.
 */
export function pasteItems(doc: ProjectDoc, payload: ClipboardPayload, at: Ticks): { doc: ProjectDoc; clipIds: string[]; textIds: string[] } {
  if (!payload.clips.length && !payload.texts.length) throw new EditError('There is nothing to paste.');
  if (payload.fps !== doc.project.fps) throw new EditError('Clips can only be pasted into a project with the same frame rate.');
  let working = doc;
  const assetIds = new Map<string, string>();
  for (const a of payload.assets) {
    const path = a.localPath.toLowerCase();
    const existing = working.assets.find((x) => x.localPath.toLowerCase() === path);
    if (existing) {
      assetIds.set(a.id, existing.id);
      continue;
    }
    const fresh: Asset = { ...a, id: working.assets.some((x) => x.id === a.id) ? newId('asset') : a.id };
    working = { ...working, assets: [...working.assets, fresh] };
    assetIds.set(a.id, fresh.id);
  }
  const base = Math.min(...payload.clips.map((c) => c.startTicks), ...payload.texts.map((t) => t.startTicks));
  const offset = Math.max(0, Math.round(at)) - base;
  const newIds = new Map(payload.clips.map((c) => [c.id, newId('clip')]));
  const touched = new Set<string>();
  const clipIds: string[] = [];
  for (const c of [...payload.clips].sort((a, b) => a.startTicks - b.startTicks)) {
    const assetId = assetIds.get(c.assetId);
    if (!assetId) continue;
    const start = c.startTicks + offset;
    const end = start + clipDuration(c);
    const kind = c.audioOnly ? 'audio' : trackKindFor(getAsset(working, assetId).kind);
    const sameKind = working.tracks.filter((t) => t.kind === kind).sort((a, b) => a.order - b.order);
    const original = sameKind.find((t) => t.id === c.trackId);
    let track = [...(original ? [original] : []), ...sameKind].find((t) => isFree(working, t.id, start, end));
    if (!track) {
      const r = addTrack(working, kind);
      working = r.doc;
      track = getTrack(working, r.trackId);
    }
    const id = newIds.get(c.id)!;
    const detachedFrom = c.detachedFrom && newIds.has(c.detachedFrom) ? newIds.get(c.detachedFrom)! : null;
    // A video copied without its detached sound gets its sound back.
    const audioDetached = c.audioDetached && payload.clips.some((x) => x.audioOnly && x.detachedFrom === c.id);
    working = { ...working, clips: [...working.clips, { ...c, id, trackId: track.id, assetId, startTicks: start, transitionIn: null, detachedFrom, audioDetached }] };
    touched.add(track.id);
    clipIds.push(id);
  }
  const textIds: string[] = [];
  for (const t of payload.texts) {
    const id = newId('txt');
    working = { ...working, textOverlays: [...working.textOverlays, { ...t, id, startTicks: t.startTicks + offset, endTicks: t.endTicks + offset }] };
    textIds.push(id);
  }
  return { doc: finalize(working, touched), clipIds, textIds };
}

/** Scale so the cropped source covers the whole canvas ("fill") or fits inside it ("fit"). */
export function fitClip(doc: ProjectDoc, clipId: string, mode: 'fit' | 'fill', at?: number): ProjectDoc {
  const clip = getClip(doc, clipId);
  const asset = getAsset(doc, clip.assetId);
  const cw = asset.width * (1 - clip.crop.left - clip.crop.right);
  const ch = asset.height * (1 - clip.crop.top - clip.crop.bottom) * clip.transform.stretch;
  const { width: W, height: H } = doc.project;
  let scale = 1;
  if (cw > 0 && ch > 0) {
    // Scale 1 fits the unstretched picture; account for the stretch so the result fits / fills exactly.
    const base = Math.min(W / cw, H / (ch / clip.transform.stretch));
    const target = mode === 'fill' ? Math.max(W / cw, H / ch) : Math.min(W / cw, H / ch);
    scale = target / base;
  }
  return updateClip(doc, clipId, { transform: { x: 0.5, y: 0.5, scale } }, at);
}

// ───────────────────────────── tracks ─────────────────────────────

export function setTrackMuted(doc: ProjectDoc, trackId: string, muted: boolean): ProjectDoc {
  const t = getTrack(doc, trackId);
  if (t.muted === muted) return doc;
  return { ...doc, tracks: doc.tracks.map((x) => (x.id === trackId ? { ...x, muted } : x)) };
}

export function addTrack(doc: ProjectDoc, kind: TrackKind): { doc: ProjectDoc; trackId: string } {
  const same = doc.tracks.filter((t) => t.kind === kind);
  if (same.length >= 6) throw new EditError(`A project can have at most 6 ${kind} tracks.`);
  const order = same.reduce((m, t) => Math.max(m, t.order), -1) + 1;
  const name = kind === 'video' ? `Video ${same.length + 1}` : `Audio ${same.length + 1}`;
  const t = makeTrack(doc.project.id, kind, order, name);
  return { doc: { ...doc, tracks: [...doc.tracks, t] }, trackId: t.id };
}

export function removeTrack(doc: ProjectDoc, trackId: string): ProjectDoc {
  const t = getTrack(doc, trackId);
  if (doc.clips.some((c) => c.trackId === trackId)) throw new EditError('Remove the clips on this track first.');
  if (doc.tracks.filter((x) => x.kind === t.kind).length <= 1) throw new EditError(`A project needs at least one ${t.kind} track.`);
  return { ...doc, tracks: doc.tracks.filter((x) => x.id !== trackId) };
}

// ───────────────────────────── assets ─────────────────────────────

/** Add imported assets. Files already in the project (same path) are skipped; returns ids in input order. */
export function addAssets(doc: ProjectDoc, assets: Asset[]): { doc: ProjectDoc; ids: string[] } {
  const ids: string[] = [];
  const added: Asset[] = [];
  for (const a of assets) {
    const existing = [...doc.assets, ...added].find((x) => x.localPath.toLowerCase() === a.localPath.toLowerCase());
    if (existing) {
      ids.push(existing.id);
      continue;
    }
    added.push(a);
    ids.push(a.id);
  }
  if (!added.length) return { doc, ids };
  return { doc: { ...doc, assets: [...doc.assets, ...added] }, ids };
}

export function assetUsage(doc: ProjectDoc, assetId: string): number {
  return doc.clips.filter((c) => c.assetId === assetId).length;
}

/** Remove an asset and every clip that uses it. */
export function removeAsset(doc: ProjectDoc, assetId: string): ProjectDoc {
  getAsset(doc, assetId);
  const clipIds = doc.clips.filter((c) => c.assetId === assetId).map((c) => c.id);
  const without = deleteClips(doc, clipIds);
  return finalize({ ...without, assets: without.assets.filter((a) => a.id !== assetId) });
}

/** Point an asset at a new file. The new media must be long enough for every clip that uses it. */
export function relinkAsset(doc: ProjectDoc, assetId: string, info: Omit<Asset, 'id' | 'name'> & { name?: string }): ProjectDoc {
  const asset = getAsset(doc, assetId);
  if (trackKindFor(info.kind) !== trackKindFor(asset.kind)) {
    throw new EditError(`The replacement must be ${asset.kind === 'audio' ? 'an audio' : 'a video or image'} file.`);
  }
  const fps = doc.project.fps;
  const needed = doc.clips.filter((c) => c.assetId === assetId).reduce((m, c) => Math.max(m, c.outTicks), 0);
  if (info.kind !== 'image' && info.durationTicks < needed) {
    throw new EditError(`The replacement is too short: the clips need at least ${(needed / fps).toFixed(2)}s of media.`);
  }
  const updated: Asset = { ...asset, ...info, id: asset.id, name: info.name ?? asset.name };
  return finalize({ ...doc, assets: doc.assets.map((a) => (a.id === assetId ? updated : a)) });
}

/** Patch runtime-derived asset fields (proxy/thumbnail paths). Not an edit; callers apply it to all history states. */
export function patchAsset(doc: ProjectDoc, assetId: string, patch: Partial<Pick<Asset, 'proxyPath' | 'thumbPath' | 'stripPath' | 'wavePath'>>): ProjectDoc {
  if (!doc.assets.some((a) => a.id === assetId)) return doc;
  return { ...doc, assets: doc.assets.map((a) => (a.id === assetId ? { ...a, ...patch } : a)) };
}

// ───────────────────────────── text overlays ─────────────────────────────

export function addText(doc: ProjectDoc, startTicks: Ticks, text = 'Your text here'): { doc: ProjectDoc; id: string } {
  const fps = doc.project.fps;
  const t: TextOverlay = {
    id: newId('txt'),
    text,
    startTicks: Math.max(0, Math.round(startTicks)),
    endTicks: Math.max(0, Math.round(startTicks)) + DEFAULT_TEXT_SEC * fps,
    x: 0.5,
    y: 0.22,
    style: defaultTextStyle(Math.round(Math.min(doc.project.width, doc.project.height) * 0.075)),
    anim: NO_TEXT_ANIMATIONS(),
  };
  return { doc: finalize({ ...doc, textOverlays: [...doc.textOverlays, t] }), id: t.id };
}

/** Text changes; `style` merges into the current style. */
export type TextPatch = Partial<Omit<TextOverlay, 'id' | 'style' | 'anim'>> & { style?: Partial<TextStyle> };

/** A checked, clamped style; throws `EditError` when it can't be used. */
export function checkedStyle(s: TextStyle): TextStyle {
  const problem = textStyleProblem(s);
  if (problem) throw new EditError(problem);
  return clampTextStyle(s);
}

export function validateTiming(start: unknown, end: unknown): void {
  if (!isTick(start) || !isTick(end)) throw new EditError('Times must be whole frames.');
  if (end <= start) throw new EditError('The end time must come after the start time.');
}

export function updateText(doc: ProjectDoc, id: string, patch: TextPatch): ProjectDoc {
  const t = doc.textOverlays.find((x) => x.id === id);
  if (!t) throw new EditError('That text no longer exists.');
  const { style, ...rest } = patch;
  const n: TextOverlay = { ...t, ...rest, style: style ? checkedStyle({ ...t.style, ...style }) : t.style };
  if (typeof n.text !== 'string' || !n.text.trim()) throw new EditError('Text cannot be empty.');
  if (n.text.length > MAX_TEXT_LENGTH) throw new EditError(`Text can be at most ${MAX_TEXT_LENGTH} characters.`);
  validateTiming(n.startTicks, n.endTicks);
  if (!finite(n.x) || !finite(n.y)) throw new EditError('Position must be numbers.');
  n.x = clamp(n.x, -0.5, 1.5);
  n.y = clamp(n.y, -0.5, 1.5);
  n.anim = fitTextAnims(n.anim, n.endTicks - n.startTicks);
  return finalize({ ...doc, textOverlays: doc.textOverlays.map((x) => (x.id === id ? n : x)) });
}

export function deleteText(doc: ProjectDoc, id: string): ProjectDoc {
  return finalize({ ...doc, textOverlays: doc.textOverlays.filter((x) => x.id !== id) });
}

// ───────────────────────────── captions ─────────────────────────────

export const MAX_CAPTIONS = 5000;

export type NewCue = Omit<CaptionCue, 'id' | 'words' | 'style'> & Partial<Pick<CaptionCue, 'words' | 'style'>>;

export function importCaptions(doc: ProjectDoc, cues: NewCue[], mode: 'replace' | 'append'): ProjectDoc {
  // Fields in the project file's order, so a saved and reopened project reads back identically.
  const fresh: CaptionCue[] = cues.map((c) => ({ id: newId('cue'), startTicks: c.startTicks, endTicks: c.endTicks, text: c.text, words: c.words ?? null, style: c.style ?? null }));
  for (const c of fresh) validateTiming(c.startTicks, c.endTicks);
  const all = mode === 'replace' ? fresh : [...doc.captions, ...fresh];
  if (all.length > MAX_CAPTIONS) throw new EditError(`A project can have at most ${MAX_CAPTIONS} captions.`);
  all.sort((a, b) => a.startTicks - b.startTicks);
  return finalize({ ...doc, captions: all });
}

export function addCue(doc: ProjectDoc, startTicks: Ticks): { doc: ProjectDoc; id: string } {
  const cue: CaptionCue = { id: newId('cue'), startTicks, endTicks: startTicks + 2 * doc.project.fps, text: 'New caption', words: null, style: null };
  const captions = [...doc.captions, cue].sort((a, b) => a.startTicks - b.startTicks);
  if (captions.length > MAX_CAPTIONS) throw new EditError(`A project can have at most ${MAX_CAPTIONS} captions.`);
  return { doc: finalize({ ...doc, captions }), id: cue.id };
}

export function updateCue(doc: ProjectDoc, id: string, patch: Partial<Omit<CaptionCue, 'id'>>): ProjectDoc {
  const c = doc.captions.find((x) => x.id === id);
  if (!c) throw new EditError('That caption no longer exists.');
  const n = { ...c, ...patch };
  validateTiming(n.startTicks, n.endTicks);
  if (typeof n.text !== 'string' || !n.text.trim()) throw new EditError('Caption text cannot be empty.');
  if (n.text.length > MAX_TEXT_LENGTH) throw new EditError(`Captions can be at most ${MAX_TEXT_LENGTH} characters.`);
  // Word timings follow the caption: trimming its start shifts them, new wording re-times them.
  if (n.words && !('words' in patch)) {
    const shift = n.startTicks - c.startTicks;
    const dur = n.endTicks - n.startTicks;
    const moved = shift === n.endTicks - c.endTicks ? n.words : n.words.map((w) => ({ ...w, start: w.start - shift, end: w.end - shift }));
    const clamped = moved.map((w) => {
      const start = clamp(w.start, 0, dur - 1);
      return { ...w, start, end: clamp(w.end, start + 1, dur) };
    });
    n.words = n.text !== c.text ? retimeWords(clamped, n.text, dur) : clamped;
  }
  const captions = doc.captions.map((x) => (x.id === id ? n : x)).sort((a, b) => a.startTicks - b.startTicks);
  return finalize({ ...doc, captions });
}

export function deleteCues(doc: ProjectDoc, ids: readonly string[]): ProjectDoc {
  const set = new Set(ids);
  return finalize({ ...doc, captions: doc.captions.filter((x) => !set.has(x.id)) });
}

/** Caption style changes; `style` merges into the shared look. */
export type CaptionStylePatch = Partial<Omit<CaptionStyle, 'style' | 'anim'>> & { style?: Partial<TextStyle> };

/**
 * Change the look all captions share. Style fields changed here also replace those fields in
 * every caption's own changes (CapCut's "apply to all captions").
 */
export function setCaptionStyle(doc: ProjectDoc, patch: CaptionStylePatch): ProjectDoc {
  const { style, ...rest } = patch;
  const s: CaptionStyle = { ...doc.captionStyle, ...rest, style: style ? checkedStyle({ ...doc.captionStyle.style, ...style }) : doc.captionStyle.style };
  if (!finite(s.bottomMargin)) throw new EditError('Caption style values must be numbers.');
  s.bottomMargin = clamp(s.bottomMargin, 0, 0.9);
  if (s.highlight && (!HEX.test(s.highlight.color) || !['color', 'box'].includes(s.highlight.mode))) throw new EditError('Highlight needs a #RRGGBB colour.');
  let captions = doc.captions;
  if (style) {
    const keys = Object.keys(style) as Array<keyof TextStyle>;
    captions = captions.map((c) => {
      if (!c.style || !keys.some((k) => k in c.style!)) return c;
      const own = { ...c.style };
      for (const k of keys) delete own[k];
      return { ...c, style: Object.keys(own).length ? own : null };
    });
  }
  return finalize({ ...doc, captionStyle: s, captions });
}

/** Change one caption's own look (on top of the shared caption style); `null` clears it. */
export function setCueStyle(doc: ProjectDoc, id: string, patch: Partial<TextStyle> | null): ProjectDoc {
  const c = doc.captions.find((x) => x.id === id);
  if (!c) throw new EditError('That caption no longer exists.');
  let own: Partial<TextStyle> | null = null;
  if (patch) {
    const merged = checkedStyle({ ...doc.captionStyle.style, ...c.style, ...patch });
    const keys = new Set([...Object.keys(c.style ?? {}), ...Object.keys(patch)]) as Set<keyof TextStyle>;
    own = Object.fromEntries([...keys].map((k) => [k, merged[k]])) as Partial<TextStyle>;
  }
  return finalize({ ...doc, captions: doc.captions.map((x) => (x.id === id ? { ...x, style: own } : x)) });
}

// ───────────────────────────── text animations ─────────────────────────────

/** In/Out shortened (in proportion) so they fit together in `dur` frames. */
function fitTextAnims(a: TextAnimations, dur: Ticks): TextAnimations {
  const inLen = a.in?.durationTicks ?? 0;
  const outLen = a.out?.durationTicks ?? 0;
  if (inLen + outLen <= dur) return a;
  const k = dur / (inLen + outLen);
  return {
    ...a,
    in: a.in ? { ...a.in, durationTicks: Math.max(1, Math.floor(inLen * k)) } : null,
    out: a.out ? { ...a.out, durationTicks: Math.max(1, Math.floor(outLen * k)) } : null,
  };
}

/**
 * Set or clear an In / Out / Loop animation (`durationTicks` defaults to the preset's length; a
 * new preset keeps the current length). For text, `target` is its id; for captions it is
 * 'captions' (one set of animations for every caption, like CapCut's).
 */
export function setTextAnimation(doc: ProjectDoc, target: string, slot: TextAnimSlot, a: { kind: string; durationTicks?: Ticks } | null): ProjectDoc {
  const cur = target === 'captions' ? doc.captionStyle.anim : doc.textOverlays.find((t) => t.id === target)?.anim;
  if (!cur) throw new EditError('That text no longer exists.');
  let next: TextAnimations;
  if (a === null) next = { ...cur, [slot]: null };
  else {
    const p = textAnimPreset(a.kind);
    if (!p || p.slot !== slot) throw new EditError('Unknown text animation.');
    const fps = doc.project.fps;
    const len = a.durationTicks ?? cur[slot]?.durationTicks ?? Math.round(p.defaultSec * fps);
    if (!isTick(len) || len < 1) throw new EditError('Animation length must be whole frames.');
    next = { ...cur, [slot]: { kind: p.id, durationTicks: Math.min(len, 60 * fps) } };
  }
  if (target === 'captions') return finalize({ ...doc, captionStyle: { ...doc.captionStyle, anim: next } });
  const t = doc.textOverlays.find((x) => x.id === target)!;
  return finalize({ ...doc, textOverlays: doc.textOverlays.map((x) => (x.id === target ? { ...x, anim: fitTextAnims(next, t.endTicks - t.startTicks) } : x)) });
}

// ─────────────── generic move/trim for text overlays and captions ───────────────

export type TimedKind = 'text' | 'caption' | 'adjust';

function timedList(doc: ProjectDoc, kind: TimedKind): Array<TextOverlay | CaptionCue | AdjustmentItem> {
  return kind === 'text' ? doc.textOverlays : kind === 'caption' ? doc.captions : doc.adjustments;
}

function setTimed(doc: ProjectDoc, kind: TimedKind, id: string, startTicks: Ticks, endTicks: Ticks): ProjectDoc {
  if (kind === 'text') return updateText(doc, id, { startTicks, endTicks });
  if (kind === 'caption') return updateCue(doc, id, { startTicks, endTicks });
  return updateAdjustment(doc, id, { startTicks, endTicks });
}

export function moveTimed(doc: ProjectDoc, kind: TimedKind, id: string, newStart: Ticks): ProjectDoc {
  const item = timedList(doc, kind).find((x) => x.id === id);
  if (!item) throw new EditError('That item no longer exists.');
  const start = Math.max(0, Math.round(newStart));
  if (start === item.startTicks) return doc;
  const len = item.endTicks - item.startTicks;
  return setTimed(doc, kind, id, start, start + len);
}

export function trimTimed(doc: ProjectDoc, kind: TimedKind, id: string, edge: 'start' | 'end', t: Ticks): ProjectDoc {
  const item = timedList(doc, kind).find((x) => x.id === id);
  if (!item) throw new EditError('That item no longer exists.');
  const v = Math.max(0, Math.round(t));
  const start = edge === 'start' ? Math.min(v, item.endTicks - 1) : item.startTicks;
  const end = edge === 'end' ? Math.max(v, item.startTicks + 1) : item.endTicks;
  if (start === item.startTicks && end === item.endTicks) return doc;
  return setTimed(doc, kind, id, start, end);
}

// ───────────────────────────── project ─────────────────────────────

export function setProjectName(doc: ProjectDoc, name: string): ProjectDoc {
  const n = name.trim();
  if (!n) throw new EditError('The project needs a name.');
  if (n.length > 120) throw new EditError('Project names can be at most 120 characters.');
  return n === doc.project.name ? doc : { ...doc, project: { ...doc.project, name: n } };
}

export function setBackground(doc: ProjectDoc, color: string): ProjectDoc {
  if (!HEX.test(color)) throw new EditError('Colour must look like #RRGGBB.');
  return color === doc.project.background ? doc : { ...doc, project: { ...doc.project, background: color.toLowerCase() } };
}

export function setCanvas(doc: ProjectDoc, aspect: ProjectDoc['project']['aspect'], width: number, height: number): ProjectDoc {
  if (aspect === doc.project.aspect && width === doc.project.width && height === doc.project.height) return doc;
  return { ...doc, project: { ...doc.project, aspect, width, height } };
}
