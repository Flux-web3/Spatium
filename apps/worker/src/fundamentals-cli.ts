import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { SOURCE_CLASSES, evaluateForecastResearch, eventAssetLinkFingerprint, type ForecastSample, type SourceClass } from "@vie-mavi/fundamentals";
import { FundamentalsRepository, RIGHTS_FLAGS, type Database, type RightsFlag } from "@vie-mavi/persistence";
import type { CliHelpers } from "./baseline-cli.js";
import { ingestOfficialSource, investigatePendingSurges, runPendingEventStudies } from "./fundamentals-service.js";

/**
 * Crypto Fundamental Intelligence Engine operator commands (ADR 0016). Owner actions only; every source
 * starts disabled and nothing fetches until rights are recorded AND the source is enabled. Output is
 * retrospective context — never a signal, forecast, or causal claim.
 */
export const FUNDAMENTALS_USAGE = `Fundamental intelligence (ADR 0016; rights-gated; context only, causality NOT_ESTABLISHED)
  fi:status                                         Sources, rights refusals, last runs, counts
  fi:source-register --source-id <id> --name <text> --class <${SOURCE_CLASSES.join("|")}> [--homepage <https://...>]
  fi:rights-record --source-id <id> --status <APPROVED|SUSPENDED|REVOKED> --effective-at <iso> --expires-at <iso>
                   --terms-reference <text|url> --terms-file <path> --reviewer <name> --permissions <flag,flag,...|none>
                   [--revoked-at <iso>] [--attribution <text>] [--max-excerpt-chars <n>] [--retention-days <n>] [--notes <text>]
                   (owner decision; flags: ${RIGHTS_FLAGS.join(", ")})
  fi:source-enable --source-id <id> --enabled <true|false>   (the database refuses true without current approved ingest+history rights)
  fi:asset-register --asset-id <id> --symbol <SYM> --name <text> --identity <VERIFIED|AMBIGUOUS|UNVERIFIED> --evidence <text> [--chain <id> --contract <addr>]
  fi:alias-add --asset-id <id> --alias <text> --type <TICKER|NAME|EXCHANGE_SYMBOL|CONTRACT|LEGACY_SYMBOL> [--valid-from <iso>] [--valid-to <iso>]
  fi:alias-retire --alias-id <uuid> --retired-at <iso> --reason <text> --evidence-url <https://...>
  fi:crosswalk-add --asset-id <id> --market-id <n> --relationship <SAME_ASSET_SPOT|SAME_ASSET_PERPETUAL> --evidence-url <https://...>
                   --evidence-file <path> --valid-from <iso> [--valid-to <iso>] [--status VERIFIED|REJECTED]
  fi:crosswalk-retire --crosswalk-id <uuid> --reason <text> --evidence-url <https://...> --evidence-file <path>
  fi:link-event --event-id <uuid> --version <n> --asset-id <id> --relationship <DIRECT|INDIRECT|SPECULATIVE> --confidence <HIGH|MEDIUM|LOW>
                --mechanism <text> --observations <uuid,uuid>
  fi:ingest --source-id <bls-release-calendar|fed-board-monetary-policy>   One bounded run (refused and audited without rights/enablement)
  fi:investigate-surges [--limit 20] [--since <iso>]                        Bounded retrospective context for recent surges
  fi:event-studies --timeframe <5m|15m|1h> [--pre-bars 24] [--post-bars 12] [--limit 10]  Bounded research event studies (never published)
  fi:forecast-evaluate --samples-file <json> --model-version <v> --methodology-version <v> [--policies <source:version,...>]
                   Out-of-sample forecast research evaluation; stored NOT_RELEASED (schema-pinned), never shown or alerted
  fi:fail-stale-runs [--older-than-minutes 30]`;

const sha256File = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

function oneOfFlag<T extends string>(value: string, allowed: readonly T[], name: string): T {
  if (!(allowed as readonly string[]).includes(value)) throw new Error("--" + name + " must be one of " + allowed.join(", ") + ".");
  return value as T;
}

function permissionsOf(value: string): Record<RightsFlag, boolean> {
  const wanted = value === "none" ? [] : value.split(",").map(s => s.trim()).filter(s => s !== "");
  for (const f of wanted) if (!(RIGHTS_FLAGS as readonly string[]).includes(f)) throw new Error("Unknown permission " + f + ".");
  return Object.fromEntries(RIGHTS_FLAGS.map(f => [f, wanted.includes(f)])) as Record<RightsFlag, boolean>;
}

