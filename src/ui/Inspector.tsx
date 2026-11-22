import { useEffect, useState, type ReactNode } from 'react';
import { dimensionsFor, resolutionOf, type ResolutionPreset } from '../model/doc';
import * as ops from '../model/ops';
import { formatSeconds, formatTimecode } from '../model/ticks';
import type { AspectPreset, CaptionCue, Clip, ProjectDoc, TextAlign, TextOverlay } from '../model/types';
import {
  apply,
  deleteSelection,
  docOf,
  moveSelectionToTrack,
  reorderSelection,
  splitAtPlayhead,
  trimSelectionToPlayhead,
  useEditor,
} from '../state/store';
import { ColorField, Segmented, SliderField, TimecodeInput, Toggle } from './fields';
import { IconArrowDown, IconArrowUp, IconChevronLeft, IconChevronRight, IconRipple, IconSplit, IconTrash } from './icons';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="insp-section">
      <h3>{title}</h3>
      {children}
    </section>
  );
}

export function Inspector() {
  const doc = useEditor(docOf)!;
  const sel = useEditor((s) => s.selection);
  let body: ReactNode;
  if (sel?.kind === 'clip') {
    const clip = doc.clips.find((c) => c.id === sel.id);
    body = clip ? <ClipInspector doc={doc} clip={clip} /> : null;
  } else if (sel?.kind === 'text') {
    const t = doc.textOverlays.find((x) => x.id === sel.id);
    body = t ? <TextInspector doc={doc} t={t} /> : null;
  } else if (sel?.kind === 'caption') {
    const c = doc.captions.find((x) => x.id === sel.id);
    body = c ? <CaptionInspector doc={doc} cue={c} /> : null;
  }
  return (
    <aside className="inspector panel" aria-label="Inspector">
      {body ?? <ProjectInspector doc={doc} />}
    </aside>
  );
}

function ProjectInspector({ doc }: { doc: ProjectDoc }) {
  const p = doc.project;
  const res = resolutionOf(doc);
  const setCanvas = (aspect: AspectPreset, r: ResolutionPreset) => {
    const { width, height } = dimensionsFor(aspect, r);
    apply('Change canvas', (d) => ops.setCanvas(d, aspect, width, height));
  };
  return (
    <div className="insp">
      <header className="insp-head">
        <span className="insp-kind">Project</span>
        <h2>{p.name}</h2>
      </header>
      <Section title="Canvas">
        <Segmented<AspectPreset>
          label="Aspect ratio"
          value={p.aspect}
          onChange={(a) => setCanvas(a, res)}
          options={[
            { value: '9:16', label: '9:16' },
            { value: '16:9', label: '16:9' },
            { value: '1:1', label: '1:1' },
          ]}
        />
        <Segmented<ResolutionPreset>
          label="Resolution"
          value={res}
          onChange={(r) => setCanvas(p.aspect, r)}
          options={[
            { value: '1080p', label: '1080p' },
            { value: '720p', label: '720p' },
          ]}
        />
        <ColorField label="Background" value={p.background} onChange={(v) => apply('Background colour', (d) => ops.setBackground(d, v), 'bg')} />
        <dl className="facts">
          <dt>Size</dt>
          <dd>
            {p.width}×{p.height}
          </dd>
          <dt>Frame rate</dt>
          <dd>{p.fps} fps (fixed)</dd>
          <dt>Duration</dt>
          <dd>
            {formatTimecode(p.durationTicks, p.fps)} · {p.durationTicks} frames
          </dd>
        </dl>
      </Section>
      <Section title="Tracks">
        <ul className="track-settings">
          {ops.sortedTracks(doc).map((t) => (
            <li key={t.id}>
              <span>
                {t.name} <small>({t.kind})</small>
              </span>
              <span className="row-actions">
                <Toggle label={t.muted ? 'Muted' : 'Audio on'} checked={!t.muted} onChange={(v) => apply(v ? 'Unmute track' : 'Mute track', (d) => ops.setTrackMuted(d, t.id, !v))} />
                <button
                  className="icon-btn small"
                  aria-label={`Remove track ${t.name}`}
                  title="Remove empty track"
                  onClick={() => apply('Remove track', (d) => ops.removeTrack(d, t.id))}
                >
                  <IconTrash size={14} />
                </button>
              </span>
            </li>
          ))}
        </ul>
        <div className="row-actions">
          <button className="btn small" onClick={() => apply('Add video track', (d) => ops.addTrack(d, 'video').doc)}>
            + Video track
          </button>
          <button className="btn small" onClick={() => apply('Add audio track', (d) => ops.addTrack(d, 'audio').doc)}>
            + Audio track
          </button>
        </div>
      </Section>
      <p className="panel-hint">Select a clip, text or caption to edit it here.</p>
    </div>
  );
}

