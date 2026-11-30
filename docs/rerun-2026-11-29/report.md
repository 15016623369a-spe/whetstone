# Ablation results

<sub>model `deepseek-chat` · provider `openai-compatible` · 11 tasks · 3 trials each · generated 2026-11-29 13:11:18 · harness `v0.1.0` `cf03654`</sub>

> Numbers are only comparable within one harness revision. The version and commit above are the revision that produced this table; re-running after a change to `src/harness/` invalidates the comparison.

## Success

| configuration | pass^3 | passed / usable | task coverage | errors |
|---|---|---|---|---|
| baseline | **91%** | 31/33 | 100% | 0 |
| + context budget | **91%** | 30/33 | 100% | 0 |
| + subagent tool | **100%** | 33/33 | 100% | 0 |
| + lazy schemas | **100%** | 33/33 | 100% | 0 |
| + compaction | **100%** | 33/33 | 100% | 0 |
| all combined | **91%** | 30/33 | 100% | 0 |
| + compaction, 2.5k trim | **91%** | 30/33 | 100% | 0 |
| all combined, 12k trim | **100%** | 33/33 | 100% | 0 |

> `pass^k` counts a task only when **every** trial passed. A single lucky run is not a capability.
> A run that never reached the model is **excluded** from every pass rate and mean here, not scored as a failure: its zero tokens would otherwise be indistinguishable from a saving. `errors` and `task coverage` say how much was excluded; a coverage below 100% means the row is not comparable with its neighbours.
> `trims` / `compactions` count how often the intervention actually fired. A row where these are 0 did not test anything, whatever the success rate says.
> `exhausted` counts runs that hit a step or token allowance. Those are not wrong answers — check this column before reading a 0% as a failure.

### By task tier

`T1` a handful of files · `T2` one defect hidden behind an aggregate assertion · `T3` many independent defects across a large tree.

| configuration | T1 | T2 | T3 |
|---|---|---|---|
| baseline | 100% | 100% | 0% |
| + context budget | 100% | 100% | 0% |
| + subagent tool | 100% | 100% | 100% |
| + lazy schemas | 100% | 100% | 100% |
| + compaction | 100% | 100% | 100% |
| all combined | 100% | 100% | 0% |
| + compaction, 2.5k trim | 100% | 100% | 0% |
| all combined, 12k trim | 100% | 100% | 100% |

> This is the table that matters. An aggregate pass rate hides the shape of a harness: configurations converge on easy tasks and separate only under context pressure.

## Cost

| configuration | input tok | output tok | peak context | tools/run | steps/run | trims | compactions | subagents | exhausted | est. $/task |
|---|---|---|---|---|---|---|---|---|---|---|
| baseline | 57,868 | 1,820 | 2,953 | 12.1 | 9.5 | 0 | 0 | 0 | 2 | $0.02 |
| + context budget | 27,678 | 1,193 | 1,799 | 13.1 | 11.4 | 202 | 0 | 0 | 4 | $0.0088 |
| + subagent tool | 28,440 | 1,215 | 2,606 | 10.6 | 7.9 | 0 | 0 | 0 | 0 | $0.0090 |
| + lazy schemas | 36,736 | 1,451 | 3,163 | 11.5 | 9.8 | 0 | 0 | 0 | 0 | $0.01 |
| + compaction | 19,467 | 1,057 | 1,950 | 10.9 | 8.6 | 0 | 36 | 0 | 0 | $0.0064 |
| all combined | 23,453 | 1,263 | 2,137 | 13.2 | 11.7 | 145 | 35 | 0 | 3 | $0.0077 |
| + compaction, 2.5k trim | 25,734 | 1,225 | 1,804 | 13.4 | 11.3 | 163 | 53 | 0 | 3 | $0.0083 |
| all combined, 12k trim | 27,198 | 1,397 | 2,344 | 13.3 | 11.6 | 0 | 64 | 0 | 1 | $0.0089 |

## Hypothesis check

| configuration | hypothesis | outcome |
|---|---|---|
| baseline | No harness help: a compactor that never compacts, a context engine that never trims. | reference point |
| + context budget | Trimming the oldest tail keeps the request small enough to stay coherent. | no measurable effect, -52% input tokens |
| + subagent tool | A delegation tool pays for itself when exploration dominates — and costs schema tokens when it does not. | helps (+9% success), -51% input tokens |
| + lazy schemas | Injecting tool schemas on demand cuts prompt cost without hurting success. | helps (+9% success), -37% input tokens |
| + compaction | Hiding completed steps behind a factual summary keeps long runs on track. | helps (+9% success), -66% input tokens |
| all combined | The pieces are complementary rather than redundant. | no measurable effect, -59% input tokens |
| + compaction, 2.5k trim | If aggressive trimming is what breaks the hardest task, compaction with a 2.5k trim fails where compaction with 12k passes. | no measurable effect, -56% input tokens |
| all combined, 12k trim | If the trim rather than the lazy schemas is what breaks "all combined", relaxing it to 12k restores the task. | helps (+9% success), -53% input tokens |

## Failures (11)

| task | configuration | trial | stopped as | detail |
|---|---|---|---|---|
| multi-bug-a | baseline | 1 | no-progress | node --test exited 1 8) at Test.postRun (node:internal/test_runner/test:1537:19) at Test.run (node:internal/test_runner/ |
| multi-bug-a | baseline | 3 | no-progress | node --test exited 1 at Test.postRun (node:internal/test_runner/test:1537:19) at Test.run (node:internal/test_runner/tes |
| multi-bug-a | budget | 1 | no-progress | node --test exited 1 at Test.postRun (node:internal/test_runner/test:1537:19) at Test.run (node:internal/test_runner/tes |
| multi-bug-a | budget | 2 | no-progress | node --test exited 1 at Test.postRun (node:internal/test_runner/test:1537:19) at Test.run (node:internal/test_runner/tes |
| multi-bug-a | budget | 3 | no-progress | node --test exited 1 at Test.postRun (node:internal/test_runner/test:1537:19) at Test.run (node:internal/test_runner/tes |
| multi-bug-a | full | 1 | no-progress | node --test exited 1 at Test.postRun (node:internal/test_runner/test:1537:19) at Test.run (node:internal/test_runner/tes |
| multi-bug-a | full | 2 | no-progress | node --test exited 1 at Test.postRun (node:internal/test_runner/test:1537:19) at Test.run (node:internal/test_runner/tes |
| multi-bug-a | full | 3 | no-progress | node --test exited 1 at Test.postRun (node:internal/test_runner/test:1537:19) at Test.run (node:internal/test_runner/tes |
| multi-bug-a | compact-tight | 1 | no-progress | node --test exited 1 at Test.postRun (node:internal/test_runner/test:1537:19) at Test.run (node:internal/test_runner/tes |
| multi-bug-a | compact-tight | 2 | no-progress | node --test exited 1 ) at Test.postRun (node:internal/test_runner/test:1537:19) at Test.run (node:internal/test_runner/t |
| multi-bug-a | compact-tight | 3 | no-progress | node --test exited 1 at Test.postRun (node:internal/test_runner/test:1537:19) at Test.run (node:internal/test_runner/tes |

