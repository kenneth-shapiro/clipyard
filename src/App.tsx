import { useEffect, type KeyboardEvent as RKeyboardEvent, type PointerEvent as RPointerEvent } from 'react';
import {
  addTextAtPlayhead,
  copySelection,
  cutSelection,
  deleteSelection,
  docOf,
  duplicateSelection,
  freezeAtPlayhead,
  importDialog,
  pasteClipboard,
  toggleDetachSelection,
  initApp,
  jumpEdit,
  moveSelectionToTrack,
  nudgeSelection,
  openExport,
  redo,
  removeGaps,
  reorderSelection,
  saveProject,
  saveProjectAs,
  seek,
  select,
  setZoom,
  splitAtPlayhead,
  stepFrames,
  store,
  togglePlay,
  trimSelectionToPlayhead,
  undo,
  useEditor,
} from './state/store';
import { ExportDialog, ShortcutsDialog, Toasts } from './ui/Dialogs';
import { Inspector } from './ui/Inspector';
import { LeftPanel } from './ui/LeftPanel';
import { Preview } from './ui/Preview';
import { Timeline } from './ui/Timeline';
import { TopBar } from './ui/TopBar';
import { singleKeyShortcutsEnabled } from './ui/prefs';
import { Welcome } from './ui/Welcome';

function isTyping(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el?.closest) return false;
  if (el instanceof HTMLInputElement && ['range', 'checkbox', 'radio', 'button', 'color'].includes(el.type)) return false;
  return !!el.closest('input, textarea, select, [contenteditable="true"]');
}

function ownsArrows(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  return !!el?.closest?.('[role="radiogroup"], [role="tablist"], input[type="range"], select');
}

function onKeyDown(e: KeyboardEvent) {
  const s = store.get();
  if (s.screen !== 'editor' || s.exportOpen || s.shortcutsOpen) return;
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const done = () => e.preventDefault();

  if (mod && key === 's') {
    done();
    void (e.shiftKey ? saveProjectAs() : saveProject());
    return;
  }
  if (isTyping(e.target)) return;
  if (mod) {
    if (key === 'z') {
      done();
      if (e.shiftKey) redo();
      else undo();
    } else if (key === 'y') {
      done();
      redo();
    } else if (key === 'e') {
      done();
      openExport();
    } else if (key === 'i') {
      done();
      void importDialog();
    } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
      done();
      reorderSelection(key === 'ArrowLeft' ? -1 : 1);
    } else if (key === 'c' && !e.shiftKey) {
      done();
      copySelection();
    } else if (key === 'x') {
      done();
      cutSelection();
    } else if (key === 'v') {
      done();
      pasteClipboard();
    } else if (key === 'd' && e.shiftKey) {
      done();
      toggleDetachSelection();
    } else if (key === 'd') {
      done();
      duplicateSelection();
    }
    return;
  }
  if (e.altKey && (key === 'ArrowUp' || key === 'ArrowDown')) {
    done();
    moveSelectionToTrack(key === 'ArrowUp' ? -1 : 1);
    return;
  }
  const fps = docOf(s)?.project.fps ?? 30;
  switch (key) {
    case 'ArrowLeft':
    case 'ArrowRight':
      if (ownsArrows(e.target)) return;
      done();
      stepFrames((key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? fps : 1));
      return;
    case 'ArrowUp':
    case 'ArrowDown':
      if (ownsArrows(e.target)) return;
      done();
      jumpEdit(key === 'ArrowUp' ? -1 : 1);
      return;
    case 'Home':
      done();
      seek(0);
      return;
    case 'End':
      done();
      seek(docOf(s)?.project.durationTicks ?? 0);
      return;
    case 'Delete':
    case 'Backspace':
      if (!s.selection) return;
      done();
      deleteSelection(e.shiftKey);
      return;
    case 'Escape':
      select(null);
      return;
  }
  if (!singleKeyShortcutsEnabled()) return;
  const el = e.target as HTMLElement | null;
  if (key === ' ') {
    // Let focused buttons keep their native Space behaviour, except timeline items.
    if (el?.closest?.('button') && !el.closest('.clip-body, .timed-body')) return;
    done();
    togglePlay();
    return;
  }
  const map: Record<string, () => void> = {
    s: splitAtPlayhead,
    q: () => trimSelectionToPlayhead('start'),
    w: () => trimSelectionToPlayhead('end'),
    ',': () => nudgeSelection(e.shiftKey ? -10 : -1),
    '<': () => nudgeSelection(-10),
    '.': () => nudgeSelection(e.shiftKey ? 10 : 1),
    '>': () => nudgeSelection(10),
    g: removeGaps,
    f: () => freezeAtPlayhead(),
    n: () => store.set({ snapping: !store.get().snapping }),
    t: () => addTextAtPlayhead('plain'),
    '+': () => setZoom(store.get().zoom * 1.4),
    '=': () => setZoom(store.get().zoom * 1.4),
    '-': () => setZoom(store.get().zoom / 1.4),
    '?': () => store.set({ shortcutsOpen: true }),
  };
  const fn = map[key];
  if (fn) {
    done();
    fn();
  }
}

