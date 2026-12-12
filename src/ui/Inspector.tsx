import { useEffect, useState, type ReactNode } from 'react';
import { placeRect, rotatedRect } from '../model/composition';
import { dimensionsFor, resolutionOf, resolutionOptions, type ResolutionPreset } from '../model/doc';
import { ADJUST_GROUPS, adjustRange, FILTERS, spillType } from '../model/look';
import * as ops from '../model/ops';
import { shortcut } from './platform';
import { formatSeconds, formatTimecode } from '../model/ticks';
import type {
  AdjustmentItem,
  AspectPreset,
  CaptionCue,
  ClipCanvas,
  ClipFilter,
  ClipLut,
  Clip,
  ColorAdjust,
  DenoiseLevel,
  KeyframeEase,
  KeyframeProp,
  MaskShape,
  ProjectDoc,
  TextOverlay,
  TextStyle,
  TransitionDirection,
  TransitionKind,
} from '../model/types';
import {
  apply,
  applyBackgroundToTrack,
  applyLookToTrack,
  applyTransitionToTrack,
  cancelVariant,
  clipFrameAtPlayhead,
  deleteSelection,
  detachClipAudio,
  docOf,
  duplicateSelection,
  freezeAtPlayhead,
  jumpToKeyframe,
  knownLuts,
  moveSelectionToTrack,
  normalizeClipLoudness,
  NORMALIZE_TARGET_LUFS,
  pickLut,
  playhead,
  reattachClipAudio,
  reorderSelection,
  resetClipProps,
  retryVariant,
  savePreset,
  select,
  setClipReversed,
  setClipSpeed,
  splitAtPlayhead,
  startPicking,
  stopPicking,
  store,
  toggleKeyframeAtPlayhead,
  trimSelectionToPlayhead,
  useEditor,
  usePausedFrame,
  type VariantKind,
} from '../state/store';
import { AnimationTab } from './AnimationTab';
import { TextAnimationPanel, TextBasicPanel } from './TextPanels';
import { mergeStyle } from '../model/textStyle';
import { AspectPicker } from './AspectPicker';
import { fromDb, toDb } from './volume';
import { ColorField, NumberField, RotationDial, Segmented, SliderField, TimecodeInput, Toggle } from './fields';
import {
  IconAlignBottom,
  IconAlignHCenter,
  IconAlignLeft,
  IconAlignRight,
  IconAlignTop,
  IconAlignVCenter,
  IconArrowDown,
  IconArrowUp,
  IconChevronLeft,
  IconChevronRight,
  IconReset,
  IconRipple,
  IconSplit,
  IconTrash,
} from './icons';

