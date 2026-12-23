/**
 * B27: the Mini App and the Telegram bot must use the same definitions. The Mini App is dependency-free
 * (it cannot import the product package), so parity is enforced here against the real modules of both.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CONTEXT_TEXT, EXPLANATION_TITLES } from "../../apps/miniapp/build/screens-surges.js";
import { parseRoute } from "../../apps/miniapp/build/router.js";
import { CONTEXT_LABELS, driverExplanationLines } from "../../packages/product/dist/index.js";
import { classifyMove, explainSurge } from "../../packages/fundamentals/dist/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("[B27-SHARED-01] surge context labels are identical in the Mini App and the bot", () => {
  const botVisible = Object.fromEntries(Object.entries(CONTEXT_LABELS).filter(([, v]) => v !== ""));
  assert.deepEqual(CONTEXT_TEXT, botVisible);
  assert.equal(CONTEXT_LABELS.hidden, "", "hidden context renders nothing on either surface");
});

test("[B27-SHARED-02] every explanation status the fundamentals engine can produce has a Mini App title and an alert line", () => {
  const move = classifyMove(null, null);
  const ev = over => ({ eventId: "e", tier: "POTENTIAL_CATALYST", relationship: "DIRECT", status: "CORROBORATED", sourceConfidence: "PRIMARY_CONFIRMED", category: "PROTOCOL_UPGRADE", ...over });
  const produced = new Set([
    explainSurge({ investigated: false, events: [], move }),
    explainSurge({ investigated: true, events: [], move }),
    explainSurge({ investigated: true, events: [ev()], move }),
    explainSurge({ investigated: true, events: [ev({ sourceConfidence: "SINGLE_SOURCE" })], move })
  ].map(e => e.status));
  assert.deepEqual([...produced].sort(), Object.keys(EXPLANATION_TITLES).sort());
  for (const status of produced) {
    const lines = driverExplanationLines(explainSurge(status === "NOT_INVESTIGATED" ? { investigated: false, events: [], move }
      : { investigated: true, events: status === "NO_DRIVER_ESTABLISHED" ? [] : [ev(status === "POSSIBLE_EXPLANATION" ? { sourceConfidence: "SINGLE_SOURCE" } : {})], move }), true);
    const vocabulary = Object.values(CONTEXT_TEXT);
    assert.ok(vocabulary.some(label => lines[0].startsWith(label)), status + ": alert line starts with a shared label: " + lines[0]);
  }
});

test("[B27-SHARED-03] every Mini App deep link the bot sends opens a real Mini App screen", () => {
  const sources = ["bot.ts", "notifications.ts"].map(f => readFileSync(path.join(ROOT, "packages/product/src", f), "utf8")).join("\n");
  const routes = [...sources.matchAll(/miniAppButton\([^)]*?,\s*"[^"]*"\s*,\s*"([^"]+)"\)/gu)].map(m => m[1]);
  assert.ok(routes.length >= 8, "found the bot's deep links");
  for (const route of new Set(routes)) {
    const parsed = parseRoute("#" + route);
    assert.equal(parsed.path, route, route + " is not rewritten to another screen");
  }
});
