// Blurs the picture inside a letterboxed/side-barred screenshot while keeping the
// bar/picture boundaries crisp, so bar detection still sees the original edges.
// Usage: node scripts/blur.ts <input.png> [--out <output.png>] [--blur 0.08] [--border 16]
//        node scripts/blur.ts <new-image.png> --new   (blur + rename to next imgN.blur.png)
import fs from "node:fs";
import path from "node:path";
import { assessBars, detectBarsFromImageData, NO_BARS, type Bars } from "../src/bars.ts";
import { LUMA_BY_AGGRESSIVENESS } from "../src/settings.ts";
import { decodePng, downscale, encodePng, type Decoded } from "./png.ts";

const MAX_EDGE = 640;
const DEFAULT_BLUR = 0.08;
const DEFAULT_BORDER = 16;
const FIXTURE_VIDEO_WIDTH = 2560;
const IMG_DIR = path.join(process.cwd(), "test", "img");

interface BlurResult {
  readonly output: Decoded;
  readonly content: { x: number; y: number; w: number; h: number };
  readonly sigma: number;
  readonly shortSide: number;
  readonly borderPx: number;
  readonly bars: Bars;
}

function probe(image: Decoded) {
  const frame = downscale(image, MAX_EDGE);
  const blackLuma = LUMA_BY_AGGRESSIVENESS.low;
  const detected = detectBarsFromImageData(frame.rgba, frame.width, frame.height, blackLuma);
  if (!detected) return { detected: null, assessment: null };
  const assessment = assessBars(frame.rgba, frame.width, frame.height, detected, blackLuma, image.width / image.height);
  return { detected, assessment };
}

function barPixels(bars: Bars, width: number, height: number): { x: number; y: number; w: number; h: number } {
  // detectBarsFromImageData leaves one sample row before the picture, so offset by 1.
  const left = bars.left && bars.left > 0 ? Math.round(bars.left * width) + 1 : 0;
  const right = bars.right && bars.right > 0 ? Math.round(bars.right * width) + 1 : 0;
  const top = bars.top > 0 ? Math.round(bars.top * height) + 1 : 0;
  const bottom = bars.bottom > 0 ? Math.round(bars.bottom * height) + 1 : 0;
  return { x: left, y: top, w: width - left - right, h: height - top - bottom };
}

function boxPass(
  source: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number,
  horizontal: boolean,
): Uint8ClampedArray {
  const target = new Uint8ClampedArray(source.length);
  const windowSize = radius * 2 + 1;
  const lines = horizontal ? height : width;
  const lineLength = horizontal ? width : height;
  const step = horizontal ? 4 : width * 4;
  for (let line = 0; line < lines; line += 1) {
    const base = horizontal ? line * width * 4 : line * 4;
    const sum = [0, 0, 0];
    for (let d = -radius; d <= radius; d += 1) {
      const index = base + Math.min(lineLength - 1, Math.max(0, d)) * step;
      sum[0] += source[index];
      sum[1] += source[index + 1];
      sum[2] += source[index + 2];
    }
    for (let pos = 0; pos < lineLength; pos += 1) {
      const out = base + pos * step;
      target[out] = Math.round(sum[0] / windowSize);
      target[out + 1] = Math.round(sum[1] / windowSize);
      target[out + 2] = Math.round(sum[2] / windowSize);
      target[out + 3] = 255;
      const enter = base + Math.min(lineLength - 1, pos + radius + 1) * step;
      const leave = base + Math.max(0, pos - radius) * step;
      for (let channel = 0; channel < 3; channel += 1) {
        sum[channel] += source[enter + channel] - source[leave + channel];
      }
    }
  }
  return target;
}

// Three box passes approximate a Gaussian with sigma ≈ radius. Edges are clamped
// inside the blurred region so black bars never bleed into the picture.
function blurRegion(rgba: Uint8ClampedArray, width: number, height: number, radius: number): Uint8ClampedArray {
  let current = rgba;
  for (let pass = 0; pass < 3; pass += 1) {
    current = boxPass(current, width, height, radius, true);
    current = boxPass(current, width, height, radius, false);
  }
  return current;
}

function pluginCropBars(sample: ReturnType<typeof probe>): Bars | null {
  return sample.detected && sample.detected.top + sample.detected.bottom > 0 && sample.assessment?.plausible
    ? sample.detected
    : null;
}

// The original frame is 16:9; in an ultrawide screenshot it is the centered 2560 px
// video placeholder (same geometry as images.test.ts), the rest is player pillarbox.
// Letterbox for tall images: centered 16:9 rectangle.
function sourceFrameRect(width: number, height: number): { x: number; y: number; w: number; h: number } {
  if (width * 9 > height * 16) {
    const w = Math.min(width, FIXTURE_VIDEO_WIDTH);
    return { x: Math.ceil((width - w) / 2), y: 0, w, h: height };
  }
  const h = Math.min(height, Math.round((width * 9) / 16));
  return { x: 0, y: Math.ceil((height - h) / 2), w: width, h };
}

