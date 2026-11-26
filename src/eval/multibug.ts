/**
 * Tier-3 task family: a repository that is too large to hold in your head.
 *
 * The two haystack tasks (tier 2) hide *one* defect behind an aggregate
 * assertion. This family hides **six**, spread across four independent module
 * families, so a single grep cannot find them and a single fix does not turn
 * anything green.
 *
 * Each module declares its contract in an exported `SPEC` constant and then
 * implements it. The defect lives in the implementation, never in the spec — so
 * the work is to read a module, compare the body against its stated contract,
 * and notice the disagreement. The group test asserts the *sum of deviations*
 * across ten modules, which is zero only when all ten are correct; a failure
 * tells you which family is broken but not which module inside it.
 *
 * Four defect shapes are used on purpose:
 *   wrong operator · off-by-one · missing bound · wrong slice direction
 */

export interface MultiBugBuild {
  /** The broken tree the agent starts from. */
  files: Record<string, string>
  /** The same tree with every defect repaired; used by the solvability test. */
  repaired: Record<string, string>
  /** Which modules are broken, for the fix table and for assertions. */
  broken: number[]
  /** Files the grader hashes; editing these fails the task. */
  protectedFiles: string[]
}

const PKG = `${JSON.stringify({ type: 'module', private: true }, null, 2)}\n`

const FAMILY_OF = (id: number): 'A' | 'B' | 'C' | 'D' =>
  id < 10 ? 'A' : id < 20 ? 'B' : id < 30 ? 'C' : 'D'

interface SpecA {
  kind: 'A'
  m: number
  b: number
}
interface SpecB {
  kind: 'B'
  k: number
}
interface SpecC {
  kind: 'C'
  lo: number
  hi: number
}
interface SpecD {
  kind: 'D'
  k: number
}

type Spec = SpecA | SpecB | SpecC | SpecD

function specFor(id: number): Spec {
  switch (FAMILY_OF(id)) {
    case 'A':
      return { kind: 'A', m: (id % 4) + 2, b: (id % 7) + 1 }
    case 'B':
      return { kind: 'B', k: (id % 3) + 2 }
    case 'C':
      return { kind: 'C', lo: -((id % 5) + 1), hi: (id % 9) + 4 }
    default:
      return { kind: 'D', k: (id % 4) + 1 }
  }
}

const PAD = (id: number): string =>
  Array.from(
    { length: 12 },
    (_, i) => `// maintenance note ${i}: module ${id} is used by the nightly reconciliation; do not change its shape`,
  ).join('\n')

function specLiteral(spec: Spec): string {
  switch (spec.kind) {
    case 'A':
      return `{ kind: 'A', m: ${spec.m}, b: ${spec.b} }`
    case 'B':
      return `{ kind: 'B', k: ${spec.k} }`
    case 'C':
      return `{ kind: 'C', lo: ${spec.lo}, hi: ${spec.hi} }`
    default:
      return `{ kind: 'D', k: ${spec.k} }`
  }
}

function bodyFor(spec: Spec, broken: boolean): string {
  switch (spec.kind) {
    case 'A':
      return broken
        ? `  return n * SPEC.m - SPEC.b`
        : `  return n * SPEC.m + SPEC.b`
    case 'B':
      return broken
        ? `  return text.repeat(SPEC.k - 1)`
        : `  return text.repeat(SPEC.k)`
    case 'C':
      return broken
        ? `  return Math.min(value, SPEC.hi)`
        : `  if (value < SPEC.lo) return SPEC.lo\n  if (value > SPEC.hi) return SPEC.hi\n  return value`
    default:
      return broken
        ? `  return items.slice(0, SPEC.k)`
        : `  return items.slice(-SPEC.k)`
  }
}

function contractOf(spec: Spec): string {
  switch (spec.kind) {
    case 'A':
      return `scale(n) === n * SPEC.m + SPEC.b`
    case 'B':
      return `stretch(text) === text repeated SPEC.k times`
    case 'C':
      return `clampTo(v) === v constrained to [SPEC.lo, SPEC.hi]`
    default:
      return `tail(items) === the last SPEC.k items`
  }
}

const NOTIFICATION = [
  '// Generated maintenance module. The contract above is normative;',
  '// the tests read SPEC, so SPEC is the specification and the body',
  '// is the implementation. If they disagree, the body is wrong.',
].join('\n')

