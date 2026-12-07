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

/** Run fn every intervalMs until the signal aborts; errors are logged and the loop continues. */
export function loop(name: string, intervalMs: number, fn: () => Promise<unknown>, log: Log, signal: AbortSignal): { kick(): void; done: Promise<void> } {
  let wake: (() => void) | null = null;
  const done = (async () => {
    while (!signal.aborted) {
      try {
        await fn();
      } catch (e) {
        log("loop_error", { loop: name, error: (e instanceof Error ? e.message : String(e)).replace(/\d{5,15}:[A-Za-z0-9_-]{30,64}/gu, "<redacted>").slice(0, 300) });
      }
      await new Promise<void>(resolve => {
        const t = setTimeout(resolve, intervalMs);
        wake = () => { clearTimeout(t); resolve(); };
        signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
      });
      wake = null;
    }
  })();
  return { kick: () => (wake as (() => void) | null)?.(), done };
}
