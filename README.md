# whetstone

**An ablation lab for agent harness design.** Not another agent — a way to find out whether the agent's scaffolding actually does anything.

Most agent projects can tell you *that* they have compaction, lazy tool schemas and subagents. Almost none can tell you what those features are worth. This one is built to answer that question with numbers: same model, same tasks, one harness feature toggled at a time.

```
$ whet smoke
  steps        5
  tool calls   4
  stop reason  goal
  verdict      PASS — node --test exited 0
```

Runs offline. No API key needed for the mechanics.

---

## The question

Between 2025 and 2026 the field's attention moved from prompts to the **harness** — the runtime around the model that decides what it sees, what it can do, and when it is done. The claim is everywhere ("context engineering matters more than the model"), but the evidence is usually anecdotal.

`whetstone` makes one narrow, checkable claim:

> Given the same model and the same tasks, how much of the outcome is attributable to each harness component?

It is deliberately small — 12 tasks, 6 configurations, two models — so the whole
experiment still fits in one repository.

The tasks come in three **tiers of context pressure**, because an aggregate pass
rate hides the shape of a harness:

| tier | shape | what it isolates |
|---|---|---|
| **T1** | a handful of files | whether the agent can do the thing at all |
| **T2** | one defect behind an aggregate assertion | whether it can search |
| **T3** | six independent defects across 40 modules | whether it can keep track of what it already fixed |

---

## Quick start

Either run the entry point directly (`node src/cli.ts …`, what the examples below
use) or install the `whet` binary once with `npm link`.

```bash
# 1. Prove the machinery works (offline, deterministic)
node src/cli.ts smoke

# 2. Look at what it recorded
node src/cli.ts replay runs/sessions/<id>

# 3. Run the real ablation matrix (needs a key)
export HARNESS_API_KEY=sk-...
export HARNESS_BASE_URL=https://api.deepseek.com/v1
export HARNESS_MODEL=deepseek-chat
node src/cli.ts eval --trials 3

# 4. Read the result
open runs/results/report.md
```

Other commands:

```bash
node src/cli.ts tasks                              # list the task suite
node src/cli.ts run --task bugfix-add              # one task, live trace
node src/cli.ts run --task bugfix-add --die-after 12   # kill it mid-turn, on purpose
node src/cli.ts resume runs/sessions/<id>          # continue it
node src/cli.ts sessions                           # list recorded sessions
node src/cli.ts plugins                            # show the composed plugin tree
node src/cli.ts subagent-demo                      # parent context: inline vs delegated
```

---

## Architecture

```
        ┌──────────────────────────────────────────────┐
        │  kernel — typed services + reversible effects │
        └───────┬──────────────────────────────┬────────┘
                │ require()                    │ provide()
   ┌────────────▼─────────────┐   ┌─────────────▼──────────────┐
   │ loop (itself a plugin)   │   │ llm · tools · environment  │
   │ turn/step FSM · budgets  │   │ compactor · contextEngine  │
   └────────────┬─────────────┘   └────────────────────────────┘
                │
        ┌───────▼─────────────────────────┐
        │ session.ts — append-only log    │
        │ the single source of truth      │
        └───────┬─────────────────────────┘
                │ derive.ts (pure projection)
                ▼
        model-visible messages
```

The arrow direction is the whole design: **the log is upstream of the model, not downstream of it.** Nothing reaches the model that is not first an event.

### Five invariants

| # | Invariant | Where it lives |
|---|---|---|
| 1 | The append-only log is the only source of truth; never rewritten | `session.ts` |
| 2 | Model-visible messages are a **pure function** of the log | `derive.ts` |
| 3 | The loop holds no conversation state — every step re-derives | `loop.ts` |
| 4 | Safety boundaries are code structure, not prompt text | `sandbox.ts` |
| 5 | Compaction **hides**, never deletes; summaries carry seq pointers | `compact.ts` |

Everything else in the repo exists to serve those five lines.

### Everything is a plugin

The harness is not a class with options — it is an **ordered list of plugins**
applied to a kernel. Nothing imports a concrete implementation: the loop
*requires* `llm`, `tools`, `environment`, `compactor` and `contextEngine` from
the kernel, and the runtime asks the kernel for a `loop` rather than constructing
`new Harness()`.

