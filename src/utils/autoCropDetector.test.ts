import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeFramesForAutoCrop,
  type AnalysisFrame,
} from './autoCropDetector';

function makeFrame(
  width: number,
  height: number,
  painter: (x: number, y: number, f: number) => [number, number, number],
  frameIndex = 0
): AnalysisFrame {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = painter(x, y, frameIndex);
      const idx = (y * width + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
    }
  }
  return { width, height, data };
}

function colorfulMovingScene(x: number, y: number, f: number): [number, number, number] {
  const shift = f * 17;
  const r = Math.round(90 + 70 * Math.sin((x + shift) * 0.08) * Math.cos(y * 0.05));
  const g = Math.round(110 + 60 * Math.cos((y - shift) * 0.07));
  const b = Math.round(130 + 65 * Math.sin((x + y + shift) * 0.04));
  return [
    Math.max(20, Math.min(220, r)),
    Math.max(20, Math.min(220, g)),
    Math.max(20, Math.min(220, b)),
  ];
}

test('detects pure white borders on all 4 sides and centers video', () => {
  const w = 120;
  const h = 200;
  const frames = [0, 1, 2].map((f) =>
    makeFrame(
      w,
      h,
      (x, y) => {
        // 20% top, 15% bottom, 10% left, 10% right pure white border
        if (y < 40 || y >= 170 || x < 12 || x >= 108) {
          return [250, 250, 250];
        }
        return colorfulMovingScene(x, y, f);
      },
      f
    )
  );

  const res = analyzeFramesForAutoCrop(frames);
  assert.equal(res.detectedWhiteBorders, true);
  assert.ok(res.cropTop >= 20 && res.cropTop <= 23, `Expected cropTop ~21%, got ${res.cropTop}`);
  assert.ok(res.cropBottom >= 15 && res.cropBottom <= 18, `Expected cropBottom ~16%, got ${res.cropBottom}`);
  assert.ok(res.cropLeft >= 10 && res.cropLeft <= 13, `Expected cropLeft ~11%, got ${res.cropLeft}`);
  assert.ok(res.cropRight >= 10 && res.cropRight <= 13, `Expected cropRight ~11%, got ${res.cropRight}`);
  assert.equal(res.positionX, 50);
  assert.equal(res.positionY, 50);
  assert.equal(res.scale, 1);
});

test('detects white meme bars containing dark caption text at top and bottom', () => {
  const w = 120;
  const h = 200;
  const frames = [0, 1, 2].map((f) =>
    makeFrame(
      w,
      h,
      (x, y) => {
        // Top 22% white meme header with dark text strokes in rows 14..32
        if (y < 44) {
          const isText = y >= 14 && y <= 32 && x >= 18 && x <= 102 && (x % 5 === 0 || x % 5 === 1);
          return isText ? [18, 18, 22] : [248, 248, 248];
        }
        // Bottom 16% white footer with dark handle text in rows 176..188
        if (y >= 168) {
          const isText = y >= 176 && y <= 188 && x >= 24 && x <= 96 && x % 4 === 0;
          return isText ? [20, 20, 20] : [246, 246, 246];
        }
        return colorfulMovingScene(x, y, f);
      },
      f
    )
  );

  const res = analyzeFramesForAutoCrop(frames);
  assert.equal(res.detectedWhiteBorders, true);
  assert.ok(res.cropTop >= 22 && res.cropTop <= 25, `Expected cropTop ~23%, got ${res.cropTop}`);
  assert.ok(res.cropBottom >= 16 && res.cropBottom <= 19, `Expected cropBottom ~17%, got ${res.cropBottom}`);
  assert.equal(res.cropLeft, 0);
  assert.equal(res.cropRight, 0);
});

test('detects black letterbox bars with white/yellow subtitles inside', () => {
  const w = 120;
  const h = 200;
  const frames = [0, 1, 2].map((f) =>
    makeFrame(
      w,
      h,
      (x, y) => {
        if (y < 36) return [8, 8, 10];
        if (y >= 160) {
          // Yellow subtitle letters inside bottom black letterbox
          const isSub = y >= 172 && y <= 186 && x >= 22 && x <= 98 && x % 4 === 0;
          return isSub ? [250, 225, 40] : [10, 10, 12];
        }
        return colorfulMovingScene(x, y, f);
      },
      f
    )
  );

  const res = analyzeFramesForAutoCrop(frames);
  assert.equal(res.detectedDarkBorders, true);
  assert.ok(res.cropTop >= 18 && res.cropTop <= 21, `Expected cropTop ~19%, got ${res.cropTop}`);
  assert.ok(res.cropBottom >= 20 && res.cropBottom <= 23, `Expected cropBottom ~21%, got ${res.cropBottom}`);
});

