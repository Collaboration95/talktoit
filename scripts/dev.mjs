// Run the two existing Make targets without fetching an extra process runner.
// Each server gets a process group so that stopping make also stops its descendants.
import { spawn } from 'node:child_process'

const children = []
let stopping = false

function stop(code) {
  if (stopping) return
  stopping = true
  process.exitCode = code
  for (const child of children) {
    if (!child.pid) continue
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
}

process.on('SIGINT', () => stop(130))
process.on('SIGTERM', () => stop(143))
process.on('SIGHUP', () => stop(129))

for (const target of ['dev-backend', 'dev-frontend']) {
  const child = spawn('make', [target], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] })
  children.push(child)
  child.once('error', (error) => {
    console.error(`Cannot start ${target}`, error.message)
    stop(1)
  })
  child.once('exit', (code) => stop(code ?? 1))
}