```
$ whet plugins
six seams, six plugins — every composition below runs the same loop:

  baseline  (baseline)
    ├─ llm/provider
    ├─ tools/builtin
    ├─ environment/local
    ├─ compaction/none      ← not the real compactor with a flag; a different one
    ├─ context/naive
    └─ loop/harness
```

| seam | what it decides | replaced in the lab by |
|---|---|---|
| `llm` | how a request becomes a response | scripted provider (offline tests) |
| `tools` | what actions exist | — |
| `environment` | where actions run | — |
| `compactor` | what a long conversation may forget | `compaction/none` |
| `contextEngine` | what the model sees this step | `context/naive` |
| `loop` | how a turn is driven | an echo loop, in the tests |

Three properties keep this from being decoration:

1. **Registrations are reversible and surgical.** `kernel.unuse(name)` removes
   exactly that plugin's services. The kernel records what each plugin
   contributed by diffing the service map, so unloading one plugin cannot take
   another's registration with it.
2. **The loop is a peer, not a parent.** It is built by the `loop` service like
   any other dependency. One test installs an echo loop and the rest of the
   system does not notice.
3. **Ablation becomes implementation replacement.** `baseline` does not run the
   real compactor with `mode: 'off'`; it composes a compactor that returns
   `undefined`. The loop cannot tell the difference — and there is a test that
   asserts precisely that, because "we have a plugin architecture" is worth
   nothing if swapping a plugin does not change behaviour.

Deliberately **not** here: hot reload, a config-file loader, decorators, dynamic
`import()` of third-party plugins. Those are distribution problems. This project
asks whether the seams hold, not whether plugins can be installed from npm.

---

## Four things worth looking at

### 1. Kill it and resume it

```bash
$ node src/cli.ts run --task bugfix-add --die-after 12
  ...
  [simulated kill after 12 events: no turn/end is written]

$ node src/cli.ts resume runs/sessions/20261126-...
  interrupted turn turn_1 · 3 steps, 2 tool calls already recorded
  ...
  closed turn_1 as interrupted, then goal in 4 steps
```

The resumed process does not re-read the files the dead one had already read — that history is in the log and is projected back into the context. The crash is recorded as a `turn/end { kind: 'interrupted' }` rather than being quietly stitched over, because "this run was interrupted" is a fact about the run.

### 2. Compaction that does not cost you the audit trail

Compaction appends a `compaction/mark` covering a seq range. The events it covers stay on disk forever, which means:

- the same session can be replayed with compaction off and compared;
- `replay` still shows everything that happened;
- the model's view is lossy, the record is not.

### 3. A grader the agent cannot argue with

Each task ships a test and a fixable implementation. The agent passes when `node --test` exits 0.
The suite is itself tested: every task must fail before its intended fix and pass
after it (`tests/tasks.test.ts`), because an already-passing task measures nothing
and an unsolvable one measures noise. Protected test files are hashed before the run; editing the oracle fails the task instead of passing it.

That is the concrete version of *"completion must be bound to observable state outside the model's own claims."* The suite also surfaces tampering as a first-class result rather than an edge case.

---

### 4. Delegation keeps the parent context flat

```
$ whet subagent-demo
  metric                       inline    delegated
  ──────                       ──────    ─────────
  parent peak context          22,560          190
  parent input tokens         220,278        2,419
  child tokens                      —      220,649
  parent steps                     11            2
  subagents                         —            1
```

Same scripted model, same task, same file. Inline, the parent accumulates all
ten reads. Delegated, the child burns them in its own context and the parent
sees one summary line — **119× smaller** — while the child's tokens show up in
their own column.

The subagent is not a second process or a special code path. It is a **child
context** that inherits every service from the parent and overrides exactly one:

```ts
const childCtx = this.ctx.scope()      // inherits llm, environment, compactor, loop…
childCtx.provide('tools', readOnly)    // …and overrides exactly one
```

That same line is the security boundary. The subagent cannot edit files because
`write`, `edit` and `bash` are *absent from its composition*, not because a
prompt asks it not to. A test asserts the child receives `unknown tool: write`
and that the target file is byte-identical afterwards.

