import type { DeliveryOutcome } from "./lifecycle.js";

/**
 * Send-only Telegram Bot API adapter (sendMessage). No polling, webhooks,
 * commands, account linking or group broadcasting exist in SPATIUM.
 *
 * Fail-closed activation: a request is only ever built when delivery is
 * enabled, not in dry-run, the bot token is present, the recipient is an
 * approved reference that resolves to a positive private-chat ID inside the
 * allowlist, the environment is not test/demo for production records, and
 * the message is eligible. Tokens and chat IDs come from runtime
 * configuration only; they are never logged, persisted or returned in errors.
 *
 * Bot API facts used (official docs could not be fetched from the build
 * environment; verify before activation): POST https://api.telegram.org/bot<token>/sendMessage
 * with JSON {chat_id, text, parse_mode, link_preview_options}; text 1–4096
 * characters; responses {ok, result} or {ok:false, error_code, description,
 * parameters.retry_after}; 429 carries retry_after seconds. The paid
 * broadcast flag (allow_paid_broadcast) is never sent.
 */
export const TELEGRAM_API_ORIGIN = "https://api.telegram.org";
export const TELEGRAM_ADAPTER_VERSION = "spatium-telegram-adapter-v1";
const MAX_RESPONSE_BYTES = 64 * 1024;

export interface TelegramConfig {
  readonly enabled: boolean;
  readonly dryRun: boolean;
  readonly botToken: string | null;
  readonly allowedChatIds: readonly string[];
  /** Approved recipient references → chat ID (e.g. owner → 123456789). */
  readonly recipients: Readonly<Record<string, string>>;
  readonly requestTimeoutMs: number;
  readonly maxAttempts: number;
  readonly minIntervalMs: number;
  readonly environment: "production" | "staging" | "development" | "test" | "demo";
}

export interface TelegramReadiness {
  readonly ready: boolean;
  readonly reasons: readonly string[];
  readonly enabled: boolean;
  readonly dryRun: boolean;
  readonly tokenConfigured: boolean;
  readonly allowlistSize: number;
  readonly recipientRefs: readonly string[];
}

const TOKEN_PATTERN = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/u;
const PRIVATE_CHAT_ID = /^[1-9]\d{4,19}$/u;

export class TelegramConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "TelegramConfigError";
  }
}

function bool(value: string | undefined, name: string, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  if (value !== "true" && value !== "false") throw new TelegramConfigError(name + " must be true or false.");
  return value === "true";
}

function int(value: string | undefined, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new TelegramConfigError(name + " must be an integer " + min + ".." + max + ".");
  return n;
}

/** Parse configuration from the environment. Never echoes the token or chat IDs in errors. */
export function telegramConfigFromEnv(env: Readonly<Record<string, string | undefined>>): TelegramConfig {
  const allowed = (env.SPATIUM_TELEGRAM_ALLOWED_CHAT_IDS ?? "").split(",").map(s => s.trim()).filter(s => s.length > 0);
  for (const id of allowed) if (!PRIVATE_CHAT_ID.test(id)) throw new TelegramConfigError("SPATIUM_TELEGRAM_ALLOWED_CHAT_IDS must list positive private-chat IDs only (groups and channels are not supported).");
  const recipients: Record<string, string> = {};
  for (const pair of (env.SPATIUM_TELEGRAM_RECIPIENTS ?? "").split(",").map(s => s.trim()).filter(s => s.length > 0)) {
    const [ref, id] = pair.split(":");
    if (ref === undefined || id === undefined || !/^[a-z][a-z0-9_-]{1,31}$/u.test(ref) || !PRIVATE_CHAT_ID.test(id)) {
      throw new TelegramConfigError("SPATIUM_TELEGRAM_RECIPIENTS must be ref:chatId pairs (e.g. owner:<id>) with positive private-chat IDs.");
    }
    recipients[ref] = id;
  }
  const token = env.SPATIUM_TELEGRAM_BOT_TOKEN;
  if (token !== undefined && token !== "" && !TOKEN_PATTERN.test(token)) throw new TelegramConfigError("SPATIUM_TELEGRAM_BOT_TOKEN has an invalid format (value not shown).");
  const environment = (env.SPATIUM_ENVIRONMENT ?? env.VIE_ENVIRONMENT ?? "development") as TelegramConfig["environment"];
  if (!["production", "staging", "development", "test", "demo"].includes(environment)) throw new TelegramConfigError("SPATIUM_ENVIRONMENT is invalid.");
  return {
    enabled: bool(env.SPATIUM_TELEGRAM_ENABLED, "SPATIUM_TELEGRAM_ENABLED", false),
    dryRun: bool(env.SPATIUM_TELEGRAM_DRY_RUN, "SPATIUM_TELEGRAM_DRY_RUN", true),
    botToken: token === undefined || token === "" ? null : token,
    allowedChatIds: allowed,
    recipients,
    requestTimeoutMs: int(env.SPATIUM_TELEGRAM_REQUEST_TIMEOUT_MS, "SPATIUM_TELEGRAM_REQUEST_TIMEOUT_MS", 10_000, 1_000, 60_000),
    maxAttempts: int(env.SPATIUM_TELEGRAM_MAX_ATTEMPTS, "SPATIUM_TELEGRAM_MAX_ATTEMPTS", 5, 1, 20),
    minIntervalMs: int(env.SPATIUM_TELEGRAM_MIN_INTERVAL_MS, "SPATIUM_TELEGRAM_MIN_INTERVAL_MS", 1_100, 1_000, 60_000),
    environment
  };
}

