import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ALL_PROJECTS_SCOPE,
  GLOBAL_PROJECT_ID,
  PROJECT_MEMORY_CATEGORIES,
  getMemoryMaxCharsForCategory,
  type BaselinePreviewItem,
  type BaselinePreviewSectionSummary,
  type ConflictResolutionAction,
  type MagicMemoryOverview,
  type MemoryCategory,
  type MemoryRecord,
  type ProjectRecord,
  type ReviewBucket,
  type ReviewQueueItem,
} from '@magic-memory/core/types'
import type { MagicMemoryApi } from '../api.js'
import type { TranslateFn } from '../locales.js'
import { MemoryHistoryModal } from './MemoryHistoryModal.js'
import {
  AlertTriangleIcon,
  ApprovalBadge,
  CategoryDot,
  CharCapMeter,
  CheckMiniIcon,
  CloseIcon,
  HarnessBadge,
  LayersEmptyIcon,
  Segmented,
  UndoIcon,
  formatShortTime,
  getCategoryLabel,
  getSourceKindLabel,
  useAsyncData,
} from './ui-helpers.js'

export interface ReviewTabProps {
  api: MagicMemoryApi
  projectId: string
  projects: readonly ProjectRecord[]
  sessionId?: string
  t: TranslateFn
  refreshToken: number
  onMutated: () => void
  onError: (msg: string) => void
  onNotice: (msg: string) => void
  variant?: 'sidebar' | 'page'
  overview?: MagicMemoryOverview | null
  onNavigateTab?: (tab: 'memories' | 'review' | 'episodes' | 'ops' | 'settings') => void
}

type ReviewViewMode = 'inbox' | 'baseline'

interface UndoState {
  readonly kind: 'reject' | 'demote'
  readonly id: number
  readonly projectId: string
  readonly summary: string
}

