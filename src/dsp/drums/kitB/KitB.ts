import { KIT_B_VOICES } from '../../../model/ids';
import type { DrumKitDsp } from '../../types';
import { Clap } from './Clap';
import { Crash, Ride } from './Cymbals';
import { knob } from './dsp';
import { Hats } from './Hats';
import { Kick } from './Kick';
import { Rim } from './Rim';
import { Snare } from './Snare';
import { Tom, TOM_HIGH, TOM_LOW, TOM_MID } from './Tom';

/**
 * SYRA drum Kit B: the punchy kit (909 family of sounds), fully synthesized.
 *
 * Voice files: Kick, Snare, Tom (lt/mt/ht), Rim, Clap, Cymbals (cr/rd), Hats (oh/ch pair with
 * choke). Each voice ADDS its samples into the buffer and is skipped entirely while idle, so
 * an untriggered kit costs one `fill` and outputs exact zeros.
 *
 * When parameter changes take effect:
 *  - level: immediately, smoothed over ~5 ms.
 *  - decay (bd, toms, oh, ch): immediately (it only changes the envelope's rate, so it cannot
 *    click).
 *  - tune, attack, tone, snappy: at the next trigger (a drum's pitch and spectrum are set by the
 *    strike; changing them mid-hit would sound like a pitch-bend effect, not a knob).
 *  - accent amount: at the next trigger (it is latched with the hit).
 *
 * Bass drum key output: when `process` gets a `bd` buffer, the kick renders into it and is then
 * added to the (still empty) mix, so the mix is bit-identical with or without it.
 *
 * Level conventions: at default knobs (level 0.8) every voice peaks around 0.5..0.7; accented
 * hits are up to 1.5x louder at accent amount 1 (1.3x at the default 0.6).
 */
export class KitB implements DrumKitDsp {
  readonly voices: readonly string[] = KIT_B_VOICES;

  private readonly kick: Kick;
  private readonly snare: Snare;
  private readonly lt: Tom;
  private readonly mt: Tom;
  private readonly ht: Tom;
  private readonly rim: Rim;
  private readonly clap: Clap;
  private readonly crash: Crash;
  private readonly ride: Ride;
  private readonly hats: Hats;
  private accent = 0.6;

  constructor(readonly sampleRate: number) {
    this.kick = new Kick(sampleRate);
    this.snare = new Snare(sampleRate);
    this.lt = new Tom(sampleRate, TOM_LOW);
    this.mt = new Tom(sampleRate, TOM_MID);
    this.ht = new Tom(sampleRate, TOM_HIGH);
    this.rim = new Rim(sampleRate);
    this.clap = new Clap(sampleRate);
    this.crash = new Crash(sampleRate);
    this.ride = new Ride(sampleRate);
    this.hats = new Hats(sampleRate);
    // Registry defaults: level 0.8, every other knob 0.5.
    for (const v of KIT_B_VOICES) this.setVoiceParam(v, 'level', 0.8);
  }

  setVoiceParam(voice: string, name: string, value: number): void {
    switch (voice) {
      case 'bd':
        this.kick.setParam(name, value);
        break;
      case 'sd':
        this.snare.setParam(name, value);
        break;
      case 'lt':
        this.lt.setParam(name, value);
        break;
      case 'mt':
        this.mt.setParam(name, value);
        break;
      case 'ht':
        this.ht.setParam(name, value);
        break;
      case 'rs':
        this.rim.setParam(name, value);
        break;
      case 'cp':
        this.clap.setParam(name, value);
        break;
      case 'cr':
        this.crash.setParam(name, value);
        break;
      case 'rd':
        this.ride.setParam(name, value);
        break;
      case 'oh':
        this.hats.setParam(false, name, value);
        break;
      case 'ch':
        this.hats.setParam(true, name, value);
        break;
    }
  }

  setAccent(value: number): void {
    this.accent = knob(value);
  }

  trigger(voiceIndex: number, accent: boolean): void {
    const a = this.accent;
    switch (voiceIndex) {
      case 0:
        this.kick.trigger(accent, a);
        break;
      case 1:
        this.snare.trigger(accent, a);
        break;
      case 2:
        this.lt.trigger(accent, a);
        break;
      case 3:
        this.mt.trigger(accent, a);
        break;
      case 4:
        this.ht.trigger(accent, a);
        break;
      case 5:
        this.rim.trigger(accent, a);
        break;
      case 6:
        this.clap.trigger(accent, a);
        break;
      case 7:
        this.crash.trigger(accent, a);
        break;
      case 8:
        this.ride.trigger(accent, a);
        break;
      case 9:
        this.hats.triggerOpen(accent, a);
        break;
      case 10:
        this.hats.triggerClosed(accent, a);
        break;
    }
  }

  process(out: Float32Array, from: number, to: number, bd?: Float32Array): void {
    if (to <= from) return;
    out.fill(0, from, to);
    if (bd !== undefined) {
      bd.fill(0, from, to);
      if (this.kick.active) {
        this.kick.render(bd, from, to);
        for (let i = from; i < to; i++) out[i] += bd[i];
      }
    } else if (this.kick.active) this.kick.render(out, from, to);
    if (this.snare.active) this.snare.render(out, from, to);
    if (this.lt.active) this.lt.render(out, from, to);
    if (this.mt.active) this.mt.render(out, from, to);
    if (this.ht.active) this.ht.render(out, from, to);
    if (this.rim.active) this.rim.render(out, from, to);
    if (this.clap.active) this.clap.render(out, from, to);
    if (this.crash.active) this.crash.render(out, from, to);
    if (this.ride.active) this.ride.render(out, from, to);
    if (this.hats.active) this.hats.render(out, from, to);
  }

  reset(): void {
    this.kick.reset();
    this.snare.reset();
    this.lt.reset();
    this.mt.reset();
    this.ht.reset();
    this.rim.reset();
    this.clap.reset();
    this.crash.reset();
    this.ride.reset();
    this.hats.reset();
  }
}