function ClipInspector({ doc, clip }: { doc: ProjectDoc; clip: Clip }) {
  const asset = doc.assets.find((a) => a.id === clip.assetId)!;
  const fps = doc.project.fps;
  const dur = ops.clipDuration(clip);
  const list = ops.trackClips(doc, clip.trackId);
  const idx = list.findIndex((c) => c.id === clip.id);
  const prev = list[idx - 1];
  const track = doc.tracks.find((t) => t.id === clip.trackId)!;
  const isVisual = asset.kind !== 'audio';
  const limit = asset.kind === 'image' ? ops.MAX_IMAGE_SEC * fps : asset.durationTicks;
  const touching = prev && (ops.clipEnd(prev) === clip.startTicks || !!clip.transitionIn);
  const key = (k: string) => `clip:${clip.id}:${k}`;
  const upd = (label: string, patch: ops.ClipPatch, k: string) => apply(label, (d) => ops.updateClip(d, clip.id, patch), key(k));

  return (
    <div className="insp">
      <header className="insp-head">
        <span className="insp-kind">{asset.kind === 'video' ? 'Video clip' : asset.kind === 'audio' ? 'Audio clip' : 'Image clip'} · {track.name}</span>
        <h2 title={asset.localPath}>{asset.name}</h2>
      </header>
      <div className="insp-toolbar" role="toolbar" aria-label="Clip actions">
        <button className="icon-btn" onClick={splitAtPlayhead} aria-label="Split at playhead" title="Split at playhead (S)">
          <IconSplit />
        </button>
        <button className="icon-btn" onClick={() => reorderSelection(-1)} aria-label="Swap with previous clip" title="Swap with previous clip (Ctrl+Left)">
          <IconChevronLeft />
        </button>
        <button className="icon-btn" onClick={() => reorderSelection(1)} aria-label="Swap with next clip" title="Swap with next clip (Ctrl+Right)">
          <IconChevronRight />
        </button>
        <button className="icon-btn" onClick={() => moveSelectionToTrack(-1)} aria-label="Move to track above" title="Move to track above (Alt+Up)">
          <IconArrowUp />
        </button>
        <button className="icon-btn" onClick={() => moveSelectionToTrack(1)} aria-label="Move to track below" title="Move to track below (Alt+Down)">
          <IconArrowDown />
        </button>
        <button className="icon-btn" onClick={() => deleteSelection(true)} aria-label="Ripple delete" title="Delete and close gap (Shift+Delete)">
          <IconRipple />
        </button>
        <button className="icon-btn danger" onClick={() => deleteSelection(false)} aria-label="Delete clip" title="Delete (Delete)">
          <IconTrash />
        </button>
      </div>

      <Section title="Timing">
        <div className="duration-compare" aria-label="Source and timeline durations">
          <div>
            <span>Source media</span>
            <strong>{asset.kind === 'image' ? 'Still image' : formatSeconds(asset.durationSec)}</strong>
          </div>
          <div>
            <span>On timeline</span>
            <strong>{formatSeconds(dur / fps)}</strong>
          </div>
        </div>
        {asset.kind !== 'image' && (
          <div className="source-bar" aria-hidden="true">
            <span style={{ left: `${(clip.inTicks / limit) * 100}%`, width: `${(dur / limit) * 100}%` }} />
          </div>
        )}
        <TimecodeInput label="Starts at (timeline)" value={clip.startTicks} fps={fps} onCommit={(t) => apply('Move clip', (d) => ops.moveClip(d, clip.id, t))} />
        <div className="two-col">
          <TimecodeInput
            label="Source in"
            value={clip.inTicks}
            fps={fps}
            max={clip.outTicks - 1}
            onCommit={(t) => apply('Set in point', (d) => ops.setClipSource(d, clip.id, t, clip.outTicks))}
          />
          <TimecodeInput
            label="Source out"
            value={clip.outTicks}
            fps={fps}
            min={clip.inTicks + 1}
            max={limit}
            onCommit={(t) => apply('Set out point', (d) => ops.setClipSource(d, clip.id, clip.inTicks, t))}
          />
        </div>
        <div className="row-actions">
          <button className="btn small" onClick={() => trimSelectionToPlayhead('start')} title="Trim start to playhead (Q)">
            Trim start to playhead
          </button>
          <button className="btn small" onClick={() => trimSelectionToPlayhead('end')} title="Trim end to playhead (W)">
            Trim end to playhead
          </button>
          {track.kind === 'audio' && (
            <button className="btn small" onClick={() => apply('End with video', (d) => ops.endWithVideo(d, clip.id))} title="Trim this clip so it ends with the last video clip or text">
              End with the video
            </button>
          )}
        </div>
      </Section>

      {isVisual && (
        <Section title="Crossfade">
          {prev ? (
            touching ? (
              <>
                <Toggle
                  label={`Crossfade from “${doc.assets.find((a) => a.id === prev.assetId)?.name ?? 'previous clip'}”`}
                  checked={!!clip.transitionIn}
                  onChange={(v) => apply(v ? 'Add crossfade' : 'Remove crossfade', (d) => ops.setTransition(d, clip.id, v ? Math.min(Math.round(fps / 2), dur - 1, ops.clipDuration(prev) - 1) : 0))}
                  hint="The clip overlaps the previous one; the project gets shorter by the crossfade length."
                />
                {clip.transitionIn && (
                  <SliderField
                    label="Crossfade length"
                    value={clip.transitionIn.durationTicks / fps}
                    min={1 / fps}
                    max={Math.max(1 / fps, Math.min(ops.MAX_TRANSITION_SEC, (Math.min(dur, ops.clipDuration(prev)) - 1) / fps))}
                    step={1 / fps}
                    unit="s"
                    onChange={(v) => apply('Crossfade length', (d) => ops.setTransition(d, clip.id, Math.max(1, Math.round(v * fps))), key('xf'))}
                  />
                )}
              </>
            ) : (
              <p className="panel-hint">There is a gap before this clip. Use “Remove gaps” or move it next to the previous clip to crossfade.</p>
            )
          ) : (
            <p className="panel-hint">This is the first clip on its track, so there is nothing to crossfade from.</p>
          )}
        </Section>
      )}

      {isVisual && (
        <Section title="Position & crop">
          <div className="row-actions">
            <button className="btn small" onClick={() => apply('Fit to canvas', (d) => ops.fitClip(d, clip.id, 'fit'))}>
              Fit
            </button>
            <button className="btn small" onClick={() => apply('Fill canvas', (d) => ops.fitClip(d, clip.id, 'fill'))}>
              Fill
            </button>
            <button
              className="btn small"
              onClick={() => apply('Reset crop', (d) => ops.updateClip(d, clip.id, { crop: { left: 0, top: 0, right: 0, bottom: 0 } }))}
            >
              Reset crop
            </button>
          </div>
          <SliderField label="Horizontal position" value={clip.transform.x} min={-1} max={2} step={0.005} scale={100} unit="%" onChange={(v) => upd('Move clip on canvas', { transform: { x: v } }, 'x')} />
          <SliderField label="Vertical position" value={clip.transform.y} min={-1} max={2} step={0.005} scale={100} unit="%" onChange={(v) => upd('Move clip on canvas', { transform: { y: v } }, 'y')} />
          <SliderField label="Scale" value={clip.transform.scale} min={0.05} max={5} step={0.01} scale={100} unit="%" onChange={(v) => upd('Scale clip', { transform: { scale: v } }, 'scale')} />
          <div className="two-col">
            <SliderField label="Crop left" value={clip.crop.left} min={0} max={0.9} step={0.005} scale={100} unit="%" onChange={(v) => upd('Crop', { crop: { left: v } }, 'cl')} />
            <SliderField label="Crop right" value={clip.crop.right} min={0} max={0.9} step={0.005} scale={100} unit="%" onChange={(v) => upd('Crop', { crop: { right: v } }, 'cr')} />
            <SliderField label="Crop top" value={clip.crop.top} min={0} max={0.9} step={0.005} scale={100} unit="%" onChange={(v) => upd('Crop', { crop: { top: v } }, 'ct')} />
            <SliderField label="Crop bottom" value={clip.crop.bottom} min={0} max={0.9} step={0.005} scale={100} unit="%" onChange={(v) => upd('Crop', { crop: { bottom: v } }, 'cb')} />
          </div>
        </Section>
      )}

      {asset.hasAudio && (
        <Section title="Audio">
          <Toggle label="Mute this clip" checked={clip.muted} onChange={(v) => upd(v ? 'Mute clip' : 'Unmute clip', { muted: v }, 'mute')} />
          {track.muted && <p className="panel-hint">The whole “{track.name}” track is muted.</p>}
          <SliderField label="Volume" value={clip.volume} min={0} max={1} step={0.01} scale={100} unit="%" disabled={clip.muted} onChange={(v) => upd('Volume', { volume: v }, 'vol')} />
          <div className="two-col">
            <TimecodeInput label="Fade in" value={clip.fadeInTicks} fps={fps} max={dur - clip.fadeOutTicks} onCommit={(t) => upd('Fade in', { fadeInTicks: t }, 'fi')} />
            <TimecodeInput label="Fade out" value={clip.fadeOutTicks} fps={fps} max={dur - clip.fadeInTicks} onCommit={(t) => upd('Fade out', { fadeOutTicks: t }, 'fo')} />
          </div>
        </Section>
      )}
    </div>
  );
}

