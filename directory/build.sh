#!/usr/bin/env bash
# Commits the skill-only edition to the local branch claude-directory, which the Claude plugin directory follows.
# The directory takes local MCP servers only from Verified organizations, so this edition has none.
# It also refuses commands, options, variables and names of agent or settings files in any text, by matching words.
# For an update of a live plugin it is stricter: code blocks, placeholders in angle brackets and anything like a web address count too.
# A file name such as scale.md looks like one, because .md is a country's domain. So this edition's SKILL.md names files without the ending.
# After a release: directory/build.sh && git push origin claude-directory
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
branch=refs/heads/claude-directory
export GIT_INDEX_FILE="$(git rev-parse --absolute-git-dir)/claude-directory.index"
trap 'rm -f "$GIT_INDEX_FILE"' EXIT

git read-tree --empty
git read-tree --prefix=skills/ HEAD:skills
add() { git update-index --add --cacheinfo "100644,$1,$2"; }
refs=skills/productionize/references
add "$(git rev-parse HEAD:$refs/llm-agents.md)" $refs/llm-apps.md
git update-index --force-remove $refs/llm-agents.md
skill=$(git show HEAD:skills/productionize/SKILL.md | node -e '
  const s = require("node:fs").readFileSync(0, "utf8");
  process.stdout.write(s.replace(/\*\*If the productionize MCP tools[^]*?\n\n/, "").replace("llm-agents.md", "llm-apps.md")
    .replace("Then read only the reference that matches what you found:", "Then read only the reference that matches what you found. Each one is a Markdown file in the folder `references`:")
    .replace(/`references\/([a-z-]+)\.md`/g, "`$1`").replace("`PRODUCTION_CHANGES.md`", "a Markdown file named `PRODUCTION_CHANGES`"));' | git hash-object -w --stdin)
add "$skill" skills/productionize/SKILL.md
add "$(git rev-parse HEAD:LICENSE)" LICENSE
add "$(git rev-parse HEAD:directory/README.md)" README.md
add "$(git rev-parse HEAD:.claude-plugin/icon.png)" .claude-plugin/icon.png
manifest=$(git show HEAD:.claude-plugin/plugin.json | node -e '
  const p = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  delete p.mcpServers; delete p.network;
  p.keywords = p.keywords.filter((k) => k !== "mcp");
  p.privacyPolicyUrl = p.repository + "/tree/claude-directory#privacy";
  p.supportUrl = p.repository + "/issues";
  p.description = "Makes existing code safe to run for real users: finds production defects, fixes them with small tested changes, and reports what still needs a human.";
  console.log(JSON.stringify(p, null, 2));' | git hash-object -w --stdin)
add "$manifest" .claude-plugin/plugin.json

tree=$(git write-tree)
flagged='[$][A-Za-z_{]+|--?[a-z][a-z-]+|&#?[a-z0-9]+;|(npm|npx|pnpm|yarn|pip|pipx|uv|uvx|brew|apt|cargo|curl|wget|bash|sudo|git|docker|kubectl)|(install|download)[a-z]*|credentials?|hooks?|(sub-?)?agents?|(claude|agents)[.]md|[.](env|mcp|npmrc)[a-z.]*|(productionize MCP|scan_repo|prove_fix)|```|<[a-z][^>]*>|[a-z]+:[a-z]+'
if git grep -nIiwE "$flagged" "$tree" -- . ':!LICENSE'; then echo "The directory refuses text like this. Reword it first." >&2; exit 1; fi
if git grep -nIE '[A-Za-z]\.[a-z]{2,}' "$tree" -- skills/productionize/SKILL.md; then echo "This looks like a web address to the directory. Reword it first." >&2; exit 1; fi
parent=$(git rev-parse -q --verify "$branch" || git rev-parse -q --verify refs/remotes/origin/claude-directory || true)
if [ -n "$parent" ] && [ "$(git rev-parse "$parent^{tree}")" = "$tree" ]; then echo "No change."; exit 0; fi
commit=$(git commit-tree "$tree" ${parent:+-p "$parent"} -m "Skill-only edition from $(git rev-parse --short HEAD)")
git update-ref "$branch" "$commit"
git ls-tree -r --name-only "$commit"
