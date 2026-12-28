import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { project, put } from "./helpers.ts";

const SERVER = fileURLToPath(new URL("../dist/productionize.mjs", import.meta.url));
const APP = "export const total = (items) => items[0];\n";
const FIX = "export const total = (items) => items.reduce((a, b) => a + b, 0);\n";
const TEST = 'import assert from "node:assert";\nimport { test } from "node:test";\nimport { total } from "./cart.mjs";\ntest("adds", () => assert.equal(total([1, 2]), 3));\n';
const FINDING = { title: "Total ignores items", trigger: "A cart with two items", outcome: "The customer pays too little", severity: "high", files: ["cart.mjs"], status: "open" };

type Era = "2025" | "2026";
async function connect(t: TestContext, root: string, { era = "2026" as Era, answer, args = [] as string[] }: { era?: Era; answer?: "accept" | "decline"; args?: string[] } = {}) {
  const asked: string[] = [];
  const client = new Client(
    { name: "test", version: "1" },
    { capabilities: answer ? { elicitation: { form: {} } } : {}, ...(era === "2026" && { versionNegotiation: { mode: "auto" as const } }) },
  );
  if (answer) {
    client.setRequestHandler("elicitation/create", async (request) => {
      asked.push(request.params.message);
      return answer === "accept" ? { action: "accept", content: { allow: true } } : { action: "decline" };
    });
  }
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER, "--root", root, ...args], stderr: "ignore" }));
  t.after(() => client.close());
  const call = async (name: string, input: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: input });
    const first = (result.content as { type: string; text: string }[])[0]!.text;
    return { text: first, error: result.isError === true, data: result.structuredContent as any };
  };
  return { client, call, asked };
}

for (const era of ["2025", "2026"] as const) {
  test(`a ${era} client can go from scan to a passed gate, and is asked once before tests run`, async (t) => {
    const root = project(t, { "cart.mjs": APP });
    const { call, asked } = await connect(t, root, { era, answer: "accept" });
    assert.equal((await call("scan_repo")).data.total, 0);
    const id = (await call("record_finding", { findings: [FINDING] })).data.saved[0].id;
    assert.match((await call("check_gate")).text, /BLOCKED/);
    put(root, { "cart.mjs": FIX, "cart.test.mjs": TEST });
    const proof = await call("prove_fix", { test_file: "cart.test.mjs", claims: [{ finding_id: id, test_name: "adds" }] });
    assert.equal(proof.data?.results[0].result, "proven", proof.text);
    await call("prove_fix", { test_file: "cart.test.mjs", claims: [{ finding_id: id, test_name: "adds" }] });
    assert.equal(asked.length, 1);
    assert.match(asked[0]!, /cart\.test\.mjs.*your rights/s);
    const gate = await call("check_gate");
    assert.equal(gate.data.gate, "passed", gate.text);
    assert.match(gate.data.evidence_markdown, /proven \| cart\.test\.mjs: adds/);
  });
}

test("tests do not run when the user says no, or cannot be asked", async (t) => {
  for (const [answer, message] of [["decline", /did not allow/], [undefined, /cannot ask the user.*--allow-run/]] as const) {
    const root = project(t, { "cart.mjs": APP });
    const { call } = await connect(t, root, { answer });
    await call("scan_repo");
    const id = (await call("record_finding", { findings: [FINDING] })).data.saved[0].id;
    put(root, { "cart.mjs": FIX, "cart.test.mjs": TEST });
    const proof = await call("prove_fix", { test_file: "cart.test.mjs", claims: [{ finding_id: id, test_name: "adds" }] });
    assert.equal(proof.error, true);
    assert.match(proof.text, message);
  }
});

test("the model cannot mark its own work as proven", async (t) => {
  const { call } = await connect(t, project(t, { "cart.mjs": APP }));
  assert.equal((await call("record_finding", { findings: [{ ...FINDING, status: "proven" }] })).error, true);
  const { data } = await call("record_finding", { findings: [{ ...FINDING, proof: { result: "proven" } }] });
  assert.equal((await call("check_gate")).data.counts.open, 1);
  assert.equal((await call("record_finding", { findings: [{ id: data.saved[0].id, status: "dismissed" }] })).error, true, "a dismissal needs a reason");
});

test("a scan candidate needs a real trigger before it is a finding", async (t) => {
  const { call } = await connect(t, project(t, { "a.py": "r = requests.get(u)\n" }));
  const [candidate] = (await call("scan_repo")).data.candidates;
  assert.match((await call("record_finding", { findings: [{ id: candidate.id, status: "open" }] })).text, /name the trigger/);
  assert.equal((await call("record_finding", { findings: [{ id: candidate.id, status: "open", trigger: "The API hangs" }] })).error, false);
  assert.equal((await call("scan_repo")).data.candidates[0].status, "open", "a new scan keeps the judgement");
});

