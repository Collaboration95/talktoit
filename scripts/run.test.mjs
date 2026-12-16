// Exercise the real Makefile run, dev-backend and run-monitor targets with fake npm/uv only.
import { strict as assert } from 'node:assert'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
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
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const makefile = fileURLToPath(new URL('../Makefile', import.meta.url))
const monitorScript = fileURLToPath(new URL('./run_with_monitor.sh', import.meta.url))

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'tti-run-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const stub = (name, body) =>
    writeFileSync(join(cwd, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 })
  for (const [tool, tag] of [
    ['npm', 'NPM'],
    ['uv', 'UV'],
  ])
    stub(
      tool,
      `printf '${tag}:%s\\n' "$*"\n[ -z "\${FAKE_${tag}_ERR:-}" ] || printf '%s\\n' "$FAKE_${tag}_ERR" >&2\nexit "\${FAKE_${tag}_EXIT:-0}"`,
    )
  for (const tool of ['open', 'xdg-open', 'osascript', 'vm_stat', 'sysctl'])
    stub(tool, `printf 'unexpected:%s\\n' ${tool} >&2; exit 97`)
  const env = (extra = {}) => ({
    PATH: `${cwd}:${process.env.PATH || '/usr/bin:/bin'}`,
    HOME: cwd,
    TMPDIR: cwd,
    LC_ALL: 'C',
    ...extra,
  })
  const runMake = (target, extra = {}) => {
    const res = spawnSync('make', ['-s', '-f', makefile, target], {
      cwd,
      env: env(extra),
      encoding: 'utf8',
      timeout: 8000,
    })
    assert.equal(res.error, undefined, res.error?.message)
    return res
  }
  return { cwd, stub, env, runMake }
}

function assertUvicorn(line, { reload }) {
  assert.ok(line?.startsWith('UV:'), `expected fake uv call, got: ${line}`)
  const args = line.slice(3).split(' ')
  assert.deepEqual(args.slice(0, 5), ['run', '--directory', 'backend', 'uvicorn', 'app.main:app'])
  const flags = args.slice(5)
  assert.ok(flags.includes('--host') && flags[flags.indexOf('--host') + 1] === '127.0.0.1', line)
  assert.ok(flags.includes('--port') && flags[flags.indexOf('--port') + 1] === '8000', line)
  assert.ok(flags.includes('--no-access-log') && flags.includes('--reload') === reload, line)
}

test('make run builds once, prints explicit open URL and Ctrl+C hint, then runs uvicorn', (t) => {
  const res = fixture(t).runMake('run')
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stderr, '')
  const lines = res.stdout.trim().split('\n')
  assert.equal(lines.filter((l) => /^(NPM|UV):/.test(l)).length, 2)
  assert.equal(lines[0], 'NPM:--prefix frontend run build')
  const hint = lines.slice(1, -1).join('\n')
  assert.match(hint, /\bopen\b[^\n]*http:\/\/127\.0\.0\.1:8000\b/i)
  assert.match(hint, /ctrl[+-]c/i)
  assertUvicorn(lines.at(-1), { reload: false })
})

test('make dev-backend keeps --reload and disables access logging', (t) => {
  const res = fixture(t).runMake('dev-backend')
  assert.equal(res.status, 0, res.stderr)
  const lines = res.stdout.trim().split('\n')
  assert.equal(lines.length, 1)
  assertUvicorn(lines[0], { reload: true })
})

test('make run stops on build failure 19 without URL hint or server launch', (t) => {
  const res = fixture(t).runMake('run', { FAKE_NPM_EXIT: '19', FAKE_NPM_ERR: 'fake build failed' })
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /fake build failed/)
  assert.match(res.stderr, /\bError 19\b/)
  assert.equal(res.stdout.trim(), 'NPM:--prefix frontend run build')
})

test('make run propagates fake uv exit 42 and stderr through GNU make', (t) => {
  const res = fixture(t).runMake('run', { FAKE_UV_EXIT: '42', FAKE_UV_ERR: 'fake uvicorn failed' })
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /fake uvicorn failed/)
  assert.ok(res.status === 42 || /\bError 42\b/.test(res.stderr), res.stderr)
  assert.ok(res.stdout.includes('UV:run --directory backend uvicorn '))
})

test('make run exits cleanly on process-group Ctrl+C with no surviving fake server', async (t) => {
  const { cwd, stub, env } = fixture(t)
  writeFileSync(
    join(cwd, 'uv.mjs'),
    [
      "import { renameSync, writeFileSync } from 'node:fs'",
      "const mark = (f, v) => { writeFileSync(f + '.tmp', v); renameSync(f + '.tmp', f) }",
      "for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { mark('uv.stopped', s); process.exit(0) })",
      "mark('uv.ready', String(process.pid)); setTimeout(() => process.exit(99), 8000)",
    ].join('\n'),
  )
  stub('uv', `exec "${process.execPath}" uv.mjs`)
  const child = spawn('make', ['-s', '-f', makefile, 'run'], {
    cwd,
    env: env(),
    detached: true,
    stdio: 'ignore',
  })
  let exited = false
  const exit = once(child, 'exit').then((r) => ((exited = true), r))
  t.after(() => {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL')
    } catch {}
  })
  const [ready, stopped] = [join(cwd, 'uv.ready'), join(cwd, 'uv.stopped')]
  for (let i = 0; i < 200 && !existsSync(ready) && !exited; i++) await delay(15)
  assert.ok(existsSync(ready), 'fake server never became ready')
  const uvPid = Number(readFileSync(ready, 'utf8'))
  assert.ok(Number.isInteger(uvPid) && uvPid > 0)
  process.kill(-child.pid, 'SIGINT')
  const ac = new AbortController()
  const [code] = await Promise.race([
    exit,
    delay(5000, undefined, { signal: ac.signal }).then(() => assert.fail('timed out')),
  ]).finally(() => ac.abort())
  assert.notEqual(code, 99)
  const alive = () => {
    try {
      process.kill(uvPid, 0)
      return true
    } catch (e) {
      if (e.code === 'ESRCH') return false
      throw e
    }
  }
  for (let i = 0; i < 50 && (!existsSync(stopped) || alive()); i++) await delay(10)
  assert.ok(
    existsSync(stopped) && /^SIG(INT|TERM)$/.test(readFileSync(stopped, 'utf8')),
    'missing stop marker',
  )
  assert.equal(alive(), false, `fake server pid ${uvPid} survived`)
})

test('make run-monitor propagates fake uv exit 42 and stderr', (t) => {
  const { cwd, runMake } = fixture(t)
  mkdirSync(join(cwd, 'scripts'))
  symlinkSync(monitorScript, join(cwd, 'scripts/run_with_monitor.sh'))
  const res = runMake('run-monitor', { FAKE_UV_EXIT: '42', FAKE_UV_ERR: 'fake monitor failed' })
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /fake monitor failed/)
  assert.ok(res.status === 42 || /\bError 42\b/.test(res.stderr), res.stderr)
  assert.ok(
    res.stdout.includes('NPM:--prefix frontend run build') &&
      res.stdout.includes('UV:run --directory backend python -'),
  )
})
