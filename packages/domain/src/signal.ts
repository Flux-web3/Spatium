import type { NonNegativeDecimalString } from "./decimal-string.js";

export type SignalState =
  | "observation"
  | "developing"
  | "qualified"
  | "triggered"
  | "active"
  | "target_reached"
  | "stopped"
  | "exited"
  | "invalidated"
  | "expired"
  | "cancelled"
  | "superseded";

export type SignalDirection = "long" | "short";

/** Informational only. No order, account or position-management contract exists. */
export interface InformationalTradeSignal {
  readonly signalId: string;
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly venue: string;
  readonly productType: "spot" | "linear_perpetual";
  readonly canonicalInstrumentId: string;
  readonly timeframeSeconds: number;
  readonly direction: SignalDirection;
  readonly state: SignalState;
  readonly entryPrice: NonNegativeDecimalString;
  readonly stopPrice: NonNegativeDecimalString;
  readonly targetPrices: readonly NonNegativeDecimalString[];
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly invalidationRuleVersion: string;
  readonly evidenceSnapshotId: string;
}
