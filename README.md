# Tempo Map Extractor (`@tapetown-audio/tempo-map-extractor`)

Tempo Map Extractor finds the beats in a WAV of a band playing without a click and writes a MIDI tempo map, so the bars in your DAW follow the drummer. Use it at [tempo.tapetownstudio.com](https://tempo.tapetownstudio.com/).

Free, zero-dependency, browser-local tempo map extractor for live recordings. Detect natural tempo drift from a WAV file or tap beats with your spacebar, verify lock by ear with a live Web Audio click overlay, edit beat markers on the waveform, and download a Standard MIDI (`.mid`) tempo map for Pro Tools, Logic Pro, Cubase, REAPER, Ableton Live, and Studio One.

- Live browser tool: [https://tempo.tapetownstudio.com/](https://tempo.tapetownstudio.com/)
- Library: `@tapetown-audio/tempo-map-extractor` (`packages/core/`). Not published on npm: clone the repository to use it.
- For Ableton Live, tick "Add a guide note for Ableton Live" (`includeGuideNote: true` in the library). Live [only reads tempo changes as far as there is a MIDI note](https://help.ableton.com/hc/en-us/articles/360003387979-Importing-a-tempo-map)
- License: MIT
- Built by [Tapetown Studio](https://www.tapetownstudio.com/) (mix studio in central Aarhus, open and operating; recording studio on Djursland; [The Reserve](https://thereserve.dk/) at Friland on Djursland inside Mols Bjerge National Park, about 30 minutes from Aarhus and under 10 minutes from Aarhus Airport, opening in 2027).

## Why extract a tempo map?

Live bands naturally breathe with the song: verses relax, choruses push forward, and bridges settle back down. Quantizing multitrack drums onto a static grid introduces phase smear across overhead/room bleed and flattens the feel. Exporting a `.mid` tempo map conforms your DAW timeline to the band instead, keeping recorded audio untouched while giving you accurate bar numbers, tempo-synced delays, and easy overdub punch-ins.

## Features

- **Browser-local WAV reader** (`wav.js`): Parses and decodes 16/24/32-bit PCM, 32/64-bit IEEE float, `WAVE_FORMAT_EXTENSIBLE`, BWF, and RF64 via chunked `Blob.slice()` reads with zero uploads.
- **Adaptive beat tracker** (`tempo.js`): Percussion-focused 60 to 2,500 Hz 3-band onset envelope (kick body, snare body, stick attack), harmonic comb global BPM estimation with octave disambiguation, windowed local tempo trajectory tracking, dynamic programming beat tracking, and sub-frame transient snapping.
- **Tap-Along Mode & marker editing**: Record beats with Spacebar while listening in Web Audio, click or drag markers on the monochrome SVG waveform, nudge by +/-5 ms or +/-20 ms, delete stray beats, shift Bar 1 downbeats, or flip 0.5x / 2x octaves.
- **Live click audition**: Sample-accurate Web Audio lookahead click overlay (accented on Bar downbeats) over playback so you can verify beat lock by ear before exporting.
- **Standard MIDI File Type 0 encoder & decoder** (`midi.js`): Writes 480 PPQN `.mid` files with `0xFF 0x51` variable Set Tempo events (per-beat or per-bar), `0xFF 0x58` Time Signature, `0xFF 0x06` Bar markers, and optional audio lead-in pickup alignment so Bar 1 lands on the exact WAV timestamp at `0:00.000`.
- **CSV, REAPER Markers, & JSON exporters** (`export.js`): Export per-beat or per-bar CSV curves, REAPER Region/Marker Manager CSV (`M1..Mn`), structured JSON (`tapetown.tempo-map/v1`), and plain-text studio reports.

## Quick start (ESM library)

```js
import {
  analyzeTempoFromPcm,
  encodeTempoMapMidi,
  exportTempoMapCsv,
  generateDriftingDrumDemo,
} from "@tapetown-audio/tempo-map-extractor";

const demo = generateDriftingDrumDemo({ sampleRate: 44100 });
const tempoMap = analyzeTempoFromPcm(demo.samples, demo.sampleRate, {
  minBpm: 60,
  maxBpm: 190,
  beatsPerBar: 4,
  beatUnit: 4,
});

console.log(tempoMap.stats.meanBpm, tempoMap.stats.minBpm, tempoMap.stats.maxBpm);

const midiBytes = encodeTempoMapMidi(tempoMap, {
  ppqn: 480,
  resolution: "beat",
  preserveLeadIn: true,
  includeBarMarkers: true,
});

const csvText = exportTempoMapCsv(tempoMap, { resolution: "bar" });
```

## Development & testing

```sh
npm test       # Run unit tests in packages/core/test/tempo-map-extractor.test.js
npm run build  # Sync packages/core/src/ -> site/public/core/
npm run dev    # Build and serve site/public/ locally on http://127.0.0.1:8791
```

## Repository layout

- `packages/core/src/wav.js` - Chunked WAV/RF64/BWF header parser, PCM decoder, and encoder
- `packages/core/src/tempo.js` - Multi-band onset detector, local tempo estimator, DP beat tracker, tap builder, and drum demo fixtures
- `packages/core/src/midi.js` - Standard MIDI File (SMF Type 0) tempo map binary encoder and decoder
- `packages/core/src/export.js` - CSV, REAPER Marker CSV, JSON, and plain-text report exporters
- `packages/core/test/tempo-map-extractor.test.js` - Automated unit test suite
- `site/` - Asset-only Cloudflare Workers static site for `tempo.tapetownstudio.com`
