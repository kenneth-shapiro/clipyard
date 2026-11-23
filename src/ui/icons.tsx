/** Original line icons (24×24 grid, currentColor). */
import type { ReactNode, SVGProps } from 'react';

type P = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 18, children, ...rest }: P & { children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" {...rest}>
      {children}
    </svg>
  );
}

export const IconPlay = (p: P) => (
  <Svg {...p}>
    <path d="M8 5.5v13l10.5-6.5z" fill="currentColor" stroke="none" />
  </Svg>
);
export const IconPause = (p: P) => (
  <Svg {...p}>
    <rect x="6.5" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none" />
    <rect x="13.5" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none" />
  </Svg>
);
export const IconStepBack = (p: P) => (
  <Svg {...p}>
    <path d="M17 6v12l-8-6z" />
    <path d="M7 6v12" />
  </Svg>
);
export const IconStepFwd = (p: P) => (
  <Svg {...p}>
    <path d="M7 6v12l8-6z" />
    <path d="M17 6v12" />
  </Svg>
);
export const IconToStart = (p: P) => (
  <Svg {...p}>
    <path d="M5 5v14M19 6l-9 6 9 6z" />
  </Svg>
);
export const IconToEnd = (p: P) => (
  <Svg {...p}>
    <path d="M19 5v14M5 6l9 6-9 6z" />
  </Svg>
);
export const IconSplit = (p: P) => (
  <Svg {...p}>
    <circle cx="6" cy="7" r="2.5" />
    <circle cx="6" cy="17" r="2.5" />
    <path d="M8 8.5 19 18M8 15.5 19 6" />
  </Svg>
);
export const IconTrash = (p: P) => (
  <Svg {...p}>
    <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" />
  </Svg>
);
export const IconRipple = (p: P) => (
  <Svg {...p}>
    <path d="M3 7h6v10H3zM15 7h6v10h-6z" />
    <path d="M13 12H10.5M12 10l-2 2 2 2" />
  </Svg>
);
export const IconGap = (p: P) => (
  <Svg {...p}>
    <path d="M3 7h5v10H3zM16 7h5v10h-5z" />
    <path d="M10 12h4M11.5 10 10 12l1.5 2M12.5 10l1.5 2-1.5 2" />
  </Svg>
);
export const IconUndo = (p: P) => (
  <Svg {...p}>
    <path d="M9 14 4 9l5-5" />
    <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
  </Svg>
);
export const IconRedo = (p: P) => (
  <Svg {...p}>
    <path d="m15 14 5-5-5-5" />
    <path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />
  </Svg>
);
export const IconSave = (p: P) => (
  <Svg {...p}>
    <path d="M5 4h11l3 3v13H5z" />
    <path d="M8 4v5h7V4M8 20v-6h8v6" />
  </Svg>
);
export const IconExport = (p: P) => (
  <Svg {...p}>
    <path d="M12 15V4M8 8l4-4 4 4" />
    <path d="M5 14v5h14v-5" />
  </Svg>
);
export const IconImport = (p: P) => (
  <Svg {...p}>
    <path d="M12 4v11M8 11l4 4 4-4" />
    <path d="M5 14v5h14v-5" />
  </Svg>
);
export const IconPlus = (p: P) => (
  <Svg {...p}>
    <path d="M12 5v14M5 12h14" />
  </Svg>
);
export const IconText = (p: P) => (
  <Svg {...p}>
    <path d="M5 6h14M12 6v13M9 19h6" />
  </Svg>
);
export const IconCaptions = (p: P) => (
  <Svg {...p}>
    <rect x="3" y="5" width="18" height="14" rx="2.5" />
    <path d="M10.5 10.2a2.5 2.5 0 1 0 0 3.6M17 10.2a2.5 2.5 0 1 0 0 3.6" />
  </Svg>
);
export const IconFilm = (p: P) => (
  <Svg {...p}>
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <path d="M7 5v14M17 5v14M3 9h4M3 15h4M17 9h4M17 15h4" />
  </Svg>
);
export const IconMusic = (p: P) => (
  <Svg {...p}>
    <path d="M9 18V6l11-2v12" />
    <circle cx="6.5" cy="18" r="2.5" />
    <circle cx="17.5" cy="16" r="2.5" />
  </Svg>
);
export const IconImage = (p: P) => (
  <Svg {...p}>
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <circle cx="9" cy="10" r="1.6" />
    <path d="m21 16-5-5-8 8" />
  </Svg>
);
export const IconMagnet = (p: P) => (
  <Svg {...p}>
    <path d="M6 4v8a6 6 0 0 0 12 0V4h-4v8a2 2 0 0 1-4 0V4z" />
    <path d="M6 8h4M14 8h4" />
  </Svg>
);
export const IconZoomIn = (p: P) => (
  <Svg {...p}>
    <circle cx="11" cy="11" r="6.5" />
    <path d="m20 20-4.2-4.2M11 8.5v5M8.5 11h5" />
  </Svg>
);
export const IconZoomOut = (p: P) => (
  <Svg {...p}>
    <circle cx="11" cy="11" r="6.5" />
    <path d="m20 20-4.2-4.2M8.5 11h5" />
  </Svg>
);
export const IconFit = (p: P) => (
  <Svg {...p}>
    <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
  </Svg>
);
export const IconVolume = (p: P) => (
  <Svg {...p}>
    <path d="M4 10v4h4l5 4V6l-5 4z" />
    <path d="M16.5 9a4 4 0 0 1 0 6M19 6.5a7.5 7.5 0 0 1 0 11" />
  </Svg>
);
export const IconMute = (p: P) => (
  <Svg {...p}>
    <path d="M4 10v4h4l5 4V6l-5 4z" />
    <path d="m17 9 5 6M22 9l-5 6" />
  </Svg>
);
export const IconLink = (p: P) => (
  <Svg {...p}>
    <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
    <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
  </Svg>
);
export const IconClose = (p: P) => (
  <Svg {...p}>
    <path d="M6 6l12 12M18 6 6 18" />
  </Svg>
);
export const IconCheck = (p: P) => (
  <Svg {...p}>
    <path d="m5 12.5 4.5 4.5L19 7.5" />
  </Svg>
);
export const IconWarning = (p: P) => (
  <Svg {...p}>
    <path d="M12 4 2.5 20h19z" />
    <path d="M12 10v4.5M12 17.5v.01" />
  </Svg>
);
export const IconFolder = (p: P) => (
  <Svg {...p}>
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
  </Svg>
);
export const IconKeyboard = (p: P) => (
  <Svg {...p}>
    <rect x="2.5" y="6" width="19" height="12" rx="2" />
    <path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10" />
  </Svg>
);
export const IconChevronLeft = (p: P) => (
  <Svg {...p}>
    <path d="m14 6-6 6 6 6" />
  </Svg>
);
export const IconChevronRight = (p: P) => (
  <Svg {...p}>
    <path d="m10 6 6 6-6 6" />
  </Svg>
);
export const IconArrowUp = (p: P) => (
  <Svg {...p}>
    <path d="M12 19V5M6 11l6-6 6 6" />
  </Svg>
);
export const IconArrowDown = (p: P) => (
  <Svg {...p}>
    <path d="M12 5v14M6 13l6 6 6-6" />
  </Svg>
);
export const IconHome = (p: P) => (
  <Svg {...p}>
    <path d="M4 11 12 4l8 7M6 9.5V20h12V9.5" />
  </Svg>
);
export const IconTransition = (p: P) => (
  <Svg {...p}>
    <rect x="3" y="6" width="10" height="12" rx="1.5" />
    <path d="M13 6h6.5A1.5 1.5 0 0 1 21 7.5v9a1.5 1.5 0 0 1-1.5 1.5H13" strokeDasharray="2 2" />
    <path d="m15 12 3 0M16.5 10.5 18 12l-1.5 1.5" />
  </Svg>
);
export const IconFilter = (p: P) => (
  <Svg {...p}>
    <circle cx="9" cy="9.5" r="5" />
    <circle cx="15" cy="9.5" r="5" />
    <circle cx="12" cy="14.5" r="5" />
  </Svg>
);
export const IconAdjust = (p: P) => (
  <Svg {...p}>
    <path d="M5 4v16M12 4v16M19 4v16" />
    <rect x="3" y="13" width="4" height="3" rx="1" fill="currentColor" />
    <rect x="10" y="7" width="4" height="3" rx="1" fill="currentColor" />
    <rect x="17" y="11" width="4" height="3" rx="1" fill="currentColor" />
  </Svg>
);
export const IconReset = (p: P) => (
  <Svg {...p}>
    <path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3" />
    <path d="M4 4.5v3.7h3.7" />
  </Svg>
);
export const IconRotate = (p: P) => (
  <Svg {...p}>
    <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
    <path d="M20 4.5v3.7h-3.7" />
  </Svg>
);
export const IconRuler = (p: P) => (
  <Svg {...p}>
    <path d="M3 8h18v8H3z" />
    <path d="M7 8v3M11 8v4M15 8v3M19 8v4" />
  </Svg>
);
export const IconSafeZone = (p: P) => (
  <Svg {...p}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <rect x="6.5" y="7.5" width="11" height="9" rx="1" strokeDasharray="2 2" />
  </Svg>
);
export const IconDiamond = (p: P) => (
  <Svg {...p}>
    <path d="M12 4.5 19.5 12 12 19.5 4.5 12z" />
  </Svg>
);
export const IconAlignLeft = (p: P) => (
  <Svg {...p}>
    <path d="M4 4v16" />
    <rect x="7" y="7" width="12" height="4" rx="1" />
    <rect x="7" y="13" width="7" height="4" rx="1" />
  </Svg>
);
export const IconAlignHCenter = (p: P) => (
  <Svg {...p}>
    <path d="M12 3v18" />
    <rect x="5" y="7" width="14" height="4" rx="1" />
    <rect x="7.5" y="13" width="9" height="4" rx="1" />
  </Svg>
);
export const IconAlignRight = (p: P) => (
  <Svg {...p}>
    <path d="M20 4v16" />
    <rect x="5" y="7" width="12" height="4" rx="1" />
    <rect x="10" y="13" width="7" height="4" rx="1" />
  </Svg>
);
export const IconAlignTop = (p: P) => (
  <Svg {...p}>
    <path d="M4 4h16" />
    <rect x="7" y="7" width="4" height="12" rx="1" />
    <rect x="13" y="7" width="4" height="7" rx="1" />
  </Svg>
);
export const IconAlignVCenter = (p: P) => (
  <Svg {...p}>
    <path d="M3 12h18" />
    <rect x="7" y="5" width="4" height="14" rx="1" />
    <rect x="13" y="7.5" width="4" height="9" rx="1" />
  </Svg>
);
export const IconAlignBottom = (p: P) => (
  <Svg {...p}>
    <path d="M4 20h16" />
    <rect x="7" y="5" width="4" height="12" rx="1" />
    <rect x="13" y="10" width="4" height="7" rx="1" />
  </Svg>
);
export const IconSparkle = (p: P) => (
  <Svg {...p}>
    <path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6" />
  </Svg>
);
