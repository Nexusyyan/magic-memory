/**
 * Pure SQLite CRUD store for projects, memories, episodes, session highlights,
 * and session telemetry state (`@magic-memory/core`).
 *
 * Key invariants:
 * - Fail-closed `containsSecretPattern()` guard rejects credentials on write, update, and merge.
 * - Automatic git root-commit reconciliation inside `resolveAndRegisterProject()`.
 * - Atomic FTS5 + `vector_index_jobs` synchronization on every memory/episode mutation.
 * - Single unified `findNearDuplicate()` (exact hash -> lexical -> optional semantic cosine).
 */

import { DEDUP_THRESHOLDS, type ResolvedConfig } from '../config.js'
import { createAppError } from '../errors.js'
import { buildBaselinePreview, wouldEnterBaselineIfApproved } from '../prompt/builder.js'
import type { EmbeddingService, EmbeddingTargetKind } from '../search/embedding.js'
import {
  computeContentHash,
  extractCharNgrams,
  ngramJaccardWithPrecomputed,
  redactSecrets,
  tokenizeForSearch,
} from '../search/tokenizer.js'
import {
  ALL_PROJECTS_SCOPE,
  GLOBAL_PROJECT_ID,
  getMemoryMaxCharsForCategory,
  type ApprovalState,
  type BaselinePreviewResponse,
  type EpisodeStatus,
  type HarnessId,
  type MappingOrigin,
  type MemoryCategory,
  type MemoryHistoryResponse,
  type MemoryRecord,
  type MemoryRevisionRecord,
  type MemoryScope,
  type MemorySourceKind,
  type MemoryStatus,
  type MemoryTombstoneRecord,
  type MemoryVerificationFilter,
  type MergeMemoriesInput,
  type MergeProjectResult,
  type MutationActor,
  type ProjectRecord,
  type ProposeMemoryChangeInput,
  type RejectionKind,
  type RejectionSuppressionRecord,
  type ResolveConflictInput,
  type ResolveConflictResult,
  type RevertMemoryInput,
  type ReviewBucket,
  type ReviewQueueItem,
  type ReviewQueueItemKind,
  type ReviewQueueResponse,
  type SessionEpisodeRecord,
  type SessionTelemetryState,
  type UnmergeMemoryInput,
  type UpdateMemoryInput,
  type WriteMemoryInput,
  type WriteMemoryResult,
} from '../shared/types.js'
import type { MemoryDatabase } from '../storage/database.js'
import {
  normalizeCanonicalPath,
  type ProjectIdentityResolver,
  type ResolvedProjectIdentity,
} from '../storage/project-identity.js'
import {
  matchHumanRejectionSuppression,
  validateMemoryPolicy,
  type HumanRejectionSuppressionMatch,
  type RejectionSuppressionCandidate,
} from './memory-policy.js'
import {
  applySessionStatePatchInTx,
  clampImportance,
  compareBaselineOrder,
  DREAMER_LEXICAL_DEDUP_THRESHOLD,
  DREAMER_SEMANTIC_DEDUP_THRESHOLD,
  findNearDuplicateRecord,
  mapEpisodeRow,
  mapMemoryRevisionRow,
  mapMemoryRow,
  mapMemoryTombstoneRow,
  mapProjectRow,
  mapRejectionSuppressionCandidateRow,
  mapSessionStateRow,
  mergeProjectInTx,
  recordMemoryRevisionInTx,
  snapshotMemoryFields,
  type RecordEpisodeInput,
  type SessionStatePatch,
  type SqlRow,
  type UpdateMemoryMetadataPatch,
} from './store-helpers.js'

export { DREAMER_LEXICAL_DEDUP_THRESHOLD, DREAMER_SEMANTIC_DEDUP_THRESHOLD }
export type { RecordEpisodeInput, SessionStatePatch, UpdateMemoryMetadataPatch } from './store-helpers.js'

export const EPISODE_COOLING_AGE_DAYS = 30
export const EPISODE_HISTORIC_AGE_DAYS = 90

export interface ApproveInlineEdit {
  readonly content?: string
  readonly category?: MemoryCategory
  readonly importance?: number
  readonly pinned?: boolean
}

function assertHumanReviewActor(actor: MutationActor | undefined, opLabel: string): void {
  if (actor?.actorKind && actor.actorKind !== 'user') {
    throw createAppError(
      'FORBIDDEN',
      `Human-only review operation "${opLabel}" cannot be invoked by actorKind="${actor.actorKind}".`,
      'Approve, demote, reject, and proposal acceptance are restricted to human UI RPC and CLI commands.',
    )
  }
}

function isProtectedFromAutomatedMutation(memory: MemoryRecord, actorKind: MemorySourceKind): boolean {
  return memory.approvalState === 'approved' && (actorKind === 'dreamer' || actorKind === 'extractor')
}

function formatSuppressionRejectionError(match: HumanRejectionSuppressionMatch): Error {
  const reasonSuffix = match.tombstone.reason ? ` Reason: "${match.tombstone.reason}".` : ''
  return createAppError(
    'FORBIDDEN',
    `Refused to store memory matching human-rejected suppression #${match.tombstone.id} `
    + `(${match.matchKind}, sim=${match.similarity}).${reasonSuffix}`,
    'Remove the suppression via UI Review > Suppressions or `magic-memory review suppressions remove <id>` if this rule is genuinely needed.',
  )
}

const EXPLICIT_WRITE_DEFAULT_IMPORTANCE: Readonly<Record<MemoryCategory, number>> = {
  PROJECT_RULES: 78,
  CONSTRAINTS: 78,
  ARCHITECTURE: 84,
  USER_PROFILE: 80,
  CONFIG_VALUES: 65,
  NAMING: 65,
}

export function resolveDefaultMemoryImportance(category: MemoryCategory, sourceKind: MemorySourceKind): number {
  return sourceKind === 'agent' || sourceKind === 'user' ? (EXPLICIT_WRITE_DEFAULT_IMPORTANCE[category] ?? 55) : 55
}

export interface MemoryStoreDeps {
  readonly storage: MemoryDatabase
  readonly embeddings: EmbeddingService
  readonly projectResolver: ProjectIdentityResolver
  readonly defaultHarness: HarnessId
  readonly getConfig: () => ResolvedConfig
  readonly scheduleEmbedding?: (kind: EmbeddingTargetKind, id: number, text: string, contentHash: string, title?: string) => void
}

export class MemoryStore {
  private readonly baselineCache = new Map<
    string,
    { stamp: string; result: { userProfile: MemoryRecord[]; projectMemories: MemoryRecord[]; maxMemoryId: number } }
  >()

  constructor(private readonly deps: MemoryStoreDeps) {}
  private get storage(): MemoryDatabase { return this.deps.storage }

  // --- Projects -------------------------------------------------------------

  /**
   * Look up a registered `git:*` project whose `canonicalRoot` matches or contains `dirPath`.
   * Protects headless TCC-restricted daemons (e.g. macOS LaunchAgent without ~/Desktop access)
   * from degrading an already-registered Git repository into a duplicate `dir:*` identity.
   */
  findRegisteredGitProjectByPath(dirPath: string): ProjectRecord | null {
    const trimmed = dirPath.trim()
    if (!trimmed) return null
    const norm = normalizeCanonicalPath(trimmed)
    if (!norm) return null
    const isWin = /^[a-z]:\//i.test(norm)
    const target = isWin ? norm.toLowerCase() : norm

    let best: { readonly project: ProjectRecord; readonly rootLen: number } | null = null
    for (const proj of this.listProjects({ includeGlobal: false })) {
      if (!proj.projectId.startsWith('git:') || !proj.canonicalRoot) continue
      const rawRoot = normalizeCanonicalPath(proj.canonicalRoot)
      if (!rawRoot) continue
      const root = isWin ? rawRoot.toLowerCase() : rawRoot
      const matches = target === root || (root !== '/' && target.startsWith(`${root}/`))
      if (!matches) continue
      if (!best || root.length > best.rootLen) {
        best = { project: proj, rootLen: root.length }
      }
    }
    return best?.project ?? null
  }

  async resolveAndRegisterProject(cwd: string): Promise<ResolvedProjectIdentity> {
    let resolved = await this.deps.projectResolver.resolve(cwd)
    if (!resolved.isGitRepo && resolved.canonicalRoot.length > 0) {
      const registeredGit = this.findRegisteredGitProjectByPath(resolved.canonicalRoot)
      if (registeredGit) {
        resolved = {
          projectId: registeredGit.projectId,
          displayName: registeredGit.displayName,
          canonicalRoot: registeredGit.canonicalRoot,
          isGitRepo: true,
          isContainerDir: false,
        }
      }
    }
    if (!this.storage.readOnly) {
      const existedBefore = this.getProject(resolved.projectId) !== null
      // Only auto-upgrade a prior non-git `dir:*` identity at the same canonical root when a
      // directory is initialized into a git repository. Never auto-merge two distinct `git:*`
      // root commits at the same path (e.g. directory reused for a freshly cloned repository).
      const priorDirAtSameRoot = !existedBefore
        && resolved.isGitRepo
        && resolved.projectId.startsWith('git:')
        && resolved.canonicalRoot.length > 0
        ? (this.storage.db
            .prepare(
              `SELECT project_id FROM projects
               WHERE canonical_root = ? AND project_id != ? AND project_id != ? AND project_id LIKE 'dir:%'
               ORDER BY last_active_at DESC`,
            )
            .all(resolved.canonicalRoot, resolved.projectId, GLOBAL_PROJECT_ID) as { project_id: string }[]).map(
            r => r.project_id,
          )
        : []
      this.upsertProject(resolved.projectId, resolved.displayName, resolved.canonicalRoot)
      for (const priorId of priorDirAtSameRoot) this.mergeProject(priorId, resolved.projectId)
    }
    return resolved
  }

  upsertProject(projectId: string, displayName: string, canonicalRoot: string): ProjectRecord {
    const now = Date.now()
    return this.storage.transaction(() => {
      this.storage.db.prepare(
        `INSERT INTO projects (project_id, display_name, canonical_root, last_active_at, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE projects.display_name END,
           canonical_root = CASE WHEN excluded.canonical_root != '' THEN excluded.canonical_root ELSE projects.canonical_root END,
           last_active_at = excluded.last_active_at`,
      ).run(projectId, displayName, canonicalRoot, now, now)
      return this.getProject(projectId)!
    })
  }

  getProject(projectId: string): ProjectRecord | null {
    const row = this.storage.prepareCached('SELECT project_id, display_name, canonical_root, last_active_at, created_at FROM projects WHERE project_id = ?').get(projectId) as SqlRow | undefined
    return row ? mapProjectRow(row) : null
  }

  listProjects(options: { readonly includeGlobal?: boolean } = {}): ProjectRecord[] {
    const rows = this.storage.prepareCached('SELECT project_id, display_name, canonical_root, last_active_at, created_at FROM projects WHERE project_id != ? ORDER BY last_active_at DESC')
      .all(GLOBAL_PROJECT_ID) as SqlRow[]
    const projects = rows.map(mapProjectRow)
    if (options.includeGlobal) {
      const globalProj = this.getProject(GLOBAL_PROJECT_ID)
      if (globalProj) return [globalProj, ...projects]
    }
    return projects
  }

  mergeProject(fromProjectId: string, toProjectId: string): MergeProjectResult {
    const fromId = fromProjectId.trim()
    const toId = toProjectId.trim()
    if (!fromId || !toId || fromId === GLOBAL_PROJECT_ID || toId === GLOBAL_PROJECT_ID) {
      throw new Error(`Cannot merge reserved or empty project ids ("${fromProjectId}" -> "${toProjectId}")`)
    }
    const empty: MergeProjectResult = {
      fromProjectId: fromId, toProjectId: toId, merged: false,
      memoriesMoved: 0, memoriesDeduplicated: 0, episodesMoved: 0, highlightsMoved: 0, sessionsMoved: 0, turnsMoved: 0,
    }
    if (fromId === toId) return empty
    return this.storage.transaction(() => {
      const fromProj = this.getProject(fromId)
      if (!fromProj) return empty
      return mergeProjectInTx(this.storage.db, fromId, toId, fromProj, this.getProject(toId), () => {
        this.upsertProject(toId, fromProj.displayName, fromProj.canonicalRoot)
      })
    })
  }

  // --- Memories CRUD & Unified Near-Duplicate Check -------------------------

