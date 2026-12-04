import { VideoCropSettings } from '../types/video';
import { getVideoBlob } from './videoCacheDB';

export interface AnalysisFrame {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface AutoCropDetectionResult {
  cropTop: number;
  cropBottom: number;
  cropLeft: number;
  cropRight: number;
  scale: number;
  positionX: number;
  positionY: number;
  detectedWhiteBorders: boolean;
  detectedDarkBorders: boolean;
  detectedSubtitles: boolean;
  confidence: number; // 0..1
  summary: string;
}

const MAX_CROP_VERTICAL_PCT = 40;
const MAX_CROP_HORIZONTAL_PCT = 35;
const MIN_REMAINING_AXIS_PCT = 35;

interface LineStats {
  whiteRatio: number;
  darkRatio: number;
  avgLuma: number;
  lumaStdDev: number;
  edgeUniform: boolean;
  borderColorMatchRatio: number;
  textStrokeDensity: number;
  brightCaptionRatio: number;
  temporalDiffMean: number;
  temporalStaticRatio: number;
}

function lumaAt(data: Uint8ClampedArray, idx: number): number {
  return 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
}

function chromaAt(data: Uint8ClampedArray, idx: number): number {
  const r = data[idx];
  const g = data[idx + 1];
  const b = data[idx + 2];
  return Math.max(r, g, b) - Math.min(r, g, b);
}

function isWhiteLike(r: number, g: number, b: number): boolean {
  const luma = 0.299 * r + 0.587 * g + 0.114 * b;
  const chroma = Math.max(r, g, b) - Math.min(r, g, b);
  return luma >= 212 && chroma <= 38;
}

function isDarkLike(r: number, g: number, b: number): boolean {
  const luma = 0.299 * r + 0.587 * g + 0.114 * b;
  const chroma = Math.max(r, g, b) - Math.min(r, g, b);
  return luma <= 34 && chroma <= 32;
}

function isCaptionGlyphColor(r: number, g: number, b: number): boolean {
  const luma = 0.299 * r + 0.587 * g + 0.114 * b;
  // Bright white or bright yellow/cyan caption letters
  const isBrightWhite = luma >= 215 && Math.max(r, g, b) - Math.min(r, g, b) <= 45;
  const isBrightYellow = r >= 185 && g >= 165 && b <= 105;
  return isBrightWhite || isBrightYellow;
}

function colorDist(
  r1: number,
  g1: number,
  b1: number,
  r2: number,
  g2: number,
  b2: number
): number {
  return Math.abs(r1 - r2) + Math.abs(g1 - g2) + Math.abs(b1 - b2);
}

/**
 * Computes per-row statistics aggregated across multiple video frames.
 */
function computeRowStats(frames: readonly AnalysisFrame[]): LineStats[] {
  const { width, height } = frames[0];
  const numFrames = frames.length;
  const stats: LineStats[] = new Array(height);

  for (let y = 0; y < height; y++) {
    let whiteCount = 0;
    let darkCount = 0;
    let sumLuma = 0;
    let sumLumaSq = 0;
    let totalPixels = 0;
    let borderEdgeMatch = 0;
    let edgeMatchesBothSides = 0;
    let strokeTransitions = 0;
    let brightCaptionCount = 0;
    let temporalDiffSum = 0;
    let temporalPairs = 0;
    let temporalStaticCount = 0;

    for (let f = 0; f < numFrames; f++) {
      const data = frames[f].data;
      const rowOff = y * width * 4;

      // Reference outer edge pixels (left & right corners of this row)
      const leftIdx = rowOff + Math.min(2, width - 1) * 4;
      const rightIdx = rowOff + Math.max(0, width - 3) * 4;
      const lr = data[leftIdx];
      const lg = data[leftIdx + 1];
      const lb = data[leftIdx + 2];
      const rr = data[rightIdx];
      const rg = data[rightIdx + 1];
      const rb = data[rightIdx + 2];

      const edgesAgree = colorDist(lr, lg, lb, rr, rg, rb) <= 55;
      if (edgesAgree) edgeMatchesBothSides++;

      const refR = (lr + rr) * 0.5;
      const refG = (lg + rg) * 0.5;
      const refB = (lb + rb) * 0.5;

      let prevLuma = lumaAt(data, rowOff);

      for (let x = 0; x < width; x++) {
        const idx = rowOff + x * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;

        if (isWhiteLike(r, g, b)) whiteCount++;
        if (isDarkLike(r, g, b)) darkCount++;
        if (isCaptionGlyphColor(r, g, b)) brightCaptionCount++;
        if (colorDist(r, g, b, refR, refG, refB) <= 52) {
          borderEdgeMatch++;
        }

        sumLuma += luma;
        sumLumaSq += luma * luma;
        totalPixels++;

        if (x > 0 && Math.abs(luma - prevLuma) >= 48) {
          strokeTransitions++;
        }
        prevLuma = luma;

        if (f > 0) {
          const prevData = frames[f - 1].data;
          const tDiff =
            (Math.abs(r - prevData[idx]) +
              Math.abs(g - prevData[idx + 1]) +
              Math.abs(b - prevData[idx + 2])) /
            3;
          temporalDiffSum += tDiff;
          temporalPairs++;
          if (tDiff <= 6) temporalStaticCount++;
        }
      }
    }

    const avgLuma = sumLuma / Math.max(1, totalPixels);
    const variance = Math.max(0, sumLumaSq / Math.max(1, totalPixels) - avgLuma * avgLuma);
    stats[y] = {
      whiteRatio: whiteCount / Math.max(1, totalPixels),
      darkRatio: darkCount / Math.max(1, totalPixels),
      avgLuma,
      lumaStdDev: Math.sqrt(variance),
      edgeUniform: edgeMatchesBothSides / numFrames >= 0.7,
      borderColorMatchRatio: borderEdgeMatch / Math.max(1, totalPixels),
      textStrokeDensity: strokeTransitions / Math.max(1, (width - 1) * numFrames),
      brightCaptionRatio: brightCaptionCount / Math.max(1, totalPixels),
      temporalDiffMean: temporalPairs > 0 ? temporalDiffSum / temporalPairs : 0,
      temporalStaticRatio: temporalPairs > 0 ? temporalStaticCount / temporalPairs : 1,
    };
  }

  return stats;
}

/**
 * Computes per-column statistics inside vertical slice [yStart, yEnd) across all frames.
 */
function computeColStats(
  frames: readonly AnalysisFrame[],
  yStart: number,
  yEnd: number
): LineStats[] {
  const { width } = frames[0];
  const numFrames = frames.length;
  const sliceH = Math.max(1, yEnd - yStart);
  const stats: LineStats[] = new Array(width);

  for (let x = 0; x < width; x++) {
    let whiteCount = 0;
    let darkCount = 0;
    let sumLuma = 0;
    let sumLumaSq = 0;
    let totalPixels = 0;
    let borderEdgeMatch = 0;
    let edgeMatchesBothSides = 0;
    let temporalDiffSum = 0;
    let temporalPairs = 0;
    let temporalStaticCount = 0;

    for (let f = 0; f < numFrames; f++) {
      const data = frames[f].data;
      const topIdx = (yStart * width + x) * 4;
      const botIdx = ((yEnd - 1) * width + x) * 4;
      const tr = data[topIdx];
      const tg = data[topIdx + 1];
      const tb = data[topIdx + 2];
      const br = data[botIdx];
      const bg = data[botIdx + 1];
      const bb = data[botIdx + 2];

      if (colorDist(tr, tg, tb, br, bg, bb) <= 55) {
        edgeMatchesBothSides++;
      }
      const refR = (tr + br) * 0.5;
      const refG = (tg + bg) * 0.5;
      const refB = (tb + bb) * 0.5;

      for (let y = yStart; y < yEnd; y++) {
        const idx = (y * width + x) * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;

        if (isWhiteLike(r, g, b)) whiteCount++;
        if (isDarkLike(r, g, b)) darkCount++;
        if (colorDist(r, g, b, refR, refG, refB) <= 52) {
          borderEdgeMatch++;
        }

        sumLuma += luma;
        sumLumaSq += luma * luma;
        totalPixels++;

        if (f > 0) {
          const prevData = frames[f - 1].data;
          const tDiff =
            (Math.abs(r - prevData[idx]) +
              Math.abs(g - prevData[idx + 1]) +
              Math.abs(b - prevData[idx + 2])) /
            3;
          temporalDiffSum += tDiff;
          temporalPairs++;
          if (tDiff <= 6) temporalStaticCount++;
        }
      }
    }

    const avgLuma = sumLuma / Math.max(1, totalPixels);
    const variance = Math.max(0, sumLumaSq / Math.max(1, totalPixels) - avgLuma * avgLuma);
    stats[x] = {
      whiteRatio: whiteCount / Math.max(1, totalPixels),
      darkRatio: darkCount / Math.max(1, totalPixels),
      avgLuma,
      lumaStdDev: Math.sqrt(variance),
      edgeUniform: edgeMatchesBothSides / numFrames >= 0.7,
      borderColorMatchRatio: borderEdgeMatch / Math.max(1, totalPixels),
      textStrokeDensity: 0,
      brightCaptionRatio: 0,
      temporalDiffMean: temporalPairs > 0 ? temporalDiffSum / temporalPairs : 0,
      temporalStaticRatio: temporalPairs > 0 ? temporalStaticCount / temporalPairs : 1,
    };
  }

  return stats;
}

type BorderRowKind = 'none' | 'white' | 'dark' | 'solid';

function classifyBorderLine(line: LineStats, allowCaptionInsideBar: boolean): BorderRowKind {
  // 1. Pure or text-bearing white/light border (e.g. white meme headers/footers with black text)
  if (line.whiteRatio >= 0.86) {
    return 'white';
  }
  if (allowCaptionInsideBar && line.edgeUniform && line.whiteRatio >= 0.62) {
    return 'white';
  }

  // 2. Pure or subtitle-bearing black/dark letterbox/pillarbox bar
  if (line.darkRatio >= 0.88) {
    return 'dark';
  }
  if (allowCaptionInsideBar && line.edgeUniform && line.darkRatio >= 0.68) {
    return 'dark';
  }

  // 3. Uniform solid colored border (e.g. light gray, beige, dark blue matte)
  if (
    line.edgeUniform &&
    line.lumaStdDev <= 11 &&
    line.borderColorMatchRatio >= 0.9 &&
    line.temporalDiffMean <= 4.5
  ) {
    return 'solid';
  }

  return 'none';
}

/**
 * Checks whether a single row inside the edge subtitle zone looks like a burned-in subtitle/caption
 * or static overlay banner strip compared against the clean interior baseline.
 */
function isSubtitleOrBadgeRow(
  row: LineStats,
  interiorStrokeBaseline: number,
  interiorMotionBaseline: number,
  frames: readonly AnalysisFrame[],
  y: number,
  activeXStart: number,
  activeXEnd: number
): boolean {
  // A) Burned-in caption text row: elevated crisp horizontal strokes + bright text pixels or dark outline
  const strokeSurge =
    row.textStrokeDensity >= Math.max(0.055, interiorStrokeBaseline * 2.2 + 0.025);
  const hasCaptionGlyphs = row.brightCaptionRatio >= 0.025 || row.darkRatio >= 0.12;
  if (strokeSurge && hasCaptionGlyphs) {
    return true;
  }

  // B) Rectangular colored/contrasting badge or subtitle box near the edge (e.g. yellow/red/black/white pill)
  // Detect a localized horizontal run of uniform high-contrast color sitting inside [activeXStart, activeXEnd)
  // with a sharp boundary transition against the surrounding video background.
  const { width } = frames[0];
  const xMin = Math.max(1, activeXStart + 1);
  const xMax = Math.min(width - 1, activeXEnd - 1);
  const activeW = Math.max(1, xMax - xMin);
  if (activeW < 12) return false;

  const numFrames = frames.length;
  let staticBadgeFrames = 0;

  for (let f = 0; f < numFrames; f++) {
    const data = frames[f].data;
    const rowOff = y * width * 4;
    let maxBadgeRun = 0;
    let currRun = 0;
    let runStartX = xMin;
    let runR = 0;
    let runG = 0;
    let runB = 0;
    let boxContrasting = false;

    const finalizeRun = (endX: number) => {
      if (!boxContrasting || currRun < activeW * 0.14 || currRun > activeW * 0.92) return;
      // Verify at least one side of the box has a sharp color boundary against surrounding active video
      let hasSharpSideBoundary = false;
      if (runStartX >= xMin + 2) {
        const outIdx = rowOff + (runStartX - 2) * 4;
        if (colorDist(runR, runG, runB, data[outIdx], data[outIdx + 1], data[outIdx + 2]) >= 105) {
          hasSharpSideBoundary = true;
        }
      }
      if (!hasSharpSideBoundary && endX + 2 < xMax) {
        const outIdx = rowOff + (endX + 2) * 4;
        if (colorDist(runR, runG, runB, data[outIdx], data[outIdx + 1], data[outIdx + 2]) >= 105) {
          hasSharpSideBoundary = true;
        }
      }
      if (hasSharpSideBoundary && currRun > maxBadgeRun) {
        maxBadgeRun = currRun;
      }
    };

    for (let x = xMin; x < xMax; x++) {
      const idx = rowOff + x * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      if (currRun === 0) {
        runStartX = x;
        runR = r;
        runG = g;
        runB = b;
        currRun = 1;
        boxContrasting =
          chromaAt(data, idx) >= 90 || isWhiteLike(r, g, b) || isDarkLike(r, g, b);
      } else if (colorDist(r, g, b, runR, runG, runB) <= 45) {
        currRun++;
      } else {
        finalizeRun(x - 1);
        runStartX = x;
        runR = r;
        runG = g;
        runB = b;
        currRun = 1;
        boxContrasting =
          chromaAt(data, idx) >= 90 || isWhiteLike(r, g, b) || isDarkLike(r, g, b);
      }
    }
    finalizeRun(xMax - 1);

    if (maxBadgeRun >= activeW * 0.14) {
      staticBadgeFrames++;
    }
  }

  if (staticBadgeFrames / numFrames >= 0.75) {
    if (
      numFrames === 1
        ? row.textStrokeDensity >= Math.max(0.025, interiorStrokeBaseline * 1.5)
        : row.temporalDiffMean <= Math.max(9, interiorMotionBaseline * 0.95) ||
          row.textStrokeDensity >= Math.max(0.03, interiorStrokeBaseline * 1.6)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Pure, deterministic multi-frame pixel analyzer for automatic border & subtitle removal.
 * Detects:
 * 1. White / light borders (including meme white bars containing black text)
 * 2. Black / dark letterbox & pillarbox bars (including bars with subtitles)
 * 3. Solid uniform color margins
 * 4. Burned-in subtitles / caption boxes / edge watermark banners at top & bottom
 */
export function analyzeFramesForAutoCrop(
  frames: readonly AnalysisFrame[]
): AutoCropDetectionResult {
  const neutral: AutoCropDetectionResult = {
    cropTop: 0,
    cropBottom: 0,
    cropLeft: 0,
    cropRight: 0,
    scale: 1,
    positionX: 50,
    positionY: 50,
    detectedWhiteBorders: false,
    detectedDarkBorders: false,
    detectedSubtitles: false,
    confidence: 0,
    summary: 'Nenhuma borda branca ou legenda nas extremidades foi detectada.',
  };

  if (!frames || frames.length === 0) return neutral;
  const { width, height } = frames[0];
  if (width < 16 || height < 16) return neutral;

  const rowStats = computeRowStats(frames);

  const maxTopRows = Math.floor((height * MAX_CROP_VERTICAL_PCT) / 100);
  const maxBotRows = Math.floor((height * MAX_CROP_VERTICAL_PCT) / 100);

  let detectedWhiteBorders = false;
  let detectedDarkBorders = false;
  let detectedSubtitles = false;

  // --- STEP 1: Detect Top & Bottom Borders (White, Dark, Solid, and Text-Bearing Meme/Letterbox Bars) ---
  let topBorderRows = 0;
  let topToleranceUsed = 0;
  for (let y = 0; y < maxTopRows; y++) {
    const kind = classifyBorderLine(rowStats[y], true);
    if (kind !== 'none') {
      if (kind === 'white') detectedWhiteBorders = true;
      if (kind === 'dark') detectedDarkBorders = true;
      topBorderRows = y + 1;
      topToleranceUsed = 0;
    } else if (topBorderRows > 0 && topToleranceUsed < 2) {
      // Allow up to 2 thin divider/anti-aliased text rows inside a larger white/dark bar
      const lookaheadEnd = Math.min(maxTopRows - 1, y + 4);
      let resumesBorder = false;
      for (let ly = y + 1; ly <= lookaheadEnd; ly++) {
        if (classifyBorderLine(rowStats[ly], true) !== 'none') {
          resumesBorder = true;
          break;
        }
      }
      if (resumesBorder) {
        topToleranceUsed++;
        topBorderRows = y + 1;
      } else {
        break;
      }
    } else {
      break;
    }
  }

  let botBorderRows = 0;
  let botToleranceUsed = 0;
  for (let offset = 0; offset < maxBotRows; offset++) {
    const y = height - 1 - offset;
    const kind = classifyBorderLine(rowStats[y], true);
    if (kind !== 'none') {
      if (kind === 'white') detectedWhiteBorders = true;
      if (kind === 'dark') detectedDarkBorders = true;
      botBorderRows = offset + 1;
      botToleranceUsed = 0;
    } else if (botBorderRows > 0 && botToleranceUsed < 2) {
      const lookaheadEnd = Math.min(maxBotRows - 1, offset + 4);
      let resumesBorder = false;
      for (let lo = offset + 1; lo <= lookaheadEnd; lo++) {
        if (classifyBorderLine(rowStats[height - 1 - lo], true) !== 'none') {
          resumesBorder = true;
          break;
        }
      }
      if (resumesBorder) {
        botToleranceUsed++;
        botBorderRows = offset + 1;
      } else {
        break;
      }
    } else {
      break;
    }
  }

  // Ensure vertical borders leave a valid core region before inspecting horizontal borders
  if (topBorderRows + botBorderRows > height * ((100 - MIN_REMAINING_AXIS_PCT) / 100)) {
    // Whole frame looks uniform (e.g. blank white/black video) — abort cropping safely
    return neutral;
  }

  // --- STEP 2: Detect Left & Right Borders inside the active vertical window ---
  const activeYStart = Math.min(height - 2, topBorderRows);
  const activeYEnd = Math.max(activeYStart + 2, height - botBorderRows);
  const colStats = computeColStats(frames, activeYStart, activeYEnd);
  const maxSideCols = Math.floor((width * MAX_CROP_HORIZONTAL_PCT) / 100);

  let leftBorderCols = 0;
  for (let x = 0; x < maxSideCols; x++) {
    const kind = classifyBorderLine(colStats[x], false);
    if (kind !== 'none') {
      if (kind === 'white') detectedWhiteBorders = true;
      if (kind === 'dark') detectedDarkBorders = true;
      leftBorderCols = x + 1;
    } else {
      break;
    }
  }

  let rightBorderCols = 0;
  for (let offset = 0; offset < maxSideCols; offset++) {
    const x = width - 1 - offset;
    const kind = classifyBorderLine(colStats[x], false);
    if (kind !== 'none') {
      if (kind === 'white') detectedWhiteBorders = true;
      if (kind === 'dark') detectedDarkBorders = true;
      rightBorderCols = offset + 1;
    } else {
      break;
    }
  }

  if (leftBorderCols + rightBorderCols > width * ((100 - MIN_REMAINING_AXIS_PCT) / 100)) {
    leftBorderCols = 0;
    rightBorderCols = 0;
  }

  // --- STEP 3: Detect Burned-In Subtitles / Caption Banners / Edge Watermarks ---
  // Compute clean interior baseline from middle 40% of the active vertical region
  const activeH = activeYEnd - activeYStart;
  const midStart = activeYStart + Math.floor(activeH * 0.3);
  const midEnd = activeYStart + Math.ceil(activeH * 0.7);
  const midStrokes: number[] = [];
  const midMotions: number[] = [];
  for (let y = midStart; y < midEnd; y++) {
    midStrokes.push(rowStats[y].textStrokeDensity);
    midMotions.push(rowStats[y].temporalDiffMean);
  }
  midStrokes.sort((a, b) => a - b);
  midMotions.sort((a, b) => a - b);
  const interiorStrokeBaseline =
    midStrokes.length > 0 ? midStrokes[Math.floor(midStrokes.length * 0.5)] : 0.02;
  const interiorMotionBaseline =
    midMotions.length > 0 ? midMotions[Math.floor(midMotions.length * 0.5)] : 0;

  const activeXStart = leftBorderCols;
  const activeXEnd = width - rightBorderCols;

  // Scan bottom subtitle zone (up to 18% of active height inward from activeYEnd)
  let subtitleBotExtraRows = 0;
  const maxSubBotRows = Math.min(
    Math.floor(activeH * 0.18),
    Math.max(0, maxBotRows - botBorderRows)
  );
  if (maxSubBotRows >= 4) {
    let flaggedCount = 0;
    let highestFlaggedOffset = -1;
    let consecutiveCleanAfterFlag = 0;

    for (let off = 0; off < maxSubBotRows; off++) {
      const y = activeYEnd - 1 - off;
      const flagged = isSubtitleOrBadgeRow(
        rowStats[y],
        interiorStrokeBaseline,
        interiorMotionBaseline,
        frames,
        y,
        activeXStart,
        activeXEnd
      );
      if (flagged) {
        flaggedCount++;
        highestFlaggedOffset = off;
        consecutiveCleanAfterFlag = 0;
      } else if (flaggedCount > 0) {
        consecutiveCleanAfterFlag++;
        // Once we have a clean buffer above the subtitle band, stop scanning deeper into the subject
        if (consecutiveCleanAfterFlag >= Math.max(4, Math.round(height * 0.03))) {
          break;
        }
      }
    }

    // Require a real multi-row band (at least ~1.8% of height / >= 3 rows) to avoid single-line noise
    const minBandRows = Math.max(3, Math.round(height * 0.018));
    if (flaggedCount >= minBandRows && highestFlaggedOffset >= 0) {
      subtitleBotExtraRows = highestFlaggedOffset + 1;
      detectedSubtitles = true;
    }
  }

  // Scan top watermark / top-caption zone (up to 11% of active height inward from activeYStart)
  let subtitleTopExtraRows = 0;
  const maxSubTopRows = Math.min(
    Math.floor(activeH * 0.11),
    Math.max(0, maxTopRows - topBorderRows)
  );
  if (maxSubTopRows >= 4) {
    let flaggedCount = 0;
    let deepestFlaggedOffset = -1;
    let consecutiveCleanAfterFlag = 0;

    for (let off = 0; off < maxSubTopRows; off++) {
      const y = activeYStart + off;
      const flagged = isSubtitleOrBadgeRow(
        rowStats[y],
        interiorStrokeBaseline,
        interiorMotionBaseline,
        frames,
        y,
        activeXStart,
        activeXEnd
      );
      if (flagged) {
        flaggedCount++;
        deepestFlaggedOffset = off;
        consecutiveCleanAfterFlag = 0;
      } else if (flaggedCount > 0) {
        consecutiveCleanAfterFlag++;
        if (consecutiveCleanAfterFlag >= Math.max(4, Math.round(height * 0.03))) {
          break;
        }
      }
    }

    const minBandRows = Math.max(3, Math.round(height * 0.018));
    if (flaggedCount >= minBandRows && deepestFlaggedOffset >= 0) {
      subtitleTopExtraRows = deepestFlaggedOffset + 1;
      detectedSubtitles = true;
    }
  }

  // --- STEP 4: Convert pixel counts to clean integer percentages with anti-fringe safety margin ---
  const toSafePct = (px: number, total: number, maxPct: number, extraMargin = 1): number => {
    if (px <= 0) return 0;
    const rawPct = (px / total) * 100;
    // Ignore tiny < 1.2% edge artifacts unless paired with real border
    if (rawPct < 1.2) return 0;
    // Add anti-fringe buffer (+1% for clean borders, +2% when removing subtitle/watermark boxes)
    return Math.min(maxPct, Math.ceil(rawPct + extraMargin));
  };

  let cropTop = toSafePct(
    topBorderRows + subtitleTopExtraRows,
    height,
    MAX_CROP_VERTICAL_PCT,
    subtitleTopExtraRows > 0 ? 2 : 1
  );
  let cropBottom = toSafePct(
    botBorderRows + subtitleBotExtraRows,
    height,
    MAX_CROP_VERTICAL_PCT,
    subtitleBotExtraRows > 0 ? 2 : 1
  );
  let cropLeft = toSafePct(leftBorderCols, width, MAX_CROP_HORIZONTAL_PCT, 1);
  let cropRight = toSafePct(rightBorderCols, width, MAX_CROP_HORIZONTAL_PCT, 1);

  // Final guard: never leave less than MIN_REMAINING_AXIS_PCT on either axis
  if (cropTop + cropBottom > 100 - MIN_REMAINING_AXIS_PCT) {
    const ratio = (100 - MIN_REMAINING_AXIS_PCT) / (cropTop + cropBottom);
    cropTop = Math.floor(cropTop * ratio);
    cropBottom = Math.floor(cropBottom * ratio);
  }
  if (cropLeft + cropRight > 100 - MIN_REMAINING_AXIS_PCT) {
    const ratio = (100 - MIN_REMAINING_AXIS_PCT) / (cropLeft + cropRight);
    cropLeft = Math.floor(cropLeft * ratio);
    cropRight = Math.floor(cropRight * ratio);
  }

  const totalRemoved = cropTop + cropBottom + cropLeft + cropRight;
  if (totalRemoved === 0) {
    return neutral;
  }

  const reasons: string[] = [];
  if (detectedWhiteBorders) reasons.push('bordas brancas');
  if (detectedDarkBorders) reasons.push('barras escuras');
  if (detectedSubtitles) reasons.push('legendas/tarjas');
  if (reasons.length === 0) reasons.push('bordas externas');

  const summary = `Detectado e removido (${reasons.join(' + ')}): Topo ${cropTop}% · Base ${cropBottom}% · Esq ${cropLeft}% · Dir ${cropRight}%. Vídeo centralizado.`;

  return {
    cropTop,
    cropBottom,
    cropLeft,
    cropRight,
    scale: 1,
    positionX: 50,
    positionY: 50,
    detectedWhiteBorders,
    detectedDarkBorders,
    detectedSubtitles,
    confidence: Math.min(1, 0.65 + (totalRemoved >= 10 ? 0.3 : 0.15)),
    summary,
  };
}

/**
 * Samples representative frames from a video URL/Blob on a lightweight offscreen canvas
 * and runs automatic border + subtitle detection without mutating the live preview player.
 */
export async function detectAutoCropForVideo(params: {
  videoId?: string;
  url?: string;
  file?: File | null;
  originalCached?: boolean;
  startTime?: number;
  endTime?: number;
  duration?: number;
}): Promise<AutoCropDetectionResult> {
  let resolvedUrl = params.url || '';
  let ownedTempUrl: string | null = null;

  if (!resolvedUrl) {
    const blob =
      params.file ||
      (params.videoId && params.originalCached
        ? await getVideoBlob(params.videoId, 'original')
        : null);
    if (blob) {
      ownedTempUrl = URL.createObjectURL(blob);
      resolvedUrl = ownedTempUrl;
    }
  }

  if (!resolvedUrl) {
    throw new Error('Vídeo indisponível para análise automática de bordas.');
  }

  const tempVideo = document.createElement('video');
  tempVideo.crossOrigin = 'anonymous';
  tempVideo.muted = true;
  tempVideo.playsInline = true;
  tempVideo.preload = 'auto';

  const cleanup = () => {
    tempVideo.onloadedmetadata = null;
    tempVideo.onseeked = null;
    tempVideo.onerror = null;
    try {
      tempVideo.pause();
      tempVideo.removeAttribute('src');
      tempVideo.load();
    } catch {
      // ignore
    }
    if (ownedTempUrl) {
      try {
        URL.revokeObjectURL(ownedTempUrl);
      } catch {
        // ignore
      }
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('Tempo limite ao carregar vídeo para análise de bordas.')),
        12000
      );
      tempVideo.onloadedmetadata = () => {
        clearTimeout(timeout);
        resolve();
      };
      tempVideo.onerror = () => {
        clearTimeout(timeout);
        reject(new Error('Não foi possível decodificar o vídeo para análise de bordas.'));
      };
      tempVideo.src = resolvedUrl;
    });

    const videoW = tempVideo.videoWidth;
    const videoH = tempVideo.videoHeight;
    const videoDur =
      Number.isFinite(tempVideo.duration) && tempVideo.duration > 0.05
        ? tempVideo.duration
        : params.duration || 1;

    if (videoW <= 0 || videoH <= 0) {
      throw new Error('Dimensões de vídeo inválidas para análise.');
    }

    const trimStart = Math.max(0, Math.min(params.startTime ?? 0, Math.max(0, videoDur - 0.1)));
    const trimEnd =
      params.endTime && params.endTime > trimStart
        ? Math.min(params.endTime, videoDur)
        : videoDur;
    const span = Math.max(0.05, trimEnd - trimStart);

    // Downscale cleanly to max 220px for ~1-2ms pixel analysis per sampled frame
    const maxDim = 220;
    const scaleFactor = Math.min(1, maxDim / Math.max(videoW, videoH));
    const sampleW = Math.max(32, Math.round(videoW * scaleFactor));
    const sampleH = Math.max(32, Math.round(videoH * scaleFactor));

    const canvas = document.createElement('canvas');
    canvas.width = sampleW;
    canvas.height = sampleH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error('Contexto Canvas 2D indisponível para análise automática.');
    }

    const fractions = span >= 0.6 ? [0.12, 0.32, 0.52, 0.72, 0.88] : [0.2, 0.5, 0.8];
    const frames: AnalysisFrame[] = [];

    for (const frac of fractions) {
      const targetTime = Math.max(0, Math.min(videoDur - 0.02, trimStart + span * frac));
      await new Promise<void>((resolveSeek) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(t);
          tempVideo.onseeked = null;
          resolveSeek();
        };
        const t = setTimeout(finish, 1500);
        tempVideo.onseeked = finish;
        try {
          tempVideo.currentTime = targetTime;
        } catch {
          finish();
        }
      });

      ctx.clearRect(0, 0, sampleW, sampleH);
      ctx.drawImage(tempVideo, 0, 0, sampleW, sampleH);
      const imgData = ctx.getImageData(0, 0, sampleW, sampleH);
      frames.push({
        width: sampleW,
        height: sampleH,
        data: imgData.data,
      });
    }

    return analyzeFramesForAutoCrop(frames);
  } finally {
    cleanup();
  }
}

/**
 * Helper to apply an AutoCropDetectionResult cleanly onto a VideoCropSettings partial update.
 */
export function buildCropPatchFromDetection(
  result: AutoCropDetectionResult
): Partial<VideoCropSettings> {
  return {
    autoDetectCrop: true,
    cropTop: result.cropTop,
    cropBottom: result.cropBottom,
    cropLeft: result.cropLeft,
    cropRight: result.cropRight,
    scale: result.scale,
    positionX: result.positionX,
    positionY: result.positionY,
  };
}
