import { assetDetailView, groupSurgeFeed } from "./surge-feed.js";
import { classifyMove, explainSurge, parseConcurrency, type AttributedEvent, type SurgeExplanation } from "@vie-mavi/fundamentals";
import { randomBytes } from "node:crypto";
import type { Queryable } from "@vie-mavi/persistence";
import {
  effectiveFeatures, effectiveFlags, effectiveTier, entitled, grantActive, grantState, hasRole, newSessionToken, sessionTokenHash, sessionValid,
  SESSION_ABSOLUTE_TTL_SECONDS, SESSION_IDLE_TTL_SECONDS, SESSION_TOKEN_PATTERN, type DataGates, type FeatureDef, type UserFacts
} from "./access.js";
import {
  type BotReply, CONSENT_VERSION, REPORT_KIND_ALIASES, parseUpdate, renderConsentRequest, renderHelp, renderMyId, renderMarket, renderSurgeFeed, renderPaySupport, renderPlan, renderRefusal, renderReport,
  renderCouponGift, renderNoPayments, renderRedeem, renderSettings, renderVolumeSettings, renderSignals, renderStop, renderSupport, renderTerms, renderWatchlists, renderWelcome, type BotUpdate, type TgFrom
} from "./bot.js";
import {
  effectiveTrialState, entitlementEndMs, firstMonthOffer, planInvoice, recurringEnabled, sellablePlanIds, startTrial, waiveTrial, type CommercialHistory, type CommercialTerms, type InvoiceQuote
} from "./commercial.js";
import { featureMap, PUBLIC_FLAGS, type NotificationDef, type ProductContract } from "./contract.js";
import type { ProductData, Provisioned } from "./data.js";
import { verifyInitData } from "./init-data.js";
import { DRIVER_EXPLANATION_FLAG, dedupeKey, driverExplanationLines, eligible, notBefore, renderNotification, renderVolumeSurgeGroup, signalTransitionEvent, volumeSurgeGroupKey, type GroupedVolumeAlert, type PreviousVolumeSurgeSummary, type ProductEvent, type RecipientFacts } from "./notifications.js";
import { decidePreCheckout, matchPayment, orderFromQuote, starsInvoiceLinkParams, type PaymentProvider, type PreCheckoutQuery, type SuccessfulPayment } from "./payments.js";
import { AdminStore, normalizeCouponCode } from "./admin-store.js";
import type { PostgresProductStore, UserRecord } from "./store.js";
import { MAX_WATCHLISTS_PER_USER, parseWatchlistUpsert, type GrantRequest, type InvoiceRequest, type Preferences, type WatchlistUpsert } from "./validation.js";
import {
  SHADOW_DISCLOSURE, decodeCursor, encodeCursor, isActive, lifecycleTimeline, marketOverview, performanceBreakdown, performanceSummary, reportSnapshot, signalDetail, signalSummary, visibleTo, type Rec
} from "./views.js";

export class ServiceError extends Error {
  public constructor(public readonly code: string, public readonly status: number, public readonly detail: string | null = null) {
    super(code + (detail === null ? "" : ": " + detail));
    this.name = "ServiceError";
  }
}

export interface ProductConfig {
  readonly environment: "production" | "staging" | "telegram_test" | "test";
  /** Bot token from the runtime secret store; never logged or returned. */
  readonly botToken: string | null;
  readonly botUsername: string | null;
  readonly miniAppUrl: string | null;
  readonly freeActiveDelaySeconds: number;
  readonly publicationRights: boolean;
  /** Owner authorization to sell (SPATIUM_COMMERCIAL_RELEASE_AUTHORIZED). Without it production sells nothing. */
  readonly commercialRelease?: boolean;
  readonly termsUrl: string | null;
  readonly supportContact: string | null;
  readonly paySupportContact: string | null;
}

/**
 * vie_app retention (enforced by sweep(), every minute): processed Telegram updates 14 days; sessions 7 days after
 * revocation or last use; delivered/skipped/dead bot messages 30 days. Users, entitlements, orders, payment events
 * and the audit log are kept (financial and security records); personal display data is removed on request with the
 * operator erase-user command. See docs/OPERATIONS.md (vie_app retention).
 */
export const RETENTION_DAYS = Object.freeze({ telegramUpdates: 14, sessions: 7, botMessages: 30 });

export const COMMERCIAL_FLAGS: readonly string[] = ["payments.enabled", "commercial.automation.enabled", "subscriptions.recurring.enabled"];
export const FUNDAMENTALS_DISCLOSURE =
  "Fundamental context from sources whose terms permit display. A matching event is not proof that it caused a price move; no direction is inferred. Not a signal, forecast or financial advice.";

/** Keyset cursor (recordedAt, eventId UUID) for fundamental events, base64url. */
export function encodeFundamentalsCursor(at: string, id: string): string {
  return Buffer.from(at + "|" + id, "utf8").toString("base64url");
}
export function decodeFundamentalsCursor(c: string | undefined): { readonly at: string; readonly id: string } | null {
  if (c === undefined) return null;
  const [at, id, extra] = Buffer.from(c, "base64url").toString("utf8").split("|");
  if (at === undefined || id === undefined || extra !== undefined || !Number.isFinite(Date.parse(at)) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(id)) return null;
  return { at, id };
}

export const PUBLICATION_FLAGS: readonly string[] = ["market.publication.enabled", "signals.publication.enabled", "performance.publication.enabled", "fundamentals.publication.enabled"];

/** Flags that a staging deployment can never turn on (enforced in ProductService.flags()). */
export const STAGING_LOCKED_FLAGS: readonly string[] = ["payments.enabled", "commercial.automation.enabled", "subscriptions.recurring.enabled",
  "market.publication.enabled", "signals.publication.enabled", "performance.publication.enabled"];

/**
 * Flags forced off in code whatever is stored. Staging: every commercial and publication flag. Production:
 * commercial flags until the owner authorizes a commercial release, publication flags until publication rights
 * are approved. Test environments: none (their suites exercise both paths).
 */
export function lockedFlags(config: Pick<ProductConfig, "environment" | "publicationRights" | "commercialRelease">): readonly string[] {
  if (config.environment === "staging") return STAGING_LOCKED_FLAGS;
  if (config.environment !== "production") return [];
  return [...(config.commercialRelease === true ? [] : COMMERCIAL_FLAGS), ...(config.publicationRights ? [] : PUBLICATION_FLAGS)];
}

/** Outbound Bot API surface used for synchronous answers (callback and pre-checkout queries must be answered promptly). */
export interface BotAnswers {
  answerCallbackQuery(callbackId: string, text: string | null): Promise<void>;
}

export interface Authenticated { readonly user: UserRecord; readonly tokenHash: string; readonly authDateMs: number }

/**
 * A signed-in admin website session (apps/product admin-web). `recentSignIn` is true when the sign-in is recent
 * enough for changes (ADMIN_STEP_UP_SECONDS); the website checks it, and so does every admin method here.
 */
export interface AdminActor { readonly user: UserRecord; readonly recentSignIn: boolean }

const PLAN_LABELS: Readonly<Record<string, string>> = { monthly: "Pro — 30 days", quarterly: "Pro — 3 months (one-time)", annual: "Pro — 12 months (one-time)" };

/** How long a queued market alert stays worth sending. A surge is about the last hour; a daily shadow-signal update holds for the day. */
export const MARKET_ALERT_MAX_AGE_MS = Object.freeze({ volume_surge: 20 * 60_000, shadow_signal: 20 * 3_600_000 });
/** Give independently polled venues time to publish the same completed surge window before grouping. */
export const MARKET_ALERT_AGGREGATION_GRACE_MS = 30_000;


interface LiveMarketPrice { readonly lastPrice: string; readonly priceType: "last"; readonly change24hPct: string | null; readonly quoteVolume24h: string | null; readonly asOf: string }
interface ExchangeTicker { symbol?: unknown; lastPrice?: unknown; priceChangePercent?: unknown; quoteVolume?: unknown; turnover24h?: unknown; price24hPcnt?: unknown }
const MARKET_PRICE_CACHE_TTL_MS = 5_000;
/** Do not relay Binance Futures prices to this deployment while its current access region is denied by Binance eligibility rules. */
const BINANCE_PERPETUAL_ACCESS_ALLOWED = false;
let marketPriceCache: { expiresAt: number; prices: Map<string, LiveMarketPrice>; sources: number; binancePerpetualState: "live" | "restricted_location" | "unavailable" } | null = null;

/** Public ticker snapshots are fetched server-side, normalized and cached briefly to avoid browser fan-out. */
export async function liveMarketPrices(now = Date.now()): Promise<{ prices: Map<string, LiveMarketPrice>; sources: number; asOf: string | null; binancePerpetualState: "live" | "restricted_location" | "unavailable" }> {
  if (marketPriceCache !== null && marketPriceCache.expiresAt > now) {
    const asOf = [...marketPriceCache.prices.values()].map(x => x.asOf).sort().at(-1) ?? null;
    return { prices: marketPriceCache.prices, sources: marketPriceCache.sources, asOf, binancePerpetualState: marketPriceCache.binancePerpetualState };
  }
  const prices = new Map<string, LiveMarketPrice>();
  let sources = 0;
  const get = async (url: string): Promise<unknown> => {
    try {
      const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5_000) });
      if (!response.ok) return null;
      return await response.json() as unknown;
    } catch { return null; }
  };
  const parseRows = (raw: unknown, venue: "binance" | "bybit", productType: "spot" | "linear_perpetual"): void => {
    let rows: readonly ExchangeTicker[] = [];
    if (venue === "binance" && Array.isArray(raw)) rows = raw as ExchangeTicker[];
    if (venue === "bybit") {
      const root = raw !== null && typeof raw === "object" ? raw as { retCode?: unknown; result?: { list?: unknown } } : {};
      if (root.retCode === 0 && Array.isArray(root.result?.list)) rows = root.result.list as ExchangeTicker[];
    }
    if (rows.length === 0) return;
    sources++;
    const asOf = new Date(now).toISOString();
    for (const row of rows) {
      const symbol = typeof row.symbol === "string" ? row.symbol.toUpperCase() : "";
      const last = typeof row.lastPrice === "string" || typeof row.lastPrice === "number" ? String(row.lastPrice) : "";
      if (symbol === "" || last === "" || !Number.isFinite(Number(last)) || Number(last) <= 0) continue;
      const rawChange = venue === "binance" ? row.priceChangePercent : row.price24hPcnt;
      const change = rawChange === undefined || rawChange === null ? null : Number(rawChange) * (venue === "bybit" ? 100 : 1);
      const volume = venue === "binance" ? row.quoteVolume : row.turnover24h;
      prices.set([venue, productType, symbol].join(":"), {
        lastPrice: last,
        priceType: "last",
        change24hPct: change !== null && Number.isFinite(change) ? change.toFixed(4) : null,
        quoteVolume24h: typeof volume === "string" || typeof volume === "number" ? String(volume) : null,
        asOf
      });
    }
  };
  const endpoints = await Promise.all([
    get("https://api.binance.com/api/v3/ticker/24hr"),
    get("https://api.bybit.com/v5/market/tickers?category=spot"),
    get("https://api.bybit.com/v5/market/tickers?category=linear")
  ]);
  parseRows(endpoints[0], "binance", "spot");
  parseRows(endpoints[1], "bybit", "spot");
  parseRows(endpoints[2], "bybit", "linear_perpetual");
  // Binance returned a location-eligibility denial from the current access region.
  // Do not fetch Futures tickers via a different server location or proxy to evade that restriction.
  const binancePerpetualState = BINANCE_PERPETUAL_ACCESS_ALLOWED ? "unavailable" : "restricted_location";
  marketPriceCache = { expiresAt: now + MARKET_PRICE_CACHE_TTL_MS, prices, sources, binancePerpetualState };
  return { prices, sources, asOf: prices.size > 0 ? new Date(now).toISOString() : null, binancePerpetualState };
}

export class ProductService {
  public readonly features: ReadonlyMap<string, FeatureDef>;
  public readonly terms: CommercialTerms;
  public readonly admin: AdminStore;
  private readonly notificationDefs: ReadonlyMap<string, NotificationDef>;

  public constructor(
    public readonly contract: ProductContract,
    public readonly store: PostgresProductStore,
    public readonly data: ProductData,
    public readonly payments: PaymentProvider | null,
    public readonly config: ProductConfig,
    private readonly answers: BotAnswers | null,
    public readonly now: () => number = Date.now
  ) {
    this.features = featureMap(contract);
    this.terms = contract.subscription.commercialTerms;
    this.notificationDefs = new Map(contract.notifications.map(n => [n.event, n]));
    this.admin = new AdminStore(store.db, store);
  }

  // -------------------------------------------------------------------------
  // Flags, entitlements, identity
  // -------------------------------------------------------------------------
  /** Effective flags. If the override store cannot be read every flag is off (fail closed). */
  public async flags(): Promise<ReadonlySet<string>> {
    let on: ReadonlySet<string>;
    try {
      on = effectiveFlags(this.contract.flags, await this.store.flagOverrides());
    } catch {
      on = effectiveFlags(this.contract.flags, null);
    }
    const locked = lockedFlags(this.config);
    if (locked.length === 0) return on;
    // Locked flags are off in code, whatever is stored: nothing is sold or published without the owner's authorization.
    const effective = new Set(on);
    for (const f of locked) effective.delete(f);
    return effective;
  }

  public gates(): DataGates {
    return { publicationRights: this.config.publicationRights };
  }

  public facts(u: UserRecord): UserFacts {
    return { status: u.status, roles: u.roles, grants: u.grants, subscriptions: u.subscriptions };
  }

  public async requireEnabled(flags?: ReadonlySet<string>): Promise<ReadonlySet<string>> {
    const f = flags ?? (await this.flags());
    if (!f.has("product.enabled")) throw new ServiceError("service_disabled", 503);
    return f;
  }

  public async requireFeature(u: UserRecord, featureId: string, flags?: ReadonlySet<string>): Promise<void> {
    const f = flags ?? (await this.flags());
    const r = entitled(this.features, f, this.gates(), this.facts(u), featureId, this.now());
    if (!r.ok) throw new ServiceError(r.reason === "tier_required" ? "forbidden_feature" : r.reason.startsWith("flag_disabled:") ? "feature_disabled" : r.reason === "user_suspended" ? "user_suspended" : "forbidden_feature", 403, r.reason);
  }

  public can(u: UserRecord, featureId: string, flags: ReadonlySet<string>): boolean {
    return entitled(this.features, flags, this.gates(), this.facts(u), featureId, this.now()).ok;
  }

