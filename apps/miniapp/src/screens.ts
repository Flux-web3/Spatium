/** Registry of the 12 contract screens (config/spatium-product-contract.v1.json → screens). */
import type { ScreenDef } from "./app.js";
import type { ScreenId } from "./router.js";
import { admin } from "./screens-admin.js";
import { profileAccess, settings, watchlists } from "./screens-account.js";
import { home, market, methodology, onboarding, performance, reports, signalDetail, signals } from "./screens-core.js";

export const SCREENS: Readonly<Record<ScreenId, ScreenDef<never>>> = {
  onboarding, home, market, signals, signal_detail: signalDetail, performance, reports, watchlists, settings, profile_access: profileAccess, methodology, admin
} as unknown as Readonly<Record<ScreenId, ScreenDef<never>>>;

export const NAV: readonly { readonly path: string; readonly label: string; readonly screens: readonly ScreenId[] }[] = [
  { path: "/", label: "Home", screens: ["home", "market", "watchlists", "settings", "methodology", "admin"] },
  { path: "/signals", label: "Signals", screens: ["signals", "signal_detail"] },
  { path: "/performance", label: "Performance", screens: ["performance"] },
  { path: "/reports", label: "Reports", screens: ["reports"] },
  { path: "/account", label: "Account", screens: ["profile_access"] }
];
