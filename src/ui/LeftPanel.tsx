import { useEffect, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type PointerEvent as RPointerEvent } from 'react';
import { FILTERS, filterById, NEUTRAL_ADJUST } from '../model/look';
import * as ops from '../model/ops';
import { CAPTION_LENGTHS, SPEECH_LANGUAGES, type CaptionLength } from '../model/autoCaptions';
import { CAPTION_TEMPLATES, matchesTemplate } from '../model/captionTemplates';
import { describeCue } from '../model/srt';
import { DEFAULT_SHADOW, TEXT_PRESETS } from '../model/textStyle';
import { lookCss } from './TextPanels';
import { formatSeconds, formatTimecode } from '../model/ticks';
import type { Asset, ClipFilter, ProjectDoc, TransitionDirection, TransitionKind } from '../model/types';
import { backend, isDesktop } from '../platform/backend';
import {
  addAssetToTimeline,
  addCaptionAtPlayhead,
  addTextAtPlayhead,
  apply,
  applyFilterToClip,
  applyLook,
  applyTransitionNearPlayhead,
  applyTransitionToClip,
  autoCaptions,
  cancelSpeechJob,
  installSpeech,
  loadSpeechStatus,
  removeSpeechModel,
  cancelProxy,
  deletePreset,
  docOf,
  exportSrt,
  forgetLut,
  importDialog,
  importSrtDialog,
  knownLuts,
  loadLutTable,
  lookTarget,
  lutTables,
  pickLut,
  relink,
  removeAssetConfirmed,
  seek,
  select,
  startProxy,
  store,
  toast,
  useEditor,
  type AssetStatus,
  type LeftTab,
  type PanelDrag,
  type Selection,
} from '../state/store';
import { Toggle } from './fields';
import {
  IconAdjust,
  IconCaptions,
  IconClose,
  IconFilm,
  IconFilter,
  IconImage,
  IconImport,
  IconLink,
  IconMusic,
  IconPlus,
  IconText,
  IconTransition,
  IconTrash,
  IconWarning,
} from './icons';
import { lookThumb } from './lookThumb';

