import { useRef, useState, type KeyboardEvent, type PointerEvent as RPointerEvent } from 'react';
import * as ops from '../model/ops';
import { describeCue } from '../model/srt';
import { formatSeconds, formatTimecode } from '../model/ticks';
import type { Asset } from '../model/types';
import { backend } from '../platform/backend';
import {
  addAssetToTimeline,
  addCaptionAtPlayhead,
  addTextAtPlayhead,
  apply,
  cancelProxy,
  docOf,
  exportSrt,
  importDialog,
  importSrtDialog,
  relink,
  removeAssetConfirmed,
  seek,
  select,
  startProxy,
  store,
  useEditor,
  type AssetStatus,
} from '../state/store';
import { ColorField, SliderField, Toggle } from './fields';
import { IconCaptions, IconFilm, IconImage, IconImport, IconLink, IconMusic, IconPlus, IconText, IconTrash, IconWarning } from './icons';

export function LeftPanel() {
  const tab = useEditor((s) => s.leftTab);
  const tabs: Array<{ id: 'media' | 'text' | 'captions'; label: string; icon: JSX.Element }> = [
    { id: 'media', label: 'Media', icon: <IconFilm size={16} /> },
    { id: 'text', label: 'Text', icon: <IconText size={16} /> },
    { id: 'captions', label: 'Captions', icon: <IconCaptions size={16} /> },
  ];
  const onKey = (e: KeyboardEvent) => {
    const i = tabs.findIndex((t) => t.id === tab);
    if (e.key === 'ArrowRight') store.set({ leftTab: tabs[(i + 1) % tabs.length].id });
    if (e.key === 'ArrowLeft') store.set({ leftTab: tabs[(i - 1 + tabs.length) % tabs.length].id });
  };
  return (
    <aside className="left-panel panel" aria-label="Library">
      <div className="tabs" role="tablist" aria-label="Library sections" onKeyDown={onKey}>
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
          >
            {t.icon}
            {t.label}
          </button>
        ))}
      </div>
      <div className="tabpanel" role="tabpanel" id={`tabpanel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === 'media' && <MediaBin />}
        {tab === 'text' && <TextPanel />}
        {tab === 'captions' && <CaptionsPanel />}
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
  const drag = useRef<{ x: number; y: number; started: boolean } | null>(null);
  // A thumbnail that fails to load falls back to the kind icon instead of a broken image.
  const [brokenThumb, setBrokenThumb] = useState<string | null>(null);
  const offline = !!status?.offline;
  const onPointerDown = (e: RPointerEvent) => {
    if (e.button !== 0 || offline) return;
    if ((e.target as HTMLElement).closest('button')) return;
    drag.current = { x: e.clientX, y: e.clientY, started: false };
    const move = (ev: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      if (!d.started && Math.hypot(ev.clientX - d.x, ev.clientY - d.y) > 6) d.started = true;
      if (d.started) store.set({ binDrag: { assetId: asset.id, name: asset.name, x: ev.clientX, y: ev.clientY } });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      drag.current = null;
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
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
          {status?.proxy === 'ready' && <span className="badge ok" title="Preview uses a low-resolution copy; export uses the original.">Preview copy</span>}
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
      <div className="panel-actions grid3">
        <button className="btn" onClick={() => addTextAtPlayhead('title')}>
          <IconPlus size={14} /> Title
        </button>
        <button className="btn" onClick={() => addTextAtPlayhead('lower')}>
          <IconPlus size={14} /> Lower third
        </button>
        <button className="btn" onClick={() => addTextAtPlayhead('plain')}>
          <IconPlus size={14} /> Plain
        </button>
      </div>
      <p className="panel-hint">New text starts at the playhead and lasts 3 seconds. Drag it on the canvas or set it in the inspector.</p>
      {doc.textOverlays.length === 0 ? (
        <div className="empty small">
          <p className="empty-title">No text yet</p>
          <p>Add a title, a lower third or plain text.</p>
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

function CaptionsPanel() {
  const doc = useEditor(docOf)!;
  const sel = useEditor((s) => s.selection);
  const style = doc.captionStyle;
  const fps = doc.project.fps;
  const setStyle = (patch: Partial<typeof style>, key: string) => apply('Caption style', (d) => ops.setCaptionStyle(d, patch), `capstyle:${key}`);
  return (
    <div className="captions-panel">
      <div className="panel-actions grid2">
        <button className="btn" onClick={() => void importSrtDialog()}>
          <IconImport size={14} /> Import .srt
        </button>
        <button className="btn" onClick={addCaptionAtPlayhead}>
          <IconPlus size={14} /> Add at playhead
        </button>
      </div>
      <Toggle label="Burn captions into the video" checked={style.enabled} onChange={(v) => setStyle({ enabled: v }, 'enabled')} hint="Shown in the preview and drawn into the export." />
      <details className="style-details">
        <summary>Caption style</summary>
        <SliderField label="Size" value={style.fontSize} min={12} max={160} step={1} unit="px" onChange={(v) => setStyle({ fontSize: v }, 'size')} />
        <SliderField label="Distance from bottom" value={style.bottomMargin} min={0} max={0.6} step={0.01} scale={100} unit="%" onChange={(v) => setStyle({ bottomMargin: v }, 'margin')} />
        <ColorField label="Text colour" value={style.color} onChange={(v) => setStyle({ color: v }, 'color')} />
        <Toggle label="Backing box" checked={style.boxColor !== null} onChange={(v) => setStyle({ boxColor: v ? '#000000' : null }, 'box')} />
        {style.boxColor !== null && (
          <>
            <ColorField label="Box colour" value={style.boxColor} onChange={(v) => setStyle({ boxColor: v }, 'boxcolor')} />
            <SliderField label="Box opacity" value={style.boxOpacity} min={0} max={1} step={0.05} scale={100} unit="%" onChange={(v) => setStyle({ boxOpacity: v }, 'boxop')} />
          </>
        )}
      </details>
      {doc.captions.length === 0 ? (
        <div className="empty small">
          <p className="empty-title">No captions</p>
          <p>Import a SubRip (.srt) file or add captions by hand. Automatic transcription is not included.</p>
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
      <p className="panel-hint">Tip: select a caption, then edit its wording and timing in the inspector or drag its edges on the timeline.</p>
    </div>
  );
}
