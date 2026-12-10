import { For, Show, createEffect, createSignal, on, type JSX } from 'solid-js';
import type { PatternOp } from '../../app/types';
import { BANK_NAMES, MAX_STEPS, PATTERNS_PER_BANK, patternName, type TrackId } from '../../model/ids';
import { patternTarget } from '../../midi/targets';
import type { BassPattern, ChordPattern, DrumPattern, PcfPattern } from '../../model/types';
import { Stepper } from '../controls/Stepper';
import { TRACK_LABELS, useStore } from '../ctx';
import { editorsFull, toggleEditorsFull } from '../editorFull';
import { ArrowLeft, ArrowRight, CollapseIcon, CopyIcon, Dice, Eraser, ExpandIcon, PasteIcon } from '../icons';
import { MidiTag } from '../midi';

const BANK_IDX = [0, 1, 2, 3];
const SLOT_IDX = [0, 1, 2, 3, 4, 5, 6, 7];

function clipKind(track: TrackId): 'bass' | 'drum' | 'pcf' | 'chord' {
  return track === 'pcf' || track === 'chord' ? track : track.startsWith('bass') ? 'bass' : 'drum';
}

function useTrack(track: TrackId) {
  const { state } = useStore();
  const selected = () => state.song.selected[track];
  const active = () => state.active[track];
  const queued = () => state.transport.playing && state.transport.mode === 'pattern' && active() !== selected();
  return { selected, active, queued };
}

/** Pattern selector of one track: bank A to D, then slot 1 to 8. */
export function PatternSelect(props: { track: TrackId }) {
  const { state, actions } = useStore();
  const track = props.track;
  const { selected, active, queued } = useTrack(track);
  const [bank, setBank] = createSignal(Math.floor(selected() / PATTERNS_PER_BANK));
  createEffect(on(selected, (s) => setBank(Math.floor(s / PATTERNS_PER_BANK)), { defer: true }));

  const hasContent = (index: number) => {
    const p = state.song.patterns[track][index];
    if (!p) return false;
    if (track === 'pcf') return (p as PcfPattern).steps.some(Boolean);
    if (track === 'bass1' || track === 'bass2' || track === 'chord') return (p as BassPattern | ChordPattern).steps.some((s) => s.gate);
    return (p as DrumPattern).rows.some((r) => r.some((h) => h > 0));
  };
  const bankHas = (b: number) => {
    // A bank is marked when it holds the selected or the sounding pattern.
    const lo = b * PATTERNS_PER_BANK;
    const inBank = (i: number) => i >= lo && i < lo + PATTERNS_PER_BANK;
    return inBank(selected()) || (state.transport.playing && inBank(active()));
  };

  return (
    <div class="pattern-select" role="group" aria-label={`${TRACK_LABELS[track]} pattern`}>
      <div class="seg banks" role="group" aria-label="Bank">
        <For each={BANK_IDX}>
          {(b) => (
            <button
              type="button"
              class="bank"
              classList={{ viewing: bank() === b, holds: bankHas(b) }}
              data-track={track}
              data-bank={b}
              aria-pressed={bank() === b}
              title={`Show bank ${BANK_NAMES[b]}`}
              onClick={() => setBank(b)}
            >
              {BANK_NAMES[b]}
            </button>
          )}
        </For>
      </div>
      <div class="seg slots">
        <For each={SLOT_IDX}>
          {(slot) => {
            const index = () => bank() * PATTERNS_PER_BANK + slot;
            const isSel = () => selected() === index();
            return (
              <button
                type="button"
                class="slot"
                classList={{
                  selected: isSel(),
                  queued: isSel() && queued(),
                  sounding: state.transport.playing && active() === index(),
                  filled: hasContent(index()),
                }}
                data-track={track}
                data-pattern={index()}
                data-midi={patternTarget(track, index())}
                aria-pressed={isSel()}
                title={
                  isSel() && queued()
                    ? `${patternName(index())} is queued: it starts at the next bar`
                    : `Select pattern ${patternName(index())}${hasContent(index()) ? '' : ' (empty)'}`
                }
                onClick={() => actions.selectPattern(track, index())}
              >
                <span class="slot-num">{slot + 1}</span>
                <MidiTag target={patternTarget(track, index())} />
              </button>
            );
          }}
        </For>
      </div>
    </div>
  );
}

