export interface WavHeader {
  container: "RIFF" | "RF64";
  formatTag: number;
  audioFormat: "pcm" | "float";
  channels: number;
  sampleRate: number;
  byteRate: number;
  blockAlign: number;
  bitDepth: number;
  bytesPerSample: number;
  dataOffset: number;
  dataSize: number;
  totalFrames: number;
  durationSeconds: number;
}

export interface DecodedWav {
  header: WavHeader;
  samples: Float32Array;
  sampleRate: number;
  channels: number;
  sourceChannels: number;
  startFrame: number;
  frameCount: number;
  durationSeconds: number;
  truncated: boolean;
}

export interface DecodeWavOptions {
  startSeconds?: number;
  maxSeconds?: number;
  startFrame?: number;
  maxFrames?: number;
  downmixToMono?: boolean;
}

export interface ReadWavWindowOptions {
  startSeconds?: number;
  maxSeconds?: number;
  downmixToMono?: boolean;
  headerScanBytes?: number;
  chunkBytes?: number;
}

export interface EncodeWavOptions {
  sampleRate?: number;
  bitDepth?: 16 | 24 | 32;
  audioFormat?: "pcm" | "float";
  channels?: number;
}

export interface OnsetEnvelopeResult {
  envelope: Float32Array;
  rawFlux: Float32Array;
  frameRms: Float32Array;
  envRate: number;
  hopSamples: number;
  durationSeconds: number;
}

export interface BaseBpmEstimate {
  bpm: number;
  periodFrames: number;
  confidence: number;
}

export interface BeatTrackingResult {
  beatsSec: number[];
  baseBpm: number;
  confidence: number;
  beatStrengthRatio: number;
}

export interface TempoBeat {
  index: number;
  bar: number;
  beatInBar: number;
  isDownbeat: boolean;
  timeSec: number;
  intervalSec: number;
  bpm: number;
}

export interface TempoBar {
  bar: number;
  startBeatIndex: number;
  startTimeSec: number;
  endTimeSec: number;
  durationSec: number;
  beatCount: number;
  bpm: number;
}

export interface TempoMapStats {
  beatCount: number;
  barCount: number;
  baseBpm: number;
  meanBpm: number;
  medianBpm: number;
  minBpm: number;
  maxBpm: number;
  stdDevBpm: number;
  driftRangeBpm: number;
  barMeanBpm: number;
  barMinBpm: number;
  barMaxBpm: number;
  barDriftRangeBpm: number;
  firstBeatSec: number;
  lastBeatSec: number;
  durationSeconds: number;
  confidence: number;
  beatStrengthRatio: number;
}

export interface WaveformPeak {
  min: number;
  max: number;
}

export interface TempoMap {
  source: "auto" | "tap" | "edited";
  timeSignature: {
    numerator: number;
    denominator: number;
  };
  downbeatIndex: number;
  beats: TempoBeat[];
  bars: TempoBar[];
  stats: TempoMapStats;
  warnings: string[];
  waveformPeaks?: WaveformPeak[];
}

export interface BuildTempoMapOptions {
  beatsPerBar?: number;
  beatUnit?: number;
  downbeatIndex?: number;
  durationSeconds?: number;
  source?: "auto" | "tap" | "edited";
  confidence?: number;
  beatStrengthRatio?: number;
  baseBpm?: number;
}

export interface AnalyzeTempoOptions {
  minBpm?: number;
  maxBpm?: number;
  beatsPerBar?: number;
  beatUnit?: number;
  downbeatIndex?: number;
  tightness?: number;
  waveformBins?: number;
}

export interface EncodeMidiOptions {
  ppqn?: number;
  resolution?: "beat" | "bar";
  trackName?: string;
  includeBarMarkers?: boolean;
  preserveLeadIn?: boolean;
  /** Adds one near-silent note across the whole file so Ableton Live reads the tempo changes. Default false. */
  includeGuideNote?: boolean;
}