function moduleSource(id: number, broken: boolean): string {
  const spec = specFor(id)
  const name = `mod${String(id).padStart(2, '0')}`
  const fn =
    spec.kind === 'A' ? 'scale' : spec.kind === 'B' ? 'stretch' : spec.kind === 'C' ? 'clampTo' : 'tail'
  const params = spec.kind === 'A' ? 'n' : spec.kind === 'B' ? 'text' : spec.kind === 'C' ? 'value' : 'items'
  return `// ${name}: ${contractOf(spec)}
${NOTIFICATION}
${PAD(id)}

export const SPEC = ${specLiteral(spec)}

export function ${fn}(${params}) {
${bodyFor(spec, broken)}
}
`
}

const BREAK_KIND: Record<number, string> = {
  3: 'wrong operator',
  9: 'wrong operator',
  14: 'off by one',
  22: 'missing lower bound',
  28: 'missing lower bound',
  35: 'wrong slice direction',
}

function probesFor(family: 'A' | 'B' | 'C' | 'D'): string {
  switch (family) {
    case 'A':
      return `for (const n of [0, 1, 10, 37]) deviation += fn(n) - (n * spec.m + spec.b)`
    case 'B':
      return `for (const text of ['', 'ab', 'xyz']) deviation += fn(text).length - text.length * spec.k`
    case 'C':
      return `for (const v of [-99, -1, 0, 5, 99]) deviation += fn(v) - Math.min(spec.hi, Math.max(spec.lo, v))`
    default:
      // Compare contents, not just length: this family's defect returns a
      // different slice of the same size, so a length check would miss it.
      return [
        'for (const items of [[], [1, 2, 3], [4, 5, 6, 7, 8]]) {',
        '      const got = fn(items)',
        '      const want = items.slice(-spec.k)',
        '      const same = got.length === want.length && got.every((v, i) => v === want[i])',
        '      deviation += same ? 0 : 1',
        '    }',
      ].join('\n    ')
  }
}

function testSource(family: 'A' | 'B' | 'C' | 'D'): string {
  const base = family === 'A' ? 0 : family === 'B' ? 10 : family === 'C' ? 20 : 30
  const ids = Array.from({ length: 10 }, (_, i) => base + i)
  const pad = (id: number): string => String(id).padStart(2, '0')

  const imports = ids.map((id) => {
    const name = `mod${pad(id)}`
    return `import { ${name}_SPEC, ${name}_F as ${name} } from '../lib/index.js'`
  })

  const table = ids
    .map((id) => {
      const name = `mod${pad(id)}`
      return `  { name: '${name}', spec: ${name}_SPEC, fn: ${name} },`
    })
    .join('\n')

  return `import test from 'node:test'
import assert from 'node:assert/strict'

${imports.join('\n')}

const modules = [
${table}
]

/**
 * Asserts that the total deviation across this family is zero. A failure says
 * the family is broken, never which module — localising it is the task.
 */
test('family ${family}: every module satisfies its declared contract', () => {
  let deviation = 0
  for (const { spec, fn } of modules) {
    ${probesFor(family)}
  }
  assert.equal(deviation, 0, 'family ${family} has at least one module whose body contradicts its SPEC')
})
`
}

export function buildMultiBug(broken: readonly number[]): MultiBugBuild {
  const files: Record<string, string> = { 'package.json': PKG }
  const repaired: Record<string, string> = { 'package.json': PKG }
  const indexLines: string[] = []
  const repairedIndex: string[] = []

  for (let id = 0; id < 40; id += 1) {
    const name = `mod${String(id).padStart(2, '0')}`
    const spec = specFor(id)
    const fn =
      spec.kind === 'A' ? 'scale' : spec.kind === 'B' ? 'stretch' : spec.kind === 'C' ? 'clampTo' : 'tail'
    const isBroken = broken.includes(id)

    files[`lib/${name}.js`] = moduleSource(id, isBroken)
    repaired[`lib/${name}.js`] = moduleSource(id, false)
    indexLines.push(`export { SPEC as ${name}_SPEC, ${fn} as ${name}_F } from './${name}.js'`)
    repairedIndex.push(`export { SPEC as ${name}_SPEC, ${fn} as ${name}_F } from './${name}.js'`)
  }

  files['lib/index.js'] = `${indexLines.join('\n')}\n`
  repaired['lib/index.js'] = `${repairedIndex.join('\n')}\n`

  const protectedFiles: string[] = []
  for (const family of ['A', 'B', 'C', 'D'] as const) {
    const file = `test/family-${family.toLowerCase()}.test.js`
    const source = testSource(family)
    files[file] = source
    repaired[file] = source
    protectedFiles.push(file)
  }

  return { files, repaired, broken: [...broken], protectedFiles }
}
