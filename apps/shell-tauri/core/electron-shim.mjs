/**
 * Lightweight Node.js Electron API shim for running Goffice's existing main
 * process (apps/shell/out/main/index.js + all 7 editor main modules) inside
 * the Tauri v2 Core Service without the Electron runtime.
 */

import { EventEmitter } from 'node:events'
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

function findEdgeBinary() {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ]
  return candidates.find((p) => fs.existsSync(p)) ?? null
}

function getAppDataDir() {
  if (process.env.GENOFFICE_USER_DATA) return process.env.GENOFFICE_USER_DATA
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    return path.join(appData, 'Goffice')
  }
  return path.join(os.homedir(), '.config', 'Goffice')
}

function resolveUserPath(name) {
  const home = os.homedir()
  switch (name) {
    case 'home':
      return home
    case 'userData': {
      const dir = getAppDataDir()
      fs.mkdirSync(dir, { recursive: true })
      return dir
    }
    case 'appData':
      return process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
    case 'documents':
      return path.join(home, 'Documents')
    case 'desktop':
      return path.join(home, 'Desktop')
    case 'downloads':
      return path.join(home, 'Downloads')
    case 'temp':
      return os.tmpdir()
    case 'logs': {
      const dir = path.join(getAppDataDir(), 'logs')
      fs.mkdirSync(dir, { recursive: true })
      return dir
    }
    case 'exe':
      return process.env.GOFFICE_APP_EXE || process.execPath
    default:
      return getAppDataDir()
  }
}

