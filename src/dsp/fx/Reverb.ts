/**
 * Send reverb: mono in, stereo wet out (added to outL/outR). An 8-line feedback delay network
 * (FDN) hall/plate.
 *
 * Signal path per sample:
 *   send -> sanitize -> 2nd-order Butterworth high-pass 170 Hz (12 dB/oct; keeps kick and bass
 *   fundamentals out of the tail) -> one-pole low-pass 9 kHz (gentle high cut)
 *   -> pre-delay (2 .. 30 ms with size)
 *   -> 6 series Schroeder all-pass diffusers (1.4 .. 11.7 ms at size 1, g 0.7 .. 0.5, lengths
 *      scale with the tank): smear every input transient into a dense burst before it enters the
 *      tank, so claps and snares do not produce discrete echoes / flutter (with 4 shorter ones the
 *      first 80 ms of a size-1 tail were measurably sparse: kurtosis 6..7)
 *   -> injected into 8 delay lines (alternating signs)
 *   tank: each line is read with 4-point Hermite interpolation at
 *           base_i * scale(size) + 0.25 ms * lfo_i(t)
 *         (four slow quadrature LFOs, 0.07 .. 0.23 Hz, sine to even lines and cosine to odd ones,
 *         fixed start phases: breaks up the static modes that make FDNs sound metallic; peak pitch
 *         deviation 2 pi f depth = 0.62 cent), then a one-pole damping low-pass and a
 *         gain g_i, then mixed by an 8x8 Hadamard matrix (orthogonal: lossless mixing, maximal
 *         diffusion) and written back.
 *   out: L and R are two orthogonal +-1 sign combinations of the eight line outputs, so they are
 *        decorrelated but each contains equal energy; L + R keeps four lines (no comb, no hollow
 *        mono sum, ~0 dB mono loss on average).
 *
 * Decay: for every line the loop gain is designed from its CURRENT length (Jot's method), so RT60
 * does not depend on size: g_i = 10^(-3 L_i / (fs RT)) at mid frequencies, and the damping pole
 * b_i is solved so that the RT at 8 kHz is RT * hfRatio(damp) (the DC gain is then raised so
 * |H(1 kHz)| hits the mid target, capped at sqrt(g_mid); when the cap binds, as with very short
 * RT on long lines, the HF RT comes out longer than asked rather than the mid RT shorter). Redesigned every 16 samples on a
 * global sample counter (chunking-independent) from per-sample-smoothed inputs, and approached by a
 * per-sample linear ramp (no gain steps); skipped entirely while nothing moves.
 * A soft limiter (exactly linear below 2.0) in the feedback path guarantees boundedness even for
 * absurd input; it never acts on musical levels.
 *
 * Mappings (knob 0 / 0.5 / 1):
 *   size  -> tank and diffuser scale 0.3 / 0.55 / 1.0 (line lengths 16..38 ms / 30..70 ms /
 *            54..128 ms), pre-delay 2 / 16 / 30 ms.
 *   decay -> RT60 at mid frequencies 0.3 * (100/3)^knob s = 0.30 / 1.73 / 10.0 s (default 0.4: 1.22 s)
 *   damp  -> RT60(8 kHz) / RT60(mid) = 0.6 * 0.2^knob = 0.60 / 0.27 / 0.12
 *   level -> wet gain 11 * knob^2 = 0 / 2.75 / 11 (default 0.7: 5.4). The constant is calibrated so
 *            the defaults with a 0.25 send of a 0.6-peak drum loop return a wet RMS 12..13 dB under
 *            the dry loop (the 170 Hz low cut removes most of a kick-heavy loop's energy, hence the
 *            large number).
 * Smoothing: size scale and pre-delay through a 2-pole smoother (2 x 70 ms; the line lengths glide:
 * a brief pitch glide in the tail, starting and ending smoothly, no zipper), log RT and damp
 * likewise (2 x 25 ms), level likewise (2 x 10 ms).
 * Memory at 96 kHz: tank 8 x 16384 doubles (1 MB; Float64 measured ~8 % faster than Float32 here),
 * diffusers 6 x 2048 floats (48 KB), pre-delay 4096 floats (16 KB): ~1.06 MB. Half at 44.1/48 kHz.
 */
import type { ReverbDsp } from '../types';
import { clamp01, smoothCoef } from '../util';

