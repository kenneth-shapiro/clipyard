import { useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { buildComposition, isActive, type Composition } from '../model/composition';
import * as ops from '../model/ops';
import { formatTimecode } from '../model/ticks';
import type { Clip, Mask } from '../model/types';
import { backend } from '../platform/backend';
import { PreviewEngine, type PreviewSource } from '../render/previewEngine';
import {
  apply,
  attachEngine,
  clipFrameAtPlayhead,
  docOf,
  jumpEdit,
  lutTables,
  pickKeyColorAt,
  playheadStore,
  seek,
  select,
  setPlayerView,
  stepFrames,
  stopPicking,
  store,
  togglePlay,
  toast,
  useEditor,
  usePlayhead,
  type PlayerView,
} from '../state/store';
import { IconPause, IconPlay, IconRotate, IconRuler, IconSafeZone, IconStepBack, IconStepFwd, IconToEnd, IconToStart } from './icons';

type Pt = { x: number; y: number };
type Rect = { x: number; y: number; w: number; h: number };
type ClipFrame = { cx: number; cy: number; w: number; h: number; rotation: number };
type SnapLines = { x: number | null; y: number | null };

/** Screen pixels within which a dragged edge or centre snaps to the canvas, its centre or a guide. */
const SNAP_PX = 6;
const ZOOMS: Array<{ value: number; label: string }> = [
  { value: 0, label: 'Fit' },
  { value: 0.25, label: '25%' },
  { value: 0.5, label: '50%' },
  { value: 1, label: '100%' },
  { value: 2, label: '200%' },
];

export function Preview() {
  const doc = useEditor(docOf)!;
  const status = useEditor((s) => s.assetStatus);
  const playing = useEditor((s) => s.playing);
  const selection = useEditor((s) => s.selection);
  const lutStatus = useEditor((s) => s.lutStatus);
  const picking = useEditor((s) => s.picking);
  const player = useEditor((s) => s.player);
  const maskEditing = useEditor((s) => s.maskEditing);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<PreviewEngine | null>(null);
  const [fit, setFit] = useState({ w: 0, h: 0 });
  const [snap, setSnap] = useState<SnapLines>({ x: null, y: null });

  const comp = useMemo(() => buildComposition(doc), [doc]);
  const sources = useMemo(() => {
    const m = new Map<string, PreviewSource>();
    for (const a of doc.assets) {
      const st = status[a.id];
      const offline = !!st?.offline;
      const usable = a.proxyPath && st?.proxy !== 'running' ? a.proxyPath : a.localPath;
      const v = st?.variants ?? {};
      const ready = (k: keyof typeof v) => (v[k]?.state === 'ready' && v[k]?.path ? backend.mediaUrl(v[k]!.path!) : null);
      const denoisedUrls: PreviewSource['denoisedUrls'] = {};
      for (const level of [1, 2, 3] as const) {
        const u = ready(`denoise${level}`);
        if (u) denoisedUrls[level] = u;
      }
      const rev = v.reverse;
      m.set(a.id, {
        url: offline ? null : backend.mediaUrl(usable),
        reversedUrl: offline ? null : ready('reverse'),
        denoisedUrls: offline ? {} : denoisedUrls,
        offline,
        pending: st?.proxy === 'running' ? `Building preview copy… ${Math.round((st.proxyProgress ?? 0) * 100)}%` : null,
        reversePending:
          rev?.state === 'running'
            ? `Building the reversed copy… ${Math.round(rev.progress * 100)}%`
            : rev?.state === 'failed'
              ? `Reversed copy failed: ${rev.error ?? 'unknown error'}`
              : null,
        width: a.width,
        height: a.height,
        name: a.name,
      });
    }
    return m;
    // Progress changes shouldn't rebuild media elements; only url/offline/pending state (reverse progress is cheap to redraw).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    doc.assets,
    Object.entries(status)
      .map(([k, v]) => `${k}:${v.offline}:${v.proxy}:${Object.entries(v.variants ?? {}).map(([n, x]) => `${n}=${x?.state}${n === 'reverse' && x?.state === 'running' ? Math.round(x.progress * 20) : ''}`).join(',')}`)
      .join('|'),
  ]);

  useEffect(() => {
    const engine = new PreviewEngine(canvasRef.current!, (msg) => toast('error', msg));
    engine.onFrame = (f) => playheadStore.set({ frame: f });
    engine.onPlayState = (p) => store.set({ playing: p });
    engineRef.current = engine;
    attachEngine(engine);
    return () => {
      attachEngine(null);
      engine.destroy();
      engineRef.current = null;
    };
  }, []);

  useEffect(() => {
    const e = engineRef.current;
    if (!e) return;
    e.setComposition(comp, sources);
    if (!e.isPlaying) e.seek(playheadStore.get().frame);
  }, [comp, sources]);

  // Fit the canvas into the stage at the project aspect ratio (leaving room for rulers).
  useEffect(() => {
    const stage = stageRef.current!;
    const ro = new ResizeObserver(() => {
      const r = stage.getBoundingClientRect();
      const pad = 36;
      const ar = comp.width / comp.height;
      let w = Math.max(0, r.width - pad);
      let h = w / ar;
      if (h > r.height - pad) {
        h = Math.max(0, r.height - pad);
        w = h * ar;
      }
      setFit({ w: Math.floor(w), h: Math.floor(h) });
    });
    ro.observe(stage);
    return () => ro.disconnect();
  }, [comp.width, comp.height]);

  // Zoom: 100% shows one project pixel per screen pixel.
  const dpr = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1;
  const size = player.zoom > 0 ? { w: Math.round((comp.width * player.zoom) / dpr), h: Math.round((comp.height * player.zoom) / dpr) } : fit;
  const scale = size.w / comp.width;

  useEffect(() => {
    if (size.w > 0) engineRef.current?.resize(size.w * (player.half ? 0.5 : 1), size.h * (player.half ? 0.5 : 1));
  }, [size.w, size.h, player.half]);

  // LUT tables load in the background; hand them over whenever one becomes ready.
  useEffect(() => {
    engineRef.current?.setLuts(new Map(lutTables));
  }, [lutStatus]);

  useEffect(() => {
    if (!picking) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        stopPicking();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [picking]);

  const toProject = (e: { clientX: number; clientY: number }): Pt => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * comp.width, y: ((e.clientY - r.top) / r.height) * comp.height };
  };

  const onCanvasPointer = (e: RPointerEvent) => {
    if (e.button !== 0) return;
    const p = toProject(e);
    if (picking) {
      pickKeyColorAt(p.x, p.y);
      return;
    }
    const hit = engineRef.current?.hitTest(p.x, p.y) ?? null;
    select(hit ? { kind: hit.kind, id: hit.id } : null);
  };

  const guides = player.rulers ? player.guides : { x: [], y: [] };
  const maskClip = !playing && !picking && selection?.kind === 'clip' && maskEditing === selection.id ? doc.clips.find((c) => c.id === selection.id && c.mask) : undefined;

  return (
    <section className="preview panel" aria-label="Preview">
      <div className={`stage${player.zoom > 0 ? ' zoomed' : ''}`} ref={stageRef}>
        <div className={`canvas-wrap${picking ? ' picking' : ''}`} style={{ width: size.w, height: size.h }}>
          <canvas
            ref={canvasRef}
            className="preview-canvas"
            style={{ width: size.w, height: size.h }}
            onPointerDown={onCanvasPointer}
            role="img"
            aria-label={`Preview canvas, ${comp.width} by ${comp.height}`}
          />
          {player.safeZone && <SafeZone />}
          {player.rulers && <Guides comp={comp} scale={scale} toProject={toProject} />}
          {(snap.x !== null || snap.y !== null) && (
            <div className="snap-lines" aria-hidden="true">
              {snap.x !== null && <span className="snap-line v" style={{ left: snap.x * scale }} />}
              {snap.y !== null && <span className="snap-line h" style={{ top: snap.y * scale }} />}
            </div>
          )}
          {picking && (
            <div className="pick-hint" role="status">
              Click the colour to remove · Esc to cancel
            </div>
          )}
          {maskClip ? (
            <MaskHandles clip={maskClip} engine={engineRef.current} scale={scale} toProject={toProject} />
          ) : (
            !playing &&
            selection &&
            !picking && (
              <div className="sel-layer">
                <SelectionBox comp={comp} scale={scale} engine={engineRef.current} toProject={toProject} guides={guides} onSnap={setSnap} />
              </div>
            )
          )}
          {player.rulers && <Rulers comp={comp} scale={scale} toProject={toProject} />}
          {comp.durationTicks === 0 && (
            <div className="stage-empty">
              <p>Your canvas is empty.</p>
              <p>Add media from the library to start.</p>
            </div>
          )}
        </div>
      </div>
      <Transport fps={comp.fps} duration={comp.durationTicks} playing={playing} player={player} />
    </section>
  );
}

