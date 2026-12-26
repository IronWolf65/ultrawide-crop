export interface Bars {
  readonly top: number;
  readonly bottom: number;
  readonly left?: number;
  readonly right?: number;
}

export const NO_BARS: Bars = Object.freeze({ top: 0, bottom: 0, left: 0, right: 0 });

export const DEFAULT_BLACK_LUMA = 24;
const MIN_CONTENT_FRACTION = 0.15;
const MIN_CROP_FRACTION = 0.01;
const ROW_ZONES = 8;
const ZONE_BRIGHT_FRACTION = 0.005;
// True letterbox bars are neutral black; tinted dark pixels (e.g. dark teal UI) are picture.
const BLACK_CHROMA_TOLERANCE = 8;
// A crop edge whose first picture rows are nearly all dark is ambiguous: the
// "bar" may be an almost-black scene. Such candidates need temporal confirmation
// and must produce an active aspect plausible for the current viewport.
const BOUNDARY_BAND_ROWS = 3;
const HEAVY_BOUNDARY_PICTURE_FRACTION = 0.05;
const STANDARD_MAX_ACTIVE_ASPECT = 2.6;
const VIEWPORT_ASPECT_TOLERANCE = 1.05;
const SAMPLE_TOLERANCE = 0.004;
const CHANGE_TOLERANCE = 0.01;
export const DEFAULT_SETTLE_MS = 600;
const MIN_SETTLE_SAMPLES = 3;

interface RowInfo {
  readonly data: Uint8ClampedArray;
  readonly width: number;
}

function pixelIsPicture(r: number, g: number, b: number, blackLuma: number): boolean {
  const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const chroma = Math.max(r, g, b) - Math.min(r, g, b);
  return luma > blackLuma || chroma > BLACK_CHROMA_TOLERANCE;
}

function rowIsBlack(row: RowInfo, y: number, blackLuma: number): boolean {
  // Each horizontal zone may tolerate a few bright pixels (noise), but a small
  // bright patch inside any single zone marks the row as picture, not a bar.
  const zoneSize: number[] = new Array(ROW_ZONES).fill(0);
  const offsets = new Uint16Array(ROW_ZONES);
  const remaining = new Uint16Array(ROW_ZONES);
  for (let zone = 0; zone < ROW_ZONES; zone += 1) {
    const from = Math.floor((zone * row.width) / ROW_ZONES);
    const to = Math.floor(((zone + 1) * row.width) / ROW_ZONES);
    offsets[zone] = from;
    zoneSize[zone] = to - from;
    remaining[zone] = Math.max(1, Math.floor((to - from) * ZONE_BRIGHT_FRACTION)) + 1;
  }
  for (let zone = 0; zone < ROW_ZONES; zone += 1) {
    if (zoneSize[zone] <= 0) continue;
    const start = (y * row.width + offsets[zone]) * 4;
    const end = start + zoneSize[zone] * 4;
    for (let i = start; i < end; i += 4) {
      if (pixelIsPicture(row.data[i], row.data[i + 1], row.data[i + 2], blackLuma) && --remaining[zone] === 0) {
        return false;
      }
    }
  }
  return true;
}