const N = 8;
/** Tank line lengths at scale 1 (seconds); spread out with no simple ratios. */
const BASE = [0.0537, 0.0619, 0.0713, 0.0796, 0.0899, 0.1013, 0.1131, 0.1277];
const SCALE_MIN = 0.3;
const MOD_DEPTH = 0.00025; // seconds
/** Four quadrature LFOs; line 2k uses the sine, line 2k+1 the cosine of oscillator k. */
const LFO_HZ = [0.071, 0.113, 0.167, 0.229];
const NLFO = 4;
const DIFF_BASE = [0.00141, 0.00243, 0.00397, 0.00619, 0.00853, 0.01167];
const DIFF_G = [0.7, 0.7, 0.65, 0.6, 0.55, 0.5];
const ND = DIFF_BASE.length;
const PRE_MIN = 0.002;
const PRE_MAX = 0.03;
const RT_MIN = 0.3;
const RT_MAX = 10;
const HF_REF = 8000;
const LP_IN_HZ = 9000;
const HP_IN_HZ = 170;
const CTRL = 16;
/** Wet gain at level = 1 (see calibration test). */
const WET_K = 11;
// input injection sign per line, and the two orthogonal output sign patterns
const IN_SIGN = [1, -1, 1, -1, 1, -1, 1, -1];
const L_SIGN = [1, 1, -1, -1, 1, 1, -1, -1];
const R_SIGN = [1, -1, 1, -1, -1, 1, -1, 1];
const SQRT8 = Math.sqrt(8);

export function tankScaleFor(size: number): number {
  return SCALE_MIN * Math.pow(1 / SCALE_MIN, clamp01(size));
}
export function rt60For(decay: number): number {
  return RT_MIN * Math.pow(RT_MAX / RT_MIN, clamp01(decay));
}
export function hfRatioFor(damp: number): number {
  return 0.6 * Math.pow(0.2, clamp01(damp));
}
export function preDelayFor(size: number): number {
  return PRE_MIN + (PRE_MAX - PRE_MIN) * clamp01(size);
}

/** |(1 - b) / (1 - b e^-jw)| for c = cos(w). */
function onePoleMag(b: number, c: number): number {
  return (1 - b) / Math.sqrt(1 - 2 * b * c + b * b);
}

/** Pole b in [0, 1) such that onePoleMag(b, c) = r (0 < r <= 1). */
function onePoleForRatio(r: number, c: number): number {
  const q = r * r;
  const omq = 1 - q;
  if (omq < 1e-12) return 0;
  // (1 - b)^2 = q (1 - 2 b c + b^2)  ->  (1-q) b^2 - 2 (1 - q c) b + (1-q) = 0, smaller root
  const A = 1 - q * c;
  return (A - Math.sqrt(Math.max(0, A * A - omq * omq))) / omq;
}

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/** Soft limiter for the feedback path: identity for |x| <= 2, smooth approach to +-4. */
function loopLimit(x: number): number {
  if (x > 2) return 2 + 2 * Math.tanh((x - 2) / 2);
  if (x < -2) return -2 - 2 * Math.tanh((-x - 2) / 2);
  return x;
}

export class Reverb implements ReverbDsp {
  // targets
  private sizeT = 0.5;
  private scaleT = 1;
  private lnRtT = 0;
  private dampT = 0.5;
  private wetT = 0;
  // smoothed
  private scale = 1;
  private lnRt = 0;
  private lnRt1 = 0;
  private damp1 = 0.5;
  private damp = 0.5;
  private wet = 0;
  private wet1 = 0;
  private readonly kScale: number;
  private readonly kSlow: number;
  private readonly kLevel: number;

  // input filters
  private readonly hb0: number;
  private readonly hb1: number;
  private readonly hb2: number;
  private readonly ha1: number;
  private readonly ha2: number;
  private hz1 = 0;
  private hz2 = 0;
  private readonly lpA: number;
  private lp = 0;