/** Start a pointer drag from the left panel onto the timeline (after 6 px of movement). */
export function startPanelDrag(e: RPointerEvent, payload: Omit<PanelDrag, 'x' | 'y'>) {
  if (e.button !== 0) return;
  if ((e.target as HTMLElement).closest('.no-drag')) return;
  const sx = e.clientX;
  const sy = e.clientY;
  let started = false;
  const move = (ev: PointerEvent) => {
    if (!started && Math.hypot(ev.clientX - sx, ev.clientY - sy) > 6) started = true;
    if (started) store.set({ binDrag: { ...payload, x: ev.clientX, y: ev.clientY } });
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

export function LeftPanel() {
  const tab = useEditor((s) => s.leftTab);
  const tabs: Array<{ id: LeftTab; label: string; icon: JSX.Element }> = [
    { id: 'media', label: 'Media', icon: <IconFilm size={17} /> },
    { id: 'text', label: 'Text', icon: <IconText size={17} /> },
    { id: 'captions', label: 'Captions', icon: <IconCaptions size={17} /> },
    { id: 'transitions', label: 'Transitions', icon: <IconTransition size={17} /> },
    { id: 'filters', label: 'Filters', icon: <IconFilter size={17} /> },
    { id: 'adjustment', label: 'Adjustment', icon: <IconAdjust size={17} /> },
  ];
  const onKey = (e: KeyboardEvent) => {
    const i = tabs.findIndex((t) => t.id === tab);
    if (e.key === 'ArrowRight') store.set({ leftTab: tabs[(i + 1) % tabs.length].id });
    if (e.key === 'ArrowLeft') store.set({ leftTab: tabs[(i - 1 + tabs.length) % tabs.length].id });
  };
  return (
    <aside className="left-panel panel" aria-label="Library">
      <div className="tabs stacked" role="tablist" aria-label="Library sections" onKeyDown={onKey}>
        {tabs.map((t) => (
          <button
            key={t.id}
            role="tab"
            id={`tab-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={`tabpanel-${t.id}`}
            tabIndex={tab === t.id ? 0 : -1}
            className={tab === t.id ? 'on' : ''}
            onClick={() => store.set({ leftTab: t.id })}
            title={t.label}
          >
            {t.icon}
            <span className="tab-label">{t.label}</span>
          </button>
        ))}
      </div>
      <div className="tabpanel" role="tabpanel" id={`tabpanel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === 'media' && <MediaBin />}
        {tab === 'text' && <TextPanel />}
        {tab === 'captions' && <CaptionsPanel />}
        {tab === 'transitions' && <TransitionsPanel />}
        {tab === 'filters' && <FiltersPanel />}
        {tab === 'adjustment' && <AdjustmentPanel />}
      </div>
    </aside>
  );
}

function kindIcon(kind: Asset['kind']) {
  return kind === 'video' ? <IconFilm size={14} /> : kind === 'audio' ? <IconMusic size={14} /> : <IconImage size={14} />;
}

function MediaBin() {
  const doc = useEditor(docOf)!;
  const status = useEditor((s) => s.assetStatus);
  const importing = useEditor((s) => s.importing);
  const offline = doc.assets.filter((a) => status[a.id]?.offline);
  return (
    <div className="bin">
      <div className="panel-actions">
        <button className="btn primary wide" onClick={() => void importDialog()} disabled={!!importing}>
          <IconImport /> Import media
        </button>
      </div>
      {importing && (
        <div className="progress-line" role="status" aria-live="polite">
          <span>
            Reading {importing.done}/{importing.total} file{importing.total > 1 ? 's' : ''}…
          </span>
          <progress max={importing.total} value={importing.done} aria-label="Import progress" />
        </div>
      )}
      {offline.length > 0 && (
        <div className="notice warn" role="alert">
          <IconWarning size={16} /> {offline.length} file{offline.length > 1 ? 's are' : ' is'} offline. Relink {offline.length > 1 ? 'them' : 'it'} to preview and export.
        </div>
      )}
      {doc.assets.length === 0 ? (
        <div className="empty">
          <div className="empty-art" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
          <p className="empty-title">Bring in your footage</p>
          <p>Import video, audio or images, or drop files anywhere on this window. Originals are never changed.</p>
        </div>
      ) : (
        <ul className="asset-list" aria-label="Media in this project">
          {doc.assets.map((a) => (
            <AssetRow key={a.id} asset={a} status={status[a.id]} fps={doc.project.fps} used={ops.assetUsage(doc, a.id)} />
          ))}
        </ul>
      )}
    </div>
  );
}

function AssetRow({ asset, status, fps, used }: { asset: Asset; status: AssetStatus | undefined; fps: number; used: number }) {
  // A thumbnail that fails to load falls back to the kind icon instead of a broken image.
  const [brokenThumb, setBrokenThumb] = useState<string | null>(null);
  const offline = !!status?.offline;
  const onPointerDown = (e: RPointerEvent) => {
    if (offline || (e.target as HTMLElement).closest('button')) return;
    startPanelDrag(e, { kind: 'asset', id: asset.id, name: asset.name });
  };
  const meta =
    asset.kind === 'image'
      ? `${asset.width}×${asset.height} · still`
      : asset.kind === 'audio'
        ? `${formatSeconds(asset.durationSec)} · ${asset.codec}`
        : `${formatSeconds(asset.durationSec)} · ${asset.width}×${asset.height} · ${asset.sourceFps ? `${Math.round(asset.sourceFps * 100) / 100} fps` : ''}`;
  return (
    <li className={`asset${offline ? ' offline' : ''}`} onPointerDown={onPointerDown} title={asset.localPath}>
      <div className="asset-thumb" aria-hidden="true">
        {asset.thumbPath && !offline && asset.thumbPath !== brokenThumb ? (
          <img src={backend.mediaUrl(asset.thumbPath)} alt="" draggable={false} onError={() => setBrokenThumb(asset.thumbPath)} />
        ) : (
          <span className="thumb-icon">{kindIcon(asset.kind)}</span>
        )}
        {asset.kind !== 'image' && <span className="thumb-dur">{formatTimecode(asset.durationTicks, fps)}</span>}
      </div>
      <div className="asset-info">
        <span className="asset-name">
          {kindIcon(asset.kind)} {asset.name}
        </span>
        <span className="asset-meta">{meta}</span>
        <span className="asset-badges">
          {offline && <span className="badge danger">Offline</span>}
          {used > 0 && <span className="badge">{used} on timeline</span>}
          {status?.proxy === 'running' && (
            <span className="badge info">
              Preview copy {Math.round(status.proxyProgress * 100)}%{' '}
              <button className="link-btn" onClick={() => void cancelProxy(asset.id)}>
                Cancel
              </button>
            </span>
          )}
          {status?.proxy === 'ready' && <span className="badge ok" title="The preview plays a copy made for it; export always uses the original.">Preview copy</span>}
          {status?.proxy === 'failed' && (
            <span className="badge danger" title={status.proxyError ?? ''}>
              Preview copy failed{' '}
              <button className="link-btn" onClick={() => void startProxy(asset.id)}>
                Retry
              </button>
            </span>
          )}
          {status?.needsProxy && status.proxy === 'none' && !offline && (
            <button className="link-btn" onClick={() => void startProxy(asset.id)}>
              Make preview copy
            </button>
          )}
        </span>
      </div>
      <div className="asset-actions">
        {offline ? (
          <button className="btn small" onClick={() => void relink(asset.id)} aria-label={`Relink ${asset.name}`}>
            <IconLink size={14} /> Relink
          </button>
        ) : (
          <button className="icon-btn" onClick={() => addAssetToTimeline(asset.id)} aria-label={`Add ${asset.name} to the timeline`} title="Add to timeline">
            <IconPlus />
          </button>
        )}
        <button className="icon-btn" onClick={() => void removeAssetConfirmed(asset.id)} aria-label={`Remove ${asset.name} from the project`} title="Remove from project">
          <IconTrash size={16} />
        </button>
      </div>
    </li>
  );
}

function TextPanel() {
  const doc = useEditor(docOf)!;
  const sel = useEditor((s) => s.selection);
  const fps = doc.project.fps;
  return (
    <div className="text-panel">
      <p className="panel-sub">Add text</p>
      <ul className="gallery preset-gallery add-text" aria-label="Add text">
        <li className="tile">
          <button className="tile-main" onClick={() => addTextAtPlayhead('plain')} aria-label="Add default text" title="Default text">
            <span className="tile-thumb preset-thumb" aria-hidden="true">
              <span className="preset-aa" style={lookCss({ color: '#ffffff', stroke: null, shadow: { ...DEFAULT_SHADOW }, background: null })}>
                Default
              </span>
            </span>
          </button>
        </li>
        {TEXT_PRESETS.map((p) => (
          <li className="tile" key={p.id}>
            <button className="tile-main" onClick={() => addTextAtPlayhead('plain', { ...p.look })} aria-label={`Add text: ${p.name}`} title={p.name} data-text-preset={p.id}>
              <span className="tile-thumb preset-thumb" aria-hidden="true">
                <span className="preset-aa" style={lookCss(p.look)}>
                  Aa
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      <div className="panel-actions grid2">
        <button className="btn" onClick={() => addTextAtPlayhead('title')}>
          <IconPlus size={14} /> Title
        </button>
        <button className="btn" onClick={() => addTextAtPlayhead('lower')}>
          <IconPlus size={14} /> Lower third
        </button>
      </div>
      <div className="panel-actions grid2">
        <button className="btn" onClick={() => store.set({ leftTab: 'captions' })}>
          Auto captions
        </button>
        <button className="btn" onClick={() => void importSrtDialog()} title="Import a caption file (.srt)">
          Local captions
        </button>
      </div>
      <p className="panel-hint">New text starts at the playhead and lasts 3 seconds. Style and animate it in the inspector.</p>
      {doc.textOverlays.length === 0 ? (
        <div className="empty small">
          <p className="empty-title">No text yet</p>
          <p>Pick a style above to add text.</p>
        </div>
      ) : (
        <ul className="item-list" aria-label="Text overlays">
          {[...doc.textOverlays]
            .sort((a, b) => a.startTicks - b.startTicks)
            .map((t) => (
              <li key={t.id}>
                <button
                  className={`item${sel?.kind === 'text' && sel.id === t.id ? ' on' : ''}`}
                  aria-pressed={sel?.kind === 'text' && sel.id === t.id}
                  onClick={() => {
                    select({ kind: 'text', id: t.id });
                    seek(t.startTicks);
                  }}
                >
                  <span className="item-title">{t.text.split('\n')[0]}</span>
                  <span className="item-meta">
                    {formatTimecode(t.startTicks, fps)} → {formatTimecode(t.endTicks, fps)}
                  </span>
                </button>
              </li>
            ))}
        </ul>
      )}
    </div>
  );
}

const mb = (bytes: number) => `${Math.round(bytes / 1048576)} MB`;

/** Choices kept while the app is open. */
const autoPrefs = { language: 'auto', length: 'medium' as CaptionLength, removeFillers: false, replace: true, hints: '', model: '' };

/** CapCut's Auto captions: recognise the speech on the timeline and add captions. */
function AutoCaptions({ hasCaptions }: { hasCaptions: boolean }) {
  const speech = useEditor((s) => s.speech);
  const [o, setO] = useState(autoPrefs);
  const set = (patch: Partial<typeof autoPrefs>) => {
    Object.assign(autoPrefs, patch);
    setO({ ...autoPrefs });
  };
  useEffect(() => {
    if (!speech.status) void loadSpeechStatus();
  }, [speech.status]);
  const st = speech.status;
  const modelId = o.model || st?.defaultModel || 'small';
  const model = st?.models.find((m) => m.id === modelId);
  const ready = !!st?.engineInstalled && !!model?.installed;
  const job = speech.job;
  const needBytes = (st && !st.engineInstalled ? st.engineSizeBytes : 0) + (model && !model.installed ? model.sizeBytes : 0);
  return (
    <section className="auto-captions" aria-label="Auto captions">
      <p className="panel-sub">Auto captions</p>
      <p className="panel-hint">Recognises the speech on the timeline and adds captions, with each word timed. Runs on this computer; your sound never leaves it.</p>
      <div className="field">
        <label className="field-label" htmlFor="ac-lang">
          Spoken language
        </label>
        <select id="ac-lang" className="select" value={o.language} onChange={(e) => set({ language: e.target.value })} disabled={!!job}>
          {SPEECH_LANGUAGES.map((l) => (
            <option key={l.code} value={l.code}>
              {l.name}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label className="field-label" htmlFor="ac-length">
          Caption length
        </label>
        <select id="ac-length" className="select" value={o.length} onChange={(e) => set({ length: e.target.value as CaptionLength })} disabled={!!job}>
          {(Object.keys(CAPTION_LENGTHS) as CaptionLength[]).map((k) => (
            <option key={k} value={k}>
              {CAPTION_LENGTHS[k].label}
            </option>
          ))}
        </select>
      </div>
      <Toggle label="Identify filler words" checked={o.removeFillers} onChange={(v) => set({ removeFillers: v })} disabled={!!job} hint="Leaves um, uh and the like out of the captions." />
      <details className="style-details">
        <summary>More options</summary>
        <div className="field">
          <label className="field-label" htmlFor="ac-hints">
            Names and words to expect
          </label>
          <input id="ac-hints" className="input" value={o.hints} maxLength={300} placeholder="e.g. Shappy, KVK, Rise of Kingdoms" onChange={(e) => set({ hints: e.target.value })} disabled={!!job} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="ac-model">
            Speech model
          </label>
          <select id="ac-model" className="select" value={modelId} onChange={(e) => set({ model: e.target.value })} disabled={!!job}>
            {(st?.models ?? []).map((m) => (
              <option key={m.id} value={m.id}>
                {m.name} · {mb(m.sizeBytes)}
                {m.installed ? ' · downloaded' : ''}
              </option>
            ))}
          </select>
          {model && <p className="field-hint">{model.note}</p>}
          {model?.installed && st && st.models.filter((m) => m.installed).length > 1 && (
            <button className="link-btn" onClick={() => void removeSpeechModel(model.id)} disabled={!!job}>
              Delete this model ({mb(model.sizeBytes)})
            </button>
          )}
        </div>
      </details>
      {job ? (
        <div className="job-progress" role="status">
          <span>
            {job.kind === 'install' ? 'Downloading speech recognition' : job.note.replace(/…$/, '')} · {Math.round(job.progress * 100)}%
          </span>
          <progress max={1} value={job.progress} aria-label={job.kind === 'install' ? 'Download progress' : 'Recognition progress'} />
          <button className="btn small" onClick={() => void cancelSpeechJob()}>
            Cancel
          </button>
        </div>
      ) : !isDesktop() ? (
        <p className="notice">Auto captions work in the desktop app.</p>
      ) : !st ? null : !ready ? (
        <div className="notice download-card">
          <p>
            Auto captions need speech recognition (whisper.cpp, free and open source): a one-time download of {mb(needBytes)} into Clipyard’s data folder, checked before use.
          </p>
          <button className="btn primary" onClick={() => void installSpeech(modelId)}>
            Download ({mb(needBytes)})
          </button>
        </div>
      ) : (
        <div className="generate-row">
          <label className="check-inline">
            <input type="checkbox" checked={o.replace && hasCaptions} onChange={(e) => set({ replace: e.target.checked })} disabled={!hasCaptions} />
            <span>Delete current captions</span>
          </label>
          <button
            className="btn primary"
            onClick={() => void autoCaptions({ model: modelId, language: o.language, hints: o.hints, length: o.length, removeFillers: o.removeFillers, replace: o.replace || !hasCaptions })}
          >
            Generate
          </button>
        </div>
      )}
      {speech.error && (
        <p className="notice warn" role="alert">
          {speech.error}
        </p>
      )}
    </section>
  );
}

/** CapCut's caption Templates: a ready-made look (most with the word highlight) for every caption. */
function CaptionTemplates({ hasWords }: { hasWords: boolean }) {
  const doc = useEditor(docOf)!;
  const cs = doc.captionStyle;
  return (
    <section className="caption-templates" aria-label="Caption templates">
      <p className="panel-sub">Templates</p>
      <ul className="gallery template-gallery" aria-label="Caption templates">
        {CAPTION_TEMPLATES.map((t) => {
          const on = matchesTemplate(cs.style, cs.highlight, t);
          const word = (hl: boolean): CSSProperties =>
            hl && t.highlight ? (t.highlight.mode === 'box' ? { background: t.highlight.color, borderRadius: 4, padding: '0 3px' } : { color: t.highlight.color }) : {};
          const sample = t.look.textCase === 'upper' ? ['THE', 'QUICK'] : ['The', 'quick'];
          return (
            <li key={t.id} className={`tile${on ? ' on' : ''}`}>
              <button
                className="tile-main"
                aria-pressed={on}
                aria-label={`${on ? 'Selected: ' : 'Use caption template '}${t.name}`}
                title={t.name}
                data-caption-template={t.id}
                onClick={() => apply(`Caption template: ${t.name}`, (d) => ops.setCaptionStyle(d, { style: { ...t.look }, highlight: t.highlight, enabled: true }))}
              >
                <span className="tile-thumb template-thumb" aria-hidden="true">
                  <span className="template-sample" style={{ ...lookCss(t.look), fontWeight: t.look.bold ? 800 : 500 }}>
                    {sample[0]} <span style={word(true)}>{sample[1]}</span>
                  </span>
                </span>
                <span className="tile-name">{t.name}</span>
              </button>
            </li>
          );
        })}
      </ul>
      <p className="panel-hint">{hasWords ? 'Applies to every caption. Word highlights follow the speech.' : 'Applies to every caption. Word highlights need auto captions (they know when each word is spoken).'}</p>
    </section>
  );
}

function CaptionsPanel() {
  const doc = useEditor(docOf)!;
  const sel = useEditor((s) => s.selection);
  const style = doc.captionStyle;
  const fps = doc.project.fps;
  return (
    <div className="captions-panel">
      <AutoCaptions hasCaptions={doc.captions.length > 0} />
      {doc.captions.length > 0 && <CaptionTemplates hasWords={doc.captions.some((c) => !!c.words?.length)} />}
      <p className="panel-sub">Captions</p>
      <div className="panel-actions grid2">
        <button className="btn" onClick={() => void importSrtDialog()}>
          <IconImport size={14} /> Import .srt
        </button>
        <button className="btn" onClick={addCaptionAtPlayhead}>
          <IconPlus size={14} /> Add at playhead
        </button>
      </div>
      <Toggle
        label="Burn captions into the video"
        checked={style.enabled}
        onChange={(v) => apply('Caption style', (d) => ops.setCaptionStyle(d, { enabled: v }), 'capstyle:enabled')}
        hint="Shown in the preview and drawn into the export."
      />
      {doc.captions.length === 0 ? (
        <div className="empty small">
          <p className="empty-title">No captions</p>
          <p>Create them from the speech above, import a SubRip (.srt) file, or add them by hand.</p>
        </div>
      ) : (
        <>
          <div className="list-head">
            <span>
              {doc.captions.length} caption{doc.captions.length > 1 ? 's' : ''}
            </span>
            <button className="link-btn" onClick={() => void exportSrt()}>
              Save as .srt…
            </button>
          </div>
          <ul className="item-list" aria-label="Captions">
            {doc.captions.map((c) => {
              const on = sel?.kind === 'caption' && sel.id === c.id;
              return (
                <li key={c.id}>
                  <button
                    className={`item cue${on ? ' on' : ''}`}
                    aria-pressed={on}
                    onClick={() => {
                      select({ kind: 'caption', id: c.id });
                      seek(c.startTicks);
                    }}
                  >
                    <span className="item-meta">{describeCue(c, fps)}</span>
                    <span className="item-title">{c.text}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
      <p className="panel-hint">Select a caption to edit its wording and timing, style every caption (Text tab) or animate them (Animation tab).</p>
    </div>
  );
}

// ───────────────────────────── galleries ─────────────────────────────

/** One gallery item: click (or Enter) applies it, dragging puts it on the timeline. */
function GalleryTile({
  name,
  label,
  thumb,
  on = false,
  badge,
  drag,
  onApply,
  onRemove,
  removeLabel,
}: {
  /** What clicking does, for screen readers and the tooltip. */
  name: string;
  label: string;
  thumb: ReactNode;
  on?: boolean;
  badge?: string;
  drag: Omit<PanelDrag, 'x' | 'y'>;
  onApply: () => void;
  onRemove?: () => void;
  removeLabel?: string;
}) {
  return (
    <li className={`tile${on ? ' on' : ''}`} onPointerDown={(e) => startPanelDrag(e, drag)}>
      <button className="tile-main" onClick={onApply} aria-label={name} aria-pressed={on} title={name}>
        <span className="tile-thumb" aria-hidden="true">
          {thumb}
          {badge && <span className="tile-badge">{badge}</span>}
          <span className="tile-add">
            <IconPlus size={12} />
          </span>
        </span>
        <span className="tile-name">{label}</span>
      </button>
      {onRemove && (
        <button className="tile-remove no-drag" onClick={onRemove} aria-label={removeLabel} title={removeLabel}>
          <IconClose size={11} />
        </button>
      )}
    </li>
  );
}

function ThumbImage({ src }: { src: string }) {
  return src ? <img src={src} alt="" draggable={false} /> : <span className="tile-icon" />;
}

function targetName(doc: ProjectDoc, t: Selection | null): string {
  if (!t) return 'a new adjustment layer at the playhead';
  if (t.kind === 'adjust') return `the adjustment layer “${doc.adjustments.find((a) => a.id === t.id)?.name ?? ''}”`;
  const c = doc.clips.find((x) => x.id === t.id);
  return `the clip “${doc.assets.find((a) => a.id === c?.assetId)?.name ?? 'clip'}”`;
}

/** Says where a click in the Filters or Adjustment panel will go. */
function TargetLine({ doc, target }: { doc: ProjectDoc; target: Selection | null }) {
  return (
    <p className="target-line">
      Click to apply to <strong>{targetName(doc, target)}</strong>, or drag onto a clip or an empty spot on the timeline.
    </p>
  );
}

function lookOf(doc: ProjectDoc, t: Selection | null) {
  if (!t) return null;
  return t.kind === 'clip' ? (doc.clips.find((c) => c.id === t.id) ?? null) : (doc.adjustments.find((a) => a.id === t.id) ?? null);
}

const TRANSITION_NAME: Record<TransitionKind, string> = {
  crossfade: 'Dissolve',
  dipBlack: 'Dip to black',
  dipWhite: 'Dip to white',
  slide: 'Slide',
  push: 'Push',
  wipe: 'Wipe',
};
const DIRECTION_ARROW: Record<TransitionDirection, string> = { left: '←', right: '→', up: '↑', down: '↓' };

interface TransitionItem {
  kind: TransitionKind;
  direction: TransitionDirection;
  name: string;
}
const TRANSITION_GROUPS: ReadonlyArray<{ title: string; items: TransitionItem[] }> = [
  { title: 'Basic', items: (['crossfade', 'dipBlack', 'dipWhite'] as const).map((kind) => ({ kind, direction: 'left' as const, name: TRANSITION_NAME[kind] })) },
  ...(['slide', 'push', 'wipe'] as const).map((kind) => ({
    title: TRANSITION_NAME[kind],
    items: ops.TRANSITION_DIRECTIONS.map((direction) => ({ kind, direction, name: `${TRANSITION_NAME[kind]} ${direction}` })),
  })),
];

/** A tiny looping demo of a transition from picture A to picture B (plays on hover). */
function TransitionThumb({ kind, direction }: { kind: TransitionKind; direction: TransitionDirection }) {
  return (
    <span className={`tr-thumb tr-${kind} dir-${direction}`}>
      <span className="tr-a">A</span>
      <span className="tr-b">B</span>
      {(kind === 'dipBlack' || kind === 'dipWhite') && <span className="tr-dip" />}
    </span>
  );
}

function TransitionsPanel() {
  const doc = useEditor(docOf)!;
  const sel = useEditor((s) => s.selection);
  const selClip = sel?.kind === 'transition' ? doc.clips.find((c) => c.id === sel.id) : undefined;
  const current = selClip?.transitionIn ?? null;
  const applyItem = (it: TransitionItem) => (selClip ? applyTransitionToClip(selClip.id, it.kind, it.direction) : applyTransitionNearPlayhead(it.kind, it.direction));
  return (
    <div className="gallery-panel">
      <p className="target-line">
        {current ? (
          <>
            Click to change the <strong>selected transition</strong>, or drag onto another cut.
          </>
        ) : (
          <>
            Click to add to the <strong>cut nearest the playhead</strong>, or drag onto a cut where two clips meet.
          </>
        )}
      </p>
      {TRANSITION_GROUPS.map((g) => (
        <section key={g.title} className="gallery-group" aria-label={`${g.title} transitions`}>
          <h3 className="gallery-title">{g.title}</h3>
          <ul className="gallery">
            {g.items.map((it) => (
              <GalleryTile
                key={`${it.kind}-${it.direction}`}
                name={`${current ? 'Change to' : 'Add'} ${it.name}`}
                label={ops.transitionHasDirection(it.kind) ? `${TRANSITION_NAME[it.kind]} ${DIRECTION_ARROW[it.direction]}` : it.name}
                thumb={<TransitionThumb kind={it.kind} direction={it.direction} />}
                on={!!current && current.kind === it.kind && (!ops.transitionHasDirection(it.kind) || current.direction === it.direction)}
                drag={{ kind: 'transition', id: it.kind, direction: it.direction, name: it.name }}
                onApply={() => applyItem(it)}
              />
            ))}
          </ul>
        </section>
      ))}
      <p className="panel-hint">Select a transition's ⧓ marker on the timeline to change its length.</p>
    </div>
  );
}

function FiltersPanel() {
  const doc = useEditor(docOf)!;
  useEditor((s) => s.selection);
  const target = lookTarget();
  const current = lookOf(doc, target)?.filter ?? null;
  const remove = () => {
    if (!target) return;
    if (target.kind === 'clip') applyFilterToClip(target.id, null);
    else apply('Remove filter', (d) => ops.updateAdjustment(d, target.id, { filter: null }));
  };
  return (
    <div className="gallery-panel">
      <TargetLine doc={doc} target={target} />
      {current && (
        <div className="current-look">
          <span>
            Now: <strong>{filterById(current.id)?.name}</strong> at {Math.round(current.intensity * 100)}%
          </span>
          <button className="link-btn" onClick={remove}>
            Remove
          </button>
        </div>
      )}
      <ul className="gallery" aria-label="Filters">
        {FILTERS.map((f) => (
          <GalleryTile
            key={f.id}
            name={`Apply the ${f.name} filter`}
            label={f.name}
            thumb={<ThumbImage src={lookThumb(NEUTRAL_ADJUST, { id: f.id, intensity: 1 } satisfies ClipFilter)} />}
            on={current?.id === f.id}
            drag={{ kind: 'filter', id: f.id, name: f.name }}
            onApply={() => applyLook(target, { filter: f.id })}
          />
        ))}
      </ul>
      <p className="panel-hint">Set a filter's strength in the Adjust tab. Filters are built from Clipyard's own adjustments, so the export looks exactly like the preview.</p>
    </div>
  );
}

function AdjustmentPanel() {
  const doc = useEditor(docOf)!;
  useEditor((s) => s.selection);
  const presets = useEditor((s) => s.presets);
  const library = useEditor((s) => s.lutLibrary);
  const lutStatus = useEditor((s) => s.lutStatus);
  const target = lookTarget();
  const currentLut = lookOf(doc, target)?.lut ?? null;
  const luts = knownLuts();
  // Load library LUTs (for their thumbnails) the first time the panel shows them.
  useEffect(() => {
    for (const l of luts) if (!lutStatus[l.path]) void loadLutTable(l.path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [luts.map((l) => l.path).join('|')]);
  const importLut = async () => {
    const l = await pickLut();
    if (l) toast('success', `Added “${l.name}” to your LUTs. Click it to apply.`);
  };
  const inLibrary = new Set(library.map((l) => l.path));
  return (
    <div className="gallery-panel">
      <TargetLine doc={doc} target={target} />
      <section className="gallery-group" aria-label="Custom adjustment">
        <h3 className="gallery-title">Custom</h3>
        <ul className="gallery">
          <GalleryTile
            name="Add an adjustment layer at the playhead"
            label="Custom adjustment"
            thumb={
              <span className="tile-icon">
                <IconAdjust size={26} />
              </span>
            }
            drag={{ kind: 'adjustment', id: 'custom', name: 'Adjustment layer' }}
            onApply={() => applyLook(null, { custom: true })}
          />
        </ul>
      </section>
      <section className="gallery-group" aria-label="My presets">
        <h3 className="gallery-title">My presets</h3>
        {presets.length === 0 ? (
          <p className="panel-hint">Make a look in a clip's Adjust tab, then choose “Save as preset” to keep it here for every project.</p>
        ) : (
          <ul className="gallery">
            {presets.map((p) => (
              <GalleryTile
                key={p.id}
                name={`Apply the preset ${p.name}`}
                label={p.name}
                thumb={<ThumbImage src={lookThumb(p.color, p.filter, p.lut && lutTables.has(p.lut.path) ? { path: p.lut.path, table: lutTables.get(p.lut.path)! } : null)} />}
                badge={p.lut ? 'LUT' : undefined}
                drag={{ kind: 'preset', id: p.id, name: p.name }}
                onApply={() => applyLook(target, { preset: p.id })}
                onRemove={() => deletePreset(p.id)}
                removeLabel={`Delete the preset ${p.name}`}
              />
            ))}
          </ul>
        )}
      </section>
      <section className="gallery-group" aria-label="LUTs">
        <div className="gallery-head">
          <h3 className="gallery-title">LUTs</h3>
          <button className="btn small" onClick={() => void importLut()}>
            <IconImport size={14} /> Import .cube
          </button>
        </div>
        {luts.length === 0 ? (
          <p className="panel-hint">Import a .cube LUT to grade with it. Imported LUTs stay here for every project.</p>
        ) : (
          <ul className="gallery">
            {luts.map((l) => {
              const table = lutTables.get(l.path);
              const failed = lutStatus[l.path]?.state === 'failed';
              return (
                <GalleryTile
                  key={l.path}
                  name={failed ? `${l.name} could not be read` : `Apply the LUT ${l.name}`}
                  label={l.name}
                  thumb={table ? <ThumbImage src={lookThumb(NEUTRAL_ADJUST, null, { path: l.path, table })} /> : <span className={`tile-icon lut${failed ? ' failed' : ''}`}>{failed ? '!' : 'LUT'}</span>}
                  on={currentLut?.path === l.path}
                  drag={{ kind: 'lut', id: l.path, name: l.name }}
                  onApply={() => (failed ? toast('error', lutStatus[l.path]?.error ?? 'That LUT file could not be read.') : applyLook(target, { lut: l }))}
                  onRemove={inLibrary.has(l.path) ? () => forgetLut(l.path) : undefined}
                  removeLabel={`Remove ${l.name} from your LUTs`}
                />
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
