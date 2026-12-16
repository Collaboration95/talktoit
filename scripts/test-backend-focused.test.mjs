// Exercise the real Makefile test-backend-focused target with a fake backend pytest only.
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const makefile = fileURLToPath(new URL('../Makefile', import.meta.url))

function fixture(t, { venv = true } = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'tti-focused-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, 'backend/tests/unit'), { recursive: true })
  writeFileSync(join(cwd, 'backend/tests/unit/test_a.py'), '')
  const log = join(cwd, 'pytest.log')
  if (venv) {
    mkdirSync(join(cwd, 'backend/.venv/bin'), { recursive: true })
    const body = `printf '%s\\n' "$PWD" "\${PYTEST_ADDOPTS-unset}" "$@" > '${log}'`
    writeFileSync(join(cwd, 'backend/.venv/bin/pytest'), `#!/bin/sh\n${body}\nexit 3\n`, {
      mode: 0o700,
    })
  }
  const make = (tests, extra = {}) => {
    const args = ['-s', '-f', makefile, 'test-backend-focused']
    const res = spawnSync('make', tests === undefined ? args : [...args, `TESTS=${tests}`], {
      cwd,
      env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: cwd, LC_ALL: 'C', ...extra },
      encoding: 'utf8',
      timeout: 8000,
    })
    assert.equal(res.error, undefined, res.error?.message)
    return res
  }
  const call = () => (existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n') : null)
  return { cwd, make, call }
}

test('make test-backend-focused runs files and node IDs in one worker without coverage', (t) => {
  const { cwd, make, call } = fixture(t)
  const tests = 'backend/tests/unit/test_a.py tests/unit/test_a.py::TestA::test_b[case-1]'
  const res = make(tests, { PYTEST_ADDOPTS: '--noconftest' })
  assert.notEqual(res.status, 0, 'the fake pytest exit status must fail the target')
  assert.deepEqual(call(), [
    join(cwd, 'backend'),
    'unset',
    ...['-n', '0', '--no-cov', '-q'],
    'tests/unit/test_a.py',
    'tests/unit/test_a.py::TestA::test_b[case-1]',
  ])
})

test('make test-backend-focused explains missing TESTS, test paths and venv first', (t) => {
  const { make, call } = fixture(t)
  for (const [tests, message] of [
    [undefined, /Set TESTS/],
    [' ', /Set TESTS/],
    ['tests/unit/test_missing.py', /test_missing\.py/],
    ['tests/unit', /tests\/unit/],
    ['-k smoke', /: -k/],
    ['tests/../tests/unit/test_a.py', /tests\/\.\.\//],
  ]) {
    const res = make(tests)
    assert.notEqual(res.status, 0, String(tests))
    assert.match(res.stderr, message)
  }
  assert.equal(call(), null)
  const res = fixture(t, { venv: false }).make('tests/unit/test_a.py')
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /make install/)
})
