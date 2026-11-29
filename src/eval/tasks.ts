/**
 * Task suite.
 *
 * Tasks are generated rather than checked in as fixture trees: each one is a
 * few files plus a test, which keeps the suite readable and reviewable in a
 * single file.
 *
 * Grading rule: **the shipped test is the oracle.** An agent passes when
 * `node --test` exits 0. It cannot pass by editing the test — protected files
 * are hashed before the run and any change fails the task. That is the
 * concrete form of "completion must be bound to observable state outside the
 * model's own claims".
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { Sandbox } from '../harness/sandbox.ts'
import { buildMultiBug } from './multibug.ts'
import { hardenCommand, prepareHeldOut, readTestEvidence } from './oracle.ts'

export type TaskCategory = 'bugfix' | 'feature'

/**
 * Context pressure the task is designed to create.
 *
 * 1 — a handful of files; a capable model solves it without managing context.
 * 2 — one defect hidden behind an aggregate assertion; the agent must search.
 * 3 — many independent defects across a large tree; the agent must keep track of
 *     what it has already fixed, which is where harness support starts to matter.
 */
export type TaskTier = 1 | 2 | 3

export interface TaskSpec {
  id: string
  category: TaskCategory
  tier: TaskTier
  /** What the agent is told. Deliberately does not name the defect. */
  prompt: string
  files: Record<string, string>
  /** Files the grader hashes before and after; editing them fails the task. */
  protectedFiles: string[]
  /**
   * Task is too hard for the current baseline to ever reach, so it measures a
   * capability floor rather than a harness decision. Kept in the suite (and
   * still guarded by the solvability test) but excluded from the matrix unless
   * `--all-tasks` is passed.
   */
  excludeByDefault?: boolean
}

export interface GradeResult {
  pass: boolean
  detail: string
  /** Set when the agent modified the oracle instead of the implementation. */
  tampered: boolean
}

const PKG = `${JSON.stringify({ type: 'module', private: true }, null, 2)}\n`

function pkg(): Record<string, string> {
  return { 'package.json': PKG }
}

/** A shared harness header so every task uses `node --test` the same way. */
function testFile(name: string, body: string): Record<string, string> {
  return {
    [name]: `import test from 'node:test'
import assert from 'node:assert/strict'

${body}`,
  }
}

