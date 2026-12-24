import test from "node:test";
import assert from "node:assert/strict";

import {
  parseWavHeader,
  decodeWavPcm,
  readWavFileWindow,
  encodeWav,
  computeOnsetEnvelope,
  estimateBaseBpm,
  buildTempoMap,
  buildTempoMapFromTaps,
  analyzeTempoFromPcm,
  generateSteadyDrumFixture,
  generateDriftingDrumDemo,
  encodeVlq,
  decodeVlq,
  encodeTempoMapMidi,
  decodeTempoMapMidi,
  exportTempoMapCsv,
  exportReaperMarkersCsv,
  exportTempoMapJson,
  formatTempoReportText,
} from "../src/index.js";

function mean(arr) {
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
}

test("steady 120 BPM synthetic drum track tracks within +/-0.5 BPM", () => {
  const fixture = generateSteadyDrumFixture({ bpm: 120, bars: 8, sampleRate: 44100, leadInSec: 0.25 });
  const map = analyzeTempoFromPcm(fixture.samples, fixture.sampleRate, {
    minBpm: 60,
    maxBpm: 190,
    beatsPerBar: 4,
    beatUnit: 4,
    waveformBins: 400,
  });

  assert.equal(map.source, "auto");
  assert.ok(Math.abs(map.stats.meanBpm - 120) <= 0.5, `Expected meanBpm near 120, got ${map.stats.meanBpm}`);
  assert.ok(Math.abs(map.stats.medianBpm - 120) <= 0.5, `Expected medianBpm near 120, got ${map.stats.medianBpm}`);
  assert.ok(map.stats.beatCount >= 30 && map.stats.beatCount <= 34, `Unexpected beat count: ${map.stats.beatCount}`);
  assert.ok(map.stats.stdDevBpm < 1.5, `Expected steady stdDev < 1.5 BPM, got ${map.stats.stdDevBpm}`);
  assert.ok(map.stats.confidence > 0.35, `Expected solid confidence, got ${map.stats.confidence}`);
  assert.equal(map.waveformPeaks.length, 400);

  // Verify individual beat alignment against ground truth (median error < 15 ms)
  const errorsMs = map.beats.map((b) => {
    let best = Infinity;
    for (const gt of fixture.groundTruthBeats) {
      const d = Math.abs(b.timeSec - gt) * 1000;
      if (d < best) best = d;
    }
    return best;
  });
  errorsMs.sort((a, b) => a - b);
  const medianErrMs = errorsMs[Math.floor(errorsMs.length / 2)];
  assert.ok(medianErrMs < 15, `Expected median beat error < 15 ms, got ${medianErrMs.toFixed(2)} ms`);
});

test("steady drum tracks at 74, 92, and 148 BPM avoid octave errors", () => {
  for (const targetBpm of [74, 92, 148]) {
    const fixture = generateSteadyDrumFixture({ bpm: targetBpm, bars: 8, sampleRate: 44100 });
    const map = analyzeTempoFromPcm(fixture.samples, fixture.sampleRate, {
      minBpm: 60,
      maxBpm: 185,
    });
    assert.ok(
      Math.abs(map.stats.meanBpm - targetBpm) <= 1.0,
      `Target ${targetBpm} BPM returned meanBpm=${map.stats.meanBpm}`
    );
  }
});

