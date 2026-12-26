import {
  activeAspect,
  assessBars,
  detectBarsFromImageData,
  fitBox,
  INITIAL_SETTLE_STATE,
  stepBars,
  type Bars,
  type SettleState,
} from "./bars.ts";
import { createMenu } from "./menu.ts";
import {
  DEFAULT_SETTINGS,
  LUMA_BY_AGGRESSIVENESS,
  normalizeSettings,
  type Settings,
} from "./settings.ts";

type Mode = "view-box" | "resize";

interface FullscreenTarget {
  readonly video: HTMLVideoElement;
  readonly mode: Mode;
}

interface SavedStyle {
  readonly value: string;
  readonly priority: string;
}

interface FrozenCrop {
  readonly source: MediaProvider | string | null;
  readonly bars: Bars | null;
}

type SampleResult =
  | {
      readonly kind: "bars";
      readonly bars: Bars;
      readonly heavy: boolean;
      readonly plausible: boolean;
    }
  | { readonly kind: "invalid" }
  | { readonly kind: "tainted" };

interface GmApi {
  GM_getValue?: <T>(key: string, defaultValue: T) => T;
  GM_setValue?: (key: string, value: unknown) => void;
}

const STORAGE_KEY = "ultrawide-crop:settings";
const SAMPLE_MAX_EDGE = 640;
const POLL_MS = 750;
const FIRST_SCAN_DELAY_MS = 150;
// Heavy (dark, ambiguous) scenes wait this long before cropping so a fade or a
// dark cut cannot trigger a crop on its own.
const HEAVY_SETTLE_MS = 3000;

const SUPPORTS_OBJECT_VIEW_BOX =
  typeof CSS !== "undefined" && CSS.supports("object-view-box", "inset(0% 0% 0% 0%)");

const gm = globalThis as unknown as GmApi;

function loadSettings(): Settings {
  try {
    if (typeof gm.GM_getValue === "function") {
      return normalizeSettings(gm.GM_getValue<unknown>(STORAGE_KEY, null));
    }
    const stored = localStorage.getItem(STORAGE_KEY);
    return normalizeSettings(stored === null ? null : JSON.parse(stored));
  } catch {
    return normalizeSettings(null);
  }
}