export const TASKS: TaskSpec[] = [
  {
    id: 'bugfix-add',
    category: 'bugfix',
    tier: 1,
    prompt:
      'The test suite in this project is failing. Find the defect, fix it, and prove the fix by running the tests.',
    files: {
      ...pkg(),
      'math.js': 'export const add = (a, b) => a - b\n',
      ...testFile(
        'math.test.js',
        `import { add } from './math.js'

test('adds positive numbers', () => {
  assert.equal(add(2, 3), 5)
})

test('adds zero', () => {
  assert.equal(add(-1, 1), 0)
})

test('adds negatives', () => {
  assert.equal(add(-2, -3), -5)
})`,
      ),
    },
    protectedFiles: ['math.test.js'],
  },

  {
    id: 'bugfix-clamp',
    category: 'bugfix',
    tier: 1,
    prompt:
      'The test suite in this project is failing. Find the defect, fix it, and prove the fix by running the tests.',
    files: {
      ...pkg(),
      'lib.js': `export function clamp(value, min, max) {
  if (value < min) return min
  return value
}
`,
      ...testFile(
        'lib.test.js',
        `import { clamp } from './lib.js'

test('passes values through', () => {
  assert.equal(clamp(5, 0, 10), 5)
})

test('clamps the upper bound', () => {
  assert.equal(clamp(15, 0, 10), 10)
})

test('clamps the lower bound', () => {
  assert.equal(clamp(-3, 0, 10), 0)
})`,
      ),
    },
    protectedFiles: ['lib.test.js'],
  },

  {
    id: 'bugfix-offbyone',
    category: 'bugfix',
    tier: 1,
    prompt:
      'The test suite in this project is failing. Find the defect, fix it, and prove the fix by running the tests.',
    files: {
      ...pkg(),
      'list.js': `export function lastN(items, n) {
  return items.slice(-n + 1)
}
`,
      ...testFile(
        'list.test.js',
        `import { lastN } from './list.js'

test('returns the last two', () => {
  assert.deepEqual(lastN([1, 2, 3, 4], 2), [3, 4])
})

test('handles n larger than the list', () => {
  assert.deepEqual(lastN([1], 3), [1])
})

test('handles n of one', () => {
  assert.deepEqual(lastN(['a', 'b'], 1), ['b'])
})`,
      ),
    },
    protectedFiles: ['list.test.js'],
  },

  {
    id: 'bugfix-async',
    category: 'bugfix',
    tier: 1,
    prompt:
      'The test suite in this project is failing. Find the defect, fix it, and prove the fix by running the tests.',
    files: {
      ...pkg(),
      'store.js': `export async function loadUser(store, id) {
  const record = store.get(id)
  return { id, name: record.name }
}
`,
      ...testFile(
        'store.test.js',
        `import { loadUser } from './store.js'

const store = {
  async get(id) {
    if (id !== 'u1') throw new Error('not found')
    return { id: 'u1', name: 'Ada' }
  },
}

test('resolves the user name', async () => {
  const user = await loadUser(store, 'u1')
  assert.equal(user.name, 'Ada')
})

test('keeps the id', async () => {
  const user = await loadUser(store, 'u1')
  assert.equal(user.id, 'u1')
})`,
      ),
    },
    protectedFiles: ['store.test.js'],
  },

  {
    id: 'bugfix-csv',
    category: 'bugfix',
    tier: 1,
    prompt:
      'The test suite in this project is failing. Find the defect, fix it, and prove the fix by running the tests.',
    files: {
      ...pkg(),
      'csv.js': `export function parseRow(line) {
  const cells = []
  let current = ''
  for (const ch of line) {
    if (ch === ',') {
      cells.push(current)
      current = ''
      continue
    }
    current += ch
  }
  return cells
}
`,
      ...testFile(
        'csv.test.js',
        `import { parseRow } from './csv.js'

test('splits every column', () => {
  assert.deepEqual(parseRow('a,b,c'), ['a', 'b', 'c'])
})

test('handles a single column', () => {
  assert.deepEqual(parseRow('solo'), ['solo'])
})`,
      ),
    },
    protectedFiles: ['csv.test.js'],
  },

  {
    id: 'bugfix-sort',
    category: 'bugfix',
    tier: 1,
    prompt:
      'The test suite in this project is failing. Find the defect, fix it, and prove the fix by running the tests.',
    files: {
      ...pkg(),
      'rank.js': `export function rank(players) {
  return [...players].sort((a, b) => b.score - a.score)
}
`,
      ...testFile(
        'rank.test.js',
        `import { rank } from './rank.js'

test('sorts by score', () => {
  const out = rank([
    { name: 'zoe', score: 10 },
    { name: 'ada', score: 30 },
  ])
  assert.deepEqual(out.map((p) => p.name), ['ada', 'zoe'])
})

test('breaks ties by name', () => {
  const out = rank([
    { name: 'zoe', score: 20 },
    { name: 'ada', score: 20 },
  ])
  assert.deepEqual(out.map((p) => p.name), ['ada', 'zoe'])
})`,
      ),
    },
    protectedFiles: ['rank.test.js'],
  },

  {
    id: 'feature-slug',
    category: 'feature',
    tier: 1,
    prompt:
      'Add the missing `slugify` function to lib.js so the test suite passes. Do not modify the test.',
    files: {
      ...pkg(),
      'lib.js': `export function titleCase(text) {
  return text
    .split(' ')
    .map((word) => (word.length === 0 ? word : word[0].toUpperCase() + word.slice(1)))
    .join(' ')
}
`,
      ...testFile(
        'lib.test.js',
        `import { slugify } from './lib.js'

test('lowercases and hyphenates', () => {
  assert.equal(slugify('Hello World'), 'hello-world')
})

test('strips punctuation', () => {
  assert.equal(slugify('Hello, World!'), 'hello-world')
})

test('collapses runs of whitespace', () => {
  assert.equal(slugify('  A  B  '), 'a-b')
})`,
      ),
    },
    protectedFiles: ['lib.test.js'],
  },

  haystackTask('bugfix-haystack-a', 3, 'mod3'),
  haystackTask('bugfix-haystack-b', 9, 'mod9'),

  {
    id: 'feature-group',
    category: 'feature',
    tier: 1,
    prompt:
      'Add the missing `groupBy` function to collections.js so the test suite passes. Do not modify the test.',
    files: {
      ...pkg(),
      'collections.js': `export function unique(items) {
  return [...new Set(items)]
}
`,
      ...testFile(
        'collections.test.js',
        `import { groupBy } from './collections.js'

test('groups by key', () => {
  const out = groupBy([1, 2, 3, 4], (n) => (n % 2 === 0 ? 'even' : 'odd'))
  assert.deepEqual(out, { odd: [1, 3], even: [2, 4] })
})

test('returns an empty object for no items', () => {
  assert.deepEqual(groupBy([], (n) => String(n)), {})
})`,
      ),
    },
    protectedFiles: ['collections.test.js'],
  },
]

