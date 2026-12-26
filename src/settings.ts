import { DEFAULT_BLACK_LUMA, DEFAULT_SETTLE_MS } from "./bars.ts";

export type MenuPosition = "top-right" | "top-left";
export type Aggressiveness = "low" | "normal" | "high";

export interface Settings {
  readonly menuPosition: MenuPosition;
  readonly slowScanMs: number;
  readonly fastScanMs: number;
  readonly settleMs: number;
  readonly aggressiveness: Aggressiveness;
  readonly disabled: boolean;
}

export const SETTING_LIMITS = {
  slowScanMs: { min: 200, max: 5000, step: 100 },
  fastScanMs: { min: 50, max: 1000, step: 50 },
  settleMs: { min: 100, max: 3000, step: 100 },
} as const;

export const DEFAULT_SETTINGS: Settings = {
  menuPosition: "top-right",
  slowScanMs: 1000,
  fastScanMs: 200,
  settleMs: DEFAULT_SETTLE_MS,
  aggressiveness: "low",
  disabled: false,
};

export const LUMA_BY_AGGRESSIVENESS: Record<Aggressiveness, number> = {
  low: 12,
  normal: DEFAULT_BLACK_LUMA,
  high: 48,
};

const MENU_POSITIONS: readonly MenuPosition[] = ["top-right", "top-left"];
const AGGRESSIVENESS_LEVELS: readonly Aggressiveness[] = ["low", "normal", "high"];

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function normalizeSettings(raw: unknown): Settings {
  const source = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const menuPosition = MENU_POSITIONS.includes(source.menuPosition as MenuPosition)
    ? (source.menuPosition as MenuPosition)
    : DEFAULT_SETTINGS.menuPosition;
  const aggressiveness = AGGRESSIVENESS_LEVELS.includes(source.aggressiveness as Aggressiveness)
    ? (source.aggressiveness as Aggressiveness)
    : DEFAULT_SETTINGS.aggressiveness;
  return {
    menuPosition,
    slowScanMs: clampNumber(
      source.slowScanMs,
      DEFAULT_SETTINGS.slowScanMs,
      SETTING_LIMITS.slowScanMs.min,
      SETTING_LIMITS.slowScanMs.max,
    ),
    fastScanMs: clampNumber(
      source.fastScanMs,
      DEFAULT_SETTINGS.fastScanMs,
      SETTING_LIMITS.fastScanMs.min,
      SETTING_LIMITS.fastScanMs.max,
    ),
    settleMs: clampNumber(
      source.settleMs,
      DEFAULT_SETTINGS.settleMs,
      SETTING_LIMITS.settleMs.min,
      SETTING_LIMITS.settleMs.max,
    ),
    aggressiveness,
    disabled: source.disabled === true,
  };
}
