import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  S05_V1_BASELINE,
  S05PolicyError,
  assertS05ResearchEnvironment,
  buildS05ExperimentMatrix,
  classifyS05Config,
  classifyS05Protocol,
  defaultS05Config,
  matrixHash,
  protocolHash,
  s05ConfigHash,
  s05ProtocolV1,
  validateProtocol
} from "../../packages/research/dist/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const v1 = validateProtocol(s05ProtocolV1());

test("S05-v1 baseline identity is pinned: configs, frozen protocol file and pre-registered matrix (ADR 0017)", () => {
  assert.equal(S05_V1_BASELINE.strategyVersion, "s05-v1");
  assert.equal(S05_V1_BASELINE.production, "disabled");
  assert.ok(Object.isFrozen(S05_V1_BASELINE) && Object.isFrozen(S05_V1_BASELINE.configHashes));
  for (const tf of ["1d", "4h"]) assert.equal(s05ConfigHash(defaultS05Config(tf)), S05_V1_BASELINE.configHashes[tf], tf);
  const file = validateProtocol(JSON.parse(readFileSync(path.join(ROOT, "config/s05-real-data-protocol.v1.json"), "utf8")));
  assert.equal(protocolHash(file), S05_V1_BASELINE.protocolHash);
  assert.equal(protocolHash(v1), S05_V1_BASELINE.protocolHash);
  assert.equal(v1.protocolId, S05_V1_BASELINE.protocolId);
  assert.equal(matrixHash(buildS05ExperimentMatrix(v1)), S05_V1_BASELINE.matrixHash);
});

test("S05-v1 cannot be edited in place, and every other S05 version is refused: S05 is discontinued", () => {
  assert.deepEqual(classifyS05Config(defaultS05Config("1d")), { kind: "baseline", strategyVersion: "s05-v1" });
  assert.throws(() => classifyS05Config({ ...defaultS05Config("1d"), entryScoreThreshold: "0.7" }), /immutable research baseline/u);
  assert.throws(() => classifyS05Config({ ...defaultS05Config("1d"), version: "s05-v1-research-lb20" }), S05PolicyError);
  for (const bad of ["s05-v0", "s05-v1b", "s05-v2_x", "S05-V2", "s05-v02"]) assert.throws(() => classifyS05Config({ ...defaultS05Config("1d"), version: bad }), S05PolicyError, bad);
  for (const formerSuccessor of ["s05-v2", "s05-v12", "s05-v3-breakout.a", "s05-v4-adaptive-regime"]) {
    assert.throws(() => classifyS05Config({ ...defaultS05Config("1d"), version: formerSuccessor, entryScoreThreshold: "0.7" }), /discontinued/u, formerSuccessor);
  }
});

test("only the frozen S05-v1 protocol is accepted; any changed or successor protocol is refused", () => {
  assert.equal(classifyS05Protocol(v1).kind, "baseline");
  assert.throws(() => classifyS05Protocol({ ...v1, grid: [...v1.grid, { entryScoreThreshold: "0.65" }] }), /discontinued/u);
  const successor = { ...v1, protocolId: "s05-v2-x-real-data", baseConfig: { ...v1.baseConfig, version: "s05-v2-x" } };
  assert.throws(() => classifyS05Protocol(successor), /discontinued/u);
  assert.equal(buildS05ExperimentMatrix(v1).length > 0, true, "the baseline's pre-registered matrix is preserved as evidence");
});

test("S05 research refuses a production environment", () => {
  assert.throws(() => assertS05ResearchEnvironment("production"), /production/u);
  for (const env of [undefined, "research", "development", "test"]) assert.doesNotThrow(() => assertS05ResearchEnvironment(env));
});

test("no successor research definition exists; S05-v1 keeps the original definition", async () => {
  const { s05ResearchStrategy, s05ResearchStrategyFor } = await import("../../packages/research/dist/index.js");
  assert.equal(s05ResearchStrategyFor(defaultS05Config("1d")), s05ResearchStrategy);
  for (const version of ["s05-v2-x", "s05-v3", "s05-v1-research-lb20"]) {
    assert.throws(() => s05ResearchStrategyFor({ version }), /discontinued/u, version);
  }
});
