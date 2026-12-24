import {
  readWavFileWindow,
  computeWaveformPeaks,
  analyzeTempoFromPcm,
  buildTempoMap,
  buildTempoMapFromTaps,
  generateDriftingDrumDemo,
  encodeTempoMapMidi,
  exportTempoMapCsv,
  exportReaperMarkersCsv,
  exportTempoMapJson,
  formatTempoReportText,
} from "./core/index.js";

const SVG_NS = "http://www.w3.org/2000/svg";

const PLOT = {
  width: 780,
  padL: 52,
  padR: 18,
  waveH: 185,
  waveTop: 22,
  waveBottom: 158,
  bpmH: 215,
  bpmTop: 20,
  bpmBottom: 184,
};

const state = {
  mode: "auto", // 'auto' | 'tap'
  track: null, // { name, baseName, samples, sampleRate, bitDepth, channels, audioFormat, durationSeconds, peaks, isDemo }
  autoBeatsSec: [],
  beatsSec: [],
  downbeatIndex: 0,
  sourceTag: "auto", // 'auto' | 'tap' | 'edited'
  autoMeta: { confidence: 0, beatStrengthRatio: 0, baseBpm: 0 },
  tempoMap: null,
  selectedBeatIdx: -1,
  midiResolution: "beat",
  clickEnabled: true,
  isPlaying: false,
  playOffsetSec: 0,
  playStartCtxTime: 0,
  audioCtx: null,
  audioBuffer: null,
  sourceNode: null,
  rafId: null,
  clickTimerId: null,
  lastScheduledBeatIdx: -1,
  draggingBeatIdx: -1,
  didDragMove: false,
};

const el = {};

function qs(id) {
  return document.getElementById(id);
}

function fmtSec(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const mins = Math.floor(s / 60);
  const rem = s - mins * 60;
  return `${mins}:${rem.toFixed(2).padStart(5, "0")}`;
}

function fmtAxisSec(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const mins = Math.floor(s / 60);
  const rem = Math.round(s - mins * 60);
  return `${mins}:${String(rem).padStart(2, "0")}`;
}

function sanitizeBaseName(filename) {
  const clean = String(filename || "tempo-map")
    .replace(/\.[^.]+$/, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return clean || "tempo-map";
}

function getMeter() {
  const val = el.timeSigSelect.value || "4/4";
  const [numStr, denStr] = val.split("/");
  return {
    beatsPerBar: Math.max(1, parseInt(numStr, 10) || 4),
    beatUnit: parseInt(denStr, 10) || 4,
  };
}

function getBpmBounds() {
  let minBpm = parseInt(el.minBpmInput.value, 10);
  let maxBpm = parseInt(el.maxBpmInput.value, 10);
  if (!Number.isFinite(minBpm)) minBpm = 60;
  if (!Number.isFinite(maxBpm)) maxBpm = 190;
  minBpm = Math.max(30, Math.min(240, minBpm));
  maxBpm = Math.max(minBpm + 10, Math.min(300, maxBpm));
  el.minBpmInput.value = String(minBpm);
  el.maxBpmInput.value = String(maxBpm);
  return { minBpm, maxBpm };
}

function showError(msg) {
  el.wavErrorText.textContent = msg;
  el.wavError.hidden = false;
}

function hideError() {
  el.wavError.hidden = true;
  el.wavErrorText.textContent = "";
}

function ensureAudioContext() {
  if (!state.audioCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error("Web Audio API is unavailable in this browser.");
    }
    state.audioCtx = new AudioCtx();
  }
  if (state.audioCtx.state === "suspended") {
    state.audioCtx.resume().catch(() => {});
  }
  return state.audioCtx;
}

function buildAudioBuffer(samples, sampleRate) {
  const ctx = ensureAudioContext();
  const buffer = ctx.createBuffer(1, samples.length, sampleRate);
  buffer.copyToChannel(samples, 0);
  return buffer;
}

function getCurrentPlayTime() {
  if (!state.track) return 0;
  if (!state.isPlaying || !state.audioCtx) {
    return Math.max(0, Math.min(state.track.durationSeconds, state.playOffsetSec));
  }
  const elapsed = state.audioCtx.currentTime - state.playStartCtxTime;
  return Math.max(0, Math.min(state.track.durationSeconds, state.playOffsetSec + elapsed));
}

function scheduleClickSound(ctx, whenSec, isDownbeat) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "triangle";
  osc.frequency.setValueAtTime(isDownbeat ? 1560 : 1040, whenSec);
  osc.frequency.exponentialRampToValueAtTime(isDownbeat ? 720 : 520, whenSec + 0.024);

  gain.gain.setValueAtTime(0.0001, whenSec);
  gain.gain.linearRampToValueAtTime(isDownbeat ? 0.32 : 0.2, whenSec + 0.0015);
  gain.gain.exponentialRampToValueAtTime(0.0001, whenSec + 0.032);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(whenSec);
  osc.stop(whenSec + 0.036);
}

function runClickScheduler() {
  if (!state.isPlaying || !state.clickEnabled || !state.audioCtx || !state.tempoMap) return;
  const beats = state.tempoMap.beats;
  if (!beats || beats.length === 0) return;

  const ctx = state.audioCtx;
  const lookAheadSec = 0.14;
  const nowTrackTime = getCurrentPlayTime();
  const horizonTrackTime = nowTrackTime + lookAheadSec;

  // Find next beat after lastScheduledBeatIdx
  let idx = Math.max(0, state.lastScheduledBeatIdx + 1);
  while (idx < beats.length && beats[idx].timeSec < nowTrackTime - 0.01) {
    idx++;
  }
  while (idx < beats.length && beats[idx].timeSec <= horizonTrackTime) {
    const beat = beats[idx];
    const delayFromStart = beat.timeSec - state.playOffsetSec;
    const targetCtxTime = state.playStartCtxTime + delayFromStart;
    if (targetCtxTime >= ctx.currentTime - 0.005) {
      scheduleClickSound(ctx, Math.max(ctx.currentTime + 0.002, targetCtxTime), beat.isDownbeat);
    }
    state.lastScheduledBeatIdx = idx;
    idx++;
  }
}

function stopPlayback(resetToZero = false) {
  if (state.isPlaying && state.track) {
    state.playOffsetSec = resetToZero ? 0 : getCurrentPlayTime();
  } else if (resetToZero) {
    state.playOffsetSec = 0;
  }

  if (state.sourceNode) {
    try {
      state.sourceNode.onended = null;
      state.sourceNode.stop();
      state.sourceNode.disconnect();
    } catch {
      // ignore already stopped
    }
    state.sourceNode = null;
  }
  if (state.clickTimerId !== null) {
    clearInterval(state.clickTimerId);
    state.clickTimerId = null;
  }
  if (state.rafId !== null) {
    cancelAnimationFrame(state.rafId);
    state.rafId = null;
  }
  state.isPlaying = false;
  state.lastScheduledBeatIdx = -1;
  updateTransportUi();
  updatePlayheadLines(state.playOffsetSec);
}

