/**
 * Goffice Core Host (Node.js runtime for Tauri v2).
 *
 * Intercepts `require('electron')` via Node's Module._load, boots the real
 * compiled Goffice main process (`apps/shell/out/main/index.js` + all 7
 * editors' main handlers + SQLite file index + MCP + Rust xlsx-sidecar),
 * and serves all renderer UIs + authenticated HTTP/WS IPC bridge on loopback.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import Module from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { decodePayload, encodePayload } from './binary-codec.mjs'
import { createElectronShim } from './electron-shim.mjs'

process.on('uncaughtException', (err) => {
  console.error('[core-host] uncaughtException:', err)
})
process.on('unhandledRejection', (reason) => {
  console.error('[core-host] unhandledRejection:', reason)
})

// Polyfill Electron-specific `process` helpers used by Goffice's main modules
if (typeof process.getSystemMemoryInfo !== 'function') {
  process.getSystemMemoryInfo = () => ({
    total: Math.round(os.totalmem() / 1024),
    free: Math.round(os.freemem() / 1024),
    swapTotal: 0,
    swapFree: 0,
  })
}
if (typeof process.getProcessMemoryInfo !== 'function') {
  process.getProcessMemoryInfo = async () => ({
    private: Math.round(process.memoryUsage().rss / 1024),
    shared: 0,
    residentSet: Math.round(process.memoryUsage().rss / 1024),
  })
}
if (typeof process.getSystemVersion !== 'function') {
  process.getSystemVersion = () => os.release()
}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const IS_PACKAGED =
  process.env.GOFFICE_PACKAGED === '1' && Boolean(process.env.GOFFICE_RESOURCES_DIR)
const RESOURCES_DIR = IS_PACKAGED ? path.resolve(process.env.GOFFICE_RESOURCES_DIR) : ''
const REPO_ROOT = IS_PACKAGED ? path.dirname(RESOURCES_DIR) : path.resolve(__dirname, '../../..')
const SHELL_APP_DIR = IS_PACKAGED
  ? path.join(RESOURCES_DIR, 'app')
  : path.join(REPO_ROOT, 'apps', 'shell')
const SHELL_MAIN_ENTRY = path.join(SHELL_APP_DIR, 'out', 'main', 'index.js')
const PRELOAD_BRIDGE_PATH = path.join(__dirname, 'preload-bridge.js')

if (IS_PACKAGED) {
  process.resourcesPath = RESOURCES_DIR
  const packagedMods = path.join(RESOURCES_DIR, 'core', 'node_modules')
  if (fs.existsSync(packagedMods) && !Module.globalPaths.includes(packagedMods)) {
    Module.globalPaths.unshift(packagedMods)
  }
}

const AUTH_TOKEN = crypto.randomBytes(24).toString('hex')
const NATIVE_HOST_URL = process.env.GOFFICE_NATIVE_HOST_URL || ''
const NATIVE_HOST_TOKEN = process.env.GOFFICE_NATIVE_HOST_TOKEN || ''

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
}

let serverPort = 0
const wsClientsByWcId = new Map()
const pendingWsMessagesByWcId = new Map()
const protocolHandlers = new Map()
let activePopupMenuCallbacks = new Map()
let popupMenuSeq = 0

function getServerOrigin() {
  return `http://127.0.0.1:${serverPort}`
}

function sendRawToWc(wcId, payloadObj) {
  const text = JSON.stringify(payloadObj)
  const set = wsClientsByWcId.get(wcId)
  if (!set || set.size === 0) {
    let q = pendingWsMessagesByWcId.get(wcId)
    if (!q) {
      q = []
      pendingWsMessagesByWcId.set(wcId, q)
    }
    if (q.length < 200) q.push(text)
    return
  }
  for (const ws of set) {
    if (ws.readyState === 1) ws.send(text)
  }
}

function sendToWebContents(wcId, channel, args) {
  sendRawToWc(wcId, { type: 'ipc', channel, args: encodePayload(args) })
}

let viewsBroadcastTimer = null
function scheduleViewsBroadcast() {
  if (viewsBroadcastTimer) return
  viewsBroadcastTimer = setTimeout(() => {
    viewsBroadcastTimer = null
    sendRawToWc(1, { type: 'views', views: shim.snapshotViews() })
  }, 10)
}

function serializeMenuTemplate(items, callbacks) {
  const out = []
  for (const item of items ?? []) {
    if (!item || item.visible === false) continue
    if (item.type === 'separator') {
      out.push({ type: 'separator' })
      continue
    }
    const id = `m_${++popupMenuSeq}`
    if (typeof item.click === 'function') {
      callbacks.set(id, item.click)
    }
    const subItems = item.submenu
      ? serializeMenuTemplate(
          Array.isArray(item.submenu) ? item.submenu : item.submenu.items,
          callbacks,
        )
      : undefined
    out.push({
      id,
      type: item.type ?? 'normal',
      label: item.label ?? '',
      enabled: item.enabled !== false,
      checked: Boolean(item.checked),
      accelerator: item.accelerator ?? '',
      icon: typeof item.icon?.toDataURL === 'function' ? item.icon.toDataURL() : undefined,
      submenu: subItems,
    })
  }
  return out
}

function registerPopupMenu(template, options = {}) {
  const callbacks = new Map()
  const items = serializeMenuTemplate(template, callbacks)
  activePopupMenuCallbacks = callbacks
  sendRawToWc(1, {
    type: 'popup-menu',
    x: typeof options.x === 'number' ? options.x : undefined,
    y: typeof options.y === 'number' ? options.y : undefined,
    items,
  })
}

async function callNativeHost(action, payload) {
  if (!NATIVE_HOST_URL) return null
  const resp = await fetch(`${NATIVE_HOST_URL}/native/${action}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goffice-Native-Token': NATIVE_HOST_TOKEN,
    },
    body: JSON.stringify(payload ?? {}),
  })
  if (!resp.ok) return null
  return await resp.json()
}

function broadcastAccelerators() {
  const payload = JSON.stringify({ type: 'accelerators', list: shim.listMenuAccelerators() })
  for (const set of wsClientsByWcId.values()) {
    for (const ws of set) {
      if (ws.readyState === 1) ws.send(payload)
    }
  }
}

const shim = createElectronShim({
  repoRoot: REPO_ROOT,
  shellAppDir: SHELL_APP_DIR,
  isPackaged: IS_PACKAGED,
  resourcesDir: RESOURCES_DIR,
  sendToWebContents,
  onViewsChanged: scheduleViewsBroadcast,
  onMenuChanged: broadcastAccelerators,
  callNativeHost,
  registerProtocolHandler(scheme, handler) {
    protocolHandlers.set(String(scheme).toLowerCase(), handler)
  },
  getServerOrigin,
  getAuthToken: () => AUTH_TOKEN,
  registerPopupMenu,
})

// Intercept `require('electron')` before loading the compiled main bundle.
const origLoad = Module._load
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'electron') {
    return shim.electronModule
  }
  return origLoad.call(this, request, parent, isMain)
}

function readRequestBody(req, maxBytes = 128 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function isAuthorized(req, urlObj) {
  const hdr = req.headers['x-goffice-token']
  if (hdr === AUTH_TOKEN) return true
  const q = urlObj.searchParams.get('token')
  if (q === AUTH_TOKEN) return true
  const cookie = req.headers.cookie || ''
  if (cookie.includes(`goffice_token=${AUTH_TOKEN}`)) return true
  return false
}

function resolveStaticFile(pathname) {
  // /shell/... -> apps/shell/out/renderer/...
  // /modules/<app>/renderer/... -> apps/<app>/out/renderer/...
  let appName = null
  let relPath = null
  if (pathname.startsWith('/shell/')) {
    appName = 'shell'
    relPath = pathname.slice('/shell/'.length)
  } else {
    const m = /^\/modules\/([a-z0-9-]+)\/renderer\/(.*)$/i.exec(pathname)
    if (m) {
      appName = m[1]
      relPath = m[2]
    }
  }
  if (!appName) return null
  if (!relPath || relPath.endsWith('/')) relPath += 'index.html'
  const baseDir = IS_PACKAGED
    ? appName === 'shell'
      ? path.resolve(RESOURCES_DIR, 'app', 'out', 'renderer')
      : path.resolve(RESOURCES_DIR, 'modules', appName, 'renderer')
    : path.resolve(REPO_ROOT, 'apps', appName, 'out', 'renderer')
  const full = path.resolve(baseDir, relPath)
  if (!full.startsWith(baseDir + path.sep) && full !== baseDir) return null
  return { appName, full }
}

function servePreloadWrapper(appName, res) {
  const preloadPath = IS_PACKAGED
    ? appName === 'shell'
      ? path.resolve(RESOURCES_DIR, 'app', 'out', 'preload', 'index.js')
      : path.resolve(RESOURCES_DIR, 'modules', appName, 'preload', 'index.js')
    : path.resolve(REPO_ROOT, 'apps', appName, 'out', 'preload', 'index.js')
  if (!fs.existsSync(preloadPath)) {
    console.error('[core-host] preload not found:', appName, preloadPath)
    res.writeHead(404)
    res.end('// preload not found')
    return
  }
  const code = fs.readFileSync(preloadPath, 'utf8')
  // Wrap the CommonJS preload bundle so its `require("electron")` hits window.__gofficeRequire.
  const wrapped = `(function(){\nvar module={exports:{}};\nvar exports=module.exports;\nvar require=window.__gofficeRequire;\n${code}\n})();\n`
  res.writeHead(200, {
    'Content-Type': 'application/javascript; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(wrapped)
}

function injectHtmlBridge(html, appName) {
  let out = html
  // Allow same-origin /protocol/* frames (e.g. HTML live preview) and loopback WS IPC under page CSP.
  out = out.replace(/frame-src\s+([^;"']+)/gi, (match, rest) =>
    rest.includes("'self'") ? match : `frame-src 'self' ${rest}`,
  )
  out = out.replace(/connect-src\s+([^;"']+)/gi, (match, rest) =>
    rest.includes('ws://127.0.0.1:*') ? match : `connect-src ${rest} ws://127.0.0.1:*`,
  )
  const scripts =
    `<script src="/bridge/preload-bridge.js"></script>` +
    `<script src="/modules/${appName}/preload.js"></script>`
  if (/<head[^>]*>/i.test(out)) {
    return out.replace(/<head([^>]*)>/i, `<head$1>\n${scripts}`)
  }
  return `${scripts}\n${out}`
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', getServerOrigin())
    const pathname = decodeURIComponent(urlObj.pathname)

    // Set HttpOnly-free session cookie when entering with ?token= so relative asset/fetch requests work seamlessly.
    if (urlObj.searchParams.get('token') === AUTH_TOKEN) {
      res.setHeader('Set-Cookie', `goffice_token=${AUTH_TOKEN}; Path=/; SameSite=Strict`)
    }

    if (pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, pid: process.pid }))
      return
    }

    if (!isAuthorized(req, urlObj)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' })
      res.end('Forbidden')
      return
    }

    if (pathname === '/bridge/preload-bridge.js') {
      const js = fs.readFileSync(PRELOAD_BRIDGE_PATH, 'utf8')
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      res.end(js)
      return
    }

    const preloadMatch = /^\/modules\/([a-z0-9-]+)\/preload\.js$/i.exec(pathname)
    if (preloadMatch) {
      servePreloadWrapper(preloadMatch[1], res)
      return
    }

    const protoMatch = /^\/protocol\/([a-z0-9-]+)\/(.*)$/i.exec(urlObj.pathname)
    if (protoMatch) {
      const scheme = protoMatch[1].toLowerCase()
      const rest = protoMatch[2]
      const handler = protocolHandlers.get(scheme)
      if (!handler) {
        res.writeHead(404, { 'Content-Type': 'text/plain' })
        res.end(`Protocol handler not registered: ${scheme}`)
        return
      }
      const targetUrl = `${scheme}://${rest}${urlObj.search}`
      const hdrs = new Headers()
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string' && k.toLowerCase() !== 'host') hdrs.set(k, v)
      }
      const webReq = new Request(targetUrl, { method: req.method || 'GET', headers: hdrs })
      const webResp = await handler(webReq)
      const outHeaders = {}
      webResp.headers.forEach((val, key) => {
        if (key.toLowerCase() !== 'content-length') outHeaders[key] = val
      })
      let buf = Buffer.from(await webResp.arrayBuffer())
      const ct = (webResp.headers.get('content-type') || '').toLowerCase()
      if (scheme === 'html-preview' && ct.includes('text/html')) {
        const rewritten = buf
          .toString('utf8')
          .replace(/(html-asset):\/\//gi, `${getServerOrigin()}/protocol/html-asset/`)
        buf = Buffer.from(rewritten, 'utf8')
      }
      outHeaders['Content-Length'] = String(buf.length)
      res.writeHead(webResp.status || 200, outHeaders)
      res.end(buf)
      return
    }

    if (req.method === 'POST' && pathname === '/api/ipc/invoke') {
      const raw = await readRequestBody(req)
      const body = JSON.parse(raw.toString('utf8'))
      const wcId = Number(body.wcId) || 1
      const channel = String(body.channel || '')
      const args = decodePayload(body.args || [])
      try {
        const result = await shim.dispatchInvoke(wcId, channel, Array.isArray(args) ? args : [])
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, result: encodePayload(result) }))
      } catch (err) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        )
      }
      return
    }

    if (req.method === 'POST' && pathname === '/api/ipc/send') {
      const raw = await readRequestBody(req)
      const body = JSON.parse(raw.toString('utf8'))
      const wcId = Number(body.wcId) || 1
      const channel = String(body.channel || '')
      const args = decodePayload(body.args || [])
      const ret = shim.dispatchSend(wcId, channel, Array.isArray(args) ? args : [])
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true, returnValue: encodePayload(ret) }))
      return
    }

    if (req.method === 'POST' && pathname === '/api/view/lifecycle') {
      const raw = await readRequestBody(req)
      const body = JSON.parse(raw.toString('utf8'))
      const wcId = Number(body.wcId) || 1
      if (body.event === 'resize') {
        shim.updateShellViewport(Number(body.width), Number(body.height))
      } else if (typeof body.event === 'string') {
        shim.notifyViewLifecycle(wcId, body.event)
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"ok":true}')
      return
    }

    if (req.method === 'POST' && pathname === '/api/menu/click') {
      const raw = await readRequestBody(req)
      const body = JSON.parse(raw.toString('utf8'))
      const cb = activePopupMenuCallbacks.get(String(body.id || ''))
      if (typeof cb === 'function') {
        try {
          cb({}, shim.getShellWindow(), undefined)
        } catch (err) {
          console.error('[core-host] menu click error:', err)
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"ok":true}')
      return
    }

    if (req.method === 'POST' && pathname === '/api/key') {
      const raw = await readRequestBody(req)
      const body = JSON.parse(raw.toString('utf8'))
      const wcId = Number(body.wcId) || 1
      const handled = shim.dispatchKeyInput(wcId, body.input || {})
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, handled }))
      return
    }

    if (req.method === 'POST' && pathname === '/api/native/drop') {
      const raw = await readRequestBody(req)
      const body = JSON.parse(raw.toString('utf8'))
      const paths = Array.isArray(body.paths) ? body.paths.filter((p) => typeof p === 'string') : []
      if (paths.length > 0) {
        shim.dispatchSend(1, 'app:user-file-paths-seen', [paths])
        shim.dispatchSend(1, 'app:open-dropped-files', [paths])
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"ok":true}')
      return
    }

    if (req.method === 'POST' && pathname === '/api/native/open-files') {
      const raw = await readRequestBody(req)
      const body = JSON.parse(raw.toString('utf8'))
      const paths = Array.isArray(body.paths) ? body.paths.filter((p) => typeof p === 'string' && p.length > 0) : []
      shim.emitSecondInstance(paths)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"ok":true}')
      return
    }

    if (req.method === 'POST' && pathname === '/api/native/close-requested') {
      const win = shim.getShellWindow()
      if (win && !win.isDestroyed()) {
        win.close()
      } else {
        void callNativeHost('window_close', {}).catch(() => {})
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"ok":true}')
      return
    }

    if (req.method === 'GET' && pathname === '/api/views') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ views: shim.snapshotViews() }))
      return
    }

    const staticHit = resolveStaticFile(pathname)
    if (staticHit && fs.existsSync(staticHit.full) && fs.statSync(staticHit.full).isFile()) {
      const ext = path.extname(staticHit.full).toLowerCase()
      const mime = MIME_TYPES[ext] || 'application/octet-stream'
      if (ext === '.html') {
        const html = fs.readFileSync(staticHit.full, 'utf8')
        const injected = injectHtmlBridge(html, staticHit.appName)
        res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' })
        res.end(injected)
        return
      }
      res.writeHead(200, { 'Content-Type': mime })
      fs.createReadStream(staticHit.full).pipe(res)
      return
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end(`Not found: ${pathname}`)
  } catch (err) {
    console.error('[core-host] HTTP error:', err)
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain' })
      res.end(String(err))
    }
  }
})

const wss = new WebSocketServer({ noServer: true })
server.on('upgrade', (req, socket, head) => {
  const urlObj = new URL(req.url || '/', getServerOrigin())
  if (urlObj.pathname !== '/ws' || !isAuthorized(req, urlObj)) {
    socket.destroy()
    return
  }
  const wcId = Number(urlObj.searchParams.get('wcId')) || 1
  wss.handleUpgrade(req, socket, head, (ws) => {
    let set = wsClientsByWcId.get(wcId)
    if (!set) {
      set = new Set()
      wsClientsByWcId.set(wcId, set)
    }
    set.add(ws)
    const queued = pendingWsMessagesByWcId.get(wcId)
    if (queued && queued.length > 0) {
      pendingWsMessagesByWcId.delete(wcId)
      for (const msgText of queued) {
        if (ws.readyState === 1) ws.send(msgText)
      }
    }
    if (wcId === 1) {
      ws.send(JSON.stringify({ type: 'views', views: shim.snapshotViews() }))
    }
    ws.send(JSON.stringify({ type: 'accelerators', list: shim.listMenuAccelerators() }))
    ws.on('close', () => {
      set.delete(ws)
      if (set.size === 0) wsClientsByWcId.delete(wcId)
    })
  })
})

server.listen(0, '127.0.0.1', () => {
  const addr = server.address()
  serverPort = typeof addr === 'object' && addr ? addr.port : 0

  // Point every editor renderer URL at our local Core Host HTTP server
  process.env.SHELL_RENDERER_URL = `${getServerOrigin()}/shell/index.html`
  process.env.DOCS_RENDERER_URL = `${getServerOrigin()}/modules/docs/renderer/index.html`
  process.env.SHEETS_RENDERER_URL = `${getServerOrigin()}/modules/sheets/renderer/index.html`
  process.env.SLIDES_RENDERER_URL = `${getServerOrigin()}/modules/slides/renderer/index.html`
  process.env.PDF_RENDERER_URL = `${getServerOrigin()}/modules/pdf/renderer/index.html`
  process.env.MARKDOWN_RENDERER_URL = `${getServerOrigin()}/modules/markdown/renderer/index.html`
  process.env.HTML_RENDERER_URL = `${getServerOrigin()}/modules/html/renderer/index.html`
  process.env.WHITEBOARD_RENDERER_URL = `${getServerOrigin()}/modules/whiteboard/renderer/index.html`
  // Disable spare Univer prewarm on startup for minimal memory footprint
  process.env.GENOFFICE_NO_SPARE_VIEW = '1'

  try {
    // Load the real compiled Goffice shell main process!
    const cjsRequire = Module.createRequire(import.meta.url)
    cjsRequire(SHELL_MAIN_ENTRY)
  } catch (err) {
    console.error('[core-host] Failed to boot Goffice main bundle:', err)
    process.exit(1)
  }

  const readyPayload = {
    port: serverPort,
    token: AUTH_TOKEN,
    shellUrl: `${getServerOrigin()}/shell/index.html?wcId=1&token=${encodeURIComponent(AUTH_TOKEN)}`,
    handlers: shim.ipcHandlers.size,
  }
  // Allow async app.whenReady().then(...) handlers to finish registering before signalling ready
  setTimeout(() => {
    readyPayload.handlers = shim.ipcHandlers.size
    process.stdout.write(`GOFFICE_CORE_READY:${JSON.stringify(readyPayload)}\n`)
  }, 350)
})
