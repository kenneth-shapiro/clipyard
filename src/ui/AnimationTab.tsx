/**
 * The clip inspector's Animation tab (CapCut's): In / Out / Combo galleries of preset animations,
 * each tile showing its motion on hover, and a Duration slider for the chosen one.
 */
import { useRef, useState } from 'react';
import { presetsFor, previewFrames, type AnimPreset } from '../model/animations';
import * as ops from '../model/ops';
import type { AnimSlot, Clip } from '../model/types';
import { apply } from '../state/store';
import { SliderField } from './fields';

const SLOTS: ReadonlyArray<{ id: AnimSlot; label: string }> = [
  { id: 'in', label: 'In' },
  { id: 'out', label: 'Out' },
  { id: 'combo', label: 'Combo' },
];
let lastSlot: AnimSlot = 'in';

/** The preset's motion on a small picture: an In plays then holds, an Out holds then plays. */
function keyframesFor(p: AnimPreset): Keyframe[] {
  const frames = previewFrames(p);
  const span = p.slot === 'combo' ? 1 : 0.7;
  const lead = p.slot === 'out' ? 1 - span : 0;
  const css = (f: (typeof frames)[number]) => ({
    transform: `translate(${(f.dx * 100).toFixed(2)}%, ${(f.dy * 100).toFixed(2)}%) rotate(${f.rotation.toFixed(2)}deg) scale(${f.scale.toFixed(4)})`,
    opacity: Math.max(0, Math.min(1, f.opacity)),
  });
  const out: Keyframe[] = frames.map((f) => ({ offset: lead + f.u * span, ...css(f) }));
  if (lead > 0) out.unshift({ offset: 0, ...css(frames[0]) });
  if (lead + span < 1) out.push({ offset: 1, ...css(frames[frames.length - 1]) });
  return out;
}

function AnimTile({ preset, on, onApply }: { preset: AnimPreset; on: boolean; onApply: () => void }) {
  const stage = useRef<HTMLSpanElement>(null);
  const running = useRef<Animation | null>(null);
  const play = () => {
    const el = stage.current;
    if (!el || typeof el.animate !== 'function') return;
    running.current?.cancel();
    running.current = el.animate(keyframesFor(preset), { duration: preset.slot === 'combo' ? 1800 : 1300, iterations: Infinity });
  };
  const stop = () => {
    running.current?.cancel();
    running.current = null;
  };
  return (
    <li className={`tile${on ? ' on' : ''}`}>
      <button
        className="tile-main"
        onClick={onApply}
        onPointerEnter={play}
        onPointerLeave={stop}
        onFocus={play}
        onBlur={stop}
        aria-label={`${on ? 'Selected: ' : 'Use '}${preset.name}`}
        aria-pressed={on}
        title={preset.name}
        data-anim={preset.id}
      >
        <span className="tile-thumb anim-thumb" aria-hidden="true">
          <span className="anim-stage" ref={stage}>
            <span className="anim-pic" />
          </span>
        </span>
        <span className="tile-name">{preset.name}</span>
      </button>
    </li>
  );
}

export function AnimationTab({ clip, fps }: { clip: Clip; fps: number }) {
  const [slot, setSlot] = useState<AnimSlot>(lastSlot);
  const choose = (s: AnimSlot) => {
    lastSlot = s;
    setSlot(s);
  };
  const current = clip.anim[slot];
  const dur = ops.clipDuration(clip);
  const set = (kind: string | null) =>
    apply(kind ? (current ? 'Change animation' : 'Add animation') : 'Remove animation', (d) => ops.setClipAnimation(d, clip.id, slot, kind ? { kind } : null));
  return (
    <>
      <div className="sub-tabs" role="tablist" aria-label="Animation">
        {SLOTS.map((s) => (
          <button key={s.id} role="tab" id={`anim-${s.id}`} aria-selected={slot === s.id} className={slot === s.id ? 'on' : ''} onClick={() => choose(s.id)}>
            {s.label}
            {clip.anim[s.id] && <span className="sub-dot" aria-label="(on)" />}
          </button>
        ))}
      </div>
      <div role="tabpanel" aria-labelledby={`anim-${slot}`} className="anim-panel">
        <ul className="gallery anim-gallery" aria-label={`${SLOTS.find((s) => s.id === slot)!.label} animations`}>
          <li className={`tile${current ? '' : ' on'}`}>
            <button className="tile-main" onClick={() => set(null)} aria-pressed={!current} aria-label="No animation" title="None">
              <span className="tile-thumb anim-thumb" aria-hidden="true">
                <span className="anim-none">⊘</span>
              </span>
              <span className="tile-name">None</span>
            </button>
          </li>
          {presetsFor(slot).map((p) => (
            <AnimTile key={p.id} preset={p} on={current?.kind === p.id} onApply={() => set(p.id)} />
          ))}
        </ul>
        {current && (
          <SliderField
            label="Duration"
            value={Math.min(current.durationTicks, dur) / fps}
            min={1 / fps}
            max={dur / fps}
            step={1 / fps}
            unit="s"
            onChange={(v) =>
              apply('Animation length', (d) => ops.setClipAnimation(d, clip.id, slot, { kind: current.kind, durationTicks: Math.max(1, Math.round(v * fps)) }), `clip:${clip.id}:anim-${slot}`)
            }
          />
        )}
        <p className="panel-hint">
          {slot === 'combo'
            ? 'A combo plays from the start of the clip and replaces its In and Out animations.'
            : `${slot === 'in' ? 'In plays at the start of the clip' : 'Out plays at the end of the clip'}; a clip can have both. Choosing one removes a combo.`}{' '}
          Hover a tile to see it move.
        </p>
      </div>
    </>
  );
}
