/**
 * Public WebSocket protocol descriptors. Pure functions: no sockets here.
 *
 * Sources (verified 2026-12-01 from official repositories, because the
 * documentation sites were not reachable from the build environment):
 * - Binance Spot: binance/binance-spot-api-docs web-socket-streams.md —
 *   base wss://stream.binance.com:9443, combined streams at
 *   /stream?streams=<a>/<b>, wrapper {"stream","data"}, server ping every 20 s
 *   (client must pong), 24 h connection lifetime, serverShutdown event,
 *   max 1024 streams per connection, 5 incoming messages/s.
 * - Binance USDⓈ-M: binance/binance-connector-js (generated from the official
 *   OpenAPI spec) — default wss://fstream.binance.com, aggTrade routed on the
 *   "market" URL path; aggTrade excludes insurance-fund and ADL trades.
 * - Bybit V5: bybit-exchange/docs (master) trade topic publicTrade.{symbol};
 *   bybit-exchange/pybit — wss://stream.bybit.com/v5/public/{spot|linear},
 *   {"op":"ping"} every 20 s, pong as op "pong" or ret_msg "pong",
 *   subscribe {"op":"subscribe","args":[...],"req_id"} acknowledged with
 *   {"op":"subscribe","success":bool}.
 * Every default remains configurable and must be confirmed by the opt-in live
 * verification command before production enablement.
 */

export type StreamKind = "binance_spot" | "binance_usdm" | "bybit_spot" | "bybit_linear";

export interface StreamEndpointConfig {
  readonly binanceSpotWsBaseUrl: string;
  readonly binanceUsdMWsBaseUrl: string;
  readonly bybitSpotWsUrl: string;
  readonly bybitLinearWsUrl: string;
}

export const DEFAULT_STREAM_ENDPOINTS: StreamEndpointConfig = {
  binanceSpotWsBaseUrl: "wss://stream.binance.com:9443",
  binanceUsdMWsBaseUrl: "wss://fstream.binance.com/market",
  bybitSpotWsUrl: "wss://stream.bybit.com/v5/public/spot",
  bybitLinearWsUrl: "wss://stream.bybit.com/v5/public/linear"
};

/** Bybit documents a limit of 10 args per Spot subscribe request; applied to both. */
export const BYBIT_MAX_ARGS_PER_SUBSCRIBE = 10;
export const BINANCE_MAX_STREAMS_PER_CONNECTION = 1024;

export function validateWssUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError("WebSocket URL is invalid: " + value);
  }
  if (url.protocol !== "wss:" || url.username !== "" || url.password !== "" || url.hash !== "") {
    throw new TypeError("WebSocket URL must be wss:// without credentials or fragment: " + value);
  }
  return url.toString().replace(/\/$/u, url.pathname === "/" ? "" : "/");
}

export function venueOfStream(kind: StreamKind): "binance" | "bybit" {
  return kind.startsWith("binance") ? "binance" : "bybit";
}

export function binanceStreamName(symbol: string): string {
  if (!/^[A-Z0-9]{2,30}$/u.test(symbol)) throw new TypeError("Unexpected Binance symbol format: " + symbol);
  return symbol.toLowerCase() + "@aggTrade";
}

export function bybitTradeTopic(symbol: string): string {
  if (!/^[A-Z0-9]{2,30}$/u.test(symbol)) throw new TypeError("Unexpected Bybit symbol format: " + symbol);
  return "publicTrade." + symbol;
}

/** Binance subscriptions are encoded in the URL, so a reconnect restores them exactly. */
export function buildStreamUrl(kind: StreamKind, symbols: readonly string[], endpoints: StreamEndpointConfig): string {
  if (symbols.length === 0) throw new RangeError("At least one symbol is required.");
  const unique = [...new Set(symbols)].sort();
  if (unique.length !== symbols.length) throw new RangeError("Duplicate symbols in one stream connection.");
  switch (kind) {
    case "binance_spot":
    case "binance_usdm": {
      if (unique.length > BINANCE_MAX_STREAMS_PER_CONNECTION) throw new RangeError("Too many Binance streams.");
      const base = validateWssUrl(kind === "binance_spot" ? endpoints.binanceSpotWsBaseUrl : endpoints.binanceUsdMWsBaseUrl)
        .replace(/\/$/u, "");
      return base + "/stream?streams=" + unique.map(binanceStreamName).join("/");
    }
    case "bybit_spot":
      return validateWssUrl(endpoints.bybitSpotWsUrl);
    case "bybit_linear":
      return validateWssUrl(endpoints.bybitLinearWsUrl);
  }
}

