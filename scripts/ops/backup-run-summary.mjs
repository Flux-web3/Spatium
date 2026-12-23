#!/usr/bin/env node
// Print a safe summary of a backup or restore-test run for the PUBLIC workflow log, and keep the full output for
// the owner in an encrypted diagnostics file.
//
// The repository is public, so anyone can read its workflow logs. Raw PostgreSQL errors, stderr and restore-check
// details can name hosts, users, databases or connection parameters, so none of them is ever printed. Only
// allowlisted fields whose values match strict patterns are printed. Anything else is reported as withheld, with
// its size. The full JSON and stderr are written to <dir>/<kind>.diagnostics.json, which
// encrypt-backup-sidecars.mjs then encrypts before upload.
//
//   node scripts/ops/backup-run-summary.mjs <backup|restore> <result.json> <stderr-file> [<diagnostics-dir>]
// Always exits 0: the calling step decides success or failure; this script only reports.
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const WORD = /^[a-z][a-z_]{0,31}$/u; // status / result values such as "completed", "skipped_concurrent"
const BACKUP_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/u;
const CHECK_NAME = /^[a-z][a-z0-9_]{0,63}$/u;
const MAX_CHECKS = 50;

const safe = (value, pattern) => (typeof value === "string" && pattern.test(value) ? value : value == null ? null : "withheld");
const lineCount = text => (text ? text.split("\n").filter(line => line.trim() !== "").length : 0);

/** Build the public summary. Pure: no I/O. `json` is the parsed result (or null); `rawJson` and `stderr` are text. */
export function summarize(kind, json, rawJson, stderr) {
  const out = { kind };
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    out.output = rawJson ? "unparseable (" + rawJson.length + " bytes withheld)" : "missing";
  } else if (kind === "backup") {
    out.status = safe(json.status, WORD);
    out.backupId = safe(json.backupId, BACKUP_ID);
    out.error = json.error ? "present (" + String(json.error).length + " chars withheld)" : null;
  } else {
    out.backupId = safe(json.backupId, BACKUP_ID);
    out.result = safe(json.result, WORD);
    const checks = json.checks && typeof json.checks === "object" ? Object.entries(json.checks) : [];
    const failed = checks.filter(([, c]) => !(c && c.ok === true)).map(([name]) => name);
    const named = failed.filter(name => CHECK_NAME.test(name));
    out.checks = { total: checks.length, failed: failed.length };
    out.failedChecks = named.slice(0, MAX_CHECKS);
    if (named.length < failed.length) out.unnamedFailedChecks = failed.length - named.length;
    out.checkDetails = checks.length ? "withheld" : null;
  }
  out.stderr = stderr ? lineCount(stderr) + " lines withheld" : "empty";
  return out;
}

const readText = file => (file && existsSync(file) && statSync(file).isFile() ? readFileSync(file, "utf8") : "");

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [kind, jsonFile, stderrFile, diagnosticsDir] = process.argv.slice(2);
  if (kind !== "backup" && kind !== "restore") {
    console.log("::error::usage: backup-run-summary.mjs <backup|restore> <result.json> <stderr-file> [<diagnostics-dir>]");
    process.exit(0);
  }
  try {
    const rawJson = readText(jsonFile);
    const stderr = readText(stderrFile);
    let json = null;
    try { json = rawJson ? JSON.parse(rawJson) : null; } catch { json = null; }
    console.log(JSON.stringify(summarize(kind, json, rawJson, stderr)));
    if (diagnosticsDir && existsSync(diagnosticsDir) && (rawJson || stderr)) {
      writeFileSync(path.join(diagnosticsDir, kind + ".diagnostics.json"), JSON.stringify({ kind, result: json ?? rawJson, stderr }, null, 2));
      console.log("full " + kind + " output kept in the encrypted artifact (" + kind + ".diagnostics.json)");
    }
  } catch (error) {
    // Never echo the error itself: it may quote the file contents.
    console.log("::warning::summary unavailable (" + (error && error.name ? error.name : "error") + ")");
  }
}