function startPlayback(fromSec = state.playOffsetSec) {
  if (!state.track) return;
  stopPlayback(false);

  const ctx = ensureAudioContext();
  if (!state.audioBuffer) {
    state.audioBuffer = buildAudioBuffer(state.track.samples, state.track.sampleRate);
  }

  const clampedStart =
    fromSec >= state.track.durationSeconds - 0.05 ? 0 : Math.max(0, fromSec);

  const src = ctx.createBufferSource();
  src.buffer = state.audioBuffer;
  src.connect(ctx.destination);

  state.sourceNode = src;
  state.playOffsetSec = clampedStart;
  state.playStartCtxTime = ctx.currentTime + 0.015;
  state.isPlaying = true;
  state.lastScheduledBeatIdx = -1;

  // Advance lastScheduledBeatIdx past already-elapsed beats
  if (state.tempoMap && state.tempoMap.beats.length > 0) {
    for (let i = 0; i < state.tempoMap.beats.length; i++) {
      if (state.tempoMap.beats[i].timeSec < clampedStart - 0.005) {
        state.lastScheduledBeatIdx = i;
      } else {
        break;
      }
    }
  }

  src.onended = () => {
    if (state.sourceNode === src && state.isPlaying) {
      stopPlayback(true);
    }
  };

  src.start(state.playStartCtxTime, clampedStart);

  runClickScheduler();
  state.clickTimerId = setInterval(runClickScheduler, 25);

  const tickRaf = () => {
    if (!state.isPlaying) return;
    const now = getCurrentPlayTime();
    updatePlayheadLines(now);
    el.transportTime.textContent = `${fmtSec(now)} / ${fmtSec(state.track.durationSeconds)}`;
    state.rafId = requestAnimationFrame(tickRaf);
  };
  state.rafId = requestAnimationFrame(tickRaf);
  updateTransportUi();
}

function seekPlayback(targetSec) {
  if (!state.track) return;
  const clamped = Math.max(0, Math.min(state.track.durationSeconds, targetSec));
  if (state.isPlaying) {
    startPlayback(clamped);
  } else {
    state.playOffsetSec = clamped;
    updatePlayheadLines(clamped);
    updateTransportUi();
  }
}

function updateTransportUi() {
  if (!state.track) {
    el.playBtn.textContent = "Play";
    el.playBtn.classList.remove("btn-playing");
    el.transportTime.textContent = "0:00.00 / 0:00.00";
    return;
  }
  el.playBtn.textContent = state.isPlaying ? "Pause" : "Play";
  el.playBtn.classList.toggle("btn-playing", state.isPlaying);
  const cur = getCurrentPlayTime();
  el.transportTime.textContent = `${fmtSec(cur)} / ${fmtSec(state.track.durationSeconds)}`;
  el.clickToggleBtn.setAttribute("aria-pressed", String(state.clickEnabled));
  el.clickToggleBtn.textContent = state.clickEnabled ? "Click Overlay: ON" : "Click Overlay: OFF";
}

function timeToX(sec) {
  const dur = state.track ? Math.max(0.01, state.track.durationSeconds) : 1;
  const plotW = PLOT.width - PLOT.padL - PLOT.padR;
  return PLOT.padL + (Math.max(0, Math.min(dur, sec)) / dur) * plotW;
}

function xToTime(x) {
  const dur = state.track ? Math.max(0.01, state.track.durationSeconds) : 1;
  const plotW = PLOT.width - PLOT.padL - PLOT.padR;
  const ratio = Math.max(0, Math.min(1, (x - PLOT.padL) / plotW));
  return ratio * dur;
}

function updatePlayheadLines(sec) {
  const x = timeToX(sec);
  const waveLine = el.waveformSvg.querySelector("#wave-playhead");
  if (waveLine) {
    waveLine.setAttribute("x1", x.toFixed(1));
    waveLine.setAttribute("x2", x.toFixed(1));
  }
  const bpmLine = el.bpmChartSvg.querySelector("#bpm-playhead");
  if (bpmLine) {
    bpmLine.setAttribute("x1", x.toFixed(1));
    bpmLine.setAttribute("x2", x.toFixed(1));
  }
}

function svgEl(tag, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  if (text !== null) node.textContent = text;
  return node;
}

function rebuildTempoMapFromState() {
  if (!state.track) return;
  const { beatsPerBar, beatUnit } = getMeter();

  const sorted = [...state.beatsSec]
    .filter((t) => Number.isFinite(t) && t >= 0 && t <= state.track.durationSeconds)
    .sort((a, b) => a - b);

  // Deduplicate closely spaced markers (< 0.08 s)
  const deduped = [];
  for (const t of sorted) {
    if (deduped.length === 0 || t - deduped[deduped.length - 1] >= 0.08) {
      deduped.push(Math.round(t * 10000) / 10000);
    }
  }
  state.beatsSec = deduped;

  if (state.downbeatIndex >= state.beatsSec.length) {
    state.downbeatIndex = 0;
  }
  if (state.selectedBeatIdx >= state.beatsSec.length) {
    state.selectedBeatIdx = state.beatsSec.length - 1;
  }

  if (state.sourceTag === "tap") {
    state.tempoMap = buildTempoMapFromTaps(state.beatsSec, {
      beatsPerBar,
      beatUnit,
      downbeatIndex: state.downbeatIndex,
      durationSeconds: state.track.durationSeconds,
    });
  } else {
    state.tempoMap = buildTempoMap(state.beatsSec, {
      beatsPerBar,
      beatUnit,
      downbeatIndex: state.downbeatIndex,
      durationSeconds: state.track.durationSeconds,
      source: state.sourceTag,
      confidence: state.sourceTag === "edited" ? 1 : state.autoMeta.confidence,
      beatStrengthRatio: state.sourceTag === "edited" ? 1 : state.autoMeta.beatStrengthRatio,
      baseBpm: state.sourceTag === "edited" ? undefined : state.autoMeta.baseBpm,
    });
  }

  renderAll();
}

function runAutoAnalysis() {
  if (!state.track) return;
  const { minBpm, maxBpm } = getBpmBounds();
  const { beatsPerBar, beatUnit } = getMeter();

  const result = analyzeTempoFromPcm(state.track.samples, state.track.sampleRate, {
    minBpm,
    maxBpm,
    beatsPerBar,
    beatUnit,
  });

  state.autoBeatsSec = result.beats.map((b) => b.timeSec);
  state.beatsSec = [...state.autoBeatsSec];
  state.downbeatIndex = 0;
  state.selectedBeatIdx = state.beatsSec.length > 0 ? 0 : -1;
  state.sourceTag = "auto";
  state.autoMeta = {
    confidence: result.stats.confidence,
    beatStrengthRatio: result.stats.beatStrengthRatio,
    baseBpm: result.stats.baseBpm,
  };
  state.tempoMap = result;
  renderAll();
}

