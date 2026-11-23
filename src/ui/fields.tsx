/** Small accessible form controls used by the inspector and panels. */
import { useEffect, useId, useRef, useState, type ReactNode, type PointerEvent as RPointerEvent } from 'react';
import { formatTimecode, parseTimecode } from '../model/ticks';

export function Field({ label, hint, children, error }: { label: string; hint?: ReactNode; children: (id: string) => ReactNode; error?: string | null }) {
  const id = useId();
  return (
    <div className={`field${error ? ' has-error' : ''}`}>
      <label htmlFor={id}>{label}</label>
      {children(id)}
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : hint ? (
        <p className="field-hint">{hint}</p>
      ) : null}
    </div>
  );
}

/** Frame-accurate time entry: MM:SS:FF, seconds (2.5) or frames (45f). Arrow keys step by a frame. */
export function TimecodeInput({
  label,
  value,
  fps,
  onCommit,
  min = 0,
  max,
  hint,
  disabled,
}: {
  label: string;
  value: number;
  fps: number;
  onCommit: (ticks: number) => void;
  min?: number;
  max?: number;
  hint?: ReactNode;
  disabled?: boolean;
}) {
  const [text, setText] = useState(formatTimecode(value, fps));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setText(formatTimecode(value, fps));
    setError(null);
  }, [value, fps]);
  const commit = (raw: string) => {
    const t = parseTimecode(raw, fps);
    if (t === null) {
      setError(`Use MM:SS:FF (frames 0–${fps - 1}), seconds like 2.5, or frames like 45f.`);
      return;
    }
    if (t < min || (max !== undefined && t > max)) {
      setError(`Enter a time between ${formatTimecode(min, fps)} and ${formatTimecode(max ?? t, fps)}.`);
      return;
    }
    setError(null);
    if (t !== value) onCommit(t);
    else setText(formatTimecode(value, fps));
  };
  return (
    <Field label={label} hint={hint} error={error}>
      {(id) => (
        <input
          id={id}
          className="tc-input"
          value={text}
          disabled={disabled}
          inputMode="numeric"
          spellCheck={false}
          aria-invalid={!!error}
          onChange={(e) => setText(e.target.value)}
          onBlur={(e) => commit(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit((e.target as HTMLInputElement).value);
            else if (e.key === 'Escape') {
              setText(formatTimecode(value, fps));
              setError(null);
            } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault();
              const step = (e.shiftKey ? 10 : 1) * (e.key === 'ArrowUp' ? 1 : -1);
              const next = Math.max(min, Math.min(max ?? Number.MAX_SAFE_INTEGER, value + step));
              if (next !== value) onCommit(next);
            }
          }}
        />
      )}
    </Field>
  );
}

/** Numeric slider + number box. `scale` converts stored values to displayed ones (e.g. 100 for %). */
export function SliderField({
  label,
  value,
  min,
  max,
  step,
  onChange,
  scale = 1,
  unit = '',
  disabled,
  extra,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
  scale?: number;
  unit?: string;
  disabled?: boolean;
  /** Shown at the end of the label line (e.g. a keyframe button). */
  extra?: ReactNode;
}) {
  const id = useId();
  const shown = Math.round(value * scale * 100) / 100;
  const [text, setText] = useState(String(shown));
  useEffect(() => setText(String(shown)), [shown]);
  const commitText = () => {
    const n = Number(text);
    if (!Number.isFinite(n)) {
      setText(String(shown));
      return;
    }
    onChange(Math.min(max, Math.max(min, n / scale)));
  };
  return (
    <div className="field slider-field">
      <div className="field-head">
        <label htmlFor={id}>{label}</label>
        {extra}
      </div>
      <div className="slider-row">
        <input
          id={id}
          type="range"
          min={min * scale}
          max={max * scale}
          step={step * scale}
          value={shown}
          disabled={disabled}
          onChange={(e) => onChange(Number(e.target.value) / scale)}
        />
        <span className="num-box">
          <input
            aria-label={`${label} value`}
            value={text}
            disabled={disabled}
            inputMode="decimal"
            onChange={(e) => setText(e.target.value)}
            onBlur={commitText}
            onKeyDown={(e) => e.key === 'Enter' && commitText()}
          />
          {unit && <span aria-hidden="true">{unit}</span>}
        </span>
      </div>
    </div>
  );
}

