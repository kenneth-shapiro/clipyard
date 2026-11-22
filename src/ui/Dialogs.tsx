import { useEffect, useRef, useState, type ReactNode } from 'react';
import { baseName, dirName } from '../model/projectFile';
import { exportProblems, type QualityPreset } from '../model/renderPlan';
import { formatTimecode } from '../model/ticks';
import { backend } from '../platform/backend';
import { disk } from '../ui/format';
import {
  cancelExport,
  closeExport,
  dismissToast,
  docOf,
  offlineAssetIds,
  openExportedFile,
  revealExportedFile,
  startExport,
  store,
  useEditor,
  verificationChecks,
} from '../state/store';
import { Toggle } from './fields';
import { IconCheck, IconClose, IconExport, IconFolder, IconPlay, IconWarning } from './icons';
import { setSingleKeyShortcuts, singleKeyShortcutsEnabled } from './prefs';

/** Modal shell with focus trap, Escape to close and focus restore. */
export function Modal({ title, onClose, children, labelledBy, wide }: { title: string; onClose: () => void; children: ReactNode; labelledBy: string; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const el = ref.current!;
    const focusables = () => Array.from(el.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')).filter((x) => !x.hasAttribute('disabled'));
    (focusables()[0] ?? el).focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      } else if (e.key === 'Tab') {
        const f = focusables();
        if (!f.length) return;
        const first = f[0];
        const last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    el.addEventListener('keydown', onKey);
    return () => {
      el.removeEventListener('keydown', onKey);
      prev?.focus?.();
    };
  }, [onClose]);
  return (
    <div className="modal-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-labelledby={labelledBy} ref={ref} tabIndex={-1}>
        <header className="modal-head">
          <h2 id={labelledBy}>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <IconClose />
          </button>
        </header>
        {children}
      </div>
    </div>
  );
}

const HINTS: Record<string, string> = {
  diskFull: 'Free up space on that drive, or choose a folder on another drive, then export again.',
  permission: 'Choose a folder you can write to, such as Videos or Documents.',
  notFound: 'Relink offline media in the media bin, then export again.',
  media: 'Try replacing the damaged clip, or make a preview copy to check that it plays.',
  ffmpegMissing: 'Install FFmpeg or locate ffmpeg.exe from the start screen.',
};

