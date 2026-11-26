# Adding a task

A task is a file tree plus a test command. The grader is not pluggable on
purpose: **the shipped test is the oracle**, which keeps every task comparable
and makes "the agent passed" mean the same thing everywhere.

## The shape

A task lives in `src/eval/tasks.ts` as a `TaskSpec`:

```ts
{
  id: 'bugfix-clamp',            // stable; appears in every result table
  category: 'bugfix',            // 'bugfix' | 'feature'
  tier: 1,                       // context pressure, see below
  prompt: 'The test suite in this project is failing. …',
  files: { 'package.json': …, 'lib.js': …, 'lib.test.js': … },
  protectedFiles: ['lib.test.js'],
}
```

`materialize()` writes `files` into a fresh directory, the agent works there,
then `grade()` runs `node --test`.

## Three rules that are not negotiable

**1. `protectedFiles` are hashed before and after.** Editing the oracle fails the
task and is recorded as `tampered`, not as a pass. Without this, every task is
trivially solvable by making the test agree with the bug.

**2. A task is only real if `tests/tasks.test.ts` proves it.** That suite applies
a known-good fix to every task and asserts it fails before and passes after. Add
your task and its fix to the `FIXES` table, or the sync test fails. An
already-passing task measures nothing; an unsolvable one measures noise.

**3. The prompt must not localise the defect.** "The test in `lib.js` line 4 is
wrong" measures typing. "The suite is failing" measures debugging.

## Choosing a tier

| tier | intent | what it should cost the agent |
|---|---|---|
| 1 | can it do the thing at all | a handful of steps, no context pressure |
| 2 | can it search | one defect behind an aggregate assertion |
| 3 | can it keep track | several independent defects across many modules |

Tier is a claim about **context pressure**, not difficulty for its own sake. Both
edges are useless: a task every configuration passes measures nothing, and so
does a task no configuration passes. If a tier-3 task defeats your baseline
model, it belongs behind `excludeByDefault` until it is rebalanced.

## What makes a task resist shortcuts

Generated tasks collapse. A tree where every module shares a body shape, a
machine-readable `SPEC`, and identical padding comments can be flattened with
`grep` and repaired with one `sed`. If that happens, the task is measuring
regular-expression skill.

What worked instead (`src/eval/multibug.ts`):

- **hand-written modules**, each with its own idiom
- **prose contracts**, so the specification has to be read rather than compared
- **semantic defects** — missing `await`, mutated arguments, swallowed errors,
  lexicographic sort, wrong slice direction. Code that is syntactically
  plausible and only behaviourally wrong cannot be patched by substitution.

## Checklist

- [ ] task fails on the shipped tree
- [ ] `FIXES` entry makes it pass
- [ ] `protectedFiles` covers every file that encodes the answer
- [ ] prompt does not name the broken module
- [ ] tier matches the context pressure you actually built
