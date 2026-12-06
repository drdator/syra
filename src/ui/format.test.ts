import { afterEach, describe, expect, it, vi } from 'vitest';
import { slideTauFor } from '../dsp/bass/BassVoice';
import { rt60For } from '../dsp/fx/Reverb';
import { filterHzFor, filterPositionFor } from '../engine/core/ChannelFilter';
import { duckDepthFor, duckReleaseBeatsFor } from '../engine/core/Ducker';
import type { HostMessage } from '../engine/native';
import { copyText, formatParam, paramLabel, paramName, saveFile } from './format';

describe('formatParam', () => {
  it('shows the reverb decay in seconds, on the same curve the reverb uses', () => {
    for (let v = 0; v <= 1.0001; v += 0.05) {
      const shown = parseFloat(formatParam('reverb.decay', v));
      expect(Math.abs(shown - rt60For(v))).toBeLessThanOrEqual(0.5);
      expect(Math.abs(shown - rt60For(v)) / rt60For(v)).toBeLessThan(0.17);
    }
    expect(formatParam('reverb.decay', 0)).toBe('0.3 s');
    expect(formatParam('reverb.decay', 1)).toBe('10 s');
  });

  it('shows a channel filter as which filter and where it cuts, on the same curve the engine uses', () => {
    for (let v = 0; v <= 1.0001; v += 0.01) {
      const text = formatParam('chord.filter', v);
      const p = filterPositionFor(v);
      if (p === 0) {
        expect(text, `knob ${v}`).toBe('Off');
        continue;
      }
      const m = /^(LP|HP) ([\d.]+) (k?)Hz$/.exec(text);
      expect(m, `knob ${v}: ${text}`).not.toBeNull();
      expect(m![1]).toBe(p < 0 ? 'LP' : 'HP');
      const shown = parseFloat(m![2]) * (m![3] ? 1000 : 1);
      const hz = Math.min(20000, filterHzFor(p));
      expect(Math.abs(shown - hz) / hz, `knob ${v}: ${text} for ${hz} Hz`).toBeLessThan(0.06);
    }
    expect(formatParam('bass1.filter', 0.5)).toBe('Off');
    expect(formatParam('bass1.filter', 0.48)).toBe('Off');
    expect(formatParam('bass1.filter', 0.52)).toBe('Off');
    expect(formatParam('bass1.filter', 0)).toBe('LP 100 Hz');
    expect(formatParam('drumA.filter', 0.24)).toBe('LP 1.4 kHz');
    expect(formatParam('drumB.filter', 0.76)).toBe('HP 400 Hz');
    expect(formatParam('bass2.filter', 1)).toBe('HP 8.0 kHz');
  });

  it('shows the bass slide time in milliseconds, on the same curve the synth uses', () => {
    for (let v = 0; v <= 1.0001; v += 0.05) {
      const shown = parseFloat(formatParam('bass1.slide', v));
      expect(Math.abs(shown - 3000 * slideTauFor(v))).toBeLessThanOrEqual(0.5);
    }
    expect(formatParam('bass1.slide', 0)).toBe('15 ms');
    expect(formatParam('bass2.slide', 0.5)).toBe('90 ms');
    expect(formatParam('bass1.slide', 1)).toBe('540 ms');
  });

  it('shows a Duck knob as the dip on the beat in decibels, on the same curve the engine uses', () => {
    for (let v = 0.05; v < 0.96; v += 0.05) {
      const text = formatParam('drumA.duck', v);
      expect(text).toMatch(/^−\d+ dB$/);
      const shown = -parseFloat(text.slice(1));
      expect(Math.abs(shown - 20 * Math.log10(1 - duckDepthFor(v))), `knob ${v}`).toBeLessThanOrEqual(0.5);
    }
    expect(formatParam('bass1.duck', 0)).toBe('Off');
    expect(formatParam('bass1.duck', 0.01)).toBe('−1 dB'); // never "−0 dB" for a knob that is on
    expect(formatParam('bass2.duck', 0.5)).toBe('−12 dB');
    expect(formatParam('chord.duck', 0.75)).toBe('−24 dB');
    expect(formatParam('drumB.duck', 1)).toBe('−∞ dB');
    expect(formatParam('drumB.duck', 0.97)).toBe('−∞ dB'); // below −60 dB it is silence
    expect(formatParam('drumB.duck', 0.96)).toBe('−56 dB');
  });

  it('shows the ducker\'s Release as a part of the beat, on the same curve the engine uses', () => {
    for (let v = 0; v <= 1.0001; v += 0.05) {
      const shown = parseFloat(formatParam('duck.release', v));
      expect(Math.abs(shown - duckReleaseBeatsFor(v)) / duckReleaseBeatsFor(v), `knob ${v}`).toBeLessThan(0.04);
    }
    expect(formatParam('duck.release', 0)).toBe('0.10 beat');
    expect(formatParam('duck.release', 0.5)).toBe('0.70 beat');
    expect(formatParam('duck.release', 1)).toBe('2.0 beats');
  });

  it('shows the ducker\'s Shape as soft, smooth or hard', () => {
    expect(formatParam('duck.shape', 0.5)).toBe('Smooth');
    expect(formatParam('duck.shape', 0)).toBe('Soft 100');
    expect(formatParam('duck.shape', 0.25)).toBe('Soft 50');
    expect(formatParam('duck.shape', 1)).toBe('Hard 100');
    expect(formatParam('duck.shape', 0.6)).toBe('Hard 20');
  });

  it('shows plain knobs as 0 to 100 and pans as left, centre, right', () => {
    expect(formatParam('reverb.size', 0.6)).toBe('60');
    expect(formatParam('bass1.pan', 0.5)).toBe('Center');
    expect(formatParam('bass1.pan', 0.25)).toBe('L 25');
  });
});

