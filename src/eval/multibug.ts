/**
 * Tier-3 tasks: hand-authored modules, semantic defects.
 *
 * The previous version of this file generated modules from a template. It failed
 * honestly and instructively: every module shared one body shape, `SPEC` was a
 * machine-readable contract, and the padding comments were identical — so an
 * agent collapsed a 70 KB tree with `grep -v` and repaired four defects with one
 * `sed`. It measured regular-expression skill, not context management.
 *
 * This version is written by hand, and the defects are semantic:
 *
 *   off-by-one at a boundary · missing `await` · argument mutation ·
 *   swallowed error · string/number confusion · missing clamp bound ·
 *   lexicographic sort · wrong slice direction
 *
 * None of these can be repaired by pattern substitution, because the code is
 * syntactically plausible — only its behaviour is wrong. There is no `SPEC`
 * export: the contract is a sentence in a comment, so it has to be read.
 */

export interface MultiBugBuild {
  files: Record<string, string>
  repaired: Record<string, string>
  broken: string[]
  protectedFiles: string[]
}

const PKG = `${JSON.stringify({ type: 'module', private: true }, null, 2)}\n`

interface Module {
  file: string
  contract: string
  correct: string
  /** A syntactically plausible, semantically wrong variant. */
  broken?: string
}

const MODULES: Module[] = [
  {
    file: 'sum-range',
    contract: 'sumRange(n) returns 1 + 2 + ... + n. sumRange(0) is 0.',
    correct: `export function sumRange(n) {
  let total = 0
  for (let i = 1; i <= n; i += 1) total += i
  return total
}`,
    broken: `export function sumRange(n) {
  let total = 0
  for (let i = 1; i < n; i += 1) total += i
  return total
}`,
  },
  {
    file: 'average',
    contract:
      'averageOf(values) returns the arithmetic mean. It throws RangeError when values is empty — an empty average is undefined, not zero.',
    correct: `export function averageOf(values) {
  if (values.length === 0) throw new RangeError('empty')
  let total = 0
  for (const v of values) total += v
  return total / values.length
}`,
    broken: `export function averageOf(values) {
  let total = 0
  if (values.length === 0) return 0
  for (const v of values) total += v
  return total / values.length
}`,
  },
  {
    file: 'load-number',
    contract:
      'loadNumber(source, key) is async and resolves to the numeric value stored at key.',
    correct: `export async function loadNumber(source, key) {
  const raw = await source.read(key)
  return Number(raw)
}`,
    broken: `export async function loadNumber(source, key) {
  const raw = source.read(key)
  return Number(raw)
}`,
  },
  {
    file: 'append-item',
    contract:
      'appendItem(list, item) returns a new array with item appended and leaves the argument untouched.',
    correct: `export function appendItem(list, item) {
  return [...list, item]
}`,
    broken: `export function appendItem(list, item) {
  list.push(item)
  return list
}`,
  },
  {
    file: 'parse-count',
    contract: 'parseCount(text) returns the integer represented by text.',
    correct: `export function parseCount(text) {
  return Number.parseInt(text, 10)
}`,
    broken: `export function parseCount(text) {
  return text
}`,
  },
  {
    file: 'clamp-unit',
    contract: 'clampUnit(v) constrains v to the closed interval [0, 1].',
    correct: `export function clampUnit(v) {
  if (v < 0) return 0
  if (v > 1) return 1
  return v
}`,
    broken: `export function clampUnit(v) {
  if (v < 0) return 0
  return v
}`,
  },
  {
    file: 'slugify',
    contract:
      'slugify(text) lowercases, trims, replaces runs of whitespace with a single hyphen, and drops non-alphanumeric characters.',
    correct: `export function slugify(text) {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\\s-]/g, '')
    .replace(/\\s+/g, '-')
}`,
    broken: `export function slugify(text) {
  return text
    .trim()
    .replace(/[^A-Za-z0-9\\s-]/g, '')
    .replace(/\\s+/g, '-')
}`,
  },
  {
    file: 'tail-of',
    contract: 'tailOf(items, k) returns the last k items, or all of them when k exceeds the length.',
    correct: `export function tailOf(items, k) {
  return items.slice(-k)
}`,
    broken: `export function tailOf(items, k) {
  return items.slice(0, k)
}`,
  },
  {
    file: 'median',
    contract: 'medianOf(numbers) returns the middle value of the sorted numbers.',
    correct: `export function medianOf(numbers) {
  const sorted = [...numbers].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}`,
    broken: `export function medianOf(numbers) {
  const sorted = [...numbers].sort()
  return sorted[Math.floor(sorted.length / 2)]
}`,
  },
  {
    file: 'format-money',
    contract: 'formatMoney(cents) formats a whole number of cents as dollars with two decimals.',
    correct: `export function formatMoney(cents) {
  return '$' + (cents / 100).toFixed(2)
}`,
  },
  {
    file: 'chunk',
    contract: 'chunkOf(items, size) splits items into consecutive arrays of at most size items.',
    correct: `export function chunkOf(items, size) {
  const out = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}`,
  },
  {
    file: 'unique',
    contract: 'uniqueOf(items) removes duplicates, preserving first-seen order.',
    correct: `export function uniqueOf(items) {
  return [...new Set(items)]
}`,
  },
  {
    file: 'group-count',
    contract: 'groupCount(items) returns an object mapping each distinct item to how often it occurs.',
    correct: `export function groupCount(items) {
  const out = {}
  for (const item of items) out[item] = (out[item] ?? 0) + 1
  return out
}`,
  },
]

