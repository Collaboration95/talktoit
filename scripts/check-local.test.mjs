// Real Git selection in disposable checkouts, with tool arguments recorded verbatim.
import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./check-local.mjs', import.meta.url))
const pyrightWrapper = readFileSync(new URL('./pyright.sh', import.meta.url), 'utf8')
const stub = `#!/usr/bin/env node
const tool = require('node:path').basename(process.argv[1])
const call = JSON.stringify([tool, ...process.argv.slice(2)])
require('node:fs').appendFileSync(process.env.LOG, call + '\\n')
if (tool === process.env.FAIL) process.exit(17)
`

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'tti checks '))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  // Keep inherited Git variables, hooks and credentials out of the fixture.
  const env = {
    PATH: `${join(cwd, 'bin')}:${dirname(process.execPath)}:${process.env.PATH}`,
    HOME: cwd,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    LOG: join(cwd, 'calls.jsonl'),
  }
  const git = (...args) => execFileSync('git', args, { cwd, env })
  function write(file, content = 'edited', mode = 0o644) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true })
    writeFileSync(join(cwd, file), content, { mode })
  }
  git('init', '-q', '--template=')
  write('frontend/src/app.ts', 'original')
  write('frontend/tests/keep.test.tsx', 'original')
  write('frontend/tests/old.test.tsx', 'original')
  write('backend/app/main.py', 'original')
  write('scripts/demo.py', 'original')
  write('scripts/browser-acceptance/run.py', 'original')
  write('scripts/tool.mjs', 'export const tool = 1\n')
  write('scripts/browser-acceptance/run.mjs', 'export const run = 1\n')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')

  write('scripts/check-versions.sh', `echo '["versions"]' >> "$LOG"\n`)
  // The real launcher runs the stub Pyright below.
  write('scripts/pyright.sh', pyrightWrapper, 0o755)
  write('bin/make', stub, 0o755)
  for (const tool of ['oxlint', 'prettier', 'tsc'])
    write(`frontend/node_modules/.bin/${tool}`, stub, 0o755)
  for (const tool of ['ruff', 'pyright']) write(`backend/.venv/bin/${tool}`, stub, 0o755)

  function runCheck(fail = '') {
    rmSync(env.LOG, { force: true })
    const result = spawnSync(process.execPath, [script], {
      cwd,
      env: { ...env, FAIL: fail },
      encoding: 'utf8',
      timeout: 10000,
    })
    const raw = existsSync(env.LOG) ? readFileSync(env.LOG, 'utf8').trim() : ''
    const calls = raw ? raw.split('\n').map((line) => JSON.parse(line)) : []
    const argsFor = (name) => calls.filter(([tool]) => tool === name).map(([, ...args]) => args)
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      tools: calls.map(([tool]) => tool).sort(),
      argsFor,
    }
  }

  function check(fail = '') {
    const outcome = runCheck(fail)
    assert.equal(outcome.status, fail ? 17 : 0, outcome.stderr)
    assert.equal(outcome.argsFor('versions').length, 1)
    for (const args of outcome.argsFor('tsc')) {
      assert.ok(args.includes('-p') && !args.includes('-b'))
      assert.ok(args.includes('--tsBuildInfoFile'))
      assert.match(args[args.indexOf('--tsBuildInfoFile') + 1], /^\.\.\/tmp\/check-local\//)
    }
    for (const args of outcome.argsFor('prettier')) {
      assert.ok(args.includes('--check') && !args.includes('--cache'))
    }
    for (const args of outcome.argsFor('make')) assert.deepEqual(args, ['check-scripts'])
    for (const args of outcome.argsFor('pyright')) assert.deepEqual(args, [])
    return outcome
  }
  return { write, git, check, runCheck, cwd }
}

test('a clean tree only checks versions', (t) => {
  const { check } = fixture(t)
  assert.deepEqual(check().tools, ['versions'])
})

test('untracked tests keep literal names and select the test-inclusive project', (t) => {
  const { write, check } = fixture(t)
  const path = "tests/nested dir/[a] 'b' $HOME;\ncase.test.tsx"
  write(`frontend/${path}`)
  const { tools, argsFor } = check()
  assert.deepEqual(tools, ['oxlint', 'prettier', 'tsc', 'versions'])
  assert.deepEqual(argsFor('oxlint'), [
    ['src', 'tests', 'vite.config.ts', 'tailwind.config.ts', 'postcss.config.js'],
  ])
  assert.ok(argsFor('tsc')[0].includes('tsconfig.check.json'))
  const [format] = argsFor('prettier')
  assert.deepEqual(format.slice(format.indexOf('--') + 1), [path])
})

