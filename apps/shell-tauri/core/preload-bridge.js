/**
 * Browser-side Electron Preload Bridge injected into Goffice Shell and every
 * editor view when hosted inside Tauri v2 (Windows WebView2).
 *
 * Exposes `window.__gofficeRequire('electron')` (contextBridge, ipcRenderer,
 * webFrame, webUtils), manages multi-tab editor iframes on wcId=1, renders
 * popup menus, and bridges window resize / drag / controls to Tauri v2.
 */
;(function () {
  if (window.__gofficeBridgeInstalled) return
  window.__gofficeBridgeInstalled = true

  const params = new URLSearchParams(window.location.search)
  const WC_ID = Number(params.get('wcId')) || 1
  const TOKEN =
    params.get('token') ||
    (document.cookie.match(/(?:^|;\s*)goffice_token=([^;]+)/) || [])[1] ||
    ''

  const BIN_TAG = '__goffice_bin__'
  const ERR_TAG = '__goffice_err__'

  function uint8ToBase64(bytes) {
    let bin = ''
    const chunk = 0x8000
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
    }
    return btoa(bin)
  }

  function base64ToUint8(b64) {
    const bin = atob(b64)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  }

  function encodePayload(value) {
    if (value === null || value === undefined) return value
    const t = typeof value
    if (t === 'string' || t === 'number' || t === 'boolean') return value
    if (t === 'bigint') return Number(value)
    if (t === 'function' || t === 'symbol') return undefined
    if (value instanceof Uint8Array) {
      return { [BIN_TAG]: 'u8', b64: uint8ToBase64(value) }
    }
    if (ArrayBuffer.isView(value)) {
      return {
        [BIN_TAG]: 'u8',
        b64: uint8ToBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)),
      }
    }
    if (value instanceof ArrayBuffer) {
      return { [BIN_TAG]: 'ab', b64: uint8ToBase64(new Uint8Array(value)) }
    }
    if (value instanceof Error) {
      return { [ERR_TAG]: true, name: value.name, message: value.message }
    }
    if (value instanceof Date) return value.toISOString()
    if (Array.isArray(value)) return value.map(encodePayload)
    if (value instanceof Map) {
      const out = {}
      value.forEach((v, k) => {
        out[String(k)] = encodePayload(v)
      })
      return out
    }
    if (value instanceof Set) return Array.from(value, encodePayload)
    const out = {}
    for (const key of Object.keys(value)) {
      const enc = encodePayload(value[key])
      if (enc !== undefined) out[key] = enc
    }
    return out
  }

  function decodePayload(value) {
    if (value === null || value === undefined || typeof value !== 'object') return value
    if (Array.isArray(value)) return value.map(decodePayload)
    if (typeof value[BIN_TAG] === 'string' && typeof value.b64 === 'string') {
      const u8 = base64ToUint8(value.b64)
      return value[BIN_TAG] === 'ab' ? u8.buffer : u8
    }
    if (value[ERR_TAG]) {
      const err = new Error(String(value.message || 'Error'))
      if (value.name) err.name = String(value.name)
      return err
    }
    const out = {}
    for (const key of Object.keys(value)) out[key] = decodePayload(value[key])
    return out
  }

  const listeners = new Map()

  function emitIpc(channel, args) {
    const set = listeners.get(channel)
    if (!set) return
    const fakeEvent = { senderId: 0 }
    for (const fn of Array.from(set)) {
      try {
        fn(fakeEvent, ...args)
      } catch (err) {
        console.error('[goffice-bridge] listener error on', channel, err)
      }
    }
  }

  const ipcRenderer = {
    async invoke(channel, ...args) {
      const resp = await fetch('/api/ipc/invoke', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goffice-Token': TOKEN,
        },
        body: JSON.stringify({ wcId: WC_ID, channel, args: encodePayload(args) }),
      })
      if (!resp.ok) throw new Error(`IPC HTTP ${resp.status} on ${channel}`)
      const data = await resp.json()
      if (!data.ok) throw new Error(data.error || `IPC failed on ${channel}`)
      return decodePayload(data.result)
    },
    send(channel, ...args) {
      void fetch('/api/ipc/send', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goffice-Token': TOKEN,
        },
        body: JSON.stringify({ wcId: WC_ID, channel, args: encodePayload(args) }),
      }).catch(() => {})
    },
    sendSync(channel, ...args) {
      try {
        const xhr = new XMLHttpRequest()
        xhr.open('POST', '/api/ipc/send', false)
        xhr.setRequestHeader('Content-Type', 'application/json')
        xhr.setRequestHeader('X-Goffice-Token', TOKEN)
        xhr.send(JSON.stringify({ wcId: WC_ID, channel, args: encodePayload(args) }))
        if (xhr.status === 200) {
          const parsed = JSON.parse(xhr.responseText)
          return decodePayload(parsed.returnValue)
        }
      } catch {}
      return undefined
    },
    on(channel, fn) {
      let set = listeners.get(channel)
      if (!set) {
        set = new Set()
        listeners.set(channel, set)
      }
      set.add(fn)
      return ipcRenderer
    },
    once(channel, fn) {
      const wrap = (ev, ...args) => {
        ipcRenderer.removeListener(channel, wrap)
        fn(ev, ...args)
      }
      return ipcRenderer.on(channel, wrap)
    },
    removeListener(channel, fn) {
      const set = listeners.get(channel)
      if (set) set.delete(fn)
      return ipcRenderer
    },
    off(channel, fn) {
      return ipcRenderer.removeListener(channel, fn)
    },
    removeAllListeners(channel) {
      if (channel) listeners.delete(channel)
      else listeners.clear()
      return ipcRenderer
    },
    listenerCount(channel) {
      const set = listeners.get(channel)
      return set ? set.size : 0
    },
  }

  const contextBridge = {
    exposeInMainWorld(apiKey, api) {
      window[apiKey] = api
    },
  }

  let currentZoom = 1
  const webFrame = {
    setZoomFactor(f) {
      currentZoom = Number(f) || 1
      if (document.documentElement) document.documentElement.style.zoom = String(currentZoom)
    },
    getZoomFactor() {
      return currentZoom
    },
    setZoomLevel() {},
    getZoomLevel() {
      return 0
    },
    setVisualZoomLevelLimits() {},
    isWordMisspelled() {
      return false
    },
    getWordSuggestions() {
      return []
    },
    setSpellCheckProvider() {},
  }

  const webUtils = {
    getPathForFile(file) {
      return (file && file.path) || ''
    },
  }

  const electronShim = { contextBridge, ipcRenderer, webFrame, webUtils }

  window.__gofficeRequire = function (modName) {
    if (modName === 'electron') return electronShim
    throw new Error(`Unsupported preload require: ${modName}`)
  }

  // ---- Transparent custom-protocol bridge (6 Goffice schemes -> /protocol/<scheme>/...) ----
  const CUSTOM_SCHEME_RE =
    /^(genoffice-docx-media|genoffice-slide-media|html-preview|html-asset|md-asset|md-remote):\/\/(.*)$/i

  function rewriteCustomUrl(value) {
    if (typeof value !== 'string') return value
    const m = CUSTOM_SCHEME_RE.exec(value)
    if (!m) return value
    return `${window.location.origin}/protocol/${m[1].toLowerCase()}/${m[2]}`
  }

  const origFetch = window.fetch.bind(window)
  window.fetch = function (input, init) {
    if (typeof input === 'string') {
      return origFetch(rewriteCustomUrl(input), init)
    }
    if (input instanceof URL) {
      const next = rewriteCustomUrl(input.href)
      if (next !== input.href) return origFetch(next, init)
    }
    return origFetch(input, init)
  }

  const origXhrOpen = XMLHttpRequest.prototype.open
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    return origXhrOpen.call(this, method, typeof url === 'string' ? rewriteCustomUrl(url) : url, ...rest)
  }

  const origSetAttr = Element.prototype.setAttribute
  Element.prototype.setAttribute = function (name, value) {
    if ((name === 'src' || name === 'href') && typeof value === 'string') {
      return origSetAttr.call(this, name, rewriteCustomUrl(value))
    }
    return origSetAttr.call(this, name, value)
  }

  for (const Ctor of [
    window.HTMLImageElement,
    window.HTMLIFrameElement,
    window.HTMLSourceElement,
    window.HTMLVideoElement,
    window.HTMLAudioElement,
  ]) {
    if (!Ctor || !Ctor.prototype) continue
    const desc = Object.getOwnPropertyDescriptor(Ctor.prototype, 'src')
    if (desc && desc.set) {
      Object.defineProperty(Ctor.prototype, 'src', {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set(v) {
          desc.set.call(this, typeof v === 'string' ? rewriteCustomUrl(v) : v)
        },
      })
    }
  }

  function rewriteNodeCustomUrls(node) {
    if (!node || node.nodeType !== 1) return
    const src = node.getAttribute && node.getAttribute('src')
    if (src && CUSTOM_SCHEME_RE.test(src)) {
      origSetAttr.call(node, 'src', rewriteCustomUrl(src))
    }
    if (node.querySelectorAll) {
      const els = node.querySelectorAll('[src]')
      for (let i = 0; i < els.length; i++) {
        const s = els[i].getAttribute('src')
        if (s && CUSTOM_SCHEME_RE.test(s)) {
          origSetAttr.call(els[i], 'src', rewriteCustomUrl(s))
        }
      }
    }
  }

  window.addEventListener('DOMContentLoaded', () => {
    if (!document.body) return
    rewriteNodeCustomUrls(document.body)
    const mo = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'childList') {
          for (const n of m.addedNodes) rewriteNodeCustomUrls(n)
        } else if (m.type === 'attributes' && m.attributeName === 'src') {
          rewriteNodeCustomUrls(m.target)
        }
      }
    })
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] })
  })

  // ---- Multi-tab iframe host + popup menu renderer (only on shell window wcId=1) ----
  const viewFrames = new Map()
  let viewsHost = null

  function ensureViewsHost() {
    if (viewsHost && viewsHost.isConnected) return viewsHost
    viewsHost = document.createElement('div')
    viewsHost.id = '__goffice-views-host'
    viewsHost.style.cssText =
      'position:fixed;inset:0;pointer-events:none;z-index:20;overflow:hidden;'
    document.body.appendChild(viewsHost)
    return viewsHost
  }

  function syncViews(views) {
    if (WC_ID !== 1 || !document.body) return
    const host = ensureViewsHost()
    const liveIds = new Set(views.map((v) => v.wcId))

    for (const [id, iframe] of viewFrames.entries()) {
      if (!liveIds.has(id)) {
        iframe.remove()
        viewFrames.delete(id)
      }
    }

    for (const v of views) {
      let iframe = viewFrames.get(v.wcId)
      if (!iframe) {
        iframe = document.createElement('iframe')
        iframe.dataset.wcId = String(v.wcId)
        iframe.style.cssText =
          'position:fixed;border:0;background:transparent;pointer-events:auto;'
        iframe.setAttribute('allow', 'clipboard-read; clipboard-write; microphone')
        iframe.src = v.url
        host.appendChild(iframe)
        viewFrames.set(v.wcId, iframe)
      } else if (v.url && iframe.src !== v.url) {
        iframe.src = v.url
      }
      const b = v.bounds || { x: 0, y: 38, width: window.innerWidth, height: window.innerHeight - 38 }
      iframe.style.left = `${b.x}px`
      iframe.style.top = `${b.y}px`
      iframe.style.width = `${b.width}px`
      iframe.style.height = `${b.height}px`
      iframe.style.display = v.visible ? 'block' : 'none'
    }
  }

  let activeMenuEl = null
  function closePopupMenu() {
    if (activeMenuEl) {
      activeMenuEl.remove()
      activeMenuEl = null
    }
  }

  function renderPopupMenu(msg) {
    closePopupMenu()
    if (!document.body || !Array.isArray(msg.items) || msg.items.length === 0) return

    const overlay = document.createElement('div')
    overlay.style.cssText =
      'position:fixed;inset:0;z-index:99999;background:transparent;'
    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay) closePopupMenu()
    })

    const makePanel = () => {
      const el = document.createElement('div')
      el.style.cssText =
        'position:fixed;min-width:196px;max-width:300px;max-height:75vh;overflow-y:auto;padding:5px;border-radius:10px;' +
        'background:var(--surface, #1e1e22);color:var(--text, #f4f4f6);' +
        'border:1px solid var(--border, rgba(255,255,255,0.12));' +
        'box-shadow:0 12px 32px rgba(0,0,0,0.38);font-size:13px;' +
        'display:flex;flex-direction:column;gap:2px;user-select:none;'
      return el
    }

    const panel = makePanel()
    let openSubPanel = null
    const closeSubPanel = () => {
      if (openSubPanel) {
        openSubPanel.remove()
        openSubPanel = null
      }
    }

    const buildItems = (container, items, isRoot) => {
      for (const item of items) {
        if (item.type === 'separator') {
          const sep = document.createElement('div')
          sep.style.cssText = 'height:1px;margin:4px 6px;background:var(--border, rgba(255,255,255,0.1));'
          container.appendChild(sep)
          continue
        }
        const hasSub = Array.isArray(item.submenu) && item.submenu.length > 0
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.disabled = !item.enabled
        btn.style.cssText =
          'display:flex;align-items:center;gap:8px;width:100%;padding:6px 10px;' +
          'border:0;border-radius:6px;background:transparent;color:inherit;' +
          'font:inherit;text-align:left;cursor:pointer;opacity:' +
          (item.enabled ? '1' : '0.45')
        btn.addEventListener('mouseenter', () => {
          if (item.enabled) btn.style.background = 'var(--hover, rgba(255,255,255,0.08))'
          if (isRoot) {
            closeSubPanel()
            if (hasSub && item.enabled) {
              const sub = makePanel()
              buildItems(sub, item.submenu, false)
              overlay.appendChild(sub)
              const bRect = btn.getBoundingClientRect()
              const sRect = sub.getBoundingClientRect()
              const sx =
                bRect.right + sRect.width + 8 <= window.innerWidth
                  ? bRect.right + 2
                  : Math.max(8, bRect.left - sRect.width - 2)
              const sy = Math.min(Math.max(8, bRect.top - 4), Math.max(8, window.innerHeight - sRect.height - 8))
              sub.style.left = `${sx}px`
              sub.style.top = `${sy}px`
              openSubPanel = sub
            }
          }
        })
        btn.addEventListener('mouseleave', () => {
          btn.style.background = 'transparent'
        })
        if (item.icon) {
          const img = document.createElement('img')
          img.src = item.icon
          img.style.cssText = 'width:16px;height:16px;flex-shrink:0;'
          btn.appendChild(img)
        } else if (item.checked) {
          const chk = document.createElement('span')
          chk.textContent = '✓'
          chk.style.cssText = 'width:14px;display:inline-block;text-align:center;'
          btn.appendChild(chk)
        }
        const lbl = document.createElement('span')
        lbl.textContent = item.label
        lbl.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;'
        btn.appendChild(lbl)
        if (hasSub) {
          const arrow = document.createElement('span')
          arrow.textContent = '›'
          arrow.style.cssText = 'font-size:14px;opacity:0.6;margin-left:8px;'
          btn.appendChild(arrow)
        } else if (item.accelerator) {
          const acc = document.createElement('span')
          const isMac = navigator.platform.toLowerCase().includes('mac')
          acc.textContent = String(item.accelerator)
            .replace(/CmdOrCtrl/gi, isMac ? '⌘' : 'Ctrl')
            .replace(/CommandOrControl/gi, isMac ? '⌘' : 'Ctrl')
          acc.style.cssText = 'font-size:11px;opacity:0.55;margin-left:10px;'
          btn.appendChild(acc)
        }
        btn.addEventListener('click', () => {
          if (hasSub) return
          closePopupMenu()
          void fetch('/api/menu/click', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Goffice-Token': TOKEN },
            body: JSON.stringify({ id: item.id }),
          })
        })
        container.appendChild(btn)
      }
    }

    buildItems(panel, msg.items, true)
    overlay.appendChild(panel)
    document.body.appendChild(overlay)

    const rect = panel.getBoundingClientRect()
    const x = Math.min(Math.max(8, msg.x ?? 12), Math.max(8, window.innerWidth - rect.width - 8))
    const y = Math.min(Math.max(8, msg.y ?? 42), Math.max(8, window.innerHeight - rect.height - 8))
    panel.style.left = `${x}px`
    panel.style.top = `${y}px`
    activeMenuEl = overlay
  }

  // ---- Unified application-menu & tab keyboard accelerator bridge ----
  let activeAccelerators = []

  function matchesSpec(spec, e) {
    if (Boolean(spec.ctrl) !== e.ctrlKey) return false
    if (Boolean(spec.alt) !== e.altKey) return false
    if (Boolean(spec.meta) !== e.metaKey) return false
    const keyLower = String(e.key || '').toLowerCase()
    const code = String(e.code || '')
    if (spec.key === '=' || spec.key === '+') {
      if (keyLower !== '=' && keyLower !== '+' && code !== 'Equal' && code !== 'NumpadAdd') return false
      return Boolean(spec.shift) === e.shiftKey || (spec.key === '+' && keyLower === '+')
    }
    if (spec.key === '-') {
      if (keyLower !== '-' && keyLower !== '_' && code !== 'Minus' && code !== 'NumpadSubtract') return false
      return Boolean(spec.shift) === e.shiftKey
    }
    if (spec.key === ',') {
      if (keyLower !== ',' && keyLower !== '，' && code !== 'Comma') return false
      return Boolean(spec.shift) === e.shiftKey
    }
    if (Boolean(spec.shift) !== e.shiftKey) return false
    if (keyLower === spec.key) return true
    if (spec.key.length === 1 && /^[a-z]$/.test(spec.key) && code === `Key${spec.key.toUpperCase()}`) {
      return true
    }
    if (spec.key.length === 1 && /^[0-9]$/.test(spec.key) && code === `Digit${spec.key}`) {
      return true
    }
    return false
  }

  function isAppCaptureChord(e) {
    // Tab navigation & close (Ctrl+Tab, Ctrl+Shift+Tab, Ctrl+F4)
    if (e.ctrlKey && !e.metaKey && !e.altKey && (e.code === 'Tab' || (e.code === 'F4' && !e.shiftKey))) {
      return true
    }
    // Global UI zoom (Ctrl+Alt+= / Ctrl+Alt+- / Ctrl+Alt+0)
    if (e.ctrlKey && e.altKey && !e.metaKey && (e.code === 'Equal' || e.code === 'Minus' || e.code === 'Digit0' || e.key === '=' || e.key === '+' || e.key === '-' || e.key === '0')) {
      return true
    }
    // F1 Help
    if (!e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && e.key === 'F1') {
      return true
    }
    // Suite Settings (Alt+,) — conflict-free with Windows Chinese IMEs
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      const k = String(e.key || '').toLowerCase()
      const c = String(e.code || '')
      if (k === ',' || k === '，' || c === 'Comma') return true
    }
    // App-level File/Tab/Settings chords (Ctrl+N, Ctrl+Shift+N, Ctrl+O, Ctrl+Shift+O, Ctrl+W, Ctrl+,, Ctrl+Shift+H)
    if (e.ctrlKey && !e.metaKey && !e.altKey) {
      const k = String(e.key || '').toLowerCase()
      const c = String(e.code || '')
      if (k === 'w' || c === 'KeyW' || k === ',' || k === '，' || c === 'Comma') return !e.shiftKey
      if (k === 'n' || c === 'KeyN' || k === 'o' || c === 'KeyO') return true
      if ((k === 'h' || c === 'KeyH') && e.shiftKey) return true
    }
    return false
  }

  function sendKeyToCore(e) {
    void fetch('/api/key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goffice-Token': TOKEN },
      body: JSON.stringify({
        wcId: WC_ID,
        input: {
          type: 'keyDown',
          key: e.key,
          code: e.code,
          control: e.ctrlKey,
          shift: e.shiftKey,
          alt: e.altKey,
          meta: e.metaKey,
        },
      }),
    }).catch(() => {})
  }

  // Tier 1 (capture): global tab / window / app shortcuts always win over WebView2 defaults
  // Note: allow Ctrl/Alt chords through even if Chinese IME marks key='Process' (match via e.code).
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.isComposing && !e.ctrlKey && !e.metaKey && !e.altKey) return
      if (!isAppCaptureChord(e)) return
      const isComma = e.code === 'Comma' || e.key === ',' || e.key === '，'
      const isAlwaysCoreChord =
        (e.ctrlKey && !e.metaKey && !e.altKey && (e.code === 'Tab' || (e.code === 'F4' && !e.shiftKey) || (isComma && !e.shiftKey))) ||
        (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && isComma)
      const matchedMenu = activeAccelerators.some((spec) => matchesSpec(spec, e))
      if (!isAlwaysCoreChord && !matchedMenu) return
      e.preventDefault()
      e.stopPropagation()
      sendKeyToCore(e)
    },
    true,
  )

  // Tier 2 (bubble): document-level menu shortcuts (Ctrl+S, Ctrl+Shift+S, Ctrl+P, Ctrl+Z, Ctrl+Shift+Z, ...)
  // run only if the active editor did not already handle the key itself.
  // Also block raw WebView2 browser defaults (Save Page, View Source, Print Page, F5 Reload)
  // when unhandled so browser chrome never leaks into the desktop office suite.
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.defaultPrevented || e.isComposing) return
      if (activeAccelerators.some((spec) => matchesSpec(spec, e))) {
        e.preventDefault()
        sendKeyToCore(e)
        return
      }
      if (e.ctrlKey && !e.altKey && !e.metaKey) {
        const k = String(e.key || '').toLowerCase()
        if (k === 's' || k === 'p' || k === 'o' || k === 'u' || k === 'r' || k === 'g' || k === 'j') {
          e.preventDefault()
        }
      } else if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key === 'F5') {
        e.preventDefault()
      }
    },
    false,
  )

  // ---- WebSocket connection to Core Host ----
  let ws = null
  function connectWs() {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = `${proto}//${window.location.host}/ws?wcId=${WC_ID}&token=${encodeURIComponent(TOKEN)}`
    ws = new WebSocket(url)
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data)
        if (msg.type === 'ipc') {
          if (msg.channel === '__goffice:zoom') {
            webFrame.setZoomFactor(msg.args[0])
            return
          }
          if (msg.channel === '__goffice:reload') {
            window.location.reload()
            return
          }
          if (msg.channel === '__goffice:focus-view') {
            const target = viewFrames.get(msg.args[0])
            if (target && target.contentWindow) target.contentWindow.focus()
            return
          }
          if (msg.channel === '__goffice:eval') {
            const code = String(msg.args[0] || '')
            // Handle --ui-scale directly without new Function() so strict page CSP (script-src 'self') never blocks it.
            const scaleMatch = /setProperty\(['"]--ui-scale['"],\s*['"]([^'"]+)['"]\)/.exec(code)
            if (scaleMatch && document.documentElement) {
              document.documentElement.style.setProperty('--ui-scale', scaleMatch[1])
              return
            }
            try {
              new Function(code)()
            } catch {}
            return
          }
          emitIpc(msg.channel, decodePayload(msg.args || []))
        } else if (msg.type === 'views') {
          syncViews(msg.views || [])
        } else if (msg.type === 'popup-menu') {
          renderPopupMenu(msg)
        } else if (msg.type === 'accelerators') {
          activeAccelerators = Array.isArray(msg.list) ? msg.list : []
        }
      } catch (err) {
        console.error('[goffice-bridge] ws message error:', err)
      }
    }
    ws.onclose = () => {
      setTimeout(connectWs, 500)
    }
  }
  connectWs()

  function postLifecycle(event, extra = {}) {
    void fetch('/api/view/lifecycle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goffice-Token': TOKEN },
      body: JSON.stringify({ wcId: WC_ID, event, ...extra }),
    }).catch(() => {})
  }

  window.addEventListener('DOMContentLoaded', () => {
    postLifecycle('dom-ready')
    if (WC_ID === 1) {
      postLifecycle('resize', { width: window.innerWidth, height: window.innerHeight })
    }
  })

  window.addEventListener('load', () => {
    postLifecycle('did-finish-load')
    if (WC_ID === 1) {
      postLifecycle('resize', { width: window.innerWidth, height: window.innerHeight })
    }
  })

  if (WC_ID === 1) {
    let resizeTimer = null
    window.addEventListener('resize', () => {
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => {
        postLifecycle('resize', { width: window.innerWidth, height: window.innerHeight })
      }, 30)
    })
  }
})()
