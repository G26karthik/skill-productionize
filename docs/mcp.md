# The MCP server

It gives an agent six tools to find production defects, prove fixes and check the evidence. It runs on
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

1. `scan_repo` saves the starting point and lists places to read.
2. The agent reads the code and saves its findings with `record_finding`.
3. It fixes them and writes tests.
4. `prove_fix` asks you once whether it may run the project's tests, then runs them with and without each fix. It also names changed lines that no test needs.
5. `check_gate` lists what is open, unproven or unexplained, and returns the evidence table for the report.

If your client cannot show the question in step 4, add `--allow-run` to the arguments, but only for projects whose code
you would run anyway.

Findings are saved in `.productionize/findings/`. Commit them if you want the next person or agent to carry on. Delete the
folder to start again.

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

The project's packages must be installed first. For any other language, the skill still works: the agent runs the test itself
and the fix is recorded as unproven.

## In CI

```bash
node mcp/dist/productionize.mjs gate --base origin/main --rerun-proofs --allow-run
```

This runs every recorded proof again, so an edited ledger does not help. Exit code 0 means passed, 1 blocked and 2
incomplete. Fetch the full git history first. Do not use it on pull requests from strangers with secrets in the
environment: it runs their tests.

`productionize.mjs scan` lists candidates and writes nothing.

## Releasing a new version

1. Set the version in `mcp/package.json`, `mcp/manifest.json`, `plugin.json`, `.claude-plugin/plugin.json` and `SKILL.md`.
2. Run `npm test` in `mcp/` and commit, including `mcp/dist`.
3. Push a tag such as `v3.1.0`. The release workflow tests again, creates the GitHub release with `productionize.mcpb`, and
   publishes to the [MCP Registry](https://modelcontextprotocol.io/registry/quickstart.md). It logs in with GitHub's short-lived identity, so there is
   no token to store.

4. Run `directory/build.sh && git push origin claude-directory`. This refreshes the skill-only edition that the Claude plugin directory follows.
   The directory takes local MCP servers only from Verified organizations, so that edition has no server.

GitHub Marketplace takes Actions and Apps, not MCP servers. The `gate` command is what a future Action would run.
