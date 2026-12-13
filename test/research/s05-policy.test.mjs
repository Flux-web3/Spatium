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

test("S05-v1 cannot be edited in place; changed parameters must declare a successor version", () => {
  assert.deepEqual(classifyS05Config(defaultS05Config("1d")), { kind: "baseline", strategyVersion: "s05-v1" });
  assert.throws(() => classifyS05Config({ ...defaultS05Config("1d"), entryScoreThreshold: "0.7" }), S05PolicyError);
  assert.throws(() => classifyS05Config({ ...defaultS05Config("1d"), version: "s05-v1-research-lb20" }), /reserved for the baseline/u);
  for (const bad of ["s05-v0", "s05-v1b", "s05-v2_x", "S05-V2", "s05-v02"]) assert.throws(() => classifyS05Config({ ...defaultS05Config("1d"), version: bad }), S05PolicyError, bad);
  for (const ok of ["s05-v2", "s05-v12", "s05-v3-breakout.a"]) {
    assert.deepEqual(classifyS05Config({ ...defaultS05Config("1d"), version: ok, entryScoreThreshold: "0.7" }), { kind: "successor_candidate", strategyVersion: ok });
  }
});

test("a changed protocol is a successor protocol with its own id; its experiments never collide with the baseline's", () => {
  assert.equal(classifyS05Protocol(v1).kind, "baseline");
  assert.throws(() => classifyS05Protocol({ ...v1, grid: [...v1.grid, { entryScoreThreshold: "0.65" }] }), /successor protocol/u);
  const sameId = { ...v1, baseConfig: { ...v1.baseConfig, version: "s05-v2-x" } };
  assert.throws(() => classifyS05Protocol(sameId), /its own protocolId/u);
  const successor = { ...sameId, protocolId: "s05-v2-x-real-data" };
  assert.deepEqual(classifyS05Protocol(successor), { kind: "successor_candidate", strategyVersion: "s05-v2-x" });
  const baselineIds = new Set(buildS05ExperimentMatrix(v1).map(m => m.experimentId));
  const successorMatrix = buildS05ExperimentMatrix(successor);
  assert.ok(successorMatrix.every(m => !baselineIds.has(m.experimentId) && m.experimentId.startsWith("s05.s05-v2-x.")));
  assert.ok(successorMatrix.every(m => !m.strategyVersion.startsWith("s05-v1")), "successor diagnostics never use the baseline's reserved names");
  const families = m => new Set(m.map(x => x.family));
  assert.deepEqual(families(successorMatrix), families(buildS05ExperimentMatrix(v1)), "families are shared so trial counts accumulate");
});

test("S05 research refuses a production environment", () => {
  assert.throws(() => assertS05ResearchEnvironment("production"), /production/u);
  for (const env of [undefined, "research", "development", "test"]) assert.doesNotThrow(() => assertS05ResearchEnvironment(env));
});

test("a successor runs under its own registered research definition; S05-v1 keeps the original definition", async () => {
  const { s05ResearchStrategy, s05ResearchStrategyFor, validateResearchStrategyConfig } = await import("../../packages/research/dist/index.js");
  assert.equal(s05ResearchStrategyFor(defaultS05Config("1d")), s05ResearchStrategy);
  const successor = { ...defaultS05Config("1d"), version: "s05-v2-x", entryScoreThreshold: "0.7" };
  const definition = s05ResearchStrategyFor(successor);
  assert.equal(definition.strategyVersion, "s05-v2-x");
  assert.equal(s05ResearchStrategyFor(successor), definition, "one definition per successor version");
  assert.equal(definition.registration(validateResearchStrategyConfig(definition, successor)).strategyVersion, "s05-v2-x");
  assert.throws(() => validateResearchStrategyConfig(s05ResearchStrategy, successor), /does not match/u, "a successor is never evaluated as S05-v1");
  assert.throws(() => s05ResearchStrategyFor({ version: "s05-v1-research-lb20" }), /neither the S05-v1 baseline nor a declared successor/u);
});
