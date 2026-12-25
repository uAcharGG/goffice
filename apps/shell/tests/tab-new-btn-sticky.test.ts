import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(resolve(__dirname, '../src/renderer/src/tabbar.css'), 'utf8')

describe('tabbar multi-tab layout styles', () => {
  it('compresses inactive tabs while keeping active tabs wider', () => {
    expect(css).toMatch(/\.tab-item\s*\{[^}]*min-width:\s*76px\s*;/)
    expect(css).toMatch(/\.tab-item\.active:not\(\.tab-home\)\s*\{[^}]*min-width:\s*132px\s*;/)
  })

  it('uses elastic drag gutter and scroll edge fade masks', () => {
    expect(css).toMatch(/\.tab-bar-drag-gutter\s*\{[^}]*flex:\s*1 0 48px\s*;/)
    expect(css).toContain('.tab-strip.can-scroll-left')
    expect(css).toContain('.tab-strip.can-scroll-right')
    expect(css).toContain('mask-image:')
  })

  it('renders tab overview popover above editor iframes', () => {
    expect(css).toMatch(/\.tab-overview-popover\s*\{[^}]*z-index:\s*950\s*;/)
  })
})
