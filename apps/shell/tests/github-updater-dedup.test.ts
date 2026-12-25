import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const showMessageBox = vi.hoisted(() => vi.fn())
const openExternal = vi.hoisted(() => vi.fn())
const publishExternalUpdateState = vi.hoisted(() => vi.fn())
const setExternalOpenForUpdate = vi.hoisted(() => vi.fn())
const appExit = vi.hoisted(() => vi.fn())

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getVersion: () => '1.0.2',
    getPath: () => 'D:\\tmp\\goffice-upd-test',
    once: vi.fn(),
    quit: vi.fn(),
    exit: appExit,
  },
  dialog: {
    showMessageBox,
  },
  shell: {
    openExternal,
    showItemInFolder: vi.fn(),
  },
}))

vi.mock('node:fs', () => ({
  createWriteStream: vi.fn(() => ({
    write: vi.fn(),
    end: vi.fn((cb?: () => void) => cb?.()),
    destroy: vi.fn(),
    on: vi.fn(),
  })),
  existsSync: vi.fn(() => false),
  mkdirSync: vi.fn(),
  readFileSync: vi.fn(() => ''),
  renameSync: vi.fn(),
  unlinkSync: vi.fn(),
}))

vi.mock('electron-updater', () => ({
  autoUpdater: { on: vi.fn() },
  CancellationToken: class {},
}))

vi.mock('../src/main/update-window', () => ({
  clearUpdateState: vi.fn(),
  closeUpdateWindow: vi.fn(),
  isUpdateWindowOpen: () => false,
  publishExternalUpdateState,
  pushUpdateState: vi.fn(),
  setExternalOpenForUpdate,
  setUpdateParentWindow: vi.fn(),
  showUpdateWindow: vi.fn(),
}))

vi.mock('../src/main/update-resume', () => ({
  installResumeDownload: vi.fn(),
}))

function makeReleaseResponse() {
  return new Response(
    JSON.stringify({
      tag_name: 'v1.0.3',
      html_url: 'https://github.com/uAcharGG/goffice/releases/tag/v1.0.3',
      draft: false,
      prerelease: false,
      assets: [
        {
          name: 'Goffice-1.0.3-win-x64-setup.exe',
          browser_download_url: 'https://example.invalid/Goffice-1.0.3-win-x64-setup.exe',
          size: 1024 * 1024,
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

function makePendingDownloadResponse() {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-length': String(1024 * 1024) }),
    body: {
      getReader: () => ({
        read: () => new Promise<{ done: boolean; value?: Uint8Array }>(() => {}),
      }),
    },
  } as unknown as Response
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetModules()
  showMessageBox.mockReset()
  openExternal.mockReset()
  publishExternalUpdateState.mockReset()
  setExternalOpenForUpdate.mockReset()
  appExit.mockReset()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (String(url).includes('api.github.com')) return makeReleaseResponse()
      return makePendingDownloadResponse()
    }),
  )
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('GitHub updater duplicate prompt guards', () => {
  it('does not show a second prompt during background check or manual check while downloading', async () => {
    showMessageBox.mockResolvedValue({ response: 0 })
    const { initAutoUpdater, checkForUpdatesNow } = await import('../src/main/updater')
    initAutoUpdater(() => null, 'stable', () => true, () => false)

    // User triggers check at 3s and clicks "Update Now" -> download stays in-flight
    await vi.advanceTimersByTimeAsync(3_000)
    await checkForUpdatesNow()
    await flushMicrotasks()
    expect(showMessageBox).toHaveBeenCalledTimes(1)
    expect(publishExternalUpdateState).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'downloading', version: '1.0.3' }),
    )

    // 15s background check fires while download is active -> must NOT pop up again
    await vi.advanceTimersByTimeAsync(20_000)
    await flushMicrotasks()
    expect(showMessageBox).toHaveBeenCalledTimes(1)

    // User clicks "Check for Updates" again while downloading -> must NOT pop up again
    await checkForUpdatesNow()
    await flushMicrotasks()
    expect(showMessageBox).toHaveBeenCalledTimes(1)
  })

  it('does not stack a second prompt when an update prompt is already open', async () => {
    let resolvePrompt!: (v: { response: number }) => void
    showMessageBox.mockImplementation(
      () =>
        new Promise<{ response: number }>((resolve) => {
          resolvePrompt = resolve
        }),
    )

    const { initAutoUpdater, checkForUpdatesNow } = await import('../src/main/updater')
    initAutoUpdater(() => null, 'stable', () => true, () => false)

    // Open prompt and leave it waiting on the user
    const checkPromise = checkForUpdatesNow()
    await flushMicrotasks()
    expect(showMessageBox).toHaveBeenCalledTimes(1)

    // Background 15s check fires while the prompt is still open
    await vi.advanceTimersByTimeAsync(20_000)
    await flushMicrotasks()
    expect(showMessageBox).toHaveBeenCalledTimes(1)

    resolvePrompt({ response: 2 })
    await checkPromise
  })
})