function renderReadout() {
  const map = state.tempoMap;
  const track = state.track;
  if (!map || !track) return;

  const s = map.stats;
  const ts = map.timeSignature;
  const hasBeats = map.beats.length >= 2;

  // Badge
  if (state.sourceTag === "tap") {
    el.resStatusBadge.textContent = `TAP-ALONG (${s.beatCount} TAPS)`;
    el.resStatusBadge.className = "badge badge-info";
  } else if (state.sourceTag === "edited") {
    el.resStatusBadge.textContent = "EDITED MAP";
    el.resStatusBadge.className = "badge badge-pass";
  } else if (!hasBeats || s.confidence < 0.25) {
    el.resStatusBadge.textContent = "LOW CONFIDENCE";
    el.resStatusBadge.className = "badge badge-warn";
  } else {
    el.resStatusBadge.textContent = `CONFIDENCE: ${Math.round(s.confidence * 100)}%`;
    el.resStatusBadge.className = "badge badge-pass";
  }

  // Warnings
  if (map.warnings && map.warnings.length > 0) {
    el.warningsList.innerHTML = "";
    for (const w of map.warnings) {
      const p = document.createElement("p");
      p.textContent = w;
      el.warningsList.appendChild(p);
    }
    el.warningsBox.hidden = false;
  } else {
    el.warningsBox.hidden = true;
  }

  // Spec sheet values
  el.resMeanBpm.textContent = hasBeats ? `${s.meanBpm.toFixed(2)} BPM mean` : "--";
  el.resMedianBpm.textContent = hasBeats ? `median ${s.medianBpm.toFixed(2)} BPM` : "";
  el.resStddevBpm.textContent = hasBeats ? `std dev ${s.stdDevBpm.toFixed(2)} BPM` : "";

  el.resDriftRange.textContent = hasBeats ? `${s.driftRangeBpm.toFixed(2)} BPM span` : "--";
  el.resMinMaxBpm.textContent = hasBeats
    ? `beats ${s.minBpm.toFixed(1)} to ${s.maxBpm.toFixed(1)} BPM`
    : "Tap at least 2 beats or run Auto-Detect";
  el.resBarRange.textContent =
    map.bars.length > 0
      ? `bars ${s.barMinBpm.toFixed(1)} to ${s.barMaxBpm.toFixed(1)} BPM`
      : "";

  el.resCounts.textContent = `${s.beatCount} beats / ${s.barCount} bars`;
  el.resFirstBeat.textContent =
    s.beatCount > 0 ? `first beat ${s.firstBeatSec.toFixed(3)} s` : "";
  el.resMeterReadout.textContent = `meter ${ts.numerator}/${ts.denominator}`;

  el.resSourceFile.textContent = track.name;
  const fmtStr =
    track.isDemo
      ? `${(track.sampleRate / 1000).toFixed(1)} kHz mono synthetic demo, ${track.durationSeconds.toFixed(2)} s`
      : `${(track.sampleRate / 1000).toFixed(1)} kHz, ${track.bitDepth}-bit ${track.audioFormat.toUpperCase()}, ${track.channels} ch, ${track.durationSeconds.toFixed(2)} s`;
  el.resSourceMeta.textContent = fmtStr;

  // Tap panel counter
  el.tapCounter.textContent =
    state.beatsSec.length === 1
      ? "1 tap"
      : `${state.beatsSec.length} taps${hasBeats ? ` (${s.meanBpm.toFixed(1)} BPM avg)` : ""}`;
  el.tapUndoBtn.disabled = state.beatsSec.length === 0;
  el.tapClearBtn.disabled = state.beatsSec.length === 0;

  // Export buttons
  const canExport = map.beats.length >= 2;
  el.dlMidiBtn.disabled = !canExport;
  el.dlCsvBtn.disabled = !canExport;
  el.dlReaperBtn.disabled = !canExport;
  el.dlJsonBtn.disabled = !canExport;
  el.copyReportBtn.disabled = !canExport;
  el.copyReportTopBtn.disabled = !canExport;
  el.halfBpmBtn.disabled = map.beats.length < 4;
  el.doubleBpmBtn.disabled = !canExport;
}

function renderBeatInspector() {
  const map = state.tempoMap;
  const idx = state.selectedBeatIdx;
  const hasBeat = map && idx >= 0 && idx < map.beats.length;

  el.nudgeM20Btn.disabled = !hasBeat;
  el.nudgeM5Btn.disabled = !hasBeat;
  el.nudgeP5Btn.disabled = !hasBeat;
  el.nudgeP20Btn.disabled = !hasBeat;
  el.setDownbeatBtn.disabled = !hasBeat;
  el.deleteBeatBtn.disabled = !hasBeat;
  el.resetEditsBtn.disabled = state.autoBeatsSec.length === 0 || state.sourceTag === "auto";

  if (!hasBeat) {
    el.selectedBeatInfo.textContent =
      "Select any beat line on the waveform to nudge, delete, or set as Bar 1.";
    return;
  }

  const b = map.beats[idx];
  el.selectedBeatInfo.textContent = `Beat #${b.index + 1} | Bar ${b.bar}.${b.beatInBar} | ${b.timeSec.toFixed(3)} s | ${b.bpm.toFixed(2)} BPM`;
}