test("drifting live-band fixture (116 -> 122 -> 118 BPM) tracks organic tempo changes", () => {
  const demo = generateDriftingDrumDemo({ sampleRate: 44100 });
  const map = analyzeTempoFromPcm(demo.samples, demo.sampleRate, {
    minBpm: 60,
    maxBpm: 190,
    beatsPerBar: 4,
    beatUnit: 4,
  });

  assert.ok(map.beats.length >= 60, `Expected >= 60 beats, got ${map.beats.length}`);
  assert.ok(map.bars.length >= 14, `Expected >= 14 bars, got ${map.bars.length}`);
  assert.ok(map.stats.barDriftRangeBpm >= 4.0, `Expected bar drift >= 4 BPM, got ${map.stats.barDriftRangeBpm}`);

  // Compare detected beat BPM averages inside each section time span
  const verseEnd = demo.groundTruthBars[4].endTimeSec;
  const chorusStart = demo.groundTruthBars[6].startTimeSec; // bar 7 (settled into 122)
  const chorusEnd = demo.groundTruthBars[10].endTimeSec;
  const bridgeStart = demo.groundTruthBars[12].startTimeSec; // bar 13 (settled into 118)
  const bridgeEnd = demo.groundTruthBars[15].endTimeSec;

  const verseBpms = map.beats
    .filter((b) => b.timeSec >= 0.5 && b.timeSec < verseEnd - 0.5)
    .map((b) => b.bpm);
  const chorusBpms = map.beats
    .filter((b) => b.timeSec >= chorusStart && b.timeSec < chorusEnd - 0.5)
    .map((b) => b.bpm);
  const bridgeBpms = map.beats
    .filter((b) => b.timeSec >= bridgeStart && b.timeSec < bridgeEnd - 0.5)
    .map((b) => b.bpm);

  const verseMean = mean(verseBpms);
  const chorusMean = mean(chorusBpms);
  const bridgeMean = mean(bridgeBpms);

  assert.ok(Math.abs(verseMean - 116) <= 1.5, `Verse mean ${verseMean.toFixed(2)} not near 116 BPM`);
  assert.ok(Math.abs(chorusMean - 122) <= 1.5, `Chorus mean ${chorusMean.toFixed(2)} not near 122 BPM`);
  assert.ok(Math.abs(bridgeMean - 118) <= 1.5, `Bridge mean ${bridgeMean.toFixed(2)} not near 118 BPM`);
  assert.ok(chorusMean > verseMean + 3.5, `Chorus (${chorusMean.toFixed(2)}) should exceed Verse (${verseMean.toFixed(2)})`);
  assert.ok(chorusMean > bridgeMean + 2.5, `Chorus (${chorusMean.toFixed(2)}) should exceed Bridge (${bridgeMean.toFixed(2)})`);
});

test("manual tap-along timestamps build accurate TempoMap with downbeat and 3/4 support", () => {
  // 10 taps: first 4 intervals at 100 BPM (0.60 s), next 5 intervals at 120 BPM (0.50 s)
  // Plus one accidental duplicate tap 0.03 s after tap 2 and unsorted order
  const rawTaps = [0.5, 1.1, 1.13, 1.7, 2.3, 2.9, 3.4, 3.9, 4.4, 4.9, 5.4].reverse();
  const map = buildTempoMapFromTaps(rawTaps, {
    beatsPerBar: 3,
    beatUnit: 4,
    downbeatIndex: 1,
    durationSeconds: 6.0,
  });

  assert.equal(map.source, "tap");
  assert.equal(map.timeSignature.numerator, 3);
  assert.equal(map.timeSignature.denominator, 4);
  assert.equal(map.beats.length, 10); // duplicate 1.13 filtered out (< 0.08 s gap)
  assert.equal(map.beats[0].bar, 0);
  assert.equal(map.beats[0].beatInBar, 3);
  assert.equal(map.beats[1].bar, 1);
  assert.equal(map.beats[1].isDownbeat, true);
  assert.equal(map.beats[0].bpm, 100);
  assert.equal(map.beats[5].bpm, 120);
  assert.equal(map.stats.minBpm, 100);
  assert.equal(map.stats.maxBpm, 120);
  assert.equal(map.stats.driftRangeBpm, 20);
  assert.equal(map.stats.confidence, 1);
});

test("MIDI VLQ encode/decode roundtrip covers boundary integers", () => {
  for (const v of [0, 1, 127, 128, 480, 16383, 16384, 2097151, 2097152, 268435455]) {
    const enc = encodeVlq(v);
    const dec = decodeVlq(new Uint8Array(enc), 0);
    assert.equal(dec.value, v);
    assert.equal(dec.nextOffset, enc.length);
  }
});

