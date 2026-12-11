import { For, Index, Show, createEffect, createMemo, createSelector, createSignal, on, onCleanup, onMount } from 'solid-js';
import { DEMO_SONGS } from '../model/demo';
import { nativeHost } from '../engine/native';
import { MAX_SONG_BARS, MAX_TEMPO, MIN_TEMPO, STEPS_PER_BAR } from '../model/ids';
import { NumberScrub } from './controls/Stepper';
import { useStore } from './ctx';
import { copyText, safeFileName, saveFile } from './format';
import { canPickFiles, openSong, saveSong, songFileName } from './songFile';
import { FolderIcon, PlayIcon, QuestionIcon, RedoIcon, Speaker, StopIcon, UndoIcon } from './icons';
import { MidiButton, MidiTag, useMidi } from './midi';

const PADS = Array.from({ length: STEPS_PER_BAR }, (_, i) => i);

/** The wordmark and its indicator strip, which doubles as the step light. */
function Brand() {
  const { state } = useStore();
  const step = createMemo(() => (state.transport.playing ? state.transport.step % STEPS_PER_BAR : -1));
  const lit = createSelector(step);
  return (
    <div class="brand">
      <span class="wordmark" aria-label="SYRA">
        SYRA
      </span>
      <span class="strip" aria-hidden="true">
        <Index each={PADS}>{(_, i) => <span class="pad" data-group={Math.floor(i / 4)} classList={{ lit: lit(i) }} />}</Index>
      </span>
    </div>
  );
}

function SongName() {
  const { state, actions } = useStore();
  return (
    <label class="song-name" title="Song name">
      <span class="visually-hidden">Song name</span>
      <input
        type="text"
        value={state.song.name}
        maxLength={60}
        spellcheck={false}
        onChange={(e) => actions.setSongName(e.currentTarget.value.trim() || 'Untitled')}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === 'Escape') {
            if (e.key === 'Escape') e.currentTarget.value = state.song.name;
            e.currentTarget.blur();
          }
        }}
      />
    </label>
  );
}

function Transport() {
  const { state, actions } = useStore();
  const t = () => state.transport;
  const songMode = () => t().mode === 'song';
  return (
    <div class="transport" role="group" aria-label="Transport">
      <button
        type="button"
        class="play"
        classList={{ playing: t().playing }}
        data-action="toggle-play"
        data-midi="@play"
        aria-pressed={t().playing}
        title={t().playing ? 'Stop (Space)' : 'Play (Space)'}
        onClick={() => actions.togglePlay()}
      >
        {t().playing ? <StopIcon class="play-icon" /> : <PlayIcon class="play-icon" />}
        <span class="bar-label">{t().playing ? 'Stop' : 'Play'}</span>
        <MidiTag target="@play" />
      </button>
      <div class="mode-switch" role="radiogroup" aria-label="Play mode">
        <button
          type="button"
          role="radio"
          aria-checked={!songMode()}
          classList={{ on: !songMode() }}
          data-action="mode-pattern"
          data-midi="@pattern-mode"
          title="Pattern mode: every track loops its selected pattern; new picks start at the next bar"
          onClick={() => actions.setMode('pattern')}
        >
          Pattern
          <MidiTag target="@pattern-mode" />
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={songMode()}
          classList={{ on: songMode() }}
          data-action="mode-song"
          data-midi="@song-mode"
          title="Song mode: play the arrangement bar by bar, with recorded automation"
          onClick={() => actions.setMode('song')}
        >
          Song
          <MidiTag target="@song-mode" />
        </button>
      </div>
      {/* Rec and Live work on the song: they are there in song mode, beside its switch. */}
      <Show when={songMode()}>
        <button
          type="button"
          class="rec"
          classList={{ armed: t().recording }}
          data-action="record"
          data-midi="@record"
          aria-pressed={t().recording}
          title="Record arm: while the song plays, knob moves become automation and pattern picks are written into the arrangement"
          onClick={() => actions.setRecording(!t().recording)}
        >
          <span class="rec-dot" aria-hidden="true" />
          Rec
          <MidiTag target="@record" />
        </button>
        <button
          type="button"
          class="rec live"
          classList={{ armed: t().live }}
          data-action="live"
          data-midi="@live"
          aria-pressed={t().live}
          title="Live: while the song plays, a knob you move stays where you put it, over its automation, until you stop or turn Live off. Rec takes precedence."
          onClick={() => actions.setLive(!t().live)}
        >
          <span class="rec-dot" aria-hidden="true" />
          Live
          <MidiTag target="@live" />
        </button>
      </Show>
    </div>
  );
}