export function telegramReadiness(c: TelegramConfig): TelegramReadiness {
  const reasons: string[] = [];
  if (!c.enabled) reasons.push("delivery_disabled");
  if (c.dryRun) reasons.push("dry_run");
  if (c.botToken === null) reasons.push("bot_token_missing");
  if (c.allowedChatIds.length === 0) reasons.push("recipient_allowlist_empty");
  if (Object.keys(c.recipients).length === 0) reasons.push("no_recipient_references");
  for (const [ref, id] of Object.entries(c.recipients)) if (!c.allowedChatIds.includes(id)) reasons.push("recipient_not_allowlisted:" + ref);
  if (c.environment === "test" || c.environment === "demo") reasons.push("environment_" + c.environment);
  return { ready: reasons.length === 0, reasons, enabled: c.enabled, dryRun: c.dryRun, tokenConfigured: c.botToken !== null,
    allowlistSize: c.allowedChatIds.length, recipientRefs: Object.keys(c.recipients).sort() };
}

export interface OutboundMessage {
  readonly recipientKey: string;
  readonly text: string;
  readonly recordClass: "production" | "test_only";
  /** exchange | synthetic | local_import | null (system alerts). */
  readonly dataClass: string | null;
  readonly eligible: boolean;
}

/** Any channel sender (Telegram, or the deterministic mock used in tests). */
export interface ChannelSender {
  readonly adapter: string;
  /** Pre-send check with no side effects: NULL = may send; otherwise the refusal reason. */
  refusal(message: OutboundMessage): string | null;
  send(message: OutboundMessage): Promise<DeliveryOutcome>;
}

/** Pre-send refusal checks shared by every sender. NULL = may send. */
export function sendRefusal(c: TelegramConfig, m: OutboundMessage): string | null {
  const r = telegramReadiness(c);
  if (!r.ready) return r.reasons[0]!;
  if (!m.eligible) return "message_not_eligible";
  if (m.recordClass !== "production") return "test_record_never_sent";
  if (m.dataClass !== null && m.dataClass !== "exchange") return "non_exchange_data_never_sent";
  const chatId = c.recipients[m.recipientKey];
  if (chatId === undefined) return "recipient_reference_unknown";
  if (!c.allowedChatIds.includes(chatId)) return "recipient_not_allowlisted";
  if (!PRIVATE_CHAT_ID.test(chatId)) return "recipient_invalid";
  if (m.text.length === 0 || m.text.length > 4096) return "text_length_invalid";
  return null;
}

/** Remove the bot token (and the token-bearing URL) from any string. */
export function redact(text: string, token: string | null): string {
  let out = text.replace(/bot\d{5,15}:[A-Za-z0-9_-]{30,64}/gu, "bot[REDACTED]");
  if (token !== null && token.length > 0) out = out.split(token).join("[REDACTED]");
  return out.replace(/https:\/\/api\.telegram\.org\/\S*/gu, "https://api.telegram.org/[REDACTED]").slice(0, 300);
}

function classifyDescription(description: string): string {
  const d = description.toLowerCase();
  if (d.includes("chat not found") || d.includes("user not found") || d.includes("chat_id is empty")) return "invalid_recipient";
  if (d.includes("parse entities") || d.includes("can't parse") || d.includes("message is too long") || d.includes("text is empty")) return "invalid_formatting";
  if (d.includes("blocked by the user") || d.includes("bot was blocked") || d.includes("user is deactivated")) return "recipient_blocked_bot";
  return "bad_request";
}

export interface TelegramSenderDeps {
  readonly fetchImpl?: typeof fetch;
}

export class TelegramSender implements ChannelSender {
  public readonly adapter = TELEGRAM_ADAPTER_VERSION;
  private readonly config: TelegramConfig;
  private readonly fetchImpl: typeof fetch;