function renderWaveformSvg() {
  const svg = el.waveformSvg;
  svg.innerHTML = "";
  const track = state.track;
  const map = state.tempoMap;
  if (!track) return;

  const { width, padL, padR, waveH, waveTop, waveBottom } = PLOT;
  const plotW = width - padL - padR;
  const midY = (waveTop + waveBottom) / 2;
  const halfH = (waveBottom - waveTop) / 2 - 4;

  // Frame and center zero line
  svg.appendChild(
    svgEl("rect", {
      x: padL,
      y: waveTop,
      width: plotW,
      height: waveBottom - waveTop,
      fill: "#050505",
      stroke: "#262626",
      "stroke-width": 1,
    })
  );
  svg.appendChild(
    svgEl("line", {
      x1: padL,
      y1: midY,
      x2: padL + plotW,
      y2: midY,
      stroke: "#1f1f1f",
      "stroke-width": 1,
    })
  );

  // Time axis grid ticks
  const dur = Math.max(0.1, track.durationSeconds);
  const rawStep = dur / 8;
  const niceSteps = [1, 2, 5, 10, 15, 30, 60];
  const stepSec = niceSteps.find((s) => s >= rawStep) || Math.ceil(rawStep / 10) * 10;

  for (let t = 0; t <= dur + 0.001; t += stepSec) {
    const x = timeToX(t);
    svg.appendChild(
      svgEl("line", {
        x1: x.toFixed(1),
        y1: waveBottom,
        x2: x.toFixed(1),
        y2: waveBottom + 4,
        stroke: "#666666",
        "stroke-width": 1,
      })
    );
    svg.appendChild(
      svgEl(
        "text",
        {
          x: x.toFixed(1),
          y: waveH - 6,
          fill: "#8a8a8a",
          "font-size": 10,
          "font-family": "IBM Plex Mono, monospace",
          "text-anchor": t === 0 ? "start" : "middle",
        },
        fmtAxisSec(t)
      )
    );
  }

  // Left axis label
  svg.appendChild(
    svgEl(
      "text",
      {
        x: padL - 8,
        y: midY + 3,
        fill: "#8a8a8a",
        "font-size": 10,
        "font-family": "IBM Plex Mono, monospace",
        "text-anchor": "end",
      },
      "PCM"
    )
  );

  // Waveform polygon path
  const peaks = track.peaks || [];
  if (peaks.length > 0) {
    let topPts = "";
    let botPts = "";
    for (let i = 0; i < peaks.length; i++) {
      const x = padL + (i / Math.max(1, peaks.length - 1)) * plotW;
      const yTop = midY - Math.min(1, Math.max(0, peaks[i].max)) * halfH;
      const yBot = midY - Math.max(-1, Math.min(0, peaks[i].min)) * halfH;
      topPts += `${x.toFixed(1)},${yTop.toFixed(1)} `;
      botPts = `${x.toFixed(1)},${yBot.toFixed(1)} ` + botPts;
    }
    svg.appendChild(
      svgEl("polygon", {
        points: `${topPts}${botPts}`.trim(),
        fill: "#4a4a4a",
        stroke: "#6e6e6e",
        "stroke-width": 0.6,
      })
    );
  }

  // Beat markers
  const beats = map ? map.beats : [];
  const barLabelStride = map && map.bars.length > 48 ? 4 : map && map.bars.length > 24 ? 2 : 1;

  for (let i = 0; i < beats.length; i++) {
    const b = beats[i];
    const x = timeToX(b.timeSec);
    const isSel = i === state.selectedBeatIdx;

    const stroke = isSel ? "#f0c164" : b.isDownbeat ? "#ffffff" : "#666666";
    const strokeW = isSel ? 2 : b.isDownbeat ? 1.3 : 0.9;
    const dash = !isSel && !b.isDownbeat ? "2 3" : null;

    const lineAttrs = {
      x1: x.toFixed(1),
      y1: waveTop,
      x2: x.toFixed(1),
      y2: waveBottom,
      stroke,
      "stroke-width": strokeW,
      class: "beat-handle",
      "data-beat-idx": i,
    };
    if (dash) lineAttrs["stroke-dasharray"] = dash;
    svg.appendChild(svgEl("line", lineAttrs));

    // Top marker square for downbeats or selected beat
    if (isSel || b.isDownbeat) {
      svg.appendChild(
        svgEl("rect", {
          x: (x - (isSel ? 3.5 : 2)).toFixed(1),
          y: (waveTop - (isSel ? 3.5 : 2)).toFixed(1),
          width: isSel ? 7 : 4,
          height: isSel ? 7 : 4,
          fill: isSel ? "#f0c164" : "#ffffff",
          class: "beat-handle",
          "data-beat-idx": i,
        })
      );
    }

    if (b.isDownbeat && b.bar >= 1 && (b.bar === 1 || (b.bar - 1) % barLabelStride === 0)) {
      svg.appendChild(
        svgEl(
          "text",
          {
            x: (x + 2).toFixed(1),
            y: waveTop - 6,
            fill: isSel ? "#f0c164" : "#b5b5b5",
            "font-size": 10,
            "font-family": "IBM Plex Mono, monospace",
          },
          `B${b.bar}`
        )
      );
    }
  }

  // Playhead cursor
  const playX = timeToX(getCurrentPlayTime());
  svg.appendChild(
    svgEl("line", {
      id: "wave-playhead",
      x1: playX.toFixed(1),
      y1: waveTop - 4,
      x2: playX.toFixed(1),
      y2: waveBottom + 4,
      stroke: "#7ad696",
      "stroke-width": 1.6,
      "pointer-events": "none",
    })
  );
}

