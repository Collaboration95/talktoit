// Exercise the real supervisor and make in a directory with no application files.
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const runner = fileURLToPath(new URL('./dev.mjs', import.meta.url))

for (const trigger of ['dev-backend', 'dev-frontend', 'SIGINT', 'SIGTERM']) {
  test(`dev stops its servers on ${trigger}`, async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'tti-dev-'))
    t.after(() => rmSync(cwd, { recursive: true, force: true }))
    writeFileSync(join(cwd, 'Makefile'), 'dev-backend dev-frontend:\n\t@node stub.mjs $@\n')
    writeFileSync(
      join(cwd, 'stub.mjs'),
      `import { existsSync, writeFileSync } from 'node:fs'
       const name = process.argv[2]
       process.on('SIGTERM', () => {
         writeFileSync(name + '.stopped', '')
         process.exit(0)
       })
       writeFileSync(name + '.ready', '')
       setInterval(() => { if (existsSync(name + '.fail')) process.exit(1) }, 10)
       setTimeout(() => process.exit(3), 5000)`,
    )

    const child = spawn(process.execPath, [runner], { cwd, stdio: 'ignore', timeout: 4000 })
    const exit = once(child, 'exit')
    t.after(() => {
      if (child.exitCode === null) child.kill()
    })
    const servers = ['dev-backend', 'dev-frontend']
    async function waitForFiles(names, suffix) {
      for (let attempt = 0; attempt < 200; attempt++) {
        if (names.every((name) => existsSync(join(cwd, name + suffix)))) return
        await delay(10)
      }
      assert.fail(`Missing ${suffix} marker for ${names.join(', ')}`)
    }

    await waitForFiles(servers, '.ready')
    if (trigger.startsWith('SIG')) child.kill(trigger)
    else writeFileSync(join(cwd, trigger + '.fail'), '')
    const [code] = await exit
    if (trigger === 'SIGINT') assert.equal(code, 130)
    else if (trigger === 'SIGTERM') assert.equal(code, 143)
    else assert.ok(code > 0)
    await waitForFiles(
      servers.filter((name) => name !== trigger),
      '.stopped',
    )
  })
}
