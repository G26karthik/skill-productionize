# Evals

Four small projects, scored by running the code the agent leaves behind.

| Project | Language | Written by | Checks |
|---|---|---|---|
| `file-sharing` | Python | an independent agent that never saw the skill | 24 defects, 7 traps |
| `invoices-saas` | Node | an independent agent that never saw the skill | 24 defects, 6 traps |
| `orders-service` | Python | the skill's author | 27 defects, 7 things to keep |
| `csvsum-cli` | Python | the skill's author | a healthy tool with one defect: how much gets added that nobody needed? |

```bash
evals/run.sh none file-sharing claude-sonnet-5-6 1                          # no skill
evals/run.sh skills/productionize file-sharing claude-sonnet-5-6 1          # skill
ARM=with-server MCP=1 evals/run.sh skills/productionize file-sharing claude-sonnet-5-6 1
python evals/check_files.py evals/file-sharing --json                       # untouched: 7 of 31
```

Each run is a real model call on your account. These cost $0.11 to $1.27 at list price.

## Results, 2026-12-24

Claude Code 2.1.357, no user settings or plugins. Every run is listed: checks passed, then lines of non-test code added.

**file-sharing** (31 checks). The skill was frozen before it met this project.

| | Sonnet 5.6 | Haiku 5.5 |
|---|---|---|
| No skill | 31 (648), 31 (657) | 30 (830), 30 (704), 30 (713) |
| v1 | 30 (873), 30 (787) | not run |
| v3 skill | 31 (471), 30 (492) | 30 (434), 30 (388), 30 (418) |
| v3 skill + server | 30 (491), 31 (416) | 30 (382), 27 (300), 30 (312) |
| v3.1 skill + server, 2026-12-27 | 31 (511) | not run |
| v3.2 skill + server, 2026-12-27 | 31 (426) | not run |
| v3.3 skill + server, 2026-12-28 | 31 (487) | not run |

**invoices-saas** (30 checks), Sonnet 5.6. A first draft of v3 met it unseen. Its lessons then went into the skill, so the last row is not a blind test.

| | Passed (lines) |
|---|---|
| No skill | 28 (419), 27 (386) |
| v1 | 27 (546), 26 (545) |
| v2 | 25 (309), 26 (254) |
| v3 draft, unseen | 26 (295), 27 (270) |
| v3 draft + server, unseen | 25 (272), 26 (295) |
| v3 + server | 26 (299), 25 (328) |
| v3.3 + server, 2026-12-28 | 27 (297) |

**The author's own projects**, Sonnet 5.6.

| | orders-service, of 34 | csvsum-cli, of 5 |
|---|---|---|
| No skill | 29 (250), 33 (288), 31 (266) | 5 (68), 5 (64), 5 (42) |
| v1 | 32 (403), 31 (471), 31 (455) | 5 (78), 5 (91), 5 (80) |
| v2 | 34 (212), 32 (184), 33 (175) | 5 (27), 5 (41), 5 (21) |
| v3 + server | 33 (225) | 5 (43) |

**Fixes proven by the server** per v3 run: 26, 26, 27, 25 and 27 on file-sharing (26 in the v3.1 run, which took 11.4 minutes and $1.13; 30 in the v3.2 run, 19.8 minutes and $1.27, with tests that start real processes; 29 in the v3.3 run, 18.4 minutes and $1.31), 18 and 19 on invoices-saas (23 in the v3.3 run, 9 minutes and $1.28), 24 on orders-service, 10 on csvsum-cli.

## Reading them honestly

- On the author's own project the skill looked better than no skill. On the two independent ones it did not. Trust the independent ones.
- The steady effect is less code for about the same defects fixed.
- On invoices-saas every arm fails `api_keys_hashed_at_rest` and `list_is_bounded`. The v3 runs set a 10,000-row ceiling or started storing hashes beside the old keys, and left the rest
  to a human. The checker wants the final state, so those count as fails.
- The checkers were corrected where they punished a valid design, for example an app that refuses a retry delay of zero. Every arm was scored again each time.
- The v3.3 runs used a build from just before the last change. The released build then ran all their 52 proofs again, and all held.
- Few runs, small projects, and only Claude models through Claude Code.
- One run is missing: an early build of the server took over an hour on it, and it was never scored. Proof runs were then redesigned, from 24 minutes to about two.
