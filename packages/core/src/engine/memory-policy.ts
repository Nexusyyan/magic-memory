/**
 * Centralized atomic memory quality policy, hard length caps, anti-bundling gate,
 * negative anti-pollution detector, and semantic human-rejection suppression matcher
 * for `@magic-memory/core`.
 */

import { cosineSimilarity, deserializeVector } from '../search/embedding.js'
import {
  computeContentHash,
  containsSecretPattern,
  extractCharNgrams,
  extractFtsQueryTerms,
  ngramJaccardWithPrecomputed,
  setJaccard,
} from '../search/tokenizer.js'
import {
  getMemoryMaxCharsForCategory,
  MEMORY_CATEGORY_MAX_CHARS,
  RULE_MEMORY_MAX_CHARS,
  TOPOLOGY_MEMORY_MAX_CHARS,
  type MemoryCategory,
  type MemorySourceKind,
  type RejectionKind,
} from '../shared/types.js'

export {
  getMemoryMaxCharsForCategory,
  MEMORY_CATEGORY_MAX_CHARS,
  RULE_MEMORY_MAX_CHARS,
  TOPOLOGY_MEMORY_MAX_CHARS,
}

export const IDEAL_MEMORY_MIN_CHARS = 60
export const IDEAL_MEMORY_MAX_CHARS = 200

/** Similarity thresholds for semantic anti-resurrection against `human_reject` tombstones. */
export const HUMAN_REJECTION_NGRAM_THRESHOLD = 0.48
export const HUMAN_REJECTION_TOKEN_THRESHOLD = 0.55
export const HUMAN_REJECTION_COSINE_THRESHOLD = 0.82

export type PollutingPatternKind =
  | 'ephemeral_runtime'
  | 'batch_scorecard'
  | 'lora_recipe'
  | 'obsolete_tombstone'

export interface PollutingPatternMatch {
  readonly matched: boolean
  readonly kind?: PollutingPatternKind
  readonly reason?: string
}

export interface MemoryLengthCheckResult {
  readonly ok: boolean
  readonly length: number
  readonly maxChars: number
  readonly reason?: string
}

export interface MemoryPolicyValidationResult {
  readonly ok: boolean
  readonly reason?: string
  readonly code?: 'EMPTY' | 'LENGTH_EXCEEDED' | 'SECRET_DETECTED' | 'MULTI_TOPIC_BUNDLE' | 'POLLUTING_PATTERN'
}

export interface RejectionSuppressionCandidate {
  readonly id: number
  readonly projectId: string
  readonly category: MemoryCategory
  readonly contentHash: string
  readonly contentPreview: string
  readonly reason: string | null
  readonly rejectionKind: RejectionKind
  readonly searchTokens: string
  readonly embedding: Uint8Array | Float32Array | null
  readonly createdAt: number
}

export interface HumanRejectionSuppressionMatch {
  readonly tombstone: RejectionSuppressionCandidate
  readonly matchKind: 'exact' | 'ngram' | 'token' | 'semantic'
  readonly similarity: number
}

// -- 1. Length Caps -----------------------------------------------------------

export function validateMemoryLength(content: string, category: MemoryCategory): MemoryLengthCheckResult {
  const trimmed = content.trim()
  const maxChars = getMemoryMaxCharsForCategory(category)
  if (trimmed.length > maxChars) {
    return {
      ok: false,
      length: trimmed.length,
      maxChars,
      reason:
        `Memory content exceeds ${category} hard cap (${trimmed.length} > ${maxChars} chars). `
        + `Keep each memory atomic (${IDEAL_MEMORY_MIN_CHARS}-${IDEAL_MEMORY_MAX_CHARS} chars ideal) `
        + 'and split distinct topics into separate records.',
    }
  }
  return { ok: true, length: trimmed.length, maxChars }
}

// -- 2. Anti-Bundling Detector ------------------------------------------------

