// @vitest-environment jsdom
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryEngine, dispatchMagicMemoryAction } from '@magic-memory/core'
import {
  EN_DICT,
  MAGIC_MEMORY_CSS,
  MagicMemoryApi,
  MemoryPanel,
  ZH_DICT,
  createFallbackTranslator,
  type MagicMemoryTransport,
} from '../src/index.js'

const tempDirs: string[] = []

function createTempEngine(overrides: { baselineBudgetTokens?: number; userProfileBudgetTokens?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'magic-memory-ui-review-'))
  tempDirs.push(dir)
  const dbPath = join(dir, 'memory.db')
  const engine = new MemoryEngine({
    dbPath,
    ...(overrides.baselineBudgetTokens !== undefined ? { baselineBudgetTokens: overrides.baselineBudgetTokens } : {}),
    ...(overrides.userProfileBudgetTokens !== undefined ? { userProfileBudgetTokens: overrides.userProfileBudgetTokens } : {}),
  })
  const transport: MagicMemoryTransport = (op, payload, signal) =>
    dispatchMagicMemoryAction(engine, op, payload, signal ?? new AbortController().signal, {
      defaultHarness: 'agy',
    })
  const api = new MagicMemoryApi(transport)
  return { engine, api, dir }
}

afterEach(() => {
  cleanup()
  const styleEl = document.getElementById('magic-memory-styles')
  if (styleEl) styleEl.remove()
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('@magic-memory/ui - 5th Review Tab, Human Approval Gate & Baseline Surface', () => {
  it('renders 5-tab nav with live pending badge and drives Inbox approve, inline edit, demote, reject, undo, and suppressions', async () => {
    const { engine, api } = createTempEngine()
    try {
      const projA = engine.upsertProject('proj-alpha', 'Alpha App', '/alpha')
      const projB = engine.upsertProject('proj-beta', 'Beta Service', '/beta')

      const pending1 = engine.writeMemory({
        projectId: projA.projectId,
        category: 'PROJECT_RULES',
        content: 'Run pnpm run build before running typecheck in Alpha.',
        importance: 82,
        sourceKind: 'agent',
        sourceHarness: 'agy',
      }).memory
      const pending2 = engine.writeMemory({
        projectId: projB.projectId,
        category: 'CONSTRAINTS',
        content: 'Never mutate production SQLite files during local tests.',
        importance: 88,
        sourceKind: 'extractor',
        sourceHarness: 'dsh',
      }).memory
      const pending3 = engine.writeMemory({
        projectId: projA.projectId,
        category: 'NAMING',
        content: 'Use kebab-case for all React CSS custom properties.',
        importance: 70,
        sourceKind: 'agent',
        sourceHarness: 'mcp',
      }).memory

      render(
        React.createElement(MemoryPanel, {
          api,
          initialProjectId: projA.projectId,
          variant: 'page',
          theme: 'light',
        }),
      )

      // 5 tabs and live cross-project pending badge = 3
      expect(screen.getAllByRole('tab')).toHaveLength(5)
      await waitFor(() => {
        const badge = screen.getByTestId('review-tab-badge')
        expect(badge.textContent).toBe('3')
        expect(badge.getAttribute('data-attention')).toBe('true')
      })

      // Switch to Review tab
      fireEvent.click(screen.getByRole('tab', { name: /Review/i }))
      await waitFor(() => {
        expect(screen.getByTestId(`review-card-${pending1.id}`)).toBeTruthy()
        expect(screen.getByTestId(`review-card-${pending2.id}`)).toBeTruthy()
        expect(screen.getByTestId(`review-card-${pending3.id}`)).toBeTruthy()
      })

      // Cross-project filter narrows to Beta Service only
      fireEvent.change(screen.getByTestId('review-project-filter'), { target: { value: projB.projectId } })
      await waitFor(() => {
        expect(screen.getByTestId(`review-card-${pending2.id}`)).toBeTruthy()
        expect(screen.queryByTestId(`review-card-${pending1.id}`)).toBeNull()
      })

      // Reset filter to All Projects
      fireEvent.change(screen.getByTestId('review-project-filter'), { target: { value: '*' } })
      await waitFor(() => expect(screen.getByTestId(`review-card-${pending1.id}`)).toBeTruthy())

      // Inline edit before approving enforces 280-char hard cap on PROJECT_RULES
      fireEvent.click(screen.getByTestId(`review-edit-${pending1.id}`))
      const inlineBox = screen.getByTestId(`review-inline-textarea-${pending1.id}`) as HTMLTextAreaElement
      fireEvent.change(inlineBox, { target: { value: 'x'.repeat(290) } })
      expect(screen.getByTestId(`review-char-meter-${pending1.id}`).getAttribute('data-state')).toBe('over')
      expect((screen.getByTestId(`review-save-approve-${pending1.id}`) as HTMLButtonElement).disabled).toBe(true)

      // Fix content within cap and Save & Approve
      fireEvent.change(inlineBox, { target: { value: 'Run pnpm run build before pnpm run typecheck in Alpha.' } })
      expect(screen.getByTestId(`review-char-meter-${pending1.id}`).getAttribute('data-state')).toBe('ok')
      fireEvent.click(screen.getByTestId(`review-save-approve-${pending1.id}`))
      await waitFor(() => {
        expect(screen.queryByTestId(`review-card-${pending1.id}`)).toBeNull()
      })
      expect(engine.getMemory(pending1.id)?.approvalState).toBe('approved')
      expect(engine.getMemory(pending1.id)?.content).toBe('Run pnpm run build before pnpm run typecheck in Alpha.')

      // Demote pending2 to Search-only
      fireEvent.click(screen.getByTestId(`review-demote-${pending2.id}`))
      await waitFor(() => {
        expect(screen.queryByTestId(`review-card-${pending2.id}`)).toBeNull()
      })
      expect(engine.getMemory(pending2.id)?.approvalState).toBe('demoted')

      // Reject pending3 with a custom reason -> renders single undo bar without duplicate top info banner
      fireEvent.click(screen.getByTestId(`review-reject-${pending3.id}`))
      const reasonInput = screen.getByLabelText('Rejection reason (optional)') as HTMLInputElement
      fireEvent.change(reasonInput, { target: { value: 'Stylistic preference only' } })
      fireEvent.click(screen.getByTestId(`review-reject-confirm-${pending3.id}`))
      await waitFor(() => {
        expect(screen.queryByTestId(`review-card-${pending3.id}`)).toBeNull()
        expect(screen.getByTestId('review-undo-bar')).toBeTruthy()
      })
      expect(document.querySelector('.dmm-banner-info')).toBeNull()
      expect(engine.getMemory(pending3.id)?.status).toBe('archived')

      // Undo restores pending3 back to Inbox
      fireEvent.click(screen.getByTestId('review-undo-btn'))
      await waitFor(() => {
        expect(screen.getByTestId(`review-card-${pending3.id}`)).toBeTruthy()
      })
      expect(engine.getMemory(pending3.id)?.status).toBe('active')

      // Reject pending3 again and verify Suppressions disclosure lists it and removes it
      fireEvent.click(screen.getByTestId(`review-reject-${pending3.id}`))
      fireEvent.change(screen.getByLabelText('Rejection reason (optional)'), { target: { value: 'Do not re-add' } })
      fireEvent.click(screen.getByTestId(`review-reject-confirm-${pending3.id}`))
      await waitFor(() => expect(screen.getByTestId('review-inbox-empty')).toBeTruthy())

      const suppressionsDetails = screen.getByTestId('review-suppressions-details') as HTMLDetailsElement
      const suppressionsSummary = suppressionsDetails.querySelector('summary')!
      expect(suppressionsSummary.textContent?.replace(/\s+/g, ' ').trim()).toBe('Suppressions1')
      expect(screen.getByTestId('review-suppressions-count').textContent).toBe('1')
      suppressionsDetails.open = true
      await waitFor(() => {
        expect(within(suppressionsDetails).getByText(/Do not re-add/)).toBeTruthy()
      })
      const removeBtn = within(suppressionsDetails).getByRole('button', { name: 'Remove Suppression' })
      fireEvent.click(removeBtn)
      await waitFor(() => {
        expect(within(suppressionsDetails).getByText(/No active human-rejection suppressions/i)).toBeTruthy()
      })
    } finally {
      engine.dispose()
    }
  })

  it('supports batch actions, keyboard shortcuts (j/k/a/d/r disabled in inputs), and AI Proposal diff accept/dismiss', async () => {
    const { engine, api } = createTempEngine()
    try {
      const proj = engine.upsertProject('proj-kb', 'Keyboard Repo', '/kb')

      // Approved memory with an AI update proposal
      const approvedUpdate = engine.writeMemory({
        projectId: proj.projectId,
        category: 'PROJECT_RULES',
        content: 'Use Vitest 2 for unit tests.',
        importance: 80,
        sourceKind: 'user',
      }).memory
      engine.proposeMemoryChange({
        id: approvedUpdate.id,
        projectId: proj.projectId,
        op: 'update',
        content: 'Use Vitest 3 for all monorepo unit tests.',
        reason: 'Upgraded workspace vitest dependency.',
        actor: { actorKind: 'dreamer', actorHarness: 'agy' },
      })

      // Approved memory with an AI archive proposal
      const approvedArchive = engine.writeMemory({
        projectId: proj.projectId,
        category: 'CONSTRAINTS',
        content: 'Legacy webpack plugin requires Node 18.',
        importance: 60,
        sourceKind: 'user',
      }).memory
      engine.proposeMemoryChange({
        id: approvedArchive.id,
        projectId: proj.projectId,
        op: 'archive',
        reason: 'Webpack replaced by esbuild.',
        actor: { actorKind: 'dreamer', actorHarness: 'agy' },
      })

      // Two pending AI memories for keyboard + batch triage (plus a third for direct keyboard 'a'/'d'/'r')
      const pA = engine.writeMemory({
        projectId: proj.projectId,
        category: 'ARCHITECTURE',
        content: 'Daemon serves HTTP RPC on 127.0.0.1:19456.',
        importance: 85,
        sourceKind: 'agent',
      }).memory
      const pB = engine.writeMemory({
        projectId: proj.projectId,
        category: 'CONFIG_VALUES',
        content: 'Default WAL snapshot retention is 14 snapshots.',
        importance: 75,
        sourceKind: 'agent',
      }).memory
      const pC = engine.writeMemory({
        projectId: proj.projectId,
        category: 'PROJECT_RULES',
        content: 'Always pass --profile temp dir in isolated CLI tests.',
        importance: 72,
        sourceKind: 'agent',
      }).memory
      const pD = engine.writeMemory({
        projectId: proj.projectId,
        category: 'NAMING',
        content: 'Prefix all UI CSS classes with .dmm-.',
        importance: 71,
        sourceKind: 'agent',
      }).memory
      const pE = engine.writeMemory({
        projectId: proj.projectId,
        category: 'CONSTRAINTS',
        content: 'Reject noisy temporary session notes from auto extraction.',
        importance: 68,
        sourceKind: 'agent',
      }).memory

      render(
        React.createElement(MemoryPanel, {
          api,
          initialProjectId: proj.projectId,
          initialTab: 'review',
          variant: 'page',
        }),
      )

      await waitFor(() => {
        expect(screen.getByTestId(`review-proposal-diff-${approvedUpdate.id}`)).toBeTruthy()
        expect(screen.getByTestId(`review-proposal-diff-${approvedArchive.id}`)).toBeTruthy()
      })

      // Filter to AI Proposals bucket
      fireEvent.click(screen.getByTestId('review-bucket-proposals'))
      await waitFor(() => {
        expect(screen.queryByTestId(`review-card-${pA.id}`)).toBeNull()
        expect(screen.getByTestId(`review-card-${approvedUpdate.id}`)).toBeTruthy()
      })

      // Accept update proposal
      fireEvent.click(screen.getByTestId(`review-accept-proposal-${approvedUpdate.id}`))
      await waitFor(() => expect(screen.queryByTestId(`review-card-${approvedUpdate.id}`)).toBeNull())
      expect(engine.getMemory(approvedUpdate.id)?.content).toBe('Use Vitest 3 for all monorepo unit tests.')
      expect(engine.getMemory(approvedUpdate.id)?.proposalOp).toBeNull()

      // Dismiss archive proposal -> keeps approved memory active
      fireEvent.click(screen.getByTestId(`review-dismiss-proposal-${approvedArchive.id}`))
      await waitFor(() => expect(screen.queryByTestId(`review-card-${approvedArchive.id}`)).toBeNull())
      expect(engine.getMemory(approvedArchive.id)?.status).toBe('active')
      expect(engine.getMemory(approvedArchive.id)?.proposalOp).toBeNull()

      // Switch to Pending AI bucket and test keyboard j/k navigation + a/d/r triage + input guard
      fireEvent.click(screen.getByTestId('review-bucket-pending'))
      await waitFor(() => {
        expect(screen.getByTestId(`review-card-${pA.id}`)).toBeTruthy()
        expect(screen.getByTestId(`review-card-${pE.id}`)).toBeTruthy()
      })

      const getOrderedCardIds = () =>
        Array.from(screen.getByTestId('review-inbox-list').querySelectorAll('article')).map(el =>
          Number(el.getAttribute('data-testid')?.replace('review-card-', '')),
        )

      const initialOrder = getOrderedCardIds()
      expect(initialOrder).toHaveLength(5)
      expect(screen.getByTestId(`review-card-${initialOrder[0]}`).getAttribute('data-focused')).toBe('true')

      // Press 'j' -> moves focus to 2nd card; press 'k' -> moves back to 1st
      fireEvent.keyDown(window, { key: 'j' })
      expect(screen.getByTestId(`review-card-${initialOrder[1]}`).getAttribute('data-focused')).toBe('true')
      fireEvent.keyDown(window, { key: 'k' })
      expect(screen.getByTestId(`review-card-${initialOrder[0]}`).getAttribute('data-focused')).toBe('true')

      // Typing 'a' inside an input MUST NOT approve focused card
      const firstId = initialOrder[0]!
      fireEvent.click(screen.getByTestId(`review-reject-${firstId}`))
      const rejectInput = screen.getByLabelText('Rejection reason (optional)')
      fireEvent.keyDown(rejectInput, { key: 'a' })
      expect(engine.getMemory(firstId)?.approvalState).toBe('pending')
      fireEvent.keyDown(rejectInput, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByTestId(`review-reject-form-${firstId}`)).toBeNull())

      // Keyboard 'a' approves focused item (initialOrder[0])
      fireEvent.keyDown(window, { key: 'a' })
      await waitFor(() => expect(screen.queryByTestId(`review-card-${initialOrder[0]}`)).toBeNull())
      expect(engine.getMemory(initialOrder[0]!)?.approvalState).toBe('approved')

      // Keyboard 'd' demotes next focused item (initialOrder[1])
      fireEvent.keyDown(window, { key: 'd' })
      await waitFor(() => expect(screen.queryByTestId(`review-card-${initialOrder[1]}`)).toBeNull())
      expect(engine.getMemory(initialOrder[1]!)?.approvalState).toBe('demoted')

      // Keyboard 'r' rejects next focused item (initialOrder[2])
      fireEvent.keyDown(window, { key: 'r' })
      await waitFor(() => expect(screen.queryByTestId(`review-card-${initialOrder[2]}`)).toBeNull())
      expect(engine.getMemory(initialOrder[2]!)?.status).toBe('archived')

      // Batch select all and approve remaining 2 items (initialOrder[3], initialOrder[4])
      fireEvent.click(screen.getByTestId('review-select-all'))
      const batchApprove = screen.getByTestId('review-batch-approve') as HTMLButtonElement
      expect(batchApprove.disabled).toBe(false)
      fireEvent.click(batchApprove)
      await waitFor(() => expect(screen.getByTestId('review-inbox-empty')).toBeTruthy())
      expect(engine.getMemory(initialOrder[3]!)?.approvalState).toBe('approved')
      expect(engine.getMemory(initialOrder[4]!)?.approvalState).toBe('approved')
    } finally {
      engine.dispose()
    }
  })

  it('previews Baseline Surface with dual Token Budget meters, truncation warning, and per-item demote/edit actions', async () => {
    // Tight baseline budget (40 tokens) so multiple approved memories trigger budget clipping
    const { engine, api } = createTempEngine({ baselineBudgetTokens: 200 })
    try {
      const proj = engine.upsertProject('proj-base', 'Baseline Repo', '/base')
      const globalMem = engine.writeMemory({
        projectId: proj.projectId,
        scope: 'global',
        category: 'USER_PROFILE',
        content: 'Prefer concise Chinese responses and pure ASCII source files.',
        importance: 90,
        sourceKind: 'user',
      }).memory
      const m1 = engine.writeMemory({
        projectId: proj.projectId,
        category: 'PROJECT_RULES',
        content: 'Rule A: Always validate pure ASCII compliance and lint DESIGN.md before commit.',
        importance: 95,
        pinned: true,
        sourceKind: 'user',
      }).memory
      // Add 8 completely distinct approved architecture rules (~550 tokens) so the 200-token baseline budget overflows
      const distinctRules = [
        'Storage layer uses Node built-in node:sqlite in WAL mode with schema version seven migrations and zero native C++ addons compiled during pnpm install.',
        'Hybrid retrieval fuses FTS5 BM25 ranking with optional Gemini embedding cosine vectors and probabilistic Decision two reranking before returning hints.',
        'Streamable HTTP MCP server listens strictly on loopback port 19456 with constant-time Bearer token comparison and audit logging into daily JSONL files.',
        'Calm-Memory turn queue claims conversation batches via atomic lease tokens so background extractors recover safely after unexpected daemon restarts.',
        'Antigravity native hook clients written in POSIX C and Windows Go communicate over local IPC sockets targeting sub-fifteen millisecond turn overhead.',
        'DeepSeek Harness browser bundle compiles into a standalone ESM artifact importing only host React without any workspace protocol runtime dependencies.',
        'Three-tier semantic CSS custom property cascade maps DSH, AGY MCP App, and Standalone Daemon console tokens consistently across light and dark modes.',
        'Human approval gate blocks autonomous Dreamer curations from mutating approved baseline records and routes suggested rewrites into review inbox cards.',
      ]
      for (let i = 0; i < distinctRules.length; i += 1) {
        engine.writeMemory({
          projectId: proj.projectId,
          category: 'ARCHITECTURE',
          content: distinctRules[i]!,
          importance: 90 - i,
          pinned: true,
          sourceKind: 'user',
        })
      }

      render(
        React.createElement(MemoryPanel, {
          api,
          initialProjectId: proj.projectId,
          initialTab: 'review',
          variant: 'sidebar',
          theme: 'dark',
        }),
      )

      // Wait for initial panel boot and toggle to Baseline Surface
      const baselineToggle = await screen.findByRole('button', { name: 'Baseline Surface' })
      fireEvent.click(baselineToggle)

      await waitFor(() => {
        expect(screen.getByTestId('review-baseline-view')).toBeTruthy()
        expect(screen.getByTestId('baseline-budget-global')).toBeTruthy()
        expect(screen.getByTestId('baseline-budget-project')).toBeTruthy()
        expect(screen.getByTestId(`baseline-item-${globalMem.id}`)).toBeTruthy()
        expect(screen.getByTestId(`baseline-item-${m1.id}`)).toBeTruthy()
      })

      // Truncation warning & dropped section rendered when budget overflows
      expect(screen.getByTestId('baseline-truncation-warning')).toBeTruthy()
      expect(screen.getByTestId('baseline-dropped-section')).toBeTruthy()

      // Demote m1 from Baseline
      fireEvent.click(screen.getByTestId(`baseline-demote-${m1.id}`))
      await waitFor(() => {
        expect(screen.queryByTestId(`baseline-item-${m1.id}`)).toBeNull()
        expect(screen.getByTestId('review-undo-bar')).toBeTruthy()
      })
      expect(engine.getMemory(m1.id)?.approvalState).toBe('demoted')

      // Undo puts m1 right back into Baseline
      fireEvent.click(screen.getByTestId('review-undo-btn'))
      await waitFor(() => expect(screen.getByTestId(`baseline-item-${m1.id}`)).toBeTruthy())
      expect(engine.getMemory(m1.id)?.approvalState).toBe('approved')

      // Edit m1 from Baseline enforces 280-char cap and saves valid edits
      fireEvent.click(screen.getByTestId(`baseline-edit-${m1.id}`))
      const editBox = screen.getByLabelText('Content') as HTMLTextAreaElement
      fireEvent.change(editBox, { target: { value: 'z'.repeat(290) } })
      expect(screen.getByTestId('baseline-editor-char-meter').getAttribute('data-state')).toBe('over')
      expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
      fireEvent.change(editBox, { target: { value: 'Rule A: Validate ASCII and DESIGN.md before every commit.' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(screen.getByText('Rule A: Validate ASCII and DESIGN.md before every commit.')).toBeTruthy())
    } finally {
      engine.dispose()
    }
  })

  it('shows ApprovalBadge, approval filter, and live category-aware CharCapMeter in MemoriesTab, plus v7 revision ops in HistoryModal', async () => {
    const { engine, api } = createTempEngine()
    try {
      const proj = engine.upsertProject('proj-mem', 'Memories Repo', '/mem')
      const approvedMem = engine.writeMemory({
        projectId: proj.projectId,
        category: 'PROJECT_RULES',
        content: 'Keep all TypeScript source files 100% pure 7-bit ASCII.',
        importance: 90,
        sourceKind: 'user',
      }).memory
      const pendingMem = engine.writeMemory({
        projectId: proj.projectId,
        category: 'ARCHITECTURE',
        content: 'Unreviewed agent draft awaiting human review.',
        importance: 70,
        sourceKind: 'agent',
      }).memory
      // Approve -> record an explicit 'approve' revision on pendingMem after checking filter
      render(
        React.createElement(MemoryPanel, {
          api,
          initialProjectId: proj.projectId,
          initialTab: 'memories',
          variant: 'page',
        }),
      )

      await waitFor(() => {
        expect(screen.getByTestId(`memory-approval-${approvedMem.id}`).textContent).toBe('Approved')
        expect(screen.getByTestId(`memory-approval-${pendingMem.id}`).textContent).toBe('Pending')
      })

      // Filter by approvalState = pending
      fireEvent.change(screen.getByTestId('memories-approval-filter'), { target: { value: 'pending' } })
      await waitFor(() => {
        expect(screen.queryByText(/pure 7-bit ASCII/)).toBeNull()
        expect(screen.getByText(/Unreviewed agent draft/)).toBeTruthy()
      })

      // Create Memory modal switches cap between 280 (PROJECT_RULES) and 400 (ARCHITECTURE) and blocks submit above cap
      fireEvent.click(screen.getByRole('button', { name: /\+ New Memory/i }))
      const charMeter = screen.getByTestId('memory-editor-char-meter')
      expect(charMeter.textContent).toBe('0 / 280')

      const textarea = screen.getByLabelText('Content') as HTMLTextAreaElement
      fireEvent.change(textarea, { target: { value: 'a'.repeat(300) } })
      expect(charMeter.textContent).toBe('300 / 280')
      expect(charMeter.getAttribute('data-state')).toBe('over')
      expect(screen.getByTestId('memory-editor-over-cap')).toBeTruthy()
      expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)

      // Switching category to ARCHITECTURE raises cap to 400 and enables Save
      fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'ARCHITECTURE' } })
      expect(charMeter.textContent).toBe('300 / 400')
      expect(charMeter.getAttribute('data-state')).toBe('ok')
      expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

      // Approve pendingMem via engine and open HistoryModal to verify 'Approved' revision badge
      engine.approveMemories([pendingMem.id], { actorKind: 'user', actorHarness: 'agy' })
      fireEvent.change(screen.getByTestId('memories-approval-filter'), { target: { value: 'all' } })
      await waitFor(() => expect(screen.getByTestId(`memory-approval-${pendingMem.id}`).textContent).toBe('Approved'))

      const pendingCard = screen.getByText(/Unreviewed agent draft/).closest('article')!
      fireEvent.click(within(pendingCard).getByRole('button', { name: 'History' }))
      await waitFor(() => {
        const modal = screen.getByTestId('memory-history-modal')
        expect(within(modal).getAllByText('Approved').length).toBeGreaterThanOrEqual(2)
      })
    } finally {
      engine.dispose()
    }
  })

  it('renders Studio Slate L-Shell workbench, persistent Review split-pane rail, and All-Caught-Up governance empty state', async () => {
    const { engine, api } = createTempEngine()
    try {
      const proj = engine.upsertProject('proj-studio', 'Studio Repo', '/studio')
      const globalRule = engine.writeMemory({
        projectId: proj.projectId,
        scope: 'global',
        category: 'USER_PROFILE',
        content: 'Keep all source files pure 7-bit ASCII.',
        importance: 92,
        pinned: true,
        sourceKind: 'user',
      }).memory
      const projectRule = engine.writeMemory({
        projectId: proj.projectId,
        category: 'PROJECT_RULES',
        content: 'Always run designmd lint after updating styles.',
        importance: 86,
        pinned: true,
        sourceKind: 'user',
      }).memory

      render(
        React.createElement(MemoryPanel, {
          api,
          initialProjectId: proj.projectId,
          initialTab: 'review',
          variant: 'page',
          theme: 'light',
          footerActions: React.createElement('button', { type: 'button', 'data-testid': 'custom-footer-action' }, 'Sign Out'),
        }),
      )

      // L-Shell left rail, workspace switcher, footerActions, and contextual canvas header render cleanly
      await waitFor(() => {
        expect(screen.getByTestId('dmm-workbench-rail')).toBeTruthy()
        expect(screen.getByTestId('dmm-workspace-switcher')).toBeTruthy()
        expect(screen.getByTestId('custom-footer-action')).toBeTruthy()
        expect(screen.getByTestId('dmm-canvas-header').textContent).toContain('Review Inbox')
        expect(screen.getByTestId('review-workbench-split')).toBeTruthy()
        expect(screen.getByTestId('review-baseline-rail')).toBeTruthy()
        expect(screen.getByTestId('review-rail-budget-status').textContent).toBe('Zero Truncation')
      })

      // Persistent right rail displays live budget meters and Next-Session Injection preview cards
      expect(screen.getByTestId('review-rail-budget-global')).toBeTruthy()
      expect(screen.getByTestId('review-rail-budget-project')).toBeTruthy()
      expect(screen.getByTestId(`review-rail-item-${globalRule.id}`)).toBeTruthy()
      expect(screen.getByTestId(`review-rail-item-${projectRule.id}`)).toBeTruthy()

      // All-Caught-Up Governance State displays 3-card Health Strip (Approved Memories, Policy Cap 280/400, Suppressions)
      expect(screen.getByTestId('review-inbox-empty')).toBeTruthy()
      expect(screen.getByTestId('review-governance-strip')).toBeTruthy()
      expect(screen.getByTestId('review-health-approved').textContent).toContain('2')
      expect(screen.getByTestId('review-health-policy').textContent).toContain('280 / 400')
      expect(screen.getByTestId('review-health-suppressions').textContent).toContain('0')

      // All 5 rail tabs carry .dmm-tab-rail-icon on their icon so narrow < 960px hides all 5 icons consistently
      const railNav = screen.getByRole('tablist')
      expect(railNav.querySelectorAll('svg.dmm-tab-rail-icon')).toHaveLength(5)

      // Quick Demote from right rail moves projectRule out of baseline immediately and exposes Undo without duplicate banner
      fireEvent.click(screen.getByTestId(`review-rail-demote-${projectRule.id}`))
      await waitFor(() => {
        expect(screen.queryByTestId(`review-rail-item-${projectRule.id}`)).toBeNull()
        expect(screen.getByTestId('review-undo-bar')).toBeTruthy()
      })
      expect(document.querySelector('.dmm-banner-info')).toBeNull()
      fireEvent.click(screen.getByTestId('review-undo-btn'))
      await waitFor(() => expect(screen.getByTestId(`review-rail-item-${projectRule.id}`)).toBeTruthy())

      // Expand Full Baseline button switches cleanly to Baseline Surface view
      fireEvent.click(screen.getByTestId('review-rail-expand-baseline'))
      await waitFor(() => expect(screen.getByTestId('review-baseline-view')).toBeTruthy())

      // Switch back to Inbox and verify Browse Memories CTA navigates to Memories tab
      fireEvent.click(screen.getByRole('button', { name: 'Inbox' }))
      await waitFor(() => expect(screen.getByTestId('review-cta-memories')).toBeTruthy())
      fireEvent.click(screen.getByTestId('review-cta-memories'))
      await waitFor(() => {
        expect(screen.getByRole('tab', { name: /Memories/i }).getAttribute('aria-selected')).toBe('true')
        expect(screen.getByTestId('dmm-canvas-header').textContent).toContain('Memories')
      })

      // Vertical ArrowDown / ArrowUp keyboard navigation works on rail tabs
      const memTab = screen.getByRole('tab', { name: /Memories/i })
      fireEvent.keyDown(memTab, { key: 'ArrowDown' })
      expect(screen.getByRole('tab', { name: /Review/i }).getAttribute('aria-selected')).toBe('true')
      fireEvent.keyDown(screen.getByRole('tab', { name: /Review/i }), { key: 'ArrowUp' })
      expect(screen.getByRole('tab', { name: /Memories/i }).getAttribute('aria-selected')).toBe('true')

      // Canvas header "+ New Memory" button works cleanly from Review tab too
      fireEvent.click(screen.getByRole('tab', { name: /Review/i }))
      await waitFor(() => expect(screen.getByTestId('review-tab')).toBeTruthy())
      fireEvent.click(screen.getByRole('button', { name: /\+ New Memory/i }))
      await waitFor(() => {
        expect(screen.getByRole('tab', { name: /Memories/i }).getAttribute('aria-selected')).toBe('true')
        expect(screen.getByRole('dialog', { name: 'Create Memory' })).toBeTruthy()
      })
      fireEvent.keyDown(window, { key: 'Escape' })
    } finally {
      engine.dispose()
    }
  })

  it('preserves compact single-column layout without desktop L-Shell or split rail in variant="sidebar"', async () => {
    const { engine, api } = createTempEngine()
    try {
      const proj = engine.upsertProject('proj-side', 'Sidebar Repo', '/side')
      render(
        React.createElement(MemoryPanel, {
          api,
          initialProjectId: proj.projectId,
          initialTab: 'review',
          variant: 'sidebar',
        }),
      )

      await waitFor(() => expect(screen.getByTestId('review-tab')).toBeTruthy())
      expect(screen.queryByTestId('dmm-workbench-rail')).toBeNull()
      expect(screen.queryByTestId('dmm-canvas-header')).toBeNull()
      expect(screen.queryByTestId('review-baseline-rail')).toBeNull()
    } finally {
      engine.dispose()
    }
  })

  it('maintains 100% EN/ZH locale parity and semantic-token-only Review & L-Shell CSS rules', () => {
    expect(Object.keys(EN_DICT).sort()).toEqual(Object.keys(ZH_DICT).sort())
    const zh = createFallbackTranslator('zh')
    expect(zh('nav.review')).not.toBe('nav.review')
    expect(zh('approval.approved')).not.toBe('approval.approved')
    expect(zh('rev.op.accept_proposal')).not.toBe('rev.op.accept_proposal')
    expect(zh('daemon.signOut')).toBe('\u9000\u51fa')
    expect(zh('workbench.workspace')).not.toBe('workbench.workspace')

    for (const selector of [
      '--dmm-chrome:',
      '#f3f5f8',
      '#0b0e14',
      '.dmm-workbench',
      'grid-template-columns: 236px minmax(0, 1fr);',
      '.dmm-rail',
      '.dmm-canvas-wrap',
      '.dmm-canvas',
      '.dmm-canvas-header',
      '.dmm-workspace-card',
      '.dmm-review-workbench',
      'grid-template-columns: minmax(0, 1fr) 320px;',
      '.dmm-review-rail',
      '.dmm-governance-empty',
      '.dmm-governance-strip',
      'appearance: none;',
      'text-overflow: ellipsis;',
      '@media (max-width: 1119px)',
      '@media (max-width: 959px)',
      '.dmm-review-card',
      '.dmm-review-batch-bar',
      '.dmm-kbd-bar',
      '.dmm-proposal-diff',
      '.dmm-diff-prev',
      '.dmm-diff-next',
      '.dmm-budget-meter',
      '.dmm-char-meter',
      '.dmm-approval-badge',
      '.dmm-suppressions-details',
      '.dmm-tab .dmm-tab-count:not([data-attention="true"])',
      '@media (max-width: 480px)',
    ]) {
      expect(MAGIC_MEMORY_CSS).toContain(selector)
    }
  })
})