The child gets its own session log under `<parent>/subagents/1/`, and the parent
records `subagent/start` and `subagent/end` — audited, but deliberately absent
from the conversation projection, so the child's work never leaks into the
parent's context.

## The ablation

| id | what changes | hypothesis |
|---|---|---|
| `baseline` | nothing — full projection, eager schemas | reference point |
| `+ context budget` | trim the oldest tail past a token budget | keeps requests coherent |
| `+ lazy schemas` | inject tool schemas on demand | cuts cost without hurting success |
| `+ subagent tool` | add the `task` delegation tool | pays off when exploration dominates |
| `+ compaction` | hide completed turns behind a summary | keeps long runs on track |
| `all combined` | all three | the pieces are complementary |

Two of the ten tasks are **haystacks**: twelve interchangeable modules, one of
which is broken, and a failing assertion that only checks a total. The failure
message cannot localise the defect, so exploration becomes the dominant cost —
which is precisely what gives the `+ subagent tool` row something to measure.
The other eight are small, targeted tasks where delegation should *not* pay for
itself.

**Metric: `pass^k`.** A task counts only if *every* trial passed. `pass@1` alone is how agents get shipped that work one time in three.

**Summaries are deterministic.** A model-written summary would make the result unreadable — you could no longer tell whether a change in success rate came from *hiding context* or from *summarisation quality*. The lab summarises mechanically (what was asked, which tools ran, whether they succeeded), so the only variable is how much gets hidden.

### Results

> **⚠️ Everything in this section predates the 2026-11-29 re-run and is withdrawn.**
> Three defects were found in the instrument after these numbers were taken — a
> compaction mark that permanently hid the system prompt, a grader that scored
> `node --test` exit code alone (so `process.exit(0)` in the implementation
> passed), and error runs averaged into the token means — and the re-run changed
> the conclusions rather than the decimals.
>
> **Current results:** [`docs/rerun-2026-11-29/`](docs/rerun-2026-11-29/) ·
> [`by-tier.md`](docs/rerun-2026-11-29/by-tier.md) ·
> [`t3-n10.md`](docs/rerun-2026-11-29/t3-n10.md)
>
> **What survived — 264 matrix runs plus a 40-run n=10 confirmation, 0
> infrastructure errors:** the variable that
> decides whether the hardest task is solved is not which components are
> combined, but whether context is *evicted*. The same compaction logic scores
> **10/10 with a 12k trim budget and 0/10 with 2.5k** (Fisher p = 1.1e-5), while
> lazy schemas change nothing about success (10/10 vs 9/10, p = 1.00) and only
> add ~9% tokens. Trimming is also *more expensive*: 0/10 costs 120,370 tokens
> against 71,461 for 10/10, because the drop marker tells the model to re-read
> what it lost, and re-reading is what exhausts the budget.
>
> For the full derivation, including the two attributions that were refuted
> along the way, see [`docs/lab-notebook.md`](docs/lab-notebook.md); for the
> narrative version, [`docs/story.md`](docs/story.md).

#### v0.1 · superseded — `glm-4-air` — tier 3 (2 tasks × 6 configurations × 3 trials = 36 runs)

| configuration | pass^3 | trials | tools/run | peak context |
|---|---|---|---|---|
| baseline | 50% | **5/6** | 24.0 | 4,315 |
| + context budget | 50% | 3/6 | 19.2 | 1,050 |
| + subagent tool | 50% | 3/6 | 13.2 | 2,370 |
| + lazy schemas | 50% | 3/6 | 15.8 | 3,066 |
| + compaction | 50% | 3/6 | 13.3 | 1,237 |
| **all combined** | **0%** | **0/6** | 18.5 | 1,237 |

The `50%` column is misleading on purpose, and reading past it is the whole
point. Split by task:

- `multi-bug-a` — five single-feature configurations pass 3/3; **`all combined`
  passes 0/3**
- `multi-bug-b` — baseline passes 2/3, every other configuration 0/3

So `multi-bug-b` defeated the model rather than the harness, and the `50%` is
one task passing entirely averaged with another failing entirely. The only
signal lives in `multi-bug-a`.

#### v0.1 · superseded — `deepseek-chat` — the original suite (9 × T1, 2 × T2, 180 runs)

