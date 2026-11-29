> **WITHDRAWN (2026-11-29).** This file is the `glm-4-air` 36-run table from v0.1 and it is kept only as a record of what the instrument said before it was audited. Three defects invalidated it: a compaction mark that permanently hid the system prompt, a grader that accepted `node --test` exit code 0 from an implementation that can call `process.exit(0)`, and error runs averaged into the token means. Current results: [`rerun-2026-11-29/`](rerun-2026-11-29/) · derivation: [`lab-notebook.md`](lab-notebook.md)

# Ablation results

<sub>model `glm-4-air` · provider `openai-compatible` · 2 tasks · 3 trials each · generated 2026-11-26 08:46:18</sub>

## Success

| configuration | pass^3 | trials passed | errors |
|---|---|---|---|
| baseline | **50%** | 5/6 | 1 |
| + context budget | **50%** | 3/6 | 3 |
| + subagent tool | **50%** | 3/6 | 3 |
| + lazy schemas | **50%** | 3/6 | 3 |
| + compaction | **50%** | 3/6 | 3 |
| all combined | **0%** | 0/6 | 3 |

> `pass^k` counts a task only when **every** trial passed. A single lucky run is not a capability.
> `trims` / `compactions` count how often the intervention actually fired. A row where these are 0 did not test anything, whatever the success rate says.
> `exhausted` counts runs that hit a step or token allowance. Those are not wrong answers — check this column before reading a 0% as a failure.

## Cost

| configuration | input tok | output tok | peak context | tools/run | steps/run | trims | compactions | subagents | exhausted | est. $/task |
|---|---|---|---|---|---|---|---|---|---|---|
| baseline | 94,150 | 1,396 | 4,315 | 24.0 | 25.0 | 0 | 0 | 0 | 0 | $0.03 |
| + context budget | 48,805 | 844 | 1,050 | 19.2 | 20.0 | 90 | 0 | 0 | 1 | $0.01 |
| + subagent tool | 53,846 | 804 | 2,370 | 13.2 | 14.2 | 0 | 0 | 0 | 0 | $0.02 |
| + lazy schemas | 64,903 | 1,015 | 3,066 | 15.8 | 16.8 | 0 | 0 | 0 | 0 | $0.02 |
| + compaction | 29,406 | 836 | 1,237 | 13.3 | 14.3 | 0 | 8 | 0 | 0 | $0.0089 |
| all combined | 34,244 | 667 | 1,237 | 18.5 | 19.3 | 14 | 6 | 0 | 1 | $0.0100 |

## Hypothesis check

| configuration | hypothesis | outcome |
|---|---|---|
| baseline | No harness help: a compactor that never compacts, a context engine that never trims. | reference point |
| + context budget | Trimming the oldest tail keeps the request small enough to stay coherent. | no measurable effect, -48% input tokens |
| + subagent tool | A delegation tool pays for itself when exploration dominates — and costs schema tokens when it does not. | no measurable effect, -43% input tokens |
| + lazy schemas | Injecting tool schemas on demand cuts prompt cost without hurting success. | no measurable effect, -31% input tokens |
| + compaction | Hiding completed steps behind a factual summary keeps long runs on track. | no measurable effect, -69% input tokens |
| all combined | The pieces are complementary rather than redundant. | hurts (-50% success), -64% input tokens |

## Failures (19)

| task | configuration | trial | stopped as | detail |
|---|---|---|---|---|
| multi-bug-a | full | 1 | goal | node --test exited 1 nal/test_runner/test:1537:19) at Test.run (node:internal/test_runner/test:1462:12) at async Test.pr |
| multi-bug-a | full | 2 | no-progress | node --test exited 1 l/test_runner/test:1537:19) at Test.run (node:internal/test_runner/test:1462:12) at async Test.proc |
| multi-bug-a | full | 3 | goal | node --test exited 1 l/test_runner/test:1537:19) at Test.run (node:internal/test_runner/test:1462:12) at async Test.proc |
| multi-bug-b | baseline | 3 | error | http 429 from https://open.bigmodel.cn/api/paas/v4 |
| multi-bug-b | budget | 1 | error | http 429 from https://open.bigmodel.cn/api/paas/v4 |
| multi-bug-b | budget | 2 | error | http 429 from https://open.bigmodel.cn/api/paas/v4 |
| multi-bug-b | budget | 3 | error | http 429 from https://open.bigmodel.cn/api/paas/v4 |
| multi-bug-b | subagent | 1 | error | http 429 from https://open.bigmodel.cn/api/paas/v4 |
| multi-bug-b | subagent | 2 | error | http 429 from https://open.bigmodel.cn/api/paas/v4 |
| multi-bug-b | subagent | 3 | error | http 429 from https://open.bigmodel.cn/api/paas/v4 |
| multi-bug-b | lazy | 1 | error | http 429 from https://open.bigmodel.cn/api/paas/v4 |
| multi-bug-b | lazy | 2 | error | http 429 from https://open.bigmodel.cn/api/paas/v4 |
| multi-bug-b | lazy | 3 | error | http 429 from https://open.bigmodel.cn/api/paas/v4 |
| multi-bug-b | compact | 1 | error | http 429 from https://open.bigmodel.cn/api/paas/v4 |
| multi-bug-b | compact | 2 | error | http 429 from https://open.bigmodel.cn/api/paas/v4 |
| multi-bug-b | compact | 3 | error | http 429 from https://open.bigmodel.cn/api/paas/v4 |
| multi-bug-b | full | 1 | error | http 429 from https://open.bigmodel.cn/api/paas/v4 |
| multi-bug-b | full | 2 | error | http 429 from https://open.bigmodel.cn/api/paas/v4 |
| multi-bug-b | full | 3 | error | http 429 from https://open.bigmodel.cn/api/paas/v4 |