  public async createSession(initData: string): Promise<{ readonly token: string; readonly expiresAt: string; readonly absoluteExpiresAt: string; readonly user: Record<string, unknown> }> {
    const flags = await this.requireEnabled();
    const nowMs = this.now();
    const tg = this.contract.telegram["initData"] as { sessionMaxAgeSeconds: number; futureSkewSeconds: number };
    const v = verifyInitData(initData, this.config.botToken, { nowSeconds: Math.floor(nowMs / 1000), maxAgeSeconds: tg.sessionMaxAgeSeconds, futureSkewSeconds: tg.futureSkewSeconds });
    if (!v.ok) throw new ServiceError("unauthorized", 401, v.reason);
    const ensured = await this.store.ensureUser(v.user, { registrationOpen: flags.has("registration.open"), nowMs });
    if ("refused" in ensured) throw new ServiceError("registration_closed", 403);
    const user = await this.loadUser(ensured.userId);
    if (user.status !== "active") throw new ServiceError("user_suspended", 403);
    const { token, tokenHash } = newSessionToken();
    await this.store.createSession(user.userId, tokenHash, nowMs, v.authDate * 1000);
    await this.store.audit({ actorKind: "user", actorId: user.userId, action: "session.created", entity: "session", entityId: tokenHash.slice(0, 12), requestId: null }, undefined, nowMs);
    return { token, expiresAt: new Date(nowMs + SESSION_IDLE_TTL_SECONDS * 1000).toISOString(), absoluteExpiresAt: new Date(nowMs + SESSION_ABSOLUTE_TTL_SECONDS * 1000).toISOString(), user: await this.me(user, flags) };
  }

  /** Resolve a bearer token. Suspended users and revoked or expired sessions are refused (AC-AUTH-05/06). */
  public async authenticate(token: string | null): Promise<Authenticated> {
    if (token === null || !SESSION_TOKEN_PATTERN.test(token)) throw new ServiceError("unauthorized", 401);
    const tokenHash = sessionTokenHash(token);
    const s = await this.store.session(tokenHash);
    const nowMs = this.now();
    if (s === null || !sessionValid(s, nowMs)) throw new ServiceError("unauthorized", 401);
    const user = await this.store.loadUser(s.userId);
    if (user === null) throw new ServiceError("unauthorized", 401);
    if (user.status !== "active") throw new ServiceError("user_suspended", 403);
    await this.store.touchSession(tokenHash, nowMs);
    return { user, tokenHash, authDateMs: s.authDateMs };
  }

  public async logout(a: Authenticated): Promise<void> {
    await this.store.revokeSession(a.tokenHash, "logout", this.now());
  }

  private async loadUser(userId: string): Promise<UserRecord> {
    const u = await this.store.loadUser(userId);
    if (u === null) throw new ServiceError("not_found", 404);
    return u;
  }

  public async me(u: UserRecord, flags?: ReadonlySet<string>): Promise<Record<string, unknown>> {
    const f = flags ?? (await this.flags());
    const nowMs = this.now();
    return {
      userId: u.userId, displayName: u.displayName, languageCode: u.languageCode, roles: u.roles, status: u.status, tier: effectiveTier(this.facts(u), nowMs),
      features: effectiveFeatures(this.features, f, this.gates(), this.facts(u), nowMs),
      flags: Object.fromEntries(PUBLIC_FLAGS.map(id => [id, f.has(id)])),
      consented: u.consentVersion !== null, consentVersion: CONSENT_VERSION, label: SHADOW_DISCLOSURE
    };
  }

  public async acceptConsent(u: UserRecord): Promise<void> {
    await this.store.setConsent(u.userId, CONSENT_VERSION, this.now());
  }

  private requireConsent(u: UserRecord): void {
    if (u.consentVersion === null) throw new ServiceError("consent_required", 403);
  }

  // -------------------------------------------------------------------------
  // Signals, market, performance, reports (shared by API and bot)
  // -------------------------------------------------------------------------
  public async signals(u: UserRecord, q: Readonly<Record<string, string>>): Promise<Record<string, unknown>> {
    const flags = await this.requireEnabled();
    this.requireConsent(u);
    await this.requireFeature(u, "signals.history.view", flags);
    const realTime = this.can(u, "signals.active.view", flags);
    const delayedAllowed = realTime || this.can(u, "signals.active.delayed_view", flags);
    const view = (q["view"] ?? "history") as "active" | "history";
    if (view === "active" && !delayedAllowed) throw new ServiceError("forbidden_feature", 403, "signals.active");
    const limit = Number(q["limit"] ?? "20");
    const cursor = decodeCursor(q["cursor"]);
    if (q["cursor"] !== undefined && cursor === null) throw new ServiceError("invalid_request", 400, "invalid_cursor");
    const nowMs = this.now();
    const out: ReturnType<typeof signalSummary>[] = [];
    let next: { at: string; id: string } | null = cursor;
    let lastRow: Rec | null = null;
    // Delayed active signals are filtered after the read; page until the page is full or the source is exhausted.
    for (let round = 0; round < 5 && out.length < limit; round++) {
      const rows = await this.data.signals({ view, venue: q["venue"], productType: q["productType"], symbol: q["symbol"], strategy: q["strategy"], outcome: q["outcome"], cursor: next, limit });
      for (const r of rows) {
        lastRow = r;
        const v = visibleTo(r, realTime, this.config.freeActiveDelaySeconds, nowMs);
        if (v.visible && out.length < limit) out.push(signalSummary(r, v.delayed));
      }
      if (rows.length < limit) { lastRow = null; break; }
      const last = rows.at(-1)!;
      next = { at: String(last["issuedAt"]), id: String(last["publicId"]) };
    }
    const tail = out.at(-1);
    return { items: out, nextCursor: lastRow !== null && tail !== undefined ? encodeCursor(tail.issuedAt, tail.publicId) : null, label: SHADOW_DISCLOSURE, realTime };
  }

  private async visibleSignal(u: UserRecord, publicId: string, feature: string): Promise<{ readonly r: Rec; readonly delayed: boolean }> {
    const flags = await this.requireEnabled();
    this.requireConsent(u);
    await this.requireFeature(u, feature, flags);
    const r = await this.data.signal(publicId);
    if (r === null) throw new ServiceError("not_found", 404);
    const v = visibleTo(r, this.can(u, "signals.active.view", flags), this.config.freeActiveDelaySeconds, this.now());
    if (!v.visible) throw new ServiceError("not_found", 404);
    return { r, delayed: v.delayed };
  }

  public async signal(u: UserRecord, publicId: string): Promise<Record<string, unknown>> {
    const { r, delayed } = await this.visibleSignal(u, publicId, "signals.detail.view");
    return signalDetail(r, delayed);
  }

  public async lifecycle(u: UserRecord, publicId: string): Promise<Record<string, unknown>> {
    const { r } = await this.visibleSignal(u, publicId, "signals.lifecycle.view");
    return lifecycleTimeline(r);
  }

  public async market(u: UserRecord): Promise<Record<string, unknown>> {
    const flags = await this.requireEnabled();
    this.requireConsent(u);
    await this.requireFeature(u, "market.overview.view", flags);
    const status = await this.data.status();
    const rows = await this.data.allSignals(1000);
    const realTime = this.can(u, "signals.active.view", flags);
    const nowMs = this.now();
    const visible = rows.filter(r => visibleTo(r, realTime, this.config.freeActiveDelaySeconds, nowMs).visible);
    const overview = marketOverview(visible, status?.asOf ?? null, status === null ? "none" : status.mode === "production" ? "exchange" : "non_production");
    // The selectable catalogue comes from the scanner's eligible universe, not from signals.
    // That avoids a circular dependency where users need a published signal before creating a watchlist.
    const catalogue = this.data.marketCatalogue === undefined ? [] : await this.data.marketCatalogue();
    const byInstrument = new Map<string, { active: number; lastIssuedAt: string; dataQuality: string }>();
    for (const signal of visible) {
      const key = [signal["venue"], signal["productType"], signal["symbol"]].join(":");
      const item = byInstrument.get(key) ?? { active: 0, lastIssuedAt: "", dataQuality: "complete" };
      if (isActive(signal)) item.active++;
      const issued = typeof signal["issuedAt"] === "string" ? signal["issuedAt"] : "";
      if (issued > item.lastIssuedAt) item.lastIssuedAt = issued;
      const flags = Array.isArray(signal["flags"]) ? signal["flags"] : [];
      if (flags.some(f => typeof f === "string" && /gap|unavailable|incomplete/u.test(f))) item.dataQuality = "degraded";
      byInstrument.set(key, item);
    }
    const live = catalogue.length === 0 || (this.config.environment !== "production" && this.config.environment !== "staging")
      ? { prices: new Map<string, LiveMarketPrice>(), sources: 0, asOf: null, binancePerpetualState: "unavailable" as const }
      : await liveMarketPrices(nowMs);
    const instruments = catalogue.map(i => {
      const key = [i.venue, i.productType, i.symbol].join(":");
      const activity = byInstrument.get(key);
      const fresh = i.lastSuccessAt !== null && nowMs - Date.parse(i.lastSuccessAt) <= 30 * 60_000;
      const price = live.prices.get(key);
      return { venue: i.venue, productType: i.productType, symbol: i.symbol, active: activity?.active ?? 0,
        lastIssuedAt: activity?.lastIssuedAt ?? "", dataQuality: activity?.dataQuality ?? (fresh ? "scanner_ready" : "stale"),
        lastDataAt: i.lastSuccessAt, lastClose: null, lastPrice: price?.lastPrice ?? null, priceType: price?.priceType ?? null,
        change24h: price?.change24hPct ?? null, quoteVolume24h: price?.quoteVolume24h ?? null,
        priceAsOf: price?.asOf ?? null, priceStatus: price === undefined ? "unavailable" : "live" };
    });
    const latestDataAt = catalogue.map(i => i.lastSuccessAt).filter((v): v is string => v !== null).sort().at(-1) ?? null;
    return { ...overview, dataClass: status === null && catalogue.length > 0 ? "scanner_metadata_only" : overview["dataClass"], asOf: live.asOf ?? latestDataAt ?? status?.asOf ?? null, instruments, scanner: {
      eligibleInstruments: catalogue.length, lastSuccessfulCollectionAt: latestDataAt,
      state: catalogue.length === 0 ? "unavailable" : latestDataAt !== null && nowMs - Date.parse(latestDataAt) <= 30 * 60_000 ? "collecting" : "stale"
    }, pricesAvailable: live.prices.size > 0, priceFeed: { state: live.prices.size > 0 ? "live" : "unavailable", sourcesResponding: live.sources, refreshIntervalMs: MARKET_PRICE_CACHE_TTL_MS, asOf: live.asOf, binancePerpetualState: live.binancePerpetualState } };
  }

  /** Volume dashboard feed (Build 20): grouped public-audience surges with freshness; fundamental status only when surge context is enabled. */
  public async surges(u: UserRecord): Promise<Record<string, unknown>> {
    const flags = await this.requireEnabled();
    this.requireConsent(u);
    await this.requireFeature(u, "market.surges.view", flags);
    const contextVisible = this.can(u, "fundamentals.surge_context.view", flags);
    const label = "Scanner volume observations: each venue against its own baseline. Not a signal, forecast or recommendation.";
    const base = { label, windowHours: 48, contextVisible, causality: "NOT_ESTABLISHED", directionalImpact: "NOT_INFERRED" };
    const catalogue = this.data.marketCatalogue === undefined ? [] : await this.data.marketCatalogue();
    const scannerAt = catalogue.map(i => i.lastSuccessAt).filter((v): v is string => v !== null).sort().at(-1) ?? null;
    const nowMs = this.now();
    const scannerState = catalogue.length === 0 ? "unavailable" : scannerAt !== null && nowMs - Date.parse(scannerAt) <= 30 * 60_000 ? "collecting" : "stale";
    const r = this.data.recentSurges === undefined ? { provisioned: false as const } : await this.data.recentSurges(300);
    if (!r.provisioned) return { provisioned: false, groups: [], freshness: { latestSurgeAt: null, scannerLastCollectionAt: scannerAt, scannerState }, ...base };
    const rows = contextVisible ? r.value : r.value.map(x => ({ ...x, investigationStatus: null }));
    const groups = groupSurgeFeed(rows, { contextVisible, limit: 50 });
    const latestSurgeAt = r.value.map(x => x.detectedAt).sort().at(-1) ?? null;
    return { provisioned: true, groups, freshness: { latestSurgeAt, scannerLastCollectionAt: scannerAt, scannerState }, ...base };
  }

  /** Asset detail (B27): composed from the same rights-filtered rows as the surge feed; no new data path. */
  public async assetDetail(u: UserRecord, symbol: string): Promise<Record<string, unknown>> {
    const flags = await this.requireEnabled();
    this.requireConsent(u);
    await this.requireFeature(u, "market.surges.view", flags);
    const contextVisible = this.can(u, "fundamentals.surge_context.view", flags);
    const base = { contextVisible, causality: "NOT_ESTABLISHED", directionalImpact: "NOT_INFERRED",
      label: "Scanner volume observations for one asset: each venue against its own baseline. Not a signal, forecast or recommendation." };
    const catalogue = this.data.marketCatalogue === undefined ? [] : await this.data.marketCatalogue();
    const r = this.data.recentSurges === undefined ? { provisioned: false as const } : await this.data.recentSurges(500);
    const view = assetDetailView(symbol, catalogue, r.provisioned ? r.value : [], { contextVisible });
    return { provisioned: r.provisioned, ...view, ...base };
  }

  public async instruments(u: UserRecord): Promise<Record<string, unknown>> {
    const m = await this.market(u);
    return { instruments: (m["instruments"] as readonly Record<string, unknown>[]).map(i => ({ venue: i["venue"], productType: i["productType"], symbol: i["symbol"] })), label: m["label"] };
  }

  public async performance(u: UserRecord): Promise<Record<string, unknown>> {
    const flags = await this.requireEnabled();
    this.requireConsent(u);
    await this.requireFeature(u, "analytics.performance.view", flags);
    return performanceSummary(await this.data.latestReports());
  }

  public async breakdown(u: UserRecord, by: string | undefined): Promise<Record<string, unknown>> {
    const flags = await this.requireEnabled();
    this.requireConsent(u);
    await this.requireFeature(u, "analytics.breakdown.view", flags);
    return performanceBreakdown(await this.data.allSignals(5000), (by ?? "strategy") as "strategy" | "instrument" | "venue" | "productType");
  }

