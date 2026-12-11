import assert from "node:assert/strict";
import test from "node:test";
import { parseEngineChildResult } from "../../apps/product/dist/index.js";

test("[P-ENG-02] product runtime captures the structured S05 engine result", () => {
 const result={event:"engine_result",status:"completed",runId:"42",series:102,evaluated:102,blocked:0,failed:0};
 assert.deepEqual(parseEngineChildResult('worker started\n'+JSON.stringify(result)+'\n'),result);
});
test("[P-ENG-03] product runtime captures baseline results and crashes only", () => {
 const baseline={event:"baseline_engine_result",series:124,evaluated:124,ready:123,failed:0};
 assert.deepEqual(parseEngineChildResult(JSON.stringify(baseline)),baseline);
 const crashed={event:"engine_crashed",error:"controlled test failure"};
 assert.deepEqual(parseEngineChildResult(JSON.stringify(crashed)),crashed);
 assert.equal(parseEngineChildResult("plain log line\n{invalid-json}\n"),null);
});
