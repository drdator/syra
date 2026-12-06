/**
 * Icons from Phosphor (https://phosphoricons.com): MIT License, Copyright (c) 2023 Phosphor Icons.
 * Paths copied from @phosphor-icons/core 2.1.1, Bold weight (Play and Stop: Fill weight).
 */

/** caret-down-bold */
export const CARET_DOWN =
  'M216.49,104.49l-80,80a12,12,0,0,1-17,0l-80-80a12,12,0,0,1,17-17L128,159l71.51-71.52a12,12,0,0,1,17,17Z';

const PATHS = {
  waveSawtooth:
    'M238.29,138.22l-104,64A12,12,0,0,1,116,192V85.47L30.29,138.22a12,12,0,0,1-12.58-20.44l104-64A12,12,0,0,1,140,64V170.53l85.71-52.75a12,12,0,1,1,12.58,20.44Z',
  waveSquare:
    'M244,128v56a12,12,0,0,1-12,12H128a12,12,0,0,1-12-12V84H36v44a12,12,0,0,1-24,0V72A12,12,0,0,1,24,60H128a12,12,0,0,1,12,12V172h80V128a12,12,0,0,1,24,0Z',
  arrowLeft:
    'M228,128a12,12,0,0,1-12,12H69l51.52,51.51a12,12,0,0,1-17,17l-72-72a12,12,0,0,1,0-17l72-72a12,12,0,0,1,17,17L69,116H216A12,12,0,0,1,228,128Z',
  arrowRight:
    'M224.49,136.49l-72,72a12,12,0,0,1-17-17L187,140H40a12,12,0,0,1,0-24H187L135.51,64.48a12,12,0,0,1,17-17l72,72A12,12,0,0,1,224.49,136.49Z',
  diceFive:
    'M192,28H64A36,36,0,0,0,28,64V192a36,36,0,0,0,36,36H192a36,36,0,0,0,36-36V64A36,36,0,0,0,192,28Zm12,164a12,12,0,0,1-12,12H64a12,12,0,0,1-12-12V64A12,12,0,0,1,64,52H192a12,12,0,0,1,12,12ZM104,88A16,16,0,1,1,88,72,16,16,0,0,1,104,88Zm40,40a16,16,0,1,1-16-16A16,16,0,0,1,144,128Zm40-40a16,16,0,1,1-16-16A16,16,0,0,1,184,88Zm-80,80a16,16,0,1,1-16-16A16,16,0,0,1,104,168Zm80,0a16,16,0,1,1-16-16A16,16,0,0,1,184,168Z',
  eraser:
    'M216,204H141l86.84-86.84a28,28,0,0,0,0-39.6L186.43,36.19a28,28,0,0,0-39.6,0L28.19,154.82a28,28,0,0,0,0,39.6l30.06,30.07A12,12,0,0,0,66.74,228H216a12,12,0,0,0,0-24ZM163.8,53.16a4,4,0,0,1,5.66,0l41.38,41.38a4,4,0,0,1,0,5.65L160,151l-47-47ZM71.71,204,45.16,177.45a4,4,0,0,1,0-5.65L96,121l47,47-36,36Z',
  copy: 'M216,28H88A12,12,0,0,0,76,40V76H40A12,12,0,0,0,28,88V216a12,12,0,0,0,12,12H168a12,12,0,0,0,12-12V180h36a12,12,0,0,0,12-12V40A12,12,0,0,0,216,28ZM156,204H52V100H156Zm48-48H180V88a12,12,0,0,0-12-12H100V52H204Z',
  clipboard:
    'M200,28H165.47a51.88,51.88,0,0,0-74.94,0H56A20,20,0,0,0,36,48V216a20,20,0,0,0,20,20H200a20,20,0,0,0,20-20V48A20,20,0,0,0,200,28ZM155.71,60H100.29a28,28,0,0,1,55.42,0ZM196,212H60V52H77.41A52.13,52.13,0,0,0,76,64v8A12,12,0,0,0,88,84h80a12,12,0,0,0,12-12V64a52.13,52.13,0,0,0-1.41-12H196Z',
  minus: 'M228,128a12,12,0,0,1-12,12H40a12,12,0,0,1,0-24H216A12,12,0,0,1,228,128Z',
  plus: 'M228,128a12,12,0,0,1-12,12H140v76a12,12,0,0,1-24,0V140H40a12,12,0,0,1,0-24h76V40a12,12,0,0,1,24,0v76h76A12,12,0,0,1,228,128Z',
  undo: 'M236,144a68.07,68.07,0,0,1-68,68H80a12,12,0,0,1,0-24h88a44,44,0,0,0,0-88H61l27.52,27.51a12,12,0,0,1-17,17l-48-48a12,12,0,0,1,0-17l48-48a12,12,0,1,1,17,17L61,76H168A68.08,68.08,0,0,1,236,144Z',
  redo: 'M167.51,127.51,195,100H88a44,44,0,0,0,0,88h88a12,12,0,0,1,0,24H88A68,68,0,0,1,88,76H195L167.51,48.49a12,12,0,1,1,17-17l48,48a12,12,0,0,1,0,17l-48,48a12,12,0,0,1-17-17Z',
  speaker:
    'M157.27,21.22a12,12,0,0,0-12.64,1.31L75.88,76H32A20,20,0,0,0,12,96v64a20,20,0,0,0,20,20H75.88l68.75,53.47A12,12,0,0,0,164,224V32A12,12,0,0,0,157.27,21.22ZM36,100H68v56H36Zm104,99.46L92,162.13V93.87l48-37.33ZM212,128a44,44,0,0,1-11,29.11,12,12,0,1,1-18-15.88,20,20,0,0,0,0-26.43,12,12,0,0,1,18-15.86A43.94,43.94,0,0,1,212,128Zm40,0a83.87,83.87,0,0,1-21.39,56,12,12,0,0,1-17.89-16,60,60,0,0,0,0-80,12,12,0,1,1,17.88-16A83.87,83.87,0,0,1,252,128Z',
  repeat:
    'M20,128A76.08,76.08,0,0,1,96,52h99l-3.52-3.51a12,12,0,1,1,17-17l24,24a12,12,0,0,1,0,17l-24,24a12,12,0,0,1-17-17L195,76H96a52.06,52.06,0,0,0-52,52,12,12,0,0,1-24,0Zm204-12a12,12,0,0,0-12,12,52.06,52.06,0,0,1-52,52H61l3.52-3.51a12,12,0,1,0-17-17l-24,24a12,12,0,0,0,0,17l24,24a12,12,0,1,0,17-17L61,204h99a76.08,76.08,0,0,0,76-76A12,12,0,0,0,224,116Z',
  folder:
    'M216,68H132L105.33,48a20.12,20.12,0,0,0-12-4H40A20,20,0,0,0,20,64V200a20,20,0,0,0,20,20H216.89A19.13,19.13,0,0,0,236,200.89V88A20,20,0,0,0,216,68Zm-4,128H44V68H92l28.8,21.6A12,12,0,0,0,128,92h84Z',
  question:
    'M144,180a16,16,0,1,1-16-16A16,16,0,0,1,144,180Zm92-52A108,108,0,1,1,128,20,108.12,108.12,0,0,1,236,128Zm-24,0a84,84,0,1,0-84,84A84.09,84.09,0,0,0,212,128ZM128,64c-24.26,0-44,17.94-44,40v4a12,12,0,0,0,24,0v-4c0-8.82,9-16,20-16s20,7.18,20,16-9,16-20,16a12,12,0,0,0-12,12v8a12,12,0,0,0,23.73,2.56C158.31,137.88,172,122.37,172,104,172,81.94,152.26,64,128,64Z',
  play: 'M240,128a15.74,15.74,0,0,1-7.6,13.51L88.32,229.65a16,16,0,0,1-16.2.3A15.86,15.86,0,0,1,64,216.13V39.87a15.86,15.86,0,0,1,8.12-13.82,16,16,0,0,1,16.2.3L232.4,114.49A15.74,15.74,0,0,1,240,128Z',
  stop: 'M216,56V200a16,16,0,0,1-16,16H56a16,16,0,0,1-16-16V56A16,16,0,0,1,56,40H200A16,16,0,0,1,216,56Z',
} as const;

