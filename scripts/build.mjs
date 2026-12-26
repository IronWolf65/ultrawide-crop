import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = new URL("..", import.meta.url);
const pkg = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
const outfile = fileURLToPath(new URL("dist/ultrawide-crop.user.js", root));

const USCRIPT_URL = "https://github.com/IronWolf65/ultrawide-crop/releases/latest/download/ultrawide-crop.user.js";
const ICON_URL = "https://raw.githubusercontent.com/IronWolf65/ultrawide-crop/main/assets/icon-128.png";
const banner = `// ==UserScript==
// @name         Ultrawide Crop
// @namespace    https://local.ultrawide-crop/
// @version      ${pkg.version}
// @author       IronWolf65
// @description  Crops baked-in horizontal black bars from fullscreen video without cropping the picture.
// @icon         ${ICON_URL}
// @match        *://*/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @updateURL    ${USCRIPT_URL}
// @downloadURL  ${USCRIPT_URL}
// ==/UserScript==
`;

await mkdir(fileURLToPath(new URL("dist/", root)), { recursive: true });
await build({
  entryPoints: [fileURLToPath(new URL("src/index.ts", root))],
  outfile,
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["chrome100", "firefox100", "safari15"],
  banner: { js: banner },
  legalComments: "none",
});