function Section({ title, children, extra, onReset, resetLabel }: { title: string; children: ReactNode; extra?: ReactNode; onReset?: () => void; resetLabel?: string }) {
  return (
    <section className="insp-section">
      <h3>
        <span>{title}</span>
        <span className="insp-section-tools">
          {extra}
          {onReset && (
            <button type="button" className="icon-btn small reset-btn" onClick={onReset} aria-label={resetLabel ?? `Reset ${title.toLowerCase()}`} title={resetLabel ?? `Reset ${title.toLowerCase()}`}>
              <IconReset size={14} />
            </button>
          )}
        </span>
      </h3>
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
  } else if (sel?.kind === 'adjust') {
    const item = doc.adjustments.find((a) => a.id === sel.id);
    body = item ? <AdjustmentInspector key={item.id} doc={doc} item={item} /> : null;
  } else if (sel?.kind === 'transition') {
    const clip = doc.clips.find((c) => c.id === sel.id);
    body = clip?.transitionIn ? <TransitionInspector doc={doc} clip={clip} /> : null;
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
        <div className="field">
          <span className="field-label">Aspect ratio</span>
          <AspectPicker value={p.aspect} onChange={(a) => setCanvas(a, res)} compact />
        </div>
        <Segmented<ResolutionPreset>
          label="Resolution"
          value={res}
          onChange={(r) => setCanvas(p.aspect, r)}
          options={resolutionOptions(p.aspect)}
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
        <p className="field-hint">Exports can be made at 720p up to 4K in the Export dialog.</p>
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

/** Progress / failure of a derived copy (reversed or noise-reduced) the clip is waiting for. */
function VariantNote({ assetId, kind, what }: { assetId: string; kind: VariantKind; what: string }) {
  const v = useEditor((s) => s.assetStatus[assetId]?.variants[kind]);
  if (!v || v.state === 'ready') return null;
  if (v.state === 'running') {
    return (
      <p className="panel-hint" role="status">
        Building the {what}… {Math.round(v.progress * 100)}%{' '}
        <button className="link-btn" onClick={() => void cancelVariant(assetId, kind)}>
          Cancel
        </button>
      </p>
    );
  }
  return (
    <p className="notice warn">
      The {what} couldn't be built: {v.error}{' '}
      <button className="link-btn" onClick={() => retryVariant(assetId, kind)}>
        Try again
      </button>
    </p>
  );
}

const TRANSITION_LABELS: Record<TransitionKind, string> = {
  crossfade: 'Dissolve',
  dipBlack: 'Dip to black',
  dipWhite: 'Dip to white',
  slide: 'Slide',
  push: 'Push',
  wipe: 'Wipe',
};

const DIRECTION_OPTIONS: Array<{ value: TransitionDirection; label: string; title: string }> = [
  { value: 'left', label: '←', title: 'Towards the left' },
  { value: 'right', label: '→', title: 'Towards the right' },
  { value: 'up', label: '↑', title: 'Upwards' },
  { value: 'down', label: '↓', title: 'Downwards' },
];


type ClipTab = 'video' | 'audio' | 'speed' | 'animation' | 'adjust';
type VideoSub = 'basic' | 'removebg' | 'mask';
let lastTab: ClipTab = 'video';
let lastSub: VideoSub = 'basic';

/**
 * ◀ ◆ ▶ next to an animatable property (keyframe controls): jump to the previous keyframe,
 * add or remove one at the playhead, jump to the next. The diamond is filled when there is a
 * keyframe here, outlined in the accent colour when the property is animated elsewhere.
 * Position passes both X and Y: they are keyed together.
 */
function KeyframeControls({ clip, props, k, name }: { clip: Clip; props: KeyframeProp[]; k: number | null; name: string }) {
  const times = ops.keyframeTimes(clip, props);
  const rel = Math.floor(playhead()) - clip.startTicks;
  const here = k !== null && times.includes(k);
  const animated = times.length > 0;
  const state = here ? 'on' : animated ? 'animated' : 'off';
  const label = k === null ? `Move the playhead over the clip to keyframe ${name}` : here ? `Remove the ${name} keyframe here` : `Add a ${name} keyframe here`;
  return (
    <span className="kf-controls">
      {animated && (
        <button type="button" className="kf-nav" aria-label={`Previous ${name} keyframe`} title={`Previous ${name} keyframe`} disabled={!times.some((t) => t < rel)} onClick={() => jumpToKeyframe(clip.id, -1, props)}>
          ◀
        </button>
      )}
      <button type="button" className={`kf-btn ${state}`} aria-label={label} title={label} aria-pressed={here} disabled={k === null} onClick={() => toggleKeyframeAtPlayhead(clip.id, props)}>
        <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
          <path d="M6 1 L11 6 L6 11 L1 6 Z" />
        </svg>
      </button>
      {animated && (
        <button type="button" className="kf-nav" aria-label={`Next ${name} keyframe`} title={`Next ${name} keyframe`} disabled={!times.some((t) => t > rel)} onClick={() => jumpToKeyframe(clip.id, 1, props)}>
          ▶
        </button>
      )}
    </span>
  );
}

/** How many keyframes the section has, and the curve of the keyframe under the playhead. */
function KeyframeBar({ clip, k, props }: { clip: Clip; k: number | null; props: KeyframeProp[] }) {
  const times = ops.keyframeTimes(clip, props);
  if (!times.length) return null;
  const atHere = k === null ? [] : props.filter((p) => clip.keyframes[p].some((x) => x.t === k));
  const ease = atHere.length ? clip.keyframes[atHere[0]].find((x) => x.t === k)!.ease : null;
  return (
    <div className="kf-bar">
      <span className="kf-count">
        {times.length} keyframe{times.length === 1 ? '' : 's'} · ◀ ▶ jump between them
      </span>
      {ease && k !== null && (
        <Segmented<KeyframeEase>
          label="Curve to next keyframe"
          value={ease}
          onChange={(v) =>
            apply('Keyframe curve', (d) => {
              let doc = d;
              for (const p of atHere) doc = ops.setKeyframeEase(doc, clip.id, p, k, v);
              return doc;
            })
          }
          options={[
            { value: 'linear', label: 'Linear' },
            { value: 'smooth', label: 'Ease in & out' },
          ]}
        />
      )}
    </div>
  );
}

function ClipInspector({ doc, clip }: { doc: ProjectDoc; clip: Clip }) {
  const asset = doc.assets.find((a) => a.id === clip.assetId)!;
  const track = doc.tracks.find((t) => t.id === clip.trackId)!;
  const isFreeze = clip.freezeTicks !== null;
  const isVisual = asset.kind !== 'audio' && !clip.audioOnly;
  const hasSound = asset.hasAudio && !isFreeze;
  const hasSpeed = !isFreeze && asset.kind !== 'image';
  // Order: Video, Audio, Speed, Animation, Adjust.
  const tabs: Array<{ id: ClipTab; label: string }> = [
    ...(isVisual ? [{ id: 'video' as const, label: 'Video' }] : []),
    ...(hasSound || !isVisual ? [{ id: 'audio' as const, label: 'Audio' }] : []),
    ...(hasSpeed ? [{ id: 'speed' as const, label: 'Speed' }] : []),
    ...(isVisual ? [{ id: 'animation' as const, label: 'Animation' }] : []),
    ...(isVisual ? [{ id: 'adjust' as const, label: 'Adjust' }] : []),
  ];
  const [tab, setTab] = useState<ClipTab>(lastTab);
  const active = tabs.some((t) => t.id === tab) ? tab : tabs[0].id;
  const choose = (t: ClipTab) => {
    lastTab = t;
    setTab(t);
  };
  const kindLabel = clip.audioOnly
    ? 'Detached sound'
    : isFreeze
      ? 'Freeze frame'
      : asset.kind === 'video'
        ? 'Video clip'
        : asset.kind === 'audio'
          ? 'Audio clip'
          : 'Image clip';

  return (
    <div className="insp">
      <header className="insp-head">
        <span className="insp-kind">
          {kindLabel} · {track.name}
        </span>
        <h2 title={asset.localPath}>{asset.name}</h2>
      </header>
      <div className="insp-toolbar" role="toolbar" aria-label="Clip actions">
        <button className="icon-btn" onClick={splitAtPlayhead} aria-label="Split at playhead" title="Split at playhead (S)">
          <IconSplit />
        </button>
        <button className="icon-btn" onClick={() => reorderSelection(-1)} aria-label="Swap with previous clip" title={`Swap with previous clip (${shortcut('Ctrl+Left')})`}>
          <IconChevronLeft />
        </button>
        <button className="icon-btn" onClick={() => reorderSelection(1)} aria-label="Swap with next clip" title={`Swap with next clip (${shortcut('Ctrl+Right')})`}>
          <IconChevronRight />
        </button>
        <button className="icon-btn" onClick={() => moveSelectionToTrack(-1)} aria-label="Move to track above" title={`Move to track above (${shortcut('Alt+Up')})`}>
          <IconArrowUp />
        </button>
        <button className="icon-btn" onClick={() => moveSelectionToTrack(1)} aria-label="Move to track below" title={`Move to track below (${shortcut('Alt+Down')})`}>
          <IconArrowDown />
        </button>
        <button className="icon-btn" onClick={duplicateSelection} aria-label="Duplicate clip" title={`Duplicate (${shortcut('Ctrl+D')})`}>
          ⧉
        </button>
        <button className="icon-btn" onClick={() => deleteSelection(true)} aria-label="Ripple delete" title={`Delete and close gap (${shortcut('Shift+Delete')})`}>
          <IconRipple />
        </button>
        <button className="icon-btn danger" onClick={() => deleteSelection(false)} aria-label="Delete clip" title="Delete (Delete)">
          <IconTrash />
        </button>
      </div>
      {tabs.length > 1 && (
        <div className="insp-tabs" role="tablist" aria-label="Clip settings">
          {tabs.map((t) => (
            <button
              key={t.id}
              role="tab"
              id={`clip-tab-${t.id}`}
              aria-selected={active === t.id}
              aria-controls={`clip-panel-${t.id}`}
              className={active === t.id ? 'on' : ''}
              onClick={() => choose(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
      )}
      <div role="tabpanel" id={`clip-panel-${active}`} aria-labelledby={`clip-tab-${active}`}>
        {active === 'video' && <VideoTab doc={doc} clip={clip} />}
        {active === 'audio' && <AudioTab doc={doc} clip={clip} />}
        {active === 'speed' && <SpeedTab clip={clip} />}
        {active === 'animation' && <AnimationTab clip={clip} fps={doc.project.fps} />}
        {active === 'adjust' && <AdjustTab clip={clip} />}
      </div>
    </div>
  );
}

const keyOf = (clip: Clip, k: string) => `clip:${clip.id}:${k}`;

function TimingSection({ doc, clip }: { doc: ProjectDoc; clip: Clip }) {
  const asset = doc.assets.find((a) => a.id === clip.assetId)!;
  const track = doc.tracks.find((t) => t.id === clip.trackId)!;
  const fps = doc.project.fps;
  const dur = ops.clipDuration(clip);
  const isFreeze = clip.freezeTicks !== null;
  const limit = asset.kind === 'image' ? ops.MAX_IMAGE_SEC * fps : asset.durationTicks;
  return (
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
          <span style={{ left: `${(clip.inTicks / limit) * 100}%`, width: `${(Math.max(1, clip.outTicks - clip.inTicks) / limit) * 100}%` }} />
        </div>
      )}
      <TimecodeInput label="Starts at (timeline)" value={clip.startTicks} fps={fps} onCommit={(t) => apply('Move clip', (d) => ops.moveClip(d, clip.id, t))} />
      {isFreeze ? (
        <div className="two-col">
          <TimecodeInput
            label="Frozen frame (source)"
            value={clip.inTicks}
            fps={fps}
            max={Math.max(0, limit - 1)}
            onCommit={(t) => apply('Choose frame', (d) => ops.setClipSource(d, clip.id, t, t + 1))}
          />
          <TimecodeInput
            label="Hold for"
            value={dur}
            fps={fps}
            min={1}
            max={ops.MAX_FREEZE_SEC * fps}
            onCommit={(t) => apply('Freeze length', (d) => ops.trimClipEnd(d, clip.id, clip.startTicks + t))}
          />
        </div>
      ) : (
        <div className="two-col">
          <TimecodeInput
            label="Source in"
            value={Math.round(clip.inTicks)}
            fps={fps}
            max={Math.round(clip.outTicks) - 1}
            onCommit={(t) => apply('Set in point', (d) => ops.setClipSource(d, clip.id, t, Math.round(clip.outTicks)))}
          />
          <TimecodeInput
            label="Source out"
            value={Math.round(clip.outTicks)}
            fps={fps}
            min={Math.round(clip.inTicks) + 1}
            max={limit}
            onCommit={(t) => apply('Set out point', (d) => ops.setClipSource(d, clip.id, Math.round(clip.inTicks), t))}
          />
        </div>
      )}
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
  );
}

function TransitionSection({ doc, clip }: { doc: ProjectDoc; clip: Clip }) {
  const fps = doc.project.fps;
  const list = ops.trackClips(doc, clip.trackId);
  const prev = list[list.findIndex((c) => c.id === clip.id) - 1];
  const touching = !!prev && ops.clipEnd(prev) === clip.startTicks;
  const xfMax = Math.max(1, ops.maxTransitionTicks(doc, clip.id));
  const transition = clip.transitionIn;
  const dup = transition ? ops.transitionDuplicateFrames(doc, clip.id) : { outgoing: 0, incoming: 0 };
  const prevName = prev ? doc.assets.find((a) => a.id === prev.assetId)?.name ?? 'the previous clip' : '';
  const dupNote =
    dup.outgoing + dup.incoming > 0 ? (
      <p className="panel-hint dup-note" role="note">
        Not enough footage past the cut:{' '}
        {[
          dup.outgoing > 0 && `the last frame of “${prevName}” repeats for ${dup.outgoing} frame${dup.outgoing === 1 ? '' : 's'}`,
          dup.incoming > 0 && `this clip’s first frame repeats for ${dup.incoming} frame${dup.incoming === 1 ? '' : 's'}`,
        ]
          .filter(Boolean)
          .join(' and ')}
        . Clip lengths stay the same.
      </p>
    ) : null;
  const audioTrack = doc.tracks.find((t) => t.id === clip.trackId)!.kind === 'audio';
  const setTransitionKind = (kind: TransitionKind | 'none') => {
    if (kind === 'none') apply('Remove transition', (d) => ops.setTransition(d, clip.id, 0));
    else {
      const d0 = transition?.durationTicks ?? Math.min(Math.round(fps / 2), xfMax);
      const d = kind === 'dipBlack' || kind === 'dipWhite' ? Math.max(2, d0) : d0;
      apply(transition ? 'Change transition' : 'Add transition', (x) => ops.setTransition(x, clip.id, d, { kind }));
    }
  };
  if (audioTrack) {
    return (
      <Section title="Crossfade">
        {prev && touching ? (
          <>
            <Toggle
              label="Crossfade from the previous clip"
              checked={!!transition}
              onChange={(v) => apply(v ? 'Add crossfade' : 'Remove crossfade', (d) => ops.setTransition(d, clip.id, v ? Math.min(Math.round(fps / 2), xfMax) : 0, { kind: 'crossfade' }))}
            />
            {transition && (
              <SliderField
                label="Crossfade length"
                value={transition.durationTicks / fps}
                min={1 / fps}
                max={xfMax / fps}
                step={1 / fps}
                unit="s"
                onChange={(v) => apply('Crossfade length', (d) => ops.setTransition(d, clip.id, Math.max(1, Math.round(v * fps))), keyOf(clip, 'xf'))}
              />
            )}
            {dupNote}
          </>
        ) : (
          <p className="panel-hint">Crossfades need a clip right before this one on the same track, with no gap.</p>
        )}
      </Section>
    );
  }
  return (
    <Section title="Transition in">
      {prev ? (
        touching ? (
          <>
            <div className="field">
              <label htmlFor={`tr-${clip.id}`}>From “{doc.assets.find((a) => a.id === prev.assetId)?.name ?? 'previous clip'}”</label>
              <select id={`tr-${clip.id}`} value={transition?.kind ?? 'none'} onChange={(e) => setTransitionKind(e.target.value as TransitionKind | 'none')}>
                <option value="none">None (cut)</option>
                {ops.TRANSITION_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {TRANSITION_LABELS[k]}
                  </option>
                ))}
              </select>
            </div>
            {transition && (
              <>
                {ops.transitionHasDirection(transition.kind) && (
                  <Segmented<TransitionDirection>
                    label="Direction"
                    value={transition.direction}
                    options={DIRECTION_OPTIONS}
                    onChange={(v) => apply('Transition direction', (d) => ops.setTransition(d, clip.id, transition.durationTicks, { direction: v }))}
                  />
                )}
                <SliderField
                  label="Length"
                  value={transition.durationTicks / fps}
                  min={(transition.kind === 'dipBlack' || transition.kind === 'dipWhite' ? 2 : 1) / fps}
                  max={xfMax / fps}
                  step={1 / fps}
                  unit="s"
                  onChange={(v) => apply('Transition length', (d) => ops.setTransition(d, clip.id, Math.max(1, Math.round(v * fps))), keyOf(clip, 'xf'))}
                />
                <div className="row-actions">
                  <button className="btn small" onClick={() => applyTransitionToTrack(clip.id)} title="Use this transition on every cut of this track">
                    Apply to all cuts on this track
                  </button>
                </div>
              </>
            )}
            {dupNote}
            <p className="panel-hint">The transition plays across the cut, half before and half after. Clips don’t move and the video keeps its length.</p>
          </>
        ) : (
          <p className="panel-hint">There is a gap before this clip. Use “Remove gaps” or move it next to the previous clip to add a transition.</p>
        )
      ) : (
        <p className="panel-hint">This is the first clip on its track, so there is nothing to transition from.</p>
      )}
    </Section>
  );
}

/** Edits a property at the playhead: a keyframe when animated, the fixed value otherwise. */
function useAnimated(clip: Clip) {
  usePausedFrame(); // re-render when the playhead moves (while paused)
  useEditor((s) => s.playing);
  const k = clipFrameAtPlayhead(clip);
  const value = (p: KeyframeProp) => ops.propValueAt(clip, p, k ?? 0);
  const locked = (p: KeyframeProp) => clip.keyframes[p].length > 0 && k === null;
  const set = (label: string, patch: ops.ClipPatch, key: string) => apply(label, (d) => ops.updateClip(d, clip.id, patch, k ?? undefined), keyOf(clip, key));
  return { k, value, locked, set };
}

function VideoTab({ doc, clip }: { doc: ProjectDoc; clip: Clip }) {
  const [sub, setSub] = useState<VideoSub>(lastSub);
  const choose = (s: VideoSub) => {
    lastSub = s;
    setSub(s);
  };
  const subs: Array<{ id: VideoSub; label: string }> = [
    { id: 'basic', label: 'Basic' },
    { id: 'removebg', label: 'Remove BG' },
    { id: 'mask', label: 'Mask' },
  ];
  return (
    <>
      <div className="sub-tabs" role="tablist" aria-label="Video settings">
        {subs.map((s) => (
          <button key={s.id} role="tab" id={`video-sub-${s.id}`} aria-selected={sub === s.id} className={sub === s.id ? 'on' : ''} onClick={() => choose(s.id)}>
            {s.label}
            {s.id === 'removebg' && clip.chromaKey && <span className="sub-dot" aria-label="(on)" />}
            {s.id === 'mask' && clip.mask && <span className="sub-dot" aria-label="(on)" />}
          </button>
        ))}
      </div>
      <div role="tabpanel" aria-labelledby={`video-sub-${sub}`}>
        {sub === 'basic' && <BasicPanel doc={doc} clip={clip} />}
        {sub === 'removebg' && <RemoveBgPanel clip={clip} />}
        {sub === 'mask' && <MaskPanel clip={clip} />}
      </div>
    </>
  );
}

/** The clip's on-canvas box (after crop, scale, stretch and rotation) in project pixels. */
function clipBox(doc: ProjectDoc, clip: Clip, k: number | null): { w: number; h: number } {
  const a = doc.assets.find((x) => x.id === clip.assetId)!;
  const crop = { x: 0, y: 0, w: Math.max(1, a.width * (1 - clip.crop.left - clip.crop.right)), h: Math.max(1, a.height * (1 - clip.crop.top - clip.crop.bottom)) };
  const { width: W, height: H } = doc.project;
  const r = placeRect(crop, { x: 0.5, y: 0.5, scale: ops.propValueAt(clip, 'scale', k ?? 0), stretch: clip.transform.stretch }, W, H);
  const b = rotatedRect(r, ops.propValueAt(clip, 'rotation', k ?? 0));
  return { w: b.w, h: b.h };
}

function BasicPanel({ doc, clip }: { doc: ProjectDoc; clip: Clip }) {
  const fps = doc.project.fps;
  const { width: W, height: H } = doc.project;
  const dur = ops.clipDuration(clip);
  const { k, value, locked, set } = useAnimated(clip);
  const upd = (label: string, patch: ops.ClipPatch, key: string) => apply(label, (d) => ops.updateClip(d, clip.id, patch), keyOf(clip, key));
  const [uniform, setUniform] = useState(clip.transform.stretch === 1);
  useEffect(() => setUniform(clip.transform.stretch === 1), [clip.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const kc = (props: KeyframeProp[], name: string) => <KeyframeControls clip={clip} props={props} k={k} name={name} />;
  const anyLocked = (['x', 'y', 'scale', 'rotation', 'opacity'] as const).some(locked);
  const scale = value('scale');
  const stretch = clip.transform.stretch;
  // Position in pixels from the canvas centre, Y upwards.
  const px = Math.round((value('x') - 0.5) * W);
  const py = Math.round((0.5 - value('y')) * H);
  const box = clipBox(doc, clip, k);
  const align = (axis: 'x' | 'y', where: 'start' | 'centre' | 'end') => {
    const half = axis === 'x' ? box.w / 2 / W : box.h / 2 / H;
    const v = where === 'centre' ? 0.5 : where === 'start' ? half : 1 - half;
    set('Align clip', { transform: { [axis]: v } }, `align-${axis}`);
  };
  const setScaleX = (v: number) => {
    // Without uniform scale, Scale X leaves the height alone (when scale isn't animated).
    if (!uniform && !clip.keyframes.scale.length) apply('Scale clip', (d) => ops.updateClip(d, clip.id, { transform: { scale: v, stretch: (scale * stretch) / v } }), keyOf(clip, 'scale'));
    else set('Scale clip', { transform: { scale: v } }, 'scale');
  };
  return (
    <>
      <Section
        title="Transform"
        onReset={() =>
          resetClipProps(clip.id, 'Reset transform', ['x', 'y', 'scale', 'rotation'], { transform: { x: 0.5, y: 0.5, scale: 1, rotation: 0, stretch: 1, flipH: false, flipV: false } })
        }
      >
        <KeyframeBar clip={clip} k={k} props={['x', 'y', 'scale', 'rotation', 'opacity']} />
        {anyLocked && <p className="panel-hint">Move the playhead over the clip to change its animated values.</p>}
        <SliderField
          label={uniform ? 'Scale' : 'Scale X'}
          value={scale}
          min={0.05}
          max={5}
          step={0.01}
          scale={100}
          unit="%"
          extra={kc(['scale'], 'scale')}
          disabled={locked('scale')}
          onChange={setScaleX}
        />
        {!uniform && (
          <SliderField
            label="Scale Y"
            value={Math.min(10, scale * stretch)}
            min={0.05}
            max={5}
            step={0.01}
            scale={100}
            unit="%"
            disabled={locked('scale')}
            onChange={(v) => upd('Scale clip', { transform: { stretch: v / scale } }, 'stretch')}
          />
        )}
        <Toggle
          label="Uniform scale"
          checked={uniform}
          onChange={(v) => {
            setUniform(v);
            if (v && stretch !== 1) upd('Uniform scale', { transform: { stretch: 1 } }, 'stretch1');
          }}
        />
        <div className="prop-row">
          <span className="prop-label">Position</span>
          <NumberField label="X" title="Horizontal position in pixels from the centre" value={px} step={1} min={-1.5 * W} max={1.5 * W} disabled={locked('x')} onChange={(v) => set('Move clip on canvas', { transform: { x: 0.5 + v / W } }, 'x')} />
          <NumberField label="Y" title="Vertical position in pixels from the centre (up is positive)" value={py} step={1} min={-1.5 * H} max={1.5 * H} disabled={locked('y')} onChange={(v) => set('Move clip on canvas', { transform: { y: 0.5 - v / H } }, 'y')} />
          {kc(['x', 'y'], 'position')}
        </div>
        <div className="prop-row">
          <span className="prop-label">Rotate</span>
          <NumberField
            label=""
            title="Rotation in degrees"
            value={value('rotation')}
            step={1}
            decimals={1}
            unit="°"
            min={clip.keyframes.rotation.length ? ops.KEYFRAME_RANGE.rotation[0] : -360}
            max={clip.keyframes.rotation.length ? ops.KEYFRAME_RANGE.rotation[1] : 360}
            disabled={locked('rotation')}
            onChange={(v) => set('Rotate', { transform: { rotation: v } }, 'rot')}
          />
          <RotationDial value={value('rotation')} disabled={locked('rotation')} onChange={(v) => set('Rotate', { transform: { rotation: v } }, 'rot')} />
          {kc(['rotation'], 'rotation')}
        </div>
        <div className="align-row" role="group" aria-label="Align on the canvas">
          <button className="icon-btn small" onClick={() => align('x', 'start')} disabled={locked('x')} aria-label="Align left" title="Align left">
            <IconAlignLeft size={16} />
          </button>
          <button className="icon-btn small" onClick={() => align('x', 'centre')} disabled={locked('x')} aria-label="Centre horizontally" title="Centre horizontally">
            <IconAlignHCenter size={16} />
          </button>
          <button className="icon-btn small" onClick={() => align('x', 'end')} disabled={locked('x')} aria-label="Align right" title="Align right">
            <IconAlignRight size={16} />
          </button>
          <button className="icon-btn small" onClick={() => align('y', 'start')} disabled={locked('y')} aria-label="Align top" title="Align top">
            <IconAlignTop size={16} />
          </button>
          <button className="icon-btn small" onClick={() => align('y', 'centre')} disabled={locked('y')} aria-label="Centre vertically" title="Centre vertically">
            <IconAlignVCenter size={16} />
          </button>
          <button className="icon-btn small" onClick={() => align('y', 'end')} disabled={locked('y')} aria-label="Align bottom" title="Align bottom">
            <IconAlignBottom size={16} />
          </button>
        </div>
        <div className="row-actions">
          <button className="btn small" onClick={() => apply('Fit to canvas', (d) => ops.fitClip(d, clip.id, 'fit', k ?? undefined))} title="Show the whole picture">
            Fit
          </button>
          <button className="btn small" onClick={() => apply('Fill canvas', (d) => ops.fitClip(d, clip.id, 'fill', k ?? undefined))} title="Cover the whole canvas">
            Fill
          </button>
          <button className={`btn small${clip.transform.flipH ? ' on' : ''}`} aria-pressed={clip.transform.flipH} onClick={() => upd('Mirror', { transform: { flipH: !clip.transform.flipH } }, 'fliph')}>
            Mirror
          </button>
          <button className={`btn small${clip.transform.flipV ? ' on' : ''}`} aria-pressed={clip.transform.flipV} onClick={() => upd('Flip', { transform: { flipV: !clip.transform.flipV } }, 'flipv')}>
            Flip
          </button>
        </div>
      </Section>

      <Section title="Opacity" onReset={() => resetClipProps(clip.id, 'Reset opacity', ['opacity'], { opacity: 1 })}>
        <SliderField label="Opacity" value={value('opacity')} min={0} max={1} step={0.01} scale={100} unit="%" extra={kc(['opacity'], 'opacity')} disabled={locked('opacity')} onChange={(v) => set('Opacity', { opacity: v }, 'opacity')} />
      </Section>

      <Section title="Canvas" onReset={() => upd('Reset canvas', { canvas: { kind: 'none' } }, 'canvas0')}>
        <Segmented<ClipCanvas['kind']>
          label="Fill around the clip"
          value={clip.canvas.kind}
          onChange={(v) => upd('Canvas', { canvas: { kind: v } }, 'canvas')}
          options={[
            { value: 'none', label: 'None' },
            { value: 'color', label: 'Colour' },
            { value: 'blur', label: 'Blur' },
          ]}
        />
        {clip.canvas.kind === 'color' && <ColorField label="Canvas colour" value={clip.canvas.color} onChange={(v) => upd('Canvas colour', { canvas: { color: v } }, 'canvasc')} />}
        {clip.canvas.kind === 'blur' && (
          <Segmented<`${ClipCanvas['blur']}`>
            label="Blur"
            value={`${clip.canvas.blur}` as `${ClipCanvas['blur']}`}
            onChange={(v) => upd('Canvas blur', { canvas: { blur: Number(v) as ClipCanvas['blur'] } }, 'canvasb')}
            options={[
              { value: '1', label: 'Light' },
              { value: '2', label: 'Medium' },
              { value: '3', label: 'Strong' },
            ]}
          />
        )}
        <div className="row-actions">
          <button className="btn small" onClick={() => applyBackgroundToTrack(clip.id)} title="Use this canvas on every picture clip of this track">
            Apply to all clips on this track
          </button>
        </div>
        <p className="field-hint">
          {clip.canvas.kind === 'blur'
            ? 'Fills the empty canvas around the clip with a blurred, enlarged copy of it.'
            : clip.canvas.kind === 'color'
              ? 'Fills the empty canvas around the clip with a colour while the clip is on screen.'
              : 'Empty canvas shows the project background (Project settings).'}
        </p>
      </Section>

      <Section title="Fade & crop">
        <div className="two-col">
          <SliderField label="Fade in" value={clip.videoFadeInTicks / fps} min={0} max={Math.max(0, dur - clip.videoFadeOutTicks) / fps} step={1 / fps} unit="s" onChange={(v) => upd('Picture fade in', { videoFadeInTicks: Math.round(v * fps) }, 'vfi')} />
          <SliderField label="Fade out" value={clip.videoFadeOutTicks / fps} min={0} max={Math.max(0, dur - clip.videoFadeInTicks) / fps} step={1 / fps} unit="s" onChange={(v) => upd('Picture fade out', { videoFadeOutTicks: Math.round(v * fps) }, 'vfo')} />
        </div>
        <div className="two-col">
          <SliderField label="Crop left" value={clip.crop.left} min={0} max={0.9} step={0.005} scale={100} unit="%" onChange={(v) => upd('Crop', { crop: { left: v } }, 'cl')} />
          <SliderField label="Crop right" value={clip.crop.right} min={0} max={0.9} step={0.005} scale={100} unit="%" onChange={(v) => upd('Crop', { crop: { right: v } }, 'cr')} />
          <SliderField label="Crop top" value={clip.crop.top} min={0} max={0.9} step={0.005} scale={100} unit="%" onChange={(v) => upd('Crop', { crop: { top: v } }, 'ct')} />
          <SliderField label="Crop bottom" value={clip.crop.bottom} min={0} max={0.9} step={0.005} scale={100} unit="%" onChange={(v) => upd('Crop', { crop: { bottom: v } }, 'cb')} />
        </div>
        <div className="row-actions">
          <button className="btn small" onClick={() => upd('Reset crop', { crop: { left: 0, top: 0, right: 0, bottom: 0 } }, 'crop0')}>
            Reset crop
          </button>
        </div>
      </Section>

      <TransitionSection doc={doc} clip={clip} />
      <TimingSection doc={doc} clip={clip} />
    </>
  );
}

function RemoveBgPanel({ clip }: { clip: Clip }) {
  const picking = useEditor((s) => s.picking?.clipId === clip.id);
  const key = clip.chromaKey;
  const upd = (label: string, patch: ops.ClipPatch, k: string) => apply(label, (d) => ops.updateClip(d, clip.id, patch), keyOf(clip, k));
  const spill = key ? spillType(key.color) : null;
  useEffect(() => () => stopPicking(), []);
  return (
    <Section title="Chroma key" onReset={key ? () => upd('Reset chroma key', { chromaKey: { ...ops.defaultChromaKey(key.color) } }, 'key0') : undefined}>
      <Toggle label="Remove a background colour (green screen)" checked={!!key} onChange={(v) => upd(v ? 'Chroma key on' : 'Chroma key off', { chromaKey: v ? {} : null }, 'key')} />
      {key && (
        <>
          <div className="key-color-row">
            <ColorField label="Colour to remove" value={key.color} onChange={(v) => upd('Key colour', { chromaKey: { color: v } }, 'keyc')} />
            <button className={`btn small${picking ? ' on' : ''}`} aria-pressed={picking} onClick={() => (picking ? stopPicking() : startPicking(clip.id))} title="Click the colour in the preview">
              {picking ? 'Picking… (Esc)' : 'Pick from preview'}
            </button>
          </div>
          <SliderField label="Strength" value={key.strength} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(v) => upd('Key strength', { chromaKey: { strength: v } }, 'keys')} />
          <SliderField label="Edge softness" value={key.softness} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(v) => upd('Key softness', { chromaKey: { softness: v } }, 'keysoft')} />
          <Toggle
            label="Remove colour spill on edges"
            checked={key.despill}
            disabled={!spill}
            onChange={(v) => upd('Spill removal', { chromaKey: { despill: v } }, 'spill')}
            hint={!spill && 'Spill removal works for green and blue backgrounds.'}
          />
        </>
      )}
      <p className="field-hint">Works best with an evenly lit green or blue background. Combine it with a mask to cut away the edges of the set.</p>
    </Section>
  );
}

/** Small outline drawings for the "Add mask" gallery. */
const MASK_ICON: Record<MaskShape | 'none', ReactNode> = {
  none: <path d="M5 5l14 14M5 19 19 5" />,
  linear: (
    <>
      <path d="M3 12h18" />
      <path d="M5 15v4M9 15v4M13 15v4M17 15v4" opacity="0.5" />
    </>
  ),
  mirror: (
    <>
      <path d="M3 8h18M3 16h18" />
      <path d="M6 10.5v3M10 10.5v3M14 10.5v3M18 10.5v3" opacity="0.5" />
    </>
  ),
  ellipse: <circle cx="12" cy="12" r="7.5" />,
  rectangle: <rect x="4.5" y="6" width="15" height="12" rx="1" />,
  star: <path d="m12 3.5 2.6 5.6 6 .7-4.5 4.1 1.2 6-5.3-3-5.3 3 1.2-6-4.5-4.1 6-.7z" />,
  heart: <path d="M12 19.5s-7.5-4.6-7.5-10A4 4 0 0 1 12 7a4 4 0 0 1 7.5 2.5c0 5.4-7.5 10-7.5 10z" />,
  text: <path d="M6 6h12M12 6v12M9.5 18h5" />,
};
const MASK_NAMES: Record<MaskShape | 'none', string> = { none: 'None', linear: 'Line', mirror: 'Mirror', ellipse: 'Circle', rectangle: 'Rectangle', star: 'Star', heart: 'Heart', text: 'Text' };

function MaskTextField({ value, onCommit }: { value: string; onCommit: (v: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <div className="field">
      <label htmlFor="mask-text">Mask text</label>
      <input
        id="mask-text"
        value={text}
        maxLength={ops.MAX_MASK_TEXT}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => text !== value && onCommit(text)}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      />
    </div>
  );
}

function MaskPanel({ clip }: { clip: Clip }) {
  const mask = clip.mask;
  const upd = (label: string, patch: ops.ClipPatch, k: string) => apply(label, (d) => ops.updateClip(d, clip.id, patch), keyOf(clip, k));
  // While this panel is open the preview shows the mask's handles.
  useEffect(() => {
    store.set({ maskEditing: clip.id });
    return () => store.set({ maskEditing: null });
  }, [clip.id]);
  const sized = mask && mask.shape !== 'linear' && mask.shape !== 'mirror';
  return (
    <>
      <Section title="Add mask">
        <div className="mask-gallery" role="radiogroup" aria-label="Mask shape">
          {(['none', ...ops.MASK_SHAPES] as const).map((s) => {
            const on = (mask?.shape ?? 'none') === s;
            return (
              <button
                key={s}
                type="button"
                role="radio"
                aria-checked={on}
                className={`mask-tile${on ? ' on' : ''}`}
                onClick={() => upd(s === 'none' ? 'Remove mask' : 'Mask shape', { mask: s === 'none' ? null : { shape: s } }, 'mask')}
              >
                <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  {MASK_ICON[s]}
                </svg>
                <span>{MASK_NAMES[s]}</span>
              </button>
            );
          })}
        </div>
        {!mask && <p className="field-hint">Pick a shape to show only part of the clip. Drag its handles in the preview, or set it below.</p>}
      </Section>
      {mask && (
        <Section title={`${MASK_NAMES[mask.shape]} mask`} onReset={() => upd('Reset mask', { mask: { ...ops.defaultMask(mask.shape), text: mask.text } }, 'mask0')}>
          {mask.shape === 'text' && <MaskTextField value={mask.text} onCommit={(v) => upd('Mask text', { mask: { text: v } }, 'mtext')} />}
          <div className="two-col">
            <SliderField label="Centre X" value={mask.x} min={-0.5} max={1.5} step={0.005} scale={100} unit="%" onChange={(v) => upd('Move mask', { mask: { x: v } }, 'mx')} />
            <SliderField label="Centre Y" value={mask.y} min={-0.5} max={1.5} step={0.005} scale={100} unit="%" onChange={(v) => upd('Move mask', { mask: { y: v } }, 'my')} />
          </div>
          {sized && (
            <div className="two-col">
              <SliderField label="Width" value={mask.width} min={0.01} max={3} step={0.005} scale={100} unit="%" onChange={(v) => upd('Mask size', { mask: { width: v } }, 'mw')} />
              <SliderField label="Height" value={mask.height} min={0.01} max={3} step={0.005} scale={100} unit="%" onChange={(v) => upd('Mask size', { mask: { height: v } }, 'mh')} />
            </div>
          )}
          {mask.shape === 'mirror' && <SliderField label="Band thickness" value={mask.height} min={0.01} max={3} step={0.005} scale={100} unit="%" onChange={(v) => upd('Mask size', { mask: { height: v } }, 'mh')} />}
          <div className="prop-row">
            <span className="prop-label">Rotate</span>
            <NumberField label="" title="Mask rotation in degrees" value={mask.rotation} step={1} decimals={1} unit="°" min={-360} max={360} onChange={(v) => upd('Rotate mask', { mask: { rotation: v } }, 'mr')} />
            <RotationDial label="Mask rotation dial" value={mask.rotation} onChange={(v) => upd('Rotate mask', { mask: { rotation: v } }, 'mr')} />
          </div>
          <SliderField label="Feather" value={mask.feather} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(v) => upd('Mask feather', { mask: { feather: v } }, 'mf')} />
          {mask.shape === 'rectangle' && <SliderField label="Round corners" value={mask.roundness} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(v) => upd('Mask corners', { mask: { roundness: v } }, 'mround')} />}
          <Toggle label="Invert (keep the outside)" checked={mask.invert} onChange={(v) => upd('Invert mask', { mask: { invert: v } }, 'minv')} />
          <p className="field-hint">The mask follows the clip when it moves, scales or rotates.</p>
        </Section>
      )}
    </>
  );
}

const ADJUST_LABELS: Record<keyof ColorAdjust, string> = {
  temperature: 'Temp',
  tint: 'Tint',
  saturation: 'Saturation',
  exposure: 'Exposure',
  contrast: 'Contrast',
  highlights: 'Highlight',
  shadows: 'Shadow',
  whites: 'Whites',
  blacks: 'Blacks',
  brilliance: 'Brilliance',
  sharpen: 'Sharpen',
  clarity: 'Clarity',
  fade: 'Fade',
  vignette: 'Vignette',
};

interface LookValue {
  color: ColorAdjust;
  lut: ClipLut | null;
  filter: ClipFilter | null;
}
/** The look fields a clip and an adjustment layer share (same names in ClipPatch and AdjustmentPatch). */
interface LookPatch {
  color?: Partial<ColorAdjust>;
  lut?: ClipLut | null;
  lutIntensity?: number;
  filter?: ClipFilter | null;
  filterIntensity?: number;
}

/** The LUT menu's "Import…" entry (no file path starts with "::"). */
const IMPORT_LUT = '::import';

/** Save-as-preset: a name box that appears in place of the button. */
function SavePreset({ look }: { look: LookValue }) {
  const [name, setName] = useState<string | null>(null);
  if (name === null) {
    return (
      <button className="btn small" onClick={() => setName('')} title="Keep this look (adjustments, filter and LUT) in the Adjustment panel for every project">
        Save as preset
      </button>
    );
  }
  const save = () => {
    savePreset(name, look);
    setName(null);
  };
  return (
    <span className="preset-form">
      <input
        aria-label="Preset name"
        placeholder="Preset name"
        autoFocus
        maxLength={40}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') save();
          if (e.key === 'Escape') setName(null);
        }}
      />
      <button className="btn small primary" onClick={save}>
        Save
      </button>
      <button className="btn small" onClick={() => setName(null)}>
        Cancel
      </button>
    </span>
  );
}