const optional = (flags: Map<string, string>, name: string): string | null => flags.get(name) ?? null;

export async function runFundamentalsCommand(db: Database, command: string, flags: Map<string, string>, h: CliHelpers): Promise<boolean> {
  if (!command.startsWith("fi:")) return false;
  const repo = new FundamentalsRepository(db);
  const iso = (name: string): string => new Date(h.isoMs(h.required(flags, name), "--" + name)).toISOString();
  const optIso = (name: string): string | null => (flags.get(name) === undefined ? null : iso(name));
  switch (command) {
    case "fi:status":
      h.print(await repo.status());
      return true;
    case "fi:source-register":
      h.print(await repo.registerSource({ sourceId: h.required(flags, "source-id"), displayName: h.required(flags, "name"),
        sourceClass: oneOfFlag<SourceClass>(h.required(flags, "class"), SOURCE_CLASSES, "class"), homepageUrl: optional(flags, "homepage") }));
      return true;
    case "fi:rights-record": {
      const maxExcerpt = flags.get("max-excerpt-chars");
      const retention = flags.get("retention-days");
      const version = await repo.recordRights({
        sourceId: h.required(flags, "source-id"), status: oneOfFlag(h.required(flags, "status"), ["APPROVED", "SUSPENDED", "REVOKED"] as const, "status"),
        effectiveAt: iso("effective-at"), expiresAt: iso("expires-at"), revokedAt: optIso("revoked-at"), permissions: permissionsOf(h.required(flags, "permissions")),
        attributionText: optional(flags, "attribution"), maxExcerptChars: maxExcerpt === undefined ? 0 : Number(maxExcerpt),
        retentionDays: retention === undefined ? null : Number(retention), termsReference: h.required(flags, "terms-reference"),
        termsEvidenceSha256: sha256File(h.required(flags, "terms-file")), reviewer: h.required(flags, "reviewer"), reviewNotes: optional(flags, "notes")
      });
      h.print({ sourceId: flags.get("source-id"), version, note: "Recording rights does not enable the source; run fi:source-enable separately." });
      return true;
    }
    case "fi:source-enable": {
      const enabled = oneOfFlag(h.required(flags, "enabled"), ["true", "false"] as const, "enabled") === "true";
      h.print(await repo.setSourceEnabled(h.required(flags, "source-id"), enabled, h.actor));
      return true;
    }
    case "fi:asset-register":
      await repo.registerAsset({ assetId: h.required(flags, "asset-id"), symbol: h.required(flags, "symbol"), name: h.required(flags, "name"),
        chainId: optional(flags, "chain"), contractAddress: optional(flags, "contract"),
        identityStatus: oneOfFlag(h.required(flags, "identity"), ["VERIFIED", "AMBIGUOUS", "UNVERIFIED"] as const, "identity"),
        identityEvidence: h.required(flags, "evidence"), reviewer: h.actor });
      h.print({ assetId: flags.get("asset-id"), status: "registered" });
      return true;
    case "fi:alias-add":
      h.print({ aliasId: await repo.addAlias({ assetId: h.required(flags, "asset-id"), alias: h.required(flags, "alias"),
        aliasType: oneOfFlag(h.required(flags, "type"), ["TICKER", "NAME", "EXCHANGE_SYMBOL", "CONTRACT", "LEGACY_SYMBOL"] as const, "type"),
        validFrom: optIso("valid-from"), validTo: optIso("valid-to") }) });
      return true;
    case "fi:alias-retire":
      await repo.retireAlias({ aliasId: h.required(flags, "alias-id"), retiredAt: iso("retired-at"), reason: h.required(flags, "reason"), evidenceUrl: h.required(flags, "evidence-url") });
      h.print({ aliasId: flags.get("alias-id"), status: "retired" });
      return true;
    case "fi:crosswalk-add": {
      const marketId = Number(h.required(flags, "market-id"));
      if (!Number.isInteger(marketId) || marketId <= 0) throw new Error("--market-id must be a positive integer (vie.scan_markets.market_id).");
      h.print({ crosswalkId: await repo.addCrosswalk({ assetId: h.required(flags, "asset-id"), marketId,
        relationship: oneOfFlag(h.required(flags, "relationship"), ["SAME_ASSET_SPOT", "SAME_ASSET_PERPETUAL"] as const, "relationship"),
        verificationStatus: oneOfFlag(flags.get("status") ?? "VERIFIED", ["VERIFIED", "REJECTED"] as const, "status"),
        evidenceUrl: h.required(flags, "evidence-url"), evidenceSha256: sha256File(h.required(flags, "evidence-file")), reviewer: h.actor,
        validFrom: iso("valid-from"), validTo: optIso("valid-to") }) });
      return true;
    }
    case "fi:crosswalk-retire":
      await repo.retireCrosswalk({ crosswalkId: h.required(flags, "crosswalk-id"), reason: h.required(flags, "reason"), evidenceUrl: h.required(flags, "evidence-url"),
        evidenceSha256: sha256File(h.required(flags, "evidence-file")), reviewer: h.actor });
      h.print({ crosswalkId: flags.get("crosswalk-id"), status: "retired" });
      return true;
    case "fi:link-event": {
      const version = Number(h.required(flags, "version"));
      const observations = h.required(flags, "observations").split(",").map(s => s.trim()).filter(s => s !== "");
      const input = { eventId: h.required(flags, "event-id"), eventVersion: version, assetId: h.required(flags, "asset-id"),
        relationship: oneOfFlag(h.required(flags, "relationship"), ["DIRECT", "INDIRECT", "SPECULATIVE"] as const, "relationship"),
        mechanism: h.required(flags, "mechanism"), confidence: oneOfFlag(h.required(flags, "confidence"), ["HIGH", "MEDIUM", "LOW"] as const, "confidence") };
      h.print(await repo.linkEventAsset({ ...input, evidenceObservationIds: observations,
        fingerprint: eventAssetLinkFingerprint({ ...input, evidenceObservationIds: observations }) }));
      return true;
    }
    case "fi:ingest":
      h.print(await ingestOfficialSource(repo, h.required(flags, "source-id"), (url, init) => fetch(url, init)));
      return true;
    case "fi:investigate-surges": {
      const since = flags.get("since") === undefined ? new Date(Date.now() - 7 * 86_400_000).toISOString() : iso("since");
      const limit = Number(flags.get("limit") ?? "20");
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("--limit must be 1–200.");
      h.print({ label: "RETROSPECTIVE CONTEXT — causality NOT_ESTABLISHED, direction NOT_INFERRED; not a signal",
        ...(await investigatePendingSurges(repo, { limit, sinceIso: since })) });
      return true;
    }
    case "fi:event-studies": {
      const timeframe = oneOfFlag(flags.get("timeframe") ?? "", ["5m", "15m", "1h"] as const, "timeframe");
      const int = (name: string, dflt: number, lo: number, hi: number): number => {
        const v = Number(flags.get(name) ?? String(dflt));
        if (!Number.isInteger(v) || v < lo || v > hi) throw new Error("--" + name + " must be " + lo + "–" + hi + ".");
        return v;
      };
      h.print({ label: "RESEARCH ONLY — event studies are not signals, are never published, and do not establish causality",
        ...(await runPendingEventStudies(repo, { timeframe, preBars: int("pre-bars", 24, 3, 500), postBars: int("post-bars", 12, 3, 500), limit: int("limit", 10, 1, 50) })) });
      return true;
    }
    case "fi:forecast-evaluate": {
      const file = flags.get("samples-file");
      const model = flags.get("model-version");
      const method = flags.get("methodology-version");
      if (file === undefined || model === undefined || method === undefined) throw new Error("--samples-file, --model-version and --methodology-version are required.");
      const samples = JSON.parse(readFileSync(file, "utf8")) as ForecastSample[];
      if (!Array.isArray(samples)) throw new Error("--samples-file must hold a JSON array of samples.");
      const policies = (flags.get("policies") ?? "").split(",").filter(x => x !== "").map(x => {
        const [sourceId, v] = x.split(":");
        if (sourceId === undefined || v === undefined || !Number.isInteger(Number(v))) throw new Error("--policies entries are source:version.");
        return { sourceId, version: Number(v) };
      });
      const evaluation = evaluateForecastResearch({ modelVersion: model, methodologyVersion: method, evaluatedAt: new Date().toISOString(), samples });
      const stored = await repo.recordForecastEvaluation(evaluation, samples, policies);
      h.print({ label: "FORECAST RESEARCH — NOT_RELEASED; not a signal, never published", ...stored,
        targets: evaluation.targets.map(t => ({ target: t.target, samples: t.sampleCount, clusters: t.independentEventClusters, reviewStatus: t.reviewStatus, brierSkillScore: t.brierSkillScore })) });
      return true;
    }
    case "fi:fail-stale-runs":
      h.print({ closed: await repo.failStaleRuns(Number(flags.get("older-than-minutes") ?? "30")) });
      return true;
    default:
      return false;
  }
}
