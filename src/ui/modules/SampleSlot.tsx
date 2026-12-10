import { Show, createMemo } from 'solid-js';
import { MAX_SAMPLE_SECONDS, sampleBank, samplePeaks } from '../../model/samples';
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
export function SampleSlot(props: { pad: number }) {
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
  const startX = () => (state.live[`sampler.${PAD_IDS[props.pad]}.start` as ParamId] ?? 0) * 0.95 * W;
  const seconds = () => {
    const r = ref();
    return r ? r.frames / r.rate : 0;
  };
  const title = () => {
    const r = ref();
    if (!r) return `Pad ${props.pad + 1} has no sample. Click to pick an audio file, or drop one here: its first ${MAX_SAMPLE_SECONDS} seconds are kept, in mono.`;
    if (!data()) return `${r.name}: the audio of this sample is not here (a share link does not carry it). Load it again to hear the pad.`;
    return `${r.name}: ${seconds().toFixed(2)} s, ${Math.round(r.rate / 100) / 10} kHz. Click to put another audio file on the pad.`;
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
          aria-label={ref() ? `Pad ${props.pad + 1}: ${ref()!.name || 'sample'}. Load another audio file` : `Load an audio file on pad ${props.pad + 1}`}
          onClick={() => input.click()}
        >
          <svg class="sample-shape" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
            <path d={shape()} />
            <Show when={data()}>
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
      <span class="ctl-label">Sample</span>
    </div>
  );
}

/**
 * Fit: the pad plays its whole sample in the length of the sampler's pattern, at whatever tempo
 * the song is at, so a loop lasts the pattern. Its Tune knob does nothing then. A click on a
 * fitted pad lets Tune set its speed again.
 */
export function SampleFit(props: { pad: number }) {
  const { state, actions } = useStore();
  const ref = () => state.song.samples?.[props.pad] ?? null;
  const fit = () => ref()?.fit ?? null;
  /** The length of the sampler's pattern in the editor, in steps. */
  const steps = () => state.song.patterns.sampler[state.song.selected.sampler]?.length ?? 16;
  const plural = (n: number) => `${n} step${n === 1 ? '' : 's'}`;
  const title = () => {
    if (!ref()) return `Pad ${props.pad + 1} has no sample to fit.`;
    const f = fit();
    if (f) return `Fitted: the sample plays in ${plural(f)} at any tempo, and Tune does nothing. Click to let Tune set its speed again.`;
    return `Fit the sample to the pattern: it plays in ${plural(steps())} at any tempo, so a loop lasts the pattern. Tune does nothing then.`;
  };
  return (
    <span class="ctl sample-fit">
      <button
        type="button"
        class="tgl"
        classList={{ on: !!fit() }}
        role="switch"
        aria-checked={!!fit()}
        aria-label={`Fit the sample on pad ${props.pad + 1} to the pattern`}
        data-action="fit-sample"
        disabled={!ref()}
        title={title()}
        onClick={() => actions.setSampleFit(props.pad, fit() ? null : steps())}
      >
        <span class="lamp" aria-hidden="true" />
        <span class="tgl-name">Fit</span>
      </button>
      <span class="ctl-label" aria-hidden="true">
        {fit() ? plural(fit()!) : 'Length'}
      </span>
    </span>
  );
}