function blurImage(original: Decoded, blurFraction: number, border: number): BlurResult {
  const { width, height, rgba } = original;
  const before = probe(original);
  // Use the same 640 px sample as the plugin: full-res row edges can flip the
  // heavy/plausible assessment on compressed video frames (e.g. img5/img6).
  const cropBars = pluginCropBars(before);
  const bars = cropBars ?? NO_BARS;
  const content = cropBars ? barPixels(cropBars, width, height) : sourceFrameRect(width, height);
  if (content.w <= 2 || content.h <= 2) throw new Error("picture area is too small to blur");

  const shortSide = Math.min(content.w, content.h);
  const sigma = Math.max(1, Math.round(shortSide * blurFraction));
  // Always keep an untouched ring at the picture boundary so the plugin sees
  // the same edge rows and the frame border stays crisp.
  const borderPx = Math.min(border, Math.floor((Math.min(content.w, content.h) - 1) / 2));
  const inner = {
    x: content.x + borderPx,
    y: content.y + borderPx,
    w: content.w - borderPx * 2,
    h: content.h - borderPx * 2,
  };

  const outputRgba = new Uint8ClampedArray(rgba);
  const innerBuffer = new Uint8ClampedArray(inner.w * inner.h * 4);
  for (let y = 0; y < inner.h; y += 1) {
    const from = ((inner.y + y) * width + inner.x) * 4;
    innerBuffer.set(rgba.subarray(from, from + inner.w * 4), y * inner.w * 4);
  }
  const blurred = blurRegion(innerBuffer, inner.w, inner.h, sigma);
  for (let y = 0; y < inner.h; y += 1) {
    const to = ((inner.y + y) * width + inner.x) * 4;
    outputRgba.set(blurred.subarray(y * inner.w * 4, (y + 1) * inner.w * 4), to);
  }

  const output: Decoded = { width, height, rgba: outputRgba };
  const after = probe(output);
  const beforeCrop = cropBars;
  const afterCrop = pluginCropBars(after);
  if (beforeCrop) {
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      throw new Error(`bar detection changed after blur: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`);
    }
  } else if (afterCrop) {
    throw new Error(`false crop appeared after blur: ${JSON.stringify(after)}`);
  }
  return { output, content, sigma, shortSide, borderPx, bars };
}

function report(out: string, image: Decoded, result: BlurResult): void {
  const label = path.basename(out, path.extname(out));
  const percent = ((result.sigma / result.shortSide) * 100).toFixed(1);
  console.log(`Файл: ${out}`);
  console.log(`Размер: ${image.width}x${image.height}, активный кадр: ${result.content.w}x${result.content.h} @ (${result.content.x}, ${result.content.y})`);
  console.log(`${label}: размытие ${percent}% (σ=${result.sigma} px от короткой стороны ${result.shortSide} px), чёткая граница ${result.borderPx} px`);
  const sample = probe(image);
  const cropBars = pluginCropBars(sample);
  console.log(
    cropBars
      ? `Полосы (проверка как в плагине): ${JSON.stringify(cropBars)} — совпадает с исходником`
      : "Не кадрируется (проверка как в плагине) — совпадает с исходником",
  );
}

function resolveInput(input: string): string {
  if (fs.existsSync(input)) return path.resolve(input);
  const inImgDir = path.join(IMG_DIR, input);
  if (fs.existsSync(inImgDir)) return path.resolve(inImgDir);
  throw new Error(`file not found: ${input}`);
}

function nextImagePath(dir: string): string {
  let max = 0;
  for (const name of fs.readdirSync(dir)) {
    const match = /^img(\d+)(?:\.|$)/.exec(name);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return path.join(dir, `img${max + 1}.blur.png`);
}

function isNewFileName(name: string): boolean {
  return !name.includes(".blur") && !name.includes(".ref");
}

function blurAndWrite(inputPath: string, outPath: string, blurFraction: number, border: number): void {
  const image = decodePng(fs.readFileSync(inputPath));
  const result = blurImage(image, blurFraction, border);
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, encodePng(result.output));
  report(outPath, image, result);
}

interface Options {
  input: string;
  out: string;
  blur: number;
  border: number;
  asNew: boolean;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { input: "", out: "", blur: DEFAULT_BLUR, border: DEFAULT_BORDER, asNew: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--new") options.asNew = true;
    else if (arg === "--out" || arg === "--blur" || arg === "--border") {
      const value = argv[++i];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      if (arg === "--out") options.out = value;
      else if (arg === "--blur") options.blur = Number(value);
      else options.border = Number(value);
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option: ${arg}`);
    } else if (!options.input) {
      options.input = arg;
    } else {
      throw new Error(`unexpected argument: ${arg}`);
    }
  }
  if (!(options.blur > 0)) throw new Error("--blur must be > 0");
  if (!(options.border >= 0)) throw new Error("--border must be >= 0");
  if (!options.input) {
    throw new Error("usage: node scripts/blur.ts <input.png> [--out <output.png>] [--blur 0.08] [--border 16] | --new <file>");
  }
  if (options.asNew && options.out) throw new Error("--new assigns the output name automatically; do not pass --out");
  return options;
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const inputPath = resolveInput(options.input);
  if (options.asNew) {
    const name = path.basename(inputPath);
    if (!isNewFileName(name)) {
      throw new Error(`файл уже не новый (имя содержит .blur или .ref): ${name}`);
    }
    const outPath = nextImagePath(path.dirname(inputPath));
    blurAndWrite(inputPath, outPath, options.blur, options.border);
    fs.unlinkSync(inputPath);
    return;
  }

  const outPath = options.out
    ? options.out
    : /^img\d+\.png$/i.test(path.basename(inputPath))
      ? inputPath.replace(/\.png$/i, ".blur.png")
      : inputPath.replace(/(\.[^.]+)?$/, "-blur$1");
  blurAndWrite(inputPath, outPath, options.blur, options.border);
}

main();
