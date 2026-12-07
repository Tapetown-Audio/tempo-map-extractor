/**
 * Zero-dependency tempo-map extractor DSP engine.
 *
 * Pipeline:
 * 1. Multi-band transient onset envelope focused on percussion (60-2500 Hz):
 *    kick body (60-220 Hz), snare body (220-900 Hz), and stick/crack attack (900-2500 Hz),
 *    using log-compressed positive energy flux and adaptive local mean subtraction.
 * 2. Global base BPM estimator with harmonic comb autocorrelation and octave disambiguation.
 * 3. Windowed local tempo trajectory estimator so natural live-band push-and-pull is tracked.
 * 4. Adaptive dynamic-programming beat tracker with sub-frame onset peak snapping.
 * 5. Shared tempo-map builder for both auto-detected beats and manual tap-along timestamps.
 */

const DEFAULT_MIN_BPM = 60;
const DEFAULT_MAX_BPM = 190;
const ENV_RATE = 200; // 5 ms onset frame resolution

/**
 * Compute 2nd-order constant-skirt / peak-normalized bandpass biquad coefficients.
 * @param {number} sampleRate
 * @param {number} centerHz
 * @param {number} q
 */
function designBandpass(sampleRate, centerHz, q) {
  const clampedFreq = Math.max(20, Math.min(sampleRate * 0.45, centerHz));
  const w0 = (2 * Math.PI * clampedFreq) / sampleRate;
  const sinW = Math.sin(w0);
  const cosW = Math.cos(w0);
  const alpha = sinW / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: alpha / a0,
    b1: 0,
    b2: -alpha / a0,
    a1: (-2 * cosW) / a0,
    a2: (1 - alpha) / a0,
  };
}

/**
 * Compute a band-weighted transient onset envelope (200 Hz, 5 ms hop) from mono PCM samples,
 * focusing on kick and snare energy between 60 Hz and 2500 Hz.
 *
 * @param {ArrayLike<number>} samples - Mono normalized PCM samples [-1, 1]
 * @param {number} sampleRate
 * @param {{ envRate?: number }} [options]
 */
export function computeOnsetEnvelope(samples, sampleRate, options = {}) {
  if (!samples || samples.length === 0) {
    return {
      envelope: new Float32Array(0),
      rawFlux: new Float32Array(0),
      frameRms: new Float32Array(0),
      envRate: options.envRate ?? ENV_RATE,
      hopSamples: 1,
      durationSeconds: 0,
    };
  }
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new RangeError(`Invalid sampleRate: ${sampleRate}`);
  }

  const envRate = options.envRate ?? ENV_RATE;
  const hopSamples = Math.max(1, Math.round(sampleRate / envRate));
  const actualEnvRate = sampleRate / hopSamples;
  const numFrames = Math.floor(samples.length / hopSamples);
  const durationSeconds = samples.length / sampleRate;

  if (numFrames < 2) {
    return {
      envelope: new Float32Array(numFrames),
      rawFlux: new Float32Array(numFrames),
      frameRms: new Float32Array(numFrames),
      envRate: actualEnvRate,
      hopSamples,
      durationSeconds,
    };
  }

  // Three percussion-focused bandpass biquads covering 60-2500 Hz:
  // Band 1: Kick thump (~60-220 Hz)
  // Band 2: Snare body (~220-900 Hz)
  // Band 3: Snare/stick crack (~900-2500 Hz)
  const bp1 = designBandpass(sampleRate, 115, 0.85);
  const bp2 = designBandpass(sampleRate, 450, 0.85);
  const bp3 = designBandpass(sampleRate, 1500, 0.9);

  // Direct-Form II Transposed biquad state variables
  let z1a = 0, z1b = 0;
  let z2a = 0, z2b = 0;
  let z3a = 0, z3b = 0;

  let prevLog1 = 0;
  let prevLog2 = 0;
  let prevLog3 = 0;

  const rawFlux = new Float32Array(numFrames);
  const frameRms = new Float32Array(numFrames);
  const invHop = 1 / hopSamples;

  for (let f = 0; f < numFrames; f++) {
    const start = f * hopSamples;
    const end = start + hopSamples;

    let sumSq1 = 0;
    let sumSq2 = 0;
    let sumSq3 = 0;
    let sumSqRaw = 0;

    for (let i = start; i < end; i++) {
      const x = samples[i];
      sumSqRaw += x * x;

      const y1 = bp1.b0 * x + z1a;
      z1a = bp1.b1 * x - bp1.a1 * y1 + z1b;
      z1b = bp1.b2 * x - bp1.a2 * y1;
      sumSq1 += y1 * y1;

      const y2 = bp2.b0 * x + z2a;
      z2a = bp2.b1 * x - bp2.a1 * y2 + z2b;
      z2b = bp2.b2 * x - bp2.a2 * y2;
      sumSq2 += y2 * y2;

      const y3 = bp3.b0 * x + z3a;
      z3a = bp3.b1 * x - bp3.a1 * y3 + z3b;
      z3b = bp3.b2 * x - bp3.a2 * y3;
      sumSq3 += y3 * y3;
    }

    const rms1 = Math.sqrt(sumSq1 * invHop);
    const rms2 = Math.sqrt(sumSq2 * invHop);
    const rms3 = Math.sqrt(sumSq3 * invHop);
    frameRms[f] = Math.sqrt(sumSqRaw * invHop);

    // Log compression lifts moderate snare/backbeat hits alongside strong kicks
    const log1 = Math.log1p(140 * rms1);
    const log2 = Math.log1p(140 * rms2);
    const log3 = Math.log1p(140 * rms3);

    const flux1 = Math.max(0, log1 - prevLog1);
    const flux2 = Math.max(0, log2 - prevLog2);
    const flux3 = Math.max(0, log3 - prevLog3);

    prevLog1 = log1;
    prevLog2 = log2;
    prevLog3 = log3;

    rawFlux[f] = 1.35 * flux1 + 1.1 * flux2 + 0.8 * flux3;
  }

  // Adaptive local mean subtraction (+/- 150 ms window)
  const halfWin = Math.max(2, Math.round(0.15 * actualEnvRate));
  const prefix = new Float64Array(numFrames + 1);
  for (let i = 0; i < numFrames; i++) {
    prefix[i + 1] = prefix[i] + rawFlux[i];
  }

  const envelope = new Float32Array(numFrames);
  let maxVal = 0;
  for (let i = 0; i < numFrames; i++) {
    const lo = Math.max(0, i - halfWin);
    const hi = Math.min(numFrames, i + halfWin + 1);
    const localMean = (prefix[hi] - prefix[lo]) / (hi - lo);
    const v = Math.max(0, rawFlux[i] - 0.85 * localMean);
    envelope[i] = v;
    if (v > maxVal) maxVal = v;
  }

  // Robust normalization against 98th percentile of active frames so threshold scales cleanly
  if (maxVal > 0) {
    const nonZero = [];
    for (let i = 0; i < numFrames; i++) {
      if (envelope[i] > 1e-6) nonZero.push(envelope[i]);
    }
    let scale = maxVal;
    if (nonZero.length >= 16) {
      nonZero.sort((a, b) => a - b);
      const p98 = nonZero[Math.min(nonZero.length - 1, Math.floor(nonZero.length * 0.98))];
      if (p98 > 1e-6) scale = p98;
    }
    const invScale = 1 / scale;
    for (let i = 0; i < numFrames; i++) {
      envelope[i] = Math.min(3.5, envelope[i] * invScale);
    }
  }

  return {
    envelope,
    rawFlux,
    frameRms,
    envRate: actualEnvRate,
    hopSamples,
    durationSeconds,
  };
}

