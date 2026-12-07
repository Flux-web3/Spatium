/**
 * Browser entry point: sign in with the raw Telegram initData, then drive the
 * hash router through the screen runtime. Nothing is persisted on the device.
 */
import { ApiClient, type FetchLike, type Result } from "./api.js";
import { failureMessage, runScreen, stateView, type Ctx, type Me, type ScreenState } from "./app.js";
import { parseRoute, routeForStartParam, routePath, type Route, type ScreenId } from "./router.js";
import { SCREENS } from "./screens.js";
import { fatal, shell } from "./shell.js";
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
  private busy = false;
  private seq = 0;
  private fatalView: VNode | null = null;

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
      const p = await this.api.get<{ display?: { timezone?: unknown } }>("/preferences");
      if (p.ok && typeof p.data.display?.timezone === "string") this.local("settings")["tz"] = p.data.display.timezone;
    }
    this.win.addEventListener("hashchange", () => void this.onRoute());
    this.win.addEventListener("online", () => void this.onRoute());
    this.win.addEventListener("offline", () => { this.state = { status: "offline" }; this.render(); });
    await this.onRoute();
  }

  private applyScheme(): void {
    this.win.document.documentElement.dataset["scheme"] = this.tg.colorScheme;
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
  }

  private render(): void {
    if (this.fatalView !== null) { mount(this.root, h("div", { class: "app" }, h("main", { class: "content" }, this.fatalView))); return; }
    if (this.me === null) { mount(this.root, h("div", { class: "app" }, h("main", { class: "content" }, h("section", { class: "screen", "data-screen": "boot", "data-state": "loading", "aria-busy": "true" }, h("p", { class: "muted", role: "status" }, "Signing in…"))))); return; }
    const def = SCREENS[this.route.screen];
    mount(this.root, shell(this.route, stateView(def, this.state, this.ctx(), this.route), this.toast, this.route.screen !== "onboarding"));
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