  public async reports(u: UserRecord, q: Readonly<Record<string, string>>): Promise<Record<string, unknown>> {
    const flags = await this.requireEnabled();
    this.requireConsent(u);
    await this.requireFeature(u, "reports.view", flags);
    const kind = q["kind"] ?? "daily";
    const limit = Number(q["limit"] ?? "20");
    const c = q["cursor"] === undefined ? null : Buffer.from(q["cursor"], "base64url").toString("utf8").split("|");
    const cursor = c === null ? null : c.length === 2 && Number.isFinite(Date.parse(c[0]!)) && /^rp_[0-9a-f]{24}$/u.test(c[1]!) ? { at: c[0]!, id: c[1]! } : undefined;
    if (cursor === undefined) throw new ServiceError("invalid_request", 400, "invalid_cursor");
    const rows = await this.data.reports(kind, limit, cursor);
    const items = rows.map(reportSnapshot);
    const last = rows.at(-1);
    return { kind, items, nextCursor: rows.length === limit && last !== undefined ? encodeCursor(String(last["periodStart"]), String(last["snapshotPublicId"])) : null };
  }

  public async report(u: UserRecord, kind: string, label: string): Promise<Record<string, unknown>> {
    const flags = await this.requireEnabled();
    this.requireConsent(u);
    await this.requireFeature(u, "reports.view", flags);
    const r = await this.data.report(kind, label);
    if (r === null) throw new ServiceError("not_found", 404);
    return reportSnapshot(r);
  }

  public async methodology(u: UserRecord): Promise<Record<string, unknown>> {
    const flags = await this.requireEnabled();
    await this.requireFeature(u, "methodology.view", flags);
    const doc = await this.data.methodology();
    const sections = doc === null ? [] : Object.entries(doc).filter(([, v]) => typeof v === "string").map(([id, body]) => ({ id, title: id.replace(/([A-Z])/gu, " $1").replace(/^./u, c => c.toUpperCase()), body }));
    return { sections, versions: doc === null ? {} : Object.fromEntries(Object.entries(doc).filter(([k, v]) => /version/iu.test(k) && typeof v === "string")), label: SHADOW_DISCLOSURE };
  }

  // -------------------------------------------------------------------------
  // Fundamental intelligence (ADR 0016): context only, never a signal or a forecast
  // -------------------------------------------------------------------------
  public async fundamentalEvents(u: UserRecord, q: Readonly<Record<string, string>>): Promise<Record<string, unknown>> {
    const flags = await this.requireEnabled();
    this.requireConsent(u);
    await this.requireFeature(u, "fundamentals.view", flags);
    const limit = Number(q["limit"] ?? "20");
    const cursor = decodeFundamentalsCursor(q["cursor"]);
    if (q["cursor"] !== undefined && cursor === null) throw new ServiceError("invalid_request", 400, "invalid_cursor");
    if (this.data.fundamentalEvents === undefined) return { provisioned: false, items: [], nextCursor: null, label: FUNDAMENTALS_DISCLOSURE };
    const r = await this.data.fundamentalEvents({ category: q["category"], assetId: q["asset"], cursor, limit });
    if (!r.provisioned) return { provisioned: false, items: [], nextCursor: null, label: FUNDAMENTALS_DISCLOSURE };
    const last = r.value.at(-1);
    return {
      provisioned: true, items: r.value,
      nextCursor: r.value.length === limit && last !== undefined ? encodeFundamentalsCursor(String(last["recordedAt"]), String(last["eventId"])) : null,
      label: FUNDAMENTALS_DISCLOSURE
    };
  }

  public async fundamentalEvent(u: UserRecord, eventId: string): Promise<Record<string, unknown>> {
    const flags = await this.requireEnabled();
    this.requireConsent(u);
    await this.requireFeature(u, "fundamentals.view", flags);
    const r = this.data.fundamentalEvent === undefined ? { provisioned: false as const } : await this.data.fundamentalEvent(eventId);
    if (!r.provisioned || r.value === null) throw new ServiceError("not_found", 404);
    return { provisioned: true, ...r.value, label: FUNDAMENTALS_DISCLOSURE };
  }

  public async fundamentalCoverage(u: UserRecord): Promise<Record<string, unknown>> {
    const flags = await this.requireEnabled();
    this.requireConsent(u);
    await this.requireFeature(u, "fundamentals.view", flags);
    const r = this.data.fundamentalCoverage === undefined ? { provisioned: false as const } : await this.data.fundamentalCoverage();
    if (!r.provisioned) return { provisioned: false, sources: [], displayableSources: 0, label: FUNDAMENTALS_DISCLOSURE };
    const displayable = r.value.filter(s => s["enabled"] === true && s["displayRefusal"] === null).length;
    return { provisioned: true, sources: r.value, displayableSources: displayable, label: FUNDAMENTALS_DISCLOSURE };
  }

  /** A surge with no investigation (or one hidden by its market audience) is "not investigated", never "no news". */
  public async surgeExplanation(u: UserRecord, surgeEventId: string): Promise<Record<string, unknown>> {
    const flags = await this.requireEnabled();
    this.requireConsent(u);
    await this.requireFeature(u, "fundamentals.surge_context.view", flags);
    const r = this.data.surgeExplanation === undefined ? { provisioned: false as const } : await this.data.surgeExplanation(surgeEventId);
    const base = { surgeEventId, causality: "NOT_ESTABLISHED", directionalImpact: "NOT_INFERRED", label: FUNDAMENTALS_DISCLOSURE };
    return surgeExplanationResponse(r, base);
  }

  // -------------------------------------------------------------------------
  // Preferences and watchlists
  // -------------------------------------------------------------------------
  public async preferences(u: UserRecord): Promise<Preferences> {
    await this.requireFeature(u, "preferences.manage", await this.requireEnabled());
    const saved = await this.store.preferences(u.userId);
    const profiles = (this.data.volumeProfiles === undefined ? [] : await this.data.volumeProfiles())
      .filter(profile => profile.windowMinutes >= 30);
    const defaultWindows = new Set([30,60,240,1440]);
    const activeWindows = new Set(profiles.map(profile => profile.windowMinutes));
    const targets = saved.alerts.volumeTargets.filter(t => defaultWindows.has(t.windowMinutes) || activeWindows.has(t.windowMinutes));
    for (const profile of profiles) {
      if (targets.some(t => t.windowMinutes === profile.windowMinutes)) continue;
      // Newly introduced scanner intervals are opt-in for each user; they never silently add alert volume.
      targets.push({ windowMinutes: profile.windowMinutes, enabled: false, minMultiple: Math.max(3, profile.alertMultiple),
        minTurnoverUsdt: 0, minBaselineSamples: profile.minBaselineSamples, scope: "all", cooldownMinutes: profile.cooldownMinutes });
    }
    return { ...saved, alerts: { ...saved.alerts, volumeTargets: targets.sort((a,b) => a.windowMinutes-b.windowMinutes) },
      availableVolumeProfiles: profiles };
  }

  public async savePreferences(u: UserRecord, p: Preferences): Promise<Preferences> {
    await this.requireFeature(u, "preferences.manage", await this.requireEnabled());
    const profiles = this.data.volumeProfiles === undefined ? [] : await this.data.volumeProfiles();
    const allowed = new Set([30,60,240,1440, ...profiles.filter(x => x.windowMinutes >= 30).map(x => x.windowMinutes)]);
    if (p.alerts.volumeTargets.some(t => !allowed.has(t.windowMinutes))) throw new ServiceError("invalid_request", 400, "volume_window_not_scanned");
    await this.store.savePreferences(u.userId, p, this.now());
    return p;
  }

  public async watchlists(u: UserRecord): Promise<Record<string, unknown>> {
    await this.requireFeature(u, "watchlists.manage", await this.requireEnabled());
    return { items: await this.store.watchlists(u.userId), max: MAX_WATCHLISTS_PER_USER };
  }

  public async createWatchlist(u: UserRecord, w: WatchlistUpsert): Promise<Record<string, unknown>> {
    await this.requireFeature(u, "watchlists.manage", await this.requireEnabled());
    const r = await this.store.createWatchlist(u.userId, w, MAX_WATCHLISTS_PER_USER, this.now());
    if (r === "limit_reached") throw new ServiceError("conflict", 409, "watchlist_limit_reached");
    if (r === "duplicate_name") throw new ServiceError("conflict", 409, "duplicate_name");
    return (await this.store.watchlists(u.userId)).find(x => x.watchlistId === r)!;
  }

  public async updateWatchlist(u: UserRecord, id: string, w: WatchlistUpsert): Promise<Record<string, unknown>> {
    await this.requireFeature(u, "watchlists.manage", await this.requireEnabled());
    const r = await this.store.updateWatchlist(u.userId, id, w, this.now());
    if (r === "not_found") throw new ServiceError("not_found", 404);
    if (r === "duplicate_name") throw new ServiceError("conflict", 409, "duplicate_name");
    return (await this.store.watchlists(u.userId)).find(x => x.watchlistId === id)!;
  }

  public async deleteWatchlist(u: UserRecord, id: string): Promise<void> {
    await this.requireFeature(u, "watchlists.manage", await this.requireEnabled());
    if (!(await this.store.deleteWatchlist(u.userId, id, this.now()))) throw new ServiceError("not_found", 404);
  }

  // -------------------------------------------------------------------------
  // Access, trials, offers and invoices
  // -------------------------------------------------------------------------
  public async access(u: UserRecord): Promise<Record<string, unknown>> {
    const flags = await this.requireEnabled();
    await this.requireFeature(u, "access.view", flags);
    const nowMs = this.now();
    const h = await this.store.commercial(u.userId, this.store.db, false);
    const active = u.grants.filter(g => grantActive(g, nowMs));
    const until = active.reduce<number | null>((m, g) => (g.endsAtMs === null ? m : Math.max(m ?? 0, g.endsAtMs)), null);
    return {
      tier: effectiveTier(this.facts(u), nowMs),
      proUntil: until === null ? null : new Date(until).toISOString(),
      subscription: null,
      recurringSubscriptions: { enabled: recurringEnabled(this.terms), note: recurringEnabled(this.terms) ? null : "Recurring subscriptions are not offered at this time. Purchases are one-time and do not renew automatically." },
      grants: u.grants.map(g => ({ grantId: g.grantId, tier: g.tier, source: g.kind, state: grantState(g, nowMs), startsAt: new Date(g.startsAtMs).toISOString(),
        endsAt: g.endsAtMs === null ? null : new Date(g.endsAtMs).toISOString(), reason: g.kind === "admin_grant" ? "admin grant" : g.reason, grantedBy: g.kind === "admin_grant" ? "admin" : "system" })),
      trial: { state: effectiveTrialState(h, nowMs), endsAt: h.trial.endsAtMs === null ? null : new Date(h.trial.endsAtMs).toISOString() },
      route: h.route,
      offer: this.offerView(h, flags, nowMs),
      orders: await this.store.ordersOf(u.userId, 10),
      paymentsEnabled: flags.has("payments.enabled"),
      commercialEnabled: flags.has("commercial.automation.enabled") && this.terms.status === "authorized",
      couponsEnabled: flags.has("coupons.redemption.enabled")
    };
  }

  /**
   * Redeem a coupon code for Pro access (Mini App and /redeem). Needs coupons.redemption.enabled and consent; the
   * code is normalised first. Refusals carry a reason code and never reveal whether another user used the code.
   */
  public async redeemCoupon(u: UserRecord, rawCode: string, notify = true): Promise<{ readonly ok: true; readonly proDays: number; readonly endsAt: string; readonly grantId: string } | { readonly ok: false; readonly reason: string }> {
    const flags = await this.requireEnabled();
    if (u.status !== "active") throw new ServiceError("user_suspended", 403);
    this.requireConsent(u);
    if (!flags.has("coupons.redemption.enabled")) return { ok: false, reason: "coupons_disabled" };
    const code = normalizeCouponCode(rawCode);
    if (code === null) return { ok: false, reason: "invalid_code" };
    const r = await this.admin.redeemCoupon(code, u.userId, this.now());
    if (!r.ok) return { ok: false, reason: r.reason };
    const endsAt = new Date(r.endsAtMs).toISOString();
    if (notify) await this.notifyUser(u.userId, { event: "access.granted", grantId: r.grantId, state: "active", endsAt, tier: "pro" });
    return { ok: true, proDays: r.proDays, endsAt, grantId: r.grantId };
  }

  /**
   * Send a coupon code to one user through the bot (admin website, "Send to a user"). The user is found by user id,
   * Telegram id or exact @username; they must be active, have a chat with the bot and not have blocked it. The coupon
   * must be redeemable now and not already used by that user. Sending the same code to the same user twice is a no-op.
   */
  public async sendCouponToUser(a: AdminActor, couponId: string, userRef: string, requestId: string):
    Promise<{ readonly ok: true; readonly userId: string } | { readonly ok: false; readonly reason: "coupons_off" | "not_found" | "user_unknown" | "user_ambiguous" | "user_unreachable" | "coupon_paused" | "coupon_not_started" | "coupon_expired" | "coupon_exhausted" | "already_redeemed" | "already_sent" }> {
    this.requireAdmin(a, true);
    const nowMs = this.now();
    if (!(await this.flags()).has("coupons.redemption.enabled")) return { ok: false, reason: "coupons_off" };
    const k = await this.admin.coupon(couponId);
    if (k === null) return { ok: false, reason: "not_found" };
    if (k.disabledAtMs !== null) return { ok: false, reason: "coupon_paused" };
    if (nowMs < k.validFromMs) return { ok: false, reason: "coupon_not_started" };
    if (k.validUntilMs !== null && nowMs >= k.validUntilMs) return { ok: false, reason: "coupon_expired" };
    if (k.maxRedemptions !== null && k.redeemedCount >= k.maxRedemptions) return { ok: false, reason: "coupon_exhausted" };
    const ref = userRef.trim().replace(/^@/u, "");
    if (!/^[A-Za-z0-9_]{1,64}$/u.test(ref)) return { ok: false, reason: "user_unknown" };
    const rows = await this.store.searchUsers(ref, 3, null);
    const users = (await Promise.all(rows.map(r => this.store.loadUser(r.userId)))).filter((u): u is UserRecord => u !== null)
      // searchUsers matches usernames with ILIKE, where "_" is a wildcard: keep exact matches only.
      .filter(u => u.userId === ref || u.telegram?.telegramUserId === ref || (u.telegram?.username ?? "").toLowerCase() === ref.toLowerCase());
    if (users.length === 0) return { ok: false, reason: "user_unknown" };
    if (users.length > 1) return { ok: false, reason: "user_ambiguous" };
    const u = users[0]!;
    if (u.status !== "active" || u.telegram === null || u.telegram.chatId === null || u.telegram.botBlocked) return { ok: false, reason: "user_unreachable" };
    if (await this.admin.hasRedeemed(couponId, u.userId)) return { ok: false, reason: "already_redeemed" };
    const reply = renderCouponGift({ code: k.code, promotion: k.promotion, proDays: k.proDays, validUntilMs: k.validUntilMs }, this.config.miniAppUrl);
    const queued = await this.store.enqueue({ dedupeKey: "coupon|" + couponId + "|" + u.userId, userId: u.userId, chatId: u.telegram.chatId, event: "bot.reply", feature: null, priority: "reply", body: { reply }, notBeforeMs: nowMs });
    if (!queued) return { ok: false, reason: "already_sent" };
    await this.store.audit({ actorKind: "admin", actorId: a.user.userId, action: "coupon.sent", entity: "coupon", entityId: couponId, requestId, detail: { userId: u.userId } }, undefined, nowMs);
    return { ok: true, userId: u.userId };
  }

