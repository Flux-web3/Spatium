export type PublicRestErrorKind =
  | "invalid_base_url"
  | "network"
  | "http_status"
  | "invalid_json"
  | "response_too_large"
  | "access_blocked"
  | "circuit_open";

export class PublicRestError extends Error {
  public readonly kind: PublicRestErrorKind;
  public readonly url: string;
  public readonly status: number | null;
  public readonly responseBody: string | null;

  public constructor(input: {
    kind: PublicRestErrorKind;
    url: string;
    message: string;
    status?: number | null;
    responseBody?: string | null;
  }) {
    super(input.message);
    this.name = "PublicRestError";
    this.kind = input.kind;
    this.url = input.url;
    this.status = input.status ?? null;
    this.responseBody = input.responseBody ?? null;
  }
}