/** Filter, LUT and colour adjustments — the Adjust tab of a clip, and the adjustment layer inspector. */
function LookEditor({ look, update, applyAll }: { look: LookValue; update: (label: string, patch: LookPatch, key: string) => void; applyAll?: ReactNode }) {
  const lutState = useEditor((s) => (look.lut ? s.lutStatus[look.lut.path] : undefined));
  useEditor((s) => s.lutLibrary);
  const luts = knownLuts();
  const chooseLut = async (v: string) => {
    if (v === '') update('Remove LUT', { lut: null }, 'lut');
    else if (v === IMPORT_LUT) {
      const l = await pickLut();
      if (l) update('Apply LUT', { lut: { ...l, intensity: look.lut?.intensity ?? 1 } }, 'lut');
    } else {
      const l = luts.find((x) => x.path === v);
      if (l) update('Apply LUT', { lut: { path: l.path, name: l.name, intensity: look.lut?.intensity ?? 1 } }, 'lut');
    }
  };
  const resetKeys = (keys: (keyof ColorAdjust)[], label: string) => update(label, { color: Object.fromEntries(keys.map((k) => [k, 0])) as Partial<ColorAdjust> }, `reset-${keys[0]}`);
  return (
    <>
      <Section title="Filter" onReset={look.filter ? () => update('Remove filter', { filter: null }, 'filter') : undefined} resetLabel="Remove the filter">
        <div className="field">
          <label htmlFor="look-filter">Filter</label>
          <select id="look-filter" value={look.filter?.id ?? ''} onChange={(e) => update(e.target.value ? 'Apply filter' : 'Remove filter', { filter: e.target.value ? { id: e.target.value, intensity: look.filter?.intensity ?? 1 } : null }, 'filter')}>
            <option value="">None</option>
            {FILTERS.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </div>
        {look.filter && (
          <SliderField label="Intensity" value={look.filter.intensity} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(v) => update('Filter intensity', { filterIntensity: v }, 'filteri')} />
        )}
        <div className="row-actions">
          <button className="link-btn" onClick={() => store.set({ leftTab: 'filters' })}>
            Browse filters with previews
          </button>
        </div>
      </Section>
      <Section title="LUT" onReset={look.lut ? () => update('Remove LUT', { lut: null }, 'lut') : undefined} resetLabel="Remove the LUT">
        <div className="field">
          <label htmlFor="look-lut">LUT</label>
          <select id="look-lut" value={look.lut?.path ?? ''} onChange={(e) => void chooseLut(e.target.value)}>
            <option value="">None</option>
            {look.lut && !luts.some((l) => l.path === look.lut!.path) && <option value={look.lut.path}>{look.lut.name}</option>}
            {luts.map((l) => (
              <option key={l.path} value={l.path}>
                {l.name}
              </option>
            ))}
            <option value={IMPORT_LUT}>Import .cube file…</option>
          </select>
        </div>
        {look.lut && (
          <>
            {lutState?.state === 'failed' && <p className="notice warn">{lutState.error} The preview shows the picture without it.</p>}
            {lutState?.state === 'loading' && <p className="panel-hint">Loading the LUT…</p>}
            <SliderField label="Intensity" value={look.lut.intensity} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(v) => update('LUT intensity', { lutIntensity: v }, 'luti')} />
          </>
        )}
      </Section>
      {ADJUST_GROUPS.map((g) => (
        <Section key={g.title} title={g.title} onReset={g.keys.some((k) => look.color[k] !== 0) ? () => resetKeys(g.keys, `Reset ${g.title.toLowerCase()}`) : undefined}>
          {g.keys.map((key) => (
            <SliderField
              key={key}
              label={ADJUST_LABELS[key]}
              value={look.color[key]}
              min={adjustRange(key)[0]}
              max={adjustRange(key)[1]}
              step={0.01}
              scale={100}
              onChange={(v) => update(ADJUST_LABELS[key], { color: { [key]: v } }, `adj-${key}`)}
            />
          ))}
        </Section>
      ))}
      <div className="row-actions look-actions">
        <SavePreset look={look} />
        {applyAll}
      </div>
    </>
  );
}

