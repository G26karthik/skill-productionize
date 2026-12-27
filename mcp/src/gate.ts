import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Git } from "./git.ts";
import { type Finding, hashOf, isFresh, type Ledger, untestedLines } from "./ledger.ts";
import { isSource, isTest } from "./project.ts";
import { languageOf, ruleById } from "./rules.ts";
import { listFiles, scan } from "./scan.ts";

export const STATES = ["proven", "settled_by_scan", "unproven", "stale_proof", "open", "unjudged", "needs_human", "dismissed"] as const;
export type State = (typeof STATES)[number];

export interface Judged {
  id: string;
  title: string;
  severity: Finding["severity"];
  state: State;
  files: string[];
  note: string;
}
export interface Gate {
  /** Never "ready": the server can check evidence, not whether anything was missed. */
  gate: "passed" | "blocked" | "incomplete";
  counts: Partial<Record<State, number>>;
  blockers: string[];
  gaps: string[];
  findings: Judged[];
  /** Changed files that no finding mentions. */
  unexplained_changes: string[];
  /** Deleted tests, dropped assertions and new suppressions. */
  weakened_checks: string[];
  /** Changed lines that no proof needs. Told, but not held against the gate. */
  untested_lines: string[];
}

const SUPPRESSION =
  /#\[(?:ignore|allow\()|@(?:Disabled|Ignore)\b|\[Ignore\b|\bSkip\s*=\s*"|\bmarkTest(?:Skipped|Incomplete)\b|@phpstan-ignore|rubocop:disable|#pragma warning disable|#\s*noqa|#\s*type:\s*ignore|#\s*nosec|pragma:\s*no cover|eslint-disable|@ts-(?:ignore|nocheck|expect-error)|\/\/\s*nolint|NOSONAR|@SuppressWarnings|\b(?:it|test|describe)\.(?:skip|todo)\b|\bx(?:it|describe)\(|unittest\.skip|pytest\.(?:mark\.)?(?:skip|xfail)|\bt\.Skip\w*\(|\|\|\s*true\b|continue-on-error:\s*true/;
