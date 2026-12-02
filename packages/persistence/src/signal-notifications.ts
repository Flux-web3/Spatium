import type { SignalEvent } from "@vie-mavi/domain";
import type { Database } from "./database.js";
import { OutboxRepository, type NotificationIntent } from "./outbox-repository.js";
import { SignalLifecycleRepository, type IssueSignalInput } from "./signal-repository.js";

/**
 * Atomic signal + notification writes (VIE-002 transactional outbox). The
 * lifecycle change and its notification intent commit in ONE transaction: if
 * either fails, both roll back, so a worker restart can never leave a signal
 * event without its intent (or an intent without its event). Notification
 * delivery itself happens later and can never change signal state.
 */
export type IntentWithoutSource = Omit<NotificationIntent, "signalUuid" | "signalEventUuid">;

export class NotifyingSignalWriter {
  private readonly signals: SignalLifecycleRepository;
  private readonly outbox: OutboxRepository;

  public constructor(private readonly db: Database) {
    this.signals = new SignalLifecycleRepository(db);
    this.outbox = new OutboxRepository(db);
  }

  public async issueWithNotification(input: IssueSignalInput, intent: IntentWithoutSource): Promise<{ signalUuid: string; created: boolean; notificationId: string; notification: "created" | "duplicate" }> {
    return this.db.withTransaction(async c => {
      const issued = await this.signals.issue(input, c);
      const n = await this.outbox.enqueue({ ...intent, sourceKind: "signal_issuance", signalUuid: issued.signalUuid, signalEventUuid: null }, c);
      return { ...issued, notificationId: n.notificationId, notification: n.status };
    });
  }

  public async appendWithNotification(signalKey: string, event: SignalEvent, intent: IntentWithoutSource): Promise<{ event: "applied" | "duplicate"; notificationId: string; notification: "created" | "duplicate" }> {
    return this.db.withTransaction(async c => {
      const applied = await this.signals.appendEvent(signalKey, event, c);
      const ids = (await c.query<{ signal_id: string; signal_event_id: string }>(
        `SELECT s.signal_id, e.signal_event_id FROM vie.signals s JOIN vie.signal_events e ON e.signal_id = s.signal_id
          WHERE s.deduplication_key = $1 AND e.event_key = $2`, [signalKey, event.eventId]
      )).rows[0];
      if (ids === undefined) throw new Error("Signal event " + event.eventId + " not found after append.");
      const n = await this.outbox.enqueue({ ...intent, sourceKind: "signal_event", signalUuid: ids.signal_id, signalEventUuid: ids.signal_event_id }, c);
      return { event: applied, notificationId: n.notificationId, notification: n.status };
    });
  }
}