function AdjustTab({ clip }: { clip: Clip }) {
  return (
    <LookEditor
      look={clip}
      update={(label, patch, k) => apply(label, (d) => ops.updateClip(d, clip.id, patch), keyOf(clip, k))}
      applyAll={
        <button className="btn small" onClick={() => applyLookToTrack(clip.id)} title="Copy this filter, LUT and adjustments to every picture clip of this track">
          Apply to all clips on this track
        </button>
      }
    />
  );
}

function SpeedTab({ clip }: { clip: Clip }) {
  const doc = useEditor(docOf)!;
  const fps = doc.project.fps;
  const asset = doc.assets.find((a) => a.id === clip.assetId)!;
  const playsSound = asset.hasAudio && !clip.audioDetached;
  const sourceLen = clip.outTicks - clip.inTicks;
  const durSec = ops.clipDuration(clip) / fps;
  // Duration box: typing a length sets the speed that gives it.
  const setDuration = (sec: number) => {
    const speed = Math.min(ops.MAX_SPEED, Math.max(ops.MIN_SPEED, sourceLen / (sec * fps)));
    setClipSpeed(clip.id, speed, false);
  };
  return (
    <Section title="Speed & direction" onReset={clip.speed !== 1 ? () => setClipSpeed(clip.id, 1, false) : undefined} resetLabel="Back to normal speed">
      <SliderField label="Speed" value={clip.speed} min={ops.MIN_SPEED} max={ops.MAX_SPEED} step={0.05} unit="×" onChange={(v) => setClipSpeed(clip.id, v)} />
      <div className="row-actions" role="group" aria-label="Speed presets">
        {[0.25, 0.5, 1, 2, 4].map((s) => (
          <button key={s} className={`btn small${clip.speed === s ? ' on' : ''}`} aria-pressed={clip.speed === s} onClick={() => setClipSpeed(clip.id, s, false)}>
            {s}×
          </button>
        ))}
      </div>
      <div className="prop-row">
        <span className="prop-label">Duration</span>
        <span className="muted-text">{formatSeconds(sourceLen / fps)} →</span>
        <NumberField
          label=""
          title="Length on the timeline in seconds (changes the speed)"
          value={durSec}
          decimals={1}
          step={0.1}
          unit="s"
          min={Math.max(0.1, sourceLen / ops.MAX_SPEED / fps)}
          max={sourceLen / ops.MIN_SPEED / fps}
          onChange={setDuration}
        />
      </div>
      <p className="panel-hint">The clip gets shorter or longer on the timeline; clips after it on this track move with it. Keyframes move with the picture.</p>
      {playsSound && (
        <Toggle
          label="Change audio pitch"
          checked={!clip.keepPitch}
          onChange={(v) => apply(v ? 'Pitch follows speed' : 'Keep pitch', (d) => ops.updateClip(d, clip.id, { keepPitch: !v }))}
          hint={
            clip.speed < 0.25 || clip.speed > 4
              ? 'At this speed the preview plays silently; the export keeps the sound.'
              : 'On: faster sounds higher, slower sounds lower. Off: the voice keeps its pitch.'
          }
        />
      )}
      <Toggle label="Play in reverse" checked={clip.reversed} onChange={(v) => setClipReversed(clip.id, v)} />
      {clip.reversed && <VariantNote assetId={asset.id} kind="reverse" what="reversed copy" />}
      {asset.kind === 'video' && !clip.audioOnly && (
        <div className="row-actions">
          <button className="btn small" onClick={() => freezeAtPlayhead(clip.id)} title="Hold the frame under the playhead for 3 seconds (F)">
            Freeze frame at playhead
          </button>
        </div>
      )}
    </Section>
  );
}