function Transport({ fps, duration, playing, player }: { fps: number; duration: number; playing: boolean; player: PlayerView }) {
  const ph = usePlayhead();
  return (
    <div className="transport" role="toolbar" aria-label="Playback">
      <span className="tc" aria-live="off">
        <strong>{formatTimecode(Math.floor(ph), fps)}</strong>
        <span className="tc-sep">/</span>
        {formatTimecode(duration, fps)}
      </span>
      <div className="transport-buttons">
        <button className="icon-btn" onClick={() => seek(0)} aria-label="Go to start" title="Go to start (Home)">
          <IconToStart />
        </button>
        <button className="icon-btn" onClick={() => jumpEdit(-1)} aria-label="Previous edit point" title="Previous edit point (Up)">
          <IconStepBack />
        </button>
        <button className="icon-btn" onClick={() => stepFrames(-1)} aria-label="Back one frame" title="Back one frame (Left)">
          ‹
        </button>
        <button className="play-btn" onClick={togglePlay} aria-label={playing ? 'Pause' : 'Play'} title="Play / pause (Space)" disabled={duration === 0}>
          {playing ? <IconPause size={20} /> : <IconPlay size={20} />}
        </button>
        <button className="icon-btn" onClick={() => stepFrames(1)} aria-label="Forward one frame" title="Forward one frame (Right)">
          ›
        </button>
        <button className="icon-btn" onClick={() => jumpEdit(1)} aria-label="Next edit point" title="Next edit point (Down)">
          <IconStepFwd />
        </button>
        <button className="icon-btn" onClick={() => seek(duration)} aria-label="Go to end" title="Go to end (End)">
          <IconToEnd />
        </button>
      </div>
      <div className="player-tools">
        <select
          className="mini-select"
          aria-label="Preview quality"
          title="Performance draws the preview at half resolution for smoother playback. Exports are always full quality."
          value={player.half ? 'half' : 'full'}
          onChange={(e) => setPlayerView({ half: e.target.value === 'half' })}
        >
          <option value="full">Full quality</option>
          <option value="half">Performance</option>
        </select>
        <select className="mini-select" aria-label="Preview zoom" value={player.zoom} onChange={(e) => setPlayerView({ zoom: Number(e.target.value) })}>
          {ZOOMS.map((z) => (
            <option key={z.value} value={z.value}>
              {z.label}
            </option>
          ))}
        </select>
        <button
          className={`icon-btn small${player.rulers ? ' on' : ''}`}
          aria-pressed={player.rulers}
          onClick={() => setPlayerView({ rulers: !player.rulers })}
          aria-label="Rulers and guides"
          title="Rulers and guides: drag from a ruler to add a guide, drag a guide off the canvas to remove it"
        >
          <IconRuler size={16} />
        </button>
        <button className={`icon-btn small${player.safeZone ? ' on' : ''}`} aria-pressed={player.safeZone} onClick={() => setPlayerView({ safeZone: !player.safeZone })} aria-label="Safe zone" title="Show the title-safe area and centre lines">
          <IconSafeZone size={16} />
        </button>
        <span className="tc-frames" title="Playhead in frames">
          {Math.floor(ph)}f
        </span>
      </div>
    </div>
  );
}