function Splitter() {
  const h = useEditor((s) => s.timelineHeight);
  const clamp = (v: number) => Math.max(180, Math.min(window.innerHeight - 320, v));
  const onPointerDown = (e: RPointerEvent) => {
    e.preventDefault();
    const sy = e.clientY;
    const start = h;
    const move = (ev: PointerEvent) => store.set({ timelineHeight: clamp(start - (ev.clientY - sy)) });
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const onKey = (e: RKeyboardEvent) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      store.set({ timelineHeight: clamp(h + (e.key === 'ArrowUp' ? 24 : -24)) });
    }
  };
  return (
    <div
      className="splitter"
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize timeline (Up/Down arrows)"
      aria-valuenow={Math.round(h)}
      aria-valuemin={180}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onKeyDown={onKey}
    />
  );
}

function Editor() {
  const exportOpen = useEditor((s) => s.exportOpen);
  const shortcutsOpen = useEditor((s) => s.shortcutsOpen);
  const timelineHeight = useEditor((s) => s.timelineHeight);
  const autosaveError = useEditor((s) => s.autosaveError);
  const busy = useEditor((s) => s.busy);
  return (
    <div className="editor" style={{ gridTemplateRows: `auto auto minmax(0, 1fr) 6px ${timelineHeight}px` }}>
      <TopBar />
      <div className="banner-slot" role="status" aria-live="polite">
        {autosaveError && <div className="banner error">{autosaveError}</div>}
      </div>
      <div className="workspace">
        <LeftPanel />
        <Preview />
        <Inspector />
      </div>
      <Splitter />
      <Timeline />
      {exportOpen && <ExportDialog />}
      {shortcutsOpen && <ShortcutsDialog />}
      {busy && (
        <div className="busy-overlay" role="status" aria-live="assertive">
          <span className="spinner" aria-hidden="true" />
          {busy}
        </div>
      )}
    </div>
  );
}

export function App() {
  const screen = useEditor((s) => s.screen);
  const binDrag = useEditor((s) => s.binDrag);
  const fileDrag = useEditor((s) => s.fileDrag);
  // Over the timeline the overlay steps aside so the timeline can show where the files will go.
  const overTimeline = !!fileDrag && !!document.elementFromPoint(fileDrag.x, fileDrag.y)?.closest('.timeline');
  useEffect(() => {
    void initApp();
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  return (
    <>
      {screen === 'welcome' ? <Welcome /> : <Editor />}
      <Toasts />
      {binDrag && (
        <div className="bin-ghost" style={{ transform: `translate(${binDrag.x + 12}px, ${binDrag.y + 8}px)` }} aria-hidden="true">
          {binDrag.name}
        </div>
      )}
      {fileDrag && screen === 'editor' && !overTimeline && (
        <div className="drop-overlay" aria-hidden="true">
          <div>
            Drop to import media or .srt captions
            <small>Drop on the timeline to add it there too</small>
          </div>
        </div>
      )}
    </>
  );
}
