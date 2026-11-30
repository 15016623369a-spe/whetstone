# 重跑手册

2026-11-29。这份文档的唯一目的：**用同一份代码、同一套任务，把你的数字重测一遍。**

旧的 `docs/results*.{md,json,svg}` 是在三个已修复的缺陷之下跑出来的。它们不再是证据，是一次预演。

---

## 0. 为什么必须重跑

三个缺陷直接改变了被测系统的行为：

| 缺陷 | 对旧数字的影响 |
|---|---|
| 压缩把 system prompt 永久删掉 | `compact` / `full` 两行的输入 token 偏低；"通过率不变"的含义变了——被删掉的正是"先读再改、做完要验证"这些规则 |
| `grade()` 只认退出码 | 任何一次"实现里 `process.exit(0)`"或"替换 `assert`"都会被记成通过，而没有任何东西会告诉你发生过 |
| 错误 run 计入均值与通过率 | 一次 429 的 0 token 混进 `meanInputTokens`，读起来就是"省了 69%" |

前两个已由 `ca08319`、`62f6966` 修复，第三个由本次提交修复。**修完的数字才属于你。**

---

## 1. 填 API key

```bash
cd whetstone
cp .env.example .env
$EDITOR .env          # 把 HARNESS_API_KEY 换成真 key
```

`.env` 已在 `.gitignore` 里（本次提交加入），不会被提交。真实环境变量**永远优先于**文件——所以 `HARNESS_MODEL=glm-4-air whet eval` 不会被文件里的旧值覆盖。

不填也能验证管线，见下一节。

---

## 2. 先花 0 元验证管线

```bash
# 离线端到端：不需要 key
node src/cli.ts smoke

# 整条矩阵跑一遍，全合成响应：验证 runner、评分、聚合、统计、出图、落盘
WHET_DATA=/tmp/whet-dry node src/cli.ts eval --provider scripted --trials 1 --out /tmp/whet-dry
```

第二条会把 11 个任务 × 6 配置全跑一遍，几十秒，产出 `trials.json` / `summary.json` / `stats.json` / `report.md` / `chart.svg`。

**它的数字是合成的，只能用来确认管线通不通，绝不可以引用。**

如果 `--provider scripted` 报"no API key"，说明 `.env` 加载有问题——先修它再花钱。

---

## 3. 正式重跑

```bash
node src/cli.ts eval --trials 3
```

默认写到 `runs/results/<model>/`。跑 11 任务 × 6 配置 × 3 trial = **198 次**。

**注意任务数是 11，不是旧表的 10。** 现在 12 个任务里只有 `multi-bug-b` 被排除（`whet tasks` 可查），旧表那次只跑了 10 个，具体少了哪一个没有记录——这本身就是旧数据不可审计的一个例子。所以新旧两张表**绝不能混用**，也不能说"从 X% 提升到 Y%"——那是换了尺子。重跑之后旧表整体作废。

单个配置炸了不要重跑全部：

```bash
node src/cli.ts eval --trials 3 --config full --append
```

`--append` 只替换本次跑过的 (配置, 任务, trial) 格子，其余保留。

第二个模型：

```bash
HARNESS_BASE_URL=https://open.bigmodel.cn/api/paas/v4 \
HARNESS_MODEL=glm-4-air \
node src/cli.ts eval --trials 3 --task multi-bug-a --config baseline --out runs/results/glm-4-air
```

GLM 只建议跑 `multi-bug-a` 这一个任务（旧表 36 次里 16 次是 429，那张表作废），并在文中标 `preliminary, n=3`。

---

## 4. 看懂新的统计块

跑完会打印四段。分别回答四个问题：

**success** —— 成功率有多确定

```
config            pass%     95% CI            coverage
+ compaction      100.0%   [88.3%, 100.0%]   100.0%
```

Wilson 区间而不是正态近似：n=30 且成功率接近 100% 时，正态区间会塌成一个点，假装确定。**`coverage` 低于 100% 的行不可与邻行直接比较**——那说明它缺了 trial。

**cost vs baseline** —— 差值有多确定

```
config             Δ tokens   95% CI                     p       MDE     n
+ lazy schemas         +6,859  [+5,100, +8,700]        <0.001   1,900   30
```

按 (任务 × trial) 配对。McNemar 用精确二项分布（n=30 时卡方近似不可靠）。
**MDE 是这个设计在 80% 功效下能看见的最小差异。** 效应小于 MDE 时正确说法是"这个设计测不出来"，不是"没有差异"。

**factors** —— 钱花在哪两处

输入 token ≈ 步数 × 每步 token。`lazy` 加步数（每用一次工具先 `load_tool` 一轮），`compaction` 降每步 token。**两者作用在不同因子，所以不能相加。**

**composition** —— 这是替换"特性不可加"的那条结论

```
additive prediction    20,486   (把各部分相加)
multiplicative         16,826   (步数 × 每步 token)
measured               17,081
residual vs additive   +3,405   sub-additive：各部分合起来比相加更好
multiplicative error     -1.5%   相对实测组合
```

看 `multiplicative error`：如果它在 ±5% 内，说明乘法模型成立，结论应该是"**按因子分解看 harness 特性**"，而不是"特性不可加"。

---

## 5. 发布证据

`runs/` 被 gitignore，所以产物要显式拷出来：

```bash
mkdir -p docs/results
cp runs/results/deepseek-chat/{trials,summary,stats}.json docs/results/
cp runs/results/deepseek-chat/{report.md,chart.svg} docs/results/
git add docs/results && git commit -m "Publish the re-run: 198 trials, one revision, trial-level artefacts"
```

`trials.json` 是重点。它让任何人能复算出上面每一张表，而不必相信一张截图。README 里写"原始数据在 docs/"这句话，只有在 `trials.json` 被提交之后才是真的。

---

## 6. 写结论时的三条纪律

1. **每个数字后面跟 `n`。** `−24% (n=30, 95% CI −29%…−19%)`。
2. **错误 run 不进均值、不进通过率**，但要报数量：`198 次运行，有效 192，6 次基础设施失败已剔除`。
3. **不要跨 revision 比较。** `report.md` 顶部会写 `harnessVersion@commit`；两张表 commit 不同就是两把尺子。

---

## 7. 跑完之后

- 更新 `docs/writeup.md` 第二、三节的两个结论（压缩、组合）
- 简历上那三行换成真数字
- 然后才回到原计划：`--config` 跨实现复测 → repo map 实验 → SWE-bench 诊断
