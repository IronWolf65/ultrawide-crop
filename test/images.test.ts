import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { inflateSync } from "node:zlib";
import { assessBars, detectBarsFromImageData, fitBox, NO_BARS, type Bars } from "../src/bars.ts";
import { LUMA_BY_AGGRESSIVENESS } from "../src/settings.ts";

const IMG_DIR = path.join(import.meta.dirname, "img");
const MAX_EDGE = 640;
// Fixture screenshots are 3440x1440 captures (3439x1439 with the last pixel cropped)
// with a centered 2560x1440 16:9 video placeholder.
const FIXTURE_VIDEO_WIDTH = 2560;
const MAX_RENDER_MAE = 9;
const MAX_RENDER_LARGE_DIFF_FRACTION = 0.08;
const LARGE_DIFF = 32;

function referenceName(file: string): string {
  return file.replace(/(\.[^.]+)$/, ".ref$1");
}

interface ImageCase {
  readonly file: string;
  readonly description: string;
  readonly expectCrop: boolean;
}

function readCases(): ImageCase[] {
  const table = fs.readFileSync(path.join(IMG_DIR, "README.md"), "utf8");
  const cases: ImageCase[] = [];
  for (const line of table.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    const cells = trimmed
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim());
    if (cells.length < 3) continue;
    const [file, description, expected] = cells;
    if (!/\.(png|jpe?g)$/i.test(file)) continue;
    const normalized = expected.toLowerCase();
    if (normalized.includes("не кадрируется")) {
      cases.push({ file, description, expectCrop: false });
    } else if (normalized.includes("кадрируется")) {
      cases.push({ file, description, expectCrop: true });
    } else {
      throw new Error(`Unknown expected result for ${file}: ${expected}`);
    }
  }
  return cases;
}

interface Decoded {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
}

function decodePng(buffer: Buffer): Decoded {
  const signature = buffer.subarray(0, 8);
  assert.deepEqual(
    Array.from(signature),
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    "not a PNG file",
  );
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat: Buffer[] = [];
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(
      `Unsupported PNG (bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace}): ` +
        "expected 8-bit non-interlaced RGB/RGBA",
    );
  }
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idat));
  const pixels = new Uint8ClampedArray(height * stride);
  let source = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[source];
    source += 1;
    const rowStart = y * stride;
    const prevStart = rowStart - stride;
    for (let x = 0; x < stride; x += 1) {
      const rawByte = raw[source + x];
      const left = x >= channels ? pixels[rowStart + x - channels] : 0;
      const up = y > 0 ? pixels[prevStart + x] : 0;
      const upLeft = y > 0 && x >= channels ? pixels[prevStart + x - channels] : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = (left + up) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(up - upLeft);
        const pb = Math.abs(left - upLeft);
        const pc = Math.abs(left + up - 2 * upLeft);
        predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      pixels[rowStart + x] = (rawByte + predictor) & 0xff;
    }
    source += stride;
  }
  if (channels === 4) {
    return { width, height, rgba: pixels };
  }
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0, j = 0; i < pixels.length; i += 3, j += 4) {
    rgba[j] = pixels[i];
    rgba[j + 1] = pixels[i + 1];
    rgba[j + 2] = pixels[i + 2];
    rgba[j + 3] = 255;
  }
  return { width, height, rgba };
}

function downscale(image: Decoded, maxEdge: number): Decoded {
  const scale = Math.min(1, maxEdge / Math.max(image.width, image.height));
  if (scale === 1) return image;
  const width = Math.max(2, Math.round(image.width * scale));
  const height = Math.max(2, Math.round(image.height * scale));
  const rgba = new Uint8ClampedArray(width * height * 4);
  const sx = image.width / width;
  const sy = image.height / height;
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.ceil((y + 1) * sy));
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.ceil((x + 1) * sx));
      let r = 0;
      let g = 0;
      let b = 0;
      let count = 0;
      for (let yy = y0; yy < y1 && yy < image.height; yy += 1) {
        for (let xx = x0; xx < x1 && xx < image.width; xx += 1) {
          const index = (yy * image.width + xx) * 4;
          r += image.rgba[index];
          g += image.rgba[index + 1];
          b += image.rgba[index + 2];
          count += 1;
        }
      }
      const out = (y * width + x) * 4;
      rgba[out] = Math.round(r / count);
      rgba[out + 1] = Math.round(g / count);
      rgba[out + 2] = Math.round(b / count);
      rgba[out + 3] = 255;
    }
  }
  return { width, height, rgba };
}

function effectiveBars(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  viewportAspect = width / height,
): Bars | null {
  const blackLuma = LUMA_BY_AGGRESSIVENESS.low;
  const detected = detectBarsFromImageData(data, width, height, blackLuma);
  if (!detected || detected.top + detected.bottom <= 0) return detected;
  const assessment = assessBars(data, width, height, detected, blackLuma, viewportAspect);
  // Mirrors index.ts: a rejected candidate (single-sided or implausibly wide dark scene) is ignored.
  return assessment.plausible ? detected : NO_BARS;
}

function videoRect(width: number): { x: number; width: number } {
  const videoWidth = Math.min(width, FIXTURE_VIDEO_WIDTH);
  return { x: Math.ceil((width - videoWidth) / 2), width: videoWidth };
}

function cropImage(image: Decoded, x0: number, y0: number, width: number, height: number): Decoded {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const source = ((y0 + y) * image.width + (x0 + x)) * 4;
      const target = (y * width + x) * 4;
      rgba[target] = image.rgba[source];
      rgba[target + 1] = image.rgba[source + 1];
      rgba[target + 2] = image.rgba[source + 2];
      rgba[target + 3] = 255;
    }
  }
  return { width, height, rgba };
}