test('staged moves, deletions and unstaged paired edits check both projects', (t) => {
  const { write, git, check } = fixture(t)
  git('rm', '-q', 'frontend/tests/old.test.tsx')
  git('mv', 'frontend/tests/keep.test.tsx', 'frontend/tests/moved test.test.tsx')
  write('frontend/src/app.ts')
  write('backend/app/main.py')
  git('add', 'backend/app/main.py')
  const { tools, argsFor } = check()
  assert.ok(tools.includes('pyright') && tools.includes('oxlint'))
  const [format] = argsFor('prettier')
  assert.deepEqual(format.slice(format.indexOf('--') + 1).sort(), [
    'src/app.ts',
    'tests/moved test.test.tsx',
  ])
  const types = argsFor('tsc')
  assert.ok(types.some((args) => args.includes('tsconfig.json')))
  assert.ok(types.some((args) => args.includes('tsconfig.check.json')))
})

for (const config of ['.prettierrc', 'vite.config.ts', 'tailwind.config.ts', 'postcss.config.js']) {
  test('a change to ' + config + ' checks every frontend source and test file', (t) => {
    const { write, check } = fixture(t)
    write('frontend/' + config, '{}')
    const { argsFor } = check()
    assert.ok(argsFor('prettier')[0].includes('{src,tests}/**/*.{ts,tsx,css}'))
    assert.ok(argsFor('prettier')[0].includes('*.config.{ts,js}'))
    assert.equal(argsFor('tsc').length, 2)
  })
}

test('backend test edits only need fresh Ruff lint and formatting', (t) => {
  const { write, check } = fixture(t)
  write('backend/tests/test_main.py')
  const { tools, argsFor } = check()
  assert.deepEqual(tools, ['ruff', 'ruff', 'versions'])
  const ruff = argsFor('ruff')
  assert.ok(ruff.every((args) => args.includes('--no-cache')))
  assert.ok(ruff.some((args) => args.includes('check')))
  assert.ok(ruff.some((args) => args.includes('format') && args.includes('--check')))
})

test('the checker propagates a tool failure', (t) => {
  const { write, check } = fixture(t)
  write('backend/app/main.py')
  check('pyright')
})

const scriptsOnly = ['make', 'versions']
const backendAndScripts = ['make', 'pyright', 'ruff', 'ruff', 'versions']

for (const file of [
  "scripts/browser-acceptance/nested dir/[a] 'b' $HOME;\ncafé.py",
  'scripts/types.pyi',
  'scripts/browser-acceptance/analysis.ipynb',
  'scripts/ruff.toml',
  'scripts/browser-acceptance/.ruff.toml',
  'scripts/pyproject.toml',
  'scripts/pyrightconfig.json',
]) {
  test(`adding ${JSON.stringify(file)} selects only scripts and versions`, (t) => {
    const { write, check } = fixture(t)
    write(file)
    assert.deepEqual(check().tools, scriptsOnly)
  })
}

for (const config of ['backend/pyproject.toml', 'backend/pyrightconfig.json', 'backend/uv.lock']) {
  test(`shared ${config} selects both backend and scripts`, (t) => {
    const { write, check } = fixture(t)
    write(config)
    assert.deepEqual(check().tools, backendAndScripts)
  })
}

test('mixed staged, unstaged and untracked script changes select once', (t) => {
  const { write, git, check } = fixture(t)
  write('scripts/demo.py')
  git('add', 'scripts/demo.py')
  write('scripts/demo.py', 'again')
  write('scripts/browser-acceptance/extra.py')
  assert.deepEqual(check().tools, scriptsOnly)
})

test('staged deletion still selects the scripts gate', (t) => {
  const { git, check } = fixture(t)
  git('rm', '-q', 'scripts/demo.py')
  assert.deepEqual(check().tools, scriptsOnly)
})

test('unstaged deletion still selects the scripts gate', (t) => {
  const { cwd, check } = fixture(t)
  rmSync(join(cwd, 'scripts/browser-acceptance/run.py'))
  assert.deepEqual(check().tools, scriptsOnly)
})

for (const [from, to, ...expected] of [
  ['scripts/demo.py', 'docs/demo.py', ...scriptsOnly],
  ['scripts/browser-acceptance/run.py', 'scripts/browser-acceptance/run.txt', ...scriptsOnly],
  ['scripts/demo.py', 'backend/app/moved.py', ...backendAndScripts],
  ['backend/app/main.py', 'scripts/browser-acceptance/moved.py', ...backendAndScripts],
  [
    'scripts/demo.py',
    'frontend/tests/moved.test.tsx',
    'make',
    'oxlint',
    'prettier',
    'tsc',
    'versions',
  ],
]) {
  test(`renaming ${from} to ${to} selects affected checks`, (t) => {
    const { cwd, git, check } = fixture(t)
    mkdirSync(dirname(join(cwd, to)), { recursive: true })
    git('mv', from, to)
    assert.deepEqual(check().tools, expected)
  })
}