  writeMemory(input: WriteMemoryInput): WriteMemoryResult {
    const isGlobal = input.scope === 'global' || input.category === 'USER_PROFILE' || input.projectId === GLOBAL_PROJECT_ID
    const scope: MemoryScope = isGlobal ? 'global' : 'project'
    const targetProjectId = isGlobal ? GLOBAL_PROJECT_ID : input.projectId
    const category: MemoryCategory = isGlobal ? 'USER_PROFILE' : input.category
    const sourceKind: MemorySourceKind = input.sourceKind ?? 'agent'
    const content = this.validateMemoryContent(input.content, category, 'Memory content', sourceKind)
    const importance = clampImportance(input.importance ?? resolveDefaultMemoryImportance(category, sourceKind))
    const contentHash = computeContentHash(content)
    const searchTokens = tokenizeForSearch(content)
    const sourceHarness: HarnessId = input.sourceHarness ?? this.deps.defaultHarness
    const now = Date.now()
    const initialApprovalState: ApprovalState = sourceKind === 'user' ? 'approved' : 'pending'
    const initialApprovedAt = sourceKind === 'user' ? now : null
    const initialApprovedBy = sourceKind === 'user' ? 'user' : null

    const result = this.storage.transaction(() => {
      const existing = this.storage.db
        .prepare("SELECT id, importance, pinned, approval_state FROM memories WHERE project_id = ? AND category = ? AND content_hash = ? AND status = 'active' LIMIT 1")
        .get(targetProjectId, category, contentHash) as { id: number; importance: number; pinned: number; approval_state?: string } | undefined
      if (existing) {
        if (sourceKind === 'user') {
          this.clearTombstoneInTx(targetProjectId, category, contentHash)
          this.storage.db
            .prepare(
              `UPDATE memories
               SET importance = ?, pinned = ?, approval_state = 'approved',
                   approved_at = ?, approved_by = 'user', updated_at = ?
               WHERE id = ?`,
            )
            .run(Math.max(existing.importance, importance), input.pinned === true ? 1 : existing.pinned, now, now, existing.id)
        } else {
          if (sourceKind === 'agent') {
            this.clearArchiveTombstoneInTx(targetProjectId, category, contentHash)
          }
          this.storage.db
            .prepare('UPDATE memories SET importance = ?, pinned = ?, updated_at = ? WHERE id = ?')
            .run(Math.max(existing.importance, importance), input.pinned === true ? 1 : existing.pinned, now, existing.id)
        }
        return { action: 'deduplicated' as const, memory: this.getMemory(existing.id)!, nearDuplicates: [] }
      }

      if (sourceKind !== 'user') {
        const humanSuppressions = this.listHumanRejectionCandidatesInTx(targetProjectId)
        const suppressionMatch = matchHumanRejectionSuppression({ content, contentHash }, humanSuppressions)
        if (suppressionMatch) {
          if (sourceKind === 'extractor') {
            const archivedRow = this.storage.db
              .prepare(
                'SELECT * FROM memories WHERE project_id = ? AND content_hash = ? ORDER BY updated_at DESC, id DESC LIMIT 1',
              )
              .get(targetProjectId, suppressionMatch.tombstone.contentHash) as SqlRow | undefined
            const blockedMemory: MemoryRecord = archivedRow
              ? mapMemoryRow(archivedRow)
              : this.makeBlockedStubMemory({
                  projectId: targetProjectId,
                  category,
                  content,
                  contentHash,
                  importance,
                  scope,
                  sourceKind,
                  sourceSessionId: input.sourceSessionId ?? null,
                  sourceHarness,
                  createdAt: suppressionMatch.tombstone.createdAt,
                })
            return {
              action: 'deduplicated' as const,
              memory: blockedMemory,
              nearDuplicates: [],
              blockedByTombstone: true,
              blockedReason: suppressionMatch.tombstone.reason,
            }
          }
          throw formatSuppressionRejectionError(suppressionMatch)
        }
      }

      const tombstone = this.findTombstoneInTx(targetProjectId, category, contentHash)
      if (tombstone) {
        if (sourceKind === 'extractor') {
          const archivedRow = this.storage.db
            .prepare(
              'SELECT * FROM memories WHERE project_id = ? AND category = ? AND content_hash = ? ORDER BY updated_at DESC, id DESC LIMIT 1',
            )
            .get(targetProjectId, category, contentHash) as SqlRow | undefined
          const blockedMemory: MemoryRecord = archivedRow
            ? mapMemoryRow(archivedRow)
            : this.makeBlockedStubMemory({
                projectId: targetProjectId,
                category,
                content,
                contentHash,
                importance,
                scope,
                sourceKind,
                sourceSessionId: input.sourceSessionId ?? null,
                sourceHarness,
                createdAt: tombstone.createdAt,
              })
          return {
            action: 'deduplicated' as const,
            memory: blockedMemory,
            nearDuplicates: [],
            blockedByTombstone: true,
            blockedReason: tombstone.reason,
          }
        }
        if (sourceKind === 'user') {
          this.clearTombstoneInTx(targetProjectId, category, contentHash)
        } else if (sourceKind === 'agent' && tombstone.rejectionKind !== 'human_reject') {
          this.clearArchiveTombstoneInTx(targetProjectId, category, contentHash)
        }
      }

      const peers = this.storage.prepareCached(
        "SELECT id, content FROM memories WHERE project_id = ? AND category = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 80",
      ).all(targetProjectId, category) as { id: number; content: string }[]
      const contentGrams = peers.length > 0 ? extractCharNgrams(content) : null
      const nearDuplicates = contentGrams
        ? peers
            .map(p => ({ id: p.id, similarity: Number(ngramJaccardWithPrecomputed(contentGrams, p.content).toFixed(3)), preview: p.content.slice(0, 100) }))
            .filter(d => d.similarity >= DEDUP_THRESHOLDS.writeWarningNgram)
            .sort((a, b) => b.similarity - a.similarity)
            .slice(0, 3)
        : []

      const mappingOrigin: MappingOrigin = input.backingFiles && input.backingFiles.length > 0 ? 'dreamer' : 'unmapped'
      const pinned = Boolean(input.pinned)
      const res = this.storage.db.prepare(
        `INSERT INTO memories (
           project_id, category, content, content_hash, search_tokens,
           importance, scope, status, source_kind, source_session_id, source_harness,
           backing_files_json, mapping_origin, verification_state, last_verified_at,
           retrieval_count, pinned, superseded_by_id, conflict_with_id, conflict_reason,
           approval_state, approved_at, approved_by,
           proposal_op, proposal_content, proposal_reason, proposal_at,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, 'unverified', NULL, 0, ?, NULL, NULL, NULL, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
      ).run(
        targetProjectId, category, content, contentHash, searchTokens,
        importance, scope, sourceKind, input.sourceSessionId ?? null, sourceHarness,
        JSON.stringify(input.backingFiles ?? []), mappingOrigin, pinned ? 1 : 0,
        initialApprovalState, initialApprovedAt, initialApprovedBy,
        now, now,
      )
      const memoryId = Number(res.lastInsertRowid)
      this.syncMemoryFts(memoryId, targetProjectId, category, searchTokens, 'active')
      this.deps.embeddings.enqueueVectorJob('memory', memoryId, contentHash, 'upsert', now)
      recordMemoryRevisionInTx(this.storage.db, {
        memoryId,
        projectId: targetProjectId,
        op: 'create',
        prev: null,
        next: { content, category, importance, pinned, status: 'active' },
        actor: input.actor,
        defaultActorKind: sourceKind,
        defaultActorHarness: sourceHarness,
        defaultSessionId: input.sourceSessionId ?? null,
        createdAt: now,
      })
      this.touchProject(targetProjectId, now)
      return { action: 'created' as const, memory: this.getMemory(memoryId)!, nearDuplicates }
    })

    if (result.action === 'created') {
      this.deps.scheduleEmbedding?.('memory', result.memory.id, result.memory.content, result.memory.contentHash, result.memory.category)
    }
    return result
  }

  /**
   * Async human-rejection suppression lookup supporting exact hash, char-ngram Jaccard (>= 0.48),
   * search-token Jaccard (>= 0.55), and optional embedding cosine similarity (>= 0.82).
   */
  async checkHumanRejectionSuppression(params: {
    readonly projectId: string
    readonly content: string
    readonly candidateVector?: Float32Array | null
    readonly signal?: AbortSignal
  }): Promise<HumanRejectionSuppressionMatch | null> {
    const trimmed = params.content.trim()
    if (!trimmed) return null
    const candidates = this.listHumanRejectionCandidatesInTx(params.projectId)
    if (candidates.length === 0) return null

    const contentHash = computeContentHash(trimmed)
    const syncMatch = matchHumanRejectionSuppression(
      { content: trimmed, contentHash, vector: params.candidateVector ?? null },
      candidates,
    )
    if (syncMatch) return syncMatch

    if (params.candidateVector || !candidates.some(c => c.embedding !== null)) {
      return null
    }
    const embCfg = this.deps.getConfig().embedding
    if (!this.deps.embeddings.isConfigured(embCfg)) return null
    try {
      const vectors = await this.deps.embeddings.embedItems([{ text: trimmed }], embCfg, {
        purpose: 'document',
        signal: params.signal,
      })
      const vec = vectors?.[0] ?? null
      if (!vec) return null
      return matchHumanRejectionSuppression({ content: trimmed, contentHash, vector: vec }, candidates)
    } catch {
      return null
    }
  }

  findNearDuplicate(params: {
    readonly projectId: string
    readonly category: MemoryCategory
    readonly scope?: MemoryScope
    readonly content: string
    readonly candidateVector?: Float32Array | null
    readonly signal?: AbortSignal
  }) {
    return findNearDuplicateRecord(this.storage.db, this.deps.embeddings, this.deps.getConfig, params)
  }

  getMemory(id: number): MemoryRecord | null {
    const row = this.storage.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as SqlRow | undefined
    return row ? mapMemoryRow(row) : null
  }

  listMemories(options: {
    projectId: string
    scope?: 'project' | 'global' | 'all'
    status?: MemoryStatus | 'all'
    category?: MemoryCategory
    verificationState?: MemoryVerificationFilter
    approvalState?: ApprovalState
    limit?: number
  }): MemoryRecord[] {
    const scope = options.scope ?? 'project'
    const status = options.status ?? 'active'
    const limit = Math.max(1, Math.min(2000, options.limit ?? 200))
    const where: string[] = []
    const params: (string | number)[] = []
    if (scope === 'global') { where.push('project_id = ?'); params.push(GLOBAL_PROJECT_ID) }
    else if (scope === 'project') { where.push('project_id = ?'); params.push(options.projectId) }
    else { where.push('(project_id = ? OR project_id = ?)'); params.push(options.projectId, GLOBAL_PROJECT_ID) }
    if (status !== 'all') { where.push('status = ?'); params.push(status) }
    if (options.category) { where.push('category = ?'); params.push(options.category) }
    if (options.verificationState === 'needs_review') {
      where.push("verification_state IN ('stale', 'conflict')")
    } else if (options.verificationState) {
      where.push('verification_state = ?')
      params.push(options.verificationState)
    }
    if (options.approvalState) {
      where.push('approval_state = ?')
      params.push(options.approvalState)
    }
    const rows = this.storage.db
      .prepare(`SELECT * FROM memories WHERE ${where.join(' AND ')} ORDER BY pinned DESC, importance DESC, id ASC LIMIT ?`)
      .all(...params, limit) as SqlRow[]
    return rows.map(mapMemoryRow)
  }

  listMemoryRevisions(memoryId: number, limit = 50): MemoryRevisionRecord[] {
    const clamped = Math.max(1, Math.min(200, Math.round(limit)))
    const rows = this.storage.db
      .prepare('SELECT * FROM memory_revisions WHERE memory_id = ? ORDER BY version DESC, id DESC LIMIT ?')
      .all(memoryId, clamped) as SqlRow[]
    return rows.map(mapMemoryRevisionRow)
  }

  listRecentRevisions(projectId?: string, limit = 50): MemoryRevisionRecord[] {
    const clamped = Math.max(1, Math.min(200, Math.round(limit)))
    const trimmed = projectId?.trim() ?? ''
    const rows = trimmed.length > 0 && trimmed !== '*'
      ? (this.storage.db
          .prepare('SELECT * FROM memory_revisions WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
          .all(trimmed, clamped) as SqlRow[])
      : (this.storage.db
          .prepare('SELECT * FROM memory_revisions ORDER BY created_at DESC, id DESC LIMIT ?')
          .all(clamped) as SqlRow[])
    return rows.map(mapMemoryRevisionRow)
  }

  getMemoryHistory(memoryId: number, limit = 50): MemoryHistoryResponse | null {
    const memory = this.getMemory(memoryId)
    if (!memory) return null
    const revisions = this.listMemoryRevisions(memoryId, limit)
    const supersededSources = (this.storage.db
      .prepare('SELECT * FROM memories WHERE superseded_by_id = ? ORDER BY id ASC')
      .all(memoryId) as SqlRow[]).map(mapMemoryRow)
    const supersededBy = memory.supersededById ? this.getMemory(memory.supersededById) : null
    let conflictCounterpart = memory.conflictWithId ? this.getMemory(memory.conflictWithId) : null
    if (!conflictCounterpart && memory.verificationState === 'conflict') {
      const reverseRow = this.storage.db
        .prepare("SELECT * FROM memories WHERE conflict_with_id = ? AND id != ? AND status = 'active' ORDER BY id ASC LIMIT 1")
        .get(memory.id, memory.id) as SqlRow | undefined
      if (reverseRow) conflictCounterpart = mapMemoryRow(reverseRow)
    }
    if (conflictCounterpart?.id === memory.id) conflictCounterpart = null
    return {
      memory,
      revisions,
      supersededSources,
      supersededBy,
      conflictCounterpart,
    }
  }

  listTombstones(projectId: string, limit = 15): MemoryTombstoneRecord[] {
    const capped = Math.max(1, Math.min(100, Math.round(limit)))
    const rows = this.storage.db
      .prepare(
        `SELECT * FROM memory_tombstones
         WHERE project_id = ?
         ORDER BY CASE WHEN rejection_kind = 'human_reject' THEN 0 ELSE 1 END ASC,
                  created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(projectId, capped) as SqlRow[]
    return rows.map(mapMemoryTombstoneRow)
  }

  getBaselineMemories(projectId: string): { userProfile: MemoryRecord[]; projectMemories: MemoryRecord[]; maxMemoryId: number } {
    const stamp = this.storage.getDataRevisionStamp()
    const cached = this.baselineCache.get(projectId)
    if (cached && cached.stamp === stamp) {
      return cached.result
    }
    const profileRows = this.storage.prepareCached(
      "SELECT * FROM memories WHERE project_id = ? AND status = 'active' ORDER BY pinned DESC, importance DESC, id ASC",
    ).all(GLOBAL_PROJECT_ID) as SqlRow[]
    const projectMemories = projectId === GLOBAL_PROJECT_ID
      ? []
      : (this.storage.prepareCached("SELECT * FROM memories WHERE project_id = ? AND status = 'active'").all(projectId) as SqlRow[])
          .map(mapMemoryRow)
          .sort(compareBaselineOrder)
    const maxMemRow = this.storage.prepareCached(
      'SELECT COALESCE(MAX(id), 0) AS max_id FROM memories WHERE project_id IN (?, ?)',
    ).get(projectId, GLOBAL_PROJECT_ID) as { max_id: number }
    const result = { userProfile: profileRows.map(mapMemoryRow), projectMemories, maxMemoryId: Number(maxMemRow?.max_id ?? 0) }
    if (!this.baselineCache.has(projectId) && this.baselineCache.size >= 32) {
      const oldest = this.baselineCache.keys().next().value
      if (oldest !== undefined) this.baselineCache.delete(oldest)
    }
    this.baselineCache.set(projectId, { stamp, result })
    return result
  }

  updateMemory(input: UpdateMemoryInput): MemoryRecord {
    const now = Date.now()
    const actorKind: MemorySourceKind = input.actor?.actorKind ?? 'agent'
    let contentChanged = false
    const updated = this.storage.transaction(() => {
      const existing = this.getMemory(input.id)
      if (!existing) throw new Error(`Memory #${input.id} not found`)
      this.assertMutationScope(existing, input.projectId, input.allowGlobalMutation === true)
      if (isProtectedFromAutomatedMutation(existing, actorKind)) {
        throw createAppError(
          'FORBIDDEN',
          `Refused direct ${actorKind} update on human-approved memory #${existing.id}; submit a non-destructive proposal via proposeMemoryChange() instead.`,
          'Use proposeMemoryChange() so a human can review and accept the update in the Review inbox.',
        )
      }

      const nextCategory = existing.scope === 'global' ? 'USER_PROFILE' : (input.category ?? existing.category)
      const nextContent = input.content !== undefined
        ? this.validateMemoryContent(input.content, nextCategory, 'Updated memory content', actorKind)
        : nextCategory !== existing.category
          ? this.validateMemoryContent(existing.content, nextCategory, 'Updated memory content', actorKind)
          : existing.content
      if (
        input.content !== undefined
        && input.consolidation === false
        && existing.content.length >= 20
        && nextContent.length < Math.floor(existing.content.length * 0.5)
      ) {
        throw new Error(`Refused >50% shrink without consolidation flag on memory #${existing.id} (${existing.content.length} -> ${nextContent.length} chars)`)
      }

      const nextImportance = input.importance !== undefined ? clampImportance(input.importance) : existing.importance
      const nextPinned = input.pinned !== undefined ? input.pinned : existing.pinned
      const nextHash = computeContentHash(nextContent)
      const nextTokens = tokenizeForSearch(nextContent)
      if (existing.status === 'active') {
        this.assertNoActiveDuplicate(existing.projectId, nextCategory, nextHash, existing.id)
      }

      contentChanged = nextHash !== existing.contentHash
      const categoryChanged = nextCategory !== existing.category
      if (actorKind !== 'user' && contentChanged) {
        const humanSuppressions = this.listHumanRejectionCandidatesInTx(existing.projectId)
        const suppressionMatch = matchHumanRejectionSuppression({ content: nextContent, contentHash: nextHash }, humanSuppressions)
        if (suppressionMatch) {
          throw formatSuppressionRejectionError(suppressionMatch)
        }
      }

      let nextApprovalState: ApprovalState = existing.approvalState
      let nextApprovedAt: number | null = existing.approvedAt
      let nextApprovedBy: 'user' | 'migration' | null = existing.approvedBy
      let clearProposal = false

      if (actorKind === 'user') {
        nextApprovalState = 'approved'
        nextApprovedAt = now
        nextApprovedBy = 'user'
        clearProposal = true
      } else if (actorKind === 'agent' && existing.approvalState === 'approved' && (contentChanged || categoryChanged)) {
        nextApprovalState = 'pending'
        nextApprovedAt = null
        nextApprovedBy = null
        clearProposal = true
      }

      if (clearProposal) {
        this.storage.db
          .prepare(
            `UPDATE memories
             SET category = ?, content = ?, content_hash = ?, search_tokens = ?,
                 importance = ?, pinned = ?,
                 approval_state = ?, approved_at = ?, approved_by = ?,
                 proposal_op = NULL, proposal_content = NULL, proposal_reason = NULL, proposal_at = NULL,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            nextCategory, nextContent, nextHash, nextTokens,
            nextImportance, nextPinned ? 1 : 0,
            nextApprovalState, nextApprovedAt, nextApprovedBy,
            now, existing.id,
          )
      } else {
        this.storage.db
          .prepare(
            `UPDATE memories
             SET category = ?, content = ?, content_hash = ?, search_tokens = ?,
                 importance = ?, pinned = ?,
                 approval_state = ?, approved_at = ?, approved_by = ?,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            nextCategory, nextContent, nextHash, nextTokens,
            nextImportance, nextPinned ? 1 : 0,
            nextApprovalState, nextApprovedAt, nextApprovedBy,
            now, existing.id,
          )
      }
      this.syncMemoryFts(existing.id, existing.projectId, nextCategory, nextTokens, existing.status)
      if (contentChanged && existing.status === 'active') {
        this.deps.embeddings.enqueueVectorJob('memory', existing.id, nextHash, 'upsert', now)
      }
      recordMemoryRevisionInTx(this.storage.db, {
        memoryId: existing.id,
        projectId: existing.projectId,
        op: 'update',
        prev: snapshotMemoryFields(existing),
        next: {
          content: nextContent,
          category: nextCategory,
          importance: nextImportance,
          pinned: nextPinned,
          status: existing.status,
        },
        actor: input.actor,
        defaultActorKind: 'agent',
        defaultActorHarness: this.deps.defaultHarness,
        createdAt: now,
      })
      this.touchProject(existing.projectId, now)
      return this.getMemory(existing.id)!
    })
    if (contentChanged) {
      this.deps.scheduleEmbedding?.('memory', updated.id, updated.content, updated.contentHash, updated.category)
    }
    return updated
  }

  archiveMemory(
    id: number,
    projectId: string,
    reason = 'archived',
    allowGlobalMutation = false,
    actor?: MutationActor,
  ): MemoryRecord {
    const now = Date.now()
    const actorKind: MemorySourceKind = actor?.actorKind ?? 'agent'
    return this.storage.transaction(() => {
      const existing = this.getMemory(id)
      if (!existing) throw new Error(`Memory #${id} not found`)
      this.assertMutationScope(existing, projectId, allowGlobalMutation)
      if (isProtectedFromAutomatedMutation(existing, actorKind)) {
        throw createAppError(
          'FORBIDDEN',
          `Refused direct ${actorKind} archive on human-approved memory #${existing.id}; submit an archive proposal via proposeMemoryChange() instead.`,
          'Use proposeMemoryChange({ op: "archive" }) so a human can review the archive proposal.',
        )
      }
      this.storage.db
        .prepare(
          `UPDATE memories
           SET status = 'archived',
               proposal_op = NULL, proposal_content = NULL, proposal_reason = NULL, proposal_at = NULL,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(now, id)
      this.syncMemoryFts(id, existing.projectId, existing.category, '', 'archived')
      this.deps.embeddings.enqueueVectorJob('memory', id, existing.contentHash, 'delete', now)
      this.recordTombstoneInTx(existing.projectId, existing.category, existing.contentHash, existing.content, reason, now, 'archive', null)
      recordMemoryRevisionInTx(this.storage.db, {
        memoryId: id,
        projectId: existing.projectId,
        op: 'archive',
        prev: snapshotMemoryFields(existing),
        next: { ...snapshotMemoryFields(existing), status: 'archived' },
        actor,
        defaultActorKind: 'agent',
        defaultActorHarness: this.deps.defaultHarness,
        reason,
        createdAt: now,
      })
      this.touchProject(existing.projectId, now)
      return this.getMemory(id)!
    })
  }

  restoreMemory(
    id: number,
    projectId: string,
    allowGlobalMutation = false,
    actor?: MutationActor,
  ): MemoryRecord {
    const now = Date.now()
    const restored = this.storage.transaction(() => {
      const existing = this.getMemory(id)
      if (!existing) throw new Error(`Memory #${id} not found`)
      this.assertMutationScope(existing, projectId, allowGlobalMutation)
      this.assertNoActiveDuplicate(existing.projectId, existing.category, existing.contentHash, existing.id)
      const tokens = tokenizeForSearch(existing.content)
      this.storage.db
        .prepare("UPDATE memories SET status = 'active', superseded_by_id = NULL, search_tokens = ?, updated_at = ? WHERE id = ?")
        .run(tokens, now, id)
      this.clearTombstoneInTx(existing.projectId, existing.category, existing.contentHash)
      this.syncMemoryFts(id, existing.projectId, existing.category, tokens, 'active')
      this.deps.embeddings.enqueueVectorJob('memory', id, existing.contentHash, 'upsert', now)
      recordMemoryRevisionInTx(this.storage.db, {
        memoryId: id,
        projectId: existing.projectId,
        op: 'restore',
        prev: snapshotMemoryFields(existing),
        next: { ...snapshotMemoryFields(existing), status: 'active' },
        actor,
        defaultActorKind: 'agent',
        defaultActorHarness: this.deps.defaultHarness,
        reason: 'restored',
        createdAt: now,
      })
      this.touchProject(existing.projectId, now)
      return this.getMemory(id)!
    })
    this.deps.scheduleEmbedding?.('memory', restored.id, restored.content, restored.contentHash, restored.category)
    return restored
  }

  mergeMemories(input: MergeMemoriesInput): MemoryRecord {
    const now = Date.now()
    const actorKind: MemorySourceKind = input.actor?.actorKind ?? 'agent'
    const merged = this.storage.transaction(() => {
      const target = this.getMemory(input.targetId)
      if (!target) throw new Error(`Target memory #${input.targetId} not found`)
      this.assertMutationScope(target, input.projectId, input.allowGlobalMutation === true)
      if (isProtectedFromAutomatedMutation(target, actorKind)) {
        throw createAppError(
          'FORBIDDEN',
          `Refused direct ${actorKind} merge targeting human-approved memory #${target.id}; submit a non-destructive proposal instead.`,
          'Human-approved memories cannot be merged directly by Dreamer or Extractor.',
        )
      }
      const uniqueSources = Array.from(new Set(input.sourceIds)).filter(sid => sid !== target.id)
      if (uniqueSources.length === 0) throw new Error('mergeMemories requires at least one distinct source memory id')

      const sourceRecords: MemoryRecord[] = []
      const combinedFiles = new Set<string>(target.backingFiles)
      let maxImportance = input.importance ?? target.importance
      for (const sid of uniqueSources) {
        const src = this.getMemory(sid)
        if (!src) throw new Error(`Source memory #${sid} not found`)
        this.assertMutationScope(src, input.projectId, input.allowGlobalMutation === true)
        if (isProtectedFromAutomatedMutation(src, actorKind)) {
          throw createAppError(
            'FORBIDDEN',
            `Refused direct ${actorKind} merge superseding human-approved source memory #${src.id}; submit a non-destructive proposal instead.`,
            'Human-approved memories cannot be merged directly by Dreamer or Extractor.',
          )
        }
        if (src.category !== target.category) {
          throw new Error(`Cross-category merge refused: #${sid} (${src.category}) != #${target.id} (${target.category})`)
        }
        sourceRecords.push(src)
        for (const f of src.backingFiles) combinedFiles.add(f)
        maxImportance = Math.max(maxImportance, src.importance)
      }

      const mergedText = this.validateMemoryContent(input.mergedContent, target.category, 'Merged content', actorKind)
      const nextHash = computeContentHash(mergedText)
      const nextTokens = tokenizeForSearch(mergedText)
      if (actorKind !== 'user' && nextHash !== target.contentHash) {
        const humanSuppressions = this.listHumanRejectionCandidatesInTx(target.projectId)
        const suppressionMatch = matchHumanRejectionSuppression({ content: mergedText, contentHash: nextHash }, humanSuppressions)
        if (suppressionMatch) {
          throw formatSuppressionRejectionError(suppressionMatch)
        }
      }
      if (target.status === 'active') {
        const excluded = new Set<number>([target.id, ...uniqueSources])
        const dupRows = this.storage.db
          .prepare("SELECT id FROM memories WHERE project_id = ? AND category = ? AND content_hash = ? AND status = 'active'")
          .all(target.projectId, target.category, nextHash) as { id: number }[]
        const conflictDup = dupRows.find(r => !excluded.has(Number(r.id)))
        if (conflictDup) {
          throw new Error(`Duplicate active memory #${conflictDup.id} already exists with identical content in ${target.category}`)
        }
      }

      const callerReason = typeof input.actor?.reason === 'string' && input.actor.reason.trim().length > 0
        ? input.actor.reason.trim()
        : null
      for (const src of sourceRecords) {
        this.storage.db
          .prepare(
            `UPDATE memories
             SET status = 'superseded', superseded_by_id = ?,
                 proposal_op = NULL, proposal_content = NULL, proposal_reason = NULL, proposal_at = NULL,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(target.id, now, src.id)
        this.syncMemoryFts(src.id, src.projectId, src.category, '', 'superseded')
        this.deps.embeddings.enqueueVectorJob('memory', src.id, src.contentHash, 'delete', now)
        const srcReason = callerReason
          ? `${callerReason} (superseded by #${target.id})`
          : `superseded by merge into #${target.id}`
        recordMemoryRevisionInTx(this.storage.db, {
          memoryId: src.id,
          projectId: src.projectId,
          op: 'merge',
          prev: snapshotMemoryFields(src),
          next: { ...snapshotMemoryFields(src), status: 'superseded' },
          actor: input.actor ? { ...input.actor, reason: srcReason } : undefined,
          defaultActorKind: 'agent',
          defaultActorHarness: this.deps.defaultHarness,
          sourceIds: [],
          reason: srcReason,
          createdAt: now,
        })
      }

      let nextApprovalState: ApprovalState = target.approvalState
      let nextApprovedAt: number | null = target.approvedAt
      let nextApprovedBy: 'user' | 'migration' | null = target.approvedBy
      if (actorKind === 'user') {
        nextApprovalState = 'approved'
        nextApprovedAt = now
        nextApprovedBy = 'user'
      } else if (actorKind === 'agent' && target.approvalState === 'approved' && nextHash !== target.contentHash) {
        nextApprovalState = 'pending'
        nextApprovedAt = null
        nextApprovedBy = null
      }

      const clampedImp = clampImportance(maxImportance)
      this.storage.db
        .prepare(
          `UPDATE memories
           SET content = ?, content_hash = ?, search_tokens = ?, importance = ?, backing_files_json = ?,
               approval_state = ?, approved_at = ?, approved_by = ?,
               proposal_op = NULL, proposal_content = NULL, proposal_reason = NULL, proposal_at = NULL,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          mergedText, nextHash, nextTokens, clampedImp, JSON.stringify(Array.from(combinedFiles)),
          nextApprovalState, nextApprovedAt, nextApprovedBy,
          now, target.id,
        )
      this.syncMemoryFts(target.id, target.projectId, target.category, nextTokens, target.status)
      this.deps.embeddings.enqueueVectorJob('memory', target.id, nextHash, 'upsert', now)
      recordMemoryRevisionInTx(this.storage.db, {
        memoryId: target.id,
        projectId: target.projectId,
        op: 'merge',
        prev: snapshotMemoryFields(target),
        next: {
          content: mergedText,
          category: target.category,
          importance: clampedImp,
          pinned: target.pinned,
          status: target.status,
        },
        actor: input.actor,
        defaultActorKind: 'agent',
        defaultActorHarness: this.deps.defaultHarness,
        sourceIds: uniqueSources,
        reason: `merged ${uniqueSources.map(sid => `#${sid}`).join(', ')}`,
        createdAt: now,
      })
      this.touchProject(target.projectId, now)
      return this.getMemory(target.id)!
    })
    this.deps.scheduleEmbedding?.('memory', merged.id, merged.content, merged.contentHash, merged.category)
    return merged
  }

  revertMemory(input: RevertMemoryInput): MemoryRecord {
    const target = input.target ?? 'after'
    const now = Date.now()
    const actorKind: MemorySourceKind = input.actor?.actorKind ?? 'agent'
    const reverted = this.storage.transaction(() => {
      const existing = this.getMemory(input.id)
      if (!existing) throw new Error(`Memory #${input.id} not found`)
      this.assertMutationScope(existing, input.projectId, input.allowGlobalMutation === true)
      if (isProtectedFromAutomatedMutation(existing, actorKind)) {
        throw createAppError(
          'FORBIDDEN',
          `Refused direct ${actorKind} revert on human-approved memory #${existing.id}.`,
          'Human-approved memories can only be reverted by a user.',
        )
      }

      const revRow = this.storage.db
        .prepare('SELECT * FROM memory_revisions WHERE id = ?')
        .get(input.revisionId) as SqlRow | undefined
      if (!revRow) throw new Error(`Revision #${input.revisionId} not found`)
      const rev = mapMemoryRevisionRow(revRow)
      if (rev.memoryId !== existing.id) {
        throw new Error(`Revision #${input.revisionId} does not belong to memory #${existing.id}`)
      }

      const rawContent = target === 'before' ? rev.prevContent : rev.nextContent
      const rawCategory = target === 'before' ? rev.prevCategory : rev.nextCategory
      const rawImportance = target === 'before' ? rev.prevImportance : rev.nextImportance
      const rawPinned = target === 'before' ? rev.prevPinned : rev.nextPinned
      const rawStatus = target === 'before' ? rev.prevStatus : rev.nextStatus

      if (rawContent === null) {
        throw new Error(`Cannot revert memory #${existing.id} to "${target}" state of revision #${rev.id} (${rev.op}) because no snapshot exists`)
      }

      const nextCategory: MemoryCategory = existing.scope === 'global' ? 'USER_PROFILE' : (rawCategory ?? existing.category)
      const nextContent = this.validateMemoryContent(rawContent, nextCategory, 'Reverted memory content', actorKind)
      const nextImportance = rawImportance !== null ? clampImportance(rawImportance) : existing.importance
      const nextPinned = rawPinned !== null ? rawPinned : existing.pinned
      const nextStatus: MemoryStatus = rawStatus ?? existing.status
      const nextHash = computeContentHash(nextContent)
      const nextTokens = tokenizeForSearch(nextContent)

      if (nextStatus === 'active') {
        this.assertNoActiveDuplicate(existing.projectId, nextCategory, nextHash, existing.id)
      }

      let nextApprovalState: ApprovalState = existing.approvalState
      let nextApprovedAt: number | null = existing.approvedAt
      let nextApprovedBy: 'user' | 'migration' | null = existing.approvedBy
      if (
        actorKind === 'agent'
        && existing.approvalState === 'approved'
        && (nextHash !== existing.contentHash || nextCategory !== existing.category)
      ) {
        nextApprovalState = 'pending'
        nextApprovedAt = null
        nextApprovedBy = null
      }

      const nextSupersededById = nextStatus === 'active' ? null : existing.supersededById
      this.storage.db
        .prepare(
          `UPDATE memories
           SET category = ?, content = ?, content_hash = ?, search_tokens = ?,
               importance = ?, pinned = ?, status = ?, superseded_by_id = ?,
               approval_state = ?, approved_at = ?, approved_by = ?,
               proposal_op = NULL, proposal_content = NULL, proposal_reason = NULL, proposal_at = NULL,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextCategory,
          nextContent,
          nextHash,
          nextTokens,
          nextImportance,
          nextPinned ? 1 : 0,
          nextStatus,
          nextSupersededById,
          nextApprovalState,
          nextApprovedAt,
          nextApprovedBy,
          now,
          existing.id,
        )
      this.syncMemoryFts(existing.id, existing.projectId, nextCategory, nextTokens, nextStatus)
      if (nextStatus === 'active') {
        this.clearTombstoneInTx(existing.projectId, nextCategory, nextHash)
      }
      this.deps.embeddings.enqueueVectorJob(
        'memory',
        existing.id,
        nextHash,
        nextStatus === 'active' ? 'upsert' : 'delete',
        now,
      )
      recordMemoryRevisionInTx(this.storage.db, {
        memoryId: existing.id,
        projectId: existing.projectId,
        op: 'revert',
        prev: snapshotMemoryFields(existing),
        next: {
          content: nextContent,
          category: nextCategory,
          importance: nextImportance,
          pinned: nextPinned,
          status: nextStatus,
        },
        actor: input.actor,
        defaultActorKind: 'agent',
        defaultActorHarness: this.deps.defaultHarness,
        reason: `reverted to revision #${rev.id} (v${rev.version}, ${target})`,
        createdAt: now,
      })
      this.touchProject(existing.projectId, now)
      return this.getMemory(existing.id)!
    })
    if (reverted.status === 'active') {
      this.deps.scheduleEmbedding?.('memory', reverted.id, reverted.content, reverted.contentHash, reverted.category)
    }
    return reverted
  }

  unmergeMemory(input: UnmergeMemoryInput): MemoryRecord {
    const now = Date.now()
    const restored = this.storage.transaction(() => {
      const existing = this.getMemory(input.sourceId)
      if (!existing) throw new Error(`Memory #${input.sourceId} not found`)
      this.assertMutationScope(existing, input.projectId, input.allowGlobalMutation === true)
      if (existing.status !== 'superseded') {
        throw new Error(`Memory #${input.sourceId} is not superseded (current status: ${existing.status})`)
      }
      this.assertNoActiveDuplicate(existing.projectId, existing.category, existing.contentHash, existing.id)
      const tokens = tokenizeForSearch(existing.content)
      const priorTargetId = existing.supersededById
      this.storage.db
        .prepare("UPDATE memories SET status = 'active', superseded_by_id = NULL, search_tokens = ?, updated_at = ? WHERE id = ?")
        .run(tokens, now, existing.id)
      this.clearTombstoneInTx(existing.projectId, existing.category, existing.contentHash)
      this.syncMemoryFts(existing.id, existing.projectId, existing.category, tokens, 'active')
      this.deps.embeddings.enqueueVectorJob('memory', existing.id, existing.contentHash, 'upsert', now)
      recordMemoryRevisionInTx(this.storage.db, {
        memoryId: existing.id,
        projectId: existing.projectId,
        op: 'unmerge',
        prev: snapshotMemoryFields(existing),
        next: { ...snapshotMemoryFields(existing), status: 'active' },
        actor: input.actor,
        defaultActorKind: 'agent',
        defaultActorHarness: this.deps.defaultHarness,
        sourceIds: priorTargetId ? [priorTargetId] : [],
        reason: priorTargetId ? `unmerged from #${priorTargetId}` : 'unmerged',
        createdAt: now,
      })
      this.touchProject(existing.projectId, now)
      return this.getMemory(existing.id)!
    })
    this.deps.scheduleEmbedding?.('memory', restored.id, restored.content, restored.contentHash, restored.category)
    return restored
  }

  resolveConflict(input: ResolveConflictInput): ResolveConflictResult {
    const now = Date.now()
    const toSchedule: MemoryRecord[] = []
    const result = this.storage.transaction(() => {
      const current = this.getMemory(input.id)
      if (!current) throw new Error(`Memory #${input.id} not found`)
      this.assertMutationScope(current, input.projectId, input.allowGlobalMutation === true)

      let counterpart = current.conflictWithId ? this.getMemory(current.conflictWithId) : null
      if (!counterpart) {
        const reverseRow = this.storage.db
          .prepare('SELECT * FROM memories WHERE conflict_with_id = ? AND id != ? ORDER BY id ASC LIMIT 1')
          .get(current.id, current.id) as SqlRow | undefined
        if (reverseRow) counterpart = mapMemoryRow(reverseRow)
      }
      if (counterpart?.id === current.id) counterpart = null

      if (input.resolution === 'keep_counterpart' && !counterpart) {
        throw new Error(`Cannot resolve conflict with "keep_counterpart" because memory #${current.id} has no linked conflict counterpart`)
      }
      if (counterpart) {
        this.assertMutationScope(counterpart, input.projectId, input.allowGlobalMutation === true)
      }

      const callerReason = typeof input.actor?.reason === 'string' && input.actor.reason.trim().length > 0
        ? input.actor.reason.trim()
        : null
      const actorFor = (fallbackReason: string): { actor?: MutationActor; reason: string } => {
        const resolved = callerReason ?? fallbackReason
        return {
          actor: input.actor ? { ...input.actor, reason: resolved } : undefined,
          reason: resolved,
        }
      }

      const archiveInConflict = (target: MemoryRecord, peerId: number | null, fallbackReason: string): void => {
        this.storage.db
          .prepare(
            `UPDATE memories
             SET status = 'archived', verification_state = 'unverified',
                 conflict_with_id = NULL, conflict_reason = NULL, updated_at = ?
             WHERE id = ?`,
          )
          .run(now, target.id)
        this.syncMemoryFts(target.id, target.projectId, target.category, '', 'archived')
        this.deps.embeddings.enqueueVectorJob('memory', target.id, target.contentHash, 'delete', now)
        const { actor, reason } = actorFor(fallbackReason)
        this.recordTombstoneInTx(target.projectId, target.category, target.contentHash, target.content, reason, now)
        recordMemoryRevisionInTx(this.storage.db, {
          memoryId: target.id,
          projectId: target.projectId,
          op: 'resolve_conflict',
          prev: snapshotMemoryFields(target),
          next: { ...snapshotMemoryFields(target), status: 'archived' },
          actor,
          defaultActorKind: 'agent',
          defaultActorHarness: this.deps.defaultHarness,
          sourceIds: peerId ? [peerId] : [],
          reason,
          createdAt: now,
        })
      }

      const verifyAndKeepInConflict = (target: MemoryRecord, peerId: number | null, fallbackReason: string): void => {
        const reactivating = target.status !== 'active'
        if (reactivating) {
          this.assertNoActiveDuplicate(target.projectId, target.category, target.contentHash, target.id)
        }
        const tokens = tokenizeForSearch(target.content)
        this.storage.db
          .prepare(
            `UPDATE memories
             SET status = 'active', superseded_by_id = NULL, verification_state = 'verified',
                 last_verified_at = ?, conflict_with_id = NULL, conflict_reason = NULL,
                 search_tokens = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(now, tokens, now, target.id)
        this.clearTombstoneInTx(target.projectId, target.category, target.contentHash)
        this.syncMemoryFts(target.id, target.projectId, target.category, tokens, 'active')
        if (reactivating) {
          this.deps.embeddings.enqueueVectorJob('memory', target.id, target.contentHash, 'upsert', now)
        }
        const { actor, reason } = actorFor(fallbackReason)
        recordMemoryRevisionInTx(this.storage.db, {
          memoryId: target.id,
          projectId: target.projectId,
          op: 'resolve_conflict',
          prev: snapshotMemoryFields(target),
          next: { ...snapshotMemoryFields(target), status: 'active' },
          actor,
          defaultActorKind: 'agent',
          defaultActorHarness: this.deps.defaultHarness,
          sourceIds: peerId ? [peerId] : [],
          reason,
          createdAt: now,
        })
        if (reactivating) {
          const updatedTarget = this.getMemory(target.id)
          if (updatedTarget) toSchedule.push(updatedTarget)
        }
      }

      switch (input.resolution) {
        case 'keep_current': {
          if (counterpart) {
            archiveInConflict(
              counterpart,
              current.id,
              `resolved conflict (keep_current): archived in favor of #${current.id}`,
            )
          }
          verifyAndKeepInConflict(
            current,
            counterpart?.id ?? null,
            counterpart
              ? `resolved conflict (keep_current): kept #${current.id}, archived #${counterpart.id}`
              : 'resolved conflict (keep_current)',
          )
          break
        }
        case 'keep_counterpart': {
          const peer = counterpart!
          archiveInConflict(
            current,
            peer.id,
            `resolved conflict (keep_counterpart): archived in favor of #${peer.id}`,
          )
          verifyAndKeepInConflict(
            peer,
            current.id,
            `resolved conflict (keep_counterpart): kept #${peer.id}, archived #${current.id}`,
          )
          break
        }
        case 'archive_current': {
          archiveInConflict(
            current,
            counterpart?.id ?? null,
            counterpart
              ? `resolved conflict (archive_current): archived #${current.id}, unlinked #${counterpart.id}`
              : 'resolved conflict (archive_current)',
          )
          if (counterpart) {
            const peerHadConflict =
              counterpart.verificationState === 'conflict'
              || counterpart.conflictWithId !== null
              || counterpart.conflictReason !== null
            const nextPeerState = counterpart.verificationState === 'conflict' ? 'unverified' : counterpart.verificationState
            this.storage.db
              .prepare('UPDATE memories SET verification_state = ?, conflict_with_id = NULL, conflict_reason = NULL WHERE id = ?')
              .run(nextPeerState, counterpart.id)
            if (peerHadConflict) {
              const { actor, reason } = actorFor(`resolved conflict (archive_current): cleared conflict link after archiving #${current.id}`)
              recordMemoryRevisionInTx(this.storage.db, {
                memoryId: counterpart.id,
                projectId: counterpart.projectId,
                op: 'resolve_conflict',
                prev: snapshotMemoryFields(counterpart),
                next: snapshotMemoryFields(counterpart),
                actor,
                defaultActorKind: 'agent',
                defaultActorHarness: this.deps.defaultHarness,
                sourceIds: [current.id],
                reason,
                createdAt: now,
              })
            }
          }
          break
        }
        case 'mark_verified': {
          const tokens = tokenizeForSearch(current.content)
          this.storage.db
            .prepare(
              `UPDATE memories
               SET verification_state = 'verified', last_verified_at = ?,
                   conflict_with_id = NULL, conflict_reason = NULL, updated_at = ?
               WHERE id = ?`,
            )
            .run(now, now, current.id)
          if (current.status === 'active') {
            this.syncMemoryFts(current.id, current.projectId, current.category, tokens, 'active')
          }
          const { actor, reason } = actorFor(
            counterpart
              ? `resolved conflict (mark_verified): verified #${current.id} and cleared link to #${counterpart.id}`
              : 'resolved conflict (mark_verified)',
          )
          recordMemoryRevisionInTx(this.storage.db, {
            memoryId: current.id,
            projectId: current.projectId,
            op: 'resolve_conflict',
            prev: snapshotMemoryFields(current),
            next: snapshotMemoryFields(current),
            actor,
            defaultActorKind: 'agent',
            defaultActorHarness: this.deps.defaultHarness,
            sourceIds: counterpart ? [counterpart.id] : [],
            reason,
            createdAt: now,
          })
          if (counterpart) {
            const peerHadConflict =
              counterpart.verificationState === 'conflict'
              || counterpart.conflictWithId !== null
              || counterpart.conflictReason !== null
            if (counterpart.verificationState === 'conflict') {
              this.storage.db
                .prepare(
                  `UPDATE memories
                   SET verification_state = 'verified', last_verified_at = ?,
                       conflict_with_id = NULL, conflict_reason = NULL, updated_at = ?
                   WHERE id = ?`,
                )
                .run(now, now, counterpart.id)
            } else {
              this.storage.db
                .prepare('UPDATE memories SET conflict_with_id = NULL, conflict_reason = NULL WHERE id = ?')
                .run(counterpart.id)
            }
            if (peerHadConflict) {
              const peerActor = actorFor(`resolved conflict (mark_verified): cleared conflict link with #${current.id}`)
              recordMemoryRevisionInTx(this.storage.db, {
                memoryId: counterpart.id,
                projectId: counterpart.projectId,
                op: 'resolve_conflict',
                prev: snapshotMemoryFields(counterpart),
                next: snapshotMemoryFields(counterpart),
                actor: peerActor.actor,
                defaultActorKind: 'agent',
                defaultActorHarness: this.deps.defaultHarness,
                sourceIds: [current.id],
                reason: peerActor.reason,
                createdAt: now,
              })
            }
          }
          break
        }
      }

      this.touchProject(current.projectId, now)
      if (counterpart && counterpart.projectId !== current.projectId) {
        this.touchProject(counterpart.projectId, now)
      }
      return {
        memory: this.getMemory(current.id)!,
        counterpart: counterpart ? this.getMemory(counterpart.id) : null,
      }
    })
    for (const mem of toSchedule) {
      this.deps.scheduleEmbedding?.('memory', mem.id, mem.content, mem.contentHash, mem.category)
    }
    return result
  }

  updateMemoryMetadata(id: number, patch: UpdateMemoryMetadataPatch): MemoryRecord | null {
    return this.storage.transaction(() => {
      const existing = this.getMemory(id)
      if (!existing) return null
      const sets: string[] = []
      const params: (string | number | null)[] = []
      if (patch.backingFiles !== undefined) { sets.push('backing_files_json = ?'); params.push(JSON.stringify(patch.backingFiles)) }
      if (patch.mappingOrigin !== undefined) { sets.push('mapping_origin = ?'); params.push(patch.mappingOrigin) }
      if (patch.verificationState !== undefined) { sets.push('verification_state = ?'); params.push(patch.verificationState) }
      if (patch.lastVerifiedAt !== undefined) { sets.push('last_verified_at = ?'); params.push(patch.lastVerifiedAt) }
      if (patch.importance !== undefined) { sets.push('importance = ?'); params.push(clampImportance(patch.importance)) }
      if (patch.conflictWithId !== undefined) {
        sets.push('conflict_with_id = ?')
        params.push(patch.conflictWithId)
      } else if (patch.verificationState === 'verified') {
        sets.push('conflict_with_id = NULL')
      }
      if (patch.conflictReason !== undefined) {
        sets.push('conflict_reason = ?')
        params.push(patch.conflictReason)
      } else if (patch.verificationState === 'verified') {
        sets.push('conflict_reason = NULL')
      }
      if (sets.length === 0) return existing
      params.push(id)
      this.storage.db.prepare(`UPDATE memories SET ${sets.join(', ')} WHERE id = ?`).run(...params)
      return this.getMemory(id)
    })
  }

  // --- Episodes, Highlights & Session Telemetry State -----------------------

  recordEpisode(input: RecordEpisodeInput): SessionEpisodeRecord {
    const now = input.createdAt ?? Date.now()
    const title = input.title.trim()
    const summary = input.summary.trim()
    const decisions = input.keyDecisions ?? []
    const tokens = tokenizeForSearch(`${title}\n${summary}\n${decisions.join('\n')}`)
    const sourceHarness: HarnessId = input.sourceHarness ?? this.deps.defaultHarness
    const status: EpisodeStatus = input.status ?? 'active'
    const importance = clampImportance(input.importance ?? 55)
    const episodeType = input.episodeType ?? 'work'

    const episode = this.storage.transaction(() => {
      const res = this.storage.db.prepare(
        `INSERT INTO session_episodes
           (session_id, project_id, source_harness, status, start_seq, end_seq, episode_type, importance, title, summary, key_decisions_json, search_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(input.sessionId, input.projectId, sourceHarness, status, input.startSeq, input.endSeq, episodeType, importance, title, summary, JSON.stringify(decisions), tokens, now)
      const id = Number(res.lastInsertRowid)
      this.storage.db.prepare('INSERT INTO episode_fts (rowid, search_tokens, project_id) VALUES (?, ?, ?)').run(id, tokens, input.projectId)
      this.deps.embeddings.enqueueVectorJob('episode', id, computeContentHash(summary), 'upsert', now)
      return { id, sessionId: input.sessionId, projectId: input.projectId, sourceHarness, status, startSeq: input.startSeq, endSeq: input.endSeq, episodeType, importance, title, summary, keyDecisions: [...decisions], createdAt: now }
    })
    this.deps.scheduleEmbedding?.('episode', episode.id, `${episode.title}\n${episode.summary}`, computeContentHash(episode.summary), episode.title)
    return episode
  }

  listEpisodes(projectId: string, limit = 40): SessionEpisodeRecord[] {
    const rows = this.storage.db
      .prepare('SELECT * FROM session_episodes WHERE project_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(projectId, Math.max(1, Math.min(200, limit))) as SqlRow[]
    return rows.map(mapEpisodeRow)
  }

  ageEpisodes(projectId?: string, now: number = Date.now()): { readonly cooled: number; readonly archivedToHistoric: number } {
    const coolingCutoff = now - EPISODE_COOLING_AGE_DAYS * 86_400_000
    const historicCutoff = now - EPISODE_HISTORIC_AGE_DAYS * 86_400_000
    const projClause = projectId ? 'project_id = ? AND ' : ''
    const projArg = projectId ? [projectId] : []
    return this.storage.transaction(() => {
      const historic = this.storage.db.prepare(`UPDATE session_episodes SET status = 'historic' WHERE ${projClause}status IN ('active', 'cooling') AND created_at <= ?`).run(...projArg, historicCutoff)
      const cooled = this.storage.db.prepare(`UPDATE session_episodes SET status = 'cooling' WHERE ${projClause}status = 'active' AND created_at <= ? AND created_at > ?`).run(...projArg, coolingCutoff, historicCutoff)
      return { cooled: Number(cooled.changes), archivedToHistoric: Number(historic.changes) }
    })
  }

  recordSessionHighlight(sessionId: string, projectId: string, seq: number, role: 'user' | 'assistant', content: string, sourceHarness?: HarnessId): void {
    const trimmed = redactSecrets(content.trim()).trim()
    if (trimmed.length < 8) return
    const clipped = trimmed.slice(0, 2000)
    const tokens = tokenizeForSearch(clipped)
    if (!tokens) return
    const now = Date.now()
    const harness: HarnessId = sourceHarness ?? this.deps.defaultHarness
    this.storage.transaction(() => {
      const res = this.storage.db.prepare(
        `INSERT OR IGNORE INTO session_highlights (session_id, project_id, source_harness, seq, role, content, search_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(sessionId, projectId, harness, seq, role, clipped, tokens, now)
      if (Number(res.changes) > 0) {
        this.storage.db.prepare('INSERT INTO session_highlights_fts (rowid, search_tokens, project_id) VALUES (?, ?, ?)').run(Number(res.lastInsertRowid), tokens, projectId)
      }
    })
  }

  getSessionState(sessionId: string): SessionTelemetryState | null {
    const row = this.storage.prepareCached('SELECT * FROM session_memory_state WHERE session_id = ?').get(sessionId) as SqlRow | undefined
    return row ? mapSessionStateRow(row) : null
  }

  getLatestSessionState(options: { readonly sourceHarness?: HarnessId; readonly excludeSubagents?: boolean; readonly projectId?: string } = {}): SessionTelemetryState | null {
    const where: string[] = []
    const params: (string | number)[] = []
    if (options.sourceHarness) { where.push('source_harness = ?'); params.push(options.sourceHarness) }
    if (options.projectId) { where.push('project_id = ?'); params.push(options.projectId) }
    if (options.excludeSubagents !== false) where.push('is_subagent = 0')
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const row = this.storage.db.prepare(`SELECT * FROM session_memory_state ${clause} ORDER BY updated_at DESC LIMIT 1`).get(...params) as SqlRow | undefined
    return row ? mapSessionStateRow(row) : null
  }

  listRecentSessionStates(options: {
    readonly sourceHarness?: HarnessId
    readonly excludeSubagents?: boolean
    readonly projectId?: string
    readonly withinMs?: number
    readonly limit?: number
    readonly now?: number
  } = {}): SessionTelemetryState[] {
    const where: string[] = []
    const params: (string | number)[] = []
    if (options.sourceHarness) { where.push('source_harness = ?'); params.push(options.sourceHarness) }
    if (options.projectId) { where.push('project_id = ?'); params.push(options.projectId) }
    if (options.excludeSubagents !== false) where.push('is_subagent = 0')
    if (typeof options.withinMs === 'number' && Number.isFinite(options.withinMs) && options.withinMs > 0) {
      const cutoff = (options.now ?? Date.now()) - Math.round(options.withinMs)
      where.push('updated_at >= ?')
      params.push(cutoff)
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const limit = Math.max(1, Math.min(50, Math.round(options.limit ?? 10)))
    const rows = this.storage.db
      .prepare(`SELECT * FROM session_memory_state ${clause} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, limit) as SqlRow[]
    return rows.map(mapSessionStateRow)
  }

  /**
   * Append memory IDs accessed or authored via MCP tools (`get`/`write`/`update`) into an
   * existing session's `injected_memory_ids_json` without bumping `updated_at` so Auto-Search
   * does not self-echo memories already brought into the active conversation context.
   */
  addInjectedMemoryIds(sessionId: string, memoryIds: readonly number[]): void {
    if (this.storage.readOnly || !sessionId || memoryIds.length === 0) return
    const validIds = memoryIds.filter(id => Number.isInteger(id) && id > 0)
    if (validIds.length === 0) return
    this.storage.transaction(() => {
      const existing = this.getSessionState(sessionId)
      if (!existing) return
      const merged = Array.from(new Set([...existing.injectedMemoryIds, ...validIds]))
      if (merged.length === existing.injectedMemoryIds.length) return
      const capped = merged.length > 400 ? merged.slice(-400) : merged
      this.storage.db
        .prepare('UPDATE session_memory_state SET injected_memory_ids_json = ? WHERE session_id = ?')
        .run(JSON.stringify(capped), sessionId)
    })
  }

  /**
   * Atomically supersede an active unpinned memory replaced by a newer record (e.g. when a
   * mid-session pre-fix diagnosis is superseded by the verified fix within the same session).
   */
  supersedeMemory(
    oldId: number,
    supersededById: number,
    reason: string,
    actor?: MutationActor,
  ): MemoryRecord | null {
    if (this.storage.readOnly || oldId === supersededById) return null
    const now = Date.now()
    const actorKind: MemorySourceKind = actor?.actorKind ?? 'extractor'
    return this.storage.transaction(() => {
      const existing = this.getMemory(oldId)
      if (!existing || existing.status !== 'active' || existing.pinned) return null
      if (isProtectedFromAutomatedMutation(existing, actorKind)) return null
      this.storage.db
        .prepare(
          `UPDATE memories
           SET status = 'superseded', superseded_by_id = ?,
               verification_state = 'unverified', conflict_with_id = NULL, conflict_reason = NULL,
               proposal_op = NULL, proposal_content = NULL, proposal_reason = NULL, proposal_at = NULL,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(supersededById, now, existing.id)
      this.syncMemoryFts(existing.id, existing.projectId, existing.category, '', 'superseded')
      this.deps.embeddings.enqueueVectorJob('memory', existing.id, existing.contentHash, 'delete', now)
      recordMemoryRevisionInTx(this.storage.db, {
        memoryId: existing.id,
        projectId: existing.projectId,
        op: 'resolve_conflict',
        prev: snapshotMemoryFields(existing),
        next: { ...snapshotMemoryFields(existing), status: 'superseded' },
        actor,
        defaultActorKind: 'extractor',
        defaultActorHarness: this.deps.defaultHarness,
        sourceIds: [supersededById],
        reason,
        createdAt: now,
      })
      this.touchProject(existing.projectId, now)
      return this.getMemory(existing.id)
    })
  }

  ensureSessionState(sessionId: string, projectId: string, isSubagent: boolean, sourceHarness?: HarnessId): SessionTelemetryState {
    const now = Date.now()
    const harness: HarnessId = sourceHarness ?? this.deps.defaultHarness
    return this.storage.transaction(() => {
      this.storage.db
        .prepare('INSERT OR IGNORE INTO session_memory_state (session_id, project_id, source_harness, is_subagent, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(sessionId, projectId, harness, isSubagent ? 1 : 0, now)
      if (projectId === GLOBAL_PROJECT_ID) this.touchProject(GLOBAL_PROJECT_ID, now)
      return this.getSessionState(sessionId)!
    })
  }

  updateSessionState(sessionId: string, projectId: string, isSubagent: boolean, patch: SessionStatePatch): SessionTelemetryState {
    const now = Date.now()
    return this.storage.transaction(() => {
      this.ensureSessionState(sessionId, projectId, isSubagent, patch.sourceHarness)
      applySessionStatePatchInTx(this.storage.db, sessionId, projectId, isSubagent, patch, now)
      if (projectId === GLOBAL_PROJECT_ID) this.touchProject(GLOBAL_PROJECT_ID, now)
      return this.getSessionState(sessionId)!
    })
  }

  // --- Human Approval Gate, Proposals, Review Queue & Suppressions ----------

  approveMemories(
    ids: readonly number[],
    actor?: MutationActor,
    inlineEdit?: ApproveInlineEdit,
  ): MemoryRecord[] {
    assertHumanReviewActor(actor, 'approveMemories')
    const uniqueIds = Array.from(new Set(ids)).filter(id => Number.isInteger(id) && id > 0)
    if (uniqueIds.length === 0) {
      throw createAppError('INVALID_ARGUMENT', 'At least one valid memory id is required to approve.', 'Pass one or more positive memory IDs.')
    }
    if (inlineEdit && uniqueIds.length > 1) {
      throw createAppError('INVALID_ARGUMENT', 'Inline edits are only supported when approving a single memory.', 'Approve a single memory id when supplying inline content/category edits.')
    }
    const now = Date.now()
    const effectiveActor: MutationActor = {
      ...actor,
      actorKind: 'user',
      actorHarness: actor?.actorHarness ?? this.deps.defaultHarness,
    }
    const toEmbed: MemoryRecord[] = []

    const approved = this.storage.transaction(() => {
      const out: MemoryRecord[] = []
      for (const id of uniqueIds) {
        const existing = this.getMemory(id)
        if (!existing) throw createAppError('NOT_FOUND', `Memory #${id} not found`, 'Verify the memory ID via review list.')
        if (existing.status !== 'active') {
          throw createAppError('CONFLICT', `Cannot approve non-active memory #${id} (status: ${existing.status})`, 'Restore the memory before approving it.')
        }

        const nextCategory: MemoryCategory = existing.scope === 'global'
          ? 'USER_PROFILE'
          : (inlineEdit?.category ?? existing.category)
        const nextContent = inlineEdit?.content !== undefined
          ? this.validateMemoryContent(inlineEdit.content, nextCategory, 'Approved memory content', 'user')
          : inlineEdit?.category !== undefined && inlineEdit.category !== existing.category
            ? this.validateMemoryContent(existing.content, nextCategory, 'Approved memory content', 'user')
            : existing.content
        const nextImportance = inlineEdit?.importance !== undefined ? clampImportance(inlineEdit.importance) : existing.importance
        const nextPinned = inlineEdit?.pinned !== undefined ? inlineEdit.pinned : existing.pinned
        const nextHash = computeContentHash(nextContent)
        const nextTokens = tokenizeForSearch(nextContent)
        const contentChanged = nextHash !== existing.contentHash
        if (contentChanged || nextCategory !== existing.category) {
          this.assertNoActiveDuplicate(existing.projectId, nextCategory, nextHash, existing.id)
        }

        this.storage.db
          .prepare(
            `UPDATE memories
             SET category = ?, content = ?, content_hash = ?, search_tokens = ?,
                 importance = ?, pinned = ?,
                 approval_state = 'approved', approved_at = ?, approved_by = 'user',
                 proposal_op = NULL, proposal_content = NULL, proposal_reason = NULL, proposal_at = NULL,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            nextCategory, nextContent, nextHash, nextTokens,
            nextImportance, nextPinned ? 1 : 0,
            now, now, existing.id,
          )
        if (contentChanged || nextCategory !== existing.category) {
          this.syncMemoryFts(existing.id, existing.projectId, nextCategory, nextTokens, 'active')
        }
        if (contentChanged) {
          this.deps.embeddings.enqueueVectorJob('memory', existing.id, nextHash, 'upsert', now)
        }
        this.clearTombstoneInTx(existing.projectId, nextCategory, nextHash)
        recordMemoryRevisionInTx(this.storage.db, {
          memoryId: existing.id,
          projectId: existing.projectId,
          op: 'approve',
          prev: snapshotMemoryFields(existing),
          next: {
            content: nextContent,
            category: nextCategory,
            importance: nextImportance,
            pinned: nextPinned,
            status: 'active',
          },
          actor: effectiveActor,
          defaultActorKind: 'user',
          defaultActorHarness: this.deps.defaultHarness,
          reason: effectiveActor.reason ?? 'approved by user',
          createdAt: now,
        })
        this.touchProject(existing.projectId, now)
        const updated = this.getMemory(existing.id)!
        if (contentChanged) toEmbed.push(updated)
        out.push(updated)
      }
      return out
    })

    for (const mem of toEmbed) {
      this.deps.scheduleEmbedding?.('memory', mem.id, mem.content, mem.contentHash, mem.category)
    }
    return approved
  }

  demoteMemories(ids: readonly number[], actor?: MutationActor): MemoryRecord[] {
    assertHumanReviewActor(actor, 'demoteMemories')
    const uniqueIds = Array.from(new Set(ids)).filter(id => Number.isInteger(id) && id > 0)
    if (uniqueIds.length === 0) {
      throw createAppError('INVALID_ARGUMENT', 'At least one valid memory id is required to demote.', 'Pass one or more positive memory IDs.')
    }
    const now = Date.now()
    const effectiveActor: MutationActor = {
      ...actor,
      actorKind: 'user',
      actorHarness: actor?.actorHarness ?? this.deps.defaultHarness,
    }
    return this.storage.transaction(() => {
      const out: MemoryRecord[] = []
      for (const id of uniqueIds) {
        const existing = this.getMemory(id)
        if (!existing) throw createAppError('NOT_FOUND', `Memory #${id} not found`, 'Verify the memory ID via review list.')
        if (existing.status !== 'active') {
          throw createAppError('CONFLICT', `Cannot demote non-active memory #${id} (status: ${existing.status})`, 'Restore the memory before demoting it.')
        }
        this.storage.db
          .prepare(
            `UPDATE memories
             SET approval_state = 'demoted', approved_at = ?, approved_by = 'user', updated_at = ?
             WHERE id = ?`,
          )
          .run(now, now, existing.id)
        recordMemoryRevisionInTx(this.storage.db, {
          memoryId: existing.id,
          projectId: existing.projectId,
          op: 'demote',
          prev: snapshotMemoryFields(existing),
          next: snapshotMemoryFields(existing),
          actor: effectiveActor,
          defaultActorKind: 'user',
          defaultActorHarness: this.deps.defaultHarness,
          reason: effectiveActor.reason ?? 'demoted to search-only by user',
          createdAt: now,
        })
        this.touchProject(existing.projectId, now)
        out.push(this.getMemory(existing.id)!)
      }
      return out
    })
  }

  rejectMemories(ids: readonly number[], reason?: string | null, actor?: MutationActor): MemoryRecord[] {
    assertHumanReviewActor(actor, 'rejectMemories')
    const uniqueIds = Array.from(new Set(ids)).filter(id => Number.isInteger(id) && id > 0)
    if (uniqueIds.length === 0) {
      throw createAppError('INVALID_ARGUMENT', 'At least one valid memory id is required to reject.', 'Pass one or more positive memory IDs.')
    }
    const now = Date.now()
    const cleanReason = typeof reason === 'string' && reason.trim().length > 0
      ? reason.trim().slice(0, 240)
      : (typeof actor?.reason === 'string' && actor.reason.trim().length > 0 ? actor.reason.trim().slice(0, 240) : null)
    const effectiveActor: MutationActor = {
      ...actor,
      actorKind: 'user',
      actorHarness: actor?.actorHarness ?? this.deps.defaultHarness,
      reason: cleanReason,
    }

    return this.storage.transaction(() => {
      const out: MemoryRecord[] = []
      const embStmt = this.storage.db.prepare(
        "SELECT vector_blob FROM memory_embeddings WHERE target_kind = 'memory' AND target_id = ? LIMIT 1",
      )
      for (const id of uniqueIds) {
        const existing = this.getMemory(id)
        if (!existing) throw createAppError('NOT_FOUND', `Memory #${id} not found`, 'Verify the memory ID via review list.')
        const embRow = embStmt.get(existing.id) as { vector_blob?: Uint8Array } | undefined
        const embBlob = embRow?.vector_blob instanceof Uint8Array && embRow.vector_blob.byteLength >= 4
          ? embRow.vector_blob
          : null

        this.storage.db
          .prepare(
            `UPDATE memories
             SET status = 'archived',
                 conflict_with_id = NULL, conflict_reason = NULL,
                 proposal_op = NULL, proposal_content = NULL, proposal_reason = NULL, proposal_at = NULL,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(now, existing.id)
        this.syncMemoryFts(existing.id, existing.projectId, existing.category, '', 'archived')
        this.deps.embeddings.enqueueVectorJob('memory', existing.id, existing.contentHash, 'delete', now)
        this.recordTombstoneInTx(
          existing.projectId,
          existing.category,
          existing.contentHash,
          existing.content,
          cleanReason,
          now,
          'human_reject',
          embBlob,
        )
        recordMemoryRevisionInTx(this.storage.db, {
          memoryId: existing.id,
          projectId: existing.projectId,
          op: 'reject',
          prev: snapshotMemoryFields(existing),
          next: { ...snapshotMemoryFields(existing), status: 'archived' },
          actor: effectiveActor,
          defaultActorKind: 'user',
          defaultActorHarness: this.deps.defaultHarness,
          reason: cleanReason ?? 'rejected by user',
          createdAt: now,
        })
        this.touchProject(existing.projectId, now)
        out.push(this.getMemory(existing.id)!)
      }
      return out
    })
  }

  proposeMemoryChange(input: ProposeMemoryChangeInput): MemoryRecord {
    const now = Date.now()
    const actorKind: MemorySourceKind = input.actor?.actorKind ?? 'dreamer'
    const cleanReason = input.reason.trim().slice(0, 280)
    if (!cleanReason) {
      throw createAppError('INVALID_ARGUMENT', 'Proposal reason cannot be empty.', 'Provide a concise reason explaining why the change is proposed.')
    }

    return this.storage.transaction(() => {
      const existing = this.getMemory(input.id)
      if (!existing) throw createAppError('NOT_FOUND', `Memory #${input.id} not found`, 'Verify the target memory id.')
      this.assertMutationScope(existing, input.projectId, input.allowGlobalMutation === true)
      if (existing.status !== 'active') {
        throw createAppError('CONFLICT', `Cannot propose change on non-active memory #${existing.id} (status: ${existing.status})`, 'Proposals only apply to active memories.')
      }

      let proposedContent: string | null = null
      if (input.op === 'update') {
        const raw = input.content ?? ''
        proposedContent = this.validateMemoryContent(raw, existing.category, 'Proposed memory content', actorKind)
        const proposedHash = computeContentHash(proposedContent)
        if (proposedHash === existing.contentHash) {
          throw createAppError('INVALID_ARGUMENT', `Proposed update for memory #${existing.id} is identical to live content.`, 'Only submit proposals that meaningfully refine the memory.')
        }
        if (actorKind !== 'user') {
          const humanSuppressions = this.listHumanRejectionCandidatesInTx(existing.projectId)
          const suppressionMatch = matchHumanRejectionSuppression({ content: proposedContent, contentHash: proposedHash }, humanSuppressions)
          if (suppressionMatch) {
            throw formatSuppressionRejectionError(suppressionMatch)
          }
        }
      }

      this.storage.db
        .prepare(
          `UPDATE memories
           SET proposal_op = ?, proposal_content = ?, proposal_reason = ?, proposal_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(input.op, proposedContent, cleanReason, now, now, existing.id)

      recordMemoryRevisionInTx(this.storage.db, {
        memoryId: existing.id,
        projectId: existing.projectId,
        op: 'propose',
        prev: snapshotMemoryFields(existing),
        next: snapshotMemoryFields(existing),
        actor: input.actor,
        defaultActorKind: actorKind,
        defaultActorHarness: this.deps.defaultHarness,
        reason: `proposal(${input.op}): ${cleanReason}`,
        createdAt: now,
      })
      this.touchProject(existing.projectId, now)
      return this.getMemory(existing.id)!
    })
  }

  acceptMemoryProposal(id: number, actor?: MutationActor): MemoryRecord {
    assertHumanReviewActor(actor, 'acceptMemoryProposal')
    const now = Date.now()
    const effectiveActor: MutationActor = {
      ...actor,
      actorKind: 'user',
      actorHarness: actor?.actorHarness ?? this.deps.defaultHarness,
    }
    let scheduleEmbed = false
    const updated = this.storage.transaction(() => {
      const existing = this.getMemory(id)
      if (!existing) throw createAppError('NOT_FOUND', `Memory #${id} not found`, 'Verify the memory ID via review list.')
      if (!existing.proposalOp) {
        throw createAppError('CONFLICT', `Memory #${id} has no pending AI proposal.`, 'Refresh the Review queue to check current proposals.')
      }

      if (existing.proposalOp === 'update') {
        const nextContent = this.validateMemoryContent(
          existing.proposalContent ?? '',
          existing.category,
          'Accepted proposal content',
          'user',
        )
        const nextHash = computeContentHash(nextContent)
        const nextTokens = tokenizeForSearch(nextContent)
        if (existing.status === 'active') {
          this.assertNoActiveDuplicate(existing.projectId, existing.category, nextHash, existing.id)
        }
        this.storage.db
          .prepare(
            `UPDATE memories
             SET content = ?, content_hash = ?, search_tokens = ?,
                 approval_state = 'approved', approved_at = ?, approved_by = 'user',
                 proposal_op = NULL, proposal_content = NULL, proposal_reason = NULL, proposal_at = NULL,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(nextContent, nextHash, nextTokens, now, now, existing.id)
        this.syncMemoryFts(existing.id, existing.projectId, existing.category, nextTokens, existing.status)
        if (existing.status === 'active') {
          this.deps.embeddings.enqueueVectorJob('memory', existing.id, nextHash, 'upsert', now)
          scheduleEmbed = true
        }
        recordMemoryRevisionInTx(this.storage.db, {
          memoryId: existing.id,
          projectId: existing.projectId,
          op: 'accept_proposal',
          prev: snapshotMemoryFields(existing),
          next: { ...snapshotMemoryFields(existing), content: nextContent },
          actor: effectiveActor,
          defaultActorKind: 'user',
          defaultActorHarness: this.deps.defaultHarness,
          reason: effectiveActor.reason ?? (existing.proposalReason ? `accepted update proposal: ${existing.proposalReason}` : 'accepted update proposal'),
          createdAt: now,
        })
      } else {
        const archiveReason = existing.proposalReason || 'accepted archive proposal'
        this.storage.db
          .prepare(
            `UPDATE memories
             SET status = 'archived',
                 conflict_with_id = NULL, conflict_reason = NULL,
                 proposal_op = NULL, proposal_content = NULL, proposal_reason = NULL, proposal_at = NULL,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(now, existing.id)
        this.syncMemoryFts(existing.id, existing.projectId, existing.category, '', 'archived')
        this.deps.embeddings.enqueueVectorJob('memory', existing.id, existing.contentHash, 'delete', now)
        this.recordTombstoneInTx(existing.projectId, existing.category, existing.contentHash, existing.content, archiveReason, now, 'archive', null)
        recordMemoryRevisionInTx(this.storage.db, {
          memoryId: existing.id,
          projectId: existing.projectId,
          op: 'accept_proposal',
          prev: snapshotMemoryFields(existing),
          next: { ...snapshotMemoryFields(existing), status: 'archived' },
          actor: effectiveActor,
          defaultActorKind: 'user',
          defaultActorHarness: this.deps.defaultHarness,
          reason: effectiveActor.reason ?? `accepted archive proposal: ${archiveReason}`,
          createdAt: now,
        })
      }

      this.touchProject(existing.projectId, now)
      return this.getMemory(existing.id)!
    })

    if (scheduleEmbed) {
      this.deps.scheduleEmbedding?.('memory', updated.id, updated.content, updated.contentHash, updated.category)
    }
    return updated
  }

  dismissMemoryProposal(id: number, actor?: MutationActor): MemoryRecord {
    assertHumanReviewActor(actor, 'dismissMemoryProposal')
    const now = Date.now()
    const effectiveActor: MutationActor = {
      ...actor,
      actorKind: 'user',
      actorHarness: actor?.actorHarness ?? this.deps.defaultHarness,
    }
    return this.storage.transaction(() => {
      const existing = this.getMemory(id)
      if (!existing) throw createAppError('NOT_FOUND', `Memory #${id} not found`, 'Verify the memory ID via review list.')
      if (!existing.proposalOp) {
        throw createAppError('CONFLICT', `Memory #${id} has no pending AI proposal.`, 'Refresh the Review queue to check current proposals.')
      }
      this.storage.db
        .prepare(
          `UPDATE memories
           SET proposal_op = NULL, proposal_content = NULL, proposal_reason = NULL, proposal_at = NULL,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(now, existing.id)
      recordMemoryRevisionInTx(this.storage.db, {
        memoryId: existing.id,
        projectId: existing.projectId,
        op: 'dismiss_proposal',
        prev: snapshotMemoryFields(existing),
        next: snapshotMemoryFields(existing),
        actor: effectiveActor,
        defaultActorKind: 'user',
        defaultActorHarness: this.deps.defaultHarness,
        reason: effectiveActor.reason ?? `dismissed ${existing.proposalOp} proposal`,
        createdAt: now,
      })
      this.touchProject(existing.projectId, now)
      return this.getMemory(existing.id)!
    })
  }

  countGlobalReviewStats(): { readonly pendingReviewCount: number; readonly proposalCount: number } {
    const row = this.storage.db
      .prepare(
        `SELECT
           COUNT(*) AS review_total,
           SUM(CASE WHEN proposal_op IS NOT NULL THEN 1 ELSE 0 END) AS proposal_total
         FROM memories
         WHERE status = 'active'
           AND (approval_state = 'pending' OR proposal_op IS NOT NULL OR verification_state IN ('stale', 'conflict'))`,
      )
      .get() as { review_total?: number; proposal_total?: number } | undefined
    return {
      pendingReviewCount: Number(row?.review_total ?? 0),
      proposalCount: Number(row?.proposal_total ?? 0),
    }
  }

  listReviewQueue(options: {
    readonly projectId?: string
    readonly bucket?: ReviewBucket
    readonly limit?: number
  } = {}): ReviewQueueResponse {
    const rawProjectId = options.projectId?.trim()
    const scopedProjectId = rawProjectId && rawProjectId !== ALL_PROJECTS_SCOPE ? rawProjectId : ALL_PROJECTS_SCOPE
    const bucket: ReviewBucket = options.bucket ?? 'all'
    const limit = Math.max(1, Math.min(500, Math.round(options.limit ?? 100)))

    const where = [
      "status = 'active'",
      "(approval_state = 'pending' OR proposal_op IS NOT NULL OR verification_state IN ('stale', 'conflict'))",
    ]
    const params: (string | number)[] = []
    if (scopedProjectId !== ALL_PROJECTS_SCOPE) {
      where.push('project_id = ?')
      params.push(scopedProjectId)
    }

    const rows = this.storage.db
      .prepare(
        `SELECT * FROM memories
         WHERE ${where.join(' AND ')}
         ORDER BY
           CASE
             WHEN proposal_op IS NOT NULL THEN 0
             WHEN verification_state = 'conflict' THEN 1
             WHEN approval_state = 'pending' THEN 2
             ELSE 3
           END ASC,
           updated_at DESC,
           id DESC`,
      )
      .all(...params) as SqlRow[]

    const allMemories = rows.map(mapMemoryRow)
    let pendingCount = 0
    let proposalsCount = 0
    let issuesCount = 0
    for (const m of allMemories) {
      if (m.approvalState === 'pending') pendingCount += 1
      if (m.proposalOp !== null) proposalsCount += 1
      if (m.verificationState === 'stale' || m.verificationState === 'conflict') issuesCount += 1
    }

    const filtered = allMemories.filter(m => {
      if (bucket === 'pending') return m.approvalState === 'pending'
      if (bucket === 'proposals') return m.proposalOp !== null
      if (bucket === 'issues') return m.verificationState === 'stale' || m.verificationState === 'conflict'
      return true
    }).slice(0, limit)

    const projectNameById = new Map<string, string>()
    for (const p of this.listProjects({ includeGlobal: true })) {
      projectNameById.set(p.projectId, p.displayName || p.projectId)
    }

    const items: ReviewQueueItem[] = filtered.map(m => {
      const kinds: ReviewQueueItemKind[] = []
      if (m.proposalOp !== null) kinds.push('proposal')
      if (m.approvalState === 'pending') kinds.push('pending')
      if (m.verificationState === 'stale' || m.verificationState === 'conflict') kinds.push('issue')
      const primaryKind: ReviewQueueItemKind =
        m.proposalOp !== null
          ? 'proposal'
          : (m.verificationState === 'stale' || m.verificationState === 'conflict')
            ? 'issue'
            : 'pending'

      let conflictCounterpart: MemoryRecord | null = null
      if (m.verificationState === 'conflict') {
        if (m.conflictWithId) {
          conflictCounterpart = this.getMemory(m.conflictWithId)
        }
        if (!conflictCounterpart) {
          const reverseRow = this.storage.db
            .prepare("SELECT * FROM memories WHERE conflict_with_id = ? AND id != ? AND status = 'active' ORDER BY id ASC LIMIT 1")
            .get(m.id, m.id) as SqlRow | undefined
          if (reverseRow) conflictCounterpart = mapMemoryRow(reverseRow)
        }
        if (conflictCounterpart?.id === m.id) conflictCounterpart = null
      }

      return {
        memory: m,
        projectName: projectNameById.get(m.projectId) ?? (m.projectId === GLOBAL_PROJECT_ID ? 'Global User Profile' : m.projectId),
        kinds,
        primaryKind,
        maxChars: getMemoryMaxCharsForCategory(m.category),
        willEnterBaseline: wouldEnterBaselineIfApproved(m),
        conflictCounterpart,
      }
    })

    return {
      projectId: scopedProjectId,
      bucket,
      counts: {
        all: allMemories.length,
        pending: pendingCount,
        proposals: proposalsCount,
        issues: issuesCount,
      },
      items,
    }
  }

  previewBaseline(projectId: string): BaselinePreviewResponse {
    const cfg = this.deps.getConfig()
    const targetProjectId = projectId.trim() || GLOBAL_PROJECT_ID
    const globalOnly = targetProjectId === GLOBAL_PROJECT_ID
    const proj = globalOnly ? null : this.getProject(targetProjectId)
    const displayName = globalOnly ? 'Global User Profile' : (proj?.displayName || targetProjectId)
    const baseline = this.getBaselineMemories(targetProjectId)
    return buildBaselinePreview({
      projectId: targetProjectId,
      displayName,
      userProfile: baseline.userProfile,
      projectMemories: globalOnly ? [] : baseline.projectMemories,
      userProfileBudgetTokens: cfg.userProfileBudgetTokens,
      baselineBudgetTokens: cfg.baselineBudgetTokens,
      globalOnly,
    })
  }

  listRejectionSuppressions(projectId?: string, limit = 100): RejectionSuppressionRecord[] {
    const capped = Math.max(1, Math.min(500, Math.round(limit)))
    const trimmed = projectId?.trim()
    const scoped = trimmed && trimmed !== ALL_PROJECTS_SCOPE ? trimmed : null
    const rows = scoped
      ? (this.storage.db
          .prepare(
            `SELECT * FROM memory_tombstones
             WHERE rejection_kind = 'human_reject' AND project_id = ?
             ORDER BY created_at DESC, id DESC LIMIT ?`,
          )
          .all(scoped, capped) as SqlRow[])
      : (this.storage.db
          .prepare(
            `SELECT * FROM memory_tombstones
             WHERE rejection_kind = 'human_reject'
             ORDER BY created_at DESC, id DESC LIMIT ?`,
          )
          .all(capped) as SqlRow[])

    const projectNameById = new Map<string, string>()
    for (const p of this.listProjects({ includeGlobal: true })) {
      projectNameById.set(p.projectId, p.displayName || p.projectId)
    }

    return rows.map(r => {
      const cand = mapRejectionSuppressionCandidateRow(r)
      return {
        id: cand.id,
        projectId: cand.projectId,
        projectName: projectNameById.get(cand.projectId) ?? (cand.projectId === GLOBAL_PROJECT_ID ? 'Global User Profile' : cand.projectId),
        category: cand.category,
        contentHash: cand.contentHash,
        contentPreview: cand.contentPreview,
        reason: cand.reason,
        rejectionKind: cand.rejectionKind,
        hasEmbedding: cand.embedding !== null,
        createdAt: cand.createdAt,
      }
    })
  }

  removeRejectionSuppression(id: number): boolean {
    if (!Number.isInteger(id) || id <= 0) return false
    return this.storage.transaction(() => {
      const res = this.storage.db
        .prepare("DELETE FROM memory_tombstones WHERE id = ? AND rejection_kind = 'human_reject'")
        .run(id)
      return Number(res.changes) > 0
    })
  }

  // --- Internal Helpers -----------------------------------------------------

  private makeBlockedStubMemory(params: {
    readonly projectId: string
    readonly category: MemoryCategory
    readonly content: string
    readonly contentHash: string
    readonly importance: number
    readonly scope: MemoryScope
    readonly sourceKind: MemorySourceKind
    readonly sourceSessionId: string | null
    readonly sourceHarness: HarnessId
    readonly createdAt: number
  }): MemoryRecord {
    return {
      id: 0,
      projectId: params.projectId,
      category: params.category,
      content: params.content,
      contentHash: params.contentHash,
      importance: params.importance,
      scope: params.scope,
      status: 'archived',
      sourceKind: params.sourceKind,
      sourceSessionId: params.sourceSessionId,
      sourceHarness: params.sourceHarness,
      backingFiles: [],
      mappingOrigin: 'unmapped',
      verificationState: 'unverified',
      lastVerifiedAt: null,
      retrievalCount: 0,
      pinned: false,
      supersededById: null,
      conflictWithId: null,
      conflictReason: null,
      approvalState: 'pending',
      approvedAt: null,
      approvedBy: null,
      proposalOp: null,
      proposalContent: null,
      proposalReason: null,
      proposalAt: null,
      createdAt: params.createdAt,
      updatedAt: params.createdAt,
    }
  }

  private validateMemoryContent(
    raw: string,
    category: MemoryCategory,
    label: string,
    actorKind: MemorySourceKind,
  ): string {
    const verdict = validateMemoryPolicy({ content: raw, category, actorKind, label })
    if (!verdict.ok) {
      if (verdict.code === 'SECRET_DETECTED') {
        throw createAppError('SECRET_DETECTED', verdict.reason ?? 'Refused to store secret', 'Remove secrets or credentials before storing.')
      }
      throw new Error(verdict.reason ?? `${label} failed policy validation`)
    }
    return raw.trim()
  }

  private listHumanRejectionCandidatesInTx(projectId: string): RejectionSuppressionCandidate[] {
    if (this.storage.schemaVersion < 7) return []
    const rows = this.storage.db
      .prepare(
        `SELECT * FROM memory_tombstones
         WHERE project_id = ? AND rejection_kind = 'human_reject'
         ORDER BY created_at DESC, id DESC LIMIT 200`,
      )
      .all(projectId) as SqlRow[]
    return rows.map(mapRejectionSuppressionCandidateRow)
  }

  private assertMutationScope(memory: MemoryRecord, callerProjectId: string, allowGlobal: boolean): void {
    if (memory.scope === 'global') {
      if (!allowGlobal) throw new Error('Global user profile memories cannot be mutated without explicit global scope permission')
      return
    }
    if (memory.projectId !== callerProjectId) {
      throw new Error(`Cannot mutate memory #${memory.id} owned by another project (${memory.projectId} != ${callerProjectId})`)
    }
  }

  private assertNoActiveDuplicate(projectId: string, category: MemoryCategory, contentHash: string, excludeId: number): void {
    const dup = this.storage.db
      .prepare("SELECT id FROM memories WHERE project_id = ? AND category = ? AND content_hash = ? AND status = 'active' AND id != ? LIMIT 1")
      .get(projectId, category, contentHash, excludeId) as { id?: number } | undefined
    if (dup?.id !== undefined) {
      throw new Error(`Duplicate active memory #${dup.id} already exists with identical content in ${category}`)
    }
  }

  private syncMemoryFts(id: number, projectId: string, category: string, searchTokens: string, status: MemoryStatus): void {
    this.storage.db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(id)
    if (status === 'active') {
      this.storage.db.prepare('INSERT INTO memory_fts (rowid, search_tokens, category, project_id) VALUES (?, ?, ?, ?)').run(id, searchTokens, category, projectId)
    }
  }

  private touchProject(projectId: string, now: number): void {
    this.storage.db.prepare('UPDATE projects SET last_active_at = ? WHERE project_id = ?').run(now, projectId)
  }

  private findTombstoneInTx(projectId: string, category: MemoryCategory, contentHash: string): MemoryTombstoneRecord | null {
    if (this.storage.schemaVersion < 6) return null
    const row = this.storage.db
      .prepare('SELECT * FROM memory_tombstones WHERE project_id = ? AND category = ? AND content_hash = ? LIMIT 1')
      .get(projectId, category, contentHash) as SqlRow | undefined
    return row ? mapMemoryTombstoneRow(row) : null
  }

  private recordTombstoneInTx(
    projectId: string,
    category: MemoryCategory,
    contentHash: string,
    content: string,
    reason: string | null | undefined,
    now: number,
    rejectionKind: RejectionKind = 'archive',
    embedding: Uint8Array | null = null,
  ): void {
    if (this.storage.schemaVersion < 6) return
    const preview = content.replace(/\s+/g, ' ').trim().slice(0, 400)
    const cleanReason = typeof reason === 'string' && reason.trim().length > 0 ? reason.trim().slice(0, 240) : null
    const tokens = tokenizeForSearch(content)
    this.storage.db
      .prepare(
        `INSERT INTO memory_tombstones (
           project_id, category, content_hash, content_preview, reason,
           rejection_kind, search_tokens, embedding, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, category, content_hash) DO UPDATE SET
           content_preview = excluded.content_preview,
           reason = COALESCE(excluded.reason, memory_tombstones.reason),
           rejection_kind = CASE
             WHEN excluded.rejection_kind = 'human_reject' OR memory_tombstones.rejection_kind = 'human_reject'
             THEN 'human_reject'
             ELSE excluded.rejection_kind
           END,
           search_tokens = CASE WHEN excluded.search_tokens != '' THEN excluded.search_tokens ELSE memory_tombstones.search_tokens END,
           embedding = COALESCE(excluded.embedding, memory_tombstones.embedding),
           created_at = excluded.created_at`,
      )
      .run(projectId, category, contentHash, preview, cleanReason, rejectionKind, tokens, embedding, now)
  }

  private clearTombstoneInTx(projectId: string, category: MemoryCategory, contentHash: string): void {
    if (this.storage.schemaVersion < 6) return
    this.storage.db
      .prepare('DELETE FROM memory_tombstones WHERE project_id = ? AND category = ? AND content_hash = ?')
      .run(projectId, category, contentHash)
  }

  private clearArchiveTombstoneInTx(projectId: string, category: MemoryCategory, contentHash: string): void {
    if (this.storage.schemaVersion < 6) return
    this.storage.db
      .prepare("DELETE FROM memory_tombstones WHERE project_id = ? AND category = ? AND content_hash = ? AND rejection_kind != 'human_reject'")
      .run(projectId, category, contentHash)
  }
}