function renderBpmChartSvg() {
  const svg = el.bpmChartSvg;
  svg.innerHTML = "";
  const track = state.track;
  const map = state.tempoMap;
  if (!track || !map) return;

  const { width, padL, padR, bpmH, bpmTop, bpmBottom } = PLOT;
  const plotW = width - padL - padR;
  const plotH = bpmBottom - bpmTop;

  svg.appendChild(
    svgEl("rect", {
      x: padL,
      y: bpmTop,
      width: plotW,
      height: plotH,
      fill: "#050505",
      stroke: "#262626",
      "stroke-width": 1,
    })
  );

  const validBeats = map.beats.slice(0, Math.max(0, map.beats.length - 1));
  if (validBeats.length < 1) {
    svg.appendChild(
      svgEl(
        "text",
        {
          x: padL + plotW / 2,
          y: bpmTop + plotH / 2 + 4,
          fill: "#8a8a8a",
          "font-size": 12,
          "font-family": "IBM Plex Mono, monospace",
          "text-anchor": "middle",
        },
        "Need at least 2 beats to plot the BPM curve"
      )
    );
    return;
  }

  // Robust Y bounds using 5th-95th percentile so single stray edits don't crush the scale
  const sortedBpms = validBeats.map((b) => b.bpm).sort((a, b) => a - b);
  const p05 = sortedBpms[Math.floor(sortedBpms.length * 0.05)];
  const p95 = sortedBpms[Math.min(sortedBpms.length - 1, Math.floor(sortedBpms.length * 0.95))];
  const centerBpm = map.stats.meanBpm || 120;
  const rawMin = Math.min(p05, centerBpm - 4);
  const rawMax = Math.max(p95, centerBpm + 4);
  const padY = Math.max(2.5, (rawMax - rawMin) * 0.25);

  const yMin = Math.max(20, Math.floor((rawMin - padY) / 2) * 2);
  const yMax = Math.min(320, Math.ceil((rawMax + padY) / 2) * 2);
  const bpmSpan = Math.max(4, yMax - yMin);

  const bpmToY = (bpm) => {
    const clamped = Math.max(yMin, Math.min(yMax, bpm));
    return bpmBottom - ((clamped - yMin) / bpmSpan) * plotH;
  };

  // Horizontal BPM gridlines (5 ticks)
  const tickCount = 4;
  for (let i = 0; i <= tickCount; i++) {
    const val = yMin + (bpmSpan * i) / tickCount;
    const y = bpmToY(val);
    svg.appendChild(
      svgEl("line", {
        x1: padL,
        y1: y.toFixed(1),
        x2: padL + plotW,
        y2: y.toFixed(1),
        stroke: "#222222",
        "stroke-width": 1,
      })
    );
    svg.appendChild(
      svgEl(
        "text",
        {
          x: padL - 8,
          y: (y + 3.5).toFixed(1),
          fill: "#8a8a8a",
          "font-size": 10,
          "font-family": "IBM Plex Mono, monospace",
          "text-anchor": "end",
        },
        val.toFixed(0)
      )
    );
  }

  // Time axis labels
  const dur = Math.max(0.1, track.durationSeconds);
  const rawStep = dur / 8;
  const niceSteps = [1, 2, 5, 10, 15, 30, 60];
  const stepSec = niceSteps.find((s) => s >= rawStep) || Math.ceil(rawStep / 10) * 10;

  for (let t = 0; t <= dur + 0.001; t += stepSec) {
    const x = timeToX(t);
    svg.appendChild(
      svgEl("line", {
        x1: x.toFixed(1),
        y1: bpmTop,
        x2: x.toFixed(1),
        y2: bpmBottom,
        stroke: "#1c1c1c",
        "stroke-width": 1,
      })
    );
    svg.appendChild(
      svgEl(
        "text",
        {
          x: x.toFixed(1),
          y: bpmH - 10,
          fill: "#8a8a8a",
          "font-size": 10,
          "font-family": "IBM Plex Mono, monospace",
          "text-anchor": t === 0 ? "start" : "middle",
        },
        fmtAxisSec(t)
      )
    );
  }

  // Mean BPM reference line
  const meanY = bpmToY(map.stats.meanBpm);
  svg.appendChild(
    svgEl("line", {
      x1: padL,
      y1: meanY.toFixed(1),
      x2: padL + plotW,
      y2: meanY.toFixed(1),
      stroke: "#7ad696",
      "stroke-width": 1,
      "stroke-dasharray": "4 4",
    })
  );
  svg.appendChild(
    svgEl(
      "text",
      {
        x: padL + plotW - 4,
        y: (meanY - 5).toFixed(1),
        fill: "#7ad696",
        "font-size": 10,
        "font-family": "IBM Plex Mono, monospace",
        "text-anchor": "end",
      },
      `mean ${map.stats.meanBpm.toFixed(1)} BPM`
    )
  );

  // Per-beat BPM polyline
  const beatPts = validBeats
    .map((b) => `${timeToX(b.timeSec).toFixed(1)},${bpmToY(b.bpm).toFixed(1)}`)
    .join(" ");
  svg.appendChild(
    svgEl("polyline", {
      points: beatPts,
      fill: "none",
      stroke: "#a8c7fa",
      "stroke-width": 1.2,
      "stroke-dasharray": "3 3",
      opacity: 0.85,
    })
  );

  // Per-bar BPM solid polyline + square vertices
  const fullBars = (map.bars || []).filter((bar) => bar.beatCount > 0);
  if (fullBars.length > 0) {
    const barPts = fullBars
      .map((bar) => {
        const midTime = (bar.startTimeSec + bar.endTimeSec) * 0.5;
        return `${timeToX(midTime).toFixed(1)},${bpmToY(bar.bpm).toFixed(1)}`;
      })
      .join(" ");
    svg.appendChild(
      svgEl("polyline", {
        points: barPts,
        fill: "none",
        stroke: "#ffffff",
        "stroke-width": 2,
      })
    );
    for (const bar of fullBars) {
      const midTime = (bar.startTimeSec + bar.endTimeSec) * 0.5;
      const cx = timeToX(midTime);
      const cy = bpmToY(bar.bpm);
      svg.appendChild(
        svgEl("rect", {
          x: (cx - 2.5).toFixed(1),
          y: (cy - 2.5).toFixed(1),
          width: 5,
          height: 5,
          fill: "#ffffff",
        })
      );
    }
  }

  // Highlight selected beat on BPM curve
  if (state.selectedBeatIdx >= 0 && state.selectedBeatIdx < validBeats.length) {
    const sb = validBeats[state.selectedBeatIdx];
    const sx = timeToX(sb.timeSec);
    const sy = bpmToY(sb.bpm);
    svg.appendChild(
      svgEl("rect", {
        x: (sx - 4).toFixed(1),
        y: (sy - 4).toFixed(1),
        width: 8,
        height: 8,
        fill: "#f0c164",
      })
    );
  }

  // Playhead cursor
  const playX = timeToX(getCurrentPlayTime());
  svg.appendChild(
    svgEl("line", {
      id: "bpm-playhead",
      x1: playX.toFixed(1),
      y1: bpmTop,
      x2: playX.toFixed(1),
      y2: bpmBottom,
      stroke: "#7ad696",
      "stroke-width": 1.6,
      "pointer-events": "none",
    })
  );
}

function renderAll() {
  if (!state.track) {
    el.resultsSection.hidden = true;
    return;
  }
  el.resultsSection.hidden = false;
  renderReadout();
  renderBeatInspector();
  renderWaveformSvg();
  renderBpmChartSvg();
  updateTransportUi();
}

function setMode(mode) {
  state.mode = mode === "tap" ? "tap" : "auto";
  const isTap = state.mode === "tap";
  el.modeAutoBtn.setAttribute("aria-pressed", String(!isTap));
  el.modeTapBtn.setAttribute("aria-pressed", String(isTap));
  el.tapPanel.hidden = !isTap;
  el.modeHintText.textContent = isTap
    ? "Press Spacebar while playing to map beats manually"
    : "Percussion 60-2500 Hz onset tracker + adaptive tempo drift";

  if (isTap && state.track) {
    // Allow tapping cleanly from scratch or over existing beats
    el.tapBeatBtn.disabled = false;
    el.tapPlayBtn.disabled = false;
  }
}

function loadAudioData(track) {
  stopPlayback(true);
  hideError();
  state.track = track;
  state.audioBuffer = null;
  state.playOffsetSec = 0;

  el.dropWav.classList.add("is-loaded");
  el.wavState.textContent = "loaded";
  el.wavName.textContent = track.name;
  el.wavMeta.textContent = track.isDemo
    ? `44.1 kHz synthetic live drum demo (16 bars: Verse ~116 BPM, Chorus ~122 BPM, Bridge ~118 BPM, ${track.durationSeconds.toFixed(1)} s)`
    : `${(track.sampleRate / 1000).toFixed(1)} kHz | ${track.bitDepth}-bit ${track.audioFormat.toUpperCase()} | ${track.channels} ch | ${track.durationSeconds.toFixed(2)} s`;

  el.clearBtn.disabled = false;
  el.reanalyzeBtn.disabled = false;
  el.tapBeatBtn.disabled = false;
  el.tapPlayBtn.disabled = false;

  if (state.mode === "tap") {
    state.autoBeatsSec = [];
    state.beatsSec = [];
    state.downbeatIndex = 0;
    state.selectedBeatIdx = -1;
    state.sourceTag = "tap";
    rebuildTempoMapFromState();
  } else {
    runAutoAnalysis();
  }
}