/**
 * Downsample an onset envelope by an integer factor using max-pooling so sharp transient peaks stay crisp.
 * @param {Float32Array} env
 * @param {number} factor
 */
function maxPoolEnvelope(env, factor) {
  if (factor <= 1) return env;
  const outLen = Math.floor(env.length / factor);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    let m = 0;
    const base = i * factor;
    for (let k = 0; k < factor; k++) {
      const v = env[base + k];
      if (v > m) m = v;
    }
    out[i] = m;
  }
  return out;
}

/**
 * Compute unbiased autocorrelation of an envelope slice for lags [minLag, maxLag].
 * @param {Float32Array} env
 * @param {number} start
 * @param {number} end
 * @param {number} maxLag
 */
function computeAutocorrelation(env, start, end, maxLag) {
  const len = end - start;
  const limit = Math.min(maxLag, len - 1);
  const ac = new Float64Array(limit + 1);
  if (len <= 2 || limit < 1) return ac;

  let energy = 0;
  for (let i = start; i < end; i++) {
    const v = env[i];
    energy += v * v;
  }
  if (energy <= 1e-12) return ac;

  for (let lag = 1; lag <= limit; lag++) {
    let sum = 0;
    const count = len - lag;
    for (let i = start; i < end - lag; i++) {
      sum += env[i] * env[i + lag];
    }
    ac[lag] = sum / count;
  }
  return ac;
}

/**
 * Estimate global base BPM from an onset envelope within [minBpm, maxBpm].
 * Uses harmonic comb autocorrelation with a gentle tempo preference prior and parabolic refinement.
 *
 * @param {Float32Array} onsetEnv
 * @param {number} envRate
 * @param {{ minBpm?: number, maxBpm?: number, preferredBpm?: number }} [options]
 */