interface BaselineEditState {
  readonly id: number
  readonly projectId: string
  readonly scope: MemoryRecord['scope']
  readonly category: MemoryCategory
  readonly importance: number
  readonly pinned: boolean
  readonly content: string
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as { tagName?: string; isContentEditable?: boolean }
  if (el.isContentEditable) return true
  const tag = (el.tagName || '').toUpperCase()
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

function getBudgetMeterState(summary: BaselinePreviewSectionSummary): 'ok' | 'warn' | 'over' {
  if (summary.overBudget || summary.usedTokens > summary.budgetTokens || summary.droppedByBudgetCount > 0 || summary.truncatedCount > 0) {
    return 'over'
  }
  if (summary.budgetTokens > 0 && summary.usedTokens / summary.budgetTokens >= 0.85) return 'warn'
  return 'ok'
}

function computeBudgetPct(used: number, budget: number): number {
  if (budget <= 0) return 0
  return Math.round((used / budget) * 100)
}

export function ReviewTab({
  api,
  projectId,
  projects,
  sessionId,
  t,
  refreshToken,
  onMutated,
  onError,
  onNotice,
  variant = 'sidebar',
  overview = null,
  onNavigateTab,
}: ReviewTabProps): React.ReactElement {
  const [view, setView] = useState<ReviewViewMode>('inbox')
  const [bucket, setBucket] = useState<ReviewBucket>('all')
  const [filterProjectId, setFilterProjectId] = useState<string>(ALL_PROJECTS_SCOPE)
  const [selectedIds, setSelectedIds] = useState<number[]>([])
  const [focusedIndex, setFocusedIndex] = useState(0)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [rejectingId, setRejectingId] = useState<number | null>(null)
  const [rejectReason, setRejectReason] = useState('')
  const [undoState, setUndoState] = useState<UndoState | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [historyTarget, setHistoryTarget] = useState<{ id: number; projectId: string } | null>(null)
  const [baselineEditor, setBaselineEditor] = useState<BaselineEditState | null>(null)

  const rejectInputRef = useRef<HTMLInputElement | null>(null)
  const inlineEditRef = useRef<HTMLTextAreaElement | null>(null)
  const baselineEditRef = useRef<HTMLTextAreaElement | null>(null)

  const { data: queueData, loading: queueLoading } = useAsyncData(
    signal => api.listReviewQueue({ projectId: filterProjectId, bucket, limit: 200 }, signal),
    [api, filterProjectId, bucket, refreshToken],
    { enabled: view === 'inbox', onError },
  )

  const { data: suppressionsData } = useAsyncData(
    signal => api.listSuppressions(
      { projectId: filterProjectId === ALL_PROJECTS_SCOPE ? undefined : filterProjectId, limit: 100 },
      signal,
    ),
    [api, filterProjectId, refreshToken],
    { enabled: view === 'inbox' },
  )

  const { data: baselineData, loading: baselineLoading } = useAsyncData(
    signal => api.previewBaseline({ projectId }, signal),
    [api, projectId, refreshToken],
    {
      enabled: projectId.length > 0 && (view === 'baseline' || variant === 'page'),
      onError: view === 'baseline' ? onError : undefined,
    },
  )

  const items = queueData?.items ?? []
  const counts = queueData?.counts ?? { all: 0, pending: 0, proposals: 0, issues: 0 }
  const suppressions = suppressionsData?.suppressions ?? []

  useEffect(() => {
    const validIds = new Set(items.map(i => i.memory.id))
    setSelectedIds(prev => {
      const next = prev.filter(id => validIds.has(id))
      return next.length === prev.length ? prev : next
    })
    setFocusedIndex(prev => (items.length === 0 ? 0 : Math.min(prev, items.length - 1)))
  }, [items])

  useEffect(() => {
    if (rejectingId !== null) rejectInputRef.current?.focus()
  }, [rejectingId])

  useEffect(() => {
    if (editingId !== null) inlineEditRef.current?.focus()
  }, [editingId])

  useEffect(() => {
    if (!baselineEditor) return
    baselineEditRef.current?.focus()
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') setBaselineEditor(null) }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [baselineEditor])

  const runAction = useCallback(async (key: string, fn: () => Promise<void>) => {
    setBusyKey(key)
    try {
      await fn()
      onMutated()
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }, [onMutated, onError])

  const handleApprove = useCallback((ids: readonly number[], inlineContent?: string) => {
    if (ids.length === 0) return
    void runAction(`approve-${ids.join(',')}`, async () => {
      if (ids.length === 1 && inlineContent !== undefined) {
        await api.approveMemories({ id: ids[0], content: inlineContent, sessionId })
      } else {
        await api.approveMemories({ ids, sessionId })
      }
      setEditingId(null)
      setRejectingId(null)
      setUndoState(null)
      setSelectedIds(prev => prev.filter(id => !ids.includes(id)))
      onNotice(t('review.approvedNotice', { count: ids.length }))
    })
  }, [api, sessionId, runAction, onNotice, t])

  const handleDemote = useCallback((ids: readonly number[], trackUndoFrom?: MemoryRecord) => {
    if (ids.length === 0) return
    void runAction(`demote-${ids.join(',')}`, async () => {
      await api.demoteMemories({ ids, sessionId })
      setEditingId(null)
      setRejectingId(null)
      setSelectedIds(prev => prev.filter(id => !ids.includes(id)))
      const msg = t('review.demotedNotice', { count: ids.length })
      if (trackUndoFrom && trackUndoFrom.approvalState === 'approved') {
        onNotice('')
        setUndoState({ kind: 'demote', id: trackUndoFrom.id, projectId: trackUndoFrom.projectId, summary: msg })
      } else {
        setUndoState(null)
        onNotice(msg)
      }
    })
  }, [api, sessionId, runAction, onNotice, t])

  const handleReject = useCallback((ids: readonly number[], reason?: string, singleMem?: MemoryRecord) => {
    if (ids.length === 0) return
    void runAction(`reject-${ids.join(',')}`, async () => {
      const trimmedReason = reason?.trim()
      await api.rejectMemories({ ids, reason: trimmedReason || undefined, sessionId })
      setRejectingId(null)
      setRejectReason('')
      setEditingId(null)
      setSelectedIds(prev => prev.filter(id => !ids.includes(id)))
      const msg = t('review.rejectedNotice', { count: ids.length })
      if (ids.length === 1 && singleMem) {
        onNotice('')
        setUndoState({ kind: 'reject', id: singleMem.id, projectId: singleMem.projectId, summary: msg })
      } else {
        setUndoState(null)
        onNotice(msg)
      }
    })
  }, [api, sessionId, runAction, onNotice, t])

  const handleAcceptProposal = useCallback((id: number) => {
    void runAction(`accept-prop-${id}`, async () => {
      await api.acceptProposal({ id, sessionId })
      setSelectedIds(prev => prev.filter(x => x !== id))
      setUndoState(null)
      onNotice(t('review.proposalAcceptedNotice', { id }))
    })
  }, [api, sessionId, runAction, onNotice, t])

  const handleDismissProposal = useCallback((id: number) => {
    void runAction(`dismiss-prop-${id}`, async () => {
      await api.dismissProposal({ id, sessionId })
      setSelectedIds(prev => prev.filter(x => x !== id))
      setUndoState(null)
      onNotice(t('review.proposalDismissedNotice', { id }))
    })
  }, [api, sessionId, runAction, onNotice, t])

  const handleResolveConflict = useCallback((mem: MemoryRecord, resolution: ConflictResolutionAction) => {
    void runAction(`conflict-${mem.id}-${resolution}`, async () => {
      await api.resolveConflict({ id: mem.id, resolution, projectId: mem.projectId || projectId })
      setSelectedIds(prev => prev.filter(x => x !== mem.id))
      setUndoState(null)
      onNotice(t('memories.conflictResolvedNotice', { id: mem.id }))
    })
  }, [api, projectId, runAction, onNotice, t])

  const handleRemoveSuppression = useCallback((id: number) => {
    void runAction(`rm-sup-${id}`, async () => {
      await api.removeSuppression({ id })
      onNotice(t('review.suppressionRemovedNotice', { id }))
    })
  }, [api, runAction, onNotice, t])

  const handleUndo = useCallback(() => {
    if (!undoState) return
    const current = undoState
    void runAction(`undo-${current.id}`, async () => {
      if (current.kind === 'reject') {
        await api.restoreMemory({ id: current.id, projectId: current.projectId })
      } else {
        await api.approveMemories({ id: current.id, sessionId })
      }
      setUndoState(null)
      onNotice(t('review.undoneNotice', { id: current.id }))
    })
  }, [undoState, api, sessionId, runAction, onNotice, t])

  const handleBaselineSave = (e: React.FormEvent) => {
    e.preventDefault()
    if (!baselineEditor) return
    const trimmed = baselineEditor.content.trim()
    const effectiveCategory = baselineEditor.scope === 'global' ? 'USER_PROFILE' : baselineEditor.category
    const maxChars = getMemoryMaxCharsForCategory(effectiveCategory)
    if (!trimmed || trimmed.length > maxChars) return
    void runAction(`baseline-edit-${baselineEditor.id}`, async () => {
      await api.updateMemory({
        projectId: baselineEditor.projectId,
        id: baselineEditor.id,
        category: effectiveCategory,
        importance: baselineEditor.importance,
        pinned: baselineEditor.pinned,
        content: trimmed,
      })
      onNotice(t('memories.updatedNotice', { id: baselineEditor.id }))
      setBaselineEditor(null)
    })
  }

  const handleBaselineArchive = (mem: MemoryRecord) => {
    void runAction(`baseline-archive-${mem.id}`, async () => {
      await api.archiveMemory({ projectId: mem.projectId, id: mem.id })
      onNotice(t('memories.archivedNotice', { id: mem.id }))
    })
  }

  useEffect(() => {
    if (view !== 'inbox' || items.length === 0) return
    if (editingId !== null || rejectingId !== null || historyTarget !== null || baselineEditor !== null) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || busyKey !== null) return
      if (isEditableTarget(e.target) || isEditableTarget(typeof document !== 'undefined' ? document.activeElement : null)) {
        return
      }
      const key = e.key.toLowerCase()
      if (key === 'j') {
        e.preventDefault()
        setFocusedIndex(prev => Math.min(items.length - 1, prev + 1))
        return
      }
      if (key === 'k') {
        e.preventDefault()
        setFocusedIndex(prev => Math.max(0, prev - 1))
        return
      }
      const current = items[focusedIndex]
      if (!current) return
      if (key === 'a') {
        e.preventDefault()
        if (current.primaryKind === 'proposal') handleAcceptProposal(current.memory.id)
        else handleApprove([current.memory.id])
        return
      }
      if (key === 'd') {
        e.preventDefault()
        if (current.primaryKind === 'proposal') handleDismissProposal(current.memory.id)
        else handleDemote([current.memory.id], current.memory)
        return
      }
      if (key === 'r') {
        e.preventDefault()
        handleReject([current.memory.id], undefined, current.memory)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    view,
    items,
    focusedIndex,
    editingId,
    rejectingId,
    historyTarget,
    baselineEditor,
    busyKey,
    handleApprove,
    handleDemote,
    handleReject,
    handleAcceptProposal,
    handleDismissProposal,
  ])

  const allSelected = items.length > 0 && selectedIds.length === items.length
  const toggleSelectAll = () => {
    if (allSelected) setSelectedIds([])
    else setSelectedIds(items.map(i => i.memory.id))
  }
  const toggleSelectOne = (id: number) => {
    setSelectedIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]))
  }

  const activeProjectDisplay =
    baselineData?.displayName
    ?? projects.find(p => p.projectId === projectId)?.displayName
    ?? (projectId === GLOBAL_PROJECT_ID ? t('memories.scopeGlobal') : projectId)

  const renderBaselineItemCard = (item: BaselinePreviewItem) => {
    const mem = item.memory
    const maxChars = getMemoryMaxCharsForCategory(mem.category)
    return (
      <article
        key={mem.id}
        className="dmm-baseline-item"
        data-truncated={item.truncated || undefined}
        data-testid={`baseline-item-${mem.id}`}
      >
        <div className="dmm-row-between">
          <div className="dmm-row" style={{ gap: 6 }}>
            <span className="dmm-cat-tag" title={mem.category}>
              <CategoryDot category={mem.category} />
              <span>{getCategoryLabel(t, mem.category)}</span>
            </span>
            <span className="dmm-id-tag">#{mem.id}</span>
            <HarnessBadge harness={mem.sourceHarness} t={t} />
            {mem.pinned && <span className="dmm-badge dmm-badge-accent">{t('memories.pinnedBadge')}</span>}
            <span className="dmm-badge dmm-badge-mono">{t('review.baselineTokenTag', { tokens: item.estimatedTokens })}</span>
            <CharCapMeter length={item.charLength} maxChars={maxChars} t={t} />
            {item.truncated && <span className="dmm-badge dmm-badge-warn">{t('review.baselineTruncatedBadge')}</span>}
          </div>
          <div className="dmm-card-actions">
            <button
              type="button"
              className="dmm-btn dmm-btn-ghost dmm-btn-sm"
              disabled={busyKey !== null}
              data-testid={`baseline-demote-${mem.id}`}
              onClick={() => handleDemote([mem.id], mem)}
            >
              {t('review.baselineDemote')}
            </button>
            <button
              type="button"
              className="dmm-btn dmm-btn-ghost dmm-btn-sm"
              disabled={busyKey !== null}
              data-testid={`baseline-edit-${mem.id}`}
              onClick={() => setBaselineEditor({
                id: mem.id,
                projectId: mem.projectId,
                scope: mem.scope,
                category: mem.category,
                importance: mem.importance,
                pinned: mem.pinned,
                content: mem.content,
              })}
            >
              {t('memories.edit')}
            </button>
            <button
              type="button"
              className="dmm-btn dmm-btn-ghost dmm-btn-sm dmm-btn-danger"
              disabled={busyKey !== null}
              data-testid={`baseline-archive-${mem.id}`}
              onClick={() => handleBaselineArchive(mem)}
            >
              {t('memories.archive')}
            </button>
          </div>
        </div>
        <div className="dmm-card-content">{mem.content}</div>
      </article>
    )
  }

  const renderDroppedBaselineCard = (mem: MemoryRecord) => {
    const maxChars = getMemoryMaxCharsForCategory(mem.category)
    return (
      <article
        key={`dropped-${mem.id}`}
        className="dmm-baseline-item"
        data-truncated="true"
        data-testid={`baseline-dropped-${mem.id}`}
      >
        <div className="dmm-row-between">
          <div className="dmm-row" style={{ gap: 6 }}>
            <span className="dmm-cat-tag" title={mem.category}>
              <CategoryDot category={mem.category} />
              <span>{getCategoryLabel(t, mem.category)}</span>
            </span>
            <span className="dmm-id-tag">#{mem.id}</span>
            <HarnessBadge harness={mem.sourceHarness} t={t} />
            <CharCapMeter length={mem.content.trim().length} maxChars={maxChars} t={t} />
            <span className="dmm-badge dmm-badge-warn">{t('review.baselineTruncatedBadge')}</span>
          </div>
          <div className="dmm-card-actions">
            <button
              type="button"
              className="dmm-btn dmm-btn-ghost dmm-btn-sm"
              disabled={busyKey !== null}
              onClick={() => handleDemote([mem.id], mem)}
            >
              {t('review.baselineDemote')}
            </button>
            <button
              type="button"
              className="dmm-btn dmm-btn-ghost dmm-btn-sm"
              disabled={busyKey !== null}
              onClick={() => setBaselineEditor({
                id: mem.id,
                projectId: mem.projectId,
                scope: mem.scope,
                category: mem.category,
                importance: mem.importance,
                pinned: mem.pinned,
                content: mem.content,
              })}
            >
              {t('memories.edit')}
            </button>
            <button
              type="button"
              className="dmm-btn dmm-btn-ghost dmm-btn-sm dmm-btn-danger"
              disabled={busyKey !== null}
              onClick={() => handleBaselineArchive(mem)}
            >
              {t('memories.archive')}
            </button>
          </div>
        </div>
        <div className="dmm-card-content">{mem.content}</div>
      </article>
    )
  }

  const renderInboxCard = (item: ReviewQueueItem, idx: number) => {
    const mem = item.memory
    const isFocused = idx === focusedIndex
    const isSelected = selectedIds.includes(mem.id)
    const isEditing = editingId === mem.id
    const isRejecting = rejectingId === mem.id
    const isProposal = item.primaryKind === 'proposal' && mem.proposalOp !== null
    const isConflict = mem.verificationState === 'conflict'
    const isStale = mem.verificationState === 'stale'
    const draftTrimmed = editDraft.trim()
    const draftOver = draftTrimmed.length > item.maxChars
    const displayCharLen = isProposal && mem.proposalOp === 'update' && mem.proposalContent
      ? mem.proposalContent.trim().length
      : mem.content.trim().length

    return (
      <article
        key={mem.id}
        className="dmm-card dmm-review-card"
        data-kind={item.primaryKind}
        data-severity={isConflict ? 'conflict' : isStale ? 'stale' : undefined}
        data-focused={isFocused || undefined}
        data-selected={isSelected || undefined}
        data-testid={`review-card-${mem.id}`}
        onClick={() => setFocusedIndex(idx)}
      >
        <div className="dmm-review-card-head">
          <div className="dmm-review-card-meta">
            <label className="dmm-checkbox" onClick={e => e.stopPropagation()}>
              <input
                type="checkbox"
                checked={isSelected}
                aria-label={t('review.selectItemAria', { id: mem.id })}
                onChange={() => toggleSelectOne(mem.id)}
              />
            </label>
            <span className="dmm-badge">{item.projectName}</span>
            <span className="dmm-cat-tag" title={mem.category}>
              <CategoryDot category={mem.category} />
              <span>{getCategoryLabel(t, mem.category)}</span>
            </span>
            <span className="dmm-id-tag">#{mem.id}</span>
            <HarnessBadge harness={mem.sourceHarness} t={t} />
            <ApprovalBadge state={mem.approvalState} t={t} />
            {isProposal && (
              <span className="dmm-badge dmm-badge-accent">
                {mem.proposalOp === 'archive' ? t('review.proposalArchiveTag') : t('review.proposalUpdateTag')}
              </span>
            )}
            {isConflict && <span className="dmm-badge dmm-badge-danger">{t('review.issueConflictTag')}</span>}
            {isStale && <span className="dmm-badge dmm-badge-warn">{t('review.issueStaleTag')}</span>}
            {!isProposal && item.willEnterBaseline && (
              <span className="dmm-badge dmm-badge-ok" data-testid={`review-enters-baseline-${mem.id}`}>
                {t('review.entersBaseline')}
              </span>
            )}
          </div>
          <div className="dmm-row" style={{ gap: 6 }}>
            <CharCapMeter
              length={isEditing ? draftTrimmed.length : displayCharLen}
              maxChars={item.maxChars}
              t={t}
              testId={`review-char-meter-${mem.id}`}
            />
          </div>
        </div>

        {isProposal ? (
          <div className="dmm-stack" style={{ gap: 8 }}>
            <div
              className="dmm-proposal-diff"
              data-mode={mem.proposalOp === 'archive' ? 'single' : 'split'}
              data-testid={`review-proposal-diff-${mem.id}`}
            >
              <div className="dmm-diff-panel dmm-diff-prev">
                <span className="dmm-diff-label">{t('review.diffCurrentLabel')}</span>
                <div className="dmm-diff-text">{mem.content}</div>
              </div>
              <div className="dmm-diff-panel dmm-diff-next" data-op={mem.proposalOp ?? undefined}>
                <span className="dmm-diff-label">
                  {mem.proposalOp === 'archive' ? t('review.proposalArchiveTag') : t('review.diffProposedLabel')}
                </span>
                <div className="dmm-diff-text">
                  {mem.proposalOp === 'archive' ? t('review.diffArchiveNotice') : (mem.proposalContent ?? '')}
                </div>
              </div>
            </div>
            {mem.proposalReason && (
              <div className="dmm-proposal-reason">
                <strong>{t('review.proposalReasonLabel')}: </strong>
                <span>{mem.proposalReason}</span>
              </div>
            )}
          </div>
        ) : isEditing ? (
          <div className="dmm-review-inline-editor" onClick={e => e.stopPropagation()}>
            <textarea
              ref={inlineEditRef}
              className="dmm-textarea"
              rows={3}
              data-over={draftOver || undefined}
              data-testid={`review-inline-textarea-${mem.id}`}
              value={editDraft}
              onChange={e => setEditDraft(e.target.value)}
            />
            {draftOver && (
              <span className="dmm-error-text" role="alert">
                {t('meter.charsOver', { max: item.maxChars, over: draftTrimmed.length - item.maxChars })}
              </span>
            )}
            <div className="dmm-row" style={{ justifyContent: 'flex-end', gap: 6 }}>
              <button
                type="button"
                className="dmm-btn dmm-btn-sm"
                onClick={() => { setEditingId(null); setEditDraft('') }}
              >
                {t('review.actionCancelEdit')}
              </button>
              <button
                type="button"
                className="dmm-btn dmm-btn-sm dmm-btn-primary"
                disabled={busyKey !== null || draftTrimmed.length === 0 || draftOver}
                data-testid={`review-save-approve-${mem.id}`}
                onClick={() => handleApprove([mem.id], draftTrimmed)}
              >
                {t('review.actionSaveAndApprove')}
              </button>
            </div>
          </div>
        ) : (
          <div className="dmm-card-content">{mem.content}</div>
        )}

        <div className="dmm-meta">
          <span>{t('memories.importance', { value: mem.importance })}</span>
          <span>{getSourceKindLabel(t, mem.sourceKind)}</span>
          <span>{t('memories.updatedAt', { time: formatShortTime(mem.proposalAt ?? mem.updatedAt, t) })}</span>
          {mem.backingFiles.slice(0, 3).map(file => <span key={file} className="dmm-meta-files">{file}</span>)}
        </div>

        {isConflict && (
          <div className="dmm-conflict-bar" data-testid={`review-conflict-bar-${mem.id}`} onClick={e => e.stopPropagation()}>
            <div className="dmm-row-between">
              <span className="dmm-conflict-title">
                <AlertTriangleIcon size={13} />
                <span>
                  {mem.conflictWithId != null
                    ? t('memories.conflictWithTitle', { id: mem.conflictWithId })
                    : t('memories.conflictTitle')}
                </span>
              </span>
              <button
                type="button"
                className="dmm-btn dmm-btn-ghost dmm-btn-sm"
                onClick={() => setHistoryTarget({ id: mem.id, projectId: mem.projectId || projectId })}
              >
                {t('memories.compareHistory')}
              </button>
            </div>
            {mem.conflictReason && <div className="dmm-conflict-reason">{mem.conflictReason}</div>}
            {item.conflictCounterpart && (
              <div className="dmm-proposal-reason">
                <strong>{t('history.counterpartMemoryLabel', { id: item.conflictCounterpart.id })}: </strong>
                <span>{item.conflictCounterpart.content}</span>
              </div>
            )}
            <div className="dmm-conflict-actions">
              <button
                type="button"
                className="dmm-btn dmm-btn-sm dmm-btn-primary"
                disabled={busyKey !== null}
                onClick={() => handleResolveConflict(mem, 'keep_current')}
              >
                {t('memories.conflictKeepCurrent')}
              </button>
              <button
                type="button"
                className="dmm-btn dmm-btn-sm dmm-btn-danger"
                disabled={busyKey !== null}
                onClick={() => handleResolveConflict(mem, 'archive_current')}
              >
                {t('memories.conflictArchiveCurrent')}
              </button>
              {mem.conflictWithId != null && (
                <button
                  type="button"
                  className="dmm-btn dmm-btn-sm"
                  disabled={busyKey !== null}
                  onClick={() => handleResolveConflict(mem, 'keep_counterpart')}
                >
                  {t('memories.conflictKeepCounterpart', { id: mem.conflictWithId })}
                </button>
              )}
              <button
                type="button"
                className="dmm-btn dmm-btn-sm"
                disabled={busyKey !== null}
                onClick={() => handleResolveConflict(mem, 'mark_verified')}
              >
                {t('memories.conflictMarkVerified')}
              </button>
            </div>
          </div>
        )}

        {isStale && !isConflict && (
          <div className="dmm-proposal-reason">{t('review.staleNotice')}</div>
        )}

        {isRejecting && (
          <form
            className="dmm-review-reject-bar"
            data-testid={`review-reject-form-${mem.id}`}
            onClick={e => e.stopPropagation()}
            onSubmit={e => {
              e.preventDefault()
              handleReject([mem.id], rejectReason, mem)
            }}
          >
            <input
              ref={rejectInputRef}
              type="text"
              className="dmm-input"
              aria-label={t('review.rejectReasonLabel')}
              placeholder={t('review.rejectReasonPlaceholder')}
              value={rejectReason}
              onChange={e => setRejectReason(e.target.value)}
              onKeyDown={e => { if (e.key === 'Escape') { setRejectingId(null); setRejectReason('') } }}
            />
            <button
              type="submit"
              className="dmm-btn dmm-btn-sm dmm-btn-danger"
              disabled={busyKey !== null}
              data-testid={`review-reject-confirm-${mem.id}`}
            >
              {t('review.rejectConfirm')}
            </button>
            <button
              type="button"
              className="dmm-btn dmm-btn-ghost dmm-btn-sm"
              onClick={() => { setRejectingId(null); setRejectReason('') }}
            >
              {t('review.actionCancelEdit')}
            </button>
          </form>
        )}

        <div className="dmm-review-card-actions" onClick={e => e.stopPropagation()}>
          {isProposal ? (
            <>
              <button
                type="button"
                className="dmm-btn dmm-btn-sm dmm-btn-primary"
                disabled={busyKey !== null}
                data-testid={`review-accept-proposal-${mem.id}`}
                onClick={() => handleAcceptProposal(mem.id)}
              >
                {t('review.actionAcceptProposal')}
              </button>
              <button
                type="button"
                className="dmm-btn dmm-btn-sm"
                disabled={busyKey !== null}
                data-testid={`review-dismiss-proposal-${mem.id}`}
                onClick={() => handleDismissProposal(mem.id)}
              >
                {t('review.actionDismissProposal')}
              </button>
            </>
          ) : (
            <>
              {(mem.approvalState === 'pending' || item.kinds.includes('pending')) && (
                <button
                  type="button"
                  className="dmm-btn dmm-btn-sm dmm-btn-ok"
                  disabled={busyKey !== null}
                  data-testid={`review-approve-${mem.id}`}
                  onClick={() => handleApprove([mem.id])}
                >
                  {t('review.actionApprove')}
                </button>
              )}
              {isStale && (
                <button
                  type="button"
                  className="dmm-btn dmm-btn-sm dmm-btn-ok"
                  disabled={busyKey !== null}
                  data-testid={`review-verify-stale-${mem.id}`}
                  onClick={() => handleResolveConflict(mem, 'mark_verified')}
                >
                  {t('review.actionKeepApproved')}
                </button>
              )}
              <button
                type="button"
                className="dmm-btn dmm-btn-sm"
                disabled={busyKey !== null}
                data-testid={`review-demote-${mem.id}`}
                onClick={() => handleDemote([mem.id], mem)}
              >
                {t('review.actionDemote')}
              </button>
              <button
                type="button"
                className="dmm-btn dmm-btn-sm dmm-btn-danger"
                disabled={busyKey !== null}
                data-testid={`review-reject-${mem.id}`}
                onClick={() => {
                  setEditingId(null)
                  setRejectingId(cur => (cur === mem.id ? null : mem.id))
                  setRejectReason('')
                }}
              >
                {t('review.actionReject')}
              </button>
              {!isEditing && (
                <button
                  type="button"
                  className="dmm-btn dmm-btn-ghost dmm-btn-sm"
                  disabled={busyKey !== null}
                  data-testid={`review-edit-${mem.id}`}
                  onClick={() => {
                    setRejectingId(null)
                    setEditingId(mem.id)
                    setEditDraft(mem.content)
                  }}
                >
                  {t('review.actionEditInline')}
                </button>
              )}
            </>
          )}
          <button
            type="button"
            className="dmm-btn dmm-btn-ghost dmm-btn-sm"
            onClick={() => setHistoryTarget({ id: mem.id, projectId: mem.projectId || projectId })}
          >
            {t('memories.history')}
          </button>
        </div>
      </article>
    )
  }

  const totalTruncatedOrDropped = baselineData
    ? (
      baselineData.droppedUserProfile.length
      + baselineData.droppedProjectMemories.length
      + baselineData.userProfileBudget.truncatedCount
      + baselineData.projectBudget.truncatedCount
    )
    : 0
  const droppedCombined = baselineData
    ? [...baselineData.droppedUserProfile, ...baselineData.droppedProjectMemories]
    : []

  const railPreviewItems = useMemo(() => {
    if (!baselineData) return []
    const globalPick = baselineData.userProfile.slice(0, 2)
    const projectPick = baselineData.projectMemories.slice(0, 2)
    const combined = [...globalPick, ...projectPick]
    if (combined.length < 4) {
      const remainingGlobal = baselineData.userProfile.slice(globalPick.length)
      const remainingProject = baselineData.projectMemories.slice(projectPick.length)
      combined.push(...remainingGlobal, ...remainingProject)
    }
    return combined.slice(0, 4)
  }, [baselineData])

  const totalBaselineIncluded = baselineData
    ? baselineData.userProfile.length + baselineData.projectMemories.length
    : 0
  const approvedTotal = overview
    ? overview.activeMemoryCount + overview.globalProfileCount
    : baselineData
      ? baselineData.userProfileBudget.eligibleCount + baselineData.projectBudget.eligibleCount
      : 0

  const renderBaselineRail = () => {
    if (baselineLoading && !baselineData) {
      return (
        <aside className="dmm-review-rail" data-testid="review-baseline-rail" aria-label={t('review.railBudgetTitle')}>
          <div className="dmm-rail-card">
            <span className="dmm-meta">{t('header.loading')}</span>
          </div>
        </aside>
      )
    }

    if (!baselineData) return null

    const globalSummary = baselineData.userProfileBudget
    const projectSummary = baselineData.projectBudget
    const globalState = getBudgetMeterState(globalSummary)
    const projectState = getBudgetMeterState(projectSummary)

    return (
      <aside className="dmm-review-rail" data-testid="review-baseline-rail" aria-label={t('review.railBudgetTitle')}>
        <section className="dmm-rail-card" data-testid="review-rail-budget-card">
          <div className="dmm-rail-card-head">
            <span className="dmm-rail-card-title">{t('review.railBudgetTitle')}</span>
            {totalTruncatedOrDropped > 0 ? (
              <span className="dmm-badge dmm-badge-warn" data-testid="review-rail-budget-status">
                {t('review.railTruncatedCount', { count: totalTruncatedOrDropped })}
              </span>
            ) : (
              <span className="dmm-badge dmm-badge-ok" data-testid="review-rail-budget-status">
                {t('review.railZeroTruncation')}
              </span>
            )}
          </div>

          <div className="dmm-rail-meter-block" data-testid="review-rail-budget-global">
            <div className="dmm-rail-meter-row">
              <span className="dmm-rail-meter-label">
                {t('review.railBudgetGlobalShort', {
                  included: globalSummary.includedCount,
                  eligible: globalSummary.eligibleCount,
                })}
              </span>
              <span className="dmm-rail-meter-val">
                {t('review.railBudgetTokensShort', {
                  used: globalSummary.usedTokens,
                  budget: globalSummary.budgetTokens,
                })}
              </span>
            </div>
            <progress
              className="dmm-budget-meter"
              max={Math.max(1, globalSummary.budgetTokens)}
              value={Math.min(globalSummary.usedTokens, Math.max(1, globalSummary.budgetTokens))}
              data-state={globalState}
              aria-label={`${t('review.budgetGlobalLabel')} ${globalSummary.usedTokens} / ${globalSummary.budgetTokens}`}
            />
          </div>

          {projectId !== GLOBAL_PROJECT_ID && (
            <div className="dmm-rail-meter-block" data-testid="review-rail-budget-project">
              <div className="dmm-rail-meter-row">
                <span className="dmm-rail-meter-label" title={activeProjectDisplay}>
                  {t('review.railBudgetProjectShort', {
                    project: activeProjectDisplay,
                    included: projectSummary.includedCount,
                    eligible: projectSummary.eligibleCount,
                  })}
                </span>
                <span className="dmm-rail-meter-val">
                  {t('review.railBudgetTokensShort', {
                    used: projectSummary.usedTokens,
                    budget: projectSummary.budgetTokens,
                  })}
                </span>
              </div>
              <progress
                className="dmm-budget-meter"
                max={Math.max(1, projectSummary.budgetTokens)}
                value={Math.min(projectSummary.usedTokens, Math.max(1, projectSummary.budgetTokens))}
                data-state={projectState}
                aria-label={`${t('review.budgetProjectLabel')} ${projectSummary.usedTokens} / ${projectSummary.budgetTokens}`}
              />
            </div>
          )}
        </section>

        <section className="dmm-rail-card" data-testid="review-rail-preview-card">
          <div className="dmm-rail-card-head">
            <span className="dmm-rail-card-title">{t('review.railPreviewTitle')}</span>
            <span className="dmm-rail-meta-mono">
              {t('review.railPreviewMeta', {
                count: totalBaselineIncluded,
                tokens: baselineData.totalEstimatedTokens,
              })}
            </span>
          </div>

          {railPreviewItems.length === 0 ? (
            <p className="dmm-meta" style={{ margin: 0 }}>{t('review.railEmptyPreview')}</p>
          ) : (
            <div className="dmm-rail-preview-list">
              {railPreviewItems.map(item => {
                const mem = item.memory
                const isGlobalItem = item.section === 'user-profile'
                return (
                  <div
                    key={mem.id}
                    className="dmm-rail-preview-item"
                    data-truncated={item.truncated || undefined}
                    data-testid={`review-rail-item-${mem.id}`}
                  >
                    <div className="dmm-rail-preview-head">
                      <span className="dmm-rail-preview-tag" data-global={isGlobalItem || undefined}>
                        {`#${mem.id} \u00b7 ${isGlobalItem ? t('review.railGlobalTag') : getCategoryLabel(t, mem.category)}${mem.pinned ? ` \u00b7 ${t('review.railPinTag')}` : ''}`}
                      </span>
                      <span className="dmm-rail-meta-mono">{t('review.baselineTokenTag', { tokens: item.estimatedTokens })}</span>
                    </div>
                    <div className="dmm-rail-preview-text">{mem.content}</div>
                    <div className="dmm-rail-preview-actions">
                      <button
                        type="button"
                        className="dmm-btn dmm-btn-ghost dmm-btn-xs"
                        disabled={busyKey !== null}
                        data-testid={`review-rail-demote-${mem.id}`}
                        onClick={() => handleDemote([mem.id], mem)}
                      >
                        {t('review.baselineDemote')}
                      </button>
                      <button
                        type="button"
                        className="dmm-btn dmm-btn-ghost dmm-btn-xs"
                        disabled={busyKey !== null}
                        data-testid={`review-rail-edit-${mem.id}`}
                        onClick={() => setBaselineEditor({
                          id: mem.id,
                          projectId: mem.projectId,
                          scope: mem.scope,
                          category: mem.category,
                          importance: mem.importance,
                          pinned: mem.pinned,
                          content: mem.content,
                        })}
                      >
                        {t('memories.edit')}
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          <button
            type="button"
            className="dmm-btn dmm-btn-sm dmm-rail-expand-btn"
            data-testid="review-rail-expand-baseline"
            onClick={() => setView('baseline')}
          >
            {t('review.railExpandBaseline')}
          </button>
        </section>
      </aside>
    )
  }

  const isAllCaughtUpEmpty = items.length === 0 && counts.all === 0 && filterProjectId === ALL_PROJECTS_SCOPE

  const baselineModalEffectiveCat: MemoryCategory | null = baselineEditor
    ? (baselineEditor.scope === 'global' ? 'USER_PROFILE' : baselineEditor.category)
    : null
  const baselineModalMaxChars = baselineModalEffectiveCat ? getMemoryMaxCharsForCategory(baselineModalEffectiveCat) : 280
  const baselineModalLen = baselineEditor ? baselineEditor.content.trim().length : 0
  const baselineModalOver = baselineModalLen > baselineModalMaxChars

  const renderToolbar = () => (
    <div className="dmm-review-toolbar">
      <Segmented
        ariaLabel={t('review.viewAria')}
        testId="review-view-toggle"
        value={view}
        options={[
          { value: 'inbox', label: t('review.viewInbox') },
          { value: 'baseline', label: t('review.viewBaseline') },
        ]}
        onChange={setView}
      />

      {view === 'inbox' ? (
        <div className="dmm-review-filters">
          <select
            name="reviewProject"
            className="dmm-select dmm-select-compact"
            aria-label={t('review.projectFilterAria')}
            data-testid="review-project-filter"
            value={filterProjectId}
            onChange={e => setFilterProjectId(e.target.value)}
          >
            <option value={ALL_PROJECTS_SCOPE}>{t('review.allProjects')}</option>
            {projects.map(p => (
              <option key={p.projectId} value={p.projectId}>
                {p.displayName}
              </option>
            ))}
          </select>
        </div>
      ) : (
        <span className="dmm-badge">
          {t('review.baselineProjectHint', { project: activeProjectDisplay })}
        </span>
      )}
    </div>
  )

  return (
    <div className="dmm-stack" data-testid="review-tab">
      {view === 'baseline' && renderToolbar()}

      {undoState && (
        <div className="dmm-review-undo-bar" data-testid="review-undo-bar" role="status">
          <span>{undoState.summary}</span>
          <div className="dmm-row" style={{ gap: 6 }}>
            <button
              type="button"
              className="dmm-btn dmm-btn-sm"
              disabled={busyKey !== null}
              data-testid="review-undo-btn"
              onClick={handleUndo}
            >
              <UndoIcon size={12} />
              <span>{t('review.actionUndo')}</span>
            </button>
            <button
              type="button"
              className="dmm-btn dmm-btn-ghost dmm-btn-sm"
              aria-label={t('common.dismiss')}
              onClick={() => setUndoState(null)}
            >
              <CloseIcon size={12} />
            </button>
          </div>
        </div>
      )}

      {view === 'inbox' ? (
        <div
          className={variant === 'page' ? 'dmm-review-workbench' : 'dmm-stack'}
          data-testid={variant === 'page' ? 'review-workbench-split' : undefined}
        >
          <div className="dmm-stack dmm-review-main" data-testid="review-inbox-view">
            {renderToolbar()}
            <div className="dmm-filter-strip">
              <div className="dmm-chips" role="group" aria-label={t('review.bucketAria')} data-testid="review-bucket-chips">
                {([
                  { key: 'all', label: t('review.bucket.all'), count: counts.all },
                  { key: 'pending', label: t('review.bucket.pending'), count: counts.pending },
                  { key: 'proposals', label: t('review.bucket.proposals'), count: counts.proposals },
                  { key: 'issues', label: t('review.bucket.issues'), count: counts.issues },
                ] as const).map(item => (
                  <button
                    key={item.key}
                    type="button"
                    className="dmm-chip"
                    data-active={bucket === item.key}
                    data-testid={`review-bucket-${item.key}`}
                    aria-pressed={bucket === item.key}
                    onClick={() => setBucket(item.key)}
                  >
                    <span>{item.label}</span>
                    <span className="dmm-tab-count">{item.count}</span>
                  </button>
                ))}
              </div>
            </div>

            {items.length > 0 && (
              <>
                <div
                  className="dmm-review-batch-bar"
                  role="toolbar"
                  aria-label={t('review.batchBarAria')}
                  data-has-selection={selectedIds.length > 0 || undefined}
                  data-testid="review-batch-bar"
                >
                  <div className="dmm-review-batch-left">
                    <label className="dmm-checkbox">
                      <input
                        type="checkbox"
                        checked={allSelected}
                        data-testid="review-select-all"
                        onChange={toggleSelectAll}
                      />
                      <span>{t('review.selectAll')}</span>
                    </label>
                    <span className="dmm-meta">
                      {selectedIds.length > 0
                        ? t('review.selectedCount', { count: selectedIds.length })
                        : t('review.batchBarHint')}
                    </span>
                    {selectedIds.length > 0 && (
                      <button
                        type="button"
                        className="dmm-btn dmm-btn-ghost dmm-btn-sm"
                        onClick={() => setSelectedIds([])}
                      >
                        {t('review.clearSelection')}
                      </button>
                    )}
                  </div>
                  <div className="dmm-review-batch-actions">
                    <button
                      type="button"
                      className="dmm-btn dmm-btn-sm dmm-btn-ok"
                      disabled={selectedIds.length === 0 || busyKey !== null}
                      data-testid="review-batch-approve"
                      onClick={() => handleApprove(selectedIds)}
                    >
                      {t('review.batchApprove', { count: selectedIds.length })}
                    </button>
                    <button
                      type="button"
                      className="dmm-btn dmm-btn-sm"
                      disabled={selectedIds.length === 0 || busyKey !== null}
                      data-testid="review-batch-demote"
                      onClick={() => handleDemote(selectedIds)}
                    >
                      {t('review.batchDemote', { count: selectedIds.length })}
                    </button>
                    <button
                      type="button"
                      className="dmm-btn dmm-btn-sm dmm-btn-danger"
                      disabled={selectedIds.length === 0 || busyKey !== null}
                      data-testid="review-batch-reject"
                      onClick={() => handleReject(selectedIds)}
                    >
                      {t('review.batchReject', { count: selectedIds.length })}
                    </button>
                  </div>
                </div>

                <div className="dmm-kbd-bar" aria-label={t('review.kbdAria')} data-testid="review-kbd-bar">
                  <span className="dmm-kbd-item">
                    <kbd className="dmm-kbd">J</kbd>
                    <kbd className="dmm-kbd">K</kbd>
                    <span>{t('review.kbdMove')}</span>
                  </span>
                  <span className="dmm-kbd-item">
                    <kbd className="dmm-kbd">A</kbd>
                    <span>{t('review.kbdApprove')}</span>
                  </span>
                  <span className="dmm-kbd-item">
                    <kbd className="dmm-kbd">D</kbd>
                    <span>{t('review.kbdDemote')}</span>
                  </span>
                  <span className="dmm-kbd-item">
                    <kbd className="dmm-kbd">R</kbd>
                    <span>{t('review.kbdReject')}</span>
                  </span>
                </div>
              </>
            )}

            {queueLoading && items.length === 0 ? (
              <div className="dmm-empty"><p className="dmm-empty-desc">{t('header.loading')}</p></div>
            ) : isAllCaughtUpEmpty ? (
              <div className="dmm-governance-empty" data-testid="review-inbox-empty">
                <div className="dmm-governance-hero">
                  <div className="dmm-governance-check" aria-hidden="true">
                    <CheckMiniIcon size={18} />
                  </div>
                  <h3 className="dmm-empty-title">
                    {projects.length > 0
                      ? t('review.allClearTitle', { projects: projects.length })
                      : t('review.emptyInboxTitle')}
                  </h3>
                  <p className="dmm-empty-desc">{t('review.allClearDesc')}</p>
                  <div className="dmm-governance-actions">
                    <button
                      type="button"
                      className="dmm-btn dmm-btn-primary dmm-btn-sm"
                      data-testid="review-cta-baseline"
                      onClick={() => setView('baseline')}
                    >
                      {t('review.ctaViewBaseline')}
                    </button>
                    {onNavigateTab && (
                      <button
                        type="button"
                        className="dmm-btn dmm-btn-sm"
                        data-testid="review-cta-memories"
                        onClick={() => onNavigateTab('memories')}
                      >
                        {t('review.ctaBrowseMemories')}
                      </button>
                    )}
                  </div>
                </div>

                <div className="dmm-governance-strip" data-testid="review-governance-strip">
                  <div className="dmm-governance-stat" data-testid="review-health-approved">
                    <span className="dmm-governance-stat-label">{t('review.healthApprovedLabel')}</span>
                    <div className="dmm-governance-stat-row">
                      <span className="dmm-governance-stat-val">{approvedTotal}</span>
                      <span className="dmm-governance-stat-sub dmm-governance-stat-ok">{t('review.healthApprovedSub')}</span>
                    </div>
                  </div>
                  <div className="dmm-governance-stat" data-testid="review-health-policy">
                    <span className="dmm-governance-stat-label">{t('review.healthPolicyLabel')}</span>
                    <div className="dmm-governance-stat-row">
                      <span className="dmm-governance-stat-val">{t('review.healthPolicyValue')}</span>
                      <span className="dmm-governance-stat-sub">{t('review.healthPolicySub')}</span>
                    </div>
                  </div>
                  <div className="dmm-governance-stat" data-testid="review-health-suppressions">
                    <span className="dmm-governance-stat-label">{t('review.healthSuppressionsLabel')}</span>
                    <div className="dmm-governance-stat-row">
                      <span className="dmm-governance-stat-val">{suppressions.length}</span>
                      <span className="dmm-governance-stat-sub">{t('review.healthSuppressionsSub')}</span>
                    </div>
                  </div>
                </div>
              </div>
            ) : items.length === 0 ? (
              <div className="dmm-empty" data-testid="review-inbox-empty">
                <div className="dmm-empty-icon"><CheckMiniIcon size={18} /></div>
                <h3 className="dmm-empty-title">{t('review.emptyBucketTitle')}</h3>
                <p className="dmm-empty-desc">{t('review.emptyBucketDesc')}</p>
                <button
                  type="button"
                  className="dmm-btn"
                  onClick={() => { setBucket('all'); setFilterProjectId(ALL_PROJECTS_SCOPE) }}
                >
                  {t('review.showAllBuckets')}
                </button>
              </div>
            ) : (
              <div className="dmm-stack" data-testid="review-inbox-list">
                {items.map((item, idx) => renderInboxCard(item, idx))}
              </div>
            )}

            <details className="dmm-suppressions-details" data-testid="review-suppressions-details">
              <summary className="dmm-suppressions-summary">
                <span className="dmm-suppressions-summary-left">
                  <span>{t('review.suppressionsTitle')}</span>
                </span>
                <span className="dmm-tab-count" data-testid="review-suppressions-count">{suppressions.length}</span>
              </summary>
              <div className="dmm-suppressions-body">
                <p className="dmm-section-desc" style={{ margin: 0 }}>{t('review.suppressionsHint')}</p>
                {suppressions.length === 0 ? (
                  <p className="dmm-meta" style={{ margin: 0 }}>{t('review.suppressionsEmpty')}</p>
                ) : (
                  suppressions.map(sup => (
                    <div key={sup.id} className="dmm-suppression-row" data-testid={`suppression-row-${sup.id}`}>
                      <div className="dmm-suppression-info">
                        <div className="dmm-row" style={{ gap: 6 }}>
                          <span className="dmm-badge">{sup.projectName}</span>
                          <span className="dmm-cat-tag">
                            <CategoryDot category={sup.category} />
                            <span>{getCategoryLabel(t, sup.category)}</span>
                          </span>
                          <span className="dmm-id-tag">#{sup.id}</span>
                        </div>
                        <div className="dmm-suppression-content">{sup.contentPreview}</div>
                        <div className="dmm-meta">
                          {sup.reason && (
                            <span className="dmm-suppression-reason">
                              {t('review.suppressionReason', { reason: sup.reason })}
                            </span>
                          )}
                          <span>{t('review.suppressionRejectedAt', { time: formatShortTime(sup.createdAt, t) })}</span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="dmm-btn dmm-btn-sm"
                        disabled={busyKey !== null}
                        data-testid={`remove-suppression-${sup.id}`}
                        onClick={() => handleRemoveSuppression(sup.id)}
                      >
                        {t('review.suppressionRemove')}
                      </button>
                    </div>
                  ))
                )}
              </div>
            </details>
          </div>
          {variant === 'page' && renderBaselineRail()}
        </div>
      ) : (
        <div className="dmm-stack" data-testid="review-baseline-view">
          <div>
            <h3 className="dmm-section-title">{t('review.baselineTitle')}</h3>
            <p className="dmm-section-desc">{t('review.baselineDesc')}</p>
          </div>

          {baselineLoading && !baselineData ? (
            <div className="dmm-empty"><p className="dmm-empty-desc">{t('header.loading')}</p></div>
          ) : !baselineData ? (
            <div className="dmm-empty">
              <div className="dmm-empty-icon"><LayersEmptyIcon size={18} /></div>
              <p className="dmm-empty-desc">{t('review.baselineEmptyAll')}</p>
            </div>
          ) : (
            <>
              <div className="dmm-budget-grid" data-testid="baseline-budget-grid">
                {([
                  {
                    key: 'global',
                    label: t('review.budgetGlobalLabel'),
                    summary: baselineData.userProfileBudget,
                  },
                  {
                    key: 'project',
                    label: t('review.budgetProjectLabel'),
                    summary: baselineData.projectBudget,
                  },
                ] as const).map(card => {
                  const state = getBudgetMeterState(card.summary)
                  const pct = computeBudgetPct(card.summary.usedTokens, card.summary.budgetTokens)
                  const maxVal = Math.max(1, card.summary.budgetTokens)
                  const curVal = Math.min(card.summary.usedTokens, maxVal)
                  return (
                    <div
                      key={card.key}
                      className="dmm-budget-card"
                      data-state={state}
                      data-testid={`baseline-budget-${card.key}`}
                    >
                      <div className="dmm-budget-head">
                        <span className="dmm-budget-label">{card.label}</span>
                        <span className="dmm-budget-stats">
                          {t('review.budgetUsage', {
                            used: card.summary.usedTokens,
                            budget: card.summary.budgetTokens,
                            pct,
                          })}
                        </span>
                      </div>
                      <progress
                        className="dmm-budget-meter"
                        max={maxVal}
                        value={curVal}
                        data-state={state}
                        aria-label={`${card.label} ${card.summary.usedTokens} / ${card.summary.budgetTokens}`}
                      />
                    </div>
                  )
                })}
              </div>

              {totalTruncatedOrDropped > 0 ? (
                <div className="dmm-baseline-warn" role="alert" data-testid="baseline-truncation-warning">
                  <AlertTriangleIcon size={15} />
                  <span>{t('review.budgetTruncatedWarn', { count: totalTruncatedOrDropped })}</span>
                </div>
              ) : (baselineData.userProfile.length + baselineData.projectMemories.length > 0) && (
                <div className="dmm-status-inline" data-testid="baseline-healthy-note">
                  <CheckMiniIcon size={13} />
                  <span>{t('review.budgetHealthy')}</span>
                </div>
              )}

              {baselineData.userProfile.length === 0 && baselineData.projectMemories.length === 0 && droppedCombined.length === 0 ? (
                <div className="dmm-empty" data-testid="baseline-empty">
                  <div className="dmm-empty-icon"><LayersEmptyIcon size={18} /></div>
                  <p className="dmm-empty-desc">{t('review.baselineEmptyAll')}</p>
                </div>
              ) : (
                <>
                  <section className="dmm-baseline-section" data-testid="baseline-global-section">
                    <div className="dmm-section-head">
                      <h4 className="dmm-section-title">{t('review.baselineGlobalSection')}</h4>
                      <span className="dmm-tab-count">{baselineData.userProfile.length}</span>
                    </div>
                    {baselineData.userProfile.length === 0 ? (
                      <p className="dmm-meta" style={{ margin: 0 }}>{t('review.baselineEmptyGlobal')}</p>
                    ) : (
                      baselineData.userProfile.map(renderBaselineItemCard)
                    )}
                  </section>

                  {projectId !== GLOBAL_PROJECT_ID && (
                    <section className="dmm-baseline-section" data-testid="baseline-project-section">
                      <div className="dmm-section-head">
                        <h4 className="dmm-section-title">{t('review.baselineProjectSection')}</h4>
                        <span className="dmm-tab-count">{baselineData.projectMemories.length}</span>
                      </div>
                      {baselineData.projectMemories.length === 0 ? (
                        <p className="dmm-meta" style={{ margin: 0 }}>{t('review.baselineEmptyProject')}</p>
                      ) : (
                        baselineData.projectMemories.map(renderBaselineItemCard)
                      )}
                    </section>
                  )}

                  {droppedCombined.length > 0 && (
                    <section className="dmm-baseline-section" data-testid="baseline-dropped-section">
                      <div className="dmm-section-head">
                        <h4 className="dmm-section-title">
                          {t('review.baselineTruncatedSection', { count: droppedCombined.length })}
                        </h4>
                      </div>
                      {droppedCombined.map(renderDroppedBaselineCard)}
                    </section>
                  )}
                </>
              )}
            </>
          )}
        </div>
      )}

      {historyTarget !== null && (
        <MemoryHistoryModal
          api={api}
          memoryId={historyTarget.id}
          projectId={historyTarget.projectId}
          t={t}
          onClose={() => setHistoryTarget(null)}
          onMutated={onMutated}
          onError={onError}
          onNotice={onNotice}
        />
      )}

      {baselineEditor && (
        <div
          className="dmm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('modal.editTitle', { id: baselineEditor.id })}
          onClick={e => { if (e.target === e.currentTarget) setBaselineEditor(null) }}
        >
          <form className="dmm-modal" onSubmit={handleBaselineSave}>
            <div className="dmm-row-between">
              <span className="dmm-modal-title">{t('modal.editTitle', { id: baselineEditor.id })}</span>
              <button
                type="button"
                className="dmm-btn dmm-btn-ghost"
                aria-label={t('common.close')}
                onClick={() => setBaselineEditor(null)}
              >
                <CloseIcon size={14} />
              </button>
            </div>

            {baselineEditor.scope !== 'global' && (
              <div className="dmm-field">
                <label className="dmm-label" htmlFor="dmm-baseline-category">{t('modal.category')}</label>
                <select
                  id="dmm-baseline-category"
                  name="category"
                  className="dmm-select"
                  value={baselineEditor.category}
                  onChange={e => setBaselineEditor({ ...baselineEditor, category: e.target.value as MemoryCategory })}
                >
                  {PROJECT_MEMORY_CATEGORIES.map(cat => (
                    <option key={cat} value={cat}>{getCategoryLabel(t, cat)}</option>
                  ))}
                </select>
              </div>
            )}

            <div className="dmm-field">
              <div className="dmm-row-between">
                <label className="dmm-label" htmlFor="dmm-baseline-content">{t('modal.content')}</label>
                <CharCapMeter
                  length={baselineModalLen}
                  maxChars={baselineModalMaxChars}
                  t={t}
                  testId="baseline-editor-char-meter"
                />
              </div>
              <textarea
                ref={baselineEditRef}
                id="dmm-baseline-content"
                className="dmm-textarea"
                rows={4}
                required
                data-over={baselineModalOver || undefined}
                value={baselineEditor.content}
                onChange={e => setBaselineEditor({ ...baselineEditor, content: e.target.value })}
              />
              {baselineModalOver && (
                <span className="dmm-error-text" role="alert">
                  {t('meter.charsOver', { max: baselineModalMaxChars, over: baselineModalLen - baselineModalMaxChars })}
                </span>
              )}
            </div>

            <div className="dmm-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="dmm-btn" onClick={() => setBaselineEditor(null)}>
                {t('modal.cancel')}
              </button>
              <button
                type="submit"
                className="dmm-btn dmm-btn-primary"
                disabled={busyKey !== null || baselineModalLen === 0 || baselineModalOver}
              >
                {t('modal.save')}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}
