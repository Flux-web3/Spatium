import type { Venue } from "@vie-mavi/domain";

export class InstrumentMetadataError extends Error {
  public readonly venue: Venue;
  public readonly field: string;

  public constructor(venue: Venue, field: string, message: string) {
    super("[" + venue + "] " + field + ": " + message);
    this.name = "InstrumentMetadataError";
    this.venue = venue;
    this.field = field;
  }
}
