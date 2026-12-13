/**
 * The Text inspector, shared by text and captions: the Basic panel (font, size, pattern,
 * case, colour, spacing, alignment, preset styles, then Stroke / Background / Shadow sections you
 * tick on) and the Animation panel (In / Out / Loop galleries with a length slider).
 */
import { useRef, useState, type CSSProperties, type ReactNode } from 'react';
import * as ops from '../model/ops';
import { defaultFontLabel } from './platform';
import { textPresetsFor, textPreviewFrames, type TextAnimPreset } from '../model/textAnimations';
import { DEFAULT_BACKGROUND, DEFAULT_SHADOW, DEFAULT_STROKE, matchesPreset, STYLE_LIMITS, TEXT_PRESETS, type TextPreset } from '../model/textStyle';
import type { TextAnimations, TextAnimSlot, TextStyle } from '../model/types';
import { availableFonts } from '../render/fonts';
import { fontFamily, hexToRgba } from '../render/textRaster';
import { apply, toast } from '../state/store';
import { ColorField, NumberField, Segmented, SliderField } from './fields';
import { loadTextPresets, saveTextPresets, type SavedTextLook } from './prefs';

export type StyleUpdate = (label: string, patch: Partial<TextStyle>, key: string) => void;

/** A section with a tick box in its header (Stroke / Background / Shadow). */
function CheckSection({ title, checked, onToggle, children }: { title: string; checked: boolean; onToggle: (on: boolean) => void; children: ReactNode }) {
  return (
    <div className={`check-section${checked ? ' on' : ''}`}>
      <label className="check-head">
        <input type="checkbox" checked={checked} onChange={(e) => onToggle(e.target.checked)} />
        <span>{title}</span>
      </label>
      {checked && <div className="check-body">{children}</div>}
    </div>
  );
}

/** CSS that approximates a look on a small "Aa" tile. */
export function lookCss(look: Pick<TextStyle, 'color' | 'stroke' | 'shadow' | 'background'>, font = ''): CSSProperties {
  const s: CSSProperties = { color: look.color, fontFamily: fontFamily(font) };
  const shadows: string[] = [];
  // The outline as shadows around the letters (a CSS text stroke would eat into small letters).
  if (look.stroke) {
    const w = Math.max(1, Math.min(2, look.stroke.width / 9));
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      shadows.push(`${(Math.cos(a) * w).toFixed(2)}px ${(Math.sin(a) * w).toFixed(2)}px 0 ${look.stroke.color}`);
    }
  }
  if (look.shadow) {
    const a = (look.shadow.angle * Math.PI) / 180;
    const d = look.shadow.distance / 5;
    shadows.push(`${(Math.cos(a) * d).toFixed(1)}px ${(Math.sin(a) * d).toFixed(1)}px ${(look.shadow.blur / 5).toFixed(1)}px ${hexToRgba(look.shadow.color, look.shadow.opacity)}`);
  }
  if (shadows.length) s.textShadow = shadows.join(', ');
  if (look.background) {
    s.background = hexToRgba(look.background.color, look.background.opacity);
    s.borderRadius = `${Math.round(look.background.roundness * 14)}px`;
    s.padding = '0 6px';
  }
  return s;
}

function PresetTile({ name, look, on, font, onApply, onRemove }: { name: string; look: TextPreset['look']; on: boolean; font: string; onApply: () => void; onRemove?: () => void }) {
  return (
    <li className={`tile text-preset${on ? ' on' : ''}`}>
      <button className="tile-main" onClick={onApply} aria-pressed={on} aria-label={`${on ? 'Selected: ' : 'Use '}${name}`} title={name}>
        <span className="tile-thumb preset-thumb" aria-hidden="true">
          <span className="preset-aa" style={lookCss(look, font)}>
            Aa
          </span>
        </span>
      </button>
      {onRemove && (
        <button className="tile-remove" onClick={onRemove} aria-label={`Delete preset ${name}`} title="Delete preset">
          ×
        </button>
      )}
    </li>
  );
}

/** Case toggles: click one to turn it on, click it again for the text as typed. */
const CASES: Array<{ value: TextStyle['textCase']; label: string; title: string }> = [
  { value: 'upper', label: 'TT', title: 'ALL CAPS' },
  { value: 'lower', label: 'tt', title: 'all lowercase' },
  { value: 'title', label: 'Tt', title: 'Title Case' },
];

/** The "None" preset style: plain white text, no outline, background or shadow. */
const NONE_LOOK: TextPreset['look'] = { color: '#ffffff', stroke: null, shadow: null, background: null };

