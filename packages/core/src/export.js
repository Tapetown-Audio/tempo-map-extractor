/**
 * Exporters for tempo maps:
 * - Standard CSV (per-beat or per-bar tempo curve)
 * - REAPER Region/Marker Manager CSV (M1..Mn bar/beat markers with BPM labels)
 * - Structured JSON (tapetown.tempo-map/v1)
 * - Plain-text studio summary report
 */

function csvEscape(value) {
  const str = String(value ?? "");
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatTimecode(sec) {
  const clamped = Math.max(0, Number(sec) || 0);
  const mins = Math.floor(clamped / 60);
  const rem = clamped - mins * 60;
  return `${mins}:${rem.toFixed(3).padStart(6, "0")}`;
}

/**
 * Export a TempoMap as a clean CSV tempo curve (per-beat or per-bar).
 *
 * @param {import('./index.d.ts').TempoMap} tempoMap
 * @param {{ resolution?: 'beat' | 'bar' }} [options]
 * @returns {string}
 */
export function exportTempoMapCsv(tempoMap, options = {}) {
  if (!tempoMap || !Array.isArray(tempoMap.beats)) {
    throw new Error("Invalid tempoMap passed to exportTempoMapCsv");
  }
  const resolution = options.resolution === "bar" ? "bar" : "beat";

  if (resolution === "bar") {
    const lines = ["bar,start_time_sec,end_time_sec,duration_sec,beat_count,bpm"];
    const bars = Array.isArray(tempoMap.bars) ? tempoMap.bars : [];
    for (const bar of bars) {
      lines.push(
        [
          bar.bar,
          bar.startTimeSec.toFixed(4),
          bar.endTimeSec.toFixed(4),
          bar.durationSec.toFixed(4),
          bar.beatCount,
          bar.bpm.toFixed(2),
        ].join(",")
      );
    }
    return `${lines.join("\n")}\n`;
  }

  const lines = ["index,bar,beat_in_bar,time_sec,interval_sec,bpm"];
  for (const beat of tempoMap.beats) {
    lines.push(
      [
        beat.index + 1,
        beat.bar,
        beat.beatInBar,
        beat.timeSec.toFixed(4),
        beat.intervalSec.toFixed(4),
        beat.bpm.toFixed(2),
      ].join(",")
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Export bar (or beat) positions as a REAPER Region/Marker Manager CSV.
 * Format: #,Name,Start,End,Length,Color (Start in M:SS.mmm or seconds).
 *
 * @param {import('./index.d.ts').TempoMap} tempoMap
 * @param {{ resolution?: 'bar' | 'beat', includeBpmInName?: boolean, timeFormat?: 'seconds' | 'timecode' }} [options]
 * @returns {string}
 */
export function exportReaperMarkersCsv(tempoMap, options = {}) {
  if (!tempoMap || !Array.isArray(tempoMap.beats)) {
    throw new Error("Invalid tempoMap passed to exportReaperMarkersCsv");
  }
  const resolution = options.resolution === "beat" ? "beat" : "bar";
  const includeBpmInName = options.includeBpmInName !== false;
  const useTimecode = options.timeFormat === "timecode";
  const fmtTime = (sec) => (useTimecode ? formatTimecode(sec) : sec.toFixed(4));

  const lines = ["#,Name,Start,End,Length,Color"];
  let markerId = 1;

  if (resolution === "bar" && Array.isArray(tempoMap.bars) && tempoMap.bars.length > 0) {
    for (const bar of tempoMap.bars) {
      const name = includeBpmInName
        ? `Bar ${bar.bar} (${bar.bpm.toFixed(1)} BPM)`
        : `Bar ${bar.bar}`;
      lines.push(
        [`M${markerId++}`, csvEscape(name), fmtTime(bar.startTimeSec), "", "", ""].join(",")
      );
    }
  } else {
    for (const beat of tempoMap.beats) {
      const label = beat.isDownbeat ? `Bar ${beat.bar}` : `Bar ${beat.bar}.${beat.beatInBar}`;
      const name = includeBpmInName ? `${label} (${beat.bpm.toFixed(1)} BPM)` : label;
      lines.push(
        [`M${markerId++}`, csvEscape(name), fmtTime(beat.timeSec), "", "", ""].join(",")
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Export a TempoMap as structured JSON (`tapetown.tempo-map/v1`).
 *
 * @param {import('./index.d.ts').TempoMap} tempoMap
 * @param {{ trackName?: string, pretty?: boolean }} [options]
 * @returns {string}
 */
export function exportTempoMapJson(tempoMap, options = {}) {
  if (!tempoMap || !Array.isArray(tempoMap.beats)) {
    throw new Error("Invalid tempoMap passed to exportTempoMapJson");
  }
  const payload = {
    schema: "tapetown.tempo-map/v1",
    tool: "Tempo Map Extractor (@tapetown-audio/tempo-map-extractor)",
    trackName: options.trackName || "Untitled Track",
    source: tempoMap.source,
    timeSignature: tempoMap.timeSignature,
    downbeatIndex: tempoMap.downbeatIndex,
    stats: tempoMap.stats,
    warnings: tempoMap.warnings || [],
    bars: tempoMap.bars || [],
    beats: tempoMap.beats,
  };
  return `${JSON.stringify(payload, null, options.pretty === false ? 0 : 2)}\n`;
}

/**
 * Format a compact plain-text tempo map summary for studio notes or mix prep sheets.
 *
 * @param {import('./index.d.ts').TempoMap} tempoMap
 * @param {{ trackName?: string }} [options]
 * @returns {string}
 */
export function formatTempoReportText(tempoMap, options = {}) {
  if (!tempoMap || !tempoMap.stats) {
    return "No tempo map available.";
  }
  const s = tempoMap.stats;
  const ts = tempoMap.timeSignature || { numerator: 4, denominator: 4 };
  const lines = [
    `Tempo Map Extractor Report (${options.trackName || "Local Audio"})`,
    `Source: ${tempoMap.source} | Time Signature: ${ts.numerator}/${ts.denominator}`,
    `Mean BPM: ${s.meanBpm.toFixed(2)} | Median BPM: ${s.medianBpm.toFixed(2)} | Base BPM: ${s.baseBpm.toFixed(2)}`,
    `Beat Range: ${s.minBpm.toFixed(2)} - ${s.maxBpm.toFixed(2)} BPM (drift ${s.driftRangeBpm.toFixed(2)} BPM, std dev ${s.stdDevBpm.toFixed(2)} BPM)`,
    `Bar Range: ${s.barMinBpm.toFixed(2)} - ${s.barMaxBpm.toFixed(2)} BPM (bar drift ${s.barDriftRangeBpm.toFixed(2)} BPM)`,
    `Detected: ${s.beatCount} beats, ${s.barCount} bars | First beat: ${s.firstBeatSec.toFixed(3)} s | Duration: ${s.durationSeconds.toFixed(2)} s`,
  ];
  if (tempoMap.warnings && tempoMap.warnings.length > 0) {
    lines.push("Notes:");
    for (const w of tempoMap.warnings) {
      lines.push(`- ${w}`);
    }
  }
  return lines.join("\n");
}
