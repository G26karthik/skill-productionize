import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Git, sameAsBlob } from "./git.ts";
import { type Finding, hashOf, isFresh, type Ledger, untestedLines } from "./ledger.ts";
import { isSource, isTest } from "./project.ts";
import { languageOf, ruleById } from "./rules.ts";
import { mask } from "./source.ts";
import { auditSchema, openQuestions, unitsOf } from "./audit.ts";
import { CHECKS, codeHash, type Rehearsal, rehearsalSchema } from "./rehearse.ts";
import { candidateIds, listFiles, scan } from "./scan.ts";

export const STATES = ["proven", "settled_by_scan", "unproven", "stale_proof", "open", "unjudged", "needs_human", "dismissed"] as const;
export type State = (typeof STATES)[number];

export interface Judged {
  id: string;
  title: string;
  severity: Finding["severity"];
  state: State;
  files: string[];
  line?: number;
  note: string;
  /** What sets it off and what goes wrong. */
  trigger: string;
  outcome: string;
  /** The scan rule's advice, when there is one. */
  advice?: string;
  /** Why it blocks the gate. */
  blocks?: string;
}
export interface Gate {
  /** Never "ready": the server can check evidence, not whether anything was missed. */
  gate: "passed" | "blocked" | "incomplete";
  counts: Partial<Record<State, number>>;
  blockers: string[];
  gaps: string[];
  findings: Judged[];
  /** Findings and candidates that were there before this change. Only counted when comparing with a base. */
  existing: number;
  /** Changed files that no finding mentions. */
  unexplained_changes: string[];
  /** Deleted tests, dropped assertions and new suppressions. */
  weakened_checks: string[];
  /** The last time the application was started and tried. Null when it never was, or when only a change is judged. */
  rehearsal: Rehearsal | null;
  /** Changed lines that no proof needs. Told, but not held against the gate. */
  untested_lines: string[];
}

const MAX_COMPARED = 5 * 1024 * 1024;
const SUPPRESSION =
  /#\[(?:ignore|allow\()|@(?:Disabled|Ignore)\b|\[Ignore\b|\bSkip\s*=\s*"|\bmarkTest(?:Skipped|Incomplete)\b|@phpstan-ignore|rubocop:disable|#pragma warning disable|#\s*noqa|#\s*type:\s*ignore|#\s*nosec|pragma:\s*no cover|eslint-disable|@ts-(?:ignore|nocheck|expect-error)|\/\/\s*nolint|NOSONAR|@SuppressWarnings|\b(?:it|test|describe)\.(?:skip|todo|only)\b|\bx(?:it|describe)\(|unittest\.skip|pytest\.(?:mark\.)?(?:skip|xfail)|\bt\.Skip\w*\(|\|\|\s*true\b|continue-on-error:\s*true/;
/** Options of a test. In other code, the same words mean something else. */
const SKIPPED = /\b(?:skip|todo):\s*true\b/;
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

const recordPath = (id: string) => `.productionize/findings/${id}.json`;

/** Files that a commit does not have, or has with other content. */
export function changedFiles(root: string, files: string[], tree: Map<string, string>): string[] {
  return files.filter((rel) => {
    const stat = lstatSync(join(root, rel), { throwIfNoEntry: false });
    const blob = tree.get(rel);
    return stat?.isFile() && (!blob || (stat.size <= MAX_COMPARED && !sameAsBlob(readFileSync(join(root, rel)), blob)));
  });
}

/** True when the base branch already has this finding, word for word. It was looked at when it was merged. */
export function isCarried(root: string, tree: Map<string, string>, id: string): boolean {
  const blob = tree.get(recordPath(id));
  return blob !== undefined && sameAsBlob(readFileSync(join(root, recordPath(id))), blob);
}

const BLOCKS: Partial<Record<State, string>> = {
  open: "still open", needs_human: "waits for a person", dismissed: "was dismissed; a person should confirm that",
};