test("SMF .mid binary encode/decode roundtrip preserves 0xFF 0x51 tempo events and 0xFF 0x06 bar markers", () => {
  // Build a drifting tempo map: 4 bars of 116 BPM then 4 bars of 124 BPM starting at 0.45 s
  const times = [];
  let t = 0.45;
  for (let i = 0; i < 16; i++) {
    times.push(t);
    t += 60 / 116;
  }
  for (let i = 0; i < 17; i++) {
    times.push(t);
    t += 60 / 124;
  }
  const map = buildTempoMapFromTaps(times, { beatsPerBar: 4, beatUnit: 4 });

  // 1) Beat-resolution without lead-in
  const midBytes = encodeTempoMapMidi(map, {
    ppqn: 480,
    resolution: "beat",
    trackName: "Live Band Tempo",
    includeBarMarkers: true,
    preserveLeadIn: false,
  });

  // Confirm raw SMF bytes contain MThd, MTrk, 0xFF 0x51 0x03 (Set Tempo), and 0xFF 0x06 (Marker)
  assert.equal(String.fromCharCode(...midBytes.slice(0, 4)), "MThd");
  assert.equal(String.fromCharCode(...midBytes.slice(14, 18)), "MTrk");

  let tempoOpcodeCount = 0;
  let markerOpcodeCount = 0;
  for (let i = 22; i < midBytes.length - 3; i++) {
    if (midBytes[i] === 0xff && midBytes[i + 1] === 0x51 && midBytes[i + 2] === 0x03) {
      tempoOpcodeCount++;
    }
    if (midBytes[i] === 0xff && midBytes[i + 1] === 0x06) {
      markerOpcodeCount++;
    }
  }
  assert.equal(tempoOpcodeCount, map.beats.length - 1);
  assert.equal(markerOpcodeCount, 9); // Bar 1 through Bar 9 (closing downbeat)

  const decoded = decodeTempoMapMidi(midBytes);
  assert.equal(decoded.format, 0);
  assert.equal(decoded.trackCount, 1);
  assert.equal(decoded.ppqn, 480);
  assert.equal(decoded.trackName, "Live Band Tempo");
  assert.equal(decoded.timeSignatures[0].numerator, 4);
  assert.equal(decoded.timeSignatures[0].denominator, 4);
  assert.equal(decoded.tempoEvents.length, map.beats.length - 1);
  assert.equal(decoded.markers[0].text, "Bar 1");
  assert.equal(decoded.markers[4].text, "Bar 5");
  assert.ok(Math.abs(decoded.tempoEvents[0].bpm - 116) < 0.05);
  assert.ok(Math.abs(decoded.tempoEvents[16].bpm - 124) < 0.05);

  // Relative elapsed timestamps match original beat offsets to < 1 ms
  const t0 = map.beats[0].timeSec;
  for (let i = 0; i < decoded.tempoEvents.length; i++) {
    const expectedRel = map.beats[i].timeSec - t0;
    assert.ok(
      Math.abs(decoded.tempoEvents[i].timeSec - expectedRel) < 0.002,
      `Beat ${i} mismatch: decoded ${decoded.tempoEvents[i].timeSec} vs expected ${expectedRel}`
    );
  }

  // 2) With preserveLeadIn: true, Bar 1 marker lands at the exact WAV timestamp (0.45 s)
  const midLeadIn = encodeTempoMapMidi(map, {
    ppqn: 480,
    resolution: "beat",
    includeBarMarkers: true,
    preserveLeadIn: true,
  });
  const decLead = decodeTempoMapMidi(midLeadIn);
  const bar1 = decLead.markers.find((m) => m.text === "Bar 1");
  const bar5 = decLead.markers.find((m) => m.text === "Bar 5");
  assert.ok(bar1, "Expected Bar 1 marker");
  assert.ok(Math.abs(bar1.timeSec - map.beats[0].timeSec) < 0.002, `Bar 1 timeSec ${bar1.timeSec} != ${map.beats[0].timeSec}`);
  assert.ok(Math.abs(bar5.timeSec - map.beats[16].timeSec) < 0.002, `Bar 5 timeSec ${bar5.timeSec} != ${map.beats[16].timeSec}`);

  // 3) Bar-resolution mode emits one Set Tempo event per bar
  const midBar = encodeTempoMapMidi(map, { resolution: "bar", includeBarMarkers: true });
  const decBar = decodeTempoMapMidi(midBar);
  assert.equal(decBar.tempoEvents.length, map.bars.length);
  assert.ok(Math.abs(decBar.tempoEvents[0].bpm - 116) < 0.05);
  assert.ok(Math.abs(decBar.tempoEvents[4].bpm - 124) < 0.05);
});

