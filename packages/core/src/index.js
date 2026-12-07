/**
 * @tapetown-audio/tempo-map-extractor
 * Zero-dependency ESM engine for extracting beat-by-beat tempo maps from live recordings
 * and exporting DAW-ready Standard MIDI (.mid), CSV, REAPER Marker CSV, and JSON files.
 */

export {
  parseWavHeader,
  decodeWavPcm,
  readWavFileWindow,
  encodeWav,
} from "./wav.js";

export {
  computeOnsetEnvelope,
  estimateBaseBpm,
  trackBeats,
  buildTempoMap,
  buildTempoMapFromTaps,
  computeWaveformPeaks,
  analyzeTempoFromPcm,
  synthesizeDrumTrackFromBeats,
  generateSteadyDrumFixture,
  generateDriftingDrumDemo,
} from "./tempo.js";

export {
  encodeVlq,
  decodeVlq,
  encodeTempoMapMidi,
  decodeTempoMapMidi,
} from "./midi.js";

export {
  exportTempoMapCsv,
  exportReaperMarkersCsv,
  exportTempoMapJson,
  formatTempoReportText,
} from "./export.js";