// ───────────────────────────── geometry helpers ─────────────────────────────

const rad = (d: number) => (d * Math.PI) / 180;
const rotate = (p: Pt, deg: number): Pt => {
  const a = rad(deg);
  return { x: p.x * Math.cos(a) - p.y * Math.sin(a), y: p.x * Math.sin(a) + p.y * Math.cos(a) };
};

/** Move by `d` along one axis so that one of `edges` lands on one of `targets` (within `tol`). */
function snapAxis(edges: number[], d: number, targets: number[], tol: number): { d: number; line: number | null } {
  let best: { d: number; line: number } | null = null;
  let bestDist = tol;
  for (const e of edges)
    for (const t of targets) {
      const dist = Math.abs(e + d - t);
      if (dist < bestDist) {
        bestDist = dist;
        best = { d: t - e, line: t };
      }
    }
  return best ?? { d, line: null };
}

/** Rotation snaps to the nearest quarter turn within 3°; Shift steps by 15°. */
const snapAngle = (deg: number, shift: boolean) => {
  if (shift) return Math.round(deg / 15) * 15;
  const q = Math.round(deg / 90) * 90;
  return Math.abs(deg - q) < 3 ? q : Math.round(deg * 10) / 10;
};

function boxStyle(r: Rect, s: number) {
  return { left: r.x * s, top: r.y * s, width: r.w * s, height: r.h * s };
}