export interface DecodedMidiTempoMap {
  format: number;
  trackCount: number;
  ppqn: number;
  trackName: string | null;
  endOfTrackTick: number;
  durationSeconds: number;
  timeSignatures: Array<{
    tick: number;
    numerator: number;
    denominator: number;
    clocksPerClick: number;
    thirtySecondsPerQuarter: number;
    timeSec: number;
  }>;
  tempoEvents: Array<{
    tick: number;
    mpqn: number;
    bpm: number;
    timeSec: number;
  }>;
  markers: Array<{
    tick: number;
    text: string;
    timeSec: number;
  }>;
}

export function parseWavHeader(input: ArrayBuffer | ArrayBufferView): WavHeader;
export function decodeWavPcm(input: ArrayBuffer | ArrayBufferView, options?: DecodeWavOptions): DecodedWav;
export function readWavFileWindow(file: Blob, options?: ReadWavWindowOptions): Promise<DecodedWav>;
export function encodeWav(samples: ArrayLike<number>, options?: EncodeWavOptions): Uint8Array;

export function computeOnsetEnvelope(
  samples: ArrayLike<number>,
  sampleRate: number,
  options?: { envRate?: number }
): OnsetEnvelopeResult;

export function estimateBaseBpm(
  onsetEnv: Float32Array,
  envRate: number,
  options?: { minBpm?: number; maxBpm?: number; preferredBpm?: number }
): BaseBpmEstimate;

export function trackBeats(
  onsetEnv: Float32Array,
  envRate: number,
  options?: {
    minBpm?: number;
    maxBpm?: number;
    baseBpm?: number;
    tightness?: number;
    durationSeconds?: number;
  }
): BeatTrackingResult;

export function buildTempoMap(rawBeatsSec: number[], options?: BuildTempoMapOptions): TempoMap;

export function buildTempoMapFromTaps(
  tapTimestampsSec: number[],
  options?: Omit<BuildTempoMapOptions, "source" | "confidence" | "beatStrengthRatio">
): TempoMap;

export function computeWaveformPeaks(samples: ArrayLike<number>, bins?: number): WaveformPeak[];

export function analyzeTempoFromPcm(
  samples: ArrayLike<number>,
  sampleRate: number,
  options?: AnalyzeTempoOptions
): TempoMap;

export function synthesizeDrumTrackFromBeats(
  beatTimesSec: number[],
  sampleRate?: number,
  tailSec?: number,
  seed?: number
): Float32Array;

export function generateSteadyDrumFixture(options?: {
  bpm?: number;
  bars?: number;
  sampleRate?: number;
  leadInSec?: number;
}): {
  samples: Float32Array;
  sampleRate: number;
  durationSeconds: number;
  bpm: number;
  bars: number;
  groundTruthBeats: number[];
};

export function generateDriftingDrumDemo(options?: {
  sampleRate?: number;
  leadInSec?: number;
}): {
  name: string;
  samples: Float32Array;
  sampleRate: number;
  durationSeconds: number;
  groundTruthBeats: number[];
  groundTruthBars: Array<{ bar: number; startTimeSec: number; endTimeSec: number; bpm: number }>;
  sections: Array<{ label: string; startBar: number; endBar: number; targetBpm: number }>;
};

export function encodeVlq(value: number): number[];
export function decodeVlq(bytes: Uint8Array, offset: number): { value: number; nextOffset: number };
export function encodeTempoMapMidi(tempoMap: TempoMap, options?: EncodeMidiOptions): Uint8Array;
export function decodeTempoMapMidi(input: Uint8Array | ArrayBuffer | ArrayBufferView): DecodedMidiTempoMap;

export function exportTempoMapCsv(
  tempoMap: TempoMap,
  options?: { resolution?: "beat" | "bar" }
): string;

export function exportReaperMarkersCsv(
  tempoMap: TempoMap,
  options?: { resolution?: "bar" | "beat"; includeBpmInName?: boolean; timeFormat?: "seconds" | "timecode" }
): string;

export function exportTempoMapJson(
  tempoMap: TempoMap,
  options?: { trackName?: string; pretty?: boolean }
): string;

export function formatTempoReportText(
  tempoMap: TempoMap,
  options?: { trackName?: string }
): string;