/**
 * Judges the work. Against a saved start, that is the whole project. Against a base commit, as in CI, it is
 * only what changed since: a pull request does not answer for the code that was there before it.
 */
export function checkGate(root: string, git: Git | null, ledger: Ledger): Gate {
  const all = ledger.all();
  const baseTree = git && ledger.base ? git.tree(ledger.base) : undefined;
  const renames = baseTree ? git!.renames(ledger.base!) : new Map<string, string>();
  const files = listFiles(root, git);
  const changed = baseTree && new Set(changedFiles(root, files, baseTree));
  const current = scan(root, git, "", changed);
  const live = new Set(current.matches.keys());
  // A file that was not read cannot show that a pattern is gone.
  const unseen = new Set(current.unread);
  for (const finding of all) if (finding.files.some((rel) => unseen.has(rel))) live.add(finding.id);
  const before = new Map<string, Map<string, unknown>>();
  const wasThere = (rel: string, id: string) => {
    if (changed && !changed.has(rel)) return true;
    const blob = baseTree?.get(rel) ?? baseTree?.get(renames.get(rel) ?? "");
    if (!blob) return false;
    if (!before.has(rel)) before.set(rel, candidateIds(rel, git!.blob(blob).toString("utf8")));
    return before.get(rel)!.has(id);
  };
  // Committing the findings folder also commits candidates for old code. Those are still not part of the change.
  const isOld = (finding: Finding) => isCarried(root, baseTree!, finding.id) || (finding.status === "candidate" && wasThere(finding.files[0]!, finding.id));
  const recorded = baseTree ? all.filter((finding) => !isOld(finding)) : all;
  let existing = all.length - recorded.length;
  const findings = recorded.map((finding): Judged => {
    const [state, note] = judge(finding, live, root);
    const { id, title, severity, files, line, trigger, outcome } = finding;
    return { id, title, severity, state, files, ...(line && { line }), note, trigger, outcome, advice: finding.rule && ruleById.get(finding.rule)?.fix };
  });
  const allIds = new Set(all.map((finding) => finding.id));
  // A merged finding says nothing about a defect that comes back, unless a person decided that it is none.
  const known = new Set([...recorded, ...all.filter((finding) => finding.status === "dismissed")].map((finding) => finding.id));
  for (const { id, title, severity, file, line } of current.candidates) {
    if (known.has(id)) continue;
    if (wasThere(file, id)) existing += allIds.has(id) ? 0 : 1;
    else {
      const { risk, fix } = current.matches.get(id)!.rule;
      findings.push({ id, title, severity, state: "unjudged", files: [file], line, note: baseTree ? `New in this change, line ${line}.` : `New since the last scan_repo, line ${line}.`, trigger: "Found by a pattern. Not judged yet.", outcome: risk, advice: fix });
    }
  }

  const serious = (f: Judged) => f.severity === "critical" || f.severity === "high";
  for (const f of findings) {
    if (f.state === "unjudged") f.blocks = `is not judged yet (${f.files[0]})`;
    else if (f.state === "stale_proof") f.blocks = "changed after it was proven";
    else if (f.state === "unproven" && baseTree && serious(f)) f.blocks = `is ${f.severity} and its fix has no proof`;
    else if (BLOCKS[f.state] && serious(f)) f.blocks = f.state === "needs_human" ? `is ${f.severity} and waits for a person` : `is ${f.severity} and ${BLOCKS[f.state]}`;
  }

  const unexplained: string[] = [];
  const weakened: string[] = [];
  const deleted: string[] = [];
  const gaps: string[] = [];
  if (!git) gaps.push("This is not a git repository, so changes and tests could not be compared with the start.");
  else if (!ledger.hasStart()) gaps.push("No starting point was recorded, so changes could not be checked. Run scan_repo before changing code.");
  else {
    const start = ledger.start(git, files);
    const tree = git.tree(start.base);
    if (baseTree) {
      for (const path of baseTree.keys()) {
        const id = /^\.productionize\/findings\/([^/]+)\.json$/.exec(path)?.[1];
        if (id && !allIds.has(id)) deleted.push(`${id}: finding deleted`);
      }
    }
    const explained = new Set(recorded.filter((f) => f.status !== "candidate").flatMap((f) => [...f.files, f.proof?.test_file ?? ""]));
    const moved = new Set(renames.values());
    for (const rel of new Set([...files, ...tree.keys()])) {
      if (rel.startsWith(".productionize/") || rel === "PRODUCTION_CHANGES.md") continue;
      const stat = lstatSync(join(root, rel), { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.size > MAX_COMPARED || (changed && !changed.has(rel)))) continue;
      const now = stat ? readFileSync(join(root, rel)) : null;
      const from = renames.get(rel);
      const original = ledger.original(git, start, tree, from && !tree.has(rel) ? from : rel);
      if ((now && hashOf(now)) === (original && hashOf(original))) continue;
      if (!explained.has(rel) && !isTest(rel)) unexplained.push(rel);
      if (!now) {
        if (isTest(rel) && !moved.has(rel)) weakened.push(`${rel}: test file deleted`);
        continue;
      }
      if (languageOf(rel) === "other" || !isSource(rel)) continue;
      const before = original?.toString("utf8") ?? "";
      const after = now.toString("utf8");
      const old = new Set(before.split(/\r?\n/).map((line) => line.trim()));
      after.split(/\r?\n/).forEach((line, index) => {
        if ((SUPPRESSION.test(line) || (isTest(rel) && SKIPPED.test(line))) && !old.has(line.trim())) weakened.push(`${rel}:${index + 1}: new skip or suppression`);
      });
      // An assertion in a comment or a string checks nothing.
      const count = (text: string) => mask(text, languageOf(rel)).bare.match(ASSERTION)?.length ?? 0;
      const lost = isTest(rel) ? count(before) - count(after) : 0;
      if (lost > 0) weakened.push(`${rel}: ${lost} fewer assertions`);
    }
  }

  const counts: Gate["counts"] = {};
  for (const { state } of findings) counts[state] = (counts[state] ?? 0) + 1;
  // In a pull request, people change tests for many good reasons. Only the tests behind a proof are guarded there.
  const guarded = new Set(all.flatMap((f) => (f.proof ? [f.proof.test_file] : [])));
  for (const [to, from] of renames) if (guarded.has(from)) guarded.add(to);
  const isGuarded = (item: string) => !baseTree || guarded.has(item.slice(0, item.search(/:(?:\d+)?(?::|\s)/)));
  const remarks = weakened.filter((item) => !isGuarded(item));
  const order: State[] = ["unjudged", "stale_proof", "unproven", "open", "needs_human", "dismissed"];
  const blockers = [
    ...order.flatMap((state) => findings.filter((f) => f.state === state && f.blocks).map((f) => `${f.id} ${f.blocks}`)),
    ...weakened.filter(isGuarded), ...deleted,
  ];
  if (changed) {
    const unread = [...unseen].filter((rel) => changed.has(rel)).sort();
    if (unread.length > 0) gaps.push(`${unread.length} changed file(s) could not be scanned, because they are too large or look generated. Read them yourself: ${unread.slice(0, 10).join(", ")}.`);
  } else if (current.incomplete) gaps.push(`The scan did not cover everything: ${current.incomplete}.`);
  // A pull request is judged by its findings. Whether the whole application is ready is asked where the work is done.
  const rehearsal = baseTree || !git ? null : ledger.record("rehearsal", rehearsalSchema);
  if (!baseTree && git) {
    const fresh = rehearsal !== null && rehearsal.code === codeHash(root, git);
    if (rehearsal && fresh) {
      const named = (result: string) => rehearsal.checks.filter((c) => c.result === result);
      for (const c of named("fail")) blockers.push(`rehearsal: ${CHECKS[c.check].toLowerCase()}: no. ${c.detail}`);
      if (named("accepted").length > 0) gaps.push(`A person has to confirm what the rehearsal found: ${named("accepted").map((c) => c.detail).join(" ")}`);
      if (named("unknown").length > 0) gaps.push(`The rehearsal could not decide: ${named("unknown").map((c) => `${c.check} (${c.detail.replace(/\.$/, "")})`).join("; ")}.`);
    } else if (rehearsal) gaps.push("The code changed after the last rehearsal. Run rehearse_deploy again.");
    else if (current.suggested_tier >= 2) gaps.push("The application was never started and tried. Run rehearse_deploy.");
    const audit = ledger.record("audit", auditSchema);
    if (audit || current.suggested_tier >= 2) {
      const units = unitsOf(root, git);
      const open = openQuestions(audit ?? {}, units);
      if (open.length > 0) gaps.push(`${open.length} of ${units.length} parts of the code have open questions. Call audit for the next ones.`);
    }
  }
  const unproven = findings.filter((f) => f.state === "unproven" && !f.blocks).length;
  if (unproven) gaps.push(`${unproven} fix(es) have no proof.`);
  if (counts.open && !blockers.some((b) => b.endsWith("still open"))) gaps.push(`${counts.open} finding(s) of medium or low severity are open.`);
  if (remarks.length > 0) gaps.push(`${remarks.length} test or check got weaker: ${remarks.slice(0, 5).join("; ")}.`);
  // An ordinary pull request has changes without findings, and that is fine.
  if (unexplained.length > 0 && !baseTree) gaps.push(`${unexplained.length} changed file(s) belong to no finding.`);
  if (findings.length === 0 && !baseTree) gaps.push("Nothing is recorded. An empty ledger is not evidence of a healthy project.");
  return {
    gate: blockers.length > 0 ? "blocked" : gaps.length > 0 ? "incomplete" : "passed",
    rehearsal, counts, blockers, gaps, findings, existing, unexplained_changes: unexplained.sort(), weakened_checks: weakened, untested_lines: untestedLines(root, all),
  };
}

