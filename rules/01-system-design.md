# System design, before you write the implementation

Applies to anything classified as a seam in rules/00-production-orchestrator.md.

For any seam, answer these before the first line of code. Keep the answer to a short comment or design note above the function, class, or module, not a separate document.

1. **Load.** How many requests, jobs, or events per second at the assumed scale (10k concurrent users / 1M records, or the stated scale if different)?
2. **Volume.** How much data does this hold or move, now and at the assumed scale? Does it fit in memory? If not, what's the paging, streaming, or chunking strategy?
3. **Concurrency.** Can more than one request or job touch this at once? If yes, what serializes or partitions them?
4. **Latency budget.** Is this synchronous, with a user waiting, or async, queued, polled, or pushed? What's acceptable lag for each path?
5. **Backpressure.** What happens when work arrives faster than it can be processed? Name one: queue depth limit, drop policy, or autoscale.
6. **Failure blast radius.** If this fails, what else fails with it? If there's a retry, can the retry make things worse (retry storm, duplicate writes)?
7. **Next bottleneck.** Once you fix the obvious constraint, what's the next one: CPU, DB connections, disk I/O, network? Name it even if you're not solving it now.
8. **Render and delivery.** If this returns a result set, does the consumer get it paginated or streamed, or does something load 1M rows into memory to hand back 20?

If the honest answer to most of these is "doesn't apply, this is a single in-process call with no shared state," it was a statement, not a seam. Go write the one line, see rules/00-production-orchestrator.md.

## Worked example: 2,000 simultaneous transcriptions

Load: 2,000 concurrent jobs, not 2,000 sequential requests, so a synchronous request-per-job model is already wrong. Volume: audio files don't fit in memory at that count, stream or chunk per file, don't buffer the batch. Concurrency: a worker pool sized to available CPU/GPU, not one thread per job. Latency budget: this is async by nature, accept the job, return a job ID, process via queue. Backpressure: cap queue depth, reject or delay excess intake rather than let 2,000 jobs spawn 2,000 unbounded threads. Failure blast radius: one bad audio file shouldn't take down the worker pool, isolate per-job failures. Next bottleneck: once workers scale, the DB or storage layer holding results becomes the constraint. Render: the UI requesting "show me the transcripts" gets them paginated, never all 2,000 in one response.

That's the checklist producing the interview answer. The gap wasn't knowledge, it was not having a forced sequence of questions to run before answering.