test('detects burned-in subtitle banner at bottom and static watermark badge at top over full-bleed video', () => {
  const w = 120;
  const h = 200;
  const frames = [0, 1, 2, 3].map((f) =>
    makeFrame(
      w,
      h,
      (x, y) => {
        // Top red watermark badge (rows 3..10, cols 4..42)
        if (y >= 3 && y <= 10 && x >= 4 && x <= 42) {
          const isLetter = y >= 5 && y <= 8 && x >= 8 && x <= 38 && x % 3 === 0;
          return isLetter ? [255, 255, 255] : [235, 50, 50];
        }
        // Bottom yellow subtitle box (rows 185..195, cols 14..106)
        if (y >= 185 && y <= 195 && x >= 14 && x <= 106) {
          const isLetter = y >= 188 && y <= 192 && x >= 20 && x <= 100 && x % 3 === 0;
          return isLetter ? [15, 15, 15] : [240, 200, 20];
        }
        return colorfulMovingScene(x, y, f);
      },
      f
    )
  );

  const res = analyzeFramesForAutoCrop(frames);
  assert.equal(res.detectedSubtitles, true);
  assert.ok(res.cropTop >= 5 && res.cropTop <= 12, `Expected cropTop to cover top badge (~6-10%), got ${res.cropTop}`);
  assert.ok(res.cropBottom >= 7 && res.cropBottom <= 14, `Expected cropBottom to cover bottom subtitle (~8-12%), got ${res.cropBottom}`);
  assert.equal(res.cropLeft, 0);
  assert.equal(res.cropRight, 0);
});

test('returns zero crop on clean full-bleed video with no borders or subtitles', () => {
  const w = 120;
  const h = 200;
  const frames = [0, 1, 2].map((f) =>
    makeFrame(w, h, (x, y) => colorfulMovingScene(x, y, f), f)
  );

  const res = analyzeFramesForAutoCrop(frames);
  assert.equal(res.cropTop, 0);
  assert.equal(res.cropBottom, 0);
  assert.equal(res.cropLeft, 0);
  assert.equal(res.cropRight, 0);
  assert.equal(res.detectedWhiteBorders, false);
  assert.equal(res.detectedSubtitles, false);
});

test('never over-crops an entirely uniform white/blank frame', () => {
  const w = 100;
  const h = 160;
  const frames = [0, 1].map((f) =>
    makeFrame(w, h, () => [252, 252, 252], f)
  );

  const res = analyzeFramesForAutoCrop(frames);
  assert.equal(res.cropTop, 0);
  assert.equal(res.cropBottom, 0);
  assert.equal(res.cropLeft, 0);
  assert.equal(res.cropRight, 0);
});

test('detects solid colored top watermark and bottom subtitle badge even when text softens after downscaling', () => {
  const w = 124;
  const h = 220;
  const frames = [0, 1, 2, 3].map((f) =>
    makeFrame(
      w,
      h,
      (x, y) => {
        // Red top-left watermark strip (rows 4..11, cols 4..42 — ~30% width, ~3.2% height)
        if (y >= 4 && y <= 11 && x >= 4 && x <= 42) {
          return [235, 58, 58];
        }
        // Yellow bottom-left subtitle box (rows 209..216, cols 4..48 — ~35% width, ~3.2% height)
        if (y >= 209 && y <= 216 && x >= 4 && x <= 48) {
          return [234, 180, 12];
        }
        return colorfulMovingScene(x, y, f);
      },
      f
    )
  );

  const res = analyzeFramesForAutoCrop(frames);
  assert.equal(res.detectedSubtitles, true);
  assert.ok(res.cropTop >= 6 && res.cropTop <= 10, `Expected cropTop ~7-8%, got ${res.cropTop}`);
  assert.ok(res.cropBottom >= 6 && res.cropBottom <= 10, `Expected cropBottom ~7-8%, got ${res.cropBottom}`);
});

