import assert from "node:assert/strict";
import test from "node:test";
import {
  activeAspect,
  assessBars,
  detectBarsFromImageData,
  fitBox,
  INITIAL_SETTLE_STATE,
  NO_BARS,
  objectPositionY,
  stepBars,
  type Bars,
  type SettleState,
} from "../src/bars.ts";

function frame(
  width: number,
  height: number,
  bars: { top: number; bottom: number },
  predicate: (x: number, y: number) => boolean = () => true,
): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const inBar = y < bars.top || y >= height - bars.bottom;
    for (let x = 0; x < width; x += 1) {
      const value = inBar ? 0 : predicate(x, y) ? 220 : 0;
      const index = (y * width + x) * 4;
      data[index] = value;
      data[index + 1] = value;
      data[index + 2] = value;
      data[index + 3] = 255;
    }
  }
  return data;
}

test("detects horizontal letterbox bars and leaves a one-row safety margin", () => {
  const width = 320;
  const height = 180;
  const bars = detectBarsFromImageData(frame(width, height, { top: 20, bottom: 20 }), width, height);
  assert.deepEqual(bars, { top: 19 / height, bottom: 19 / height, left: 0, right: 0 });
});

test("detects side bars when horizontal letterbox bars are present", () => {
  const width = 320;
  const height = 180;
  const data = frame(width, height, { top: 20, bottom: 20 }, (x) => x >= 40 && x < width - 40);
  assert.deepEqual(detectBarsFromImageData(data, width, height), {
    top: 19 / height,
    bottom: 19 / height,
    left: 39 / width,
    right: 39 / width,
  });
});

test("side bars alone do not trigger cropping", () => {
  const width = 320;
  const height = 180;
  const data = frame(width, height, { top: 0, bottom: 0 }, (x) => x >= 40 && x < width - 40);
  assert.deepEqual(detectBarsFromImageData(data, width, height), NO_BARS);
});

test("detects asymmetric bars", () => {
  const width = 320;
  const height = 180;
  const bars = detectBarsFromImageData(frame(width, height, { top: 30, bottom: 10 }), width, height);
  assert.deepEqual(bars, { top: 29 / height, bottom: 9 / height, left: 0, right: 0 });
});

test("returns no bars for a full-frame picture and for dark-but-not-black edges", () => {
  const width = 100;
  const height = 80;
  assert.deepEqual(
    detectBarsFromImageData(frame(width, height, { top: 0, bottom: 0 }), width, height),
    NO_BARS,
  );
  const darkEdges = frame(width, height, { top: 0, bottom: 0 });
  for (let y = 0; y < height; y += 1) {
    if (y >= 10 && y < height - 10) continue;
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      darkEdges[index] = 40;
      darkEdges[index + 1] = 40;
      darkEdges[index + 2] = 40;
    }
  }
  assert.deepEqual(detectBarsFromImageData(darkEdges, width, height), NO_BARS);
});

test("rejects all-black frames and frames with no measurable picture", () => {
  const width = 100;
  const height = 80;
  const allBlack = frame(width, height, { top: 0, bottom: height });
  assert.equal(detectBarsFromImageData(allBlack, width, height), null);
  const tinyPicture = frame(width, height, { top: 0, bottom: 76 });
  assert.equal(detectBarsFromImageData(tinyPicture, width, height), null);
});

test("dark tinted content is not mistaken for a neutral black bar", () => {
  const width = 100;
  const height = 80;
  const data = frame(width, height, { top: 20, bottom: 20 }, () => false);
  for (let y = 20; y < height - 20; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      data[index] = 4;
      data[index + 1] = 13;
      data[index + 2] = 16;
    }
  }
  // luma of rgb(4, 13, 16) is ~11.3, below the low threshold 12, but chroma is 12.
  assert.deepEqual(detectBarsFromImageData(data, width, height, 12), {
    top: 19 / height,
    bottom: 19 / height,
    left: 0,
    right: 0,
  });
});

test("a narrow bright patch in dark content prevents cropping that row", () => {
  const width = 640;
  const height = 100;
  // Whole frame is dark (luma 10 <= low threshold 12) except a 3px-wide bright strip:
  // under the old whole-row tolerance it was treated as a black bar and cropped.
  const data = frame(width, height, { top: 0, bottom: 0 }, () => false);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      const value = x >= 100 && x < 103 ? 220 : 10;
      data[index] = value;
      data[index + 1] = value;
      data[index + 2] = value;
    }
  }
  assert.deepEqual(detectBarsFromImageData(data, width, height, 12), NO_BARS);
});

test("ignores a single noisy pixel in the bar and keeps scanning from the real edge", () => {
  const width = 100;
  const height = 80;
  const data = frame(width, height, { top: 20, bottom: 20 });
  data[(20 * width + 50) * 4] = 240;
  const bars = detectBarsFromImageData(data, width, height);
  assert.deepEqual(bars, { top: 19 / height, bottom: 19 / height, left: 0, right: 0 });
});

