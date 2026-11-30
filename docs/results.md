> **WITHDRAWN (2026-11-29).** This file is the `deepseek-chat` 180-run table from v0.1 and it is kept only as a record of what the instrument said before it was audited. Three defects invalidated it: a compaction mark that permanently hid the system prompt, a grader that accepted `node --test` exit code 0 from an implementation that can call `process.exit(0)`, and error runs averaged into the token means. Current results: [`rerun-2026-11-29/`](rerun-2026-11-29/) · derivation: [`lab-notebook.md`](lab-notebook.md)

# Ablation results

<sub>model `deepseek-chat` · provider `openai-compatible` · 10 tasks · 3 trials each · generated 2026-11-26 06:02:09</sub>

## Success

| configuration | pass^3 | trials passed | errors |
|---|---|---|---|
| baseline | **90%** | 29/30 | 1 |
| + context budget | **100%** | 30/30 | 0 |
| + subagent tool | **100%** | 30/30 | 0 |
| + lazy schemas | **100%** | 30/30 | 0 |
| + compaction | **100%** | 30/30 | 1 |
| all combined | **100%** | 30/30 | 0 |

> `pass^k` counts a task only when **every** trial passed. A single lucky run is not a capability.
> `trims` / `compactions` count how often the intervention actually fired. A row where these are 0 did not test anything, whatever the success rate says.

## Cost

| configuration | input tok | output tok | peak context | tools/run | steps/run | trims | compactions | subagents | est. $/task |
|---|---|---|---|---|---|---|---|---|---|
| baseline | 17,819 | 847 | 1,962 | 8.8 | 6.7 | 0 | 0 | 0 | $0.0057 |
| + context budget | 17,107 | 879 | 1,708 | 10.4 | 7.8 | 63 | 0 | 0 | $0.0056 |
| + subagent tool | 18,364 | 899 | 1,988 | 8.9 | 6.9 | 0 | 0 | 0 | $0.0059 |
| + lazy schemas | 24,678 | 1,082 | 2,553 | 10.8 | 8.8 | 0 | 0 | 0 | $0.0079 |
| + compaction | 13,626 | 862 | 1,744 | 9.5 | 7.1 | 0 | 9 | 0 | $0.0046 |
| all combined | 17,081 | 1,002 | 2,120 | 10.7 | 8.7 | 13 | 12 | 0 | $0.0057 |

## Hypothesis check

| configuration | hypothesis | outcome |
|---|---|---|
| baseline | No harness help: a compactor that never compacts, a context engine that never trims. | reference point |
| + context budget | Trimming the oldest tail keeps the request small enough to stay coherent. | helps (+10% success), -4% input tokens |
| + subagent tool | A delegation tool pays for itself when exploration dominates — and costs schema tokens when it does not. | helps (+10% success), +3% input tokens |
| + lazy schemas | Injecting tool schemas on demand cuts prompt cost without hurting success. | helps (+10% success), +38% input tokens |
| + compaction | Hiding completed steps behind a factual summary keeps long runs on track. | helps (+10% success), -24% input tokens |
| all combined | The pieces are complementary rather than redundant. | helps (+10% success), -4% input tokens |

## Failures (1)

| task | configuration | trial | stopped as | detail |
|---|---|---|---|---|
| bugfix-offbyone | baseline | 1 | error | request failed: fetch failed |

