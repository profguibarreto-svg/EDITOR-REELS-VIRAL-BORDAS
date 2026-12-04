import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isLikelyIsoBmffBuffer,
  extractRotationDegreesFromMatrix,
  selectSampleRangeForTrim,
} from './mp4Demuxer';

test('isLikelyIsoBmffBuffer detects MP4/MOV headers and rejects WebM/EBML', () => {
  // Valid ftyp header: size=20, type='ftyp'
  const mp4 = new Uint8Array([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]).buffer;
  assert.equal(isLikelyIsoBmffBuffer(mp4), true);

  // WebM EBML header: 0x1A 0x45 0xDF 0xA3
  const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81]).buffer;
  assert.equal(isLikelyIsoBmffBuffer(webm), false);

  // Too short
  assert.equal(isLikelyIsoBmffBuffer(new ArrayBuffer(4)), false);
});

test('extractRotationDegreesFromMatrix decodes 0, 90, 180, 270 tkhd matrices accurately', () => {
  const FP = 65536;
  // Identity -> 0°
  assert.equal(extractRotationDegreesFromMatrix([FP, 0, 0, 0, FP, 0, 0, 0, 0x40000000]), 0);
  // 90° CW (iPhone portrait) -> 90°
  assert.equal(extractRotationDegreesFromMatrix([0, FP, 0, -FP, 0, 0, 0, 0, 0x40000000]), 90);
  // 180° -> 180°
  assert.equal(extractRotationDegreesFromMatrix([-FP, 0, 0, 0, -FP, 0, 0, 0, 0x40000000]), 180);
  // 270° CW -> 270°
  assert.equal(extractRotationDegreesFromMatrix([0, -FP, 0, FP, 0, 0, 0, 0, 0x40000000]), 270);
  // Missing matrix -> 0°
  assert.equal(extractRotationDegreesFromMatrix(undefined), 0);
});

test('selectSampleRangeForTrim anchors on preceding keyframe and trims trailing samples', () => {
  // 30fps, keyframe every 30 frames (0, 30, 60, 90)
  const samples = Array.from({ length: 120 }, (_, i) => ({
    type: (i % 30 === 0 ? 'key' : 'delta') as 'key' | 'delta',
    timestampUs: Math.round((i * 1_000_000) / 30),
    durationUs: 33333,
  }));

  // Trim [1.5s .. 2.5s] -> must anchor on keyframe at 1.0s (idx 30) and stop around 2.5s + margin
  const range = selectSampleRangeForTrim(samples, 1.5, 2.5);
  assert.equal(range.startIdx, 30);
  assert.ok(range.endIdx >= 75 && range.endIdx <= 85);

  // Full clip [0 .. 4.0s]
  const full = selectSampleRangeForTrim(samples, 0, 4.0);
  assert.equal(full.startIdx, 0);
  assert.equal(full.endIdx, 119);
});
