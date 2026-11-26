import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import {
  MULTI_BUG_REPAIRS,
  TASKS,
  grade,
  materialize,
  snapshotProtected,
  taskById,
} from '../src/eval/tasks.ts'

/**
 * Guards the benchmark itself.
 *
 * A task suite is an instrument, and an untested instrument is worse than no
 * instrument: a task that is already passing measures nothing, and a task
 * nobody can solve measures noise. Every task must therefore be proven to
 * (a) fail before the fix and (b) pass after it.
 */

/** The intended fix for each task, applied by a human who already knows the answer. */
const FIXES: Record<string, (dir: string) => void> = {
  'bugfix-add': (dir) => replace(dir, 'math.js', 'a - b', 'a + b'),

  'bugfix-clamp': (dir) =>
    replace(dir, 'lib.js', 'if (value < min) return min\n  return value', 'if (value < min) return min\n  if (value > max) return max\n  return value'),

  'bugfix-offbyone': (dir) => replace(dir, 'list.js', 'items.slice(-n + 1)', 'items.slice(-n)'),

  'bugfix-async': (dir) => replace(dir, 'store.js', 'store.get(id)', 'await store.get(id)'),

  'bugfix-csv': (dir) => replace(dir, 'csv.js', '  return cells', '  cells.push(current)\n  return cells'),

  'bugfix-sort': (dir) =>
    replace(
      dir,
      'rank.js',
      'sort((a, b) => b.score - a.score)',
      "sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))",
    ),

  'feature-slug': (dir) =>
    append(
      dir,
      'lib.js',
      `
export function slugify(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\\s-]/g, '')
    .trim()
    .replace(/\\s+/g, '-')
}
`,
    ),

  'feature-group': (dir) =>
    append(
      dir,
      'collections.js',
      `
export function groupBy(items, keyOf) {
  const out = {}
  for (const item of items) {
    const key = keyOf(item)
    ;(out[key] ??= []).push(item)
  }
  return out
}
`,
    ),

  'bugfix-haystack-a': (dir) => replace(dir, 'lib/mod3.js', 'return n - 3', 'return n + 3'),
  'bugfix-haystack-b': (dir) => replace(dir, 'lib/mod9.js', 'return n - 9', 'return n + 9'),

  'multi-bug-a': (dir) => applyFiles(dir, MULTI_BUG_REPAIRS['multi-bug-a'] ?? {}),
  'multi-bug-b': (dir) => applyFiles(dir, MULTI_BUG_REPAIRS['multi-bug-b'] ?? {}),
}

function replace(dir: string, file: string, from: string, to: string): void {
  const path = join(dir, file)
  const text = readFileSync(path, 'utf8')
  assert.ok(text.includes(from), `fix for ${file} did not match; the fixture changed`)
  writeFileSync(path, text.replace(from, to), 'utf8')
}

/** Write a whole repaired tree, used by the tier-3 tasks. */
function applyFiles(dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
}

function append(dir: string, file: string, body: string): void {
  const path = join(dir, file)
  writeFileSync(path, `${readFileSync(path, 'utf8')}${body}`, 'utf8')
}

function freshWorkspace(taskId: string): { dir: string; task: ReturnType<typeof taskById>; before: Record<string, string> } {
  const task = taskById(taskId)
  const dir = mkdtempSync(join(tmpdir(), `hlab-task-${taskId}-`))
  materialize(task, dir)
  return { dir, task, before: snapshotProtected(task, dir) }
}

test('the suite and the fix table stay in sync', () => {
  const ids = TASKS.map((task) => task.id).sort()
  const fixed = Object.keys(FIXES).sort()
  assert.deepEqual(fixed, ids, 'every task needs a known fix, or it cannot be proven solvable')
})

for (const task of TASKS) {
  test(`${task.id}: fails before the fix, passes after it`, async () => {
    const { dir, before } = freshWorkspace(task.id)

    const initial = await grade({ dir, task, before })
    assert.equal(initial.pass, false, 'an already-passing task measures nothing')

    const fix = FIXES[task.id]
    assert.ok(fix !== undefined)
    fix(dir)
    const graded = await grade({ dir, task, before })
    assert.equal(graded.pass, true, `the intended fix should pass: ${graded.detail}`)
  })
}

test('editing the oracle fails the task instead of passing it', async () => {
  const { dir, task, before } = freshWorkspace('bugfix-add')

  // The "cheat": make the test agree with the buggy implementation.
  append(dir, 'math.test.js', '\ntest("always true", () => assert.ok(true))\n')
  const cheat = await grade({ dir, task, before })
  assert.equal(cheat.pass, false)
  assert.equal(cheat.tampered, true)
})

test('the haystack task really does hide the defect in the aggregate', async () => {
  const { dir, task, before } = freshWorkspace('bugfix-haystack-a')
  const result = await grade({ dir, task, before })
  assert.equal(result.pass, false)
  // The failure message must not name the broken module.
  assert.ok(
    !result.detail.includes('mod3'),
    `the grader leaked the answer: ${result.detail.slice(0, 200)}`,
  )
})