  private offerView(h: CommercialHistory, flags: ReadonlySet<string>, nowMs: number): Record<string, unknown> | null {
    const q = firstMonthOffer(this.terms, h, { nowMs, flags });
    if (!q.ok) return { available: false, reason: q.reason };
    return { available: true, planId: q.planId, priceStars: q.amountStars, route: q.route, disclosure: q.disclosure, continuation: q.continuation };
  }

  public async plans(u: UserRecord): Promise<Record<string, unknown>> {
    const flags = await this.requireEnabled();
    await this.requireFeature(u, "access.view", flags);
    const nowMs = this.now();
    const sellable = new Set(sellablePlanIds(this.terms));
    return {
      plans: this.terms.plans.map(p => {
        const q = planInvoice(this.terms, p.id, { nowMs, flags });
        return { planId: p.id, tier: "pro", label: PLAN_LABELS[p.id] ?? p.id, priceStars: p.totalStars, billingMonths: p.billingMonths,
          delivery: p.delivery, renews: false, available: q.ok && sellable.has(p.id), reason: q.ok ? null : q.reason };
      }),
      offer: this.offerView(await this.store.commercial(u.userId, this.store.db, false), flags, nowMs),
      currency: "XTR"
    };
  }

  public async startTrial(u: UserRecord): Promise<Record<string, unknown>> {
    const flags = await this.requireEnabled();
    this.requireConsent(u);
    const nowMs = this.now();
    const r = await this.store.tx(async q => {
      const h = await this.store.commercial(u.userId, q, true);
      const s = startTrial(this.terms, h, { nowMs, flags });
      if (!s.ok) return s;
      await this.store.saveCommercial(u.userId, s.history, q, nowMs);
      const grantId = await this.store.insertGrant(u.userId, { kind: "trial", startsAtMs: s.grant.startsAtMs, endsAtMs: s.grant.endsAtMs, reason: "14-day trial", grantedBy: "system", orderId: null }, q, nowMs);
      await this.store.audit({ actorKind: "user", actorId: u.userId, action: "trial.started", entity: "grant", entityId: grantId, requestId: null, detail: { endsAt: new Date(s.grant.endsAtMs).toISOString() } }, q, nowMs);
      return { ok: true as const, grantId, endsAtMs: s.grant.endsAtMs };
    });
    if (!r.ok) throw new ServiceError("commercial_refused", 409, r.reason);
    await this.notifyUser(u.userId, { event: "access.granted", grantId: r.grantId, state: "active", endsAt: new Date(r.endsAtMs).toISOString(), tier: "pro" });
    return this.access((await this.store.loadUser(u.userId))!);
  }

  public async waiveTrial(u: UserRecord): Promise<Record<string, unknown>> {
    const flags = await this.requireEnabled();
    this.requireConsent(u);
    const nowMs = this.now();
    const r = await this.store.tx(async q => {
      const h = await this.store.commercial(u.userId, q, true);
      const w = waiveTrial(this.terms, h, { nowMs, flags });
      if (!w.ok) return w;
      await this.store.saveCommercial(u.userId, w.history, q, nowMs);
      await this.store.audit({ actorKind: "user", actorId: u.userId, action: "trial.waived", entity: "user", entityId: u.userId, requestId: null, detail: { route: "no_trial_path" } }, q, nowMs);
      return { ok: true as const };
    });
    if (!r.ok) throw new ServiceError("commercial_refused", 409, r.reason);
    return this.access((await this.store.loadUser(u.userId))!);
  }

  /** Create a one-time Telegram Stars invoice. Recurring plans are refused in this build. */
  public async createInvoice(u: UserRecord, req: InvoiceRequest): Promise<Record<string, unknown>> {
    const flags = await this.requireEnabled();
    this.requireConsent(u);
    await this.requireFeature(u, "payments.purchase", flags);
    if (this.payments === null || u.telegram === null) throw new ServiceError("payments_disabled", 503, this.payments === null ? "no_payment_provider" : "no_telegram_identity");
    const nowMs = this.now();
    const prepared = await this.store.tx(async q => {
      const h = await this.store.commercial(u.userId, q, true);
      const quote: InvoiceQuote | { ok: false; reason: string } = req.offer === "first_month" ? firstMonthOffer(this.terms, h, { nowMs, flags }) : planInvoice(this.terms, req.planId, { nowMs, flags });
      if (!quote.ok) return quote;
      if (req.offer === "first_month") await this.store.supersedePendingOffers(u.userId, q, nowMs);
      const order = orderFromQuote(quote, { userId: u.userId, telegramUserId: u.telegram!.telegramUserId, nowMs, provider: this.payments!.id });
      await this.store.insertOrder(order, quote.entitlement, q);
      await this.store.paymentEvent({ orderId: order.orderId, kind: "invoice_created", chargeId: null, amountStars: order.amountStars, detail: { planId: order.planId, kind: order.kind } }, q, nowMs);
      await this.store.audit({ actorKind: "user", actorId: u.userId, action: "invoice.created", entity: "order", entityId: order.orderId, requestId: null, detail: { amountStars: order.amountStars, planId: order.planId, kind: order.kind } }, q, nowMs);
      return { ok: true as const, order, quote };
    });
    if (!prepared.ok) throw new ServiceError(prepared.reason === "flag_disabled:payments.enabled" ? "payments_disabled" : "commercial_refused", prepared.reason === "flag_disabled:payments.enabled" ? 503 : 409, prepared.reason);
    const url = await this.payments.createInvoiceLink(prepared.order);
    await this.store.setInvoiceUrl(prepared.order.orderId, url);
    return { invoiceUrl: url, orderId: prepared.order.orderId, expiresAt: new Date(prepared.order.expiresAtMs).toISOString(), amountStars: prepared.order.amountStars,
      disclosure: prepared.quote.disclosure, continuation: prepared.quote.continuation, invoice: starsInvoiceLinkParams(prepared.order) };
  }

  /** Answer a pre-checkout query: payments must be on and the stored order must match exactly (AC-PAY-02/04). */
  public async preCheckout(q: PreCheckoutQuery): Promise<{ readonly ok: boolean; readonly reason: string | null }> {
    const nowMs = this.now();
    const flags = await this.flags();
    const paymentsOn = flags.has("product.enabled") && flags.has("payments.enabled") && this.terms.status === "authorized";
    const order = /^ord_[0-9a-f]{32}$/u.test(q.invoicePayload) ? await this.store.order(q.invoicePayload) : null;
    let decision = decidePreCheckout(q, order, nowMs, paymentsOn);
    // The introductory offer is once per user: re-check at pre-checkout so a second open invoice cannot be paid.
    if (decision.ok && order !== null && order.kind === "first_month_offer" && offerUsed(await this.store.commercial(order.userId, this.store.db, false))) {
      decision = { ok: false, reason: "offer_already_used", message: "This introductory offer has already been used." };
    }
    await this.store.paymentEvent({ orderId: order?.orderId ?? null, kind: decision.ok ? "pre_checkout_approved" : "pre_checkout_declined", chargeId: null, amountStars: q.totalAmount, detail: decision.ok ? {} : { reason: decision.reason } }, this.store.db, nowMs);
    if (this.payments !== null) await this.payments.answerPreCheckout(q.id, decision);
    return { ok: decision.ok, reason: decision.ok ? null : decision.reason };
  }

  /** Fulfil a successful payment exactly once (AC-PAY-01): unique charge id, order row lock, exact match. */
  public async successfulPayment(p: SuccessfulPayment): Promise<{ readonly granted: boolean; readonly reason: string | null; readonly grantId: string | null }> {
    const nowMs = this.now();
    const r = await this.store.tx(async q => {
      const already = await this.store.orderIdByCharge(p.telegramPaymentChargeId, q);
      if (already !== null) return { granted: false, reason: "duplicate_charge", grantId: null, notify: null, refund: null };
      const order = /^ord_[0-9a-f]{32}$/u.test(p.invoicePayload) ? await this.store.order(p.invoicePayload, q, true) : null;
      const m = matchPayment(p, order);
      if (!m.ok) {
        // Telegram has taken the Stars: keep the charge on the order (if it has none yet) so an operator can refund it.
        if (order !== null && order.chargeId === null && order.state !== "paid" && order.state !== "refunded") await this.store.setOrderState(order.orderId, "flagged", q, nowMs, p.telegramPaymentChargeId);
        await this.store.paymentEvent({ orderId: order?.orderId ?? null, kind: "flagged", chargeId: p.telegramPaymentChargeId, amountStars: p.totalAmount, detail: { reason: m.reason, currency: p.currency } }, q, nowMs);
        await this.store.audit({ actorKind: "telegram", actorId: order?.userId ?? null, action: "payment.flagged", entity: "order", entityId: order?.orderId ?? null, requestId: null, detail: { reason: m.reason } }, q, nowMs);
        return { granted: false, reason: m.reason, grantId: null, notify: null, refund: null };
      }
      const o = order!;
      if (o.kind === "first_month_offer" && offerUsed(await this.store.commercial(o.userId, q, true))) {
        // Two introductory invoices both passed pre-checkout: grant nothing and refund the second charge.
        await this.store.setOrderState(o.orderId, "flagged", q, nowMs, p.telegramPaymentChargeId);
        await this.store.paymentEvent({ orderId: o.orderId, kind: "flagged", chargeId: p.telegramPaymentChargeId, amountStars: p.totalAmount, detail: { reason: "offer_already_used" } }, q, nowMs);
        await this.store.audit({ actorKind: "telegram", actorId: o.userId, action: "payment.flagged", entity: "order", entityId: o.orderId, requestId: null, detail: { reason: "offer_already_used" } }, q, nowMs);
        return { granted: false, reason: "offer_already_used", grantId: null, notify: null, refund: { telegramUserId: o.telegramUserId, orderId: o.orderId } };
      }
      await this.store.setOrderState(o.orderId, "paid", q, nowMs, p.telegramPaymentChargeId);
      await this.store.paymentEvent({ orderId: o.orderId, kind: "paid", chargeId: p.telegramPaymentChargeId, amountStars: p.totalAmount }, q, nowMs);
      // Entitlement starts at the later of now and the end of the user's current paid access, so no purchased time is lost.
      const user = (await this.store.loadUser(o.userId, q))!;
      const start = user.grants.filter(g => g.kind !== "trial" && grantActive(g, nowMs) && g.endsAtMs !== null).reduce((mx, g) => Math.max(mx, g.endsAtMs!), nowMs);
      const end = entitlementEndMs(start, o.entitlement);
      const grantId = await this.store.insertGrant(o.userId, { kind: "purchase", startsAtMs: start, endsAtMs: end, reason: o.kind === "first_month_offer" ? "introductory first month" : "plan " + o.planId, grantedBy: "telegram_stars", orderId: o.orderId }, q, nowMs);
      const h = await this.store.commercial(o.userId, q, true);
      await this.store.saveCommercial(o.userId, { ...h, firstMonthlyPurchased: h.firstMonthlyPurchased || o.kind === "first_month_offer", paidSubscriptions: h.paidSubscriptions + 1,
        trial: h.trial.state === "eligible" ? { ...h.trial, state: "ineligible" } : h.trial }, q, nowMs);
      await this.store.audit({ actorKind: "telegram", actorId: o.userId, action: "payment.received", entity: "grant", entityId: grantId, requestId: null, detail: { orderId: o.orderId, amountStars: o.amountStars, endsAt: new Date(end).toISOString() } }, q, nowMs);
      return { granted: true, reason: null, grantId, notify: { userId: o.userId, orderId: o.orderId, amount: o.amountStars, planId: o.planId, kind: o.kind, end }, refund: null };
    });
    if (r.refund !== null) await this.autoRefund(r.refund.telegramUserId, r.refund.orderId, p.telegramPaymentChargeId);
    if (r.notify !== null) {
      await this.notifyUser(r.notify.userId, { event: "payment.received", chargeId: p.telegramPaymentChargeId, amountStars: r.notify.amount, orderId: r.notify.orderId, description: r.notify.kind === "first_month_offer" ? "your introductory first month" : PLAN_LABELS[r.notify.planId] ?? r.notify.planId });
      await this.notifyUser(r.notify.userId, { event: "access.granted", grantId: r.grantId!, state: "active", endsAt: new Date(r.notify.end).toISOString(), tier: "pro" });
    }
    return { granted: r.granted, reason: r.reason, grantId: r.grantId };
  }

  /** Record a refund (from a refunded_payment update or an operator refund): order refunded, purchase grant revoked, audited. */
  /** Best-effort refund of a charge that must not be fulfilled; on failure the order stays flagged for an operator refund. */
  private async autoRefund(telegramUserId: string, orderId: string, chargeId: string): Promise<void> {
    if (this.payments === null) return;
    try {
      await this.payments.refund(telegramUserId, chargeId);
    } catch {
      await this.store.audit({ actorKind: "system", actorId: null, action: "payment.refund_failed", entity: "order", entityId: orderId, requestId: null, detail: { reason: "offer_already_used" } }, this.store.db, this.now());
      return;
    }
    await this.refundRecorded(chargeId, "system", null);
  }

