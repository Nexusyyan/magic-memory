// @vitest-environment jsdom
import React from 'react'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { EN_DICT, MAGIC_MEMORY_CSS, ZH_DICT, createFallbackTranslator } from '../src/index.js'
import { HarnessBadge, getHarnessLabel } from '../src/components/ui-helpers.js'

afterEach(() => {
  cleanup()
})

const STYLED_HARNESS_CASES = [
  { id: 'dsh', label: 'DSH', light: '#4176e6', dark: '#60a5fa' },
  { id: 'agy', label: 'AGY', light: '#8b5cf6', dark: '#a78bfa' },
  { id: 'pi', label: 'Pi', light: '#be185d', dark: '#f472b6' },
  { id: 'claude-code', label: 'Claude', light: '#b24321', dark: '#f28b66' },
  { id: 'codex', label: 'Codex', light: '#157347', dark: '#34d399' },
  { id: 'gemini-cli', label: 'Gemini', light: '#0369a1', dark: '#38bdf8' },
  { id: 'opencode', label: 'OpenCode', light: '#446e0d', dark: '#94d23a' },
  { id: 'cursor', label: 'Cursor', light: '#334155', dark: '#cbd5e1' },
  { id: 'hermes', label: 'Hermes', light: '#a21caf', dark: '#e879f9' },
  { id: 'mcp', label: 'MCP', light: '#0d9488', dark: '#2dd4bf' },
  { id: 'cli', label: 'CLI', light: '#d97706', dark: '#fbbf24' },
] as const

describe('HarnessBadge and harness provenance tokens', () => {
  it('renders localized labels for claude-code, pi, portable harnesses, and uppercase fallback for custom harnesses', () => {
    const enT = createFallbackTranslator('en')
    const zhT = createFallbackTranslator('zh')

    for (const item of STYLED_HARNESS_CASES) {
      const { container, unmount } = render(React.createElement(HarnessBadge, { harness: item.id, t: enT }))
      const badge = container.querySelector('.dmm-harness-badge')
      expect(badge).not.toBeNull()
      expect(badge?.textContent).toBe(item.label)
      expect(badge?.getAttribute('data-harness')).toBe(item.id)
      expect(badge?.getAttribute('title')).toBe(`Source: ${item.label}`)
      expect(getHarnessLabel(zhT, item.id)).toBe(item.label)
      unmount()
    }

    const customEn = render(React.createElement(HarnessBadge, { harness: 'custom-agent', t: enT }))
    const customBadge = customEn.container.querySelector('.dmm-harness-badge')
    expect(customBadge?.textContent).toBe('CUSTOM-AGENT')
    expect(customBadge?.getAttribute('data-harness')).toBe('custom-agent')
    expect(customBadge?.getAttribute('title')).toBe('Source: CUSTOM-AGENT')
    customEn.unmount()

    const claudeZh = render(React.createElement(HarnessBadge, { harness: 'claude-code', t: zhT }))
    const claudeZhBadge = claudeZh.container.querySelector('.dmm-harness-badge')
    expect(claudeZhBadge?.textContent).toBe('Claude')
    expect(claudeZhBadge?.getAttribute('title')).toBe('\u6765\u6e90\uff1aClaude')
    claudeZh.unmount()

    const unknownZh = render(React.createElement(HarnessBadge, { harness: 'unknown', t: zhT }))
    expect(unknownZh.container.querySelector('.dmm-harness-badge')?.textContent).toBe('\u5176\u4ed6')
    unknownZh.unmount()

    const empty = render(React.createElement(HarnessBadge, { harness: null, t: enT }))
    expect(empty.container.querySelector('.dmm-harness-badge')).toBeNull()
    empty.unmount()
  })

  it('keeps en and zh-CN locale dictionaries in sync for all harness keys', () => {
    expect(Object.keys(EN_DICT).sort()).toEqual(Object.keys(ZH_DICT).sort())
    for (const item of STYLED_HARNESS_CASES) {
      const key = `harness.${item.id}` as keyof typeof EN_DICT
      expect(EN_DICT[key]).toBe(item.label)
      expect(ZH_DICT[key]).toBe(item.label)
    }
  })

  it('defines Light and Dark CSS variables and tinted badge selectors for every known harness including pi and claude-code', () => {
    for (const item of STYLED_HARNESS_CASES) {
      expect(MAGIC_MEMORY_CSS).toContain(`--dmm-h-${item.id}: ${item.light};`)
      expect(MAGIC_MEMORY_CSS).toContain(`--dmm-h-${item.id}: ${item.dark};`)
      expect(MAGIC_MEMORY_CSS).toContain(`.dmm-harness-badge[data-harness="${item.id}"] { --dmm-h: var(--dmm-h-${item.id}); }`)
      expect(MAGIC_MEMORY_CSS).toMatch(new RegExp(`\\.dmm-harness-badge:is\\([\\s\\S]*\\[data-harness="${item.id}"\\][\\s\\S]*\\)\\s*\\{`))
    }
  })
})
