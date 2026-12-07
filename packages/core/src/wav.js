/**
 * Zero-dependency WAV header parser, safe chunked/windowed PCM reader, and WAV encoder.
 * Handles 16-bit PCM, 24-bit PCM, 32-bit PCM, 32-bit IEEE float, 64-bit IEEE float,
 * WAVE_FORMAT_EXTENSIBLE, BWF, and RF64 headers cleanly without full-file OOM.
 */

const FORMAT_PCM = 1;
const FORMAT_IEEE_FLOAT = 3;
const FORMAT_EXTENSIBLE = 65534;

/**
 * Convert ArrayBuffer / TypedArray / Buffer into a DataView.
 * @param {ArrayBuffer | ArrayBufferView} input
 * @returns {DataView}
 */
function toDataView(input) {
  if (input instanceof ArrayBuffer) {
    return new DataView(input);
  }
  if (ArrayBuffer.isView(input)) {
    return new DataView(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new Error("Expected an ArrayBuffer or ArrayBufferView");
}

function readAscii(view, offset, length) {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(view.getUint8(offset + i));
  }
  return out;
}

/**
 * Parse a WAV/RF64 header from a buffer (only the leading header bytes are required).
 * @param {ArrayBuffer | ArrayBufferView} input
 */
export function parseWavHeader(input) {
  const view = toDataView(input);
  if (view.byteLength < 12) {
    throw new Error("File is too small to be a valid WAV header");
  }

  const riffId = readAscii(view, 0, 4);
  if (riffId !== "RIFF" && riffId !== "RF64") {
    throw new Error(`Unsupported WAV container magic: "${riffId}" (expected RIFF or RF64)`);
  }
  const waveId = readAscii(view, 8, 4);
  if (waveId !== "WAVE") {
    throw new Error(`Not a WAVE file (found "${waveId}")`);
  }

  let formatTag = 0;
  let audioFormat = "unknown";
  let channels = 0;
  let sampleRate = 0;
  let byteRate = 0;
  let blockAlign = 0;
  let bitDepth = 0;
  let dataOffset = -1;
  let dataSize = 0;
  let rf64DataSize = -1;

  let offset = 12;
  while (offset + 8 <= view.byteLength) {
    const chunkId = readAscii(view, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkDataOffset = offset + 8;

    if (chunkId === "ds64" && chunkDataOffset + 24 <= view.byteLength) {
      const low = view.getUint32(chunkDataOffset + 8, true);
      const high = view.getUint32(chunkDataOffset + 12, true);
      rf64DataSize = high * 4294967296 + low;
    } else if (chunkId === "fmt ") {
      if (chunkDataOffset + 16 > view.byteLength) {
        throw new Error("Truncated WAV fmt chunk");
      }
      formatTag = view.getUint16(chunkDataOffset, true);
      channels = view.getUint16(chunkDataOffset + 2, true);
      sampleRate = view.getUint32(chunkDataOffset + 4, true);
      byteRate = view.getUint32(chunkDataOffset + 8, true);
      blockAlign = view.getUint16(chunkDataOffset + 12, true);
      bitDepth = view.getUint16(chunkDataOffset + 14, true);

      let effectiveTag = formatTag;
      if (formatTag === FORMAT_EXTENSIBLE && chunkSize >= 40 && chunkDataOffset + 40 <= view.byteLength) {
        effectiveTag = view.getUint16(chunkDataOffset + 24, true);
      }

      if (effectiveTag === FORMAT_PCM) {
        audioFormat = "pcm";
      } else if (effectiveTag === FORMAT_IEEE_FLOAT) {
        audioFormat = "float";
      } else {
        audioFormat = `unsupported(${effectiveTag})`;
      }
    } else if (chunkId === "data") {
      dataOffset = chunkDataOffset;
      if (riffId === "RF64" && chunkSize === 0xffffffff && rf64DataSize >= 0) {
        dataSize = rf64DataSize;
      } else {
        dataSize = chunkSize;
      }
      break;
    }

    const paddedSize = chunkSize + (chunkSize & 1);
    if (paddedSize < 0 || chunkDataOffset + paddedSize <= offset) {
      break;
    }
    offset = chunkDataOffset + paddedSize;
  }

  if (channels <= 0 || sampleRate <= 0 || bitDepth <= 0) {
    throw new Error("Missing or invalid WAV fmt chunk");
  }
  if (dataOffset < 0) {
    throw new Error("Missing WAV data chunk in inspected header bytes");
  }
  if (audioFormat !== "pcm" && audioFormat !== "float") {
    throw new Error(`Unsupported WAV encoding: ${audioFormat}`);
  }
  if (audioFormat === "pcm" && ![8, 16, 24, 32].includes(bitDepth)) {
    throw new Error(`Unsupported PCM bit depth: ${bitDepth}`);
  }
  if (audioFormat === "float" && ![32, 64].includes(bitDepth)) {
    throw new Error(`Unsupported IEEE float bit depth: ${bitDepth}`);
  }

  const bytesPerSample = bitDepth / 8;
  const frameSize = blockAlign || bytesPerSample * channels;
  const totalFrames = Math.floor(dataSize / frameSize);
  const durationSeconds = totalFrames / sampleRate;

  return {
    container: riffId,
    formatTag,
    audioFormat,
    channels,
    sampleRate,
    byteRate,
    blockAlign: frameSize,
    bitDepth,
    bytesPerSample,
    dataOffset,
    dataSize,
    totalFrames,
    durationSeconds,
  };
}

/**
 * Decode PCM frames into a destination Float32Array slice.
 * @param {DataView} view
 * @param {ReturnType<typeof parseWavHeader>} header
 * @param {number} frameCount
 * @param {boolean} downmixToMono
 * @param {Float32Array} out
 * @param {number} outFrameOffset
 */
function decodePcmInto(view, header, frameCount, downmixToMono, out, outFrameOffset) {
  const { channels, bitDepth, audioFormat, bytesPerSample, blockAlign } = header;
  const availableFrames = Math.min(frameCount, Math.floor(view.byteLength / blockAlign));
  const invChannels = 1 / channels;

  for (let f = 0; f < availableFrames; f++) {
    const frameBase = f * blockAlign;
    let monoSum = 0;

    for (let c = 0; c < channels; c++) {
      const p = frameBase + c * bytesPerSample;
      let sample = 0;

      if (audioFormat === "float") {
        sample = bitDepth === 32 ? view.getFloat32(p, true) : view.getFloat64(p, true);
      } else if (bitDepth === 16) {
        sample = view.getInt16(p, true) / 32768;
      } else if (bitDepth === 24) {
        const b0 = view.getUint8(p);
        const b1 = view.getUint8(p + 1);
        const b2 = view.getUint8(p + 2);
        let val = b0 | (b1 << 8) | (b2 << 16);
        if (val & 0x800000) val |= 0xff000000;
        sample = val / 8388608;
      } else if (bitDepth === 32) {
        sample = view.getInt32(p, true) / 2147483648;
      } else if (bitDepth === 8) {
        sample = (view.getUint8(p) - 128) / 128;
      }

      if (downmixToMono) {
        monoSum += sample;
      } else {
        out[(outFrameOffset + f) * channels + c] = sample;
      }
    }

    if (downmixToMono) {
      out[outFrameOffset + f] = monoSum * invChannels;
    }
  }

  return availableFrames;
}

/**
 * Synchronously parse and decode a window of PCM audio from a WAV ArrayBuffer/TypedArray.
 * Defaults to downmixing stereo/multichannel tracks to mono for tempo analysis.
 * @param {ArrayBuffer | ArrayBufferView} input
 * @param {{ startSeconds?: number, maxSeconds?: number, startFrame?: number, maxFrames?: number, downmixToMono?: boolean }} [options]
 */
export function decodeWavPcm(input, options = {}) {
  const view = toDataView(input);
  const header = parseWavHeader(view);
  const downmixToMono = options.downmixToMono !== false;

  const actualDataBytes = Math.min(header.dataSize, Math.max(0, view.byteLength - header.dataOffset));
  const actualTotalFrames = Math.floor(actualDataBytes / header.blockAlign);

  const startFrame = Math.max(
    0,
    Math.min(
      actualTotalFrames,
      options.startFrame !== undefined
        ? Math.floor(options.startFrame)
        : Math.floor((options.startSeconds || 0) * header.sampleRate)
    )
  );

  const defaultMaxFrames =
    options.maxSeconds !== undefined
      ? Math.floor(options.maxSeconds * header.sampleRate)
      : actualTotalFrames - startFrame;
  const maxFrames = options.maxFrames !== undefined ? Math.floor(options.maxFrames) : defaultMaxFrames;
  const framesToRead = Math.max(0, Math.min(actualTotalFrames - startFrame, maxFrames));

  const sliceOffset = view.byteOffset + header.dataOffset + startFrame * header.blockAlign;
  const sliceBytes = framesToRead * header.blockAlign;
  const pcmView = new DataView(view.buffer, sliceOffset, sliceBytes);
  const out = new Float32Array(downmixToMono ? framesToRead : framesToRead * header.channels);
  decodePcmInto(pcmView, header, framesToRead, downmixToMono, out, 0);

  return {
    header,
    samples: out,
    sampleRate: header.sampleRate,
    channels: downmixToMono ? 1 : header.channels,
    sourceChannels: header.channels,
    startFrame,
    frameCount: framesToRead,
    durationSeconds: framesToRead / header.sampleRate,
    truncated: startFrame + framesToRead < actualTotalFrames,
  };
}

/**
 * Browser-safe async chunked WAV reader using Blob.slice().
 * Decodes in small chunks (default ~4 MB) so long 24-bit/96 kHz studio tracks do not spike RAM.
 * @param {Blob} file
 * @param {{ startSeconds?: number, maxSeconds?: number, downmixToMono?: boolean, headerScanBytes?: number, chunkBytes?: number }} [options]
 */
export async function readWavFileWindow(file, options = {}) {
  const headerScanBytes = options.headerScanBytes ?? 262144;
  const headBuf = await file.slice(0, Math.min(file.size, headerScanBytes)).arrayBuffer();
  const header = parseWavHeader(headBuf);
  const downmixToMono = options.downmixToMono !== false;

  const maxDataBytes = Math.min(header.dataSize, Math.max(0, file.size - header.dataOffset));
  const totalFrames = Math.floor(maxDataBytes / header.blockAlign);

  const startFrame = Math.max(
    0,
    Math.min(totalFrames, Math.floor((options.startSeconds || 0) * header.sampleRate))
  );
  // Cap default read window to 10 minutes (600 s) so gigantic multi-hour recordings stay memory-safe
  const maxSeconds = options.maxSeconds ?? 600;
  const maxFrames = Math.floor(maxSeconds * header.sampleRate);
  const framesToRead = Math.max(0, Math.min(totalFrames - startFrame, maxFrames));

  const out = new Float32Array(downmixToMono ? framesToRead : framesToRead * header.channels);
  const targetChunkBytes = Math.max(header.blockAlign * 1024, options.chunkBytes ?? 4 * 1024 * 1024);
  const framesPerChunk = Math.max(1, Math.floor(targetChunkBytes / header.blockAlign));

  let framesRead = 0;
  while (framesRead < framesToRead) {
    const batchFrames = Math.min(framesPerChunk, framesToRead - framesRead);
    const byteStart = header.dataOffset + (startFrame + framesRead) * header.blockAlign;
    const byteEnd = byteStart + batchFrames * header.blockAlign;
    const pcmBuf = await file.slice(byteStart, byteEnd).arrayBuffer();
    const decoded = decodePcmInto(new DataView(pcmBuf), header, batchFrames, downmixToMono, out, framesRead);
    if (decoded <= 0) break;
    framesRead += decoded;
  }

  return {
    header,
    samples: framesRead === framesToRead ? out : out.subarray(0, downmixToMono ? framesRead : framesRead * header.channels),
    sampleRate: header.sampleRate,
    channels: downmixToMono ? 1 : header.channels,
    sourceChannels: header.channels,
    startFrame,
    frameCount: framesRead,
    durationSeconds: framesRead / header.sampleRate,
    truncated: startFrame + framesRead < totalFrames,
  };
}

/**
 * Encode normalized Float32Array/Float64Array PCM samples into a standard WAV Uint8Array.
 * Supports 16-bit PCM, 24-bit PCM, and 32-bit IEEE float.
 * @param {ArrayLike<number>} samples - Interleaved samples if channels > 1
 * @param {{ sampleRate?: number, bitDepth?: 16 | 24 | 32, audioFormat?: 'pcm' | 'float', channels?: number }} [options]
 * @returns {Uint8Array}
 */
export function encodeWav(samples, options = {}) {
  const sampleRate = options.sampleRate ?? 48000;
  const bitDepth = options.bitDepth ?? 24;
  const channels = options.channels ?? 1;
  const audioFormat = options.audioFormat ?? (bitDepth === 32 ? "float" : "pcm");

  if (![16, 24, 32].includes(bitDepth)) {
    throw new Error(`encodeWav supports 16, 24, or 32-bit output (received ${bitDepth})`);
  }
  const bytesPerSample = bitDepth / 8;
  const blockAlign = channels * bytesPerSample;
  const dataSize = samples.length * bytesPerSample;
  const totalSize = 44 + dataSize;

  const buffer = new ArrayBuffer(totalSize);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) bytes[off + i] = str.charCodeAt(i);
  };

  writeStr(0, "RIFF");
  view.setUint32(4, totalSize - 8, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, audioFormat === "float" ? FORMAT_IEEE_FLOAT : FORMAT_PCM, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);

  let p = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    if (audioFormat === "float" && bitDepth === 32) {
      view.setFloat32(p, s, true);
    } else if (bitDepth === 16) {
      const v = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
      view.setInt16(p, Math.max(-32768, Math.min(32767, v)), true);
    } else if (bitDepth === 24) {
      const v = s < 0 ? Math.round(s * 8388608) : Math.round(s * 8388607);
      const clamped = Math.max(-8388608, Math.min(8388607, v));
      view.setUint8(p, clamped & 0xff);
      view.setUint8(p + 1, (clamped >> 8) & 0xff);
      view.setUint8(p + 2, (clamped >> 16) & 0xff);
    } else if (bitDepth === 32) {
      const v = s < 0 ? Math.round(s * 2147483648) : Math.round(s * 2147483647);
      view.setInt32(p, Math.max(-2147483648, Math.min(2147483647, v)), true);
    }
    p += bytesPerSample;
  }

  return bytes;
}
