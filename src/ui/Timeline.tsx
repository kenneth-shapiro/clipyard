import { memo, useEffect, useRef, useState, type PointerEvent as RPointerEvent, type ReactNode, type WheelEvent as RWheelEvent } from 'react';
import { animWindows } from '../model/animations';
import { filterById, isNeutralAdjust } from '../model/look';
import * as ops from '../model/ops';
import { shortcut } from './platform';
import { formatTimecode } from '../model/ticks';
import type { AdjustmentItem, Asset, CaptionCue, Clip, ProjectDoc, TextOverlay, Track, TransitionKind } from '../model/types';
import { backend } from '../platform/backend';
import {
  apply,
  applyLook,
  applyTransitionToClip,
  clipFrameAtPlayhead,
  deleteSelection,
  docOf,
  dropAssetsOnTimeline,
  setTimelineDropPoint,
  toast,
  playhead as currentPlayhead,
  playheadStore,
  removeGaps,
  seek,
  select,
  setZoom,
  splitAtPlayhead,
  store,
  useEditor,
  usePlayhead,
  type Selection,
} from '../state/store';
import { IconFit, IconGap, IconMagnet, IconMute, IconRipple, IconSplit, IconTrash, IconVolume, IconZoomIn, IconZoomOut } from './icons';
import { dbToLine, formatDb, fromDb, lineToDb, toDb } from './volume';

const TRANSITION_NAMES: Record<TransitionKind, string> = {
  crossfade: 'Dissolve',
  dipBlack: 'Dip to black',
  dipWhite: 'Dip to white',
  slide: 'Slide',
  push: 'Push',
  wipe: 'Wipe',
};

type TimedThing = TextOverlay | CaptionCue | AdjustmentItem;

const HEADER_W = 132;
const RULER_H = 28;
const SNAP_PX = 8;

type DragState =
  | { kind: 'clip-move'; id: string; start: number; trackId: string; snap: number | null }
  | { kind: 'clip-trim'; id: string; edge: 'start' | 'end'; value: number; snap: number | null }
  | { kind: 'timed-move'; item: ops.TimedKind; id: string; start: number; snap: number | null }
  | { kind: 'timed-trim'; item: ops.TimedKind; id: string; edge: 'start' | 'end'; value: number; snap: number | null };

interface Lane {
  key: string;
  label: string;
  kind: 'text' | 'caption' | 'adjust' | 'video' | 'audio';
  track?: Track;
  height: number;
}

function rulerStep(pxPerSec: number, fps: number): { major: number; minor: number } {
  // Candidate steps in frames.
  const cands = [1, 2, 5, 10, fps / 2, fps, 2 * fps, 5 * fps, 10 * fps, 15 * fps, 30 * fps, 60 * fps, 120 * fps, 300 * fps];
  const pxPerFrame = pxPerSec / fps;
  const major = cands.find((c) => c * pxPerFrame >= 80) ?? cands[cands.length - 1];
  const minor = cands.filter((c) => c < major).reverse().find((c) => c * pxPerFrame >= 12) ?? major;
  return { major: Math.round(major), minor: Math.round(minor) };
}

