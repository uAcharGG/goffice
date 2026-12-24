import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..')
const SIDECAR_BIN = path.join(
  REPO_ROOT,
  'apps/sheets/native/xlsx-engine/target/release/xlsx-sidecar.exe',
)

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

function reply(id, ok, payload) {
  const msg = ok
    ? { version: 1, id, ok: true, result: payload }
    : { version: 1, id, ok: false, error: payload }
  process.stdout.write(`${JSON.stringify(msg)}\n`)
}

rl.on('line', (line) => {
  if (!line.trim()) return
  let req
  try {
    req = JSON.parse(line)
  } catch {
    return
  }
  const id = String(req.id ?? '')
  switch (req.method) {
    case 'core.ping':
      reply(id, true, { pong: true, pid: process.pid, node: process.version })
      break
    case 'core.info': {
      const pkgsDir = path.join(REPO_ROOT, 'packages')
      const packages = fs.existsSync(pkgsDir)
        ? fs.readdirSync(pkgsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).length
        : 0
      reply(id, true, {
        appName: 'Goffice',
        nodeVersion: process.version,
        enginePackages: packages,
        xlsxSidecarReady: fs.existsSync(SIDECAR_BIN),
        memoryMb: Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10,
      })
      break
    }
    default:
      reply(id, false, { code: 'METHOD_NOT_FOUND', message: `Unknown method: ${req.method}` })
  }
})