  public async refundRecorded(chargeId: string, source: "telegram" | "operator_cli" | "system", actor: string | null): Promise<{ readonly ok: boolean; readonly reason: string | null }> {
    const nowMs = this.now();
    const r = await this.store.tx(async q => {
      const orderId = await this.store.orderIdByCharge(chargeId, q);
      if (orderId === null) return { ok: false, reason: "unknown_charge", notify: null };
      const o = (await this.store.order(orderId, q, true))!;
      if (o.state === "refunded") return { ok: true, reason: "already_refunded", notify: null };
      await this.store.setOrderState(orderId, "refunded", q, nowMs);
      await this.store.paymentEvent({ orderId, kind: "refunded", chargeId, amountStars: o.amountStars, detail: { source } }, q, nowMs);
      const g = (await q.query<{ grant_id: string }>("SELECT grant_id FROM vie_app.entitlement_grants WHERE order_id = $1", [orderId])).rows[0];
      if (g !== undefined) await this.store.revokeGrant(g.grant_id, "refund", q, nowMs);
      await this.store.audit({ actorKind: source, actorId: actor, action: "payment.refunded", entity: "order", entityId: orderId, requestId: null, detail: { grantId: g?.grant_id ?? null } }, q, nowMs);
      return { ok: true, reason: null, notify: { userId: o.userId, orderId, amount: o.amountStars } };
    });
    if (r.notify !== null) await this.notifyUser(r.notify.userId, { event: "payment.refunded", chargeId, amountStars: r.notify.amount, orderId: r.notify.orderId, description: "refund" });
    return { ok: r.ok, reason: r.reason };
  }

  /** Operator refund: Telegram refunds the Stars first, then the refund is recorded. */
  public async refundOrder(orderId: string, actor: string): Promise<{ readonly ok: boolean; readonly reason: string | null }> {
    const o = await this.store.order(orderId);
    if (o === null || o.chargeId === null || (o.state !== "paid" && o.state !== "flagged")) return { ok: false, reason: "order_not_refundable" };
    if (this.payments === null) return { ok: false, reason: "no_payment_provider" };
    await this.payments.refund(o.telegramUserId, o.chargeId);
    return this.refundRecorded(o.chargeId, "operator_cli", actor);
  }

  // -------------------------------------------------------------------------
  // Admin (roles and step-up enforced here as well as in the router)
  // -------------------------------------------------------------------------
  public requireAdmin(a: AdminActor, mutation: boolean): void {
    const facts = this.facts(a.user);
    if (a.user.status !== "active") throw new ServiceError("user_suspended", 403);
    if (!hasRole(facts, ...(mutation ? (["admin", "owner"] as const) : (["support", "admin", "owner"] as const)))) throw new ServiceError("forbidden_role", 403);
    if (mutation && !a.recentSignIn) throw new ServiceError("step_up_required", 401);
  }

  public requireOwner(a: AdminActor): void {
    this.requireAdmin(a, true);
    if (!hasRole(this.facts(a.user), "owner")) throw new ServiceError("forbidden_role", 403);
  }

  public adminUserView(u: UserRecord): Record<string, unknown> {
    const nowMs = this.now();
    return { userId: u.userId, telegramUserIdHash: u.telegram === null ? null : sessionTokenHash("tg:" + u.telegram.telegramUserId).slice(0, 16), status: u.status, roles: u.roles,
      tier: effectiveTier(this.facts(u), nowMs), createdAt: new Date(u.createdAtMs).toISOString(),
      grants: u.grants.map(g => ({ grantId: g.grantId, source: g.kind, state: grantState(g, nowMs), endsAt: g.endsAtMs === null ? null : new Date(g.endsAtMs).toISOString(), reason: g.reason })) };
  }

  public async adminUsers(a: AdminActor, q: Readonly<Record<string, string>>, requestId: string): Promise<Record<string, unknown>> {
    this.requireAdmin(a, false);
    const limit = Number(q["limit"] ?? "20");
    const rows = await this.store.searchUsers(q["q"] ?? null, limit, q["cursor"] ?? null);
    await this.store.audit({ actorKind: "admin", actorId: a.user.userId, action: "admin.users.search", entity: "user", entityId: null, requestId }, undefined, this.now());
    const items = [];
    for (const r of rows) items.push(this.adminUserView((await this.store.loadUser(r.userId))!));
    return { items, nextCursor: rows.length === limit ? rows.at(-1)!.userId : null };
  }

  public async adminUser(a: AdminActor, userId: string, requestId: string): Promise<Record<string, unknown>> {
    this.requireAdmin(a, false);
    const u = await this.loadUser(userId);
    await this.store.audit({ actorKind: "admin", actorId: a.user.userId, action: "admin.users.get", entity: "user", entityId: userId, requestId }, undefined, this.now());
    return this.adminUserView(u);
  }

  public async adminGrant(a: AdminActor, userId: string, g: GrantRequest, requestId: string): Promise<Record<string, unknown>> {
    this.requireAdmin(a, true);
    await this.loadUser(userId);
    const nowMs = this.now();
    const endsAtMs = g.endsAt === null ? null : Date.parse(g.endsAt);
    const grantId = await this.store.tx(async q => {
      const id = await this.store.insertGrant(userId, { kind: "admin_grant", startsAtMs: nowMs, endsAtMs, reason: g.reason, grantedBy: a.user.userId, orderId: null }, q, nowMs);
      await this.store.audit({ actorKind: "admin", actorId: a.user.userId, action: "grant.created", entity: "grant", entityId: id, requestId, detail: { userId, endsAt: g.endsAt, reason: g.reason } }, q, nowMs);
      return id;
    });
    await this.notifyUser(userId, { event: "access.granted", grantId, state: "active", endsAt: g.endsAt, tier: "pro" });
    return { grantId, tier: "pro", source: "admin_grant", state: "active", startsAt: new Date(nowMs).toISOString(), endsAt: g.endsAt, reason: g.reason, grantedBy: a.user.userId };
  }

  public async adminRevokeGrant(a: AdminActor, grantId: string, reason: string, requestId: string): Promise<Record<string, unknown>> {
    this.requireAdmin(a, true);
    const nowMs = this.now();
    const g = await this.store.grant(grantId);
    if (g === null) throw new ServiceError("not_found", 404);
    const changed = await this.store.tx(async q => {
      const ok = await this.store.revokeGrant(grantId, reason, q, nowMs);
      if (ok) await this.store.audit({ actorKind: "admin", actorId: a.user.userId, action: "grant.revoked", entity: "grant", entityId: grantId, requestId, detail: { reason, userId: g.userId } }, q, nowMs);
      return ok;
    });
    if (!changed) throw new ServiceError("conflict", 409, "already_revoked");
    await this.notifyUser(g.userId, { event: "access.ended", grantId, state: "revoked", endsAt: new Date(nowMs).toISOString(), tier: "pro" });
    return { grantId, state: "revoked", revokedAt: new Date(nowMs).toISOString() };
  }

  public async adminSetStatus(a: AdminActor, userId: string, status: "active" | "suspended", reason: string, requestId: string): Promise<Record<string, unknown>> {
    this.requireAdmin(a, true);
    if (userId === a.user.userId) throw new ServiceError("conflict", 409, "cannot_change_own_status");
    await this.loadUser(userId);
    const nowMs = this.now();
    const changed = await this.store.tx(async q => {
      const ok = await this.store.setUserStatus(userId, status, q, nowMs);
      if (!ok) return false;
      // Suspension revokes live sessions in the same transaction (AC-AUTH-06).
      const revoked = status === "suspended" ? await this.store.revokeUserSessions(userId, "suspended", nowMs, q) : 0;
      await this.store.audit({ actorKind: "admin", actorId: a.user.userId, action: status === "suspended" ? "user.suspended" : "user.reinstated", entity: "user", entityId: userId, requestId, detail: { reason, sessionsRevoked: revoked } }, q, nowMs);
      return true;
    });
    if (!changed) throw new ServiceError("conflict", 409, "status_unchanged");
    return this.adminUserView(await this.loadUser(userId));
  }

  public async adminAudit(a: AdminActor, q: Readonly<Record<string, string>>): Promise<{ readonly items: readonly Record<string, unknown>[]; readonly nextCursor: string | null }> {
    this.requireAdmin(a, false);
    return this.store.auditPage(Number(q["limit"] ?? "50"), q["cursor"] ?? null);
  }

  public async adminDelivery(a: AdminActor): Promise<Record<string, unknown>> {
    this.requireAdmin(a, false);
    const flags = await this.flags();
    return { ...(await this.store.deliveryStatus(this.now())), deliveryEnabled: flags.has("telegram.delivery.enabled") };
  }

  // -------------------------------------------------------------------------
  // Notifications: enqueue with eligibility; re-checked at send
  // -------------------------------------------------------------------------
  public async recipientFacts(userId: string, feature: string, flags: ReadonlySet<string>): Promise<{ readonly facts: RecipientFacts; readonly user: UserRecord } | null> {
    const u = await this.store.loadUser(userId);
    if (u === null) return null;
    const prefs = await this.store.preferences(userId);
    const lists = prefs.alerts.watchlistOnly ? await this.store.watchlists(userId) : [];
    const keys = new Set(lists.flatMap(l => l.instruments.map(i => i.venue + ":" + i.productType + ":" + i.symbol)));
    return { user: u, facts: { userId, chatId: u.telegram?.chatId ?? null, consented: u.consentVersion !== null, botBlocked: u.telegram?.botBlocked ?? true,
      entitledToFeature: u.status === "active" && this.can(u, feature, flags), preferences: prefs, watchlistKeys: keys,
      owner: u.status === "active" && hasRole(this.facts(u), "owner") } };
  }

  /**
   * Driver section for one surge alert (B27). Any failure to look the surge up (not provisioned, not
   * public, not a valid id, database error) reads as "not checked", never as "no news" and never as a cause.
   */
  public async alertDriverLines(surgeEventId: string, fundamentalsVisible: boolean): Promise<string[]> {
    let explanation: SurgeExplanation | null = null;
    if (surgeEventId !== "" && this.data.surgeExplanation !== undefined) {
      try {
        const response = surgeExplanationResponse(await this.data.surgeExplanation(surgeEventId), {});
        explanation = response["investigated"] === true ? response["explanation"] as SurgeExplanation : null;
      } catch {
        explanation = null;
      }
    }
    return driverExplanationLines(explanation, fundamentalsVisible);
  }

  /** Enqueue one event for one user if eligible. Returns whether a new message was queued. */
  public async notifyUser(userId: string, e: ProductEvent, q?: Queryable): Promise<boolean> {
    const def = this.notificationDefs.get(e.event);
    if (def === undefined) return false;
    const flags = await this.flags();
    const r = await this.recipientFacts(userId, def.feature, flags);
    if (r === null) return false;
    if (!eligible(e, r.facts).ok) return false;
    const reply = renderNotification(def, e, this.config.miniAppUrl);
    const message = {
      dedupeKey: dedupeKey(def, e, userId), userId, chatId: r.facts.chatId!, event: e.event, feature: def.feature, priority: def.priority,
      body: { reply, event: e.event, signalPublicId: "signal" in e ? e.signal["publicId"] : null,
        instrument: "signal" in e ? { venue: e.signal["venue"], productType: e.signal["productType"], symbol: e.signal["symbol"] }
          : "alert" in e ? { venue: e.alert.venue, productType: e.alert.productType, symbol: e.alert.symbol } : null,
        marketAlert: "alert" in e ? { alertId: e.alertId, audience: e.alert.audience, severity: e.alert.severity,
          payload: e.event === "market.volume_surge" ? { windowMinutes: e.alert.payload["windowMinutes"], multiple: e.alert.payload["multiple"],
            turnover: e.alert.payload["turnover"], baselineSamples: e.alert.payload["baselineSamples"] } : {} } : null },
      notBeforeMs: notBefore(def, r.facts.preferences, this.now())
    };
    if (e.event !== "market.volume_surge") return this.store.enqueue(message, q);
    const windowMinutes = Number(e.alert.payload["windowMinutes"]);
    const target = r.facts.preferences.alerts.volumeTargets.find(t => t.windowMinutes === windowMinutes);
    if (target === undefined || !target.enabled) return false;
    const run = async (client: Queryable): Promise<boolean> => {
      const nowMs = this.now();
      const budget = await this.store.claimUserVolumeBudget(userId, r.facts.preferences.alerts.maxVolumeAlertsPerHour, nowMs, client);
      if (!budget.allowed) {
        if (budget.noticeNeeded) await this.store.enqueue({
          dedupeKey: "volume-cap|" + userId + "|" + budget.hourBucketMs, userId, chatId: r.facts.chatId!, event: "bot.reply",
          feature: null, priority: "reply",
          body: { reply: { text: "You reached your personal limit of " + r.facts.preferences.alerts.maxVolumeAlertsPerHour
            + " volume alerts for this UTC hour. Further alerts are being grouped into an hourly summary; the scanner continues running. Change this limit in Profile → Settings or with /volume limit <1–100>.", buttons: [] } },
          notBeforeMs: nowMs
        }, client);
        return false;
      }
      const cooled = await this.store.claimUserVolumeCooldown({
        userId, venue: "all_exchanges", productType: e.alert.productType, symbol: e.alert.symbol.toUpperCase().replace(/[-_/.: ]/gu, ""),
        windowMinutes, cooldownMinutes: target.cooldownMinutes, nowMs
      }, client);
      if (!cooled) {
        await this.store.releaseUserVolumeBudget(userId, budget.hourBucketMs, nowMs, client);
        return false;
      }
      return this.store.enqueue(message, client);
    };
    return q === undefined ? this.store.tx(run) : run(q);
  }

