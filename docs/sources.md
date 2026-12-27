# Sources

What the skill and server are based on, checked on 2026-12-24. The agent does not load this file. Papers marked (a) were
read as abstracts only. Vendor studies come from companies that sell related tools.

## How the skill is written

- [SkillsBench](https://arxiv.org/html/2602.12670): short skills helped far more than exhaustive ones. So: one short core file, references on demand.
- [SWE-Skills-Bench](https://arxiv.org/html/2603.15401): 92 of 98 general engineering skills had no significant effect. The few that helped supplied steps agents skip. So: no textbook advice.
- [Evaluating AGENTS.md](https://arxiv.org/abs/2602.11988): always-on files raised cost by about 20% without a significant gain in success. So: one page.
- [Don't Over-Engineer It](https://arxiv.org/abs/2612.04613) and [Coding Agents Don't Know When to Act](https://arxiv.org/abs/2605.07769): agents add too much, and change code that needs no change. So: no finding, no edit.
- [Green CI, Swallowed Errors](https://arxiv.org/abs/2612.02421): agents often clear a warning and keep the bug. [All Smoke, No Alarm](https://arxiv.org/abs/2606.18168) (a): most agent-written tests assert little. So: each test must fail without the fix.
- [Anthropic skill authoring](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices), [OpenAI prompt guidance](https://developers.openai.com/api/docs/guides/prompt-guidance-gpt-5p6.md), [Agent Skills specification](https://agentskills.io/specification.md).

## Reliability and operations

- Google SRE: [handling overload](https://sre.google/sre-book/handling-overload/), [cascading failures](https://sre.google/sre-book/addressing-cascading-failures/), [alerting on SLOs](https://sre.google/workbook/alerting-on-slos/).
- Amazon Builders' Library: [timeouts, retries and jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/), [idempotent APIs](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/), [health checks](https://aws.amazon.com/builders-library/implementing-health-checks/), [rollback safety](https://aws.amazon.com/builders-library/ensuring-rollback-safety-during-deployments/).
- [Metastable failures in the wild](https://www.usenix.org/system/files/osdi22-huang-lexiang.pdf) (OSDI 2022): retries kept more than half of the studied outages going.
- Postmortems: Cloudflare [November 2025](https://blog.cloudflare.com/18-november-2025-outage/) and [February 2026](https://blog.cloudflare.com/cloudflare-outage-february-20-2026/) with the [follow-up](https://blog.cloudflare.com/code-orange-fail-small-complete/), [Google Cloud June 2025](https://status.cloud.google.com/incidents/ow5i3PPK96RduMcb1SsW), [AWS DynamoDB October 2025](https://aws.amazon.com/message/101925/). They are why "always fail closed" became "fail closed for access and money, degrade for optional features and config".
- [Kubernetes probes](https://kubernetes.io/docs/concepts/workloads/pods/probes/), [OpenTelemetry conventions](https://opentelemetry.io/docs/specs/semconv/). The tiers are adapted from [Atlassian's](https://www.atlassian.com/devops/what-is-devops/operational-readiness).

## Scale: how experienced engineers reason

- Marc Brooker (AWS): [retries](https://brooker.co.za/blog/2022/02/28/retries.html), [metastable failure](https://brooker.co.za/blog/2021/05/24/metastable.html), and [what agents find easy and hard](https://brooker.co.za/blog/2026/05/18/whats-easy-whats-hard.html): they do well where feedback is accurate. That is the case for `prove_fix`.
- Colm MacCarthaigh (AWS): [constant work](https://builder.aws.com/content/3F05oqNtNUWxHJ5r6L6I2HrH4rI/reliability-constant-work-and-a-good-cup-of-coffee), [shuffle sharding](https://builder.aws.com/content/3F06NpJ8YeoIGP8VHTw4n81pFn8/workload-isolation-using-shuffle-sharding).
- James Hamilton: [designing and deploying internet-scale services](https://www.usenix.org/legacy/event/lisa07/tech/full_papers/hamilton/hamilton_html/). Dan Luu: [lessons from postmortems](https://danluu.com/postmortem-lessons/). Charity Majors: [AI demands more discipline](https://charity.wtf/p/ai-demands-more-engineering-discipline).
- Google: [the tail at scale](https://research.google/pubs/the-tail-at-scale/) (a), [Zanzibar](https://research.google/pubs/zanzibar-googles-consistent-global-authorization-system/) (a).
- Stripe: [idempotency](https://stripe.com/blog/idempotency), [API versions](https://stripe.com/blog/api-versioning). Notion: [sharding Postgres](https://www.notion.com/blog/sharding-postgres-at-notion). Discord: [trillions of messages](https://discord.com/blog/how-discord-stores-trillions-of-messages). Shopify: [pods](https://shopify.engineering/a-pods-architecture-to-allow-shopify-to-scale). Meta: [the 2021 outage](https://engineering.fb.com/2021/10/05/networking-traffic/outage-details/). Stack Overflow: [how far a few servers go](https://nickcraver.com/blog/2016/02/17/stack-overflow-the-architecture-2016-edition/).
- [RFC 9562](https://www.rfc-editor.org/rfc/rfc9562.html) for UUIDv7.

The user bands in `scale.md` are our reading of these, not a figure from any of them.

## Enterprise

- Google's [production readiness review](https://sre.google/sre-book/evolving-sre-engagement-model/), Mercari's [checklist](https://github.com/mercari/production-readiness-checklist), AWS on [tenant isolation](https://docs.aws.amazon.com/wellarchitected/latest/saas-lens/tenant-isolation.html).
- EU Cyber Resilience Act: [reporting duties](https://digital-strategy.ec.europa.eu/en/policies/cra-reporting), [summary](https://digital-strategy.ec.europa.eu/en/policies/cra-summary).

## Security

- [OWASP Top 10:2025](https://top10.owasp.org/2025/0x00_2025-Introduction/), [ASVS 5.0](https://github.com/OWASP/ASVS/tree/v5.0.0), [GitHub Actions secure use](https://docs.github.com/en/actions/reference/security/secure-use).
- [TanStack npm compromise](https://tanstack.com/blog/npm-supply-chain-compromise-postmortem) (May 2026), [invented package names](https://arxiv.org/abs/2605.17062) (a), [Veracode 2026](https://www.veracode.com/blog/2026-genai-code-security-report-ai-risk) (vendor).

## LLM features and agents

- [Agents Rule of Two](https://ai.meta.com/blog/practical-ai-agent-security/) (Meta), [adaptive attacks on injection defences](https://arxiv.org/abs/2510.09023) (a), [63 budget overruns](https://arxiv.org/abs/2606.04056) (a).
- [Evals for agents](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents) (Anthropic), [five guides to production agents](https://cloud.google.com/blog/topics/developers-practitioners/five-guides-to-building-and-scaling-production-ready-ai-agents) (Google Cloud).

## Proofs in many languages

- Weak tests hide wrong fixes: [77% of SWE-bench Verified tasks have a surviving mutant](https://arxiv.org/abs/2604.01518) (a), and in a fifth of those the tests never ran the changed path. [UTBoost](https://arxiv.org/abs/2506.09289) (a) found the same with added tests. Taking a fix apart piece by piece is our answer; no paper was found that tests this exact check.
- Agents do game tests when they can: [ImpossibleBench](https://arxiv.org/abs/2510.20270) (a).
- Mutating only changed lines is what works at scale: [Google](https://arxiv.org/abs/2102.11378) (a).
- What each tool reports: [Surefire](https://github.com/apache/maven-surefire/blob/master/surefire-providers/surefire-junit-platform/src/main/java/org/apache/maven/surefire/junitplatform/RunListenerAdapter.java), [Gradle](https://github.com/gradle/gradle/blob/master/platforms/software/testing-base/src/main/java/org/gradle/api/internal/tasks/testing/junit/result/JUnitXmlResultWriter.java), [test2json](https://pkg.go.dev/cmd/test2json), [PHPUnit](https://github.com/sebastianbergmann/phpunit/blob/main/src/Logging/JUnit/JunitXmlLogger.php), [libtest](https://doc.rust-lang.org/nightly/rustc/tests/index.html). All but PHPUnit, RSpec and .NET were first tried by hand; those three run in CI.
- Language notes: the official docs of [.NET](https://learn.microsoft.com/en-us/ef/core/miscellaneous/connection-resiliency), [Rails](https://api.rubyonrails.org/classes/ActiveRecord/Transactions/ClassMethods.html), [PHP](https://www.php.net/manual/en/language.operators.comparison.php), [Laravel](https://laravel.com/docs/12.x/queues), [cppreference](https://en.cppreference.com/w/c/io/fprintf), [Swift](https://developer.apple.com/documentation/swift/checkedcontinuation), [Dart](https://dart.dev/guides/language/numbers), [Elixir](https://elixir.hexdocs.pm/Task.html), [PostgreSQL](https://www.postgresql.org/docs/current/sql-altertable.html) and the [Bash FAQ](https://mywiki.wooledge.org/BashFAQ/105).

## The MCP server

- [Specification changes, 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/changelog.md), the [local server security guide](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/local-server-security.md) and the [registry](https://modelcontextprotocol.io/registry/quickstart.md).

## Looked for and not read

Tried twice, then stopped: the second edition of Google's SRE book (paywalled; only [a summary](https://www.infoq.com/news/2026/11/google-sre-book-ai-era/)
was read), posts on X (their authors' own blogs were used instead), Release It!, and the official OWASP LLM Top 10 for 2026.
Pages by Netflix, Pat Helland and Werner Vogels could not be opened, so nothing here comes from them. No 2026 DORA
report was found.
