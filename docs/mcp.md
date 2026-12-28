# The MCP server

It gives an agent eight tools to find production defects, prove fixes and check the evidence. It runs on
your machine, needs no account, makes no network calls, and stays inside one project folder. How and why it is
built this way: [architecture.md](architecture.md).

Needs Node 22.18 or newer, and git for proofs.

## Install

**Claude Code** gets it with the plugin:

```
/plugin install productionize --marketplace G26karthik/skill-productionize
```

**Any other client:** clone this repository, then add the server with the project folder.

```bash
codex mcp add productionize -- node /path/to/skill-productionize/mcp/dist/productionize.mjs --root /path/to/project
```

```json
{
  "mcpServers": {
    "productionize": {
      "command": "node",
      "args": ["/path/to/skill-productionize/mcp/dist/productionize.mjs", "--root", "/path/to/project"]
    }
  }
}
```

**Claude Desktop:** open `productionize.mcpb` from the [releases page](https://github.com/G26karthik/skill-productionize/releases) and choose the project folder.

## Use

Ask for what you want: "make this service production ready", or "audit this and change nothing". The usual order:

1. `scan_repo` saves the starting point and lists places to read. `audit` hands out the code part by part, so that nothing is left out.
2. For an application, `rehearse_deploy` starts it and shows what breaks. The agent saves its findings with `record_finding`.
3. It fixes them and writes tests.
4. `prove_fix` asks you once whether it may run the project's tests, then runs them with and without each fix. It also names changed lines that no test needs.
5. `check_gate` lists what is open, unproven or unexplained, and returns the evidence table for the report.

If your client cannot show the question in step 4, add `--allow-run` to the arguments, but only for projects whose code
you would run anyway.

Findings are saved in `.productionize/findings/`. Commit them if you want the next person or agent to carry on. Delete the
folder to start again.

## The deploy rehearsal

`rehearse_deploy` needs a recipe: how to start the application, test settings, and a few normal requests. The agent writes it, and it is saved in `.productionize/rehearsal.json`. Everything after
that is fixed: 20 checks, each of them pass, fail or unknown. A check that could not run is unknown, never a pass. It works for anything that answers HTTP and can start on your machine without
Docker. Packages have to be installed already. Other services are replaced by a stand-in that can answer, fail or hang.

Only put test values in the recipe. The application runs with your rights, and the rehearsal cannot run inside `--sandbox`.

Windows has no SIGTERM, so the shutdown check needs Linux or macOS. In CI, after a commit of the recipe:

```bash
node /path/to/skill-productionize/mcp/dist/productionize.mjs rehearse --allow-run
```

## Languages

| | Proofs with | Scan |
|---|---|---|
| JavaScript, TypeScript | `node:test`, Jest, Vitest | yes |
| Python | pytest, unittest | yes |
| Go | `go test` | yes |
| Rust | `cargo test` | yes |
| Java, Kotlin | JUnit through Maven or Gradle (tested with Java) | yes |
| C# | `dotnet test` with xUnit (NUnit and MSTest are supported but not tested here) | yes |
| PHP | PHPUnit | yes |
| Ruby | RSpec, Minitest | yes |

The project's packages must be installed first. A test is started from the top of the project. If it does not pass there with the fix, it is started from the folder of its own
package, and through `tsx` when the project's scripts use it. For any other language, the skill still works: the agent runs the test itself
and the fix is recorded as unproven.

## In CI

On GitHub, with the action in this repository:

```yaml
on: pull_request
permissions:
  contents: read
jobs:
  productionize:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - uses: G26karthik/skill-productionize@v4.0.0
        # with:
        #   rerun-proofs: true
```

It remarks on the lines of the pull request and writes a summary that says what sets each defect off, what goes wrong and what to do.

**It judges only what the pull request changes.** Old candidates and findings that were merged before are counted, not judged, so you can
switch it on in an old project. A new candidate has to be judged. A new finding of high or critical severity needs a proof, or a person who
merges it anyway; without one the check is red. A defect that was fixed and comes back counts as new. In a pull request, a weaker test is a remark,
unless a proof rests on that test. Changed files that are too large to scan are named, so that you can read them yourself.

**`rerun-proofs`** runs the proofs of this change again, so an edited findings file does not help. That runs code from the pull request. Install
the project's packages first, and leave it off where that code can reach secrets, as with `pull_request_target`.

**A red check** says what it wants. If a line is not judged yet, fix it, or let your agent record a decision with `record_finding` and commit `.productionize/`. If the
checker is wrong, that decision is `dismissed`, with the reason. A dismissed finding of high or critical severity stays red until a person merges it anyway.

Anywhere else, run the command in your project:

```bash
node /path/to/skill-productionize/mcp/dist/productionize.mjs gate --base origin/main --rerun-proofs --allow-run
```

| Exit code | Meaning |
|---|---|
| 0 | passed |
| 1 | blocked |
| 2 | incomplete: remarks, nothing that blocks |
| 3 | it could not run |

It needs the full git history and changes no file. `--json` gives the full evidence with commit, base, time and version, to keep with a release. `uncommitted` in it names files that differ from that commit, and should be empty then. `--sarif <file>` writes the
findings for GitHub code scanning, which is free for public repositories and part of a paid plan for private ones.

`productionize.mjs scan` lists candidates, explains them and writes nothing.

## With other scanners

Secrets, dependencies and workflows need tools of their own. Run the ones you like and import their results. Each becomes a candidate that has to be judged:

```bash
zizmor --offline --format=sarif . > zizmor.sarif
node /path/to/skill-productionize/mcp/dist/productionize.mjs import zizmor.sarif
```

Any tool that writes SARIF 2.1.0 works. Good ones are [betterleaks](https://github.com/betterleaks/betterleaks) for secrets (the successor of gitleaks, which now gets security fixes only),
[osv-scanner](https://github.com/google/osv-scanner) for dependencies, [zizmor](https://github.com/zizmorcore/zizmor) for workflows and [Opengrep](https://github.com/opengrep/opengrep) for code. Only
rule names and places are kept, because messages can hold secrets. The import was tried with zizmor.

## In a sandbox

Tests run with your rights. To take those away, start the server or the gate with `--sandbox` and a command that builds the walls. If the command
is missing or fails, no test runs. On Linux with [bubblewrap](https://github.com/containers/bubblewrap), this gives no network and a read-only disk:

```bash
--sandbox "bwrap --ro-bind / / --dev /dev --proc /proc --bind {temp} {temp} --unshare-net --die-with-parent"
```

`{temp}` is the folder with the copies. Tools that write a cache need that folder too, for example `--bind /home/me/.cache/go-build /home/me/.cache/go-build`. For names with
spaces, give a JSON list. bubblewrap and `sandbox-exec` on macOS are tested with `node:test`.

On Windows, the sandbox of [Codex](https://github.com/openai/codex) works without administrator rights. It blocks the network, and writing outside the temporary folders. Tried by hand on
Windows 11 with Codex 0.180, `node:test` and `unittest`, not in CI. Give the program itself, not npm's start script:

```bash
--sandbox '["C:/Users/me/AppData/Roaming/npm/node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe", "sandbox", "-c", "windows.sandbox=\"mxc\"", "-P", ":workspace", "--"]'
```

Other tools and [sandbox-runtime](https://github.com/anthropics/sandbox-runtime) should work and are not tested.

## Releasing a new version

1. Set the version in `mcp/package.json`, `mcp/manifest.json`, `plugin.json`, `.claude-plugin/plugin.json` and `SKILL.md`.
2. Run `npm test` in `mcp/` and commit, including `mcp/dist`.
3. Set the action's version in this file, and push a tag such as `v4.0.0`. The release workflow tests again, creates the GitHub release with `productionize.mcpb`, and
   publishes to the [MCP Registry](https://modelcontextprotocol.io/registry/quickstart.md). It logs in with GitHub's short-lived identity, so there is
   no token to store.
4. Run `directory/build.sh && git push origin claude-directory`. This refreshes the skill-only edition that the Claude plugin directory follows.
   The directory takes local MCP servers only from Verified organizations, so that edition has no server.

GitHub Marketplace takes Actions and Apps, not MCP servers. `action.yml` could be listed there; that has to be done by hand on the release page.
