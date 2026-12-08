import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const appEnvFile = path.join(projectRoot, 'apps', 'mcp-tunnel', '.env.local')
const submoduleRoot = path.join(projectRoot, 'vendor', 'ai-toolkit')
const selectorPath = path.join(projectRoot, '.carry-source')

function run(command, args) {
  const isWindows = process.platform === 'win32'
  const executable = isWindows ? (process.env.ComSpec ?? 'cmd.exe') : command
  const commandArgs = isWindows ? ['/d', '/s', '/c', [command, ...args].join(' ')] : args
  const result = spawnSync(executable, commandArgs, {
    cwd: projectRoot,
    env: process.env,
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
function loadEnvFile(filename) {
  if (!fs.existsSync(filename)) return {}
  const values = {}
  for (const line of fs.readFileSync(filename, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const separator = trimmed.indexOf('=')
    if (separator < 0) continue
    values[trimmed.slice(0, separator).trim()] = trimmed
      .slice(separator + 1)
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2')
  }
  return values
}
const configuredRoot = (
  loadEnvFile(appEnvFile).CARRY_SOURCE_ROOT || process.env.CARRY_SOURCE_ROOT
)?.trim()
if (!configuredRoot)
  run('git', [
    'submodule',
    'update',
    '--init',
    '--remote',
    '--checkout',
    '--depth',
    '1',
    '--',
    'vendor/ai-toolkit',
  ])
const root = path.resolve(projectRoot, configuredRoot || submoduleRoot)
for (const file of [
  ...['stage-c1.md', 'stage-c2.md', 'stage-c3.md', 'stage-c4.md', 'memory-read.md'].map(
    (name) => 'skills/carry-cognition/references/' + name
  ),
  'skills/carry-remember/SKILL.md',
]) {
  const filename = path.join(root, file)
  if (!fs.existsSync(filename) || !fs.readFileSync(filename, 'utf8').trim())
    throw new Error(
      'Missing Carry resource: ' +
        filename +
        '. Select a current ai-toolkit checkout with CARRY_SOURCE_ROOT.'
    )
}
let existing
try {
  existing = fs.lstatSync(selectorPath)
} catch (error) {
  if (error?.code !== 'ENOENT') throw error
}
if (existing) {
  if (!existing.isSymbolicLink())
    throw new Error('Refusing to replace non-link path: ' + selectorPath)
  fs.unlinkSync(selectorPath)
}
fs.symlinkSync(root, selectorPath, process.platform === 'win32' ? 'junction' : 'dir')
console.log('Using Carry source: ' + root)
run('pnpm', ['install', '--frozen-lockfile'])
