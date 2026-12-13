# Checking Pi Carry 0.2.0

[Interactive study](https://zenworr.github.io/pi-carry/) · [Complete Hard 20 evaluation suite](https://github.com/zenworr/pi-context-study) · [Installation](README.md#install)

**The study compares context policies. The checks here test the extension.** Neither the study’s `carry` prototype nor its research `hybrid` is this build. These checks are not additional rows in the published comparison.

## Run locally without a provider

Use Node 24 (also tested at the minimum Node 22.19.0) and npm. The SDK is pinned to Pi 1.10.0. No user login, companion extension or provider is needed for the repository tests.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
npm run test:scale
node --experimental-strip-types bench/pressure.mjs
node --test test/article.test.mjs
```

To check what a user actually loads, point the integration tests at an extracted package. TypeScript ships as source and Pi loads it directly:

```sh
out=$(mktemp -d)
npm pack --pack-destination "$out"
tar xzf "$out"/pi-carry-*.tgz -C "$out"
diff -r src "$out/package/src"
CARRY_PACKAGE="$out/package" npm test
node --max-old-space-size=768 bench/scale.mjs "$out/package"
```

The 60 extension tests cover planner limits, session and branch changes, retained tool pairing, fileless sessions, reload and disk reopen, Code Mode calls nested inside other tools, caught failures, late cancellation, simultaneous proposals, model switches, virtual routes, image permissions, retrieval cursors, competing edits, steering and pressure estimates. The integration tests use real Pi dispatch and persistence with a scripted transport; they do not prove model performance. Three additional article tests check assets, the scorecard, the worked example and accounting denominators.

### Scale exercises

`bench/scale.mjs` measures the requests produced by Pi from generated reports and a scripted transport. These are **estimates**, not provider token measurements. One reference run:

| Scenario | What happened |
| --- | --- |
| 500k, no pressure | Reached 418,627 estimated input tokens without an edit or summary |
| 500k, sustained pressure | 39 reports archived in 4 batches; no native summary |
| 1M, sustained pressure | 72 reports archived in 4 batches; no native summary |
| 15k+ branch entries, including old bookkeeping | 19 reports archived in 2 batches; original retrieved in full after reload |
| Old documents, insufficient eligible tool output | No automatic edits; Pi wrote its native summary |
| Navigate away and back | Selected working edits and checkpoint restored only on their own branch |
| Four concurrent sessions | Independent edits and retrieval; no cross-session marker detected |

`bench/pressure.mjs` also times deep-branch projection and parallel recovery against 64,000 synthetic tool messages. These are diagnostic timings, not guarantees about terminal latency or memory usage. Pi validates each proposed context edit against the branch; with a very deep history, Carry can defer to one native summary rather than repeatedly invalidate a large prefix for little gain.

## Live release checks

These were separate manual checks of the packed implementation, not CI tests. They used GPT-6.3 Astra/xhigh and GPT-6.1 Terra/medium, one actor at a time per project. They tested observable behavior, not just tool names or plausible text.

### Did it get the answer, and did it use the intended mechanism?

Five synthetic exercises on each model, 36 user requests and 70 model calls in total. Every answer had the expected values. **Eight of ten exercises also demonstrated the requested mechanism.** Four checks per actor passed:

- A report changed seven times. After automatic archival and reopening, the agent retrieved two original records instead of trusting a misleading current export.
- An interrupted plan survived a branch change without an unnecessary edit or summary.
- One Code Mode batch shortened two logs. Later, the original calibration identifiers were recovered exactly.
- A checkpoint kept a pending instruction across reload and reopen. A surprise question recovered a specific original shipment seal.

The two strict misses were the same fileless exercise. Both agents returned the right three identifiers directly from context instead of performing the required literal search. **Correct answers were not counted as evidence of retrieval.** No hidden sibling, removed message or private-detail test marker appeared in the inspected outgoing requests or results. The following test made the originals unavailable in the working context to check fileless recovery directly.

### Can it make room at a normal Pi threshold?

A separate live probe started with 123 synthetic station reports and the normal 500,000-token configuration, reserving 16,384. A tool supplied another roughly 1.15 million characters. The editor was disabled to isolate automatic archival. The provider did not have to accept an overfilled request: Pi received the tool output locally and Carry intervened before the next dispatch.

| Observed | Astra | Terra |
| --- | ---: | ---: |
| Reported input before the new tool result | 275,910 | 276,013 |
| Reported input on the next request | 316,022 | 316,154 |
| Archived result bodies | 100 | 100 |
| Native summaries or length stops | 0 | 0 |
| Correct original codes after rebuilding the session | 2/2 | 2/2 |

The agent session was disposed and rebuilt over the same in-memory session manager. The two requested codes were absent from the initial follow-up request and appeared in successful history lookups before the answer. This is **not** durability after a process exits. It also does not establish a provider’s maximum context size or reasoning accuracy at 500k. The reports were repetitive and the questions narrow.

## Failures that changed the implementation

- A Code Mode call could catch an inner error and still commit a note. Carry now checks the nested call and its ancestors, not just the outer script.
- A copied archive marker could expose an original that another edit had hidden. A neighboring, digest-bound receipt is now required; a foreign edit blocks recovery. This is provenance inside a trusted process, not cryptographic protection against a malicious plugin.
- A checkpoint dropped the instruction asking for its own confirmation. The agent repeated the previous answer. Carry now keeps contiguous requests and points back to the last earlier unedited request where possible.
- A routed model had less room than its virtual selection advertised. Carry now checks the current model, settings and completed tool results at the boundary. The meter also accounts for incoming images.
- After an edit, Pi 1.10’s transport can still size output against stale usage. In a live large-report test this left a 16-token response and forced native recovery. But always clearing the old count can also make things worse: the transport and session use different fallback estimates. Carry now requests a recount **only when its conservative prefix bound improves the estimate**. Regression tests exercise both directions against the pinned transport. Actual billing history is never rewritten. If neither estimate leaves room, Pi still owns recovery.

## Coexistence and migration

Additional isolated SDK checks covered persisted and fileless children, child resume, nested edits, idle job wakes after native summaries, a wake when there was nothing to compact, and shutdown with work outstanding. Migration checks created real structural summaries in both rolling and append formats, reopened in fresh processes with Carry, inspected serialized provider requests, then compacted natively and restarted. One scenario included Context View.

Request-time omissions made by the old compactor could reappear on the first new request. An omitted 24,000-character test report did so, then was archived under pressure. A native context edit or excluded shell entry stayed excluded. Keep old data for rollback: this extension is not a legacy citation parser. Explicit `/compact` and background extensions’ requests to compact still use Pi’s native model-backed path.

No finite test suite rules out all failures. For a different Pi version, especially one that changes request transforms, tool outcomes or token estimation, run the transport and packaging regressions before relying on it.
