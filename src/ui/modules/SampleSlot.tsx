import { Show, createMemo } from 'solid-js';
import { MAX_SAMPLE_SECONDS, sampleBank, samplePeaks, sampleRegion } from '../../model/samples';
import type { ParamId } from '../../model/params';
import { PAD_IDS } from '../../model/ids';
import { useStore } from '../ctx';
import { audioFile, decodeSample, sampleName } from '../sampleFile';
import type { AppStore } from '../../app/types';

const COLUMNS = 96;
const W = 144;
const H = 28;

/** Put an audio file on a pad and play it once. What goes wrong is said in a notice. */
export async function loadSampleFile(store: AppStore, pad: number, file: File): Promise<void> {
  const { actions } = store;
  try {
    const data = await decodeSample(file);
    if (!data) {
      actions.notify('error', `${file.name} is silent: there is nothing in it to sample.`);
      return;
    }
    actions.setSample(pad, { name: sampleName(file.name), data });
    actions.auditionDrum('sampler', pad);
  } catch {
    actions.notify('error', `Could not read ${file.name} as audio.`);
  }
}

/**
 * The recording on the pad that is picked: its shape, or its name when this page has no audio to
 * draw (the pad's name is on its row in the grid and in the tooltip). A click on it picks an audio
 * file for the pad; the cross takes the sample off again. A file dropped here, or on the pad's
 * row in the grid, lands on the pad too.
 */
export function SampleSlot(props: { pad: number; onOpen?: () => void }) {
  const store = useStore();
  const { state, actions } = store;
  let input!: HTMLInputElement;
  const ref = () => state.song.samples?.[props.pad] ?? null;
  /** The audio, when this page has it (a song opened from a link names samples it may not have). */
  const data = createMemo(() => {
    void state.sampleRev;
    const r = ref();
    return r ? sampleBank.get(r.id) : undefined;
  });
  const shape = createMemo(() => {
    const d = data();
    if (!d) return '';
    const peaks = samplePeaks(d, COLUMNS);
    const x = (c: number) => ((c + 0.5) * W) / COLUMNS;
    return peaks.map((p, c) => `M${x(c).toFixed(2)} ${(H / 2 - Math.max(0.5, (p * H) / 2)).toFixed(2)}V${(H / 2 + Math.max(0.5, (p * H) / 2)).toFixed(2)}`).join('');
  });
  /** Where a hit starts, along the shape (the pad's Start knob). */
  /** The part the pad plays, along the shape (its In and Out marks), and where a hit starts in it. */
  const part = () => {
    const r = ref();
    if (!r) return { a: 0, b: W };
    const { from, to } = sampleRegion(r);
    return { a: (from / r.frames) * W, b: (to / r.frames) * W };
  };
  const startX = () => {
    const knob = (state.live[`sampler.${PAD_IDS[props.pad]}.start` as ParamId] ?? 0) * 0.95;
    const { a, b } = part();
    return ref()?.reverse ? b - knob * (b - a) : a + knob * (b - a);
  };
  const seconds = () => {
    const r = ref();
    return r ? r.frames / r.rate : 0;
  };
  const title = () => {
    const r = ref();
    if (!r) return `Pad ${props.pad + 1} has no sample. Click to pick an audio file, or drop one here: its first ${MAX_SAMPLE_SECONDS} seconds are kept, in mono.`;
    if (!data()) return `${r.name}: the audio of this sample is not here (a share link does not carry it). Load it again to hear the pad.`;
    return `${r.name}: ${seconds().toFixed(2)} s, ${Math.round(r.rate / 100) / 10} kHz. ${props.onOpen ? 'Click to edit it in the Sample view' : 'Click to put another audio file on the pad'}; drop a file here to replace it.`;
  };
  const pick = (list: FileList | null | undefined) => {
    const file = audioFile(list);
    if (file) void loadSampleFile(store, props.pad, file);
    else if (list && list.length) actions.notify('error', 'That is not an audio file.');
  };

  return (
    <div
      class="ctl sample-slot"
      classList={{ empty: !ref(), silent: !!ref() && !data() }}
      data-sample-pad={props.pad}
      title={title()}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        pick(e.dataTransfer?.files);
      }}
    >
      <div class="sample-box">
        <button
          type="button"
          class="sample-load"
          data-action="load-sample"
          aria-label={
            ref()
              ? `Pad ${props.pad + 1}: ${ref()!.name || 'sample'}. ${data() && props.onOpen ? 'Edit it in the Sample view' : 'Load another audio file'}`
              : `Load an audio file on pad ${props.pad + 1}`
          }
          onClick={() => (data() && props.onOpen ? props.onOpen() : input.click())}
        >
          <svg class="sample-shape" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
            <path d={shape()} />
            <Show when={data()}>
              <rect class="sample-outside" x="0" y="0" width={part().a} height={H} />
              <rect class="sample-outside" x={part().b} y="0" width={W - part().b} height={H} />
              <line class="sample-start" x1={startX()} x2={startX()} y1="0" y2={H} />
            </Show>
          </svg>
          <Show when={!data()}>
            <span class="sample-name" data-sample-name="">
              {ref() ? ref()!.name || 'Sample' : 'Load sample…'}
            </span>
          </Show>
          <Show when={ref() && !data()}>
            <span class="sample-note">no audio</span>
          </Show>
        </button>
        <Show when={ref()}>
          <button type="button" class="sample-clear" data-action="clear-sample" aria-label={`Take the sample off pad ${props.pad + 1}`} title="Take the sample off the pad" onClick={() => actions.setSample(props.pad, null)}>
            ×
          </button>
        </Show>
      </div>
      <input
        ref={input}
        type="file"
        accept="audio/*,.wav,.aif,.aiff,.mp3,.m4a,.ogg,.flac"
        hidden
        data-sample-input=""
        onChange={(e) => {
          pick(e.currentTarget.files);
          e.currentTarget.value = '';
        }}
      />
    </div>
  );
}

