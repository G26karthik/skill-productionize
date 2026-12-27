import { createHash } from "node:crypto";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import type { Gate, Judged } from "./gate.ts";
import type { Finding } from "./ledger.ts";
import { fileInside, readSource, UserError } from "./project.ts";
import type { Severity } from "./rules.ts";

/*
 * SARIF is the common format of code scanners. Reading it lets the tools that are good at secrets, dependencies and
 * workflows do their part. Writing it lets a code host show our findings on the lines they are about.
 */

const MAX_RESULTS = 500;
const LEVELS: Record<string, Severity> = { error: "high", warning: "medium", note: "low", none: "low" };

export interface Imported {
  findings: Finding[];
  /** Results that name no file in this project. */
  outside: number;
  /** Results over the limit. */
  left_out: number;
}

/** Turns scanner results into candidates. Their messages are text from elsewhere and may hold secrets, so only names and places are kept. */
export function readSarif(root: string, text: string): Imported {
  let runs: any[];
  try {
    // PowerShell writes a byte order mark first.
    const log = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    if (log.version !== "2.1.0" || !Array.isArray(log.runs)) throw new Error();
    runs = log.runs;
  } catch {
    throw new UserError("This is not a SARIF 2.1.0 file.");
  }
  const found = new Map<string, Finding>();
  const seen = new Map<string, number>();
  const linesOf = new Map<string, string[] | null>();
  let outside = 0;
  let leftOut = 0;
  for (const run of runs) {
    const tool = plain(run?.tool?.driver?.name, "scanner");
    const rules: any[] = Array.isArray(run?.tool?.driver?.rules) ? run.tool.driver.rules : [];
    for (const result of Array.isArray(run?.results) ? run.results : []) {
      if (typeof result !== "object" || result === null) continue;
      if ((result.kind ?? "fail") !== "fail" || result.suppressions?.length > 0 || result.baselineState === "absent") continue;
      const rule = rules[result.ruleIndex ?? result.rule?.index] ?? rules.find((r) => r?.id === result.ruleId);
      const id0 = plain(result.ruleId ?? result.rule?.id ?? rule?.id, "unnamed-rule");
      const name = id0.startsWith(tool + "/") ? id0.slice(tool.length + 1) : id0;
      const help = typeof rule?.helpUri === "string" && /^https:\/\/[\w./#-]{1,200}$/.test(rule.helpUri) ? rule.helpUri : "the documentation of this rule";
      const place = result.locations?.[0]?.physicalLocation;
      const file = inProject(root, place?.artifactLocation?.uri);
      if (!file) {
        outside++;
        continue;
      }
      const line = Number.isInteger(place.region?.startLine) && place.region.startLine > 0 ? place.region.startLine : 1;
      if (!linesOf.has(file)) {
        const source = readSource(root, file);
        linesOf.set(file, "text" in source ? source.text.split("\n") : null);
      }
      const lines = linesOf.get(file);
      const code = lines ? (lines[line - 1] ?? "").trim().replace(/\s+/g, " ") : String(line);
      const key = [tool, name, file, code].join("|");
      const occurrence = (seen.get(key) ?? 0) + 1;
      seen.set(key, occurrence);
      if (found.size >= MAX_RESULTS) {
        leftOut++;
        continue;
      }
      const slug = (tool + "-" + name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-/, "").slice(0, 70).replace(/-$/, "");
      const id = slug + "-" + createHash("sha256").update(key + "|" + occurrence).digest("hex").slice(0, 8);
      found.set(id, {
        schema: 1, id, source: "review", rule: tool + "/" + name, title: name + " (" + tool + ")", severity: severityOf(result, rule), files: [file], line, status: "candidate",
        trigger: "Reported by " + tool + ". Not judged yet.", outcome: "See " + help + ".",
      });
    }
  }
  return { findings: [...found.values()], outside, left_out: leftOut };
}

/** A name from another tool, cut down to what a rule name needs. */
const plain = (value: unknown, otherwise: string) => (typeof value === "string" && value.replace(/[^\w.:/@-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80)) || otherwise;

function severityOf(result: any, rule: any): Severity {
  // GitHub's convention for security rules: a number from 0 to 10.
  const score = Number(rule?.properties?.["security-severity"]);
  if (score > 0) return score >= 9 ? "critical" : score >= 7 ? "high" : score >= 4 ? "medium" : "low";
  const level = String(result.level ?? rule?.defaultConfiguration?.level ?? "warning");
  return Object.hasOwn(LEVELS, level) ? LEVELS[level]! : "medium";
}

function inProject(root: string, uri: unknown): string | null {
  if (typeof uri !== "string") return null;
  try {
    return fileInside(root, uri.startsWith("file:") ? fileURLToPath(uri) : posix.normalize(decodeURIComponent(uri))).rel;
  } catch {
    return null;
  }
}

const SHOWN = new Set<Judged["state"]>(["unjudged", "open", "needs_human", "unproven", "stale_proof"]);

/** The findings that still need someone, with the fields GitHub code scanning asks for. `prefix` is the project's folder in the repository. */
export function writeSarif(gate: Gate, version: string, prefix = ""): string {
  const shown = gate.findings.filter((f) => SHOWN.has(f.state));
  const ruleOf = (f: Judged) => /^(.+)-[0-9a-f]{8}$/.exec(f.id)?.[1] ?? f.id;
  const levels: Record<Severity, string> = { critical: "error", high: "error", medium: "warning", low: "note" };
  const rules = [...new Map(shown.map((f) => [ruleOf(f), f]))].map(([id, f]) => ({
    id, shortDescription: { text: f.title }, fullDescription: { text: f.outcome }, help: { text: f.advice ?? f.outcome }, defaultConfiguration: { level: levels[f.severity] },
  }));
  const results = shown.map((f) => ({
    ruleId: ruleOf(f), level: levels[f.severity], message: { text: f.title + ". " + f.outcome + (f.blocks ? " This finding " + f.blocks + "." : "") },
    locations: [{ physicalLocation: { artifactLocation: { uri: (prefix + f.files[0]!).split("/").map(encodeURIComponent).join("/") }, region: { startLine: f.line ?? 1, startColumn: 1, endLine: f.line ?? 1, endColumn: 2 } } }],
    partialFingerprints: { "productionize/v1": f.id },
  }));
  return JSON.stringify({
    $schema: "https://json.schemastore.org/sarif-2.1.0.json", version: "2.1.0",
    runs: [{ tool: { driver: { name: "productionize", version, informationUri: "https://github.com/G26karthik/skill-productionize", rules } }, results }],
  }, null, 2);
}
