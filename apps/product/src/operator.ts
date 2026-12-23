import { createHash, randomBytes } from "node:crypto";
import { lockedFlags, type ProductService } from "@vie-mavi/product";
import type { BotApi } from "./bot-api.js";
import { edgeWebhookUrl, ProductConfigError, type Env, type RuntimeConfig } from "./config.js";

/**
 * SPATIUM operator CLI (audited as operator_cli). Every write needs SPATIUM_OPERATOR; personal-data
 * lookups need it too. Output is JSON on stdout and never contains the bot token or the webhook secret.
 *
 *   flags                                                   effective flags
 *   flag <id> on|off --reason "<text>"                      store a flag override
 *   alert-retention [<hours> --reason "<text>"]             show, or set (2-168), how long alert records are kept
 *   user --telegram-id <id>                                 look up a registered user by Telegram user id
 *   erase-user --telegram-id <id> --reason "<text>"         remove a user's personal data (account stays suspended)
 *   bootstrap-owner --telegram-id <id> --reason "<text>"    one-time: make an existing registered user the first owner
 *   role <userId> support|admin on|off --owner-telegram-id <id> --reason "<text>"
 *                                                           owner-authorized role change (owner role is never set here)
 *   refund <orderId> --reason "<text>"                      refund Stars via Telegram, then revoke the purchase grant
 *   delivery | queue | sweep | fanout                       outbox backlog / queued work / one housekeeping or fan-out pass
 *   telegram status                                         getMe + getWebhookInfo (read-only)
 *   telegram preflight                                      configuration and Telegram checks; exit 3 if any check fails
 *   telegram webhook-set --confirm <bot_username> [--url <https URL>] [--drop-pending-updates] [--release-authorization "<ref>"]
 *   telegram webhook-remove --confirm <bot_username> [--drop-pending-updates] [--release-authorization "<ref>"]
 *
 * With SPATIUM_WEBHOOK_INTAKE=edge (free hosting) webhook-set registers the Supabase Edge Function URL
 * (SPATIUM_WEBHOOK_URL), generates a new random secret token, stores only its SHA-256 hash for the database
 * intake, sets the wake URL (<Mini App origin>/api/app/v1/health) and then calls setWebhook. The secret is
 * never printed or stored in plain text; running webhook-set again rotates it.
 *
 * Exit codes: 0 done, 1 error, 2 usage, 3 refused or a failed check.
 */

/** The update types the product handles (refunded_payment and successful_payment arrive inside `message`). */
export const WEBHOOK_ALLOWED_UPDATES: readonly string[] = ["message", "callback_query", "pre_checkout_query", "my_chat_member"];
export const WEBHOOK_PATH = "/telegram/webhook";
export const WAKE_PATH = "/api/app/v1/health";

/** The URL pg_net requests to wake the web service: the health endpoint on the Mini App origin. */
export function wakeUrl(miniAppUrl: string | null): string {
  if (miniAppUrl === null) throw new OperatorError(2, "SPATIUM_MINIAPP_URL is required to derive the wake URL");
  return new URL(WAKE_PATH, miniAppUrl).href;
}

/** The Edge Function URL for edge intake, from --url or SPATIUM_WEBHOOK_URL. */
export function edgeUrl(configured: string | null, explicit: string | null): string {
  try {
    const u = explicit === null ? configured : edgeWebhookUrl(explicit);
    if (u === null) throw new OperatorError(2, "SPATIUM_WEBHOOK_URL (or --url) is required with SPATIUM_WEBHOOK_INTAKE=edge");
    return u;
  } catch (e) {
    if (e instanceof ProductConfigError) throw new OperatorError(2, e.message);
    throw e;
  }
}
const TELEGRAM_ID = /^[1-9][0-9]{0,15}$/u;
const OPERATOR = /^[A-Za-z0-9_.@-]{2,64}$/u;

export class OperatorError extends Error {
  public constructor(public readonly exitCode: 1 | 2 | 3, message: string) {
    super(message);
    this.name = "OperatorError";
  }
}

export interface OperatorDeps {
  readonly env: Env;
  readonly config: RuntimeConfig;
  readonly service: ProductService;
  readonly api: BotApi | null;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly now?: () => number;
}

export function option(argv: readonly string[], name: string): string | null {
  const i = argv.indexOf(name);
  if (i < 0) return null;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) throw new OperatorError(2, name + " needs a value");
  return v;
}

