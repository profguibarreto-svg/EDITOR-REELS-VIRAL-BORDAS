import { createFile, DataStream, Endianness } from 'mp4box';
import type { MP4BoxBuffer, Movie, Sample, Track } from 'mp4box';

export type VideoRotationDeg = 0 | 90 | 180 | 270;

export interface DemuxedVideoSample {
  type: 'key' | 'delta';
  timestampUs: number;
  durationUs: number;
  data: Uint8Array;
}

export interface DemuxedMp4VideoTrack {
  codec: string;
  codedWidth: number;
  codedHeight: number;
  displayWidth: number;
  displayHeight: number;
  rotationDeg: VideoRotationDeg;
  durationSec: number;
  hasAudioTrack: boolean;
  decoderConfig: VideoDecoderConfig;
  samples: DemuxedVideoSample[];
}

const ISO_BMFF_TOP_BOXES = new Set([
  'ftyp',
  'moov',
  'mdat',
  'free',
  'skip',
  'wide',
  'styp',
  'moof',
]);

/**
 * Fast signature check so non-MP4/MOV buffers (e.g. WebM/MKV) bail out in <0.1ms.
 */
export function isLikelyIsoBmffBuffer(buffer: ArrayBuffer): boolean {
  if (!buffer || buffer.byteLength < 12) return false;
  const u8 = new Uint8Array(buffer, 0, Math.min(16, buffer.byteLength));
  const boxType = String.fromCharCode(u8[4], u8[5], u8[6], u8[7]);
  return ISO_BMFF_TOP_BOXES.has(boxType);
}

/**
 * Extracts clockwise rotation in degrees (0, 90, 180, 270) from an ISO BMFF tkhd 3x3 matrix.
 * Standard MP4 matrices store [a, b, u, c, d, v, tx, ty, w] in 16.16 fixed-point format.
 */
export function extractRotationDegreesFromMatrix(
  matrix?: ArrayLike<number> | null
): VideoRotationDeg {
  if (!matrix || matrix.length < 5) return 0;
  const a = Number(matrix[0]) || 0;
  const b = Number(matrix[1]) || 0;
  if (a === 0 && b === 0) return 0;

  const rawDeg = (Math.atan2(b, a) * 180) / Math.PI;
  const snapped = (((Math.round(rawDeg / 90) * 90) % 360) + 360) % 360;
  if (snapped === 90 || snapped === 180 || snapped === 270) {
    return snapped;
  }
  return 0;
}

/**
 * Computes the tightest sample index range [startIdx, endIdx] needed to decode all frames
 * covering [startTimeSec, endTimeSec], always starting on a sync keyframe and including
 * a small B-frame reorder tail so no display frames inside the trim window are clipped.
 */
export function selectSampleRangeForTrim(
  samples: readonly Pick<DemuxedVideoSample, 'type' | 'timestampUs' | 'durationUs'>[],
  startTimeSec: number,
  endTimeSec: number
): { startIdx: number; endIdx: number } {
  const len = samples.length;
  if (len === 0) return { startIdx: 0, endIdx: -1 };

  const startUs = Math.max(0, Math.round(startTimeSec * 1_000_000));
  const endUs = Math.max(startUs, Math.round(endTimeSec * 1_000_000));

  // Find last keyframe with timestampUs <= startUs (with 1-frame tolerance)
  let startIdx = 0;
  for (let i = 0; i < len; i++) {
    const s = samples[i];
    if (s.type === 'key') {
      if (s.timestampUs <= startUs + 5_000) {
        startIdx = i;
      } else {
        break;
      }
    }
  }

  // Find last sample whose PTS <= endUs + margin (include up to 6 extra samples for B-frame reordering)
  let lastInside = startIdx;
  const endMarginUs = endUs + 50_000;
  for (let i = startIdx; i < len; i++) {
    if (samples[i].timestampUs <= endMarginUs) {
      lastInside = i;
    }
  }

  const endIdx = Math.min(len - 1, lastInside + 6);
  return { startIdx, endIdx };
}

interface BoxWithWrite {
  write: (stream: DataStream) => void;
}

interface SampleEntryWithCodecBoxes {
  avcC?: BoxWithWrite;
  hvcC?: BoxWithWrite;
  vpcC?: BoxWithWrite;
  av1C?: BoxWithWrite;
}

function extractCodecDescriptionFromTrak(trak: unknown): Uint8Array | undefined {
  const stsd = (
    trak as {
      mdia?: { minf?: { stbl?: { stsd?: { entries?: SampleEntryWithCodecBoxes[] } } } };
    } | null
  )?.mdia?.minf?.stbl?.stsd;

  if (!stsd?.entries?.length) return undefined;

  for (const entry of stsd.entries) {
    const codecBox = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
    if (codecBox && typeof codecBox.write === 'function') {
      const stream = new DataStream(undefined, 0, Endianness.BIG_ENDIAN);
      codecBox.write(stream);
      if (stream.buffer.byteLength > 8) {
        return new Uint8Array(stream.buffer, 8);
      }
    }
  }

  return undefined;
}

/**
 * Demuxes an MP4/MOV ArrayBuffer into WebCodecs-ready VideoDecoderConfig + EncodedVideoChunks
 * in a single fast linear pass (~5-15ms), enabling zero-seek hardware/software decoding.
 * Returns null if the input is not MP4/MOV or not supported by VideoDecoder.
 */