const MULTI_TOPIC_BUNDLE_PATTERNS: readonly RegExp[] = [
  // ASCII or fullwidth parenthesized (1)...(2)...(3)
  /[\(\uff08]\s*1\s*[\)\uff09][\s\S]{4,}[\(\uff08]\s*2\s*[\)\uff09][\s\S]{4,}[\(\uff08]\s*3\s*[\)\uff09]/,
  // CJK numerals in parentheses: (one)...(two)...(three)
  /[\(\uff08]\u4e00[\)\uff09][\s\S]{4,}[\(\uff08]\u4e8c[\)\uff09][\s\S]{4,}[\(\uff08]\u4e09[\)\uff09]/,
  // Circled numerals 1..2..3
  /\u2460[\s\S]{4,}\u2461[\s\S]{4,}\u2462/,
  // Multi-line numbered list (1. / 1) / 1\u3001 across 3+ lines)
  /(?:^|\n)\s*1[.)\u3001]\s+\S[\s\S]+\n\s*2[.)\u3001]\s+\S[\s\S]+\n\s*3[.)\u3001]\s+\S/,
  // Inline CJK enumeration 1\u3001...2\u3001...3\u3001 or \u4e00\u3001...\u4e8c\u3001...\u4e09\u3001
  /(?:^|[\s:;\uff1a\uff1b\uff0c,])1\u3001[\s\S]{4,}[\s;,\uff1b\uff0c\u3002]2\u3001[\s\S]{4,}[\s;,\uff1b\uff0c\u3002]3\u3001/,
  /(?:^|[\s\n:;\uff1a\uff1b])\u4e00\u3001[\s\S]{4,}\u4e8c\u3001[\s\S]{4,}\u4e09\u3001/,
  // Inline 1) ... 2) ... 3) ...
  /(?:^|[\s:;\uff1a\uff1b])1\)\s+\S[\s\S]{4,}[\s;,\uff1b\uff0c\u3002]2\)\s+\S[\s\S]{4,}[\s;,\uff1b\uff0c\u3002]3\)\s+\S/,
  // Semicolon/newline-separated numbered clauses 1. ...; 2. ...; 3. ... (avoids semver 1.2.3)
  /(?:^|[\s:;\uff1a\uff1b])1\.\s+[^\d\s][\s\S]{6,}[;\uff1b\n]\s*2\.\s+[^\d\s][\s\S]{6,}[;\uff1b\n]\s*3\.\s+[^\d\s]/,
]

const BULLET_LINE_RE = /^\s*[-*]\s+\S/

/**
 * Detect multi-topic bundled essays such as `(1)...(2)...(3)...`, CJK parenthesized
 * numbering, or multi-clause numbered/bulleted lists that should be split into
 * single-topic atomic memories.
 */
export function hasMultiTopicBundlePattern(content: string): boolean {
  const trimmed = content.trim()
  if (!trimmed) return false
  if (MULTI_TOPIC_BUNDLE_PATTERNS.some(re => re.test(trimmed))) return true
  if (trimmed.length >= 160 && trimmed.includes('\n')) {
    let bulletLines = 0
    for (const line of trimmed.split(/\r?\n/)) {
      if (BULLET_LINE_RE.test(line)) bulletLines += 1
      if (bulletLines >= 3) return true
    }
  }
  return false
}

// -- 3. Negative Anti-Pollution Detector --------------------------------------