/** Text › Basic. */
export function TextBasicPanel({ style, update, idKey }: { style: TextStyle; update: StyleUpdate; idKey: string }) {
  const [saved, setSaved] = useState<SavedTextLook[]>(loadTextPresets);
  const fonts = availableFonts();
  const L = STYLE_LIMITS;
  const keepSaved = (list: SavedTextLook[]) => {
    setSaved(list);
    saveTextPresets(list);
  };
  const look = { color: style.color, stroke: style.stroke, shadow: style.shadow, background: style.background };
  return (
    <div className="text-basic" data-style-for={idKey}>
      <div className="field">
        <label className="field-label" htmlFor={`font-${idKey}`}>
          Font
        </label>
        <select id={`font-${idKey}`} className="select" value={style.font} onChange={(e) => update('Font', { font: e.target.value }, 'font')} style={{ fontFamily: fontFamily(style.font) }}>
          <option value="">{defaultFontLabel()}</option>
          {style.font && !fonts.includes(style.font) && <option value={style.font}>{style.font} (not installed)</option>}
          {fonts.map((f) => (
            <option key={f} value={f} style={{ fontFamily: fontFamily(f) }}>
              {f}
            </option>
          ))}
        </select>
      </div>
      <SliderField label="Font size" value={style.fontSize} min={L.fontSize[0]} max={L.fontSize[1]} step={1} unit="px" onChange={(v) => update('Font size', { fontSize: v }, 'size')} />
      <div className="field">
        <span className="field-label">Pattern</span>
        <div className="pattern-btns" role="group" aria-label="Pattern">
          <button className={`pat-btn${style.bold ? ' on' : ''}`} aria-pressed={style.bold} onClick={() => update('Bold', { bold: !style.bold }, 'bold')} title="Bold">
            <b>B</b>
          </button>
          <button className={`pat-btn${style.underline ? ' on' : ''}`} aria-pressed={style.underline} onClick={() => update('Underline', { underline: !style.underline }, 'underline')} title="Underline">
            <u>U</u>
          </button>
          <button className={`pat-btn${style.italic ? ' on' : ''}`} aria-pressed={style.italic} onClick={() => update('Italic', { italic: !style.italic }, 'italic')} title="Italic">
            <i>I</i>
          </button>
        </div>
      </div>
      <div className="field">
        <span className="field-label">Case</span>
        <div className="pattern-btns" role="group" aria-label="Case">
          {CASES.map((c) => (
            <button
              key={c.value}
              className={`pat-btn case-btn${style.textCase === c.value ? ' on' : ''}`}
              aria-pressed={style.textCase === c.value}
              title={c.title}
              onClick={() => update('Letter case', { textCase: style.textCase === c.value ? 'none' : c.value }, 'case')}
            >
              {c.label}
            </button>
          ))}
        </div>
      </div>
      <ColorField label="Colour" value={style.color} onChange={(v) => update('Text colour', { color: v }, 'color')} />
      <div className="spacing-row">
        <NumberField label="Character" title="Letter spacing (% of the font size)" value={style.letterSpacing} min={L.letterSpacing[0]} max={L.letterSpacing[1]} onChange={(v) => update('Letter spacing', { letterSpacing: v }, 'ls')} />
        <NumberField label="Line" title="Line spacing (% of the font size)" value={style.lineSpacing} min={L.lineSpacing[0]} max={L.lineSpacing[1]} onChange={(v) => update('Line spacing', { lineSpacing: v }, 'lh')} />
      </div>
      <Segmented<TextStyle['align']>
        label="Alignment"
        value={style.align}
        onChange={(v) => update('Align text', { align: v }, 'align')}
        options={[
          { value: 'left', label: 'Left' },
          { value: 'center', label: 'Centre' },
          { value: 'right', label: 'Right' },
        ]}
      />
      <div className="field">
        <span className="field-label">Preset style</span>
        <ul className="gallery preset-gallery" aria-label="Preset style">
          <li className={`tile text-preset${matchesPreset(style, { id: 'none', name: 'None', look: NONE_LOOK }) ? ' on' : ''}`}>
            <button className="tile-main" onClick={() => update('Style: None', { ...NONE_LOOK }, 'preset')} aria-label="No preset style" title="None">
              <span className="tile-thumb preset-thumb" aria-hidden="true">
                <span className="anim-none">⊘</span>
              </span>
            </button>
          </li>
          {TEXT_PRESETS.map((p) => (
            <PresetTile key={p.id} name={p.name} look={p.look} font={style.font} on={matchesPreset(style, p)} onApply={() => update(`Style: ${p.name}`, { ...p.look }, 'preset')} />
          ))}
          {saved.map((p) => (
            <PresetTile
              key={p.id}
              name={p.name}
              look={p.look}
              font={style.font}
              on={matchesPreset(style, { id: p.id, name: p.name, look: p.look })}
              onApply={() => update(`Style: ${p.name}`, { ...p.look }, 'preset')}
              onRemove={() => keepSaved(saved.filter((x) => x.id !== p.id))}
            />
          ))}
        </ul>
      </div>
      <BlendSection opacity={style.opacity} update={update} />
      <CheckSection title="Stroke" checked={!!style.stroke} onToggle={(on) => update(on ? 'Add outline' : 'Remove outline', { stroke: on ? { ...DEFAULT_STROKE } : null }, 'stroke')}>
        {style.stroke && (
          <>
            <ColorField label="Outline colour" value={style.stroke.color} onChange={(v) => update('Outline colour', { stroke: { ...style.stroke!, color: v } }, 'strokec')} />
            <SliderField label="Thickness" value={style.stroke.width} min={L.strokeWidth[0]} max={L.strokeWidth[1]} step={1} unit="%" onChange={(v) => update('Outline thickness', { stroke: { ...style.stroke!, width: v } }, 'strokew')} />
          </>
        )}
      </CheckSection>
      <CheckSection title="Background" checked={!!style.background} onToggle={(on) => update(on ? 'Add background' : 'Remove background', { background: on ? { ...DEFAULT_BACKGROUND } : null }, 'bg')}>
        {style.background && (
          <>
            <ColorField label="Background colour" value={style.background.color} onChange={(v) => update('Background colour', { background: { ...style.background!, color: v } }, 'bgc')} />
            <SliderField label="Opacity" value={style.background.opacity} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(v) => update('Background opacity', { background: { ...style.background!, opacity: v } }, 'bgo')} />
            <SliderField label="Roundness" value={style.background.roundness} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(v) => update('Background roundness', { background: { ...style.background!, roundness: v } }, 'bgr')} />
            <SliderField label="Padding" value={style.background.padding} min={L.padding[0]} max={L.padding[1]} step={1} unit="%" onChange={(v) => update('Background padding', { background: { ...style.background!, padding: v } }, 'bgp')} />
          </>
        )}
      </CheckSection>
      <CheckSection title="Shadow" checked={!!style.shadow} onToggle={(on) => update(on ? 'Add shadow' : 'Remove shadow', { shadow: on ? { ...DEFAULT_SHADOW } : null }, 'shadow')}>
        {style.shadow && (
          <>
            <ColorField label="Shadow colour" value={style.shadow.color} onChange={(v) => update('Shadow colour', { shadow: { ...style.shadow!, color: v } }, 'shc')} />
            <SliderField label="Opacity" value={style.shadow.opacity} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(v) => update('Shadow opacity', { shadow: { ...style.shadow!, opacity: v } }, 'sho')} />
            <SliderField label="Blur" value={style.shadow.blur} min={L.shadowBlur[0]} max={L.shadowBlur[1]} step={1} unit="%" onChange={(v) => update('Shadow blur', { shadow: { ...style.shadow!, blur: v } }, 'shb')} />
            <SliderField label="Distance" value={style.shadow.distance} min={L.shadowDistance[0]} max={L.shadowDistance[1]} step={1} unit="%" onChange={(v) => update('Shadow distance', { shadow: { ...style.shadow!, distance: v } }, 'shd')} />
            <SliderField label="Angle" value={style.shadow.angle} min={L.shadowAngle[0]} max={L.shadowAngle[1]} step={1} unit="°" onChange={(v) => update('Shadow angle', { shadow: { ...style.shadow!, angle: v } }, 'sha')} />
          </>
        )}
      </CheckSection>
      <div className="save-preset-row">
        <button
          className="btn small primary"
          onClick={() => {
            if (saved.length >= 60) return toast('info', 'You can keep up to 60 saved text styles.');
            keepSaved([...saved, { id: `tp${Date.now().toString(36)}`, name: `My style ${saved.length + 1}`, look }]);
            toast('info', 'Saved to Preset style.');
          }}
        >
          Save as preset
        </button>
      </div>
    </div>
  );
}

