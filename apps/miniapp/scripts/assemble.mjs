// Assemble the Mini App bundle: build/*.js (tsc output) + static/ → dist/, with a content-hashed
// asset directory (served immutable) and the AC-UI-03 initial-JS budget enforced (<= 150 KB gzip).
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUILD = path.join(ROOT, "build");
const STATIC = path.join(ROOT, "static");
const DIST = path.join(ROOT, "dist");
export const BUDGET_GZIP_BYTES = 150 * 1024;

const js = readdirSync(BUILD).filter(f => f.endsWith(".js")).sort();
if (!js.includes("main.js")) throw new Error("build/main.js missing: run tsc first");
const css = readFileSync(path.join(STATIC, "styles.css"));
const hash = createHash("sha256");
for (const f of js) hash.update(f).update(readFileSync(path.join(BUILD, f)));
hash.update(css);
const id = hash.digest("hex").slice(0, 12);

rmSync(DIST, { recursive: true, force: true });
const assets = path.join(DIST, "assets", id);
mkdirSync(assets, { recursive: true });
let gzipTotal = 0, rawTotal = 0;
const files = [];
for (const f of js) {
  const body = readFileSync(path.join(BUILD, f));
  const text = body.toString("utf8");
  // Built from parts so this guard is not itself a reference to the unverified SDK object.
  if (new RegExp("initData" + "Unsafe", "u").test(text)) throw new Error(f + " references the unverified initData object");
  if (/\b(eval|Function)\s*\(/u.test(text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//gu, ""))) throw new Error(f + " uses eval/Function");
  cpSync(path.join(BUILD, f), path.join(assets, f));
  const gz = gzipSync(body, { level: 9 }).length;
  gzipTotal += gz; rawTotal += body.length;
  files.push({ file: f, bytes: body.length, gzipBytes: gz });
}
cpSync(path.join(STATIC, "styles.css"), path.join(assets, "styles.css"));
writeFileSync(path.join(DIST, "index.html"), readFileSync(path.join(STATIC, "index.html"), "utf8").replaceAll("__BUILD__", id));
const manifest = { buildId: id, jsFiles: files.length, jsBytes: rawTotal, jsGzipBytes: gzipTotal, cssGzipBytes: gzipSync(css, { level: 9 }).length, budgetGzipBytes: BUDGET_GZIP_BYTES, withinBudget: gzipTotal <= BUDGET_GZIP_BYTES, files };
writeFileSync(path.join(DIST, "build-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
if (!manifest.withinBudget) throw new Error("Mini App JS is " + gzipTotal + " B gzip; budget " + BUDGET_GZIP_BYTES + " B (AC-UI-03)");
console.log("miniapp: dist/assets/" + id + " · " + files.length + " modules · " + (gzipTotal / 1024).toFixed(1) + " KB gzip JS (budget 150 KB)");
