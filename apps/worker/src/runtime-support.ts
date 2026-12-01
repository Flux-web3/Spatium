import { createServer, type Server } from "node:http";
import WebSocket from "ws";
import type { HealthRegistry, LogFields, Logger, LogLevel, WebSocketFactory } from "@vie-mavi/ingestion";
import { redactConnectionSecrets } from "@vie-mavi/persistence";

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_KEY = /pass|secret|token|authorization|api[-_]?key|database_url|connectionstring/iu;

function redact(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redactConnectionSecrets(value);
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object" || depth > 6) return value;
  if (value instanceof Error) return { name: value.name, message: redactConnectionSecrets(value.message) };
  if (Array.isArray(value)) return value.map(item => redact(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) out[key] = SECRET_KEY.test(key) ? "[redacted]" : redact(inner, depth + 1);
  return out;
}

/** JSON-lines structured logger with correlation fields and secret redaction. */
export class JsonLogger implements Logger {
  private readonly minLevel: number;
  private readonly base: LogFields;
  private readonly write: (line: string) => void;

  public constructor(level: LogLevel, base: LogFields = {}, write: (line: string) => void = line => process.stdout.write(line + "\n")) {
    this.minLevel = LEVELS[level];
    this.base = base;
    this.write = write;
  }

  public log(level: LogLevel, event: string, fields: LogFields = {}): void {
    if (LEVELS[level] < this.minLevel) return;
    this.write(JSON.stringify(redact({ ts: new Date().toISOString(), level, event, ...this.base, ...fields })));
  }

  public child(fields: LogFields): Logger {
    const child = new JsonLogger("debug", { ...this.base, ...fields }, this.write);
    (child as unknown as { minLevel: number }).minLevel = this.minLevel;
    return child;
  }
}

/** Adapt the `ws` package to the ingestion socket contract (public streams only). */
export const wsFactory: WebSocketFactory = (url, handlers) => {
  const socket = new WebSocket(url, {
    handshakeTimeout: 15_000,
    maxPayload: 4 * 1024 * 1024,
    perMessageDeflate: false
  });
  socket.on("open", () => handlers.onOpen());
  socket.on("message", (data, isBinary) => {
    if (isBinary) {
      handlers.onMessage("<binary>");
      return;
    }
    handlers.onMessage(Buffer.isBuffer(data) ? data.toString("utf8") : Buffer.concat(data as Buffer[]).toString("utf8"));
  });
  // ws replies to server pings automatically, as Binance requires.
  socket.on("ping", () => handlers.onControlFrame("ping"));
  socket.on("pong", () => handlers.onControlFrame("pong"));
  socket.on("close", (code, reason) => handlers.onClose(code, reason.toString("utf8")));
  socket.on("error", error => handlers.onError(error));
  socket.on("unexpected-response", (_request, response) => {
    handlers.onUnexpectedResponse(response.statusCode ?? 0);
    socket.terminate();
  });
  return {
    send: text => socket.send(text),
    close: (code, reason) => socket.close(code, reason),
    terminate: () => socket.terminate()
  };
};

/**
 * Read-only health endpoint (GET only). Bound to 127.0.0.1 by default; it
 * exposes no write operation and no secrets.
 */
export function startHealthServer(
  host: string,
  port: number,
  health: HealthRegistry,
  now: () => number,
  logger: Logger
): Server {
  const server = createServer((request, response) => {
    if (request.method !== "GET") {
      response.writeHead(405, { allow: "GET" }).end();
      return;
    }
    const snapshot = health.snapshot(now());
    const path = (request.url ?? "/").split("?")[0];
    if (path === "/healthz") {
      response.writeHead(snapshot.status === "failing" ? 503 : 200, { "content-type": "application/json" })
        .end(JSON.stringify({ status: snapshot.status }));
    } else if (path === "/readyz") {
      const ready = snapshot.status === "ok" || snapshot.status === "safe_mode";
      response.writeHead(ready ? 200 : 503, { "content-type": "application/json" })
        .end(JSON.stringify({ ready, status: snapshot.status, problems: snapshot.problems }));
    } else if (path === "/status") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(redact(snapshot)));
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(port, host, () => logger.log("info", "health_server_listening", { host, port }));
  return server;
}