function saveSettings(next: Settings): void {
  try {
    if (typeof gm.GM_setValue === "function") {
      gm.GM_setValue(STORAGE_KEY, next);
      return;
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage is unavailable; settings still work for this page session.
  }
}

let settings = loadSettings();
let activeVideo: HTMLVideoElement | null = null;
let activeMode: Mode | null = null;
let currentTarget: FullscreenTarget | null = null;
let settleState: SettleState = INITIAL_SETTLE_STATE;
let scanTimer: number | null = null;
let scanDelay = settings.fastScanMs;
let videoSizeKey = "";

const styleOverrides = new WeakMap<HTMLVideoElement, Map<string, SavedStyle>>();
const warnedTainted = new WeakSet<HTMLVideoElement>();
const pausedSources = new WeakMap<HTMLVideoElement, MediaProvider | string | null>();
const frozenSources = new WeakMap<HTMLVideoElement, FrozenCrop>();

let sampleCanvas: HTMLCanvasElement | null = null;
let sampleContext: CanvasRenderingContext2D | null = null;

function videoArea(video: HTMLVideoElement): number {
  const rect = video.getBoundingClientRect();
  return rect.width * rect.height;
}

function findVideoIn(root: ParentNode): HTMLVideoElement | null {
  const videos = Array.from(root.querySelectorAll("video"));
  if (videos.length > 0) {
    return videos.reduce((best, video) => (videoArea(video) > videoArea(best) ? video : best));
  }

  const hosts: Element[] = [];
  if (root instanceof Element && root.shadowRoot) hosts.push(root);
  hosts.push(...Array.from(root.querySelectorAll("*")).filter((element) => element.shadowRoot));
  for (const host of hosts) {
    const video = findVideoIn(host.shadowRoot as ShadowRoot);
    if (video) return video;
  }
  return null;
}

function viewportMatchesScreen(): boolean {
  return (
    Math.abs(window.innerWidth - screen.width) <= 2 &&
    Math.abs(window.innerHeight - screen.height) <= 2
  );
}

function findViewportVideo(): HTMLVideoElement | null {
  if (!viewportMatchesScreen()) return null;
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  let best: HTMLVideoElement | null = null;
  let bestArea = 0;

  for (const video of Array.from(document.querySelectorAll("video"))) {
    if (!video.isConnected || video.videoWidth <= 0) continue;
    const rect = video.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (rect.left < -1 || rect.top < -1 || rect.right > viewportWidth + 1 || rect.bottom > viewportHeight + 1) {
      continue;
    }
    const coversWidth = rect.width >= viewportWidth * 0.85;
    const coversHeight = rect.height >= viewportHeight * 0.85;
    const roomyWidth = rect.width >= viewportWidth * 0.5;
    const roomyHeight = rect.height >= viewportHeight * 0.5;
    if (!((coversWidth && roomyHeight) || (coversHeight && roomyWidth))) continue;
    const area = rect.width * rect.height;
    if (area > bestArea) {
      best = video;
      bestArea = area;
    }
  }
  return best;
}

function getFullscreenTarget(): FullscreenTarget | null {
  const fs =
    document.fullscreenElement ??
    (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement ??
    null;

  if (fs) {
    if (fs instanceof HTMLVideoElement) {
      // Native video fullscreen locks the element to the viewport with UA !important styles.
      // shortcut: native video fullscreen is cropped only with object-view-box; add a wrapper-fullscreen fallback if Firefox/Safari matter.
      return SUPPORTS_OBJECT_VIEW_BOX ? { video: fs, mode: "view-box" } : null;
    }
    const video = findVideoIn(fs);
    return video ? { video, mode: "resize" } : null;
  }

  const video = findViewportVideo();
  return video ? { video, mode: "resize" } : null;
}

function videoSourceKey(video: HTMLVideoElement): MediaProvider | string | null {
  return video.srcObject ?? video.currentSrc;
}

function isVideoPaused(video: HTMLVideoElement): boolean {
  return pausedSources.has(video) && pausedSources.get(video) === videoSourceKey(video);
}

function getFrozenCrop(video: HTMLVideoElement): FrozenCrop | null {
  const frozen = frozenSources.get(video);
  if (!frozen) return null;
  if (frozen.source !== videoSourceKey(video)) {
    frozenSources.delete(video);
    return null;
  }
  return frozen;
}

function isVideoFrozen(video: HTMLVideoElement): boolean {
  return getFrozenCrop(video) !== null;
}

function overrideStyles(video: HTMLVideoElement, desired: Record<string, string> | null): void {
  let saved = styleOverrides.get(video);
  if (!saved) {
    saved = new Map<string, SavedStyle>();
    styleOverrides.set(video, saved);
  }

  const desiredKeys = new Set(desired ? Object.keys(desired) : []);
  for (const [property, original] of Array.from(saved)) {
    if (desiredKeys.has(property)) continue;
    if (original.value === "") video.style.removeProperty(property);
    else video.style.setProperty(property, original.value, original.priority);
    saved.delete(property);
  }

  if (desired) {
    for (const [property, value] of Object.entries(desired)) {
      if (!saved.has(property)) {
        saved.set(property, {
          value: video.style.getPropertyValue(property),
          priority: video.style.getPropertyPriority(property),
        });
      }
      if (video.style.getPropertyValue(property) !== value || video.style.getPropertyPriority(property) !== "important") {
        video.style.setProperty(property, value, "important");
      }
    }
  }

  if (saved.size === 0) styleOverrides.delete(video);
}

function clearOverrides(video: HTMLVideoElement): void {
  overrideStyles(video, null);
}

function applyBars(video: HTMLVideoElement, mode: Mode, bars: Bars): void {
  if (bars.top + bars.bottom <= 0) {
    clearOverrides(video);
    return;
  }

  const left = bars.left ?? 0;
  const right = bars.right ?? 0;
  if (mode === "view-box") {
    const top = (bars.top * 100).toFixed(3);
    const bottom = (bars.bottom * 100).toFixed(3);
    const leftPercent = (left * 100).toFixed(3);
    const rightPercent = (right * 100).toFixed(3);
    overrideStyles(video, {
      "object-view-box": `inset(${top}% ${rightPercent}% ${bottom}% ${leftPercent}%)`,
      "object-fit": "contain",
      "object-position": "50% 50%",
    });
  } else {
    const aspect = activeAspect(video.videoWidth, video.videoHeight, bars);
    const viewportWidth = Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth);
    const viewportHeight = Math.min(window.innerHeight, document.documentElement.clientHeight || window.innerHeight);
    const box = fitBox(viewportWidth, viewportHeight, aspect);
    if (box.width <= 0 || box.height <= 0) {
      clearOverrides(video);
      return;
    }
    // Scale the whole source so its content rectangle fills the box, then clip the bars away.
    const contentWidth = video.videoWidth * (1 - left - right);
    const contentHeight = video.videoHeight * (1 - bars.top - bars.bottom);
    const scale = box.width / contentWidth;
    const fullWidth = video.videoWidth * scale;
    const fullHeight = video.videoHeight * scale;
    const boxLeft = (viewportWidth - box.width) / 2;
    const boxTop = (viewportHeight - box.height) / 2;
    const offsetLeft = boxLeft - left * fullWidth;
    const offsetTop = boxTop - bars.top * fullHeight;
    overrideStyles(video, {
      position: "fixed",
      left: `${offsetLeft.toFixed(3)}px`,
      right: "auto",
      top: `${offsetTop.toFixed(3)}px`,
      bottom: "auto",
      margin: "0px",
      width: `${fullWidth.toFixed(3)}px`,
      height: `${fullHeight.toFixed(3)}px`,
      "min-width": "0px",
      "min-height": "0px",
      "max-width": "none",
      "max-height": "none",
      padding: "0px",
      border: "0px",
      "box-sizing": "border-box",
      "object-fit": "fill",
      "object-position": "50% 50%",
      transform: "none",
      "clip-path":
        `inset(${(bars.top * fullHeight).toFixed(3)}px ${(right * fullWidth).toFixed(3)}px ` +
        `${(bars.bottom * fullHeight).toFixed(3)}px ${(left * fullWidth).toFixed(3)}px)`,
    });
  }
}

function getSampleContext(width: number, height: number): CanvasRenderingContext2D | null {
  if (!sampleCanvas) {
    sampleCanvas = document.createElement("canvas");
    sampleContext = sampleCanvas.getContext("2d", { willReadFrequently: true });
  }
  if (!sampleContext) return null;
  if (sampleCanvas.width !== width || sampleCanvas.height !== height) {
    sampleCanvas.width = width;
    sampleCanvas.height = height;
  }
  return sampleContext;
}

function viewportAspect(): number {
  const width = Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth);
  const height = Math.min(window.innerHeight, document.documentElement.clientHeight || window.innerHeight);
  return width > 0 && height > 0 ? width / height : 0;
}

