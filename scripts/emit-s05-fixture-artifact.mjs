import { createHash } from "node:crypto";
import { generateArtifacts } from "./generate-research-artifacts.mjs";

const file = "research/s05/fixture-experiment-results.v1.json";
const generated = JSON.stringify(generateArtifacts()[file], null, 2) + "\n";
const encoded = Buffer.from(generated, "utf8").toString("base64");
const chunkSize = 2_500;
const chunks = Math.ceil(encoded.length / chunkSize);
console.log("S05_FIXTURE_META " + JSON.stringify({
  file,
  bytes: Buffer.byteLength(generated),
  sha256: createHash("sha256").update(generated).digest("hex"),
  chunks,
  chunkSize
}));
for (let index = 0; index < chunks; index += 1) {
  const chunk = encoded.slice(index * chunkSize, (index + 1) * chunkSize);
  console.log("S05_FIXTURE_CHUNK_" + String(index).padStart(3, "0") + ":" + chunk);
}
