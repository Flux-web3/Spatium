import { Database, redactConnectionSecrets } from "@vie-mavi/persistence";
import { loadProductContract } from "@vie-mavi/product";
import { loadRuntimeConfig } from "./config.js";
import { buildService } from "./runtime.js";

/**
 * Operator CLI (audited as operator_cli). Commands:
 *   flags                                  effective flags
 *   flag <id> on|off --reason "<text>"     store a flag override
 *   role <userId> support|admin|owner on|off
 *   refund <orderId> --reason "<text>"     refund Stars via Telegram, then revoke the purchase grant
 *   delivery                               outbox backlog
 *   sweep | fanout                         run one housekeeping or fan-out pass
 * The operator identity comes from SPATIUM_OPERATOR (required for writes).
 */
const out = (v: unknown): void => { process.stdout.write(JSON.stringify(v, null, 2) + "\n"); };

async function main(argv: readonly string[]): Promise<number> {
  const config = loadRuntimeConfig(process.env);
  const db = new Database({ connectionString: config.databaseUrl, sslMode: config.sslMode, maxConnections: 2, applicationName: "vie-product-admin" });
  try {
    const { service } = buildService(config, db);
    const operator = process.env.SPATIUM_OPERATOR ?? "";
    const reasonOf = (): string => { const i = argv.indexOf("--reason"); const r = i < 0 ? "" : argv[i + 1] ?? ""; if (r.length < 3) throw new Error("--reason (3-500 characters) is required"); return r.slice(0, 500); };
    const needOperator = (): void => { if (!/^[A-Za-z0-9_.@-]{2,64}$/u.test(operator)) throw new Error("SPATIUM_OPERATOR must identify the operator"); };
    const [cmd, a1, a2, a3] = argv;
    const contract = loadProductContract();
    switch (cmd) {
      case "flags": { const f = await service.flags(); out(Object.fromEntries(contract.flags.map(x => [x.id, f.has(x.id)]))); return 0; }
      case "flag": {
        needOperator();
        if (!contract.flags.some(f => f.id === a1) || (a2 !== "on" && a2 !== "off")) throw new Error("usage: flag <id> on|off --reason <text>");
        if (a1 === "payments.enabled" || a1 === "commercial.automation.enabled" || a1 === "product.enabled" || a1 === "telegram.delivery.enabled") {
          process.stderr.write("Note: " + a1 + " is a release control; turning it on in a deployed environment requires the owner's release authorization.\n");
        }
        await service.store.setFlag(a1!, a2 === "on", reasonOf(), operator, Date.now());
        out({ flag: a1, enabled: a2 === "on" });
        return 0;
      }
      case "role": {
        needOperator();
        if (!/^usr_[0-9a-f]{24}$/u.test(a1 ?? "") || !["support", "admin", "owner"].includes(a2 ?? "") || (a3 !== "on" && a3 !== "off")) throw new Error("usage: role <userId> support|admin|owner on|off");
        await service.store.setRole(a1!, a2 as "support" | "admin" | "owner", a3 === "on", operator, Date.now());
        out({ userId: a1, role: a2, granted: a3 === "on" });
        return 0;
      }
      case "refund": { needOperator(); reasonOf(); out(await service.refundOrder(a1 ?? "", operator)); return 0; }
      case "delivery": out(await service.store.deliveryStatus(Date.now())); return 0;
      case "sweep": out(await service.sweep()); return 0;
      case "fanout": out(await service.fanOut()); return 0;
      default: process.stderr.write("commands: flags | flag | role | refund | delivery | sweep | fanout\n"); return 2;
    }
  } finally {
    await db.close();
  }
}

main(process.argv.slice(2)).then(code => { process.exitCode = code; }, e => {
  process.stderr.write(redactConnectionSecrets(e instanceof Error ? e.message : String(e)) + "\n");
  process.exitCode = 1;
});
