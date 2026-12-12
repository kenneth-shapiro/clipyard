import { useEffect, useState } from 'react';
import { redoLabel, undoLabel } from '../model/history';
import * as ops from '../model/ops';
import { closeProject, docOf, isDirty, openExport, redo, revealProject, saveProject, saveProjectAs, select, store, undo, useEditor, apply } from '../state/store';
import { IconExport, IconHome, IconKeyboard, IconRedo, IconSave, IconUndo } from './icons';
import { Wordmark } from './Logo';
import { shortcut } from './platform';

export function TopBar() {
  const doc = useEditor(docOf)!;
  const history = useEditor((s) => s.history)!;
  const dirty = useEditor(isDirty);
  const path = useEditor((s) => s.projectPath);
  const autosaveError = useEditor((s) => s.autosaveError);
  const [name, setName] = useState(doc.project.name);
  useEffect(() => setName(doc.project.name), [doc.project.name]);
  const u = undoLabel(history);
  const r = redoLabel(history);
  const commitName = () => {
    if (name.trim() === doc.project.name) return;
    if (!apply('Rename project', (d) => ops.setProjectName(d, name))) setName(doc.project.name);
  };
  return (
    <header className="topbar">
      <button className="icon-btn" onClick={() => void closeProject()} aria-label="Back to start screen" title="Back to start screen">
        <IconHome />
      </button>
      <Wordmark />
      <div className="project-title">
        <label htmlFor="proj-name" className="sr-only">
          Project name
        </label>
        <input
          id="proj-name"
          className="name-input"
          value={name}
          maxLength={120}
          onChange={(e) => setName(e.target.value)}
          onBlur={commitName}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
            if (e.key === 'Escape') {
              setName(doc.project.name);
              (e.target as HTMLInputElement).blur();
            }
          }}
        />
        <button className="chip" onClick={() => select(null)} title="Show project settings in the inspector">
          {doc.project.aspect} · {doc.project.width}×{doc.project.height} · {doc.project.fps} fps
        </button>
        {doc.project.isSample && <span className="chip sample">Sample project</span>}
        {/* A project with a file saves itself a moment after each edit ("Saving…"); hover shows where. */}
        {path && !(dirty && autosaveError) ? (
          <button className={`save-state link${dirty ? ' dirty' : ''}`} aria-live="polite" onClick={() => void revealProject()} title={`${path}\nClick to show it in File Explorer`}>
            {dirty ? 'Saving…' : 'Saved'}
          </button>
        ) : (
          <span className={`save-state${dirty ? ' dirty' : ''}`} role="status">
            {dirty ? 'Unsaved changes' : 'Not saved yet'}
          </span>
        )}
      </div>
      <div className="topbar-actions">
        <button className="icon-btn" onClick={undo} disabled={!u} aria-label={u ? `Undo ${u}` : 'Nothing to undo'} title={u ? `Undo ${u} (${shortcut('Ctrl+Z')})` : 'Nothing to undo'}>
          <IconUndo />
        </button>
        <button className="icon-btn" onClick={redo} disabled={!r} aria-label={r ? `Redo ${r}` : 'Nothing to redo'} title={r ? `Redo ${r} (${shortcut('Ctrl+Shift+Z')})` : 'Nothing to redo'}>
          <IconRedo />
        </button>
        <span className="divider" aria-hidden="true" />
        <button className="icon-btn" onClick={() => store.set({ shortcutsOpen: true })} aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)">
          <IconKeyboard />
        </button>
        <button
          className="btn"
          onClick={(e) => void (e.shiftKey ? saveProjectAs() : saveProject())}
          title={`Save (${shortcut('Ctrl+S')}) · Shift-click or ${shortcut('Ctrl+Shift+S')} to save as`}
        >
          <IconSave /> Save{dirty && <span className="dot" aria-hidden="true" />}
        </button>
        <button className="btn primary" onClick={openExport} disabled={doc.project.durationTicks === 0} title={`Export video (${shortcut('Ctrl+E')})`}>
          <IconExport /> Export
        </button>
      </div>
    </header>
  );
}
