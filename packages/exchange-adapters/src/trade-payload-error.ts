export class TradePayloadError extends Error {
  public readonly source: "binance" | "bybit";
  public readonly field: string;

  public constructor(source: "binance" | "bybit", field: string, message: string) {
    super("[" + source + "] " + field + ": " + message);
    this.name = "TradePayloadError";
    this.source = source;
    this.field = field;
  }
}
