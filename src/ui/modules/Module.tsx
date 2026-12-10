import { Show, type JSX } from 'solid-js';
import type { TrackId } from '../../model/ids';
import { HScrollbar } from '../controls/HScrollbar';
import { editorsFull } from '../editorFull';
import { TRACK_HUES, isDevice } from '../ctx';
import { PatternSelect, PatternStatus, PatternTools } from './PatternBar';
import { PresetSelect } from './PresetSelect';
import { PRESETS } from '../../model/presets';
import { page } from '../page';

/**
 * The frame every pattern-playing module shares, always in the same order so the eye learns it
 * once: identity and pattern choice, with an instrument's presets in the corner, then the
 * controls, then the editing window (tools + grid). (On a phone the name and the presets are
 * over the controls, and the pattern choice is the first line of the editing window.) `tools`
 * are a module's own, among the tools of the pattern: how its steps are played.
 *
 * The head and the controls are the module's settings for copy and paste (see settingsClip.ts);
 * the editing window is not, it is the pattern's.
 */
export function ModuleFrame(props: {
  track: TrackId;
  kind: 'bass' | 'drum' | 'pcf' | 'chord';
  title: string;
  label?: string;
  controls: JSX.Element;
  tools?: JSX.Element;
  /** First in the window's tools, in whichever view it shows (the sampler's Steps / Sample switch). */
  lead?: () => JSX.Element;
  /** Another view of the window, with tools of its own, shown in place of the pattern while `shown`. */
  alt?: { shown: () => boolean; body: () => JSX.Element };
  children: JSX.Element;
}) {
  const altShown = () => !!props.alt?.shown();
  let win: HTMLDivElement | undefined;
  const track = props.track;
  return (
    <section
      class={`module module-${props.kind}`}
      classList={{ 'editor-full': editorsFull(), shown: page() === track }}
      style={{ '--hue': TRACK_HUES[props.track] }}
      aria-label={props.label ?? props.title}
      data-page={props.track}
    >
      <header class="mod-head" data-settings={track}>
        <h2 class="mod-title">
          <span class="mod-key" aria-hidden="true" />
          {props.title}
        </h2>
        <PatternSelect track={props.track} />
        {isDevice(track) && PRESETS[track].length > 0 && <PresetSelect device={track} />}
        <PatternStatus track={props.track} />
      </header>
      <div class="mod-controls" data-settings={track}>
        {props.controls}
      </div>
      {/* The thin scrollbar lies over the box's bottom padding, so it sits outside the scroll box. */}
      <div class="mod-window-wrap">
        <div ref={win} class="mod-window" classList={{ 'alt-view': altShown() }}>
          <Show when={!altShown()}>
            <PatternTools track={props.track} lead={props.lead?.()} extra={props.tools} />
            {props.children}
          </Show>
          <Show when={altShown()}>{props.alt!.body()}</Show>
        </div>
        <HScrollbar target={() => win} />
      </div>
    </section>
  );
}
