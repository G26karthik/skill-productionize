import { between, languageOf, type Language } from "./source.ts";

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
/** The code inside a loop, as far as it can be told from brackets or indentation. */
function loopBody(file: SourceFile, start: number, head: string): string {
  const from = start + head.length;
  const near = file.bare.slice(from, from + 1200);
  if (file.language !== "py") return (head.endsWith("{") && between(file.bare, from - 1)?.slice(0, 1200)) || near;
  const indent = start - (file.bare.lastIndexOf("\n", start) + 1);
  const end = near.search(new RegExp("\\n[ \\t]{0," + indent + "}[^\\s]"));
  return end === -1 ? near : near.slice(0, end);
}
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
    languages: ["py", "js", "go", "jvm", "rs", "php"],
    find(file) {
      // Ruby's Net::HTTP and .NET's HttpClient have a limit by default (60 and 100 seconds), so they are not listed here.
      if (file.language === "rs") return all(file.bare, /\breqwest::(?:blocking::)?(?:get\s*\(|Client::new\s*\(\))/g).map((m) => m.index);
      if (file.language === "jvm") return all(file.bare, /\bHttpClient\.newHttpClient\s*\(\)|\bnew\s+RestTemplate\s*\(\)/g).map((m) => m.index);
      if (file.language === "php") {
        return [
          ...(/CURLOPT_TIMEOUT/.test(file.bare) ? [] : all(file.bare, /\bcurl_init\s*\(/g).map((m) => m.index)),
          ...(/GuzzleHttp/.test(file.code) ? calls(file, /\bnew\s+(?:\\?GuzzleHttp\\)?Client\s*\(/g, (args) => !/timeout|\$/i.test(args)) : []),
        ];
      }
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
      { path: "a.rs", text: "let c = reqwest::Client::new();" },
      { path: "A.java", text: "HttpClient c = HttpClient.newHttpClient();" },
      { path: "a.php", text: "<?php $c = curl_init($url); curl_setopt($c, CURLOPT_RETURNTRANSFER, true);" },
    ],
    good: [
      { path: "a.py", text: "r = requests.get(url, timeout=5)\n# requests.get(url)\n" },
      { path: "a.js", text: "await fetch(url, { signal: AbortSignal.timeout(5000) }); cache.fetch(key); await fetch(url, options);" },
      { path: "a.go", text: "c := &http.Client{Timeout: time.Second}\n" },
      { path: "a.rs", text: "let c = reqwest::Client::builder().timeout(T).build()?; // reqwest::Client::new()\nfn f<'a>(x: &'a str) {}" },
      { path: "A.kt", text: "val c = HttpClient.newBuilder().connectTimeout(T).build()" },
      { path: "a.php", text: "<?php $c = curl_init($url); curl_setopt($c, CURLOPT_TIMEOUT, 5); # curl_init()" },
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
    languages: ["py", "js", "jvm", "cs", "php", "rb", "go", "rs"],
    find(file) {
      const patterns: Partial<Record<Language, RegExp>> = {
        py: /^[ \t]*except\b[^\n]*:[ \t]*(?:\n[ \t]+)?(?:pass|continue|\.\.\.)[ \t]*$/gm,
        rb: /\brescue\s+nil\b|^[ \t]*rescue\b(?:[ \t]+(?:StandardError|Exception))?(?:[ \t]*=>[ \t]*\w+)?[ \t]*\n\s*end\b/gm,
        go: /\bif\s+(?:[^{\n]*;\s*)?err\s*!=\s*nil\s*\{\s*\}/g,
        rs: /\blet\s+_\s*=\s*[^;\n]{0,300}\.(?:commit|save|execute|publish|write_all)\s*\([^;\n]{0,300};/g,
      };
      const pattern = patterns[file.language] ?? /\bcatch\s*(?:\([^)]{0,300}\)\s*)?(?:when\s*\([^)]{0,300}\)\s*)?\{\s*\}/g;
      // A comment inside is taken as a reason.
      return all(file.bare, pattern).filter((m) => file.text.slice(m.index, m.index + m[0].length) === m[0]).map((m) => m.index);
    },
    bad: [
      { path: "a.py", text: "try:\n    f()\nexcept Exception:\n    pass\n" },
      { path: "a.ts", text: "try { f() } catch (e) {}" },
      { path: "A.java", text: "try { f(); } catch (IOException e) {\n}" },
      { path: "A.cs", text: "try { F(); } catch (Exception) { }" },
      { path: "a.php", text: "<?php try { f(); } catch (Exception $e) {}" },
      { path: "a.rb", text: "begin\n  f\nrescue StandardError => e\nend\nx = load rescue nil\n" },
      { path: "a.go", text: "if err := f(); err != nil {\n}\n" },
      { path: "a.rs", text: "let _ = tx.commit().await;" },
    ],
    good: [
      { path: "a.py", text: "try:\n    f()\nexcept KeyError:\n    pass  # absent is fine\n" },
      { path: "a.ts", text: "try { f() } catch { /* already closed */ }" },
      { path: "a.rb", text: "begin\n  f\nrescue IOError => e\n  log(e)\nend\n" },
      { path: "a.go", text: "if err != nil {\n\treturn err\n}\n" },
      { path: "a.rs", text: "let _ = tx.send(done); tx.commit().await?;" },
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
    languages: ["py", "js", "go", "jvm", "rs", "cs", "rb", "php"],
    find(file) {
      const secret = "\\w*(?:SECRET|TOKEN|PASSWORD|API_?KEY|PRIVATE_?KEY)\\w*";
      const read = `\\(\\s*["']${secret}["']\\s*`;
      const some = `["'][^"'\\n]+["']`;
      const patterns: Partial<Record<Language, string>> = {
        py: `(?:environ\\.get|getenv)${read},\\s*${some}`,
        go: `\\bcmp\\.Or\\(\\s*os\\.Getenv${read}\\)\\s*,\\s*${some}`,
        jvm: `\\bgetOrDefault${read},\\s*${some}|\\bgetenv${read}\\)\\s*\\?:\\s*${some}`,
        rs: `\\benv::var${read}\\)\\s*\\.unwrap_or(?:_else)?\\(\\s*(?:\\|_\\|\\s*)?(?:String::from\\()?${some}`,
        cs: `\\bGetEnvironmentVariable${read}\\)\\s*\\?\\?\\s*${some}`,
        rb: `\\bENV\\.fetch${read},\\s*${some}|\\bENV\\[["']${secret}["']\\]\\s*\\|\\|\\s*${some}`,
        php: `\\b(?:env|getenv)${read}(?:,\\s*|\\)\\s*\\?:\\s*)${some}`,
      };
      const own = patterns[file.language];
      const pattern =
        own
          ? new RegExp(own, "g")
          : new RegExp(`\\benv(?:\\.${secret}|\\[["']${secret}["']\\])\\s*(?:\\|\\||\\?\\?)\\s*["'\`][^"'\`\\n]+["'\`]`, "g");
      return all(file.code, pattern).map((m) => m.index);
    },
    bad: [
      { path: "a.py", text: 'K = os.environ.get("JWT_SECRET", "changeme")\n' },
      { path: "a.js", text: "const k = process.env.API_KEY || 'dev-key';" },
      { path: "a.go", text: 'key := cmp.Or(os.Getenv("JWT_SECRET"), "dev")' },
      { path: "A.java", text: 'String k = System.getenv().getOrDefault("JWT_SECRET", "dev");' },
      { path: "a.kt", text: 'val k = System.getenv("JWT_SECRET") ?: "dev"' },
      { path: "a.rs", text: 'let k = env::var("JWT_SECRET").unwrap_or_else(|_| "dev".into());' },
      { path: "A.cs", text: 'var k = Environment.GetEnvironmentVariable("JWT_SECRET") ?? "dev";' },
      { path: "a.rb", text: "k = ENV.fetch('JWT_SECRET', 'dev')\n" },
      { path: "a.php", text: "<?php return ['key' => env('API_KEY', 'dev')];" },
    ],
    good: [
      { path: "a.py", text: 'K = os.environ["JWT_SECRET"]\nR = os.environ.get("REGION", "eu")\nT = os.environ.get("API_TOKEN", "")\n' },
      { path: "a.js", text: "const k = process.env.API_KEY ?? fail('API_KEY');" },
      { path: "a.rb", text: "k = ENV.fetch('JWT_SECRET')\nr = ENV.fetch('REGION', 'eu')\n" },
      { path: "a.php", text: "<?php return ['key' => env('API_KEY'), 'p' => env('DB_PASSWORD', '')];" },
      { path: "a.rs", text: 'let k = env::var("JWT_SECRET").expect("JWT_SECRET is not set");' },
    ],
  },
  {
    id: "signature-compared-with-equals",
    title: "Signature compared with ordinary equality",
    severity: "medium",
    risk: "The comparison stops at the first wrong byte, so response times help an attacker guess a valid signature.",
    fix: "Use a constant-time comparison: hmac.compare_digest, crypto.timingSafeEqual, hmac.Equal, MessageDigest.isEqual, CryptographicOperations.FixedTimeEquals, secure_compare or hash_equals.",
    checklist: "security",
    scanSettles: true,
    languages: ["py", "js", "go", "cs", "rb", "php", "jvm"],
    find: (file) =>
      file.language === "jvm" ? all(file.bare, /\b\w*(?:signature|hmac)\w*(?:\(\))?\.equals\s*\(/gi).map((m) => m.index) :
      all(file.code, /^.*(?:[=!]==?).*$/gm)
        .filter(([line]) => /\b\w*(?:signature|hmac|digest)\w*\b/i.test(line) && /(?:signature|hmac|digest|expected)[^=!\n]*[=!]==?\s*[$\w."'\[(]|[=!]==?\s*\$?\w*(?:signature|hmac|digest|expected)/i.test(line))
        .filter(([line]) => !/[=!]==?\s*(?:null|undefined|None|nil|true|false|""|''|\d)|typeof|\.length|len\(|algorithm/i.test(line))
        .map((m) => m.index),
    bad: [
      { path: "a.py", text: 'if headers.get("X-Signature") == expected:\n    ok()\n' },
      { path: "a.js", text: "if (signature !== hmac.digest('hex')) throw new Error('no');" },
      { path: "a.php", text: "<?php if ($signature == $expected) { ok(); }" },
      { path: "a.rb", text: "head 401 unless signature == expected\n" },
      { path: "A.java", text: "if (!signature.equals(expected)) throw new Denied();" },
    ],
    good: [
      { path: "a.py", text: 'if hmac.compare_digest(sig, expected):\n    ok()\nif signature == None:\n    no()\n' },
      { path: "a.js", text: "if (signature === undefined) return; const digest = hash(x);" },
      { path: "a.php", text: "<?php if (hash_equals($expected, $signature)) { ok(); }" },
      { path: "A.java", text: "if (MessageDigest.isEqual(signature, expected)) ok();" },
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
    languages: ["py", "js", "go", "jvm", "rs", "cs", "rb", "php"],
    find: (file) =>
      all(file.code, /\bupdate\s+(\w+)\s+set\s+(\w+)\s*=\s*(?:\?|\$\d|%s|:\w+|@\w+|\$?\{)/gi)
        .filter((m) => {
          // Only the function the update is in.
          const before = file.code.slice(Math.max(0, m.index - 1800), m.index).split(/^\s*(?:async\s+)?def\s|\bfunction\b|\bfunc\s|\bfn\s|\bfun\s|^\s*(?:public|private|protected|internal)\b/m).at(-1)!;
          return new RegExp(`\\bselect\\b[^"'\`]*\\b${m[2]}\\b[^"'\`]*\\bfrom\\s+${m[1]}\\b`, "i").test(before);
        })
        .map((m) => m.index),
    bad: [
      { path: "a.py", text: 's = db.execute("SELECT stock FROM products WHERE sku = ?", (k,)).fetchone()[0]\ndb.execute("UPDATE products SET stock = ? WHERE sku = ?", (s - 1, k))\n' },
      { path: "a.go", text: 'func sell() {\n\tdb.QueryRow("SELECT stock FROM products WHERE sku = $1", k).Scan(&s)\n\tdb.Exec("UPDATE products SET stock = $1 WHERE sku = $2", s-1, k)\n}\n' },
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
    find(file) {
      const models = all(file.bare, new RegExp(MODEL_CALL, "g")).map((m) => m.index);
      let next = 0;
      return all(file.bare, /\bwhile\s*(?:True\s*:|1\s*:|\(\s*(?:true|1)\s*\)\s*\{?)|\bfor\s*\(\s*;\s*;\s*\)\s*\{?/g)
        .filter((m) => {
          const from = m.index + m[0].length;
          while (models[next]! < from) next++;
          return models[next]! < from + 1200 && models[next]! < from + loopBody(file, m.index, m[0]).length;
        })
        .map((m) => m.index);
    },
    bad: [
      { path: "a.py", text: "while True:\n    r = client.messages.create(model=m, messages=h)\n    if done(r): break\n" },
      { path: "a.ts", text: "for (;;) { const r = await generateText({ model }); if (r.done) break; }" },
    ],
    good: [{ path: "a.py", text: "for _ in range(MAX_STEPS):\n    r = client.messages.create(model=m)\nwhile True:\n    job = queue.get()\n" }, { path: "a.py", text: "class S:\n    def new_key(self):\n        while True:\n            if free(k):\n                return k\n\n    def build(self):\n        return self.model(k)\n" }],
  },
  {
    id: "exception-text-in-reply",
    title: "Exception text sent to the caller",
    severity: "medium",
    risk: "Error text can reveal queries, paths and secrets to whoever can trigger the error.",
    fix: "Reply with a stable code and a request ID. Log the detail.",
    checklist: "security",
    scanSettles: false,
    languages: ["py", "js", "go", "jvm", "cs", "rb", "php"],
    find(file) {
      const patterns: Partial<Record<Language, RegExp>> = {
        go: /\bhttp\.Error\s*\(\s*\w+\s*,\s*(?:err\.Error\(\)|fmt\.Sprint\w*\([^\n]*\berr\b)/g,
        jvm: /\bResponseEntity\b[^;\n]*\b(?:e|ex|err|exception)\.(?:getMessage\(\)|message\b|toString\(\))/g,
        cs: /\b(?:BadRequest|Problem|StatusCode|Ok|Json|NotFound|Conflict)\s*\([^;\n]*\b(?:e|ex|err|exception)\.(?:Message|StackTrace|ToString\(\))/g,
        rb: /\brender\b[^\n]*\b(?:e|ex|err|error|exception)\.(?:message|full_message|backtrace)\b/g,
        php: /\b(?:echo|die|exit|json|json_encode|response)\b[^;\n]*->(?:getMessage|getTraceAsString)\(\)/g,
      };
      const own = patterns[file.language];
      if (own) return all(file.bare, own).map((m) => m.index);
      if (file.language === "py") return all(file.bare, /\breturn\b[^\n]*(?:\b(?:repr|str)\(\s*(?:e|ex|err|exc|error)\s*\)|format_exc\(\))/g).map((m) => m.index);
      return calls(file, /\bres(?:ponse)?\s*(?:\.status\([^)]{0,300}\)\s*)?\.(?:json|send|end)\s*\(/g, (_, args) => /\b(?:e|err|error)\.(?:stack|message)\b|String\((?:e|err|error)\)/.test(args));
    },
    bad: [
      { path: "a.py", text: 'try:\n    f()\nexcept Exception as e:\n    return 500, {"error": repr(e)}\n' },
      { path: "a.js", text: "res.status(500).json({ error: err.message });" },
      { path: "a.go", text: "http.Error(w, err.Error(), 500)" },
      { path: "A.java", text: "return ResponseEntity.status(500).body(e.getMessage());" },
      { path: "A.cs", text: "return StatusCode(500, ex.Message);" },
      { path: "a.rb", text: "render json: { error: e.message }, status: 500\n" },
      { path: "a.php", text: "<?php return response()->json(['error' => $e->getMessage()], 500);" },
    ],
    good: [
      { path: "a.py", text: 'return 500, {"error": "internal", "id": str(request_id)}\n' },
      { path: "a.js", text: "log.error(err.message); res.status(500).json({ error: 'internal' });" },
      { path: "a.go", text: 'log.Print(err.Error()); http.Error(w, "internal error", 500)' },
      { path: "a.php", text: "<?php Log::error($e->getMessage()); return response()->json(['error' => 'internal'], 500);" },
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
    languages: ["py", "js", "go", "jvm", "rs", "cs", "php"],
    find: (file) =>
      calls(file, file.language === "rs" ? /\b(?:trace|debug|info|warn|error|println|eprintln)!\s*\(/g : /(?<![A-Za-z0-9])(?:console\.\w+|log(?:ger|ging)?\.\w+|slog\.\w+|Log::\w+|error_log|print)\s*\(/gi, (_, args) =>
        /\b\w*(?:password|passwd|secret|card_?(?:number|token)|cvv|access_?token|api_?key)\w*\b|\bauthorization\b|\breq(?:uest)?\.(?:body|headers)\b|\$request->all\(\)|\br\.Header\b/i.test(args) && !/\blen\(|\bbool\(|Boolean\(|!!|\.(?:length|size|Length)\b/.test(args)),
    bad: [
      { path: "a.py", text: 'logger.info("login %s %s", user, password)\n' },
      { path: "a.js", text: "console.log('in', req.body); logger.debug(`t=${accessToken}`);" },
      { path: "a.go", text: 'slog.Info("login", "user", user, "password", password)' },
      { path: "A.cs", text: '_logger.LogInformation("login {User} {Password}", user, password);' },
      { path: "a.rs", text: 'info!("login {} {}", user, password);' },
      { path: "a.php", text: "<?php Log::info('in', $request->all());" },
    ],
    good: [
      { path: "a.py", text: 'logger.warning("password reset failed for user_id=%s", user_id)\n' },
      { path: "A.java", text: 'log.info("password changed for {}", userId);' },
    ],
  },
  {
    id: "breaking-migration",
    title: "Schema change that breaks the running version",
    severity: "high",
    risk: "During a rolling deploy, old and new code run together. One of them asks for a column that is not there.",
    fix: "Expand and contract: add the new shape, write both, backfill, switch reads, and drop the old one in a later release.",
    checklist: "operations",
    scanSettles: true,
    languages: ["sql", "py", "js", "rb", "php", "cs"],
    find(file) {
      if (!isMigration(file.path)) return [];
      const statements = /\brename\s+(?:column|to)\b|\bdrop\s+(?:column|table)\b|\balter\s+column\s+\S+\s+(?:set\s+data\s+)?type\b|\bset\s+not\s+null\b|\bop\.(?:drop_column|drop_table|rename_table)\b|\bnew_column_name\s*=|\b(?:dropColumn|renameColumn|dropTable|remove_column|rename_column|drop_table|rename_table)\b/gi;
      // Undoing a change is what "down" is for.
      const down = /\bdef downgrade\b|\bexports\.down\b|\bfunction down\b|\basync down\b|\bdef down\b|\bvoid Down\(/.exec(file.code)?.index ?? Infinity;
      return all(file.code, statements).filter((m) => m.index < down).map((m) => m.index);
    },
    bad: [
      { path: "migrations/7.sql", text: "ALTER TABLE t RENAME COLUMN a TO b;" },
      { path: "db/migrate/7.py", text: 'def upgrade():\n    op.drop_column("t", "a")\n' },
      { path: "db/migrate/7.rb", text: "def change\n  remove_column :t, :a\nend\n" },
      { path: "Migrations/7.cs", text: 'void Up(M b) { b.DropColumn("a", "t"); }' },
    ],
    good: [
      { path: "migrations/7.sql", text: "-- later: DROP COLUMN a\nALTER TABLE t ADD COLUMN b TEXT;" },
      { path: "migrations/7.py", text: 'def upgrade():\n    op.add_column("t", c)\ndef downgrade():\n    op.drop_column("t", "a")\n' },
      { path: "database/migrations/7.php", text: "<?php public function up() { $t->string('a'); } public function down() { $t->dropColumn('a'); }" },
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
  const lines = file.text.split("\n");
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  const space = /\s*/y;
  return RULES.filter((rule) => rule.languages.includes(file.language)).flatMap((rule) => {
    // Matches come in order, so one walk down the file finds all their lines.
    let at = 0;
    return [...new Set(rule.find(file))].sort((a, b) => a - b).map((index) => {
      // Patterns anchored to a line can start on its indentation or line break.
      space.lastIndex = index;
      const start = index + space.exec(file.text)![0].length;
      while (at + 1 < starts.length && starts[at + 1]! <= start) at++;
      return { rule, path: file.path, line: at + 1, snippet: lines[at]!.trim().replace(/\s+/g, " ") };
    });
  });
}

export { languageOf };
