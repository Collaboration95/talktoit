// Run the real Makefile against a disposable uv stand-in. Never start the importer.
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const makefile = fileURLToPath(new URL('../Makefile', import.meta.url))

test('make ingest preserves the export path as one argument and forwards explicit options', (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'tti ingest-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(
    join(cwd, 'uv'),
    `#!/usr/bin/env node
console.log(JSON.stringify([process.env.TTI_INGEST_WORKERS, ...process.argv.slice(2)]))
`,
    { mode: 0o700 },
  )
  const run = (...args) =>
    spawnSync('make', ['-f', makefile, 'ingest', ...args], {
      encoding: 'utf8',
      cwd,
      env: { PATH: cwd + ':' + process.env.PATH },
    })
  const prefix = ['run', '--directory', 'backend', 'python', '-m', 'app.ingest.run']
  const relative = `Health "Data"/Sam's Export.zip`
  const zip = run('EXPORT_PATH=' + relative, 'WORKERS=2', 'INCLUDE_ROUTES=1', 'LEGACY=1')
  assert.equal(zip.status, 0, zip.stderr)
  assert.deepEqual(JSON.parse(zip.stdout), [
    '2',
    ...prefix,
    join(cwd, relative),
    '--include-routes',
    '--legacy',
  ])
  const absolute = join(cwd, 'My Export', 'export.xml')
  const xml = run('EXPORT_PATH=' + absolute, 'INCLUDE_ROUTES=0', 'LEGACY=0')
  assert.equal(xml.status, 0, xml.stderr)
  assert.deepEqual(JSON.parse(xml.stdout), [null, ...prefix, absolute])
  const missing = run()
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /EXPORT_PATH/)
})
