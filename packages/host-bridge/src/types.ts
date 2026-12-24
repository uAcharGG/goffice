/**
 * Shell-agnostic host abstraction contract for Goffice.
 *
 * Every OS / desktop-shell capability (window chrome, taskbar icon/AppId,
 * native file dialogs, external links, headless HTML->PDF rendering,
 * runtime paths, and Core Sidecar RPC) goes through this interface so
 * Electron and Tauri v2 (WebView2) shells stay interchangeable.
 */

export type HostKind = 'electron' | 'tauri-webview2' | 'web-daemon'

export interface HostRuntimeInfo {
  readonly kind: HostKind
  readonly appName: string
  readonly appId: string
  readonly version: string
  readonly platform: 'win32' | 'darwin' | 'linux'
  readonly arch: string
  readonly isPackaged: boolean
  readonly resourcesDir: string
  readonly userDataDir: string
}

export interface FileFilter {
  readonly name: string
  readonly extensions: readonly string[]
}

export interface OpenDialogOptions {
  readonly title?: string
  readonly defaultPath?: string
  readonly filters?: readonly FileFilter[]
  readonly multiSelect?: boolean
  readonly directory?: boolean
}

export interface SaveDialogOptions {
  readonly title?: string
  readonly defaultPath?: string
  readonly filters?: readonly FileFilter[]
}

export interface PrintToPdfOptions {
  readonly html: string
  /** Page width in inches (default 8.5 / Letter or CSS @page) */
  readonly pageWidthIn?: number
  /** Page height in inches */
  readonly pageHeightIn?: number
  readonly preferCssPageSize?: boolean
  readonly printBackground?: boolean
  readonly landscape?: boolean
  readonly marginIn?: {
    readonly top?: number
    readonly right?: number
    readonly bottom?: number
    readonly left?: number
  }
  readonly timeoutMs?: number
}

export interface HostDialogService {
  showOpenDialog(options: OpenDialogOptions): Promise<string[] | null>
  showSaveDialog(options: SaveDialogOptions): Promise<string | null>
}

export interface HostShellService {
  /** Open a validated external http/https/mailto URL in the system handler */
  openExternal(url: string): Promise<boolean>
  /** Reveal a file in Explorer / Finder */
  showItemInFolder(filePath: string): Promise<void>
}

export interface HostPrintService {
  /**
   * Render self-contained HTML into a vector PDF buffer (preserving selectable
   * text and clickable <a> link annotations).
   * - Electron adapter: hidden BrowserWindow + webContents.printToPDF
   * - Tauri v2 Windows adapter: WebView2 / Edge CDP Page.printToPDF
   */
  htmlToPdf(options: PrintToPdfOptions): Promise<Uint8Array>
}

export interface HostWindowService {
  setTitle(title: string): void
  setIcon(iconPath: string): void
  minimize(): void
  toggleMaximize(): void
  close(): void
}

export interface HostBridge {
  readonly runtime: HostRuntimeInfo
  readonly window: HostWindowService
  readonly dialogs: HostDialogService
  readonly shell: HostShellService
  readonly print: HostPrintService
}

/** Shared URL safety gate (mirrors @genoffice/electron-utils safeExternalUrl) */
export function isAllowedExternalUrl(raw: string, allowMailto = false): boolean {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return true
    if (allowMailto && parsed.protocol === 'mailto:') return true
    return false
  } catch {
    return false
  }
}