async function handleWavFile(file) {
  if (!file) return;
  hideError();
  el.wavState.textContent = "reading...";
  try {
    const decoded = await readWavFileWindow(file, {
      maxSeconds: 600,
      downmixToMono: true,
    });
    if (decoded.frameCount < decoded.sampleRate * 0.5) {
      throw new Error("WAV file is shorter than 0.5 seconds.");
    }
    const peaks = computeWaveformPeaks(decoded.samples, 680);
    loadAudioData({
      name: file.name,
      baseName: sanitizeBaseName(file.name),
      samples: decoded.samples,
      sampleRate: decoded.sampleRate,
      bitDepth: decoded.header.bitDepth,
      channels: decoded.sourceChannels,
      audioFormat: decoded.header.audioFormat,
      durationSeconds: decoded.durationSeconds,
      peaks,
      isDemo: false,
    });
  } catch (err) {
    el.wavState.textContent = state.track ? "loaded" : "empty";
    showError(err instanceof Error ? err.message : String(err));
  }
}

function handleLoadDemo() {
  const demo = generateDriftingDrumDemo({ sampleRate: 44100 });
  const peaks = computeWaveformPeaks(demo.samples, 680);
  if (state.mode === "tap") {
    setMode("auto");
  }
  loadAudioData({
    name: demo.name,
    baseName: "drifting-live-drum-demo",
    samples: demo.samples,
    sampleRate: demo.sampleRate,
    bitDepth: 32,
    channels: 1,
    audioFormat: "float",
    durationSeconds: demo.durationSeconds,
    peaks,
    isDemo: true,
  });
}

function handleClear() {
  stopPlayback(true);
  hideError();
  state.track = null;
  state.audioBuffer = null;
  state.autoBeatsSec = [];
  state.beatsSec = [];
  state.tempoMap = null;
  state.selectedBeatIdx = -1;
  state.downbeatIndex = 0;

  el.dropWav.classList.remove("is-loaded");
  el.wavState.textContent = "empty";
  el.wavName.textContent = "Drop a WAV file here or click to select";
  el.wavMeta.textContent =
    "Drum mix, kick/snare bus, or full stereo bounce works cleanly (16/24/32-bit PCM or 32/64-bit float, up to 10 min window)";
  el.inputWav.value = "";
  el.clearBtn.disabled = true;
  el.reanalyzeBtn.disabled = true;
  el.tapBeatBtn.disabled = true;
  el.tapPlayBtn.disabled = true;
  el.halfBpmBtn.disabled = true;
  el.doubleBpmBtn.disabled = true;
  el.resultsSection.hidden = true;
}

function recordTap() {
  if (!state.track) return;
  if (!state.isPlaying) {
    startPlayback(state.playOffsetSec);
  }
  const t = Math.round(getCurrentPlayTime() * 10000) / 10000;

  // If switching directly from auto beats to manual taps, start fresh tap list on first tap
  if (state.sourceTag !== "tap") {
    state.beatsSec = [];
    state.downbeatIndex = 0;
    state.sourceTag = "tap";
  }

  state.beatsSec.push(t);
  state.selectedBeatIdx = state.beatsSec.length - 1;
  rebuildTempoMapFromState();

  el.tapBeatBtn.classList.add("is-flashing");
  setTimeout(() => el.tapBeatBtn.classList.remove("is-flashing"), 90);
}

function nudgeSelectedBeat(deltaSec) {
  if (!state.track || state.selectedBeatIdx < 0 || state.selectedBeatIdx >= state.beatsSec.length) {
    return;
  }
  const current = state.beatsSec[state.selectedBeatIdx];
  const next = Math.max(0, Math.min(state.track.durationSeconds, current + deltaSec));
  state.beatsSec[state.selectedBeatIdx] = Math.round(next * 10000) / 10000;
  if (state.sourceTag === "auto") state.sourceTag = "edited";

  // Keep selection following the moved timestamp after re-sort
  const targetVal = state.beatsSec[state.selectedBeatIdx];
  rebuildTempoMapFromState();
  const newIdx = state.beatsSec.indexOf(targetVal);
  if (newIdx >= 0) {
    state.selectedBeatIdx = newIdx;
    renderBeatInspector();
    renderWaveformSvg();
    renderBpmChartSvg();
  }
}

function deleteSelectedBeat() {
  if (state.selectedBeatIdx < 0 || state.selectedBeatIdx >= state.beatsSec.length) return;
  state.beatsSec.splice(state.selectedBeatIdx, 1);
  if (state.downbeatIndex > state.selectedBeatIdx) {
    state.downbeatIndex = Math.max(0, state.downbeatIndex - 1);
  }
  state.selectedBeatIdx = Math.min(state.selectedBeatIdx, state.beatsSec.length - 1);
  if (state.sourceTag === "auto") state.sourceTag = "edited";
  rebuildTempoMapFromState();
}

function halfTempoBeats() {
  if (state.beatsSec.length < 4) return;
  const phase = state.downbeatIndex % 2;
  const next = [];
  for (let i = phase; i < state.beatsSec.length; i += 2) {
    next.push(state.beatsSec[i]);
  }
  state.beatsSec = next;
  state.downbeatIndex = Math.floor(state.downbeatIndex / 2);
  state.selectedBeatIdx = Math.min(0, state.beatsSec.length - 1);
  state.sourceTag = "edited";
  rebuildTempoMapFromState();
}

function doubleTempoBeats() {
  if (state.beatsSec.length < 2) return;
  const next = [];
  for (let i = 0; i < state.beatsSec.length; i++) {
    next.push(state.beatsSec[i]);
    if (i + 1 < state.beatsSec.length) {
      next.push(Math.round(((state.beatsSec[i] + state.beatsSec[i + 1]) * 0.5) * 10000) / 10000);
    }
  }
  state.beatsSec = next;
  state.downbeatIndex = state.downbeatIndex * 2;
  state.selectedBeatIdx = Math.min(0, state.beatsSec.length - 1);
  state.sourceTag = "edited";
  rebuildTempoMapFromState();
}

function getSvgPointX(svg, clientX) {
  const rect = svg.getBoundingClientRect();
  if (!rect.width) return PLOT.padL;
  return ((clientX - rect.left) / rect.width) * PLOT.width;
}

