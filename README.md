# Pi Carry

**[Read the interactive study → What should an AI agent forget?](https://zenworr.github.io/pi-carry/)**

[13 approaches · 520 matched runs · scores, time and cost](https://zenworr.github.io/pi-carry/#results) · [Full evaluation suite and data](https://github.com/zenworr/pi-context-study) · [Test the released package](VALIDATION.md)

Carry gives a [Pi](https://github.com/earendil-works/pi) agent a way to organize its working context. If the agent never uses it, Carry can still make room automatically. It needs no companion extension, database, background process or extra model.

## Think of a desk and a filing cabinet

The model sees the papers on the desk. Pi saves the originals in the filing cabinet. If a 5,000-line test log is taking up space, Carry can put it away and leave a reference. The question, the agent’s conclusion and a later correction stay where they were.

![The saved log and the working conversation side by side](https://raw.githubusercontent.com/zenworr/pi-carry/main/docs/archive.svg)

If the user later asks which test failed **before** the file changed, the agent can look up that exact report instead of rerunning today’s tests and guessing.

## Install

Use **Pi 1.10.0 or later within 1.x**. Install Carry **instead of** another compaction extension, not alongside one. Leave Pi’s automatic compaction on. There is no separate API key or configuration file.

```sh
pi install git:github.com/zenworr/pi-carry@v0.2.0
```

Start a fresh Pi process. To try it from a checkout without installing or saving a session:

```sh
pi --no-extensions -e ./src/index.ts --no-session
```

Ask Pi: *“Show me the three largest entries in your working context. Don’t change anything.”* Then try *“Shorten the old test log to its failures and keep the original recoverable.”*

## Three layers, in order

![Hybrid policy: optional agent edits, automatic reversible pruning if needed, native summary when pruning is insufficient](https://raw.githubusercontent.com/zenworr/pi-carry/main/docs/flow.svg)

1. **Keep the conversation.** Carry appends a small, labeled usage snapshot at the start of a run when there’s room. The agent can inspect the working copy, leave a note in place of selected older messages, omit their bodies, or propose a single checkpoint. It needn’t edit anything. Keeping an unchanged prefix helps prompt caching; changing old content can invalidate it.
2. **File away old results.** When a completed turn exceeds Pi’s threshold, Carry tries to replace older bulky tool outputs with references. It protects the current tool batch and recent history. It doesn’t guess what the user meant, remove tool calls or run a model to summarize a log.
3. **Leave the hard cases to Pi.** If the pruner can’t free enough space it leaves the evidence for Pi’s usual summary. Manual `/compact`, explicit compaction requests from other tools, pre-run pressure and provider overflow stay with Pi. Those summaries still consume inference time and tokens.

This is the hybrid design motivated by the study. The `carry` row in the study tested an earlier checkpoint-only interface on top of pruning. The `hybrid` row tested a research implementation. Neither score is a result for this release.

## Two tools, also available in Code Mode

| Goal | Example |
| --- | --- |
| Inspect usage and the largest entries | `working_context({})` |
| Inspect recent entries instead | `working_context({sort:"recent"})` |
| Search earlier requests | `carry_recall({role:"user"})` |
| Find the original failure | `carry_recall({query:"expired token", tool:"bash"})` |
| Read a specific passage | `carry_recall({ref:"a41b239d", query:"test_legacy", length:500})` |
| Read several originals in one scan | `carry_recall({refs:["a41b239d","12bc4520"]})` |
| Replace one body with a labeled assistant note | `working_context({edits:[{ref:"a41b239d",text:"Three expiry tests failed; inspect test_legacy."}]})` |
| Omit a body, leaving a recovery marker | `working_context({edits:[{ref:"a41b239d",text:""}]})` |
| Propose a checkpoint of earlier context | `working_context({working:"Keep v1 compatible. Expiry patch applied. Still need to run tests. Original log a41b239d."})` |

Use IDs returned in the current session, not the examples. In Code Mode the tools return objects. For example:

```js
const {entries} = await tools.working_context({});
const refs = entries.filter(e => e.editable && e.tool === 'bash').slice(0, 5).map(e => e.ref);
if (!refs.length) return [];
return (await tools.carry_recall({refs, query: 'FAIL', length: 300})).results;
```

- Inspection shows up to 24 entries at a time; pass `next` as `offset`. Search is literal and case-sensitive, newest first. Pass the returned `before` with the same search to continue. Read text in pages of up to 8,000 characters, shared across up to 12 references. Pass a read’s `next` as `offset`. For images, pass `ref` and a zero-based `image` index; Pi’s image blocking setting applies.
- Submit one batch or checkpoint per turn. **Proposed is not committed.** Changes take effect at a successful turn boundary. Inspect again to verify. Carry checks nested tool success, rejects incompatible edits, and leaves room for the checkpoint, issuing turn, parallel results and known pending messages. An aborted or superseded proposal can be skipped. Pi controls final persistence; a late cancellation after handoff cannot undo a committed edit.
- A batch must save space overall. Notes preserve the original message role and are marked as assistant-written. Tool-call envelopes, system state and another extension’s edits are not editable here. A checkpoint intentionally replaces earlier working history. It keeps requests immediately before the issuing turn. It can also point to the last earlier user entry it replaced. Newer instructions take precedence. Keep requirements, corrections and evidence IDs in the note.

## Limits and history

Carry follows Pi’s `compaction.enabled`, `reserveTokens`, `keepRecentTokens` and per-model overrides. It starts above `contextWindow − reserveTokens`, not at the study’s artificial 12k trigger. It considers old tool results of at least 160 estimated tokens, usually oldest first, aiming for 72% of the usable window. Pi validates each edit against the branch. Carry bounds that work and prioritizes larger results when the batch is capped. A capped batch must hit the target. Otherwise Carry can accept less room if it still frees space for another recent tail. This avoids repeatedly breaking the prompt cache for tiny gains. Depth includes entries before older summaries, so a long-lived branch may use native summaries more often. After a Carry edit, Pi 1.10’s transport can still size replies against the old conversation. When recounting the edited prefix would give more room, Carry clears stale counts on the request copy until a fresh measurement arrives. It keeps the old measurement if recounting could make the reply budget smaller. Saved usage is unchanged. Sizes are estimates, not a hard window guarantee. For virtual routes, inspect on demand: Carry skips automatic meter messages so they don’t become routing inputs.

**Compaction is not deletion.** Pi stores originals and changes on the active branch. A fileless session has no durable archive. Recall reads session text and images, including custom messages hidden from the UI, not arbitrary tool arguments, thinking, system prompts, private details, `!!` shell entries, sibling branches or targets that have non-Carry edits. A request-only filter elsewhere is not a permanent redaction. Old copies or summaries can quote material. Code Mode’s returned result is recoverable, not arbitrary intermediate script values.

Existing Pi summaries remain readable. Obsolete citation formats and extension-specific memory indexes aren’t converted: search for distinctive words and use the returned Pi IDs. The full stored report can be larger than another extension’s old display projection. Keep the previous package and its data for rollback. To remove Carry, run `pi remove git:github.com/zenworr/pi-carry@v0.2.0` and start Pi again. Pi-native edits remain in the session; re-enable Carry for its recovery tools.

[Validation and development](VALIDATION.md) · [MIT](LICENSE) · [Study data and methods](https://github.com/zenworr/pi-context-study/tree/main/study)