/** The Blend section: tick it to change the opacity; untick it for fully opaque text. */
function BlendSection({ opacity, update }: { opacity: number; update: StyleUpdate }) {
  const [open, setOpen] = useState(opacity < 1);
  const on = open || opacity < 1;
  return (
    <CheckSection
      title="Blend"
      checked={on}
      onToggle={(v) => {
        setOpen(v);
        if (!v && opacity < 1) update('Text opacity', { opacity: 1 }, 'opacity');
      }}
    >
      <SliderField label="Opacity" value={opacity} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(v) => update('Text opacity', { opacity: v }, 'opacity')} />
    </CheckSection>
  );
}

const SLOTS: ReadonlyArray<{ id: TextAnimSlot; label: string }> = [
  { id: 'in', label: 'In' },
  { id: 'out', label: 'Out' },
  { id: 'loop', label: 'Loop' },
];
let lastSlot: TextAnimSlot = 'in';

/** The preset's movement on its tile: an In plays then holds, an Out holds then plays, a Loop repeats. */
function tileKeyframes(p: TextAnimPreset): Keyframe[] {
  const frames = textPreviewFrames(p);
  const span = p.slot === 'loop' ? 1 : 0.7;
  const lead = p.slot === 'out' ? 1 - span : 0;
  const n = frames.length - 1;
  const css = (i: number) => {
    const f = frames[i];
    const reveal = p.reveal ? (p.slot === 'in' ? i / n : 1 - i / n) : 1;
    return {
      transform: `translate(${(f.dx * 0.6).toFixed(3)}em, ${(f.dy * 0.6).toFixed(3)}em) rotate(${f.rotation.toFixed(2)}deg) scale(${f.scale.toFixed(4)})`,
      opacity: Math.max(0, Math.min(1, f.opacity)),
      clipPath: `inset(0 ${((1 - reveal) * 100).toFixed(1)}% 0 0)`,
    };
  };
  const out: Keyframe[] = frames.map((_, i) => ({ offset: lead + (i / n) * span, ...css(i) }));
  if (lead > 0) out.unshift({ offset: 0, ...css(0) });
  if (lead + span < 1) out.push({ offset: 1, ...css(n) });
  return out;
}

