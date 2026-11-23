import { ASPECT_RATIOS, ASPECTS } from '../model/doc';
import type { AspectPreset } from '../model/types';

/** Small outline of a canvas shape. */
export function AspectShape({ aspect, size = 26 }: { aspect: AspectPreset; size?: number }) {
  const [a, b] = ASPECT_RATIOS[aspect];
  const k = size / Math.max(a, b);
  return <span className="aspect-shape" style={{ width: Math.round(a * k), height: Math.round(b * k) }} aria-hidden="true" />;
}

/** Canvas shape picker (radio group): every ratio with its usual use. */
export function AspectPicker({ value, onChange, compact }: { value: AspectPreset; onChange: (a: AspectPreset) => void; compact?: boolean }) {
  return (
    <div className={`aspect-grid${compact ? ' compact' : ''}`} role="radiogroup" aria-label="Aspect ratio">
      {ASPECTS.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          className={`aspect-tile${o.value === value ? ' on' : ''}`}
          title={o.hint}
          onClick={() => onChange(o.value)}
        >
          <AspectShape aspect={o.value} size={compact ? 18 : 26} />
          <span className="aspect-label">{o.label}</span>
          {!compact && <span className="aspect-hint">{o.hint}</span>}
        </button>
      ))}
    </div>
  );
}
