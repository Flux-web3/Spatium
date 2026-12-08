/**
 * Admin (/admin, /admin/users/:userId). Shown only to support/admin/owner
 * roles, but the client check is presentational: every call is authorised by
 * the server, and mutations additionally need a fresh Telegram sign-in
 * (step-up) and a written reason, all audited server-side.
 */
import { ApiError, must } from "./api.js";
import { canMutateAdmin, emptyNote, isStaff, type Ctx, type ScreenDef } from "./app.js";
import { arr, dateOnly, dateTime, num, str } from "./format.js";
import { href } from "./router.js";
import { h, type VNode } from "./vdom.js";

type R = Readonly<Record<string, unknown>>;
type AdminData =
  | { readonly view: "user"; readonly user: R }
  | { readonly view: "users"; readonly page: R }
  | { readonly view: "audit"; readonly page: R }
  | { readonly view: "delivery"; readonly status: R };

export const admin: ScreenDef<AdminData> = {
  id: "admin",
  title: "Admin",
  async load(ctx, route) {
    if (!isStaff(ctx.me)) throw new ApiError({ kind: "forbidden", code: "forbidden_role", detail: null });
    const userId = route.params["userId"];
    if (userId !== undefined) return { view: "user", user: must(await ctx.api.get<R>("/admin/users/" + userId)) };
    const tab = ctx.local["tab"] ?? "users";
    if (tab === "audit") return { view: "audit", page: must(await ctx.api.get<R>("/admin/audit", { cursor: ctx.local["cursor"], limit: "30" })) };
    if (tab === "delivery") return { view: "delivery", status: must(await ctx.api.get<R>("/admin/delivery")) };
    return { view: "users", page: must(await ctx.api.get<R>("/admin/users", { q: ctx.local["q"], cursor: ctx.local["cursor"], limit: "20" })) };
  },
  isEmpty: d => (d.view === "users" || d.view === "audit") && arr(d.page["items"]).length === 0,
  empty: (d, ctx) => h("div", { class: "stack" }, tabs(ctx), d.view === "users" ? searchForm(ctx) : null, emptyNote(d.view === "users" ? "No users found" : "No audit entries", d.view === "users" ? "Try another search." : "Audited actions will appear here.")),
  view(d, ctx) {
    if (d.view === "user") return userView(d.user, ctx);
    if (d.view === "delivery") {
      const s = d.status;
      const kv = (k: string, v: string): VNode => h("div", { class: "kv" }, h("dt", null, k), h("dd", null, v));
      return h("div", { class: "stack" }, tabs(ctx), h("div", { class: "card" }, h("h2", null, "Bot delivery"),
        h("dl", { class: "kvs" }, kv("Delivery enabled", s["deliveryEnabled"] === true ? "yes" : "no"), kv("Backlog", String(num(s["backlog"]) ?? 0)),
          kv("Oldest pending", s["oldestPendingAgeSeconds"] === null ? "—" : String(num(s["oldestPendingAgeSeconds"])) + " s"), kv("Dead letters (24 h)", String(num(s["deadLetters24h"]) ?? 0)))));
    }
    if (d.view === "audit") {
      return h("div", { class: "stack" }, tabs(ctx),
        h("ul", { class: "list cards" }, arr(d.page["items"]).map(a => h("li", { class: "row" }, h("span", { class: "row-main" }, h("strong", null, str(a["action"])), h("div", { class: "muted mono" }, str(a["actor"]) + " → " + str(a["entity"]) + " " + str(a["entityId"]))), h("span", { class: "row-side muted" }, dateTime(a["at"]))))),
        pager(ctx, d.page));
    }
    return h("div", { class: "stack" }, tabs(ctx), searchForm(ctx),
      h("ul", { class: "list cards" }, arr(d.page["items"]).map(u => h("li", { class: "row" },
        h("a", { class: "row-link", href: href("/admin/users/" + str(u["userId"])) },
          h("span", { class: "row-main" }, h("span", { class: "mono" }, str(u["userId"])), h("div", { class: "muted" }, arr<string>(u["roles"]).join(", ") + " · " + str(u["tier"]) + " · since " + dateOnly(u["createdAt"]))),
          h("span", { class: "row-side" }, h("span", { class: str(u["status"]) === "active" ? "chip ok" : "chip warn" }, str(u["status"]))))))),
      pager(ctx, d.page));
  }
};

function tabs(ctx: Ctx): VNode {
  const cur = ctx.local["tab"] ?? "users";
  return h("div", { class: "tabs seg", role: "tablist", "aria-label": "Admin" }, ([["users", "Users"], ["audit", "Audit"], ["delivery", "Delivery"]] as const).map(([k, t]) =>
    h("button", { class: cur === k ? "tab active" : "tab", type: "button", role: "tab", "aria-selected": cur === k ? "true" : "false", onclick: () => { ctx.setLocal({ tab: k, cursor: null }, false); ctx.navigate("/admin"); } }, t)));
}

function pager(ctx: Ctx, page: R): VNode {
  return h("div", { class: "pager" },
    ctx.local["cursor"] !== undefined ? h("button", { class: "btn", type: "button", onclick: () => ctx.setLocal({ cursor: null }, true) }, "First page") : null,
    typeof page["nextCursor"] === "string" ? h("button", { class: "btn", type: "button", onclick: () => ctx.setLocal({ cursor: page["nextCursor"] as string }, true) }, "Next page") : null);
}

