/** Deterministic manual clock implementing the ingestion Clock contract. */
export class FakeClock {
  constructor(startMs = 1_767_225_600_000) { // 2026-01-01T00:00:00Z
    this.nowMs = startMs;
    this.timers = [];
    this.seq = 0;
  }
  now() { return this.nowMs; }
  setTimeout(callback, delayMs) {
    const handle = { at: this.nowMs + Math.max(0, delayMs), callback, id: this.seq++, cancelled: false };
    this.timers.push(handle);
    return handle;
  }
  clearTimeout(handle) { if (handle) handle.cancelled = true; }
  /** Advance time, firing due timers in (time, creation) order. */
  advance(ms) {
    const target = this.nowMs + ms;
    for (;;) {
      const due = this.timers
        .filter(t => !t.cancelled && t.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      due.cancelled = true;
      this.nowMs = Math.max(this.nowMs, due.at);
      due.callback();
    }
    this.nowMs = target;
    this.timers = this.timers.filter(t => !t.cancelled);
  }
  pendingTimers() { return this.timers.filter(t => !t.cancelled).length; }
}

/** Records every socket created; tests drive handlers explicitly. */
export class FakeSocketFactory {
  constructor() { this.sockets = []; }
  factory = (url, handlers) => {
    const socket = {
      url, handlers, sent: [], closed: false, terminated: false,
      send(text) { if (this.closed) throw new Error("send on closed socket"); this.sent.push(text); },
      close() { this.closed = true; },
      terminate() { this.terminated = true; this.closed = true; }
    };
    this.sockets.push(socket);
    return socket;
  };
  get last() { return this.sockets.at(-1); }
  openSockets() { return this.sockets.filter(s => !s.closed); }
}

export function identity(overrides = {}) {
  return {
    venue: "binance",
    productType: "spot",
    venueInstrumentId: "BTCUSDT",
    canonicalInstrumentId: "BTC/USDT",
    baseAsset: "BTC",
    quoteAsset: "USDT",
    settlementAsset: null,
    sourceQuantityUnit: "base_asset",
    contractSizeInBaseAsset: null,
    mappingVersion: "fixture-v1",
    ...overrides
  };
}

export function binanceAggTrade({ a, T, p = "100", q = "1", m = false, s = "BTCUSDT", nq, st }) {
  const payload = { e: "aggTrade", E: T + 5, s, a, p, q, f: a * 10, l: a * 10 + 1, T, m, M: true };
  if (nq !== undefined) payload.nq = nq;
  if (st !== undefined) payload.st = st;
  return payload;
}

export function binanceCombined(trade) {
  return JSON.stringify({ stream: trade.s.toLowerCase() + "@aggTrade", data: trade });
}

export function binanceRestRow({ a, T, p = "100", q = "1", m = false, nq }) {
  const row = { a, p, q, f: a * 10, l: a * 10 + 1, T, m, M: true };
  if (nq !== undefined) row.nq = nq;
  return row;
}

export function bybitTradeMessage(symbol, ts, trades) {
  return JSON.stringify({
    topic: "publicTrade." + symbol,
    type: "snapshot",
    ts,
    data: trades.map(t => ({ T: t.T, s: symbol, S: t.S ?? "Buy", v: t.v ?? "1", p: t.p ?? "100", L: "PlusTick", i: t.i, BT: t.BT ?? false, seq: t.seq ?? 1, ...(t.RPI === undefined ? {} : { RPI: t.RPI }) }))
  });
}

export class MemorySink {
  constructor() { this.commits = []; this.lates = []; this.failNext = 0; this.failAlways = false; }
  async commitWindow(commit) {
    if (this.failAlways || this.failNext > 0) {
      if (this.failNext > 0) this.failNext -= 1;
      throw new Error("simulated database outage");
    }
    this.commits.push(commit);
    return "inserted";
  }
  async markLateEvent(marker) {
    if (this.failAlways) throw new Error("simulated database outage");
    this.lates.push(marker);
  }
}

export const silent = { log() {}, child() { return silent; } };

export async function flushMicrotasks(rounds = 5) {
  for (let i = 0; i < rounds; i += 1) await new Promise(resolve => setImmediate(resolve));
}