function Position() {
  const { state } = useStore();
  const bar = () => state.transport.bar + 1;
  const step = () => (state.transport.step % STEPS_PER_BAR) + 1;
  return (
    <div class="position" role="timer" aria-label="Position" title="Position: bar and step">
      <span class="pos-cell">
        <small>Bar</small>
        {/* As wide as the last bar a song can have, so the cells after it stay where they are. */}
        <b class="keeps-width">
          <span class="room" aria-hidden="true">
            {MAX_SONG_BARS}
          </span>
          <span>{bar()}</span>
        </b>
      </span>
      <span class="pos-cell">
        <small>Step</small>
        <b>{String(step()).padStart(2, '0')}</b>
      </span>
    </div>
  );
}

function Tempo() {
  const { state, actions } = useStore();
  return (
    <>
      <NumberScrub
        value={Math.round(state.transport.tempo * 10) / 10}
        min={MIN_TEMPO}
        max={MAX_TEMPO}
        perPixel={0.5}
        step={1}
        fine={0.1}
        // Always with its tenth: a drag goes through halves, and the digits should not jump about.
        format={(v) => v.toFixed(1)}
        parse={(s) => Math.round(parseFloat(s.replace(',', '.')) * 10) / 10}
        onChange={(v) => actions.setTempo(Math.round(v * 10) / 10)}
        label="Tempo"
        caption="Tempo"
        unit="bpm"
        attrs={{ 'data-control': 'tempo' }}
      />
      <NumberScrub
        value={Math.round(state.song.shuffle * 100)}
        min={0}
        max={100}
        perPixel={0.5}
        step={5}
        fine={1}
        format={(v) => String(Math.round(v))}
        parse={(s) => parseFloat(s)}
        onChange={(v) => actions.setShuffle(Math.round(v) / 100)}
        label="Shuffle"
        caption="Shuffle"
        unit="%"
        title="Shuffle: delays every second 16th note. 100% is full triplet swing."
        attrs={{ 'data-control': 'shuffle' }}
      />
    </>
  );
}

/** What the app runs in, for the texts that name it: the iOS app is no browser. */
const HOME = nativeHost() ? 'app' : 'browser';

/** How close to the sides of the screen a popup may come. */
const SCREEN_MARGIN = 12;

/**
 * Keeps a popup that hangs from a header button on the screen. The popup lines up with its
 * button's right edge, and when the header wraps the button can sit anywhere, so while it is
 * open the popup is shifted sideways by as much as it would stick out past either side.
 */
function keepOnScreen(popup: () => HTMLElement, open: () => boolean) {
  const place = () => {
    if (!open()) return;
    const el = popup();
    el.style.translate = '';
    const r = el.getBoundingClientRect();
    const maxRight = document.documentElement.clientWidth - SCREEN_MARGIN;
    let shift = 0;
    if (r.left < SCREEN_MARGIN) shift = SCREEN_MARGIN - r.left;
    else if (r.right > maxRight) shift = maxRight - r.right;
    if (shift) el.style.translate = `${Math.round(shift)}px 0`;
  };
  createEffect(on(open, place));
  onMount(() => {
    window.addEventListener('resize', place);
    onCleanup(() => window.removeEventListener('resize', place));
  });
}