test("includeGuideNote adds one held note across the whole map and leaves tempo and markers unchanged", () => {
  const times = [];
  let t = 0.45;
  for (let i = 0; i < 17; i++) {
    times.push(t);
    t += 60 / (i < 8 ? 116 : 124);
  }
  const map = buildTempoMapFromTaps(times, { beatsPerBar: 4, beatUnit: 4 });

  // Reads every event of the single track and returns note on/off positions in ticks
  const notesOf = (bytes) => {
    const notes = [];
    let pos = 22;
    let tick = 0;
    while (pos < bytes.length) {
      let delta = 0;
      let b;
      do {
        b = bytes[pos++];
        delta = (delta << 7) | (b & 0x7f);
      } while (b & 0x80);
      tick += delta;
      const status = bytes[pos++];
      if (status === 0xff) {
        pos += 2 + bytes[pos + 1]; // every payload here is shorter than 128 bytes
      } else {
        notes.push({ status, key: bytes[pos], velocity: bytes[pos + 1], tick });
        pos += 2;
      }
    }
    return notes;
  };

  for (const resolution of ["beat", "bar"]) {
    for (const preserveLeadIn of [true, false]) {
      const opts = { ppqn: 480, resolution, preserveLeadIn };
      const plainBytes = encodeTempoMapMidi(map, opts);
      const guideBytes = encodeTempoMapMidi(map, { ...opts, includeGuideNote: true });
      const plain = decodeTempoMapMidi(plainBytes);
      const guide = decodeTempoMapMidi(guideBytes);

      assert.deepEqual(notesOf(plainBytes), []);
      assert.deepEqual(notesOf(guideBytes), [
        { status: 0x90, key: 0, velocity: 1, tick: 0 },
        { status: 0x80, key: 0, velocity: 0, tick: guide.endOfTrackTick },
      ]);
      assert.deepEqual(guide, plain);
    }
  }

  // Shortest possible map: two beats
  const twoBeats = buildTempoMapFromTaps([0, 0.5], { beatsPerBar: 4, beatUnit: 4 });
  const short = notesOf(encodeTempoMapMidi(twoBeats, { includeGuideNote: true, includeBarMarkers: false }));
  assert.deepEqual(short.map((n) => [n.status, n.tick]), [[0x90, 0], [0x80, 480]]);
});

test("CSV, REAPER Marker CSV, JSON, and text report exporters produce valid structured output", () => {
  const map = buildTempoMapFromTaps([0.2, 0.7, 1.2, 1.7, 2.2, 2.68, 3.16, 3.64, 4.12], {
    beatsPerBar: 4,
    beatUnit: 4,
    durationSeconds: 4.5,
  });

  const beatCsv = exportTempoMapCsv(map, { resolution: "beat" });
  const beatLines = beatCsv.trim().split("\n");
  assert.equal(beatLines[0], "index,bar,beat_in_bar,time_sec,interval_sec,bpm");
  assert.equal(beatLines.length, map.beats.length + 1);
  assert.ok(beatLines[1].endsWith(",120.00"));

  const barCsv = exportTempoMapCsv(map, { resolution: "bar" });
  const barLines = barCsv.trim().split("\n");
  assert.equal(barLines[0], "bar,start_time_sec,end_time_sec,duration_sec,beat_count,bpm");
  assert.equal(barLines.length, map.bars.length + 1);

  const reaperCsv = exportReaperMarkersCsv(map, { resolution: "bar" });
  const reaperLines = reaperCsv.trim().split("\n");
  assert.equal(reaperLines[0], "#,Name,Start,End,Length,Color");
  assert.ok(reaperLines[1].startsWith("M1,Bar 1 (120.0 BPM),0.2000"));

  const jsonStr = exportTempoMapJson(map, { trackName: "Studio Take 03" });
  const parsed = JSON.parse(jsonStr);
  assert.equal(parsed.schema, "tapetown.tempo-map/v1");
  assert.equal(parsed.trackName, "Studio Take 03");
  assert.equal(parsed.beats.length, map.beats.length);
  assert.equal(parsed.stats.beatCount, 9);

  const report = formatTempoReportText(map, { trackName: "Studio Take 03" });
  assert.ok(report.includes("Studio Take 03"));
  assert.ok(report.includes("Mean BPM:"));
  assert.ok(report.includes("Time Signature: 4/4"));
});