export function Timeline() {
  const doc = useEditor(docOf)!;
  const zoom = useEditor((s) => s.zoom);
  const snapping = useEditor((s) => s.snapping);
  const selection = useEditor((s) => s.selection);
  const status = useEditor((s) => s.assetStatus);
  const binDrag = useEditor((s) => s.binDrag);
  const fileDrag = useEditor((s) => s.fileDrag);
  const playing = useEditor((s) => s.playing);
  const fps = doc.project.fps;
  const pxPerTick = zoom / fps;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [viewW, setViewW] = useState(800);

  const lanes: Lane[] = [
    { key: 'text', label: 'Text', kind: 'text', height: 30 },
    { key: 'captions', label: 'Captions', kind: 'caption', height: 28 },
    { key: 'adjust', label: 'Adjustments', kind: 'adjust', height: 28 },
    ...ops.sortedTracks(doc).map((t) => ({ key: t.id, label: t.name, kind: t.kind, track: t, height: t.kind === 'video' ? 54 : 42 })),
  ];

  const contentTicks = Math.max(doc.project.durationTicks + 10 * fps, Math.ceil((viewW / pxPerTick) * 1.2));
  const contentW = contentTicks * pxPerTick;

  useEffect(() => {
    const el = scrollRef.current!;
    const ro = new ResizeObserver(() => setViewW(el.clientWidth - HEADER_W));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Keep the playhead in view while playing.
  useEffect(() => {
    if (!playing) return;
    return playheadStore.subscribe(() => {
      const el = scrollRef.current;
      if (!el) return;
      const x = playheadStore.get().frame * pxPerTick;
      if (x < el.scrollLeft || x > el.scrollLeft + el.clientWidth - HEADER_W - 40) el.scrollLeft = Math.max(0, x - 60);
    });
  }, [playing, pxPerTick]);

  const snapCandidates = (exclude: string) => [...ops.editPoints(doc, new Set([exclude])), currentPlayhead(), doc.project.durationTicks];
  const snapValue = (t: number, exclude: string): { value: number; snap: number | null } => {
    if (!snapping) return { value: Math.round(t), snap: null };
    const s = ops.snapTo(t, snapCandidates(exclude), SNAP_PX / pxPerTick);
    return s === null ? { value: Math.round(t), snap: null } : { value: s, snap: s };
  };

  const xToTicks = (clientX: number) => {
    const el = scrollRef.current!;
    const r = el.getBoundingClientRect();
    return Math.max(0, (clientX - r.left - HEADER_W + el.scrollLeft) / pxPerTick);
  };

  /**
   * Where media dropped at page point (x, y) goes: the track of the row under it (null over the
   * text / caption / adjustment rows or outside the rows) and the time under it (the playhead when
   * dropped on the toolbar). Null when the point isn't on the timeline.
   */
  const dropPointAt = (x: number, y: number): ops.DropPoint | null => {
    const el = scrollRef.current;
    const under = document.elementFromPoint(x, y) as HTMLElement | null;
    if (!el || !under?.closest('.timeline')) return null;
    const r = el.getBoundingClientRect();
    const inRows = x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    const laneKey = (under.closest('.tl-row')?.querySelector('[data-lane]') as HTMLElement | null)?.dataset.lane;
    const trackId = laneKey && doc.tracks.some((t) => t.id === laneKey) ? laneKey : null;
    return { trackId, atTicks: Math.round(inRows ? xToTicks(x) : currentPlayhead()) };
  };

  // Files dropped from the computer ask the timeline where they landed.
  useEffect(() => {
    setTimelineDropPoint(dropPointAt);
    return () => setTimelineDropPoint(null);
  });

  const scrubFrom = (e: RPointerEvent) => {
    if (e.button !== 0) return;
    const move = (ev: { clientX: number }) => seek(xToTicks(ev.clientX));
    move(e);
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  /** Shared pointer-drag driver: calls onMove with tick delta + hovered lane, commits on release. */
  const beginDrag = (e: RPointerEvent, onMove: (dt: number, laneKey: string | null) => void, onEnd: () => void) => {
    e.preventDefault();
    e.stopPropagation();
    const sx = e.clientX;
    let moved = false;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - sx) < 3) return;
      moved = true;
      const laneEl = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest('[data-lane]') as HTMLElement | null;
      onMove((ev.clientX - sx) / pxPerTick, laneEl?.dataset.lane ?? null);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (moved) onEnd();
      else setDrag(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const startClipMove = (e: RPointerEvent, clip: Clip) => {
    if (e.button !== 0) return;
    select({ kind: 'clip', id: clip.id });
    const dur = ops.clipDuration(clip);
    const trackKind = doc.tracks.find((t) => t.id === clip.trackId)!.kind;
    let state: DragState = { kind: 'clip-move', id: clip.id, start: clip.startTicks, trackId: clip.trackId, snap: null };
    beginDrag(
      e,
      (dt, laneKey) => {
        const raw = Math.max(0, clip.startTicks + dt);
        // Snap either edge of the clip.
        const a = snapValue(raw, clip.id);
        const b = snapValue(raw + dur, clip.id);
        let start = a.value;
        let snap = a.snap;
        if (b.snap !== null && (a.snap === null || Math.abs(b.value - dur - raw) < Math.abs(a.value - raw))) {
          start = b.value - dur;
          snap = b.snap;
        }
        const lane = laneKey ? doc.tracks.find((t) => t.id === laneKey) : null;
        const trackId = lane && lane.kind === trackKind ? lane.id : state.kind === 'clip-move' ? state.trackId : clip.trackId;
        state = { kind: 'clip-move', id: clip.id, start: Math.max(0, start), trackId, snap };
        setDrag(state);
      },
      () => {
        if (state.kind === 'clip-move') apply('Move clip', (d) => ops.moveClip(d, clip.id, state.kind === 'clip-move' ? state.start : 0, state.kind === 'clip-move' ? state.trackId : undefined));
        setDrag(null);
      },
    );
  };

  const startClipTrim = (e: RPointerEvent, clip: Clip, edge: 'start' | 'end') => {
    if (e.button !== 0) return;
    select({ kind: 'clip', id: clip.id });
    const base = edge === 'start' ? clip.startTicks : ops.clipEnd(clip);
    let value = base;
    beginDrag(
      e,
      (dt) => {
        const s = snapValue(base + dt, clip.id);
        value = s.value;
        setDrag({ kind: 'clip-trim', id: clip.id, edge, value, snap: s.snap });
      },
      () => {
        apply(edge === 'start' ? 'Trim start' : 'Trim end', (d) => (edge === 'start' ? ops.trimClipStart(d, clip.id, value) : ops.trimClipEnd(d, clip.id, value)));
        setDrag(null);
      },
    );
  };

  const startTimedMove = (e: RPointerEvent, item: ops.TimedKind, t: TimedThing) => {
    if (e.button !== 0) return;
    select({ kind: item, id: t.id });
    const len = t.endTicks - t.startTicks;
    let start = t.startTicks;
    beginDrag(
      e,
      (dt) => {
        const raw = Math.max(0, t.startTicks + dt);
        const a = snapValue(raw, t.id);
        const b = snapValue(raw + len, t.id);
        start = b.snap !== null && a.snap === null ? b.value - len : a.value;
        setDrag({ kind: 'timed-move', item, id: t.id, start: Math.max(0, start), snap: a.snap ?? b.snap });
      },
      () => {
        apply(item === 'text' ? 'Move text' : item === 'caption' ? 'Move caption' : 'Move adjustment layer', (d) => ops.moveTimed(d, item, t.id, Math.max(0, start)));
        setDrag(null);
      },
    );
  };

  const startTimedTrim = (e: RPointerEvent, item: ops.TimedKind, t: TimedThing, edge: 'start' | 'end') => {
    if (e.button !== 0) return;
    select({ kind: item, id: t.id });
    const base = edge === 'start' ? t.startTicks : t.endTicks;
    let value = base;
    beginDrag(
      e,
      (dt) => {
        const s = snapValue(base + dt, t.id);
        value = s.value;
        setDrag({ kind: 'timed-trim', item, id: t.id, edge, value, snap: s.snap });
      },
      () => {
        apply('Trim', (d) => ops.trimTimed(d, item, t.id, edge, value));
        setDrag(null);
      },
    );
  };

  // Drop from the left panel: media, a transition (onto a cut), a filter (onto a clip, or anywhere for
  // a filter layer) or an adjustment layer.
  useEffect(() => {
    if (!binDrag) return;
    const up = (ev: PointerEvent) => {
      const bd = store.get().binDrag;
      store.set({ binDrag: null });
      if (!bd) return;
      if (bd.kind === 'asset') {
        const point = dropPointAt(ev.clientX, ev.clientY);
        if (point && doc.assets.some((a) => a.id === bd.id)) dropAssetsOnTimeline([bd.id], point);
        return;
      }
      const under = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
      const laneEl = under?.closest('[data-lane]') as HTMLElement | null;
      if (!laneEl) return;
      const t = Math.round(xToTicks(ev.clientX));
      const lane = doc.tracks.find((x) => x.id === laneEl.dataset.lane);
      const clipEl = under?.closest('[data-clip]') as HTMLElement | null;
      if (bd.kind === 'transition') {
        // The cut on this track nearest the drop point (within ~40 px).
        const cuts = lane ? ops.trackClips(doc, lane.id).filter((c, i, list) => i > 0 && (c.transitionIn || ops.clipEnd(list[i - 1]) === c.startTicks)) : [];
        const near = cuts.sort((a, b) => Math.abs(a.startTicks - t) - Math.abs(b.startTicks - t))[0];
        if (!near || Math.abs(near.startTicks - t) * pxPerTick > 40) toast('info', 'Drop the transition where two clips meet.');
        else applyTransitionToClip(near.id, bd.id as TransitionKind, bd.direction ?? 'left');
        return;
      }
      if (bd.kind === 'filter' || bd.kind === 'preset' || bd.kind === 'lut' || bd.kind === 'adjustment') {
        // Onto a clip with a picture: the clip takes the look. Onto an adjustment layer: the layer
        // takes it. Anywhere else: a new adjustment layer at the drop point.
        const clip = clipEl ? doc.clips.find((c) => c.id === clipEl.dataset.clip) : undefined;
        const visual = clip && !clip.audioOnly && doc.assets.find((a) => a.id === clip.assetId)?.kind !== 'audio';
        const adjEl = under?.closest('[data-adjust]') as HTMLElement | null;
        const target = bd.kind === 'adjustment' ? null : clip && visual ? { kind: 'clip' as const, id: clip.id } : adjEl ? { kind: 'adjust' as const, id: adjEl.dataset.adjust! } : null;
        applyLook(
          target,
          bd.kind === 'filter' ? { filter: bd.id } : bd.kind === 'preset' ? { preset: bd.id } : bd.kind === 'lut' ? { lut: { path: bd.id, name: bd.name } } : { custom: true },
          t,
        );
        return;
      }
    };
    window.addEventListener('pointerup', up, { once: true });
    return () => window.removeEventListener('pointerup', up);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!binDrag, doc, pxPerTick]);

  const onWheel = (e: RWheelEvent) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    const el = scrollRef.current!;
    const anchorTicks = xToTicks(e.clientX);
    const next = Math.max(8, Math.min(600, zoom * (e.deltaY < 0 ? 1.2 : 1 / 1.2)));
    setZoom(next);
    requestAnimationFrame(() => {
      const r = el.getBoundingClientRect();
      el.scrollLeft = Math.max(0, anchorTicks * (next / fps) - (e.clientX - r.left - HEADER_W));
    });
  };

  const fitZoom = () => {
    const el = scrollRef.current!;
    const sec = Math.max(1, doc.project.durationTicks / fps);
    setZoom((el.clientWidth - HEADER_W - 40) / sec);
    el.scrollLeft = 0;
  };

  const snapLine = drag?.snap ?? null;

  // Where dragged media will land, shown before the drop. Media from the panel shows the clip itself
  // (and the main-track clips moving along); files from the computer aren't read until they're
  // dropped, so a marker shows where they will start.
  const dragPoint = binDrag?.kind === 'asset' ? dropPointAt(binDrag.x, binDrag.y) : fileDrag ? dropPointAt(fileDrag.x, fileDrag.y) : null;
  let dropPreview: { doc: ProjectDoc; ghosts: Set<string> } | null = null;
  if (binDrag?.kind === 'asset' && dragPoint && doc.assets.some((a) => a.id === binDrag.id)) {
    try {
      const r = ops.dropAssets(doc, [binDrag.id], dragPoint);
      dropPreview = { doc: r.doc, ghosts: new Set(r.clipIds) };
    } catch {
      /* it can't go there; the drop will say why */
    }
  }
  let fileMarker: { trackId: string; at: number } | null = null;
  if (fileDrag && dragPoint) {
    const main = ops.mainTrackId(doc);
    const trackId = dragPoint.trackId ?? main;
    if (trackId) fileMarker = { trackId, at: trackId === main ? ops.lineUpPlacement(doc, trackId, 0, dragPoint.atTicks).start : dragPoint.atTicks };
  }
  const shownClips = dropPreview ? dropPreview.doc.clips : doc.clips;
  const receiving = fileMarker?.trackId ?? (dropPreview ? shownClips.find((c) => dropPreview!.ghosts.has(c.id))?.trackId : undefined);

  return (
    <section className="timeline panel" aria-label="Timeline">
      <div className="tl-toolbar" role="toolbar" aria-label="Timeline tools">
        <button className="btn small" onClick={splitAtPlayhead} title="Split at playhead (S)">
          <IconSplit size={16} /> Split
        </button>
        <button className="btn small" onClick={() => deleteSelection(false)} disabled={!selection} title="Delete selection (Delete)">
          <IconTrash size={16} /> Delete
        </button>
        <button className="btn small" onClick={() => deleteSelection(true)} disabled={selection?.kind !== 'clip'} title={`Delete and close the gap (${shortcut('Shift+Delete')})`}>
          <IconRipple size={16} /> Ripple delete
        </button>
        <button className="btn small" onClick={removeGaps} title="Close gaps on the selected clip's track, or on every track">
          <IconGap size={16} /> Remove gaps
        </button>
        <span className="divider" aria-hidden="true" />
        <button
          className={`btn small toggle-btn${snapping ? ' on' : ''}`}
          aria-pressed={snapping}
          onClick={() => store.set({ snapping: !snapping })}
          title="Snap to edit points and the playhead (N)"
        >
          <IconMagnet size={16} /> Snap
        </button>
        <span className="spacer" />
        <button className="icon-btn" onClick={() => setZoom(zoom / 1.4)} aria-label="Zoom out" title="Zoom out (-)">
          <IconZoomOut />
        </button>
        <input
          type="range"
          className="zoom-slider"
          min={Math.log(8)}
          max={Math.log(600)}
          step={0.01}
          value={Math.log(zoom)}
          onChange={(e) => setZoom(Math.exp(Number(e.target.value)))}
          aria-label="Timeline zoom"
          aria-valuetext={`${Math.round(zoom)} pixels per second`}
        />
        <button className="icon-btn" onClick={() => setZoom(zoom * 1.4)} aria-label="Zoom in" title="Zoom in (+)">
          <IconZoomIn />
        </button>
        <button className="icon-btn" onClick={fitZoom} aria-label="Fit timeline to window" title="Fit to window">
          <IconFit />
        </button>
      </div>

      <div className="tl-scroll" ref={scrollRef} onWheel={onWheel}>
        <div className="tl-content" style={{ width: contentW + HEADER_W }}>
          <Ruler fps={fps} pxPerTick={pxPerTick} width={contentW} duration={doc.project.durationTicks} onScrub={scrubFrom} />
          <div className="tl-lanes">
            {lanes.map((lane) => (
              <div key={lane.key} className={`tl-row kind-${lane.kind}`} style={{ height: lane.height }}>
                <LaneHeader lane={lane} />
                <div
                  className={`tl-lane${(binDrag && (lane.track || (lane.kind === 'adjust' && binDrag.kind !== 'asset' && binDrag.kind !== 'transition'))) || (fileDrag && lane.track) ? ' drop-target' : ''}${lane.track && lane.track.id === receiving ? ' drop-here' : ''}`}
                  data-lane={lane.track?.id ?? lane.key}
                  style={{ width: contentW }}
                  onPointerDown={(e) => {
                    if (e.target === e.currentTarget) {
                      select(null);
                      scrubFrom(e);
                    }
                  }}
                >
                  {lane.kind === 'text' &&
                    doc.textOverlays.map((t) => (
                      <TimedItem
                        key={t.id}
                        item="text"
                        t={t}
                        label={t.text}
                        fps={fps}
                        pxPerTick={pxPerTick}
                        drag={drag}
                        selected={isSel(selection, 'text', t.id)}
                        onMove={startTimedMove}
                        onTrim={startTimedTrim}
                      />
                    ))}
                  {lane.kind === 'caption' &&
                    doc.captions.map((c) => (
                      <TimedItem
                        key={c.id}
                        item="caption"
                        t={c}
                        label={c.text}
                        fps={fps}
                        pxPerTick={pxPerTick}
                        drag={drag}
                        selected={isSel(selection, 'caption', c.id)}
                        dim={!doc.captionStyle.enabled}
                        onMove={startTimedMove}
                        onTrim={startTimedTrim}
                      />
                    ))}
                  {lane.kind === 'adjust' &&
                    doc.adjustments.map((a) => (
                      <TimedItem
                        key={a.id}
                        item="adjust"
                        t={a}
                        label={a.filter ? `${a.name} · ${filterById(a.filter.id)?.name ?? ''} ${Math.round(a.filter.intensity * 100)}%` : a.name}
                        fps={fps}
                        pxPerTick={pxPerTick}
                        drag={drag}
                        selected={isSel(selection, 'adjust', a.id)}
                        onMove={startTimedMove}
                        onTrim={startTimedTrim}
                      />
                    ))}
                  {lane.track &&
                    shownClips
                      .filter((c) => c.trackId === lane.track!.id && !(drag?.kind === 'clip-move' && drag.id === c.id) && !dropPreview?.ghosts.has(c.id))
                      .map((c) => (
                        <ClipItem
                          key={c.id}
                          doc={doc}
                          clip={c}
                          asset={doc.assets.find((a) => a.id === c.assetId)!}
                          offline={!!status[c.assetId]?.offline}
                          pxPerTick={pxPerTick}
                          drag={drag}
                          selected={isSel(selection, 'clip', c.id)}
                          transitionSelected={isSel(selection, 'transition', c.id)}
                          muted={lane.track!.muted}
                          onMove={startClipMove}
                          onTrim={startClipTrim}
                        />
                      ))}
                  {lane.track && drag?.kind === 'clip-move' && drag.trackId === lane.track.id && (
                    <GhostClip doc={doc} drag={drag} pxPerTick={pxPerTick} />
                  )}
                  {lane.track &&
                    dropPreview &&
                    shownClips
                      .filter((c) => dropPreview!.ghosts.has(c.id) && c.trackId === lane.track!.id)
                      .map((c) => <DropGhost key={c.id} clip={c} asset={doc.assets.find((a) => a.id === c.assetId)!} pxPerTick={pxPerTick} />)}
                  {lane.track && fileMarker?.trackId === lane.track.id && (
                    <div className="drop-marker" style={{ left: fileMarker.at * pxPerTick }} aria-hidden="true">
                      <span>Add here</span>
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
          {snapLine !== null && <div className="snap-line" style={{ left: HEADER_W + snapLine * pxPerTick }} aria-hidden="true" />}
          <PlayheadLine pxPerTick={pxPerTick} />
        </div>
      </div>
      {drag && <DragReadout drag={drag} fps={fps} doc={doc} />}
    </section>
  );
}

/** The clip that dragged media will become, where it will land. */
function DropGhost({ clip, asset, pxPerTick }: { clip: Clip; asset: Asset; pxPerTick: number }) {
  return (
    <div className={`clip kind-${asset.kind} ghost selected drop-ghost`} style={{ left: clip.startTicks * pxPerTick, width: ops.clipDuration(clip) * pxPerTick }} aria-hidden="true">
      <span className="clip-body">
        <span className="clip-label">{asset.name}</span>
      </span>
    </div>
  );
}

const isSel = (s: Selection | null, kind: Selection['kind'], id: string) => s?.kind === kind && s.id === id;

function LaneHeader({ lane }: { lane: Lane }) {
  const t = lane.track;
  return (
    <div className="tl-head" style={{ width: HEADER_W }}>
      <span className="tl-head-name">{lane.label}</span>
      {t && (
        <button
          className={`icon-btn small${t.muted ? ' danger' : ''}`}
          aria-pressed={t.muted}
          aria-label={t.muted ? `Unmute ${t.name} track audio` : `Mute ${t.name} track audio`}
          title={t.muted ? 'Track audio muted — click to unmute' : 'Mute track audio'}
          onClick={() => apply(t.muted ? 'Unmute track' : 'Mute track', (d) => ops.setTrackMuted(d, t.id, !t.muted))}
        >
          {t.muted ? <IconMute size={15} /> : <IconVolume size={15} />}
        </button>
      )}
    </div>
  );
}

const Ruler = memo(function Ruler({ fps, pxPerTick, width, duration, onScrub }: { fps: number; pxPerTick: number; width: number; duration: number; onScrub: (e: RPointerEvent) => void }) {
  const { major, minor } = rulerStep(pxPerTick * fps, fps);
  const ticks: ReactNode[] = [];
  const total = Math.ceil(width / pxPerTick);
  for (let t = 0; t <= total; t += minor) {
    const isMajor = t % major === 0;
    ticks.push(
      <span key={t} className={`rt${isMajor ? ' major' : ''}`} style={{ left: t * pxPerTick }}>
        {isMajor && <span className="rt-label">{formatTimecode(t, fps)}</span>}
      </span>,
    );
    if (ticks.length > 2000) break;
  }
  return (
    <div className="tl-ruler" style={{ height: RULER_H }}>
      <div className="tl-head ruler-head" style={{ width: HEADER_W }}>
        <span className="tl-head-name">{formatTimecode(duration, fps)}</span>
      </div>
      <div className="ruler-body" style={{ width }} onPointerDown={onScrub} title="Click or drag to move the playhead (keyboard: ←/→, ↑/↓, Home/End)" aria-hidden="true">
        {ticks}
        <span className="ruler-end" style={{ left: duration * pxPerTick }} aria-hidden="true" />
      </div>
    </div>
  );
});

function PlayheadLine({ pxPerTick }: { pxPerTick: number }) {
  const ph = usePlayhead();
  return (
    <div className="playhead" style={{ transform: `translateX(${HEADER_W + ph * pxPerTick}px)` }} aria-hidden="true">
      <span className="playhead-knob" />
    </div>
  );
}

function clipGeometry(clip: Clip, drag: DragState | null) {
  let start = clip.startTicks;
  let end = ops.clipEnd(clip);
  if (drag?.kind === 'clip-trim' && drag.id === clip.id) {
    if (drag.edge === 'start') start = Math.min(Math.max(drag.value, clip.startTicks - clip.inTicks), end - 1);
    else end = Math.max(drag.value, start + 1);
  }
  return { start, end };
}

function ClipItem({
  doc,
  clip,
  asset,
  offline,
  pxPerTick,
  drag,
  selected,
  transitionSelected,
  muted,
  onMove,
  onTrim,
}: {
  doc: ProjectDoc;
  clip: Clip;
  asset: Asset;
  offline: boolean;
  pxPerTick: number;
  drag: DragState | null;
  selected: boolean;
  transitionSelected: boolean;
  muted: boolean;
  onMove: (e: RPointerEvent, c: Clip) => void;
  onTrim: (e: RPointerEvent, c: Clip, edge: 'start' | 'end') => void;
}) {
  const fps = doc.project.fps;
  const { start, end } = clipGeometry(clip, drag);
  const dur = end - start;
  const w = Math.max(4, dur * pxPerTick);
  const isFreeze = clip.freezeTicks !== null;
  const viewKind = clip.audioOnly ? 'audio' : asset.kind;
  // A freeze frame shows its still. Sound clips draw their waveform in the volume band instead
  // (lined up with the trimmed part of the file).
  const stripPath = viewKind === 'audio' ? null : isFreeze ? asset.thumbPath ?? asset.stripPath : asset.stripPath;
  const strip = stripPath && !offline ? backend.mediaUrl(stripPath) : null;
  const xf = clip.transitionIn?.durationTicks ?? 0;
  // The transition straddles the cut at this clip's left edge: `xfBefore` frames over the previous clip.
  const xfBefore = xf ? ops.transitionHalves(xf).before : 0;
  const audible = asset.hasAudio && !clip.muted && !muted && !clip.audioDetached && !isFreeze;
  // The clip's own sound: a volume line to drag (dimmed while the clip or its track is muted).
  const hasVolume = asset.hasAudio && !clip.audioDetached && !isFreeze;
  const transitionName = clip.transitionIn ? TRANSITION_NAMES[clip.transitionIn.kind] : '';
  const badges: Array<{ text: string; title: string }> = [];
  if (isFreeze) badges.push({ text: '❚❚ Freeze', title: 'Freeze frame' });
  if (!isFreeze && clip.speed !== 1) badges.push({ text: `${clip.speed}×`, title: `Speed ${clip.speed}×` });
  if (clip.reversed) badges.push({ text: '◀ Rev', title: 'Plays in reverse' });
  if (clip.audioDetached) badges.push({ text: '♪ off', title: 'Sound detached onto an audio track' });
  if (clip.audioOnly) badges.push({ text: '⛓ Detached', title: clip.detachedFrom ? 'Sound detached from a video clip' : 'Sound detached from a deleted video clip' });
  if (clip.denoise > 0 && audible) badges.push({ text: 'NR', title: 'Noise reduction' });
  if (clip.chromaKey) badges.push({ text: 'Key', title: 'Chroma key' });
  if (clip.mask) badges.push({ text: 'Mask', title: `Mask (${clip.mask.shape})` });
  if (clip.lut || !isNeutralAdjust(clip.color)) badges.push({ text: 'Adj', title: clip.lut ? `Colour: ${clip.lut.name}` : 'Colour adjustments' });
  if (clip.canvas.kind !== 'none') badges.push({ text: clip.canvas.kind === 'blur' ? 'Blur bg' : 'Canvas', title: clip.canvas.kind === 'blur' ? 'Blurred canvas fill' : 'Colour canvas fill' });
  const kfTimes = ops.keyframeTimes(clip);
  // In / Out / Combo animations: a band over the part of the clip they play in.
  const animBands = animWindows(clip.anim, dur).map((a) => ({
    slot: a.slot,
    len: a.len,
    title: `${a.slot === 'combo' ? 'Combo' : a.slot === 'in' ? 'In' : 'Out'} animation: ${a.preset.name} · ${formatTimecode(a.len, fps)}`,
  }));
  const described = [
    `${asset.name}, ${clip.audioOnly ? 'detached sound' : isFreeze ? 'freeze frame' : `${asset.kind} clip`} from ${formatTimecode(start, fps)} for ${formatTimecode(dur, fps)}`,
    offline && 'media offline',
    clip.transitionIn && `${transitionName.toLowerCase()} in`,
    ...animBands.map((b) => b.title.split(' · ')[0].toLowerCase()),
    !isFreeze && clip.speed !== 1 && `speed ${clip.speed}×`,
    clip.reversed && 'reversed',
    clip.audioDetached && 'sound detached',
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <div
      className={`clip kind-${viewKind}${selected ? ' selected' : ''}${offline ? ' offline' : ''}${isFreeze ? ' freeze' : ''}${hasVolume ? ' has-vol' : ''}`}
      style={{ left: start * pxPerTick, width: w }}
      data-clip={clip.id}
      onPointerDown={(e) => onMove(e, clip)}
    >
      <button
        className="clip-body"
        aria-label={described}
        aria-pressed={selected}
        onClick={() => select({ kind: 'clip', id: clip.id })}
        onFocus={() => select({ kind: 'clip', id: clip.id })}
        style={strip ? { backgroundImage: `url("${strip}")` } : undefined}
      >
        <span className="clip-label">
          {asset.name}
          {clip.muted && asset.hasAudio ? ' · muted' : ''}
        </span>
        {badges.length > 0 && w > 60 && (
          <span className="clip-badges" aria-hidden="true">
            {badges.map((b) => (
              <span key={b.title} className="clip-badge" title={b.title}>
                {b.text}
              </span>
            ))}
          </span>
        )}
        {animBands.map((b) => (
          <span key={b.slot} className={`anim-band ${b.slot}`} style={{ width: Math.min(w, b.len * pxPerTick) }} title={b.title} aria-hidden="true" />
        ))}
        {offline && <span className="offline-tag">Offline</span>}
      </button>
      {hasVolume && <VolumeLine clip={clip} asset={asset} kind={viewKind === 'audio' ? 'audio' : 'video'} w={w} pxPerTick={pxPerTick} dim={!audible} offline={offline} />}
      {xf > 0 && <span className={`xfade xf-${clip.transitionIn!.kind}`} style={{ left: -xfBefore * pxPerTick, width: xf * pxPerTick }} aria-hidden="true" />}
      {xf > 0 && (
        // The transition is its own item: it sits on the cut; click it to edit or delete it.
        <button
          className={`tr-chip${transitionSelected ? ' on' : ''}`}
          style={{ left: -11 }}
          aria-label={`${transitionName} transition, ${formatTimecode(xf, fps)} long`}
          aria-pressed={transitionSelected}
          title={`${transitionName} · ${formatTimecode(xf, fps)} — click to edit`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            select({ kind: 'transition', id: clip.id });
          }}
        >
          ⧓
        </button>
      )}
      {kfTimes.length > 0 && (
        <span className={`kf-marks${selected ? ' on' : ''}`} aria-hidden="true">
          {kfTimes.map((t) => (
            <span
              key={t}
              className="kf-mark"
              style={{ left: t * pxPerTick }}
              title={`Keyframe at ${formatTimecode(clip.startTicks + t, fps)}`}
              onPointerDown={(e) => {
                e.stopPropagation();
                select({ kind: 'clip', id: clip.id });
                seek(clip.startTicks + t);
              }}
            />
          ))}
        </span>
      )}
      {selected && (
        <>
          <span className="trim-handle start" onPointerDown={(e) => onTrim(e, clip, 'start')} title="Drag to trim start (or press Q at the playhead)" aria-hidden="true" />
          <span className="trim-handle end" onPointerDown={(e) => onTrim(e, clip, 'end')} title="Drag to trim end (or press W at the playhead)" aria-hidden="true" />
        </>
      )}
    </div>
  );
}

/** Height of the waveform strip under a video clip's filmstrip, and of an audio clip's body (lane − 8). */
const VIDEO_WAVE_H = 15;
const AUDIO_CLIP_H = 34;
/** Pixels of mouse travel from silent to +12 dB on the volume line. */
const VOLUME_DRAG_PX = 100;

/**
 * The volume line: a line across the clip's waveform at the clip's volume (with the fade
 * ramps, and following the curve when the volume is keyframed). Drag it up or down to set the
 * volume; the level shows in dB while dragging and snaps to 0 dB (Alt: no snapping). An animated
 * volume gets a keyframe at the playhead, like the inspector's slider.
 */
function VolumeLine({ clip, asset, kind, w, pxPerTick, dim, offline }: { clip: Clip; asset: Asset; kind: 'video' | 'audio'; w: number; pxPerTick: number; dim: boolean; offline: boolean }) {
  const [tip, setTip] = useState<{ x: number; db: number } | null>(null);
  const H = kind === 'audio' ? AUDIO_CLIP_H - 2 : VIDEO_WAVE_H;
  const dur = ops.clipDuration(clip);
  const animated = clip.keyframes.volume.length > 0;
  const gainAt = (k: number) => (animated ? ops.propValueAt(clip, 'volume', k) : clip.volume);
  const fadeAt = (k: number) => Math.max(0, Math.min(1, clip.fadeInTicks > 0 ? k / clip.fadeInTicks : 1, clip.fadeOutTicks > 0 ? (dur - k) / clip.fadeOutTicks : 1));
  const yOf = (gain: number) => (2 + (1 - dbToLine(toDb(gain))) * (H - 4)).toFixed(1);
  const curved = animated || clip.fadeInTicks > 0 || clip.fadeOutTicks > 0;
  const xs: number[] = [];
  if (curved) for (let x = 0; x < w; x += 2) xs.push(x);
  else xs.push(0);
  xs.push(w);
  const line = xs.map((x) => `${x.toFixed(1)},${yOf(gainAt(x / pxPerTick) * fadeAt(x / pxPerTick))}`).join(' ');
  // What you can grab: the line between the fade ramps.
  const x0 = Math.min(w, clip.fadeInTicks * pxPerTick);
  const x1 = Math.max(x0, w - clip.fadeOutTicks * pxPerTick);
  const grab = xs
    .filter((x) => x >= x0 && x <= x1)
    .concat(x1)
    .map((x) => `${x.toFixed(1)},${yOf(gainAt(x / pxPerTick))}`)
    .join(' ');
  const wavePath = asset.wavePath ?? (asset.kind === 'audio' ? asset.stripPath : null);
  const wave = wavePath && !offline ? backend.mediaUrl(wavePath) : null;
  // The waveform follows the volume: at 0 dB the loudest moment reaches the line's
  // 0 dB height (three quarters up); turning the clip down shrinks it, up grows it to the top.
  const loudest = animated ? Math.max(...clip.keyframes.volume.map((k) => k.v)) : clip.volume;
  const waveScale = Math.max(0, Math.min(1, dbToLine(0) * loudest));

  const onDown = (e: RPointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    select({ kind: 'clip', id: clip.id });
    const at = animated ? clipFrameAtPlayhead(clip) : null;
    if (animated && at === null) {
      toast('info', 'This clip’s volume is animated: move the playhead over the clip to set the volume there.');
      return;
    }
    const db0 = toDb(at !== null ? ops.propValueAt(clip, 'volume', at) : clip.volume);
    const t0 = dbToLine(db0);
    const sy = e.clientY;
    const left = (e.currentTarget as Element).closest('.clip')!.getBoundingClientRect().left;
    const key = `tlvol:${clip.id}:${Date.now()}`;
    setTip({ x: e.clientX - left, db: db0 });
    const move = (ev: PointerEvent) => {
      // A fixed feel (about 0.5 dB per pixel around 0 dB), however short the strip is.
      let db = lineToDb(t0 + (sy - ev.clientY) / VOLUME_DRAG_PX);
      if (!ev.altKey && Math.abs(db) < 0.6) db = 0;
      setTip({ x: ev.clientX - left, db });
      apply('Volume', (d) => ops.updateClip(d, clip.id, { volume: fromDb(db) }, at ?? undefined), key);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setTip(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const fullW = (asset.durationTicks / clip.speed) * pxPerTick;
  return (
    <>
      <span className={`vol-band kind-${kind}${dim ? ' dim' : ''}`} style={{ height: H }}>
        {wave && (
          <span
            className="vol-wave"
            aria-hidden="true"
            data-wave-scale={waveScale.toFixed(2)}
            style={{
              backgroundImage: `url("${wave}")`,
              backgroundSize: `${fullW}px 100%`,
              backgroundPosition: `${(-clip.inTicks / clip.speed) * pxPerTick}px 0`,
              transform: `${clip.reversed ? 'scaleX(-1) ' : ''}scaleY(${waveScale.toFixed(3)})`,
            }}
          />
        )}
        <svg width={w} height={H} aria-hidden="true">
          <polyline className="vol-line" points={line} />
          <polyline className="vol-hit" points={grab} onPointerDown={onDown}>
            <title>{`Volume ${formatDb(toDb(clip.volume))}${animated ? ' (animated)' : ''} — drag up or down to change it`}</title>
          </polyline>
        </svg>
      </span>
      {tip && (
        <span className="vol-tip" style={{ left: tip.x }} role="status">
          {formatDb(tip.db)}
        </span>
      )}
    </>
  );
}

function GhostClip({ doc, drag, pxPerTick }: { doc: ProjectDoc; drag: Extract<DragState, { kind: 'clip-move' }>; pxPerTick: number }) {
  const clip = doc.clips.find((c) => c.id === drag.id);
  if (!clip) return null;
  const asset = doc.assets.find((a) => a.id === clip.assetId)!;
  return (
    <div
      className={`clip kind-${clip.audioOnly ? 'audio' : asset.kind} ghost selected`}
      style={{ left: drag.start * pxPerTick, width: ops.clipDuration(clip) * pxPerTick }}
      aria-hidden="true"
    >
      <span className="clip-body">
        <span className="clip-label">{asset.name}</span>
      </span>
    </div>
  );
}

function TimedItem({
  item,
  t,
  label,
  fps,
  pxPerTick,
  drag,
  selected,
  dim,
  onMove,
  onTrim,
}: {
  item: ops.TimedKind;
  t: TimedThing;
  label: string;
  fps: number;
  pxPerTick: number;
  drag: DragState | null;
  selected: boolean;
  dim?: boolean;
  onMove: (e: RPointerEvent, item: ops.TimedKind, t: TimedThing) => void;
  onTrim: (e: RPointerEvent, item: ops.TimedKind, t: TimedThing, edge: 'start' | 'end') => void;
}) {
  let start = t.startTicks;
  let end = t.endTicks;
  if (drag && 'id' in drag && drag.id === t.id) {
    if (drag.kind === 'timed-move') {
      end = drag.start + (end - start);
      start = drag.start;
    } else if (drag.kind === 'timed-trim') {
      if (drag.edge === 'start') start = Math.min(drag.value, end - 1);
      else end = Math.max(drag.value, start + 1);
    }
  }
  return (
    <div
      className={`timed kind-${item}${selected ? ' selected' : ''}${dim ? ' dim' : ''}`}
      style={{ left: start * pxPerTick, width: Math.max(4, (end - start) * pxPerTick) }}
      onPointerDown={(e) => onMove(e, item, t)}
      data-adjust={item === 'adjust' ? t.id : undefined}
    >
      <button
        className="timed-body"
        aria-label={`${item === 'text' ? 'Text' : item === 'caption' ? 'Caption' : 'Adjustment layer'} “${label}”, ${formatTimecode(start, fps)} to ${formatTimecode(end, fps)}`}
        aria-pressed={selected}
        onClick={() => select({ kind: item, id: t.id })}
        onFocus={() => select({ kind: item, id: t.id })}
      >
        {label.split('\n')[0]}
      </button>
      {selected && (
        <>
          <span className="trim-handle start" onPointerDown={(e) => onTrim(e, item, t, 'start')} aria-hidden="true" />
          <span className="trim-handle end" onPointerDown={(e) => onTrim(e, item, t, 'end')} aria-hidden="true" />
        </>
      )}
    </div>
  );
}

function DragReadout({ drag, fps, doc }: { drag: DragState; fps: number; doc: ProjectDoc }) {
  let text = '';
  if (drag.kind === 'clip-move') text = `Start ${formatTimecode(drag.start, fps)}`;
  else if (drag.kind === 'clip-trim') {
    const c = doc.clips.find((x) => x.id === drag.id);
    if (c) {
      const g = clipGeometry(c, drag);
      text = `${drag.edge === 'start' ? 'In' : 'Out'} · duration ${formatTimecode(g.end - g.start, fps)}`;
    }
  } else if (drag.kind === 'timed-move') text = `Start ${formatTimecode(drag.start, fps)}`;
  else text = `${drag.edge === 'start' ? 'Start' : 'End'} ${formatTimecode(drag.value, fps)}`;
  return (
    <div className="drag-readout" role="status" aria-live="polite">
      {text}
      {drag.snap !== null && <span className="snapped">snapped</span>}
    </div>
  );
}