/** Drag helper: calls `move` with each pointer event until the button is released. */
function dragWith(e: RPointerEvent, move: (ev: PointerEvent) => void, end?: () => void) {
  e.preventDefault();
  e.stopPropagation();
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    end?.();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

// ───────────────────────────── selection ─────────────────────────────

/**
 * Selection outline: drag to move (snapping to the canvas edges, centre and guides; Alt turns
 * snapping off), corner handles to scale, the round handle below to rotate. The inspector fields
 * are the keyboard alternative.
 */
function SelectionBox({
  comp,
  scale,
  engine,
  toProject,
  guides,
  onSnap,
}: {
  comp: Composition;
  scale: number;
  engine: PreviewEngine | null;
  toProject: (e: { clientX: number; clientY: number }) => Pt;
  guides: { x: number[]; y: number[] };
  onSnap: (s: SnapLines) => void;
}) {
  const doc = useEditor(docOf)!;
  const sel = useEditor((s) => s.selection)!;
  const ph = usePlayhead();
  const f = Math.floor(ph);
  const W = comp.width;
  const H = comp.height;
  const xs = [0, W / 2, W, ...guides.x];
  const ys = [0, H / 2, H, ...guides.y];
  const tol = SNAP_PX / scale;

  if (sel.kind === 'text' || sel.kind === 'caption') {
    const o = comp.overlays.find((x) => x.id === sel.id);
    const rect = o && isActive(o, f) && engine ? engine.textBox(o.id) : null;
    if (!rect) return null;
    if (sel.kind === 'caption') return <div className="sel-box static" style={boxStyle(rect, scale)} aria-hidden="true" />;
    const text = doc.textOverlays.find((t) => t.id === sel.id);
    if (!text) return null;
    const startDrag = (e: RPointerEvent, mode: 'move' | 'scale') => {
      const p0 = toProject(e);
      const key = `canvas:${mode}:${sel.id}:${Date.now()}`;
      dragWith(
        e,
        (ev) => {
          const p = toProject(ev);
          let dx = p.x - p0.x;
          let dy = p.y - p0.y;
          if (mode === 'move') {
            const sx = ev.altKey ? { d: dx, line: null } : snapAxis([rect.x, rect.x + rect.w / 2, rect.x + rect.w], dx, xs, tol);
            const sy = ev.altKey ? { d: dy, line: null } : snapAxis([rect.y, rect.y + rect.h / 2, rect.y + rect.h], dy, ys, tol);
            dx = sx.d;
            dy = sy.d;
            onSnap({ x: sx.line, y: sy.line });
            apply('Move text', (d) => ops.updateText(d, text.id, { x: text.x + dx / W, y: text.y + dy / H }), key);
          } else {
            const k = Math.max(0.1, (rect.w + dx * 2) / rect.w);
            apply('Resize text', (d) => ops.updateText(d, text.id, { style: { fontSize: Math.round(text.style.fontSize * k) } }), key);
          }
        },
        () => onSnap({ x: null, y: null }),
      );
    };
    return (
      <div className="sel-box" style={boxStyle(rect, scale)} onPointerDown={(e) => startDrag(e, 'move')} aria-hidden="true">
        {(['nw', 'ne', 'sw', 'se'] as const).map((c) => (
          <span key={c} className={`handle ${c}`} onPointerDown={(e) => startDrag(e, 'scale')} />
        ))}
      </div>
    );
  }

  if (sel.kind !== 'clip') return null;
  const clip = doc.clips.find((c) => c.id === sel.id);
  const layer = comp.video.find((v) => v.clipId === sel.id);
  if (!clip || !layer || !isActive(layer, f)) return null;
  const fr: ClipFrame = engine?.clipFrame(clip.id) ?? { cx: layer.rect.x + layer.rect.w / 2, cy: layer.rect.y + layer.rect.h / 2, w: layer.size.w, h: layer.size.h, rotation: layer.rotation };
  const bbox = engine?.clipBox(clip.id) ?? layer.rect;
  // Animated properties get a keyframe at the playhead; others change their fixed value.
  const at = clipFrameAtPlayhead(clip) ?? undefined;
  const v0 = { x: ops.propValueAt(clip, 'x', at ?? 0), y: ops.propValueAt(clip, 'y', at ?? 0), scale: ops.propValueAt(clip, 'scale', at ?? 0), rotation: ops.propValueAt(clip, 'rotation', at ?? 0) };
  const key = (mode: string) => `canvas:${mode}:${clip.id}:${Date.now()}`;
  const centre: Pt = { x: fr.cx, y: fr.cy };

  const startMove = (e: RPointerEvent) => {
    const p0 = toProject(e);
    const k = key('move');
    dragWith(
      e,
      (ev) => {
        const p = toProject(ev);
        const sx = ev.altKey ? { d: p.x - p0.x, line: null } : snapAxis([bbox.x, bbox.x + bbox.w / 2, bbox.x + bbox.w], p.x - p0.x, xs, tol);
        const sy = ev.altKey ? { d: p.y - p0.y, line: null } : snapAxis([bbox.y, bbox.y + bbox.h / 2, bbox.y + bbox.h], p.y - p0.y, ys, tol);
        onSnap({ x: sx.line, y: sy.line });
        apply('Move clip on canvas', (d) => ops.updateClip(d, clip.id, { transform: { x: v0.x + sx.d / W, y: v0.y + sy.d / H } }, at), k);
      },
      () => onSnap({ x: null, y: null }),
    );
  };
  const startScale = (e: RPointerEvent) => {
    const p0 = toProject(e);
    const d0 = Math.max(1, Math.hypot(p0.x - centre.x, p0.y - centre.y));
    const k = key('scale');
    dragWith(e, (ev) => {
      const p = toProject(ev);
      const f2 = Math.hypot(p.x - centre.x, p.y - centre.y) / d0;
      apply('Scale clip', (d) => ops.updateClip(d, clip.id, { transform: { scale: Math.max(0.05, v0.scale * f2) } }, at), k);
    });
  };
  const startRotate = (e: RPointerEvent) => {
    const p0 = toProject(e);
    const a0 = Math.atan2(p0.y - centre.y, p0.x - centre.x);
    const k = key('rotate');
    dragWith(e, (ev) => {
      const p = toProject(ev);
      let delta = ((Math.atan2(p.y - centre.y, p.x - centre.x) - a0) * 180) / Math.PI;
      delta = ((((delta + 180) % 360) + 360) % 360) - 180;
      apply('Rotate', (d) => ops.updateClip(d, clip.id, { transform: { rotation: snapAngle(v0.rotation + delta, ev.shiftKey) } }, at), k);
    });
  };

  // The rotate handle sits below the picture (CapCut's place), kept inside the visible canvas.
  const below = rotate({ x: 0, y: fr.h / 2 + 26 / scale }, fr.rotation);
  const hx = Math.min(W * scale - 14, Math.max(14, (centre.x + below.x) * scale));
  const hy = Math.min(H * scale - 14, Math.max(14, (centre.y + below.y) * scale));
  return (
    <>
      <div
        className="sel-box"
        style={{ left: (fr.cx - fr.w / 2) * scale, top: (fr.cy - fr.h / 2) * scale, width: fr.w * scale, height: fr.h * scale, transform: fr.rotation ? `rotate(${fr.rotation}deg)` : undefined }}
        onPointerDown={startMove}
        aria-hidden="true"
      >
        {(['nw', 'ne', 'sw', 'se'] as const).map((c) => (
          <span key={c} className={`handle ${c}`} onPointerDown={startScale} />
        ))}
      </div>
      <span className="rot-handle" style={{ left: hx, top: hy }} onPointerDown={startRotate} title="Drag to rotate (Shift: 15° steps)" aria-hidden="true">
        <IconRotate size={13} />
      </span>
    </>
  );
}

// ───────────────────────────── mask handles ─────────────────────────────

/**
 * The mask outline and handles while the Mask panel is open: drag the centre to move, the side
 * dots to resize, the top dot to rotate and the bottom arrow to feather.
 */
function MaskHandles({ clip, engine, scale, toProject }: { clip: Clip; engine: PreviewEngine | null; scale: number; toProject: (e: { clientX: number; clientY: number }) => Pt }) {
  usePlayhead();
  const fr = engine?.clipFrame(clip.id) ?? null;
  const mask = clip.mask;
  if (!fr || !mask) return null;
  const W = fr.w;
  const H = fr.h;
  const rot = fr.rotation + mask.rotation;
  const c = rotate({ x: (mask.x - 0.5) * W, y: (mask.y - 0.5) * H }, fr.rotation);
  const mc: Pt = { x: fr.cx + c.x, y: fr.cy + c.y };
  const band = mask.shape === 'linear' || mask.shape === 'mirror';
  const rw = mask.width * W * scale;
  const rh = mask.shape === 'linear' ? 0 : mask.height * H * scale;
  const L = 4 * Math.hypot(W, H) * scale;
  const featherY = rh / 2 + 18 + mask.feather * 40;
  const key = (m: string) => `canvas:mask-${m}:${clip.id}:${Date.now()}`;
  const set = (label: string, patch: Partial<Mask>, k: string) => apply(label, (d) => ops.updateClip(d, clip.id, { mask: patch }), k);
  /** Pointer position in the mask's own axes (project pixels from its centre). */
  const local = (ev: PointerEvent) => {
    const p = toProject(ev);
    return rotate({ x: p.x - mc.x, y: p.y - mc.y }, -rot);
  };
  const startMove = (e: RPointerEvent) => {
    const p0 = toProject(e);
    const k = key('move');
    dragWith(e, (ev) => {
      const p = toProject(ev);
      const d = rotate({ x: p.x - p0.x, y: p.y - p0.y }, -fr.rotation);
      set('Move mask', { x: mask.x + d.x / W, y: mask.y + d.y / H }, k);
    });
  };
  const startSize = (axis: 'w' | 'h') => (e: RPointerEvent) => {
    const k = key(axis);
    dragWith(e, (ev) => {
      const l = local(ev);
      if (axis === 'w') set('Mask size', { width: Math.min(3, Math.max(0.01, (2 * Math.abs(l.x)) / W)) }, k);
      else set('Mask size', { height: Math.min(3, Math.max(0.01, (2 * Math.abs(l.y)) / H)) }, k);
    });
  };
  const startRotate = (e: RPointerEvent) => {
    const k = key('rot');
    dragWith(e, (ev) => {
      const p = toProject(ev);
      const deg = (Math.atan2(p.y - mc.y, p.x - mc.x) * 180) / Math.PI + 90 - fr.rotation;
      set('Rotate mask', { rotation: snapAngle(((((deg + 180) % 360) + 360) % 360) - 180, ev.shiftKey) }, k);
    });
  };
  const startFeather = (e: RPointerEvent) => {
    const k = key('feather');
    dragWith(e, (ev) => {
      const l = local(ev);
      set('Mask feather', { feather: Math.min(1, Math.max(0, (l.y * scale - rh / 2 - 18) / 40)) }, k);
    });
  };
  return (
    <svg className="mask-handles" aria-hidden="true">
      <g transform={`translate(${mc.x * scale} ${mc.y * scale}) rotate(${rot})`}>
        {mask.shape === 'rectangle' && <rect className="mask-outline" x={-rw / 2} y={-rh / 2} width={rw} height={rh} rx={(mask.roundness * Math.min(rw, rh)) / 2} />}
        {mask.shape === 'ellipse' && <ellipse className="mask-outline" rx={rw / 2} ry={rh / 2} />}
        {(mask.shape === 'star' || mask.shape === 'heart' || mask.shape === 'text') && <rect className="mask-outline dashed" x={-rw / 2} y={-rh / 2} width={rw} height={rh} />}
        {mask.shape === 'linear' && <line className="mask-outline" x1={-L} x2={L} y1={0} y2={0} />}
        {mask.shape === 'mirror' && (
          <>
            <line className="mask-outline" x1={-L} x2={L} y1={-rh / 2} y2={-rh / 2} />
            <line className="mask-outline" x1={-L} x2={L} y1={rh / 2} y2={rh / 2} />
          </>
        )}
        <line className="mask-stem" x1={0} x2={0} y1={-rh / 2} y2={-rh / 2 - 22} />
        <circle className="mask-handle centre" r={7} onPointerDown={startMove}>
          <title>Drag to move the mask</title>
        </circle>
        {!band && (
          <circle className="mask-handle" cx={rw / 2} cy={0} r={5.5} onPointerDown={startSize('w')}>
            <title>Drag to change the width</title>
          </circle>
        )}
        {mask.shape !== 'linear' && (
          <circle className="mask-handle" cx={0} cy={rh / 2} r={5.5} onPointerDown={startSize('h')}>
            <title>{mask.shape === 'mirror' ? 'Drag to change the band thickness' : 'Drag to change the height'}</title>
          </circle>
        )}
        <circle className="mask-handle rot" cx={0} cy={-rh / 2 - 22} r={6} onPointerDown={startRotate}>
          <title>Drag to rotate the mask (Shift: 15° steps)</title>
        </circle>
        <g className="mask-handle feather" transform={`translate(0 ${featherY})`} onPointerDown={startFeather}>
          <title>Drag to feather the edge</title>
          <circle r={7} />
          <path d="M0 -4v8M-3 1l3 3 3-3" />
        </g>
      </g>
    </svg>
  );
}

// ───────────────────────────── rulers, guides, safe zone ─────────────────────────────

/** Ruler spacing: the smallest "nice" step whose labels are at least 56 screen pixels apart. */
function rulerStep(scale: number): number {
  for (const s of [10, 20, 50, 100, 200, 250, 500, 1000, 2000]) if (s * scale >= 56) return s;
  return 5000;
}

function Rulers({ comp, scale, toProject }: { comp: Composition; scale: number; toProject: (e: { clientX: number; clientY: number }) => Pt }) {
  const W = comp.width;
  const H = comp.height;
  const step = rulerStep(scale);
  const minor = step / 5;
  const ticks = (len: number) => {
    const out: Array<{ v: number; major: boolean }> = [];
    for (let v = 0; v <= len + 1e-6; v += minor) out.push({ v, major: Math.abs(v / step - Math.round(v / step)) < 1e-6 });
    return out;
  };
  // Drag out of a ruler to make a guide; let go off the canvas to cancel.
  const startGuide = (axis: 'x' | 'y') => (e: RPointerEvent) => {
    if (e.button !== 0) return;
    let pos: number | null = null;
    dragWith(
      e,
      (ev) => {
        const p = toProject(ev);
        const v = axis === 'x' ? p.x : p.y;
        pos = v >= 0 && v <= (axis === 'x' ? W : H) ? Math.round(v) : null;
        store.set({ guideDraft: pos === null ? null : { axis, v: pos } });
      },
      () => {
        store.set({ guideDraft: null });
        if (pos === null) return;
        const g = store.get().player.guides;
        setPlayerView({ guides: { ...g, [axis]: [...g[axis], pos] } });
      },
    );
  };
  return (
    <>
      <div className="ruler top" style={{ width: W * scale }} onPointerDown={startGuide('y')} title="Drag down to add a horizontal guide">
        <svg width={W * scale} height={16} aria-hidden="true">
          {ticks(W).map((t) => (
            <g key={t.v}>
              <line x1={t.v * scale + 0.5} x2={t.v * scale + 0.5} y1={t.major ? 3 : 11} y2={16} />
              {t.major && t.v < W && (
                <text x={t.v * scale + 3} y={9}>
                  {t.v}
                </text>
              )}
            </g>
          ))}
        </svg>
      </div>
      <div className="ruler left" style={{ height: H * scale }} onPointerDown={startGuide('x')} title="Drag right to add a vertical guide">
        <svg width={16} height={H * scale} aria-hidden="true">
          {ticks(H).map((t) => (
            <g key={t.v}>
              <line y1={t.v * scale + 0.5} y2={t.v * scale + 0.5} x1={t.major ? 3 : 11} x2={16} />
              {t.major && t.v < H && (
                <text x={9} y={t.v * scale + 3} transform={`rotate(-90 9 ${t.v * scale + 3})`} textAnchor="end">
                  {t.v}
                </text>
              )}
            </g>
          ))}
        </svg>
      </div>
      <button
        className="ruler-corner"
        onClick={() => setPlayerView({ guides: { x: [], y: [] } })}
        aria-label="Clear all guides"
        title="Clear all guides"
      />
    </>
  );
}

function Guides({ comp, scale, toProject }: { comp: Composition; scale: number; toProject: (e: { clientX: number; clientY: number }) => Pt }) {
  const guides = useEditor((s) => s.player.guides);
  const draft = useEditor((s) => s.guideDraft);
  // Drag a guide to move it; let go off the canvas to remove it.
  const startMove = (axis: 'x' | 'y', i: number) => (e: RPointerEvent) => {
    let off = false;
    dragWith(
      e,
      (ev) => {
        const p = toProject(ev);
        const v = axis === 'x' ? p.x : p.y;
        off = v < 0 || v > (axis === 'x' ? comp.width : comp.height);
        (e.target as HTMLElement).classList.toggle('removing', off);
        if (off) return;
        const g = store.get().player.guides;
        const list = [...g[axis]];
        list[i] = Math.round(v);
        setPlayerView({ guides: { ...g, [axis]: list } });
      },
      () => {
        if (!off) return;
        const g = store.get().player.guides;
        setPlayerView({ guides: { ...g, [axis]: g[axis].filter((_, j) => j !== i) } });
      },
    );
  };
  return (
    <div className="guides">
      {guides.x.map((v, i) => (
        <span key={`x${i}`} className="guide v" style={{ left: v * scale }} onPointerDown={startMove('x', i)} title={`Guide at x = ${v} px · drag off the canvas to remove`} />
      ))}
      {guides.y.map((v, i) => (
        <span key={`y${i}`} className="guide h" style={{ top: v * scale }} onPointerDown={startMove('y', i)} title={`Guide at y = ${v} px · drag off the canvas to remove`} />
      ))}
      {draft && <span className={`guide draft ${draft.axis === 'x' ? 'v' : 'h'}`} style={draft.axis === 'x' ? { left: draft.v * scale } : { top: draft.v * scale }} />}
    </div>
  );
}

function SafeZone() {
  return (
    <div className="safe-zone" aria-hidden="true">
      <span className="sz-action" />
      <span className="sz-title" />
      <span className="sz-h" />
      <span className="sz-v" />
    </div>
  );
}
