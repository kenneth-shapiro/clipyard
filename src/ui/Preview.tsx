import { useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { buildComposition, isActive, type Composition } from '../model/composition';
import * as ops from '../model/ops';
import { formatTimecode } from '../model/ticks';
import { backend } from '../platform/backend';
import { PreviewEngine, type PreviewSource } from '../render/previewEngine';
import { apply, attachEngine, docOf, jumpEdit, playheadStore, seek, select, stepFrames, store, togglePlay, toast, useEditor, usePlayhead } from '../state/store';
import { IconPause, IconPlay, IconStepBack, IconStepFwd, IconToEnd, IconToStart } from './icons';

export function Preview() {
  const doc = useEditor(docOf)!;
  const status = useEditor((s) => s.assetStatus);
  const playing = useEditor((s) => s.playing);
  const selection = useEditor((s) => s.selection);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<PreviewEngine | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });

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

  // Fit the canvas into the stage at the project aspect ratio.
  useEffect(() => {
    const stage = stageRef.current!;
    const ro = new ResizeObserver(() => {
      const r = stage.getBoundingClientRect();
      const ar = comp.width / comp.height;
      let w = r.width;
      let h = w / ar;
      if (h > r.height) {
        h = r.height;
        w = h * ar;
      }
      setSize({ w: Math.floor(w), h: Math.floor(h) });
    });
    ro.observe(stage);
    return () => ro.disconnect();
  }, [comp.width, comp.height]);

  useEffect(() => {
    if (size.w > 0) engineRef.current?.resize(size.w, size.h);
  }, [size]);

  const toProject = (e: { clientX: number; clientY: number }) => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * comp.width, y: ((e.clientY - r.top) / r.height) * comp.height };
  };

  const onCanvasPointer = (e: RPointerEvent) => {
    if (e.button !== 0) return;
    const p = toProject(e);
    const hit = engineRef.current?.hitTest(p.x, p.y) ?? null;
    select(hit ? { kind: hit.kind, id: hit.id } : null);
  };

  return (
    <section className="preview panel" aria-label="Preview">
      <div className="stage" ref={stageRef}>
        <div className="canvas-wrap" style={{ width: size.w, height: size.h }}>
          <canvas
            ref={canvasRef}
            className="preview-canvas"
            style={{ width: size.w, height: size.h }}
            onPointerDown={onCanvasPointer}
            role="img"
            aria-label={`Preview canvas, ${comp.width} by ${comp.height}`}
          />
          {!playing && selection && (
            <div className="sel-layer">
              <SelectionBox comp={comp} scale={size.w / comp.width} engine={engineRef.current} />
            </div>
          )}
          {comp.durationTicks === 0 && (
            <div className="stage-empty">
              <p>Your canvas is empty.</p>
              <p>Add media from the library to start.</p>
            </div>
          )}
        </div>
      </div>
      <Transport fps={comp.fps} duration={comp.durationTicks} playing={playing} />
    </section>
  );
}

function Transport({ fps, duration, playing }: { fps: number; duration: number; playing: boolean }) {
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
      <span className="tc-frames" title="Playhead in frames">
        frame {Math.floor(ph)}
      </span>
    </div>
  );
}

/** Selection outline with drag-to-move and corner drag-to-scale (inspector fields are the keyboard alternative). */
function SelectionBox({ comp, scale, engine }: { comp: Composition; scale: number; engine: PreviewEngine | null }) {
  const doc = useEditor(docOf)!;
  const sel = useEditor((s) => s.selection)!;
  const ph = usePlayhead();
  const f = Math.floor(ph);
  let rect: { x: number; y: number; w: number; h: number } | null = null;
  if (sel.kind === 'clip') {
    const l = comp.video.find((v) => v.clipId === sel.id);
    if (l && isActive(l, f)) rect = l.rect;
  } else {
    const o = comp.overlays.find((x) => x.id === sel.id);
    if (o && isActive(o, f) && engine) rect = engine.textBox(o.id);
  }
  if (!rect || sel.kind === 'caption') return rect ? <div className="sel-box static" style={boxStyle(rect, scale)} aria-hidden="true" /> : null;

  const startDrag = (e: RPointerEvent, mode: 'move' | 'scale') => {
    e.preventDefault();
    e.stopPropagation();
    const sx = e.clientX;
    const sy = e.clientY;
    const key = `canvas:${mode}:${sel.id}:${Date.now()}`;
    const clip = sel.kind === 'clip' ? doc.clips.find((c) => c.id === sel.id) : null;
    const text = sel.kind === 'text' ? doc.textOverlays.find((t) => t.id === sel.id) : null;
    const base = rect!;
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - sx) / scale;
      const dy = (ev.clientY - sy) / scale;
      if (clip) {
        if (mode === 'move') {
          apply('Move clip on canvas', (d) => ops.updateClip(d, clip.id, { transform: { x: clip.transform.x + dx / comp.width, y: clip.transform.y + dy / comp.height } }), key);
        } else {
          const k = Math.max(0.05, (base.w + dx * 2) / base.w);
          apply('Scale clip', (d) => ops.updateClip(d, clip.id, { transform: { scale: clip.transform.scale * k } }), key);
        }
      } else if (text) {
        if (mode === 'move') apply('Move text', (d) => ops.updateText(d, text.id, { x: text.x + dx / comp.width, y: text.y + dy / comp.height }), key);
        else {
          const k = Math.max(0.1, (base.w + dx * 2) / base.w);
          apply('Resize text', (d) => ops.updateText(d, text.id, { fontSize: Math.round(text.fontSize * k) }), key);
        }
      }
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  return (
    <div className="sel-box" style={boxStyle(rect, scale)} onPointerDown={(e) => startDrag(e, 'move')} aria-hidden="true">
      {(['nw', 'ne', 'sw', 'se'] as const).map((c) => (
        <span key={c} className={`handle ${c}`} onPointerDown={(e) => startDrag(e, 'scale')} />
      ))}
    </div>
  );
}

function boxStyle(r: { x: number; y: number; w: number; h: number }, s: number) {
  return { left: r.x * s, top: r.y * s, width: r.w * s, height: r.h * s };
}
