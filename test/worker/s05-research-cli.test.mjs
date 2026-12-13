import assert from "node:assert/strict";
import test from "node:test";

import {
  isOfflineS05Command,
  runOfflineS05Command,
  runS05ResearchCommand
} from "../../apps/worker/dist/s05-research-cli.js";

const capture = () => {
  const out = [];
  return { out, h: { print: value => out.push(value) } };
};

test("S05-v1 baseline plans and fixture experiments run offline again, labelled research only", () => {
  assert.equal(isOfflineS05Command("research:s05:plan", new Map()), true);
  assert.equal(isOfflineS05Command("research:s05:run", new Map([["fixture", "cycles"]])), true);
  assert.equal(isOfflineS05Command("research:s05:run", new Map([["fixture", "cycles"], ["persist", "true"]])), false, "persisting needs the database path");
  assert.equal(isOfflineS05Command("research:s05:readiness", new Map([["offline", "true"]])), true);

  const plan = capture();
  assert.equal(runOfflineS05Command("research:s05:plan", new Map(), plan.h), true);
  assert.equal(plan.out[0].s05Role, "baseline");
  assert.match(plan.out[0].label, /PLAN ONLY/);
  assert.match(plan.out[0].label, /disabled in production/);

  const run = capture();
  assert.equal(runOfflineS05Command("research:s05:run", new Map([["experiment", "s05.core.canonical.1d"], ["fixture", "cycles"]]), run.h), true);
  assert.match(run.out[0].label, /FIXTURE RESULT, NOT EVIDENCE/);
  assert.match(run.out[0].s05Label, /S05-v1 RESEARCH BASELINE/);
});

test("the one-shot final OOS experiment is refused offline and on the database path", async () => {
  const flags = new Map([["experiment", "s05.core.final-oos.1d"], ["fixture", "cycles"]]);
  assert.throws(() => runOfflineS05Command("research:s05:run", flags, { print() {} }), /owner decision/u);
  await assert.rejects(
    () => runS05ResearchCommand({}, "research:s05:run", new Map([...flags, ["persist", "true"]]), { print() {}, required: (f, k) => f.get(k), isoMs() {}, actor: "test" }),
    /owner decision/u
  );
});

test("persisted S05 research refuses a production database before touching it", async () => {
  const previous = process.env.VIE_ENVIRONMENT;
  process.env.VIE_ENVIRONMENT = "production";
  try {
    await assert.rejects(
      () => runS05ResearchCommand({}, "research:s05:run", new Map([["experiment", "s05.core.canonical.1d"], ["fixture", "cycles"], ["persist", "true"]]),
        { print() {}, required: (f, k) => f.get(k), isoMs() {}, actor: "test" }),
      /production/u
    );
  } finally {
    if (previous === undefined) delete process.env.VIE_ENVIRONMENT;
    else process.env.VIE_ENVIRONMENT = previous;
  }
});

test("research:walk-forward is not handled by the experiment CLI (the gated admin command owns it)", async () => {
  assert.equal(await runS05ResearchCommand({}, "research:walk-forward", new Map(), { print() {}, required() {}, isoMs() {}, actor: "test" }), false);
});