/** Derive the webhook URL from the Mini App origin (the same server hosts both), or validate an explicit one. */
export function webhookUrl(miniAppUrl: string | null, explicit: string | null): string {
  const raw = explicit ?? (miniAppUrl === null ? null : new URL(WEBHOOK_PATH, miniAppUrl).href);
  if (raw === null) throw new OperatorError(2, "SPATIUM_MINIAPP_URL (or --url) is required to derive the webhook URL");
  let u: URL;
  try { u = new URL(raw); } catch { throw new OperatorError(2, "--url is not a valid URL"); }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "" || u.pathname !== WEBHOOK_PATH) {
    throw new OperatorError(2, "the webhook URL must be https://<host>" + WEBHOOK_PATH + " with no credentials, query or fragment");
  }
  // Telegram delivers webhooks only to ports 443, 80, 88 and 8443 (Bot API, setWebhook).
  if (!["", "443", "80", "88", "8443"].includes(u.port)) throw new OperatorError(2, "Telegram webhooks support only ports 443, 80, 88 and 8443 (got " + u.port + ")");
  return u.href;
}

export async function runOperator(argv: readonly string[], deps: OperatorDeps): Promise<number> {
  const { config, service, api } = deps;
  const now = deps.now ?? Date.now;
  const secrets = [config.product.botToken, config.webhookSecret].filter((x): x is string => x !== null && x.length > 0);
  const scrub = (text: string): string => {
    let t = text;
    for (const s of secrets) t = t.split(s).join("<redacted>");
    return t.replace(/\d{5,15}:[A-Za-z0-9_-]{30,64}/gu, "<redacted>");
  };
  const out = (v: unknown): void => deps.out(scrub(JSON.stringify(v, null, 2)) + "\n");
  const operator = deps.env["SPATIUM_OPERATOR"] ?? "";
  const needOperator = (): string => {
    if (!OPERATOR.test(operator)) throw new OperatorError(3, "SPATIUM_OPERATOR must identify the operator (2-64 characters: letters, digits, _ . @ -)");
    return operator;
  };
  const reasonOf = (): string => {
    const r = option(argv, "--reason") ?? "";
    if (r.trim().length < 3) throw new OperatorError(2, "--reason (3-500 characters) is required");
    return r.trim().slice(0, 500);
  };
  const telegramIdOf = (name: string): string => {
    const v = option(argv, name);
    if (v === null || !TELEGRAM_ID.test(v) || !Number.isSafeInteger(Number(v))) throw new OperatorError(2, name + " must be a numeric Telegram user id (send /myid to the bot)");
    return v;
  };
  const needApi = (): BotApi => {
    if (api === null) throw new OperatorError(3, "no bot token is configured (SPATIUM_BOT_TOKEN_FILE); Telegram commands are unavailable in this environment");
    return api;
  };
  const endpoint = config.product.environment === "telegram_test" ? "test" : config.product.environment === "production" || config.product.environment === "staging" ? "main" : "none";
  const [cmd, a1, a2, a3] = argv;

  try {
    switch (cmd) {
      case "flags": {
        const f = await service.flags();
        out(Object.fromEntries(service.contract.flags.map(x => [x.id, f.has(x.id)])));
        return 0;
      }
      case "flag": {
        const op = needOperator();
        if (!service.contract.flags.some(f => f.id === a1) || (a2 !== "on" && a2 !== "off")) throw new OperatorError(2, "usage: flag <id> on|off --reason \"<text>\"");
        const reason = reasonOf();
        if (a2 === "on" && lockedFlags(config.product).includes(a1!)) {
          throw new OperatorError(3, a1 + " is locked off in " + config.product.environment + ": " + (config.product.environment === "staging"
            ? "payments, trials, recurring billing and publication are disabled in code"
            : "requires SPATIUM_COMMERCIAL_RELEASE_AUTHORIZED=true (commercial flags) or SPATIUM_PUBLICATION_RIGHTS_APPROVED=true (publication flags)"));
        }
        if (["payments.enabled", "commercial.automation.enabled", "product.enabled", "telegram.delivery.enabled", "registration.open"].includes(a1!)) {
          deps.err("Note: " + a1 + " is a release control; turning it on outside an isolated test environment requires the owner's release authorization.\n");
        }
        await service.store.setFlag(a1!, a2 === "on", reason, op, now());
        out({ flag: a1, enabled: a2 === "on" });
        return 0;
      }
      case "alert-retention": {
        const current = await service.store.alertRetention();
        if (current === null) throw new OperatorError(3, "alert retention needs migration 052, which is not applied to this database");
        if (a1 === undefined) { out(current); return 0; }
        const op = needOperator();
        const hours = Number(a1);
        if (!/^\d{1,3}$/u.test(a1) || hours < 2 || hours > 168) throw new OperatorError(2, "usage: alert-retention <2-168 hours> --reason \"<text>\"");
        out(await service.store.setAlertRetention(hours, op, reasonOf(), now()));
        return 0;
      }
      case "user": {
        needOperator();
        const id = telegramIdOf("--telegram-id");
        const u = await service.store.lookupByTelegram(id);
        if (u === null) { out({ found: false, telegramUserId: id, hint: "the user must send /start to the bot while registration.open is on" }); return 3; }
        out({ found: true, ...u });
        return 0;
      }
      case "erase-user": {
        const op = needOperator();
        const id = telegramIdOf("--telegram-id");
        const reason = reasonOf();
        const r = await service.store.eraseUser(id, op, reason, now());
        if (!r.ok) { out({ erased: false, reason: r.reason }); return 3; }
        out({ erased: true, userId: r.userId, telegramUserId: id, kept: "pseudonymous ids referenced by orders, entitlements and the audit log" });
        return 0;
      }
      case "bootstrap-owner": {
        const op = needOperator();
        const id = telegramIdOf("--telegram-id");
        const reason = reasonOf();
        const r = await service.store.bootstrapOwner(id, op, reason, now());
        if (!r.ok) {
          const hint = r.reason === "owner_exists" ? "an owner already exists; role changes now need the owner (role ... --owner-telegram-id)"
            : r.reason === "unknown_telegram_id" ? "no registered user has this Telegram id; the user must send /start first" : "the user is suspended";
          out({ bootstrapped: false, reason: r.reason, hint });
          return 3;
        }
        out({ bootstrapped: true, userId: r.userId, telegramUserId: id, role: "owner", next: "sign in to the admin website (/admin) with Telegram, or link GitHub with the link-github command" });
        return 0;
      }
      case "link-github": {
        // Bootstrap for the admin website: links a GitHub account to a staff user found by Telegram id, so that
        // user can sign in with GitHub. In the workflow the GitHub id is the dispatching user's own (github.actor_id).
        const op = needOperator();
        const id = telegramIdOf("--telegram-id");
        const ghId = option(argv, "--github-id") ?? "";
        const ghLogin = option(argv, "--github-login") ?? "";
        if (!/^[1-9]\d{0,19}$/u.test(ghId) || !/^[A-Za-z0-9-]{1,39}$/u.test(ghLogin)) throw new OperatorError(2, "usage: link-github --telegram-id <id> --github-id <numeric id> --github-login <login> --reason \"<text>\"");
        reasonOf();
        const u = await service.store.lookupByTelegram(id);
        if (u === null) { out({ linked: false, reason: "unknown_telegram_id" }); return 3; }
        const roles = Array.isArray(u["roles"]) ? (u["roles"] as string[]) : [];
        if (!roles.some(r => r === "support" || r === "admin" || r === "owner")) { out({ linked: false, reason: "not_staff", hint: "only staff (support, admin, owner) can sign in to the admin website" }); return 3; }
        const r = await service.admin.linkIdentity({ provider: "github", subject: ghId, login: ghLogin, userId: String(u["userId"]), actorKind: "operator_cli", actor: op, requestId: null, nowMs: now() });
        if (!r.ok) { out({ linked: false, reason: r.reason }); return 3; }
        out({ linked: true, userId: u["userId"], github: ghLogin, next: "sign in at /admin with GitHub" });
        return 0;
      }
      case "role": {
        const op = needOperator();
        if (a2 === "owner") throw new OperatorError(3, "the owner role is assigned only once with bootstrap-owner and cannot be changed with role");
        if (!/^usr_[0-9a-f]{24}$/u.test(a1 ?? "") || (a2 !== "support" && a2 !== "admin") || (a3 !== "on" && a3 !== "off")) {
          throw new OperatorError(2, "usage: role <userId> support|admin on|off --owner-telegram-id <id> --reason \"<text>\"");
        }
        const ownerId = telegramIdOf("--owner-telegram-id");
        const reason = reasonOf();
        const r = await service.store.administerRole({ userId: a1!, role: a2, on: a3 === "on", ownerTelegramUserId: ownerId, operator: op, reason, nowMs: now() });
        if (!r.ok) { out({ changed: false, reason: r.reason }); return 3; }
        out({ userId: a1, role: a2, granted: a3 === "on", changed: r.changed });
        return 0;
      }
      case "refund": {
        const op = needOperator();
        reasonOf();
        const r = await service.refundOrder(a1 ?? "", op);
        out(r);
        return r.ok ? 0 : 3;
      }
      case "delivery": out(await service.store.deliveryStatus(now())); return 0;
      case "queue": out({ ...(await service.store.dueWork()), delivery: await service.store.deliveryStatus(now()) }); return 0;
      case "sweep": out(await service.sweep()); return 0;
      case "fanout": out({ ...(await service.fanOut()), market: await service.fanOutMarketAlerts() }); return 0;
      case "telegram": return await telegram();
      default:
        deps.err("commands: flags | flag | user | erase-user | bootstrap-owner | link-github | role | refund | delivery | queue | sweep | fanout | telegram status|preflight|webhook-set|webhook-remove\n");
        return 2;
    }
  } catch (e) {
    if (e instanceof OperatorError) { deps.err(scrub(e.message) + "\n"); return e.exitCode; }
    throw e;
  }

  async function telegram(): Promise<number> {
    switch (a1) {
      case "status": {
        const bot = needApi();
        const [me, hook] = await Promise.all([bot.getMe(), bot.getWebhookInfo()]);
        out({ environment: config.product.environment, endpoint, bot: me.ok ? me.bot : { error: me.description }, webhook: hook.ok ? hook.webhook : { error: hook.description } });
        return me.ok && hook.ok ? 0 : 3;
      }
      case "preflight": return preflight();
      case "webhook-set":
      case "webhook-remove": {
        const op = needOperator();
        const bot = needApi();
        const confirm = option(argv, "--confirm");
        if (confirm === null) throw new OperatorError(2, "--confirm <bot_username> is required (type the bot's username to confirm which bot you are changing)");
        const release = option(argv, "--release-authorization");
        if (config.product.environment === "production" && (release === null || release.trim().length < 8)) {
          throw new OperatorError(3, "production bot: --release-authorization \"<owner release reference>\" is required; use telegram_test for testing");
        }
        const drop = argv.includes("--drop-pending-updates");
        // Local checks first: nothing reaches Telegram until the URL and the secret are valid.
        const edge = config.webhookIntake === "edge";
        let url: string | null = null;
        let wake: string | null = null;
        if (a1 === "webhook-set") {
          if (edge) {
            url = edgeUrl(config.webhookUrl, option(argv, "--url"));
            wake = wakeUrl(config.product.miniAppUrl);
          } else {
            if (config.webhookSecret === null) throw new OperatorError(3, "SPATIUM_WEBHOOK_SECRET_FILE is required: the webhook is always registered with a secret token");
            url = webhookUrl(config.product.miniAppUrl, option(argv, "--url"));
          }
        }
        const me = await bot.getMe();
        if (!me.ok || me.bot.username === null) throw new OperatorError(3, "getMe failed: " + (me.ok ? "bot has no username" : me.description));
        if (confirm.replace(/^@/u, "").toLowerCase() !== me.bot.username.toLowerCase()) throw new OperatorError(3, "--confirm does not match this token's bot (@" + me.bot.username + "); nothing changed");
        if (config.product.botUsername !== null && config.product.botUsername.replace(/^@/u, "").toLowerCase() !== me.bot.username.toLowerCase()) {
          throw new OperatorError(3, "SPATIUM_BOT_USERNAME does not match this token's bot (@" + me.bot.username + "); nothing changed");
        }
        if (a1 === "webhook-set") {
          let secretToken = config.webhookSecret;
          let previousHash: string | null = null;
          if (edge) {
            // A fresh 256-bit token for every registration; the database keeps only its hash.
            secretToken = randomBytes(32).toString("base64url");
            secrets.push(secretToken);
            previousHash = await service.store.rotateWebhookSecretHash(createHash("sha256").update(secretToken, "utf8").digest("hex"), op, now());
            await service.store.setWakeUrl(wake, op, now());
          }
          if (url === null || secretToken === null) throw new OperatorError(3, "internal: webhook URL or secret missing");
          const r = await bot.setWebhook({ url, secretToken, allowedUpdates: WEBHOOK_ALLOWED_UPDATES, dropPendingUpdates: drop, maxConnections: 10 });
          // Telegram did not take the new token: keep accepting the one it still uses.
          if (!r.ok && edge) await service.store.restoreWebhookSecretHash(previousHash, op, now());
          await service.store.audit({ actorKind: "operator_cli", actorId: op, action: r.ok ? "telegram.webhook_set" : "telegram.webhook_set_failed", entity: "telegram_webhook", entityId: me.bot.username, requestId: null,
            detail: { url, intake: config.webhookIntake, wakeUrl: wake, secretRotated: edge && r.ok, allowedUpdates: WEBHOOK_ALLOWED_UPDATES, dropPendingUpdates: drop, environment: config.product.environment, releaseAuthorization: release } }, undefined, now());
          if (!r.ok) { out({ webhookSet: false, error: r.description }); return 3; }
          const after = await bot.getWebhookInfo();
          out({ webhookSet: true, bot: "@" + me.bot.username, endpoint, intake: config.webhookIntake, url, ...(edge ? { wakeUrl: wake, secretToken: "new token set (not shown; only its hash is stored)" } : { secretToken: "set (not shown)" }), allowedUpdates: WEBHOOK_ALLOWED_UPDATES, droppedPendingUpdates: drop, verify: after.ok ? after.webhook : { error: after.description } });
          return after.ok && after.webhook.url === url ? 0 : 3;
        }
        const r = await bot.deleteWebhook(drop);
        await service.store.audit({ actorKind: "operator_cli", actorId: op, action: r.ok ? "telegram.webhook_removed" : "telegram.webhook_remove_failed", entity: "telegram_webhook", entityId: me.bot.username, requestId: null,
          detail: { dropPendingUpdates: drop, environment: config.product.environment, releaseAuthorization: release } }, undefined, now());
        out(r.ok ? { webhookRemoved: true, bot: "@" + me.bot.username, endpoint, droppedPendingUpdates: drop } : { webhookRemoved: false, error: r.description });
        return r.ok ? 0 : 3;
      }
      default: throw new OperatorError(2, "usage: telegram status | preflight | webhook-set --confirm <bot_username> | webhook-remove --confirm <bot_username>");
    }
  }

  async function preflight(): Promise<number> {
    type Check = { readonly id: string; readonly status: "pass" | "warn" | "fail"; readonly detail: string };
    const checks: Check[] = [];
    const add = (id: string, status: Check["status"], detail: string): void => { checks.push({ id, status, detail }); };
    const env = config.product.environment;
    add("environment", env === "telegram_test" || env === "staging" ? "pass" : env === "production" ? "warn" : "fail",
      env === "telegram_test" ? "Telegram test environment (api.telegram.org/bot<token>/test/)"
        : env === "staging" ? "staging on the main Telegram Bot API: payments, trials, recurring billing and publication are disabled in code"
          : env === "production" ? "production on the main Telegram Bot API (single environment)" : "test environment has no Telegram connection");
    add("bot_token", config.product.botToken !== null ? "pass" : "fail", config.product.botToken !== null ? "configured (not shown)" : "SPATIUM_BOT_TOKEN_FILE is not set");
    let expected: string | null = null;
    if (config.webhookIntake === "edge") {
      add("webhook_intake", "pass", "Supabase Edge Function stores updates in the database; the web service may sleep (free hosting)");
      const settings = await service.store.runtimeSettings();
      const hash = settings.get("telegram_webhook_secret_sha256") ?? null;
      add("webhook_secret", hash !== null ? "pass" : "warn", hash !== null ? "stored as a SHA-256 hash (rotated by webhook-set)" : "no secret yet (run telegram webhook-set)");
      if (config.webhookUrl === null) add("webhook_url", "fail", "SPATIUM_WEBHOOK_URL is not set");
      else { expected = config.webhookUrl; add("webhook_url", "pass", config.webhookUrl); }
      let wake: string | null = null;
      try { wake = wakeUrl(config.product.miniAppUrl); add("miniapp_url", "pass", config.product.miniAppUrl!); } catch (e) { add("miniapp_url", "fail", e instanceof Error ? e.message : "invalid"); }
      const storedWake = settings.get("wake_url") ?? null;
      add("wake_url", storedWake === null ? "warn" : storedWake === wake ? "pass" : "fail",
        storedWake === null ? "not set (run telegram webhook-set)" : storedWake === wake ? storedWake : "stored " + storedWake + ", expected " + String(wake));
      const due = await service.store.dueWork();
      add("queue", due.updates === 0 && due.messages === 0 ? "pass" : "warn", "due updates " + String(due.updates) + ", due messages " + String(due.messages));
    } else {
      add("webhook_intake", env === "production" ? "warn" : "pass", "direct: this web service receives updates and must stay reachable (not for a sleeping free instance)");
      add("webhook_secret", config.webhookSecret !== null ? "pass" : "fail", config.webhookSecret !== null ? "configured (not shown)" : "SPATIUM_WEBHOOK_SECRET_FILE is not set");
      try { expected = webhookUrl(config.product.miniAppUrl, null); add("miniapp_url", "pass", config.product.miniAppUrl!); } catch (e) { add("miniapp_url", "fail", e instanceof Error ? e.message : "invalid"); }
    }
    if (api !== null) {
      const me = await api.getMe();
      if (!me.ok) add("get_me", "fail", me.description);
      else {
        add("get_me", me.bot.isBot ? "pass" : "fail", "@" + String(me.bot.username) + " (id " + String(me.bot.id) + ")");
        const configured = config.product.botUsername?.replace(/^@/u, "").toLowerCase() ?? null;
        add("bot_username", configured === null ? "warn" : configured === me.bot.username?.toLowerCase() ? "pass" : "fail",
          configured === null ? "SPATIUM_BOT_USERNAME is not set (needed for /command@bot in groups and links)" : configured === me.bot.username?.toLowerCase() ? "matches the token" : "does not match the token's bot");
      }
      const hook = await api.getWebhookInfo();
      if (!hook.ok) add("webhook", "fail", hook.description);
      else {
        const w = hook.webhook;
        add("webhook", w.url === "" ? "warn" : expected !== null && w.url === expected ? "pass" : "fail",
          w.url === "" ? "not set (run telegram webhook-set)" : w.url === expected ? "set to " + w.url : "set to " + w.url + ", expected " + String(expected));
        if (w.url !== "") {
          const same = w.allowedUpdates !== null && [...w.allowedUpdates].sort().join(",") === [...WEBHOOK_ALLOWED_UPDATES].sort().join(",");
          add("webhook_allowed_updates", same ? "pass" : "warn", w.allowedUpdates === null ? "all default types" : w.allowedUpdates.join(","));
          add("webhook_last_error", w.lastErrorMessage === null ? "pass" : "warn", w.lastErrorMessage === null ? "none" : w.lastErrorAt + " " + w.lastErrorMessage);
          add("webhook_pending_updates", w.pendingUpdateCount < 100 ? "pass" : "warn", String(w.pendingUpdateCount));
        }
      }
    }
    const flags = await service.flags();
    add("flags", "pass", ["product.enabled", "registration.open", "telegram.delivery.enabled", "payments.enabled"].map(f => f + "=" + String(flags.has(f))).join(" "));
    const published = ["market.publication.enabled", "signals.publication.enabled", "performance.publication.enabled"].filter(f => flags.has(f));
    add("publication_flags_off", published.length === 0 ? "pass" : "fail", published.length === 0 ? "all publication flags off" : "on: " + published.join(", "));
    const locks = lockedFlags(config.product);
    if (locks.length > 0) {
      const unlocked = locks.filter(f => flags.has(f));
      add(env === "staging" ? "staging_locks" : "release_locks", unlocked.length === 0 ? "pass" : "fail", unlocked.length === 0 ? "locked off: " + locks.join(", ") : "on: " + unlocked.join(", "));
    }
    if (env === "production") add("commercial_release", config.product.commercialRelease === true ? "warn" : "pass",
      config.product.commercialRelease === true ? "SPATIUM_COMMERCIAL_RELEASE_AUTHORIZED=true: real Telegram Stars invoices can be issued" : "not authorized: no invoices, trials or charges");
    add("publication_rights", config.product.publicationRights ? "warn" : "pass", config.product.publicationRights ? "SPATIUM_PUBLICATION_RIGHTS_APPROVED=true" : "not approved: publication flags are locked off and nothing is published");
    const ok = checks.every(c => c.status !== "fail");
    out({ ok, environment: env, endpoint, checks });
    return ok ? 0 : 3;
  }
}
