import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type Git, sameAsBlob } from "./git.ts";
import { UserError } from "./project.ts";
import { SEVERITIES } from "./rules.ts";

const DIR = ".productionize";
export const FINDING_ID = /^[a-z0-9][a-z0-9-]{2,90}$/;

const proofSchema = z.object({
  result: z.enum(["proven", "weak", "not_proven", "inconclusive"]),
  detail: z.string(),
  test_file: z.string(),
  test_name: z.string(),
  test_hash: z.string(),
  /** Hash of each fixed file when the proof ran. Null means the fix deleted it. */
  files: z.record(z.string(), z.string().nullable()),
  /** Changed lines that the tests of this proof do not need, as path:first-last. */
  untested: z.array(z.string()).optional(),
  at: z.string(),
});
export type Proof = z.infer<typeof proofSchema>;

const findingSchema = z.object({
  schema: z.literal(1),
  id: z.string().regex(FINDING_ID),
  source: z.enum(["scan", "review"]),
  rule: z.string().optional(),
  title: z.string(),
  trigger: z.string(),
  outcome: z.string(),
  severity: z.enum(SEVERITIES),
  files: z.array(z.string()),
  line: z.number().optional(),
  status: z.enum(["candidate", "open", "fixed_unproven", "needs_human", "dismissed"]),
  reason: z.string().optional(),
  recommendation: z.string().optional(),
  proof: proofSchema.optional(),
});
export type Finding = z.infer<typeof findingSchema>;

const startSchema = z.object({
  schema: z.literal(1),
  base: z.string().regex(/^[0-9a-f]{40,64}$/),
  started_at: z.string(),
  /** Files that already differed from the base. Null means already deleted. */
  dirty: z.record(z.string(), z.string().nullable()),
});
export type Start = z.infer<typeof startSchema>;

/** Hash that does not depend on a checkout's line endings. */
export const hashOf = (bytes: Buffer) => createHash("sha256").update(bytes.toString("latin1").replaceAll("\r\n", "\n"), "latin1").digest("hex");

export function hashFile(root: string, rel: string): string | null {
  try {
    return hashOf(readFileSync(join(root, rel)));
  } catch {
    return null;
  }
}

/** True while the test and the fixed files are the ones the proof ran with. */
export const isFresh = (root: string, proof: Proof) =>
  hashFile(root, proof.test_file) === proof.test_hash && Object.entries(proof.files).every(([rel, hash]) => hashFile(root, rel) === hash);

/** Changed lines that no current proof needs. Says nothing about a file with a proof that was never taken apart. */
export function untestedLines(root: string, findings: Finding[]): string[] {
  const proofs = findings.flatMap(({ proof }) => (proof?.result === "proven" && isFresh(root, proof) ? [proof] : []));
  const lines = new Set(proofs.flatMap((proof) => proof.untested ?? []));
  return [...lines].filter((where) => proofs.every((proof) => !Object.hasOwn(proof.files, where.slice(0, where.lastIndexOf(":"))) || proof.untested?.includes(where))).sort();
}

/**
 * One small file per finding, so that two branches rarely conflict and any session can carry on.
 * Findings are meant to be committed. The start of the run is local to one checkout.
 */
export class Ledger {
  readonly #root: string;
  readonly #base: string | undefined;
  /** With a base, new results stay in memory: a check in CI, or the same command on a laptop, changes no file. */
  readonly #unsaved = new Map<string, Finding>();

  /** With a base commit, compares with that commit and ignores the saved start. For CI. */
  constructor(root: string, base?: string) {
    this.#root = root;
    this.#base = base;
  }

  /** The commit to compare with in CI. Undefined in a local run, which has a saved start. */
  get base(): string | undefined {
    return this.#base;
  }