  // pre-delay
  private readonly pre: Float32Array;
  private readonly preMask: number;
  // diffusers (4 rings of DLEN)
  private readonly diff: Float32Array;
  private readonly dLen: number;
  private readonly dMask: number;
  // tank (8 rings of TLEN)
  private readonly tank: Float64Array;
  private readonly tLen: number;
  private readonly tMask: number;
  // shared write index, wrapped every sample at the largest ring size (all rings are powers of two,
  // so this is exact for each of them, and fractional read positions never depend on chunking)
  private w = 0;
  private readonly wMask: number;
  private scale1 = 1; // first smoother stage
  private pre1 = 0;
  private preT = 0; // pre-delay in samples: target / smoothed
  private pre_ = 0;
  private n = 0; // global sample counter for control-rate updates

  // per-line state / coefficients
  // loop gain g and damping pole b: current value, target, per-sample ramp increment. Targets are
  // designed every CTRL samples and reached by a linear ramp over the next CTRL samples, so decay /
  // damp / size changes never step the loop gain.
  private readonly g = new Float64Array(N);
  private readonly b = new Float64Array(N);
  private readonly gT = new Float64Array(N);
  private readonly bT = new Float64Array(N);
  private readonly gInc = new Float64Array(N);
  private readonly bInc = new Float64Array(N);
  private readonly yd = new Float64Array(N); // damping filter state
  private readonly f = new Float64Array(N); // feedback values
  // LFOs: quadrature oscillators (cos, sin) per line
  private readonly lc = new Float64Array(NLFO);
  private readonly ls = new Float64Array(NLFO);
  private readonly lfoCos = new Float64Array(NLFO);
  private readonly lfoSin = new Float64Array(NLFO);
  private readonly baseSamples = new Float64Array(N);
  private readonly diffSamples = new Float64Array(ND);
  private readonly modSamples: number;
  private readonly cos1k: number;
  private readonly cosHf: number;

  constructor(readonly sampleRate: number) {
    const sr = sampleRate;
    this.kScale = smoothCoef(0.07, sr); // two cascaded stages, ~0.15 s overall
    this.kSlow = smoothCoef(0.025, sr); // two cascaded stages, ~50 ms overall
    this.kLevel = smoothCoef(0.01, sr); // two cascaded stages, ~20 ms overall

    // RBJ high-pass, Q = 1/sqrt(2)
    const w0 = (2 * Math.PI * HP_IN_HZ) / sr;
    const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
    const cw = Math.cos(w0);
    const a0 = 1 + alpha;
    this.hb0 = (1 + cw) / 2 / a0;
    this.hb1 = -(1 + cw) / a0;
    this.hb2 = (1 + cw) / 2 / a0;
    this.ha1 = (-2 * cw) / a0;
    this.ha2 = (1 - alpha) / a0;
    this.lpA = Math.exp((-2 * Math.PI * LP_IN_HZ) / sr);

    const preLen = nextPow2(Math.ceil(PRE_MAX * sr) + 4);
    this.pre = new Float32Array(preLen);
    this.preMask = preLen - 1;
    this.dLen = nextPow2(Math.ceil(Math.max(...DIFF_BASE) * sr) + 4);
    this.dMask = this.dLen - 1;
    this.diff = new Float32Array(ND * this.dLen);
    this.modSamples = MOD_DEPTH * sr;
    this.tLen = nextPow2(Math.ceil(Math.max(...BASE) * sr + this.modSamples) + 8);
    this.tMask = this.tLen - 1;
    this.tank = new Float64Array(N * this.tLen);
    this.wMask = Math.max(this.tMask, this.dMask, this.preMask);
    for (let i = 0; i < N; i++) this.baseSamples[i] = BASE[i] * sr;
    for (let k = 0; k < NLFO; k++) {
      this.lfoCos[k] = Math.cos((2 * Math.PI * LFO_HZ[k]) / sr);
      this.lfoSin[k] = Math.sin((2 * Math.PI * LFO_HZ[k]) / sr);
    }
    for (let j = 0; j < ND; j++) this.diffSamples[j] = DIFF_BASE[j] * sr;
    this.cos1k = Math.cos((2 * Math.PI * 1000) / sr);
    this.cosHf = Math.cos((2 * Math.PI * Math.min(HF_REF, 0.4 * sr)) / sr);

    this.setTargets(0.5, 0.4, 0.5, 0.7);
    this.jumpToTargets();
    this.resetState();
  }

  private level = 0.7;
  private decayK = 0.4;

