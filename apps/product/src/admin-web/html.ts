/**
 * Minimal HTML templating for the admin website. Every interpolated value is escaped unless it is a Safe value
 * produced by this module, so user-controlled text (names, usernames, reasons, notes) cannot inject markup.
 * Pages carry no script at all.
 */
export class Safe {
  public constructor(public readonly html: string) {}
  public toString(): string { return this.html; }
}

export function esc(v: unknown): string {
  return String(v).replace(/[&<>"'`=]/gu, c => "&#" + c.charCodeAt(0) + ";");
}

type Part = Safe | string | number | boolean | null | undefined | readonly Part[];

function render(v: Part): string {
  if (v === null || v === undefined || v === false) return "";
  if (v instanceof Safe) return v.html;
  if (Array.isArray(v)) return (v as readonly Part[]).map(render).join("");
  return esc(v);
}

export function html(strings: TemplateStringsArray, ...values: Part[]): Safe {
  let out = strings[0]!;
  for (let i = 0; i < values.length; i++) out += render(values[i]!) + strings[i + 1]!;
  return new Safe(out);
}

export const raw = (s: string): Safe => new Safe(s);

export const fmtDate = (msOrIso: number | string | null | undefined): string => {
  if (msOrIso === null || msOrIso === undefined) return "—";
  const t = typeof msOrIso === "number" ? msOrIso : Date.parse(msOrIso);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "—";
};
export const fmtDay = (msOrIso: number | string | null | undefined): string => {
  if (msOrIso === null || msOrIso === undefined) return "—";
  const t = typeof msOrIso === "number" ? msOrIso : Date.parse(msOrIso);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : "—";
};

export interface Viewer { readonly name: string; readonly roles: readonly string[]; readonly provider: string }

export const NAV_ITEMS: readonly { readonly path: string; readonly label: string }[] = [
  { path: "/admin", label: "Overview" },
  { path: "/admin/users", label: "Users" },
  { path: "/admin/coupons", label: "Coupons" },
  { path: "/admin/flags", label: "Features" },
  { path: "/admin/scanner", label: "Market scanner" },
  { path: "/admin/system", label: "System" },
  { path: "/admin/audit", label: "Audit log" },
  { path: "/admin/account", label: "Account" }
];

export function layout(o: { readonly title: string; readonly active: string | null; readonly viewer: Viewer | null; readonly csrf: string | null; readonly flash: { readonly kind: "ok" | "err"; readonly text: string } | null; readonly body: Safe; readonly environment: string }): string {
  const nav = o.viewer === null ? "" : html`<nav class="nav" aria-label="Admin">${NAV_ITEMS.map(n => html`<a href="${n.path}"${raw(o.active === n.path ? ' aria-current="page" class="on"' : "")}>${n.label}</a>`)}</nav>`.html;
  const who = o.viewer === null ? "" : html`<div class="who"><span>${o.viewer.name}</span><span class="chip">${o.viewer.roles.filter(r => r !== "user").join(", ")}</span>
    <form method="post" action="/admin/logout"><input type="hidden" name="_csrf" value="${o.csrf ?? ""}"><button class="btn quiet sm" type="submit">Sign out</button></form></div>`.html;
  return "<!DOCTYPE html>" + html`<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${o.title} · SPATIUM admin</title><link rel="stylesheet" href="/admin/assets/admin.css"></head>
<body><header class="top"><a class="brand" href="/admin"><span class="mark" aria-hidden="true"></span>SPATIUM <span class="muted">admin</span></a>
<span class="env">${o.environment}</span>${raw(who)}</header>${raw(nav)}
<main id="main">${o.flash === null ? "" : html`<p class="flash ${o.flash.kind}" role="${o.flash.kind === "err" ? "alert" : "status"}">${o.flash.text}</p>`}<h1>${o.title}</h1>${o.body}</main>
<footer class="foot">Every change is recorded in the audit log.</footer></body></html>`.html;
}

export function kv(rows: readonly (readonly [string, Part])[]): Safe {
  return html`<dl class="kv">${rows.map(([k, v]) => html`<div><dt>${k}</dt><dd>${v}</dd></div>`)}</dl>`;
}

export function csrfField(csrf: string): Safe {
  return html`<input type="hidden" name="_csrf" value="${csrf}">`;
}

export function reasonField(id: string, label = "Reason (recorded in the audit log)"): Safe {
  return html`<label for="${id}">${label}</label><input id="${id}" name="reason" required minlength="3" maxlength="200" autocomplete="off">`;
}

export const ADMIN_CSS = `
:root{--bg:#F3F5F9;--surface:#fff;--surface-2:#ECEFF5;--line:rgba(15,20,38,.1);--text:#0D1120;--text-2:#525C6E;--accent:#4C44E0;--accent-soft:#EEEDFC;
--pos:#04704A;--pos-soft:#E6F3EE;--neg:#C42B39;--neg-soft:#FAEBED;--warn:#8A5200;--warn-soft:#F8F1E8;--hero-1:#14123F;--hero-2:#2C2386;--r:14px;
--font:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;--mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace}
@media (prefers-color-scheme:dark){:root{--bg:#0B0D17;--surface:#141827;--surface-2:#1C2133;--line:rgba(255,255,255,.1);--text:#EEF0F7;--text-2:#A3AAC0;--accent:#8D87FF;
--accent-soft:#22204A;--pos:#5FD8A3;--pos-soft:#11291F;--neg:#FF8C97;--neg-soft:#331A1E;--warn:#F2B661;--warn-soft:#2E2414}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 var(--font)}
a{color:var(--accent)}a:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.top{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 20px;background:linear-gradient(120deg,var(--hero-1),var(--hero-2));color:#fff}
.brand{color:#fff;text-decoration:none;font-weight:700;letter-spacing:.06em;display:flex;align-items:center;gap:8px}.brand .muted{color:#C3C4F5;font-weight:500;letter-spacing:0}
.mark{width:18px;height:18px;border-radius:50%;border:3px solid #fff;box-shadow:0 0 0 3px rgba(255,255,255,.25)}
.env{font:600 11px var(--mono);text-transform:uppercase;padding:2px 8px;border-radius:99px;background:rgba(255,255,255,.16)}
.who{margin-left:auto;display:flex;align-items:center;gap:10px;flex-wrap:wrap}.who form{margin:0}.who .chip{background:rgba(255,255,255,.16);color:#fff}
.nav{display:flex;gap:4px;overflow-x:auto;padding:8px 16px;background:var(--surface);border-bottom:1px solid var(--line)}
.nav a{padding:8px 12px;border-radius:10px;text-decoration:none;color:var(--text-2);white-space:nowrap;font-weight:500}.nav a.on{background:var(--accent-soft);color:var(--accent)}
main{max-width:1100px;margin:0 auto;padding:20px 16px 40px}h1{font-size:24px;margin:8px 0 16px}h2{font-size:17px;margin:0 0 12px}
.grid{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(260px,1fr))}.stats{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));margin-bottom:14px}
.card{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:16px;margin-bottom:14px;overflow-x:auto}
.stat{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:12px 14px}.stat b{display:block;font-size:24px;font-variant-numeric:tabular-nums}.stat span{color:var(--text-2);font-size:13px}
.kv{margin:0;display:grid;gap:6px}.kv div{display:grid;grid-template-columns:minmax(120px,38%) 1fr;gap:10px;padding:6px 0;border-bottom:1px solid var(--line)}.kv dt{color:var(--text-2)}.kv dd{margin:0;word-break:break-word}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--text-2);font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.04em}
.mono{font-family:var(--mono);font-size:13px}.muted{color:var(--text-2)}.fine{font-size:13px;color:var(--text-2)}
.chip{display:inline-block;padding:2px 8px;border-radius:99px;font-size:12px;font-weight:600;background:var(--surface-2);color:var(--text-2)}
.chip.ok{background:var(--pos-soft);color:var(--pos)}.chip.bad{background:var(--neg-soft);color:var(--neg)}.chip.warn{background:var(--warn-soft);color:var(--warn)}.chip.acc{background:var(--accent-soft);color:var(--accent)}
form.stack{display:grid;gap:8px;max-width:520px}form.inline{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:0}
label{font-size:13px;font-weight:600;color:var(--text-2)}input,select,textarea{font:inherit;color:var(--text);background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:9px 11px;min-height:42px;width:100%}
form.inline input{width:auto;flex:1 1 180px}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:42px;padding:8px 16px;border-radius:10px;border:1px solid var(--line);background:var(--surface-2);color:var(--text);font:600 14px var(--font);cursor:pointer;text-decoration:none}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}.btn.danger{background:var(--neg);border-color:var(--neg);color:#fff}.btn.quiet{background:transparent;color:inherit;border-color:rgba(255,255,255,.35)}
.btn.sm{min-height:34px;padding:4px 10px;font-size:13px}.btn[disabled]{opacity:.5;cursor:not-allowed}
.flash{padding:12px 14px;border-radius:10px;margin:0 0 14px;font-weight:500}.flash.ok{background:var(--pos-soft);color:var(--pos)}.flash.err{background:var(--neg-soft);color:var(--neg)}
.note{padding:12px 14px;border-radius:10px;background:var(--warn-soft);color:var(--warn);margin:0 0 14px}
.login{max-width:420px;margin:40px auto;text-align:center}.login .btn{width:100%;margin-top:10px}
.pager{display:flex;gap:8px;margin-top:12px}.foot{text-align:center;color:var(--text-2);font-size:12px;padding:20px}
.code{font:700 15px var(--mono);letter-spacing:.04em}
@media (max-width:640px){.kv div{grid-template-columns:1fr;gap:2px}th,td{padding:7px 6px}main{padding:16px 12px 32px}}
`;