const ASSERTION = /\b[aA]ssert\w*\b|\bt\.(?:Error|Fatal)f?\(|\.Should\(|\bmust_\w+|\bexpect\s*\(|\brequire\.\w+\(/g;

function judge(finding: Finding, live: Set<string>, root: string): [State, string] {
  const { proof, status } = finding;
  if (status === "dismissed") return ["dismissed", finding.reason ?? ""];
  if (status === "needs_human") return ["needs_human", finding.recommendation ?? finding.reason ?? ""];
  if (proof?.result === "proven") {
    return isFresh(root, proof) ? ["proven", `${proof.test_file}: ${proof.test_name}`] : ["stale_proof", "The code or the test changed after the proof. Run prove_fix again."];
  }
  const rule = finding.rule ? ruleById.get(finding.rule) : undefined;
  if (finding.source === "scan" && !live.has(finding.id)) {
    if (rule?.scanSettles && finding.files.some((rel) => existsSync(join(root, rel)))) return ["settled_by_scan", "The defect was the pattern itself, and it is gone."];
    if (status !== "fixed_unproven") return ["unproven", "The pattern is gone, but nothing shows that the behaviour is right."];
  }
  if (status === "fixed_unproven") return ["unproven", [finding.reason, proof && `Last proof attempt: ${proof.detail}`].filter(Boolean).join(" ")];
  if (status === "candidate") return ["unjudged", "Read the code, then record it as open, needs_human or dismissed."];
  return ["open", proof ? `Last proof attempt: ${proof.detail}` : ""];
}

export function checkGate(root: string, git: Git | null, ledger: Ledger): Gate {
  const current = scan(root, git);
  const live = new Set(current.matches.keys());
  const recorded = ledger.all();
  const findings = recorded.map((finding): Judged => {
    const [state, note] = judge(finding, live, root);
    return { id: finding.id, title: finding.title, severity: finding.severity, state, files: finding.files, note };
  });
  const known = new Set(recorded.map((finding) => finding.id));
  for (const { id, title, severity, file, line } of current.candidates) {
    if (!known.has(id)) findings.push({ id, title, severity, state: "unjudged", files: [file], note: `New since the last scan_repo, line ${line}.` });
  }

  const unexplained: string[] = [];
  const weakened: string[] = [];
  const gaps: string[] = [];
  if (!git) gaps.push("This is not a git repository, so changes and tests could not be compared with the start.");
  else if (!ledger.hasStart()) gaps.push("No starting point was recorded, so changes could not be checked. Run scan_repo before changing code.");
  else {
    const files = listFiles(root, git);
    const start = ledger.start(git, files);
    const tree = git.tree(start.base);
    const explained = new Set(recorded.filter((f) => f.status !== "candidate").flatMap((f) => [...f.files, f.proof?.test_file ?? ""]));
    for (const rel of new Set([...files, ...tree.keys()])) {
      if (rel.startsWith(".productionize/") || rel === "PRODUCTION_CHANGES.md") continue;
      const stat = lstatSync(join(root, rel), { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.size > 5 * 1024 * 1024)) continue;
      const now = stat ? readFileSync(join(root, rel)) : null;
      const original = ledger.original(git, start, tree, rel);
      if ((now && hashOf(now)) === (original && hashOf(original))) continue;
      if (!explained.has(rel) && !isTest(rel)) unexplained.push(rel);
      if (!now) {
        if (isTest(rel)) weakened.push(`${rel}: test file deleted`);
        continue;
      }
      if (languageOf(rel) === "other" || !isSource(rel)) continue;
      const before = original?.toString("utf8") ?? "";
      const after = now.toString("utf8");
      const old = new Set(before.split(/\r?\n/).map((line) => line.trim()));
      after.split(/\r?\n/).forEach((line, index) => {
        if (SUPPRESSION.test(line) && !old.has(line.trim())) weakened.push(`${rel}:${index + 1}: new skip or suppression`);
      });
      const lost = (before.match(ASSERTION)?.length ?? 0) - (after.match(ASSERTION)?.length ?? 0);
      if (isTest(rel) && lost > 0) weakened.push(`${rel}: ${lost} fewer assertions`);
    }
  }

  const counts: Gate["counts"] = {};
  for (const { state } of findings) counts[state] = (counts[state] ?? 0) + 1;
  const serious = (f: Judged) => f.severity === "critical" || f.severity === "high";
  const blockers = [
    ...findings.filter((f) => f.state === "unjudged").map((f) => `${f.id} is not judged yet (${f.files[0]})`),
    ...findings.filter((f) => f.state === "stale_proof").map((f) => `${f.id} changed after it was proven`),
    ...findings.filter((f) => f.state === "open" && serious(f)).map((f) => `${f.id} is ${f.severity} and still open`),
    ...findings.filter((f) => f.state === "needs_human" && serious(f)).map((f) => `${f.id} is ${f.severity} and waits for a person`),
    ...findings.filter((f) => f.state === "dismissed" && serious(f)).map((f) => `${f.id} is ${f.severity} and was dismissed; a person should confirm that`),
    ...weakened,
  ];
  if (current.incomplete) gaps.push(`The scan did not cover everything: ${current.incomplete}.`);
  if (counts.unproven) gaps.push(`${counts.unproven} fix(es) have no proof.`);
  if (counts.open && !blockers.some((b) => b.endsWith("still open"))) gaps.push(`${counts.open} finding(s) of medium or low severity are open.`);
  if (unexplained.length > 0) gaps.push(`${unexplained.length} changed file(s) belong to no finding.`);
  if (findings.length === 0) gaps.push("Nothing is recorded. An empty ledger is not evidence of a healthy project.");
  return {
    gate: blockers.length > 0 ? "blocked" : gaps.length > 0 ? "incomplete" : "passed",
    counts, blockers, gaps, findings, unexplained_changes: unexplained.sort(), weakened_checks: weakened, untested_lines: untestedLines(root, recorded),
  };
}

/** The evidence section for PRODUCTION_CHANGES.md. */
export function evidenceTable(gate: Gate): string {
  const cell = (text: string) => text.replace(/\s+/g, " ").replaceAll("|", "\\|");
  const rows = gate.findings.map((f) => `| ${f.id} | ${f.severity} | ${cell(f.files.join(", "))} | ${f.state.replaceAll("_", " ")} | ${cell(f.note)} |`);
  const untested = gate.untested_lines.length > 0 ? ["", `Changed lines that no proof needs: ${gate.untested_lines.slice(0, 20).join(", ")}${gate.untested_lines.length > 20 ? ` and ${gate.untested_lines.length - 20} more` : ""}.`] : [];
  return [`Evidence gate: ${gate.gate}.`, "", "| Finding | Severity | Files | State | Evidence |", "|---|---|---|---|---|", ...rows, ...untested].join("\n");
}