  private setTargets(size: number, decay: number, damp: number, level: number): void {
    this.sizeT = size;
    this.scaleT = tankScaleFor(size);
    this.decayK = decay;
    this.lnRtT = Math.log(rt60For(decay));
    this.preT = preDelayFor(size) * this.sampleRate;
    this.dampT = damp;
    this.level = level;
    this.wetT = WET_K * level * level;
  }

  private jumpToTargets(): void {
    this.scale = this.scaleT;
    this.scale1 = this.scaleT;
    this.pre_ = this.preT;
    this.pre1 = this.preT;
    this.lnRt = this.lnRtT;
    this.lnRt1 = this.lnRtT;
    this.damp = this.dampT;
    this.damp1 = this.dampT;
    this.wet = this.wetT;
    this.wet1 = this.wetT;
  }

  setParam(name: 'size' | 'decay' | 'damp' | 'level', value: number): void {
    if (!(value === value)) return;
    const v = clamp01(value);
    if (name === 'size') this.setTargets(v, this.decayK, this.dampT, this.level);
    else if (name === 'decay') this.setTargets(this.sizeT, v, this.dampT, this.level);
    else if (name === 'damp') this.setTargets(this.sizeT, this.decayK, v, this.level);
    else if (name === 'level') this.setTargets(this.sizeT, this.decayK, this.dampT, v);
  }

  /** Loop gains and damping poles from the current (smoothed) scale, RT and damp. */
  private cScale = NaN;
  private cLnRt = NaN;
  private cDamp = NaN;

  private updateCoefs(immediate: boolean): void {
    if (this.scale === this.cScale && this.lnRt === this.cLnRt && this.damp === this.cDamp) {
      // nothing moved: land exactly on the targets and stop ramping
      for (let i = 0; i < N; i++) {
        this.g[i] = this.gT[i];
        this.b[i] = this.bT[i];
        this.gInc[i] = 0;
        this.bInc[i] = 0;
      }
      return;
    }
    this.cScale = this.scale;
    this.cLnRt = this.lnRt;
    this.cDamp = this.damp;
    const sr = this.sampleRate;
    const rt = Math.exp(this.lnRt);
    const rtHf = rt * hfRatioFor(this.damp);
    const c1 = this.cos1k;
    const ch = this.cosHf;
    for (let i = 0; i < N; i++) {
      const L = this.baseSamples[i] * this.scale;
      const g1 = Math.exp((-6.907755278982137 * L) / (sr * rt)); // target gain at mid
      const gh = Math.exp((-6.907755278982137 * L) / (sr * rtHf)); // target gain at 8 kHz
      // The loop filter is g * (1 - b) / (1 - b z^-1): DC gain g, falling towards HF.
      // Two refinement passes: b from the wanted HF/DC ratio, then g so that |H(1 kHz)| = g1.
      // The DC gain is capped at sqrt(g1) (low-frequency RT at most twice the mid RT, and always
      // < 1). When the HF target would need more damping than that allows (very short RT with long
      // lines), b is reduced instead: the mid RT is honoured, the HF RT comes out longer than asked.
      const cap = Math.sqrt(g1);
      let gdc = g1;
      let b = 0;
      for (let it = 0; it < 2; it++) {
        b = onePoleForRatio(gh / gdc, ch);
        gdc = g1 / onePoleMag(b, c1);
        if (gdc > cap) {
          gdc = cap;
          b = onePoleForRatio(g1 / cap, c1);
          break;
        }
      }
      this.gT[i] = gdc;
      this.bT[i] = b;
      if (immediate) {
        this.g[i] = gdc;
        this.b[i] = b;
        this.gInc[i] = 0;
        this.bInc[i] = 0;
      } else {
        this.gInc[i] = (gdc - this.g[i]) / CTRL;
        this.bInc[i] = (b - this.b[i]) / CTRL;
      }
    }
  }

  private resetState(): void {
    this.hz1 = 0;
    this.hz2 = 0;
    this.lp = 0;
    this.pre.fill(0);
    this.diff.fill(0);
    this.tank.fill(0);
    this.w = 0;
    this.n = 0;
    this.yd.fill(0);
    this.f.fill(0);
    this.cScale = NaN; // force a fresh design
    for (let k = 0; k < NLFO; k++) {
      // fixed, spread start phases
      const ph = (2 * Math.PI * k * 3) / (2 * NLFO);
      this.lc[k] = Math.cos(ph);
      this.ls[k] = Math.sin(ph);
    }
    this.updateCoefs(true);
  }

