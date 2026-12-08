/**
 * SPATIUM Telegram webhook intake (Supabase Edge Function), free-hosting design.
 *
 * Telegram posts every update here instead of to the Render web service, which sleeps when idle. The
 * function authenticates nothing itself beyond a format check: the X-Telegram-Bot-Api-Secret-Token header
 * and the update go to public.spatium_telegram_intake (migration 014), which compares the secret with the
 * stored SHA-256 hash and stores the update in vie_app.telegram_updates in one transaction. Telegram gets
 * 200 only after the row is committed (or already existed), so an update is never acknowledged before it is
 * durable. Any failure answers 503 and Telegram retries the same update (for up to 24 hours); the database
 * de-duplicates by update_id.
 *
 * Plain TypeScript with only erasable types, so the same file runs on Deno (Edge Runtime) and in the
 * Node.js test suite.
 */
export type IntakeResult = "stored" | "duplicate" | "unauthorized" | "invalid";

export interface WebhookDeps {
  /** Calls public.spatium_telegram_intake; throws on any transport or database error. */
  readonly intake: (secret: string, update: Record<string, unknown>) => Promise<IntakeResult>;
  readonly log: (event: string, detail: Record<string, unknown>) => void;
}

export const MAX_UPDATE_BYTES = 65_536;
const SECRET_FORMAT = /^[A-Za-z0-9_-]{32,256}$/u;
const RESULTS: readonly string[] = ["stored", "duplicate", "unauthorized", "invalid"];

function reply(status: number, body: Record<string, unknown>, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra }
  });
}

async function readLimited(req: Request, max: number): Promise<string | null> {
  if (req.body === null) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.byteLength; }
  return new TextDecoder("utf-8", { fatal: true }).decode(all);
}

export function isIntakeResult(v: unknown): v is IntakeResult {
  return typeof v === "string" && RESULTS.includes(v);
}

export function createWebhookHandler(deps: WebhookDeps): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    if (req.method !== "POST") return reply(405, { error: "method_not_allowed" }, { allow: "POST" });
    const secret = req.headers.get("x-telegram-bot-api-secret-token");
    // Requests without a well-formed secret never reach the database.
    if (secret === null || !SECRET_FORMAT.test(secret)) {
      deps.log("webhook_rejected", { reason: "missing_or_malformed_secret" });
      return reply(401, { error: "unauthorized" });
    }
    const declared = Number(req.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_UPDATE_BYTES) return reply(413, { error: "too_large" });
    let raw: string | null;
    try {
      raw = await readLimited(req, MAX_UPDATE_BYTES);
    } catch {
      return reply(400, { error: "invalid_request" });
    }
    if (raw === null) return reply(413, { error: "too_large" });
    let update: unknown;
    try {
      update = JSON.parse(raw);
    } catch {
      return reply(400, { error: "invalid_request" });
    }
    const id = (update as { update_id?: unknown } | null)?.update_id;
    if (update === null || typeof update !== "object" || Array.isArray(update) || typeof id !== "number" || !Number.isSafeInteger(id) || id < 0) {
      return reply(400, { error: "invalid_request" });
    }
    let result: IntakeResult;
    try {
      result = await deps.intake(secret, update as Record<string, unknown>);
    } catch (e) {
      // Not stored: Telegram must retry. The update stays in Telegram's queue until a 2xx.
      deps.log("webhook_intake_failed", { updateId: id, error: (e instanceof Error ? e.message : String(e)).slice(0, 200) });
      return reply(503, { error: "unavailable" }, { "retry-after": "5" });
    }
    deps.log("webhook_intake", { updateId: id, result });
    switch (result) {
      case "stored":
      case "duplicate": return reply(200, {});
      case "unauthorized": return reply(401, { error: "unauthorized" });
      case "invalid": return reply(400, { error: "invalid_request" });
    }
  };
}

/** The database call over the Supabase Data API, using the function's secret key (never the anon key). */
export function restIntake(supabaseUrl: string, auth: Readonly<Record<string, string>>, fetchFn: typeof fetch = fetch, timeoutMs = 10_000): WebhookDeps["intake"] {
  const endpoint = supabaseUrl.replace(/\/+$/u, "") + "/rest/v1/rpc/spatium_telegram_intake";
  return async (secret, update) => {
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ p_secret: secret, p_update: update }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) throw new Error("intake_http_" + String(res.status));
    const body: unknown = await res.json();
    if (!isIntakeResult(body)) throw new Error("intake_unexpected_result");
    return body;
  };
}

/**
 * Headers for the Data API: the new secret key (SUPABASE_SECRET_KEYS.default) goes in apikey only; the legacy
 * service_role JWT (SUPABASE_SERVICE_ROLE_KEY) also needs Authorization: Bearer.
 */
export function serviceAuth(env: (name: string) => string | undefined): Record<string, string> {
  const keys = env("SUPABASE_SECRET_KEYS");
  if (keys !== undefined && keys !== "") {
    const k = (JSON.parse(keys) as Record<string, unknown>)["default"];
    if (typeof k === "string" && k !== "") return { apikey: k };
  }
  const legacy = env("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy !== undefined && legacy !== "") return { apikey: legacy, authorization: "Bearer " + legacy };
  throw new Error("no Supabase secret key in the function environment");
}
