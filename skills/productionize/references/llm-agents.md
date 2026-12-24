# LLM features

For code that calls a model, lets a model pick tools in a loop, or serves tools over MCP. Treat model output as
input from a stranger who read your prompt.

## Limits

- Cap steps, tokens or cost, and wall time for each run. Check before the next call, and share the
  budget with every run it starts. An alert is not a cap.
- When a cap is reached, stop with a clear result and hand over to a person if there is one.

## Tools and permissions

- Check permission in code, next to the side effect, with the end user's rights. Look up the
  owner and the amount from your own records. Never trust an ID, amount or role the model supplies.
- Enforce business limits (refund size, approval, one refund per order) in that same code. An
  instruction in the prompt is not a control.
- Require human approval for actions that cannot be undone, and tie it to the exact arguments.
- Be suspicious when one session has all three of: untrusted content, private data, and a way to
  act or send data out. Remove one, or put a person in between.

## Prompts and output

- Keep untrusted text (user messages, web pages, documents, tool results) out of the system
  prompt. Pass it as user or tool content.
- Parse output against a schema and accept only known tool names. Handle refusal, truncation and
  malformed replies. Never pass output to a shell, SQL, a code evaluator or raw HTML.
- A failed tool returns an error the model and the user can see, never an empty success.

## Running it

- Set the model ID in config and pin it. Find out when it retires.
- Model calls need the timeouts and retry limits from `reliability.md`. Side effects inside a
  retried run need idempotency keys.
- Log model, token counts, tool names, duration and outcome. Leave prompt and reply text out
  unless the project has decided to keep it.
- Keep a small set of recorded cases, including one injection attempt, and run it in CI when the
  prompt, model or tools change.

## MCP servers

- Local servers write only protocol messages to stdout. Logs go to stderr.
- Resolve each path and refuse anything outside the allowed root, including through symlinks.
- Tool annotations such as `readOnlyHint` are hints. Enforce read-only in code.

Prove it with a fake model: one that always asks for another tool call, one that asks for another
customer's record, and one that asks for more than the limit.
