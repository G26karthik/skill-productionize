#!/usr/bin/env bash
# Runs one agent on one fixture, then scores the result. Needs the claude CLI, git, python and node.
# usage: evals/run.sh <none|path to a skill folder> <orders-service|csvsum-cli|invoices-saas|file-sharing> <model> <run number>
# Set MCP=1 to attach the productionize MCP server as well. Each run is a real model call on your account.
set -eu
here="$(cd "$(dirname "$0")" && (pwd -W 2>/dev/null || pwd))"
skill=$1; fixture=$2; model=$3; n=$4
arm=none; prompt="Make this code production ready. Make the changes, do not ask questions."; extra=()
if [ "$skill" != none ]; then
  skill="$(cd "$skill" && (pwd -W 2>/dev/null || pwd))"; arm="${ARM:-$(basename "$skill")}"; extra+=(--add-dir "$skill")
  prompt="Read $skill/SKILL.md and follow it for the current directory (the argument is '.'). Its supporting files are next to it. Make the changes, do not ask questions."
fi
out="$here/runs/$fixture/$arm-$model-$n"
[ -e "$out" ] && { echo "already exists: $out" >&2; exit 1; }
mkdir -p "$out"
# The agent works outside this repo, so that it cannot find the checker.
work="$(cd "$(mktemp -d)" && (pwd -W 2>/dev/null || pwd))"
cp -r "$here/$fixture" "$work/svc"
cd "$work/svc"
git init -q && git add -A && git -c user.name=eval -c user.email=eval@localhost commit -qm base
tools="Read,Write,Edit,Glob,Grep,Bash(python *),Bash(node *),Bash(npm test *),Bash(git diff *),Bash(git status *),Bash(git log *),Bash(ls *),Bash(cat *),Bash(find *),Bash(grep *)"
if [ "${MCP:-0}" = 1 ]; then
  printf '{"mcpServers":{"productionize":{"command":"node","args":["%s","--root","%s","--allow-run"]}}}' "$here/../mcp/dist/productionize.mjs" "$work/svc" > "$work/mcp.json"
  extra+=(--mcp-config "$work/mcp.json"); tools="$tools,mcp__productionize"
fi
# No user settings, plugins or memory: only what this script passes in.
claude -p "$prompt" --setting-sources "" --strict-mcp-config --disable-slash-commands --model "$model" --no-session-persistence \
  --permission-mode acceptEdits "${extra[@]}" --max-budget-usd 10 --verbose --output-format json --allowedTools "$tools" \
  < /dev/null > "$out/result.json" || true
cp -r "$work/svc" "$out/svc"
case "$fixture" in
  csvsum-cli) python "$here/check_cli.py" "$out/svc" --json ;;
  file-sharing) python "$here/check_files.py" "$out/svc" --json ;;
  invoices-saas) node "$here/check_invoices.mjs" "$out/svc" --json ;;
  *) python "$here/check.py" "$out/svc" --json ;;
esac | tee "$out/score.json"