function TextAnimTile({ preset, on, onApply }: { preset: TextAnimPreset; on: boolean; onApply: () => void }) {
  const stage = useRef<HTMLSpanElement>(null);
  const running = useRef<Animation | null>(null);
  const play = () => {
    const el = stage.current;
    if (!el || typeof el.animate !== 'function') return;
    running.current?.cancel();
    running.current = el.animate(tileKeyframes(preset), { duration: preset.slot === 'loop' ? Math.max(700, preset.defaultSec * 1000) : 1400, iterations: Infinity });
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
          <span className="text-anim-stage" ref={stage}>
            Aa
          </span>
        </span>
        <span className="tile-name">{preset.name}</span>
      </button>
    </li>
  );
}

/** Text › Animation for a text (`target` = its id) or for all captions (`target` = 'captions'). */
export function TextAnimationPanel({ anim, target, dur, fps, what }: { anim: TextAnimations; target: string; dur: number; fps: number; what: string }) {
  const [slot, setSlot] = useState<TextAnimSlot>(lastSlot);
  const choose = (s: TextAnimSlot) => {
    lastSlot = s;
    setSlot(s);
  };
  const current = anim[slot];
  const set = (kind: string | null) => apply(kind ? (current ? 'Change text animation' : 'Add text animation') : 'Remove text animation', (d) => ops.setTextAnimation(d, target, slot, kind ? { kind } : null));
  const maxLen = slot === 'loop' ? Math.max(4 * fps, 2) : Math.max(1, dur);
  return (
    <>
      <div className="sub-tabs" role="tablist" aria-label="Text animation">
        {SLOTS.map((s) => (
          <button key={s.id} role="tab" id={`tanim-${s.id}`} aria-selected={slot === s.id} className={slot === s.id ? 'on' : ''} onClick={() => choose(s.id)}>
            {s.label}
            {anim[s.id] && <span className="sub-dot" aria-label="(on)" />}
          </button>
        ))}
      </div>
      <div role="tabpanel" aria-labelledby={`tanim-${slot}`} className="anim-panel">
        <ul className="gallery anim-gallery" aria-label={`${SLOTS.find((s) => s.id === slot)!.label} text animations`}>
          <li className={`tile${current ? '' : ' on'}`}>
            <button className="tile-main" onClick={() => set(null)} aria-pressed={!current} aria-label="No animation" title="None">
              <span className="tile-thumb anim-thumb" aria-hidden="true">
                <span className="anim-none">⊘</span>
              </span>
              <span className="tile-name">None</span>
            </button>
          </li>
          {textPresetsFor(slot).map((p) => (
            <TextAnimTile key={p.id} preset={p} on={current?.kind === p.id} onApply={() => set(p.id)} />
          ))}
        </ul>
        {current && (
          <SliderField
            label={slot === 'loop' ? 'Speed (one cycle)' : 'Duration'}
            value={Math.min(current.durationTicks, maxLen) / fps}
            min={(slot === 'loop' ? 2 : 1) / fps}
            max={maxLen / fps}
            step={1 / fps}
            unit="s"
            onChange={(v) =>
              apply('Text animation length', (d) => ops.setTextAnimation(d, target, slot, { kind: current.kind, durationTicks: Math.max(slot === 'loop' ? 2 : 1, Math.round(v * fps)) }), `tanim:${target}:${slot}`)
            }
          />
        )}
        <p className="panel-hint">
          {slot === 'loop' ? `A loop repeats between the In and Out animations of ${what}.` : `${slot === 'in' ? 'In plays as' : 'Out plays as'} ${what} ${slot === 'in' ? 'appears' : 'leaves'}.`} Hover a tile to see it move.
        </p>
      </div>
    </>
  );
}
