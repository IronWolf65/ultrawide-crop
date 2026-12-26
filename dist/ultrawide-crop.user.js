// ==UserScript==
// @name         Ultrawide Crop
// @namespace    https://local.ultrawide-crop/
// @version      0.1.2
// @author       IronWolf65
// @description  Crops baked-in horizontal black bars from fullscreen video without cropping the picture.
// @icon         https://raw.githubusercontent.com/IronWolf65/ultrawide-crop/main/assets/icon-128.png
// @match        *://*/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @updateURL    https://github.com/IronWolf65/ultrawide-crop/releases/latest/download/ultrawide-crop.user.js
// @downloadURL  https://github.com/IronWolf65/ultrawide-crop/releases/latest/download/ultrawide-crop.user.js
// ==/UserScript==

"use strict";
(() => {
  // src/bars.ts
  var NO_BARS = Object.freeze({ top: 0, bottom: 0, left: 0, right: 0 });
  var DEFAULT_BLACK_LUMA = 24;
  var MIN_CONTENT_FRACTION = 0.15;
  var MIN_CROP_FRACTION = 0.01;
  var ROW_ZONES = 8;
  var ZONE_BRIGHT_FRACTION = 5e-3;
  var BLACK_CHROMA_TOLERANCE = 8;
  var BOUNDARY_BAND_ROWS = 3;
  var HEAVY_BOUNDARY_PICTURE_FRACTION = 0.05;
  var STANDARD_MAX_ACTIVE_ASPECT = 2.6;
  var VIEWPORT_ASPECT_TOLERANCE = 1.05;
  var SAMPLE_TOLERANCE = 4e-3;
  var CHANGE_TOLERANCE = 0.01;
  var DEFAULT_SETTLE_MS = 600;
  var MIN_SETTLE_SAMPLES = 3;
  function pixelIsPicture(r, g, b, blackLuma) {
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    return luma > blackLuma || chroma > BLACK_CHROMA_TOLERANCE;
  }
  function rowIsBlack(row, y, blackLuma) {
    const zoneSize = new Array(ROW_ZONES).fill(0);
    const offsets = new Uint16Array(ROW_ZONES);
    const remaining = new Uint16Array(ROW_ZONES);
    for (let zone = 0; zone < ROW_ZONES; zone += 1) {
      const from = Math.floor(zone * row.width / ROW_ZONES);
      const to = Math.floor((zone + 1) * row.width / ROW_ZONES);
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
  function colIsBlack(row, x, fromY, toY, blackLuma) {
    const span = toY - fromY;
    for (let zone = 0; zone < ROW_ZONES; zone += 1) {
      const from = fromY + Math.floor(zone * span / ROW_ZONES);
      const to = fromY + Math.floor((zone + 1) * span / ROW_ZONES);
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
  function assessBars(data, width, height, bars, blackLuma, viewportAspect2) {
    if (bars.top + bars.bottom <= 0) return { heavy: false, plausible: true };
    const contentStart = Math.round(bars.top * height) + 1;
    const contentEnd = height - Math.round(bars.bottom * height) - 2;
    const band = Math.min(BOUNDARY_BAND_ROWS, Math.max(1, contentEnd - contentStart + 1));
    const boundaryFraction = (fromRow) => {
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
    if (bars.bottom > 0 && boundaryFraction(Math.max(contentStart, contentEnd - band + 1)) < HEAVY_BOUNDARY_PICTURE_FRACTION) {
      heavy = true;
    }
    const aspect = activeAspect(width, height, { top: bars.top, bottom: bars.bottom });
    const allowed = Math.max(STANDARD_MAX_ACTIVE_ASPECT, viewportAspect2 * VIEWPORT_ASPECT_TOLERANCE);
    const twoSided = bars.top > 0 && bars.bottom > 0;
    const plausible = twoSided && (!heavy || aspect <= allowed);
    return { heavy, plausible };
  }
  function detectBarsFromImageData(data, width, height, blackLuma = DEFAULT_BLACK_LUMA) {
    if (width <= 0 || height <= 0 || data.length < width * height * 4) return null;
    const row = { data, width };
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
  function activeAspect(videoWidth, videoHeight, bars) {
    if (videoWidth <= 0 || videoHeight <= 0) return 0;
    const contentWidth = videoWidth * (1 - (bars.left ?? 0) - (bars.right ?? 0));
    const contentHeight = videoHeight * (1 - bars.top - bars.bottom);
    return contentWidth > 0 && contentHeight > 0 ? contentWidth / contentHeight : videoWidth / videoHeight;
  }
  function fitBox(viewportWidth, viewportHeight, aspect) {
    if (viewportWidth <= 0 || viewportHeight <= 0 || aspect <= 0) return { width: 0, height: 0 };
    const scale = Math.min(viewportWidth / aspect, viewportHeight) * (1 - 1e-6);
    return { width: aspect * scale, height: scale };
  }
  var INITIAL_SETTLE_STATE = {
    active: null,
    candidate: [],
    candidateSince: 0
  };
  function barsClose(first, second, tolerance) {
    return Math.abs(first.top - second.top) <= tolerance && Math.abs(first.bottom - second.bottom) <= tolerance && Math.abs((first.left ?? 0) - (second.left ?? 0)) <= tolerance && Math.abs((first.right ?? 0) - (second.right ?? 0)) <= tolerance;
  }
  function averageBars(samples) {
    const average = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
    return {
      top: average(samples.map((sample) => sample.top)),
      bottom: average(samples.map((sample) => sample.bottom)),
      left: average(samples.map((sample) => sample.left ?? 0)),
      right: average(samples.map((sample) => sample.right ?? 0))
    };
  }
  function stepBars(previous, sample, now, settleMs = DEFAULT_SETTLE_MS) {
    if (previous.active !== null && previous.active.top + previous.active.bottom > 0 && sample.top + sample.bottom <= 0) {
      return {
        state: { active: NO_BARS, candidate: [], candidateSince: 0 },
        apply: NO_BARS,
        scanFast: false
      };
    }
    const sameCandidate = previous.candidate.length > 0 && barsClose(previous.candidate[0], sample, SAMPLE_TOLERANCE);
    const candidate = sameCandidate ? [...previous.candidate, sample] : [sample];
    const candidateSince = sameCandidate ? previous.candidateSince : now;
    const settled = candidate.length >= MIN_SETTLE_SAMPLES && now - candidateSince >= settleMs;
    const matchesActive = previous.active !== null && barsClose(previous.active, sample, CHANGE_TOLERANCE);
    if (!settled) {
      return {
        state: { active: previous.active, candidate, candidateSince },
        apply: null,
        scanFast: !matchesActive
      };
    }
    const bars = averageBars(candidate);
    const unchanged = previous.active !== null && barsClose(previous.active, bars, CHANGE_TOLERANCE);
    return {
      state: {
        active: unchanged ? previous.active : bars,
        candidate: [sample],
        candidateSince: now
      },
      apply: unchanged ? null : bars,
      scanFast: false
    };
  }

  // src/settings.ts
  var SETTING_LIMITS = {
    slowScanMs: { min: 200, max: 5e3, step: 100 },
    fastScanMs: { min: 50, max: 1e3, step: 50 },
    settleMs: { min: 100, max: 3e3, step: 100 }
  };
  var DEFAULT_SETTINGS = {
    menuPosition: "top-right",
    slowScanMs: 1e3,
    fastScanMs: 200,
    settleMs: DEFAULT_SETTLE_MS,
    aggressiveness: "low",
    disabled: false
  };
  var LUMA_BY_AGGRESSIVENESS = {
    low: 12,
    normal: DEFAULT_BLACK_LUMA,
    high: 48
  };
  var MENU_POSITIONS = ["top-right", "top-left"];
  var AGGRESSIVENESS_LEVELS = ["low", "normal", "high"];
  function clampNumber(value, fallback, min, max) {
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, Math.round(value)));
  }
  function normalizeSettings(raw) {
    const source = typeof raw === "object" && raw !== null ? raw : {};
    const menuPosition = MENU_POSITIONS.includes(source.menuPosition) ? source.menuPosition : DEFAULT_SETTINGS.menuPosition;
    const aggressiveness = AGGRESSIVENESS_LEVELS.includes(source.aggressiveness) ? source.aggressiveness : DEFAULT_SETTINGS.aggressiveness;
    return {
      menuPosition,
      slowScanMs: clampNumber(
        source.slowScanMs,
        DEFAULT_SETTINGS.slowScanMs,
        SETTING_LIMITS.slowScanMs.min,
        SETTING_LIMITS.slowScanMs.max
      ),
      fastScanMs: clampNumber(
        source.fastScanMs,
        DEFAULT_SETTINGS.fastScanMs,
        SETTING_LIMITS.fastScanMs.min,
        SETTING_LIMITS.fastScanMs.max
      ),
      settleMs: clampNumber(
        source.settleMs,
        DEFAULT_SETTINGS.settleMs,
        SETTING_LIMITS.settleMs.min,
        SETTING_LIMITS.settleMs.max
      ),
      aggressiveness,
      disabled: source.disabled === true
    };
  }

  // src/menu.ts
  var HIDE_DELAY_MS = 3e3;
  var ACTIVITY_CHECK_MS = 250;
  var ICON_TOP_PX = 64;
  var SUPPORTS_POPOVER = typeof HTMLElement !== "undefined" && "showPopover" in HTMLElement.prototype;
  var CSS2 = `
.wrap {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
}
.wrap.left { align-items: flex-start; }
.triggers { display: flex; gap: 8px; }
.trigger {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.22);
  border-radius: 50%;
  background: rgba(20, 20, 24, 0.72);
  color: #f0f0f4;
  font: 16px/1 system-ui, -apple-system, "Segoe UI", sans-serif;
  cursor: pointer;
  opacity: 0.78;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.4);
}
.trigger:hover, .trigger:focus-visible { opacity: 1; background: rgba(38, 38, 46, 0.95); }
.trigger.active { opacity: 1; border-color: #4da3ff; background: rgba(77, 163, 255, 0.85); color: #fff; }
.trigger.active:hover, .trigger.active:focus-visible { background: rgba(77, 163, 255, 0.95); }
.panel {
  box-sizing: border-box;
  width: 348px;
  max-height: calc(100vh - 116px);
  overflow-y: auto;
  padding: 10px 12px;
  border-radius: 10px;
  background: rgba(20, 20, 24, 0.96);
  color: #e8e8ec;
  font: 12px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif;
  border: 1px solid rgba(255, 255, 255, 0.14);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.5);
  user-select: none;
}
.panel[hidden] { display: none; }
.title { font-size: 13px; font-weight: 600; margin-bottom: 6px; }
.section {
  margin: 9px 0 4px;
  color: #8f8f9b;
  font-size: 11px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}
.row { display: flex; align-items: center; gap: 6px; min-height: 24px; margin: 3px 0; }
.label { flex: 1 1 auto; min-width: 0; }
.row.slider .label { flex: 0 0 118px; }
.label.check { display: flex; align-items: center; cursor: pointer; }
select {
  flex: 0 1 128px;
  min-width: 0;
  padding: 2px 4px;
  border: 1px solid #44444d;
  border-radius: 5px;
  background: #2a2a30;
  color: #e8e8ec;
  font-size: 12px;
}
input[type="range"] { flex: 1 1 70px; min-width: 60px; accent-color: #4da3ff; }
input[type="checkbox"] { margin: 0 6px 0 0; accent-color: #4da3ff; }
output { flex: 0 0 40px; text-align: right; color: #b8b8c2; font-variant-numeric: tabular-nums; }
button {
  border: 1px solid #44444d;
  border-radius: 5px;
  background: #2a2a30;
  color: #e8e8ec;
  font: inherit;
  cursor: pointer;
}
button:hover { background: #3a3a43; }
.reset { flex: 0 0 24px; width: 24px; height: 24px; padding: 0; line-height: 1; }
.reset-all { width: 100%; margin-top: 9px; padding: 5px; }
`;
  function elm(tag, props = {}) {
    const element = document.createElement(tag);
    if (props.className) element.className = props.className;
    if (props.text !== void 0) element.textContent = props.text;
    if (props.attrs) {
      for (const [name, value] of Object.entries(props.attrs)) element.setAttribute(name, value);
    }
    return element;
  }
  function option(value, label2) {
    const element = elm("option", { text: label2 });
    element.value = value;
    return element;
  }
  function resetButton(attr, value, label2) {
    return elm("button", {
      className: "reset",
      text: "\u21BA",
      attrs: {
        type: "button",
        [attr]: value,
        title: label2,
        "aria-label": label2
      }
    });
  }
  function label(text, htmlFor, className = "label") {
    const element = elm("label", { className, text });
    if (htmlFor) element.htmlFor = htmlFor;
    return element;
  }
  function fullscreenElement() {
    return document.fullscreenElement ?? document.webkitFullscreenElement ?? null;
  }
  function createMenu(handlers) {
    const host = document.createElement("div");
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = CSS2;
    shadow.appendChild(style);
    const wrap = elm("div", { className: "wrap" });
    const triggers = elm("div", { className: "triggers" });
    const freezeButton = elm("button", {
      className: "trigger",
      text: "\u{1F4CC}",
      attrs: {
        type: "button",
        "data-freeze": "",
        "aria-pressed": "false",
        title: "\u0417\u0430\u0444\u0438\u043A\u0441\u0438\u0440\u043E\u0432\u0430\u0442\u044C \u0442\u0435\u043A\u0443\u0449\u0435\u0435 \u043A\u0430\u0434\u0440\u0438\u0440\u043E\u0432\u0430\u043D\u0438\u0435",
        "aria-label": "\u0417\u0430\u0444\u0438\u043A\u0441\u0438\u0440\u043E\u0432\u0430\u0442\u044C \u0442\u0435\u043A\u0443\u0449\u0435\u0435 \u043A\u0430\u0434\u0440\u0438\u0440\u043E\u0432\u0430\u043D\u0438\u0435"
      }
    });
    const trigger = elm("button", {
      className: "trigger",
      text: "\u2699",
      attrs: {
        type: "button",
        "data-trigger": "",
        title: "Ultrawide Crop",
        "aria-label": "\u041E\u0442\u043A\u0440\u044B\u0442\u044C \u043D\u0430\u0441\u0442\u0440\u043E\u0439\u043A\u0438 Ultrawide Crop"
      }
    });
    triggers.append(freezeButton, trigger);
    wrap.appendChild(triggers);
    const panel = elm("div", {
      className: "panel",
      attrs: { role: "dialog", "aria-label": "Ultrawide Crop" }
    });
    panel.hidden = true;
    panel.appendChild(elm("div", { className: "title", text: "Ultrawide Crop" }));
    const positionRow = elm("div", { className: "row" });
    const positionSelect = elm("select", { attrs: { "data-key": "menuPosition" } });
    positionSelect.append(
      option("top-right", "\u0421\u043F\u0440\u0430\u0432\u0430 \u0441\u0432\u0435\u0440\u0445\u0443"),
      option("top-left", "\u0421\u043B\u0435\u0432\u0430 \u0441\u0432\u0435\u0440\u0445\u0443")
    );
    positionRow.append(
      label("\u041F\u043E\u0437\u0438\u0446\u0438\u044F \u043C\u0435\u043D\u044E"),
      positionSelect,
      resetButton("data-reset", "menuPosition", "\u0421\u0431\u0440\u043E\u0441\u0438\u0442\u044C \u043F\u043E\u0437\u0438\u0446\u0438\u044E \u043C\u0435\u043D\u044E")
    );
    panel.appendChild(positionRow);
    panel.appendChild(elm("div", { className: "section", text: "\u0421\u043A\u043E\u0440\u043E\u0441\u0442\u044C \u0440\u0435\u0430\u043A\u0446\u0438\u0438" }));
    const sliders = [
      { key: "slowScanMs", label: "\u0421\u043A\u0430\u043D \u0432 \u043F\u043E\u043A\u043E\u0435, \u043C\u0441" },
      { key: "fastScanMs", label: "\u0411\u044B\u0441\u0442\u0440\u044B\u0439 \u0441\u043A\u0430\u043D, \u043C\u0441" },
      { key: "settleMs", label: "\u041E\u043A\u043D\u043E \u0441\u0442\u0430\u0431\u0438\u043B\u0438\u0437\u0430\u0446\u0438\u0438, \u043C\u0441" }
    ];
    for (const slider of sliders) {
      const limits = SETTING_LIMITS[slider.key];
      const row = elm("div", { className: "row slider" });
      const input = elm("input", {
        attrs: {
          id: `uc-${slider.key}`,
          type: "range",
          "data-key": slider.key,
          min: String(limits.min),
          max: String(limits.max),
          step: String(limits.step)
        }
      });
      const output = elm("output", { attrs: { "data-output": slider.key } });
      row.append(
        label(slider.label, `uc-${slider.key}`),
        input,
        output,
        resetButton("data-reset", slider.key, `\u0421\u0431\u0440\u043E\u0441\u0438\u0442\u044C: ${slider.label}`)
      );
      panel.appendChild(row);
    }
    const aggressivenessRow = elm("div", { className: "row" });
    const aggressivenessSelect = elm("select", { attrs: { "data-key": "aggressiveness" } });
    aggressivenessSelect.append(
      option("low", "\u041D\u0438\u0437\u043A\u0430\u044F"),
      option("normal", "\u0421\u0440\u0435\u0434\u043D\u044F\u044F"),
      option("high", "\u0412\u044B\u0441\u043E\u043A\u0430\u044F")
    );
    aggressivenessRow.append(
      label("\u0410\u0433\u0440\u0435\u0441\u0441\u0438\u0432\u043D\u043E\u0441\u0442\u044C"),
      aggressivenessSelect,
      resetButton("data-reset", "aggressiveness", "\u0421\u0431\u0440\u043E\u0441\u0438\u0442\u044C \u0430\u0433\u0440\u0435\u0441\u0441\u0438\u0432\u043D\u043E\u0441\u0442\u044C")
    );
    panel.appendChild(aggressivenessRow);
    panel.appendChild(elm("div", { className: "section", text: "\u041F\u043B\u0430\u0433\u0438\u043D" }));
    const disabledRow = elm("div", { className: "row" });
    const disabledLabel = elm("label", { className: "label check" });
    const disabledInput = elm("input", { attrs: { type: "checkbox", "data-key": "disabled" } });
    disabledLabel.append(disabledInput, document.createTextNode("\u041E\u0442\u043A\u043B\u044E\u0447\u0438\u0442\u044C \u043F\u043B\u0430\u0433\u0438\u043D"));
    disabledRow.append(
      disabledLabel,
      resetButton("data-reset", "disabled", "\u0421\u0431\u0440\u043E\u0441\u0438\u0442\u044C: \u0432\u043A\u043B\u044E\u0447\u0438\u0442\u044C \u043F\u043B\u0430\u0433\u0438\u043D")
    );
    panel.appendChild(disabledRow);
    const pauseRow = elm("div", { className: "row" });
    const pauseLabel = elm("label", { className: "label check" });
    const pauseInput = elm("input", { attrs: { type: "checkbox", "data-pause": "" } });
    pauseLabel.append(pauseInput, document.createTextNode("\u041F\u0440\u0438\u043E\u0441\u0442\u0430\u043D\u043E\u0432\u0438\u0442\u044C \u0434\u043B\u044F \u044D\u0442\u043E\u0433\u043E \u0432\u0438\u0434\u0435\u043E"));
    pauseRow.append(pauseLabel, resetButton("data-reset-pause", "", "\u0421\u0431\u0440\u043E\u0441\u0438\u0442\u044C: \u0432\u043E\u0437\u043E\u0431\u043D\u043E\u0432\u0438\u0442\u044C"));
    panel.appendChild(pauseRow);
    panel.appendChild(
      elm("button", {
        className: "reset-all",
        text: "\u0421\u0431\u0440\u043E\u0441\u0438\u0442\u044C \u0432\u0441\u0435 \u043D\u0430\u0441\u0442\u0440\u043E\u0439\u043A\u0438",
        attrs: { type: "button", "data-reset-all": "" }
      })
    );
    wrap.appendChild(panel);
    shadow.appendChild(wrap);
    host.style.setProperty("position", "fixed", "important");
    host.style.setProperty("inset", "auto", "important");
    host.style.setProperty("z-index", "2147483647", "important");
    host.style.setProperty("margin", "0", "important");
    host.style.setProperty("padding", "0", "important");
    host.style.setProperty("border", "0", "important");
    host.style.setProperty("background", "transparent", "important");
    host.style.setProperty("width", "fit-content", "important");
    host.style.setProperty("height", "fit-content", "important");
    host.style.setProperty("max-width", "none", "important");
    host.style.setProperty("max-height", "none", "important");
    let available = false;
    let usingPopover = false;
    let lastActivity = 0;
    function positionHost(position) {
      host.style.setProperty("top", `${ICON_TOP_PX}px`, "important");
      if (position === "top-left") {
        host.style.setProperty("left", "12px", "important");
        host.style.setProperty("right", "auto", "important");
      } else {
        host.style.setProperty("right", "12px", "important");
        host.style.setProperty("left", "auto", "important");
      }
      wrap.classList.toggle("left", position === "top-left");
    }
    function closePopover() {
      try {
        if (host.matches(":popover-open")) host.hidePopover();
      } catch {
      }
    }
    function openPopover() {
      try {
        if (!host.matches(":popover-open")) host.showPopover();
      } catch {
        host.style.setProperty("display", "block", "important");
      }
    }
    function attachHost() {
      if (!available) return;
      const fs = fullscreenElement();
      const containerFs = fs && !(fs instanceof HTMLVideoElement) ? fs : null;
      const wantPopover = !containerFs && SUPPORTS_POPOVER;
      const parent = containerFs ?? document.documentElement;
      if (host.parentNode === parent && usingPopover === wantPopover) {
        if (usingPopover) openPopover();
        return;
      }
      if (usingPopover) closePopover();
      usingPopover = wantPopover;
      if (usingPopover) {
        host.setAttribute("popover", "manual");
        host.style.removeProperty("display");
        parent.appendChild(host);
        openPopover();
      } else {
        host.removeAttribute("popover");
        host.style.removeProperty("display");
        parent.appendChild(host);
      }
    }
    function markActivity() {
      lastActivity = performance.now();
    }
    function applyControlValue(control, value) {
      if (control instanceof HTMLInputElement && control.type === "checkbox") {
        control.checked = value === true;
      } else if (control.value !== String(value)) {
        control.value = String(value);
      }
    }
    function refresh() {
      const settings2 = handlers.getSettings();
      positionHost(settings2.menuPosition);
      for (const control of Array.from(
        shadow.querySelectorAll("[data-key]")
      )) {
        const key = control.dataset.key;
        applyControlValue(control, settings2[key]);
      }
      for (const output of Array.from(
        shadow.querySelectorAll("[data-output]")
      )) {
        const key = output.dataset.output;
        const text = String(settings2[key]);
        if (output.textContent !== text) output.textContent = text;
      }
      pauseInput.checked = handlers.getPaused();
      const frozen = handlers.getFrozen();
      freezeButton.classList.toggle("active", frozen);
      freezeButton.setAttribute("aria-pressed", String(frozen));
      const freezeLabel = frozen ? "\u0412\u0435\u0440\u043D\u0443\u0442\u044C \u0430\u0432\u0442\u043E\u043A\u0430\u0434\u0440\u0438\u0440\u043E\u0432\u0430\u043D\u0438\u0435" : "\u0417\u0430\u0444\u0438\u043A\u0441\u0438\u0440\u043E\u0432\u0430\u0442\u044C \u0442\u0435\u043A\u0443\u0449\u0435\u0435 \u043A\u0430\u0434\u0440\u0438\u0440\u043E\u0432\u0430\u043D\u0438\u0435";
      freezeButton.title = freezeLabel;
      freezeButton.setAttribute("aria-label", freezeLabel);
    }
    function changeSetting(key, value) {
      handlers.onSettingChange(key, value);
      refresh();
    }
    function togglePanel() {
      if (!available) return;
      panel.hidden = !panel.hidden;
      markActivity();
      if (!panel.hidden) refresh();
    }
    shadow.addEventListener("input", (event) => {
      markActivity();
      const target = event.target;
      if (target instanceof HTMLInputElement && target.type === "range" && target.dataset.key) {
        changeSetting(target.dataset.key, Number(target.value));
      }
    });
    shadow.addEventListener("change", (event) => {
      markActivity();
      const target = event.target;
      if (target instanceof HTMLInputElement) {
        if (target.type === "range") return;
        if (target.hasAttribute("data-pause")) {
          handlers.onPauseChange(target.checked);
          refresh();
          return;
        }
        if (target.type === "checkbox" && target.dataset.key) {
          changeSetting(target.dataset.key, target.checked);
        }
      } else if (target instanceof HTMLSelectElement && target.dataset.key) {
        changeSetting(target.dataset.key, target.value);
      }
    });
    shadow.addEventListener("click", (event) => {
      markActivity();
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest("[data-trigger]")) {
        togglePanel();
        return;
      }
      if (target.closest("[data-freeze]")) {
        handlers.onFreezeToggle();
        refresh();
        return;
      }
      const resetButtonElement = target.closest("[data-reset]");
      if (resetButtonElement instanceof HTMLElement && resetButtonElement.dataset.reset) {
        const key = resetButtonElement.dataset.reset;
        changeSetting(key, DEFAULT_SETTINGS[key]);
        return;
      }
      if (target.closest("[data-reset-pause]")) {
        handlers.onPauseChange(false);
        refresh();
        return;
      }
      if (target.closest("[data-reset-all]")) {
        handlers.onResetAll();
        refresh();
      }
    });
    window.setInterval(() => {
      if (!available || panel.hidden) return;
      if (host.matches(":hover")) {
        lastActivity = performance.now();
        return;
      }
      if (performance.now() - lastActivity >= HIDE_DELAY_MS) panel.hidden = true;
    }, ACTIVITY_CHECK_MS);
    return {
      setAvailable(next) {
        if (!next) {
          if (!available) return;
          available = false;
          panel.hidden = true;
          if (usingPopover) closePopover();
          usingPopover = false;
          if (host.isConnected) host.remove();
          return;
        }
        available = true;
        attachHost();
        refresh();
      },
      refresh
    };
  }

  // src/index.ts
  var STORAGE_KEY = "ultrawide-crop:settings";
  var SAMPLE_MAX_EDGE = 640;
  var POLL_MS = 750;
  var FIRST_SCAN_DELAY_MS = 150;
  var HEAVY_SETTLE_MS = 3e3;
  var SUPPORTS_OBJECT_VIEW_BOX = typeof CSS !== "undefined" && CSS.supports("object-view-box", "inset(0% 0% 0% 0%)");
  var gm = globalThis;
  function loadSettings() {
    try {
      if (typeof gm.GM_getValue === "function") {
        return normalizeSettings(gm.GM_getValue(STORAGE_KEY, null));
      }
      const stored = localStorage.getItem(STORAGE_KEY);
      return normalizeSettings(stored === null ? null : JSON.parse(stored));
    } catch {
      return normalizeSettings(null);
    }
  }
  function saveSettings(next) {
    try {
      if (typeof gm.GM_setValue === "function") {
        gm.GM_setValue(STORAGE_KEY, next);
        return;
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
    }
  }
  var settings = loadSettings();
  var activeVideo = null;
  var activeMode = null;
  var currentTarget = null;
  var settleState = INITIAL_SETTLE_STATE;
  var scanTimer = null;
  var scanDelay = settings.fastScanMs;
  var videoSizeKey = "";
  var styleOverrides = /* @__PURE__ */ new WeakMap();
  var warnedTainted = /* @__PURE__ */ new WeakSet();
  var pausedSources = /* @__PURE__ */ new WeakMap();
  var frozenSources = /* @__PURE__ */ new WeakMap();
  var sampleCanvas = null;
  var sampleContext = null;
  function videoArea(video) {
    const rect = video.getBoundingClientRect();
    return rect.width * rect.height;
  }
  function findVideoIn(root) {
    const videos = Array.from(root.querySelectorAll("video"));
    if (videos.length > 0) {
      return videos.reduce((best, video) => videoArea(video) > videoArea(best) ? video : best);
    }
    const hosts = [];
    if (root instanceof Element && root.shadowRoot) hosts.push(root);
    hosts.push(...Array.from(root.querySelectorAll("*")).filter((element) => element.shadowRoot));
    for (const host of hosts) {
      const video = findVideoIn(host.shadowRoot);
      if (video) return video;
    }
    return null;
  }
  function viewportMatchesScreen() {
    return Math.abs(window.innerWidth - screen.width) <= 2 && Math.abs(window.innerHeight - screen.height) <= 2;
  }
  function findViewportVideo() {
    if (!viewportMatchesScreen()) return null;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    let best = null;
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
      if (!(coversWidth && roomyHeight || coversHeight && roomyWidth)) continue;
      const area = rect.width * rect.height;
      if (area > bestArea) {
        best = video;
        bestArea = area;
      }
    }
    return best;
  }
  function getFullscreenTarget() {
    const fs = document.fullscreenElement ?? document.webkitFullscreenElement ?? null;
    if (fs) {
      if (fs instanceof HTMLVideoElement) {
        return SUPPORTS_OBJECT_VIEW_BOX ? { video: fs, mode: "view-box" } : null;
      }
      const video2 = findVideoIn(fs);
      return video2 ? { video: video2, mode: "resize" } : null;
    }
    const video = findViewportVideo();
    return video ? { video, mode: "resize" } : null;
  }
  function videoSourceKey(video) {
    return video.srcObject ?? video.currentSrc;
  }
  function isVideoPaused(video) {
    return pausedSources.has(video) && pausedSources.get(video) === videoSourceKey(video);
  }
  function getFrozenCrop(video) {
    const frozen = frozenSources.get(video);
    if (!frozen) return null;
    if (frozen.source !== videoSourceKey(video)) {
      frozenSources.delete(video);
      return null;
    }
    return frozen;
  }
  function isVideoFrozen(video) {
    return getFrozenCrop(video) !== null;
  }
  function overrideStyles(video, desired) {
    let saved = styleOverrides.get(video);
    if (!saved) {
      saved = /* @__PURE__ */ new Map();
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
            priority: video.style.getPropertyPriority(property)
          });
        }
        if (video.style.getPropertyValue(property) !== value || video.style.getPropertyPriority(property) !== "important") {
          video.style.setProperty(property, value, "important");
        }
      }
    }
    if (saved.size === 0) styleOverrides.delete(video);
  }
  function clearOverrides(video) {
    overrideStyles(video, null);
  }
  function applyBars(video, mode, bars) {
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
        "object-position": "50% 50%"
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
        "clip-path": `inset(${(bars.top * fullHeight).toFixed(3)}px ${(right * fullWidth).toFixed(3)}px ${(bars.bottom * fullHeight).toFixed(3)}px ${(left * fullWidth).toFixed(3)}px)`
      });
    }
  }
  function getSampleContext(width, height) {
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
  function viewportAspect() {
    const width = Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth);
    const height = Math.min(window.innerHeight, document.documentElement.clientHeight || window.innerHeight);
    return width > 0 && height > 0 ? width / height : 0;
  }
  function readBars(video) {
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || video.videoWidth <= 0 || video.videoHeight <= 0) {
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
    let image;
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
  function stopScanning() {
    if (scanTimer !== null) {
      window.clearTimeout(scanTimer);
      scanTimer = null;
    }
  }
  function scanTick() {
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
      if (!warnedTainted.has(video)) {
        warnedTainted.add(video);
        console.info("[Ultrawide Crop] \u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u043F\u0440\u043E\u0447\u0438\u0442\u0430\u0442\u044C \u043A\u0430\u0434\u0440 \u0432\u0438\u0434\u0435\u043E (CORS). \u041E\u0431\u0440\u0435\u0437\u043A\u0430 \u043D\u0435\u0434\u043E\u0441\u0442\u0443\u043F\u043D\u0430 \u0434\u043B\u044F \u044D\u0442\u043E\u0433\u043E \u0438\u0441\u0442\u043E\u0447\u043D\u0438\u043A\u0430.");
      }
      return;
    }
    if (result.kind === "bars") {
      const wantsCrop = result.bars.top + result.bars.bottom > 0;
      if (wantsCrop && !result.plausible) {
        scanDelay = settings.slowScanMs;
      } else {
        const settleMs = result.heavy ? HEAVY_SETTLE_MS : settings.settleMs;
        const step = stepBars(settleState, result.bars, performance.now(), settleMs);
        settleState = step.state;
        if (step.apply) applyBars(video, mode, step.apply);
        scanDelay = step.scanFast ? settings.fastScanMs : settings.slowScanMs;
      }
    }
    scanTimer = window.setTimeout(scanTick, scanDelay);
  }
  function startScanning(video) {
    stopScanning();
    settleState = INITIAL_SETTLE_STATE;
    scanDelay = settings.fastScanMs;
    videoSizeKey = `${video.videoWidth}x${video.videoHeight}`;
    scanTimer = window.setTimeout(scanTick, FIRST_SCAN_DELAY_MS);
  }
  function deactivate() {
    stopScanning();
    if (activeVideo) clearOverrides(activeVideo);
    activeVideo = null;
    activeMode = null;
    settleState = INITIAL_SETTLE_STATE;
    videoSizeKey = "";
  }
  function restartActiveScanning() {
    const video = activeVideo;
    if (video) startScanning(video);
  }
  function updateSetting(key, value) {
    const next = normalizeSettings({ ...settings, [key]: value });
    if (next[key] === settings[key]) return;
    settings = next;
    saveSettings(settings);
    if (key === "disabled") syncNow();
    else if (key === "aggressiveness") restartActiveScanning();
    menu.refresh();
  }
  function handlePauseChange(paused) {
    const target = currentTarget;
    if (!target) return;
    if (paused) pausedSources.set(target.video, videoSourceKey(target.video));
    else pausedSources.delete(target.video);
    syncNow();
    menu.refresh();
  }
  function handleFreezeToggle() {
    const target = currentTarget;
    if (!target) return;
    const video = target.video;
    if (getFrozenCrop(video)) {
      frozenSources.delete(video);
      if (activeVideo === video) startScanning(video);
    } else {
      frozenSources.set(video, {
        source: videoSourceKey(video),
        bars: activeVideo === video ? settleState.active : null
      });
      if (activeVideo === video) stopScanning();
    }
    syncNow();
    menu.refresh();
  }
  function resetAllSettings() {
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
  var menu = createMenu({
    getSettings: () => settings,
    getPaused: () => currentTarget ? isVideoPaused(currentTarget.video) : false,
    getFrozen: () => currentTarget ? isVideoFrozen(currentTarget.video) : false,
    onSettingChange: updateSetting,
    onPauseChange: handlePauseChange,
    onFreezeToggle: handleFreezeToggle,
    onResetAll: resetAllSettings
  });
  function syncNow() {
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
    { passive: true }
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
    true
  );
  window.setInterval(syncNow, POLL_MS);
  syncNow();
})();