function TextArea({ label, value, onCommit }: { label: string; value: string; onCommit: (v: string) => boolean }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <div className="field">
      <label htmlFor="insp-text">{label}</label>
      <textarea
        id="insp-text"
        rows={3}
        value={text}
        maxLength={ops.MAX_TEXT_LENGTH}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          if (text !== value && !onCommit(text)) setText(value);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) (e.target as HTMLTextAreaElement).blur();
        }}
      />
      <p className="field-hint">
        {text.length}/{ops.MAX_TEXT_LENGTH} · Ctrl+Enter to apply
      </p>
    </div>
  );
}

function TextInspector({ doc, t }: { doc: ProjectDoc; t: TextOverlay }) {
  const fps = doc.project.fps;
  const upd = (label: string, patch: ops.TextPatch, k: string) => apply(label, (d) => ops.updateText(d, t.id, patch), `text:${t.id}:${k}`);
  return (
    <div className="insp">
      <header className="insp-head">
        <span className="insp-kind">Text overlay</span>
        <h2>{t.text.split('\n')[0]}</h2>
      </header>
      <div className="insp-toolbar" role="toolbar" aria-label="Text actions">
        <button className="icon-btn danger" onClick={() => deleteSelection(false)} aria-label="Delete text" title="Delete (Delete)">
          <IconTrash />
        </button>
      </div>
      <Section title="Content">
        <TextArea label="Text" value={t.text} onCommit={(v) => upd('Edit text', { text: v }, 'text')} />
      </Section>
      <Section title="Timing">
        <div className="two-col">
          <TimecodeInput label="Starts" value={t.startTicks} fps={fps} max={t.endTicks - 1} onCommit={(v) => upd('Text start', { startTicks: v }, 'start')} />
          <TimecodeInput label="Ends" value={t.endTicks} fps={fps} min={t.startTicks + 1} onCommit={(v) => upd('Text end', { endTicks: v }, 'end')} />
        </div>
      </Section>
      <Section title="Style">
        <SliderField label="Size" value={t.fontSize} min={8} max={400} step={1} unit="px" onChange={(v) => upd('Text size', { fontSize: v }, 'size')} />
        <ColorField label="Colour" value={t.color} onChange={(v) => upd('Text colour', { color: v }, 'color')} />
        <Toggle label="Bold" checked={t.bold} onChange={(v) => upd('Bold', { bold: v }, 'bold')} />
        <Segmented<TextAlign>
          label="Alignment"
          value={t.align}
          onChange={(v) => upd('Align text', { align: v }, 'align')}
          options={[
            { value: 'left', label: 'Left' },
            { value: 'center', label: 'Centre' },
            { value: 'right', label: 'Right' },
          ]}
        />
        <Toggle label="Backing box" checked={t.boxColor !== null} onChange={(v) => upd('Text box', { boxColor: v ? '#111216' : null }, 'box')} />
        {t.boxColor !== null && (
          <>
            <ColorField label="Box colour" value={t.boxColor} onChange={(v) => upd('Box colour', { boxColor: v }, 'boxc')} />
            <SliderField label="Box opacity" value={t.boxOpacity} min={0} max={1} step={0.05} scale={100} unit="%" onChange={(v) => upd('Box opacity', { boxOpacity: v }, 'boxo')} />
          </>
        )}
      </Section>
      <Section title="Position">
        <SliderField label="Horizontal" value={t.x} min={-0.5} max={1.5} step={0.005} scale={100} unit="%" onChange={(v) => upd('Move text', { x: v }, 'x')} />
        <SliderField label="Vertical" value={t.y} min={-0.5} max={1.5} step={0.005} scale={100} unit="%" onChange={(v) => upd('Move text', { y: v }, 'y')} />
      </Section>
    </div>
  );
}

