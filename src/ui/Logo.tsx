/** Clipyard mark: three staggered clips stacked in a rounded tile — a tiny timeline. */
export function LogoMark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <rect x="2" y="2" width="60" height="60" rx="16" fill="#1a1c22" />
      <rect x="12" y="15" width="30" height="9" rx="4.5" fill="#f5b841" />
      <rect x="20" y="28" width="32" height="9" rx="4.5" fill="#5fd4c4" />
      <rect x="12" y="41" width="22" height="9" rx="4.5" fill="#a78bfa" />
      <rect x="44" y="12" width="3" height="40" rx="1.5" fill="#f5f6f8" />
    </svg>
  );
}

export function Wordmark() {
  return (
    <span className="wordmark" aria-label="Clipyard">
      <LogoMark size={26} />
      <span className="wordmark-text">
        clip<span>yard</span>
      </span>
    </span>
  );
}