function findNearestBeatIndex(svgX, maxDistPx = 7) {
  if (!state.tempoMap) return -1;
  let bestIdx = -1;
  let bestDist = maxDistPx;
  for (let i = 0; i < state.tempoMap.beats.length; i++) {
    const bx = timeToX(state.tempoMap.beats[i].timeSec);
    const d = Math.abs(bx - svgX);
    if (d <= bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function triggerDownload(filename, data, mimeType) {
  const blob = data instanceof Blob ? data : new Blob([data], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function copyReport(buttonEl) {
  if (!state.tempoMap || !state.track) return;
  const text = formatTempoReportText(state.tempoMap, { trackName: state.track.name });
  const orig = buttonEl.textContent;
  try {
    await navigator.clipboard.writeText(text);
    buttonEl.textContent = "Copied";
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    buttonEl.textContent = "Copied";
  }
  setTimeout(() => {
    buttonEl.textContent = orig;
  }, 1400);
}

function bindWaveformInteractions() {
  const svg = el.waveformSvg;

  svg.addEventListener("pointerdown", (e) => {
    if (!state.track) return;
    const x = getSvgPointX(svg, e.clientX);
    if (x < PLOT.padL || x > PLOT.width - PLOT.padR) return;

    // Shift+click adds a new beat at exact timestamp
    if (e.shiftKey) {
      const t = Math.round(xToTime(x) * 10000) / 10000;
      state.beatsSec.push(t);
      if (state.sourceTag === "auto") state.sourceTag = "edited";
      rebuildTempoMapFromState();
      const idx = state.beatsSec.indexOf(t);
      if (idx >= 0) {
        state.selectedBeatIdx = idx;
        renderBeatInspector();
        renderWaveformSvg();
        renderBpmChartSvg();
      }
      return;
    }

    const hitIdx = findNearestBeatIndex(x, 7);
    if (hitIdx >= 0) {
      state.selectedBeatIdx = hitIdx;
      state.draggingBeatIdx = hitIdx;
      state.didDragMove = false;
      svg.setPointerCapture(e.pointerId);
      renderBeatInspector();
      renderWaveformSvg();
      renderBpmChartSvg();
    } else {
      seekPlayback(xToTime(x));
    }
  });

  svg.addEventListener("pointermove", (e) => {
    if (state.draggingBeatIdx < 0 || !state.track) return;
    const x = getSvgPointX(svg, e.clientX);
    const t = Math.round(xToTime(x) * 10000) / 10000;
    state.didDragMove = true;
    state.beatsSec[state.draggingBeatIdx] = t;
    if (state.sourceTag === "auto") state.sourceTag = "edited";
    rebuildTempoMapFromState();
    const newIdx = state.beatsSec.indexOf(t);
    if (newIdx >= 0) {
      state.draggingBeatIdx = newIdx;
      state.selectedBeatIdx = newIdx;
      renderBeatInspector();
    }
  });

  const endDrag = () => {
    state.draggingBeatIdx = -1;
    state.didDragMove = false;
  };
  svg.addEventListener("pointerup", endDrag);
  svg.addEventListener("pointercancel", endDrag);

  // Clicking on BPM chart also seeks playhead cleanly
  el.bpmChartSvg.addEventListener("pointerdown", (e) => {
    if (!state.track) return;
    const x = getSvgPointX(el.bpmChartSvg, e.clientX);
    if (x < PLOT.padL || x > PLOT.width - PLOT.padR) return;
    seekPlayback(xToTime(x));
  });
}

function init() {
  el.dropWav = qs("drop-wav");
  el.inputWav = qs("input-wav");
  el.wavState = qs("wav-state");
  el.wavName = qs("wav-name");
  el.wavMeta = qs("wav-meta");
  el.loadDemoBtn = qs("load-demo-btn");
  el.clearBtn = qs("clear-btn");
  el.wavError = qs("wav-error");
  el.wavErrorText = qs("wav-error-text");

  el.modeAutoBtn = qs("mode-auto-btn");
  el.modeTapBtn = qs("mode-tap-btn");
  el.modeHintText = qs("mode-hint-text");
  el.minBpmInput = qs("min-bpm-input");
  el.maxBpmInput = qs("max-bpm-input");
  el.timeSigSelect = qs("time-sig-select");
  el.reanalyzeBtn = qs("reanalyze-btn");
  el.halfBpmBtn = qs("half-bpm-btn");
  el.doubleBpmBtn = qs("double-bpm-btn");

  el.tapPanel = qs("tap-panel");
  el.tapBeatBtn = qs("tap-beat-btn");
  el.tapPlayBtn = qs("tap-play-btn");
  el.tapUndoBtn = qs("tap-undo-btn");
  el.tapClearBtn = qs("tap-clear-btn");
  el.tapCounter = qs("tap-counter");

  el.resultsSection = qs("results-section");
  el.resStatusBadge = qs("res-status-badge");
  el.copyReportTopBtn = qs("copy-report-top-btn");
  el.warningsBox = qs("warnings-box");
  el.warningsList = qs("warnings-list");
  el.resMeanBpm = qs("res-mean-bpm");
  el.resMedianBpm = qs("res-median-bpm");
  el.resStddevBpm = qs("res-stddev-bpm");
  el.resDriftRange = qs("res-drift-range");
  el.resMinMaxBpm = qs("res-min-max-bpm");
  el.resBarRange = qs("res-bar-range");
  el.resCounts = qs("res-counts");
  el.resFirstBeat = qs("res-first-beat");
  el.resMeterReadout = qs("res-meter-readout");
  el.resSourceFile = qs("res-source-file");
  el.resSourceMeta = qs("res-source-meta");

  el.playBtn = qs("play-btn");
  el.restartBtn = qs("restart-btn");
  el.clickToggleBtn = qs("click-toggle-btn");
  el.transportTime = qs("transport-time");

  el.waveformSvg = qs("waveform-svg");
  el.bpmChartSvg = qs("bpm-chart-svg");

  el.selectedBeatInfo = qs("selected-beat-info");
  el.nudgeM20Btn = qs("nudge-m20-btn");
  el.nudgeM5Btn = qs("nudge-m5-btn");
  el.nudgeP5Btn = qs("nudge-p5-btn");
  el.nudgeP20Btn = qs("nudge-p20-btn");
  el.setDownbeatBtn = qs("set-downbeat-btn");
  el.deleteBeatBtn = qs("delete-beat-btn");
  el.resetEditsBtn = qs("reset-edits-btn");

  el.optLeadIn = qs("opt-lead-in");
  el.optBarMarkers = qs("opt-bar-markers");
  el.optGuideNote = qs("opt-guide-note");
  el.dlMidiBtn = qs("dl-midi-btn");
  el.dlCsvBtn = qs("dl-csv-btn");
  el.dlReaperBtn = qs("dl-reaper-btn");
  el.dlJsonBtn = qs("dl-json-btn");
  el.copyReportBtn = qs("copy-report-btn");

  // File drop & select
  el.dropWav.addEventListener("click", () => el.inputWav.click());
  el.dropWav.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      el.inputWav.click();
    }
  });
  el.inputWav.addEventListener("change", () => {
    if (el.inputWav.files && el.inputWav.files[0]) {
      handleWavFile(el.inputWav.files[0]);
    }
  });
  for (const evName of ["dragenter", "dragover"]) {
    el.dropWav.addEventListener(evName, (e) => {
      e.preventDefault();
      el.dropWav.classList.add("is-dragover");
    });
  }
  for (const evName of ["dragleave", "drop"]) {
    el.dropWav.addEventListener(evName, (e) => {
      e.preventDefault();
      el.dropWav.classList.remove("is-dragover");
    });
  }
  el.dropWav.addEventListener("drop", (e) => {
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) handleWavFile(file);
  });

  // Top actions
  el.loadDemoBtn.addEventListener("click", handleLoadDemo);
  el.clearBtn.addEventListener("click", handleClear);

  // Mode buttons
  el.modeAutoBtn.addEventListener("click", () => {
    setMode("auto");
    if (state.track && state.beatsSec.length === 0) {
      runAutoAnalysis();
    }
  });
  el.modeTapBtn.addEventListener("click", () => {
    setMode("tap");
  });

  // Parameter controls
  el.reanalyzeBtn.addEventListener("click", () => {
    if (!state.track) return;
    setMode("auto");
    runAutoAnalysis();
  });
  el.timeSigSelect.addEventListener("change", () => {
    if (state.track) rebuildTempoMapFromState();
  });
  el.halfBpmBtn.addEventListener("click", halfTempoBeats);
  el.doubleBpmBtn.addEventListener("click", doubleTempoBeats);

  // Tap-Along controls
  el.tapBeatBtn.addEventListener("click", recordTap);
  el.tapPlayBtn.addEventListener("click", () => {
    if (!state.track) return;
    state.beatsSec = [];
    state.downbeatIndex = 0;
    state.selectedBeatIdx = -1;
    state.sourceTag = "tap";
    state.clickEnabled = false;
    rebuildTempoMapFromState();
    startPlayback(0);
    el.tapBeatBtn.focus();
  });
  el.tapUndoBtn.addEventListener("click", () => {
    if (state.beatsSec.length === 0) return;
    state.beatsSec.pop();
    state.selectedBeatIdx = state.beatsSec.length - 1;
    rebuildTempoMapFromState();
  });
  el.tapClearBtn.addEventListener("click", () => {
    state.beatsSec = [];
    state.downbeatIndex = 0;
    state.selectedBeatIdx = -1;
    state.sourceTag = "tap";
    rebuildTempoMapFromState();
  });

  // Global keyboard shortcuts (Spacebar for Tap-Along or Play/Pause, Delete for selected beat)
  window.addEventListener("keydown", (e) => {
    const tag = (e.target && e.target.tagName) || "";
    const isFormEl = tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA";
    if (isFormEl || !state.track) return;

    if (e.code === "Space") {
      if (state.mode === "tap") {
        e.preventDefault();
        recordTap();
      } else if (tag !== "BUTTON" && tag !== "A") {
        e.preventDefault();
        if (state.isPlaying) {
          stopPlayback(false);
        } else {
          startPlayback(state.playOffsetSec);
        }
      }
    } else if ((e.key === "Backspace" || e.key === "Delete") && tag !== "BUTTON" && state.selectedBeatIdx >= 0) {
      e.preventDefault();
      deleteSelectedBeat();
    }
  });

  // Transport controls
  el.playBtn.addEventListener("click", () => {
    if (!state.track) return;
    if (state.isPlaying) {
      stopPlayback(false);
    } else {
      startPlayback(state.playOffsetSec);
    }
  });
  el.restartBtn.addEventListener("click", () => {
    if (!state.track) return;
    if (state.isPlaying) {
      startPlayback(0);
    } else {
      stopPlayback(true);
    }
  });
  el.clickToggleBtn.addEventListener("click", () => {
    state.clickEnabled = !state.clickEnabled;
    if (state.isPlaying && state.clickEnabled && state.tempoMap) {
      const now = getCurrentPlayTime();
      state.lastScheduledBeatIdx = -1;
      for (let i = 0; i < state.tempoMap.beats.length; i++) {
        if (state.tempoMap.beats[i].timeSec < now - 0.005) {
          state.lastScheduledBeatIdx = i;
        } else {
          break;
        }
      }
      runClickScheduler();
    }
    updateTransportUi();
  });

  // Beat inspector buttons
  el.nudgeM20Btn.addEventListener("click", () => nudgeSelectedBeat(-0.02));
  el.nudgeM5Btn.addEventListener("click", () => nudgeSelectedBeat(-0.005));
  el.nudgeP5Btn.addEventListener("click", () => nudgeSelectedBeat(0.005));
  el.nudgeP20Btn.addEventListener("click", () => nudgeSelectedBeat(0.02));
  el.setDownbeatBtn.addEventListener("click", () => {
    if (state.selectedBeatIdx < 0) return;
    state.downbeatIndex = state.selectedBeatIdx;
    if (state.sourceTag === "auto") state.sourceTag = "edited";
    rebuildTempoMapFromState();
  });
  el.deleteBeatBtn.addEventListener("click", deleteSelectedBeat);
  el.resetEditsBtn.addEventListener("click", () => {
    if (state.autoBeatsSec.length === 0) return;
    state.beatsSec = [...state.autoBeatsSec];
    state.downbeatIndex = 0;
    state.selectedBeatIdx = 0;
    state.sourceTag = "auto";
    rebuildTempoMapFromState();
  });

  // MIDI resolution buttons
  for (const btn of document.querySelectorAll("[data-midi-res]")) {
    btn.addEventListener("click", () => {
      state.midiResolution = btn.dataset.midiRes === "bar" ? "bar" : "beat";
      for (const b of document.querySelectorAll("[data-midi-res]")) {
        b.setAttribute("aria-pressed", String(b.dataset.midiRes === state.midiResolution));
      }
    });
  }

  // Exports
  el.dlMidiBtn.addEventListener("click", () => {
    if (!state.tempoMap || !state.track || state.tempoMap.beats.length < 2) return;
    const midiBytes = encodeTempoMapMidi(state.tempoMap, {
      ppqn: 480,
      resolution: state.midiResolution,
      trackName: state.track.baseName,
      includeBarMarkers: el.optBarMarkers.checked,
      preserveLeadIn: el.optLeadIn.checked,
      includeGuideNote: el.optGuideNote.checked,
    });
    triggerDownload(`${state.track.baseName}-tempo-map.mid`, midiBytes, "audio/midi");
  });

  el.dlCsvBtn.addEventListener("click", () => {
    if (!state.tempoMap || !state.track) return;
    const csv = exportTempoMapCsv(state.tempoMap, { resolution: state.midiResolution });
    triggerDownload(`${state.track.baseName}-tempo-map.csv`, csv, "text/csv;charset=utf-8");
  });

  el.dlReaperBtn.addEventListener("click", () => {
    if (!state.tempoMap || !state.track) return;
    const csv = exportReaperMarkersCsv(state.tempoMap, { resolution: "bar" });
    triggerDownload(`${state.track.baseName}-reaper-markers.csv`, csv, "text/csv;charset=utf-8");
  });

  el.dlJsonBtn.addEventListener("click", () => {
    if (!state.tempoMap || !state.track) return;
    const json = exportTempoMapJson(state.tempoMap, { trackName: state.track.name });
    triggerDownload(`${state.track.baseName}-tempo-map.json`, json, "application/json;charset=utf-8");
  });

  el.copyReportBtn.addEventListener("click", () => copyReport(el.copyReportBtn));
  el.copyReportTopBtn.addEventListener("click", () => copyReport(el.copyReportTopBtn));

  bindWaveformInteractions();
}

document.addEventListener("DOMContentLoaded", init);
