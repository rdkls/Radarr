// motion.js — live stroke-motion estimation from a <video>, with automatic
// motion-axis detection. Tuned for noisy live-cam captures (Stripchat et al.).
//
// Per frame we shrink the (optionally cropped) frame to a tiny grayscale grid
// and diff it against the previous one. From the difference image we take the
// motion-weighted centroid on BOTH axes:
//
//   cy(t) — vertical position of motion   (stroking / thrusting, POV)
//   cx(t) — horizontal position of motion (side angles, grinding)
//
// Each is a 1-D signal that oscillates at the stroke rate. We autocorrelate a
// rolling window of each, then drive from whichever axis is more convincingly
// periodic (with hysteresis so it doesn't flip-flop). Overlay flashes (tips,
// emotes) and hard cuts show up as diff outliers and are rejected so they
// don't inject phantom speed.

const AW = 64; // analysis grid width
const AH = 48; // analysis grid height
const NOISE_FLOOR = 10; // per-pixel diff below this is treated as sensor noise
const SAMPLE_HZ = 30; // uniform resample rate for autocorrelation
const F_MIN = 0.3; // Hz  (~18 strokes/min)
const F_MAX = 5.0; // Hz  (~300 strokes/min)
const AXIS_MARGIN = 0.08; // challenger must beat incumbent confidence by this
const OUTLIER_FACTOR = 3.0; // frame diff > factor × median ⇒ flash/cut ⇒ reject

