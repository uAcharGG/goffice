import { describe, expect, it, vi } from 'vitest'
import { CORE_PROTOCOL_VERSION, createCoreRequest, isAllowedExternalUrl } from '../src/index'
import { createElectronHostBridge } from '../src/electron-adapter'
import { createTauriHostBridge } from '../src/tauri-adapter'

describe('@genoffice/host-bridge', () => {
  it('blocks unsafe external URL schemes', () => {
    expect(isAllowedExternalUrl('https://example.com')).toBe(true)
    expect(isAllowedExternalUrl('http://localhost:3093')).toBe(true)
    expect(isAllowedExternalUrl('mailto:user@example.com', true)).toBe(true)
    expect(isAllowedExternalUrl('mailto:user@example.com', false)).toBe(false)
    expect(isAllowedExternalUrl('file:///C:/Windows/System32/cmd.exe', true)).toBe(false)
    expect(isAllowedExternalUrl('javascript:alert(1)', true)).toBe(false)
  })

  it('builds versioned Core Service RPC requests', () => {
    const req = createCoreRequest('r-1', 'core.info', { verbose: true })
    expect(req).toEqual({
      version: CORE_PROTOCOL_VERSION,
      id: 'r-1',
      method: 'core.info',
      params: { verbose: true },
    })
  })

  it('enforces URL allowlist in both Electron and Tauri adapters', async () => {
    const openExternal = vi.fn(async () => {})
    const electronHost = createElectronHostBridge({
      runtime: {
        appName: 'Goffice',
        appId: 'com.goffice.app',
        version: '0.15.0',
        platform: 'win32',
        arch: 'x64',
        isPackaged: false,
        resourcesDir: 'D:/Pro/genoffice',
        userDataDir: 'D:/tmp',
      },
      openExternal,
      showItemInFolder: vi.fn(),
      showOpenDialog: vi.fn(async () => null),
      showSaveDialog: vi.fn(async () => null),
      printHtmlToPdf: vi.fn(async () => new Uint8Array([37, 80, 68, 70])),
      windowActions: {
        setTitle: vi.fn(),
        setIcon: vi.fn(),
        minimize: vi.fn(),
        toggleMaximize: vi.fn(),
        close: vi.fn(),
      },
    })

    expect(await electronHost.shell.openExternal('file:///etc/passwd')).toBe(false)
    expect(openExternal).not.toHaveBeenCalled()
    expect(await electronHost.shell.openExternal('https://example.com')).toBe(true)
    expect(openExternal).toHaveBeenCalledWith('https://example.com')

    const invoke = vi.fn(async () => [37, 80, 68, 70])
    const tauriHost = createTauriHostBridge(invoke as any, {
      appName: 'Goffice',
      appId: 'com.goffice.app',
      version: '0.15.0',
      platform: 'win32',
      arch: 'x64',
      isPackaged: false,
      resourcesDir: 'D:/Pro/genoffice',
      userDataDir: 'D:/tmp',
    })
    expect(await tauriHost.shell.openExternal('javascript:void(0)')).toBe(false)
    const pdf = await tauriHost.print.htmlToPdf({ html: '<h1>Goffice</h1>' })
    expect(Array.from(pdf)).toEqual([37, 80, 68, 70])
  })
})
