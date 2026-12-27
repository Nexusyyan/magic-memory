/**
 * Shared multi-harness lifecycle hook engine (`baseline`, `recall`, `ingest_turn`).
 * Gives external harnesses (Pi, Claude Code, Codex, Gemini CLI, OpenCode, Cursor, Hermes,
 * and custom agents) the exact same memory pipeline as AGY and DSH:
 * - Workspace/project identity resolution with plugin-root, ephemeral-scratch, and
 *   multi-repo container protection.
 * - Deterministic KV-cache-stable baseline injection & post-compaction re-anchoring.
 * - Bounded-latency Auto-Search recall with Gemini Decision 2 active gate and session dedup.
 * - Incremental transcript or structured turn ingestion into `session_highlights` and
 *   the Calm-Memory `turn_queue`.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { MemoryEngine } from '../engine/memory-engine.js'
import { redactSecrets } from '../search/tokenizer.js'
import { GLOBAL_PROJECT_ID, normalizeHarnessId, type HarnessId } from '../shared/types.js'
import { isMultiRepoContainerDir, normalizeCanonicalPath } from '../storage/project-identity.js'
import { isInternalInvocationEnv } from './agy-hook-handler.js'
import {
  GLOBAL_DISPLAY_NAME,
  isEphemeralWorkspaceDir,
  isPluginInstallRoot,
} from './agy-project-context.js'
import {
  countClaudeTranscriptLines,
  parseClaudeTranscriptIncremental,
  stripClaudeSyntheticMemoryTags,
} from './claude-transcript-parser.js'
import {
  buildAndCommitBaseline,
  isEffectiveContainerDir,
  runAutoSearchRecall,
} from './injection-coordinator.js'

export type LifecycleHookAction = 'baseline' | 'recall' | 'ingest_turn'

export interface LifecycleHighlightInput {
  readonly role: 'user' | 'assistant'
  readonly content: string
  readonly seq?: number
}

export interface LifecycleHookRequest {
  readonly action: LifecycleHookAction
  readonly sourceHarness: HarnessId
  readonly sessionId: string
  readonly cwd?: string
  readonly projectId?: string
  readonly isSubagent?: boolean
  readonly isReanchor?: boolean
  readonly prompt?: string
  readonly maxLatencyMs?: number
  readonly enableDecisionCache?: boolean
  readonly userPrompt?: string
  readonly assistantResponse?: string
  readonly toolSummary?: string
  readonly eventId?: string
  readonly highlights?: readonly LifecycleHighlightInput[]
  readonly transcriptPath?: string
  readonly lastAssistantMessage?: string
  readonly reason?: 'stop' | 'pre_compact' | 'manual'
}

export interface LifecycleHookResponse {
  readonly ok: true
  readonly action: LifecycleHookAction
  readonly projectId: string
  readonly displayName: string
  readonly skippedReason?: string
  readonly injected?: boolean
  readonly text?: string
  readonly includedIds?: readonly number[]
  readonly hitCount?: number
  readonly decisionApplied?: boolean
  readonly enqueued?: boolean
  readonly deduplicated?: boolean
  readonly turnId?: number
  readonly highlightsRecorded?: number
  readonly nextTranscriptLine?: number
}

export interface HandleLifecycleHookOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
}

interface ResolvedLifecycleProject {
  readonly projectId: string
  readonly displayName: string
  readonly canonicalRoot: string
  readonly isContainerDir: boolean
  readonly isGlobalOnly: boolean
}

function toLifecycleProject(
  engine: MemoryEngine,
  projectId: string,
  displayName: string,
  canonicalRoot: string,
  rawContainerDir: boolean,
): ResolvedLifecycleProject {
  return {
    projectId,
    displayName,
    canonicalRoot,
    isContainerDir: isEffectiveContainerDir(engine, { projectId, isContainerDir: rawContainerDir }),
    isGlobalOnly: false,
  }
}

function makeGlobalOnlyProject(): ResolvedLifecycleProject {
  return {
    projectId: GLOBAL_PROJECT_ID,
    displayName: GLOBAL_DISPLAY_NAME,
    canonicalRoot: '',
    isContainerDir: false,
    isGlobalOnly: true,
  }
}

async function resolveLifecycleProject(
  engine: MemoryEngine,
  sessionId: string,
  req: LifecycleHookRequest,
  env: NodeJS.ProcessEnv,
  forceGitProbe: boolean,
): Promise<ResolvedLifecycleProject> {
  const explicitProjectId = req.projectId?.trim()
  if (explicitProjectId) {
    if (explicitProjectId === GLOBAL_PROJECT_ID) {
      return makeGlobalOnlyProject()
    }
    const existing = engine.getProject(explicitProjectId)
    if (existing) {
      const rawContainer =
        existing.projectId.startsWith('dir:') && existing.canonicalRoot.length > 0
          ? isMultiRepoContainerDir(existing.canonicalRoot)
          : false
      return toLifecycleProject(
        engine,
        existing.projectId,
        existing.displayName,
        existing.canonicalRoot,
        rawContainer,
      )
    }
    return {
      projectId: explicitProjectId,
      displayName: explicitProjectId,
      canonicalRoot: '',
      isContainerDir: false,
      isGlobalOnly: false,
    }
  }

  const rawCwd = req.cwd?.trim() ?? ''
  if (rawCwd.length > 0) {
    if (isPluginInstallRoot(rawCwd, env) || isEphemeralWorkspaceDir(rawCwd)) {
      return makeGlobalOnlyProject()
    }

    const cachedIdentity = engine.projectResolver.getCached(rawCwd)
    if (cachedIdentity) {
      const existingProj = engine.getProject(cachedIdentity.projectId)
      if (existingProj) {
        return toLifecycleProject(
          engine,
          existingProj.projectId,
          existingProj.displayName,
          existingProj.canonicalRoot,
          cachedIdentity.isContainerDir,
        )
      }
    }

    const normDir = normalizeCanonicalPath(rawCwd)
    const existingSession = engine.getSessionState(sessionId)
    if (!forceGitProbe && existingSession?.projectId && existingSession.projectId !== GLOBAL_PROJECT_ID) {
      const existingProj = engine.getProject(existingSession.projectId)
      if (
        existingProj?.canonicalRoot
        && (normDir === existingProj.canonicalRoot || normDir.startsWith(`${existingProj.canonicalRoot}/`))
      ) {
        const rawContainer = existingProj.projectId.startsWith('dir:')
          ? isMultiRepoContainerDir(existingProj.canonicalRoot)
          : false
        return toLifecycleProject(
          engine,
          existingProj.projectId,
          existingProj.displayName,
          existingProj.canonicalRoot,
          rawContainer,
        )
      }
    }

    for (const proj of engine.listProjects()) {
      if (!proj.canonicalRoot || normDir !== proj.canonicalRoot) continue
      if (proj.projectId.startsWith('git:') && existsSync(join(proj.canonicalRoot, '.git'))) {
        return toLifecycleProject(engine, proj.projectId, proj.displayName, proj.canonicalRoot, false)
      }
      if (!forceGitProbe) {
        const rawContainer = proj.projectId.startsWith('dir:')
          ? isMultiRepoContainerDir(proj.canonicalRoot)
          : false
        return toLifecycleProject(engine, proj.projectId, proj.displayName, proj.canonicalRoot, rawContainer)
      }
    }

    const resolved = await engine.resolveAndRegisterProject(rawCwd)
    return toLifecycleProject(
      engine,
      resolved.projectId,
      resolved.displayName,
      resolved.canonicalRoot,
      resolved.isContainerDir,
    )
  }

  const existingSession = engine.getSessionState(sessionId)
  if (existingSession?.projectId && existingSession.projectId !== GLOBAL_PROJECT_ID) {
    const existingProj = engine.getProject(existingSession.projectId)
    if (
      existingProj
      && !isEphemeralWorkspaceDir(existingProj.canonicalRoot)
      && !isPluginInstallRoot(existingProj.canonicalRoot, env)
    ) {
      const rawContainer = existingProj.projectId.startsWith('dir:')
        ? isMultiRepoContainerDir(existingProj.canonicalRoot)
        : false
      return toLifecycleProject(
        engine,
        existingProj.projectId,
        existingProj.displayName,
        existingProj.canonicalRoot,
        rawContainer,
      )
    }
  }

  return makeGlobalOnlyProject()
}

function readTranscriptLineCountIfPresent(transcriptPath?: string): number | undefined {
  const trimmed = transcriptPath?.trim()
  if (!trimmed || !existsSync(trimmed)) return undefined
  return countClaudeTranscriptLines(trimmed)
}

function countSessionHighlights(engine: MemoryEngine, sessionId: string): number {
  const row = engine.storage
    .prepareCached('SELECT COUNT(*) AS cnt FROM session_highlights WHERE session_id = ?')
    .get(sessionId) as { cnt?: number } | undefined
  return Number(row?.cnt ?? 0)
}

function getMaxHighlightSeq(engine: MemoryEngine, sessionId: string): number {
  const row = engine.storage
    .prepareCached('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM session_highlights WHERE session_id = ?')
    .get(sessionId) as { max_seq?: number } | undefined
  return Number(row?.max_seq ?? 0)
}

export async function handleLifecycleHookEvent(
  engine: MemoryEngine,
  req: LifecycleHookRequest,
  options?: HandleLifecycleHookOptions,
): Promise<LifecycleHookResponse> {
  const env = options?.env ?? process.env
  if (isInternalInvocationEnv(env)) {
    return {
      ok: true,
      action: req.action,
      projectId: GLOBAL_PROJECT_ID,
      displayName: GLOBAL_DISPLAY_NAME,
      skippedReason: 'internal_invocation',
      ...(req.action === 'ingest_turn' ? { enqueued: false, highlightsRecorded: 0 } : { injected: false }),
    }
  }

  const cfg = engine.getConfig()
  if (!cfg.enabled) {
    const fallbackId = req.projectId?.trim() || GLOBAL_PROJECT_ID
    const fallbackProj = fallbackId !== GLOBAL_PROJECT_ID ? engine.getProject(fallbackId) : null
    return {
      ok: true,
      action: req.action,
      projectId: fallbackProj?.projectId ?? fallbackId,
      displayName: fallbackProj?.displayName ?? (fallbackId === GLOBAL_PROJECT_ID ? GLOBAL_DISPLAY_NAME : fallbackId),
      skippedReason: 'disabled',
      ...(req.action === 'ingest_turn' ? { enqueued: false, highlightsRecorded: 0 } : { injected: false }),
    }
  }

  const sourceHarness: HarnessId = normalizeHarnessId(req.sourceHarness) ?? 'unknown'
  const sessionId = req.sessionId?.trim() || `${sourceHarness}-default-session`
  const project = await resolveLifecycleProject(engine, sessionId, req, env, req.action === 'baseline')
  const existingState = engine.getSessionState(sessionId)
  const isSubagent = req.isSubagent === true || (req.isSubagent === undefined && existingState?.isSubagent === true)

  if (isSubagent && cfg.subagentPolicy !== 'full') {
    const lineCount = readTranscriptLineCountIfPresent(req.transcriptPath)
    if (req.action === 'baseline') {
      engine.updateSessionState(sessionId, project.projectId, true, {
        sourceHarness,
        ...(lineCount !== undefined ? { lastTranscriptLine: lineCount } : {}),
        incTotalSteps: 1,
      })
      return {
        ok: true,
        action: 'baseline',
        projectId: project.projectId,
        displayName: project.displayName,
        skippedReason: 'subagent_policy',
        injected: false,
        ...(lineCount !== undefined ? { nextTranscriptLine: lineCount } : {}),
      }
    }
    if (req.action === 'recall') {
      engine.updateSessionState(sessionId, project.projectId, true, {
        sourceHarness,
        incTotalSteps: 1,
        incDeferSteps: 1,
      })
      return {
        ok: true,
        action: 'recall',
        projectId: project.projectId,
        displayName: project.displayName,
        skippedReason: 'subagent_policy',
        injected: false,
        hitCount: 0,
        decisionApplied: false,
      }
    }
    engine.updateSessionState(sessionId, project.projectId, true, {
      sourceHarness,
      ...(lineCount !== undefined ? { lastTranscriptLine: lineCount } : {}),
    })
    return {
      ok: true,
      action: 'ingest_turn',
      projectId: project.projectId,
      displayName: project.displayName,
      skippedReason: 'subagent_policy',
      enqueued: false,
      highlightsRecorded: 0,
      ...(lineCount !== undefined ? { nextTranscriptLine: lineCount } : {}),
    }
  }

  // -- 1. baseline ------------------------------------------------------------
  if (req.action === 'baseline') {
    const isReanchor = req.isReanchor === true
    const lineCount = readTranscriptLineCountIfPresent(req.transcriptPath)

    if (!isReanchor && !cfg.injectOnStart) {
      engine.updateSessionState(sessionId, project.projectId, isSubagent, {
        sourceHarness,
        ...(lineCount !== undefined ? { lastTranscriptLine: lineCount } : {}),
        incTotalSteps: 1,
      })
      return {
        ok: true,
        action: 'baseline',
        projectId: project.projectId,
        displayName: project.displayName,
        skippedReason: 'inject_on_start_disabled',
        injected: false,
        ...(lineCount !== undefined ? { nextTranscriptLine: lineCount } : {}),
      }
    }

    if (isReanchor && !cfg.reanchorAfterCompaction) {
      engine.updateSessionState(sessionId, project.projectId, isSubagent, {
        sourceHarness,
        ...(lineCount !== undefined ? { lastTranscriptLine: lineCount } : {}),
        incTotalSteps: 1,
      })
      return {
        ok: true,
        action: 'baseline',
        projectId: project.projectId,
        displayName: project.displayName,
        skippedReason: 'reanchor_disabled',
        injected: false,
        ...(lineCount !== undefined ? { nextTranscriptLine: lineCount } : {}),
      }
    }

    const baseline = buildAndCommitBaseline(engine, {
      sessionId,
      projectId: project.projectId,
      displayName: project.displayName,
      sourceHarness,
      isSubagent,
      isContainerDir: project.isContainerDir,
      isGlobalOnly: project.isGlobalOnly,
      isReanchor,
      ...(lineCount !== undefined ? { lastTranscriptLine: lineCount } : {}),
      incTotalSteps: 1,
    })

    return {
      ok: true,
      action: 'baseline',
      projectId: project.projectId,
      displayName: project.displayName,
      injected: baseline.rendered !== null,
      ...(baseline.rendered ? { text: baseline.rendered.text } : { skippedReason: 'empty_baseline' }),
      includedIds: baseline.includedIds,
      ...(lineCount !== undefined ? { nextTranscriptLine: lineCount } : {}),
    }
  }

  // -- 2. recall --------------------------------------------------------------
  if (req.action === 'recall') {
    if (!cfg.autoSearch.enabled) {
      engine.updateSessionState(sessionId, project.projectId, isSubagent, {
        sourceHarness,
        incTotalSteps: 1,
        incDeferSteps: 1,
      })
      return {
        ok: true,
        action: 'recall',
        projectId: project.projectId,
        displayName: project.displayName,
        skippedReason: 'auto_search_disabled',
        injected: false,
        hitCount: 0,
        decisionApplied: false,
      }
    }

    const recall = await runAutoSearchRecall(engine, {
      sessionId,
      projectId: project.projectId,
      sourceHarness,
      rawPrompt: redactSecrets(req.prompt ?? ''),
      isSubagent,
      isContainerDir: project.isContainerDir,
      isGlobalOnly: project.isGlobalOnly,
      enableDecisionCache: req.enableDecisionCache !== false,
      signal: options?.signal,
      ...(req.maxLatencyMs !== undefined ? { maxLatencyMs: req.maxLatencyMs } : {}),
    })

    if (options?.signal?.aborted) {
      return {
        ok: true,
        action: 'recall',
        projectId: project.projectId,
        displayName: project.displayName,
        skippedReason: 'aborted',
        injected: false,
        hitCount: 0,
        decisionApplied: false,
      }
    }

    engine.updateSessionState(sessionId, project.projectId, isSubagent, {
      sourceHarness,
      incTotalSteps: 1,
      incDeferSteps: recall ? 0 : 1,
    })

    if (!recall) {
      const trimmedPrompt = (req.prompt ?? '').trim()
      return {
        ok: true,
        action: 'recall',
        projectId: project.projectId,
        displayName: project.displayName,
        skippedReason: trimmedPrompt.length === 0 ? 'empty_prompt' : 'no_qualified_hits',
        injected: false,
        hitCount: 0,
        decisionApplied: false,
      }
    }

    return {
      ok: true,
      action: 'recall',
      projectId: project.projectId,
      displayName: project.displayName,
      injected: true,
      text: recall.hint.text,
      includedIds: recall.hint.qualifiedHits.filter(h => h.source === 'memory').map(h => h.id),
      hitCount: recall.hint.hitCount,
      decisionApplied: recall.decisionApplied === true,
    }
  }

  // -- 3. ingest_turn ---------------------------------------------------------
  if (req.action === 'ingest_turn') {
    const state = existingState ?? engine.ensureSessionState(sessionId, project.projectId, isSubagent, sourceHarness)
    const rawExplicitUser = (req.userPrompt ?? '').trim()
    const rawExplicitAssistant = (req.assistantResponse ?? '').trim()
    const hasExplicitTurn = rawExplicitUser.length > 0 && rawExplicitAssistant.length > 0
    const transcriptPath = req.transcriptPath?.trim() || ''
    const isTranscriptMode = transcriptPath.length > 0 && !hasExplicitTurn

    const skipReason = !cfg.extractor.enabled
      ? 'extractor_disabled'
      : project.isContainerDir
        ? 'container_dir'
        : project.isGlobalOnly && !cfg.extractor.enabled
          ? 'global_extractor_disabled'
          : null

    if (skipReason !== null) {
      if (isTranscriptMode) {
        const lineCount = readTranscriptLineCountIfPresent(transcriptPath)
        engine.updateSessionState(sessionId, project.projectId, isSubagent, {
          sourceHarness,
          ...(lineCount !== undefined ? { lastTranscriptLine: lineCount } : {}),
        })
        return {
          ok: true,
          action: 'ingest_turn',
          projectId: project.projectId,
          displayName: project.displayName,
          skippedReason: skipReason,
          enqueued: false,
          highlightsRecorded: 0,
          ...(lineCount !== undefined ? { nextTranscriptLine: lineCount } : {}),
        }
      }
      engine.updateSessionState(sessionId, project.projectId, isSubagent, {
        sourceHarness,
      })
      return {
        ok: true,
        action: 'ingest_turn',
        projectId: project.projectId,
        displayName: project.displayName,
        skippedReason: skipReason,
        enqueued: false,
        highlightsRecorded: 0,
      }
    }

    // 3a. Transcript mode (e.g., Claude Code Stop / PreCompact JSONL)
    if (isTranscriptMode) {
      const parsed = parseClaudeTranscriptIncremental(transcriptPath, state.lastTranscriptLine)
      if (parsed.resolvedPath === null) {
        engine.updateSessionState(sessionId, project.projectId, isSubagent, {
          sourceHarness,
        })
        return {
          ok: true,
          action: 'ingest_turn',
          projectId: project.projectId,
          displayName: project.displayName,
          skippedReason: 'transcript_not_found',
          enqueued: false,
          highlightsRecorded: 0,
          nextTranscriptLine: state.lastTranscriptLine,
        }
      }

      if (parsed.nextLineIndex === state.lastTranscriptLine && parsed.entries.length === 0) {
        engine.updateSessionState(sessionId, project.projectId, isSubagent, {
          sourceHarness,
        })
        return {
          ok: true,
          action: 'ingest_turn',
          projectId: project.projectId,
          displayName: project.displayName,
          skippedReason: 'no_new_transcript_lines',
          enqueued: false,
          highlightsRecorded: 0,
          nextTranscriptLine: state.lastTranscriptLine,
        }
      }

      let userPrompt = parsed.userPrompt
      if (!userPrompt && rawExplicitUser) {
        userPrompt = redactSecrets(stripClaudeSyntheticMemoryTags(rawExplicitUser, true))
      }
      let assistantResponse = parsed.assistantResponse
      const highlights = [...parsed.highlights]

      if (!parsed.hasAssistantResponse) {
        const fallbackAssistant = redactSecrets(
          stripClaudeSyntheticMemoryTags(req.lastAssistantMessage ?? rawExplicitAssistant, false),
        )
        if (fallbackAssistant.length > 0 && userPrompt.length > 0) {
          assistantResponse = fallbackAssistant
          const fallbackSeq = Math.max(parsed.nextLineIndex + 1, (highlights[highlights.length - 1]?.seq ?? 0) + 1)
          highlights.push({ seq: fallbackSeq, role: 'assistant', content: fallbackAssistant })
        }
      }

      if (!assistantResponse) {
        if (parsed.entries.length === 0 && parsed.nextLineIndex !== state.lastTranscriptLine) {
          engine.updateSessionState(sessionId, project.projectId, isSubagent, {
            sourceHarness,
            lastTranscriptLine: parsed.nextLineIndex,
          })
          return {
            ok: true,
            action: 'ingest_turn',
            projectId: project.projectId,
            displayName: project.displayName,
            skippedReason: 'no_conversational_entries',
            enqueued: false,
            highlightsRecorded: 0,
            nextTranscriptLine: parsed.nextLineIndex,
          }
        }
        engine.updateSessionState(sessionId, project.projectId, isSubagent, {
          sourceHarness,
        })
        return {
          ok: true,
          action: 'ingest_turn',
          projectId: project.projectId,
          displayName: project.displayName,
          skippedReason: 'no_assistant_response',
          enqueued: false,
          highlightsRecorded: 0,
          nextTranscriptLine: state.lastTranscriptLine,
        }
      }

      const beforeCount = countSessionHighlights(engine, sessionId)
      for (const hl of highlights) {
        engine.recordSessionHighlight(
          sessionId,
          project.projectId,
          hl.seq,
          hl.role,
          redactSecrets(hl.content),
          sourceHarness,
        )
      }
      const highlightsRecorded = Math.max(0, countSessionHighlights(engine, sessionId) - beforeCount)

      const extraToolSummary = redactSecrets(stripClaudeSyntheticMemoryTags(req.toolSummary ?? '', false))
      const combinedToolSummary = [parsed.toolSummary, extraToolSummary].filter(Boolean).join('\n---\n')
      const eventId = req.eventId?.trim() || `${sourceHarness}:${sessionId}:L${parsed.startLineIndex}-${parsed.nextLineIndex}`

      const enqueueRes = engine.turnQueue.enqueueTurn({
        sourceHarness,
        projectId: project.projectId,
        sessionId,
        eventId,
        userPrompt: redactSecrets(userPrompt),
        assistantResponse: redactSecrets(assistantResponse),
        toolSummary: redactSecrets(combinedToolSummary),
      })

      engine.updateSessionState(sessionId, project.projectId, isSubagent, {
        sourceHarness,
        lastTranscriptLine: parsed.nextLineIndex,
      })

      return {
        ok: true,
        action: 'ingest_turn',
        projectId: project.projectId,
        displayName: project.displayName,
        enqueued: enqueueRes.action === 'enqueued',
        deduplicated: enqueueRes.action === 'deduplicated',
        turnId: enqueueRes.item.id,
        highlightsRecorded,
        nextTranscriptLine: parsed.nextLineIndex,
      }
    }

    // 3b. Structured mode (Pi / generic external harnesses)
    const userPrompt = redactSecrets(stripClaudeSyntheticMemoryTags(req.userPrompt ?? '', true))
    const assistantResponse = redactSecrets(
      stripClaudeSyntheticMemoryTags(req.assistantResponse ?? req.lastAssistantMessage ?? '', false),
    )
    const toolSummary = redactSecrets(stripClaudeSyntheticMemoryTags(req.toolSummary ?? '', false))

    if (!assistantResponse) {
      engine.updateSessionState(sessionId, project.projectId, isSubagent, {
        sourceHarness,
      })
      return {
        ok: true,
        action: 'ingest_turn',
        projectId: project.projectId,
        displayName: project.displayName,
        skippedReason: 'no_assistant_response',
        enqueued: false,
        highlightsRecorded: 0,
      }
    }

    const enqueueRes = engine.turnQueue.enqueueTurn({
      sourceHarness,
      projectId: project.projectId,
      sessionId,
      eventId: req.eventId?.trim() || null,
      userPrompt,
      assistantResponse,
      toolSummary,
    })

    const beforeCount = countSessionHighlights(engine, sessionId)
    const hasExplicitHighlights = Array.isArray(req.highlights)
    const hasExplicitSeq = hasExplicitHighlights
      && req.highlights!.some(h => typeof h.seq === 'number' && Number.isInteger(h.seq) && h.seq > 0)

    if (enqueueRes.action === 'enqueued' || hasExplicitSeq) {
      let nextSeq = getMaxHighlightSeq(engine, sessionId)
      const items: readonly LifecycleHighlightInput[] = hasExplicitHighlights
        ? req.highlights!
        : [
            ...(userPrompt ? [{ role: 'user' as const, content: userPrompt }] : []),
            ...(assistantResponse ? [{ role: 'assistant' as const, content: assistantResponse }] : []),
          ]
      for (const item of items) {
        const role = item.role === 'user' ? 'user' : 'assistant'
        const cleaned = redactSecrets(stripClaudeSyntheticMemoryTags(item.content ?? '', role === 'user'))
        if (!cleaned) continue
        let seq: number
        if (typeof item.seq === 'number' && Number.isInteger(item.seq) && item.seq > 0) {
          seq = item.seq
          if (seq > nextSeq) nextSeq = seq
        } else {
          nextSeq += 1
          seq = nextSeq
        }
        engine.recordSessionHighlight(sessionId, project.projectId, seq, role, cleaned, sourceHarness)
      }
    }

    const highlightsRecorded = Math.max(0, countSessionHighlights(engine, sessionId) - beforeCount)
    engine.updateSessionState(sessionId, project.projectId, isSubagent, {
      sourceHarness,
    })

    return {
      ok: true,
      action: 'ingest_turn',
      projectId: project.projectId,
      displayName: project.displayName,
      enqueued: enqueueRes.action === 'enqueued',
      deduplicated: enqueueRes.action === 'deduplicated',
      turnId: enqueueRes.item.id,
      highlightsRecorded,
    }
  }

  throw new Error(`Unsupported lifecycle hook action: ${String(req.action)}`)
}