function readBars(video: HTMLVideoElement): SampleResult {
  if (
    video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
    video.videoWidth <= 0 ||
    video.videoHeight <= 0
  ) {
    return { kind: "invalid" };
  }

  const scale = Math.min(1, SAMPLE_MAX_EDGE / Math.max(video.videoWidth, video.videoHeight));
  const width = Math.max(2, Math.round(video.videoWidth * scale));
  const height = Math.max(2, Math.round(video.videoHeight * scale));
  const context = getSampleContext(width, height);
  if (!context) return { kind: "invalid" };

  try {
    context.drawImage(video, 0, 0, width, height);
  } catch {
    return { kind: "invalid" };
  }

  let image: ImageData;
  try {
    image = context.getImageData(0, 0, width, height);
  } catch (error) {
    if (error instanceof DOMException && error.name === "SecurityError") return { kind: "tainted" };
    return { kind: "invalid" };
  }

  const blackLuma = LUMA_BY_AGGRESSIVENESS[settings.aggressiveness];
  const bars = detectBarsFromImageData(image.data, width, height, blackLuma);
  if (!bars) return { kind: "invalid" };
  const assessment = assessBars(image.data, width, height, bars, blackLuma, viewportAspect());
  return { kind: "bars", bars, heavy: assessment.heavy, plausible: assessment.plausible };
}

function stopScanning(): void {
  if (scanTimer !== null) {
    window.clearTimeout(scanTimer);
    scanTimer = null;
  }
}

function scanTick(): void {
  scanTimer = null;
  const video = activeVideo;
  const mode = activeMode;
  if (!video || !mode) return;

  const sizeKey = `${video.videoWidth}x${video.videoHeight}`;
  if (sizeKey !== videoSizeKey) {
    videoSizeKey = sizeKey;
    settleState = INITIAL_SETTLE_STATE;
    scanDelay = settings.fastScanMs;
  }

  const result = readBars(video);
  if (result.kind === "tainted") {
    // shortcut: cross-origin media without CORS taints the canvas; add manual bar calibration if such sites matter.
    if (!warnedTainted.has(video)) {
      warnedTainted.add(video);
      console.info("[Ultrawide Crop] Не удалось прочитать кадр видео (CORS). Обрезка недоступна для этого источника.");
    }
    return;
  }

  if (result.kind === "bars") {
    const wantsCrop = result.bars.top + result.bars.bottom > 0;
    if (wantsCrop && !result.plausible) {
      // Single dark edge, or a dark scene that would become implausibly wide:
      // keep the current state instead of cropping into the scene.
      scanDelay = settings.slowScanMs;
    } else {
      // Easy scenes crop at the configured settle window; heavy scenes need temporal confirmation.
      const settleMs = result.heavy ? HEAVY_SETTLE_MS : settings.settleMs;
      const step = stepBars(settleState, result.bars, performance.now(), settleMs);
      settleState = step.state;
      if (step.apply) applyBars(video, mode, step.apply);
      scanDelay = step.scanFast ? settings.fastScanMs : settings.slowScanMs;
    }
  }

  scanTimer = window.setTimeout(scanTick, scanDelay);
}