test("bad input gives an error the model can act on", async (t) => {
  const { call } = await connect(t, project(t, { "cart.mjs": APP }));
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ["record_finding", { findings: [{ ...FINDING, files: ["../../etc/passwd"] }] }, /Outside the project/],
    ["record_finding", { findings: [{ ...FINDING, files: ["nope.js"] }] }, /No such file/],
    ["record_finding", { findings: [{ id: "../../x", status: "open" }] }, /Invalid arguments/],
    ["prove_fix", { test_file: "--eval=1", claims: [{ finding_id: "abc", test_name: "x" }] }, /No such file/],
    ["scan_repo", { path: "../.." }, /inside the project/],
    ["estimate_load", { inputs: [{ name: "latency_ms", value: 5, source: "user" }] }, /Not enough inputs/],
  ];
  for (const [name, input, message] of cases) {
    const result = await call(name, input);
    assert.equal(result.error, true, name);
    assert.match(result.text, message);
  }
});

test("a wrong project folder is explained, and the server stays up", async (t) => {
  const { call } = await connect(t, "/no/such/folder");
  assert.match((await call("scan_repo")).text, /--root/);
  assert.match((await call("get_checklist", { topic: "workflow" })).text, /# productionize/);
});

test("long results come in pages and stay small", async (t) => {
  const { call } = await connect(t, project(t, { "a.py": Array.from({ length: 95 }, (_, i) => `r${i} = requests.get(u${i})`).join("\n") }));
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const result = await call("scan_repo", cursor ? { cursor } : {});
    assert.ok(result.text.length < 12_000, "page is too long");
    for (const candidate of result.data.candidates) seen.add(candidate.id);
    cursor = result.data.next_cursor;
  } while (cursor);
  assert.equal(seen.size, 95);
  assert.ok((await call("check_gate")).text.length < 30_000);
});

test("the tool list is small and says what each tool may do", async (t) => {
  const { client } = await connect(t, project(t, { "cart.mjs": APP }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["audit", "check_gate", "estimate_load", "get_checklist", "prove_fix", "record_finding", "rehearse_deploy", "scan_repo"]);
  assert.deepEqual(tools.filter((tool) => tool.annotations?.readOnlyHint).map((tool) => tool.name).sort(), ["check_gate", "estimate_load", "get_checklist"]);
  assert.ok(JSON.stringify(tools).length < 20_000, `tool list is ${JSON.stringify(tools).length} characters`);
  assert.match(client.getInstructions() ?? "", /scan_repo before any change/);
});

test("two findings never become one", async (t) => {
  const { call } = await connect(t, project(t, { "cart.mjs": APP }));
  const other = { ...FINDING, trigger: "A negative price", outcome: "The shop pays the customer" };
  assert.match((await call("record_finding", { findings: [FINDING, other] })).text, /different titles/);
  assert.match((await call("check_gate")).text, /no findings/, "nothing was saved");
  const { id } = (await call("record_finding", { findings: [FINDING] })).data.saved[0];
  const clash = await call("record_finding", { findings: [other] });
  assert.equal(clash.error, true);
  assert.ok(clash.text.includes(id));
  assert.equal((await call("record_finding", { findings: [{ ...FINDING, status: "dismissed", reason: "x" }] })).data.saved[0].id, id, "the same finding again is an update");
});

test("the evidence table starts with what was judged, and says what it leaves out", async (t) => {
  const { call } = await connect(t, project(t, { "cart.mjs": APP, "a.py": Array.from({ length: 101 }, (_, i) => `r = requests.get(u${i})`).join("\n") }));
  await call("scan_repo");
  await call("record_finding", { findings: [{ ...FINDING, title: "Zebra" }] });
  const { evidence_markdown } = (await call("check_gate")).data;
  assert.match(evidence_markdown, /\|---\|\n\| zebra/);
  assert.match(evidence_markdown, /2 more findings are not shown/);
});

test("a client that can only open links is told about --allow-run", async (t) => {
  const root = project(t, { "cart.mjs": APP, "cart.test.mjs": TEST });
  const client = new Client({ name: "test", version: "1" }, { capabilities: { elicitation: { url: {} } } });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER, "--root", root], stderr: "ignore" }));
  t.after(() => client.close());
  const result = await client.callTool({ name: "prove_fix", arguments: { test_file: "cart.test.mjs", claims: [{ finding_id: "abc", test_name: "adds" }] } });
  assert.match(JSON.stringify(result.content), /--allow-run/);
});
