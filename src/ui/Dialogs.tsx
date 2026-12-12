import { useEffect, useRef, useState, type ReactNode } from 'react';
import { baseName, dirName } from '../model/projectFile';
import { exportProblems, GIF_FPS, type ExportFormat } from '../model/renderPlan';
import { formatTimecode } from '../model/ticks';
import type { RenderJob } from '../model/types';
import { backend, errorMessage, type RenderOutcome } from '../platform/backend';
import { disk } from '../ui/format';
import {
  cancelExport,
  closeExport,
  DEFAULT_EXPORT,
  dismissToast,
  docOf,
  estimateExportBytes,
  exportCaptionsTo,
  exportSize,
  loadEncoders,
  offlineAssetIds,
  playhead,
  recommendedMbps,
  resolveEncoder,
  startExport,
  store,
  toast,
  useEditor,
  verificationChecks,
  type EncoderChoice,
  type ExportOptions,
  type ExportResolution,
} from '../state/store';
import { Segmented, TimecodeInput, Toggle } from './fields';
import { IconCheck, IconClose, IconExport, IconFolder, IconPlay, IconWarning } from './icons';
import { isMac } from './platform';
import { loadExportFolder, saveExportFolder, setSingleKeyShortcuts, singleKeyShortcutsEnabled } from './prefs';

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

const ENCODER_LABELS: Record<EncoderChoice, string> = {
  auto: 'Automatic (graphics card when available)',
  software: 'Software (CPU) — best quality per MB',
  nvidia: 'NVIDIA graphics (NVENC) — fastest',
  amd: 'AMD graphics (AMF)',
  intel: 'Intel graphics (Quick Sync)',
  apple: 'Apple (VideoToolbox)',
};
const ENCODER_PREFIX: Record<Exclude<EncoderChoice, 'auto' | 'software'>, string> = { nvidia: 'nvenc', amd: 'amf', intel: 'qsv', apple: 'videotoolbox' };
const RESOLUTIONS: Array<{ value: ExportResolution; label: string }> = [
  { value: 'project', label: 'Project size' },
  { value: 720, label: '720p' },
  { value: 1080, label: '1080p' },
  { value: 1440, label: '2K' },
  { value: 2160, label: '4K' },
];
const GIF_SIZES: Array<{ value: ExportResolution; label: string }> = [
  { value: 240, label: 'Small' },
  { value: 320, label: 'Medium' },
  { value: 480, label: 'Large' },
];
const FORMAT_NAMES: Record<ExportFormat, string> = { mp4: 'MP4 video', mp3: 'MP3 sound', wav: 'WAV sound (uncompressed)', m4a: 'M4A sound (AAC)', gif: 'Animated GIF' };

type RateChoice = 'recommended' | 'higher' | 'lower' | 'custom';
type AudioFormat = 'mp3' | 'wav' | 'm4a';
type OutputKind = 'video' | 'audio' | 'gif' | 'captions';

/** Everything the export dialog asks; kept between dialogs in this session (the folder between sessions). */
interface ExportChoice {
  video: boolean;
  audio: boolean;
  gif: boolean;
  captions: boolean;
  resolution: ExportResolution;
  fps: number;
  codec: 'h264' | 'hevc';
  encoder: EncoderChoice;
  rate: RateChoice;
  bitrateMbps: number;
  audioFormat: AudioFormat;
  gifSize: ExportResolution;
  gifFps: (typeof GIF_FPS)[number];
  range: ExportOptions['range'];
}

let lastChoice: ExportChoice = {
  video: true,
  audio: false,
  gif: false,
  captions: false,
  resolution: 'project',
  fps: 0,
  codec: DEFAULT_EXPORT.codec,
  encoder: DEFAULT_EXPORT.encoder,
  rate: 'recommended',
  bitrateMbps: 10,
  audioFormat: 'mp3',
  gifSize: 320,
  gifFps: 15,
  range: null,
};

const EXT: Record<OutputKind, (c: ExportChoice) => string> = { video: () => 'mp4', audio: (c) => c.audioFormat, gif: () => 'gif', captions: () => 'srt' };
const KIND_LABEL: Record<OutputKind, string> = { video: 'Video', audio: 'Audio', gif: 'GIF', captions: 'Captions' };

