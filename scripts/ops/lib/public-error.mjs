// The repository is public, so its Actions logs are public. PostgreSQL client tools print row data in their errors
// (a failed COPY quotes the offending line in CONTEXT; DETAIL shows key values; type errors quote the input value).
// Only error lines reach the log, with every quoted or keyed value removed and the password masked.
export function redactPublic(text, secrets = []) {
  let s = String(text);
  for (const v of secrets) if (v) s = s.split(v).join("***");
  return s
    .replace(/"[^"\n]*"/gu, '"…"')
    .replace(/'[^'\n]*'/gu, "'…'")
    .replace(/=\([^)\n]*\)/gu, "=(…)");
}

export function publicToolError(name, code, stderr, secrets = []) {
  const lines = String(stderr).split(/\r?\n/u)
    .filter(l => /\b(error|fatal|could not|failed)\b/iu.test(l) && !/^\s*(CONTEXT|DETAIL|LINE \d+|QUERY|HINT|STATEMENT):/u.test(l) && !/^\s*COPY\b/u.test(l))
    .map(l => redactPublic(l, secrets).slice(0, 200));
  return name + " exited " + code + (lines.length ? ": " + lines.slice(0, 3).join(" | ") : " (no error line)");
}