test('script check failures propagate exit status 17', (t) => {
  const { write, check } = fixture(t)
  write('scripts/demo.py')
  assert.deepEqual(check('make').tools, scriptsOnly)
})

const jsScope = 'JavaScript scripts (syntax only)'
const nonExecutingMjs = [
  "import { chromium } from 'missing-playwright-package'",
  'export const browser = chromium',
  "throw new Error('must not execute')",
  '',
].join('\n')
const brokenMjs = 'export const broken = (\n'

for (const file of [
  'scripts/tool.mjs',
  'scripts/browser-acceptance/run.mjs',
  "scripts/browser-acceptance/nested dir/[a] 'b' $HOME;\ncafé.mjs",
]) {
  test(`valid ${JSON.stringify(file)} passes syntax-only check without make`, (t) => {
    const { write, check } = fixture(t)
    write(file, nonExecutingMjs)
    const { tools, stdout } = check()
    assert.deepEqual(tools, ['versions'])
    assert.ok(stdout.includes(jsScope), stdout)
  })

  test(`invalid ${JSON.stringify(file)} fails syntax check without running make`, (t) => {
    const { write, runCheck } = fixture(t)
    write(file, brokenMjs)
    const { status, tools, stdout, stderr } = runCheck()
    assert.notEqual(status, 0)
    assert.match(stderr, /SyntaxError/)
    assert.deepEqual(tools, ['versions'])
    assert.ok(stdout.includes(jsScope), stdout)
  })
}

test('staged, unstaged and untracked script JS files are all syntax-checked', (t) => {
  const { write, git, check, runCheck } = fixture(t)

  // (i) Tracked broken .mjs staged and not subsequently edited fails.
  write('scripts/tool.mjs', brokenMjs)
  git('add', 'scripts/tool.mjs')
  const stagedBroken = runCheck()
  assert.notEqual(stagedBroken.status, 0)
  assert.match(stagedBroken.stderr, /SyntaxError/)
  assert.deepEqual(stagedBroken.tools, ['versions'])
  assert.ok(stagedBroken.stdout.includes(jsScope), stagedBroken.stdout)

  // (ii) Fixing the working file passes even while the staged index copy stays invalid.
  write('scripts/tool.mjs', nonExecutingMjs)
  const fixedOnDisk = check()
  assert.deepEqual(fixedOnDisk.tools, ['versions'])
  assert.ok(fixedOnDisk.stdout.includes(jsScope), fixedOnDisk.stdout)

  // (iii) Staged valid change then broken in the working file fails.
  write('scripts/browser-acceptance/run.mjs', nonExecutingMjs)
  git('add', 'scripts/browser-acceptance/run.mjs')
  write('scripts/browser-acceptance/run.mjs', brokenMjs)
  const unstagedBroken = runCheck()
  assert.notEqual(unstagedBroken.status, 0)
  assert.match(unstagedBroken.stderr, /SyntaxError/)
  assert.deepEqual(unstagedBroken.tools, ['versions'])
  assert.ok(unstagedBroken.stdout.includes(jsScope), unstagedBroken.stdout)

  // Untracked files are also checked alongside staged and unstaged changes.
  write('scripts/browser-acceptance/run.mjs', nonExecutingMjs)
  write('scripts/a-valid.mjs', nonExecutingMjs)
  write('scripts/z-broken.mjs', brokenMjs)
  const untrackedBroken = runCheck()
  assert.notEqual(untrackedBroken.status, 0)
  assert.match(untrackedBroken.stderr, /SyntaxError/)
  assert.deepEqual(untrackedBroken.tools, ['versions'])
  assert.ok(untrackedBroken.stdout.includes(jsScope), untrackedBroken.stdout)
})

test('mixed Python and script JS changes run both checks and propagate JS syntax failure', (t) => {
  const { write, check, runCheck } = fixture(t)
  write('scripts/demo.py')
  write('scripts/tool.mjs', nonExecutingMjs)
  const valid = check()
  assert.deepEqual(valid.tools, scriptsOnly)
  assert.ok(valid.stdout.includes('Python scripts'), valid.stdout)
  assert.ok(valid.stdout.includes(jsScope), valid.stdout)

  write('scripts/tool.mjs', brokenMjs)
  const invalid = runCheck()
  assert.notEqual(invalid.status, 0)
  assert.match(invalid.stderr, /SyntaxError/)
  assert.deepEqual(invalid.tools, scriptsOnly)
})