function AudioTab({ doc, clip }: { doc: ProjectDoc; clip: Clip }) {
  const asset = doc.assets.find((a) => a.id === clip.assetId)!;
  const track = doc.tracks.find((t) => t.id === clip.trackId)!;
  const fps = doc.project.fps;
  const dur = ops.clipDuration(clip);
  const isFreeze = clip.freezeTicks !== null;
  const playsSound = asset.hasAudio && !isFreeze && !clip.audioDetached;
  const sourceVideo = clip.audioOnly && clip.detachedFrom ? doc.clips.find((c) => c.id === clip.detachedFrom) : undefined;
  const detachedClips = clip.audioDetached ? doc.clips.filter((c) => c.audioOnly && c.detachedFrom === clip.id) : [];
  const upd = (label: string, patch: ops.ClipPatch, k: string) => apply(label, (d) => ops.updateClip(d, clip.id, patch), keyOf(clip, k));
  const { k, value, locked, set } = useAnimated(clip);
  const isAudioClip = asset.kind === 'audio' || clip.audioOnly;
  return (
    <>
      {asset.hasAudio && !isFreeze && (
        <Section title="Sound">
          {clip.audioOnly && (
            <div className="row-actions">
              {sourceVideo ? (
                <>
                  <button className="btn small" onClick={() => select({ kind: 'clip', id: sourceVideo.id })}>
                    Select its video
                  </button>
                  <button className="btn small" onClick={() => reattachClipAudio(clip.id)} title={`Put this sound back into its video clip (${shortcut('Ctrl+Shift+D')})`}>
                    Re-attach to video
                  </button>
                </>
              ) : (
                <p className="panel-hint">Detached from a video clip that has since been deleted; it now plays on its own.</p>
              )}
            </div>
          )}
          {asset.kind === 'video' && !clip.audioOnly && (
            <div className="row-actions">
              {clip.audioDetached ? (
                <>
                  {detachedClips[0] && (
                    <button className="btn small" onClick={() => select({ kind: 'clip', id: detachedClips[0].id })}>
                      Select its sound
                    </button>
                  )}
                  <button className="btn small" onClick={() => reattachClipAudio(clip.id)} title={`Put the sound back into this clip (${shortcut('Ctrl+Shift+D')})`}>
                    Re-attach sound
                  </button>
                </>
              ) : (
                <button className="btn small" onClick={() => detachClipAudio(clip.id)} title={`Move this clip's sound onto its own audio clip (${shortcut('Ctrl+Shift+D')})`}>
                  Detach sound
                </button>
              )}
            </div>
          )}
          {clip.audioDetached && !clip.audioOnly ? (
            <p className="panel-hint">This clip plays silent; its sound is on an audio track where you can move, trim and adjust it separately.</p>
          ) : (
            playsSound && (
              <>
                <Toggle label="Mute this clip" checked={clip.muted} onChange={(v) => upd(v ? 'Mute clip' : 'Unmute clip', { muted: v }, 'mute')} />
                {track.muted && <p className="panel-hint">The whole “{track.name}” track is muted.</p>}
                <KeyframeBar clip={clip} k={k} props={['volume']} />
                <SliderField
                  label="Volume"
                  value={toDb(value('volume'))}
                  min={-60}
                  max={12}
                  step={0.5}
                  unit="dB"
                  disabled={clip.muted || locked('volume')}
                  extra={<KeyframeControls clip={clip} props={['volume']} k={k} name="volume" />}
                  onChange={(v) => set('Volume', { volume: fromDb(v) }, 'vol')}
                />
                <div className="row-actions">
                  <button className="btn small" onClick={() => void normalizeClipLoudness(clip.id)} title={`Measure this clip's loudness and set the volume so it plays at ${NORMALIZE_TARGET_LUFS} LUFS`}>
                    Normalize loudness
                  </button>
                  <button className="btn small" onClick={() => set('Reset volume', { volume: 1 }, 'vol0')} disabled={value('volume') === 1 || locked('volume')}>
                    0 dB
                  </button>
                </div>
                <Segmented<`${DenoiseLevel}`>
                  label="Noise reduction"
                  value={`${clip.denoise}` as `${DenoiseLevel}`}
                  onChange={(v) => upd('Noise reduction', { denoise: Number(v) as DenoiseLevel }, 'dn')}
                  options={[
                    { value: '0', label: 'Off' },
                    { value: '1', label: 'Light' },
                    { value: '2', label: 'Medium' },
                    { value: '3', label: 'Strong' },
                  ]}
                />
                {clip.denoise > 0 && !clip.reversed && <VariantNote assetId={asset.id} kind={`denoise${clip.denoise}` as VariantKind} what="noise-reduced preview" />}
                {clip.denoise > 0 && clip.reversed && <p className="panel-hint">The preview of a reversed clip plays without noise reduction; the export applies it.</p>}
                <SliderField label="Fade in" value={clip.fadeInTicks / fps} min={0} max={Math.max(0, dur - clip.fadeOutTicks) / fps} step={1 / fps} unit="s" onChange={(v) => upd('Fade in', { fadeInTicks: Math.round(v * fps) }, 'fi')} />
                <SliderField label="Fade out" value={clip.fadeOutTicks / fps} min={0} max={Math.max(0, dur - clip.fadeInTicks) / fps} step={1 / fps} unit="s" onChange={(v) => upd('Fade out', { fadeOutTicks: Math.round(v * fps) }, 'fo')} />
              </>
            )
          )}
        </Section>
      )}
      {isAudioClip && <TransitionSection doc={doc} clip={clip} />}
      {isAudioClip && <TimingSection doc={doc} clip={clip} />}
    </>
  );
}

