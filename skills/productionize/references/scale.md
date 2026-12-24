# Scale

Read this when the project states large numbers, stores data for many customers, or asks to grow.

Design for the next tenfold, keep the way open for the one after that, and build neither until a
measurement asks for it. A system for a billion users is not a small system with more parts. It is
one where nobody had to change the hard-to-change decisions under load.

## Do the arithmetic first

- Peak rate = daily users x requests each / 86,400 x peak factor. Requests in flight = peak rate x
  latency. Stored data = writes per day x size x days kept.
- Mark every input as from the repo, from the user, or assumed. A result is as good as its worst
  input. Never write an assumed number down as a fact.
- Then name the first limit it meets: connections, one primary's writes, memory, a provider's rate
  limit. If nobody has measured the limit, say so and ask for a load test.

## Decisions that are cheap now and very expensive later

Check these on every T2 and T3 project, whatever its size. On new tables and endpoints, fix them.
On live ones, list them for a human with a staged plan.

- **IDs.** Unique without asking one database, and not guessable where outsiders see them. UUIDv7
  is a good default, because it also sorts by time.
- **Tenant key.** Every row that belongs to a customer carries the customer's ID, and indexes start
  with it. That is what makes isolation, quotas, deletion and later sharding possible.
- **API shape.** Add fields, never rename or retype them. Lists have pages from the first release.
- **Idempotency.** A key and a unique constraint on every create, charge and send.
- **Time.** Store UTC. Keep the time zone's name for future local events. Do not order events by
  comparing clocks on two machines.
- **Money.** Integer minor units or a decimal type, with the currency beside it.
- **Deletion.** A way to undo a mistaken delete, and a way to erase someone for good, including
  from caches, logs and backups.
- **Region.** Record where each customer's data lives. Do not build for many regions yet.

## What tends to break, in order

User counts are rough. Peak rate, data size and write rate decide.

| Around | Breaks first | Do this, once it is measured |
|---|---|---|
| 1 thousand users | Bugs, bad deploys, lost data | One app, one managed database, a restore that was tried, timeouts, idempotency, quick rollback |
| 100 thousand | Slow queries, spikes, retry storms | Indexes, pooled connections, a queue for slow work, refusing excess load, stateless instances, staged deploys, alerts users would agree with |
| 10 million | The one primary database, hot keys, a noisy customer | Read replicas, moving whole tables out, quotas per customer, merging identical requests, then sharding by the tenant key |
| 1 billion | Failures that hit everything together | Independent cells, changes that reach one cell at a time, region choices with stated consistency, central permissions |

## Questions to ask at large scale

- **Blast radius.** What share of users does one bad machine, deploy, config file or customer take
  down? Split until the answer is acceptable. Config and flags roll out in stages, like code.
- **Recovery.** If the cause disappears, does the system recover by itself, or do retries and cold
  caches keep it down? Limit retries as a share of traffic, and drop work nobody waits for any more.
- **Shape of work.** Does it do more work when things go wrong? Prefer a steady, full refresh to a
  burst of repairs.
- **The slow tail.** A request that waits for a hundred servers is as slow as the slowest. Cut the
  number of calls it waits for before making each one faster.
- **Hot spots.** What if one key, customer or minute gets most of the traffic?
- **Tools.** Can you roll back, log in and read the dashboards while the system itself is down?

## What hurts small systems

Do not recommend these without a measured reason: sharding, microservices, several active regions,
a cache in front of a database that is fast enough, an event bus with one consumer, Kubernetes for
one service. Each adds ways to fail. Write down the number that would justify it.