/** The parts of the pattern a sample can be fitted to: all of it, half, a quarter. */
export const FIT_PARTS = [
  { name: '1', of: 1 },
  { name: '1/2', of: 2 },
  { name: '1/4', of: 4 },
] as const;

/**
 * Fit: the pad plays its whole sample in the length of the sampler's pattern, or a half or a
 * quarter of it, at whatever tempo the song is at, so a loop lasts the pattern (or plays twice or
 * four times in it). Its Tune knob does nothing then. A part that is not a whole number of steps
 * (a quarter of a 6-step pattern) cannot be picked. The pad keeps the steps it was fitted to: a
 * pattern made longer later is not followed, and the menu then names those steps.
 */
export function SampleFit(props: { pad: number }) {
  const { state, actions } = useStore();
  const ref = () => state.song.samples?.[props.pad] ?? null;
  const fit = () => ref()?.fit ?? null;
  /** The length of the sampler's pattern in the editor, in steps. */
  const length = () => state.song.patterns.sampler[state.song.selected.sampler]?.length ?? 16;
  const plural = (n: number) => `${n} step${n === 1 ? '' : 's'}`;
  /** The steps of each part of the pattern; null where that is not a whole number. */
  const parts = () => FIT_PARTS.map((p) => ({ ...p, steps: length() % p.of === 0 ? length() / p.of : null }));
  /** The part the pad is fitted to, or -1: not fitted; -2: fitted to steps that are none of them. */
  const picked = () => {
    const f = fit();
    if (!f) return -1;
    const i = parts().findIndex((p) => p.steps === f);
    return i >= 0 ? i : -2;
  };
  const title = () => {
    if (!ref()) return `Pad ${props.pad + 1} has no sample to fit.`;
    const f = fit();
    const lead = f ? `Fitted: the sample plays in ${plural(f)} at any tempo, and Tune does nothing.` : 'Not fitted: Tune sets the speed of the sample.';
    return `${lead}\nFit plays the whole sample in the pattern (${plural(length())}), or a half or a quarter of it, so a loop keeps time at any tempo.`;
  };
  return (
    <label class="ctl pselect sample-fit" classList={{ on: !!fit() }} title={title()}>
      <span class="pselect-box">
        <select
          aria-label={`Fit the sample on pad ${props.pad + 1} to the pattern`}
          data-action="fit-sample"
          disabled={!ref()}
          onChange={(e) => {
            const v = e.currentTarget.value;
            if (v === 'off') actions.setSampleFit(props.pad, null);
            else if (v !== 'kept') actions.setSampleFit(props.pad, parts()[Number(v)].steps);
          }}
        >
          <option value="off" selected={picked() === -1}>
            Off
          </option>
          {parts().map((p, i) => (
            <option value={String(i)} disabled={p.steps === null} selected={picked() === i}>
              {p.name}
            </option>
          ))}
          {picked() === -2 && (
            <option value="kept" selected>
              {plural(fit()!)}
            </option>
          )}
        </select>
      </span>
      <span class="ctl-label">{fit() ? plural(fit()!) : 'Fit'}</span>
    </label>
  );
}