/** A one-line name box that commits on Enter or when leaving it. */
function NameField({ label, value, onCommit }: { label: string; value: string; onCommit: (v: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <div className="field">
      <label htmlFor="insp-name">{label}</label>
      <input
        id="insp-name"
        value={text}
        maxLength={60}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => text !== value && onCommit(text)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          if (e.key === 'Escape') setText(value);
        }}
      />
    </div>
  );
}

function AdjustmentInspector({ doc, item }: { doc: ProjectDoc; item: AdjustmentItem }) {
  const fps = doc.project.fps;
  const upd = (label: string, patch: ops.AdjustmentPatch, k: string) => apply(label, (d) => ops.updateAdjustment(d, item.id, patch), `adj:${item.id}:${k}`);
  return (
    <div className="insp">
      <header className="insp-head">
        <span className="insp-kind">Adjustment layer</span>
        <h2>{item.name}</h2>
      </header>
      <div className="insp-toolbar" role="toolbar" aria-label="Adjustment layer actions">
        <button className="icon-btn danger" onClick={() => deleteSelection(false)} aria-label="Delete adjustment layer" title="Delete (Delete)">
          <IconTrash />
        </button>
      </div>
      <Section title="Layer">
        <NameField label="Name" value={item.name} onCommit={(v) => upd('Rename adjustment layer', { name: v }, 'name')} />
        <div className="two-col">
          <TimecodeInput label="Starts" value={item.startTicks} fps={fps} max={item.endTicks - 1} onCommit={(v) => upd('Adjustment start', { startTicks: v }, 'start')} />
          <TimecodeInput label="Ends" value={item.endTicks} fps={fps} min={item.startTicks + 1} onCommit={(v) => upd('Adjustment end', { endTicks: v }, 'end')} />
        </div>
        <p className="panel-hint">Changes the look of everything on the video tracks while it's on ({formatSeconds((item.endTicks - item.startTicks) / fps)}). Text and captions stay as they are.</p>
      </Section>
      <LookEditor look={item} update={(label, patch, k) => upd(label, patch, k)} />
    </div>
  );
}