test("aggressiveness threshold controls whether dark-gray edges count as bars", () => {
  const width = 100;
  const height = 80;
  const darkEdges = frame(width, height, { top: 0, bottom: 0 });
  for (let y = 0; y < height; y += 1) {
    if (y >= 10 && y < height - 10) continue;
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      darkEdges[index] = 40;
      darkEdges[index + 1] = 40;
      darkEdges[index + 2] = 40;
    }
  }
  assert.deepEqual(detectBarsFromImageData(darkEdges, width, height), NO_BARS);
  assert.deepEqual(detectBarsFromImageData(darkEdges, width, height, 48), {
    top: 9 / height,
    bottom: 9 / height,
    left: 0,
    right: 0,
  });
});

test("assessBars flags dark boundaries as heavy and rejects implausible wide crops", () => {
  const width = 640;
  const height = 360;
  const viewportAspect = 640 / 360;

  const bright = frame(width, height, { top: 20, bottom: 20 });
  const brightBars = { top: 19 / height, bottom: 19 / height };
  assert.deepEqual(assessBars(bright, width, height, brightBars, 12, viewportAspect), {
    heavy: false,
    plausible: true,
  });

  const makeDarkEdges = (barRows: number): { data: Uint8ClampedArray; bars: Bars } => {
    const data = frame(width, height, { top: barRows, bottom: barRows });
    for (const y of [barRows, barRows + 1, barRows + 2, height - barRows - 3, height - barRows - 2, height - barRows - 1]) {
      for (let x = 0; x < width; x += 1) {
        const index = (y * width + x) * 4;
        data[index] = 8;
        data[index + 1] = 8;
        data[index + 2] = 8;
      }
    }
    return {
      data,
      bars: { top: (barRows - 1) / height, bottom: (barRows - 1) / height },
    };
  };

  const narrow = makeDarkEdges(20);
  assert.deepEqual(assessBars(narrow.data, width, height, narrow.bars, 12, viewportAspect), {
    heavy: true,
    plausible: true,
  });

  const tall = makeDarkEdges(60);
  assert.deepEqual(assessBars(tall.data, width, height, tall.bars, 12, 2.39), {
    heavy: true,
    plausible: false,
  });

  const oneSided = { top: narrow.bars.top, bottom: 0 };
  assert.deepEqual(assessBars(narrow.data, width, height, oneSided, 12, viewportAspect), {
    heavy: true,
    plausible: false,
  });
  assert.deepEqual(assessBars(bright, width, height, oneSided, 12, viewportAspect), {
    heavy: false,
    plausible: false,
  });

  const wideBright = frame(width, height, { top: 80, bottom: 80 });
  assert.deepEqual(
    assessBars(
      wideBright,
      width,
      height,
      { top: 79 / height, bottom: 79 / height },
      12,
      viewportAspect,
    ),
    { heavy: false, plausible: true },
  );
});

test("computes active aspect ratio from bars", () => {
  const aspect = activeAspect(1920, 1080, { top: 128 / 1080, bottom: 128 / 1080 });
  assert.ok(Math.abs(aspect - 21 / 9) < 0.01);
  const windowed = activeAspect(1920, 1080, {
    top: 202.5 / 1080,
    bottom: 202.5 / 1080,
    left: 360 / 1920,
    right: 360 / 1920,
  });
  assert.ok(Math.abs(windowed - 16 / 9) < 0.01);
});

test("fits the active picture inside a viewport without exceeding it", () => {
  const ultrawide = fitBox(3440, 1440, 21 / 9);
  assert.ok(ultrawide.width <= 3440);
  assert.ok(ultrawide.height <= 1440);
  assert.ok(Math.abs(ultrawide.width / ultrawide.height - 21 / 9) < 1e-6);
  assert.ok(Math.abs(ultrawide.width - 3360) < 0.1);

  const regular = fitBox(1920, 1080, 21 / 9);
  assert.ok(regular.width <= 1920);
  assert.ok(regular.height <= 1080);
  assert.ok(Math.abs(regular.width / regular.height - 21 / 9) < 1e-6);
  assert.ok(Math.abs(regular.width - 1920) < 0.1);
});

test("centers symmetric bars and compensates for asymmetric ones", () => {
  assert.equal(objectPositionY({ top: 0.125, bottom: 0.125 }), 50);
  assert.ok(Math.abs(objectPositionY({ top: 0.15, bottom: 0.05 }) - 75) < 1e-9);
  assert.equal(objectPositionY(NO_BARS), 50);
});

function assertBarsClose(actual: Bars | null, expected: Bars): void {
  assert.ok(actual);
  assert.ok(Math.abs(actual.top - expected.top) < 1e-6);
  assert.ok(Math.abs(actual.bottom - expected.bottom) < 1e-6);
}