  process(send: Float32Array, outL: Float32Array, outR: Float32Array, from: number, to: number): void {
    const tank = this.tank;
    const tLen = this.tLen;
    const tMask = this.tMask;
    const diff = this.diff;
    const dLen = this.dLen;
    const dMask = this.dMask;
    const pre = this.pre;
    const preMask = this.preMask;
    const g = this.g;
    const bb = this.b;
    const gInc = this.gInc;
    const bInc = this.bInc;
    const yd = this.yd;
    const f = this.f;
    const lc = this.lc;
    const ls = this.ls;
    const lfoCos = this.lfoCos;
    const lfoSin = this.lfoSin;
    const baseS = this.baseSamples;
    const modS = this.modSamples;
    const kScale = this.kScale;
    const wSpan = this.wMask + 1;
    const kSlow = this.kSlow;
    const kLevel = this.kLevel;
    const lpA = this.lpA;

    // smoother states in locals (written back before every coefficient update and at the end)
    const scaleT = this.scaleT;
    const lnRtT = this.lnRtT;
    const dampT = this.dampT;
    const wetT = this.wetT;
    const preT = this.preT;
    let scale1 = this.scale1;
    let scale = this.scale;
    let lnRt1 = this.lnRt1;
    let lnRt = this.lnRt;
    let damp1 = this.damp1;
    let damp = this.damp;
    let wet1 = this.wet1;
    let wet = this.wet;
    let pre1 = this.pre1;
    let preS = this.pre_;
    let hz1 = this.hz1;
    let hz2 = this.hz2;
    let lpS = this.lp;
    let w = this.w;
    let n = this.n;
    const wMask = this.wMask;
    const hb0 = this.hb0;
    const hb1 = this.hb1;
    const hb2 = this.hb2;
    const ha1 = this.ha1;
    const ha2 = this.ha2;
    const diffSamples = this.diffSamples;

    for (let s = from; s < to; s++) {
      // ---- parameter smoothing ----
      // size glides through a 2-pole (critically damped) smoother: the read positions start and
      // stop moving with zero velocity, so the pitch glide has no kink (which would click)
      scale1 += kScale * (scaleT - scale1);
      scale += kScale * (scale1 - scale);
      lnRt1 += kSlow * (lnRtT - lnRt1);
      lnRt += kSlow * (lnRt1 - lnRt);
      damp1 += kSlow * (dampT - damp1);
      damp += kSlow * (damp1 - damp);
      wet1 += kLevel * (wetT - wet1);
      wet += kLevel * (wet1 - wet);
      pre1 += kScale * (preT - pre1);
      preS += kScale * (pre1 - preS);
      if ((n & (CTRL - 1)) === 0) {
        this.scale = scale;
        this.lnRt = lnRt;
        this.damp = damp;
        this.updateCoefs(false);
      }
      n = (n + 1) & 0xffff;

      // ---- input conditioning ----
      let x = send[s];
      if (!(x === x) || x > 1e3 || x < -1e3) x = 0;
      // TDF-II biquad high-pass
      const hp = hb0 * x + hz1;
      hz1 = hb1 * x - ha1 * hp + hz2;
      hz2 = hb2 * x - ha2 * hp;
      let lp = (1 - lpA) * hp + lpA * lpS;
      if (lp < 1e-20 && lp > -1e-20) lp = 0;
      lpS = lp;
      if (hz1 < 1e-20 && hz1 > -1e-20) hz1 = 0;
      if (hz2 < 1e-20 && hz2 > -1e-20) hz2 = 0;

      // ---- pre-delay (linear interpolation; length follows the smoothed scale) ----
      pre[w & preMask] = lp;
      // read positions are offset by one full ring span (a multiple of every ring size) so they
      // are always positive and `| 0` is a floor
      const wp = w + wSpan;
      let pos = wp - preS;
      let ip = pos | 0;
      let fr = pos - ip;
      let u = pre[ip & preMask] * (1 - fr) + pre[(ip + 1) & preMask] * fr;

      // ---- input diffusion: 6 Schroeder all-passes ----
      const dScale = scale;
      for (let j = 0; j < ND; j++) {
        const off = j * dLen;
        pos = wp - diffSamples[j] * dScale;
        ip = pos | 0;
        fr = pos - ip;
        const d = diff[off + (ip & dMask)] * (1 - fr) + diff[off + ((ip + 1) & dMask)] * fr;
        const gj = DIFF_G[j];
        let v = u + gj * d;
        if (v < 1e-20 && v > -1e-20) v = 0;
        diff[off + (w & dMask)] = v;
        u = d - gj * v;
      }

      // ---- LFOs: rotate each quadrature pair, first-order amplitude renormalisation ----
      for (let k = 0; k < NLFO; k++) {
        const c = lc[k];
        const sn = ls[k];
        let nc = c * lfoCos[k] - sn * lfoSin[k];
        let ns = sn * lfoCos[k] + c * lfoSin[k];
        const a = 1.5 - 0.5 * (nc * nc + ns * ns);
        nc *= a;
        ns *= a;
        lc[k] = nc;
        ls[k] = ns;
      }

      // ---- tank: read (modulated, Hermite), damp, gain ----
      let outLs = 0;
      let outRs = 0;
      for (let i = 0; i < N; i++) {
        const mod = i & 1 ? lc[i >> 1] : ls[i >> 1];
        const dl = baseS[i] * scale + modS * mod;
        const off = i * tLen;
        pos = wp - dl;
        ip = pos | 0;
        fr = pos - ip;
        const xm1 = tank[off + ((ip - 1) & tMask)];
        const x0 = tank[off + (ip & tMask)];
        const x1 = tank[off + ((ip + 1) & tMask)];
        const x2 = tank[off + ((ip + 2) & tMask)];
        const c1 = 0.5 * (x1 - xm1);
        const c2 = xm1 - 2.5 * x0 + 2 * x1 - 0.5 * x2;
        const c3 = 0.5 * (x2 - xm1) + 1.5 * (x0 - x1);
        const r = ((c3 * fr + c2) * fr + c1) * fr + x0;
        outLs += L_SIGN[i] * r;
        outRs += R_SIGN[i] * r;
        const bi = (bb[i] += bInc[i]);
        const gi = (g[i] += gInc[i]);
        let y = (1 - bi) * r + bi * yd[i];
        if (y < 1e-20 && y > -1e-20) y = 0;
        yd[i] = y;
        f[i] = loopLimit(gi * y);
      }

      // ---- 8x8 Hadamard (fast Walsh-Hadamard), normalised ----
      const a0 = f[0] + f[1];
      const a1 = f[0] - f[1];
      const a2 = f[2] + f[3];
      const a3 = f[2] - f[3];
      const a4 = f[4] + f[5];
      const a5 = f[4] - f[5];
      const a6 = f[6] + f[7];
      const a7 = f[6] - f[7];
      const b0 = a0 + a2;
      const b2 = a0 - a2;
      const b1 = a1 + a3;
      const b3 = a1 - a3;
      const b4 = a4 + a6;
      const b6 = a4 - a6;
      const b5 = a5 + a7;
      const b7 = a5 - a7;
      const inj = u / SQRT8;
      const hs = 1 / SQRT8;
      f[0] = (b0 + b4) * hs;
      f[4] = (b0 - b4) * hs;
      f[1] = (b1 + b5) * hs;
      f[5] = (b1 - b5) * hs;
      f[2] = (b2 + b6) * hs;
      f[6] = (b2 - b6) * hs;
      f[3] = (b3 + b7) * hs;
      f[7] = (b3 - b7) * hs;
      const wi = w & tMask;
      for (let i = 0; i < N; i++) {
        let v = f[i] + IN_SIGN[i] * inj;
        if (v < 1e-20 && v > -1e-20) v = 0;
        tank[i * tLen + wi] = v;
      }
      w = (w + 1) & wMask;
      const wg = wet / SQRT8;
      outL[s] += outLs * wg;
      outR[s] += outRs * wg;
    }
    this.scale1 = scale1;
    this.scale = scale;
    this.lnRt1 = lnRt1;
    this.lnRt = lnRt;
    this.damp1 = damp1;
    this.damp = damp;
    this.wet1 = wet1;
    this.wet = wet;
    this.pre1 = pre1;
    this.pre_ = preS;
    this.hz1 = hz1;
    this.hz2 = hz2;
    this.lp = lpS;
    this.w = w;
    this.n = n;
  }

  reset(): void {
    this.jumpToTargets();
    this.resetState();
  }
}
