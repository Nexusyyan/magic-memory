import React, { useCallback, useEffect, useRef, useState } from 'react'
import { GLOBAL_PROJECT_ID, type MagicMemoryOverview, type ProjectRecord } from '@magic-memory/core/types'
import type { MagicMemoryApi } from '../api.js'
import { createFallbackTranslator, type MagicMemoryLocaleKey, type TranslateFn } from '../locales.js'
import { ensureMagicMemoryStyles } from '../styles.js'
import { EpisodesTab } from './EpisodesTab.js'
import { MemoriesTab } from './MemoriesTab.js'
import { OpsTab } from './OpsTab.js'
import { ReviewTab } from './ReviewTab.js'
import { SettingsTab } from './SettingsTab.js'
import {
  CloseIcon,
  EpisodesNavIcon,
  MemoriesNavIcon,
  OpsNavIcon,
  RefreshIcon,
  ReviewNavIcon,
  SettingsIcon,
  SvgIcon,
} from './ui-helpers.js'

export type PanelTabKey = 'memories' | 'review' | 'episodes' | 'ops' | 'settings'

export interface MemoryPanelProps {
  api: MagicMemoryApi
  sessionId?: string
  initialProjectId?: string
  initialTab?: PanelTabKey
  externalRefreshToken?: number
  t?: TranslateFn
  variant?: 'sidebar' | 'page'
  theme?: 'light' | 'dark'
  styleTarget?: Document | ShadowRoot
  headerActions?: React.ReactNode
  footerActions?: React.ReactNode
  bindRefreshCommand?: (refresh: () => void) => () => void
}

const OPS_POLL_INTERVAL_MS = 25_000

export function MagicMemoryIcon({ size = 16, className }: { size?: number; className?: string }): React.ReactElement {
  return (
    <SvgIcon size={size} className={className}>
      <path d="M12 3.8L20 7.8L12 11.8L4 7.8L12 3.8Z" fill="currentColor" fillOpacity={0.18} />
      <path d="M4 12.1L12 16.1L20 12.1" />
      <path d="M4 16.2L12 20.2L20 16.2" />
    </SvgIcon>
  )
}

const DEFAULT_T = createFallbackTranslator('en')

const TABS: readonly {
  readonly key: PanelTabKey
  readonly labelKey: MagicMemoryLocaleKey
  readonly titleKey: MagicMemoryLocaleKey
  readonly subtitleKey: MagicMemoryLocaleKey
  readonly icon?: React.ReactNode
  readonly railIcon: React.ReactNode
  readonly count?: (ov: MagicMemoryOverview) => number | undefined
  readonly attention?: (ov: MagicMemoryOverview) => boolean
}[] = [
  {
    key: 'memories',
    labelKey: 'nav.memories',
    titleKey: 'nav.memories',
    subtitleKey: 'workbench.subtitle.memories',
    railIcon: <MemoriesNavIcon size={14} className="dmm-tab-rail-icon" />,
    count: ov => ov.activeMemoryCount + ov.globalProfileCount,
  },
  {
    key: 'review',
    labelKey: 'nav.review',
    titleKey: 'workbench.title.review',
    subtitleKey: 'workbench.subtitle.review',
    railIcon: <ReviewNavIcon size={14} className="dmm-tab-rail-icon" />,
    count: ov => {
      const n = ov.pendingReviewCount ?? 0
      return n > 0 ? n : undefined
    },
    attention: ov => (ov.pendingReviewCount ?? 0) > 0,
  },
  {
    key: 'episodes',
    labelKey: 'nav.episodes',
    titleKey: 'workbench.title.episodes',
    subtitleKey: 'workbench.subtitle.episodes',
    railIcon: <EpisodesNavIcon size={14} className="dmm-tab-rail-icon" />,
    count: ov => ov.episodeCount,
  },
  {
    key: 'ops',
    labelKey: 'nav.ops',
    titleKey: 'nav.ops',
    subtitleKey: 'workbench.subtitle.ops',
    railIcon: <OpsNavIcon size={14} className="dmm-tab-rail-icon" />,
    count: ov => {
      const n = ov.dreamerTasks.reduce((sum, task) => sum + task.backlogCount, 0) + (ov.queueStats?.pending ?? 0)
      return n > 0 ? n : undefined
    },
  },
  {
    key: 'settings',
    labelKey: 'nav.settings',
    titleKey: 'nav.settings',
    subtitleKey: 'settings.subtitle',
    icon: <SettingsIcon size={13} />,
    railIcon: <SettingsIcon size={14} className="dmm-tab-rail-icon" />,
  },
]

