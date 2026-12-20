/**
 * Browser entry point: sign in with the raw Telegram initData, then drive the
 * hash router through the screen runtime. Nothing is persisted on the device.
 */
import { ApiClient, type FetchLike, type Result } from "./api.js";
import { failureMessage, isThemePref, runScreen, stateView, type Ctx, type Me, type ScreenState, type ThemePref } from "./app.js";
import { parseRoute, routeForStartParam, routePath, type Route, type ScreenId } from "./router.js";
import { SCREENS } from "./screens.js";
import { fatal, shell, splash } from "./shell.js";
import { bridgeFrom, startParamOf, type TelegramBridge } from "./telegram.js";
import { h, mount, type VNode } from "./vdom.js";

/** Screens that do not need consent (everything else redirects to /welcome first). */
const NO_CONSENT: ReadonlySet<ScreenId> = new Set(["onboarding", "profile_access", "methodology"]);

export class MiniApp {
  private me: Me | null = null;
  private route: Route = parseRoute("#/");
  private state: ScreenState<never> = { status: "loading" };
  private readonly locals = new Map<ScreenId, Record<string, string>>();
  private toast: string | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private marketRefreshTimer: ReturnType<typeof setInterval> | null = null;
  private marketRefreshInFlight = false;
  private busy = false;
  private seq = 0;
  private fatalView: VNode | null = null;
  /** Route and state last drawn: the entry animation plays only when these change, not on every re-render. */
  private drawn = "";
  /** Appearance preference (server-stored in display.theme; never persisted on the device). */
  private theme: ThemePref = "system";
  private readonly bootStarted = Date.now();

  public constructor(private readonly root: HTMLElement, private readonly win: Window, private readonly tg: TelegramBridge, private readonly api: ApiClient) {}

  public async boot(): Promise<void> {
    this.tg.ready();
    this.tg.expand();
    this.applyScheme();
    this.tg.onThemeChanged(() => this.applyScheme());
    if (!this.tg.inTelegram) { this.fatalView = fatal("outside_telegram", null); this.render(); return; }
    // Route: an explicit hash route wins; otherwise a startapp parameter; then home.
    let path = routePath(this.win.location.hash);
    if (path === "/") path = routeForStartParam(startParamOf(this.tg.initData())) ?? "/";
    // Drop Telegram's launch parameters from the visible URL (they stay in the SDK).
    this.win.history.replaceState(null, "", "#" + path);
    this.render();
    const s = await this.api.createSession(this.tg.initData());
    if (!s.ok) { this.fatalView = fatal("session", s.failure); this.render(); return; }
    this.me = s.data.user as unknown as Me;
    // Display time zone from saved preferences (best effort; screens default to UTC).
    if (this.me.consented) {
      const p = await this.api.get<{ display?: { timezone?: unknown; theme?: unknown } }>("/preferences");
      if (p.ok && typeof p.data.display?.timezone === "string") this.local("settings")["tz"] = p.data.display.timezone;
      if (p.ok && isThemePref(p.data.display?.theme)) { this.theme = p.data.display.theme; this.applyScheme(); }
    }
    // Keep the splash on screen long enough for its intro to read as intentional rather than a flicker.
    const wait = 900 - (Date.now() - this.bootStarted);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    this.win.addEventListener("hashchange", () => void this.onRoute());
    this.win.addEventListener("online", () => void this.onRoute());
    this.win.addEventListener("offline", () => { this.state = { status: "offline" }; this.render(); });
    await this.onRoute();
  }

