import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))
const VERSION = PKG.version || '1.0.0'

const TOOLCHAIN_DIR = process.env.GOFFICE_TOOLCHAIN_DIR || 'D:\\Tool\\genoffice-toolchain'
const NODE_RUNTIME_DIR = path.join(TOOLCHAIN_DIR, 'node-runtime')
const NSIS_BIN = process.env.MAKENSIS_PATH || path.join(TOOLCHAIN_DIR, 'nsis', 'makensis.exe')
const RELEASE_DIR = path.join(REPO_ROOT, 'release')
const ICON_FILE = path.join(REPO_ROOT, 'apps', 'shell-tauri', 'src-tauri', 'icons', 'icon.ico')
const NSI_SCRIPT = path.join(REPO_ROOT, 'apps', 'shell-tauri', 'nsis', 'installer.nsi')

const EDITOR_MODULES = ['docs', 'sheets', 'slides', 'pdf', 'markdown', 'html', 'whiteboard']
const CORE_FILES = ['core-host.mjs', 'electron-shim.mjs', 'preload-bridge.js', 'binary-codec.mjs']
const CORE_RUNTIME_ROOT_DEPS = ['ws', 'ajv', 'ajv-formats']

const ARCH_CONFIG = {
  x64: {
    rustTarget: 'x86_64-pc-windows-msvc',
    nodeExe: path.join(NODE_RUNTIME_DIR, 'x64', 'node.exe'),
  },
  x86: {
    rustTarget: 'i686-pc-windows-msvc',
    nodeExe: path.join(NODE_RUNTIME_DIR, 'x86', 'node.exe'),
  },
}

function collectDepsRecursive(rootDeps, nodeModulesRoot) {
  const visited = new Set()
  const queue = [...rootDeps]
  while (queue.length > 0) {
    const name = queue.shift()
    if (!name || visited.has(name)) continue
    const pkgDir = path.join(nodeModulesRoot, name)
    const pkgJsonPath = path.join(pkgDir, 'package.json')
    if (!fs.existsSync(pkgJsonPath)) continue
    visited.add(name)
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'))
      for (const dep of Object.keys(pkg.dependencies ?? {})) {
        if (!visited.has(dep)) queue.push(dep)
      }
    } catch {}
  }
  return [...visited]
}

function copyDir(src, dst, filter) {
  fs.mkdirSync(dst, { recursive: true })
  fs.cpSync(src, dst, {
    recursive: true,
    force: true,
    filter: filter
      ? (p) => filter(p)
      : undefined,
  })
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256')
  hash.update(fs.readFileSync(filePath))
  return hash.digest('hex')
}