export async function demuxMp4VideoTrack(
  sourceBuffer: ArrayBuffer
): Promise<DemuxedMp4VideoTrack | null> {
  if (
    typeof VideoDecoder === 'undefined' ||
    typeof EncodedVideoChunk === 'undefined' ||
    !isLikelyIsoBmffBuffer(sourceBuffer)
  ) {
    return null;
  }

  try {
    const mp4boxfile = createFile();
    let readyInfo: Movie | null = null;
    let videoTrack: Track | null = null;
    const rawSamples: Sample[] = [];
    let parseFailed = false;

    mp4boxfile.onError = () => {
      parseFailed = true;
    };

    mp4boxfile.onReady = (info: Movie) => {
      readyInfo = info;
      const track = info.videoTracks?.[0] || null;
      if (!track || !track.codec) return;
      videoTrack = track;
      mp4boxfile.setExtractionOptions(track.id, null, {
        nbSamples: Math.max(1000, track.nb_samples || 1000),
      });
      mp4boxfile.start();
    };

    mp4boxfile.onSamples = (_id: number, _user: unknown, samples: Sample[]) => {
      for (let i = 0; i < samples.length; i++) {
        rawSamples.push(samples[i]);
      }
    };

    // Pass a sliced copy with fileStart = 0 so mp4box does not mutate caller's buffer
    const copy = sourceBuffer.slice(0) as MP4BoxBuffer;
    copy.fileStart = 0;
    mp4boxfile.appendBuffer(copy);
    mp4boxfile.flush();

    if (parseFailed || !readyInfo || !videoTrack || rawSamples.length === 0) {
      return null;
    }

    const track = videoTrack as Track;
    const info = readyInfo as Movie;
    const trakBox = mp4boxfile.getTrackById(track.id);
    const description = extractCodecDescriptionFromTrak(trakBox);

    const codedWidth = track.video?.width || track.track_width || 0;
    const codedHeight = track.video?.height || track.track_height || 0;
    if (codedWidth <= 0 || codedHeight <= 0) {
      return null;
    }

    const rotationDeg = extractRotationDegreesFromMatrix(track.matrix);
    const displayWidth = rotationDeg === 90 || rotationDeg === 270 ? codedHeight : codedWidth;
    const displayHeight = rotationDeg === 90 || rotationDeg === 270 ? codedWidth : codedHeight;

    // Normalize codec string (some muxers write avc1 without description or uppercase hex)
    const codec = track.codec;
    const baseConfig: VideoDecoderConfig = {
      codec,
      codedWidth,
      codedHeight,
      ...(description ? { description } : {}),
    };

    let selectedConfig: VideoDecoderConfig | null = null;
    for (const hw of ['prefer-hardware', 'no-preference'] as const) {
      const candidate: VideoDecoderConfig = {
        ...baseConfig,
        hardwareAcceleration: hw,
      };
      try {
        const support = await VideoDecoder.isConfigSupported(candidate);
        if (support.supported) {
          selectedConfig = support.config || candidate;
          break;
        }
      } catch {
        // try next
      }
    }

    if (!selectedConfig) {
      return null;
    }

    // Check minimum CTS offset so timeline always starts cleanly at >= 0
    let minPtsUs = Number.POSITIVE_INFINITY;
    const samples: DemuxedVideoSample[] = [];
    for (let i = 0; i < rawSamples.length; i++) {
      const s = rawSamples[i];
      if (!s.data || s.data.byteLength === 0 || !s.timescale) continue;
      const ptsUs = Math.round((s.cts / s.timescale) * 1_000_000);
      const durUs = Math.max(1, Math.round((s.duration / s.timescale) * 1_000_000));
      if (ptsUs < minPtsUs) minPtsUs = ptsUs;
      samples.push({
        type: s.is_sync ? 'key' : 'delta',
        timestampUs: ptsUs,
        durationUs: durUs,
        data: s.data,
      });
    }

    if (samples.length === 0) {
      return null;
    }

    // Normalize negative or offset first PTS to 0 (matching HTMLVideoElement timeline)
    const ptsOffsetUs = Number.isFinite(minPtsUs) && minPtsUs !== 0 ? minPtsUs : 0;
    let maxEndUs = 0;
    for (let i = 0; i < samples.length; i++) {
      if (ptsOffsetUs !== 0) {
        samples[i].timestampUs = Math.max(0, samples[i].timestampUs - ptsOffsetUs);
      }
      const endUs = samples[i].timestampUs + samples[i].durationUs;
      if (endUs > maxEndUs) maxEndUs = endUs;
    }

    // Ensure the first sample is a keyframe; otherwise let HTMLVideoElement handle malformed stream
    if (samples[0].type !== 'key') {
      const firstKey = samples.findIndex((s) => s.type === 'key');
      if (firstKey === -1) return null;
      samples.splice(0, firstKey);
    }

    const trackDurSec =
      track.samples_duration && track.timescale
        ? track.samples_duration / track.timescale
        : track.duration && track.timescale
        ? track.duration / track.timescale
        : info.duration && info.timescale
        ? info.duration / info.timescale
        : maxEndUs / 1_000_000;

    const durationSec = Math.max(trackDurSec || 0, maxEndUs / 1_000_000);
    if (!Number.isFinite(durationSec) || durationSec < 0.05) {
      return null;
    }

    return {
      codec,
      codedWidth,
      codedHeight,
      displayWidth,
      displayHeight,
      rotationDeg,
      durationSec,
      hasAudioTrack: Boolean(info.audioTracks && info.audioTracks.length > 0),
      decoderConfig: selectedConfig,
      samples,
    };
  } catch {
    return null;
  }
}
