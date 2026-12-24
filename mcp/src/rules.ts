import { between, languageOf, lineAt, type Language } from "./source.ts";

/** Raise this when a rule starts matching different code. */
export const RULES_VERSION = 1;

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface SourceFile {
  path: string;
  language: Language;
  text: string;
  code: string;
  bare: string;
}
interface Example {
  path: string;
  text: string;
}
export interface Rule {
  id: string;
  title: string;
  severity: Severity;
  /** What triggers it and what goes wrong. */
  risk: string;
  fix: string;
  checklist: string;
  /** True when the pattern is the whole defect, so its absence proves the fix. */
  scanSettles: boolean;
  languages: Language[];
  /** Offsets of matches in the file. */
  find(file: SourceFile): number[];
  bad: Example[];
  good: Example[];
}

const all = (text: string, pattern: RegExp) => [...text.matchAll(pattern)];
/** Matches a call and tests its arguments. `text` decides whether strings are visible to the test. */
const calls = (file: SourceFile, name: RegExp, test: (args: string, bareArgs: string) => boolean) =>
  all(file.bare, name).flatMap((match) => {
    const open = match.index + match[0].length - 1;
    const args = between(file.bare, open);
    return args !== null && test(file.code.slice(open + 1, open + 1 + args.length), args) ? [match.index] : [];
  });