export function estimateBaseBpm(onsetEnv, envRate, options = {}) {
  const minBpm = Math.max(30, options.minBpm ?? DEFAULT_MIN_BPM);
  const maxBpm = Math.min(300, Math.max(minBpm + 5, options.maxBpm ?? DEFAULT_MAX_BPM));
  const preferredBpm = options.preferredBpm ?? Math.max(minBpm, Math.min(maxBpm, 118));

  if (!onsetEnv || onsetEnv.length < 10) {
    return {
      bpm: preferredBpm,
      periodFrames: (60 / preferredBpm) * envRate,
      confidence: 0,
    };
  }

  // Work at ~100 Hz for fast, reliable global autocorrelation
  const poolFactor = envRate > 150 ? 2 : 1;
  const env = maxPoolEnvelope(onsetEnv, poolFactor);
  const rate = envRate / poolFactor;

  const minLag = Math.max(2, Math.floor((60 / maxBpm) * rate));
  const maxLag = Math.min(Math.floor(env.length / 2), Math.ceil((60 / minBpm) * rate));
  if (minLag >= maxLag) {
    return {
      bpm: preferredBpm,
      periodFrames: (60 / preferredBpm) * envRate,
      confidence: 0,
    };
  }

  const acMaxLag = Math.min(env.length - 1, maxLag * 3 + 2);
  const ac = computeAutocorrelation(env, 0, env.length, acMaxLag);

  // Compute comb score with broad Rayleigh/log-normal tempo preference prior
  const sigmaOctaves = 0.85;
  const scores = new Float64Array(maxLag + 1);
  let bestLag = minLag;
  let bestScore = -1;
  let scoreSum = 0;
  let scoreCount = 0;

  for (let lag = minLag; lag <= maxLag; lag++) {
    const bpm = (60 * rate) / lag;
    const octDiff = Math.log2(bpm / preferredBpm);
    const prior = Math.exp(-0.5 * (octDiff / sigmaOctaves) ** 2);

    let comb = ac[lag];
    if (lag * 2 <= acMaxLag) comb += 0.5 * ac[lag * 2];
    if (lag * 3 <= acMaxLag) comb += 0.25 * ac[lag * 3];

    // Small boost for exact half-lag agreement if double-time subdivisions exist,
    // without letting pure eighth-note hats override the quarter-note pulse
    const score = comb * (0.35 + 0.65 * prior);
    scores[lag] = score;
    scoreSum += score;
    scoreCount++;

    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  // Octave disambiguation for alternating kick/snare patterns:
  // In a fast 4/4 groove (e.g. 135-180 BPM), kick-to-kick / snare-to-snare at 2*beatLag
  // can outscore beatLag even when beatLag has a strong local autocorrelation peak.
  // If half-lag (double BPM) is inside [minBpm, maxBpm], is a local AC peak, has strong
  // onset autocorrelation (>= 0.55 of bestLag), and is within a musical quarter-note range,
  // prefer the quarter-note pulse over the half-time kick-only pulse.
  const bestBpmRaw = (60 * rate) / bestLag;
  if (bestBpmRaw < 105 && bestBpmRaw * 2 <= maxBpm) {
    const halfCenter = Math.round(bestLag / 2);
    let bestHalfLag = halfCenter;
    let bestHalfAc = -1;
    for (let l = Math.max(minLag, halfCenter - 2); l <= Math.min(maxLag, halfCenter + 2); l++) {
      if (ac[l] > bestHalfAc) {
        bestHalfAc = ac[l];
        bestHalfLag = l;
      }
    }
    const doubleBpm = (60 * rate) / bestHalfLag;
    const prevAc = bestHalfLag > 1 ? ac[bestHalfLag - 1] : 0;
    const nextAc = bestHalfLag + 1 <= acMaxLag ? ac[bestHalfLag + 1] : 0;
    const isLocalPeak = bestHalfAc >= prevAc && bestHalfAc >= nextAc;
    if (
      isLocalPeak &&
      ac[bestLag] > 1e-12 &&
      bestHalfAc >= 0.55 * ac[bestLag] &&
      doubleBpm <= 180
    ) {
      bestLag = bestHalfLag;
      bestScore = scores[bestHalfLag];
    }
  }

  // Parabolic interpolation around bestLag for sub-frame BPM accuracy
  let refinedLag = bestLag;
  if (bestLag > minLag && bestLag < maxLag) {
    const y0 = scores[bestLag - 1];
    const y1 = scores[bestLag];
    const y2 = scores[bestLag + 1];
    const denom = y0 - 2 * y1 + y2;
    if (Math.abs(denom) > 1e-12) {
      const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
      refinedLag = bestLag + delta;
    }
  }

  const meanScore = scoreCount > 0 ? scoreSum / scoreCount : 0;
  const confidence =
    meanScore > 1e-12 ? Math.max(0, Math.min(1, (bestScore / meanScore - 1) / 3.5)) : 0;

  const bpm = Math.max(minBpm, Math.min(maxBpm, (60 * rate) / refinedLag));
  return {
    bpm: Math.round(bpm * 100) / 100,
    periodFrames: (60 / bpm) * envRate,
    confidence: Math.round(confidence * 1000) / 1000,
  };
}

/**
 * Estimate a smooth local beat period curve (in frames at `rate`) across the track so
 * dynamic programming tracks section tempo changes (e.g. 116 -> 122 -> 118 BPM) accurately.
 *
 * @param {Float32Array} env
 * @param {number} rate
 * @param {number} globalPeriod
 * @param {number} minBpm
 * @param {number} maxBpm
 */
function estimateLocalPeriods(env, rate, globalPeriod, minBpm, maxBpm) {
  const n = env.length;
  const curve = new Float32Array(n);
  curve.fill(globalPeriod);

  const winFrames = Math.round(6.5 * rate);
  const hopFrames = Math.round(1.0 * rate);
  if (n < winFrames) {
    return curve;
  }

  const absMinLag = Math.max(2, Math.floor((60 / maxBpm) * rate));
  const absMaxLag = Math.ceil((60 / minBpm) * rate);
  const searchMinLag = Math.max(absMinLag, Math.floor(globalPeriod * 0.78));
  const searchMaxLag = Math.min(absMaxLag, Math.ceil(globalPeriod * 1.25));

  /** @type {Array<{ center: number, period: number }>} */
  const anchors = [];

  for (let start = 0; start + winFrames <= n; start += hopFrames) {
    const end = start + winFrames;
    const acMax = Math.min(winFrames - 1, searchMaxLag * 2 + 2);
    const ac = computeAutocorrelation(env, start, end, acMax);

    let bestLag = Math.round(globalPeriod);
    let bestScore = -1;
    let totalScore = 0;
    let count = 0;

    for (let lag = searchMinLag; lag <= searchMaxLag; lag++) {
      const ratio = Math.log(lag / globalPeriod);
      // Light tether prevents octave jumps while allowing +/-20% real tempo drift freely
      const tether = Math.exp(-0.5 * (ratio / 0.22) ** 2);
      let s = ac[lag];
      if (lag * 2 <= acMax) s += 0.45 * ac[lag * 2];
      const weighted = s * (0.65 + 0.35 * tether);
      totalScore += weighted;
      count++;
      if (weighted > bestScore) {
        bestScore = weighted;
        bestLag = lag;
      }
    }

    const avg = count > 0 ? totalScore / count : 0;
    let localPeriod = globalPeriod;
    if (avg > 1e-12 && bestScore > avg * 1.35) {
      let refined = bestLag;
      if (bestLag > searchMinLag && bestLag < searchMaxLag) {
        const scoreAt = (l) => {
          const r = Math.log(l / globalPeriod);
          const t = Math.exp(-0.5 * (r / 0.22) ** 2);
          let s = ac[l];
          if (l * 2 <= acMax) s += 0.45 * ac[l * 2];
          return s * (0.65 + 0.35 * t);
        };
        const y0 = scoreAt(bestLag - 1);
        const y1 = scoreAt(bestLag);
        const y2 = scoreAt(bestLag + 1);
        const denom = y0 - 2 * y1 + y2;
        if (Math.abs(denom) > 1e-12) {
          refined = bestLag + Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
        }
      }
      localPeriod = refined;
    }

    anchors.push({ center: start + Math.floor(winFrames / 2), period: localPeriod });
  }

  if (anchors.length === 0) return curve;

  // Light 3-point median filter on anchors to suppress single-window outliers
  const smoothed = anchors.map((a, idx) => {
    if (idx === 0 || idx === anchors.length - 1) return a.period;
    const trio = [anchors[idx - 1].period, a.period, anchors[idx + 1].period].sort((x, y) => x - y);
    return trio[1];
  });

  // Piecewise linear interpolation across all frames
  for (let i = 0; i < n; i++) {
    if (i <= anchors[0].center) {
      curve[i] = smoothed[0];
    } else if (i >= anchors[anchors.length - 1].center) {
      curve[i] = smoothed[anchors.length - 1];
    } else {
      let k = 0;
      while (k < anchors.length - 2 && anchors[k + 1].center < i) k++;
      const a0 = anchors[k];
      const a1 = anchors[k + 1];
      const t = (i - a0.center) / Math.max(1, a1.center - a0.center);
      curve[i] = smoothed[k] * (1 - t) + smoothed[k + 1] * t;
    }
  }

  return curve;
}

/**
 * Dynamic-programming adaptive beat tracker.
 * Finds optimal beat positions following natural human tempo drift and snaps each beat
 * to its nearest high-resolution onset transient peak.
 *
 * @param {Float32Array} onsetEnv - High-resolution onset envelope (typically 200 Hz)
 * @param {number} envRate
 * @param {{
 *   minBpm?: number,
 *   maxBpm?: number,
 *   baseBpm?: number,
 *   tightness?: number,
 *   durationSeconds?: number
 * }} [options]
 */
export function trackBeats(onsetEnv, envRate, options = {}) {
  const minBpm = Math.max(30, options.minBpm ?? DEFAULT_MIN_BPM);
  const maxBpm = Math.min(300, Math.max(minBpm + 5, options.maxBpm ?? DEFAULT_MAX_BPM));
  const durationSeconds = options.durationSeconds ?? onsetEnv.length / envRate;

  if (!onsetEnv || onsetEnv.length < 10) {
    return {
      beatsSec: [],
      baseBpm: 120,
      confidence: 0,
      beatStrengthRatio: 0,
    };
  }

  const baseEst =
    typeof options.baseBpm === "number" && options.baseBpm > 0
      ? { bpm: options.baseBpm, periodFrames: (60 / options.baseBpm) * envRate, confidence: 1 }
      : estimateBaseBpm(onsetEnv, envRate, { minBpm, maxBpm });

  // Run DP at ~100 Hz for fast tracking, then snap onto the 200 Hz envelope peaks
  const poolFactor = envRate > 150 ? 2 : 1;
  const env100 = maxPoolEnvelope(onsetEnv, poolFactor);
  const rate100 = envRate / poolFactor;
  const n = env100.length;

  // Locate active audio span so leading/trailing silence does not generate phantom beats
  let peakEnv = 0;
  for (let i = 0; i < n; i++) {
    if (env100[i] > peakEnv) peakEnv = env100[i];
  }
  if (peakEnv < 1e-4) {
    return {
      beatsSec: [],
      baseBpm: baseEst.bpm,
      confidence: 0,
      beatStrengthRatio: 0,
    };
  }

  const activeThreshold = peakEnv * 0.08;
  let firstActive = 0;
  while (firstActive < n && env100[firstActive] < activeThreshold) firstActive++;
  let lastActive = n - 1;
  while (lastActive > firstActive && env100[lastActive] < activeThreshold) lastActive--;

  const globalPeriod100 = (60 / baseEst.bpm) * rate100;
  const activeStart = Math.max(0, firstActive - 2);
  const activeEnd = Math.min(n - 1, lastActive + Math.round(0.25 * globalPeriod100));
  const activeLen = activeEnd - activeStart + 1;

  if (activeLen < Math.max(4, Math.floor(globalPeriod100))) {
    return {
      beatsSec: [],
      baseBpm: baseEst.bpm,
      confidence: 0,
      beatStrengthRatio: 0,
    };
  }

  const activeEnv = env100.subarray(activeStart, activeEnd + 1);
  const localPeriods = estimateLocalPeriods(activeEnv, rate100, globalPeriod100, minBpm, maxBpm);

  // Lightly smooth local onset score [0.25, 1.0, 0.25] for DP scoring
  const localScore = new Float32Array(activeLen);
  for (let i = 0; i < activeLen; i++) {
    const prev = i > 0 ? activeEnv[i - 1] : 0;
    const curr = activeEnv[i];
    const next = i + 1 < activeLen ? activeEnv[i + 1] : 0;
    localScore[i] = curr + 0.25 * (prev + next);
  }

  const tightness = options.tightness ?? 65;
  const cumScore = new Float64Array(activeLen);
  const backPtr = new Int32Array(activeLen);
  backPtr.fill(-1);

  for (let t = 0; t < activeLen; t++) {
    const T = localPeriods[t];
    const minDt = Math.max(2, Math.round(T * 0.58));
    const maxDt = Math.round(T * 1.48);
    const pStart = Math.max(0, t - maxDt);
    const pEnd = t - minDt;

    let bestVal = -Infinity;
    let bestPrev = -1;

    if (pEnd >= pStart) {
      for (let p = pStart; p <= pEnd; p++) {
        const dt = t - p;
        const ratio = Math.log(dt / T);
        const candidate = cumScore[p] - tightness * ratio * ratio;
        if (candidate > bestVal) {
          bestVal = candidate;
          bestPrev = p;
        }
      }
    }

    // Allow starting a fresh beat chain near the beginning of active audio
    const canStartFresh = t < Math.round(localPeriods[0] * 1.45);
    if (bestPrev < 0 || (canStartFresh && localScore[t] > bestVal + localScore[t] && bestVal < 0)) {
      cumScore[t] = localScore[t];
      backPtr[t] = -1;
    } else {
      cumScore[t] = bestVal + localScore[t];
      backPtr[t] = bestPrev;
    }
  }

  // Pick optimal ending beat near the end of active audio
  const endWindow = Math.min(activeLen, Math.max(2, Math.round(localPeriods[activeLen - 1] * 1.5)));
  let bestEndIdx = activeLen - 1;
  let bestEndScore = -Infinity;
  for (let i = activeLen - endWindow; i < activeLen; i++) {
    if (cumScore[i] > bestEndScore) {
      bestEndScore = cumScore[i];
      bestEndIdx = i;
    }
  }

  const rawFrames100 = [];
  let cur = bestEndIdx;
  while (cur >= 0) {
    rawFrames100.push(activeStart + cur);
    cur = backPtr[cur];
  }
  rawFrames100.reverse();

  // Snap each tracked beat to the sharpest onset transient peak in the high-res 200 Hz envelope
  const snapRadiusHi = Math.max(2, Math.round(0.025 * envRate)); // +/- 25 ms
  const minBeatGapSec = (60 / maxBpm) * 0.55;
  const beatsSec = [];
  let strongBeatHits = 0;

  for (let i = 0; i < rawFrames100.length; i++) {
    const centerHi = Math.round(rawFrames100[i] * poolFactor);
    const lo = Math.max(0, centerHi - snapRadiusHi);
    const hi = Math.min(onsetEnv.length - 1, centerHi + snapRadiusHi);

    let peakIdx = centerHi;
    let peakVal = -1;
    for (let k = lo; k <= hi; k++) {
      // Slight preference for staying close to the DP center when peaks tie
      const distPenalty = 1 - 0.08 * (Math.abs(k - centerHi) / (snapRadiusHi + 1));
      const weighted = onsetEnv[k] * distPenalty;
      if (weighted > peakVal) {
        peakVal = weighted;
        peakIdx = k;
      }
    }

    let refinedIdx = peakIdx;
    if (onsetEnv[peakIdx] > 0.2) {
      strongBeatHits++;
      if (peakIdx > 0 && peakIdx < onsetEnv.length - 1) {
        const y0 = onsetEnv[peakIdx - 1];
        const y1 = onsetEnv[peakIdx];
        const y2 = onsetEnv[peakIdx + 1];
        const denom = y0 - 2 * y1 + y2;
        if (Math.abs(denom) > 1e-12 && y1 >= y0 && y1 >= y2) {
          const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
          refinedIdx = peakIdx + delta;
        }
      }
    } else {
      refinedIdx = centerHi;
    }

    const tSec = Math.max(0, Math.min(durationSeconds, refinedIdx / envRate));
    if (beatsSec.length === 0 || tSec - beatsSec[beatsSec.length - 1] >= minBeatGapSec) {
      beatsSec.push(Math.round(tSec * 10000) / 10000);
    }
  }

  const beatStrengthRatio =
    beatsSec.length > 0 ? Math.round((strongBeatHits / beatsSec.length) * 1000) / 1000 : 0;

  return {
    beatsSec,
    baseBpm: baseEst.bpm,
    confidence: baseEst.confidence,
    beatStrengthRatio,
  };
}

/**
 * Compute median of a non-empty numeric array.
 * @param {number[]} values
 */
function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function roundTo(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Build a complete TempoMap structure (beats, bars, instantaneous BPM curve, summary statistics,
 * and honest diagnostic warnings) from any sorted beat timestamp list (auto-detected, tapped, or edited).
 *
 * @param {number[]} rawBeatsSec
 * @param {{
 *   beatsPerBar?: number,
 *   beatUnit?: number,
 *   downbeatIndex?: number,
 *   durationSeconds?: number,
 *   source?: 'auto' | 'tap' | 'edited',
 *   confidence?: number,
 *   beatStrengthRatio?: number,
 *   baseBpm?: number
 * }} [options]
 */
export function buildTempoMap(rawBeatsSec, options = {}) {
  const beatsPerBar = Math.max(1, Math.min(16, Math.floor(options.beatsPerBar ?? 4)));
  const beatUnit = [2, 4, 8, 16].includes(options.beatUnit) ? options.beatUnit : 4;
  const source = options.source ?? "auto";

  // Clean, sort, deduplicate beat timestamps
  const cleanBeats = (rawBeatsSec || [])
    .filter((t) => typeof t === "number" && Number.isFinite(t) && t >= 0)
    .sort((a, b) => a - b);

  /** @type {number[]} */
  const beatsSec = [];
  for (const t of cleanBeats) {
    if (beatsSec.length === 0 || t - beatsSec[beatsSec.length - 1] >= 0.08) {
      beatsSec.push(roundTo(t, 4));
    }
  }

  const downbeatIndex =
    beatsSec.length > 0
      ? Math.max(0, Math.min(beatsSec.length - 1, Math.floor(options.downbeatIndex ?? 0)))
      : 0;

  const durationSeconds =
    typeof options.durationSeconds === "number" && Number.isFinite(options.durationSeconds)
      ? options.durationSeconds
      : beatsSec.length > 0
      ? beatsSec[beatsSec.length - 1]
      : 0;

  /** @type {Array<{ index: number, bar: number, beatInBar: number, isDownbeat: boolean, timeSec: number, intervalSec: number, bpm: number }>} */
  const beats = [];
  const intervalBpms = [];

  for (let i = 0; i < beatsSec.length; i++) {
    const rel = i - downbeatIndex;
    const bar = Math.floor(rel / beatsPerBar) + 1;
    const beatInBar = (((rel % beatsPerBar) + beatsPerBar) % beatsPerBar) + 1;
    const isDownbeat = beatInBar === 1;

    let intervalSec = 0.5;
    if (i < beatsSec.length - 1) {
      intervalSec = beatsSec[i + 1] - beatsSec[i];
    } else if (beats.length > 0) {
      intervalSec = beats[beats.length - 1].intervalSec;
    }

    const bpm = intervalSec > 0 ? 60 / intervalSec : 120;
    if (i < beatsSec.length - 1) {
      intervalBpms.push(bpm);
    }

    beats.push({
      index: i,
      bar,
      beatInBar,
      isDownbeat,
      timeSec: beatsSec[i],
      intervalSec: roundTo(intervalSec, 4),
      bpm: roundTo(bpm, 2),
    });
  }

  // Group into bars starting at each downbeat (bar >= 1)
  /** @type {Array<{ bar: number, startBeatIndex: number, startTimeSec: number, endTimeSec: number, durationSec: number, beatCount: number, bpm: number }>} */
  const bars = [];
  const barBpms = [];

  for (let i = downbeatIndex; i < beats.length; i += beatsPerBar) {
    const endBeatIdx = Math.min(beats.length - 1, i + beatsPerBar);
    const beatCount = endBeatIdx - i;
    if (beatCount <= 0) {
      // Single trailing downbeat at very end of track: carry previous bar's tempo
      if (bars.length > 0) {
        const prev = bars[bars.length - 1];
        const estDur = (60 / prev.bpm) * beatsPerBar;
        bars.push({
          bar: beats[i].bar,
          startBeatIndex: i,
          startTimeSec: beats[i].timeSec,
          endTimeSec: roundTo(beats[i].timeSec + estDur, 4),
          durationSec: roundTo(estDur, 4),
          beatCount: 0,
          bpm: prev.bpm,
        });
      }
      continue;
    }

    const startTimeSec = beats[i].timeSec;
    const endTimeSec = beats[endBeatIdx].timeSec;
    const barDur = endTimeSec - startTimeSec;
    const barBpm = barDur > 0 ? (60 * beatCount) / barDur : 120;

    if (beatCount === beatsPerBar) {
      barBpms.push(barBpm);
    }

    bars.push({
      bar: beats[i].bar,
      startBeatIndex: i,
      startTimeSec,
      endTimeSec,
      durationSec: roundTo(barDur, 4),
      beatCount,
      bpm: roundTo(barBpm, 2),
    });
  }

  // Compute summary stats
  const bpmPool = intervalBpms.length > 0 ? intervalBpms : beats.map((b) => b.bpm);
  const meanBpm =
    bpmPool.length > 0 ? bpmPool.reduce((acc, v) => acc + v, 0) / bpmPool.length : 0;
  const medianBpm = median(bpmPool);
  const minBpm = bpmPool.length > 0 ? Math.min(...bpmPool) : 0;
  const maxBpm = bpmPool.length > 0 ? Math.max(...bpmPool) : 0;
  const variance =
    bpmPool.length > 0
      ? bpmPool.reduce((acc, v) => acc + (v - meanBpm) ** 2, 0) / bpmPool.length
      : 0;
  const stdDevBpm = Math.sqrt(variance);
  const driftRangeBpm = maxBpm - minBpm;

  const barPool = barBpms.length > 0 ? barBpms : bars.map((b) => b.bpm);
  const barMeanBpm =
    barPool.length > 0 ? barPool.reduce((acc, v) => acc + v, 0) / barPool.length : meanBpm;
  const barMinBpm = barPool.length > 0 ? Math.min(...barPool) : minBpm;
  const barMaxBpm = barPool.length > 0 ? Math.max(...barPool) : maxBpm;
  const barDriftRangeBpm = barMaxBpm - barMinBpm;

  const warnings = [];
  if (beats.length < 4) {
    warnings.push(
      "Fewer than 4 beats detected. Use Tap-Along mode or drop a track with clearer rhythmic transients."
    );
  }
  if (
    source === "auto" &&
    typeof options.confidence === "number" &&
    options.confidence < 0.25 &&
    beats.length >= 4
  ) {
    warnings.push(
      "Low rhythmic periodicity detected. Automatic tracking works cleanest on drum stems or full mixes with clear percussion; for quiet acoustic or rubato takes, try Tap-Along mode."
    );
  }
  if (
    source === "auto" &&
    typeof options.beatStrengthRatio === "number" &&
    options.beatStrengthRatio < 0.55 &&
    beats.length >= 4
  ) {
    warnings.push(
      "Many beat positions landed on soft or diffuse transients. Audition with the click overlay and nudge any stray beats or switch to Tap-Along mode."
    );
  }
  if (stdDevBpm > 12 && beats.length >= 8) {
    warnings.push(
      "Large beat-to-beat tempo swings detected (std dev > 12 BPM). Check for double-time/half-time jumps or rubato passages before exporting."
    );
  }

  return {
    source,
    timeSignature: {
      numerator: beatsPerBar,
      denominator: beatUnit,
    },
    downbeatIndex,
    beats,
    bars,
    stats: {
      beatCount: beats.length,
      barCount: bars.length,
      baseBpm: roundTo(options.baseBpm ?? meanBpm, 2),
      meanBpm: roundTo(meanBpm, 2),
      medianBpm: roundTo(medianBpm, 2),
      minBpm: roundTo(minBpm, 2),
      maxBpm: roundTo(maxBpm, 2),
      stdDevBpm: roundTo(stdDevBpm, 2),
      driftRangeBpm: roundTo(driftRangeBpm, 2),
      barMeanBpm: roundTo(barMeanBpm, 2),
      barMinBpm: roundTo(barMinBpm, 2),
      barMaxBpm: roundTo(barMaxBpm, 2),
      barDriftRangeBpm: roundTo(barDriftRangeBpm, 2),
      firstBeatSec: beats.length > 0 ? beats[0].timeSec : 0,
      lastBeatSec: beats.length > 0 ? beats[beats.length - 1].timeSec : 0,
      durationSeconds: roundTo(durationSeconds, 4),
      confidence: options.confidence ?? (source === "tap" ? 1 : 0),
      beatStrengthRatio: options.beatStrengthRatio ?? (source === "tap" ? 1 : 0),
    },
    warnings,
  };
}

/**
 * Convenience wrapper for converting manual user tap timestamps into a full TempoMap.
 * @param {number[]} tapTimestampsSec
 * @param {{ beatsPerBar?: number, beatUnit?: number, downbeatIndex?: number, durationSeconds?: number }} [options]
 */
export function buildTempoMapFromTaps(tapTimestampsSec, options = {}) {
  return buildTempoMap(tapTimestampsSec, {
    ...options,
    source: "tap",
    confidence: 1,
    beatStrengthRatio: 1,
  });
}

/**
 * Build a downsampled min/max waveform peak array for lightweight SVG plotting.
 * @param {ArrayLike<number>} samples
 * @param {number} [bins=600]
 * @returns {Array<{ min: number, max: number }>}
 */
export function computeWaveformPeaks(samples, bins = 600) {
  if (!samples || samples.length === 0) return [];
  const count = Math.max(16, Math.min(bins, samples.length));
  const step = samples.length / count;
  const peaks = new Array(count);

  for (let b = 0; b < count; b++) {
    const start = Math.floor(b * step);
    const end = Math.min(samples.length, Math.max(start + 1, Math.floor((b + 1) * step)));
    let min = 0;
    let max = 0;
    for (let i = start; i < end; i++) {
      const v = samples[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    peaks[b] = { min, max };
  }
  return peaks;
}

/**
 * End-to-end analysis from mono PCM samples to full TempoMap (with optional waveform peaks).
 * @param {ArrayLike<number>} samples
 * @param {number} sampleRate
 * @param {{
 *   minBpm?: number,
 *   maxBpm?: number,
 *   beatsPerBar?: number,
 *   beatUnit?: number,
 *   downbeatIndex?: number,
 *   tightness?: number,
 *   waveformBins?: number
 * }} [options]
 */
export function analyzeTempoFromPcm(samples, sampleRate, options = {}) {
  const durationSeconds = samples.length / sampleRate;
  const onset = computeOnsetEnvelope(samples, sampleRate);
  const tracked = trackBeats(onset.envelope, onset.envRate, {
    minBpm: options.minBpm ?? DEFAULT_MIN_BPM,
    maxBpm: options.maxBpm ?? DEFAULT_MAX_BPM,
    tightness: options.tightness,
    durationSeconds,
  });

  const tempoMap = buildTempoMap(tracked.beatsSec, {
    beatsPerBar: options.beatsPerBar ?? 4,
    beatUnit: options.beatUnit ?? 4,
    downbeatIndex: options.downbeatIndex ?? 0,
    durationSeconds,
    source: "auto",
    confidence: tracked.confidence,
    beatStrengthRatio: tracked.beatStrengthRatio,
    baseBpm: tracked.baseBpm,
  });

  const waveformBins = options.waveformBins ?? 0;
  if (waveformBins > 0) {
    return {
      ...tempoMap,
      waveformPeaks: computeWaveformPeaks(samples, waveformBins),
    };
  }

  return tempoMap;
}

/**
 * Deterministic PRNG (Mulberry32) so built-in synthetic drum demos and test fixtures are reproducible.
 * @param {number} seed
 */
function createRng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Synthesize a single drum kit hit directly into an output Float32Array at startSample.
 */
function mixKick(out, startSample, sr, amp = 0.85) {
  const len = Math.min(out.length - startSample, Math.floor(sr * 0.24));
  let phase = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const freq = 48 + 115 * Math.exp(-t * 42);
    phase += (2 * Math.PI * freq) / sr;
    const env = Math.exp(-t * 15) * Math.min(1, i / (sr * 0.002));
    const click = Math.exp(-t * 320) * Math.sin(2 * Math.PI * 1800 * t) * 0.22;
    out[startSample + i] += amp * (Math.sin(phase) * env + click);
  }
}

function mixSnare(out, startSample, sr, rng, amp = 0.72) {
  const len = Math.min(out.length - startSample, Math.floor(sr * 0.2));
  let lp = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const attack = Math.min(1, i / (sr * 0.0012));
    const bodyEnv = Math.exp(-t * 28) * attack;
    const body = Math.sin(2 * Math.PI * (185 + 35 * Math.exp(-t * 50)) * t) * bodyEnv * 0.52;
    const noiseRaw = rng() * 2 - 1;
    // Simple high-shelf / mid-band focus for snare wires
    lp = lp * 0.55 + noiseRaw * 0.45;
    const wire = (noiseRaw - lp * 0.4) * Math.exp(-t * 22) * attack * 0.65;
    out[startSample + i] += amp * (body + wire);
  }
}

function mixHiHat(out, startSample, sr, rng, amp = 0.16) {
  const len = Math.min(out.length - startSample, Math.floor(sr * 0.055));
  let prev = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const noise = rng() * 2 - 1;
    const hp = noise - prev;
    prev = noise;
    const env = Math.exp(-t * 95) * Math.min(1, i / (sr * 0.0008));
    out[startSample + i] += amp * hp * env * 0.5;
  }
}

/**
 * Render a realistic drum pattern from an explicit array of beat timestamps (4/4 groove).
 * @param {number[]} beatTimesSec
 * @param {number} sampleRate
 * @param {number} [tailSec=0.6]
 * @param {number} [seed=42]
 */
export function synthesizeDrumTrackFromBeats(beatTimesSec, sampleRate = 44100, tailSec = 0.6, seed = 42) {
  if (!beatTimesSec || beatTimesSec.length === 0) {
    return new Float32Array(0);
  }
  const rng = createRng(seed);
  const totalSec = beatTimesSec[beatTimesSec.length - 1] + tailSec;
  const out = new Float32Array(Math.ceil(totalSec * sampleRate));

  for (let i = 0; i < beatTimesSec.length; i++) {
    const t = beatTimesSec[i];
    const s = Math.round(t * sampleRate);
    if (s < 0 || s >= out.length) continue;

    const beatInBar = i % 4;
    if (beatInBar === 0) {
      mixKick(out, s, sampleRate, 0.88);
      mixHiHat(out, s, sampleRate, rng, 0.16);
    } else if (beatInBar === 1) {
      mixSnare(out, s, sampleRate, rng, 0.78);
      mixHiHat(out, s, sampleRate, rng, 0.14);
    } else if (beatInBar === 2) {
      mixKick(out, s, sampleRate, 0.82);
      mixHiHat(out, s, sampleRate, rng, 0.15);
    } else {
      mixSnare(out, s, sampleRate, rng, 0.74);
      mixHiHat(out, s, sampleRate, rng, 0.14);
    }

    // Subtle offbeat eighth-note hi-hat
    if (i + 1 < beatTimesSec.length) {
      const midSample = Math.round(((t + beatTimesSec[i + 1]) * 0.5) * sampleRate);
      if (midSample < out.length) {
        mixHiHat(out, midSample, sampleRate, rng, 0.11);
      }
    }
  }

  // Soft-clip normalize to ~ -1 dBFS
  let peak = 0;
  for (let i = 0; i < out.length; i++) {
    const a = Math.abs(out[i]);
    if (a > peak) peak = a;
  }
  if (peak > 0.89) {
    const g = 0.89 / peak;
    for (let i = 0; i < out.length; i++) out[i] *= g;
  }

  return out;
}

/**
 * Generate a steady synthetic drum track fixture at an exact BPM (used for accuracy tests).
 * @param {{ bpm?: number, bars?: number, sampleRate?: number, leadInSec?: number }} [options]
 */
export function generateSteadyDrumFixture(options = {}) {
  const bpm = options.bpm ?? 120;
  const bars = options.bars ?? 8;
  const sampleRate = options.sampleRate ?? 44100;
  const leadInSec = options.leadInSec ?? 0.25;

  const beatCount = bars * 4;
  const interval = 60 / bpm;
  const groundTruthBeats = [];
  for (let i = 0; i < beatCount; i++) {
    groundTruthBeats.push(roundTo(leadInSec + i * interval, 4));
  }

  const samples = synthesizeDrumTrackFromBeats(groundTruthBeats, sampleRate, 0.6, 101);
  return {
    samples,
    sampleRate,
    durationSeconds: samples.length / sampleRate,
    bpm,
    bars,
    groundTruthBeats,
  };
}

/**
 * Generate the built-in drifting live drum demo (~32 s, 16 bars in 4/4):
 * - Bars 1-5 (Verse):  ~116 BPM
 * - Bars 6-11 (Chorus): ~122 BPM
 * - Bars 12-16 (Bridge): ~118 BPM
 * Includes subtle natural human micro-drift around each section tempo.
 *
 * @param {{ sampleRate?: number, leadInSec?: number }} [options]
 */
export function generateDriftingDrumDemo(options = {}) {
  const sampleRate = options.sampleRate ?? 44100;
  const leadInSec = options.leadInSec ?? 0.2;

  // Per-bar target tempos across 16 bars (64 beats)
  const barTempos = [
    // Verse (Bars 1-5): ~116 BPM
    115.8, 116.0, 116.3, 116.0, 116.6,
    // Chorus (Bars 6-11): lifts to ~122 BPM
    120.5, 122.0, 122.4, 122.1, 121.8, 121.2,
    // Bridge / Outro (Bars 12-16): settles to ~118 BPM
    118.6, 118.0, 117.8, 118.1, 117.7,
  ];

  const rng = createRng(2026);
  const groundTruthBeats = [];
  const groundTruthBars = [];
  let t = leadInSec;

  for (let barIdx = 0; barIdx < barTempos.length; barIdx++) {
    const barBpm = barTempos[barIdx];
    const barStart = t;
    for (let b = 0; b < 4; b++) {
      groundTruthBeats.push(roundTo(t, 4));
      // Subtle +/-0.35 BPM organic beat variation
      const jitterBpm = (rng() - 0.5) * 0.7;
      const beatBpm = barBpm + jitterBpm;
      t += 60 / beatBpm;
    }
    groundTruthBars.push({
      bar: barIdx + 1,
      startTimeSec: roundTo(barStart, 4),
      endTimeSec: roundTo(t, 4),
      bpm: roundTo((60 * 4) / (t - barStart), 2),
    });
  }
  // Final closing downbeat on Bar 17 Beat 1
  groundTruthBeats.push(roundTo(t, 4));

  const samples = synthesizeDrumTrackFromBeats(groundTruthBeats, sampleRate, 0.6, 2026);

  return {
    name: "drifting-live-drum-demo.wav",
    samples,
    sampleRate,
    durationSeconds: samples.length / sampleRate,
    groundTruthBeats,
    groundTruthBars,
    sections: [
      { label: "Verse", startBar: 1, endBar: 5, targetBpm: 116 },
      { label: "Chorus", startBar: 6, endBar: 11, targetBpm: 122 },
      { label: "Bridge", startBar: 12, endBar: 16, targetBpm: 118 },
    ],
  };
}