function startScanning(video: HTMLVideoElement): void {
  stopScanning();
  settleState = INITIAL_SETTLE_STATE;
  scanDelay = settings.fastScanMs;
  videoSizeKey = `${video.videoWidth}x${video.videoHeight}`;
  scanTimer = window.setTimeout(scanTick, FIRST_SCAN_DELAY_MS);
}

function deactivate(): void {
  stopScanning();
  if (activeVideo) clearOverrides(activeVideo);
  activeVideo = null;
  activeMode = null;
  settleState = INITIAL_SETTLE_STATE;
  videoSizeKey = "";
}

function restartActiveScanning(): void {
  const video = activeVideo;
  if (video) startScanning(video);
}

function updateSetting(key: keyof Settings, value: unknown): void {
  const next = normalizeSettings({ ...settings, [key]: value });
  if (next[key] === settings[key]) return;
  settings = next;
  saveSettings(settings);
  if (key === "disabled") syncNow();
  else if (key === "aggressiveness") restartActiveScanning();
  menu.refresh();
}

function handlePauseChange(paused: boolean): void {
  const target = currentTarget;
  if (!target) return;
  if (paused) pausedSources.set(target.video, videoSourceKey(target.video));
  else pausedSources.delete(target.video);
  syncNow();
  menu.refresh();
}

function handleFreezeToggle(): void {
  const target = currentTarget;
  if (!target) return;
  const video = target.video;
  if (getFrozenCrop(video)) {
    frozenSources.delete(video);
    if (activeVideo === video) startScanning(video);
  } else {
    frozenSources.set(video, {
      source: videoSourceKey(video),
      bars: activeVideo === video ? settleState.active : null,
    });
    if (activeVideo === video) stopScanning();
  }
  syncNow();
  menu.refresh();
}

function resetAllSettings(): void {
  settings = normalizeSettings(DEFAULT_SETTINGS);
  saveSettings(settings);
  if (currentTarget) {
    pausedSources.delete(currentTarget.video);
    frozenSources.delete(currentTarget.video);
  }
  syncNow();
  restartActiveScanning();
  menu.refresh();
}

const menu = createMenu({
  getSettings: () => settings,
  getPaused: () => (currentTarget ? isVideoPaused(currentTarget.video) : false),
  getFrozen: () => (currentTarget ? isVideoFrozen(currentTarget.video) : false),
  onSettingChange: updateSetting,
  onPauseChange: handlePauseChange,
  onFreezeToggle: handleFreezeToggle,
  onResetAll: resetAllSettings,
});

function syncNow(): void {
  const target = getFullscreenTarget();
  currentTarget = target;
  menu.setAvailable(target !== null);
  if (!target) {
    deactivate();
    return;
  }

  if (settings.disabled || isVideoPaused(target.video)) {
    deactivate();
    menu.refresh();
    return;
  }

  const frozen = getFrozenCrop(target.video);
  if (activeVideo === target.video && activeMode === target.mode) {
    const bars = frozen ? frozen.bars : settleState.active;
    if (bars && bars.top + bars.bottom > 0 && target.mode === "resize") {
      applyBars(target.video, target.mode, bars);
    }
    return;
  }

  deactivate();
  activeVideo = target.video;
  activeMode = target.mode;
  if (frozen) {
    settleState = { ...INITIAL_SETTLE_STATE, active: frozen.bars };
    if (frozen.bars) applyBars(target.video, target.mode, frozen.bars);
    menu.refresh();
    return;
  }
  startScanning(target.video);
  menu.refresh();
}

document.addEventListener("fullscreenchange", syncNow, true);
document.addEventListener("webkitfullscreenchange", syncNow, true);
window.addEventListener(
  "resize",
  () => {
    syncNow();
  },
  { passive: true },
);
document.addEventListener(
  "loadedmetadata",
  (event) => {
    const media = event.target;
    if (!(media instanceof HTMLVideoElement)) {
      syncNow();
      return;
    }
    if (isVideoPaused(media)) return;
    if (activeVideo === media) {
      if (getFrozenCrop(media)) return;
      settleState = INITIAL_SETTLE_STATE;
      clearOverrides(media);
      startScanning(media);
      menu.refresh();
      return;
    }
    syncNow();
  },
  true,
);
window.setInterval(syncNow, POLL_MS);
syncNow();