const cleanName = (s: string) =>
  s
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim()
    .replace(/[. ]+$/, '') || 'Clipyard export';
const joinPath = (folder: string, file: string) => (/[\\/]$/.test(folder) ? folder + file : folder + (folder.includes('/') && !folder.includes('\\') ? '/' : '\\') + file);

/** Render settings for one ticked output. */
function optionsFor(kind: Exclude<OutputKind, 'captions'>, c: ExportChoice): ExportOptions {
  const base = { ...DEFAULT_EXPORT, range: c.range };
  if (kind === 'audio') return { ...base, format: c.audioFormat };
  if (kind === 'gif') return { ...base, format: 'gif', resolution: c.gifSize, fps: c.gifFps };
  return {
    ...base,
    format: 'mp4',
    resolution: c.resolution,
    fps: c.fps,
    codec: c.codec,
    encoder: c.encoder,
    quality: c.rate === 'higher' ? 'high' : c.rate === 'lower' ? 'draft' : 'standard',
    bitrateMbps: c.rate === 'custom' ? c.bitrateMbps : null,
  };
}

interface DoneOutput {
  kind: OutputKind;
  path: string;
  job: RenderJob | null;
  outcome: RenderOutcome | null;
}

export function ExportDialog() {
  const doc = useEditor(docOf)!;
  const ex = useEditor((s) => s.export);
  const ffmpeg = useEditor((s) => s.ffmpeg);
  const encoders = useEditor((s) => s.encoders);
  const [c, setC] = useState<ExportChoice>(() => ({ ...lastChoice, range: null, captions: lastChoice.captions && doc.captions.length > 0 }));
  const [name, setName] = useState(() => cleanName(doc.project.name));
  const [folder, setFolder] = useState<string>(() => loadExportFolder() ?? '');
  const [batch, setBatch] = useState<{ total: number; index: number; kind: OutputKind } | null>(null);
  const [done, setDone] = useState<DoneOutput[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const [now, setNow] = useState(Date.now());
  const problems = exportProblems(doc, offlineAssetIds());
  const fps = doc.project.fps;
  const running = !!batch || ex.phase === 'running' || ex.phase === 'preparing';
  const size = exportSize(doc, c.resolution);
  const gifSize = exportSize(doc, c.gifSize);
  const outFps = c.fps || fps;
  const encoder = resolveEncoder(c.codec, c.encoder, encoders);
  const lenTicks = c.range ? c.range.endTicks - c.range.startTicks : doc.project.durationTicks;
  const kinds = (['video', 'audio', 'gif', 'captions'] as const).filter((k) => c[k]);
  const estimate = kinds.reduce((sum, k) => sum + (k === 'captions' ? 0 : estimateExportBytes(doc, optionsFor(k, c))), 0);

  useEffect(() => {
    void loadEncoders();
    if (!folder) void backend.videosFolder().then((v) => v && setFolder((f) => f || v));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(t);
  }, [running]);

  const set = (patch: Partial<ExportChoice>) =>
    setC((o) => {
      const next = { ...o, ...patch };
      lastChoice = { ...next, range: null };
      return next;
    });
  const available = (e: EncoderChoice) => e === 'auto' || !encoders || encoders.video.includes(e === 'software' ? (c.codec === 'h264' ? 'libx264' : 'libx265') : `${c.codec}_${ENCODER_PREFIX[e]}`);
  const chooseFolder = async () => {
    const f = await backend.pickFolder('Export to', folder || undefined);
    if (f) setFolder(f);
  };

  const go = async () => {
    setError(null);
    setDone(null);
    const file = cleanName(name);
    if (!folder.trim()) {
      setError('Choose a folder to export to.');
      return;
    }
    if (!(await backend.folderExists(folder))) {
      setError('That folder doesn’t exist. Choose another one.');
      return;
    }
    const targets = kinds.map((k) => ({ kind: k, path: joinPath(folder, `${file}.${EXT[k](c)}`) }));
    const exist = await backend.exportTargetsExist(targets.map((t) => t.path));
    const clash = targets.filter((_, i) => exist[i]);
    if (clash.length && !(await backend.confirm(`${clash.map((t) => baseName(t.path)).join(', ')} already exist${clash.length === 1 ? 's' : ''} in this folder. Replace ${clash.length === 1 ? 'it' : 'them'}?`, { title: 'Replace files?', okLabel: 'Replace', kind: 'warning' })))
      return;
    saveExportFolder(folder);
    const results: DoneOutput[] = [];
    for (const [i, t] of targets.entries()) {
      setBatch({ total: targets.length, index: i, kind: t.kind });
      if (t.kind === 'captions') {
        try {
          await exportCaptionsTo(t.path, c.range);
          results.push({ kind: t.kind, path: t.path, job: null, outcome: null });
        } catch (e) {
          setError(`Couldn't save the captions: ${errorMessage(e)}`);
          break;
        }
        continue;
      }
      const job = await startExport(t.path, optionsFor(t.kind, c));
      if (!job || job.state !== 'succeeded') break;
      results.push({ kind: t.kind, path: t.path, job, outcome: store.get().export.outcome });
    }
    setBatch(null);
    if (results.length === targets.length) setDone(results);
    else if (results.length) setDone(results);
  };

  const progress = ex.job?.progress ?? 0;
  const elapsed = ex.startedAt ? (now - ex.startedAt) / 1000 : 0;
  const eta = progress > 0.03 ? (elapsed / progress) * (1 - progress) : null;
  const encoderLabel = encoder.includes('nvenc') ? 'NVIDIA graphics' : encoder.includes('amf') ? 'AMD graphics' : encoder.includes('qsv') ? 'Intel graphics' : encoder.includes('videotoolbox') ? 'Apple VideoToolbox' : 'software';
  const showSettings = !running && !done;
  const failed = !running && !done && (ex.phase === 'failed' || ex.phase === 'cancelled');
  const mainOut = done?.find((d) => d.kind === 'video' || d.kind === 'gif') ?? done?.[0];

  return (
    <Modal title="Export" onClose={closeExport} labelledBy="export-h" wide>
      <div className="modal-body export-body">
        {showSettings && (
          <div className="export-settings">
            <div className="export-where">
              <div className="field">
                <label htmlFor="ex-name">Name</label>
                <input id="ex-name" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} onBlur={() => setName(cleanName(name))} spellCheck={false} />
              </div>
              <div className="field">
                <label htmlFor="ex-folder">Export to</label>
                <div className="path-row">
                  <input id="ex-folder" value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="Choose a folder" spellCheck={false} />
                  <button className="icon-btn" onClick={() => void chooseFolder()} aria-label="Choose the export folder" title="Choose folder">
                    <IconFolder size={16} />
                  </button>
                </div>
              </div>
            </div>

            <ExportSection kind="video" title="Video" checked={c.video} onToggle={(v) => set({ video: v })} summary={`${size.width}×${size.height} · ${outFps} fps · MP4`}>
              <div className="export-grid">
                <div className="field">
                  <label htmlFor="ex-res">Resolution</label>
                  <select id="ex-res" value={String(c.resolution)} onChange={(e) => set({ resolution: e.target.value === 'project' ? 'project' : (Number(e.target.value) as ExportResolution) })}>
                    {RESOLUTIONS.map((r) => {
                      const s = exportSize(doc, r.value);
                      return (
                        <option key={String(r.value)} value={String(r.value)}>
                          {r.label} · {s.width}×{s.height}
                        </option>
                      );
                    })}
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="ex-fps">Frame rate</label>
                  <select id="ex-fps" value={c.fps} onChange={(e) => set({ fps: Number(e.target.value) })}>
                    <option value={0}>{fps} fps (project)</option>
                    {[24, 25, 30, 50, 60]
                      .filter((r) => r !== fps)
                      .map((r) => (
                        <option key={r} value={r}>
                          {r} fps
                        </option>
                      ))}
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="ex-rate">Bit rate</label>
                  <select
                    id="ex-rate"
                    value={c.rate}
                    onChange={(e) => {
                      const rate = e.target.value as RateChoice;
                      set(rate === 'custom' && c.rate !== 'custom' ? { rate, bitrateMbps: recommendedMbps(doc, { resolution: c.resolution, fps: c.fps, codec: c.codec }) } : { rate });
                    }}
                  >
                    <option value="recommended">Recommended</option>
                    <option value="higher">Higher</option>
                    <option value="lower">Lower</option>
                    <option value="custom">Custom</option>
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="ex-codec">Codec</label>
                  <select id="ex-codec" value={c.codec} onChange={(e) => set({ codec: e.target.value as 'h264' | 'hevc' })}>
                    <option value="h264">H.264 — plays everywhere</option>
                    <option value="hevc">HEVC (H.265) — smaller files</option>
                  </select>
                </div>
              </div>
              {c.rate === 'custom' && (
                <div className="num-field export-mbps">
                  <label htmlFor="ex-mbps">Bit rate</label>
                  <span className="num-box">
                    <input
                      id="ex-mbps"
                      type="number"
                      min={0.5}
                      max={200}
                      step={0.5}
                      value={c.bitrateMbps}
                      onChange={(e) => set({ bitrateMbps: Math.min(200, Math.max(0.5, Number(e.target.value) || 1)) })}
                    />
                    <span aria-hidden="true">Mbps</span>
                  </span>
                </div>
              )}
              <p className="field-hint">
                {c.rate === 'recommended'
                  ? 'Constant quality, tuned for sharing on social apps.'
                  : c.rate === 'higher'
                    ? 'Best quality, bigger file.'
                    : c.rate === 'lower'
                      ? 'Smaller file and a faster export; fine for drafts.'
                      : 'A fixed bit rate: predictable file size.'}{' '}
                Sound: AAC 48 kHz stereo.
              </p>
            </ExportSection>

            <ExportSection kind="audio" title="Audio" checked={c.audio} onToggle={(v) => set({ audio: v })} summary={`Sound only · ${c.audioFormat.toUpperCase()}`}>
              <Segmented<AudioFormat>
                label="Format"
                value={c.audioFormat}
                onChange={(f) => set({ audioFormat: f })}
                options={[
                  { value: 'mp3', label: 'MP3', title: FORMAT_NAMES.mp3 },
                  { value: 'wav', label: 'WAV', title: FORMAT_NAMES.wav },
                  { value: 'm4a', label: 'M4A', title: FORMAT_NAMES.m4a },
                ]}
              />
              {c.audioFormat === 'mp3' && encoders && !encoders.mp3 && <p className="notice warn">This FFmpeg build can't write MP3. Choose WAV or M4A.</p>}
            </ExportSection>

            <ExportSection kind="gif" title="GIF" checked={c.gif} onToggle={(v) => set({ gif: v })} summary={`${gifSize.width}×${gifSize.height} · ${c.gifFps} fps · no sound`}>
              <div className="export-grid">
                <Segmented<`${number}`>
                  label="Size"
                  value={`${c.gifSize}` as `${number}`}
                  onChange={(v) => set({ gifSize: Number(v) as ExportResolution })}
                  options={GIF_SIZES.map((g) => {
                    const s = exportSize(doc, g.value);
                    return { value: `${g.value}` as `${number}`, label: g.label, title: `${s.width}×${s.height}` };
                  })}
                />
                <Segmented<`${number}`>
                  label="Frame rate"
                  value={`${c.gifFps}` as `${number}`}
                  onChange={(v) => set({ gifFps: Number(v) as ExportChoice['gifFps'] })}
                  options={GIF_FPS.map((r) => ({ value: `${r}` as `${number}`, label: `${r} fps` }))}
                />
              </div>
              {lenTicks / fps > 30 && <p className="field-hint">GIFs this long get large. Consider exporting only part of the timeline (Advanced).</p>}
            </ExportSection>

            <ExportSection
              kind="captions"
              title="Captions"
              checked={c.captions}
              disabled={doc.captions.length === 0}
              onToggle={(v) => set({ captions: v })}
              summary={doc.captions.length ? `${doc.captions.length} caption${doc.captions.length === 1 ? '' : 's'} · SRT` : 'No captions in this project'}
            >
              <p className="field-hint">A SubRip (.srt) file next to the video, for platforms that take separate captions.</p>
            </ExportSection>

            <details className="export-advanced" open={advanced} onToggle={(e) => setAdvanced((e.target as HTMLDetailsElement).open)}>
              <summary>Advanced</summary>
              {c.video && (
                <div className="field">
                  <label htmlFor="ex-enc">Video encoder</label>
                  <select id="ex-enc" value={available(c.encoder) ? c.encoder : 'auto'} onChange={(e) => set({ encoder: e.target.value as EncoderChoice })}>
                    {(Object.keys(ENCODER_LABELS) as EncoderChoice[]).filter(available).map((e) => (
                      <option key={e} value={e}>
                        {ENCODER_LABELS[e]}
                      </option>
                    ))}
                  </select>
                  <p className="field-hint">{encoders ? `Using ${encoderLabel}.` : 'Checking which graphics encoders work on this computer…'}</p>
                </div>
              )}
              <Toggle
                label="Export only part of the timeline"
                checked={!!c.range}
                onChange={(v) => {
                  const ph = Math.floor(playhead());
                  const start = ph > 0 && ph < doc.project.durationTicks - 1 ? ph : 0;
                  set({ range: v ? { startTicks: start, endTicks: doc.project.durationTicks } : null });
                }}
              />
              {c.range && (
                <div className="two-col">
                  <TimecodeInput label="From" value={c.range.startTicks} fps={fps} max={c.range.endTicks - 1} onCommit={(t) => set({ range: { ...c.range!, startTicks: t } })} />
                  <TimecodeInput label="To" value={c.range.endTicks} fps={fps} min={c.range.startTicks + 1} max={doc.project.durationTicks} onCommit={(t) => set({ range: { ...c.range!, endTicks: t } })} />
                </div>
              )}
            </details>

            <p className="export-summary">
              {kinds.length === 0 ? (
                'Tick at least one thing to export.'
              ) : (
                <>
                  Duration {formatTimecode(lenTicks, fps)}
                  {c.range ? ` (from ${formatTimecode(c.range.startTicks, fps)})` : ''} · Size about <strong>{disk(estimate)}</strong>
                  {kinds.length > 1 ? ` for ${kinds.length} files` : ''}
                </>
              )}
            </p>
          </div>
        )}

        {problems.length > 0 && !done && (
          <div className="notice warn" role="alert">
            <IconWarning size={16} />
            <ul>
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </div>
        )}
        {error && (
          <div className="notice error" role="alert">
            <IconWarning size={16} /> {error}
          </div>
        )}

        {running && (
          <div className="export-progress" role="status" aria-live="polite">
            {batch && batch.total > 1 && (
              <p className="export-step">
                {batch.index + 1} of {batch.total}: {KIND_LABEL[batch.kind]}
              </p>
            )}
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

        {failed && ex.phase === 'failed' && ex.note && (
          <div className="notice error" role="alert">
            <IconWarning size={16} />
            <div>
              <strong>Export failed.</strong> {ex.note}
              {ex.errorKind && HINTS[ex.errorKind] && <p>{HINTS[ex.errorKind]}</p>}
              <p>Nothing was written to the destination. Your project is unchanged.</p>
            </div>
          </div>
        )}
        {failed && ex.phase === 'cancelled' && (
          <div className="notice" role="status">
            Export cancelled. The partial file was removed and nothing was written to the destination.
          </div>
        )}

        {done && (
          <div className="export-done">
            <p className="done-title">
              <IconCheck /> Exported {done.length === 1 ? `“${baseName(done[0].path)}”` : `${done.length} files`} to {dirName(done[0].path)}
            </p>
            <ul className="done-list">
              {done.map((d) => {
                const checks = d.job ? verificationChecks(d.job) : [];
                const ok = checks.every((x) => x.ok);
                return (
                  <li key={d.path}>
                    <span className="done-kind">{KIND_LABEL[d.kind]}</span>
                    <span className="done-name" title={d.path}>
                      {baseName(d.path)}
                    </span>
                    <span className="done-meta">
                      {d.outcome ? `${disk(d.outcome.verification.sizeBytes)} · ${d.outcome.elapsedSec.toFixed(1)} s` : 'Saved'}
                      {d.job && (ok ? <IconCheck size={14} aria-label="all checks match" /> : <IconWarning size={14} aria-label="a check differs" />)}
                    </span>
                    {d.job && (
                      <details className="done-checks" open={!ok}>
                        <summary>Checks</summary>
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
                            {checks.map((x) => (
                              <tr key={x.label} className={x.ok ? 'ok' : 'bad'}>
                                <th scope="row">{x.label}</th>
                                <td>{x.expected}</td>
                                <td>{x.actual}</td>
                                <td>{x.ok ? <IconCheck size={16} aria-label="matches" /> : <IconWarning size={16} aria-label="differs" />}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </details>
                    )}
                    {d.outcome && d.outcome.warnings.length > 0 && (
                      <div className="notice warn" role="alert">
                        <IconWarning size={16} />
                        <div>
                          <strong>FFmpeg reported problems while reading your media.</strong> The file was written, but some frames may be frozen or missing — a source file
                          may be damaged. Check it in your player.
                          <ul>
                            {d.outcome.warnings.slice(0, 3).map((w) => (
                              <li key={w}>
                                <code>{w}</code>
                              </li>
                            ))}
                          </ul>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            {done.length < kinds.length && <p className="notice warn">Some files weren't exported: {ex.note ?? error ?? 'the export stopped.'}</p>}
          </div>
        )}
      </div>
      <footer className="modal-foot">
        {running ? (
          <button className="btn danger" onClick={() => void cancelExport()} disabled={ex.phase === 'preparing'}>
            Cancel export
          </button>
        ) : done ? (
          <>
            <button className="btn" onClick={() => void backend.revealOutput(done[0].path).catch((e) => toast('error', errorMessage(e)))}>
              <IconFolder size={16} /> Show in folder
            </button>
            {mainOut && (
              <button className="btn" onClick={() => void backend.openOutput(mainOut.path).catch((e) => toast('error', errorMessage(e)))}>
                <IconPlay size={16} /> Play
              </button>
            )}
            <button className="btn primary" onClick={closeExport}>
              Done
            </button>
          </>
        ) : (
          <>
            <button className="btn ghost" onClick={closeExport}>
              Close
            </button>
            <button className="btn primary" onClick={() => void go()} disabled={kinds.length === 0 || ((c.video || c.gif) && problems.length > 0) || ffmpeg.state !== 'ok'}>
              <IconExport size={16} /> {failed ? 'Try again' : 'Export'}
            </button>
          </>
        )}
      </footer>
    </Modal>
  );
}

/** One tickable part of the export dialog: a checkbox header, its settings below when ticked. */
function ExportSection({
  kind,
  title,
  checked,
  onToggle,
  summary,
  disabled,
  children,
}: {
  kind: OutputKind;
  title: string;
  checked: boolean;
  onToggle: (v: boolean) => void;
  summary: string;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <section className={`export-section${checked ? ' on' : ''}`} aria-labelledby={`ex-sec-${kind}`}>
      <label className="export-section-head" id={`ex-sec-${kind}`}>
        <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onToggle(e.target.checked)} />
        <span className="export-section-title">{title}</span>
        <span className="export-section-summary">{summary}</span>
      </label>
      {checked && <div className="export-section-body">{children}</div>}
    </section>
  );
}

/** The shortcut table's keys as a Mac shows them: "Ctrl + Shift + D" → "⇧⌘D", "Alt + ↑" → "⌥↑". */
export function macKeys(keys: string): string {
  return keys
    .replace(/Ctrl \+ Shift \+ /g, '⇧⌘')
    .replace(/Ctrl \+ /g, '⌘')
    .replace(/Alt \+ /g, '⌥')
    .replace(/Shift \+ /g, '⇧');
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
          hint={`Turn off if you use speech input or find accidental key presses disruptive. Arrow keys, Delete and ${isMac ? '⌘' : 'Ctrl'} shortcuts keep working.`}
        />
        <table className="shortcuts">
          <tbody>
            {SHORTCUTS.map(([k, d]) => (
              <tr key={k}>
                <th scope="row">
                  <kbd>{isMac ? macKeys(k) : k}</kbd>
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