export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string;
  value: T;
  options: Array<{ value: T; label: ReactNode; title?: string }>;
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className="field">
      <span className="field-label" id={`${label}-lbl`}>
        {label}
      </span>
      <div className="segmented" role="radiogroup" aria-label={label}>
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={o.value === value}
            tabIndex={o.value === value ? 0 : -1}
            className={o.value === value ? 'on' : ''}
            title={o.title}
            disabled={disabled}
            onClick={() => onChange(o.value)}
            onKeyDown={(e) => {
              const i = options.findIndex((x) => x.value === value);
              if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                e.preventDefault();
                onChange(options[(i + 1) % options.length].value);
              } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                e.preventDefault();
                onChange(options[(i - 1 + options.length) % options.length].value);
              }
            }}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function Toggle({ label, checked, onChange, disabled, hint }: { label: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; hint?: ReactNode }) {
  const id = useId();
  return (
    <div className="field toggle-field">
      <label htmlFor={id} className="toggle">
        <input id={id} type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
        <span className="toggle-track" aria-hidden="true">
          <span className="toggle-thumb" />
        </span>
        <span>{label}</span>
      </label>
      {hint && <p className="field-hint">{hint}</p>}
    </div>
  );
}

/**
 * A compact number box with a short label in front (CapCut's "X [ 0 ]"). Enter or leaving the box
 * commits; ↑/↓ step (Shift: ×10).
 */
export function NumberField({
  label,
  value,
  onChange,
  step = 1,
  min = -Infinity,
  max = Infinity,
  decimals = 0,
  unit,
  disabled,
  title,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  step?: number;
  min?: number;
  max?: number;
  decimals?: number;
  unit?: string;
  disabled?: boolean;
  /** Full name for screen readers and the tooltip when the label is short. */
  title?: string;
}) {
  const id = useId();
  const f = 10 ** decimals;
  const shown = Math.round(value * f) / f;
  const [text, setText] = useState(String(shown));
  useEffect(() => setText(String(shown)), [shown]);
  const commit = (raw: string) => {
    const n = Number(raw.replace(',', '.'));
    if (raw.trim() === '' || !Number.isFinite(n)) {
      setText(String(shown));
      return;
    }
    const v = Math.min(max, Math.max(min, n));
    if (v !== shown) onChange(v);
    else setText(String(shown));
  };
  return (
    <div className="num-field" title={title}>
      <label htmlFor={id}>{label}</label>
      <span className="num-box">
        <input
          id={id}
          value={text}
          disabled={disabled}
          inputMode="decimal"
          aria-label={title}
          onChange={(e) => setText(e.target.value)}
          onBlur={(e) => commit(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit((e.target as HTMLInputElement).value);
            else if (e.key === 'Escape') setText(String(shown));
            else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault();
              const v = Math.min(max, Math.max(min, shown + (e.key === 'ArrowUp' ? 1 : -1) * step * (e.shiftKey ? 10 : 1)));
              if (v !== shown) onChange(Math.round(v * f) / f);
            }
          }}
        />
        {unit && <span aria-hidden="true">{unit}</span>}
      </span>
    </div>
  );
}

/**
 * Rotation dial: drag around it to turn (Shift snaps to 15°), or use the arrow keys. 0° points up;
 * turning past a full circle keeps counting, for animated rotation.
 */
export function RotationDial({ value, onChange, disabled, label = 'Rotation dial' }: { value: number; onChange: (deg: number) => void; disabled?: boolean; label?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const onPointerDown = (e: RPointerEvent) => {
    if (disabled || e.button !== 0) return;
    const el = ref.current!;
    el.setPointerCapture(e.pointerId);
    el.focus();
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const angleAt = (x: number, y: number) => (Math.atan2(y - cy, x - cx) * 180) / Math.PI + 90;
    const wrap = (d: number) => ((((d + 180) % 360) + 360) % 360) - 180;
    // A click jumps to the angle under the pointer (by the shortest turn); dragging keeps turning.
    let last = angleAt(e.clientX, e.clientY);
    let acc = value + wrap(last - value);
    const emit = (shift: boolean) => onChange(shift ? Math.round(acc / 15) * 15 : Math.round(acc));
    emit(e.shiftKey);
    const move = (ev: PointerEvent) => {
      const a = angleAt(ev.clientX, ev.clientY);
      acc += wrap(a - last);
      last = a;
      emit(ev.shiftKey);
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };
  return (
    <div
      ref={ref}
      className={`dial${disabled ? ' disabled' : ''}`}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-valuenow={value}
      aria-valuetext={`${value}°`}
      aria-disabled={disabled}
      onPointerDown={onPointerDown}
      onKeyDown={(e) => {
        if (disabled) return;
        const d = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0;
        if (!d) return;
        e.preventDefault();
        onChange(Math.round(value + d * (e.shiftKey ? 15 : 1)));
      }}
    >
      <span className="dial-hand" style={{ transform: `rotate(${value}deg)` }} />
    </div>
  );
}

export function ColorField({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <Field label={label}>
      {(id) => (
        <span className="color-field">
          <input id={id} type="color" value={value} onChange={(e) => onChange(e.target.value)} />
          <code>{value.toUpperCase()}</code>
        </span>
      )}
    </Field>
  );
}
