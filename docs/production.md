# What production means here

> Production is where real people or other systems depend on the software, so that its failure, data loss or misuse harms
> someone. Software is ready for it when a named owner can notice failure, limit it, recover from it and change the software
> safely, with proof in proportion to that harm.

"Productionize" therefore does not mean adding logging, Docker and retries. A forty-line script can be ready. A service with every
one of those can be far from it.

## Ten properties

| # | A production system has | An agent can | People must |
|---|---|---|---|
| 1 | An owner who can be reached | draft the owner file | staff it |
| 2 | A stated purpose and importance | propose a tier with evidence | agree to it |
| 3 | An agreed level of acceptable failure | propose targets | decide them |
| 4 | Failure that is noticed before users report it | add signals and alerts | check that they reach someone |
| 5 | Change that is repeatable, gradual and reversible | fix migrations and pipelines, rehearse the deploy | run the rollout |
| 6 | Recovery that has been tried, including the data | script the restore | run the drill |
| 7 | Access that is limited and traceable | add checks and an audit log | review who has access |
| 8 | Data with a known place, lifetime and way out | write retention and deletion code | decide the legal basis |
| 9 | Known limits: load, dependencies, cost | do the arithmetic, add caps | measure at real volume |
| 10 | A support and end-of-life plan | add warnings and dates | commit to them |

Most of the table is only partly code. That is why the skill reports each item as **verified**, **drafted** or **needs a human**,
and never as one score.

## From one user to a billion

Scale does not mean adding the parts a very large company has. Three habits carry a system there:

1. **Get the one-way decisions right early.** IDs, the customer key on each row, API shape, idempotency, time, money, deletion.
   They cost almost nothing on day one and years later on.
2. **Know the next limit.** Do the arithmetic, name the first thing that fills up, and act on a measurement.
3. **Shrink the blast radius.** Ask what share of users one bad deploy, config file, customer or machine can take down, and keep
   splitting until the answer is acceptable.

The details are in [scale.md](../skills/productionize/references/scale.md) and
[enterprise.md](../skills/productionize/references/enterprise.md). Sources are in [sources.md](sources.md).