function CaptionInspector({ doc, cue }: { doc: ProjectDoc; cue: CaptionCue }) {
  const fps = doc.project.fps;
  const upd = (label: string, patch: Partial<Omit<CaptionCue, 'id'>>, k: string) => apply(label, (d) => ops.updateCue(d, cue.id, patch), `cue:${cue.id}:${k}`);
  return (
    <div className="insp">
      <header className="insp-head">
        <span className="insp-kind">Caption</span>
        <h2>{cue.text.split('\n')[0]}</h2>
      </header>
      <div className="insp-toolbar" role="toolbar" aria-label="Caption actions">
        <button className="icon-btn danger" onClick={() => deleteSelection(false)} aria-label="Delete caption" title="Delete (Delete)">
          <IconTrash />
        </button>
      </div>
      <Section title="Wording">
        <TextArea label="Caption text" value={cue.text} onCommit={(v) => upd('Edit caption', { text: v }, 'text')} />
      </Section>
      <Section title="Timing">
        <div className="two-col">
          <TimecodeInput label="Starts" value={cue.startTicks} fps={fps} max={cue.endTicks - 1} onCommit={(v) => upd('Caption start', { startTicks: v }, 'start')} />
          <TimecodeInput label="Ends" value={cue.endTicks} fps={fps} min={cue.startTicks + 1} onCommit={(v) => upd('Caption end', { endTicks: v }, 'end')} />
        </div>
        <p className="panel-hint">Shown for {formatSeconds((cue.endTicks - cue.startTicks) / fps)}. Style is shared by all captions (Captions tab).</p>
        {!doc.captionStyle.enabled && <p className="notice warn">Captions are not burned in. Turn on “Burn captions into the video” in the Captions tab.</p>}
      </Section>
    </div>
  );
}
