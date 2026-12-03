/**
 * Kit A: the warm analog-style kit. Every sound is synthesized (see the voice files for each
 * voice's design).
 *
 * Parameter timing:
 *  - level: immediate, 5 ms linear ramp (VoiceBase).
 *  - decay (bd, cy, oh): immediate. They set an exponential envelope's per-sample multiplier,
 *    which changes the slope of the decay but never jumps the signal.
 *  - tone (bd, sd, cy), snappy (sd), tune (toms): latched at the next trigger, like a sample-and-
 *    hold on the trigger. Changing them mid-hit would retune a ringing resonator or jump a
 *    balance; the sequencer sets parameters at step boundaries anyway.
 *  - kit accent: latched at trigger.
 *
 * Cost: `process` touches only active voices; the shared metal oscillator bank and the hat and
 * cymbal filters run only while a metal voice is active. With nothing sounding it is a single fill(0).
 *
 * Bass drum key output: when `process` gets a `bd` buffer, the kick renders into it and is then
 * added to the (still empty) mix, so the mix is bit-identical with or without it.
 */
import { KIT_A_VOICES } from '../../../model/ids';
import type { DrumKitDsp } from '../../types';
import { clamp01 } from '../../util';
import { Clap } from './Clap';
import { Cowbell } from './Cowbell';
import type { VoiceBase } from './dsp';
import { Kick } from './Kick';
import { CHUNK_MAX, ClosedHat, Cymbal, CymbalPath, HatPath, MetalBank, OpenHat } from './Metal';
import { Rim } from './Rim';
import { Snare } from './Snare';
import { TOM_SPECS, Tom } from './Tom';

/** Internal processing chunk (scratch buffer length). `process` may be called with any range. */
const CHUNK = CHUNK_MAX;

const BD = 0;
const CY = 8;
const OH = 9;
const CH = 10;

export class KitA implements DrumKitDsp {
  readonly voices: readonly string[] = KIT_A_VOICES;
  private readonly v: VoiceBase[];
  private readonly oh: OpenHat;
  private readonly bank: MetalBank;
  private readonly hatPath: HatPath;
  private readonly cyPath: CymbalPath;
  private readonly metalBuf = new Float32Array(CHUNK);
  private readonly hatBuf = new Float32Array(CHUNK);
  private readonly index = new Map<string, number>();
  private accent = 0.6;

  constructor(readonly sampleRate: number) {
    const sr = sampleRate;
    this.oh = new OpenHat(sr);
    this.cyPath = new CymbalPath(sr);
    this.v = [
      new Kick(sr),
      new Snare(sr),
      new Tom(sr, TOM_SPECS.lt),
      new Tom(sr, TOM_SPECS.mt),
      new Tom(sr, TOM_SPECS.ht),
      new Rim(sr),
      new Clap(sr),
      new Cowbell(sr),
      new Cymbal(sr, this.cyPath),
      this.oh,
      new ClosedHat(sr),
    ];
    this.bank = new MetalBank(sr);
    this.hatPath = new HatPath(sr);
    KIT_A_VOICES.forEach((id, i) => this.index.set(id, i));
  }

  setVoiceParam(voice: string, name: string, value: number): void {
    const i = this.index.get(voice);
    if (i === undefined || typeof value !== 'number' || Number.isNaN(value)) return;
    const v = clamp01(value);
    if (name === 'level') this.v[i].setLevel(v);
    else this.v[i].setParam(name, v);
  }

  setAccent(value: number): void {
    if (typeof value !== 'number' || Number.isNaN(value)) return;
    this.accent = clamp01(value);
  }

  trigger(voiceIndex: number, accent: boolean): void {
    const v = this.v[voiceIndex];
    if (v === undefined) return;
    if (voiceIndex >= CY) {
      // Restart the shared metal stages from rest when no metal voice is sounding (see Metal.ts).
      if (!this.v[CY].active && !this.v[OH].active && !this.v[CH].active) {
        this.bank.reset();
        this.hatPath.reset();
        this.cyPath.reset();
      }
      if (voiceIndex === CH) this.oh.choke();
    }
    v.trigger(accent, this.accent);
  }

  process(out: Float32Array, from: number, to: number, bd?: Float32Array): void {
    if (to <= from) return;
    out.fill(0, from, to);
    if (bd !== undefined) bd.fill(0, from, to);
    const voices = this.v;
    for (let s = from; s < to; s += CHUNK) {
      const e = Math.min(to, s + CHUNK);
      const n = e - s;
      const cyOn = voices[CY].active;
      if (cyOn || voices[OH].active || voices[CH].active) {
        // All shared metal stages run together, so none of them sees its input jump when a voice
        // starts while another metal voice is already sounding.
        this.bank.render(this.metalBuf, n);
        this.hatPath.render(this.metalBuf, this.hatBuf, n);
        this.cyPath.render(this.metalBuf, n);
      }
      if (bd !== undefined && voices[BD].active) {
        voices[BD].render(bd, s, e, this.metalBuf, s);
        for (let i = s; i < e; i++) out[i] += bd[i];
      }
      for (let k = bd === undefined ? BD : BD + 1; k < CY; k++) {
        const v = voices[k];
        if (v.active) v.render(out, s, e, this.metalBuf, s);
      }
      if (cyOn) voices[CY].render(out, s, e, this.metalBuf, s);
      if (voices[OH].active) voices[OH].render(out, s, e, this.hatBuf, s);
      if (voices[CH].active) voices[CH].render(out, s, e, this.hatBuf, s);
    }
  }

  reset(): void {
    for (const v of this.v) v.reset();
    this.bank.reset();
    this.hatPath.reset();
    this.cyPath.reset();
  }
}
