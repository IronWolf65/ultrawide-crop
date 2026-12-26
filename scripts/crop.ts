// Runs the current cropping algorithm (same detection/geometry as test/images.test.ts)
// on a PNG screenshot and writes the cropped reference next to it: imgN.blur.png -> imgN.blur.ref.png.
// Usage: node scripts/crop.ts <input.png> [--out <output.png>] [--force]
import fs from "node:fs";
import path from "node:path";
import { activeAspect, assessBars, detectBarsFromImageData, fitBox, NO_BARS, type Bars } from "../src/bars.ts";
import { LUMA_BY_AGGRESSIVENESS } from "../src/settings.ts";
import { cropImage, decodePng, downscale, encodePng, type Decoded } from "./png.ts";

const MAX_EDGE = 640;
const FIXTURE_VIDEO_WIDTH = 2560;
const IMG_DIR = path.join(process.cwd(), "test", "img");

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
  return assessment.plausible ? detected : NO_BARS;
}

function fullFrameBars(image: Decoded): Bars | null {
  const frame = downscale(image, MAX_EDGE);
  return effectiveBars(frame.rgba, frame.width, frame.height);
}

function videoRect(width: number): { x: number; width: number } {
  const videoWidth = Math.min(width, FIXTURE_VIDEO_WIDTH);
  return { x: Math.ceil((width - videoWidth) / 2), width: videoWidth };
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

function resolveInput(input: string): string {
  if (fs.existsSync(input)) return path.resolve(input);
  const inImgDir = path.join(IMG_DIR, input);
  if (fs.existsSync(inImgDir)) return path.resolve(inImgDir);
  throw new Error(`file not found: ${input}`);
}

function defaultReferencePath(inputPath: string): string {
  return inputPath.replace(/(\.[^.]+)$/, ".ref$1");
}

function cropFile(inputPath: string, outPath: string, force: boolean): void {
  if (path.resolve(outPath) === path.resolve(inputPath)) throw new Error("output path equals input path");
  if (!force && fs.existsSync(outPath)) {
    throw new Error(`reference already exists: ${outPath} (pass --force or --out to overwrite)`);
  }
  const sourceBuffer = fs.readFileSync(inputPath);
  const image = decodePng(sourceBuffer);
  const fullBars = fullFrameBars(image);
  const crops = fullBars !== null && fullBars.top + fullBars.bottom > 0;
  const label = path.basename(outPath, path.extname(outPath));
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });

  if (!crops) {
    // "Не кадрируется": plugin leaves the frame untouched, so the reference equals the source.
    fs.writeFileSync(outPath, sourceBuffer);
    console.log(`${label}: не кадрируется → эталон совпадает с исходником (${outPath})`);
    return;
  }

  const videoBars = detectVideoBars(image);
  if (!videoBars || videoBars.top + videoBars.bottom <= 0) {
    throw new Error(`full-frame and video-region detection disagree for ${inputPath}`);
  }
  const rendered = renderReference(image, videoBars);
  fs.writeFileSync(outPath, encodePng(rendered));

  const video = videoRect(image.width);
  const left = videoBars.left ?? 0;
  const right = videoBars.right ?? 0;
  const aspect = activeAspect(video.width, image.height, videoBars);
  const contentWidth = video.width * (1 - left - right);
  const contentHeight = image.height * (1 - videoBars.top - videoBars.bottom);
  const box = fitBox(image.width, image.height, aspect);
  console.log(`${label}: кадрируется, полосы ${JSON.stringify(videoBars)}`);
  console.log(
    `  activeAspect=${aspect.toFixed(6)}, fitBox=${box.width.toFixed(2)}x${box.height.toFixed(2)} ` +
      `@ (${((image.width - box.width) / 2).toFixed(2)}, ${((image.height - box.height) / 2).toFixed(2)}) → ${outPath}`,
  );
}

interface Options {
  input: string;
  out: string;
  force: boolean;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { input: "", out: "", force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--force") options.force = true;
    else if (arg === "--out") {
      const value = argv[++i];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      options.out = value;
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option: ${arg}`);
    } else if (!options.input) {
      options.input = arg;
    } else {
      throw new Error(`unexpected argument: ${arg}`);
    }
  }
  if (!options.input) {
    throw new Error("usage: node scripts/crop.ts <input.png> [--out <output.png>] [--force]");
  }
  return options;
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const inputPath = resolveInput(options.input);
  const outPath = options.out ? path.resolve(options.out) : defaultReferencePath(inputPath);
  cropFile(inputPath, outPath, options.force);
}

main();