function TransitionInspector({ doc, clip }: { doc: ProjectDoc; clip: Clip }) {
  const t = clip.transitionIn!;
  const list = ops.trackClips(doc, clip.trackId);
  const prev = list[list.findIndex((c) => c.id === clip.id) - 1];
  const name = (c: Clip | undefined) => doc.assets.find((a) => a.id === c?.assetId)?.name ?? 'clip';
  return (
    <div className="insp">
      <header className="insp-head">
        <span className="insp-kind">Transition</span>
        <h2>
          {TRANSITION_LABELS[t.kind]}
          {ops.transitionHasDirection(t.kind) ? ` ${DIRECTION_OPTIONS.find((d) => d.value === t.direction)?.label ?? ''}` : ''}
        </h2>
      </header>
      <div className="insp-toolbar" role="toolbar" aria-label="Transition actions">
        <button className="icon-btn danger" onClick={() => deleteSelection(false)} aria-label="Remove transition" title="Remove transition (Delete)">
          <IconTrash />
        </button>
      </div>
      <p className="panel-hint insp-note">
        From “{name(prev)}” to “{name(clip)}”.{' '}
        <button className="link-btn" onClick={() => store.set({ leftTab: 'transitions' })}>
          Browse transitions
        </button>
      </p>
      <TransitionSection doc={doc} clip={clip} />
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
        {text.length}/{ops.MAX_TEXT_LENGTH} · {shortcut('Ctrl+Enter')} to apply
      </p>
    </div>
  );
}

