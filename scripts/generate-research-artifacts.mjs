#!/usr/bin/env node
// Regenerates the committed VIE-001 and S05 research-readiness artifacts from
// code. Deterministic: no clock, no network, no randomness (seeded only).
// Usage: node scripts/generate-research-artifacts.mjs [--check]
//   --check: exit 1 if any committed artifact differs from a fresh generation.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_FILL_MODEL, buildBaselinePolicyComparison, buildS05ExperimentMatrix, buildS05Readiness, matrixHash, proposedBaselinePolicy,
  baselinePolicyHash, protocolHash, runS05Experiment, s05ProtocolV1, syntheticS05Fixture, validateProtocol
} from "../packages/research/dist/index.js";

// S05-v1 is an immutable research baseline (ADR 0017). The fixture-results artefact is a
// frozen baseline record produced by replay engine vie-replay-v1 (commit 68d5db0); bc78d17
// moved replay to vie-replay-v2. Fixture runs are allowed again, but this record is never
// rewritten: --check verifies its pinned SHA-256 instead, and write mode skips it.
export const FROZEN_S05_ARTIFACTS = Object.freeze({
  "research/s05/fixture-experiment-results.v1.json": "cc0a06b68e6b31d153436726a2369fec657e4b971240b63694e0b8a9a00eb56d"
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const json = value => JSON.stringify(value, null, 2) + "\n";

export function generateArtifacts() {
  const protocol = validateProtocol(JSON.parse(readFileSync(path.join(ROOT, "config/s05-real-data-protocol.v1.json"), "utf8")));
  const policy = proposedBaselinePolicy();
  const matrix = buildS05ExperimentMatrix(protocol);
  const costRegister = JSON.parse(readFileSync(path.join(ROOT, "config/cost-and-margin-source-register.v1.json"), "utf8"));
  const cycles = syntheticS05Fixture("cycles");
  const whipsaw = syntheticS05Fixture("whipsaw");
  const fourHour = syntheticS05Fixture("cycles", "BTCUSDT", "4h", Date.UTC(2022, 0, 1));
  const fixtureResults = matrix.map(manifest => {
    const candles = manifest.timeframe === "4h" ? fourHour : manifest.family === "s05.neg.whipsaw-fixture" ? whipsaw : cycles;
    const r = runS05Experiment({ manifest, protocol, candles, dataClass: "fixture", funding: { status: "not_applicable" }, fill: DEFAULT_FILL_MODEL });
    return { experimentId: r.experimentId, manifestHash: r.manifestHash, status: r.status, reasons: r.reasons, evidenceLabel: r.evidenceLabel, dataSnapshotHash: r.dataSnapshotHash, resultHash: r.resultHash, outputs: r.outputs };
  });
  return {
    "config/vie001-baseline-policy.proposed.v2.json": { ...policy, _comment: undefined },
    "research/vie001/baseline-policy-comparison.v1.json": buildBaselinePolicyComparison(),
    "research/s05/experiment-matrix.v1.json": {
      schema: "vie-s05-experiment-matrix-v1", protocolId: protocol.protocolId, protocolHash: protocolHash(protocol), matrixHash: matrixHash(matrix),
      note: "Pre-registered before any real data. Fixture runs are software checks only.", experiments: matrix
    },
    "research/s05/readiness.offline.v1.json": buildS05Readiness({ protocol, series: [], costRegister }),
    "research/s05/fixture-experiment-results.v1.json": {
      schema: "vie-s05-fixture-results-v1",
      evidenceLabel: "fixture_not_evidence",
      warning: "DETERMINISTIC SYNTHETIC FIXTURES. These numbers exercise the software; they are not market results, not evidence of profitability, and must never rank or promote a configuration.",
      protocolHash: protocolHash(protocol), matrixHash: matrixHash(matrix), proposedBaselinePolicyHash: baselinePolicyHash(policy),
      results: fixtureResults
    }
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes("--check");
  let differs = 0;
  for (const [file, value] of Object.entries(generateArtifacts())) {
    const target = path.join(ROOT, file);
    const text = json(value);
    if (Object.hasOwn(FROZEN_S05_ARTIFACTS, file)) {
      let frozen = "";
      try { frozen = readFileSync(target, "utf8"); } catch { frozen = ""; }
      const digest = createHash("sha256").update(frozen).digest("hex");
      if (digest !== FROZEN_S05_ARTIFACTS[file]) { differs += 1; process.stderr.write("frozen artefact altered: " + file + "\n"); }
      continue;
    }
    if (check) {
      let current = "";
      try { current = readFileSync(target, "utf8"); } catch { current = ""; }
      if (current !== text) { differs += 1; process.stderr.write("differs: " + file + "\n"); }
    } else {
      writeFileSync(target, text);
      process.stdout.write("wrote " + file + "\n");
    }
  }
  if (differs > 0) process.exit(1);
}
