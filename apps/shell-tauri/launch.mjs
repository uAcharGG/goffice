import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../..')
const exePath = path.join(
  __dirname,
  'src-tauri',
  'target',
  'release',
  process.platform === 'win32' ? 'goffice-tauri.exe' : 'goffice-tauri',
)

if (!fs.existsSync(exePath)) {
  console.error(`[goffice] Tauri binary not found at ${exePath}`)
  console.error('[goffice] Run `npm run build:tauri` first.')
  process.exit(1)
}

const child = spawn(exePath, process.argv.slice(2), {
  cwd: repoRoot,
  stdio: 'inherit',
})
child.on('exit', (code) => process.exit(code ?? 0))