function searchForm(ctx: Ctx): VNode {
  return h("form", { class: "filters", role: "search", onsubmit: (e: Event) => { e.preventDefault(); const v = ((e.target as HTMLFormElement).elements.namedItem("admin-q") as HTMLInputElement).value.trim(); ctx.setLocal({ q: v === "" ? null : v, cursor: null }, true); } },
    h("label", { class: "field grow", for: "admin-q" }, h("span", null, "User id or username"), h("input", { id: "admin-q", name: "admin-q", maxlength: "64", pattern: "[A-Za-z0-9_@ .\\-]{1,64}", value: ctx.local["q"] ?? "" })),
    h("button", { class: "btn", type: "submit" }, "Search"));
}

const reasonOf = (form: HTMLFormElement): string => (form.elements.namedItem("reason") as HTMLInputElement).value.trim();

function userView(u: R, ctx: Ctx): VNode {
  const id = str(u["userId"]);
  const mutate = canMutateAdmin(ctx.me);
  const kv = (k: string, v: string): VNode => h("div", { class: "kv" }, h("dt", null, k), h("dd", null, v));
  const reasonField = (fid: string): VNode => h("label", { class: "field", for: fid }, h("span", null, "Reason (audited)"), h("input", { id: fid, name: "reason", required: true, minlength: "3", maxlength: "200" }));
  return h("div", { class: "stack" },
    h("a", { class: "btn small", href: href("/admin") }, "← Users"),
    h("div", { class: "card" }, h("h2", { class: "mono" }, id),
      h("dl", { class: "kvs" }, kv("Status", str(u["status"])), kv("Roles", arr<string>(u["roles"]).join(", ")), kv("Tier", str(u["tier"])), kv("Created", dateTime(u["createdAt"])), kv("Telegram id (hashed)", str(u["telegramUserIdHash"]) || "—"))),
    h("div", { class: "card" }, h("h2", null, "Grants"),
      arr(u["grants"]).length === 0 ? h("p", { class: "muted" }, "No grants.") : h("ul", { class: "list" }, arr(u["grants"]).map(g => h("li", { class: "row" },
        h("span", { class: "row-main" }, str(g["source"]).replace(/_/gu, " ") + " · " + str(g["state"]), h("div", { class: "muted" }, "ends " + (g["endsAt"] === null ? "never" : dateOnly(g["endsAt"])) + (str(g["reason"]) === "" ? "" : " · " + str(g["reason"])))),
        mutate && str(g["state"]) === "active" ? h("form", { class: "row-side inline", onsubmit: (e: Event) => { e.preventDefault(); ctx.act("Grant revoked.", () => ctx.api.send("POST", "/admin/grants/" + str(g["grantId"]) + "/revoke", { reason: reasonOf(e.target as HTMLFormElement) }), () => ctx.reload()); } },
          h("input", { name: "reason", required: true, minlength: "3", maxlength: "200", placeholder: "reason", "aria-label": "Revoke reason" }), h("button", { class: "btn small danger", type: "submit" }, "Revoke")) : null)))),
    !mutate ? h("p", { class: "fine" }, "Support role: read-only.") : h("div", { class: "stack" },
      h("form", { class: "card form", "aria-label": "Grant Pro", onsubmit: (e: Event) => {
        e.preventDefault();
        const f = e.target as HTMLFormElement;
        const until = (f.elements.namedItem("ends") as HTMLInputElement).value;
        ctx.act("Pro granted.", () => ctx.api.send("POST", "/admin/users/" + id + "/grants", { tier: "pro", endsAt: until === "" ? null : new Date(until + "T23:59:59Z").toISOString().slice(0, 19) + "Z", reason: reasonOf(f) }), () => ctx.reload());
      } }, h("h2", null, "Grant Pro"),
        h("label", { class: "field", for: "grant-ends" }, h("span", null, "Ends (UTC date, empty = no end)"), h("input", { id: "grant-ends", name: "ends", type: "date" })),
        reasonField("grant-reason"), h("button", { class: "btn primary", type: "submit", disabled: ctx.busy }, "Grant")),
      h("form", { class: "card form", "aria-label": str(u["status"]) === "active" ? "Suspend user" : "Reinstate user", onsubmit: (e: Event) => {
        e.preventDefault();
        const action = str(u["status"]) === "active" ? "suspend" : "reinstate";
        ctx.act(action === "suspend" ? "User suspended; sessions revoked." : "User reinstated.", () => ctx.api.send("POST", "/admin/users/" + id + "/" + action, { reason: reasonOf(e.target as HTMLFormElement) }), () => ctx.reload());
      } }, h("h2", null, str(u["status"]) === "active" ? "Suspend" : "Reinstate"),
        reasonField("status-reason"), h("button", { class: str(u["status"]) === "active" ? "btn danger" : "btn", type: "submit", disabled: ctx.busy }, str(u["status"]) === "active" ? "Suspend user" : "Reinstate user")),
      h("p", { class: "fine" }, "Changes need a sign-in from the last five minutes; if refused, reopen the Mini App and retry. " + "Every change is audited.")));
}
