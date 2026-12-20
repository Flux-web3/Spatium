/**
 * Narrow bridge over telegram-web-app.js (https://core.telegram.org/bots/webapps).
 *
 * Authentication uses only the raw `initData` string, which the server
 * validates (HMAC-SHA256 with the "WebAppData" key, freshness window). The
 * SDK's parsed, unverified object is never read: no identity, role or
 * entitlement decision is made on the client. The start parameter used for
 * deep-link routing is read from the same raw string; it only selects a
 * screen, and every screen re-checks access through the API.
 */
export type InvoiceStatus = "paid" | "cancelled" | "failed" | "pending";

export interface TelegramBridge {
  readonly inTelegram: boolean;
  readonly platform: string;
  readonly version: string;
  readonly colorScheme: "light" | "dark";
  initData(): string;
  ready(): void;
  expand(): void;
  setBackButton(visible: boolean, onClick: (() => void) | null): void;
  openInvoice(url: string): Promise<InvoiceStatus>;
  onThemeChanged(fn: () => void): void;
  haptic(kind: "success" | "error" | "warning"): void;
  /** Paint Telegram's header, background and bottom bar in the app's background colour (Bot API 6.1+ / 7.10+). */
  setChrome?(hex: string): void;
}

/** The subset of window.Telegram.WebApp used here (structural; the SDK object has many more members). */
interface WebAppLike {
  initData?: unknown;
  platform?: unknown;
  version?: unknown;
  colorScheme?: unknown;
  ready?: () => void;
  expand?: () => void;
  isVersionAtLeast?: (v: string) => boolean;
  openInvoice?: (url: string, cb: (status: string) => void) => void;
  onEvent?: (name: string, fn: () => void) => void;
  BackButton?: { show(): void; hide(): void; onClick(fn: () => void): void; offClick(fn: () => void): void };
  HapticFeedback?: { notificationOccurred(kind: string): void };
  setHeaderColor?: (color: string) => void;
  setBackgroundColor?: (color: string) => void;
  setBottomBarColor?: (color: string) => void;
}

export function bridgeFrom(win: { Telegram?: { WebApp?: unknown } } | undefined): TelegramBridge {
  const wa = (win?.Telegram?.WebApp ?? null) as WebAppLike | null;
  const raw = wa !== null && typeof wa.initData === "string" ? wa.initData : "";
  let backHandler: (() => void) | null = null;
  return {
    inTelegram: raw.length > 0,
    platform: typeof wa?.platform === "string" ? wa.platform : "unknown",
    version: typeof wa?.version === "string" ? wa.version : "0",
    // A getter: Telegram updates colorScheme in place before firing themeChanged.
    get colorScheme(): "light" | "dark" { return wa?.colorScheme === "dark" ? "dark" : "light"; },
    initData: () => (wa !== null && typeof wa.initData === "string" ? wa.initData : ""),
    ready: () => wa?.ready?.(),
    expand: () => wa?.expand?.(),
    setBackButton(visible, onClick) {
      const bb = wa?.BackButton;
      if (bb === undefined) return;
      if (backHandler !== null) bb.offClick(backHandler);
      backHandler = onClick;
      if (onClick !== null) bb.onClick(onClick);
      if (visible) bb.show(); else bb.hide();
    },
    openInvoice(url) {
      return new Promise(resolve => {
        if (wa?.openInvoice === undefined) { resolve("failed"); return; }
        wa.openInvoice(url, status => resolve(status === "paid" || status === "cancelled" || status === "pending" ? status : "failed"));
      });
    },
    onThemeChanged: fn => wa?.onEvent?.("themeChanged", fn),
    haptic: kind => wa?.HapticFeedback?.notificationOccurred(kind),
    setChrome(hex) {
      if (wa === null || !/^#[0-9a-fA-F]{6}$/u.test(hex)) return;
      const at = (v: string): boolean => wa.isVersionAtLeast?.(v) === true;
      try {
        if (at("6.1")) { wa.setHeaderColor?.(hex); wa.setBackgroundColor?.(hex); }
        if (at("7.10")) wa.setBottomBarColor?.(hex);
      } catch { /* cosmetic only */ }
    }
  };
}

/** start_param from the raw initData query string (routing hint only). */
export function startParamOf(rawInitData: string): string | null {
  if (rawInitData === "") return null;
  try {
    const v = new URLSearchParams(rawInitData).get("start_param");
    return v !== null && /^[A-Za-z0-9_-]{1,64}$/u.test(v) ? v : null;
  } catch {
    return null;
  }
}