/**
 * The name of the pattern on the panel (the one being edited) and, while playing, how it relates
 * to what is heard: the same pattern, one that starts at the next bar, or another one entirely.
 * It is not shown: the bank and slot buttons say the same to the eye (the lit slot, the ringed
 * one, the blinking one). This is how a screen reader hears of it.
 */
export function PatternStatus(props: { track: TrackId }) {
  const { state } = useStore();
  const { selected, active, queued } = useTrack(props.track);
  const status = () => {
    const t = state.transport;
    if (!t.playing) return '';
    if (t.mode === 'song') {
      if (active() === selected()) return 'Playing';
      return active() === -1 ? 'Silent this bar. Editing' : `Song plays ${patternName(active())}. Editing`;
    }
    return queued() ? 'Starts next bar' : 'Playing';
  };
  return (
    <div class="pattern-status visually-hidden" aria-live="polite">
      {`${status()} ${patternName(selected())}`.trim()}
    </div>
  );
}

/**
 * Length and editing tools for the selected pattern of one track. `extra` are the track's own:
 * they lead the tools at the right, so that those are in the same place on every track.
 */
export function PatternTools(props: { track: TrackId; lead?: JSX.Element; extra?: JSX.Element }) {
  const { state, actions } = useStore();
  const track = props.track;
  const pattern = () => state.song.patterns[track][state.song.selected[track]];
  const hasNotes = track === 'bass1' || track === 'bass2' || track === 'chord';
  const tool = (op: PatternOp, label: JSX.Element, title: string, icon = false) => (
    <button
      type="button"
      class="tool"
      classList={{ 'icon-tool': icon }}
      data-track={track}
      data-op={op}
      title={title}
      aria-label={title}
      onClick={() => actions.patternOp(track, op)}
    >
      {label}
    </button>
  );

  const full = editorsFull;

  return (
    <div class="pattern-tools" role="group" aria-label={`${TRACK_LABELS[track]} pattern tools`}>
      {props.lead}
      <Stepper
        value={pattern().length}
        min={1}
        max={MAX_STEPS}
        label={`${TRACK_LABELS[track]} pattern length`}
        caption="Steps"
        title="Pattern length in steps (1 to 16)"
        onChange={(v) => actions.setPatternLength(track, v)}
        attrs={{ 'data-track': track, 'data-length': pattern().length }}
      />
      <span class="tool-group">
        {tool('shiftLeft', <ArrowLeft />, 'Shift the pattern one step left', true)}
        {tool('shiftRight', <ArrowRight />, 'Shift the pattern one step right', true)}
      </span>
      <Show when={hasNotes}>
        <span class="tool-group">
          {tool('transposeDown', '−1', 'Transpose down a semitone')}
          {tool('transposeUp', '+1', 'Transpose up a semitone')}
        </span>
      </Show>
      <span class="tool-spacer" />
      {props.extra}
      <span class="tool-group">
        {tool('randomize', <Dice />, 'Random: replace this pattern with a random one', true)}
        {tool('clear', <Eraser />, 'Clear every step of this pattern', true)}
      </span>
      <span class="tool-group">
        <button
          type="button"
          class="tool icon-tool"
          data-track={track}
          data-op="copy"
          title="Copy this pattern"
          aria-label="Copy this pattern"
          onClick={() => actions.copyPattern(track)}
        >
          <CopyIcon />
        </button>
        <button
          type="button"
          class="tool icon-tool"
          data-track={track}
          data-op="paste"
          disabled={state.clipboard !== clipKind(track)}
          title={
            state.clipboard === clipKind(track)
              ? 'Paste the copied pattern over this one'
              : 'Nothing to paste: copy a pattern of this kind first'
          }
          aria-label="Paste the copied pattern over this one"
          onClick={() => actions.pastePattern(track)}
        >
          <PasteIcon />
        </button>
      </span>
      <button
        type="button"
        class="tool icon-tool full-tool"
        data-track={track}
        data-op="full"
        aria-pressed={full()}
        title={full() ? 'Back to the knobs' : 'Give the steps the whole width'}
        aria-label={full() ? 'Back to the knobs' : 'Give the steps the whole width'}
        onClick={() => toggleEditorsFull()}
      >
        <Show when={full()} fallback={<ExpandIcon />}>
          <CollapseIcon />
        </Show>
      </button>
    </div>
  );
}