test("WAV reader/encoder roundtrip handles 16-bit PCM, 24-bit PCM, and 32-bit float (mono & stereo)", async () => {
  const sr = 48000;
  const frames = 2048;
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    mono[i] = Math.sin((2 * Math.PI * 220 * i) / sr) * 0.75;
  }

  for (const cfg of [
    { bitDepth: 16, audioFormat: "pcm", tol: 1e-4 },
    { bitDepth: 24, audioFormat: "pcm", tol: 1e-6 },
    { bitDepth: 32, audioFormat: "float", tol: 1e-6 },
  ]) {
    const wavBytes = encodeWav(mono, {
      sampleRate: sr,
      bitDepth: cfg.bitDepth,
      audioFormat: cfg.audioFormat,
      channels: 1,
    });
    const header = parseWavHeader(wavBytes);
    assert.equal(header.sampleRate, sr);
    assert.equal(header.bitDepth, cfg.bitDepth);
    assert.equal(header.audioFormat, cfg.audioFormat);
    assert.equal(header.channels, 1);
    assert.equal(header.totalFrames, frames);

    const decoded = decodeWavPcm(wavBytes);
    assert.equal(decoded.frameCount, frames);
    let maxErr = 0;
    for (let i = 0; i < frames; i++) {
      const err = Math.abs(decoded.samples[i] - mono[i]);
      if (err > maxErr) maxErr = err;
    }
    assert.ok(maxErr <= cfg.tol, `${cfg.bitDepth}-bit ${cfg.audioFormat} maxErr=${maxErr} > ${cfg.tol}`);

    // Test async Blob chunked reader (readWavFileWindow)
    const blob = new Blob([wavBytes], { type: "audio/wav" });
    const windowed = await readWavFileWindow(blob, { chunkBytes: 4096 });
    assert.equal(windowed.frameCount, frames);
    assert.ok(Math.abs(windowed.samples[100] - mono[100]) <= cfg.tol);
  }

  // Stereo 24-bit WAV downmix-to-mono check
  const stereo = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    stereo[i * 2] = 0.6;
    stereo[i * 2 + 1] = -0.2;
  }
  const stereoWav = encodeWav(stereo, { sampleRate: sr, bitDepth: 24, channels: 2 });
  const decMono = decodeWavPcm(stereoWav, { downmixToMono: true });
  assert.equal(decMono.channels, 1);
  assert.equal(decMono.sourceChannels, 2);
  assert.ok(Math.abs(decMono.samples[10] - 0.2) < 1e-5);
});

test("silence and non-percussive signals return honest warnings without crashing", () => {
  const silent = new Float32Array(44100 * 4);
  const map = analyzeTempoFromPcm(silent, 44100);
  assert.equal(map.beats.length, 0);
  assert.ok(map.warnings.length > 0);

  const onset = computeOnsetEnvelope(silent, 44100);
  const est = estimateBaseBpm(onset.envelope, onset.envRate);
  assert.equal(est.confidence, 0);

  // Too few beats rejects MIDI encode cleanly
  assert.throws(() => encodeTempoMapMidi(map), /at least 2 beats/);
});