  /**
   * Queue one cross-exchange surge message for this user. Every venue is tested independently first,
   * so entitlements, exact watchlist matches, thresholds, turnover floors and sample floors remain venue-scoped.
   * Budget and cooldown are then reserved once for the whole logical alert.
   */
  public async notifyVolumeAlertGroup(userId: string, entries: readonly GroupedVolumeAlert[], q?: Queryable): Promise<readonly string[]> {
    if (entries.length === 0) return [];
    const def = this.notificationDefs.get("market.volume_surge");
    if (def === undefined) return [];
    const flags = await this.flags();
    const r = await this.recipientFacts(userId, def.feature, flags);
    if (r === null) return [];

    const eligibleByVenue = new Map<string, GroupedVolumeAlert>();
    for (const entry of entries) {
      if (!eligible({ event: "market.volume_surge", alertId: entry.alertId, alert: entry.alert }, r.facts).ok) continue;
      const rawLiquidity = entry.alert.payload["liquidity"];
      const liquidity = rawLiquidity !== null && typeof rawLiquidity === "object" && !Array.isArray(rawLiquidity) ? rawLiquidity as Rec : {};
      if (liquidity["tradeabilityStatus"] === "restricted" && Number(liquidity["revision"] ?? 1) > 1
          && !(await this.store.hasSentVolumeAlert(userId, entry.alertId, q))) continue;
      const previous = eligibleByVenue.get(entry.alert.venue);
      const severityRank = (severity: string): number => severity === "critical" ? 3 : severity === "high" ? 2 : 1;
      const score = severityRank(entry.alert.severity) * 1_000 + (Number(entry.alert.payload["multiple"]) || 0);
      const previousScore = previous === undefined ? -Infinity
        : severityRank(previous.alert.severity) * 1_000 + (Number(previous.alert.payload["multiple"]) || 0);
      if (previous === undefined || score > previousScore) eligibleByVenue.set(entry.alert.venue, entry);
    }
    const eligibleEntries = [...eligibleByVenue.values()].sort((a,b) => a.alert.venue.localeCompare(b.alert.venue));
    if (eligibleEntries.length === 0) return [];
    const liquidityUpdate = eligibleEntries.some(entry => {
      const raw = entry.alert.payload["liquidity"];
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
      return Number((raw as Rec)["revision"] ?? 1) > 1;
    });

    const first = eligibleEntries[0]!.alert;
    const windowMinutes = Number(first.payload["windowMinutes"]);
    const target = r.facts.preferences.alerts.volumeTargets.find(t => t.windowMinutes === windowMinutes);
    if (target === undefined || !target.enabled) return [];

    const normalizedSymbol = first.symbol.toUpperCase().replace(/[-_/.: ]/gu, "");
    const groupKey = volumeSurgeGroupKey(first);
    // Each material liquidity revision is a distinct delivery; stale queued revisions are rejected at send time.
    const revisionKey = eligibleEntries.map(entry => {
      const raw = entry.alert.payload["liquidity"];
      const liquidity = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw as Rec : {};
      const revision = Number(liquidity["revision"] ?? 0);
      return entry.alert.venue + ":" + (Number.isSafeInteger(revision) ? revision : 0);
    }).join(",");
    const dedupe = "volume-group|u:" + userId + "|" + groupKey + "|r:" + revisionKey;
    const critical = eligibleEntries.some(x => x.alert.severity === "critical");
    const priority = critical ? "critical" as const : def.priority;
    const notBeforeMs = critical ? this.now() : notBefore(def, r.facts.preferences, this.now());

    // B27: the fundamental-driver section is added only when the owner has turned its flag on.
    // Flag off (the default): no lookup is made and the alert text is exactly as before.
    const driver = flags.has(DRIVER_EXPLANATION_FLAG)
      ? await this.alertDriverLines(String(first.payload["eventId"] ?? ""), this.can(r.user, "fundamentals.surge_context.view", flags))
      : undefined;

    const run = async (client: Queryable): Promise<readonly string[]> => {
      const nowMs = this.now();
      const budget = await this.store.claimUserVolumeBudget(userId, r.facts.preferences.alerts.maxVolumeAlertsPerHour, nowMs, client);
      if (!budget.allowed) {
        if (budget.noticeNeeded) await this.store.enqueue({
          dedupeKey: "volume-cap|" + userId + "|" + budget.hourBucketMs, userId, chatId: r.facts.chatId!, event: "bot.reply",
          feature: null, priority: "reply",
          body: { reply: { text: "You reached your personal limit of " + r.facts.preferences.alerts.maxVolumeAlertsPerHour
            + " volume alerts for this UTC hour. Further alerts are being grouped into an hourly summary; the scanner continues running. Change this limit in Profile → Settings or with /volume limit <1–100>.", buttons: [] } },
          notBeforeMs: nowMs
        }, client);
        return [];
      }
      if (!liquidityUpdate) {
        const cooled = await this.store.claimUserVolumeCooldown({
          userId, venue: "all_exchanges", productType: first.productType, symbol: normalizedSymbol,
          windowMinutes, cooldownMinutes: target.cooldownMinutes, nowMs
        }, client);
        if (!cooled) {
          await this.store.releaseUserVolumeBudget(userId, budget.hourBucketMs, nowMs, client);
          return [];
        }
      }

      // Intraday threads span four hours; a new daily alert can refer to the previous 24 hours.
      // The interval only controls context lookup, never alert timing or suppression.
      const contextWindowMinutes = Math.min(1440, Math.max(240, windowMinutes));
      const contextWindowMs = contextWindowMinutes * 60_000;
      const recent = await this.store.recentVolumeSurgeMessages({
        userId, symbol: normalizedSymbol, productType: first.productType,
        sinceMs: nowMs - contextWindowMs, excludeDedupeKey: dedupe, limit: 5
      }, client);
      const currentEventIds = new Set(eligibleEntries.map(entry => String(entry.alert.payload["eventId"] ?? "")).filter(id => id !== ""));
      const previousSurges: PreviousVolumeSurgeSummary[] = [];
      for (const row of recent) {
        const rawAlerts = row.body["marketAlerts"];
        if (!Array.isArray(rawAlerts)) continue;
        // A newer liquidity revision for the same source event is a correction, not earlier market activity.
        const repeatsCurrentEvent = rawAlerts.some(raw => {
          if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
          const item = raw as Rec;
          const payload = item["payload"];
          return payload !== null && typeof payload === "object" && !Array.isArray(payload)
            && currentEventIds.has(String((payload as Rec)["eventId"] ?? ""));
        });
        if (repeatsCurrentEvent) continue;
        const marketEnvelope = row.body["marketAlert"];
        const envelopePayload = marketEnvelope !== null && typeof marketEnvelope === "object" && !Array.isArray(marketEnvelope)
          ? (marketEnvelope as Record<string, unknown>)["payload"] : null;
        const envelope = envelopePayload !== null && typeof envelopePayload === "object" && !Array.isArray(envelopePayload)
          ? envelopePayload as Record<string, unknown> : {};
        const firstRaw = rawAlerts[0];
        const firstItem = firstRaw !== null && typeof firstRaw === "object" && !Array.isArray(firstRaw)
          ? firstRaw as Record<string, unknown> : {};
        const firstPayload = firstItem["payload"] !== null && typeof firstItem["payload"] === "object" && !Array.isArray(firstItem["payload"])
          ? firstItem["payload"] as Record<string, unknown> : {};
        const previousWindowMinutes = Number(envelope["windowMinutes"] ?? firstPayload["windowMinutes"]);
        if (!Number.isInteger(previousWindowMinutes) || previousWindowMinutes <= 0) continue;

        const venues: { venue: string; multiple: number }[] = [];
        const detectedTimes: number[] = [];
        for (const raw of rawAlerts) {
          if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
          const item = raw as Record<string, unknown>;
          const rawPayload = item["payload"];
          if (rawPayload === null || typeof rawPayload !== "object" || Array.isArray(rawPayload)) continue;
          const payload = rawPayload as Record<string, unknown>;
          const venue = String(item["venue"] ?? "");
          const multiple = Number(payload["multiple"]);
          if (venue === "" || !Number.isFinite(multiple) || multiple <= 0) continue;
          venues.push({ venue, multiple });
          const detectedAt = Date.parse(String(payload["detectedAt"] ?? ""));
          if (Number.isFinite(detectedAt)) detectedTimes.push(detectedAt);
        }
        if (venues.length === 0) continue;
        const detectedAtMs = detectedTimes.length > 0 ? Math.max(...detectedTimes) : row.occurredAtMs;
        const ageMs = nowMs - detectedAtMs;
        if (ageMs < 0 || ageMs > contextWindowMs) continue;
        previousSurges.push({
          windowMinutes: previousWindowMinutes,
          ageMinutes: Math.floor(ageMs / 60_000),
          venues
        });
      }

      const reply = renderVolumeSurgeGroup(eligibleEntries, this.config.miniAppUrl, previousSurges, contextWindowMinutes, driver);
      const message = {
        dedupeKey: dedupe,
        userId, chatId: r.facts.chatId!, event: "market.volume_surge", feature: def.feature, priority,
        body: {
          reply, event: "market.volume_surge",
          instrument: { venue: "all_exchanges", productType: first.productType, symbol: normalizedSymbol },
          marketAlert: { alertId: "group:" + groupKey, audience: "public",
            severity: eligibleEntries.some(x => x.alert.severity === "critical") ? "critical"
              : eligibleEntries.some(x => x.alert.severity === "high") ? "high" : "alert",
            payload: { grouped: true, windowMinutes, windowStart: first.payload["windowStart"], windowEnd: first.payload["windowEnd"], venueCount: new Set(eligibleEntries.map(x => x.alert.venue)).size } },
          marketAlerts: eligibleEntries.map(entry => {
            const allowedPayloadKeys = ["eventId","windowMinutes","windowStart","windowEnd","multiple","turnover","baseline","baselineSamples",
              "baselineMode","baselineLookbackMinutes","baselineLookbackDays","priceOpen","priceClose","priceChangePct","detectedAt","liquidity"] as const;
            const payload = Object.fromEntries(allowedPayloadKeys
              .filter(key => entry.alert.payload[key] !== undefined)
              .map(key => [key, entry.alert.payload[key]]));
            return { alertId: entry.alertId, venue: entry.alert.venue,
              productType: entry.alert.productType, symbol: entry.alert.symbol, audience: entry.alert.audience,
              severity: entry.alert.severity, payload };
          })
        },
        notBeforeMs
      };
      const queued = await this.store.enqueue(message, client);
      if (!queued) {
        await this.store.releaseUserVolumeBudget(userId, budget.hourBucketMs, nowMs, client);
        return [];
      }
      return eligibleEntries.map(entry => entry.alertId);
    };
    return q === undefined ? this.store.tx(run) : run(q);
  }

