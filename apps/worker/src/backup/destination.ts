import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Provider-independent backup destination. Only a local/test directory is
 * implemented; an approved off-site destination (object storage with
 * versioning/immutability) implements the same contract later. Artifacts are
 * written to a temporary name and atomically promoted only after
 * verification; existing artifacts are never overwritten.
 */
export interface BackupDestination {
  readonly uri: string;
  /** Promote a verified local file to the final artifact name (atomic; refuses to overwrite). */
  promote(localFile: string, name: string): Promise<string>;
  writeManifest(name: string, json: string): Promise<string>;
  /** Fetch an artifact to a local path. */
  fetch(name: string, localFile: string): Promise<void>;
  readManifest(name: string): Promise<string>;
  list(): Promise<readonly string[]>;
}

export class LocalDirectoryDestination implements BackupDestination {
  public readonly uri: string;
  public constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.uri = "file://" + path.resolve(dir);
  }

  private target(name: string): string {
    if (!/^[a-z0-9.-]{8,120}$/u.test(name)) throw new Error("Invalid artifact name.");
    return path.join(this.dir, name);
  }

  public async promote(localFile: string, name: string): Promise<string> {
    const final = this.target(name);
    if (existsSync(final)) throw new Error("Refusing to overwrite existing artifact " + name);
    const staging = final + ".partial";
    copyFileSync(localFile, staging);
    renameSync(staging, final);
    return this.uri + "/" + name;
  }

  public async writeManifest(name: string, json: string): Promise<string> {
    const final = this.target(name);
    if (existsSync(final)) throw new Error("Refusing to overwrite existing manifest " + name);
    writeFileSync(final + ".partial", json, { mode: 0o600 });
    renameSync(final + ".partial", final);
    return this.uri + "/" + name;
  }

  public async fetch(name: string, localFile: string): Promise<void> {
    copyFileSync(this.target(name), localFile);
  }

  public async readManifest(name: string): Promise<string> {
    return readFileSync(this.target(name), "utf8");
  }

  public async list(): Promise<readonly string[]> {
    return readdirSync(this.dir).filter(f => !f.endsWith(".partial")).sort();
  }

  /** Rotation only: delete a promoted artifact or manifest. Returns false when it was already gone. */
  public async remove(name: string): Promise<boolean> {
    const f = this.target(name);
    if (!existsSync(f)) return false;
    rmSync(f);
    return true;
  }

  /** Remove leftover partial files from an interrupted run (never a promoted artifact). */
  public cleanPartials(): number {
    let n = 0;
    for (const f of readdirSync(this.dir)) if (f.endsWith(".partial")) { rmSync(path.join(this.dir, f), { force: true }); n += 1; }
    return n;
  }
}
