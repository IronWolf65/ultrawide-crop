import {
  DEFAULT_SETTINGS,
  SETTING_LIMITS,
  type MenuPosition,
  type Settings,
} from "./settings.ts";

export interface MenuHandlers {
  getSettings(): Settings;
  getPaused(): boolean;
  getFrozen(): boolean;
  onSettingChange(key: keyof Settings, value: unknown): void;
  onPauseChange(paused: boolean): void;
  onFreezeToggle(): void;
  onResetAll(): void;
}

export interface Menu {
  setAvailable(available: boolean): void;
  refresh(): void;
}

const HIDE_DELAY_MS = 3000;
const ACTIVITY_CHECK_MS = 250;
// Below typical fullscreen player top bar (~56px) so the icon never overlaps its buttons.
const ICON_TOP_PX = 64;

const SUPPORTS_POPOVER =
  typeof HTMLElement !== "undefined" && "showPopover" in HTMLElement.prototype;

const CSS = `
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

function elm<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { className?: string; text?: string; attrs?: Record<string, string> } = {},
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (props.className) element.className = props.className;
  if (props.text !== undefined) element.textContent = props.text;
  if (props.attrs) {
    for (const [name, value] of Object.entries(props.attrs)) element.setAttribute(name, value);
  }
  return element;
}

function option(value: string, label: string): HTMLOptionElement {
  const element = elm("option", { text: label });
  element.value = value;
  return element;
}

function resetButton(attr: string, value: string, label: string): HTMLButtonElement {
  return elm("button", {
    className: "reset",
    text: "↺",
    attrs: {
      type: "button",
      [attr]: value,
      title: label,
      "aria-label": label,
    },
  });
}

function label(text: string, htmlFor?: string, className = "label"): HTMLLabelElement {
  const element = elm("label", { className, text });
  if (htmlFor) element.htmlFor = htmlFor;
  return element;
}

function fullscreenElement(): Element | null {
  return (
    document.fullscreenElement ??
    (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement ??
    null
  );
}

export function createMenu(handlers: MenuHandlers): Menu {
  const host = document.createElement("div");
  const shadow = host.attachShadow({ mode: "open" });

  const style = document.createElement("style");
  style.textContent = CSS;
  shadow.appendChild(style);

  const wrap = elm("div", { className: "wrap" });

  const triggers = elm("div", { className: "triggers" });
  const freezeButton = elm("button", {
    className: "trigger",
    text: "📌",
    attrs: {
      type: "button",
      "data-freeze": "",
      "aria-pressed": "false",
      title: "Зафиксировать текущее кадрирование",
      "aria-label": "Зафиксировать текущее кадрирование",
    },
  });
  const trigger = elm("button", {
    className: "trigger",
    text: "⚙",
    attrs: {
      type: "button",
      "data-trigger": "",
      title: "Ultrawide Crop",
      "aria-label": "Открыть настройки Ultrawide Crop",
    },
  });
  triggers.append(freezeButton, trigger);
  wrap.appendChild(triggers);

  const panel = elm("div", {
    className: "panel",
    attrs: { role: "dialog", "aria-label": "Ultrawide Crop" },
  });
  panel.hidden = true;
  panel.appendChild(elm("div", { className: "title", text: "Ultrawide Crop" }));

  const positionRow = elm("div", { className: "row" });
  const positionSelect = elm("select", { attrs: { "data-key": "menuPosition" } });
  positionSelect.append(
    option("top-right", "Справа сверху"),
    option("top-left", "Слева сверху"),
  );
  positionRow.append(
    label("Позиция меню"),
    positionSelect,
    resetButton("data-reset", "menuPosition", "Сбросить позицию меню"),
  );
  panel.appendChild(positionRow);

  panel.appendChild(elm("div", { className: "section", text: "Скорость реакции" }));

  const sliders: ReadonlyArray<{
    key: "slowScanMs" | "fastScanMs" | "settleMs";
    label: string;
  }> = [
    { key: "slowScanMs", label: "Скан в покое, мс" },
    { key: "fastScanMs", label: "Быстрый скан, мс" },
    { key: "settleMs", label: "Окно стабилизации, мс" },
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
        step: String(limits.step),
      },
    });
    const output = elm("output", { attrs: { "data-output": slider.key } });
    row.append(
      label(slider.label, `uc-${slider.key}`),
      input,
      output,
      resetButton("data-reset", slider.key, `Сбросить: ${slider.label}`),
    );
    panel.appendChild(row);
  }

  const aggressivenessRow = elm("div", { className: "row" });
  const aggressivenessSelect = elm("select", { attrs: { "data-key": "aggressiveness" } });
  aggressivenessSelect.append(
    option("low", "Низкая"),
    option("normal", "Средняя"),
    option("high", "Высокая"),
  );
  aggressivenessRow.append(
    label("Агрессивность"),
    aggressivenessSelect,
    resetButton("data-reset", "aggressiveness", "Сбросить агрессивность"),
  );
  panel.appendChild(aggressivenessRow);

  panel.appendChild(elm("div", { className: "section", text: "Плагин" }));

  const disabledRow = elm("div", { className: "row" });
  const disabledLabel = elm("label", { className: "label check" });
  const disabledInput = elm("input", { attrs: { type: "checkbox", "data-key": "disabled" } });
  disabledLabel.append(disabledInput, document.createTextNode("Отключить плагин"));
  disabledRow.append(
    disabledLabel,
    resetButton("data-reset", "disabled", "Сбросить: включить плагин"),
  );
  panel.appendChild(disabledRow);

  const pauseRow = elm("div", { className: "row" });
  const pauseLabel = elm("label", { className: "label check" });
  const pauseInput = elm("input", { attrs: { type: "checkbox", "data-pause": "" } });
  pauseLabel.append(pauseInput, document.createTextNode("Приостановить для этого видео"));
  pauseRow.append(pauseLabel, resetButton("data-reset-pause", "", "Сбросить: возобновить"));
  panel.appendChild(pauseRow);

  panel.appendChild(
    elm("button", {
      className: "reset-all",
      text: "Сбросить все настройки",
      attrs: { type: "button", "data-reset-all": "" },
    }),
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

  function positionHost(position: MenuPosition): void {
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

  function closePopover(): void {
    try {
      if (host.matches(":popover-open")) host.hidePopover();
    } catch {
      // Already hidden.
    }
  }

  function openPopover(): void {
    try {
      if (!host.matches(":popover-open")) host.showPopover();
    } catch {
      // Fallback when showPopover is rejected: render as a regular fixed element.
      host.style.setProperty("display", "block", "important");
    }
  }

  function attachHost(): void {
    if (!available) return;
    const fs = fullscreenElement();
    const containerFs = fs && !(fs instanceof HTMLVideoElement) ? fs : null;
    const wantPopover = !containerFs && SUPPORTS_POPOVER;
    const parent: Element = containerFs ?? document.documentElement;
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

  function markActivity(): void {
    lastActivity = performance.now();
  }

  function applyControlValue(control: HTMLInputElement | HTMLSelectElement, value: unknown): void {
    if (control instanceof HTMLInputElement && control.type === "checkbox") {
      control.checked = value === true;
    } else if (control.value !== String(value)) {
      control.value = String(value);
    }
  }

  function refresh(): void {
    const settings = handlers.getSettings();
    positionHost(settings.menuPosition);
    for (const control of Array.from(
      shadow.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-key]"),
    )) {
      const key = control.dataset.key as keyof Settings;
      applyControlValue(control, settings[key]);
    }
    for (const output of Array.from(
      shadow.querySelectorAll<HTMLOutputElement>("[data-output]"),
    )) {
      const key = output.dataset.output as "slowScanMs" | "fastScanMs" | "settleMs";
      const text = String(settings[key]);
      if (output.textContent !== text) output.textContent = text;
    }
    pauseInput.checked = handlers.getPaused();
    const frozen = handlers.getFrozen();
    freezeButton.classList.toggle("active", frozen);
    freezeButton.setAttribute("aria-pressed", String(frozen));
    const freezeLabel = frozen
      ? "Вернуть автокадрирование"
      : "Зафиксировать текущее кадрирование";
    freezeButton.title = freezeLabel;
    freezeButton.setAttribute("aria-label", freezeLabel);
  }

  function changeSetting(key: keyof Settings, value: unknown): void {
    handlers.onSettingChange(key, value);
    refresh();
  }

  function togglePanel(): void {
    if (!available) return;
    panel.hidden = !panel.hidden;
    markActivity();
    if (!panel.hidden) refresh();
  }

  shadow.addEventListener("input", (event) => {
    markActivity();
    const target = event.target;
    if (target instanceof HTMLInputElement && target.type === "range" && target.dataset.key) {
      changeSetting(target.dataset.key as keyof Settings, Number(target.value));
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
        changeSetting(target.dataset.key as keyof Settings, target.checked);
      }
    } else if (target instanceof HTMLSelectElement && target.dataset.key) {
      changeSetting(target.dataset.key as keyof Settings, target.value);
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
      const key = resetButtonElement.dataset.reset as keyof Settings;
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
    setAvailable(next: boolean): void {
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
    refresh,
  };
}
