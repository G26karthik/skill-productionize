# Definition of done

Acceptance gate for any seam. Applies after rules 01 through 04 have been applied.

A seam is not finished when the code is written. It's finished when:

1. The project's linter runs clean on the changed files. If no linter is configured, that's a gap, report it, don't skip the check silently.
2. The project's type checker, if the language has one, runs clean on the changed files.
3. The code was actually run or exercised — test, script, or entry point — and passed. Not "would pass." Ran.
4. If the change touches a seam identified via rules/01-system-design.md, the design-note answers from that checklist are visible as a comment above the code, not just reasoned through silently.
5. Existing tests still pass. If running them isn't possible in this environment, say that explicitly instead of declaring done.

If any of 1 through 5 can't be completed because the tooling doesn't exist in this project yet, no CI config, no linter, no test runner, say that plainly. A missing test runner is a finding to report, not a step to skip quietly and call done anyway.