export class MotionAnalyzer {
  constructor(opts = {}) {
    this.canvas = document.createElement("canvas");
    this.canvas.width = AW;
    this.canvas.height = AH;
    this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });

    // Runtime-tunable.
    this.windowMs = opts.windowMs ?? 2500;
    this.axisMode = opts.axisMode ?? "auto"; // "auto" | "v" | "h"
    this.spikeReject = opts.spikeReject ?? true;
    this.axisHysteresisMs = opts.axisHysteresisMs ?? 500;

    this.reset();
  }

  configure(opts = {}) {
    if (opts.windowMs != null) this.windowMs = opts.windowMs;
    if (opts.axisMode != null) this.axisMode = opts.axisMode;
    if (opts.spikeReject != null) this.spikeReject = opts.spikeReject;
  }

  reset() {
    this.prevGray = null;
    this.samples = []; // { t, x, y, energy }
    this.diffHistory = []; // recent global-diff values for outlier median
    this.axis = "v";
    this.axisSwitchSince = 0;
    this.freqHz = 0;
    this.spm = 0;
    this.amplitude = 0;
    this.energy = 0;
    this.confidence = 0;
    this.position = 0.5;
    this.lastCut = 0;
    this._signal = null;
  }

  // roi: {x, y, w, h} in normalized [0,1] coords of the source, or null = full.
  feed(video, roi, nowMs) {
    if (!video || video.readyState < 2 || !video.videoWidth) return;

    const vw = video.videoWidth;
    const vh = video.videoHeight;
    let sx = 0, sy = 0, sw = vw, sh = vh;
    if (roi) {
      sx = Math.max(0, Math.min(vw - 1, roi.x * vw));
      sy = Math.max(0, Math.min(vh - 1, roi.y * vh));
      sw = Math.max(1, Math.min(vw - sx, roi.w * vw));
      sh = Math.max(1, Math.min(vh - sy, roi.h * vh));
    }

    this.ctx.drawImage(video, sx, sy, sw, sh, 0, 0, AW, AH);
    const { data } = this.ctx.getImageData(0, 0, AW, AH);

    const gray = new Uint8Array(AW * AH);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
      gray[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
    }

    if (!this.prevGray) {
      this.prevGray = gray;
      return;
    }

    // Motion-weighted centroids (both axes) + total motion energy.
    let sumW = 0, sumWX = 0, sumWY = 0, sumDiff = 0;
    for (let y = 0; y < AH; y++) {
      const row = y * AW;
      for (let x = 0; x < AW; x++) {
        const i = row + x;
        let d = gray[i] - this.prevGray[i];
        if (d < 0) d = -d;
        sumDiff += d;
        if (d > NOISE_FLOOR) {
          sumW += d;
          sumWX += x * d;
          sumWY += y * d;
        }
      }
    }
    this.prevGray = gray;

    const energy = sumDiff / (AW * AH * 255); // ~0..1

    // Outlier / cut rejection: compare this frame's energy to the recent median.
    this.diffHistory.push(energy);
    if (this.diffHistory.length > 60) this.diffHistory.shift();
    const median = medianOf(this.diffHistory);
    const isOutlier = this.spikeReject && median > 1e-4 && energy > OUTLIER_FACTOR * median;

    if (isOutlier) {
      // A tip animation flashing across the frame, or a hard cut. Don't let it
      // masquerade as a stroke; hold position and note the event.
      this.lastCut = nowMs;
      this._analyze(nowMs);
      return;
    }

    const px = sumW > 0 ? sumWX / sumW / (AW - 1) : this.position;
    const py = sumW > 0 ? sumWY / sumW / (AH - 1) : 0.5;

    this.samples.push({ t: nowMs, x: px, y: py, energy });
    const cutoff = nowMs - this.windowMs;
    while (this.samples.length && this.samples[0].t < cutoff) this.samples.shift();

    this._analyze(nowMs);
  }

  _analyze(nowMs) {
    const n = this.samples.length;
    if (n < SAMPLE_HZ) return; // need ~1s of data

    let eSum = 0;
    for (const s of this.samples) eSum += s.energy;
    this.energy = ema(this.energy, eSum / n, 0.3);

    // Resample each axis onto a uniform grid (frame timing is irregular).
    const dt = 1 / SAMPLE_HZ;
    const t0 = this.samples[0].t;
    const span = (nowMs - t0) / 1000;
    const N = Math.max(SAMPLE_HZ, Math.floor(span * SAMPLE_HZ));
    const uniX = new Float32Array(N);
    const uniY = new Float32Array(N);
    let j = 0;
    for (let k = 0; k < N; k++) {
      const tk = t0 + k * dt * 1000;
      while (j < n - 1 && this.samples[j + 1].t < tk) j++;
      const a = this.samples[Math.min(j, n - 1)];
      const b = this.samples[Math.min(j + 1, n - 1)];
      const f = b.t === a.t ? 0 : Math.max(0, Math.min(1, (tk - a.t) / (b.t - a.t)));
      uniX[k] = a.x + (b.x - a.x) * f;
      uniY[k] = a.y + (b.y - a.y) * f;
    }

    const estV = estimateAxis(uniY, N);
    const estH = estimateAxis(uniX, N);

    // Choose the driving axis.
    let chosen;
    if (this.axisMode === "v") chosen = "v";
    else if (this.axisMode === "h") chosen = "h";
    else chosen = this._selectAuto(estV, estH, nowMs);

    const est = chosen === "v" ? estV : estH;
    const uni = chosen === "v" ? uniY : uniX;

    let freq = est.freq;
    let confidence = est.confidence;
    const amp = est.amplitude;

    const moving = this.energy > 0.004 && confidence > 0.25 && amp > 0.03;
    if (!moving) {
      freq = 0;
      confidence = Math.min(confidence, 0.25);
    }

    this.freqHz = ema(this.freqHz, freq, 0.35);
    this.spm = this.freqHz * 60;
    this.amplitude = ema(this.amplitude, moving ? amp : 0, 0.25);
    this.confidence = ema(this.confidence, confidence, 0.4);
    this.position = uni[N - 1];
    this._signal = est.signal;
  }

  _selectAuto(estV, estH, nowMs) {
    const challenger = estH.confidence > estV.confidence ? "h" : "v";
    const incumbentConf = this.axis === "v" ? estV.confidence : estH.confidence;
    const challengerConf = challenger === "v" ? estV.confidence : estH.confidence;

    if (challenger === this.axis) {
      this.axisSwitchSince = 0;
    } else if (challengerConf > incumbentConf + AXIS_MARGIN) {
      // Require the challenger to stay ahead for a beat before switching.
      if (!this.axisSwitchSince) this.axisSwitchSince = nowMs;
      if (nowMs - this.axisSwitchSince >= this.axisHysteresisMs) {
        this.axis = challenger;
        this.axisSwitchSince = 0;
      }
    } else {
      this.axisSwitchSince = 0;
    }
    return this.axis;
  }

  getResult() {
    return {
      spm: this.spm,
      freqHz: this.freqHz,
      amplitude: this.amplitude,
      energy: this.energy,
      confidence: this.confidence,
      position: this.position,
      axis: this.axisMode === "auto" ? this.axis : this.axisMode,
      cutAgeMs: this.lastCut ? performanceNowSafe() - this.lastCut : Infinity,
      signal: this._signal,
    };
  }
}