| configuration | pass^3 | input tok | Δ input | est. $/task |
|---|---|---|---|---|
| baseline | 90% | 17,819 | — | $0.0057 |
| + context budget | 100% | 17,107 | −4% | $0.0056 |
| + subagent tool | 100% | 18,364 | +3% | $0.0059 |
| + lazy schemas | 100% | 24,678 | **+38%** | $0.0079 |
| + compaction | 100% | 13,626 | **−24%** | $0.0046 |
| all combined | 100% | 17,081 | −4% | $0.0057 |

Baseline's 90% is one `fetch failed`, not a task failure.

[`docs/results.md`](docs/results.md) · [`docs/results.svg`](docs/results.svg) ·
[`docs/results-glm4air.md`](docs/results-glm4air.md)

#### Cross-implementation check

A benchmark that only its author's harness can pass is measuring the author. So
the same eleven tasks were run against a completely independent implementation —
[RepoLedger](https://github.com/15016623369a-spe/repoledger), a zero-dependency
Python harness with its own event log, approvals and resume semantics — via
[`tools/foreign-harness.py`](tools/foreign-harness.py):

```
$ python3 tools/foreign-harness.py --tasks all --trials 1
harness : repoledger (Python, independent)
tasks   : 11 × 1 trials

  bugfix-add           trial 1  PASS     8.0s
  bugfix-haystack-a    trial 1  PASS     8.8s
  multi-bug-a          trial 1  PASS    14.1s
  ...
  pass^all: 11/11 tasks
```

**All eleven pass**, including `multi-bug-a` — the task that defeated this
harness's own `all combined` configuration. That is the result this check was
for: the task suite measures the tasks, not the implementation that happens to
ship with them.

It also means the two harnesses are directly comparable on the same ruler, which
is the next experiment rather than a result.

#### What the numbers actually say

**1. A benchmark only measures in a band.** The original suite put every
configuration on 100% — too easy. Tier 3 with `deepseek-chat` also put every
configuration on 100%. Tier 3 with `glm-4-air` finally separated, and even there
one of the two tasks fell below the floor: `multi-bug-b` beat every
configuration, so it measures a capability limit rather than a harness decision.
Hitting both failure modes in one project is the most useful methodological
result here: **too easy and too hard are equally uninformative**, and neither is
visible from a single pass rate.

**2. Compaction is the only component that reliably pays.** −24% input tokens on
`deepseek-chat` with no success loss, and it is what keeps the haystack tasks
inside a working context.

**3. Lazy tool schemas are a net loss on this suite.** +38% input tokens and
+31% steps. On-demand loading costs a round trip per tool, and the loaded schema
then stays in the conversation, so the saving never arrives.

**4. Combining every feature is the worst configuration.** On `deepseek-chat`
`all combined` spends 17,081 tokens against compaction's 13,626 — the lazy-schema
overhead more than eats the saving. On `glm-4-air` it is the *only*
configuration that fails `multi-bug-a`, after rewriting its context four or five
times per run. Harness features do not compose additively, and they can compose
negatively.

**5. The subagent tool was never used.** `subagents = 0` across every trial on
both models, including the tasks it was built for. The tool was in the schema the
whole time. Providing a capability is not the same as producing a behaviour.

> Result 4 on `glm-4-air` rests on three trials of one task. It is reported as
> preliminary (`n=3`), and it agrees in direction with the `deepseek-chat` run
> where `all combined` was also the weakest tier-3 configuration.

## What this lab caught in its own harness

The instrument earned its keep before it produced a single table. Three defects
surfaced only because the matrix ran end to end, and each one produced a
plausible-looking wrong answer rather than an error:

| defect | how it hid | symptom |
|---|---|---|
| Compaction could not fire inside a single turn | it keyed on `turn/end`, and a one-turn task never has one | compaction would have measured as "no effect, ever" |
| Context trimming evicted the task statement | it dropped messages from the front | the agent kept working but forgot what it was asked |
| Trimming and compaction could orphan a tool result | per-message eviction, and parallel calls interleaving inside a batch | `http 400` that read like a model failure |
| Compaction summaries were sent as `system` messages mid-conversation | DeepSeek tolerates them, so 180 runs looked fine | every compacted run failed on Zhipu — compaction scored 0% for reasons that had nothing to do with compaction |

The third one is the reason `validateToolPairing` exists and the fourth is the
reason `validateSystemPlacement` does: the projection is now checked against both
provider rules before anything is sent, so the next mistake of either shape names
itself instead of arriving as an opaque status code.

The fourth is also the sharpest argument for testing against more than one
provider. A portability bug sat in the projection, invisible for 180 trials
because one vendor happened to be lenient.

---

## Limitations

Stated plainly, because a benchmark that hides its boundaries is worse than no benchmark:

- **The sandbox is process-local.** It blocks path escapes and filters the environment; it does not contain a determined process and it does not restrict network. Claiming otherwise would be dishonest.
- **The task suite is usable only in a narrow band, and both edges were hit.**
  The original tasks were too easy (every configuration at 100%); `multi-bug-b`
  was too hard (it beat every configuration including the baseline). Only
  `multi-bug-a` discriminates. Designing tasks that land in the band is the
  unsolved part of this project.

- **The tier-3 result rests on three trials of one task.** It is a direction, not
  a measurement. Everything in the `glm-4-air` table should be read that way.
- **12 tasks with 3 trials is a small sample.** The cost differences (±4%) are
  within noise; only the −24% and +38% movements are large enough to trust.
- **Token counts are estimated** (`chars/4`, CJK at ~1 token) when the provider does not return usage. Comparisons between configurations are stable; absolute numbers are approximate.
- **The subagent row measured nothing about delegation.** `subagents = 0` in all
  180 trials — the model never called the tool. The demo proves the mechanism
  and the containment; it does not show that delegation helps, because on this
  suite the model never delegates. Making the tool get used is a prompt-design
  experiment this repository has not run.
- **Single model.** Cross-model behaviour is the interesting follow-up and is not covered.
- **Compaction is extractive.** A real system would summarise with the model;
  that is a different, also-worth-measuring variable — and it would confound the
  current comparison, which is why it is deterministic here.

---

## Layout

```
src/
  kernel/
    context.ts    typed service registry, scoped effects, unuse
    services.ts   the six seams (interfaces only)
  runtime.ts      plugin factories, compositions, createAgent
  core/
    events.ts     event vocabulary — the contract for the whole project
    session.ts    append-only log, torn-tail recovery
    derive.ts     pure projection: events → messages
    tokens.ts     dependency-free token estimation
  harness/
    loop.ts       turn/step FSM, budgets, resume
    context.ts    per-step assembly and budget trimming
    compact.ts    deterministic extractive compaction
    tools.ts      registry + ACI-shaped builtin tools
    sandbox.ts    path and environment containment
  llm/
    provider.ts   OpenAI-compatible adapter + offline scripted provider
  eval/
    tasks.ts      task suite and deterministic grader
    runner.ts     ablation matrix, trial recording, aggregation
    report.ts     markdown + dependency-free SVG
  cli.ts
tests/            48 tests, no network, no API key
```

No runtime dependencies. Node 22.6+ runs the TypeScript directly.

```bash
node --test tests/*.test.ts    # 48 passing
npx tsc --noEmit               # strict, no errors
```

---

## Background

The invariants here were not invented for this repository — they are the ones that keep showing up in the reference harnesses. What is (as far as I know) rarer is treating them as **hypotheses to be measured** rather than design preferences to be asserted.

Prior art that shaped the design:

- The agent-harness framing (`model + harness + environment`), and the observation that harness changes can move quality more than model changes.
- `pass^k` and terminal-state grading from τ-bench.
- Agent-Computer Interface work on why tool *shape* changes task difficulty.
- Progressive disclosure (skills) as the general form of lazy tool schemas.

## Related

- **[RepoLedger](https://github.com/15016623369a-spe/repoledger)** — a
  zero-dependency Python harness built on the same invariants: repository wiki
  generation, approvals, resume, MCP. It is the implementation; this repository
  is the measurement of what such choices are worth. It also passes all eleven
  tasks here ([`tools/foreign-harness.py`](tools/foreign-harness.py)).
- [`docs/writeup.md`](docs/writeup.md) — the narrative version of the results.
- [中文发布版](https://juejin.cn/post/7712307777095696424) — the same write-up on 掘金.
- [`docs/adding-a-task.md`](docs/adding-a-task.md) — how to point the lab at
  your own tasks.