/* Not Phosphor's: drawn here in the same weight. Four corner marks, each a bar across and a bar
   down (64 long, 24 thick, round ends); `inset` moves the corner where they meet in from the edge,
   so 0 points the marks outwards and 40 inwards. */
const across = (x: number, y: number) => `M${x + 12},${y}h40a12,12,0,0,1,0,24h-40a12,12,0,0,1,0-24Z`;
const down = (x: number, y: number) => `M${x},${y + 12}v40a12,12,0,0,0,24,0v-40a12,12,0,0,0-24,0Z`;
const cornerMarks = (inset: number) =>
  [40, 152]
    .flatMap((x, right) => [40, 152].flatMap((y, bottom) => [across(x, bottom ? y + 40 - inset : y + inset), down(right ? x + 40 - inset : x + inset, y)]))
    .join('');

/* Not Phosphor's either: a MIDI socket, a ring with its five pins. */
const MIDI_SOCKET =
  'M128,20A108,108,0,1,0,236,128,108.12,108.12,0,0,0,128,20Zm0,192a84,84,0,1,1,84-84A84.09,84.09,0,0,1,128,212ZM68,128a12,12,0,1,0,24,0a12,12,0,1,0-24,0ZM82,94a12,12,0,1,0,24,0a12,12,0,1,0-24,0ZM116,80a12,12,0,1,0,24,0a12,12,0,1,0-24,0ZM150,94a12,12,0,1,0,24,0a12,12,0,1,0-24,0ZM164,128a12,12,0,1,0,24,0a12,12,0,1,0-24,0Z';

