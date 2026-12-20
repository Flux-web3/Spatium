/**
 * Minimal virtual nodes for the Mini App. Two renderers share one tree:
 * `mount` builds real DOM in the browser (text only through textContent,
 * never innerHTML), and `renderToString` produces escaped HTML so every
 * screen and state can be tested in Node without a browser.
 *
 * CSP note: the page forbids inline style attributes, so `style` props are
 * applied through the CSSOM (`el.style.setProperty`), which CSP allows.
 */
export type Child = VNode | string | number | null | undefined | false;
export type Handler = (ev: Event) => void;
export interface Props {
  readonly [key: string]: string | number | boolean | null | undefined | Handler | Readonly<Record<string, string>>;
}
export interface VNode { readonly tag: string; readonly props: Props; readonly children: readonly (VNode | string)[] }

const SVG_NS = "http://www.w3.org/2000/svg";
const SVG_TAGS: ReadonlySet<string> = new Set(["svg", "rect", "line", "path", "g", "text", "title", "polyline", "circle", "ellipse", "polygon", "defs", "linearGradient", "radialGradient", "stop"]);
const VOID: ReadonlySet<string> = new Set(["br", "hr", "img", "input", "meta", "link"]);
const URL_ATTRS: ReadonlySet<string> = new Set(["href", "src", "action"]);

export function h(tag: string, props: Props | null, ...children: (Child | readonly Child[])[]): VNode {
  const out: (VNode | string)[] = [];
  const add = (c: Child | readonly Child[]): void => {
    if (Array.isArray(c)) { for (const x of c as readonly Child[]) add(x); return; }
    if (c === null || c === undefined || c === false) return;
    out.push(typeof c === "number" ? String(c) : (c as VNode | string));
  };
  for (const c of children) add(c);
  return { tag, props: props ?? {}, children: out };
}

/** Only same-document hash links and https links are rendered; anything else (javascript:, data:) is dropped. */
export function safeUrl(v: string): string | null {
  return /^#\//u.test(v) || /^https:\/\/[A-Za-z0-9.-]+(\/[^\s"'<>]*)?$/u.test(v) ? v : null;
}

const ESC: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" };
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/gu, c => ESC[c]!);
}

export function renderToString(n: VNode | string): string {
  if (typeof n === "string") return escapeHtml(n);
  let attrs = "";
  for (const [k, v] of Object.entries(n.props)) {
    if (k.startsWith("on") || v === null || v === undefined || v === false || typeof v === "function") continue;
    if (k === "style" && typeof v === "object") { attrs += " style=\"" + escapeHtml(Object.entries(v).map(([p, x]) => p + ":" + x).join(";")) + "\""; continue; }
    if (typeof v === "object") continue;
    if (URL_ATTRS.has(k)) { const u = safeUrl(String(v)); if (u === null) continue; attrs += " " + k + "=\"" + escapeHtml(u) + "\""; continue; }
    attrs += v === true ? " " + k : " " + k + "=\"" + escapeHtml(String(v)) + "\"";
  }
  if (VOID.has(n.tag)) return "<" + n.tag + attrs + ">";
  return "<" + n.tag + attrs + ">" + n.children.map(renderToString).join("") + "</" + n.tag + ">";
}

/** Concatenated text content (tests and accessibility checks). */
export function textOf(n: VNode | string): string {
  return typeof n === "string" ? n : n.children.map(textOf).join(" ").replace(/\s+/gu, " ").trim();
}

/** Depth-first search for nodes matching a predicate (tests). */
export function findAll(n: VNode | string, pred: (v: VNode) => boolean, out: VNode[] = []): VNode[] {
  if (typeof n === "string") return out;
  if (pred(n)) out.push(n);
  for (const c of n.children) findAll(c, pred, out);
  return out;
}

export function create(n: VNode | string, doc: Document): Node {
  if (typeof n === "string") return doc.createTextNode(n);
  const el = SVG_TAGS.has(n.tag) ? doc.createElementNS(SVG_NS, n.tag) : doc.createElement(n.tag);
  for (const [k, v] of Object.entries(n.props)) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") { el.addEventListener(k.slice(2).toLowerCase(), v as Handler); continue; }
    if (k === "style" && typeof v === "object") { for (const [p, x] of Object.entries(v)) (el as HTMLElement).style.setProperty(p, x); continue; }
    if (typeof v === "object" || typeof v === "function") continue;
    if (URL_ATTRS.has(k)) { const u = safeUrl(String(v)); if (u !== null) el.setAttribute(k, u); continue; }
    if (k === "value" && el instanceof HTMLInputElement) { el.value = String(v); continue; }
    if (k === "checked" && el instanceof HTMLInputElement) { el.checked = v === true; continue; }
    el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of n.children) el.appendChild(create(c, doc));
  return el;
}

/** Replace the contents of `root` with the tree, keeping focus on the element with the same id when possible. */
export function mount(root: HTMLElement, n: VNode): void {
  const doc = root.ownerDocument;
  const focusedId = doc.activeElement instanceof HTMLElement && doc.activeElement.id !== "" ? doc.activeElement.id : null;
  root.replaceChildren(create(n, doc));
  if (focusedId !== null) {
    const el = doc.getElementById(focusedId);
    if (el instanceof HTMLElement) el.focus();
  }
}