export function createElectronShim(bridge) {
  const {
    repoRoot,
    shellAppDir,
    isPackaged = false,
    resourcesDir = '',
    sendToWebContents,
    onViewsChanged,
    callNativeHost,
    registerProtocolHandler,
    getServerOrigin,
    getAuthToken,
    registerPopupMenu,
  } = bridge

  let nextWcId = 1
  let nextWinId = 1
  const allWebContents = new Map()
  const allWindows = new Set()
  const ipcHandlers = new Map()
  const ipcListeners = new EventEmitter()
  ipcListeners.setMaxListeners(500)

  const ipcMain = {
    handle(channel, listener) {
      ipcHandlers.set(channel, listener)
    },
    handleOnce(channel, listener) {
      ipcHandlers.set(channel, (...args) => {
        ipcHandlers.delete(channel)
        return listener(...args)
      })
    },
    removeHandler(channel) {
      ipcHandlers.delete(channel)
    },
    on(channel, listener) {
      ipcListeners.on(channel, listener)
      return ipcMain
    },
    once(channel, listener) {
      ipcListeners.once(channel, listener)
      return ipcMain
    },
    removeListener(channel, listener) {
      ipcListeners.removeListener(channel, listener)
      return ipcMain
    },
    removeAllListeners(channel) {
      ipcListeners.removeAllListeners(channel)
      return ipcMain
    },
  }

  class NativeImageShim {
    constructor(buf = Buffer.alloc(0), width = 0, height = 0) {
      this._buf = buf
      this._width = width
      this._height = height
    }
    isEmpty() {
      return this._buf.length === 0
    }
    getSize() {
      return { width: this._width || 16, height: this._height || 16 }
    }
    toPNG() {
      return this._buf
    }
    toJPEG() {
      return this._buf
    }
    toDataURL() {
      return this._buf.length ? `data:image/png;base64,${this._buf.toString('base64')}` : ''
    }
    resize() {
      return this
    }
    crop() {
      return this
    }
    getAspectRatio() {
      return this._height ? this._width / this._height : 1
    }
    addRepresentation() {}
    setTemplateImage() {}
  }

  const nativeImage = {
    createEmpty: () => new NativeImageShim(),
    createFromPath: (p) => {
      try {
        if (p && fs.existsSync(p)) return new NativeImageShim(fs.readFileSync(p), 32, 32)
      } catch {}
      return new NativeImageShim()
    },
    createFromBuffer: (buf) =>
      new NativeImageShim(Buffer.isBuffer(buf) ? buf : Buffer.from(buf), 32, 32),
    createFromDataURL: (url) => {
      const idx = String(url ?? '').indexOf('base64,')
      if (idx === -1) return new NativeImageShim()
      return new NativeImageShim(Buffer.from(url.slice(idx + 7), 'base64'), 32, 32)
    },
  }

  function mapUrlToHttp(rawUrl) {
    if (!rawUrl) return ''
    if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) return rawUrl
    if (rawUrl.startsWith('genoffice-app://')) {
      try {
        const parsed = new URL(rawUrl)
        const host = parsed.hostname.toLowerCase()
        const rel = parsed.pathname.replace(/^\/+/, '') || 'index.html'
        if (host === 'help' || host === 'shell') {
          return `${getServerOrigin()}/shell/${rel}${parsed.search}`
        }
        return `${getServerOrigin()}/modules/${host}/renderer/${rel}${parsed.search}`
      } catch {}
    }
    if (rawUrl.startsWith('file://')) {
      try {
        const parsed = new URL(rawUrl)
        let fsPath = decodeURIComponent(parsed.pathname)
        if (process.platform === 'win32' && fsPath.startsWith('/')) fsPath = fsPath.slice(1)
        const mapped = mapFilePathToHttp(fsPath, parsed.search)
        if (mapped) return mapped
      } catch {}
    }
    return rawUrl
  }

  function mapFilePathToHttp(filePath, search = '') {
    const norm = path.resolve(filePath).replace(/\\/g, '/')
    const lowerNorm = norm.toLowerCase()
    if (resourcesDir) {
      const resNorm = path.resolve(resourcesDir).replace(/\\/g, '/')
      const lowerRes = resNorm.toLowerCase()
      if (lowerNorm.startsWith(`${lowerRes}/`)) {
        const rel = norm.slice(resNorm.length + 1)
        const mMod = /^modules\/([^/]+)\/renderer\/(.+)$/i.exec(rel)
        if (mMod) return `${getServerOrigin()}/modules/${mMod[1]}/renderer/${mMod[2]}${search}`
        const mShell = /^app\/out\/renderer\/(.+)$/i.exec(rel)
        if (mShell) return `${getServerOrigin()}/shell/${mShell[1]}${search}`
      }
    }
    const appsNorm = path.join(repoRoot, 'apps').replace(/\\/g, '/')
    const lowerApps = appsNorm.toLowerCase()
    if (lowerNorm.startsWith(`${lowerApps}/`)) {
      const rel = norm.slice(appsNorm.length + 1)
      // apps/<app>/out/renderer/... -> /modules/<app>/renderer/...
      const m = /^([^/]+)\/out\/renderer\/(.+)$/i.exec(rel)
      if (m) {
        return `${getServerOrigin()}/modules/${m[1]}/renderer/${m[2]}${search}`
      }
    }
    return null
  }

  class WebContentsShim extends EventEmitter {
    constructor(owner = null, isHidden = false) {
      super()
      this.setMaxListeners(100)
      this.id = nextWcId++
      this._owner = owner
      this._destroyed = false
      this._url = ''
      this._title = 'Goffice'
      this._zoomFactor = 1
      this._isHidden = isHidden
      this._lastLocalHtml = null
      this.mainFrame = { routingId: this.id, frameTreeNodeId: this.id, url: '' }
      this.session = defaultSession
      allWebContents.set(this.id, this)
      // Notify main-process hooks (installTabKeys, installUiScale, installGrantRelease)
      // identically to Electron's app 'web-contents-created' event.
      app.emit('web-contents-created', {}, this)
    }

    isDestroyed() {
      return this._destroyed
    }
    isCrashed() {
      return false
    }
    isLoading() {
      return false
    }
    getOSProcessId() {
      return process.pid
    }
    async capturePage() {
      return nativeImage.createEmpty()
    }
    forcefullyCrashRenderer() {}
    stop() {}
    pasteAndMatchStyle() {}
    getURL() {
      return this._url
    }
    getTitle() {
      return this._title
    }
    setZoomFactor(f) {
      this._zoomFactor = Number(f) || 1
      this.send('__goffice:zoom', this._zoomFactor)
    }
    getZoomFactor() {
      return this._zoomFactor
    }
    setWindowOpenHandler() {}
    setVisualZoomLevelLimits() {
      return Promise.resolve()
    }
    focus() {
      sendToWebContents(1, '__goffice:focus-view', [this.id])
    }
    send(channel, ...args) {
      if (this._destroyed) return
      sendToWebContents(this.id, channel, args)
    }
    async loadURL(url) {
      this._url = mapUrlToHttp(url)
      this.mainFrame.url = this._url
      if (!this._isHidden) onViewsChanged()
      if (this._isHidden) {
        setImmediate(() => {
          if (!this._destroyed) {
            this.emit('dom-ready')
            this.emit('did-finish-load')
          }
        })
      }
    }
    async loadFile(filePath, options) {
      this._lastLocalHtml = filePath
      const query = options?.query
        ? `?${new URLSearchParams(options.query).toString()}`
        : options?.search
          ? options.search.startsWith('?')
            ? options.search
            : `?${options.search}`
          : ''
      const mapped = mapFilePathToHttp(filePath, query)
      this._url = mapped ?? pathToFileURL(filePath).href + query
      this.mainFrame.url = this._url
      if (!this._isHidden) onViewsChanged()
      if (this._isHidden) {
        setImmediate(() => {
          if (!this._destroyed) {
            this.emit('dom-ready')
            this.emit('did-finish-load')
          }
        })
      }
    }
    reload() {
      sendToWebContents(this.id, '__goffice:reload', [])
    }
    async executeJavaScript(code) {
      if (this._destroyed || typeof code !== 'string') return undefined
      sendToWebContents(this.id, '__goffice:eval', [code])
      return undefined
    }
    async printToPDF(_options = {}) {
      const edge = findEdgeBinary()
      if (!edge) throw new Error('Microsoft Edge not found for headless printToPDF')
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goffice-pdf-'))
      const profileDir = path.join(tmpDir, 'profile')
      const outPdf = path.join(tmpDir, 'out.pdf')
      const targetUrl = this._lastLocalHtml
        ? pathToFileURL(this._lastLocalHtml).href
        : this._url
      try {
        await execFileAsync(edge, [
          '--headless=new',
          '--disable-gpu',
          '--no-first-run',
          '--no-pdf-header-footer',
          `--user-data-dir=${profileDir}`,
          `--print-to-pdf=${outPdf}`,
          targetUrl,
        ])
        return fs.readFileSync(outPdf)
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    }
    print(_opts, cb) {
      if (typeof cb === 'function') cb(false, 'Print dialog not implemented in headless shim')
    }
    openDevTools() {}
    closeDevTools() {}
    isDevToolsOpened() {
      return false
    }
    undo() {}
    redo() {}
    cut() {}
    copy() {}
    paste() {}
    selectAll() {}
    close() {
      this.destroy()
    }
    destroy() {
      if (this._destroyed) return
      this._destroyed = true
      this.emit('destroyed')
      allWebContents.delete(this.id)
      if (!this._isHidden) onViewsChanged()
    }
  }

  class WebContentsViewShim {
    constructor(_options = {}) {
      this.webContents = new WebContentsShim(this, false)
      this._bounds = { x: 0, y: 38, width: 1200, height: 760 }
      this._visible = false
      this._bgColor = '#00000000'
    }
    setBounds(rect) {
      if (rect && typeof rect === 'object') {
        this._bounds = {
          x: Math.round(rect.x ?? 0),
          y: Math.round(rect.y ?? 0),
          width: Math.max(0, Math.round(rect.width ?? 0)),
          height: Math.max(0, Math.round(rect.height ?? 0)),
        }
        onViewsChanged()
      }
    }
    getBounds() {
      return { ...this._bounds }
    }
    setVisible(v) {
      const next = Boolean(v)
      if (this._visible !== next) {
        this._visible = next
        onViewsChanged()
      }
    }
    getVisible() {
      return this._visible
    }
    setBackgroundColor(c) {
      this._bgColor = String(c ?? '')
    }
  }

  class ContentViewShim {
    constructor(win) {
      this._win = win
      this.children = []
    }
    addChildView(view, index) {
      if (!view) return
      const existing = this.children.indexOf(view)
      if (existing !== -1) this.children.splice(existing, 1)
      if (typeof index === 'number' && index >= 0 && index <= this.children.length) {
        this.children.splice(index, 0, view)
      } else {
        this.children.push(view)
      }
      onViewsChanged()
    }
    removeChildView(view) {
      const idx = this.children.indexOf(view)
      if (idx !== -1) {
        this.children.splice(idx, 1)
        onViewsChanged()
      }
    }
  }

  class BrowserWindowShim extends EventEmitter {
    constructor(options = {}) {
      super()
      this.setMaxListeners(100)
      this.id = nextWinId++
      const isHidden = options.show === false && !options.titleBarStyle && allWindows.size > 0
      this._bounds = {
        x: options.x ?? 100,
        y: options.y ?? 80,
        width: options.width ?? 1280,
        height: options.height ?? 840,
      }
      this._title = options.title ?? 'Goffice'
      this._destroyed = false
      this._maximized = false
      this._minimized = false
      this._fullScreen = false
      this._visible = options.show !== false
      this.webContents = new WebContentsShim(this, isHidden)
      this.contentView = new ContentViewShim(this)
      if (!isHidden) allWindows.add(this)
    }

    static getAllWindows() {
      return Array.from(allWindows).filter((w) => !w.isDestroyed())
    }
    static fromWebContents(wc) {
      for (const w of allWindows) {
        if (w.webContents === wc) return w
        if (w.contentView.children.some((c) => c.webContents === wc)) return w
      }
      return Array.from(allWindows)[0] ?? null
    }
    static getFocusedWindow() {
      return Array.from(allWindows)[0] ?? null
    }

    isDestroyed() {
      return this._destroyed
    }
    isMaximized() {
      return this._maximized
    }
    isMinimized() {
      return this._minimized
    }
    isFullScreen() {
      return this._fullScreen
    }
    isVisible() {
      return this._visible
    }
    isFocused() {
      return true
    }
    getBounds() {
      return { ...this._bounds }
    }
    getContentBounds() {
      return { x: 0, y: 0, width: this._bounds.width, height: this._bounds.height }
    }
    getNormalBounds() {
      return { ...this._bounds }
    }
    setBounds(rect) {
      this._bounds = { ...this._bounds, ...rect }
      this.emit('resize')
    }
    setSize(width, height) {
      this._bounds.width = width
      this._bounds.height = height
      this.emit('resize')
    }
    setContentSize(width, height) {
      this.setSize(width, height)
    }
    setPosition(x, y) {
      this._bounds.x = x
      this._bounds.y = y
    }
    setTitle(t) {
      const next = String(t ?? '').trim()
      if (next) {
        this._title = next
        void callNativeHost('window_set_title', { title: this._title }).catch(() => {})
      }
    }
    getTitle() {
      return this._title
    }
    setTitleBarOverlay() {}
    setBackgroundColor() {}
    setIcon() {}
    setMenu() {}
    removeMenu() {}
    setMenuBarVisibility() {}
    setFullScreen(flag) {
      this._fullScreen = Boolean(flag)
      this.emit(this._fullScreen ? 'enter-full-screen' : 'leave-full-screen')
    }
    setSimpleFullScreen(flag) {
      this.setFullScreen(flag)
    }
    maximize() {
      this._maximized = true
      void callNativeHost('window_maximize', {}).catch(() => {})
      this.emit('maximize')
      this.emit('resize')
    }
    unmaximize() {
      this._maximized = false
      void callNativeHost('window_unmaximize', {}).catch(() => {})
      this.emit('unmaximize')
      this.emit('resize')
    }
    minimize() {
      this._minimized = true
      void callNativeHost('window_minimize', {}).catch(() => {})
    }
    restore() {
      this._minimized = false
      void callNativeHost('window_focus', {}).catch(() => {})
      this.emit('restore')
    }
    show() {
      this._visible = true
      void callNativeHost('window_focus', {}).catch(() => {})
      this.emit('show')
    }
    showInactive() {
      this._visible = true
    }
    hide() {
      this._visible = false
    }
    focus() {
      void callNativeHost('window_focus', {}).catch(() => {})
    }
    moveTop() {}
    loadURL(url) {
      return this.webContents.loadURL(url)
    }
    loadFile(filePath, options) {
      return this.webContents.loadFile(filePath, options)
    }
    close() {
      if (this._destroyed) return
      const ev = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true
        },
      }
      this.emit('close', ev)
      if (!ev.defaultPrevented) this.destroy()
    }
    destroy() {
      if (this._destroyed) return
      this._destroyed = true
      this.webContents.destroy()
      allWindows.delete(this)
      this.emit('closed')
      if (allWindows.size === 0) {
        app.emit('window-all-closed')
        void callNativeHost('window_close', {}).catch(() => {})
        setTimeout(() => process.exit(0), 250)
      }
    }
  }

  const handledSchemes = new Set()
  const protocolApi = {
    handle(scheme, handler) {
      handledSchemes.add(String(scheme).toLowerCase())
      registerProtocolHandler(scheme, handler)
    },
    unhandle(scheme) {
      handledSchemes.delete(String(scheme).toLowerCase())
    },
    isProtocolHandled(scheme) {
      return handledSchemes.has(String(scheme).toLowerCase())
    },
    registerSchemesAsPrivileged() {},
  }

  const defaultSession = {
    protocol: protocolApi,
    webRequest: {
      onBeforeRequest() {},
      onBeforeSendHeaders() {},
      onHeadersReceived() {},
    },
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDisplayMediaRequestHandler() {},
    resolveProxy: async () => 'DIRECT',
    clearCache: async () => {},
    getStoragePath: () => getAppDataDir(),
  }

  const session = {
    defaultSession,
    fromPartition: () => defaultSession,
  }

  const protocol = protocolApi

  const nativeTheme = Object.assign(new EventEmitter(), {
    themeSource: 'system',
    shouldUseDarkColors: true,
    shouldUseHighContrastColors: false,
    shouldUseInvertedColorScheme: false,
  })
  nativeTheme.setMaxListeners(100)

  const screen = Object.assign(new EventEmitter(), {
    getPrimaryDisplay: () => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1040 },
      scaleFactor: 1,
      rotation: 0,
    }),
    getAllDisplays() {
      return [this.getPrimaryDisplay()]
    },
    getDisplayMatching() {
      return this.getPrimaryDisplay()
    },
    getCursorScreenPoint: () => ({ x: 500, y: 300 }),
  })

  let appVersion = '1.0.4'
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(shellAppDir, 'package.json'), 'utf8'))
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
      appVersion = pkg.version.trim()
    }
  } catch {}

  const app = Object.assign(new EventEmitter(), {
    isPackaged: Boolean(isPackaged),
    name: 'Goffice',
    getName() {
      return this.name
    },
    setName(n) {
      this.name = String(n)
    },
    getVersion: () => appVersion,
    getAppPath: () => shellAppDir,
    getPath: resolveUserPath,
    setPath() {},
    getLocale: () => process.env.GENOFFICE_LANG || Intl.DateTimeFormat().resolvedOptions().locale || 'zh-CN',
    getSystemLocale: () =>
      process.env.GENOFFICE_LANG || Intl.DateTimeFormat().resolvedOptions().locale || 'zh-CN',
    getLocaleCountryCode: () => 'CN',
    getPreferredSystemLanguages: () => ['zh-CN', 'en-US'],
    isReady: () => true,
    whenReady: () => Promise.resolve(),
    requestSingleInstanceLock: () => true,
    releaseSingleInstanceLock() {},
    setAppUserModelId() {},
    setAsDefaultProtocolClient: () => false,
    removeAsDefaultProtocolClient: () => false,
    isDefaultProtocolClient: () => false,
    addRecentDocument() {},
    clearRecentDocuments() {},
    getAppMetrics: () => [
      {
        pid: process.pid,
        type: 'Browser',
        memory: { workingSetSize: Math.round(process.memoryUsage().rss / 1024) },
      },
    ],
    focus() {},
    hide() {},
    quit() {
      const ev = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true
        },
      }
      this.emit('before-quit', ev)
      if (ev.defaultPrevented) return
      for (const win of [...allWindows]) {
        win.close()
      }
      if (allWindows.size === 0) {
        this.emit('will-quit', { preventDefault() {} })
        void callNativeHost('window_close', {}).catch(() => {})
        setTimeout(() => process.exit(0), 200)
      }
    },
    exit(code = 0) {
      void callNativeHost('window_close', {}).catch(() => {})
      setTimeout(() => process.exit(code), 80)
    },
    relaunch() {},
    commandLine: {
      appendSwitch() {},
      appendArgument() {},
      hasSwitch: () => false,
      getSwitchValue: () => '',
    },
    dock: undefined,
  })
  app.setMaxListeners(100)

  const dialog = {
    async showOpenDialog(_winOrOpts, maybeOpts) {
      const opts = maybeOpts ?? _winOrOpts ?? {}
      try {
        const res = await callNativeHost('dialog_open', { options: opts })
        if (res && Array.isArray(res.filePaths)) {
          return { canceled: res.canceled === true || res.filePaths.length === 0, filePaths: res.filePaths }
        }
      } catch (err) {
        console.warn('[core-shim] native showOpenDialog failed:', err)
      }
      return { canceled: true, filePaths: [] }
    },
    async showSaveDialog(_winOrOpts, maybeOpts) {
      const opts = maybeOpts ?? _winOrOpts ?? {}
      try {
        const res = await callNativeHost('dialog_save', { options: opts })
        if (res && typeof res.filePath === 'string' && res.filePath) {
          return { canceled: false, filePath: res.filePath }
        }
      } catch (err) {
        console.warn('[core-shim] native showSaveDialog failed:', err)
      }
      return { canceled: true, filePath: undefined }
    },
    async showMessageBox(_winOrOpts, maybeOpts) {
      const opts = maybeOpts ?? _winOrOpts ?? {}
      try {
        const res = await callNativeHost('dialog_message', { options: opts })
        if (res && typeof res.response === 'number') {
          return { response: res.response, checkboxChecked: false }
        }
      } catch {}
      return { response: opts.cancelId ?? opts.defaultId ?? 0, checkboxChecked: false }
    },
    showErrorBox(title, content) {
      console.error(`[dialog.showErrorBox] ${title}: ${content}`)
    },
  }

  const shell = {
    async openExternal(url) {
      const lower = String(url ?? '').trim().toLowerCase()
      if (!lower.startsWith('http://') && !lower.startsWith('https://') && !lower.startsWith('mailto:')) {
        return
      }
      if (process.platform === 'win32') {
        spawn('cmd', ['/C', 'start', '', url], { detached: true, stdio: 'ignore' }).unref()
      }
    },
    async openPath(targetPath) {
      if (process.platform === 'win32') {
        spawn('cmd', ['/C', 'start', '', targetPath], { detached: true, stdio: 'ignore' }).unref()
      }
      return ''
    },
    showItemInFolder(fullPath) {
      if (process.platform === 'win32') {
        spawn('explorer.exe', [`/select,${fullPath}`], { detached: true, stdio: 'ignore' }).unref()
      }
    },
    async trashItem(fullPath) {
      const resolved = path.resolve(String(fullPath ?? ''))
      if (!resolved || !fs.existsSync(resolved)) return
      try {
        const res = await callNativeHost('shell_trash', { path: resolved })
        if (res?.ok) return
        if (res?.error) throw new Error(String(res.error))
      } catch (err) {
        if (process.platform !== 'win32') throw err
      }
      if (process.platform === 'win32') {
        const isDir = fs.statSync(resolved).isDirectory()
        const method = isDir ? 'DeleteDirectory' : 'DeleteFile'
        const ps = [
          'Add-Type -AssemblyName Microsoft.VisualBasic',
          `[Microsoft.VisualBasic.FileIO.FileSystem]::${method}($env:GOFFICE_TRASH_PATH, 'OnlyErrorDialogs', 'SendToRecycleBin')`,
        ].join('; ')
        await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', ps],
          { windowsHide: true, env: { ...process.env, GOFFICE_TRASH_PATH: resolved } },
        )
        return
      }
      throw new Error(`Failed to move item to Recycle Bin: ${resolved}`)
    },
    beep() {},
  }

  let appMenu = null
  class MenuItemShim {
    constructor(opts = {}) {
      Object.assign(this, opts)
      if (Array.isArray(this.submenu)) {
        this.submenu = new MenuShim(this.submenu)
      }
    }
  }

  class MenuShim {
    constructor(template = []) {
      this.items = (template ?? []).map((item) =>
        item instanceof MenuItemShim ? item : new MenuItemShim(item),
      )
      this._template = this.items
    }
    static buildFromTemplate(template = []) {
      return new MenuShim(template)
    }
    static setApplicationMenu(menu) {
      appMenu = menu
      bridge.onMenuChanged?.()
    }
    static getApplicationMenu() {
      return appMenu
    }
    append(item) {
      this.items.push(item instanceof MenuItemShim ? item : new MenuItemShim(item))
    }
    insert(pos, item) {
      this.items.splice(pos, 0, item instanceof MenuItemShim ? item : new MenuItemShim(item))
    }
    popup(options = {}) {
      registerPopupMenu(this.items, options)
    }
    closePopup() {}
    getMenuItemById(id) {
      const find = (items) => {
        for (const item of items ?? []) {
          if (item.id === id) return item
          if (item.submenu) {
            const sub = find(Array.isArray(item.submenu) ? item.submenu : item.submenu.items)
            if (sub) return sub
          }
        }
        return null
      }
      return find(this.items)
    }
  }

  let clipText = ''
  const clipboard = {
    readText: () => clipText,
    writeText: (t) => {
      clipText = String(t ?? '')
    },
    readHTML: () => '',
    writeHTML() {},
    readImage: () => nativeImage.createEmpty(),
    writeImage() {},
    availableFormats: () => (clipText ? ['text/plain'] : []),
    clear: () => {
      clipText = ''
    },
  }

  const net = {
    fetch: (input, init) => globalThis.fetch(input, init),
    isOnline: () => true,
  }

  const webContents = {
    getAllWebContents: () => Array.from(allWebContents.values()).filter((w) => !w.isDestroyed()),
    fromId: (id) => allWebContents.get(id) ?? null,
    getFocusedWebContents: () => allWebContents.get(1) ?? null,
  }

  const desktopCapturer = {
    getSources: async () => [],
  }

  const globalShortcut = {
    register: () => true,
    unregister() {},
    unregisterAll() {},
    isRegistered: () => false,
  }

  const systemPreferences = {
    getMediaAccessStatus: () => 'granted',
    askForMediaAccess: async () => true,
    isTrustedAccessibilityClient: () => true,
  }

  const autoUpdater = Object.assign(new EventEmitter(), {
    setFeedURL() {},
    checkForUpdates() {},
    quitAndInstall() {},
  })

  class NotificationShim extends EventEmitter {
    static isSupported = () => false
    show() {}
    close() {}
  }

  const electronModule = {
    app,
    BrowserWindow: BrowserWindowShim,
    WebContentsView: WebContentsViewShim,
    webContents,
    ipcMain,
    dialog,
    shell,
    Menu: MenuShim,
    MenuItem: MenuItemShim,
    nativeImage,
    nativeTheme,
    screen,
    session,
    protocol,
    clipboard,
    net,
    desktopCapturer,
    globalShortcut,
    systemPreferences,
    autoUpdater,
    Notification: NotificationShim,
  }

  function getShellWindow() {
    return Array.from(allWindows)[0] ?? null
  }

  function snapshotViews() {
    const win = getShellWindow()
    if (!win) return []
    const token = getAuthToken()
    return win.contentView.children
      .filter((v) => v && v.webContents && !v.webContents.isDestroyed())
      .map((v) => {
        let url = v.webContents.getURL()
        if (url && !url.includes('wcId=')) {
          const sep = url.includes('?') ? '&' : '?'
          url = `${url}${sep}wcId=${v.webContents.id}&token=${encodeURIComponent(token)}`
        }
        return {
          wcId: v.webContents.id,
          url,
          visible: v.getVisible(),
          bounds: v.getBounds(),
        }
      })
  }

  async function dispatchInvoke(wcId, channel, args) {
    const handler = ipcHandlers.get(channel)
    if (!handler) {
      throw new Error(`No IPC handler registered for channel: ${channel}`)
    }
    const sender = allWebContents.get(wcId) ?? allWebContents.get(1)
    const event = {
      sender,
      senderFrame: sender?.mainFrame,
      frameId: wcId,
      processId: process.pid,
    }
    return await handler(event, ...args)
  }

  function dispatchSend(wcId, channel, args) {
    const sender = allWebContents.get(wcId) ?? allWebContents.get(1)
    const event = {
      sender,
      senderFrame: sender?.mainFrame,
      frameId: wcId,
      processId: process.pid,
      returnValue: undefined,
      reply(replyChannel, ...replyArgs) {
        sender?.send(replyChannel, ...replyArgs)
      },
    }
    ipcListeners.emit(channel, event, ...args)
    return event.returnValue
  }

  function notifyViewLifecycle(wcId, eventName) {
    const wc = allWebContents.get(wcId)
    if (!wc || wc.isDestroyed()) return
    wc.emit(eventName)
  }

  function updateShellViewport(width, height) {
    const win = getShellWindow()
    if (!win || win.isDestroyed()) return
    if (width > 0 && height > 0) {
      win._bounds.width = Math.round(width)
      win._bounds.height = Math.round(height)
      win.emit('resize')
    }
  }

  function parseAccelerator(accel) {
    if (!accel || typeof accel !== 'string') return null
    const parts = accel
      .split('+')
      .map((s) => s.trim())
      .filter(Boolean)
    if (parts.length === 0) return null
    const isMac = process.platform === 'darwin'
    const spec = { ctrl: false, shift: false, alt: false, meta: false, key: '' }
    for (let i = 0; i < parts.length; i++) {
      const raw = parts[i]
      const lower = raw.toLowerCase()
      if (i < parts.length - 1) {
        if (lower === 'cmdorctrl' || lower === 'commandorcontrol') {
          if (isMac) spec.meta = true
          else spec.ctrl = true
        } else if (lower === 'ctrl' || lower === 'control') {
          spec.ctrl = true
        } else if (lower === 'cmd' || lower === 'command' || lower === 'meta' || lower === 'super') {
          spec.meta = true
        } else if (lower === 'shift') {
          spec.shift = true
        } else if (lower === 'alt' || lower === 'option') {
          spec.alt = true
        }
      } else {
        if (lower === 'plus') spec.key = '+'
        else if (lower === 'minus') spec.key = '-'
        else if (lower === 'equal' || lower === '=') spec.key = '='
        else if (lower === 'comma') spec.key = ','
        else if (lower === 'space') spec.key = ' '
        else if (lower === 'esc') spec.key = 'escape'
        else spec.key = lower
      }
    }
    return spec.key ? spec : null
  }

  function matchAccelerator(spec, input) {
    if (!spec || !input) return false
    if (Boolean(spec.ctrl) !== Boolean(input.control)) return false
    if (Boolean(spec.alt) !== Boolean(input.alt)) return false
    if (Boolean(spec.meta) !== Boolean(input.meta)) return false
    const keyLower = String(input.key || '').toLowerCase()
    const code = String(input.code || '')
    // Handle '=' / '+' equivalence when Shift is or isn't held
    if (spec.key === '=' || spec.key === '+') {
      if (keyLower !== '=' && keyLower !== '+' && code !== 'Equal' && code !== 'NumpadAdd') return false
      return Boolean(spec.shift) === Boolean(input.shift) || (spec.key === '+' && keyLower === '+')
    }
    if (spec.key === '-') {
      if (keyLower !== '-' && keyLower !== '_' && code !== 'Minus' && code !== 'NumpadSubtract') return false
      return Boolean(spec.shift) === Boolean(input.shift)
    }
    if (spec.key === ',') {
      if (keyLower !== ',' && code !== 'Comma') return false
      return Boolean(spec.shift) === Boolean(input.shift)
    }
    if (Boolean(spec.shift) !== Boolean(input.shift)) return false
    if (keyLower === spec.key) return true
    if (spec.key.length === 1 && /^[a-z]$/.test(spec.key) && code === `Key${spec.key.toUpperCase()}`) {
      return true
    }
    if (spec.key.length === 1 && /^[0-9]$/.test(spec.key) && code === `Digit${spec.key}`) {
      return true
    }
    return false
  }

  function collectMenuItems(items, out = []) {
    for (const item of items ?? []) {
      if (!item || item.visible === false || item.enabled === false) continue
      if (item.accelerator) {
        const spec = parseAccelerator(item.accelerator)
        if (spec) out.push({ item, spec })
      }
      if (item.submenu) {
        const sub = Array.isArray(item.submenu) ? item.submenu : item.submenu.items
        collectMenuItems(sub, out)
      }
    }
    return out
  }

  function listMenuAccelerators() {
    if (!appMenu) return []
    return collectMenuItems(appMenu.items).map(({ spec }) => spec)
  }

  function dispatchKeyInput(wcId, input) {
    const wc = allWebContents.get(wcId) ?? allWebContents.get(1)
    if (!wc || wc.isDestroyed()) return false
    // 1. Give Electron's `before-input-event` listeners first crack (installTabKeys: Ctrl+Tab, Ctrl+F4)
    let prevented = false
    const ev = {
      preventDefault() {
        prevented = true
      },
    }
    wc.emit('before-input-event', ev, input)
    if (prevented) return true

    // 2. Match against the active application menu accelerators
    if (input.type === 'keyDown' && appMenu) {
      const entries = collectMenuItems(appMenu.items)
      for (const { item, spec } of entries) {
        if (matchAccelerator(spec, input)) {
          if (typeof item.click === 'function') {
            item.click(item, getShellWindow(), undefined)
            return true
          }
          if (item.role === 'close') {
            getShellWindow()?.close()
            return true
          }
        }
      }
    }
    return false
  }

  function emitSecondInstance(paths) {
    const clean = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p.length > 0) : []
    app.emit('second-instance', {}, ['Goffice.exe', ...clean], process.cwd(), {
      launchPaths: clean,
    })
  }

  return {
    electronModule,
    dispatchInvoke,
    dispatchSend,
    dispatchKeyInput,
    listMenuAccelerators,
    emitSecondInstance,
    notifyViewLifecycle,
    snapshotViews,
    updateShellViewport,
    getShellWindow,
    ipcHandlers,
  }
}