function DocMenu() {
  const store = useStore();
  const { state, actions } = store;
  const [open, setOpen] = createSignal(false);
  let root!: HTMLDivElement;
  let items!: HTMLDivElement;
  let fileInput!: HTMLInputElement;
  let midiInput!: HTMLInputElement;
  const midi = useMidi();
  keepOnScreen(() => items, open);

  onMount(() => {
    const onDown = (e: PointerEvent) => {
      if (open() && !root.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && open()) setOpen(false);
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    onCleanup(() => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    });
  });

  const run = (fn: () => void | Promise<void>) => () => {
    setOpen(false);
    void fn();
  };

  /** Whether Save can write to a file that was picked (see songFile.ts); else it is a download every time. */
  const picks = canPickFiles();
  const fileName = () => songFileName(state.doc);
  const share = async () => {
    try {
      const url = await actions.shareUrl();
      await copyText(url);
      actions.notify('info', 'Link copied. Anyone who opens it gets this song.');
    } catch {
      actions.notify('error', 'Could not copy the link: the browser blocked clipboard access.');
    }
  };
  const exportWav = async () => {
    try {
      const blob = await actions.exportWav(state.transport.mode === 'pattern' ? 4 : undefined);
      await saveFile(blob, `${safeFileName(state.song.name)}.wav`);
      actions.notify('info', 'WAV exported.');
    } catch (err) {
      actions.notify('error', `WAV export failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const onFile = async (e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (actions.importSongFile(bytes)) actions.notify('info', `Loaded ${file.name}.`);
  };

  const saveMidi = () => {
    if (midi) void saveFile(new Blob([midi.exportText()], { type: 'application/json' }), 'syra-midi-mappings.json');
  };
  const onMidiFile = async (e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || !midi) return;
    const count = midi.importText(await file.text());
    if (count === null) actions.notify('error', `${file.name} is not a file of MIDI mappings.`);
    else actions.notify('info', `Loaded ${count} MIDI mapping${count === 1 ? '' : 's'} from ${file.name}.`);
  };

  const exporting = () => state.exportProgress !== null;

  return (
    <div class="doc-menu" ref={root}>
      <Show when={exporting()}>
        <div class="export-progress" role="progressbar" aria-label="Exporting WAV" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((state.exportProgress ?? 0) * 100)}>
          <span>WAV {Math.round((state.exportProgress ?? 0) * 100)}%</span>
          <i style={{ transform: `scaleX(${state.exportProgress ?? 0})` }} />
        </div>
      </Show>
      <button type="button" class="bar-button doc-button" aria-haspopup="menu" aria-expanded={open()} aria-label="File" title="File" onClick={() => setOpen(!open())}>
        <FolderIcon class="bar-icon" />
        <span class="bar-label">File</span>
      </button>
      <div class="doc-items" ref={items} role="menu" classList={{ open: open() }} aria-label="File">
        <button type="button" role="menuitem" data-action="new" onClick={run(() => actions.newSong())}>
          New empty song
        </button>
        <hr />
        <p class="doc-heading" id="demo-songs-heading">
          Demo songs
        </p>
        <div role="group" aria-labelledby="demo-songs-heading">
          <For each={DEMO_SONGS}>
            {(demo) => (
              <button type="button" role="menuitem" data-action="demo" data-demo={demo.id} title={`Load the demo song "${demo.name}"`} onClick={run(() => actions.loadDemo(demo.id))}>
                <span class="doc-name">{demo.name}</span>
                <small>{demo.style}</small>
              </button>
            )}
          </For>
        </div>
        <hr />
        <Show
          when={picks}
          fallback={
            <button type="button" role="menuitem" data-action="save" title="Save the song as a file (Ctrl/Cmd+S)" onClick={run(() => saveSong(store))}>
              Save to file
            </button>
          }
        >
          <button
            type="button"
            role="menuitem"
            data-action="save"
            title={fileName() ? `Write the song to ${fileName()} (Ctrl/Cmd+S)` : 'Choose a file for the song; Save then writes to it (Ctrl/Cmd+S)'}
            onClick={run(() => saveSong(store))}
          >
            Save
            <small>{fileName() ? `to ${fileName()}` : 'choose a file'}</small>
          </button>
          <button type="button" role="menuitem" data-action="save-as" title="Save the song to another file, and go on with that one (Shift+Ctrl/Cmd+S)" onClick={run(() => saveSong(store, true))}>
            Save as…
          </button>
        </Show>
        <button type="button" role="menuitem" data-action="load" onClick={run(() => openSong(store, () => fileInput.click()))}>
          Open file…
        </button>
        <button type="button" role="menuitem" data-action="share" onClick={run(share)}>
          Copy share link
        </button>
        <hr />
        <button
          type="button"
          role="menuitem"
          data-action="export-wav"
          disabled={exporting()}
          title={state.transport.mode === 'song' ? 'Render the whole arrangement' : 'Render 4 bars of the selected patterns'}
          onClick={run(exportWav)}
        >
          Export WAV
          <small>{state.transport.mode === 'song' ? 'whole song' : '4 bars of patterns'}</small>
        </button>
        <Show when={midi?.state.supported ? midi : undefined}>
          {(m) => (
            <>
              <hr />
              <button
                type="button"
                role="menuitem"
                data-action="save-midi"
                disabled={m().state.maps.length === 0}
                title="Save the MIDI mappings to a file, for another browser or another controller"
                onClick={run(saveMidi)}
              >
                Save MIDI mappings
                <small>{m().state.maps.length === 0 ? 'none yet' : `${m().state.maps.length} mapped`}</small>
              </button>
              <button
                type="button"
                role="menuitem"
                data-action="load-midi"
                title="Replace the MIDI mappings with those of a file"
                onClick={run(() => midiInput.click())}
              >
                Load MIDI mappings…
              </button>
            </>
          )}
        </Show>
        <p class="doc-note">
          Undo covers New and Open{midi?.state.supported ? ', not the MIDI mappings' : ''}. Your song is also kept in this {HOME}.
        </p>
      </div>
      <input ref={midiInput} type="file" accept=".json,application/json" class="visually-hidden" data-input="midi-file" tabIndex={-1} aria-hidden="true" onChange={onMidiFile} />
      <input ref={fileInput} type="file" accept=".syra,.json,.syra.json,application/json,application/octet-stream" class="visually-hidden" tabIndex={-1} aria-hidden="true" onChange={onFile} />
    </div>
  );
}

/**
 * Sound state. Browsers only allow audio after a click or a key press; pressing Play is enough, so
 * this is a quiet button rather than a banner. Once sound runs it is just a lamp.
 */
function AudioChip() {
  const { state, actions } = useStore();
  return (
    <Show
      when={state.audio !== 'on'}
      fallback={
        <span class="audio-chip audio-on" role="status">
          <Speaker class="audio-icon" />
          Sound on
        </span>
      }
    >
      <button
        type="button"
        class={`audio-chip audio-${state.audio}`}
        data-action="start-audio"
        disabled={state.audio === 'starting'}
        title={
          state.audio === 'error'
            ? (state.audioError ?? `The ${HOME} could not start audio.`)
            : 'Your browser needs one click before it can play sound. Pressing Play works too.'
        }
        onClick={() => void actions.startAudio()}
      >
        <Speaker class="audio-icon" />
        {state.audio === 'starting' ? 'Starting…' : state.audio === 'error' ? 'Sound failed. Retry' : 'Turn sound on'}
      </button>
    </Show>
  );
}

const HELP: { head: string; body: string }[] = [
  { head: 'Drum steps', body: 'Click a step for a hit, again for an accent, again to clear it. Drag across steps to paint. Click a voice name to hear it and bring up its knobs. The rows under the grid are for the hits of that voice. Roll plays a hit 2, 3 or 4 times inside its step: a fast pair, a triplet, a buzz. Chance makes a hit play only some of the times it comes round (75, 50 or 25 in a hundred), so the beat is not the same on every pass. Click the step of a hit in either row to step through the values, or drag along the row. In the grid a rolled hit shows its number and a hit with a chance is striped.' },
  { head: 'Sampler', body: 'Eight pads, each with one sample, played from a grid like a drum machine: hits, accents, rolls, chance and pitch. Click a pad\'s name to hear it and bring up its sample and its knobs. Click the sample box to pick an audio file for the pad, or drop a file on the box or on the pad\'s row; the cross takes the sample off. A sample is kept short and rough, like the samplers of the eighties: its first 5 seconds, in mono, at 26 kHz and 12 bits. Tune plays it up to an octave lower or higher, Start skips its beginning (the line in the box), and Decay fades it out sooner; all the way up it plays to its end. The Pitch row under Roll and Chance plays a hit up to 12 semitones higher or lower, so a sample can play a tune: click the top half of a hit\'s step to raise it, the bottom half to lower it, or drag up or down; a double click puts it back. A pitched hit has a small mark at the top or bottom of its step.' },
  { head: 'Bass notes', body: 'Click a row to place a note, click the note to remove it. The four rows underneath set octave, accent and slide for each step. With a mouse, drag to paint: across the notes it draws them, each step taking the note of the row you are on, and started on a note it erases; along a row underneath it sets every step you cross the same. Drag with the right button to erase. Option-drag from a step repeats that step, with its settings, on the steps you cross. A drag is one step to undo. Press a key on the keyboard at the left to hear that note; slide along the keys to play them in turn.' },
  { head: 'Chords', body: 'Click a row to place a chord on that note; the dimmer rows show its other notes. The Chord row under the notes picks which chord it is, and the next chord you place takes the same kind: it is named at the left of that row, where you can pick it too before you place a chord. The keys at the left play that kind of chord on their note. With a mouse, drag to paint as among the bass notes: draw chords across the steps, drag along Tie or Accent to set many steps, right-drag to erase, and Option-drag from a chord to hold it over the steps you cross. Option-drag from the name of a chord in the Chord row along that row gives the chords you cross the same kind, on the notes they have. Tie holds a chord into the next step. Arp turns the chords into arpeggios: the notes of a chord are played one at a time, walking up, down, up and down or at random, and starting over with every new chord. Rate is how often: 1/16 is a note for every step with a chord, and where steps with the same chord follow each other, 1/4 plays every four steps, 3/16 every three, 1/8 every two, 1/32 twice a step, and 1/12 and 1/24 play triplets.' },
  { head: 'Knobs', body: 'Drag up or down (with a finger, sideways too); hold Shift for fine steps. Double-click resets a knob. Right-click for more. Arrow keys and the wheel work on the focused knob.' },
  { head: 'Patterns', body: 'Each instrument has 32 patterns: bank A to D, slot 1 to 8. While playing, a new pick starts at the next bar.' },
  { head: 'Mixer', body: 'Click Mixer, under the arrangement, to open it. Every channel has a strip: a fader for its level with the meter beside it, Pan, Filter, Delay, Reverb and Duck, and Dist, Mute and Solo. The last strip is the master output. A fader works like a knob: drag it, hold Shift for fine steps, double-click to reset. The meters are green up to a safe level, yellow over it, and red for the last 3 dB before clipping. On a phone the mixer is a page of its own, a row for each channel, and the level is a knob. These are the same controls as on each instrument\'s own panel: move one and the other follows.' },
  { head: 'Dist, mute and solo', body: 'While the music plays, Dist, Mute and Solo wait until that instrument\'s pattern ends, so the change lands in time. The lamp blinks meanwhile; click again to take it back. Hold Shift to switch at once. Hold Option (Alt) while clicking Solo or Mute to switch that instrument only and clear the others; Option-click one that is lit to clear them all.' },
  { head: 'Duck', body: 'Turn up Duck on an instrument and it dips and swells back, like a side chain from a kick drum. The knob sets how far it dips. Under Effects, Ducker picks what sets it off (every beat, or the bass drum of Drum A or Drum B), how much of every Duck knob is used (Amount), how long it takes to come back up (Release), and how (Shape: soft eases back at once, hard stays down and snaps back).' },
  { head: 'Channel filter', body: 'Each instrument has a Filter knob with its mixer controls (on a phone it is on the Mixer page). In the middle it is off. Turn it left for a low-pass that takes away more and more of the top, or right for a high-pass that takes away more and more of the bottom.' },
  { head: 'Arrangement', body: 'Click a bar, then a pattern above to put it there. Drag across bars (and tracks) to select a block, or Shift-click to add bars; a pattern or key then changes them all. Option-drag from a bar repeats its pattern along the track. Ctrl or Cmd + C copies the selected bars, and Ctrl or Cmd + V pastes them from the bar you have selected: bars of one track go into the track you paste on, bars of several tracks keep their tracks. Paste again to put another copy right after.' },
  { head: 'Song', body: 'Switch to Song to play the arrangement bar by bar. Click a bar number to start from that bar; while the song plays it goes there when the bar that plays ends (Shift-click to go at once). With Rec on, knob moves and pattern picks are recorded while the song plays. With Live on, a knob you move stays where you put it, over its automation, until you stop; the song is not changed.' },
  { head: 'Automation lane', body: 'Under the arrangement: it shows the knob, switch or menu you last touched (or pick one in its menu). Knobs glide from point to point; switches and menus jump. Click on the line to add a point and drag it; drag from empty space to select points, then drag them together or press Delete. Option-drag draws freehand. Shift places points between steps. Double-click a point to delete it. The first point is where the song starts.' },
  { head: 'MIDI', body: 'On a computer, in a browser with Web MIDI (Chrome, Edge, Firefox): click MIDI, click a knob, fader, switch, menu, pattern button or transport button, then turn a knob or press a key or pad on your controller. That control is now mapped to it, and shows what it is mapped to. Map as many as you like, then click Done. A controller button flips a switch each time it is pressed; if yours latches (it sends on and off by itself), open Mappings and set that one to Follows. Select a control and press Delete to remove its mapping. The mappings are kept in this browser, for every song; under File you can save them to a file and load them again, for another browser or a second controller.' },
  { head: 'Copy and paste', body: 'Copy and Paste among the tools of a pattern work on that pattern: a bass pattern goes into either bass, a drum pattern into either drum machine. The preset menu of an instrument ends with Copy sound and Paste sound (Copy kit and Paste kit on a drum machine): they copy what a preset sets, as it is now, and paste it into that instrument, or the other bass. With a keyboard, Ctrl or Cmd + C copies the settings the pointer is over, and Ctrl or Cmd + V pastes there: an instrument\'s sound over its name or its knobs, a mixer channel over its strip, the filter, or one effect. A channel goes into any channel; everything else goes back where it came from. Pasting is one step to undo. What you copy can be pasted in another window of the app, into another song.' },
  { head: 'Files', body: 'Under File, Save writes the song to a file. In Chrome or Edge on a computer it asks once where, and from then on Save writes to that same file, as it does to a file you opened; Save as picks another one. The browser may ask once whether the app may change the file. A new song, a demo or a shared link has no file until you save it; after the page is reloaded the first Save asks where again. Other browsers do not let a page write to a file, so there every Save is a new download. The file ends in .syra and holds the song with its samples; a .syra.json file from an earlier version still opens. A share link holds the song without the audio of its samples: their pads are silent for someone who does not have them.' },
  { head: 'Keys', body: 'Space plays and stops. Ctrl or Cmd + Z undoes, with Shift it redoes. Ctrl or Cmd + S saves, with Shift it saves as another file. Ctrl or Cmd + C and V copy and paste what the pointer is over: the settings of a panel, or the selected bars of the arrangement.' },
];

/** The notices of the open-source software inside, fetched when asked for (public/licenses.txt). */
function Licences() {
  const [text, setText] = createSignal<string | null>(null);
  const [open, setOpen] = createSignal(false);
  const toggle = () => {
    setOpen(!open());
    if (open() && text() === null) {
      fetch('./licenses.txt')
        .then((res) => (res.ok ? res.text() : Promise.reject(new Error(String(res.status)))))
        .then(setText, () => setText('The licence notices could not be loaded.'));
    }
  };
  return (
    <div class="licences">
      <button type="button" class="tool" data-action="licences" aria-expanded={open()} onClick={toggle}>
        Open-source licences
      </button>
      <Show when={open()}>
        <pre tabIndex={0}>{text() ?? 'Loading…'}</pre>
      </Show>
    </div>
  );
}

function HelpButton() {
  const midi = useMidi();
  // What is not offered here (MIDI, on a phone or in the iOS app) is not explained here either.
  const entries = () => HELP.filter((h) => h.head !== 'MIDI' || midi?.state.supported);
  const [open, setOpen] = createSignal(false);
  let root!: HTMLDivElement;
  let sheet!: HTMLDivElement;
  keepOnScreen(() => sheet, open);
  onMount(() => {
    const onDown = (e: PointerEvent) => {
      if (open() && !root.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && open()) setOpen(false);
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    onCleanup(() => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    });
  });
  return (
    <div class="help" ref={root}>
      <button type="button" class="bar-button help-button" aria-haspopup="dialog" aria-expanded={open()} aria-label="Help" title="How it works" onClick={() => setOpen(!open())}>
        <QuestionIcon class="bar-icon" />
        <span class="bar-label">Help</span>
      </button>
      <Show when={open()}>
        <div class="help-sheet" ref={sheet} role="dialog" aria-label="How it works">
          <dl>
            <Index each={entries()}>
              {(h) => (
                <>
                  <dt>{h().head}</dt>
                  <dd>{h().body}</dd>
                </>
              )}
            </Index>
          </dl>
          <Licences />
        </div>
      </Show>
    </div>
  );
}

/** A turning-back arrow for Undo; mirrored for Redo. */
export function Header() {
  const { state, actions } = useStore();
  return (
    <header class="topbar">
      <Brand />
      <SongName />
      <Transport />
      <div class="display" role="group" aria-label="Position and tempo">
        <Position />
        <Tempo />
      </div>
      <div class="bar-end">
        <div class="history" role="group" aria-label="History">
          <button type="button" class="bar-button icon-button" data-action="undo" disabled={!state.canUndo} onClick={() => actions.undo()} title="Undo (Ctrl/Cmd+Z)" aria-label="Undo">
            <UndoIcon />
          </button>
          <button type="button" class="bar-button icon-button" data-action="redo" disabled={!state.canRedo} onClick={() => actions.redo()} title="Redo (Shift+Ctrl/Cmd+Z)" aria-label="Redo">
            <RedoIcon />
          </button>
        </div>
        <MidiButton />
        <DocMenu />
        <HelpButton />
        <AudioChip />
      </div>
    </header>
  );
}

/** Shown only when sound could not start: says why and offers another try. */
export function AudioAlert() {
  const { state, actions } = useStore();
  return (
    <Show when={state.audio === 'error'}>
      <div class="audio-alert" role="alert">
        <p>
          <b>Sound could not start.</b> {state.audioError ?? `The ${HOME} could not start audio.`}
        </p>
        <button type="button" class="bar-button" onClick={() => void actions.startAudio()}>
          Try again
        </button>
      </div>
    </Show>
  );
}
