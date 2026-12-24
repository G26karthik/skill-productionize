#!/usr/bin/env bash
# Commits the skill-only edition to the local branch claude-directory, which the Claude plugin directory follows.
# The directory takes local MCP servers only from Verified organizations, so this edition has none.
# After a release: directory/build.sh && git push origin claude-directory
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
branch=refs/heads/claude-directory
export GIT_INDEX_FILE="$(git rev-parse --absolute-git-dir)/claude-directory.index"
trap 'rm -f "$GIT_INDEX_FILE"' EXIT

git read-tree --empty
git read-tree --prefix=skills/ HEAD:skills
add() { git update-index --add --cacheinfo "100644,$1,$2"; }
add "$(git rev-parse HEAD:LICENSE)" LICENSE
add "$(git rev-parse HEAD:directory/README.md)" README.md
add "$(git rev-parse HEAD:.claude-plugin/icon.png)" .claude-plugin/icon.png
manifest=$(git show HEAD:.claude-plugin/plugin.json | node -e '
  const p = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  delete p.mcpServers; delete p.network;
  p.keywords = p.keywords.filter((k) => k !== "mcp");
  p.privacyPolicyUrl = p.repository + "/blob/claude-directory/README.md#privacy";
  p.supportUrl = p.repository + "/issues";
  p.description = "Makes existing code safe to run for real users: finds production defects, fixes them with small tested changes, and reports what still needs a human.";
  console.log(JSON.stringify(p, null, 2));' | git hash-object -w --stdin)
add "$manifest" .claude-plugin/plugin.json

tree=$(git write-tree)
parent=$(git rev-parse -q --verify "$branch" || git rev-parse -q --verify refs/remotes/origin/claude-directory || true)
if [ -n "$parent" ] && [ "$(git rev-parse "$parent^{tree}")" = "$tree" ]; then echo "No change."; exit 0; fi
commit=$(git commit-tree "$tree" ${parent:+-p "$parent"} -m "Skill-only edition from $(git rev-parse --short HEAD)")
git update-ref "$branch" "$commit"
git ls-tree -r --name-only "$commit"
