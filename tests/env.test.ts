import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { loadDotEnv } from '../src/env.ts'

/**
 * `.env` exists so a 180-run sweep does not depend on the terminal it was
 * launched from. The property that matters is that it can never *win* over a
 * real environment variable — otherwise `HARNESS_MODEL=x whet eval` would
 * silently run against whatever the file last said.
 */

function withEnvFile(contents: string, run: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'whet-env-'))
  const path = join(dir, '.env')
  writeFileSync(path, contents, 'utf8')
  run(path)
}

function restore(names: readonly string[]): () => void {
  const saved = new Map(names.map((name) => [name, process.env[name]]))
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

test('parses keys, quotes and export prefixes', () => {
  const done = restore(['WHET_TEST_A', 'WHET_TEST_B', 'WHET_TEST_C'])
  try {
    delete process.env.WHET_TEST_A
    delete process.env.WHET_TEST_B
    delete process.env.WHET_TEST_C
    withEnvFile(
      '# comment\n\nWHET_TEST_A=plain\nexport WHET_TEST_B="quoted value"\nWHET_TEST_C=\'single\'\n',
      (path) => {
        const result = loadDotEnv(path)
        assert.deepEqual(result.applied.sort(), ['WHET_TEST_A', 'WHET_TEST_B', 'WHET_TEST_C'])
        assert.equal(process.env.WHET_TEST_A, 'plain')
        assert.equal(process.env.WHET_TEST_B, 'quoted value')
        assert.equal(process.env.WHET_TEST_C, 'single')
      },
    )
  } finally {
    done()
  }
})

test('a real environment variable always wins', () => {
  const done = restore(['WHET_TEST_A'])
  try {
    process.env.WHET_TEST_A = 'from-the-environment'
    withEnvFile('WHET_TEST_A=from-the-file\n', (path) => {
      const result = loadDotEnv(path)
      assert.equal(process.env.WHET_TEST_A, 'from-the-environment')
      assert.deepEqual(result.applied, [])
      assert.deepEqual(result.ignored, ['WHET_TEST_A'])
    })
  } finally {
    done()
  }
})

test('a missing .env is not an error', () => {
  const result = loadDotEnv(join(tmpdir(), 'definitely-not-here', '.env'))
  assert.deepEqual(result, { applied: [], ignored: [] })
})
