/**
 * Instrument mapping lifecycle. Discovery never activates an instrument.
 * Each forward step requires evidence recorded by the operator; suspension is
 * terminal for a mapping version and a new version must be discovered.
 */
export type MappingLifecycleState =
  | "discovered"
  | "metadata_validated"
  | "quantity_unit_verified"
  | "rights_reviewed"
  | "approved"
  | "active"
  | "suspended"
  | "retired";

export const MAPPING_LIFECYCLE_STATES: readonly MappingLifecycleState[] = [
  "discovered",
  "metadata_validated",
  "quantity_unit_verified",
  "rights_reviewed",
  "approved",
  "active",
  "suspended",
  "retired"
];

export type MappingTransition =
  | "validate_metadata"
  | "verify_quantity_unit"
  | "review_rights"
  | "approve"
  | "activate"
  | "deactivate"
  | "suspend"
  | "retire";

const TRANSITIONS: Readonly<Record<MappingTransition, {
  readonly from: readonly MappingLifecycleState[];
  readonly to: MappingLifecycleState;
}>> = {
  validate_metadata: { from: ["discovered"], to: "metadata_validated" },
  verify_quantity_unit: { from: ["metadata_validated"], to: "quantity_unit_verified" },
  review_rights: { from: ["quantity_unit_verified"], to: "rights_reviewed" },
  approve: { from: ["rights_reviewed"], to: "approved" },
  activate: { from: ["approved"], to: "active" },
  deactivate: { from: ["active"], to: "approved" },
  suspend: {
    from: ["discovered", "metadata_validated", "quantity_unit_verified", "rights_reviewed", "approved", "active"],
    to: "suspended"
  },
  retire: {
    from: ["discovered", "metadata_validated", "quantity_unit_verified", "rights_reviewed", "approved", "suspended"],
    to: "retired"
  }
};

export class MappingTransitionError extends Error {
  public readonly from: MappingLifecycleState;
  public readonly transition: MappingTransition;

  public constructor(from: MappingLifecycleState, transition: MappingTransition, detail?: string) {
    super("Mapping transition '" + transition + "' is not allowed from state '" + from + "'" +
      (detail === undefined ? "." : ": " + detail));
    this.name = "MappingTransitionError";
    this.from = from;
    this.transition = transition;
  }
}

/** Returns the next state or throws; never skips intermediate evidence steps. */
export function nextMappingState(
  from: MappingLifecycleState,
  transition: MappingTransition
): MappingLifecycleState {
  const rule = TRANSITIONS[transition];
  if (!rule.from.includes(from)) throw new MappingTransitionError(from, transition);
  return rule.to;
}

/** Storage-level status kept for the original mapping_status column. */
export function legacyMappingStatus(
  state: MappingLifecycleState
): "pending" | "verified" | "blocked" | "retired" {
  switch (state) {
    case "approved":
    case "active":
      return "verified";
    case "suspended":
      return "blocked";
    case "retired":
      return "retired";
    default:
      return "pending";
  }
}

/** Only an active mapping may contribute observations to VIE calculations. */
export function isIngestionEligible(state: MappingLifecycleState): boolean {
  return state === "active";
}