  /** Re-check an alert at send time (AC-NOT-03): preferences, entitlement, consent and reachability may have changed since enqueue. */
  public async stillEligible(m: { readonly userId: string | null; readonly event: string; readonly feature: string | null; readonly body: Record<string, unknown> }): Promise<{ readonly ok: boolean; readonly reason: string | null }> {
    if (m.event === "bot.reply") return { ok: true, reason: null };
    if (m.userId === null || m.feature === null) return { ok: false, reason: "no_recipient" };
    const flags = await this.flags();
    if (!flags.has("product.enabled")) return { ok: false, reason: "service_disabled" };
    const r = await this.recipientFacts(m.userId, m.feature, flags);
    if (r === null) return { ok: false, reason: "user_missing" };
    const grouped = m.body["marketAlerts"];
    if (m.event === "market.volume_surge" && Array.isArray(grouped)) {
      let checked = 0;
      for (const raw of grouped) {
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "malformed_grouped_alert" };
        const item = raw as Rec;
        const rawPayload = item["payload"];
        const queuedPayload = rawPayload !== null && typeof rawPayload === "object" && !Array.isArray(rawPayload) ? rawPayload as Rec : {};
        const alertId = String(item["alertId"] ?? "");
        const queuedEventId = String(queuedPayload["eventId"] ?? "");
        let pseudo: ProductEvent;
        if (queuedEventId === "") {
          // Compatibility for non-scanner callers and legacy queued rows without a source event id.
          pseudo = {
            event: "market.volume_surge", alertId,
            alert: { venue: String(item["venue"] ?? ""), productType: String(item["productType"] ?? ""),
              symbol: String(item["symbol"] ?? ""), audience: item["audience"] === "public" ? "public" : "owner",
              severity: String(item["severity"] ?? "medium"), payload: queuedPayload }
          } as ProductEvent;
        } else {
          const currentAlert = await this.store.currentMarketAlert(alertId);
          if (currentAlert === null) return { ok: false, reason: "market_alert_missing" };
          const queuedLiquidityRaw = queuedPayload["liquidity"];
          const currentLiquidityRaw = currentAlert.payload["liquidity"];
          const queuedLiquidity = queuedLiquidityRaw !== null && typeof queuedLiquidityRaw === "object" && !Array.isArray(queuedLiquidityRaw)
            ? queuedLiquidityRaw as Rec : {};
          const currentLiquidity = currentLiquidityRaw !== null && typeof currentLiquidityRaw === "object" && !Array.isArray(currentLiquidityRaw)
            ? currentLiquidityRaw as Rec : {};
          const queuedRevision = Number(queuedLiquidity["revision"] ?? 0);
          const currentRevision = Number(currentLiquidity["revision"] ?? 0);
          if (queuedEventId !== String(currentAlert.payload["eventId"] ?? "")
              || !Number.isSafeInteger(queuedRevision) || queuedRevision !== currentRevision) {
            return { ok: false, reason: "market_alert_superseded" };
          }
          if (currentLiquidity["tradeabilityStatus"] === "restricted" && currentRevision > 1
              && !(await this.store.hasSentVolumeAlert(m.userId, alertId))) {
            return { ok: false, reason: "market_not_tradeable" };
          }
          pseudo = { event: "market.volume_surge", alertId, alert: currentAlert } as ProductEvent;
        }
        const result = eligible(pseudo, r.facts);
        if (!result.ok) return { ok: false, reason: result.reason };
        checked++;
      }
      return checked > 0 ? { ok: true, reason: null } : { ok: false, reason: "no_eligible_markets" };
    }
    const instrument = (m.body["instrument"] ?? null) as Rec | null;
    const market = (m.body["marketAlert"] ?? null) as Rec | null;
    const pseudo = (market !== null && instrument !== null
      ? { event: m.event, alertId: String(market["alertId"]), alert: { venue: String(instrument["venue"]), productType: String(instrument["productType"]), symbol: String(instrument["symbol"]),
          audience: market["audience"] === "public" ? "public" : "owner", severity: String(market["severity"]),
          payload: (market["payload"] ?? {}) as Rec } }
      : instrument === null
      ? { event: m.event, grantId: "", state: "", endsAt: null, tier: "pro" }
      : { event: m.event, signal: instrument, signalEventId: "" }) as unknown as ProductEvent;
    const e = eligible(pseudo, r.facts);
    return e.ok ? { ok: true, reason: null } : { ok: false, reason: e.reason };
  }

  /**
   * Fan market alerts queued by the database scanner out to eligible users. Owner-audience alerts (the source's
   * terms allow internal display only) go to owners and nobody else; public alerts go to every alert candidate,
   * filtered per user by entitlement, preferences, watchlist and assessed liquidity qualification. Alerts that waited too long (the service was
   * asleep or down) are closed without sending: "volume 5× in the last hour" is wrong an hour later.
   */
  public async fanOutMarketAlerts(batch = 50): Promise<{ readonly alerts: number; readonly queued: number; readonly expired: number; readonly suppressed: number }> {
    const flags = await this.flags();
    const enabled = flags.has("product.enabled");
    return this.store.tx(async q => {
      const nowMs = this.now();
      const claimed = await this.store.claimMarketAlerts(batch, q, nowMs - MARKET_ALERT_AGGREGATION_GRACE_MS);
      const owners = claimed.length > 0 ? await this.store.ownerUserIds(q) : [];
      const candidates = claimed.some(c => c.alert.audience === "public") ? await this.store.alertCandidates() : [];
      let queued = 0, expired = 0, suppressed = 0;

      const volumeGroups = new Map<string, { entries: { entry: GroupedVolumeAlert; createdAtMs: number }[] }>();
      for (const c of claimed) {
        if (c.kind !== "volume_surge") continue;
        const key = volumeSurgeGroupKey(c.alert);
        const group = volumeGroups.get(key) ?? { entries: [] };
        group.entries.push({ entry: { alertId: c.alertId, alert: c.alert }, createdAtMs: c.createdAtMs });
        volumeGroups.set(key, group);
      }

      // Non-volume market alerts retain their original owner/public delivery path.
      for (const c of claimed) {
        if (c.kind === "volume_surge") continue;
        const maxAge = MARKET_ALERT_MAX_AGE_MS.shadow_signal;
        if (!enabled) { suppressed++; await this.store.markMarketAlertFannedOut(c.alertId, 0, nowMs, q); continue; }
        if (nowMs - c.createdAtMs > maxAge) { expired++; await this.store.markMarketAlertFannedOut(c.alertId, 0, nowMs, q); continue; }
        const e: ProductEvent = { event: "signal.shadow_update", alertId: c.alertId, alert: c.alert };
        const audience = c.alert.audience === "owner" ? owners : [...new Set([...owners, ...candidates])];
        let n = 0;
        for (const userId of audience) if (await this.notifyUser(userId, e, q)) n++;
        queued += n;
        await this.store.markMarketAlertFannedOut(c.alertId, n, nowMs, q);
      }

      // Each group produces one user-facing notification. Venue rows are still recorded and marked independently.
      for (const group of volumeGroups.values()) {
        const fresh: GroupedVolumeAlert[] = [];
        for (const candidate of group.entries) {
          if (nowMs - candidate.createdAtMs > MARKET_ALERT_MAX_AGE_MS.volume_surge) {
            expired++;
            await this.store.markMarketAlertFannedOut(candidate.entry.alertId, 0, nowMs, q);
          } else fresh.push(candidate.entry);
        }
        if (fresh.length === 0) continue;
        if (!enabled) {
          suppressed += fresh.length;
          for (const entry of fresh) await this.store.markMarketAlertFannedOut(entry.alertId, 0, nowMs, q);
          continue;
        }
        const audience = [...new Set([...owners, ...candidates])];
        let recipients = 0;
        const sourceRecipients = new Map(fresh.map(entry => [entry.alertId, 0]));
        for (const userId of audience) {
          const deliveredAlertIds = await this.notifyVolumeAlertGroup(userId, fresh, q);
          if (deliveredAlertIds.length === 0) continue;
          recipients++;
          for (const alertId of deliveredAlertIds) {
            sourceRecipients.set(alertId, (sourceRecipients.get(alertId) ?? 0) + 1);
          }
        }
        queued += recipients;
        for (const entry of fresh) {
          await this.store.markMarketAlertFannedOut(entry.alertId, sourceRecipients.get(entry.alertId) ?? 0, nowMs, q);
        }
      }

      if (enabled) {
        const digests = await this.store.claimExpiredVolumeDigests(nowMs, q);
        for (const digest of digests) {
          const start = new Date(digest.hourBucketMs).toISOString().slice(0,16).replace("T"," ");
          const end = new Date(digest.hourBucketMs + 3_600_000).toISOString().slice(0,16).replace("T"," ");
          const queuedDigest = await this.store.enqueue({
            dedupeKey: "volume-digest|" + digest.userId + "|" + digest.hourBucketMs, userId: digest.userId, chatId: digest.chatId,
            event: "bot.reply", feature: null, priority: "reply",
            body: { reply: { text: "SPATIUM volume-alert summary (" + start + "–" + end + " UTC): "
              + digest.suppressedCount + " additional surge alerts were grouped after you reached your hourly limit. "
              + "Your scanner continued running; no scanner events were deleted. Review your Profile → Settings to adjust your alert windows or hourly cap.", buttons: [] } },
            notBeforeMs: nowMs
          }, q);
          if (queuedDigest) queued++;
        }
      }
      return { alerts: claimed.length, queued, expired, suppressed };
    });
  }

  /** Compare the current publication with alerted state and fan signal and report events out to eligible users. */
  public async fanOut(): Promise<{ readonly signalEvents: number; readonly reportEvents: number; readonly queued: number }> {
    const flags = await this.flags();
    if (!flags.has("product.enabled")) return { signalEvents: 0, reportEvents: 0, queued: 0 };
    const known = await this.store.signalStates();
    const signals = await this.data.allSignals(5000);
    const candidates = await this.store.alertCandidates();
    let signalEvents = 0, reportEvents = 0, queued = 0;
    for (const r of signals) {
      const id = String(r["publicId"]);
      const state = String(r["lifecycleState"]);
      const prev = known.get(id) ?? null;
      const ev = signalTransitionEvent(prev, state);
      if (ev !== null && (prev !== null || isActive(r))) {
        signalEvents++;
        const e: ProductEvent = { event: ev as Extract<ProductEvent, { signal: Rec }>["event"], signal: r, signalEventId: id + ":" + state };
        for (const userId of candidates) if (await this.notifyUser(userId, e)) queued++;
      }
      if (prev !== state) await this.store.setSignalState(id, state);
    }
    const alerted = await this.store.alertedReports();
    for (const s of await this.data.latestReports()) {
      const id = String(s["snapshotPublicId"]);
      if (alerted.has(id)) continue;
      reportEvents++;
      for (const userId of candidates) if (await this.notifyUser(userId, { event: "report.published", snapshot: s })) queued++;
      await this.store.markReportAlerted(id);
    }
    return { signalEvents, reportEvents, queued };
  }

  /** Periodic housekeeping: expire orders and trials, warn about ending access, prune processed updates. */
  public async sweep(): Promise<Record<string, number>> {
    const nowMs = this.now();
    const expiredOrders = await this.store.expireStaleOrders(nowMs);
    const expiredTrials = await this.store.expireTrials(nowMs);
    let warned = 0;
    for (const g of await this.store.grantsEndingBetween(nowMs, nowMs + 3 * 86_400_000)) {
      if (await this.notifyUser(g.userId, { event: "access.expiring", grantId: g.grantId, state: "expiring", endsAt: new Date(g.endsAtMs).toISOString(), tier: "pro" })) warned++;
    }
    let ended = 0;
    for (const g of await this.store.grantsEndingBetween(nowMs - 86_400_000, nowMs)) {
      if (await this.notifyUser(g.userId, { event: "access.ended", grantId: g.grantId, state: "expired", endsAt: new Date(g.endsAtMs).toISOString(), tier: "pro" })) ended++;
    }
    for (const userId of expiredTrials) await this.store.audit({ actorKind: "system", actorId: null, action: "trial.expired", entity: "user", entityId: userId, requestId: null }, undefined, nowMs);
    const prunedUpdates = await this.store.pruneUpdates(nowMs - RETENTION_DAYS.telegramUpdates * 86_400_000);
    const prunedSessions = await this.store.pruneSessions(nowMs - RETENTION_DAYS.sessions * 86_400_000);
    const prunedMessages = await this.store.pruneMessages(nowMs - RETENTION_DAYS.botMessages * 86_400_000);
    const prunedVolumeCooldowns = await this.store.pruneUserVolumeCooldowns(nowMs - 90 * 86_400_000);
    const prunedVolumeBudgets = await this.store.pruneUserVolumeBudgets(nowMs - 7 * 86_400_000);
    return { expiredOrders, expiredTrials: expiredTrials.length, warned, ended, prunedUpdates, prunedSessions, prunedMessages, prunedVolumeCooldowns, prunedVolumeBudgets };
  }

  // -------------------------------------------------------------------------
  // Bot: one update → effects. Replies go through the outbox; callback and
  // pre-checkout answers are immediate.
  // -------------------------------------------------------------------------
  private async reply(updateId: number, n: number, chatId: string, userId: string | null, r: BotReply): Promise<void> {
    await this.store.enqueue({ dedupeKey: "reply|update:" + updateId + "|" + n, userId, chatId, event: "bot.reply", feature: null, priority: "reply", body: { reply: r }, notBeforeMs: this.now() });
  }

  public async handleUpdate(raw: unknown): Promise<{ readonly outcome: string }> {
    const u: BotUpdate = parseUpdate(raw, this.config.botUsername);
    if (u.kind === "ignored") return { outcome: "ignored:" + u.reason };
    const nowMs = this.now();
    if (u.kind === "pre_checkout") {
      const r = await this.preCheckout(u.query);
      return { outcome: r.ok ? "pre_checkout_approved" : "pre_checkout_declined:" + String(r.reason) };
    }
    if (u.kind === "successful_payment") {
      const r = await this.successfulPayment(u.payment);
      return { outcome: r.granted ? "payment_granted" : "payment_not_granted:" + String(r.reason) };
    }
    if (u.kind === "refunded_payment") {
      const r = await this.refundRecorded(u.telegramPaymentChargeId, "telegram", null);
      return { outcome: r.ok ? "refund_recorded" : "refund_unmatched:" + String(r.reason) };
    }
    if (u.kind === "chat_member") {
      await this.store.setBotBlocked(u.from.telegramUserId, u.blocked, nowMs);
      return { outcome: u.blocked ? "bot_blocked" : "bot_unblocked" };
    }
    const flags = await this.flags();
    if (u.kind === "callback") {
      const userId = await this.store.userIdByTelegram(u.from.telegramUserId);
      const user = userId === null ? null : await this.store.loadUser(userId);
      if (!flags.has("product.enabled") || user === null || user.status !== "active" || u.data.action === "invalid") {
        await this.answers?.answerCallbackQuery(u.callbackId, null);
        return { outcome: "callback_refused" };
      }
      if (u.data.action === "consent") {
        await this.acceptConsent(user);
        await this.answers?.answerCallbackQuery(u.callbackId, "Thank you.");
        if (u.chatId !== null) await this.reply(u.updateId, 0, u.chatId, user.userId, renderWelcome(this.config.miniAppUrl, user.displayName));
        return { outcome: "consent_accepted" };
      }
      const prefs = await this.store.preferences(user.userId);
      if (u.data.action === "volume_open") {
        await this.answers?.answerCallbackQuery(u.callbackId, null);
        if (u.chatId !== null) await this.reply(u.updateId, 0, u.chatId, user.userId, renderVolumeSettings(prefs.alerts.volumeTargets, this.config.miniAppUrl, prefs.alerts.maxVolumeAlertsPerHour));
        return { outcome: "volume_settings_opened" };
      }
      if (u.data.action === "volume_window") {
        const selectedWindow = u.data.windowMinutes;
        const enabled = u.data.on;
        if (!prefs.alerts.volumeTargets.some(t => t.windowMinutes === selectedWindow)) {
          await this.answers?.answerCallbackQuery(u.callbackId, "That scanner interval is no longer available.");
          return { outcome: "volume_window_unavailable" };
        }
        const nextTargets = prefs.alerts.volumeTargets.map(t => t.windowMinutes === selectedWindow ? { ...t, enabled } : t);
        const nextPrefs: Preferences = { ...prefs, alerts: { ...prefs.alerts, volumeTargets: nextTargets } };
        await this.store.savePreferences(user.userId, nextPrefs, nowMs);
        await this.answers?.answerCallbackQuery(u.callbackId, "Volume target saved.");
        if (u.chatId !== null) await this.reply(u.updateId, 0, u.chatId, user.userId, renderVolumeSettings(nextTargets, this.config.miniAppUrl, prefs.alerts.maxVolumeAlertsPerHour));
        return { outcome: "volume_target_updated" };
      }
      const next: Preferences = u.data.action === "stop"
        ? { ...prefs, alerts: { ...prefs.alerts, signalLifecycle: false, reports: false, volumeSurges: false } }
        : { ...prefs, alerts: { ...prefs.alerts, [u.data.key]: u.data.on } };
      await this.store.savePreferences(user.userId, next, nowMs);
      await this.answers?.answerCallbackQuery(u.callbackId, "Saved.");
      if (u.chatId !== null) await this.reply(u.updateId, 0, u.chatId, user.userId, renderSettings(next.alerts));
      return { outcome: "preferences_updated" };
    }
    // Messages: the bot converses only in private chats.
    if (u.chatType !== "private") return { outcome: "ignored:non_private_chat" };
    // /myid answers in private chats only, with the caller's own id; it creates no account and reads nothing stored.
    if (u.kind === "command" && u.command === "myid") {
      await this.reply(u.updateId, 0, u.chatId, null, renderMyId(u.from.telegramUserId));
      return { outcome: "myid" };
    }
    if (!flags.has("product.enabled")) {
      await this.reply(u.updateId, 0, u.chatId, null, renderRefusal("service_disabled", null));
      return { outcome: "service_disabled" };
    }
    if (u.kind === "text") {
      await this.reply(u.updateId, 0, u.chatId, null, { text: "Send /help to see what SPATIUM can do.", buttons: [] });
      return { outcome: "text_hint" };
    }
    return this.handleCommand(u, flags);
  }

  private async handleCommand(u: Extract<BotUpdate, { kind: "command" }>, flags: ReadonlySet<string>): Promise<{ readonly outcome: string }> {
    const nowMs = this.now();
    const app = this.config.miniAppUrl;
    const send = (r: BotReply, userId: string | null = null): Promise<void> => this.reply(u.updateId, 0, u.chatId, userId, r);
    // Commands that need no account.
    // Payment wording appears only once payments are authorized and switched on (owner rule, 2026-12-08).
    const paymentsOn = flags.has("payments.enabled");
    if (u.command === "terms") { await send(renderTerms(this.config.termsUrl, paymentsOn)); return { outcome: "terms" }; }
    if (u.command === "support") { await send(renderSupport(this.config.supportContact)); return { outcome: "support" }; }
    if (u.command === "paysupport") { await send(paymentsOn ? renderPaySupport(this.config.paySupportContact) : renderNoPayments()); return { outcome: "paysupport" }; }
    if (u.command === "help") {
      const hidden = new Set([...(paymentsOn ? [] : ["paysupport"]), ...(flags.has("coupons.redemption.enabled") ? [] : ["redeem"]), "myid"]);
      await send(renderHelp(app, this.contract.botCommands.filter(c => !hidden.has(c.command))));
      return { outcome: "help" };
    }

    let userId = await this.store.userIdByTelegram(u.from.telegramUserId);
    if (u.command === "start") {
      const ensured = await this.store.ensureUser(tgUser(u.from), { registrationOpen: flags.has("registration.open"), nowMs });
      if ("refused" in ensured) { await send(renderRefusal("registration_closed", null)); return { outcome: "registration_closed" }; }
      userId = ensured.userId;
    }
    if (userId === null) { await send(renderRefusal("consent_required", null)); return { outcome: "no_account" }; }
    await this.store.setChat(u.from.telegramUserId, u.chatId, nowMs);
    const user = (await this.store.loadUser(userId))!;
    if (user.status !== "active") { await send(renderRefusal("user_suspended", null), userId); return { outcome: "suspended" }; }
    if (u.command === "stop") {
      const prefs = await this.store.preferences(userId);
      await this.store.savePreferences(userId, { ...prefs, alerts: { ...prefs.alerts, signalLifecycle: false, reports: false, volumeSurges: false } }, nowMs);
      await send(renderStop(), userId);
      return { outcome: "stopped" };
    }
    // Consent before any signal content (AC-BOT-03).
    if (user.consentVersion === null) { await send(renderConsentRequest(app), userId); return { outcome: "consent_requested" }; }
    try {
      switch (u.command) {
        case "start": await send(renderWelcome(app, user.displayName), userId); return { outcome: "welcome" };
        case "signals": {
          const page = await this.signals(user, { view: "history", limit: "10" });
          const active = this.can(user, "signals.active.delayed_view", flags) || this.can(user, "signals.active.view", flags) ? await this.signals(user, { view: "active", limit: "5" }) : { items: [] };
          const items = [...(active["items"] as ReturnType<typeof signalSummary>[]), ...(page["items"] as ReturnType<typeof signalSummary>[])].slice(0, 10);
          await send(renderSignals(items, app, page["realTime"] !== true), userId);
          return { outcome: "signals" };
        }
        case "market": await send(renderMarket(await this.market(user) as Parameters<typeof renderMarket>[0], app), userId); return { outcome: "market" };
        case "surges": await send(renderSurgeFeed(await this.surges(user) as Parameters<typeof renderSurgeFeed>[0], app), userId); return { outcome: "surges" };
        case "report": {
          const kind = REPORT_KIND_ALIASES[u.args.toLowerCase() || "daily"];
          if (kind === undefined) { await send({ text: "Usage: /report daily|week|month|quarter|year", buttons: [] }, userId); return { outcome: "report_usage" }; }
          const page = await this.reports(user, { kind, limit: "1" });
          await send(renderReport((page["items"] as Record<string, unknown>[])[0] ?? null, kind, app), userId);
          return { outcome: "report" };
        }
        case "watchlist": {
          const items = (await this.watchlists(user))["items"] as { watchlistId: string; name: string; instruments: WatchlistUpsert["instruments"] }[];
          if (u.args === "") {
            await send(renderWatchlists(items, app), userId);
            return { outcome: "watchlist" };
          }
          const [action, ...parts] = u.args.split(/\s+/u);
          if (action === "create") {
            const name = parts.join(" ").trim();
            if (name === "") { await send({ text: "Usage: /watchlist create <name>", buttons: [] }, userId); return { outcome: "watchlist_usage" }; }
            await this.createWatchlist(user, parseWatchlistUpsert({ name, instruments: [] }));
          } else if (action === "add" || action === "remove") {
            const args = parts.join(" ").split("|").map(v => v.trim());
            if (args.length !== 4) {
              await send({ text: "Usage: /watchlist " + action + " <list name>|<binance or bybit>|<spot or linear_perpetual>|<symbol>\\nExample: /watchlist add Majors|binance|spot|BTCUSDT", buttons: [] }, userId);
              return { outcome: "watchlist_usage" };
            }
            const [name, venue, productType, symbol] = args;
            const list = items.find(w => w.name.toLowerCase() === name!.toLowerCase());
            if (list === undefined) throw new ServiceError("not_found", 404, "watchlist_not_found");
            if (action === "add") {
              const catalogue = this.data.marketCatalogue === undefined ? [] : await this.data.marketCatalogue();
              const found = catalogue.some(i => i.venue === venue && i.productType === productType && i.symbol === symbol);
              if (!found) throw new ServiceError("invalid_request", 400, "instrument_not_in_scanner_catalogue");
            }
            const ref = { venue, productType, symbol };
            const instruments = action === "add"
              ? [...list.instruments.filter(i => !(i.venue === venue && i.productType === productType && i.symbol === symbol)), ref]
              : list.instruments.filter(i => !(i.venue === venue && i.productType === productType && i.symbol === symbol));
            await this.updateWatchlist(user, list.watchlistId, parseWatchlistUpsert({ name: list.name, instruments }));
          } else if (action === "rename") {
            const args = parts.join(" ").split("|").map(v => v.trim());
            if (args.length !== 2) { await send({ text: "Usage: /watchlist rename <current name>|<new name>", buttons: [] }, userId); return { outcome: "watchlist_usage" }; }
            const list = items.find(w => w.name.toLowerCase() === args[0]!.toLowerCase());
            if (list === undefined) throw new ServiceError("not_found", 404, "watchlist_not_found");
            await this.updateWatchlist(user, list.watchlistId, parseWatchlistUpsert({ name: args[1], instruments: list.instruments }));
          } else if (action === "delete") {
            const name = parts.join(" ").trim();
            const list = items.find(w => w.name.toLowerCase() === name.toLowerCase());
            if (list === undefined) throw new ServiceError("not_found", 404, "watchlist_not_found");
            await this.deleteWatchlist(user, list.watchlistId);
          } else {
            await send({ text: "Commands: /watchlist create <name>; /watchlist add <name>|<venue>|<productType>|<symbol>; /watchlist remove <name>|<venue>|<productType>|<symbol>; /watchlist rename <old name>|<new name>; /watchlist delete <name>.", buttons: [] }, userId);
            return { outcome: "watchlist_usage" };
          }
          const updated = (await this.watchlists(user))["items"] as { name: string; instruments: unknown[] }[];
          await send(renderWatchlists(updated, app), userId);
          return { outcome: "watchlist_updated" };
        }
        case "settings": await send(renderSettings((await this.preferences(user)).alerts), userId); return { outcome: "settings" };
        case "volume": {
          const prefs = await this.preferences(user);
          if (u.args === "") {
            await send(renderVolumeSettings(prefs.alerts.volumeTargets, app, prefs.alerts.maxVolumeAlertsPerHour), userId);
            return { outcome: "volume_settings" };
          }
          const limitMatch = /^limit\s+(\d{1,3})$/u.exec(u.args);
          if (limitMatch !== null) {
            const maxVolumeAlertsPerHour = Number(limitMatch[1]);
            if (maxVolumeAlertsPerHour < 1 || maxVolumeAlertsPerHour > 100) {
              await send({ text: "Hourly cap must be between 1 and 100. Use /volume to see current settings.", buttons: [] }, userId);
              return { outcome: "volume_limit_invalid" };
            }
            const updated = { ...prefs, alerts: { ...prefs.alerts, maxVolumeAlertsPerHour } };
            await this.store.savePreferences(user.userId, updated, nowMs);
            await send(renderVolumeSettings(updated.alerts.volumeTargets, app, maxVolumeAlertsPerHour), userId);
            return { outcome: "volume_limit_saved" };
          }
          const scopeMatch = /^scope\s+(\d{1,4})\s+(all|watchlists)$/u.exec(u.args);
          if (scopeMatch !== null) {
            const windowMinutes = Number(scopeMatch[1]);
            const scope = scopeMatch[2] as "all" | "watchlists";
            if (windowMinutes < 30 || windowMinutes > 1440 || windowMinutes % 5 !== 0 || !prefs.alerts.volumeTargets.some(t => t.windowMinutes === windowMinutes)) {
              await send({ text: "That interval is not currently enabled by the scanner. Use /volume to see available intervals.", buttons: [] }, userId);
              return { outcome: "volume_scope_unsupported" };
            }
            const targets = prefs.alerts.volumeTargets.map(t => t.windowMinutes === windowMinutes ? { ...t, scope } : t);
            await this.store.savePreferences(user.userId, { ...prefs, alerts: { ...prefs.alerts, volumeTargets: targets } }, nowMs);
            await send(renderVolumeSettings(targets, app, prefs.alerts.maxVolumeAlertsPerHour), userId);
            return { outcome: "volume_scope_saved" };
          }
          const m = /^(\d{1,4})\s+(1(?:\.\d+)?|[2-9](?:\.\d+)?|1[0-9](?:\.\d+)?|20(?:\.0+)?)\s+(0|[1-9]\d{0,3})\s+(0|[1-9]\d{0,11}(?:\.\d+)?)(?:\s+(\d{1,3}))?$/u.exec(u.args);
          if (m === null) {
            await send({ text: "Usage: /volume <window> <minimum-multiple> <cooldown-minutes> <minimum-turnover-USDT> [min-baseline-samples]\\nExample: /volume 60 3 60 25000 3\\nUse /volume scope <window> all|watchlists. Intervals must be at least 30 minutes, match an enabled scanner profile and be five-minute aligned.", buttons: [] }, userId);
            return { outcome: "volume_usage" };
          }
          const windowMinutes = Number(m[1]), minMultiple = Number(m[2]), cooldownMinutes = Number(m[3]), minTurnoverUsdt = Number(m[4]);
          const currentTarget = prefs.alerts.volumeTargets.find(t => t.windowMinutes === windowMinutes);
          if (windowMinutes < 30 || windowMinutes > 1440 || windowMinutes % 5 !== 0 || currentTarget === undefined) {
            await send({ text: "That interval is not currently enabled by the scanner. Use /volume to see available intervals.", buttons: [] }, userId);
            return { outcome: "volume_window_unsupported" };
          }
          const minBaselineSamples = m[5] === undefined ? currentTarget.minBaselineSamples : Number(m[5]);
          if (minMultiple < 1.5 || minMultiple > 20 || cooldownMinutes > 1440 || minTurnoverUsdt > 1_000_000_000_000 || minBaselineSamples < 1 || minBaselineSamples > 1000) {
            await send({ text: "One or more values are outside the allowed range. Use /volume for current settings and valid ranges.", buttons: [] }, userId);
            return { outcome: "volume_invalid_values" };
          }
          const targets = prefs.alerts.volumeTargets.map(t => t.windowMinutes === windowMinutes ? { ...t, enabled: true, minMultiple, cooldownMinutes, minTurnoverUsdt, minBaselineSamples } : t);
          await this.store.savePreferences(user.userId, { ...prefs, alerts: { ...prefs.alerts, volumeTargets: targets } }, nowMs);
          await send(renderVolumeSettings(targets, app, prefs.alerts.maxVolumeAlertsPerHour), userId);
          return { outcome: "volume_target_saved" };
        }
        case "plan": {
          const acc = await this.access(user);
          const plans = (await this.plans(user))["plans"] as { label: string; priceStars: number; available: boolean }[];
          const offer = acc["offer"] as { available: boolean; priceStars?: number } | null;
          const purchasable = [...(offer?.available === true ? [{ label: "Introductory first 30 days", priceStars: offer.priceStars! }] : []), ...plans.filter(p => p.available).map(p => ({ label: p.label, priceStars: p.priceStars }))];
          await send(renderPlan({ tier: String(acc["tier"]), until: acc["proUntil"] as string | null, trialState: String((acc["trial"] as { state: string }).state), purchasable,
            paymentsEnabled: acc["paymentsEnabled"] === true && acc["commercialEnabled"] === true, recurringNote: (acc["recurringSubscriptions"] as { note: string | null }).note, couponsEnabled: acc["couponsEnabled"] === true }, app), userId);
          return { outcome: "plan" };
        }
        case "redeem": {
          if (u.args === "") { await send(renderRedeem({ ok: false, reason: "usage" }, app), userId); return { outcome: "redeem_usage" }; }
          const r = await this.redeemCoupon(user, u.args, false);
          await send(renderRedeem(r, app), userId);
          return { outcome: r.ok ? "coupon_redeemed" : "coupon_refused:" + r.reason };
        }
        default: await send(renderRefusal("unknown_command", null), userId); return { outcome: "unknown_command" };
      }
    } catch (e) {
      if (e instanceof ServiceError) {
        const reason = e.detail !== null && (e.detail.startsWith("flag_disabled:") || e.detail === "tier_required" || e.detail.startsWith("data_gate:")) ? e.detail : e.code;
        await send(renderRefusal(reason, app), userId);
        return { outcome: "refused:" + reason };
      }
      throw e;
    }
  }
}

