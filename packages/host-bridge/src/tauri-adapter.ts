import {
  isAllowedExternalUrl,
  type HostBridge,
  type HostRuntimeInfo,
  type OpenDialogOptions,
  type PrintToPdfOptions,
  type SaveDialogOptions,
} from './types'

export type TauriInvoke = <T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>

/**
 * Renderer/front-end adapter backed by Tauri v2 Rust commands.
 * Matches the command surface exposed by `apps/shell-tauri`.
 */
export function createTauriHostBridge(
  invoke: TauriInvoke,
  runtime: Omit<HostRuntimeInfo, 'kind'>,
): HostBridge {
  return {
    runtime: { ...runtime, kind: 'tauri-webview2' },
    window: {
      setTitle: (title) => void invoke('host_window_set_title', { title }),
      setIcon: (iconPath) => void invoke('host_window_set_icon', { iconPath }),
      minimize: () => void invoke('host_window_minimize'),
      toggleMaximize: () => void invoke('host_window_toggle_maximize'),
      close: () => void invoke('host_window_close'),
    },
    dialogs: {
      showOpenDialog: (options: OpenDialogOptions) =>
        invoke<string[] | null>('host_dialog_open', { options }),
      showSaveDialog: (options: SaveDialogOptions) =>
        invoke<string | null>('host_dialog_save', { options }),
    },
    shell: {
      async openExternal(url: string): Promise<boolean> {
        if (!isAllowedExternalUrl(url, true)) return false
        await invoke('host_shell_open_external', { url })
        return true
      },
      async showItemInFolder(filePath: string): Promise<void> {
        await invoke('host_shell_reveal', { filePath })
      },
    },
    print: {
      async htmlToPdf(options: PrintToPdfOptions): Promise<Uint8Array> {
        const bytes = await invoke<number[]>('host_print_html_to_pdf', { options })
        return new Uint8Array(bytes)
      },
    },
  }
}