export interface OutboundSubscribeMessage {
  readonly requestId: string;
  readonly topics: readonly string[];
  readonly text: string;
}

/** Binance needs none (URL-encoded); Bybit gets chunked subscribe requests. */
export function buildSubscribeMessages(
  kind: StreamKind,
  symbols: readonly string[],
  requestIdPrefix: string
): readonly OutboundSubscribeMessage[] {
  if (venueOfStream(kind) === "binance") return [];
  const topics = [...new Set(symbols)].sort().map(bybitTradeTopic);
  const messages: OutboundSubscribeMessage[] = [];
  for (let index = 0; index < topics.length; index += BYBIT_MAX_ARGS_PER_SUBSCRIBE) {
    const chunk = topics.slice(index, index + BYBIT_MAX_ARGS_PER_SUBSCRIBE);
    const requestId = requestIdPrefix + "-sub-" + (index / BYBIT_MAX_ARGS_PER_SUBSCRIBE);
    messages.push({
      requestId,
      topics: chunk,
      text: JSON.stringify({ req_id: requestId, op: "subscribe", args: chunk })
    });
  }
  return messages;
}

/** Bybit requires an application-level ping; Binance uses protocol ping frames. */
export function buildApplicationPing(kind: StreamKind, requestId: string): string | null {
  return venueOfStream(kind) === "bybit" ? JSON.stringify({ req_id: requestId, op: "ping" }) : null;
}

export type InboundStreamMessage =
  | { readonly kind: "trade"; readonly symbol: string; readonly payload: unknown }
  | { readonly kind: "pong" }
  | { readonly kind: "subscribe_ack"; readonly requestId: string | null; readonly success: boolean; readonly detail: string }
  | { readonly kind: "server_shutdown"; readonly shutdownAtMs: number | null }
  | { readonly kind: "control_response" }
  | { readonly kind: "venue_error"; readonly detail: string }
  | { readonly kind: "unrecognised"; readonly detail: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Classify one inbound text frame. Malformed JSON is reported, never thrown. */
export function classifyInboundMessage(kind: StreamKind, text: string): InboundStreamMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "unrecognised", detail: "invalid_json" };
  }
  if (!isRecord(parsed)) return { kind: "unrecognised", detail: "not_an_object" };

  if (venueOfStream(kind) === "binance") {
    if (typeof parsed.stream === "string" && isRecord(parsed.data)) {
      const data = parsed.data;
      if (data.e === "serverShutdown" || parsed.stream === "!serverShutdown") {
        return { kind: "server_shutdown", shutdownAtMs: typeof data.T === "number" ? data.T : null };
      }
      const match = /^([a-z0-9]+)@aggTrade$/u.exec(parsed.stream);
      if (match?.[1] !== undefined && data.e === "aggTrade") {
        return { kind: "trade", symbol: match[1].toUpperCase(), payload: data };
      }
      return { kind: "unrecognised", detail: "unexpected_stream:" + parsed.stream };
    }
    if (parsed.e === "serverShutdown") {
      return { kind: "server_shutdown", shutdownAtMs: typeof parsed.T === "number" ? parsed.T : null };
    }
    if ("result" in parsed && "id" in parsed) return { kind: "control_response" };
    if ("code" in parsed && "msg" in parsed) return { kind: "venue_error", detail: String(parsed.msg) };
    return { kind: "unrecognised", detail: "unexpected_binance_frame" };
  }

  if (parsed.op === "pong" || (parsed.op === "ping" && parsed.ret_msg === "pong")) return { kind: "pong" };
  if (parsed.op === "subscribe") {
    return {
      kind: "subscribe_ack",
      requestId: typeof parsed.req_id === "string" && parsed.req_id.length > 0 ? parsed.req_id : null,
      success: parsed.success === true,
      detail: typeof parsed.ret_msg === "string" ? parsed.ret_msg : ""
    };
  }
  if (typeof parsed.topic === "string" && parsed.topic.startsWith("publicTrade.")) {
    return { kind: "trade", symbol: parsed.topic.slice("publicTrade.".length), payload: parsed };
  }
  if (parsed.success === false) {
    return { kind: "venue_error", detail: typeof parsed.ret_msg === "string" ? parsed.ret_msg : "unknown" };
  }
  return { kind: "unrecognised", detail: "unexpected_bybit_frame" };
}