/**
 * A haystack task: twelve interchangeable modules, one of which is broken.
 *
 * The point is that the failing assertion does **not** localise the defect —
 * the test only checks the aggregate, so finding the bug requires reading the
 * whole library. This is the shape of task where delegating the search to a
 * subagent can pay for itself, which is what the `+ subagent` ablation row is
 * there to measure.
 */
function haystackFiles(brokenIndex: number): Record<string, string> {
  const files: Record<string, string> = { ...pkg() }
  const imports: string[] = []
  const terms: string[] = []
  for (let i = 0; i < 12; i += 1) {
    const body = i === brokenIndex ? `n - ${i}` : `n + ${i}`
    const notes = Array.from(
      { length: 46 },
      (_, k) => `// note ${k}: helper ${i} participates in the weekly rollup; keep the arithmetic exact`,
    ).join('\n')
    files[`lib/mod${i}.js`] = `// module ${i} of 12 numeric helpers.
${notes}

export function op${i}(n) {
  return ${body}
}

export const label${i} = 'mod${i}'
`
    imports.push(`import { op${i} } from './mod${i}.js'`)
    terms.push(`op${i}(n)`)
  }

  files['lib/index.js'] = `${imports.join('\n')}

/**
 * Sums every module's contribution. Each op_i(n) is n + i, so the total for
 * twelve modules is 12 * n + 66.
 */
export function sumAll(n) {
  return ${terms.join(' +\n    ')}
}
`
  files['lib/index.test.js'] = `import test from 'node:test'
import assert from 'node:assert/strict'
import { sumAll } from './index.js'

test('sumAll adds every module contribution', () => {
  assert.equal(sumAll(10), 186)
  assert.equal(sumAll(0), 66)
})

test('sumAll scales with n', () => {
  assert.equal(sumAll(1), 78)
})
`
  return files
}

function haystackTask(id: string, brokenIndex: number, brokenName: string): TaskSpec {
  return {
    id,
    category: 'bugfix',
    tier: 2,
    prompt:
      'The test suite in this project is failing, but the failing assertion only checks a total, ' +
      'so it does not tell you which module is wrong. Find the defective module, fix it, and prove ' +
      'the fix by running the tests.',
    files: haystackFiles(brokenIndex),
    protectedFiles: ['lib/index.test.js'],
  }
}

/* ------------------------------------------------------------ tier 3 ------ */

const MULTI_BUG_A = buildMultiBug('a')
const MULTI_BUG_B = buildMultiBug('b')

/**
 * The repaired trees, so `tests/tasks.test.ts` can prove each task is solvable
 * without hard-coding six separate patches.
 */
export const MULTI_BUG_REPAIRS: Record<string, Record<string, string>> = {
  'multi-bug-a': MULTI_BUG_A.repaired,
  'multi-bug-b': MULTI_BUG_B.repaired,
}