  public constructor(config: TelegramConfig, deps: TelegramSenderDeps = {}) {
    this.config = config;
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  public refusal(m: OutboundMessage): string | null {
    return sendRefusal(this.config, m);
  }

  public async send(m: OutboundMessage): Promise<DeliveryOutcome> {
    const refusal = sendRefusal(this.config, m);
    if (refusal !== null) return { kind: "refused_before_send", errorClass: refusal };
    const chatId = this.config.recipients[m.recipientKey]!;
    const url = TELEGRAM_API_ORIGIN + "/bot" + this.config.botToken! + "/sendMessage";
    const body = JSON.stringify({ chat_id: chatId, text: m.text, parse_mode: "HTML", link_preview_options: { is_disabled: true } });
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST", headers: { "content-type": "application/json" }, body, redirect: "error", signal: AbortSignal.timeout(this.config.requestTimeoutMs)
      });
    } catch (error) {
      return classifyTransportError(error);
    }
    let payload: unknown;
    try {
      const text = await readBounded(response);
      payload = JSON.parse(text) as unknown;
    } catch {
      // The request reached Telegram; an unreadable body cannot prove (non-)delivery.
      return response.ok ? { kind: "delivery_unknown", errorClass: "unreadable_success_response", httpStatus: response.status }
        : response.status >= 500 ? { kind: "delivery_unknown", errorClass: "unreadable_server_error", httpStatus: response.status }
          : { kind: "permanent_failure", errorClass: "unreadable_error_response", httpStatus: response.status };
    }
    return classifyResponse(response.status, payload);
  }
}

async function readBounded(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_RESPONSE_BYTES) throw new Error("response too large");
  const buffer = new Uint8Array(await response.arrayBuffer());
  if (buffer.byteLength > MAX_RESPONSE_BYTES) throw new Error("response too large");
  return new TextDecoder().decode(buffer);
}

/** Transport errors: before-connect failures are retryable; anything after the request may have been sent is delivery_unknown. */
export function classifyTransportError(error: unknown): DeliveryOutcome {
  const e = error as { name?: string; code?: string; cause?: { code?: string } };
  const code = e.cause?.code ?? e.code ?? "";
  if (["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(code)) {
    return { kind: "retryable_failure", errorClass: "network_before_send:" + code, httpStatus: null, retryAfterMs: null };
  }
  if (e.name === "TimeoutError" || e.name === "AbortError") return { kind: "delivery_unknown", errorClass: "timeout_after_send", httpStatus: null };
  return { kind: "delivery_unknown", errorClass: "connection_interrupted" + (code === "" ? "" : ":" + code), httpStatus: null };
}

export function classifyResponse(status: number, payload: unknown): DeliveryOutcome {
  const p = (typeof payload === "object" && payload !== null ? payload : {}) as { ok?: unknown; result?: { message_id?: unknown }; error_code?: unknown; description?: unknown; parameters?: { retry_after?: unknown } };
  if (status === 200 && p.ok === true) {
    const id = p.result?.message_id;
    if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) return { kind: "sent", providerMessageId: String(id), httpStatus: 200 };
    return { kind: "delivery_unknown", errorClass: "unexpected_success_schema", httpStatus: status };
  }
  const description = typeof p.description === "string" ? p.description : "";
  if (status === 429) {
    const retry = p.parameters?.retry_after;
    const retryAfterMs = typeof retry === "number" && retry >= 0 && retry <= 86_400 ? retry * 1000 : null;
    return { kind: "retryable_failure", errorClass: "rate_limited", httpStatus: 429, retryAfterMs };
  }
  if (status === 401 || status === 404) return { kind: "permanent_failure", errorClass: "authentication_failed", httpStatus: status };
  if (status === 403) return { kind: "permanent_failure", errorClass: "recipient_blocked_bot", httpStatus: 403 };
  if (status === 400) return { kind: "permanent_failure", errorClass: classifyDescription(description), httpStatus: 400 };
  if (status === 502 || status === 503 || status === 504) return { kind: "retryable_failure", errorClass: "upstream_unavailable", httpStatus: status, retryAfterMs: null };
  if (status >= 500) return { kind: "delivery_unknown", errorClass: "server_error", httpStatus: status };
  if (status === 200) return { kind: "delivery_unknown", errorClass: "unexpected_response_schema", httpStatus: 200 };
  return { kind: "permanent_failure", errorClass: "http_" + status, httpStatus: status };
}

/**
 * Deterministic mock sender for tests and `telegram:test-adapter`. It never
 * performs network I/O; scripted outcomes are returned in order.
 */
export class MockTelegramSender implements ChannelSender {
  public readonly adapter = "mock-telegram-v1";
  public readonly sent: OutboundMessage[] = [];
  private readonly script: DeliveryOutcome[];
  private next = 1000;

  private readonly refuse: (m: OutboundMessage) => string | null;

  public constructor(script: readonly DeliveryOutcome[] = [], refuse: (m: OutboundMessage) => string | null = () => null) {
    this.script = [...script];
    this.refuse = refuse;
  }

  public refusal(m: OutboundMessage): string | null {
    return this.refuse(m);
  }

  public async send(m: OutboundMessage): Promise<DeliveryOutcome> {
    const scripted = this.script.shift();
    if (scripted !== undefined) {
      if (scripted.kind === "sent") this.sent.push(m);
      return scripted;
    }
    this.sent.push(m);
    this.next += 1;
    return { kind: "sent", providerMessageId: "mock-" + this.next, httpStatus: 200 };
  }
}
