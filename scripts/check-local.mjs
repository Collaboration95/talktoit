// Git selects the projects. Check current files on disk, including partially staged edits.
import { spawnSync } from 'node:child_process'
import { lstatSync } from 'node:fs'

const buildConfigs = ['vite.config.ts', 'tailwind.config.ts', 'postcss.config.js']
const frontendConfigs = [
  ...buildConfigs.map((file) => 'frontend/' + file),
  'frontend/package.json',
  'frontend/package-lock.json',
  'frontend/tsconfig.json',
  'frontend/tsconfig.check.json',
  'frontend/.oxlintrc.json',
  'frontend/.prettierrc',
  '.editorconfig',
]
const backendConfigs = ['backend/pyproject.toml', 'backend/pyrightconfig.json', 'backend/uv.lock']
const sourceRoots = ['frontend/src', 'frontend/tests', 'backend/app', 'backend/tests']
// Ask Git only for Ruff, Pyright and script JS inputs, including new files in nested directories.
const scriptPatterns = [
  '*.py',
  '*.pyi',
  '*.ipynb',
  '*.mjs',
  'ruff.toml',
  '.ruff.toml',
  'pyproject.toml',
]
const scriptPaths = [
  ...scriptPatterns.map((pattern) => `:(glob)scripts/**/${pattern}`),
  'scripts/pyrightconfig.json',
  ':(exclude,literal)scripts/browser-acceptance/artifacts',
  ':(exclude,glob)scripts/**/node_modules/**',
  ':(exclude,glob)scripts/**/__pycache__/**',
]

function run(command, args, options) {
  const { error, signal, status, stdout } = spawnSync(command, args, {
    stdio: 'inherit',
    ...options,
  })
  if (error) {
    const code = 'code' in error && typeof error.code === 'string' ? error.code : 'unknown'
    console.error(`Could not run ${command} (${code}). Try make doctor.`)
    process.exit(1)
  }
  if (signal) console.error(`${command} stopped by ${signal}.`)
  if (status !== 0) process.exit(status ?? 1)
  return stdout
}

function isRegularFile(file) {
  try {
    return lstatSync(file).isFile()
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false
    throw error
  }
}

// NUL delimiters preserve literal names. A rename must select both the old and new projects.
const paths = [...sourceRoots, ...frontendConfigs, ...backendConfigs, ...scriptPaths]
const args = ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--no-renames', '-uall']
const status = run('git', [...args, '--', ...paths], {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'inherit'],
})
// Each porcelain record starts with two status characters and a space.
const changed = new Set()
for (const entry of status.split('\0')) {
  if (entry) changed.add(entry.slice(3))
}
const under = (dir) => [...changed].filter((file) => file.startsWith(dir + '/'))
const src = under('frontend/src')
const tests = under('frontend/tests')
const configChanged = frontendConfigs.some((file) => changed.has(file))
const appTypes = configChanged || src.length > 0
const frontend = appTypes || tests.length > 0
// Scripts inherit backend tool settings and use the versions pinned by uv.lock.
const backendConfigChanged = backendConfigs.some((file) => changed.has(file))
const pyright = backendConfigChanged || under('backend/app').length > 0
const backend = pyright || under('backend/tests').length > 0
const scriptEntries = under('scripts')
const scriptJsFiles = scriptEntries
  .filter((file) => file.endsWith('.mjs') && isRegularFile(file))
  .sort()
const pythonScripts = backendConfigChanged || scriptEntries.some((file) => !file.endsWith('.mjs'))
const scriptJs = scriptJsFiles.length > 0

const scope = [
  frontend && (appTypes ? 'frontend' : 'frontend tests'),
  backend && (pyright ? 'backend' : 'backend tests (Ruff only)'),
  pythonScripts && 'Python scripts',
  scriptJs && 'JavaScript scripts (syntax only)',
].filter(Boolean)
const list = new Intl.ListFormat('en').format(scope)
console.log(
  scope.length
    ? `Local checks for uncommitted changes in ${list}.`
    : 'No uncommitted source, test, script or config changes in scope. Checking versions only.',
)
run('bash', ['scripts/check-versions.sh'])

if (frontend) {
  const tool = (name, ...args) => run(`./node_modules/.bin/${name}`, args, { cwd: 'frontend' })
  tool('oxlint', 'src', 'tests', ...buildConfigs)

  // Project mode checks content even when an edit restores an older timestamp.
  // Keep local caches separate from the build and the two standard typecheck projects.
  const typecheck = (project) => {
    const cache = `../tmp/check-local/${project}.tsbuildinfo`
    tool('tsc', '-p', `${project}.json`, '--noEmit', '--incremental', '--tsBuildInfoFile', cache)
  }
  if (appTypes) typecheck('tsconfig')
  typecheck('tsconfig.check')

  // Prettier's cache can miss equal-size edits. A config change can affect every file.
  const files = configChanged
    ? ['{src,tests}/**/*.{ts,tsx,css}', '*.config.{ts,js}']
    : [...src, ...tests]
        .filter((f) => /\.(tsx?|css)$/.test(f) && isRegularFile(f))
        .map((f) => f.slice('frontend/'.length))
  if (files.length) tool('prettier', '--check', '--log-level', 'warn', '--', ...files)
}

if (backend) {
  // A fresh Ruff pass is cheap and catches edits that preserve modification times.
  const ruff = (...args) =>
    run('./.venv/bin/ruff', [...args, '--no-cache', '--quiet', 'app', 'tests'], { cwd: 'backend' })
  ruff('check')
  ruff('format', '--check')
  if (pyright) run('bash', ['../scripts/pyright.sh'], { cwd: 'backend' })
}

if (pythonScripts) run('make', ['check-scripts'])

for (const file of scriptJsFiles) run(process.execPath, ['--check', '--', file])
