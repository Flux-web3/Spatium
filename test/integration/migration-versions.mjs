// The expected migration list is read from db/migrations instead of being
// hard-coded, so adding a migration does not make the runner tests stale.
// The loader itself enforces contiguous numbering from 001.
import { readdirSync } from "node:fs";

export function migrationVersions(directory) {
  return readdirSync(directory)
    .filter(name => /^\d{3}_[a-z0-9_]+\.up\.sql$/u.test(name))
    .sort()
    .map(name => name.replace(/\.up\.sql$/u, ""));
}
