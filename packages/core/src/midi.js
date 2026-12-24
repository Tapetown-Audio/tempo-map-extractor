/**
 * Zero-dependency Standard MIDI File (SMF) Type 0 tempo-map encoder and decoder.
 *
 * Writes DAW-importable `.mid` files with:
 * - Track Name meta-event (0xFF 0x03)
 * - Time Signature meta-event (0xFF 0x58)
 * - Variable Set Tempo meta-events (0xFF 0x51, microseconds per quarter note) at 480 PPQN
 * - Bar number Marker meta-events (0xFF 0x06, e.g. "Bar 1", "Bar 2")
 * - End of Track meta-event (0xFF 0x2F 0x00)
 *
 * Imports natively into Pro Tools, Logic Pro, Cubase, REAPER, Ableton Live, and Studio One.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

/**
 * Encode a non-negative integer as a MIDI Variable-Length Quantity (VLQ).
 * @param {number} value
 * @returns {number[]}
 */
export function encodeVlq(value) {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`MIDI VLQ value must be a non-negative finite integer, got ${value}`);
  }
  let v = Math.floor(value);
  const bytes = [v & 0x7f];
  v = Math.floor(v / 128);
  while (v > 0) {
    bytes.unshift((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  if (bytes.length > 4) {
    throw new RangeError(`MIDI VLQ value ${value} exceeds maximum 28-bit MIDI delta time`);
  }
  return bytes;
}

/**
 * Decode a MIDI Variable-Length Quantity starting at offset.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {{ value: number, nextOffset: number }}
 */
export function decodeVlq(bytes, offset) {
  let value = 0;
  let pos = offset;
  for (let i = 0; i < 4; i++) {
    if (pos >= bytes.length) {
      throw new Error("Unexpected end of MIDI stream while reading VLQ");
    }
    const b = bytes[pos++];
    value = value * 128 + (b & 0x7f);
    if ((b & 0x80) === 0) {
      return { value, nextOffset: pos };
    }
  }
  throw new Error("Invalid MIDI VLQ: exceeded 4 bytes");
}

function writeUint16BE(target, offset, value) {
  target[offset] = (value >>> 8) & 0xff;
  target[offset + 1] = value & 0xff;
}

function writeUint32BE(target, offset, value) {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function readUint16BE(bytes, offset) {
  return ((bytes[offset] << 8) | bytes[offset + 1]) >>> 0;
}

function readUint32BE(bytes, offset) {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function asciiBytes(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i) & 0x7f;
  }
  return out;
}

function timeSigDenominatorPower(denominator) {
  const pow = Math.round(Math.log2(denominator));
  return Math.max(0, Math.min(6, pow));
}

function clampMpqn(mpqn) {
  // MIDI Set Tempo is a 24-bit unsigned integer (1..16777215).
  // Clamp to practical DAW-safe range: 20 BPM (3,000,000 us) to 600 BPM (100,000 us).
  return Math.max(100_000, Math.min(3_000_000, Math.round(mpqn)));
}

/**
 * Encode a TempoMap (from analyzeTempoFromPcm or buildTempoMap) into a Standard MIDI File Type 0.
 *
 * @param {{
 *   beats: Array<{ index: number, bar: number, beatInBar: number, isDownbeat: boolean, timeSec: number, intervalSec: number, bpm: number }>,
 *   bars?: Array<{ bar: number, startBeatIndex: number, startTimeSec: number, endTimeSec: number, durationSec: number, beatCount: number, bpm: number }>,
 *   timeSignature?: { numerator: number, denominator: number },
 *   downbeatIndex?: number
 * }} tempoMap
 * @param {{
 *   ppqn?: number,
 *   resolution?: 'beat' | 'bar',
 *   trackName?: string,
 *   includeBarMarkers?: boolean,
 *   preserveLeadIn?: boolean,
 *   includeGuideNote?: boolean  One near-silent note held across the whole file. Ableton Live only
 *     reads tempo changes from a MIDI file up to the end of its last note, so without it the map is ignored.
 * }} [options]
 * @returns {Uint8Array}
 */
export function encodeTempoMapMidi(tempoMap, options = {}) {
  if (!tempoMap || !Array.isArray(tempoMap.beats) || tempoMap.beats.length < 2) {
    throw new Error("Tempo map must contain at least 2 beats to encode a MIDI tempo map");
  }

  const ppqn =
    typeof options.ppqn === "number" &&
    Number.isInteger(options.ppqn) &&
    options.ppqn >= 1 &&
    options.ppqn <= 32767
      ? options.ppqn
      : 480;
  const resolution = options.resolution === "bar" ? "bar" : "beat";
  const trackName = typeof options.trackName === "string" && options.trackName.trim()
    ? options.trackName.trim().slice(0, 128)
    : "Tempo Map";
  const includeBarMarkers = options.includeBarMarkers !== false;
  const preserveLeadIn = Boolean(options.preserveLeadIn);
  const includeGuideNote = Boolean(options.includeGuideNote);

  const numerator = tempoMap.timeSignature?.numerator ?? 4;
  const denominator = tempoMap.timeSignature?.denominator ?? 4;
  const denomPow = timeSigDenominatorPower(denominator);
  const clocksPerClick = denominator === 8 ? 12 : 24;
  const ticksPerBeat = Math.max(1, Math.round((ppqn * 4) / denominator));

  const beats = tempoMap.beats;
  const downbeatIndex = Math.max(0, Math.min(beats.length - 1, tempoMap.downbeatIndex ?? 0));
  const firstBeatSec = beats[0].timeSec;
  const firstIntervalSec = Math.max(0.1, beats[1].timeSec - beats[0].timeSec);

  /** @type {Array<{ tick: number, order: number, metaType: number, payload: number[] | Uint8Array }>} */
  const events = [];
  let order = 0;

  // Track name at tick 0
  events.push({
    tick: 0,
    order: order++,
    metaType: 0x03,
    payload: textEncoder.encode(trackName),
  });

  // Optional audio pre-roll lead-in so Bar 1 / Beat 0 aligns to exact audio timestamp at session 0:00.000
  let baseTickOffset = 0;
  if (preserveLeadIn && firstBeatSec >= 0.01) {
    // Choose smallest integer number of lead-in beats keeping pickup tempo within 30-300 BPM
    let leadInBeats = Math.max(1, Math.round(firstBeatSec / firstIntervalSec));
    while (leadInBeats > 1 && firstBeatSec / leadInBeats < 0.2) {
      leadInBeats--;
    }
    while (firstBeatSec / leadInBeats > 2.0 && leadInBeats < 64) {
      leadInBeats++;
    }
    const leadInTicks = leadInBeats * ticksPerBeat;
    const leadInMpqn = clampMpqn((firstBeatSec * 1_000_000 * ppqn) / leadInTicks);

    // Emit pickup time signature matching leadInBeats so the song's Beat 0 starts on a clean DAW bar boundary
    const pickupNum = Math.min(255, leadInBeats);
    events.push({
      tick: 0,
      order: order++,
      metaType: 0x58,
      payload: [pickupNum, denomPow, clocksPerClick, 8],
    });
    events.push({
      tick: 0,
      order: order++,
      metaType: 0x51,
      payload: [(leadInMpqn >>> 16) & 0xff, (leadInMpqn >>> 8) & 0xff, leadInMpqn & 0xff],
    });
    if (includeBarMarkers) {
      events.push({
        tick: 0,
        order: order++,
        metaType: 0x06,
        payload: textEncoder.encode("Lead-in"),
      });
    }
    baseTickOffset = leadInTicks;
  }

  // Main song time signature at Beat 0 (or after lead-in)
  events.push({
    tick: baseTickOffset,
    order: order++,
    metaType: 0x58,
    payload: [Math.min(255, numerator), denomPow, clocksPerClick, 8],
  });

  if (resolution === "bar" && Array.isArray(tempoMap.bars) && tempoMap.bars.length > 0) {
    // If there are pickup beats before downbeatIndex, emit their initial tempo at baseTickOffset
    if (downbeatIndex > 0) {
      const preDur = beats[downbeatIndex].timeSec - beats[0].timeSec;
      const preTicks = downbeatIndex * ticksPerBeat;
      const preMpqn = clampMpqn((preDur * 1_000_000 * ppqn) / preTicks);
      events.push({
        tick: baseTickOffset,
        order: order++,
        metaType: 0x51,
        payload: [(preMpqn >>> 16) & 0xff, (preMpqn >>> 8) & 0xff, preMpqn & 0xff],
      });
    }

    for (const bar of tempoMap.bars) {
      const tick = baseTickOffset + bar.startBeatIndex * ticksPerBeat;
      const barTicks = Math.max(1, (bar.beatCount || numerator) * ticksPerBeat);
      const barDur = bar.beatCount > 0 ? bar.endTimeSec - bar.startTimeSec : (60 / bar.bpm) * numerator;
      const mpqn = clampMpqn((barDur * 1_000_000 * ppqn) / barTicks);

      events.push({
        tick,
        order: order++,
        metaType: 0x51,
        payload: [(mpqn >>> 16) & 0xff, (mpqn >>> 8) & 0xff, mpqn & 0xff],
      });

      if (includeBarMarkers) {
        events.push({
          tick,
          order: order++,
          metaType: 0x06,
          payload: textEncoder.encode(`Bar ${bar.bar}`),
        });
      }
    }
  } else {
    // Per-beat variable Set Tempo events (tracks every beat's human timing exactly)
    for (let i = 0; i < beats.length; i++) {
      const beat = beats[i];
      const tick = baseTickOffset + i * ticksPerBeat;

      // For every beat with a following beat, calculate exact microseconds per quarter note
      if (i < beats.length - 1) {
        const dt = beats[i + 1].timeSec - beat.timeSec;
        const mpqn = clampMpqn((dt * 1_000_000 * ppqn) / ticksPerBeat);
        events.push({
          tick,
          order: order++,
          metaType: 0x51,
          payload: [(mpqn >>> 16) & 0xff, (mpqn >>> 8) & 0xff, mpqn & 0xff],
        });
      }

      if (includeBarMarkers && beat.isDownbeat && beat.bar >= 1) {
        events.push({
          tick,
          order: order++,
          metaType: 0x06,
          payload: textEncoder.encode(`Bar ${beat.bar}`),
        });
      }
    }
  }

  events.sort((a, b) => (a.tick !== b.tick ? a.tick - b.tick : a.order - b.order));

  /** @type {number[]} */
  const trackBytes = [];
  const pushMeta = (deltaTick, metaType, payload) => {
    trackBytes.push(...encodeVlq(deltaTick), 0xff, metaType, ...encodeVlq(payload.length));
    for (let i = 0; i < payload.length; i++) {
      trackBytes.push(payload[i]);
    }
  };

  let prevTick = 0;
  let guideNoteOpen = false;
  for (const ev of events) {
    const delta = Math.max(0, ev.tick - prevTick);
    if (includeGuideNote && !guideNoteOpen && ev.tick > 0) {
      trackBytes.push(0x00, 0x90, 0, 1); // C-2 at velocity 1, held to the last beat
      guideNoteOpen = true;
    }
    pushMeta(delta, ev.metaType, ev.payload);
    prevTick = ev.tick;
  }

  // End of Track (0xFF 0x2F 0x00)
  const finalTick = baseTickOffset + (beats.length - 1) * ticksPerBeat;
  if (includeGuideNote) {
    if (!guideNoteOpen) trackBytes.push(0x00, 0x90, 0, 1);
    // Note Off for the guide note (Note On is written right after the tick 0 events)
    trackBytes.push(...encodeVlq(Math.max(0, finalTick - prevTick)), 0x80, 0, 0);
    prevTick = finalTick;
  }
  const endDelta = Math.max(0, finalTick - prevTick);
  pushMeta(endDelta, 0x2f, []);

  // Assemble MThd (14 bytes) + MTrk header (8 bytes) + track payload
  const totalLength = 14 + 8 + trackBytes.length;
  const out = new Uint8Array(totalLength);

  out.set(asciiBytes("MThd"), 0);
  writeUint32BE(out, 4, 6);
  writeUint16BE(out, 8, 0); // SMF Format 0
  writeUint16BE(out, 10, 1); // 1 track
  writeUint16BE(out, 12, ppqn);

  out.set(asciiBytes("MTrk"), 14);
  writeUint32BE(out, 18, trackBytes.length);
  out.set(trackBytes, 22);

  return out;
}

/**
 * Convert an absolute MIDI tick into seconds using a sorted tempo event array.
 * @param {number} targetTick
 * @param {number} ppqn
 * @param {Array<{ tick: number, mpqn: number }>} tempoEvents
 */
function tickToSeconds(targetTick, ppqn, tempoEvents) {
  let currentTick = 0;
  let currentMpqn = 500_000;
  let elapsedSec = 0;

  for (const ev of tempoEvents) {
    if (ev.tick > targetTick) break;
    if (ev.tick > currentTick) {
      elapsedSec += ((ev.tick - currentTick) * currentMpqn) / (ppqn * 1_000_000);
      currentTick = ev.tick;
    }
    currentMpqn = ev.mpqn;
  }

  if (targetTick > currentTick) {
    elapsedSec += ((targetTick - currentTick) * currentMpqn) / (ppqn * 1_000_000);
  }

  return Math.round(elapsedSec * 10000) / 10000;
}

/**
 * Decode a Standard MIDI File (Format 0 or 1) tempo map back into structured tempo events,
 * time signatures, and bar markers with exact real-time timestamps.
 *
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} input
 */
export function decodeTempoMapMidi(input) {
  const bytes =
    input instanceof Uint8Array
      ? input
      : input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : ArrayBuffer.isView(input)
      ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
      : null;

  if (!bytes || bytes.length < 14) {
    throw new Error("Invalid MIDI file: buffer is too small");
  }

  const headerTag = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (headerTag !== "MThd") {
    throw new Error(`Invalid MIDI file: expected "MThd" header, got "${headerTag}"`);
  }

  const headerLen = readUint32BE(bytes, 4);
  if (headerLen < 6 || 8 + headerLen > bytes.length) {
    throw new Error(`Invalid MIDI header length: ${headerLen}`);
  }

  const format = readUint16BE(bytes, 8);
  const trackCount = readUint16BE(bytes, 10);
  const divisionRaw = readUint16BE(bytes, 12);
  if ((divisionRaw & 0x8000) !== 0) {
    throw new Error("SMPTE time division MIDI files are not supported by decodeTempoMapMidi");
  }
  const ppqn = divisionRaw || 480;

  /** @type {Array<{ tick: number, mpqn: number, bpm: number, timeSec: number, order: number }>} */
  const tempoEvents = [];
  /** @type {Array<{ tick: number, numerator: number, denominator: number, clocksPerClick: number, thirtySecondsPerQuarter: number, timeSec: number, order: number }>} */
  const timeSignatures = [];
  /** @type {Array<{ tick: number, text: string, timeSec: number, order: number }>} */
  const markers = [];
  let trackName = null;
  let endOfTrackTick = 0;

  let offset = 8 + headerLen;
  let eventOrder = 0;

  while (offset + 8 <= bytes.length) {
    const chunkTag = String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3]
    );
    const chunkLen = readUint32BE(bytes, offset + 4);
    const chunkStart = offset + 8;
    const chunkEnd = Math.min(bytes.length, chunkStart + chunkLen);

    if (chunkTag !== "MTrk") {
      offset = chunkEnd;
      continue;
    }

    let pos = chunkStart;
    let absTick = 0;
    let runningStatus = 0;

    while (pos < chunkEnd) {
      const vlq = decodeVlq(bytes, pos);
      absTick += vlq.value;
      pos = vlq.nextOffset;
      if (pos >= chunkEnd) break;

      let status = bytes[pos];
      if (status < 0x80) {
        if (!runningStatus) {
          throw new Error(`Invalid MIDI running status at byte ${pos}`);
        }
        status = runningStatus;
      } else {
        pos++;
        if (status < 0xf0) {
          runningStatus = status;
        } else if (status === 0xf0 || status === 0xf7 || status === 0xff) {
          runningStatus = 0;
        }
      }

      if (status === 0xff) {
        if (pos >= chunkEnd) break;
        const metaType = bytes[pos++];
        const lenRes = decodeVlq(bytes, pos);
        const dataStart = lenRes.nextOffset;
        const dataEnd = Math.min(chunkEnd, dataStart + lenRes.value);
        const data = bytes.subarray(dataStart, dataEnd);
        pos = dataEnd;

        if (metaType === 0x51 && data.length === 3) {
          const mpqn = (data[0] << 16) | (data[1] << 8) | data[2];
          if (mpqn > 0) {
            tempoEvents.push({
              tick: absTick,
              mpqn,
              bpm: Math.round((60_000_000 / mpqn) * 1000) / 1000,
              timeSec: 0,
              order: eventOrder++,
            });
          }
        } else if (metaType === 0x58 && data.length >= 4) {
          timeSignatures.push({
            tick: absTick,
            numerator: data[0],
            denominator: 2 ** data[1],
            clocksPerClick: data[2],
            thirtySecondsPerQuarter: data[3],
            timeSec: 0,
            order: eventOrder++,
          });
        } else if (metaType === 0x03 && trackName === null) {
          trackName = textDecoder.decode(data);
        } else if (metaType === 0x06) {
          markers.push({
            tick: absTick,
            text: textDecoder.decode(data),
            timeSec: 0,
            order: eventOrder++,
          });
        } else if (metaType === 0x2f) {
          endOfTrackTick = Math.max(endOfTrackTick, absTick);
          break;
        }
      } else if (status === 0xf0 || status === 0xf7) {
        const lenRes = decodeVlq(bytes, pos);
        pos = Math.min(chunkEnd, lenRes.nextOffset + lenRes.value);
      } else {
        const highNibble = status & 0xf0;
        if (highNibble === 0xc0 || highNibble === 0xd0) {
          pos += 1;
        } else if (
          highNibble === 0x80 ||
          highNibble === 0x90 ||
          highNibble === 0xa0 ||
          highNibble === 0xb0 ||
          highNibble === 0xe0
        ) {
          pos += 2;
        } else {
          break;
        }
      }
    }

    offset = chunkEnd;
  }

  tempoEvents.sort((a, b) => (a.tick !== b.tick ? a.tick - b.tick : a.order - b.order));
  timeSignatures.sort((a, b) => (a.tick !== b.tick ? a.tick - b.tick : a.order - b.order));
  markers.sort((a, b) => (a.tick !== b.tick ? a.tick - b.tick : a.order - b.order));

  for (const ev of tempoEvents) {
    ev.timeSec = tickToSeconds(ev.tick, ppqn, tempoEvents);
  }
  for (const ts of timeSignatures) {
    ts.timeSec = tickToSeconds(ts.tick, ppqn, tempoEvents);
  }
  for (const m of markers) {
    m.timeSec = tickToSeconds(m.tick, ppqn, tempoEvents);
  }

  return {
    format,
    trackCount,
    ppqn,
    trackName,
    endOfTrackTick,
    durationSeconds: tickToSeconds(endOfTrackTick, ppqn, tempoEvents),
    timeSignatures: timeSignatures.map(({ order: _o, ...rest }) => rest),
    tempoEvents: tempoEvents.map(({ order: _o, ...rest }) => rest),
    markers: markers.map(({ order: _o, ...rest }) => rest),
  };
}