function colIsBlack(row: RowInfo, x: number, fromY: number, toY: number, blackLuma: number): boolean {
  const span = toY - fromY;
  for (let zone = 0; zone < ROW_ZONES; zone += 1) {
    const from = fromY + Math.floor((zone * span) / ROW_ZONES);
    const to = fromY + Math.floor(((zone + 1) * span) / ROW_ZONES);
    if (to <= from) continue;
    let remaining = Math.max(1, Math.floor((to - from) * ZONE_BRIGHT_FRACTION)) + 1;
    for (let y = from; y < to; y += 1) {
      const i = (y * row.width + x) * 4;
      if (pixelIsPicture(row.data[i], row.data[i + 1], row.data[i + 2], blackLuma) && --remaining === 0) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Classifies a detected crop as "heavy" when the picture just inside either bar
 * is nearly dark, and checks whether the resulting active aspect is plausible:
 * typical cinema/21:9 content or matching the current viewport (with tolerance).
 */
export function assessBars(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  bars: Bars,
  blackLuma: number,
  viewportAspect: number,
): { readonly heavy: boolean; readonly plausible: boolean } {
  if (bars.top + bars.bottom <= 0) return { heavy: false, plausible: true };

  const contentStart = Math.round(bars.top * height) + 1;
  const contentEnd = height - Math.round(bars.bottom * height) - 2;
  const band = Math.min(BOUNDARY_BAND_ROWS, Math.max(1, contentEnd - contentStart + 1));
  const boundaryFraction = (fromRow: number): number => {
    let picture = 0;
    for (let y = fromRow; y < fromRow + band; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const i = (y * width + x) * 4;
        if (pixelIsPicture(data[i], data[i + 1], data[i + 2], blackLuma)) picture += 1;
      }
    }
    return picture / (band * width);
  };

  let heavy = false;
  if (bars.top > 0 && boundaryFraction(contentStart) < HEAVY_BOUNDARY_PICTURE_FRACTION) heavy = true;
  if (
    bars.bottom > 0 &&
    boundaryFraction(Math.max(contentStart, contentEnd - band + 1)) < HEAVY_BOUNDARY_PICTURE_FRACTION
  ) {
    heavy = true;
  }

  // Horizontal-only aspect keeps the dark-scene guard tuned as before even when side bars exist.
  const aspect = activeAspect(width, height, { top: bars.top, bottom: bars.bottom });
  const allowed = Math.max(STANDARD_MAX_ACTIVE_ASPECT, viewportAspect * VIEWPORT_ASPECT_TOLERANCE);
  // Letterbox bars come in pairs; a single dark edge is usually scene background or an overlay.
  const twoSided = bars.top > 0 && bars.bottom > 0;
  // The wide-aspect cap only guards ambiguous dark scenes; bright clear bars crop as before.
  const plausible = twoSided && (!heavy || aspect <= allowed);
  return { heavy, plausible };
}

/**
 * Finds the vertical black bars in an RGBA frame.
 * Returns null for unusable frames (all black or almost no picture).
 * One sample row is left uncropped at each bar edge so a blurred boundary never eats picture.
 */
export function detectBarsFromImageData(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  blackLuma = DEFAULT_BLACK_LUMA,
): Bars | null {
  if (width <= 0 || height <= 0 || data.length < width * height * 4) return null;

  const row: RowInfo = { data, width };
  let top = 0;
  while (top < height && rowIsBlack(row, top, blackLuma)) top += 1;
  if (top >= height) return null;

  let bottom = 0;
  while (bottom < height - top && rowIsBlack(row, height - 1 - bottom, blackLuma)) bottom += 1;

  const contentRows = height - top - bottom;
  if (contentRows < height * MIN_CONTENT_FRACTION) return null;

  const safeTop = Math.max(0, top - 1) / height;
  const safeBottom = Math.max(0, bottom - 1) / height;
  if (safeTop + safeBottom < MIN_CROP_FRACTION) return NO_BARS;

  let left = 0;
  while (left < width && colIsBlack(row, left, top, height - bottom, blackLuma)) left += 1;
  let right = 0;
  while (right < width - left && colIsBlack(row, width - 1 - right, top, height - bottom, blackLuma)) {
    right += 1;
  }
  if (width - left - right < width * MIN_CONTENT_FRACTION) return null;
  let safeLeft = Math.max(0, left - 1) / width;
  let safeRight = Math.max(0, right - 1) / width;
  if (safeLeft + safeRight < MIN_CROP_FRACTION) {
    safeLeft = 0;
    safeRight = 0;
  }
  return { top: safeTop, bottom: safeBottom, left: safeLeft, right: safeRight };
}

export function activeAspect(videoWidth: number, videoHeight: number, bars: Bars): number {
  if (videoWidth <= 0 || videoHeight <= 0) return 0;
  const contentWidth = videoWidth * (1 - (bars.left ?? 0) - (bars.right ?? 0));
  const contentHeight = videoHeight * (1 - bars.top - bars.bottom);
  return contentWidth > 0 && contentHeight > 0 ? contentWidth / contentHeight : videoWidth / videoHeight;
}

/** Fits content of the given aspect ratio inside the viewport without cropping it. */
export function fitBox(
  viewportWidth: number,
  viewportHeight: number,
  aspect: number,
): { width: number; height: number } {
  if (viewportWidth <= 0 || viewportHeight <= 0 || aspect <= 0) return { width: 0, height: 0 };
  // Tiny safety margin avoids clipping a fraction of a pixel after CSS rounding.
  const scale = Math.min(viewportWidth / aspect, viewportHeight) * (1 - 1e-6);
  return { width: aspect * scale, height: scale };
}

/** Y position for object-position that puts both black bars exactly outside the box. */
export function objectPositionY(bars: Bars): number {
  const total = bars.top + bars.bottom;
  return total > 0 ? (bars.top / total) * 100 : 50;
}

export interface SettleState {
  readonly active: Bars | null;
  readonly candidate: readonly Bars[];
  readonly candidateSince: number;
}

export interface SettleStep {
  readonly state: SettleState;
  readonly apply: Bars | null;
  readonly scanFast: boolean;
}

export const INITIAL_SETTLE_STATE: SettleState = {
  active: null,
  candidate: [],
  candidateSince: 0,
};

function barsClose(first: Bars, second: Bars, tolerance: number): boolean {
  return (
    Math.abs(first.top - second.top) <= tolerance &&
    Math.abs(first.bottom - second.bottom) <= tolerance &&
    Math.abs((first.left ?? 0) - (second.left ?? 0)) <= tolerance &&
    Math.abs((first.right ?? 0) - (second.right ?? 0)) <= tolerance
  );
}

function averageBars(samples: readonly Bars[]): Bars {
  const average = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    top: average(samples.map((sample) => sample.top)),
    bottom: average(samples.map((sample) => sample.bottom)),
    left: average(samples.map((sample) => sample.left ?? 0)),
    right: average(samples.map((sample) => sample.right ?? 0)),
  };
}

/**
 * Tracks a candidate until it stops changing for a settle window, so gradual
 * aspect-ratio changes produce one final jump instead of intermediate steps.
 */
export function stepBars(
  previous: SettleState,
  sample: Bars,
  now: number,
  settleMs = DEFAULT_SETTLE_MS,
): SettleStep {
  // Bars disappearing is applied at once: holding them through the settle window
  // leaves the next full-frame picture cropped for ~1 s.
  if (previous.active !== null && previous.active.top + previous.active.bottom > 0 && sample.top + sample.bottom <= 0) {
    return {
      state: { active: NO_BARS, candidate: [], candidateSince: 0 },
      apply: NO_BARS,
      scanFast: false,
    };
  }

  const sameCandidate =
    previous.candidate.length > 0 &&
    barsClose(previous.candidate[0], sample, SAMPLE_TOLERANCE);
  const candidate = sameCandidate ? [...previous.candidate, sample] : [sample];
  const candidateSince = sameCandidate ? previous.candidateSince : now;
  const settled = candidate.length >= MIN_SETTLE_SAMPLES && now - candidateSince >= settleMs;
  const matchesActive =
    previous.active !== null && barsClose(previous.active, sample, CHANGE_TOLERANCE);

  if (!settled) {
    return {
      state: { active: previous.active, candidate, candidateSince },
      apply: null,
      scanFast: !matchesActive,
    };
  }

  const bars = averageBars(candidate);
  const unchanged =
    previous.active !== null && barsClose(previous.active, bars, CHANGE_TOLERANCE);
  return {
    state: {
      active: unchanged ? previous.active : bars,
      candidate: [sample],
      candidateSince: now,
    },
    apply: unchanged ? null : bars,
    scanFast: false,
  };
}