  #dir(...parts: string[]): string {
    const path = join(this.#root, DIR, ...parts);
    // A repository could plant a link here to make us write somewhere else.
    for (const step of [join(this.#root, DIR), path]) {
      const stat = lstatSync(step, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw new UserError(`${DIR} must be a normal folder. Remove the file or link and try again.`);
      if (!stat) mkdirSync(step);
    }
    return path;
  }

  #write(dir: string, name: string, data: string | Buffer): void {
    const temp = join(dir, `.${name}.${process.pid}.tmp`);
    writeFileSync(temp, data);
    for (let attempt = 1; ; attempt++) {
      try {
        return renameSync(temp, join(dir, name));
      } catch (error) {
        // Virus scanners and OneDrive hold files open for a moment on Windows.
        if (attempt === 10 || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) {
          rmSync(temp, { force: true });
          throw error;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * attempt);
      }
    }
  }

  #read<T>(path: string, schema: z.ZodType<T>): T {
    const name = path.slice(this.#root.length + 1);
    if (lstatSync(path).isSymbolicLink()) throw new UserError(`${name} is a link. Remove it and try again.`);
    const text = readFileSync(path, "utf8");
    if (/^(<<<<<<<|>>>>>>>)/m.test(text)) throw new UserError(`${name} has merge conflict markers. Resolve them and try again.`);
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new UserError(`${name} is not valid JSON. Restore it from git, or delete it and record the finding again.`);
    }
    if (typeof data === "object" && data !== null && "schema" in data && typeof data.schema === "number" && data.schema > 1) {
      throw new UserError(`${name} was written by a newer version of productionize. Update the server.`);
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new UserError(`${name} is not a valid record: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}`);
    return parsed.data;
  }

  all(): Finding[] {
    const dir = join(this.#root, DIR, "findings");
    if (!lstatSync(dir, { throwIfNoEntry: false })) return [];
    this.#dir("findings");
    return readdirSync(dir).filter((name) => name.endsWith(".json") && !name.startsWith(".")).sort().map((name) => {
      const finding = this.#read(join(dir, name), findingSchema);
      if (name !== `${finding.id}.json`) throw new UserError(`${DIR}/findings/${name} holds a different ID. Restore it from git.`);
      return this.#unsaved.get(finding.id) ?? finding;
    });
  }

  get(id: string): Finding {
    const finding = FINDING_ID.test(id) ? this.all().find((f) => f.id === id) : undefined;
    if (!finding) throw new UserError(`No finding with ID "${id}". check_gate lists the IDs.`);
    return finding;
  }

  save(finding: Finding): void {
    if (this.#base) return void this.#unsaved.set(finding.id, finding);
    this.#write(this.#dir("findings"), `${finding.id}.json`, JSON.stringify(findingSchema.parse(finding), null, 2) + "\n");
  }

  /** The state the work started from. Taken once, so that moving HEAD cannot hide a change. */
  start(git: Git, files: string[], restart = false): Start {
    if (this.#base) return { schema: 1, base: this.#base, started_at: "", dirty: {} };
    const path = join(this.#root, DIR, "run.json");
    if (!restart && lstatSync(path, { throwIfNoEntry: false })) return this.#read(path, startSchema);
    const base = git.commit();
    if (!base) throw new UserError("The repository has no commits. Commit the starting point first, so that fixes can be compared with it.");
    const local = this.#dir("local");
    const dirty: Start["dirty"] = {};
    const tree = git.tree(base);
    const present = new Set(files);
    for (const rel of tree.keys()) if (!present.has(rel) || !lstatSync(join(this.#root, rel), { throwIfNoEntry: false })) dirty[rel] = null;
    for (const rel of files) {
      const stat = lstatSync(join(this.#root, rel), { throwIfNoEntry: false });
      if (!stat?.isFile() || rel.startsWith(DIR + "/") || stat.size > 5 * 1024 * 1024) continue;
      const bytes = readFileSync(join(this.#root, rel));
      const blob = tree.get(rel);
      if (blob && sameAsBlob(bytes, blob)) continue;
      dirty[rel] = hashOf(bytes);
      this.#write(local, dirty[rel], bytes);
    }
    const start: Start = { schema: 1, base, started_at: new Date().toISOString(), dirty };
    this.#write(this.#dir(), ".gitignore", "run.json\nlocal/\n*.tmp\n");
    this.#write(this.#dir(), "run.json", JSON.stringify(start, null, 2) + "\n");
    return start;
  }

  /** A record of its own, such as the rehearsal. Null when there is none. */
  record<T>(name: "audit" | "rehearsal", schema: z.ZodType<T>): T | null {
    const path = join(this.#root, DIR, name + ".json");
    return lstatSync(path, { throwIfNoEntry: false }) ? this.#read(path, schema) : null;
  }

  keep(name: "audit" | "rehearsal", data: unknown): void {
    this.#write(this.#dir(), name + ".json", JSON.stringify(data, null, 1) + "\n");
  }

  hasStart(): boolean {
    return this.#base !== undefined || lstatSync(join(this.#root, DIR, "run.json"), { throwIfNoEntry: false }) !== undefined;
  }

  /** A file as it was at the start, or null when it did not exist. */
  original(git: Git, start: Start, tree: Map<string, string>, rel: string): Buffer | null {
    if (Object.hasOwn(start.dirty, rel)) {
      const hash = start.dirty[rel];
      return hash ? readFileSync(join(this.#root, DIR, "local", hash)) : null;
    }
    const blob = tree.get(rel);
    return blob ? git.blob(blob) : null;
  }
}
