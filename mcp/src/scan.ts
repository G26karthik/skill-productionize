import { createHash } from "node:crypto";
import { posix as path } from "node:path";
import type { Git } from "./git.ts";
import type { Finding, Ledger } from "./ledger.ts";
import { isSource, isTest, looksGenerated, readSource, UserError, walk } from "./project.ts";
import { applyRules, languageOf, type Match, type Severity } from "./rules.ts";
import { mask } from "./source.ts";

const MAX_FILES = 20_000;
const MAX_MS = 45_000;
const MAX_CANDIDATES = 500;

export interface Signal {
  tier: 1 | 2 | 3;
  because: string;
  file: string;
}
export interface Candidate {
  id: string;
  rule: string;
  title: string;
  severity: Severity;
  file: string;
  line: number;
}
export interface Scan {
  candidates: Candidate[];
  matches: Map<string, Match>;
  languages: Record<string, number>;
  signals: Signal[];
  suggested_tier: 0 | 1 | 2 | 3;
  files_scanned: number;
  skipped: Record<string, number>;
  /** Why the result does not cover everything. Null when it does. */
  incomplete: string | null;
  /** Code files that were not read: too large, generated, or out of time. */
  unread: string[];
}

const SIGNALS: { tier: 1 | 2 | 3; because: string; path?: RegExp; text?: RegExp }[] = [
  { tier: 3, because: "handles payments", text: /\b(?:stripe|braintree|adyen|paypal|razorpay)\b|\/v1\/charges|payment_intent/i },
  { tier: 3, because: "handles logins", text: /\b(?:bcrypt|argon2|scrypt|jsonwebtoken|passport|password_hash|session_token)\b/i },
  { tier: 3, because: "stores personal data", path: /\.(?:sql|prisma)$|models?\.py$|schema\.\w+$/, text: /\b(?:email|phone|date_of_birth|passport_no|ssn)\b/i },
  { tier: 2, because: "serves network requests", text: /\bcreateServer\(|\bexpress\(\)|\bfastify\(|\bFastAPI\(|\bFlask\(|\bListenAndServe|@RestController|\bnew Hono\(|urlpatterns/ },
  { tier: 2, because: "is deployed as a container or function", path: /(^|\/)(?:Dockerfile|serverless\.ya?ml|fly\.toml|Procfile|vercel\.json|wrangler\.toml)$/ },
  { tier: 1, because: "is a command-line tool", text: /\bsys\.argv\b|\bargparse\b|\bprocess\.argv\b|\bflag\.Parse\(|"bin"\s*:/ },
  { tier: 1, because: "is a published package", path: /(^|\/)(?:pyproject\.toml|setup\.py|Cargo\.toml)$/, text: /\[project\]|\bsetup\(|\[package\]/ },
];

export function listFiles(root: string, git: Git | null): string[] {
  return git ? git.files() : walk(root, MAX_FILES);
}

/** Gives each match an ID. Same code gives the same ID, even when lines above it move. */
function identify(matches: Match[]): Map<string, Match> {
  const seen = new Map<string, number>();
  return new Map(matches.map((match) => {
    const key = [match.rule.id, match.path, match.snippet].join("\0");
    const occurrence = (seen.get(key) ?? 0) + 1;
    seen.set(key, occurrence);
    return [`${match.rule.id}-${createHash("sha256").update(`${key}\0${occurrence}`).digest("hex").slice(0, 8)}`, match];
  }));
}

const matchesIn = (rel: string, text: string) => {
  const language = languageOf(rel);
  return language === "other" || looksGenerated(text) ? [] : applyRules({ path: rel, language, text, ...mask(text, language) });
};

/** IDs of the candidates in one text, for example an earlier version of a file. */
export const candidateIds = (rel: string, text: string) => identify(matchesIn(rel, text));

/** With `first`, those files are read before all others and no candidate is cut off. */
export function scan(root: string, git: Git | null, folder = "", first?: Set<string>): Scan {
  const scope = path.normalize(folder.replaceAll("\\", "/")).replace(/^\.?\/?$|\/$/g, "");
  if (scope.startsWith("..") || path.isAbsolute(scope)) throw new UserError("path must be a folder or file inside the project, relative to its root.");
  const wanted = listFiles(root, git).filter((rel) => isSource(rel) && (!scope || rel === scope || rel.startsWith(scope + "/")));
  if (scope && wanted.length === 0) throw new UserError(`Nothing to scan in "${folder}". Check the path, or whether it is ignored by git.`);

  const deadline = Date.now() + MAX_MS;
  const result: Scan = {
    candidates: [], matches: new Map(), languages: {}, signals: [], suggested_tier: 0, files_scanned: 0, skipped: {}, incomplete: null, unread: [],
  };
  const found: Match[] = [];
  const ordered = first ? [...wanted.filter((rel) => first.has(rel)), ...wanted.filter((rel) => !first.has(rel))] : wanted;
  const unread = (files: string[]) => result.unread.push(...files.filter((rel) => languageOf(rel) !== "other" && !isTest(rel)));
  unread(ordered.slice(MAX_FILES));
  for (const [index, rel] of ordered.slice(0, MAX_FILES).entries()) {
    if (Date.now() > deadline) {
      unread(ordered.slice(index, MAX_FILES));
      result.incomplete = `stopped after ${MAX_MS / 1000} seconds; scan one folder at a time with path`;
      break;
    }
    const file = readSource(root, rel);
    if ("skipped" in file) {
      result.skipped[file.skipped] = (result.skipped[file.skipped] ?? 0) + 1;
      if (file.skipped !== "missing") unread([rel]);
      continue;
    }
    result.files_scanned++;
    const language = languageOf(rel);
    if (language !== "other") result.languages[language] = (result.languages[language] ?? 0) + 1;
    if (isTest(rel)) continue;
    const masked = mask(file.text, language);
    if (!rel.endsWith(".md")) {
      for (const { tier, because, path: where, text } of SIGNALS) {
        if (result.signals.some((s) => s.because === because)) continue;
        if ((!where || where.test(rel)) && (!text || text.test(masked.code))) result.signals.push({ tier, because, file: rel });
      }
    }
    if (language !== "other") found.push(...applyRules({ path: rel, language, text: file.text, ...masked }));
  }
  if (wanted.length > MAX_FILES) result.incomplete = `more than ${MAX_FILES} files; scan one folder at a time with path`;
  if (result.skipped["larger than 512 KB"]) result.incomplete ??= "some source files are larger than 512 KB and were not read";

  // Old migrations have already run. Only the newest three in a folder can still be changed.
  const newest = (rel: string) =>
    wanted.filter((other) => path.dirname(other) === path.dirname(rel) && path.extname(other) === path.extname(rel)).slice(-3).includes(rel);
  for (const [id, match] of identify(found.filter((match) => match.rule.id !== "breaking-migration" || newest(match.path)))) {
    result.matches.set(id, match);
    result.candidates.push({ id, rule: match.rule.id, title: match.rule.title, severity: match.rule.severity, file: match.path, line: match.line });
  }
  const order = { critical: 0, high: 1, medium: 2, low: 3 };
  result.candidates.sort((a, b) => order[a.severity] - order[b.severity] || a.file.localeCompare(b.file) || a.line - b.line);
  if (!first && result.candidates.length > MAX_CANDIDATES) {
    result.candidates.length = MAX_CANDIDATES;
    result.incomplete ??= `more than ${MAX_CANDIDATES} candidates; scan one folder at a time with path`;
  }
  result.suggested_tier = Math.max(0, ...result.signals.map((s) => s.tier)) as Scan["suggested_tier"];
  return result;
}

/** Saves candidates that are new. Never touches one that has already been judged. */
export function recordCandidates(ledger: Ledger, result: Scan): number {
  const known = new Set(ledger.all().map((finding) => finding.id));
  const fresh = result.candidates.filter((candidate) => !known.has(candidate.id));
  for (const { id, rule, title, severity, file, line } of fresh) {
    const finding: Finding = {
      schema: 1, id, source: "scan", rule, title, severity, files: [file], line, status: "candidate",
      trigger: "Found by a pattern. Not judged yet.", outcome: result.matches.get(id)!.rule.risk,
    };
    ledger.save(finding);
  }
  return fresh.length;
}