test('staged and unstaged script JS deletions skip syntax checks and make', (t) => {
  const { write, git, cwd, check } = fixture(t)
  git('rm', '-q', 'scripts/tool.mjs')
  rmSync(join(cwd, 'scripts/browser-acceptance/run.mjs'))
  const deleted = check()
  assert.deepEqual(deleted.tools, ['versions'])
  assert.ok(!deleted.stdout.includes(jsScope), deleted.stdout)

  // Staged invalid content that is deleted on disk must not be syntax-checked.
  write('scripts/temp.mjs', brokenMjs)
  git('add', 'scripts/temp.mjs')
  rmSync(join(cwd, 'scripts/temp.mjs'))
  const stagedThenDeleted = check()
  assert.deepEqual(stagedThenDeleted.tools, ['versions'])
  assert.ok(!stagedThenDeleted.stdout.includes(jsScope), stagedThenDeleted.stdout)
})

test('script JS renames skip removed paths and check current script JS targets', (t) => {
  const { write, git, check, runCheck } = fixture(t)
  git('mv', 'scripts/tool.mjs', 'scripts/renamed.mjs')
  const valid = check()
  assert.deepEqual(valid.tools, ['versions'])
  assert.ok(valid.stdout.includes(jsScope), valid.stdout)

  write('scripts/renamed.mjs', brokenMjs)
  const invalid = runCheck()
  assert.notEqual(invalid.status, 0)
  assert.match(invalid.stderr, /SyntaxError/)
  assert.deepEqual(invalid.tools, ['versions'])
})

for (const [from, to, expectedTools, expectJs] of [
  ['scripts/tool.mjs', 'docs/tool.mjs', ['versions'], false],
  ['scripts/browser-acceptance/run.mjs', 'scripts/browser-acceptance/run.txt', ['versions'], false],
  ['scripts/demo.py', 'scripts/demo.mjs', scriptsOnly, true],
  ['scripts/tool.mjs', 'scripts/moved.py', scriptsOnly, false],
]) {
  test(`renaming ${from} to ${to} updates script JS and Python selection`, (t) => {
    const { cwd, git, check } = fixture(t)
    mkdirSync(dirname(join(cwd, to)), { recursive: true })
    git('mv', from, to)
    const { tools, stdout } = check()
    assert.deepEqual(tools, expectedTools)
    assert.equal(stdout.includes(jsScope), expectJs, stdout)
  })
}

test('script JS checks skip symlinks and directories', (t) => {
  const { write, cwd, check } = fixture(t)
  write('docs/broken.mjs', brokenMjs)
  symlinkSync('../docs/broken.mjs', join(cwd, 'scripts/link.mjs'))
  symlinkSync('missing.mjs', join(cwd, 'scripts/dangling.mjs'))
  rmSync(join(cwd, 'scripts/tool.mjs'))
  symlinkSync('../docs/broken.mjs', join(cwd, 'scripts/tool.mjs'))
  rmSync(join(cwd, 'scripts/browser-acceptance/run.mjs'))
  mkdirSync(join(cwd, 'scripts/browser-acceptance/run.mjs'))
  const { tools, stdout } = check()
  assert.deepEqual(tools, ['versions'])
  assert.ok(!stdout.includes(jsScope), stdout)
})

test('Git omits unrelated files and generated script directories from its output', (t) => {
  const { write, git, cwd, check } = fixture(t)
  for (const [file, content] of [
    ['docs/guide.md', 'edited'],
    ['unrelated/note.py', 'edited'],
    ['unrelated/tool.mjs', brokenMjs],
    ['scripts/browser-acceptance/artifacts/shot.py', 'edited'],
    ['scripts/browser-acceptance/artifacts/shot.mjs', brokenMjs],
    ['scripts/browser-acceptance/node_modules/pkg/index.py', 'edited'],
    ['scripts/browser-acceptance/node_modules/pkg/index.mjs', brokenMjs],
    ['scripts/browser-acceptance/__pycache__/mod.py', 'edited'],
    ['scripts/browser-acceptance/__pycache__/mod.mjs', brokenMjs],
    ['scripts/helper.sh', 'edited'],
    ['scripts/demo.py.bak', 'edited'],
    ['scripts/tool.mjs.bak', brokenMjs],
    ['scripts/fake.py/readme.md', 'edited'],
    ['scripts/fake.mjs/readme.md', 'edited'],
  ]) {
    write(file, content)
  }
  git('add', 'docs/guide.md', 'scripts/helper.sh', 'scripts/browser-acceptance/artifacts/shot.mjs')
  // Drop our stub directory from PATH and record exactly what real Git returned.
  write(
    'bin/git',
    '#!/usr/bin/env bash\nset -o pipefail\nPATH="${PATH#*:}" git "$@" | tee -a git.out\n',
    0o755,
  )
  assert.deepEqual(check().tools, ['versions'])
  assert.equal(readFileSync(join(cwd, 'git.out'), 'utf8'), '')
})
