// Exercise Makefile toolchain guards and scripts/doctor.sh with disposable static shims.
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const INSTALL_CALLS = ['UV:sync --directory backend --dev --locked', 'NPM:--prefix frontend ci']
const DEMO_CALLS = [
  'NPM:--prefix frontend run build',
  'UV:run --no-sync --directory backend python ../scripts/demo.py',
]
const DEMO_HISTORY_CALLS = [
  'NPM:--prefix frontend run build',
  'UV:run --no-sync --directory backend python ../scripts/demo.py --history',
]
const SYSTEM_TOOLS = ['bash', 'dirname', 'make']
const SYSTEM_DIRS = ['/bin', '/usr/bin']
const SHIMS = {
  node: '#!/bin/sh\nif [ "$1" = "--version" ] || [ "$1" = "-v" ]; then printf "%s\\n" "$FAKE_NODE"; exit "${FAKE_NODE_EXIT:-0}"; fi\n[ -z "${FAKE_NODE_PRE:-}" ] || printf "%s" "$FAKE_NODE_PRE"\n"$REAL_NODE" "$@"\nrc=$?\n[ -z "${FAKE_NODE_POST:-}" ] || printf "%s" "$FAKE_NODE_POST"\nexit "$rc"\n',
  npm: '#!/bin/sh\nif [ "$1" = "version" ] && [ "$2" = "--json" ]; then [ -z "${PROBE_LOG:-}" ] || printf "NPM\\n" >> "$PROBE_LOG"; printf "%s\\n" "$FAKE_NPM_JSON"; exit "${FAKE_NPM_EXIT:-0}"; fi\nprintf "NPM:%s\\n" "$*" >> "$CALLS_LOG"\n',
  uv: '#!/bin/sh\nif [ "$1" = "--version" ]; then printf "%s\\n" "$FAKE_UV"; exit "${FAKE_UV_EXIT:-0}"; fi\nprintf "UV:%s\\n" "$*" >> "$CALLS_LOG"\n',
  python: '#!/bin/sh\nprintf "%s\\n" "$FAKE_PY"\nexit "${FAKE_PY_EXIT:-0}"\n',
}
const INSTALL_SETS = {
  runtime: [['uvicorn'], ['tsc', 'vite']],
  full: [
    ['ruff', 'pyright', 'pytest', 'uvicorn'],
    ['tsc', 'vitest', 'oxlint', 'prettier', 'vite'],
  ],
}
const writeExec = (file, body) => fs.writeFileSync(file, body, { mode: 0o700 })

function systemToolPath(name) {
  for (const dir of SYSTEM_DIRS) {
    const candidate = join(dir, name)
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {
      // Try next standard system directory.
    }
  }
  throw new Error(`Missing required system tool ${name} in ${SYSTEM_DIRS.join(':')}`)
}