/** A Phosphor icon, sized by font-size (1em), in the current text colour. */
function Icon(props: { d: string; class?: string }) {
  return (
    <svg class={props.class} viewBox="0 0 256 256" width="1em" height="1em" fill="currentColor" aria-hidden="true">
      <path d={props.d} />
    </svg>
  );
}

type IconProps = { class?: string };
const icon = (d: string) => (props: IconProps) => <Icon d={d} class={props.class} />;

/** A caret pointing down; turn it with CSS for other directions. */
export const CaretDown = icon(CARET_DOWN);
export const WaveSawtooth = icon(PATHS.waveSawtooth);
export const WaveSquare = icon(PATHS.waveSquare);
export const ArrowLeft = icon(PATHS.arrowLeft);
export const ArrowRight = icon(PATHS.arrowRight);
export const Dice = icon(PATHS.diceFive);
export const Eraser = icon(PATHS.eraser);
export const CopyIcon = icon(PATHS.copy);
export const PasteIcon = icon(PATHS.clipboard);
export const Minus = icon(PATHS.minus);
export const Plus = icon(PATHS.plus);
export const UndoIcon = icon(PATHS.undo);
export const RedoIcon = icon(PATHS.redo);
export const Speaker = icon(PATHS.speaker);
export const RepeatIcon = icon(PATHS.repeat);
export const PlayIcon = icon(PATHS.play);
export const FolderIcon = icon(PATHS.folder);
export const QuestionIcon = icon(PATHS.question);
export const StopIcon = icon(PATHS.stop);
export const ExpandIcon = icon(cornerMarks(0));
export const CollapseIcon = icon(cornerMarks(40));
export const MidiIcon = icon(MIDI_SOCKET);