// Autocorrelation-based frequency + robust amplitude for one 1-D series.
function estimateAxis(uni, N) {
  // Detrend with a short moving-average low-pass (~0.2s) to kill slow drift
  // (camera shake, performer drifting) while keeping the stroke oscillation.
  const half = Math.max(1, Math.round(SAMPLE_HZ * 0.2));
  const s = new Float32Array(N);
  for (let k = 0; k < N; k++) {
    const lo = Math.max(0, k - half);
    const hi = Math.min(N - 1, k + half);
    let acc = 0;
    for (let m = lo; m <= hi; m++) acc += uni[m];
    s[k] = uni[k] - acc / (hi - lo + 1);
  }

  let energy0 = 0;
  for (let k = 0; k < N; k++) energy0 += s[k] * s[k];

  const minLag = Math.max(2, Math.floor(SAMPLE_HZ / F_MAX));
  const maxLag = Math.min(N - 2, Math.ceil(SAMPLE_HZ / F_MIN));
  const corr = new Float32Array(maxLag + 1);
  let bestLag = 0, bestR = 0;
  if (energy0 > 1e-6) {
    for (let lag = minLag; lag <= maxLag; lag++) {
      let acc = 0;
      for (let k = 0; k + lag < N; k++) acc += s[k] * s[k + lag];
      const r = acc / energy0;
      corr[lag] = r;
      if (r > bestR) {
        bestR = r;
        bestLag = lag;
      }
    }
  }

  // Sub-sample the peak with parabolic interpolation over the neighbouring
  // correlation lags — integer lags alone quantise the frequency badly at the
  // extremes of the range.
  let refinedLag = bestLag;
  if (bestLag > minLag && bestLag < maxLag) {
    const rm = corr[bestLag - 1], r0 = corr[bestLag], rp = corr[bestLag + 1];
    const denom = rm - 2 * r0 + rp;
    if (denom < -1e-9) refinedLag = bestLag + (0.5 * (rm - rp)) / denom;
  }

  const freq = refinedLag > 0 ? SAMPLE_HZ / refinedLag : 0;
  const confidence = Math.max(0, Math.min(1, bestR));

  const sorted = Float32Array.from(uni).sort();
  const p10 = sorted[Math.floor(N * 0.1)];
  const p90 = sorted[Math.floor(N * 0.9)];
  const amplitude = Math.max(0, Math.min(1, p90 - p10));

  return { freq, confidence, amplitude, signal: s };
}

function medianOf(arr) {
  if (!arr.length) return 0;
  const c = Array.from(arr).sort((a, b) => a - b);
  return c[c.length >> 1];
}

function ema(prev, next, alpha) {
  if (!Number.isFinite(prev)) return next;
  return prev + alpha * (next - prev);
}

function performanceNowSafe() {
  return typeof performance !== "undefined" ? performance.now() : 0;
}
