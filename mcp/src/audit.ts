import type { Git } from "./git.ts";
import { FINDING_ID, type Ledger } from "./ledger.ts";
import { isSource, isTest, readSource, UserError } from "./project.ts";
import { languageOf, mask, type Language } from "./source.ts";
import { listFiles } from "./scan.ts";
import { z } from "zod";

/*
 * An agent that reads a whole project skips parts of it, and nobody notices. So this decides what has to be looked at,
 * and the agent decides what it sees there. A question counts as answered only with a line in the file, or a finding.
 */

export const QUESTIONS = {
  input: "What arrives here that the code does not expect: missing, wrong type, negative, huge, a path, an address?",
  access: "May this caller touch this particular object? Check every ID that comes from outside, also in bodies and queries.",
  failure: "What happens when a call here fails or hangs? Does anything report success after a failure?",
  twice: "What if this runs twice, or two callers run it at the same moment? Is there a record if the outcome is unknown?",
  growth: "What grows without a limit: a query, a list, a queue, a cache, a loop, a retry?",
  exposure: "What leaks: secrets with a default, error text, logs, data shown as a page?",
  rollout: "Do the old and the new version, and existing data, survive this? What does a second run do?",
  lifecycle: "Does it stop with a clear message when a setting is missing, become ready only when it can work, and finish its work when it is stopped?",
} as const;
export type Question = keyof typeof QUESTIONS;