/** The evidence section for PRODUCTION_CHANGES.md. What nobody judged yet comes last. */
export function evidenceTable(gate: Gate, limit = Infinity): string {
  const cell = (text: string) => text.replace(/\s+/g, " ").replaceAll("|", "\\|");
  const shown = [...gate.findings.filter((f) => f.state !== "unjudged"), ...gate.findings.filter((f) => f.state === "unjudged")];
  const rows = shown.slice(0, limit).map((f) => `| ${f.id} | ${f.severity} | ${cell(f.files.join(", "))} | ${f.state.replaceAll("_", " ")} | ${cell(f.note)} |`);
  const more = shown.length > limit ? ["", `${shown.length - limit} more findings are not shown.`] : [];
  const older = gate.existing > 0 ? ["", `${gate.existing} finding(s) and candidate(s) were there before this change and are not judged here.`] : [];
  const tried = gate.rehearsal ? ["", `Started and tried on ${gate.rehearsal.platform}, ${gate.rehearsal.at.slice(0, 10)}:`, "", "| Check | Result | What was seen |", "|---|---|---|", ...gate.rehearsal.checks.map((c) => `| ${CHECKS[c.check]} | ${c.result} | ${cell(c.detail)} |`)] : [];
  const untested = gate.untested_lines.length > 0 ? ["", `Changed lines that no proof needs: ${cell(gate.untested_lines.slice(0, 20).join(", "))}${gate.untested_lines.length > 20 ? ` and ${gate.untested_lines.length - 20} more` : ""}.`] : [];
  return [`Evidence gate: ${gate.gate}.`, "", "| Finding | Severity | Files | State | Evidence |", "|---|---|---|---|---|", ...rows, ...more, ...older, ...tried, ...untested].join("\n");
}
