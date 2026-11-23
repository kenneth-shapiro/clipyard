import { useState } from 'react';
import { dimensionsFor, resolutionOptions, type ResolutionPreset } from '../model/doc';
import { SUPPORTED_FPS } from '../model/ticks';
import type { AspectPreset } from '../model/types';
import {
  checkFfmpeg,
  discardRecovery,
  forgetRecent,
  loadSampleProject,
  locateFfmpeg,
  newProject,
  openProjectDialog,
  openProjectPath,
  recentProjects,
  restoreRecovery,
  useEditor,
} from '../state/store';
import { AspectPicker } from './AspectPicker';
import { Segmented } from './fields';
import { IconFolder, IconSparkle, IconWarning } from './icons';
import { LogoMark } from './Logo';

export function Welcome() {
  const ffmpeg = useEditor((s) => s.ffmpeg);
  const recovery = useEditor((s) => s.recovery);
  const busy = useEditor((s) => s.busy);
  const [name, setName] = useState('My first reel');
  const [aspect, setAspect] = useState<AspectPreset>('9:16');
  const [resolution, setResolution] = useState<ResolutionPreset>('1080p');
  const [fps, setFps] = useState(30);
  const size = dimensionsFor(aspect, resolution);
  const [nameError, setNameError] = useState<string | null>(null);
  const [recents, setRecents] = useState(recentProjects());

  const create = () => {
    if (!name.trim()) {
      setNameError('Give the project a name.');
      return;
    }
    if (name.trim().length > 120) {
      setNameError('Keep the name under 120 characters.');
      return;
    }
    void newProject({ name, aspect, resolution, fps });
  };

  return (
    <main className="welcome">
      <header className="welcome-head">
        <LogoMark size={56} />
        <div>
          <h1>
            clip<span>yard</span>
          </h1>
          <p>Cut your own footage into short videos — trim, caption, score and export.</p>
        </div>
      </header>

      {recovery && (
        <section className="recovery card" aria-labelledby="rec-h">
          <IconWarning />
          <div>
            <h2 id="rec-h">Unsaved changes found</h2>
            <p>
              “{recovery.name}” has edits from {new Date(recovery.savedAt).toLocaleString()} that were never saved.
            </p>
          </div>
          <div className="row-actions">
            <button className="btn primary" onClick={() => void restoreRecovery()}>
              Restore changes
            </button>
            <button className="btn ghost" onClick={() => void discardRecovery()}>
              Discard
            </button>
          </div>
        </section>
      )}

      <div className="welcome-grid">
        <section className="card new-project" aria-labelledby="np-h">
          <h2 id="np-h">New project</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              create();
            }}
          >
            <div className={`field${nameError ? ' has-error' : ''}`}>
              <label htmlFor="np-name">Name</label>
              <input
                id="np-name"
                value={name}
                maxLength={140}
                aria-invalid={!!nameError}
                onChange={(e) => {
                  setName(e.target.value);
                  setNameError(null);
                }}
              />
              {nameError && (
                <p className="field-error" role="alert">
                  {nameError}
                </p>
              )}
            </div>
            <div className="field">
              <span className="field-label">Canvas</span>
              <AspectPicker value={aspect} onChange={setAspect} />
            </div>
            <div className="two-col">
              <Segmented<ResolutionPreset>
                label="Resolution"
                value={resolution}
                onChange={setResolution}
                options={resolutionOptions(aspect)}
              />
              <div className="field">
                <label htmlFor="np-fps">Frame rate</label>
                <select id="np-fps" value={fps} onChange={(e) => setFps(Number(e.target.value))}>
                  {SUPPORTED_FPS.map((f) => (
                    <option key={f} value={f}>
                      {f} fps
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <p className="field-hint">
              {size.width}×{size.height} canvas. Timing is stored in whole frames at this rate; the frame rate can't be changed later.
            </p>
            <button className="btn primary wide" type="submit" disabled={!!busy}>
              Create project
            </button>
          </form>
        </section>

        <div className="welcome-side">
          <section className="card" aria-labelledby="open-h">
            <h2 id="open-h">Continue</h2>
            <button className="btn wide" onClick={() => void openProjectDialog()} disabled={!!busy}>
              <IconFolder /> Open project…
            </button>
            {recents.length > 0 && (
              <ul className="recent-list" aria-label="Recent projects">
                {recents.map((r) => (
                  <li key={r.path}>
                    <button className="recent" onClick={() => void openProjectPath(r.path)} title={r.path} disabled={!!busy}>
                      <span className="recent-name">{r.name}</span>
                      <span className="recent-path">{r.path}</span>
                    </button>
                    <button
                      className="icon-btn small"
                      aria-label={`Remove ${r.name} from recent projects`}
                      onClick={() => {
                        forgetRecent(r.path);
                        setRecents(recentProjects());
                      }}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className="card sample-card" aria-labelledby="sample-h">
            <h2 id="sample-h">
              <IconSparkle /> Try the sample
            </h2>
            <p>
              A ready-made 9:16 edit: two clips with a crossfade, a title, music with fades and captions. Its footage is synthesised on your
              computer by FFmpeg, kept in its own folder and free to use.
            </p>
            <button className="btn wide" onClick={() => void loadSampleProject()} disabled={!!busy || ffmpeg.state !== 'ok'}>
              Open sample project
            </button>
          </section>
        </div>
      </div>

      <footer className={`ffmpeg-status ${ffmpeg.state}`} role="status" aria-live="polite">
        {ffmpeg.state === 'checking' && <span>Looking for FFmpeg…</span>}
        {ffmpeg.state === 'ok' && ffmpeg.tools && (
          <span>
            Media engine: FFmpeg {ffmpeg.tools.version} · export encoder {ffmpeg.tools.videoEncoder} + AAC
          </span>
        )}
        {ffmpeg.state === 'missing' && (
          <>
            <span>
              <IconWarning /> {ffmpeg.error}
            </span>
            <span className="row-actions">
              <button className="btn small" onClick={() => void checkFfmpeg(true)}>
                Check again
              </button>
              <button className="btn small" onClick={() => void locateFfmpeg()}>
                Locate ffmpeg.exe…
              </button>
            </span>
          </>
        )}
      </footer>
      {busy && (
        <div className="busy-overlay" role="status" aria-live="assertive">
          <span className="spinner" aria-hidden="true" />
          {busy}
        </div>
      )}
    </main>
  );
}
