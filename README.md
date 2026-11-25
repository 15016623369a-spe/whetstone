# harness-lab

**An ablation lab for agent harness design.** Not another agent — a way to find out whether the agent's scaffolding actually does anything.

Most agent projects can tell you *that* they have compaction, lazy tool schemas and subagents. Almost none can tell you what those features are worth. This one is built to answer that question with numbers: same model, same tasks, one harness feature toggled at a time.

```
$ hlab smoke
  steps        5
  tool calls   4
  stop reason  goal
  verdict      PASS — node --test exited 0
```

Runs offline. No API key needed for the mechanics.

---

## The question

Between 2025 and 2026 the field's attention moved from prompts to the **harness** — the runtime around the model that decides what it sees, what it can do, and when it is done. The claim is everywhere ("context engineering matters more than the model"), but the evidence is usually anecdotal.

`harness-lab` makes one narrow, checkable claim:

> Given the same model and the same tasks, how much of the outcome is attributable to each harness component?

It is deliberately small — 10 tasks, 6 configurations — so the whole experiment fits in one repository and one afternoon.

---

## Quick start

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
$ hlab plugins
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
$ hlab subagent-demo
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

The table below is generated by `hlab eval` into `runs/results/report.md`, with `chart.svg` alongside it. **It is not filled in this repository** — inventing numbers for an ablation would defeat the entire point. Run it with your key.

| configuration | pass^3 | input tok | peak context | tools/run |
|---|---|---|---|---|
| baseline | _run it_ | — | — | — |
| + context budget | _run it_ | — | — | — |
| + subagent tool | _run it_ | — | — | — |
| + lazy schemas | _run it_ | — | — | — |
| + compaction | _run it_ | — | — | — |
| all combined | _run it_ | — | — | — |

---

## Limitations

Stated plainly, because a benchmark that hides its boundaries is worse than no benchmark:

- **The sandbox is process-local.** It blocks path escapes and filters the environment; it does not contain a determined process and it does not restrict network. Claiming otherwise would be dishonest.
- **10 synthetic tasks is a small suite.** Results are directional, not conclusive. `pass^3` over 10 tasks has wide error bars.
- **Token counts are estimated** (`chars/4`, CJK at ~1 token) when the provider does not return usage. Comparisons between configurations are stable; absolute numbers are approximate.
- **The subagent demo uses a scripted model.** It proves the mechanism and the containment; it does not claim a real model will choose to delegate on tasks this small. A `+ subagent` row in the ablation matrix is the obvious next step.
- **Single model.** Cross-model behaviour is the interesting follow-up and is not covered.
- **Compaction is extractive.** A real system would summarise with the model; that is a different, also-worth-measuring variable.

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
tests/            41 tests, no network, no API key
```

No runtime dependencies. Node 22.6+ runs the TypeScript directly.

```bash
node --test tests/*.test.ts    # 41 passing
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

- [`agent-core`](../agent-core) — a zero-dependency Python harness with the same invariants. This lab is the measurement counterpart to that implementation.
