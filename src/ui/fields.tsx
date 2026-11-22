/** Small accessible form controls used by the inspector and panels. */
import { useEffect, useId, useState, type ReactNode } from 'react';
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
      <label htmlFor={id}>{label}</label>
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