test("applies initial bars once after the settle window, then scans slowly", () => {
  const bars: Bars = { top: 0.1, bottom: 0.1 };
  let step = stepBars(INITIAL_SETTLE_STATE, bars, 1000);
  assert.equal(step.apply, null);
  assert.equal(step.scanFast, true);

  step = stepBars(step.state, bars, 1200);
  assert.equal(step.apply, null);
  step = stepBars(step.state, bars, 1400);
  assert.equal(step.apply, null);

  step = stepBars(step.state, bars, 1600);
  assertBarsClose(step.apply, bars);
  assert.equal(step.scanFast, false);

  step = stepBars(step.state, bars, 2600);
  assert.equal(step.apply, null);
  assert.equal(step.scanFast, false);
});

test("an abrupt change applies once after fast resampling", () => {
  const first: Bars = { top: 0.1, bottom: 0.1 };
  const second: Bars = { top: 0.2, bottom: 0.2 };
  let state: SettleState = INITIAL_SETTLE_STATE;
  for (const now of [1000, 1200, 1400, 1600]) {
    state = stepBars(state, first, now).state;
  }

  let step = stepBars(state, second, 2600);
  assert.equal(step.apply, null);
  assert.equal(step.scanFast, true);
  step = stepBars(step.state, second, 2800);
  assert.equal(step.apply, null);
  step = stepBars(step.state, second, 3000);
  assert.equal(step.apply, null);

  step = stepBars(step.state, second, 3200);
  assertBarsClose(step.apply, second);
  assert.equal(step.scanFast, false);
});

test("gradual changes do not apply intermediate bar sizes", () => {
  const initial: Bars = { top: 0.1, bottom: 0.1 };
  let state: SettleState = INITIAL_SETTLE_STATE;
  for (const now of [1000, 1200, 1400, 1600]) {
    state = stepBars(state, initial, now).state;
  }

  const moving: Bars[] = [
    { top: 0.12, bottom: 0.12 },
    { top: 0.14, bottom: 0.14 },
    { top: 0.16, bottom: 0.16 },
    { top: 0.18, bottom: 0.18 },
  ];
  let now = 2600;
  for (const bars of moving) {
    const step = stepBars(state, bars, now);
    assert.equal(step.apply, null);
    assert.equal(step.scanFast, true);
    state = step.state;
    now += 200;
  }

  let step = stepBars(state, moving[3], now);
  assert.equal(step.apply, null);
  assert.equal(step.scanFast, true);
  step = stepBars(step.state, moving[3], now + 200);
  assert.equal(step.apply, null);
  step = stepBars(step.state, moving[3], now + 400);
  assertBarsClose(step.apply, moving[3]);
});

test("one-sample jitter does not trigger a change", () => {
  const active: Bars = { top: 0.1, bottom: 0.1 };
  let state: SettleState = INITIAL_SETTLE_STATE;
  for (const now of [1000, 1200, 1400, 1600]) {
    state = stepBars(state, active, now).state;
  }
  const jitter: Bars = { top: 0.102, bottom: 0.098 };
  let step = stepBars(state, jitter, 2600);
  assert.equal(step.apply, null);
  assert.equal(step.scanFast, false);
  step = stepBars(step.state, jitter, 3600);
  assert.equal(step.apply, null);
  step = stepBars(step.state, jitter, 4600);
  assert.equal(step.apply, null);
  assertBarsClose(step.state.active, active);
});

test("custom settle window delays applying until it elapses", () => {
  const bars: Bars = { top: 0.1, bottom: 0.1 };
  let state: SettleState = INITIAL_SETTLE_STATE;
  for (const now of [0, 200, 400, 600, 800, 1000]) {
    const step = stepBars(state, bars, now, 1200);
    assert.equal(step.apply, null);
    state = step.state;
  }
  const step = stepBars(state, bars, 1200, 1200);
  assertBarsClose(step.apply, bars);
});

test("disappearing bars are cleared immediately, and returning bars still settle", () => {
  const active: Bars = { top: 0.1, bottom: 0.1 };
  let state: SettleState = INITIAL_SETTLE_STATE;
  for (const now of [1000, 1200, 1400, 1600]) {
    state = stepBars(state, active, now).state;
  }

  let step = stepBars(state, NO_BARS, 2600);
  assert.deepEqual(step.apply, NO_BARS);
  assert.equal(step.scanFast, false);
  assert.deepEqual(step.state.active, NO_BARS);

  step = stepBars(step.state, active, 2800);
  assert.equal(step.apply, null);
  assert.equal(step.scanFast, true);
  step = stepBars(step.state, active, 3000);
  assert.equal(step.apply, null);
  step = stepBars(step.state, active, 3200);
  assert.equal(step.apply, null);
  step = stepBars(step.state, active, 3400);
  assertBarsClose(step.apply, active);
});
