import { isSignalEligible } from "@vie-mavi/domain";

const safeMode = true;

console.info("[vie-mavi] worker process started");
console.info("[vie-mavi] mode:", safeMode ? "safe-mode" : "active");
console.info("[vie-mavi] market-data subscriptions: disabled");
console.info("[vie-mavi] signal generation: disabled");
console.info("[vie-mavi] live execution: not implemented");

void isSignalEligible;