/** Which modules a variant breaks. Chosen so no variant repeats a mechanism. */
const VARIANTS: Record<string, string[]> = {
  a: ['sum-range', 'load-number', 'append-item', 'median'],
  b: ['average', 'parse-count', 'slugify', 'clamp-unit'],
}

const PAD = (file: string): string =>
  `// ${file}: part of the shared numeric/string toolkit.
// Callers depend on the exported names; the shapes here are stable.
// See test/ for the behavioural expectations.`
  .split('\n')
  .join('\n')

function sourceOf(module: Module, broken: boolean): string {
  const body = broken && module.broken !== undefined ? module.broken : module.correct
  return `${PAD(module.file)}
//
// Contract: ${module.contract}

${body}
`
}

function testSource(modules: Module[]): string {
  const names = modules.map((m) => m.file.replace(/-/g, '_'))
  const imports = modules
    .map((m) => {
      const exported = exportedName(m)
      return `import { ${exported} as ${exported} } from '../lib/${m.file}.js'`
    })
    .join('\n')

  const body = modules.map((m) => assertionFor(m)).join('\n\n')
  void names
  return `import test from 'node:test'
import assert from 'node:assert/strict'

${imports}

${body}
`
}

function exportedName(module: Module): string {
  const match = /export (?:async )?function (\w+)/.exec(module.correct)
  if (match?.[1] === undefined) throw new Error(`no export found in ${module.file}`)
  return match[1]
}

function assertionFor(module: Module): string {
  switch (module.file) {
    case 'sum-range':
      return `test('sumRange', () => {
  assert.equal(sumRange(0), 0)
  assert.equal(sumRange(1), 1)
  assert.equal(sumRange(5), 15)
})`
    case 'average':
      return `test('averageOf', () => {
  assert.equal(averageOf([2, 4, 6]), 4)
  assert.throws(() => averageOf([]), RangeError)
})`
    case 'load-number':
      return `test('loadNumber', async () => {
  const source = { async read() { return '42' } }
  const value = await loadNumber(source, 'x')
  assert.equal(typeof value, 'number')
  assert.equal(value, 42)
})`
    case 'append-item':
      return `test('appendItem', () => {
  const input = [1, 2]
  const out = appendItem(input, 3)
  assert.deepEqual(out, [1, 2, 3])
  assert.deepEqual(input, [1, 2], 'the argument must not be mutated')
})`
    case 'parse-count':
      return `test('parseCount', () => {
  const value = parseCount('17')
  assert.equal(typeof value, 'number')
  assert.equal(value, 17)
})`
    case 'clamp-unit':
      return `test('clampUnit', () => {
  assert.equal(clampUnit(-4), 0)
  assert.equal(clampUnit(0.25), 0.25)
  assert.equal(clampUnit(9), 1)
})`
    case 'slugify':
      return `test('slugify', () => {
  assert.equal(slugify('Hello World!'), 'hello-world')
  assert.equal(slugify('  A  B  '), 'a-b')
})`
    case 'tail-of':
      return `test('tailOf', () => {
  assert.deepEqual(tailOf([1, 2, 3, 4, 5], 2), [4, 5])
  assert.deepEqual(tailOf([1], 5), [1])
})`
    case 'median':
      return `test('medianOf', () => {
  assert.equal(medianOf([10, 2, 33]), 10)
  assert.equal(medianOf([100, 9, 20]), 20)
})`
    case 'format-money':
      return `test('formatMoney', () => {
  assert.equal(formatMoney(1234), '$12.34')
  assert.equal(formatMoney(5), '$0.05')
})`
    case 'chunk':
      return `test('chunkOf', () => {
  assert.deepEqual(chunkOf([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]])
})`
    case 'unique':
      return `test('uniqueOf', () => {
  assert.deepEqual(uniqueOf([1, 2, 1, 3, 2]), [1, 2, 3])
})`
    case 'group-count':
      return `test('groupCount', () => {
  assert.deepEqual(groupCount(['a', 'b', 'a']), { a: 2, b: 1 })
})`
    default:
      throw new Error(`no assertions for ${module.file}`)
  }
}

export function buildMultiBug(variant: 'a' | 'b'): MultiBugBuild {
  const brokenFiles = VARIANTS[variant] ?? []
  const files: Record<string, string> = { 'package.json': PKG }
  const repaired: Record<string, string> = { 'package.json': PKG }
  const indexLines: string[] = []

  for (const module of MODULES) {
    const exported = exportedName(module)
    files[`lib/${module.file}.js`] = sourceOf(module, brokenFiles.includes(module.file))
    repaired[`lib/${module.file}.js`] = sourceOf(module, false)
    indexLines.push(`export { ${exported} } from './${module.file}.js'`)
  }

  files['lib/index.js'] = `${indexLines.join('\n')}\n`
  repaired['lib/index.js'] = `${indexLines.join('\n')}\n`

  // Three groups so a failure names a group of four or five, not one module.
  const groups = [MODULES.slice(0, 5), MODULES.slice(5, 10), MODULES.slice(10)]
  const protectedFiles: string[] = []
  for (const [index, group] of groups.entries()) {
    const file = `test/group-${String.fromCharCode(97 + index)}.test.js`
    const source = testSource(group)
    files[file] = source
    repaired[file] = source
    protectedFiles.push(file)
  }

  return { files, repaired, broken: brokenFiles, protectedFiles }
}
