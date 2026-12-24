import {
  isAllowedExternalUrl,
  type HostBridge,
  type HostRuntimeInfo,
  type OpenDialogOptions,
  type PrintToPdfOptions,
  type SaveDialogOptions,
} from './types'

/**
 * Minimal structural subset of Electron APIs needed by the adapter.
 * Injected by the shell main process so `@genoffice/host-bridge` stays free of
 * runtime Electron imports and remains unit-testable in plain Node.
 */
export interface ElectronHostDeps {
  runtime: Omit<HostRuntimeInfo, 'kind'>
  openExternal(url: string): Promise<void>
  showItemInFolder(filePath: string): void
  showOpenDialog(options: OpenDialogOptions): Promise<string[] | null>
  showSaveDialog(options: SaveDialogOptions): Promise<string | null>
  printHtmlToPdf(options: PrintToPdfOptions): Promise<Uint8Array>
  windowActions: {
    setTitle(title: string): void
    setIcon(iconPath: string): void
    minimize(): void
    toggleMaximize(): void
    close(): void
  }
}

export function createElectronHostBridge(deps: ElectronHostDeps): HostBridge {
  return {
    runtime: { ...deps.runtime, kind: 'electron' },
    window: deps.windowActions,
    dialogs: {
      showOpenDialog: (options) => deps.showOpenDialog(options),
      showSaveDialog: (options) => deps.showSaveDialog(options),
    },
    shell: {
      async openExternal(url: string): Promise<boolean> {
        if (!isAllowedExternalUrl(url, true)) return false
        await deps.openExternal(url)
        return true
      },
      async showItemInFolder(filePath: string): Promise<void> {
        deps.showItemInFolder(filePath)
      },
    },
    print: {
      htmlToPdf: (options) => deps.printHtmlToPdf(options),
    },
  }
}
