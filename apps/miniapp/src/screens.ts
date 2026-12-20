/** Registry of the 15 contract screens (config/spatium-product-contract.v1.json → screens). */
import type { ScreenDef } from "./app.js";
import type { IconName } from "./icons.js";
import type { ScreenId } from "./router.js";
import { profileAccess, settings, watchlists } from "./screens-account.js";
import { home, market, methodology, onboarding, performance, reports, signalDetail, signals } from "./screens-core.js";
import { fundamentals } from "./screens-fundamentals.js";
import { assetDetail, surgeDetail, surges } from "./screens-surges.js";

export const SCREENS: Readonly<Record<ScreenId, ScreenDef<never>>> = {
  onboarding, home, market, signals, signal_detail: signalDetail, performance, reports, watchlists, settings, profile_access: profileAccess, methodology, fundamentals, surges, surge_detail: surgeDetail, asset_detail: assetDetail
} as unknown as Readonly<Record<ScreenId, ScreenDef<never>>>;

export const NAV: readonly { readonly path: string; readonly label: string; readonly icon: IconName; readonly screens: readonly ScreenId[] }[] = [
  { path: "/", label: "Home", icon: "home", screens: ["home", "market", "surges", "surge_detail", "asset_detail", "watchlists", "settings", "methodology", "fundamentals"] },
  { path: "/signals", label: "Signals", icon: "signals", screens: ["signals", "signal_detail"] },
  { path: "/performance", label: "Performance", icon: "performance", screens: ["performance"] },
  { path: "/reports", label: "Reports", icon: "reports", screens: ["reports"] },
  { path: "/account", label: "Account", icon: "account", screens: ["profile_access"] }
];