describe('the chord synth in its modes', () => {
  it('the selector and the brightness knob are named after what they do in the mode', () => {
    expect(paramLabel('chord.ratio')).toBe('Ratio');
    expect(paramLabel('chord.ratio', 0)).toBe('Ratio');
    expect(paramLabel('chord.ratio', 1)).toBe('Wave');
    expect(paramLabel('chord.fm', 0)).toBe('FM');
    expect(paramLabel('chord.fm', 1)).toBe('Cutoff');
    expect(paramName('chord.ratio')).toBe('Chords Ratio');
    expect(paramName('chord.ratio', 1)).toBe('Chords Wave');
    expect(paramName('chord.fm', 1)).toBe('Chords Cutoff');
    // A mode there is none of reads as FM.
    expect(paramName('chord.fm', 7)).toBe('Chords FM');
    // The others are called the same in every mode, and nothing else minds the mode.
    for (const mode of [0, 1]) {
      expect(paramLabel('chord.decay', mode)).toBe('Decay');
      expect(paramName('chord.mode', mode)).toBe('Chords Mode');
      expect(paramName('bass1.cutoff', mode)).toBe('Bass 1 Cutoff');
      expect(paramName('chord.delaySend', mode)).toBe('Chords Delay send');
    }
  });

  it('the selector reads as a ratio or as a wave', () => {
    expect(formatParam('chord.ratio', 1)).toBe('1');
    expect(formatParam('chord.ratio', 4, 0)).toBe('3.5');
    expect(formatParam('chord.ratio', 4, 1)).toBe('PWM');
    expect(formatParam('chord.ratio', 0, 1)).toBe('Sub');
    expect(formatParam('chord.ratio', 7, 1)).toBe('Fifth');
    expect(formatParam('chord.mode', 0)).toBe('FM');
    expect(formatParam('chord.mode', 1)).toBe('VA');
    // The knobs read 0 to 100 in every mode.
    expect(formatParam('chord.fm', 0.4, 1)).toBe('40');
  });
});

describe('files and the clipboard inside the iOS app', () => {
  afterEach(() => vi.unstubAllGlobals());

  function installApp(): HostMessage[] {
    const messages: HostMessage[] = [];
    vi.stubGlobal('window', {
      webkit: { messageHandlers: { syraEngine: { postMessage() {} }, syraHost: { postMessage: (m: HostMessage) => messages.push(m) } } },
    });
    return messages;
  }

  it('hands a file to the app in pieces that add up to the file', async () => {
    const messages = installApp();
    // Larger than one piece, and not a multiple of 3 bytes.
    const bytes = new Uint8Array(1_000_001);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + (i >> 8)) & 0xff;
    await saveFile(new Blob([bytes], { type: 'audio/wav' }), 'song.wav');

    const first = messages[0];
    expect(first).toMatchObject({ op: 'file', name: 'song.wav', type: 'audio/wav' });
    const id = (first as { id: string }).id;
    expect(messages[messages.length - 1]).toEqual({ op: 'share', id });
    const pieces = messages.slice(1, -1);
    expect(pieces.length).toBe(3);
    const back: number[] = [];
    for (const m of pieces) {
      expect(m).toMatchObject({ op: 'data', id });
      // Each piece is whole base64 on its own: the app decodes them one by one.
      const text = atob((m as { data: string }).data);
      for (let i = 0; i < text.length; i++) back.push(text.charCodeAt(i));
    }
    expect(back.length).toBe(bytes.length);
    expect(back.every((b, i) => b === bytes[i])).toBe(true);
  });

  it('hands an empty file over too', async () => {
    const messages = installApp();
    await saveFile(new Blob([]), 'empty.json');
    expect(messages.map((m) => m.op)).toEqual(['file', 'share']);
  });

  it('copies text through the app', async () => {
    const messages = installApp();
    await copyText('https://dator.dev/syra/#s=abc');
    expect(messages).toEqual([{ op: 'copy', text: 'https://dator.dev/syra/#s=abc' }]);
  });

  it('uses the browser clipboard outside the app', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('window', {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await copyText('hello');
    expect(writeText).toHaveBeenCalledWith('hello');
  });
});
