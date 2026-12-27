import { type Gate, evidenceTable, type Judged } from "./gate.ts";

/** Text for a workflow command. Unescaped, a line break in a title would start a new command. */
const escape = (text: string) => text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const property = (text: string) => escape(text).replaceAll(":", "%3A").replaceAll(",", "%2C");

/** Remarks on the lines of a pull request. `prefix` is the project's folder in the repository. */
export function annotations(gate: Gate, prefix = ""): string[] {
  const remark = (f: Judged) =>
    "::" + (f.blocks ? "error" : "warning") + " file=" + property(prefix + f.files[0]!) + ",line=" + (f.line ?? 1) + ",title=" + property(f.title) + "::" +
    escape([f.outcome, f.advice, f.blocks ? "This finding " + f.blocks + "." : f.note].filter(Boolean).join(" ").replace(/\s+/g, " "));
  const shown = gate.findings.filter((f) => f.blocks || f.state === "open" || f.state === "unproven");
  const told = new Set(shown.map((f) => f.id + " " + f.blocks));
  return [
    ...shown.map(remark),
    ...gate.blockers.filter((b) => !told.has(b)).map((b) => "::error title=Productionize::" + escape(b)),
    ...gate.gaps.map((g) => "::warning title=Productionize::" + escape(g)),
  ];
}

/** The same, for people: each defect says what sets it off, what goes wrong and what to do. */
export function summary(gate: Gate): string {
  const line = (text: string) => text.replace(/\s+/g, " ").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const explained = gate.findings.filter((f) => f.state !== "dismissed" && f.state !== "settled_by_scan").slice(0, 20).flatMap((f) => [
    "", "### " + line(f.title), "",
    "- **Where:** " + line(f.files.join(", ")) + (f.line ? ", line " + f.line : "") + " (" + f.severity + ", " + f.state.replaceAll("_", " ") + ")",
    "- **What sets it off:** " + line(f.trigger),
    "- **What goes wrong:** " + line(f.outcome),
    ...(f.advice ? ["- **What to do:** " + line(f.advice)] : []),
    ...(f.state === "proven" ? ["- **Proof:** " + line(f.note) + ". The test fails without the fix and passes with it."] : []),
  ]);
  const list = (title: string, items: string[]) => (items.length > 0 ? ["", title, "", ...items.slice(0, 30).map((item) => "- " + line(item))] : []);
  return ["## Productionize: " + gate.gate, ...list("Blocks:", gate.blockers),
    ...(gate.counts.unjudged ? ["", "To clear a line that is not judged yet: fix it, or let your agent record a decision with the productionize server and commit `.productionize/`. A person can merge anyway, and has to when a serious finding is dismissed or has no proof."] : []), ...list("Worth knowing:", gate.gaps), "", evidenceTable(gate), ...explained, ""].join("\n");
}