const signs: [Question[], RegExp][] = [
  // requests from outside
  [["input", "access", "exposure"], /\b(?:app|router|route|server|api|fastify|blueprint|bp|r|mux|e)\.(?:get|post|put|patch|delete|all|use|route|handle|handlefunc)\s*\(|@\w*(?:route|get|post|put|patch|delete|requestmapping|controller)\b|\bdo_(?:GET|POST|PUT|DELETE)\b|createServer|pathname|HandleFunc|urlpatterns|\breq(?:uest)?\.(?:body|query|params|headers|url|json|form|args|files)|\brouter\b|APIRouter|resources?\s+:/i],
  [["input"], /JSON\.parse|json\.loads?|parseInt|\bint\(|Number\(|argv|argparse|readFile|\bopen\(|yaml\.|csv\b|Unmarshal|Deserialize/],
  // calls to others
  [["failure", "twice"], /\bfetch\s*\(|axios|requests\.|httpx|urlopen|http\.(?:Get|Post|request|Client)|\bgot\(|HttpClient|RestTemplate|smtp|sendMail|boto3|S3Client|\bredis|amqp|kafka|subprocess|exec(?:File|Sync)?\(|spawn\(/i],
  // stored data
  [["twice", "growth", "access"], /\bSELECT\b[\s\S]{0,200}\bFROM\b|\.(?:findMany|findAll|find|query|execute|prepare|filter|objects)\s*\(/i],
  [["twice", "failure"], /\b(?:INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b|\.(?:save|create|update|insert|upsert|delete|remove|commit)\s*\(|writeFile|unlink|rename|os\.(?:remove|replace)/i],
  [["growth", "failure"], /setInterval|while\s*(?:\(\s*)?(?:true|True|1)\b|\bcron|schedule|\bworker\b|@\w*task|celery|queue|goroutine|\bgo\s+func|Map\(\)|lru_cache|cache/i],
  [["lifecycle", "exposure"], /process\.env|os\.environ|getenv|Getenv|System\.getenv|\.listen\s*\(|serve_forever|ListenAndServe|SIGTERM|signal\.|__main__/],
];
const MAX_LINES = 300;

export interface Unit {
  file: string;
  from: number;
  to: number;
  questions: Question[];
  /** Lines that made us ask. */
  look_at: number[];
}

/** What has to be looked at: every source file, long ones in parts, each with the questions that fit it. */
export function unitsOf(root: string, git: Git | null, folder = ""): Unit[] {
  return listFiles(root, git).filter((rel) => isSource(rel) && !isTest(rel) && (!folder || rel === folder || rel.startsWith(folder.replace(/\/$/, "") + "/"))).flatMap((rel) => {
    const language = languageOf(rel);
    if (language === "other" || language === "yaml") return [];
    const file = readSource(root, rel);
    if ("skipped" in file) return [];
    const { code } = mask(file.text, language);
    const lines = code.split("\n");
    if (!/\S/.test(code)) return [];
    const units: Unit[] = [];
    for (let from = 0; from < lines.length; from += MAX_LINES) {
      const part = lines.slice(from, from + MAX_LINES);
      const unit = look(rel, language, part, from);
      if (unit) units.push(unit);
    }
    return units;
  });
}

function look(file: string, language: Language, part: string[], from: number): Unit | null {
  const questions = new Set<Question>();
  const at = new Set<number>();
  if (language === "sql" || /migrat/i.test(file)) questions.add("rollout");
  if (language !== "sql") {
    part.forEach((line, index) => {
      for (const [asked, sign] of signs) {
        if (!sign.test(line)) continue;
        for (const question of asked) questions.add(question);
        at.add(from + index + 1);
      }
    });
  }
  if (questions.size === 0) return null;
  return { file, from: from + 1, to: from + part.length, questions: (Object.keys(QUESTIONS) as Question[]).filter((q) => questions.has(q)), look_at: [...at].slice(0, 25) };
}

export const answerSchema = z.object({
  file: z.string().max(500),
  question: z.enum(Object.keys(QUESTIONS) as [Question, ...Question[]]),
  verdict: z.enum(["fine", "finding"]),
  line: z.number().int().min(1).describe("The line that shows it"),
  because: z.string().min(8).max(400).optional().describe("For fine: what in that line makes it safe"),
  finding_id: z.string().regex(FINDING_ID).optional().describe("For finding: its ID from record_finding"),
});
export type Answer = z.infer<typeof answerSchema>;
export const auditSchema = z.record(z.string(), z.partialRecord(answerSchema.shape.question, answerSchema.omit({ file: true, question: true })));
/** File, or part of a long file, to question to answer. */
export type Audit = z.infer<typeof auditSchema>;

/** Long files are kept by part. Parts have fixed borders, so an edit does not lose the answers. */
const place = (unit: Unit) => (unit.from === 1 ? unit.file : `${unit.file}#${unit.from}`);
export const openQuestions = (audit: Audit, units: Unit[]) =>
  units.flatMap((unit) => {
    const questions = unit.questions.filter((question) => audit[place(unit)]?.[question] === undefined);
    return questions.length > 0 ? [{ ...unit, questions }] : [];
  });

/** Adds answers. Refuses the ones that point at nothing. */
export function answer(root: string, ledger: Ledger, audit: Audit, units: Unit[], answers: Answer[]): Audit {
  const known = new Set(ledger.all().map((finding) => finding.id));
  const next: Audit = structuredClone(audit);
  for (const { file, question, ...rest } of answers) {
    const own = units.filter((unit) => unit.file === file);
    if (own.length === 0) throw new UserError(`${file} is not on the list. Use the file names that audit gave.`);
    const source = readSource(root, file);
    const lines = "text" in source ? source.text.split("\n") : [];
    if (!lines[rest.line - 1]?.trim()) throw new UserError(`${file} has nothing on line ${rest.line} (question ${question}). Read the file and give the line that answers it.`);
    if (rest.verdict === "fine" && !rest.because) throw new UserError(`${file}, ${question}: say what in line ${rest.line} makes it safe.`);
    if (rest.verdict === "finding" && !(rest.finding_id && known.has(rest.finding_id))) throw new UserError(`${file}, ${question}: record the finding first, then give its ID.`);
    const part = own.find((unit) => rest.line >= unit.from && rest.line <= unit.to);
    if (!part) throw new UserError(`Line ${rest.line} of ${file} is in a part without questions.`);
    (next[place(part)] ??= {})[question] = rest;
  }
  return next;
}
