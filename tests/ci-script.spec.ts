/** Tests for scripts/dsh-ci against a fake gh that answers with fixture JSON. */
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'

const script = join(import.meta.dirname, '..', 'scripts', 'dsh-ci')
let directory: string | undefined
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = undefined
})
/** Write a fake gh that answers every call with `checks`, and return its path for DSH_GH. */
function fake(checks: unknown): string {
  directory = mkdtempSync(join(tmpdir(), 'dsh-ci-'))
  const json = join(directory, 'checks.json')
  writeFileSync(json, JSON.stringify(checks))
  const gh = join(directory, 'gh-fake')
  writeFileSync(gh, `#!/bin/sh\ncat "${json}"\n`, { mode: 0o755 })
  return gh
}
function run(gh: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile('python3', [script, ...args], { env: { ...process.env, DSH_GH: gh }, timeout: 15_000 },
      (error, stdout, stderr) => resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr }))
  })
}
const check = (name: string, bucket: string, state = bucket.toUpperCase(), link = '') =>
  ({ name, state, bucket, ...link ? { link } : {} })

it('reports a passing pull request once, with the summary, and exits 0', async () => {
  const result = await run(fake([check('build', 'pass', 'SUCCESS'), check('lint', 'pass', 'SUCCESS')]), '42', '--interval', '1', '--timeout', '5')
  expect(result.code).toBe(0)
  expect(result.stdout).toContain('build: pass')
  expect(result.stdout).toContain('lint: pass')
  expect(result.stdout).toContain('2 passed, 0 failed, 0 skipped')
  expect(result.stderr).toBe('')
})

it('prints the failing check with its link and the summary, and exits 1', async () => {
  const link = 'https://github.com/acme/widgets/runs/9'
  const result = await run(fake([check('build', 'pass', 'SUCCESS'), check('e2e', 'fail', 'FAILURE', link)]), '42', '--interval', '1', '--timeout', '5')
  expect(result.code).toBe(1)
  expect(result.stdout).toContain(`e2e: fail ${link}`)
  expect(result.stdout).toContain('1 passed, 1 failed, 0 skipped')
})

it('exits 2 with the pending checks when the timeout elapses', async () => {
  const result = await run(fake([check('build', 'pending', 'IN_PROGRESS'), check('lint', 'pass', 'SUCCESS')]), '42', '--timeout', '1', '--interval', '1')
  expect(result.code).toBe(2)
  expect(result.stdout).toContain('build: pending')
  expect(result.stdout).toContain('1 passed, 0 failed, 0 skipped, 1 pending')
  expect(result.stdout).toContain('timed out after 1s')
})