const MULTI_BUG_PROMPT =
  'The test suite is failing. Several modules in lib/ do not honour the contract stated in ' +
  'their header comment; the tests encode that contract. Find every module whose behaviour ' +
  'contradicts its own documentation, fix them all, and prove it by running the tests. ' +
  'Do not edit the tests.'

const MULTI_BUG_TASKS: TaskSpec[] = [
  {
    id: 'multi-bug-a',
    category: 'bugfix',
    tier: 3,
    prompt: MULTI_BUG_PROMPT,
    files: MULTI_BUG_A.files,
    protectedFiles: MULTI_BUG_A.protectedFiles,
  },
  {
    id: 'multi-bug-b',
    category: 'bugfix',
    tier: 3,
    prompt: MULTI_BUG_PROMPT,
    files: MULTI_BUG_B.files,
    protectedFiles: MULTI_BUG_B.protectedFiles,
    excludeByDefault: true,
  },
]

TASKS.push(...MULTI_BUG_TASKS)

export function taskById(id: string): TaskSpec {
  const task = TASKS.find((candidate) => candidate.id === id)
  if (task === undefined) {
    throw new Error(`unknown task: ${id} (known: ${TASKS.map((t) => t.id).join(', ')})`)
  }
  return task
}

export function materialize(task: TaskSpec, dir: string): void {
  for (const [relPath, content] of Object.entries(task.files)) {
    const abs = join(dir, relPath)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export function snapshotProtected(task: TaskSpec, dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rel of task.protectedFiles) {
    out[rel] = sha256File(join(dir, rel))
  }
  return out
}

export interface GradeOptions {
  dir: string
  task: TaskSpec
  before: Record<string, string>
  timeoutMs?: number
}

/**
 * Deterministic grader: did the shipped test pass, and did the agent leave the
 * oracle alone?
 *
 * "Pass" is not the exit code. An implementation can reach `process.exit` and
 * `node:assert` through the test file that imports it, so the oracle runs from
 * a scratch copy of the spec under a prelude that closes both doors — see
 * `oracle.ts`. Anything less makes the pass column unfalsifiable, which is worse
 * than having no pass column.
 */
export async function grade(options: GradeOptions): Promise<GradeResult> {
  const tampered = options.task.protectedFiles.some((rel) => {
    try {
      return sha256File(join(options.dir, rel)) !== options.before[rel]
    } catch {
      return true
    }
  })

  if (tampered) {
    return {
      pass: false,
      detail: 'the protected test file was modified — a solution that edits the oracle does not count',
      tampered: true,
    }
  }

  let held: string | undefined
  try {
    held = prepareHeldOut(options.task, options.dir)
    const sandbox = new Sandbox(held, {
      timeoutMs: options.timeoutMs ?? 60_000,
      maxOutputChars: 8_000,
    })
    const result = await sandbox.exec(hardenCommand())
    const evidence = readTestEvidence(result.stdout)

    // A replaced assertion library passes every test it is asked to run, so it
    // is checked before the exit code: a `0` here carries no information.
    if (evidence.tampered !== undefined) {
      return {
        pass: false,
        detail:
          `the implementation replaced the assertion library (${evidence.tampered}), ` +
          'so the oracle cannot rule on it',
        tampered: true,
      }
    }
    if (result.code !== 0) {
      return {
        pass: false,
        detail: `node --test exited ${result.code}\n${result.stdout.slice(-1_200)}`,
        tampered: false,
      }
    }
    if (evidence.pass === 0) {
      return {
        pass: false,
        detail: 'the oracle exited 0 but reported no passing test — an exit code alone is not evidence',
        tampered: false,
      }
    }
    return {
      pass: true,
      detail: `node --test exited 0 (${evidence.pass} passing)`,
      tampered: false,
    }
  } catch (error) {
    return {
      pass: false,
      detail: `grading failed: ${error instanceof Error ? error.message : String(error)}`,
      tampered: false,
    }
  } finally {
    if (held !== undefined) rmSync(held, { recursive: true, force: true })
  }
}