type TextTab = 'text' | 'animation';
let lastTextTab: TextTab = 'text';

/** The Text / Animation tabs. */
function TextTabs({ id, active, onChoose }: { id: string; active: TextTab; onChoose: (t: TextTab) => void }) {
  return (
    <div className="insp-tabs" role="tablist" aria-label="Text settings">
      {(['text', 'animation'] as const).map((t) => (
        <button key={t} role="tab" id={`${id}-tab-${t}`} aria-selected={active === t} className={active === t ? 'on' : ''} onClick={() => onChoose(t)}>
          {t === 'text' ? 'Text' : 'Animation'}
        </button>
      ))}
    </div>
  );
}

function useTextTab(): [TextTab, (t: TextTab) => void] {
  const [tab, setTab] = useState<TextTab>(lastTextTab);
  return [
    tab,
    (t) => {
      lastTextTab = t;
      setTab(t);
    },
  ];
}

function TextInspector({ doc, t }: { doc: ProjectDoc; t: TextOverlay }) {
  const fps = doc.project.fps;
  const [tab, setTab] = useTextTab();
  const upd = (label: string, patch: ops.TextPatch, k: string) => apply(label, (d) => ops.updateText(d, t.id, patch), `text:${t.id}:${k}`);
  return (
    <div className="insp">
      <header className="insp-head">
        <span className="insp-kind">Text</span>
        <h2>{t.text.split('\n')[0]}</h2>
      </header>
      <div className="insp-toolbar" role="toolbar" aria-label="Text actions">
        <button className="icon-btn" onClick={duplicateSelection} aria-label="Duplicate text" title={`Duplicate (${shortcut('Ctrl+D')})`}>
          ⧉
        </button>
        <button className="icon-btn danger" onClick={() => deleteSelection(false)} aria-label="Delete text" title="Delete (Delete)">
          <IconTrash />
        </button>
      </div>
      <TextTabs id="text" active={tab} onChoose={setTab} />
      {tab === 'text' ? (
        <div role="tabpanel" aria-labelledby="text-tab-text">
          <Section title="Basic">
            <TextArea label="Text" value={t.text} onCommit={(v) => upd('Edit text', { text: v }, 'text')} />
            <TextBasicPanel idKey={t.id} style={t.style} update={(label, patch, k) => upd(label, { style: patch }, k)} />
          </Section>
          <Section title="Position and timing">
            <SliderField label="Horizontal" value={t.x} min={-0.5} max={1.5} step={0.005} scale={100} unit="%" onChange={(v) => upd('Move text', { x: v }, 'x')} />
            <SliderField label="Vertical" value={t.y} min={-0.5} max={1.5} step={0.005} scale={100} unit="%" onChange={(v) => upd('Move text', { y: v }, 'y')} />
            <div className="two-col">
              <TimecodeInput label="Starts" value={t.startTicks} fps={fps} max={t.endTicks - 1} onCommit={(v) => upd('Text start', { startTicks: v }, 'start')} />
              <TimecodeInput label="Ends" value={t.endTicks} fps={fps} min={t.startTicks + 1} onCommit={(v) => upd('Text end', { endTicks: v }, 'end')} />
            </div>
          </Section>
        </div>
      ) : (
        <div role="tabpanel" aria-labelledby="text-tab-animation">
          <TextAnimationPanel anim={t.anim} target={t.id} dur={t.endTicks - t.startTicks} fps={fps} what="the text" />
        </div>
      )}
    </div>
  );
}

let applyToAllCaptions = true;

function CaptionInspector({ doc, cue }: { doc: ProjectDoc; cue: CaptionCue }) {
  const fps = doc.project.fps;
  const [tab, setTab] = useTextTab();
  const [all, setAll] = useState(applyToAllCaptions);
  const cs = doc.captionStyle;
  const style = mergeStyle(cs.style, cue.style);
  const upd = (label: string, patch: Partial<Omit<CaptionCue, 'id'>>, k: string) => apply(label, (d) => ops.updateCue(d, cue.id, patch), `cue:${cue.id}:${k}`);
  const updStyle = (label: string, patch: Partial<TextStyle>, k: string) =>
    all ? apply(label, (d) => ops.setCaptionStyle(d, { style: patch }), `capstyle:${k}`) : apply(label, (d) => ops.setCueStyle(d, cue.id, patch), `cue:${cue.id}:style-${k}`);
  const setCap = (label: string, patch: ops.CaptionStylePatch, k: string) => apply(label, (d) => ops.setCaptionStyle(d, patch), `capstyle:${k}`);
  const hl = cs.highlight;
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
      <TextTabs id="caption" active={tab} onChoose={setTab} />
      {!cs.enabled && <p className="notice warn">Captions are not burned in. Turn on “Burn captions into the video” in the Captions panel.</p>}
      {tab === 'text' ? (
        <div role="tabpanel" aria-labelledby="caption-tab-text">
          <Section title="Wording and timing">
            <TextArea label="Caption text" value={cue.text} onCommit={(v) => upd('Edit caption', { text: v }, 'text')} />
            <div className="two-col">
              <TimecodeInput label="Starts" value={cue.startTicks} fps={fps} max={cue.endTicks - 1} onCommit={(v) => upd('Caption start', { startTicks: v }, 'start')} />
              <TimecodeInput label="Ends" value={cue.endTicks} fps={fps} min={cue.startTicks + 1} onCommit={(v) => upd('Caption end', { endTicks: v }, 'end')} />
            </div>
            <p className="panel-hint">Shown for {formatSeconds((cue.endTicks - cue.startTicks) / fps)}.</p>
          </Section>
          <Section title="Basic">
            <label className="check-inline">
              <input
                type="checkbox"
                checked={all}
                onChange={(e) => {
                  applyToAllCaptions = e.target.checked;
                  setAll(e.target.checked);
                }}
              />
              <span>Apply to all captions</span>
            </label>
            {!all && cue.style && (
              <button className="link-btn" onClick={() => apply('Caption style', (d) => ops.setCueStyle(d, cue.id, null))}>
                Use the shared caption style for this caption
              </button>
            )}
            <TextBasicPanel idKey={cue.id} style={style} update={updStyle} />
            <SliderField label="Distance from bottom" value={cs.bottomMargin} min={0} max={0.6} step={0.01} scale={100} unit="%" onChange={(v) => setCap('Caption position', { bottomMargin: v }, 'margin')} />
          </Section>
          <Section title="Word highlight">
            <Segmented<'off' | 'color' | 'box'>
              label="Spoken word"
              value={hl ? hl.mode : 'off'}
              onChange={(v) => setCap('Word highlight', { highlight: v === 'off' ? null : { mode: v, color: hl?.color ?? (v === 'box' ? '#7c4dff' : '#ffd400') } }, 'hl')}
              options={[
                { value: 'off', label: 'Off' },
                { value: 'color', label: 'Colour', title: 'The spoken word changes colour' },
                { value: 'box', label: 'Box', title: 'The spoken word gets a box behind it' },
              ]}
            />
            {hl && <ColorField label={hl.mode === 'box' ? 'Box colour' : 'Highlight colour'} value={hl.color} onChange={(v) => setCap('Highlight colour', { highlight: { ...hl, color: v } }, 'hlc')} />}
            <p className="panel-hint">{cue.words?.length ? 'Lights up each word as it is spoken (all captions).' : 'Works on auto captions, which know when each word is spoken.'}</p>
          </Section>
        </div>
      ) : (
        <div role="tabpanel" aria-labelledby="caption-tab-animation">
          <TextAnimationPanel anim={cs.anim} target="captions" dur={cue.endTicks - cue.startTicks} fps={fps} what="each caption" />
        </div>
      )}
    </div>
  );
}
