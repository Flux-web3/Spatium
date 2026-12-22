/**
 * S05 research policy (owner decision, 13 Dec 2026; docs/DECISIONS/0017-s05-research-baseline-policy.md).
 *
 * - S05-v1 is an immutable research baseline. Its identity is pinned below: the default 1d/4h
 *   configurations, the frozen real-data protocol and its pre-registered experiment matrix. Any change to
 *   those definitions changes a hash and fails the policy test. S05-v1 cannot be edited in place.
 * - S05 is discontinued (owner decision, 22 Dec 2026; docs/DECISIONS/0018-s05-discontinued.md). The
 *   successor-candidate path that ADR 0017 opened is closed: every version other than the unchanged
 *   S05-v1 baseline is refused, so S05 cannot return under a new version number. S05-v1 stays only as
 *   historical research evidence.
 * - S05 is disabled in production. Nothing here issues, publishes or activates a signal. The one-shot
 *   final out-of-sample evaluation stays behind a recorded owner decision.
 *
 * The S05 engine supports only 1d/4h research timeframes. Under the trade-timeframe policy
 * (docs/INTRADAY-TRADING-TIMEFRAME-POLICY.md) neither may carry a trade decision. So every S05 run,
 * baseline or successor, is research only. A successor meant for activation must be re-specified as a
 * 5m–1h strategy through the generic strategy contract, and pass the deployment gate like any other
 * strategy.
 */
import { buildS05ExperimentMatrix, matrixHash } from "./s05-experiments.js";
import { protocolHash, type S05Protocol } from "./s05-protocol.js";
import { s05ConfigHash, type S05Config } from "./s05.js";
import { S05_SUCCESSOR_STRATEGY_VERSION } from "./s05-strategy.js";

export const S05_BASELINE_VERSION = "s05-v1" as const;

/** Pinned identity of the immutable S05-v1 research baseline. */
export const S05_V1_BASELINE = Object.freeze({
  strategyId: "VIE-S05",
  strategyVersion: S05_BASELINE_VERSION,
  role: "immutable_research_baseline",
  production: "disabled",
  /** s05ConfigHash(defaultS05Config(timeframe)). */
  configHashes: Object.freeze({
    "1d": "6e8a59ca5c39c56e86b01b26806ab78cb15649b22ab9286424c33dc74a962ff3",
    "4h": "e3dd15a417cdd8a669f3622237ab8bbb3582d0bd32620880aba3b1553ea82cb2"
  }),
  protocolId: "s05-real-data-v1",
  /** protocolHash of config/s05-real-data-protocol.v1.json (= s05ProtocolV1()). */
  protocolHash: "9d8951922091a989156e8d9bdd004a0fa85673d116c6b256fea7938bf4ba6d76",
  /** matrixHash(buildS05ExperimentMatrix(v1 protocol)): the pre-registered diagnostics belong to the baseline. */
  matrixHash: "10ec3ed06120b18cae37a65464a19cc4d3e78c03e0ac1c1607ae2fa21340414d"
});

/** Names the former successor path used (s05-v2, s05-v3-<name>, ...). They are now refused as discontinued. */
export const S05_SUCCESSOR_VERSION_PATTERN = S05_SUCCESSOR_STRATEGY_VERSION;

export type S05ResearchRole = { readonly kind: "baseline"; readonly strategyVersion: typeof S05_BASELINE_VERSION };

export const S05_DISCONTINUED_REASON =
  "S05 is discontinued (owner decision, 22 Dec 2026; ADR 0018). Only the unchanged S05-v1 baseline can be replayed, " +
  "as historical research evidence; successor versions (s05-v2, s05-v3-<name>, ...) are refused.";

export class S05PolicyError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "S05PolicyError";
  }
}

export const S05_PRODUCTION_DISABLED_REASON =
  "S05 is disabled in production and discontinued. S05-v1 is an immutable historical research baseline; " +
  "it is not approved, and no S05 run issues or publishes a signal.";

export const S05_FINAL_OOS_REFUSAL =
  "The one-shot final out-of-sample evaluation consumes the protocol's holdout permanently and requires a recorded owner decision. " +
  "It is not available from this build.";

/**
 * Role of a single configuration. S05-v1 must match its pinned hash exactly. Any other version, or a modified
 * S05-v1 parameter set, is refused: S05 is discontinued.
 */
export function classifyS05Config(config: S05Config): S05ResearchRole {
  if (config.version === S05_BASELINE_VERSION) {
    const pinned = (S05_V1_BASELINE.configHashes as Record<string, string>)[config.timeframe];
    if (pinned === undefined || s05ConfigHash(config) !== pinned) {
      throw new S05PolicyError(
        "S05-v1 is an immutable research baseline: its parameters cannot change. " + S05_DISCONTINUED_REASON);
    }
    return { kind: "baseline", strategyVersion: S05_BASELINE_VERSION };
  }
  if (S05_SUCCESSOR_VERSION_PATTERN.test(config.version)) {
    throw new S05PolicyError("S05 version \"" + config.version + "\" refused. " + S05_DISCONTINUED_REASON);
  }
  throw new S05PolicyError("Unrecognised S05 version \"" + config.version + "\". " + S05_DISCONTINUED_REASON);
}

/**
 * Role of a frozen protocol. Only the pinned v1 protocol (and its pre-registered matrix) is accepted; any other
 * protocol is refused because S05 is discontinued.
 */
export function classifyS05Protocol(protocol: S05Protocol): S05ResearchRole {
  if (protocolHash(protocol) === S05_V1_BASELINE.protocolHash) {
    if (matrixHash(buildS05ExperimentMatrix(protocol)) !== S05_V1_BASELINE.matrixHash) {
      throw new S05PolicyError("The S05-v1 experiment matrix no longer matches its pinned hash; the baseline must not change.");
    }
    return { kind: "baseline", strategyVersion: S05_BASELINE_VERSION };
  }
  classifyS05Config(protocol.baseConfig);
  throw new S05PolicyError("This protocol differs from the frozen S05-v1 protocol. " + S05_DISCONTINUED_REASON);
}

export function s05RoleLabel(_role: S05ResearchRole): string {
  return "S05-v1 RESEARCH BASELINE — historical evidence only; S05 discontinued; disabled in production; not approved for trading";
}

/** Persisted S05 research writes refuse a production database: S05 stays out of production entirely. */
export function assertS05ResearchEnvironment(environment: string | undefined): void {
  if (environment === "production") {
    throw new S05PolicyError(
      "S05 research runs do not write to a production database (VIE_ENVIRONMENT=production). " +
      "Run them against a research or restored copy. " + S05_PRODUCTION_DISABLED_REASON);
  }
}