function detectVideoBars(source: Decoded): Bars | null {
  const video = videoRect(source.width);
  const region = cropImage(source, video.x, 0, video.width, source.height);
  const frame = downscale(region, MAX_EDGE);
  return effectiveBars(frame.rgba, frame.width, frame.height, source.width / source.height);
}

function renderReference(source: Decoded, bars: Bars): Decoded {
  const { width, height } = source;
  const video = videoRect(width);
  const left = bars.left ?? 0;
  const right = bars.right ?? 0;
  const contentX = video.x + left * video.width;
  const contentWidth = video.width * (1 - left - right);
  const contentTop = bars.top * height;
  const contentHeight = height * (1 - bars.top - bars.bottom);
  const box = fitBox(width, height, contentWidth / contentHeight);
  const boxX = (width - box.width) / 2;
  const boxY = (height - box.height) / 2;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;

  const pixel = (x: number, y: number): readonly number[] => {
    if (x < video.x || x >= video.x + video.width || y < 0 || y >= height) return [0, 0, 0];
    const index = (y * width + x) * 4;
    return [source.rgba[index], source.rgba[index + 1], source.rgba[index + 2]];
  };

  for (let dy = 0; dy < height; dy += 1) {
    const sy = contentTop + ((dy + 0.5 - boxY) / box.height) * contentHeight - 0.5;
    if (sy < contentTop - 0.5 || sy > contentTop + contentHeight - 0.5) continue;
    const y0 = Math.floor(sy);
    const fy = sy - y0;
    for (let dx = 0; dx < width; dx += 1) {
      const sx = contentX + ((dx + 0.5 - boxX) / box.width) * contentWidth - 0.5;
      if (sx < contentX - 0.5 || sx > contentX + contentWidth - 0.5) continue;
      const x0 = Math.floor(sx);
      const fx = sx - x0;
      const p00 = pixel(x0, y0);
      const p10 = pixel(x0 + 1, y0);
      const p01 = pixel(x0, y0 + 1);
      const p11 = pixel(x0 + 1, y0 + 1);
      const out = (dy * width + dx) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        const topValue = p00[channel] * (1 - fx) + p10[channel] * fx;
        const bottomValue = p01[channel] * (1 - fx) + p11[channel] * fx;
        rgba[out + channel] = Math.round(topValue * (1 - fy) + bottomValue * fy);
      }
    }
  }
  return { width, height, rgba };
}

function comparePixels(actual: Decoded, expected: Decoded): { mae: number; largeDiffFraction: number } {
  let totalDifference = 0;
  let largeDifferences = 0;
  let samples = 0;
  for (let i = 0; i < actual.rgba.length; i += 4) {
    for (let channel = 0; channel < 3; channel += 1) {
      const difference = Math.abs(actual.rgba[i + channel] - expected.rgba[i + channel]);
      totalDifference += difference;
      if (difference > LARGE_DIFF) largeDifferences += 1;
      samples += 1;
    }
  }
  return { mae: totalDifference / samples, largeDiffFraction: largeDifferences / samples };
}

const cases = readCases();

test("image cases table is not empty", () => {
  assert.ok(cases.length > 0);
});

for (const imageCase of cases) {
  test(`${imageCase.file}: ${imageCase.description} → ${imageCase.expectCrop ? "кадрируется" : "не кадрируется"}`, () => {
    if (!imageCase.file.toLowerCase().endsWith(".png")) {
      throw new Error(`Only PNG fixtures are supported by the test decoder: ${imageCase.file}`);
    }
    const buffer = fs.readFileSync(path.join(IMG_DIR, imageCase.file));
    const full = decodePng(buffer);
    const frame = downscale(full, MAX_EDGE);
    const effective = effectiveBars(frame.rgba, frame.width, frame.height);
    assert.ok(effective, "frame should be measurable, not all-black");
    if (imageCase.expectCrop) {
      assert.ok(
        effective.top + effective.bottom > 0,
        `expected cropping, got ${JSON.stringify(effective)}`,
      );
    } else {
      assert.deepEqual(effective, NO_BARS, `expected no cropping, got ${JSON.stringify(effective)}`);
    }

    const referencePath = path.join(IMG_DIR, referenceName(imageCase.file));
    assert.ok(fs.existsSync(referencePath), `missing reference image: ${referenceName(imageCase.file)}`);
    const reference = decodePng(fs.readFileSync(referencePath));
    assert.equal(reference.width, full.width, "reference width differs");
    assert.equal(reference.height, full.height, "reference height differs");
    if (!imageCase.expectCrop) {
      const digest = (pixels: Uint8ClampedArray) =>
        createHash("sha256").update(pixels).digest("hex");
      assert.equal(
        digest(reference.rgba),
        digest(full.rgba),
        `${referenceName(imageCase.file)} must equal the untouched source frame (plugin does not crop)`,
      );
    } else {
      const videoBars = detectVideoBars(full);
      assert.ok(
        videoBars && videoBars.top + videoBars.bottom > 0,
        `expected detected video crop, got ${JSON.stringify(videoBars)}`,
      );
      const rendered = renderReference(full, videoBars);
      const { mae, largeDiffFraction } = comparePixels(rendered, reference);
      assert.ok(
        mae <= MAX_RENDER_MAE,
        `${referenceName(imageCase.file)} differs from rendered crop: MAE ${mae.toFixed(3)} > ${MAX_RENDER_MAE}`,
      );
      assert.ok(
        largeDiffFraction <= MAX_RENDER_LARGE_DIFF_FRACTION,
        `${referenceName(imageCase.file)} differs from rendered crop: ` +
          `${(largeDiffFraction * 100).toFixed(2)}% of channels differ by >${LARGE_DIFF}`,
      );
    }
  });
}
