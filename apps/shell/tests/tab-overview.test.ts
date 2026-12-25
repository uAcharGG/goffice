// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { TabBar } from '../src/renderer/src/TabBar'
import { LocaleProvider } from '../src/renderer/src/locale'
import type { TabSummary } from '../src/shared/tabs-api'

let root: Root
let container: HTMLDivElement
const activate = vi.fn(async () => {})
const close = vi.fn(async () => {})

const mockTabs: TabSummary[] = [
  { id: 'home', kind: 'home', title: 'Goffice', active: false, closable: false },
  ...Array.from({ length: 15 }, (_, i) => ({
    id: `tab-${i + 1}`,
    kind: (i % 2 === 0 ? 'docs' : 'sheets') as TabSummary['kind'],
    title: i === 12 ? 'Quarterly Budget.xlsx' : `未命名文档`,
    filePath: i === 12 ? 'D:\\Docs\\Finance\\Quarterly Budget.xlsx' : undefined,
    active: i === 14,
    closable: true,
  })),
]

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  activate.mockClear()
  close.mockClear()
  window.aiOfficeTabs = {
    list: vi.fn(async () => mockTabs),
    onChanged: vi.fn(() => () => {}),
    activate,
    close,
    reorder: vi.fn(async () => {}),
    showNewMenu: vi.fn(async () => {}),
    showAppMenu: vi.fn(async () => {}),
    showMenu: vi.fn(async () => {}),
    showTabMenu: vi.fn(async () => {}),
    detach: vi.fn(async () => {}),
    tearOff: vi.fn(async () => false),
    dragTornWindow: vi.fn(),
    dockTornWindow: vi.fn(async () => {}),
    endTornDrag: vi.fn(async () => {}),
    reportDockIndex: vi.fn(),
    onDockPreview: vi.fn(() => () => {}),
  } as unknown as Window['aiOfficeTabs']
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () =>
    root.render(createElement(LocaleProvider, { initial: 'zh', children: createElement(TabBar) })),
  )
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

describe('TabBar layout and searchable overview', () => {
  it('keeps Home and + button outside .tab-strip and shows document count badge', () => {
    const strip = container.querySelector('.tab-strip')!
    expect(strip).not.toBeNull()
    expect(strip.querySelector('.tab-item.tab-home')).toBeNull()
    expect(strip.querySelector('.tab-new-btn')).toBeNull()
    expect(container.querySelector('.tab-item.tab-home')).not.toBeNull()
    expect(container.querySelector('.tab-new-btn')).not.toBeNull()
    expect(container.querySelector('.tab-overflow-count')?.textContent).toBe('15')
  })

  it('filters tabs in overview popover, activates on Enter, keeps open on close, closes on blur', async () => {
    const overflowBtn = container.querySelector<HTMLButtonElement>('.tab-overflow-btn')!
    await act(async () => overflowBtn.click())

    const popover = document.body.querySelector('.tab-overview-popover')!
    expect(popover).not.toBeNull()
    expect(popover.querySelectorAll('.tab-overview-item')).toHaveLength(15)

    // Close a tab inside popover: invokes close and leaves popover open
    const firstClose = popover.querySelector<HTMLButtonElement>('.tab-overview-close')!
    await act(async () => firstClose.click())
    expect(close).toHaveBeenCalledWith('tab-1')
    expect(document.body.querySelector('.tab-overview-popover')).not.toBeNull()

    // Search filters by filename/path and Enter activates the highlighted match
    const input = popover.querySelector<HTMLInputElement>('input[type="search"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'budget')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(popover.querySelectorAll('.tab-overview-item')).toHaveLength(1)

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(activate).toHaveBeenCalledWith('tab-13')
    expect(document.body.querySelector('.tab-overview-popover')).toBeNull()

    // Re-open and verify window blur (clicking editor iframe) dismisses popover
    await act(async () => overflowBtn.click())
    expect(document.body.querySelector('.tab-overview-popover')).not.toBeNull()
    await act(async () => {
      window.dispatchEvent(new Event('blur'))
    })
    expect(document.body.querySelector('.tab-overview-popover')).toBeNull()
  })
})