function fixture(t, opts = {}) {
  const {
    install = 'none',
    split = false,
    spaces = false,
    shadow26 = false,
    linuxSystem = false,
  } = opts
  const root = fs.mkdtempSync(join(tmpdir(), spaces ? 'tti toolpath ' : 'tti-toolpath-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const mk = (p) => (fs.mkdirSync(p, { recursive: true }), p)
  const workdir = mk(join(root, spaces ? 'repo dir' : 'repo'))
  const [home, tmp, callsLog] = [
    mk(join(root, 'home')),
    mk(join(root, 'tmp')),
    join(root, 'calls.log'),
  ]
  mk(join(workdir, 'scripts'))
  fs.symlinkSync(join(repoRoot, 'Makefile'), join(workdir, 'Makefile'))
  fs.symlinkSync(join(repoRoot, 'scripts/doctor.sh'), join(workdir, 'scripts/doctor.sh'))
  fs.writeFileSync(
    join(workdir, 'scripts/check-local.mjs'),
    "import { appendFileSync } from 'node:fs'\nappendFileSync(process.env.CALLS_LOG, 'CHECK_LOCAL\\n')\nconsole.log('check-local-stub-ok')\n",
  )

  const sysBin = mk(join(root, spaces ? 'sys bin' : 'sys-bin'))
  for (const name of SYSTEM_TOOLS) fs.symlinkSync(systemToolPath(name), join(sysBin, name))
  const mainDir = linuxSystem ? sysBin : mk(join(root, spaces ? 'tool bin' : 'tool-bin'))
  const binDirs = linuxSystem ? [mk(join(root, 'user-bin'))] : split ? [] : [mainDir]
  for (const name of ['node', 'npm', 'uv']) {
    if (opts[name] === false) continue
    const dir = split ? mk(join(root, spaces ? `${name} bin` : `${name}-bin`)) : mainDir
    if (split) binDirs.push(dir)
    if (name === 'node' && split) {
      writeExec(join(root, 'node-target'), SHIMS.node)
      fs.symlinkSync(join(root, 'node-target'), join(dir, 'node'))
    } else writeExec(join(dir, name), SHIMS[name])
  }
  if (shadow26) {
    const shadow = mk(join(root, 'shadow26'))
    writeExec(join(shadow, 'node'), '#!/bin/sh\nprintf "v26.3.1\\n"\n')
    writeExec(join(shadow, 'npm'), '#!/bin/sh\nprintf \'{"npm":"11.16.0","node":"26.3.1"}\\n\'\n')
    binDirs.push(shadow)
  }
  if (INSTALL_SETS[install]) {
    const [bkTools, feTools] = INSTALL_SETS[install]
    const pyBin = mk(join(workdir, 'backend/.venv/bin'))
    const feBin = mk(join(workdir, 'frontend/node_modules/.bin'))
    writeExec(join(pyBin, 'python'), SHIMS.python)
    for (const tool of bkTools) writeExec(join(pyBin, tool), '#!/bin/sh\nexit 0\n')
    for (const tool of feTools) writeExec(join(feBin, tool), '#!/bin/sh\nexit 0\n')
  }

  const baseEnv = {
    PATH: [...binDirs, sysBin].join(':'),
    HOME: home,
    TMPDIR: tmp,
    LC_ALL: 'C',
    REAL_NODE: process.execPath,
    CALLS_LOG: callsLog,
    FAKE_NODE: 'v20.20.2',
    FAKE_NPM_JSON: '{"npm":"10.8.2","node":"20.20.2"}',
    FAKE_UV: 'uv 0.8.17 (10960bc13 2025-09-10)',
    FAKE_PY: '3.12.10',
  }
  const runMake = (args, extra = {}) => {
    const res = spawnSync(join(sysBin, 'make'), Array.isArray(args) ? args : [args], {
      cwd: workdir,
      env: { ...baseEnv, ...extra },
      encoding: 'utf8',
      timeout: 8000,
    })
    assert.equal(res.error, undefined, res.error?.message)
    return res
  }
  const which = (cmd) =>
    spawnSync(join(sysBin, 'bash'), ['-c', 'command -v "$1"', '--', cmd], {
      cwd: workdir,
      env: baseEnv,
      encoding: 'utf8',
      timeout: 8000,
    })
  const calls = () =>
    fs.existsSync(callsLog)
      ? fs.readFileSync(callsLog, 'utf8').trim().split('\n').filter(Boolean)
      : []
  return {
    root,
    workdir,
    home,
    sysBin,
    baseEnv,
    runMake,
    which,
    calls,
    homeEntries: () => fs.readdirSync(home),
  }
}

test('Node minor floor and fail-fast preflight skip redundant npm probes', (t) => {
  const fx = fixture(t, { install: 'full' })
  for (const [ver, ok] of [
    ['v20.18.9', false],
    ['v20.09.0', false],
    ['v26.3.1', false],
    ['v20.19.0', true],
  ]) {
    const probeLog = join(fx.root, `probe-${ver}.log`)
    const env = {
      FAKE_NODE: ver,
      FAKE_NPM_JSON: JSON.stringify({ npm: '10.8.2', node: ver.slice(1) }),
      PROBE_LOG: probeLog,
    }
    const [doc, inst] = [fx.runMake('doctor', env), fx.runMake('install', env)]
    if (ok) {
      assert.equal(doc.status, 0, doc.stderr)
      assert.equal(inst.status, 0, inst.stderr)
      assert.deepEqual(fx.calls(), INSTALL_CALLS)
    } else {
      assert.notEqual(doc.status, 0)
      assert.notEqual(inst.status, 0)
      assert.doesNotMatch(doc.stderr, /value too great for base/i)
      assert.equal(fs.existsSync(probeLog), false, `${ver} should not probe npm`)
      assert.equal(doc.stderr.match(/\[FAIL\]/g)?.length, 1)
      assert.equal(inst.stderr.match(/\[FAIL\]/g)?.length, 1)
      assert.deepEqual(fx.calls(), [])
    }
    assert.deepEqual(fx.homeEntries(), [])
  }
})

test('retry snippet targets the failed Make command and executes cleanly', (t) => {
  const fx = fixture(t)
  const fail = fx.runMake('install', { FAKE_NODE: 'v26.3.1' })
  assert.notEqual(fail.status, 0)
  assert.match(fail.stderr, /Apple Silicon Homebrew example:/)
  assert.match(fail.stderr, /installed Node 20 bin directory|version manager/)
  assert.doesNotMatch(fail.stderr, /nvm install/i)
  const match = fail.stderr.match(/PATH="\/opt\/homebrew\/opt\/node@20\/bin:\$PATH" make install/)
  assert.ok(match, `expected complete retry command in:\n${fail.stderr}`)

  for (const target of ['check-local', 'demo']) {
    const res = fx.runMake(target, { FAKE_NODE: 'v26.3.1' })
    assert.notEqual(res.status, 0)
    assert.match(res.stderr, new RegExp(`make ${target}\\b`))
  }
  assert.deepEqual(fx.calls(), [])

  const goodBin = join(fx.root, 'good-node20')
  fs.mkdirSync(goodBin, { recursive: true })
  writeExec(
    join(goodBin, 'node'),
    '#!/bin/sh\n[ "$1" = "--version" ] && { echo v20.20.2; exit 0; }\nexec "$REAL_NODE" "$@"\n',
  )
  writeExec(join(goodBin, 'npm'), SHIMS.npm)
  const retry = spawnSync(
    '/bin/sh',
    ['-c', match[0].replace('/opt/homebrew/opt/node@20/bin', goodBin)],
    {
      cwd: fx.workdir,
      env: { ...fx.baseEnv, FAKE_NODE: 'v26.3.1' },
      encoding: 'utf8',
      timeout: 8000,
    },
  )
  assert.equal(retry.status, 0, retry.stderr)
  assert.deepEqual(fx.calls(), INSTALL_CALLS)
})

test('unsupported npm runtime fails and odd uv build metadata reports numeric release only', (t) => {
  const fx = fixture(t, { install: 'full' })
  const mismatch = { FAKE_NPM_JSON: '{"npm":"11.16.0","node":"26.3.1"}' }
  const doc = fx.runMake('doctor', mismatch)
  assert.notEqual(doc.status, 0)
  assert.match(doc.stderr, /npm 11\.16\.0 runs on Node v26\.3\.1/)
  assert.notEqual(fx.runMake('install', mismatch).status, 0)
  assert.notEqual(fx.runMake(['-j4', 'demo'], mismatch).status, 0)
  assert.deepEqual(fx.calls(), [])
  assert.notEqual(
    fx.runMake('doctor', { FAKE_NPM_JSON: '{"npm":"10.8.2","node":"20.18.9"}' }).status,
    0,
  )

  const oddUv = fx.runMake('doctor', {
    FAKE_UV: 'uv 0.9.1+local.42 (Homebrew 2026-01-02 custom build)',
  })
  assert.equal(oddUv.status, 0, oddUv.stderr)
  assert.match(oddUv.stdout, /\[OK\]\s+uv 0\.9\.1\n/)
  assert.doesNotMatch(oddUv.stdout, /Homebrew|local\.42/)
})

test('valid split dirs with spaces, symlinks, different patches and shadowed Node 26 pass', (t) => {
  const fx = fixture(t, {
    install: 'full',
    split: true,
    spaces: true,
    shadow26: true,
  })
  const env = {
    FAKE_NODE: 'v20.20.2',
    FAKE_NPM_JSON: '{"npm":"11.16.0","node":"20.19.0"}',
  }
  const doc = fx.runMake('doctor', env)
  assert.equal(doc.status, 0, doc.stderr)
  assert.match(doc.stdout, /\[OK\]\s+npm 11\.16\.0 \(Node v20\.19\.0\)/)
  assert.match(fx.runMake('check-local', env).stdout, /check-local-stub-ok/)
})

test('missing tools stay absent on isolated PATH and fail install before sync', (t) => {
  const assertIsolated = (fx, absent) => {
    assert.deepEqual(fs.readdirSync(fx.sysBin).sort(), [...SYSTEM_TOOLS].sort())
    for (const dir of fx.baseEnv.PATH.split(':')) {
      assert.ok(dir.startsWith(fx.root), `unexpected host PATH entry: ${dir}`)
    }
    for (const tool of ['node', 'npm', 'uv']) {
      const found = fx.which(tool)
      if (absent.includes(tool)) {
        assert.notEqual(found.status, 0, `${tool} should be absent, found: ${found.stdout}`)
      } else {
        assert.equal(found.status, 0, `${tool} should resolve in fixture`)
        assert.ok(
          found.stdout.trim().startsWith(fx.root),
          `${tool} escaped fixture: ${found.stdout}`,
        )
      }
    }
  }

  const noNode = fixture(t, { node: false })
  assertIsolated(noNode, ['node'])
  for (const target of ['install', 'check-local', 'demo', 'demo-history', 'doctor']) {
    const res = noNode.runMake(target)
    assert.notEqual(res.status, 0)
    assert.match(res.stderr, /Node is unavailable/)
    assert.doesNotMatch(res.stderr, /make: node: No such file or directory/)
    assert.match(res.stderr, /\$PATH/)
  }
  assert.deepEqual(noNode.calls(), [])

  const noNpm = fixture(t, { npm: false })
  assertIsolated(noNpm, ['npm'])
  const npmInst = noNpm.runMake('install')
  assert.notEqual(npmInst.status, 0)
  assert.match(npmInst.stderr, /npm is unavailable/)
  assert.deepEqual(noNpm.calls(), [])
  assert.equal(noNpm.runMake('check-local').status, 0)

  const noUv = fixture(t, { uv: false })
  assertIsolated(noUv, ['uv'])
  const uvInst = noUv.runMake('install')
  assert.notEqual(uvInst.status, 0)
  assert.match(uvInst.stderr, /uv is unavailable/)
  assert.deepEqual(noUv.calls(), [])

  const nodeOnly = fixture(t, { npm: false, uv: false })
  assertIsolated(nodeOnly, ['npm', 'uv'])
  assert.notEqual(nodeOnly.runMake('install').status, 0)
  assert.deepEqual(nodeOnly.calls(), [])
  assert.equal(nodeOnly.runMake('check-local').status, 0)
})

test('Linux-like system fallback with co-located tools works without Homebrew', (t) => {
  const fx = fixture(t, { install: 'full', linuxSystem: true })
  for (const dir of fx.baseEnv.PATH.split(':')) {
    assert.ok(dir.startsWith(fx.root), `unexpected host PATH entry: ${dir}`)
    assert.doesNotMatch(dir, /homebrew/i)
  }
  for (const tool of ['node', 'npm', 'uv', ...SYSTEM_TOOLS]) {
    assert.equal(fx.which(tool).stdout.trim(), join(fx.sysBin, tool))
  }
  const doc = fx.runMake('doctor')
  assert.equal(doc.status, 0, doc.stderr)
  assert.match(doc.stdout, /\[OK\]\s+npm 10\.8\.2 \(Node v20\.20\.2\)/)
  assert.equal(fx.runMake('install').status, 0)
  assert.equal(fx.runMake('check-local').status, 0)
  assert.deepEqual(fx.calls(), [...INSTALL_CALLS, 'CHECK_LOCAL'])
  assert.deepEqual(fx.homeEntries(), [])
})

test('clean checkout fails make -j4 demo before build; runtime-only setup runs build then --no-sync', (t) => {
  const clean = fixture(t)
  assert.match(clean.runMake('doctor').stderr, /make install/)
  const demoFail = clean.runMake(['-j4', 'demo'])
  assert.notEqual(demoFail.status, 0)
  assert.match(demoFail.stderr, /make install/)
  const demoHistoryFail = clean.runMake(['-j4', 'demo-history'])
  assert.notEqual(demoHistoryFail.status, 0)
  assert.match(demoHistoryFail.stderr, /make install/)
  assert.deepEqual(clean.calls(), [])

  const runtime = fixture(t, { install: 'runtime' })
  assert.equal(runtime.runMake(['-j4', 'demo']).status, 0)
  assert.deepEqual(runtime.calls(), DEMO_CALLS)
  const runtimeHistory = fixture(t, { install: 'runtime' })
  assert.equal(runtimeHistory.runMake(['-j4', 'demo-history']).status, 0)
  assert.deepEqual(runtimeHistory.calls(), DEMO_HISTORY_CALLS)
})

test('CDPATH trap, malformed outputs and canary secrets never leak or mutate HOME', (t) => {
  const secret = 'CANARY_SECRET_987654'
  const fx = fixture(t, { install: 'full' })
  const trap = join(fx.root, 'cdpath-trap')
  fs.mkdirSync(join(trap, 'scripts'), { recursive: true })
  for (const extra of [
    {
      CDPATH: trap,
      FAKE_NODE: `v20.20.2-${secret}`,
      FAKE_UV: `bad-uv ${secret}`,
      FAKE_PY: `3.12.10-${secret}`,
      NPM_CONFIG_USERCONFIG: `/nonexistent/${secret}`,
      NODE_COMPILE_CACHE: join(fx.home, 'no-cache'),
    },
    { FAKE_NPM_JSON: `{"npm":"10.8.2","node":"20.20.2","leak":"${secret}` },
    { FAKE_NPM_JSON: `{"npm":"10.8.2","node":"20.20.2-${secret}"}` },
    { FAKE_NODE_PRE: `${secret}\n` },
    { FAKE_NODE_PRE: `${secret} ` },
    { FAKE_NODE_PRE: `10.8.2 ${secret}\n` },
    { FAKE_NODE_POST: `${secret}\n` },
  ]) {
    const res = fx.runMake('doctor', extra)
    assert.notEqual(res.status, 0)
    assert.doesNotMatch(res.stdout + res.stderr, new RegExp(`${secret}|cdpath-trap|SyntaxError`))
    assert.deepEqual(fx.homeEntries(), [])
  }
})

test('make -n dry-run stays pure and backend-only targets need no Node or npm', (t) => {
  const empty = fixture(t, { node: false, npm: false, uv: false })
  for (const target of ['install', 'demo', 'demo-history', 'check-local', 'doctor']) {
    const dry = empty.runMake(['-n', target])
    assert.equal(dry.status, 0, dry.stderr)
    assert.match(dry.stdout, /scripts\/doctor\.sh/)
  }
  assert.deepEqual(empty.calls(), [])

  const bk = fixture(t, { node: false, npm: false })
  assert.equal(bk.runMake('test-backend').status, 0)
  assert.deepEqual(bk.calls(), ['UV:run --directory backend pytest'])
})
