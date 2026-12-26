import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_BLACK_LUMA } from "../src/bars.ts";
import {
  DEFAULT_SETTINGS,
  LUMA_BY_AGGRESSIVENESS,
  normalizeSettings,
  SETTING_LIMITS,
} from "../src/settings.ts";

test("normalizeSettings fills defaults for empty, broken or unknown data", () => {
  assert.deepEqual(normalizeSettings(null), DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings("nope"), DEFAULT_SETTINGS);
  assert.deepEqual(
    normalizeSettings({
      menuPosition: "somewhere",
      aggressiveness: "extreme",
      disabled: "yes",
      slowScanMs: "fast",
    }),
    DEFAULT_SETTINGS,
  );
});

test("normalizeSettings clamps slider values and keeps valid choices", () => {
  const normalized = normalizeSettings({
    menuPosition: "top-left",
    aggressiveness: "high",
    disabled: true,
    slowScanMs: 999999,
    fastScanMs: 1,
    settleMs: 1200,
  });
  assert.equal(normalized.menuPosition, "top-left");
  assert.equal(normalized.aggressiveness, "high");
  assert.equal(normalized.disabled, true);
  assert.equal(normalized.slowScanMs, SETTING_LIMITS.slowScanMs.max);
  assert.equal(normalized.fastScanMs, SETTING_LIMITS.fastScanMs.min);
  assert.equal(normalized.settleMs, 1200);
});

test("aggressiveness maps to an increasing black luma threshold", () => {
  assert.ok(LUMA_BY_AGGRESSIVENESS.low < LUMA_BY_AGGRESSIVENESS.normal);
  assert.ok(LUMA_BY_AGGRESSIVENESS.normal < LUMA_BY_AGGRESSIVENESS.high);
  assert.equal(LUMA_BY_AGGRESSIVENESS.normal, DEFAULT_BLACK_LUMA);
});