  /** Brand palette follows Telegram's light/dark scheme unless the user forced one; Telegram's chrome is painted to match. */
  private applyScheme(): void {
    const doc = this.win.document.documentElement;
    doc.dataset["scheme"] = this.theme === "system" ? this.tg.colorScheme : this.theme;
    const bg = this.win.getComputedStyle(doc).getPropertyValue("--bg").trim();
    if (/^#[0-9a-fA-F]{6}$/u.test(bg)) this.tg.setChrome?.(bg);
  }

  private local(id: ScreenId): Record<string, string> {
    let l = this.locals.get(id);
    if (l === undefined) { l = {}; this.locals.set(id, l); }
    return l;
  }

  private ctx(): Ctx {
    const id = this.route.screen;
    const self = this;
    const local = { ...this.local(id), ...(this.locals.get("settings")?.["tz"] !== undefined ? { tz: this.locals.get("settings")!["tz"]! } : {}) };
    return {
      api: this.api, tg: this.tg, me: this.me, local, busy: this.busy,
      setLocal(patch, reload = false) {
        const l = self.local(id);
        for (const [k, v] of Object.entries(patch)) { if (v === null) delete l[k]; else l[k] = v; }
        if (reload) void self.onRoute(); else self.render();
      },
      navigate: path => self.navigate(path),
      reload: () => void self.onRoute(),
      setMe: me => { self.me = me; },
      theme: this.theme,
      setTheme: pref => { if (pref === self.theme) return; self.theme = pref; self.applyScheme(); self.render(); },
      act<T>(done: string, fn: () => Promise<Result<T>>, after?: (data: T) => void) {
        if (self.busy) return;
        self.busy = true;
        self.render();
        void fn().then(r => {
          self.busy = false;
          if (r.ok) {
            if (done !== "") self.flash(done);
            if (after !== undefined) after(r.data); else self.render();
          } else {
            const m = failureMessage(r.failure);
            self.flash(m.title + ". " + m.body);
            self.tg.haptic("error");
          }
        });
      }
    };
  }

  private navigate(path: string): void {
    if (routePath(this.win.location.hash) === path) void this.onRoute();
    else this.win.location.hash = "#" + path;
  }

  private flash(msg: string): void {
    this.toast = msg;
    if (this.toastTimer !== null) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => { this.toast = null; this.render(); }, 4000);
    this.render();
  }

  private async onRoute(): Promise<void> {
    if (this.marketRefreshTimer !== null) { clearInterval(this.marketRefreshTimer); this.marketRefreshTimer = null; }
    const next = parseRoute(this.win.location.hash);
    if (this.me !== null && !this.me.consented && !NO_CONSENT.has(next.screen)) { this.navigate("/welcome"); return; }
    this.route = next;
    this.tg.setBackButton(next.path !== "/", next.path === "/" ? null : () => { if (this.win.history.length > 1) this.win.history.back(); else this.navigate("/"); });
    const seq = ++this.seq;
    this.state = { status: "loading" };
    this.render();
    const st = await runScreen(SCREENS[next.screen], this.ctx(), next, () => this.win.navigator.onLine !== false);
    if (seq !== this.seq) return; // a newer navigation superseded this load
    this.state = st;
    this.render();
    if (st.status !== "loading") this.win.document.getElementById("screen-title")?.focus({ preventScroll: true });
    if (next.screen === "market") {
      this.marketRefreshTimer = setInterval(() => void this.refreshMarket(), 15_000);
    }
  }

  /** Refresh market tickers in place without showing a full-screen loading state or stealing focus. */
  private async refreshMarket(): Promise<void> {
    if (this.route.screen !== "market" || this.marketRefreshInFlight || this.win.document.visibilityState !== "visible" || this.win.navigator.onLine === false) return;
    this.marketRefreshInFlight = true;
    try {
      const seq = this.seq;
      const route = this.route;
      const state = await runScreen(SCREENS.market, this.ctx(), route, () => this.win.navigator.onLine !== false);
      if (seq !== this.seq || this.route.screen !== "market") return;
      this.state = state;
      this.render();
    } finally {
      this.marketRefreshInFlight = false;
    }
  }

  private render(): void {
    if (this.fatalView !== null) { mount(this.root, h("div", { class: "app bare" }, h("main", { class: "content" }, this.fatalView))); return; }
    if (this.me === null) { mount(this.root, h("div", { class: "app bare" }, h("main", { class: "content" }, splash()))); return; }
    const def = SCREENS[this.route.screen];
    const key = this.route.path + "|" + this.state.status;
    const enter = key !== this.drawn;
    this.drawn = key;
    mount(this.root, shell(this.route, stateView(def, this.state, this.ctx(), this.route), this.toast, this.route.screen !== "onboarding", this.me.tier, enter));
  }
}

const w = globalThis as unknown as Window & { Telegram?: { WebApp?: unknown } };
if (typeof w.document !== "undefined") {
  const root = w.document.getElementById("app");
  if (root !== null) {
    const fetchImpl: FetchLike = (url, init) => w.fetch(url, { ...init, credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer" });
    void new MiniApp(root, w, bridgeFrom(w), new ApiClient(fetchImpl)).boot();
  }
}
