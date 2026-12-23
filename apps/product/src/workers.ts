import { SendPacer, retryDelayMs, type BotReply, type ProductService } from "@vie-mavi/product";
import type { BotApi } from "./bot-api.js";

/**
 * Background loops of the product runtime. Each loop is a bounded batch on a
 * timer; work is claimed with row leases (FOR UPDATE SKIP LOCKED), so a crash
 * releases it after the lease and nothing is processed twice.
 */
export type Log = (event: string, detail: Record<string, unknown>) => void;
export const MAX_UPDATE_ATTEMPTS = 5;

export async function processUpdates(service: ProductService, log: Log, batch = 20): Promise<number> {
  const rows = await service.store.claimUpdates(batch, service.now());
  for (const r of rows) {
    try {
      const out = await service.handleUpdate(r.payload);
      await service.store.finishUpdate(r.updateId, out.outcome.startsWith("ignored") ? "ignored" : "done", null, service.now());
      log("update_processed", { updateId: r.updateId, outcome: out.outcome });
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).replace(/\d{5,15}:[A-Za-z0-9_-]{30,64}/gu, "<redacted>");
      await service.store.finishUpdate(r.updateId, r.attempts >= MAX_UPDATE_ATTEMPTS ? "failed" : "pending", msg, service.now());
      log("update_failed", { updateId: r.updateId, attempts: r.attempts, error: msg.slice(0, 200) });
    }
  }
  return rows.length;
}

export interface Sender { sendMessage: BotApi["sendMessage"] }

/** Deliver due outbox messages: flag check, eligibility re-check, pacing, retry with retry_after, dead letter. */
export async function deliver(service: ProductService, sender: Sender | null, pacer: SendPacer, log: Log, batch = 25): Promise<{ sent: number; skipped: number; failed: number; deferred: number }> {
  const stats = { sent: 0, skipped: 0, failed: 0, deferred: 0 };
  const rows = await service.store.claimDue(batch, service.now());
  if (rows.length === 0) return stats;
  const flags = await service.flags();
  for (const m of rows) {
    if (!flags.has("telegram.delivery.enabled") || sender === null) {
      await service.store.markSkipped(m.messageId, sender === null ? "no_bot_token" : "delivery_disabled");
      stats.skipped++;
      continue;
    }
    const ok = await service.stillEligible(m);
    if (!ok.ok) {
      await service.store.markSkipped(m.messageId, "not_eligible_at_send:" + String(ok.reason));
      stats.skipped++;
      continue;
    }
    const wait = pacer.delayFor(m.chatId, service.now());
    if (wait > 0) {
      await service.store.defer(m.messageId, service.now() + wait);
      stats.deferred++;
      continue;
    }
    pacer.record(m.chatId, service.now());
    const r = await sender.sendMessage(m.chatId, m.body["reply"] as BotReply);
    if (r.ok) {
      await service.store.markSent(m.messageId, r.messageId, service.now());
      stats.sent++;
    } else {
      if (r.blocked) await service.store.setBotBlockedByChat(m.chatId, service.now());
      const delay = retryDelayMs(m.attempts, r.retryAfterSeconds, r.permanent);
      await service.store.markFailed(m.messageId, r.description, delay === null ? null : service.now() + delay);
      stats.failed++;
      log("delivery_failed", { messageId: m.messageId, attempts: m.attempts, dead: delay === null, error: r.description.slice(0, 200) });
    }
  }
  return stats;
}

/**
 * How often a loop polls. Every poll costs outbound traffic (the query text), and the free plan allows 5 GB a month,
 * so an idle loop backs off: after a run that found nothing the pause grows by `factor` up to maxMs; a run that found
 * work brings it back to minMs. For holdMs after the last work the pause stays at minMs, because the database sends
 * at most one wake request every 30 seconds and a user's next tap often follows within that time.
 */
export interface PollPolicy { readonly minMs: number; readonly maxMs: number; readonly factor?: number; readonly holdMs?: number }

/** docs/ALERT-LIFECYCLE.md, "Traffic", explains the numbers. */
export const POLL = Object.freeze({
  updates: { minMs: 1_000, maxMs: 15_000, factor: 2, holdMs: 45_000 },
  delivery: { minMs: 1_000, maxMs: 15_000, factor: 2, holdMs: 10_000 },
  marketAlerts: { minMs: 5_000, maxMs: 30_000, factor: 2, holdMs: 0 },
  fanOut: { minMs: 30_000, maxMs: 120_000, factor: 2, holdMs: 0 },
  sweep: { minMs: 300_000, maxMs: 300_000 }
} satisfies Record<string, PollPolicy>);

/** The pause before the next run. Pure, so the backoff can be tested without waiting. */
export function nextPause(policy: PollPolicy, previousMs: number, foundWork: boolean, sinceWorkMs: number): number {
  if (foundWork || sinceWorkMs < (policy.holdMs ?? 0)) return policy.minMs;
  return Math.min(policy.maxMs, Math.max(policy.minMs, previousMs) * (policy.factor ?? 2));
}

export interface Loop { kick(): void; readonly done: Promise<void> }

/**
 * Run fn until the signal aborts; errors are logged and the loop continues. With a number the pause is fixed; with
 * a PollPolicy it adapts to what fn returns: a number above zero means "found work". kick() starts a run now, or,
 * during a run, one more run right after it. A kick alone does not shorten later pauses: only work does.
 */
export function loop(name: string, interval: number | PollPolicy, fn: () => Promise<unknown>, log: Log, signal: AbortSignal): Loop {
  const policy: PollPolicy = typeof interval === "number" ? { minMs: interval, maxMs: interval } : interval;
  let wake: (() => void) | null = null;
  let kicked = false;
  signal.addEventListener("abort", () => wake?.(), { once: true });
  const done = (async () => {
    let pause = policy.minMs;
    let lastWork = -Infinity;
    while (!signal.aborted) {
      kicked = false;
      let found = false;
      try {
        const r = await fn();
        found = typeof r === "number" && r > 0;
      } catch (e) {
        log("loop_error", { loop: name, error: (e instanceof Error ? e.message : String(e)).replace(/\d{5,15}:[A-Za-z0-9_-]{30,64}/gu, "<redacted>").slice(0, 300) });
      }
      const at = performance.now();
      if (found) lastWork = at;
      pause = nextPause(policy, pause, found, at - lastWork);
      if (kicked || signal.aborted) continue;
      await new Promise<void>(resolve => {
        const t = setTimeout(resolve, pause);
        wake = () => { clearTimeout(t); resolve(); };
      });
      wake = null;
    }
  })();
  return { kick: () => { kicked = true; (wake as (() => void) | null)?.(); }, done };
}