const MODEL_CALL = /messages\.(create|stream)|completions\.create|responses\.create|generate_?[cC]ontent|generateText|streamText|\binvoke\(|\bmodel\(/;
const isMigration = (path: string) => /migrat/i.test(path);

export const RULES: Rule[] = [
  {
    id: "call-without-timeout",
    title: "Remote call without a timeout",
    severity: "high",
    risk: "When the other side hangs, this caller hangs too, until every worker or connection is stuck.",
    fix: "Pass a timeout shorter than the caller's own. Do not add retries unless a repeat is harmless.",
    checklist: "reliability",
    scanSettles: false,
    languages: ["py", "js", "go"],
    find(file) {
      if (file.language === "py") {
        return [
          ...calls(file, /\brequests\.(?:get|post|put|patch|delete|head|request)\s*\(/g, (_, args) => !/\btimeout\s*=|\*\*/.test(args)),
          ...calls(file, /\burlopen\s*\(/g, (_, args) => !/\btimeout\s*=|\*\*/.test(args)),
        ];
      }
      if (file.language === "go") {
        return [
          ...all(file.bare, /\bhttp\.(?:Get|Post|PostForm|Head|DefaultClient|ListenAndServe(?:TLS)?)\b/g).map((m) => m.index),
          ...all(file.bare, /\bhttp\.(?:Client|Server)\s*\{/g)
            .filter((m) => !/Timeout/.test(between(file.bare, m.index + m[0].length - 1) ?? "Timeout"))
            .map((m) => m.index),
        ];
      }
      return calls(file, /(?<![.\w])fetch\s*\(/g, (_, args) => {
        const options = args.slice(args.indexOf(",") + 1).trim();
        // fetch(url, options): the timeout may be set where options is built.
        return !/\bsignal\b|\.\.\./.test(args) && !(args.includes(",") && /^\w+$/.test(options));
      });
    },
    bad: [
      { path: "a.py", text: 'import requests\nr = requests.post(url, json={"a": (1, 2)})\n' },
      { path: "a.py", text: "with urllib.request.urlopen(req) as res:\n    pass\n" },
      { path: "a.js", text: "const r = await fetch(url, { method: 'POST' });" },
      { path: "a.go", text: "c := &http.Client{Transport: t}\n" },
    ],
    good: [
      { path: "a.py", text: "r = requests.get(url, timeout=5)\n# requests.get(url)\n" },
      { path: "a.js", text: "await fetch(url, { signal: AbortSignal.timeout(5000) }); cache.fetch(key); await fetch(url, options);" },
      { path: "a.go", text: "c := &http.Client{Timeout: time.Second}\n" },
    ],
  },
  {
    id: "swallowed-error",
    title: "Error caught and dropped",
    severity: "high",
    risk: "When this step fails, the code carries on as if it had worked, and nobody finds out.",
    fix: "Handle the failure, or add context and rethrow. If ignoring it is right, say why in a comment.",
    checklist: "reliability",
    scanSettles: false,
    languages: ["py", "js", "jvm"],
    find(file) {
      const pattern =
        file.language === "py" ? /^[ \t]*except\b[^\n]*:[ \t]*(?:\n[ \t]+)?(?:pass|continue|\.\.\.)[ \t]*$/gm : /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
      // A comment inside is taken as a reason.
      return all(file.bare, pattern).filter((m) => file.text.slice(m.index, m.index + m[0].length) === m[0]).map((m) => m.index);
    },
    bad: [
      { path: "a.py", text: "try:\n    f()\nexcept Exception:\n    pass\n" },
      { path: "a.ts", text: "try { f() } catch (e) {}" },
      { path: "A.java", text: "try { f(); } catch (IOException e) {\n}" },
    ],
    good: [
      { path: "a.py", text: "try:\n    f()\nexcept KeyError:\n    pass  # absent is fine\n" },
      { path: "a.ts", text: "try { f() } catch { /* already closed */ }" },
    ],
  },
  {
    id: "usable-default-secret",
    title: "Secret with a usable default",
    severity: "critical",
    risk: "If the setting is missing in production, anyone who has read the code knows the secret.",
    fix: "Remove the default and stop with a clear message when the setting is missing.",
    checklist: "security",
    scanSettles: true,
    languages: ["py", "js"],
    find(file) {
      const secret = "\\w*(?:SECRET|TOKEN|PASSWORD|API_?KEY|PRIVATE_?KEY)\\w*";
      const pattern =
        file.language === "py"
          ? new RegExp(`(?:environ\\.get|getenv)\\(\\s*["']${secret}["']\\s*,\\s*["'][^"'\\n]+["']`, "g")
          : new RegExp(`\\benv(?:\\.${secret}|\\[["']${secret}["']\\])\\s*(?:\\|\\||\\?\\?)\\s*["'\`][^"'\`\\n]+["'\`]`, "g");
      return all(file.code, pattern).map((m) => m.index);
    },
    bad: [
      { path: "a.py", text: 'K = os.environ.get("JWT_SECRET", "changeme")\n' },
      { path: "a.js", text: "const k = process.env.API_KEY || 'dev-key';" },
    ],
    good: [
      { path: "a.py", text: 'K = os.environ["JWT_SECRET"]\nR = os.environ.get("REGION", "eu")\nT = os.environ.get("API_TOKEN", "")\n' },
      { path: "a.js", text: "const k = process.env.API_KEY ?? fail('API_KEY');" },
    ],
  },
  {
    id: "signature-compared-with-equals",
    title: "Signature compared with ordinary equality",
    severity: "medium",
    risk: "The comparison stops at the first wrong byte, so response times help an attacker guess a valid signature.",
    fix: "Use a constant-time comparison: hmac.compare_digest, crypto.timingSafeEqual, or hmac.Equal.",
    checklist: "security",
    scanSettles: true,
    languages: ["py", "js", "go"],
    find: (file) =>
      all(file.code, /^.*(?:[=!]==?).*$/gm)
        .filter(([line]) => /\b\w*(?:signature|hmac|digest)\w*\b/i.test(line) && /(?:signature|hmac|digest|expected)[^=!\n]*[=!]==?\s*[\w."'\[(]|[=!]==?\s*\w*(?:signature|hmac|digest|expected)/i.test(line))
        .filter(([line]) => !/[=!]==?\s*(?:null|undefined|None|nil|true|false|""|''|\d)|typeof|\.length|len\(|algorithm/i.test(line))
        .map((m) => m.index),
    bad: [
      { path: "a.py", text: 'if headers.get("X-Signature") == expected:\n    ok()\n' },
      { path: "a.js", text: "if (signature !== hmac.digest('hex')) throw new Error('no');" },
    ],
    good: [
      { path: "a.py", text: 'if hmac.compare_digest(sig, expected):\n    ok()\nif signature == None:\n    no()\n' },
      { path: "a.js", text: "if (signature === undefined) return; const digest = hash(x);" },
    ],
  },
  {
    id: "unbounded-read",
    title: "Query that returns every row",
    severity: "medium",
    risk: "Memory and response time grow with the table, until one request takes the process down.",
    fix: "Give the query a page size with a hard maximum. First check who relies on getting everything.",
    checklist: "reliability",
    scanSettles: false,
    languages: ["py", "js"],
    find(file) {
      const unlimited = (sql: string) => !/\blimit\b|\bcount\s*\(|\bsum\s*\(|\bmax\s*\(|\bmin\s*\(|\bwhere\s+(?:\w+\.)?id\s*=|\btop\s+\d|fetch\s+first/i.test(sql);
      const raw = all(file.code, /["'`]\s*select\b/gi).filter((m) => {
        const statement = file.code.slice(m.index, m.index + 900);
        const end = /\.fetchall\(|\.all\(/.exec(statement);
        return end !== null && !/\.fetch(?:one|many)\(|\.get\(|\bdef |\bfunction\b|;\s*\n/.test(statement.slice(0, end.index)) && unlimited(statement.slice(0, end.index));
      });
      return [...raw.map((m) => m.index), ...calls(file, /\.findMany\s*\(/g, (_, args) => !/\btake\b|\blimit\b/.test(args))];
    },
    bad: [
      { path: "a.py", text: 'rows = db.execute("SELECT id FROM orders").fetchall()\n' },
      { path: "a.js", text: "const r = db.prepare('SELECT * FROM users WHERE org = ?').all(org);" },
      { path: "a.ts", text: "await prisma.user.findMany({ where: { org } })" },
    ],
    good: [
      { path: "a.py", text: 'rows = db.execute("SELECT id FROM orders LIMIT ?", (n,)).fetchall()\none = db.execute("SELECT id FROM t").fetchone()\n' },
      { path: "a.ts", text: "await prisma.user.findMany({ take: 50 })" },
    ],
  },
  {
    id: "read-then-write",
    title: "Value read, changed in code, then written back",
    severity: "high",
    risk: "Two requests read the same value and both write, so one update is lost: overselling, or a wrong balance.",
    fix: "Change it in one conditional statement (SET stock = stock - 1 WHERE stock > 0) and check the affected row count.",
    checklist: "reliability",
    scanSettles: false,
    languages: ["py", "js"],
    find: (file) =>
      all(file.code, /\bupdate\s+(\w+)\s+set\s+(\w+)\s*=\s*(?:\?|\$\d|%s|:\w+|\$?\{)/gi)
        .filter((m) => {
          // Only the function the update is in.
          const before = file.code.slice(Math.max(0, m.index - 1800), m.index).split(/^\s*(?:async\s+)?def\s|\bfunction\b/m).at(-1)!;
          return new RegExp(`\\bselect\\b[^"'\`]*\\b${m[2]}\\b[^"'\`]*\\bfrom\\s+${m[1]}\\b`, "i").test(before);
        })
        .map((m) => m.index),
    bad: [
      { path: "a.py", text: 's = db.execute("SELECT stock FROM products WHERE sku = ?", (k,)).fetchone()[0]\ndb.execute("UPDATE products SET stock = ? WHERE sku = ?", (s - 1, k))\n' },
    ],
    good: [
      { path: "a.py", text: 'db.execute("SELECT stock FROM products")\ndb.execute("UPDATE products SET stock = stock - 1 WHERE sku = ? AND stock > 0", (k,))\n' },
      { path: "a.py", text: 'db.execute("UPDATE orders SET status = ? WHERE id = ?", (s, i))\n' },
      { path: "a.py", text: 'def a():\n    db.execute("SELECT status FROM orders")\n\ndef b():\n    db.execute("UPDATE orders SET status = ?", (s,))\n' },
    ],
  },
  {
    id: "unbounded-fan-out",
    title: "One remote call per item, all at once",
    severity: "medium",
    risk: "A long list opens that many connections together and exhausts the pool, or gets the service rate limited.",
    fix: "Cap the list or the number of calls in flight, or use one batched call.",
    checklist: "reliability",
    scanSettles: false,
    languages: ["py", "js"],
    find: (file) =>
      calls(file, file.language === "py" ? /\basyncio\.gather\s*\(/g : /\bPromise\.all(?:Settled)?\s*\(/g, (_, args) =>
        (file.language === "py" ? /^\s*\*/ : /^\s*[\w.[\]]+\.map\s*\(/).test(args) && /\bfetch\b|axios|\.(?:query|execute|get|post|put|send|create|update|insert|find\w*)\s*\(/.test(args)),
    bad: [
      { path: "a.js", text: "await Promise.all(users.map((u) => fetch(u.url, { signal })));" },
      { path: "a.py", text: "await asyncio.gather(*[client.get(u) for u in urls])\n" },
    ],
    good: [{ path: "a.js", text: "await Promise.all([loadA(), loadB()]); await Promise.all(xs.map(double));" }],
  },
  {
    id: "uncapped-agent-loop",
    title: "Model called in a loop with no step limit",
    severity: "high",
    risk: "A model that keeps asking for tools never stops, and spends money until someone notices.",
    fix: "Cap steps, cost and time for each run. Check the cap before the next call, and return a clear result when it is reached.",
    checklist: "llm-agents",
    scanSettles: false,
    languages: ["py", "js"],
    find: (file) =>
      all(file.bare, /\bwhile\s*(?:True\s*:|1\s*:|\(\s*(?:true|1)\s*\)\s*\{?)|\bfor\s*\(\s*;\s*;\s*\)\s*\{?/g)
        .filter((m) => MODEL_CALL.test(file.bare.slice(m.index, m.index + 1200)))
        .map((m) => m.index),
    bad: [
      { path: "a.py", text: "while True:\n    r = client.messages.create(model=m, messages=h)\n    if done(r): break\n" },
      { path: "a.ts", text: "for (;;) { const r = await generateText({ model }); if (r.done) break; }" },
    ],
    good: [{ path: "a.py", text: "for _ in range(MAX_STEPS):\n    r = client.messages.create(model=m)\nwhile True:\n    job = queue.get()\n" }],
  },
  {
    id: "exception-text-in-reply",
    title: "Exception text sent to the caller",
    severity: "medium",
    risk: "Error text can reveal queries, paths and secrets to whoever can trigger the error.",
    fix: "Reply with a stable code and a request ID. Log the detail.",
    checklist: "security",
    scanSettles: false,
    languages: ["py", "js"],
    find(file) {
      if (file.language === "py") return all(file.bare, /\breturn\b[^\n]*(?:\b(?:repr|str)\(\s*(?:e|ex|err|exc|error)\s*\)|format_exc\(\))/g).map((m) => m.index);
      return calls(file, /\bres(?:ponse)?\s*(?:\.status\([^)]*\)\s*)?\.(?:json|send|end)\s*\(/g, (_, args) => /\b(?:e|err|error)\.(?:stack|message)\b|String\((?:e|err|error)\)/.test(args));
    },
    bad: [
      { path: "a.py", text: 'try:\n    f()\nexcept Exception as e:\n    return 500, {"error": repr(e)}\n' },
      { path: "a.js", text: "res.status(500).json({ error: err.message });" },
    ],
    good: [
      { path: "a.py", text: 'return 500, {"error": "internal", "id": str(request_id)}\n' },
      { path: "a.js", text: "log.error(err.message); res.status(500).json({ error: 'internal' });" },
    ],
  },
  {
    id: "secret-in-log",
    title: "Secret or whole request written to the log",
    severity: "high",
    risk: "Everyone with log access, and every log vendor, gets the credential or personal data.",
    fix: "Log IDs and named safe fields only.",
    checklist: "security",
    scanSettles: false,
    languages: ["py", "js"],
    find: (file) =>
      calls(file, /\b(?:console\.\w+|log(?:ger|ging)?\.\w+|print)\s*\(/g, (_, args) =>
        /\b\w*(?:password|passwd|secret|card_?(?:number|token)|cvv|access_?token|api_?key)\w*\b|\bauthorization\b|\breq(?:uest)?\.(?:body|headers)\b/i.test(args) && !/\blen\(|\bbool\(|Boolean\(|!!/.test(args)),
    bad: [
      { path: "a.py", text: 'logger.info("login %s %s", user, password)\n' },
      { path: "a.js", text: "console.log('in', req.body); logger.debug(`t=${accessToken}`);" },
    ],
    good: [{ path: "a.py", text: 'logger.warning("password reset failed for user_id=%s", user_id)\n' }],
  },
  {
    id: "breaking-migration",
    title: "Schema change that breaks the running version",
    severity: "high",
    risk: "During a rolling deploy, old and new code run together. One of them asks for a column that is not there.",
    fix: "Expand and contract: add the new shape, write both, backfill, switch reads, and drop the old one in a later release.",
    checklist: "operations",
    scanSettles: true,
    languages: ["sql", "py", "js"],
    find(file) {
      if (!isMigration(file.path)) return [];
      const statements = /\brename\s+(?:column|to)\b|\bdrop\s+(?:column|table)\b|\balter\s+column\s+\S+\s+(?:set\s+data\s+)?type\b|\bset\s+not\s+null\b|\bop\.(?:drop_column|drop_table|rename_table)\b|\bnew_column_name\s*=|\b(?:dropColumn|renameColumn|dropTable)\b/gi;
      // Undoing a change is what "down" is for.
      const down = /\bdef downgrade\b|\bexports\.down\b|\bfunction down\b|\basync down\b/.exec(file.code)?.index ?? Infinity;
      return all(file.code, statements).filter((m) => m.index < down).map((m) => m.index);
    },
    bad: [
      { path: "migrations/7.sql", text: "ALTER TABLE t RENAME COLUMN a TO b;" },
      { path: "db/migrate/7.py", text: 'def upgrade():\n    op.drop_column("t", "a")\n' },
    ],
    good: [
      { path: "migrations/7.sql", text: "-- later: DROP COLUMN a\nALTER TABLE t ADD COLUMN b TEXT;" },
      { path: "migrations/7.py", text: 'def upgrade():\n    op.add_column("t", c)\ndef downgrade():\n    op.drop_column("t", "a")\n' },
    ],
  },
  {
    id: "float-money",
    title: "Money stored as a floating-point number",
    severity: "medium",
    risk: "Sums drift by fractions of a cent and stop matching the ledger.",
    fix: "Store integer minor units, or a decimal type, plus a currency code. On live data this is a staged migration.",
    checklist: "scale",
    scanSettles: true,
    languages: ["sql"],
    find: (file) => all(file.code, /\b\w*(?:amount|price|balance|total|cost|fee)\w*\s+(?:real|float\d*|double)\b/gi).map((m) => m.index),
    bad: [{ path: "schema.sql", text: "CREATE TABLE o (id INT, amount REAL NOT NULL);" }],
    good: [{ path: "schema.sql", text: "CREATE TABLE o (amount_cents BIGINT, score REAL, price NUMERIC(12,2));" }],
  },
  {
    id: "ci-hides-failure",
    title: "CI step that cannot fail",
    severity: "medium",
    risk: "Broken code gets a green tick and is released.",
    fix: "Remove the override, and fix or delete the check.",
    checklist: "operations",
    scanSettles: true,
    languages: ["yaml"],
    find: (file) =>
      /(^|\/)\.(?:github\/workflows|circleci)\/|(^|\/)\.gitlab-ci\.ya?ml$/.test(file.path)
        ? all(file.code, /^.*\b(?:test|lint|check|tsc|mypy|pytest|unittest|audit|vet)\b.*\|\|\s*(?:true|:|exit 0).*$|\bcontinue-on-error:\s*true\b|\ballow_failure:\s*true\b/gm).map((m) => m.index)
        : [],
    bad: [
      { path: ".github/workflows/ci.yml", text: "steps:\n  - run: npm test || true\n" },
      { path: ".github/workflows/ci.yml", text: "steps:\n  - run: x\n    continue-on-error: true\n" },
    ],
    good: [{ path: ".github/workflows/ci.yml", text: "steps:\n  - run: npm test\n  - run: docker rm old || true\n" }],
  },
  {
    id: "no-graceful-shutdown",
    title: "Server that drops requests when it stops",
    severity: "medium",
    risk: "Every deploy and scale-down cuts off the requests in progress.",
    fix: "On SIGTERM stop accepting work, finish what is running, close connections, then exit within the grace period.",
    checklist: "operations",
    scanSettles: false,
    languages: ["js", "go"],
    find: (file) =>
      file.language === "go"
        ? /\bShutdown\(/.test(file.bare) ? [] : all(file.bare, /\bListenAndServe(?:TLS)?\(/g).map((m) => m.index)
        : /SIGTERM/.test(file.code) || !/createServer|express|fastify|koa|hono/i.test(file.code) ? [] : all(file.bare, /\.listen\s*\(/g).slice(0, 1).map((m) => m.index),
    bad: [{ path: "server.js", text: "import { createServer } from 'node:http';\ncreateServer(app).listen(80);" }],
    good: [{ path: "server.js", text: "import express from 'express';\nconst s = app.listen(80); process.on('SIGTERM', () => s.close());" }],
  },
];

export const ruleById = new Map(RULES.map((rule) => [rule.id, rule]));

export interface Match {
  rule: Rule;
  path: string;
  line: number;
  /** The matching line with its spacing collapsed. Used for the fingerprint, never returned. */
  snippet: string;
}

export function applyRules(file: SourceFile): Match[] {
  return RULES.filter((rule) => rule.languages.includes(file.language)).flatMap((rule) =>
    [...new Set(rule.find(file))].sort((a, b) => a - b).map((index) => {
      // Patterns anchored to a line can start on its indentation or line break.
      const start = index + (/^\s*/.exec(file.text.slice(index))?.[0].length ?? 0);
      const line = lineAt(file.text, start);
      return { rule, path: file.path, line, snippet: file.text.split("\n")[line - 1]!.trim().replace(/\s+/g, " ") };
    }),
  );
}

export { languageOf };
