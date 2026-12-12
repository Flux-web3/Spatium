import assert from "node:assert/strict";
import test from "node:test";

import {
  ensureResearchStrategyVersion,
  ensureS05StrategyVersion,
  s05ParameterSpecification,
  s05RuleSpecification
} from "../../packages/persistence/dist/index.js";
import {
  defaultS05Config,
  s05ResearchStrategy
} from "../../packages/research/dist/index.js";

function strategyRepositorySpy() {
  const calls = [];
  return {
    calls,
    ensureStrategyVersion: async (...args) => { calls.push(args); }
  };
}

test("generic persistence writes the exact registered strategy ID, version and specifications", async () => {
  const signals = strategyRepositorySpy();
  const registration = s05ResearchStrategy.registration(defaultS05Config("1d"));

  await ensureResearchStrategyVersion(signals, registration);

  assert.equal(signals.calls.length, 1);
  assert.equal(signals.calls[0][0], "VIE-S05");
  assert.equal(signals.calls[0][1], "s05-v1");
  assert.deepEqual(signals.calls[0][3], s05RuleSpecification());
  assert.deepEqual(signals.calls[0][4], s05ParameterSpecification());
  assert.equal(signals.calls[0][5], undefined);
});

test("legacy S05 persistence helper delegates through the shared registration contract", async () => {
  const signals = strategyRepositorySpy();

  await ensureS05StrategyVersion(signals, defaultS05Config("1d"));

  assert.equal(signals.calls.length, 1);
  assert.equal(signals.calls[0][0], "VIE-S05");
  assert.equal(signals.calls[0][1], "s05-v1");
  assert.deepEqual(signals.calls[0][3], s05ResearchStrategy.registration(defaultS05Config("1d")).ruleSpecification);
  assert.deepEqual(signals.calls[0][4], s05ResearchStrategy.registration(defaultS05Config("1d")).parameterSpecification);
});

test("generic persistence rejects empty strategy registration identity", async () => {
  const signals = strategyRepositorySpy();

  await assert.rejects(
    ensureResearchStrategyVersion(signals, {
      strategyId: "",
      strategyVersion: "s1",
      description: "invalid",
      ruleSpecification: {},
      parameterSpecification: {}
    }),
    /requires an ID/u
  );
  assert.equal(signals.calls.length, 0);
});
