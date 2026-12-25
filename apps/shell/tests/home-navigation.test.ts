// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { defaultAiSettings } from '@genoffice/ai-provider'
import { Home } from '../src/renderer/src/Home'
import { LocaleProvider } from '../src/renderer/src/locale'
import type { RecentEntry } from '../src/shared/home-api'

let root: Root
let container: HTMLDivElement
const files: RecentEntry[] = [
  {
    path: '/fixtures/brief.docx',
    name: 'brief.docx',
    ext: 'docx',
    mtimeMs: 1,
    sizeBytes: 10,
    starred: true,
  },
  {
    path: '/fixtures/budget.xlsx',
    name: 'budget.xlsx',
    ext: 'xlsx',
    mtimeMs: 2,
    sizeBytes: 20,
    starred: false,
  },
]
const page = (starred: boolean) =>
  vi.fn(async (query: { ext?: string; limit?: number }) => {
    const entries = files.filter(
      (file) => (!starred || file.starred) && (!query.ext || file.ext === query.ext),
    )
    return {
      entries: query.limit === 0 ? [] : entries,
      total: entries.length,
      totalAll: entries.length,
      offset: 0,
    }
  })

beforeEach(async () => {
  HTMLElement.prototype.scrollTo = vi.fn()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('No network in navigation tests')
    }),
  )
  window.aiOffice = {
    folderRoots: async () => [],
    onFolderChanged: () => () => {},
    recents: page(false),
    starred: page(true),
    starredGroups: async () => [],
    openPath: vi.fn(async () => {}),
    accountStatus: async () => ({ loggedIn: false }),
    onOpenSettings: () => () => {},
    onAccountLogin: () => () => {},
    kbList: async () => [],
    aiGetSettings: async () => defaultAiSettings(),
    aiGskStatus: async () => ({ loggedIn: false }),
    onAiSettingsChanged: () => () => {},
  } as unknown as Window['aiOffice']
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () =>
    root.render(createElement(LocaleProvider, { initial: 'en', children: createElement(Home) })),
  )
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})
function nav(label: string): HTMLButtonElement {
  return [...container.querySelectorAll<HTMLButtonElement>('.sidebar-nav button')].find(
    (button) => button.querySelector('.nav-label')?.textContent === label,
  )!
}
async function click(button: HTMLButtonElement) {
  expect(button).toBeTruthy()
  await act(async () => button.click())
}
function selected(): string[] {
  return [...container.querySelectorAll('.sidebar-nav .active .nav-label')].map(
    (label) => label.textContent!,
  )
}

describe('Home sidebar navigation', () => {
  it.each(['Recent', 'Starred'])('shows only Ask AI as selected after leaving %s', async (from) => {
    await click(nav(from))
    expect(selected()).toEqual([from])
    await click(nav('Ask AI'))
    expect(container.querySelector('.kb-ask')).not.toBeNull()
    expect(selected()).toEqual(['Ask AI'])
    expect(nav('Ask AI').getAttribute('aria-current')).toBe('page')
    expect(nav(from).hasAttribute('aria-current')).toBe(false)
    expect(fetch).not.toHaveBeenCalled()
    await click(nav(from))
    expect(selected()).toEqual([from])
    expect(nav(from).getAttribute('aria-current')).toBe('page')
    expect(container.querySelector('.kb-ask')).toBeNull()
    expect(container.querySelector('.content')?.textContent).toContain('brief.docx')
    if (from === 'Starred')
      expect(container.querySelector('.content')?.textContent).not.toContain('budget.xlsx')
  })

  it('keeps the file-type filter when returning from Ask AI', async () => {
    const docs = [...container.querySelectorAll<HTMLButtonElement>('.filter-pill')].find(
      (button) => button.textContent === 'Docs',
    )!
    await click(docs)
    expect(container.querySelector('.content')?.textContent).toContain('brief.docx')
    expect(container.querySelector('.content')?.textContent).not.toContain('budget.xlsx')
    await click(nav('Ask AI'))
    expect(selected()).toEqual(['Ask AI'])
    await click(nav('Recent'))
    expect(container.querySelector('.filter-pill.active')?.textContent).toBe('Docs')
    expect(container.querySelector('.content')?.textContent).toContain('brief.docx')
    expect(container.querySelector('.content')?.textContent).not.toContain('budget.xlsx')
    expect(window.aiOffice.recents).toHaveBeenLastCalledWith(
      expect.objectContaining({ ext: 'docx' }),
    )
  })
})

describe('Home row checkbox hit target', () => {
  it('selects without opening when clicking the label area or checkbox, and opens on row name click', async () => {
    const label = container.querySelector<HTMLLabelElement>('.recent-item label.col-check')!
    const input = label.querySelector<HTMLInputElement>('input.row-check')!
    expect(label).toBeTruthy()
    expect(input).toBeTruthy()

    // 1. Clicking the label padding area selects the row without opening the file
    await act(async () => label.click())
    expect(input.checked).toBe(true)
    expect(container.querySelector('.selection-bar')).not.toBeNull()
    expect(window.aiOffice.openPath).not.toHaveBeenCalled()

    // 2. Clicking the checkbox input directly unselects without opening the file
    await act(async () => input.click())
    expect(input.checked).toBe(false)
    expect(container.querySelector('.selection-bar')).toBeNull()
    expect(window.aiOffice.openPath).not.toHaveBeenCalled()

    // 3. Clicking the header label selects all and unselects all without opening
    const headerLabel = container.querySelector<HTMLLabelElement>(
      '.recent-columns label.col-check',
    )!
    const headerInput = headerLabel.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    await act(async () => headerLabel.click())
    expect(headerInput.checked).toBe(true)
    expect(
      [...container.querySelectorAll<HTMLInputElement>('.recent-item input.row-check')].every(
        (el) => el.checked,
      ),
    ).toBe(true)
    expect(window.aiOffice.openPath).not.toHaveBeenCalled()

    await act(async () => headerLabel.click())
    expect(headerInput.checked).toBe(false)
    expect(
      [...container.querySelectorAll<HTMLInputElement>('.recent-item input.row-check')].every(
        (el) => !el.checked,
      ),
    ).toBe(true)
    expect(window.aiOffice.openPath).not.toHaveBeenCalled()

    // 4. Clicking the file name still opens the file
    const firstName = [...container.querySelectorAll<HTMLElement>('.recent-name')].find(
      (el) => el.textContent === 'brief.docx',
    )!
    await act(async () => firstName.click())
    expect(window.aiOffice.openPath).toHaveBeenCalledTimes(1)
    expect(window.aiOffice.openPath).toHaveBeenCalledWith('/fixtures/brief.docx')
  })
})