export const EPHEMERAL_RUNTIME_PATTERNS: readonly RegExp[] = [
  /\b(?:workflow run id|ci\s*#\d{6,}|run id\s*(?:is|:)?\s*\d{6,})\b/i,
  /\(\s*PID\s+\d+\s*\)/i,
  /\bPID\s*[:=]\s*\d{3,}\b/i,
  /\/(?:private\/)?tmp\/[a-z0-9_.-]+\.[A-Za-z0-9]{5,}/i,
]

const BATCH_SCORECARD_PATTERNS: readonly RegExp[] = [
  /\b(?:PASS|MINOR|FAIL)\s*[:=]?\s*\d+\b[\s,;/|()-]{1,12}\b(?:PASS|MINOR|FAIL)\s*[:=]?\s*\d+\b/i,
  /\b\d+\s*(?:PASS|MINOR|FAIL)\b[\s,;/|()-]{1,12}\b\d+\s*(?:PASS|MINOR|FAIL)\b/i,
  /\bPASS\s*\/\s*MINOR\s*\/\s*FAIL\b/i,
  /\b(?:batch|run|eval|qa)\s+(?:scorecard|scores?)\b[\s\S]{0,60}\b(?:PASS|MINOR|FAIL)\b/i,
  /\bscore\s*[:=]\s*\d+(?:\.\d+)?\s*\/\s*\d+\s*\(\s*(?:PASS|MINOR|FAIL)\s*\)/i,
]

const LORA_RECIPE_PATTERNS: readonly RegExp[] = [
  /\.safetensors\b/i,
  /<lora:[^>\s]+:\s*[\d.]+>/i,
  /\blora\b[\s\S]{0,40}\b(?:weight|strength|ratio|scale|alpha)\s*[:=]?\s*0?\.\d+/i,
]

const OBSOLETE_TOMBSTONE_PATTERNS: readonly RegExp[] = [
  /\b(?:has|have|was|were)\s+been\s+(?:completely|permanently|fully|entirely)\s+(?:removed|deleted|retired|purged|eliminated|decommissioned|dropped)\b/i,
  /\b(?:is|are)\s+(?:now\s+)?(?:completely|permanently|fully)\s+(?:removed|deleted|retired|obsolete|decommissioned|purged)\b/i,
  /\b(?:completely|permanently)\s+removed\s+from\s+(?:the\s+)?(?:codebase|repo|repository|project|system)\b/i,
  /\bno\s+longer\s+exists\s+in\s+(?:the\s+)?(?:codebase|repo|repository|project)\b/i,
  /\b(?:retired|purged|decommissioned|removed)\s+component\s*:/i,
  // CJK explicit grave statements: "already completely/permanently removed/deleted/purged/retired/deprecated"
  /\u5df2(?:\u5f7b\u5e95|\u5b8c\u5168|\u6c38\u4e45|\u5168\u9762)(?:\u79fb\u9664|\u5220\u9664|\u6e05\u9664|\u6dd8\u6c70|\u9000\u5f79|\u4e0b\u7ebf|\u5e9f\u5f03)/,
  // CJK explicit retired/purged component tombstone phrases
  /\u5df2(?:\u6dd8\u6c70|\u9000\u5f79|\u6e05\u9664|\u4e0b\u7ebf|\u5e9f\u5f03)\u7684?\u65e7?(?:\u7ec4\u4ef6|\u6a21\u5757|\u670d\u52a1|\u8282\u70b9|\u811a\u672c|\u65b9\u6848)/,
]

/** Deterministic check for transient CI/PID/tmp non-facts. */
export function hasEphemeralRuntimePattern(content: string): boolean {
  const trimmed = content.trim()
  return EPHEMERAL_RUNTIME_PATTERNS.some(re => re.test(trimmed))
}

/**
 * Deterministic anti-pollution gate for AI writes and extractions.
 * Rejects batch-run scorecards, `.safetensors`/LoRA weight recipes, transient CI/PID/tmp noise,
 * and explicit retired/removed/obsolete component tombstones.
 */
export function detectPollutingMemoryPattern(content: string): PollutingPatternMatch {
  const trimmed = content.trim()
  if (!trimmed) return { matched: false }

  if (BATCH_SCORECARD_PATTERNS.some(re => re.test(trimmed))) {
    return {
      matched: true,
      kind: 'batch_scorecard',
      reason: 'Refused to store batch-run scorecard or PASS/MINOR/FAIL evaluation tally in durable memory.',
    }
  }
  if (LORA_RECIPE_PATTERNS.some(re => re.test(trimmed))) {
    return {
      matched: true,
      kind: 'lora_recipe',
      reason: 'Refused to store LoRA/.safetensors creative weight recipe in durable engineering memory.',
    }
  }
  if (EPHEMERAL_RUNTIME_PATTERNS.some(re => re.test(trimmed))) {
    return {
      matched: true,
      kind: 'ephemeral_runtime',
      reason: 'Refused to store ephemeral runtime noise (CI run ID, temporary PID, or /tmp path).',
    }
  }
  if (OBSOLETE_TOMBSTONE_PATTERNS.some(re => re.test(trimmed))) {
    return {
      matched: true,
      kind: 'obsolete_tombstone',
      reason:
        'Refused to store an obsolete/removed component tombstone; archive outdated memories instead of recording what was deleted.',
    }
  }
  return { matched: false }
}

/**
 * Unified content policy validation shared across `MemoryStore`, `SessionExtractor`,
 * `Dreamer`, and `ctx_memory`.
 * - Empty check, category length cap (280/400), and secret check apply to ALL actors.
 * - Anti-bundling and deterministic anti-pollution checks apply to AI actors (`agent | extractor | dreamer`).
 */
export function validateMemoryPolicy(params: {
  readonly content: string
  readonly category: MemoryCategory
  readonly actorKind: MemorySourceKind
  readonly label?: string
}): MemoryPolicyValidationResult {
  const label = params.label ?? 'Memory content'
  const trimmed = params.content.trim()
  if (!trimmed) {
    return { ok: false, code: 'EMPTY', reason: `${label} cannot be empty` }
  }
  if (containsSecretPattern(trimmed)) {
    return {
      ok: false,
      code: 'SECRET_DETECTED',
      reason: 'Refused to store memory containing a secret or credential pattern',
    }
  }
  const lenCheck = validateMemoryLength(trimmed, params.category)
  if (!lenCheck.ok) {
    return { ok: false, code: 'LENGTH_EXCEEDED', reason: lenCheck.reason }
  }
  if (params.actorKind !== 'user') {
    if (hasMultiTopicBundlePattern(trimmed)) {
      return {
        ok: false,
        code: 'MULTI_TOPIC_BUNDLE',
        reason:
          `Refused multi-topic bundled memory in ${params.category}: split numbered or grouped clauses `
          + `into separate atomic memories (${IDEAL_MEMORY_MIN_CHARS}-${IDEAL_MEMORY_MAX_CHARS} chars each).`,
      }
    }
    const pollution = detectPollutingMemoryPattern(trimmed)
    if (pollution.matched) {
      return {
        ok: false,
        code: 'POLLUTING_PATTERN',
        reason: pollution.reason,
      }
    }
  }
  return { ok: true }
}

// -- 4. Semantic Anti-Resurrection Matcher (`human_reject` tombstones) --------

function extractSuppressionTerms(preview: string, searchTokens: string): Set<string> {
  const fromPreview = preview.trim() ? extractFtsQueryTerms(preview) : []
  if (fromPreview.length >= 2) return new Set(fromPreview)
  const fallback = searchTokens
    .split(/\s+/)
    .map(t => t.trim().toLowerCase())
    .filter(t => t.length >= 2)
  return new Set(fallback.length > 0 ? fallback : fromPreview)
}

function toFloat32Vector(raw: Uint8Array | Float32Array | null): Float32Array | null {
  if (!raw) return null
  if (raw instanceof Float32Array) return raw.length > 0 ? raw : null
  if (raw.byteLength < 4) return null
  return deserializeVector(raw)
}

/**
 * Check whether candidate AI content matches any `human_reject` tombstone via:
 * 1. Exact normalized SHA-256 content hash
 * 2. Character n-gram Jaccard (`>= 0.48`)
 * 3. Search-token Jaccard (`>= 0.55`)
 * 4. Optional embedding cosine similarity (`>= 0.82`)
 */
export function matchHumanRejectionSuppression(
  candidate: {
    readonly content: string
    readonly contentHash?: string
    readonly vector?: Float32Array | null
  },
  tombstones: readonly RejectionSuppressionCandidate[],
): HumanRejectionSuppressionMatch | null {
  const trimmed = candidate.content.trim()
  if (!trimmed || tombstones.length === 0) return null

  const humanRejects = tombstones.filter(t => t.rejectionKind === 'human_reject')
  if (humanRejects.length === 0) return null

  const contentHash = candidate.contentHash ?? computeContentHash(trimmed)
  for (const t of humanRejects) {
    if (t.contentHash === contentHash) {
      return { tombstone: t, matchKind: 'exact', similarity: 1 }
    }
  }

  const candGrams = extractCharNgrams(trimmed)
  const candTerms = new Set(extractFtsQueryTerms(trimmed))
  let best: HumanRejectionSuppressionMatch | null = null

  for (const t of humanRejects) {
    if (t.contentPreview.trim().length > 0) {
      const ngramSim = ngramJaccardWithPrecomputed(candGrams, t.contentPreview)
      if (ngramSim >= HUMAN_REJECTION_NGRAM_THRESHOLD && (!best || ngramSim > best.similarity)) {
        best = { tombstone: t, matchKind: 'ngram', similarity: Number(ngramSim.toFixed(3)) }
      }
    }

    if (candTerms.size >= 2) {
      const tombTerms = extractSuppressionTerms(t.contentPreview, t.searchTokens)
      if (tombTerms.size >= 2) {
        const tokenSim = setJaccard(candTerms, tombTerms)
        if (tokenSim >= HUMAN_REJECTION_TOKEN_THRESHOLD && (!best || tokenSim > best.similarity)) {
          best = { tombstone: t, matchKind: 'token', similarity: Number(tokenSim.toFixed(3)) }
        }
      }
    }

    if (candidate.vector && candidate.vector.length > 0 && t.embedding) {
      const tombVec = toFloat32Vector(t.embedding)
      if (tombVec && tombVec.length === candidate.vector.length) {
        const cos = cosineSimilarity(candidate.vector, tombVec)
        if (cos >= HUMAN_REJECTION_COSINE_THRESHOLD && (!best || cos > best.similarity)) {
          best = { tombstone: t, matchKind: 'semantic', similarity: Number(cos.toFixed(3)) }
        }
      }
    }
  }

  return best
}