function tgUser(f: TgFrom): { telegramUserId: string; firstName: string; lastName: null; username: string | null; languageCode: string | null; isPremium: false } {
  return { telegramUserId: f.telegramUserId, firstName: f.firstName.length > 0 ? f.firstName : "Telegram user", lastName: null, username: f.username, languageCode: f.languageCode, isPremium: false };
}

/** Request ids for logs and error bodies. */
/** The introductory first month is once per user and only before any paid purchase (same rule as firstMonthOffer). */
function offerUsed(h: CommercialHistory): boolean {
  return h.firstMonthlyPurchased || h.paidSubscriptions > 0;
}

export function newRequestId(): string {
  return "req_" + randomBytes(8).toString("hex");
}

/**
 * Assemble the surge-explanation API response (Build 18). Only displayable events (those the view
 * returned) can explain a surge; hidden events are counted, never used. The raw 048 concurrency summary
 * is replaced by the derived move classification. Causality/direction are restated last so nothing
 * upstream can override them.
 */
export function surgeExplanationResponse(r: Provisioned<Record<string, unknown> | null>, base: Record<string, unknown>): Record<string, unknown> {
  const notInvestigated = explainSurge({ investigated: false, events: [], move: classifyMove(null, null) });
  if (!r.provisioned) return { provisioned: false, investigated: false, events: [], hiddenEventCount: 0, explanation: notInvestigated, ...base };
  if (r.value === null) return { provisioned: true, investigated: false, events: [], hiddenEventCount: 0, explanation: notInvestigated, ...base };
  const v = r.value;
  const rawPct = v["priceChangePct"];
  const pct = rawPct === null || rawPct === undefined ? null : Number(rawPct);
  const events = Array.isArray(v["events"]) ? (v["events"] as AttributedEvent[]) : [];
  const explanation = explainSurge({ investigated: true, events,
    move: classifyMove(parseConcurrency(v["marketConcurrency"]), pct !== null && Number.isFinite(pct) ? pct : null) });
  const { marketConcurrency: _raw, ...rest } = v;
  return { provisioned: true, investigated: true, ...rest, explanation, ...base };
}
