// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { UpdateToast } from '../src/renderer/src/UpdateToast'
import type { UpdateUiState } from '../src/shared/update-api'

let root: Root
let container: HTMLDivElement
let listener: ((state: UpdateUiState) => void) | null = null
const openUpdateDialog = vi.fn(async () => true)

function makeState(patch: Partial<UpdateUiState> = {}): UpdateUiState {
  return {
    phase: 'downloading',
    version: '1.0.2',
    currentVersion: '1.0.1',
    percent: 48,
    transferredBytes: Math.round(33.2 * 1024 * 1024),
    totalBytes: Math.round(69.2 * 1024 * 1024),
    bytesPerSecond: Math.round(4.8 * 1024 * 1024),
    lang: 'zh-CN',
    strings: {
      title: '软件更新',
      headline: '发现新版本',
      desc: 'desc',
      download: '立即更新',
      later: '最小化',
      install: '立即重启安装',
      downloading: '正在下载更新…',
      failed: '下载失败',
      retry: '重试',
      manualDesc: 'manual',
      openDownload: '前往下载页面',
    },
    ...patch,
  }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  listener = null
  openUpdateDialog.mockClear()
  window.aiOffice = {
    getUpdateState: vi.fn(async () => null),
    onUpdateStateChanged: vi.fn((cb: (state: UpdateUiState) => void) => {
      listener = cb
      return () => {
        listener = null
      }
    }),
    openUpdateDialog,
  } as unknown as Window['aiOffice']
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

describe('UpdateToast', () => {
  it('renders live download progress, bytes and speed', async () => {
    await act(async () => root.render(createElement(UpdateToast)))
    expect(document.body.querySelector('.upd-toast')).toBeNull()

    await act(async () => {
      listener?.(makeState())
    })
    const toast = document.body.querySelector('.upd-toast')!
    expect(toast).not.toBeNull()
    expect(toast.querySelector('.upd-toast-title')?.textContent).toBe('更新 v1.0.2')
    expect(toast.querySelector('.upd-toast-pct')?.textContent).toBe('48%')
    expect(toast.querySelector<HTMLElement>('.upd-toast-bar')?.style.width).toBe('48%')
    expect(toast.querySelector('.upd-toast-meta')?.textContent).toContain('33.2 / 69.2 MB')
    expect(toast.querySelector('.upd-toast-meta')?.textContent).toContain('4.8 MB/s')
  })

  it('shows Restart & Install when downloaded and invokes openUpdateDialog', async () => {
    await act(async () => root.render(createElement(UpdateToast)))
    await act(async () => {
      listener?.(makeState({ phase: 'downloaded', percent: 100, bytesPerSecond: 0 }))
    })
    const btn = document.body.querySelector<HTMLButtonElement>('.upd-toast-btn')!
    expect(btn).not.toBeNull()
    expect(btn.textContent).toBe('重启安装')
    await act(async () => btn.click())
    expect(openUpdateDialog).toHaveBeenCalledTimes(1)
  })

  it('re-appears when phase changes after being dismissed', async () => {
    await act(async () => root.render(createElement(UpdateToast)))
    await act(async () => {
      listener?.(makeState({ phase: 'downloading', percent: 25 }))
    })
    const closeBtn = document.body.querySelector<HTMLButtonElement>('.upd-toast-close')!
    await act(async () => closeBtn.click())
    expect(document.body.querySelector('.upd-toast')).toBeNull()

    // Progress updates in the same phase stay dismissed
    await act(async () => {
      listener?.(makeState({ phase: 'downloading', percent: 60 }))
    })
    expect(document.body.querySelector('.upd-toast')).toBeNull()

    // Phase transition re-opens the toast automatically
    await act(async () => {
      listener?.(makeState({ phase: 'downloaded', percent: 100 }))
    })
    expect(document.body.querySelector('.upd-toast')).not.toBeNull()
    expect(document.body.querySelector('.upd-toast-title')?.textContent).toBe('v1.0.2 已就绪')
  })
})