export function ExportDialog() {
  const doc = useEditor(docOf)!;
  const ex = useEditor((s) => s.export);
  const ffmpeg = useEditor((s) => s.ffmpeg);
  const [quality, setQuality] = useState<QualityPreset>('standard');
  const [path, setPath] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const problems = exportProblems(doc, offlineAssetIds());
  const fps = doc.project.fps;
  const running = ex.phase === 'running' || ex.phase === 'preparing';

  useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(t);
  }, [running]);

  const choose = async () => {
    const p = await backend.pickExportPath(doc.project.name.replace(/[\\/:*?"<>|]/g, '_'));
    if (p) setPath(p.toLowerCase().endsWith('.mp4') ? p : `${p}.mp4`);
  };
  const go = async () => {
    let p = path;
    if (!p) {
      p = await backend.pickExportPath(doc.project.name.replace(/[\\/:*?"<>|]/g, '_'));
      if (!p) return;
      if (!p.toLowerCase().endsWith('.mp4')) p = `${p}.mp4`;
      setPath(p);
    }
    await startExport(p, quality);
  };

  const progress = ex.job?.progress ?? 0;
  const elapsed = ex.startedAt ? (now - ex.startedAt) / 1000 : 0;
  const eta = progress > 0.03 ? (elapsed / progress) * (1 - progress) : null;

  return (
    <Modal title="Export video" onClose={closeExport} labelledBy="export-h">
      <div className="modal-body">
        <dl className="facts export-facts">
          <dt>Format</dt>
          <dd>MP4 · H.264 ({ffmpeg.tools?.videoEncoder ?? 'libx264'}) · AAC 48 kHz stereo</dd>
          <dt>Picture</dt>
          <dd>
            {doc.project.width}×{doc.project.height} at {fps} fps (constant)
          </dd>
          <dt>Length</dt>
          <dd>
            {formatTimecode(doc.project.durationTicks, fps)} · {doc.project.durationTicks} frames
          </dd>
        </dl>

        {(ex.phase === 'idle' || ex.phase === 'failed' || ex.phase === 'cancelled') && (
          <>
            <fieldset className="quality" disabled={running}>
              <legend>Quality</legend>
              {(
                [
                  ['high', 'High', 'Best quality, slower (CRF 18)'],
                  ['standard', 'Standard', 'Good for sharing (CRF 21)'],
                  ['draft', 'Draft', 'Fast check render (CRF 28)'],
                ] as const
              ).map(([v, l, h]) => (
                <label key={v} className={`quality-option${quality === v ? ' on' : ''}`}>
                  <input type="radio" name="quality" value={v} checked={quality === v} onChange={() => setQuality(v)} />
                  <span>{l}</span>
                  <small>{h}</small>
                </label>
              ))}
            </fieldset>
            <div className="field">
              <span className="field-label">Save to</span>
              <div className="path-row">
                <code className="path" title={path ?? ''}>
                  {path ? `${baseName(path)} — ${dirName(path)}` : 'Not chosen yet'}
                </code>
                <button className="btn small" onClick={() => void choose()}>
                  <IconFolder size={14} /> Choose…
                </button>
              </div>
              <p className="field-hint">Clipyard writes to a temporary file and only replaces the destination when the export succeeds.</p>
            </div>
          </>
        )}

        {problems.length > 0 && ex.phase !== 'done' && (
          <div className="notice warn" role="alert">
            <IconWarning size={16} />
            <ul>
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </div>
        )}

        {running && (
          <div className="export-progress" role="status" aria-live="polite">
            <div className="bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)} aria-label="Export progress">
              <span style={{ width: `${Math.round(progress * 100)}%` }} />
            </div>
            <p>
              {ex.phase === 'preparing'
                ? ex.note
                : `Rendering ${Math.round(progress * 100)}% · ${Math.round(elapsed)} s elapsed${eta !== null ? ` · about ${Math.max(1, Math.round(eta))} s left` : ''}`}
            </p>
          </div>
        )}

        {ex.phase === 'failed' && ex.note && (
          <div className="notice error" role="alert">
            <IconWarning size={16} />
            <div>
              <strong>Export failed.</strong> {ex.note}
              {ex.errorKind && HINTS[ex.errorKind] && <p>{HINTS[ex.errorKind]}</p>}
              <p>Nothing was written to the destination. Your project is unchanged.</p>
            </div>
          </div>
        )}
        {ex.phase === 'cancelled' && (
          <div className="notice" role="status">
            Export cancelled. The partial file was removed and nothing was written to the destination.
          </div>
        )}

        {ex.phase === 'done' && ex.job && ex.outcome && (
          <div className="export-done">
            <p className="done-title">
              <IconCheck /> Exported “{baseName(ex.outcome.outputPath)}” in {ex.outcome.elapsedSec.toFixed(1)} s · {disk(ex.outcome.verification.sizeBytes)}
            </p>
            <table className="verify">
              <caption>Checked by reading the file back with ffprobe</caption>
              <thead>
                <tr>
                  <th scope="col">Check</th>
                  <th scope="col">Project</th>
                  <th scope="col">File</th>
                  <th scope="col">
                    <span className="sr-only">Result</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {verificationChecks(ex.job).map((c) => (
                  <tr key={c.label} className={c.ok ? 'ok' : 'bad'}>
                    <th scope="row">{c.label}</th>
                    <td>{c.expected}</td>
                    <td>{c.actual}</td>
                    <td>{c.ok ? <IconCheck size={16} aria-label="matches" /> : <IconWarning size={16} aria-label="differs" />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {ex.outcome.warnings.length > 0 && (
              <div className="notice warn" role="alert">
                <IconWarning size={16} />
                <div>
                  <strong>FFmpeg reported problems while reading your media.</strong> The file was written, but some frames may be frozen or missing — a source file
                  may be damaged. Check it in your player.
                  <ul>
                    {ex.outcome.warnings.slice(0, 3).map((w) => (
                      <li key={w}>
                        <code>{w}</code>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
      <footer className="modal-foot">
        {running ? (
          <button className="btn danger" onClick={() => void cancelExport()} disabled={ex.phase === 'preparing'}>
            Cancel export
          </button>
        ) : ex.phase === 'done' ? (
          <>
            <button className="btn" onClick={() => void revealExportedFile()}>
              <IconFolder size={16} /> Show in folder
            </button>
            <button className="btn" onClick={() => void openExportedFile()}>
              <IconPlay size={16} /> Play in system player
            </button>
            <button className="btn primary" onClick={closeExport}>
              Done
            </button>
          </>
        ) : (
          <>
            <button className="btn ghost" onClick={closeExport}>
              Close
            </button>
            <button className="btn primary" onClick={() => void go()} disabled={problems.length > 0 || ffmpeg.state !== 'ok'}>
              <IconExport size={16} /> {ex.phase === 'failed' || ex.phase === 'cancelled' ? 'Try again' : 'Export'}
            </button>
          </>
        )}
      </footer>
    </Modal>
  );
}

const SHORTCUTS: Array<[string, string]> = [
  ['Space', 'Play / pause'],
  ['← / →', 'Step one frame (Shift: one second)'],
  ['↑ / ↓', 'Previous / next edit point'],
  ['Home / End', 'Go to start / end'],
  ['S', 'Split at playhead (selected clip, or everything under the playhead)'],
  ['Q / W', 'Trim selected item start / end to the playhead'],
  [', / .', 'Nudge selected item one frame earlier / later (Shift: 10 frames)'],
  ['Ctrl + ← / →', 'Swap selected clip with its neighbour'],
  ['Alt + ↑ / ↓', 'Move selected clip to the track above / below'],
  ['Delete', 'Delete selection (leaves a gap)'],
  ['Shift + Delete', 'Ripple delete (closes the gap)'],
  ['G', 'Remove gaps'],
  ['F', 'Freeze the frame under the playhead (selected video clip)'],
  ['N', 'Toggle snapping'],
  ['T', 'Add text at playhead'],
  ['+ / −', 'Zoom timeline'],
  ['Ctrl + C / Ctrl + X / Ctrl + V', 'Copy / cut / paste at the playhead'],
  ['Ctrl + D', 'Duplicate selection right after itself'],
  ['Ctrl + Shift + D', 'Detach / re-attach the selected clip’s sound'],
  ['Ctrl + Z / Ctrl + Shift + Z', 'Undo / redo'],
  ['Ctrl + I', 'Import media'],
  ['Ctrl + S / Ctrl + Shift + S', 'Save / save as'],
  ['Ctrl + E', 'Export'],
  ['Esc', 'Clear selection / close dialog'],
  ['Tab', 'Move between controls; focused clips become selected'],
];

export function ShortcutsDialog() {
  const [single, setSingle] = useState(singleKeyShortcutsEnabled());
  return (
    <Modal title="Keyboard shortcuts" onClose={() => store.set({ shortcutsOpen: false })} labelledBy="kbd-h" wide>
      <div className="modal-body">
        <Toggle
          label="Single-key shortcuts (Space, S, Q, W, T, G, N, comma, period, +/−)"
          checked={single}
          onChange={(v) => {
            setSingle(v);
            setSingleKeyShortcuts(v);
          }}
          hint="Turn off if you use speech input or find accidental key presses disruptive. Arrow keys, Delete and Ctrl shortcuts keep working."
        />
        <table className="shortcuts">
          <tbody>
            {SHORTCUTS.map(([k, d]) => (
              <tr key={k}>
                <th scope="row">
                  <kbd>{k}</kbd>
                </th>
                <td>{d}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="panel-hint">Every drag on the timeline and canvas also has a keyboard or inspector alternative.</p>
      </div>
    </Modal>
  );
}

export function Toasts() {
  const toasts = useEditor((s) => s.toasts);
  return (
    <div className="toasts" role="region" aria-label="Notifications" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`} role={t.kind === 'error' ? 'alert' : 'status'}>
          <span>{t.text}</span>
          {t.action && (
            <button
              className="link-btn"
              onClick={() => {
                t.action!.run();
                dismissToast(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
          <button className="icon-btn small" onClick={() => dismissToast(t.id)} aria-label="Dismiss notification">
            <IconClose size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}