function packageArch(arch) {
  const cfg = ARCH_CONFIG[arch]
  if (!cfg) throw new Error(`Unsupported arch: ${arch}`)

  const tauriExe = path.join(
    REPO_ROOT,
    'apps',
    'shell-tauri',
    'src-tauri',
    'target',
    cfg.rustTarget,
    'release',
    'goffice-tauri.exe',
  )
  const sidecarExe = path.join(
    REPO_ROOT,
    'apps',
    'sheets',
    'native',
    'xlsx-engine',
    'target',
    cfg.rustTarget,
    'release',
    'xlsx-sidecar.exe',
  )

  for (const [label, fp] of [
    ['goffice-tauri.exe', tauriExe],
    ['xlsx-sidecar.exe', sidecarExe],
    ['node.exe', cfg.nodeExe],
  ]) {
    if (!fs.existsSync(fp)) {
      throw new Error(`[${arch}] Missing ${label} at ${fp}`)
    }
  }

  const stageDir = path.join(RELEASE_DIR, `Goffice-${VERSION}-win-${arch}`)
  fs.rmSync(stageDir, { recursive: true, force: true })
  fs.mkdirSync(stageDir, { recursive: true })

  // 1. Main Tauri v2 executable
  fs.copyFileSync(tauriExe, path.join(stageDir, 'Goffice.exe'))

  // 2. Bundled Node.js runtime (matching architecture)
  const runtimeDir = path.join(stageDir, 'resources', 'runtime')
  fs.mkdirSync(runtimeDir, { recursive: true })
  fs.copyFileSync(cfg.nodeExe, path.join(runtimeDir, 'node.exe'))

  // 3. Core Host scripts + minimal pure-JS runtime node_modules (ws, ajv, ajv-formats)
  const coreDst = path.join(stageDir, 'resources', 'core')
  fs.mkdirSync(coreDst, { recursive: true })
  for (const f of CORE_FILES) {
    fs.copyFileSync(path.join(REPO_ROOT, 'apps', 'shell-tauri', 'core', f), path.join(coreDst, f))
  }
  const rootNm = path.join(REPO_ROOT, 'node_modules')
  const coreDeps = collectDepsRecursive(CORE_RUNTIME_ROOT_DEPS, rootNm)
  for (const dep of coreDeps) {
    const src = path.join(rootNm, dep)
    const dst = path.join(coreDst, 'node_modules', dep)
    copyDir(src, dst, (p) => !p.endsWith('.map'))
  }

  // 4. Shell main + preload + renderer + package.json + THIRD-PARTY-NOTICES.txt
  const appDst = path.join(stageDir, 'resources', 'app')
  fs.mkdirSync(appDst, { recursive: true })
  fs.copyFileSync(path.join(REPO_ROOT, 'apps', 'shell', 'package.json'), path.join(appDst, 'package.json'))
  copyDir(path.join(REPO_ROOT, 'apps', 'shell', 'out'), path.join(appDst, 'out'), (p) => !p.endsWith('.map'))
  const noticesSrc = path.join(REPO_ROOT, 'apps', 'shell', 'build', 'THIRD-PARTY-NOTICES.txt')
  if (fs.existsSync(noticesSrc)) {
    fs.copyFileSync(noticesSrc, path.join(stageDir, 'resources', 'THIRD-PARTY-NOTICES.txt'))
  }

  // 5. All 7 editor modules (preload + renderer)
  for (const mod of EDITOR_MODULES) {
    const modSrc = path.join(REPO_ROOT, 'apps', mod, 'out')
    const modDst = path.join(stageDir, 'resources', 'modules', mod)
    for (const sub of ['preload', 'renderer']) {
      const subSrc = path.join(modSrc, sub)
      if (fs.existsSync(subSrc)) {
        copyDir(subSrc, path.join(modDst, sub), (p) => !p.endsWith('.map'))
      }
    }
  }

  // 6. Native Rust xlsx-sidecar (matching architecture)
  const nativeDst = path.join(stageDir, 'resources', 'native')
  fs.mkdirSync(nativeDst, { recursive: true })
  fs.copyFileSync(sidecarExe, path.join(nativeDst, 'xlsx-sidecar.exe'))

  // 7. Bundled CLI (genoffice.cjs) — skip wrong-arch .node binaries
  const cliSrc = path.join(REPO_ROOT, 'packages', 'cli', 'dist')
  const cliDst = path.join(stageDir, 'resources', 'cli')
  if (fs.existsSync(path.join(cliSrc, 'genoffice.cjs'))) {
    fs.mkdirSync(cliDst, { recursive: true })
    fs.copyFileSync(path.join(cliSrc, 'genoffice.cjs'), path.join(cliDst, 'genoffice.cjs'))
    const cliPkgSrc = path.join(REPO_ROOT, 'packages', 'cli', 'package.json')
    if (fs.existsSync(cliPkgSrc)) {
      fs.copyFileSync(cliPkgSrc, path.join(cliDst, 'package.json'))
    }
    const skillsSrc = path.join(REPO_ROOT, 'skills')
    if (fs.existsSync(skillsSrc)) {
      copyDir(skillsSrc, path.join(cliDst, 'skills'))
    }
    if (fs.existsSync(path.join(cliSrc, 'node_modules'))) {
      copyDir(cliSrc + path.sep + 'node_modules', path.join(cliDst, 'node_modules'), (p) => {
        if (p.endsWith('.map')) return false
        if (p.endsWith('.node') && arch === 'x86' && p.includes('x64')) return false
        return true
      })
    }
  }

  // 8. Blank templates for Windows ShellNew & "Goffice 新建" context menu
  const shellNewSrc = path.join(REPO_ROOT, 'apps', 'shell', 'build', 'shell-new')
  const shellNewDst = path.join(stageDir, 'resources', 'shell-new')
  if (fs.existsSync(shellNewSrc)) {
    copyDir(shellNewSrc, shellNewDst)
  }

  // 9. Document format icons for Windows file associations & context menu
  const iconsDst = path.join(stageDir, 'resources', 'icons')
  fs.mkdirSync(iconsDst, { recursive: true })
  for (const name of ['docx', 'xlsx', 'pptx', 'pdf', 'md', 'html', 'txt', 'json', 'whiteboard']) {
    const icoSrc = path.join(REPO_ROOT, 'apps', 'shell', 'build', `${name}.ico`)
    if (fs.existsSync(icoSrc)) {
      fs.copyFileSync(icoSrc, path.join(iconsDst, `${name}.ico`))
    }
  }

  const artifacts = []

  // 10. Build portable .zip
  const zipPath = path.join(RELEASE_DIR, `Goffice-${VERSION}-win-${arch}-portable.zip`)
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath)
  console.log(`[pack:${arch}] Creating portable zip -> ${path.basename(zipPath)}`)
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path '${stageDir}\\*' -DestinationPath '${zipPath}' -CompressionLevel Optimal -Force`,
    ],
    { stdio: 'inherit' },
  )
  artifacts.push(zipPath)

  // 9. Build NSIS setup.exe
  if (fs.existsSync(NSIS_BIN)) {
    const setupPath = path.join(RELEASE_DIR, `Goffice-${VERSION}-win-${arch}-setup.exe`)
    if (fs.existsSync(setupPath)) fs.unlinkSync(setupPath)
    console.log(`[pack:${arch}] Building NSIS installer -> ${path.basename(setupPath)}`)
    execFileSync(
      NSIS_BIN,
      [
        `/DAPP_VERSION=${VERSION}`,
        `/DAPP_ARCH=${arch}`,
        `/DSTAGE_DIR=${stageDir}`,
        `/DOUT_FILE=${setupPath}`,
        `/DICON_FILE=${ICON_FILE}`,
        NSI_SCRIPT,
      ],
      { stdio: 'inherit' },
    )
    artifacts.push(setupPath)
  } else {
    console.warn(`[pack:${arch}] makensis.exe not found at ${NSIS_BIN}; skipping setup.exe`)
  }

  return artifacts
}

const args = process.argv.slice(2)
const archArg = args.find((a) => a.startsWith('--arch='))?.split('=')[1]
const arches = archArg ? [archArg] : ['x64', 'x86']

fs.mkdirSync(RELEASE_DIR, { recursive: true })
const allArtifacts = []
for (const arch of arches) {
  allArtifacts.push(...packageArch(arch))
}

const sumLines = allArtifacts.map((fp) => `${sha256File(fp)}  ${path.basename(fp)}`)
const sumPath = path.join(RELEASE_DIR, 'SHA256SUMS.txt')
fs.writeFileSync(sumPath, sumLines.join('\n') + '\n', 'utf8')
console.log('\n=== Release Artifacts ===')
for (const fp of [...allArtifacts, sumPath]) {
  const mb = (fs.statSync(fp).size / (1024 * 1024)).toFixed(2)
  console.log(`  ${path.basename(fp)}  (${mb} MB)`)
}