export function MemoryPanel({
  api,
  sessionId,
  initialProjectId,
  initialTab,
  externalRefreshToken,
  t = DEFAULT_T,
  variant = 'sidebar',
  theme,
  styleTarget,
  headerActions,
  footerActions,
  bindRefreshCommand,
}: MemoryPanelProps): React.ReactElement {
  const [activeTab, setActiveTab] = useState<PanelTabKey>(initialTab ?? 'memories')
  const [selectedProjectId, setSelectedProjectId] = useState<string | undefined>(initialProjectId)
  const [projects, setProjects] = useState<ProjectRecord[]>([])
  const [overview, setOverview] = useState<MagicMemoryOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshToken, setRefreshToken] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [pendingOpenCreate, setPendingOpenCreate] = useState(false)

  const resolvedProjectIdRef = useRef<string | undefined>(initialProjectId)
  const prevInitialProjectIdRef = useRef<string | undefined>(initialProjectId)
  const prevInitialTabRef = useRef<PanelTabKey | undefined>(initialTab)
  const prevExternalRefreshRef = useRef<number | undefined>(externalRefreshToken)
  const tabButtonRefs = useRef<Partial<Record<PanelTabKey, HTMLButtonElement | null>>>({})
  const openCreateFnRef = useRef<(() => void) | null>(null)

  useEffect(() => { ensureMagicMemoryStyles(styleTarget) }, [styleTarget])

  useEffect(() => {
    if (initialProjectId && initialProjectId !== prevInitialProjectIdRef.current) {
      prevInitialProjectIdRef.current = initialProjectId
      resolvedProjectIdRef.current = initialProjectId
      setSelectedProjectId(initialProjectId)
    }
  }, [initialProjectId])

  useEffect(() => {
    if (initialTab && initialTab !== prevInitialTabRef.current) {
      prevInitialTabRef.current = initialTab
      setActiveTab(initialTab)
      setError(null)
    }
  }, [initialTab])

  useEffect(() => {
    if (externalRefreshToken !== undefined && externalRefreshToken !== prevExternalRefreshRef.current) {
      prevExternalRefreshRef.current = externalRefreshToken
      setRefreshToken(n => n + 1)
    }
  }, [externalRefreshToken])

  const triggerRefresh = useCallback(() => setRefreshToken(n => n + 1), [])
  useEffect(() => (bindRefreshCommand ? bindRefreshCommand(triggerRefresh) : undefined), [bindRefreshCommand, triggerRefresh])

  const bindOpenCreateMemory = useCallback((fn: () => void) => {
    openCreateFnRef.current = fn
    return () => {
      if (openCreateFnRef.current === fn) openCreateFnRef.current = null
    }
  }, [])

  const handleOpenCreateMemory = useCallback(() => {
    if (activeTab === 'memories' && openCreateFnRef.current) {
      openCreateFnRef.current()
      return
    }
    setActiveTab('memories')
    setError(null)
    setPendingOpenCreate(true)
  }, [activeTab])

  const handleOpenCreateHandled = useCallback(() => {
    setPendingOpenCreate(false)
  }, [])

  const handleNavigateTab = useCallback((tab: PanelTabKey) => {
    setActiveTab(tab)
    setError(null)
  }, [])

  useEffect(() => {
    if (activeTab !== 'ops') return
    let timer: ReturnType<typeof setInterval> | null = null
    const stop = () => {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    }
    const start = () => {
      if (timer !== null) return
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
          stop()
          return
        }
        setRefreshToken(n => n + 1)
      }, OPS_POLL_INTERVAL_MS)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') start()
      else stop()
    }
    start()
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    return () => {
      stop()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [activeTab])

  useEffect(() => {
    const controller = new AbortController()
    let settled = false
    setLoading(true)
    const targetProjectId = selectedProjectId ?? resolvedProjectIdRef.current
    api.getOverview({ projectId: targetProjectId, sessionId }, controller.signal)
      .then(res => {
        if (controller.signal.aborted) return
        if (res.overview.project?.projectId) {
          resolvedProjectIdRef.current = res.overview.project.projectId
        }
        setOverview(res.overview)
        setProjects(res.projects)
        setError(null)
      })
      .catch(err => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        settled = true
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => {
      if (!settled) controller.abort()
    }
  }, [api, selectedProjectId, sessionId, refreshToken])

  const handleError = useCallback((msg: string) => setError(msg), [])
  const handleNotice = useCallback((msg: string) => { setNotice(msg || null); setError(null) }, [])

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    let nextIdx: number | null = null
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') nextIdx = (idx + 1) % TABS.length
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') nextIdx = (idx - 1 + TABS.length) % TABS.length
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = TABS.length - 1
    if (nextIdx === null) return
    e.preventDefault()
    const nextTab = TABS[nextIdx]!.key
    setActiveTab(nextTab)
    setError(null)
    tabButtonRefs.current[nextTab]?.focus()
  }

  const activeProjectId = selectedProjectId ?? overview?.project?.projectId ?? ''
  const shared = { api, projectId: activeProjectId, t, refreshToken, onMutated: triggerRefresh, onError: handleError, onNotice: handleNotice }
  const isInitialBootLoading = !overview && !error
  const activeTabMeta = TABS.find(tab => tab.key === activeTab) ?? TABS[0]!

  const renderProjectOptions = () =>
    projects.map(p => (
      <option
        key={p.projectId}
        value={p.projectId}
        title={p.projectId === GLOBAL_PROJECT_ID ? t('header.globalProjectSublabel') : p.canonicalRoot || undefined}
      >
        {p.displayName}
      </option>
    ))

  const handleProjectChange = (nextId: string) => {
    resolvedProjectIdRef.current = nextId
    setSelectedProjectId(nextId)
  }

  const renderBanners = () => (
    <>
      {error && (
        <div className="dmm-banner dmm-banner-error" role="alert">
          <span>{error}</span>
          <button type="button" className="dmm-btn dmm-btn-ghost" onClick={() => setError(null)} aria-label={t('common.dismiss')}>
            <CloseIcon size={13} />
          </button>
        </div>
      )}

      {notice && !error && (
        <div className="dmm-banner dmm-banner-info" role="status">
          <span>{notice}</span>
          <button type="button" className="dmm-btn dmm-btn-ghost" onClick={() => setNotice(null)} aria-label={t('common.dismiss')}>
            <CloseIcon size={13} />
          </button>
        </div>
      )}
    </>
  )

  const renderTabBody = () => (
    <main
      className="dmm-body"
      role="tabpanel"
      id={`dmm-tabpanel-${activeTab}`}
      aria-labelledby={`dmm-tab-${activeTab}`}
    >
      {isInitialBootLoading ? (
        <div className="dmm-empty"><p className="dmm-empty-desc">{t('header.loading')}</p></div>
      ) : activeTab === 'memories' ? (
        <MemoriesTab
          {...shared}
          sessionId={sessionId}
          overview={overview}
          hideInlineCreateButton={variant === 'page'}
          openCreateRequested={pendingOpenCreate}
          onOpenCreateHandled={handleOpenCreateHandled}
          bindOpenCreate={bindOpenCreateMemory}
        />
      ) : activeTab === 'review' ? (
        <ReviewTab
          {...shared}
          projects={projects}
          sessionId={sessionId}
          variant={variant}
          overview={overview}
          onNavigateTab={handleNavigateTab}
        />
      ) : activeTab === 'episodes' ? (
        <EpisodesTab {...shared} sessionId={sessionId} />
      ) : activeTab === 'settings' ? (
        <SettingsTab {...shared} />
      ) : overview ? (
        <OpsTab {...shared} overview={overview} projects={projects} />
      ) : (
        <div className="dmm-empty"><p className="dmm-empty-desc">{t('header.loading')}</p></div>
      )}
    </main>
  )

  if (variant === 'page') {
    const railUtilityContent = footerActions ?? headerActions
    const extraCanvasActions = footerActions && headerActions ? headerActions : null
    const showCreateAction = activeTab === 'memories' || activeTab === 'review'

    return (
      <div className="dmm-page" data-dmm-theme={theme}>
        <div className="dmm-root dmm-workbench" data-testid="magic-memory-panel" data-variant="page" data-dmm-theme={theme}>
          <aside className="dmm-rail" data-testid="dmm-workbench-rail">
            <div className="dmm-rail-brand">
              <div className="dmm-title-group">
                <span className="dmm-title-icon"><MagicMemoryIcon size={17} /></span>
                <div className="dmm-brand-text">
                  <span className="dmm-title">{t('tab.title')}</span>
                  <span className="dmm-rail-status" data-online={Boolean(overview) || undefined}>
                    <span className="dmm-status-dot" aria-hidden="true" />
                    <span>
                      {overview
                        ? t('workbench.statusOnline', { version: overview.schemaVersion })
                        : t('workbench.statusConnecting')}
                    </span>
                  </span>
                </div>
              </div>
            </div>

            {projects.length > 0 && (
              <div className="dmm-workspace-card" data-testid="dmm-workspace-switcher">
                <span className="dmm-workspace-label" aria-hidden="true">{t('workbench.workspace')}</span>
                <select
                  name="project"
                  className="dmm-select dmm-select-workspace"
                  aria-label={t('header.project')}
                  value={activeProjectId}
                  onChange={e => handleProjectChange(e.target.value)}
                >
                  {renderProjectOptions()}
                </select>
              </div>
            )}

            <nav className="dmm-tabs dmm-rail-nav" role="tablist" aria-label={t('nav.ariaLabel')}>
              {TABS.map((tab, idx) => {
                const badge = overview && tab.count ? tab.count(overview) : undefined
                const isAttention = Boolean(overview && tab.attention && tab.attention(overview))
                const selected = activeTab === tab.key
                return (
                  <button
                    key={tab.key}
                    ref={el => { tabButtonRefs.current[tab.key] = el }}
                    id={`dmm-tab-${tab.key}`}
                    type="button"
                    role="tab"
                    className="dmm-tab"
                    aria-selected={selected}
                    aria-controls={`dmm-tabpanel-${tab.key}`}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => { setActiveTab(tab.key); setError(null) }}
                    onKeyDown={e => handleTabKeyDown(e, idx)}
                  >
                    <span className="dmm-tab-main">
                      {tab.railIcon}
                      <span>{t(tab.labelKey)}</span>
                    </span>
                    {badge !== undefined && (
                      <span
                        className="dmm-tab-count"
                        data-attention={isAttention || undefined}
                        data-testid={tab.key === 'review' ? 'review-tab-badge' : undefined}
                      >
                        {badge}
                      </span>
                    )}
                  </button>
                )
              })}
            </nav>

            <div className="dmm-rail-footer" data-testid="dmm-rail-footer" data-has-actions={Boolean(railUtilityContent) || undefined}>
              {railUtilityContent ? (
                <div className="dmm-rail-footer-actions">{railUtilityContent}</div>
              ) : overview ? (
                <span className="dmm-rail-runtime-meta">
                  {t('workbench.footerRuntime', { version: overview.schemaVersion })}
                </span>
              ) : null}
            </div>
          </aside>

          <div className="dmm-canvas-wrap">
            <div className="dmm-canvas">
              <header className="dmm-canvas-header" data-testid="dmm-canvas-header">
                <div className="dmm-canvas-title-block">
                  <h1 className="dmm-canvas-title">{t(activeTabMeta.titleKey)}</h1>
                  <p className="dmm-canvas-subtitle">{t(activeTabMeta.subtitleKey)}</p>
                </div>
                <div className="dmm-canvas-actions">
                  {extraCanvasActions}
                  <button type="button" className="dmm-btn dmm-btn-sm" disabled={loading} onClick={triggerRefresh}>
                    <RefreshIcon size={13} spinning={loading} />
                    <span>{loading ? t('header.loading') : t('header.refresh')}</span>
                  </button>
                  {showCreateAction && (
                    <button type="button" className="dmm-btn dmm-btn-primary dmm-btn-sm" onClick={handleOpenCreateMemory}>
                      + {t('memories.add')}
                    </button>
                  )}
                </div>
              </header>

              {renderBanners()}
              {renderTabBody()}
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="dmm-root" data-testid="magic-memory-panel" data-variant={variant} data-dmm-theme={theme}>
      <header className="dmm-header">
        <div className="dmm-title-block">
          <div className="dmm-title-group">
            <span className="dmm-title-icon"><MagicMemoryIcon size={15} /></span>
            <span className="dmm-title">{t('tab.title')}</span>
          </div>
        </div>

        <div className="dmm-header-controls">
          {projects.length > 0 && (
            <select
              name="project"
              className="dmm-select dmm-select-compact"
              aria-label={t('header.project')}
              value={activeProjectId}
              onChange={e => handleProjectChange(e.target.value)}
            >
              {renderProjectOptions()}
            </select>
          )}
          <button type="button" className="dmm-btn" disabled={loading} onClick={triggerRefresh}>
            <RefreshIcon size={13} spinning={loading} />
            <span>{loading ? t('header.loading') : t('header.refresh')}</span>
          </button>
          {headerActions ?? footerActions}
        </div>
      </header>

      <nav className="dmm-tabs" role="tablist" aria-label={t('nav.ariaLabel')}>
        {TABS.map((tab, idx) => {
          const badge = overview && tab.count ? tab.count(overview) : undefined
          const isAttention = Boolean(overview && tab.attention && tab.attention(overview))
          const selected = activeTab === tab.key
          return (
            <button
              key={tab.key}
              ref={el => { tabButtonRefs.current[tab.key] = el }}
              id={`dmm-tab-${tab.key}`}
              type="button"
              role="tab"
              className="dmm-tab"
              aria-selected={selected}
              aria-controls={`dmm-tabpanel-${tab.key}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => { setActiveTab(tab.key); setError(null) }}
              onKeyDown={e => handleTabKeyDown(e, idx)}
            >
              {tab.icon}
              <span>{t(tab.labelKey)}</span>
              {badge !== undefined && (
                <span
                  className="dmm-tab-count"
                  data-attention={isAttention || undefined}
                  data-testid={tab.key === 'review' ? 'review-tab-badge' : undefined}
                >
                  {badge}
                </span>
              )}
            </button>
          )
        })}
      </nav>

      {renderBanners()}
      {renderTabBody()}
    </div>
  )
}
